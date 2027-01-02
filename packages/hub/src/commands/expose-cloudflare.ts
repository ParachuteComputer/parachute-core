import { spawnSync } from "node:child_process";
import { closeSync, lstatSync, readdirSync, realpathSync } from "node:fs";
import { basename, dirname, resolve as pathResolve, sep } from "node:path";
import {
  CONTROL_CHAR_RE,
  DEFAULT_TUNNEL_NAME,
  assertRegularOrMissingNoFollow,
  cloudflaredPathsFor,
  deriveTunnelName,
  openAppendNoFollowWithDirs,
  writeConfig,
} from "../cloudflare/config.ts";
import {
  type ConnectorServiceDeps,
  type InstallResult,
  type RemoveResult,
  SERVICE_QUERY_TIMEOUT_MS,
  type ServicePid,
  installConnectorService,
  launchdLabel,
  readConnectorServicePid,
  removeConnectorService,
  systemdUnitName,
} from "../cloudflare/connector-service.ts";
import {
  DEFAULT_CLOUDFLARED_HOME,
  cloudflaredInstallHint,
  isCloudflaredInstalled,
  isCloudflaredLoggedIn,
} from "../cloudflare/detect.ts";
import {
  CLOUDFLARED_STATE_MAX_CONFIG_PATH_LENGTH,
  CLOUDFLARED_STATE_MAX_START_TIME_LENGTH,
  CLOUDFLARED_STATE_PATH,
  type CloudflaredState,
  type CloudflaredTunnelRecord,
  clearCloudflaredState,
  findTunnelRecord,
  isValidConfigPath,
  isValidHostname,
  isValidTunnelName,
  isValidTunnelUuid,
  listTunnelRecords,
  readCloudflaredState,
  sameTunnelRecord,
  serializeCloudflaredState,
  startTimeDigits,
  withCloudflaredStateLock,
  withTunnelRecord,
  withoutTunnelRecord,
  writeCloudflaredState,
} from "../cloudflare/state.ts";
import {
  CloudflaredError,
  type Tunnel,
  createTunnel,
  credentialsPath,
  deleteTunnel,
  findTunnelByName,
  routeDns,
  tunnelConnectionCount,
} from "../cloudflare/tunnel.ts";
import { CONFIG_DIR, SERVICES_MANIFEST_PATH } from "../config.ts";
import { isEmbeddedHome } from "../embedded-home.ts";
import {
  EXPOSE_STATE_PATH,
  type ExposeState,
  validateExposeState,
  writeExposeState,
} from "../expose-state.ts";
import {
  type ReadStartTimeFn,
  formatRefuseNoStartTime,
  formatRefuseStartTimeMismatch,
  readProcessStartTime,
  readRegularFileNoFollow,
  readRegularFileNoFollowResult,
  sanitizeLogLine,
  unlinkNoFollow,
} from "../fs-trust.ts";
import { HUB_DEFAULT_PORT, readHubPort } from "../hub-control.ts";
import { deriveHubOrigin } from "../hub-origin.ts";
import { HUB_UNIT_DEFAULT_PORT } from "../hub-unit.ts";
import type { AliveFn } from "../process-state.ts";
import { readManifestLenient } from "../services-manifest.ts";
import { type Runner, defaultRunner } from "../tailscale/run.ts";
import { clearVaultHubOrigin } from "../vault-hub-origin-env.ts";
import type { VaultAuthStatus } from "../vault/auth-status.ts";
import { printPublic2FAWarning } from "./expose-2fa-warning.ts";
import {
  type ExposeSupervisorOpts,
  type ResolvedExposeSupervisor,
  ensureHubUnitForExpose,
  resolveExposeSupervisor,
  restartHubDependentViaSupervisor,
} from "./expose-supervisor.ts";

export { isValidHostname, isValidTunnelName, startTimeDigits };

const AUTH_DOC_URL =
  "https://github.com/ParachuteComputer/parachute-vault/blob/main/docs/auth-model.md";

/**
 * Best-effort "is this module registered in services.json?" check, used only
 * for the courtesy note in the Cloudflare expose path (hub#564). Uses the
 * LENIENT manifest reader on purpose: the strict `readManifest` can reject an
 * older manifest shape (the #564 diagnostic — a manifest written by 0.6.3-era
 * registration that the strict reader bounced), and a courtesy note must never
 * throw. Any read error is swallowed and treated as "not installed".
 */
function serviceInstalled(manifestPath: string, name: string): boolean {
  try {
    return readManifestLenient(manifestPath).services.some((s) => s.name === name);
  } catch {
    return false;
  }
}

/** A connector this process just started, held by its child-process handle. */
export interface SpawnedConnector {
  pid: number;
  /**
   * Kill it through the handle, never by PID number, and wait for it to exit.
   * Uses SIGKILL: a connector this new has no open requests to drain.
   */
  stop(): Promise<void>;
}

export interface CloudflaredSpawner {
  spawn(cmd: readonly string[], logFile: string, opts?: { allowedRoot?: string }): SpawnedConnector;
}

export const defaultCloudflaredSpawner: CloudflaredSpawner = {
  spawn(cmd, logFile, opts) {
    const fd = openAppendNoFollowWithDirs(logFile, 0o600, opts);
    // Inherit env so cloudflared sees HOME (where it reads ~/.cloudflared/),
    // PATH, etc. Bun.spawn defaults to empty env — see api-modules-ops.ts.
    try {
      const proc = Bun.spawn([...cmd], {
        stdio: ["ignore", fd, fd],
        env: process.env,
      });
      proc.unref();
      return {
        pid: proc.pid,
        async stop() {
          // Unref'd above; without this the CLI could exit before the child does.
          proc.ref();
          proc.kill("SIGKILL");
          await proc.exited;
        },
      };
    } finally {
      try {
        closeSync(fd);
      } catch {}
    }
  },
};

export type KillFn = (pid: number, signal: NodeJS.Signals | number) => void;

const defaultKill: KillFn = (pid, signal) => {
  process.kill(pid, signal);
};

export type AliveProbeResult = "alive" | "dead" | "eperm";

function errnoCode(err: unknown): string | undefined {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === "string" && code.length > 0 ? code : undefined;
}

function isEsrch(err: unknown): boolean {
  return errnoCode(err) === "ESRCH";
}

function isEperm(err: unknown): boolean {
  return errnoCode(err) === "EPERM";
}

/**
 * Probe liveness without collapsing `EPERM` into "dead": only `ESRCH` means
 * the process is gone. Any unexpected error fails closed as `"alive"`.
 */
export function defaultProbeAlive(pid: number, killFn: KillFn = defaultKill): AliveProbeResult {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return "dead";
  try {
    killFn(pid, 0);
    return "alive";
  } catch (err) {
    if (isEsrch(err)) return "dead";
    if (isEperm(err)) return "eperm";
    return "alive";
  }
}

/**
 * cloudflared flags that take a value, without their dashes. A value flag missing
 * here can hide a connector from the sweep, so keep the list complete.
 */
const CLOUDFLARED_VALUE_FLAGS = new Set([
  "config",
  "autoupdate-freq",
  "logfile",
  "log-directory",
  "log-format-output",
  "loglevel",
  "transport-loglevel",
  "proto-loglevel",
  "trace-output",
  "output",
  "metrics",
  "metrics-update-freq",
  "pidfile",
  "origincert",
  "credentials-file",
  "cred-file",
  "credentials-contents",
  "token",
  "token-file",
  "name",
  "n",
  "url",
  "hostname",
  "id",
  "lb-pool",
  "api-url",
  "region",
  "edge",
  "edge-ip-version",
  "edge-bind-address",
  "cacert",
  "protocol",
  "p",
  "tag",
  "label",
  "features",
  "F",
  "retries",
  "grace-period",
  "ha-connections",
  "heartbeat-interval",
  "heartbeat-count",
  "max-edge-addr-retries",
  "dial-edge-timeout",
  "rpc-timeout",
  "write-stream-timeout",
  "quic-connection-level-flow-control-limit",
  "quic-stream-level-flow-control-limit",
  "compression-quality",
  "max-active-flows",
  "icmpv4-src",
  "icmpv6-src",
  "dns-resolver-addrs",
  "management-hostname",
  "service-op-ip",
  "unix-socket",
  "origin-server-name",
  "origin-ca-pool",
  "http-host-header",
  "proxy-connect-timeout",
  "proxy-connection-timeout",
  "proxy-expect-continue-timeout",
  "allowed-mail",
  "proxy-tls-timeout",
  "proxy-tcp-keepalive",
  "proxy-keepalive-connections",
  "proxy-keepalive-timeout",
  "proxy-address",
  "proxy-port",
  "proxy-dns-port",
  "proxy-dns-address",
  "proxy-dns-upstream",
  "proxy-dns-max-upstream-conns",
  "proxy-dns-bootstrap",
]);

/**
 * Exact argv matcher for a running `cloudflared ... tunnel ... run` connector
 * serving `tunnelUuid` (when an explicit tunnel positional argument follows
 * `run`, even alongside `--config`) or `configPath` (when no positional tunnel
 * argument is given). The positional may be the tunnel's UUID or its name.
 * Skips leading global flags before `tunnel`. Only flags known to take a value
 * consume the next token; `--flag=value` forms are skipped, and bare unknown
 * flags are treated as boolean so they never swallow a positional subcommand or
 * another tunnel's name. Never uses substring matching.
 */
export function matchesCloudflaredArgv(
  argv: readonly string[],
  tunnelUuid: string,
  configPath: string,
  tunnelName = "",
): boolean {
  if (argv.length < 3) return false;
  if (basename(argv[0]!) !== "cloudflared") return false;
  const isThisTunnel = (tok: string | undefined): boolean =>
    tok !== undefined && tok.length > 0 && (tok === tunnelUuid || tok === tunnelName);

  let seenTunnel = false;
  let seenRun = false;
  const configValues: string[] = [];
  const positionalsAfterRun: string[] = [];
  let endOfFlags = false;

  for (let i = 1; i < argv.length; i++) {
    const tok = argv[i]!;
    if (!endOfFlags && tok === "--") {
      endOfFlags = true;
      continue;
    }
    if (!endOfFlags && tok.startsWith("-") && tok.length > 1) {
      // Go's flag parser reads `-flag` and `--flag` alike.
      const body = tok.replace(/^--?/, "");
      const eq = body.indexOf("=");
      const name = eq === -1 ? body : body.slice(0, eq);
      let value = eq === -1 ? undefined : body.slice(eq + 1);
      if (value === undefined && CLOUDFLARED_VALUE_FLAGS.has(name)) {
        value = argv[++i];
        if (value === undefined) return false;
      }
      if (name === "config" && value !== undefined) configValues.push(value);
      continue;
    }
    if (!seenTunnel) {
      if (tok === "tunnel") {
        seenTunnel = true;
        continue;
      }
      return false;
    }
    if (!seenRun) {
      if (tok === "run") {
        seenRun = true;
        continue;
      }
      // Another tunnel subcommand (list, info, route, delete, etc.).
      return false;
    }
    positionalsAfterRun.push(tok);
  }

  if (!seenTunnel || !seenRun) return false;
  if (positionalsAfterRun.length > 0) {
    return isThisTunnel(positionalsAfterRun[0]);
  }
  if (configValues.length > 1) return false;
  if (configValues.length === 1) {
    return configPath.length > 0 && configValues[0] === configPath;
  }
  return false;
}

function readLinuxProcCmdline(pid: number): string[] | undefined {
  const raw = readRegularFileNoFollow(`/proc/${pid}/cmdline`, { maxBytes: 64 * 1024 });
  if (raw === null) return undefined;
  const parts = raw.split("\0");
  while (parts.length > 0 && parts[parts.length - 1] === "") parts.pop();
  return parts.length > 0 ? parts : undefined;
}

function parseMacPsArgv(cmdline: string, configPath: string): string[] {
  let work = cmdline.trim();
  if (!work) return [];

  const replacements = new Map<string, string[]>();
  const makeSentinel = (idx: number) => `\0CFTOK${idx}\0`;
  let nextIdx = 0;

  if (configPath.length > 0 && /\s/.test(configPath)) {
    for (const prefix of ["--config ", "--config="]) {
      const needle = `${prefix}${configPath}`;
      let start = 0;
      while (true) {
        const pos = work.indexOf(needle, start);
        if (pos === -1) break;
        const beforeOk = pos === 0 || /\s/.test(work[pos - 1]!);
        const end = pos + needle.length;
        const afterOk = end === work.length || /\s/.test(work[end]!);
        if (beforeOk && afterOk) {
          const sentinel = makeSentinel(nextIdx++);
          replacements.set(
            sentinel,
            prefix === "--config " ? ["--config", configPath] : [`--config=${configPath}`],
          );
          work = `${work.slice(0, pos)}${sentinel}${work.slice(end)}`;
          start = pos + sentinel.length;
        } else {
          start = pos + 1;
        }
      }
    }
  }

  const out: string[] = [];
  for (const tok of work.split(/\s+/).filter(Boolean)) {
    const expanded = replacements.get(tok);
    if (expanded) out.push(...expanded);
    else out.push(tok);
  }
  return out;
}

/**
 * The live argv of one process, for `matchesCloudflaredArgv`. macOS `ps` joins
 * the arguments with spaces, so `configPath` is used to keep a path that has
 * spaces in one piece. Never printed: arguments may hold credentials.
 */
export function readProcessArgv(
  pid: number,
  configPath: string,
  opts: { platform?: NodeJS.Platform; spawnSyncImpl?: typeof spawnSync } = {},
): string[] | undefined {
  const platform = opts.platform ?? process.platform;
  if (platform === "linux") return readLinuxProcCmdline(pid);
  if (platform !== "darwin") return undefined;
  // `-ww`: without it ps may cut the line to the terminal's width.
  const res = (opts.spawnSyncImpl ?? spawnSync)("ps", ["-ww", "-o", "args=", "-p", String(pid)], {
    encoding: "utf8",
    timeout: 2000,
    env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
  });
  if (res.status !== 0 || typeof res.stdout !== "string") return undefined;
  const argv = parseMacPsArgv(res.stdout, configPath);
  return argv.length > 0 ? argv : undefined;
}

function defaultListProcPids(): number[] {
  const pids: number[] = [];
  for (const entry of readdirSync("/proc")) {
    if (/^\d+$/.test(entry)) pids.push(Number(entry));
  }
  return pids;
}

/**
 * Find the PIDs of every running `cloudflared` connector serving THIS tunnel
 * using exact argv matching (never substring matching).
 *   - Linux: `pgrep -af cloudflared` + NUL-split `/proc/<pid>/cmdline` (falls
 *     back to direct `/proc` scan when `pgrep` returns `ENOENT`)
 *   - macOS: `LC_ALL=C TZ=UTC ps -axo pid=,command=` (exact `argv[0]`)
 */
export type ConnectorPidsFn = (
  tunnelUuid: string,
  configPath: string,
  tunnelName?: string,
) => number[];

export class CloudflaredSweepError extends Error {
  override name = "CloudflaredSweepError";
}

export function findConnectorPids(
  tunnelUuid: string,
  configPath: string,
  deps: {
    platform?: NodeJS.Platform;
    spawnSyncImpl?: typeof spawnSync;
    readCmdline?: (pid: number) => string[] | undefined;
    listProcPids?: () => number[];
    env?: NodeJS.ProcessEnv;
    selfPid?: number;
    tunnelName?: string;
  } = {},
): number[] {
  const platform = deps.platform ?? process.platform;
  const runSpawn = deps.spawnSyncImpl ?? spawnSync;
  const selfPid = deps.selfPid ?? process.pid;

  if (platform === "linux") {
    const readCmdline = deps.readCmdline ?? readLinuxProcCmdline;
    const result = runSpawn("pgrep", ["-af", "cloudflared"], {
      encoding: "utf8",
      timeout: 2000,
    });
    if (result.error) {
      if (errnoCode(result.error) === "ENOENT") {
        const listProcPids = deps.listProcPids ?? defaultListProcPids;
        let procPids: number[];
        try {
          procPids = listProcPids();
        } catch (procErr) {
          throw new CloudflaredSweepError(
            `pgrep is not installed (install procps) and /proc scan failed: ${procErr instanceof Error ? procErr.message : String(procErr)}`,
          );
        }
        const pids: number[] = [];
        for (const pid of procPids) {
          if (!Number.isSafeInteger(pid) || pid <= 1 || pid > 0x7fffffff || pid === selfPid)
            continue;
          const argv = readCmdline(pid);
          if (!argv) continue;
          if (matchesCloudflaredArgv(argv, tunnelUuid, configPath, deps.tunnelName)) {
            pids.push(pid);
          }
        }
        return pids;
      }
      throw new CloudflaredSweepError(`pgrep failed: ${result.error.message}`);
    }
    if (result.status === 1) return [];
    if (result.status !== 0 || typeof result.stdout !== "string") {
      throw new CloudflaredSweepError(
        `pgrep exited ${String(result.status)}: ${typeof result.stderr === "string" ? result.stderr.trim() : ""}`,
      );
    }
    const pids: number[] = [];
    for (const line of result.stdout.split("\n")) {
      const match = /^\s*(\d+)\s+/.exec(line);
      if (!match) continue;
      const pid = Number(match[1]);
      if (!Number.isSafeInteger(pid) || pid <= 1 || pid > 0x7fffffff || pid === selfPid) continue;
      const argv = readCmdline(pid);
      if (!argv) continue;
      if (matchesCloudflaredArgv(argv, tunnelUuid, configPath, deps.tunnelName)) {
        pids.push(pid);
      }
    }
    return pids;
  }

  if (platform === "darwin") {
    const baseEnv = deps.env ?? process.env;
    const result = runSpawn("ps", ["-axo", "pid=,command="], {
      encoding: "utf8",
      timeout: 2000,
      env: { ...baseEnv, LC_ALL: "C", TZ: "UTC" },
    });
    if (result.error) {
      throw new CloudflaredSweepError(`ps failed: ${result.error.message}`);
    }
    if (result.status !== 0 || typeof result.stdout !== "string") {
      throw new CloudflaredSweepError(
        `ps exited ${String(result.status)}: ${typeof result.stderr === "string" ? result.stderr.trim() : ""}`,
      );
    }
    const pids: number[] = [];
    for (const line of result.stdout.split("\n")) {
      const match = /^\s*(\d+)\s+(.*)$/.exec(line);
      if (!match) continue;
      const pid = Number(match[1]);
      if (!Number.isSafeInteger(pid) || pid <= 1 || pid > 0x7fffffff || pid === selfPid) continue;
      const argv = parseMacPsArgv(match[2]!, configPath);
      if (matchesCloudflaredArgv(argv, tunnelUuid, configPath, deps.tunnelName)) {
        pids.push(pid);
      }
    }
    return pids;
  }

  return [];
}

export const defaultConnectorPids: ConnectorPidsFn = (tunnelUuid, configPath, tunnelName) =>
  findConnectorPids(tunnelUuid, configPath, tunnelName !== undefined ? { tunnelName } : {});

/**
 * Resolve a hostname to its A/AAAA addresses. Returns [] when the name doesn't
 * resolve (NXDOMAIN, SERVFAIL, no records yet) — the signal the DNS
 * self-diagnosis keys on. Injectable so tests drive each case (unresolved /
 * Cloudflare / non-Cloudflare) deterministically.
 */
export type ResolveHostFn = (hostname: string) => Promise<string[]>;

export const defaultResolveHost: ResolveHostFn = async (hostname) => {
  try {
    // Bun.dns ships with the runtime; `node:dns/promises` is equally fine but
    // Bun.dns.lookup returns both families in one call. `all: true` gives every
    // record so a partially-propagated name still surfaces an address.
    const records = await Bun.dns.lookup(hostname, { family: 0 });
    return records.map((r) => r.address).filter((a) => typeof a === "string" && a.length > 0);
  } catch {
    return [];
  }
};

/**
 * Cloudflare's published anycast IPv4 ranges (the proxy edge). A proxied
 * (orange-cloud) record — which is what `cloudflared tunnel route dns` creates
 * — resolves to one of these. If the hostname resolves to something *outside*
 * these ranges, it's almost certainly shadowed: a Pages project, an A record,
 * or a grey-cloud CNAME pointing elsewhere. We keep the list to the v4 ranges
 * (the common case) and treat any IPv6 in Cloudflare's 2606:4700::/32 block as
 * Cloudflare too. Source: https://www.cloudflare.com/ips/ (stable for years).
 */
const CLOUDFLARE_V4_RANGES: ReadonlyArray<readonly [string, number]> = [
  ["173.245.48.0", 20],
  ["103.21.244.0", 22],
  ["103.22.200.0", 22],
  ["103.31.4.0", 22],
  ["141.101.64.0", 18],
  ["108.162.192.0", 18],
  ["190.93.240.0", 20],
  ["188.114.96.0", 20],
  ["197.234.240.0", 22],
  ["198.41.128.0", 17],
  ["162.158.0.0", 15],
  ["104.16.0.0", 13],
  ["104.24.0.0", 14],
  ["172.64.0.0", 13],
  ["131.0.72.0", 22],
];

function ipv4ToInt(ip: string): number | undefined {
  const parts = ip.split(".");
  if (parts.length !== 4) return undefined;
  let n = 0;
  for (const part of parts) {
    const octet = Number.parseInt(part, 10);
    if (!Number.isInteger(octet) || octet < 0 || octet > 255) return undefined;
    n = n * 256 + octet;
  }
  return n >>> 0;
}

/** True if any resolved address belongs to Cloudflare's edge. */
export function looksLikeCloudflare(addresses: readonly string[]): boolean {
  for (const addr of addresses) {
    // IPv6: Cloudflare's edge lives in 2606:4700::/32.
    if (addr.includes(":")) {
      if (addr.toLowerCase().startsWith("2606:4700")) return true;
      continue;
    }
    const ipInt = ipv4ToInt(addr);
    if (ipInt === undefined) continue;
    for (const [base, bits] of CLOUDFLARE_V4_RANGES) {
      const baseInt = ipv4ToInt(base);
      if (baseInt === undefined) continue;
      const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
      if ((ipInt & mask) === (baseInt & mask)) return true;
    }
  }
  return false;
}

/**
 * Poll for the spawned connector establishing a live edge connection, bounded
 * by `timeoutMs` (#593). Resolves true the first time `cloudflared tunnel
 * info` reports ≥1 connector connection; false when the budget elapses with
 * none. The pid existing is NOT proof of connection — the field repro had a
 * live pid crash-looping on a missing creds file, every request returning
 * Cloudflare error 1033. This is the loud verification that turns that silent
 * false-success into an actionable failure.
 *
 * Injectable so tests drive both branches deterministically without a real
 * cloudflared. Production uses `defaultVerifyConnection` (a bounded
 * `tunnelConnectionCount` poll).
 */
export type VerifyConnectionFn = (args: {
  runner: Runner;
  tunnelName: string;
  timeoutMs: number;
  pollMs: number;
  sleep: (ms: number) => Promise<void>;
}) => Promise<boolean>;

export const defaultVerifyConnection: VerifyConnectionFn = async ({
  runner,
  tunnelName,
  timeoutMs,
  pollMs,
  sleep,
}) => {
  const deadline = Date.now() + timeoutMs;
  // Probe immediately, then poll until a connector registers or the budget
  // elapses. `tunnelConnectionCount` swallows its own CLI/parse errors → 0, so
  // a not-yet-ready connector just costs another poll. Worst case is roughly
  // ceil(timeoutMs / pollMs) iterations (each = one `cloudflared tunnel info`
  // call + one sleep) before the deadline check returns false — with the
  // production defaults (25_000 / 1_000) that's ~25 probes over ~25s.
  for (;;) {
    if ((await tunnelConnectionCount(runner, tunnelName)) > 0) return true;
    if (Date.now() >= deadline) return false;
    await sleep(pollMs);
  }
};

export interface ExposeCloudflareOpts {
  runner?: Runner;
  spawner?: CloudflaredSpawner;
  alive?: AliveFn;
  kill?: KillFn;
  /**
   * Find every running cloudflared connector PID serving this tunnel (by UUID
   * or config-path match). Used to sweep orphan connectors before spawning a
   * fresh one (hub#487). Tests inject a stub; production uses
   * `defaultConnectorPids` (`pgrep -af cloudflared` + `/proc/<pid>/cmdline` on
   * Linux, `LC_ALL=C TZ=UTC ps -axo pid=,command=` on macOS).
   */
  connectorPids?: ConnectorPidsFn;
  /**
   * Install/remove the reboot-persistent connector OS service (launchd on
   * macOS, systemd on Linux). Injectable so tests drive the install/remove
   * without touching real launchctl/systemctl or `~/Library/LaunchAgents`.
   * Defaults: the up-path installs (falls back to a transient `proc.unref()`
   * connector when the tool is absent); the off / legacy-sweep paths remove.
   * Tests inject fakes to assert the generated service file + command sequence.
   */
  installService?: (args: {
    tunnelName: string;
    configPath: string;
    logPath: string;
  }) => InstallResult;
  removeService?: (args: { tunnelName: string }) => RemoveResult;
  /**
   * Read the live main PID of the installed connector service (read-only).
   * Defaults to `readConnectorServicePid` in production; inert `() => undefined`
   * when a test injects a fake `spawner` without `connectorServiceDeps`.
   * `"unknown"` means the service manager could not be asked or gave no clear answer.
   */
  readServicePid?: (args: { tunnelName: string; timeoutMs?: number }) => ServicePid;
  /**
   * Live start-time reader for exact `(pid, startTime)` verification before any
   * signal and for recording start times (defaults to `readProcessStartTime`).
   */
  readStartTime?: ReadStartTimeFn;
  /**
   * Best-effort process-name reader for refusal messages (defaults to
   * `readProcessName`; arguments are never printed because they may hold
   * credentials).
   */
  readCommand?: (pid: number) => string | undefined;
  /**
   * Live argv of a process (defaults to `readProcessArgv`). Checked before any
   * SIGTERM: the process must be a cloudflared connector for the recorded tunnel.
   * A test that injects a fake `kill` but not this has made-up PIDs with no argv,
   * so there the check passes. Code that signals real processes never sets `kill`.
   */
  readArgv?: (pid: number, configPath: string) => string[] | undefined;
  /**
   * Explicit operator authorization to signal an unrecorded orphan cloudflared
   * connector with this exact PID, only when its live start time can be read
   * and still matches under the state lock immediately before signalling.
   * Never overrides a missing, unreadable, or mismatched start time on a
   * recorded connector.
   */
  forcePid?: number;
  /**
   * Override the side-effect deps the default install/remove implementations
   * use (platform, getuid, fs, run). Only consulted when `installService` /
   * `removeService` aren't injected directly. Lets a test pin `platform` /
   * `getuid` while still exercising the real install/remove logic.
   */
  connectorServiceDeps?: ConnectorServiceDeps;
  /**
   * Resolve a hostname to its addresses, for the post-route DNS self-diagnosis
   * (hub#487). Returns the resolved IPs (empty when NXDOMAIN / not yet live).
   * Best-effort and non-fatal — a failure to resolve never blocks the expose.
   * Tests inject a stub; production uses `defaultResolveHost` (Bun DNS).
   */
  resolveHost?: ResolveHostFn;
  /**
   * Verify the spawned connector actually established an edge connection
   * before claiming "✓ Cloudflare tunnel up" (#593). Production polls
   * `cloudflared tunnel info` for a live connector (bounded). Tests inject a
   * stub to drive the success / timeout branches without a real cloudflared.
   * Returns true once at least one connection is live, false on timeout.
   * Default policy mirrors `connectorPids`/`resolveHost`: when a test injects a
   * stub `spawner` (and no explicit seam), default to an inert "connected"
   * stub so existing stub-spawner suites don't have to model the probe.
   */
  verifyConnection?: VerifyConnectionFn;
  /** Connection-verify budget in ms (default 25_000). */
  verifyTimeoutMs?: number;
  /** Poll interval for the connection-verify probe in ms (default 1_000). */
  verifyPollMs?: number;
  /** Sleep between connection-verify polls. Tests pin to a no-op. */
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
  manifestPath?: string;
  statePath?: string;
  /**
   * Path to `expose-state.json` — the shared cross-provider expose record the
   * Tailscale path also writes (`expose.ts`). Distinct from `statePath`
   * (cloudflared-state.json, the per-tunnel process record). The cloudflare
   * up-path writes this so downstream consumers (`resolveAdminUrl` in init,
   * `resolveHubOrigin` in lifecycle / auth) see the public URL instead of
   * loopback; the off-path clears it. Defaults to `EXPOSE_STATE_PATH`.
   */
  exposeStatePath?: string;
  /**
   * Tunnel name targeted by this invocation. The up-path defaults to a
   * per-hostname derived name (`deriveTunnelName(hostname)`) so each machine
   * gets its own tunnel and account-wide tunnels don't collide across boxes
   * (#491). Override to pin a specific name (e.g. multiple tunnels on one
   * box, #32). The off-path resolves the name from `cloudflared-state.json`
   * when omitted (it has no hostname to derive from).
   */
  tunnelName?: string;
  /**
   * Path to the cloudflared config.yml this invocation writes. Defaults to
   * the per-tunnel layout `~/.parachute/cloudflared/<tunnelName>/config.yml`.
   */
  configPath?: string;
  /**
   * Path to the log file the spawned cloudflared appends to. Defaults to
   * the per-tunnel layout `~/.parachute/cloudflared/<tunnelName>/cloudflared.log`.
   */
  logPath?: string;
  /** Override `~/.cloudflared` for tests and `$HOME`-free environments. */
  cloudflaredHome?: string;
  /**
   * Config root for hub PID / port / log files. Defaults to `~/.parachute`.
   * Threaded through so cloudflared's ingress target stays in sync with where
   * the hub actually bound.
   */
  configDir?: string;
  /**
   * Override the public hub origin (the `iss` claim baked into the OAuth
   * issuer). Mirrors the Tailscale path — when set, this URL is what the
   * hub advertises rather than the cloudflared hostname.
   */
  hubOrigin?: string;
  /**
   * Skip ensuring the hub unit. Tests flip this on and pre-seed
   * `<configDir>/hub/run/hub.port` so `readHubPort` can resolve the
   * cloudflared target without a live hub. Production always leaves this off so
   * the bringup ensures the hub unit is up.
   */
  skipHub?: boolean;
  now?: () => Date;
  /**
   * Override `~/.parachute/vault` for the 2FA-enrollment probe. Tests
   * point at a tmp dir; production omits and the probe defaults to the
   * resolved vault home. (#186)
   */
  vaultHome?: string;
  /**
   * Pre-computed vault auth status, primarily for tests. When set,
   * `printPublic2FAWarning` consults this instead of reading
   * `<vaultHome>/config.yaml` from disk. (#186)
   */
  vaultAuthStatus?: VaultAuthStatus;
  /**
   * Supervisor-path seams (design §4.3) — the ONLY runtime as of Phase 5b.
   * "ensure the hub" ensures the UNIT is up (not a detached spawn), and the
   * post-route vault restart drives the running Supervisor over the loopback
   * module-ops API (re-injecting the new public origin + firing the operator-
   * token / vault `.env` self-heal). The cloudflared CONNECTOR unit is
   * unchanged — it already installs/removes its own ManagedUnit
   * (`installConnectorService` / `removeConnectorService`), independent of the
   * hub's lifecycle.
   *
   * Production CLI dispatch passes `supervisor: {}` so the real
   * `isHubUnitInstalled` probe resolves the seams; tests inject the seams they
   * want to assert.
   */
  supervisor?: ExposeSupervisorOpts;
}

interface Resolved {
  runner: Runner;
  spawner: CloudflaredSpawner;
  platform: NodeJS.Platform;
  hasCustomAlive: boolean;
  alive: AliveFn;
  kill: KillFn;
  connectorPids: ConnectorPidsFn;
  installService: (args: {
    tunnelName: string;
    configPath: string;
    logPath: string;
  }) => InstallResult;
  removeService: (args: { tunnelName: string }) => RemoveResult;
  readServicePid: (args: { tunnelName: string; timeoutMs?: number }) => ServicePid;
  readStartTime: ReadStartTimeFn;
  readCommand: (pid: number) => string | undefined;
  readArgv: (pid: number, configPath: string) => string[] | undefined;
  forcePid: number | undefined;
  resolveHost: ResolveHostFn;
  verifyConnection: VerifyConnectionFn;
  verifyTimeoutMs: number;
  verifyPollMs: number;
  sleep: (ms: number) => Promise<void>;
  log: (line: string) => void;
  manifestPath: string;
  statePath: string;
  exposeStatePath: string;
  tunnelName: string;
  explicitTunnelName: boolean;
  configPath: string;
  logPath: string;
  cloudflaredHome: string;
  configDir: string;
  hubOrigin: string | undefined;
  skipHub: boolean;
  now: () => Date;
  vaultHome: string | undefined;
  vaultAuthStatus: VaultAuthStatus | undefined;
  sup: ResolvedExposeSupervisor;
}

/**
 * Resolve options into the fully-defaulted `Resolved` shape.
 *
 * `tunnelNameDefault` is the fallback tunnel name when the caller didn't pass
 * an explicit `opts.tunnelName`. The up-path passes `deriveTunnelName(hostname)`
 * so each machine/hostname gets its OWN dedicated tunnel (#491) — sharing one
 * account-wide tunnel across boxes collides their connectors. An explicit
 * `--tunnel-name` always wins (operators can override). The off-path has no
 * hostname to derive from, so it resolves the name from state before calling
 * in (see `exposeCloudflareOff`) and only relies on this default as a last
 * resort.
 */
function resolve(opts: ExposeCloudflareOpts, tunnelNameDefault: string): Resolved {
  const tunnelName = opts.tunnelName ?? tunnelNameDefault;
  const configDir = opts.configDir ?? CONFIG_DIR;
  // Derive per-tunnel config/log paths from the *resolved* configDir, not the
  // real `CONFIG_DIR`. When a test threads a tmp `configDir` but omits explicit
  // `configPath`/`logPath`, this keeps the derived files inside the tmp dir
  // instead of writing fixtures into the operator's real ~/.parachute.
  const paths = cloudflaredPathsFor(tunnelName, configDir);
  return {
    runner: opts.runner ?? defaultRunner,
    spawner: opts.spawner ?? defaultCloudflaredSpawner,
    platform: opts.connectorServiceDeps?.platform ?? process.platform,
    hasCustomAlive: opts.alive !== undefined,
    alive: opts.alive ?? ((pid) => defaultProbeAlive(pid) !== "dead"),
    kill: opts.kill ?? defaultKill,
    // Defaulting policy mirrors lifecycle's startReadyMs (hub#487): the real
    // implementations shell out (`pgrep`/`ps`) / hit the network (DNS). When a test
    // injects a fake `spawner` but no explicit seam, fall back to inert stubs
    // (no orphans found; "resolves at Cloudflare" → no DNS warning) so suites
    // stay deterministic and offline. Production (no spawner override) always
    // gets the real argv-checked sweep + DNS diagnosis.
    connectorPids:
      opts.connectorPids ?? (opts.spawner === undefined ? defaultConnectorPids : () => []),
    // Reboot-persistent connector seam. Defaulting policy mirrors
    // `connectorPids`/`resolveHost`: when a test injects a stub `spawner` (and
    // no explicit service seam), default to an inert "fallback" so existing
    // stub-spawner suites keep exercising the transient-spawn path without
    // touching real launchctl/systemctl. Production (no spawner override) gets
    // the real install/remove/readServicePid.
    installService:
      opts.installService ??
      (opts.spawner === undefined || opts.connectorServiceDeps !== undefined
        ? (args) =>
            installConnectorService({
              ...args,
              ...(opts.connectorServiceDeps !== undefined
                ? { deps: opts.connectorServiceDeps }
                : {}),
            })
        : () => ({
            outcome: "fallback",
            messages: [],
          })),
    removeService:
      opts.removeService ??
      (opts.spawner === undefined || opts.connectorServiceDeps !== undefined
        ? (args) =>
            removeConnectorService({
              ...args,
              ...(opts.connectorServiceDeps !== undefined
                ? { deps: opts.connectorServiceDeps }
                : {}),
            })
        : () => ({ removed: false, messages: [] })),
    readServicePid:
      opts.readServicePid ??
      (opts.spawner === undefined || opts.connectorServiceDeps !== undefined
        ? (args) =>
            readConnectorServicePid({
              ...args,
              ...(opts.connectorServiceDeps !== undefined
                ? { deps: opts.connectorServiceDeps }
                : {}),
            })
        : () => undefined),
    readStartTime: (pid) => startTimeDigits((opts.readStartTime ?? readProcessStartTime)(pid)),
    readCommand: opts.readCommand ?? readProcessName,
    readArgv:
      opts.readArgv ??
      (opts.kill === undefined
        ? readProcessArgv
        : (_pid, configPath) => ["cloudflared", "tunnel", "--config", configPath, "run"]),
    forcePid: opts.forcePid,
    resolveHost:
      opts.resolveHost ??
      (opts.spawner === undefined ? defaultResolveHost : async () => ["104.16.0.1"]),
    // Connection-verify seam (#593). Same defaulting policy as
    // `connectorPids`/`resolveHost`: when a test injects a stub `spawner` (and
    // no explicit seam), default to an inert "connected" stub so existing
    // stub-spawner suites don't have to model the `tunnel info` probe.
    // Production (no spawner override) gets the real bounded poll.
    verifyConnection:
      opts.verifyConnection ??
      (opts.spawner === undefined ? defaultVerifyConnection : async () => true),
    verifyTimeoutMs: opts.verifyTimeoutMs ?? 25_000,
    verifyPollMs: opts.verifyPollMs ?? 1_000,
    sleep: opts.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
    log: opts.log ?? ((line) => console.log(line)),
    manifestPath: opts.manifestPath ?? SERVICES_MANIFEST_PATH,
    statePath: opts.statePath ?? CLOUDFLARED_STATE_PATH,
    exposeStatePath: opts.exposeStatePath ?? EXPOSE_STATE_PATH,
    tunnelName,
    explicitTunnelName: opts.tunnelName !== undefined,
    configPath: opts.configPath ?? paths.configPath,
    logPath: opts.logPath ?? paths.logPath,
    cloudflaredHome: opts.cloudflaredHome ?? DEFAULT_CLOUDFLARED_HOME,
    configDir,
    hubOrigin: opts.hubOrigin,
    skipHub: opts.skipHub ?? false,
    now: opts.now ?? (() => new Date()),
    vaultHome: opts.vaultHome,
    vaultAuthStatus: opts.vaultAuthStatus,
    sup: resolveExposeSupervisor(opts.supervisor),
  };
}

function printAuthGuidance(log: (line: string) => void, vaultUrl: string): void {
  log("");
  log("Security: your vault is auth-gated by default, and this exposure does not");
  log("change that. Anyone who hits the URL has to clear the auth gate before");
  log("they can read or write.");
  log("");
  log("Pick the path that matches how you'll reach it:");
  log("");
  log("  Humans (claude.ai / ChatGPT connectors, browser):");
  log("    parachute user password             # set a STRONG owner password");
  log("    parachute user 2fa enroll           # add a second factor (recommended)");
  log("    #  (or set 2FA up in the browser at /account/2fa for a scannable QR)");
  log("    then point your connector at:");
  log(`    ${vaultUrl}`);
  log("");
  log("  Scripts / machines (hub-issued JWT — set the owner password first):");
  log("    parachute keys new <name> --vault <vault> --can read   # or --can write");
  log("    Authorization: Bearer <hub-jwt>     # attach the printed token to every request");
  log("    (or: Admin → Vaults → Connect mints one and shows the header for you)");
  log("");
  log("The owner password gates both paths — browser sign-in and minting tokens.");
  log("Full auth reference:");
  log(`  ${AUTH_DOC_URL}`);
}

/**
 * Best-effort registrable-zone guess: the last two labels of the hostname
 * (`vault.example.com` → `example.com`, `gitcoin.parachute.computer` →
 * `parachute.computer`). This is a heuristic — multi-label public suffixes
 * (`foo.co.uk`) would guess `co.uk` — but it's only used to phrase the
 * `dig +short <zone> NS` remedy, where being off by a label is a harmless
 * nudge. We don't ship a full public-suffix list for one warning string.
 */
function guessZone(hostname: string): string {
  const labels = hostname.split(".").filter((l) => l.length > 0);
  if (labels.length <= 2) return hostname;
  return labels.slice(-2).join(".");
}

/**
 * Non-fatal post-route DNS diagnosis. Resolves `hostname` and warns when the
 * result looks wrong — see the call site for the two symptoms this addresses.
 * Never throws (resolveHost swallows its own errors) and never changes the
 * exit code; the worst case is no output.
 */
async function diagnoseDns(hostname: string, r: Resolved): Promise<void> {
  const zone = guessZone(hostname);
  const addresses = await r.resolveHost(hostname);
  if (addresses.length === 0) {
    r.log("");
    r.log(`⚠ DNS isn't live yet for ${hostname}.`);
    r.log(`  If ${zone} is a new Cloudflare zone, its nameservers may not be switched at your`);
    r.log("  registrar yet. Check with:");
    r.log(`    dig +short ${zone} NS          # should list *.ns.cloudflare.com`);
    r.log("  Propagation can take minutes to hours. The tunnel itself is up — the URLs below");
    r.log("  will start working once DNS resolves.");
    return;
  }
  if (!looksLikeCloudflare(addresses)) {
    r.log("");
    r.log(`⚠ ${hostname} resolves (${addresses.join(", ")}) but not to Cloudflare's edge.`);
    r.log(`  It may be shadowed by another DNS record or a Cloudflare Pages project on ${zone}.`);
    r.log("  Ensure it's a proxied (orange-cloud) CNAME to the tunnel — check");
    r.log(`  https://dash.cloudflare.com → DNS for ${zone}. A grey-cloud / A record / Pages`);
    r.log("  binding on this hostname will 404 the tunnel at the edge.");
  }
}

function pathFsOpts(r: Resolved, targetPath: string): { allowedRoot?: string } {
  const absTarget = pathResolve(targetPath);
  const absConfig = pathResolve(r.configDir);
  return absTarget.startsWith(`${absConfig}${sep}`) ? { allowedRoot: r.configDir } : {};
}

function stateFsOpts(r: Resolved): { allowedRoot?: string } {
  return pathFsOpts(r, r.statePath);
}

/**
 * Read only the executable/process name (never argv, which may hold secrets)
 * for human refusal diagnostics.
 */
export function readProcessName(
  pid: number,
  opts: {
    platform?: NodeJS.Platform;
    spawnSyncImpl?: typeof spawnSync;
    env?: NodeJS.ProcessEnv;
  } = {},
): string | undefined {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return undefined;
  const platform = opts.platform ?? process.platform;
  if (platform === "linux") {
    const comm = readRegularFileNoFollow(`/proc/${pid}/comm`, { maxBytes: 256 });
    if (comm === null) return undefined;
    const text = sanitizeLogLine(comm.trim());
    return text.length > 0 ? text.slice(0, 80) : undefined;
  }
  if (platform === "darwin") {
    try {
      const runSpawn = opts.spawnSyncImpl ?? spawnSync;
      const baseEnv = opts.env ?? process.env;
      const res = runSpawn("ps", ["-o", "comm=", "-p", String(pid)], {
        encoding: "utf8",
        timeout: 2000,
        env: { ...baseEnv, LC_ALL: "C", TZ: "UTC" },
      });
      if (res.status !== 0 || typeof res.stdout !== "string") return undefined;
      const line = res.stdout
        .split("\n")
        .map((s) => s.trim())
        .find((s) => s.length > 0);
      if (!line) return undefined;
      const name = sanitizeLogLine(basename(line));
      return name.length > 0 ? name.slice(0, 80) : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function isValidPid(pid: ServicePid): pid is number {
  return typeof pid === "number" && Number.isSafeInteger(pid) && pid > 1 && pid <= 0x7fffffff;
}

/**
 * Resolve the credentials file named by a tunnel's UUID. `cloudflaredHome` may
 * itself be a link (a dotfiles setup), so it is resolved first; the file must
 * then be a regular file directly inside the resolved directory. The resolved
 * path is what goes in the config, so re-pointing the link later changes nothing.
 * `unsafe` covers a symlink, a directory and anything that can't be checked.
 */
function checkCredentialsFile(
  uuid: string,
  cloudflaredHome: string,
): { kind: "ok"; path: string } | { kind: "missing" } | { kind: "unsafe" } {
  try {
    const path = credentialsPath(uuid, realpathSync(cloudflaredHome));
    if (CONTROL_CHAR_RE.test(path)) return { kind: "unsafe" };
    return lstatSync(path).isFile() && realpathSync(path) === path
      ? { kind: "ok", path }
      : { kind: "unsafe" };
  } catch (err) {
    return { kind: errnoCode(err) === "ENOENT" ? "missing" : "unsafe" };
  }
}

/**
 * Refuse a tunnel whose ID isn't a canonical UUID, before the ID is used in a
 * path, a config file or saved state, or whose credentials file isn't a regular
 * file. Returns the refusal, or the file's path and whether it exists.
 */
function checkTunnel(
  r: Resolved,
  tunnel: Tunnel,
  justCreated = false,
): { ok: true; credsFile: string; credsExist: boolean } | { ok: false; message: string } {
  if (!isValidTunnelUuid(tunnel.id)) {
    return {
      ok: false,
      message: `✗ Refusing to use tunnel "${r.tunnelName}": cloudflared reported a tunnel ID that isn't a lowercase UUID.`,
    };
  }
  const credsFile = credentialsPath(tunnel.id, r.cloudflaredHome);
  const creds = checkCredentialsFile(tunnel.id, r.cloudflaredHome);
  if (creds.kind === "unsafe") {
    return {
      ok: false,
      message: `✗ Refusing to use tunnel "${r.tunnelName}": ${credsFile} must be a regular file, and it is a link, a directory or something that can't be checked. Put the real credentials file there, then re-run this command.`,
    };
  }
  if (creds.kind === "missing" && justCreated) {
    return {
      ok: false,
      message: `✗ cloudflared created tunnel "${r.tunnelName}" but didn't write its credentials to ${credsFile}, so the connector couldn't sign in. If cloudflared wrote ${tunnel.id}.json somewhere else, move it there, then re-run this command.`,
    };
  }
  return creds.kind === "ok"
    ? { ok: true, credsFile: creds.path, credsExist: true }
    : { ok: true, credsFile, credsExist: false };
}

/** A service-managed connector as its service manager reported it earlier in this run. */
interface SeenService {
  record: CloudflaredTunnelRecord;
  pid: number | undefined;
  startTime: string | undefined;
}

/** `unclear`: the service manager didn't say what this record's service runs. */
interface PidOwner {
  record: CloudflaredTunnelRecord;
  unclear: boolean;
}

/**
 * Find any tunnel record in `state` that may own `(pid, liveStart)`. Every check
 * before a SIGTERM goes through here, and any answer but `undefined` must refuse.
 * A record owns the PID it saved (same `startTime`, or none saved; a different one
 * means the PID was reused), and a service-managed record also owns the PID its
 * service manager reports now, which changes when the service restarts. Every such
 * service is asked, until the time for all of them runs out; the rest count as giving
 * no clear answer. If one gives no clear answer and none reports this PID, nobody
 * can say whose it is: the process's command line may have drifted from the record,
 * so it can't clear a service.
 */
function findPidOwner(
  r: Resolved,
  state: CloudflaredState | undefined,
  pid: number,
  liveStart: string,
  opts: {
    ignoreTunnelName?: string;
    /** Records whose saved PID doesn't count. The PID their service runs now still does. */
    ignoreExactRecords?: readonly (CloudflaredTunnelRecord | undefined)[];
    /** Records whose service this run stops, and proves stopped, before it signals anything. */
    servicesStoppedFirst?: readonly (CloudflaredTunnelRecord | undefined)[];
    /** Services this run failed to stop: what they ran may still be draining. */
    failedServices?: readonly SeenService[];
  } = {},
): PidOwner | undefined {
  const isIn = (
    rec: CloudflaredTunnelRecord,
    list: readonly (CloudflaredTunnelRecord | undefined)[] | undefined,
  ) => list?.some((other) => other && sameTunnelRecord(rec, other)) ?? false;
  const failed = opts.failedServices?.find(
    (s) => s.pid === pid && (s.startTime === undefined || s.startTime === liveStart),
  );
  if (failed) return { record: failed.record, unclear: false };
  let savedOwner: CloudflaredTunnelRecord | undefined;
  let unclear: CloudflaredTunnelRecord | undefined;
  const deadline = performance.now() + SERVICE_QUERY_TIMEOUT_MS;
  for (const rec of listTunnelRecords(state)) {
    if (opts.ignoreTunnelName !== undefined && rec.tunnelName === opts.ignoreTunnelName) continue;
    if (rec.serviceManaged && !isIn(rec, opts.servicesStoppedFirst)) {
      const timeoutMs = deadline - performance.now();
      const live: ServicePid =
        timeoutMs > 0 ? r.readServicePid({ tunnelName: rec.tunnelName, timeoutMs }) : "unknown";
      if (live === pid) return { record: rec, unclear: false };
      if (live === "unknown") unclear ??= rec;
    }
    if (
      rec.pid === pid &&
      (rec.startTime === undefined || rec.startTime === liveStart) &&
      !isIn(rec, opts.ignoreExactRecords)
    ) {
      savedOwner ??= rec;
    }
  }
  if (unclear) return { record: unclear, unclear: true };
  return savedOwner && { record: savedOwner, unclear: false };
}

function probeAlive(r: Resolved, pid: number): AliveProbeResult {
  if (!r.hasCustomAlive) return defaultProbeAlive(pid);
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return "dead";
  return r.alive(pid) ? "alive" : "dead";
}

function safeCommand(r: Resolved, pid: number): string {
  const raw = r.readCommand(pid);
  if (!raw) return "command unavailable";
  const cleaned = sanitizeLogLine(raw).trim();
  if (!cleaned) return "command unavailable";
  const firstToken = cleaned.split(/\s+/)[0] ?? "";
  if (
    !firstToken ||
    firstToken.startsWith("-") ||
    firstToken.includes("=") ||
    firstToken.includes("://") ||
    firstToken.includes("@")
  ) {
    return "command unavailable";
  }
  const name = basename(firstToken).slice(0, 80);
  return name.length > 0 ? name : "command unavailable";
}

// On SIGTERM cloudflared stops taking requests, then drains open ones for up
// to its default 30s --grace-period. Long-lived MCP streams make a full drain
// normal, so wait past it before calling a connector stuck.
const STOP_WAIT_POLLS = 350;
const STOP_POLL_MS = 100;
const STOP_NOTICE_POLL = 20;
const STOP_NOTICE = "  Waiting for cloudflared to finish open requests (up to 35s)…";

type RecordCheck =
  | { kind: "dead" }
  | { kind: "eperm"; pid: number; message: string }
  | { kind: "unreadable-start-time"; pid: number; message: string }
  | { kind: "service-unknown"; pid: number; message: string }
  | { kind: "stale"; pid: number; liveStartTime: string; message: string }
  | { kind: "verified"; pid: number; startTime: string }
  | { kind: "refused-no-start-time"; pid: number; message: string }
  | { kind: "not-our-connector"; pid: number; message: string }
  | {
      kind: "service-managed";
      servicePid: number | undefined;
      serviceStartTime: string | undefined;
    };

function serviceManagerAdvice(r: Resolved): string {
  return `Re-run where systemctl/launchctl is installed and works, such as a normal login session. If it still gives no clear answer, check that service with systemctl/launchctl. If this machine no longer has one, stop that connector yourself, set the tunnel's "serviceManaged" to false in ${r.statePath}, then re-run this command.`;
}

function checkServiceManagedRecord(r: Resolved, record: CloudflaredTunnelRecord): RecordCheck {
  const rawPid = r.readServicePid({ tunnelName: record.tunnelName });
  if (typeof rawPid === "string") {
    return {
      kind: "service-unknown",
      pid: record.pid,
      message: `Could not ask the service manager about the connector for tunnel "${record.tunnelName}", so it may still be running. ${serviceManagerAdvice(r)}`,
    };
  }
  const servicePid = isValidPid(rawPid) ? rawPid : undefined;
  const rawStart = servicePid !== undefined ? r.readStartTime(servicePid) : undefined;
  const serviceStartTime =
    typeof rawStart === "string" && rawStart.length > 0 ? rawStart : undefined;
  return { kind: "service-managed", servicePid, serviceStartTime };
}

/** The PID may have been reused, so never tell anyone to stop it without checking what it is. */
const UNPROVEN_PID_ADVICE =
  "If it is cloudflared, stop it yourself; if another program has taken the PID, restart that program so it gets a new one. Then re-run this command.";

type TunnelIdentity = Pick<CloudflaredTunnelRecord, "tunnelUuid" | "tunnelName" | "configPath">;

/**
 * Whether the process is a `cloudflared tunnel run` for one of these tunnels.
 * `"unknown"` when its command line can't be read: that proves nothing either way.
 */
function matchConnector(
  r: Resolved,
  pid: number,
  tunnels: readonly TunnelIdentity[],
): "yes" | "no" | "unknown" {
  let unread = false;
  for (const t of tunnels) {
    const argv = r.readArgv(pid, t.configPath);
    if (argv === undefined) unread = true;
    else if (matchesCloudflaredArgv(argv, t.tunnelUuid, t.configPath, t.tunnelName)) return "yes";
  }
  return unread ? "unknown" : "no";
}

function formatNotOurConnector(
  r: Resolved,
  pid: number,
  tunnels: readonly TunnelIdentity[],
  match: "no" | "unknown",
) {
  const names = tunnels.map((t) => `"${t.tunnelName}"`).join(" or ");
  const why =
    match === "unknown"
      ? `its command line could not be read, so it can't be proven to be a cloudflared connector for tunnel ${names}`
      : `its command line isn't a cloudflared connector for tunnel ${names}`;
  return `Refusing to signal PID ${pid} (${safeCommand(r, pid)}): ${why}. ${UNPROVEN_PID_ADVICE}`;
}

function checkRecordIdentity(r: Resolved, record: CloudflaredTunnelRecord): RecordCheck {
  const liveness = probeAlive(r, record.pid);
  if (liveness === "dead") return { kind: "dead" };
  if (liveness === "eperm") {
    return {
      kind: "eperm",
      pid: record.pid,
      message: `Refusing to signal PID ${record.pid} (tunnel "${record.tunnelName}"): permission denied (EPERM). Stop it as its owner, then re-run this command.`,
    };
  }
  if (!isValidPid(record.pid)) {
    return {
      kind: "refused-no-start-time",
      pid: record.pid,
      message: `Refusing to signal invalid PID ${record.pid} (tunnel "${record.tunnelName}").`,
    };
  }
  if (record.startTime === undefined) {
    return {
      kind: "refused-no-start-time",
      pid: record.pid,
      message: `Refusing to signal PID ${record.pid} (${safeCommand(r, record.pid)}): no start time is recorded, so it can't be proven to be our connector. ${UNPROVEN_PID_ADVICE}`,
    };
  }
  const liveStart = r.readStartTime(record.pid);
  if (typeof liveStart !== "string" || liveStart.length === 0) {
    // It may have exited since the probe above, which also leaves no start time to read.
    if (probeAlive(r, record.pid) === "dead") return { kind: "dead" };
    return {
      kind: "unreadable-start-time",
      pid: record.pid,
      message: `Refusing to signal PID ${record.pid} (${safeCommand(r, record.pid)}): its start time could not be read, so it can't be checked against the record. ${UNPROVEN_PID_ADVICE}`,
    };
  }
  if (liveStart !== record.startTime) {
    return {
      kind: "stale",
      pid: record.pid,
      liveStartTime: liveStart,
      message: formatRefuseStartTimeMismatch(record.pid, safeCommand(r, record.pid)),
    };
  }
  const match = matchConnector(r, record.pid, [record]);
  if (match !== "yes") {
    // It may have exited since the first probe, which also empties its argv.
    if (probeAlive(r, record.pid) === "dead") return { kind: "dead" };
    return {
      kind: "not-our-connector",
      pid: record.pid,
      message: formatNotOurConnector(r, record.pid, [record], match),
    };
  }
  return { kind: "verified", pid: record.pid, startTime: record.startTime };
}

/** A PID left alone because the service manager didn't say what `record`'s service runs. */
function formatUnclearOwner(r: Resolved, pid: number, record: CloudflaredTunnelRecord): string {
  return `Refusing to signal PID ${pid}: the service manager gave no clear answer about the connector for tunnel "${record.tunnelName}", which may be running as that PID. ${serviceManagerAdvice(r)}`;
}

function formatSharedPid(
  r: Resolved,
  pid: number,
  tunnelName: string,
  { record: owner, unclear }: PidOwner,
): string {
  if (unclear) return formatUnclearOwner(r, pid, owner);
  // A bare `off` refuses a live PID whose record has no start time or names a
  // tunnel the process doesn't serve, so don't send anyone there.
  const wayOut =
    !owner.serviceManaged &&
    (owner.startTime === undefined || matchConnector(r, pid, [owner]) !== "yes")
      ? UNPROVEN_PID_ADVICE
      : "Stop every tunnel together with `parachute expose public --cloudflare off`.";
  return `Refusing to signal PID ${pid} (tunnel "${tunnelName}"): it is also recorded for tunnel "${owner.tunnelName}". ${wayOut}`;
}

type StopOutcome =
  | { status: "stopped"; signalled: boolean }
  | { status: "stale"; liveStartTime: string }
  | { status: "failed" };

async function stopVerifiedProcess(
  r: Resolved,
  pid: number,
  expectedStartTime: string,
  opts: {
    /** The process's command line must be a connector for one of these. */
    tunnels: readonly TunnelIdentity[];
    signalledPids?: Set<number>;
    /**
     * When stopping a recorded connector, pass its record so we confirm under
     * the lock that it wasn't replaced concurrently. Omit when stopping an
     * unrecorded orphan (--force-pid). Either way we confirm under the lock
     * that no other tunnel's record owns this PID.
     */
    expectedRecord?: CloudflaredTunnelRecord;
    /**
     * Records whose saved PID doesn't block the signal while they are still saved
     * unchanged: those this run is itself stopping, and service-managed ones whose
     * recorded PID is known stale. The PID a service runs now always blocks it.
     */
    ignoreExactRecords?: readonly (CloudflaredTunnelRecord | undefined)[];
    /** Records, still saved unchanged, whose service this run has proven stopped. */
    servicesStoppedFirst?: readonly (CloudflaredTunnelRecord | undefined)[];
  },
): Promise<StopOutcome> {
  const liveness = probeAlive(r, pid);
  if (liveness === "dead") return { status: "stopped", signalled: false };
  if (liveness === "eperm") {
    r.log(
      `✗ Refusing to signal PID ${pid}: permission denied (EPERM). Stop it as its owner, then re-run.`,
    );
    return { status: "failed" };
  }
  if (!isValidPid(pid)) {
    r.log(`✗ Refusing to signal invalid PID ${pid}.`);
    return { status: "failed" };
  }

  // Re-check liveness, startTime, and saved state under the state lock, and the
  // command line and startTime again immediately before SIGTERM, then release
  // the lock before waiting for cloudflared to drain.
  const fsOpts = stateFsOpts(r);
  let sent = false;
  let ended: StopOutcome | undefined;
  /** False, with `ended` set, unless the PID still has the expected start time. */
  const startTimeStillMatches = (): boolean => {
    const liveStart = r.readStartTime(pid);
    if (typeof liveStart !== "string" || liveStart.length === 0) {
      // It may have exited since the last probe, which also leaves no start time to read.
      if (probeAlive(r, pid) === "dead") {
        ended = { status: "stopped", signalled: false };
        return false;
      }
      r.log(
        `✗ Refusing to signal PID ${pid} (${safeCommand(r, pid)}): its start time could not be read. ${UNPROVEN_PID_ADVICE}`,
      );
      ended = { status: "failed" };
      return false;
    }
    if (liveStart !== expectedStartTime) {
      r.log(formatRefuseStartTimeMismatch(pid, safeCommand(r, pid)));
      ended = { status: "stale", liveStartTime: liveStart };
      return false;
    }
    return true;
  };
  try {
    await withCloudflaredStateLock(
      r.statePath,
      (lock) => {
        const lockedLiveness = probeAlive(r, pid);
        if (lockedLiveness === "dead") {
          ended = { status: "stopped", signalled: false };
          return;
        }
        if (lockedLiveness === "eperm") {
          r.log(
            `✗ Refusing to signal PID ${pid}: permission denied (EPERM). Stop it as its owner, then re-run.`,
          );
          ended = { status: "failed" };
          return;
        }
        if (!startTimeStillMatches()) return;
        const latestState = readCloudflaredState(r.statePath, fsOpts);
        if (opts.expectedRecord) {
          const current = findTunnelRecord(latestState, opts.expectedRecord.tunnelName);
          if (!sameTunnelRecord(current, opts.expectedRecord)) {
            r.log(
              current
                ? `✗ Did not signal PID ${pid}: tunnel "${opts.expectedRecord.tunnelName}" was replaced concurrently in ${r.statePath}; keeping the updated state. Re-run this command to act on the recorded tunnel.`
                : `✗ Did not signal PID ${pid}: tunnel "${opts.expectedRecord.tunnelName}" was removed concurrently from ${r.statePath}, and the PID is still running. ${UNPROVEN_PID_ADVICE}`,
            );
            ended = { status: "failed" };
            return;
          }
        }
        const owner = findPidOwner(r, latestState, pid, expectedStartTime, {
          ignoreTunnelName: opts.expectedRecord?.tunnelName,
          ignoreExactRecords: opts.ignoreExactRecords,
          servicesStoppedFirst: opts.servicesStoppedFirst,
        });
        if (owner) {
          r.log(
            opts.expectedRecord
              ? `✗ ${formatSharedPid(r, pid, opts.expectedRecord.tunnelName, owner)}`
              : owner.unclear
                ? `✗ ${formatUnclearOwner(r, pid, owner.record)}`
                : `✗ Did not signal PID ${pid}: another invocation recorded it for tunnel "${owner.record.tunnelName}"; keeping that record. Re-run without --force-pid to act on the recorded tunnel.`,
          );
          ended = { status: "failed" };
          return;
        }
        // The service queries above can take seconds, long enough for the PID to be
        // reused. The start time is read last, so it vouches for the command line too.
        const match = matchConnector(r, pid, opts.tunnels);
        if (probeAlive(r, pid) === "dead") {
          ended = { status: "stopped", signalled: false };
          return;
        }
        if (!startTimeStillMatches()) return;
        if (match !== "yes") {
          r.log(`✗ ${formatNotOurConnector(r, pid, opts.tunnels, match)}`);
          ended = { status: "failed" };
          return;
        }
        // Those reads can take seconds too. Without the lock, another command may have
        // recorded this PID since, so nothing may come between this check and the signal.
        lock.assertHeld();
        sent = true;
        try {
          r.kill(pid, "SIGTERM");
        } catch (err) {
          if (isEsrch(err)) {
            ended = { status: "stopped", signalled: false };
            return;
          }
          r.log(
            `✗ Failed to stop cloudflared (pid ${pid}): ${err instanceof Error ? err.message : String(err)}`,
          );
          ended = { status: "failed" };
        }
      },
      { ...fsOpts, createParent: false },
    );
  } catch (err) {
    // Losing the lock after the signal changes nothing here: wait for the exit.
    if (!sent && !ended) {
      r.log(
        `✗ Did not signal PID ${pid} (${safeCommand(r, pid)}): ${err instanceof Error ? err.message : String(err)}`,
      );
      r.log(
        "  It may still be running and public. Check what it is, stop it yourself if it is cloudflared, then re-run.",
      );
      return { status: "failed" };
    }
  }
  if (ended) return ended;

  opts.signalledPids?.add(pid);
  for (let attempt = 0; attempt < STOP_WAIT_POLLS; attempt++) {
    const status = probeAlive(r, pid);
    if (status === "dead") return { status: "stopped", signalled: true };
    if (status === "eperm") {
      r.log(
        `✗ cloudflared (pid ${pid}) could not be verified stopped (EPERM) after SIGTERM; keeping state.`,
      );
      return { status: "failed" };
    }
    const liveStart = r.readStartTime(pid);
    if (typeof liveStart === "string" && liveStart.length > 0 && liveStart !== expectedStartTime) {
      r.log(formatRefuseStartTimeMismatch(pid, safeCommand(r, pid)));
      return { status: "stale", liveStartTime: liveStart };
    }
    if (attempt === STOP_NOTICE_POLL) r.log(STOP_NOTICE);
    if (attempt < STOP_WAIT_POLLS - 1) await r.sleep(STOP_POLL_MS);
  }
  const finalStatus = probeAlive(r, pid);
  if (finalStatus === "dead") return { status: "stopped", signalled: true };
  if (finalStatus === "eperm") {
    r.log(
      `✗ cloudflared (pid ${pid}) could not be verified stopped (EPERM) after SIGTERM; keeping state.`,
    );
    return { status: "failed" };
  }
  const finalStart = r.readStartTime(pid);
  if (typeof finalStart === "string" && finalStart.length > 0 && finalStart !== expectedStartTime) {
    r.log(formatRefuseStartTimeMismatch(pid, safeCommand(r, pid)));
    return { status: "stale", liveStartTime: finalStart };
  }
  r.log(
    `✗ cloudflared (pid ${pid}) is still running after SIGTERM (${Math.round((STOP_WAIT_POLLS * STOP_POLL_MS) / 1000)}s). Keeping state — verify its process name and stop it manually before retrying.`,
  );
  return { status: "failed" };
}

async function verifyServiceStopped(
  r: Resolved,
  record: CloudflaredTunnelRecord,
  beforeServicePid: number | undefined,
  beforeServiceStart: string | undefined,
  excludePids?: ReadonlySet<number>,
): Promise<{ status: "stopped" } | { status: "failed" }> {
  // `launchctl bootout` can return while the job is still draining, so a PID
  // here is only a failure once it outlives the drain.
  let noticed = false;
  for (let attempt = 0; ; attempt++) {
    const afterServicePid = r.readServicePid({ tunnelName: record.tunnelName });
    if (afterServicePid === undefined) break;
    if (typeof afterServicePid === "string") {
      r.log(
        `✗ Could not confirm with the service manager that the connector for tunnel "${record.tunnelName}" stopped; keeping state.`,
      );
      return { status: "failed" };
    }
    if (attempt >= STOP_WAIT_POLLS) {
      r.log(
        `✗ Connector service for tunnel "${record.tunnelName}" is still running (pid ${afterServicePid}) after service removal; keeping state.`,
      );
      return { status: "failed" };
    }
    if (attempt === STOP_NOTICE_POLL && !noticed) {
      noticed = true;
      r.log(STOP_NOTICE);
    }
    await r.sleep(STOP_POLL_MS);
  }
  if (beforeServicePid !== undefined) {
    let exited = false;
    for (let attempt = 0; attempt < STOP_WAIT_POLLS; attempt++) {
      const status = probeAlive(r, beforeServicePid);
      if (status === "dead") {
        exited = true;
        break;
      }
      if (status === "eperm") {
        r.log(
          `✗ Connector service process (pid ${beforeServicePid}) for tunnel "${record.tunnelName}" could not be verified stopped (EPERM); keeping state.`,
        );
        return { status: "failed" };
      }
      if (beforeServiceStart !== undefined) {
        const liveStart = r.readStartTime(beforeServicePid);
        if (
          typeof liveStart === "string" &&
          liveStart.length > 0 &&
          liveStart !== beforeServiceStart
        ) {
          const recheck = safeConnectorPids(
            r,
            record.tunnelUuid,
            record.configPath,
            record.tunnelName,
          );
          if (!recheck.ok || recheck.pids.includes(beforeServicePid)) {
            r.log(
              `✗ Refusing to clear state for tunnel "${record.tunnelName}": PID ${beforeServicePid} changed start time after service removal and may still serve this tunnel.`,
            );
            return { status: "failed" };
          }
          exited = true;
          break;
        }
      }
      if (attempt === STOP_NOTICE_POLL && !noticed) {
        noticed = true;
        r.log(STOP_NOTICE);
      }
      if (attempt < STOP_WAIT_POLLS - 1) await r.sleep(STOP_POLL_MS);
    }
    if (!exited) {
      r.log(
        `✗ Connector service process (pid ${beforeServicePid}) for tunnel "${record.tunnelName}" is still running after service removal; keeping state.`,
      );
      return { status: "failed" };
    }
  }
  // Confirm via process sweep that no other connector process for this tunnel
  // (e.g. a respawned or unknown-PID draining worker) is still running.
  const recheck = safeConnectorPids(r, record.tunnelUuid, record.configPath, record.tunnelName);
  if (!recheck.ok) {
    r.log(
      `✗ Could not verify whether a connector for tunnel "${record.tunnelName}" is still running; keeping state.`,
    );
    return { status: "failed" };
  }
  const remaining = recheck.pids.filter((p) => !excludePids?.has(p) && probeAlive(r, p) !== "dead");
  if (remaining.length > 0) {
    r.log(
      `✗ Connector process (pid ${remaining.join(", ")}) for tunnel "${record.tunnelName}" is still running after service removal; keeping state.`,
    );
    return { status: "failed" };
  }
  return { status: "stopped" };
}

function safeConnectorPids(
  r: Resolved,
  tunnelUuid: string,
  configPath: string,
  tunnelName: string,
): { ok: true; pids: number[] } | { ok: false } {
  try {
    return { ok: true, pids: r.connectorPids(tunnelUuid, configPath, tunnelName) };
  } catch (err) {
    r.log(
      `✗ Failed to scan running cloudflared processes: ${err instanceof Error ? err.message : String(err)}`,
    );
    return { ok: false };
  }
}

export async function exposeCloudflareUp(
  hostname: string,
  opts: ExposeCloudflareOpts = {},
): Promise<number> {
  // Default to a per-hostname dedicated tunnel (#491). An explicit
  // `--tunnel-name` still wins (handled inside `resolve`). Deriving from the
  // hostname keeps re-expose idempotent (same hostname → same name → reuse the
  // tunnel created last time) and stops two machines from colliding on the
  // single account-wide `"parachute"` tunnel.
  const r = resolve(opts, deriveTunnelName(hostname));

  if (!isValidTunnelName(r.tunnelName)) {
    r.log(
      `parachute expose public --cloudflare: --tunnel-name must be alphanumeric with -/_ (got "${r.tunnelName}").`,
    );
    return 1;
  }

  if (r.forcePid !== undefined && !isValidPid(r.forcePid)) {
    r.log("parachute expose public --cloudflare: --force-pid requires an integer PID > 1.");
    return 1;
  }

  if (!isValidHostname(hostname)) {
    r.log(
      `parachute expose public --cloudflare: --domain must be a valid hostname (got "${hostname}").`,
    );
    r.log("Example: --domain vault.example.com");
    return 1;
  }

  if (!isValidConfigPath(r.configPath)) {
    r.log(
      `parachute expose public --cloudflare: config path is invalid or too large (limit ${CLOUDFLARED_STATE_MAX_CONFIG_PATH_LENGTH} bytes).`,
    );
    return 1;
  }

  if (!(await isCloudflaredInstalled(r.runner))) {
    r.log("cloudflared is not installed or not on PATH.");
    r.log("");
    r.log(cloudflaredInstallHint());
    r.log("");
    r.log("After install, run `cloudflared tunnel login` to authenticate,");
    r.log(`then re-run: parachute expose public --cloudflare --domain ${hostname}`);
    return 1;
  }

  if (!isCloudflaredLoggedIn(r.cloudflaredHome)) {
    r.log("cloudflared is not logged in.");
    r.log("");
    r.log("Run:  cloudflared tunnel login");
    r.log("");
    r.log("That opens a browser where you pick the domain you've added to Cloudflare.");
    r.log("If the domain isn't there yet, add it at https://dash.cloudflare.com → Add site");
    r.log("(Namecheap / Porkbun / any registrar is fine — Cloudflare just manages DNS).");
    r.log("");
    r.log(`After login, re-run: parachute expose public --cloudflare --domain ${hostname}`);
    return 1;
  }

  // The config names the credentials file by its resolved path, so refuse a path
  // YAML would change before creating a tunnel whose credentials land there.
  let resolvedHome: string;
  try {
    resolvedHome = realpathSync(r.cloudflaredHome);
  } catch (err) {
    r.log(
      `✗ Could not resolve the cloudflared folder: ${sanitizeLogLine(err instanceof Error ? err.message : String(err))}`,
    );
    return 1;
  }
  if (CONTROL_CHAR_RE.test(resolvedHome)) {
    r.log(
      `✗ Refusing to use the cloudflared folder ${sanitizeLogLine(r.cloudflaredHome)}: its real path has a control character, such as a line break, in it. Rename that folder, then re-run this command.`,
    );
    return 1;
  }

  // Rule 1 (Check, then act): verify config/log paths are not symlinks or
  // non-regular files (and parent directories below configDir are not symlinks)
  // before touching hub units, tunnels, DNS, services, or state.
  try {
    assertRegularOrMissingNoFollow(r.configPath, pathFsOpts(r, r.configPath));
    assertRegularOrMissingNoFollow(r.logPath, pathFsOpts(r, r.logPath));
  } catch (err) {
    r.log(
      `✗ Refusing to use Cloudflare config/log paths: ${err instanceof Error ? err.message : String(err)}`,
    );
    return 1;
  }

  // Rule 1 (Check, then act): inspect prior and legacy state records BEFORE
  // touching the hub unit, tunnel list/create/delete, DNS, config, services,
  // or state files. Service-managed records derive identity from the service
  // manager rather than their last recorded PID.
  const fsOpts = stateFsOpts(r);
  const initialState = readCloudflaredState(r.statePath, fsOpts);
  const prior = findTunnelRecord(initialState, r.tunnelName);
  const legacy =
    r.tunnelName !== DEFAULT_TUNNEL_NAME
      ? findTunnelRecord(initialState, DEFAULT_TUNNEL_NAME)
      : undefined;

  // Refuse now, not after the connector is running, if this run's record
  // wouldn't fit in the file. What isn't known yet gets its longest value; those
  // formats allow no character that JSON escapes, so the size is exact.
  serializeCloudflaredState(
    withTunnelRecord(initialState, {
      pid: 0x7fffffff,
      startTime: "0".repeat(CLOUDFLARED_STATE_MAX_START_TIME_LENGTH),
      tunnelUuid: "00000000-0000-0000-0000-000000000000",
      tunnelName: r.tunnelName,
      hostname,
      startedAt: new Date(0).toISOString(),
      configPath: r.configPath,
      serviceManaged: true,
    }),
    r.statePath,
  );

  // Prove the state lock can be taken now, not after the connector is running.
  await withCloudflaredStateLock(r.statePath, () => {}, fsOpts);

  const upHint = (pid: number) =>
    `with \`parachute expose public --cloudflare --domain ${hostname}${r.explicitTunnelName ? ` --tunnel-name ${r.tunnelName}` : ""} --force-pid ${pid}\``;

  const priorCheck = prior
    ? prior.serviceManaged
      ? checkServiceManagedRecord(r, prior)
      : checkRecordIdentity(r, prior)
    : undefined;
  const legacyCheck = legacy
    ? legacy.serviceManaged
      ? checkServiceManagedRecord(r, legacy)
      : checkRecordIdentity(r, legacy)
    : undefined;

  const blockers: string[] = [];
  if (
    prior &&
    priorCheck &&
    (priorCheck.kind === "eperm" ||
      priorCheck.kind === "service-unknown" ||
      priorCheck.kind === "unreadable-start-time" ||
      priorCheck.kind === "refused-no-start-time" ||
      priorCheck.kind === "not-our-connector")
  ) {
    blockers.push(priorCheck.message);
  }
  if (
    legacy &&
    legacyCheck &&
    (legacyCheck.kind === "eperm" ||
      legacyCheck.kind === "service-unknown" ||
      legacyCheck.kind === "unreadable-start-time" ||
      legacyCheck.kind === "refused-no-start-time" ||
      legacyCheck.kind === "not-our-connector")
  ) {
    blockers.push(legacyCheck.message);
  }
  // Records whose saved PID doesn't block a signal: this run stops them before or
  // with it. The legacy service is removed before `prior` is signalled, but
  // `prior`'s own service runs until the install below, so its live PID does block.
  const stoppedByThisRun = [prior, legacy];
  for (const [record, check] of [
    [prior, priorCheck],
    [legacy, legacyCheck],
  ] as const) {
    if (!record || check?.kind !== "verified") continue;
    const owner = findPidOwner(r, initialState, record.pid, check.startTime, {
      ignoreExactRecords: stoppedByThisRun,
      servicesStoppedFirst: [legacy],
    });
    if (owner) blockers.push(formatSharedPid(r, record.pid, record.tunnelName, owner));
  }
  if (blockers.length > 0) {
    for (const msg of blockers) r.log(msg);
    return 1;
  }

  // Recorded transient PIDs checked above (especially stale startTime mismatches)
  // must NEVER be re-admitted by the orphan sweep so --force-pid cannot bypass them.
  // Service-managed records trust only the live PID reported by the service manager.
  const excludedFromOrphanSweep = new Set<number>();
  const staleIdentities = new Map<number, string>();
  if (prior && priorCheck?.kind !== "service-managed") {
    excludedFromOrphanSweep.add(prior.pid);
    if (priorCheck?.kind === "stale" && priorCheck.liveStartTime) {
      staleIdentities.set(prior.pid, priorCheck.liveStartTime);
    }
  }
  if (legacy && legacyCheck?.kind !== "service-managed") {
    excludedFromOrphanSweep.add(legacy.pid);
    if (legacyCheck?.kind === "stale" && legacyCheck.liveStartTime) {
      staleIdentities.set(legacy.pid, legacyCheck.liveStartTime);
    }
  }

  // No vault gate here (hub#564). cloudflared's ingress targets the HUB port
  // (see `servicePort: hubPort` in `writeConfig` below + the long comment
  // there) — the hub does ALL routing (discovery, admin, OAuth, well-known,
  // per-vault proxy, generic /<svc>/* dispatch). Vault doesn't have to be
  // installed for the tunnel to route anything. The old gate
  // (`parachute-vault is not installed; nothing to route` → return 1) was a
  // vestige of the pre-2026-05-27 vault-centric ingress, and it dead-ended
  // fresh-server init: post-#168 init exposes (Step 2) BEFORE it installs the
  // vault module (Step 2.5), so the gate always tripped on a fresh box and
  // aborted the whole init. Courtesy note only — never block.
  if (!serviceInstalled(r.manifestPath, "parachute-vault")) {
    r.log("vault not installed yet — the admin wizard will set it up. Routing the hub anyway.");
  }

  // Resolve the public hub origin before spawning the hub server — it gets
  // baked into the OAuth `iss` claim via the `--issuer` flag. For Cloudflare
  // ingress the canonical origin is the user-supplied hostname (mirrors the
  // Tailscale Funnel path which uses the tailnet FQDN). Falling back to the
  // request origin would put `http://127.0.0.1:<port>` in tokens, which any
  // client following RFC 8414 would reject.
  const canonicalOrigin = `https://${hostname}`;
  const hubOrigin =
    deriveHubOrigin({ override: r.hubOrigin, exposeFqdn: hostname }) ?? canonicalOrigin;

  // Ensure the hub is running and figure out the loopback port cloudflared
  // should target. The hub does all internal routing (discovery, admin,
  // OAuth, well-known, per-vault proxy, generic /<svc>/* dispatch) — same
  // shape the Tailscale Funnel path uses (see `planEntries` in expose.ts).
  // Pre-2026-05-27 the cloudflared config routed straight at vault's port,
  // so a public URL like https://gitcoin.parachute.computer/ returned 404
  // from vault itself instead of the hub's discovery page; admin / OAuth
  // were unreachable. Aaron hit this on a fresh EC2 install.
  let hubPort: number;
  if (r.skipHub) {
    const existing = readHubPort(r.configDir);
    if (existing === undefined) {
      throw new Error("skipHub set but no hub.port on disk — tests must seed one");
    }
    hubPort = existing;
  } else {
    // §4.3a: "ensure the hub" = ensure the hub UNIT is up. The unit pins the
    // canonical 1939 (no walking fallback), so that's the target cloudflared's
    // ingress proxies to. Phase 5b retired the detached `ensureHubRunning`
    // bringup — a box with no hub unit gets `ensureHubUnit`'s actionable "run
    // `parachute migrate`" message, never a detached spawn.
    const probePort = readHubPort(r.configDir) ?? HUB_UNIT_DEFAULT_PORT;
    const ensured = await ensureHubUnitForExpose(r.sup, probePort, r.log);
    if (!ensured.ok) return 1;
    hubPort = ensured.port;
    r.log(`✓ hub unit up (port ${hubPort}).`);
  }
  if (hubPort === 0) hubPort = HUB_DEFAULT_PORT;

  // Read-only account-side lookup so the pre-flight orphan sweep knows the
  // tunnel UUID before any tunnel create/delete, DNS route, config write,
  // service install, or process signal happens.
  let tunnel: Tunnel | undefined;
  try {
    tunnel = await findTunnelByName(r.runner, r.tunnelName);
  } catch (err) {
    return reportCloudflaredError(err, r.log);
  }
  let tunnelCheck = tunnel && checkTunnel(r, tunnel);
  if (tunnelCheck && !tunnelCheck.ok) {
    r.log(tunnelCheck.message);
    return 1;
  }

  // Pre-flight orphan sweep (Rule 1 + Rule 2 + Codex N1).
  const sweepUuid = tunnel?.id ?? prior?.tunnelUuid ?? "";
  const sweepRes = safeConnectorPids(r, sweepUuid, r.configPath, r.tunnelName);
  if (!sweepRes.ok) return 1;
  const detectedOrphans = new Set<number>(sweepRes.pids);

  // A legacy record under a different UUID/config path may have another
  // connector running. Find it now: after the legacy service is
  // removed it would stop us with DNS already re-routed.
  if (legacy && (legacy.tunnelUuid !== sweepUuid || legacy.configPath !== r.configPath)) {
    const legacySweep = safeConnectorPids(
      r,
      legacy.tunnelUuid,
      legacy.configPath,
      legacy.tunnelName,
    );
    if (!legacySweep.ok) return 1;
    for (const p of legacySweep.pids) detectedOrphans.add(p);
  }

  // What the sweeps above looked for; `up` may recreate the tunnel under a new UUID.
  const sweptTunnels: TunnelIdentity[] = [
    { tunnelUuid: sweepUuid, configPath: r.configPath, tunnelName: r.tunnelName },
    ...(legacy ? [legacy] : []),
  ];

  const refusedOrphanPids = new Set<number>();
  const orphanTargets = new Map<number, string>();
  const orphanBlockers: Array<{
    kind: "refused" | "stale" | "eperm";
    pid: number;
    message: string;
  }> = [];

  for (const orphanPid of detectedOrphans) {
    if (priorCheck?.kind === "service-managed" && priorCheck.servicePid === orphanPid) {
      continue;
    }
    if (legacyCheck?.kind === "service-managed" && legacyCheck.servicePid === orphanPid) {
      continue;
    }
    if (prior && priorCheck?.kind !== "service-managed" && orphanPid === prior.pid) {
      if (priorCheck?.kind === "stale") {
        refusedOrphanPids.add(orphanPid);
        orphanBlockers.push({ kind: "stale", pid: orphanPid, message: priorCheck.message });
      }
      continue;
    }
    if (legacy && legacyCheck?.kind !== "service-managed" && orphanPid === legacy.pid) {
      if (legacyCheck?.kind === "stale") {
        refusedOrphanPids.add(orphanPid);
        orphanBlockers.push({ kind: "stale", pid: orphanPid, message: legacyCheck.message });
      }
      continue;
    }
    if (excludedFromOrphanSweep.has(orphanPid)) continue;
    const liveness = probeAlive(r, orphanPid);
    if (liveness === "dead") continue;
    if (liveness === "eperm") {
      refusedOrphanPids.add(orphanPid);
      orphanBlockers.push({
        kind: "eperm",
        pid: orphanPid,
        message: `Refusing to signal orphan cloudflared PID ${orphanPid}: permission denied (EPERM). Stop it as its owner, then re-run.`,
      });
      continue;
    }
    const st = r.readStartTime(orphanPid);
    if (st === undefined) {
      if (probeAlive(r, orphanPid) === "dead") continue;
      refusedOrphanPids.add(orphanPid);
      orphanBlockers.push({
        kind: "refused",
        pid: orphanPid,
        message: `Refusing to signal orphan cloudflared PID ${orphanPid} (${safeCommand(r, orphanPid)}): its start time could not be read. Stop it yourself, then re-run this command.`,
      });
    } else {
      const recordedOwner = findPidOwner(r, initialState, orphanPid, st, {
        ignoreExactRecords: [
          prior?.serviceManaged ? prior : undefined,
          legacy?.serviceManaged ? legacy : undefined,
        ],
      });
      if (recordedOwner) {
        refusedOrphanPids.add(orphanPid);
        orphanBlockers.push({
          kind: "refused",
          pid: orphanPid,
          message: recordedOwner.unclear
            ? formatUnclearOwner(r, orphanPid, recordedOwner.record)
            : `Refusing to signal PID ${orphanPid} as an orphan: it is recorded for tunnel "${recordedOwner.record.tunnelName}". Tear that tunnel down first with \`parachute expose public --cloudflare off --tunnel-name ${recordedOwner.record.tunnelName}\`, or stop every tunnel with \`parachute expose public --cloudflare off\`.`,
        });
      } else if (r.forcePid !== undefined && r.forcePid === orphanPid && isValidPid(orphanPid)) {
        orphanTargets.set(orphanPid, st);
      } else {
        refusedOrphanPids.add(orphanPid);
        orphanBlockers.push({
          kind: "refused",
          pid: orphanPid,
          message: formatRefuseNoStartTime(orphanPid, safeCommand(r, orphanPid), upHint(orphanPid)),
        });
      }
    }
  }

  if (orphanBlockers.length > 0) {
    if (orphanBlockers.filter((b) => b.kind === "refused").length > 1) {
      r.log(
        "Multiple unverified cloudflared connectors are running; stop them before re-exposing:",
      );
    }
    for (const b of orphanBlockers) r.log(b.message);
    return 1;
  }

  // Every refusal is behind us; nothing has been created, routed or stopped yet.
  if (!tunnel) {
    r.log(`Creating Cloudflare tunnel "${r.tunnelName}"…`);
    try {
      tunnel = await createTunnel(r.runner, r.tunnelName);
    } catch (err) {
      return reportCloudflaredError(err, r.log);
    }
    tunnelCheck = checkTunnel(r, tunnel, true);
    if (!tunnelCheck.ok) {
      r.log(tunnelCheck.message);
      return 1;
    }
    r.log(`✓ Created tunnel ${tunnel.id}`);
    r.log(
      "  Each machine gets its own dedicated tunnel — you don't need to run `cloudflared tunnel create` separately; expose does it.",
    );
  } else {
    // Reuse-path credentials verification + self-heal (#593). `findTunnelByName`
    // only proves the tunnel exists ACCOUNT-side. The connector needs the LOCAL
    // credentials file (`~/.cloudflared/<uuid>.json`, written at `tunnel create`
    // time) to authenticate — and that file gets lost on clean-slate flows
    // (`rm -rf ~/.parachute` and friends) while the account-side tunnel
    // survives. The field repro: tunnel reused, "✓ tunnel up" printed, connector
    // crash-looping on "credentials file … doesn't exist", every request → 1033.
    //
    // If the creds file is missing we recreate the tunnel: delete the
    // account-side tunnel by name (`--force`, so a stale registered connector
    // doesn't block it), then `tunnel create` re-writes a fresh creds file. The
    // new tunnel gets a new UUID; `routeDns` below uses `--overwrite-dns`, so the
    // hostname's CNAME is repointed at the new UUID even though it pointed at the
    // old one. The field case confirmed `tunnel delete` + re-run heals cleanly.
    if (tunnelCheck?.credsExist) {
      r.log(`✓ Reusing existing tunnel "${r.tunnelName}" (${tunnel.id})`);
    } else {
      r.log(
        `⚠ Tunnel "${r.tunnelName}" (${tunnel.id}) exists in Cloudflare, but its local credentials`,
      );
      r.log(
        `  file is missing (${tunnelCheck?.credsFile}) — the connector can't authenticate from this`,
      );
      r.log("  machine. Recreating the tunnel so a fresh credentials file is written…");
      try {
        await deleteTunnel(r.runner, r.tunnelName);
      } catch (err) {
        if (err instanceof CloudflaredError) {
          r.log("");
          r.log(`✗ Couldn't delete the stale tunnel automatically: ${err.message}`);
          r.log("");
          r.log("Recover manually, then re-run this command:");
          r.log(`    cloudflared tunnel delete --force ${r.tunnelName}`);
          r.log(`    parachute expose public --cloudflare --domain ${hostname}`);
          return 1;
        }
        throw err;
      }
      try {
        tunnel = await createTunnel(r.runner, r.tunnelName);
      } catch (err) {
        return reportCloudflaredError(err, r.log);
      }
      tunnelCheck = checkTunnel(r, tunnel, true);
      if (!tunnelCheck.ok) {
        r.log(tunnelCheck.message);
        return 1;
      }
      r.log(`✓ Recreated tunnel ${tunnel.id} (fresh credentials written).`);
    }
  }

  r.log(`Routing DNS: ${hostname} → tunnel ${tunnel.id}…`);
  try {
    await routeDns(r.runner, r.tunnelName, hostname);
  } catch (err) {
    if (err instanceof CloudflaredError) {
      r.log("");
      r.log(`✗ DNS route failed: ${err.message}`);
      r.log("");
      r.log("Common causes:");
      r.log(`  1. The apex of ${hostname} isn't a Cloudflare zone on this account.`);
      r.log("     Add the domain at https://dash.cloudflare.com → Add site, then re-run.");
      r.log(`  2. ${hostname} already has a conflicting DNS record.`);
      r.log("     Remove it at https://dash.cloudflare.com → DNS for that zone, then re-run.");
      return 1;
    }
    throw err;
  }
  r.log("✓ DNS routed.");

  // Post-route DNS self-diagnosis (hub#487). `cloudflared tunnel route dns`
  // can succeed (the CNAME is written in Cloudflare's API) while the hostname
  // is still NOT actually serving the tunnel — two shapes Aaron hit:
  //   (a) a "pending" zone whose nameservers aren't switched at the registrar
  //       yet, so the record exists in Cloudflare but nothing resolves; and
  //   (b) a subdomain shadowed by a Cloudflare Pages project on the same zone,
  //       so the edge 404s the tunnel.
  // Both previously printed "✓ DNS routed" + the URLs as if fine. This check
  // is best-effort and strictly NON-FATAL — it only adds a warning; it never
  // changes the exit code or blocks the expose. Fast: one DNS lookup with a
  // built-in timeout in `resolveHost`.
  await diagnoseDns(hostname, r);

  writeConfig(
    {
      tunnelUuid: tunnel.id,
      credentialsFile: tunnelCheck.credsFile,
      hostname,
      // Route into the hub, not vault directly. The hub dispatches
      // discovery / admin / OAuth / per-vault proxy / generic /<svc>/*
      // — same shape Tailscale Funnel uses (single mount → hub catchall).
      // Pre-fix this was `vaultEntry.port`, which served vault's own 404
      // page on every request that wasn't /vault/<name>/… — admin SPA and
      // OAuth surfaces were unreachable from the public URL.
      servicePort: hubPort,
    },
    r.configPath,
    pathFsOpts(r, r.configPath),
  );
  r.log(`✓ Wrote ${r.configPath}`);

  // Stop phase (order matters — Claude N4):
  //   1. Stop authorized orphan connectors BEFORE stopping the working `prior`
  //      connector, so an `EPERM` failure on an orphan never leaves the tunnel down.
  //   2. Remove/stop the legacy shared `"parachute"` tunnel (if migrating away).
  //   3. Stop the verified `prior` connector for this tunnel.
  const signalledPids = new Set<number>();
  // A PID that changed hands mid-run may now serve the new tunnel or the legacy
  // one, whichever record it came from, so look for it under both.
  const mayStillServe = (pid: number): boolean =>
    [
      safeConnectorPids(r, tunnel.id, r.configPath, r.tunnelName),
      ...(legacy
        ? [safeConnectorPids(r, legacy.tunnelUuid, legacy.configPath, legacy.tunnelName)]
        : []),
    ].some((found) => !found.ok || found.pids.includes(pid));

  const knownStaleServiceRecords = [
    prior?.serviceManaged ? prior : undefined,
    legacy?.serviceManaged ? legacy : undefined,
  ];
  for (const [orphanPid, expectedStart] of orphanTargets) {
    const stopRes = await stopVerifiedProcess(r, orphanPid, expectedStart, {
      tunnels: sweptTunnels,
      signalledPids,
      ignoreExactRecords: knownStaleServiceRecords,
    });
    if (stopRes.status === "failed") return 1;
    if (stopRes.status === "stale") {
      if (mayStillServe(orphanPid)) {
        r.log(
          `Refusing to continue: orphan PID ${orphanPid} changed start time and may still serve this tunnel.`,
        );
        return 1;
      }
    } else if (stopRes.signalled) {
      r.log(`Stopped orphan cloudflared connector (pid ${orphanPid}).`);
    }
  }

  let legacyHandled = false;
  if (legacy) {
    // Remove any boot service for the legacy shared tunnel before stopping its
    // connector, so a service doesn't restart the connector we're migrating
    // away from. Service-managed connectors are stopped strictly through the
    // service manager (never by raw signal).
    const legacyRemoval = r.removeService({ tunnelName: DEFAULT_TUNNEL_NAME });
    for (const line of legacyRemoval.messages) r.log(line);
    if (legacyRemoval.failed) {
      r.log(
        `✗ Could not stop or remove the legacy connector service for tunnel "${DEFAULT_TUNNEL_NAME}"; keeping legacy state.`,
      );
      return 1;
    }
    if (legacyCheck?.kind === "service-managed") {
      const stopRes = await verifyServiceStopped(
        r,
        legacy,
        legacyCheck.servicePid,
        legacyCheck.serviceStartTime,
      );
      if (stopRes.status === "failed") return 1;
      if (legacyCheck.servicePid !== undefined || legacyRemoval.removed) {
        r.log(
          `Stopped legacy shared-tunnel connector service (migrated ${hostname} to dedicated tunnel ${r.tunnelName}).`,
        );
      }
      legacyHandled = true;
    } else if (legacyCheck?.kind === "verified") {
      const stopRes = await stopVerifiedProcess(r, legacy.pid, legacyCheck.startTime, {
        tunnels: [legacy],
        signalledPids,
        expectedRecord: legacy,
        ignoreExactRecords: stoppedByThisRun,
      });
      if (stopRes.status === "failed") return 1;
      if (stopRes.status === "stale") {
        staleIdentities.set(legacy.pid, stopRes.liveStartTime);
        if (mayStillServe(legacy.pid)) {
          r.log(
            `Refusing to drop legacy record "${DEFAULT_TUNNEL_NAME}": PID ${legacy.pid} changed start time during service removal and may still serve a tunnel.`,
          );
          return 1;
        }
      } else if (stopRes.signalled) {
        r.log(
          `Stopped legacy shared-tunnel connector (migrated ${hostname} to dedicated tunnel ${r.tunnelName}).`,
        );
      }
      legacyHandled = true;
    } else if (legacyCheck?.kind === "stale" || legacyCheck?.kind === "dead") {
      legacyHandled = true;
    }
  }

  if (prior && priorCheck?.kind === "verified") {
    const stopRes = await stopVerifiedProcess(r, prior.pid, priorCheck.startTime, {
      tunnels: [prior],
      signalledPids,
      expectedRecord: prior,
      ignoreExactRecords: stoppedByThisRun,
      servicesStoppedFirst: [legacy],
    });
    if (stopRes.status === "failed") return 1;
    if (stopRes.status === "stale") {
      staleIdentities.set(prior.pid, stopRes.liveStartTime);
      if (mayStillServe(prior.pid)) {
        r.log(
          `Refusing to continue: prior PID ${prior.pid} changed start time and may still serve this tunnel.`,
        );
        return 1;
      }
    } else if (stopRes.signalled) {
      r.log(`Stopped prior cloudflared connector (pid ${prior.pid}).`);
    }
  }

  // Install the reboot-persistent connector OS service (launchd / systemd) so
  // the connector survives a reboot. When the service installs successfully it
  // *becomes* the connector: we read its live MainPID via `readServicePid` and
  // its live startTime via `readStartTime` — never falling back to `pgrep` or
  // spawning a duplicate transient connector while the service is enabled.
  const installResult = r.installService({
    tunnelName: r.tunnelName,
    configPath: r.configPath,
    logPath: r.logPath,
  });
  for (const line of installResult.messages) r.log(line);

  let pid: number;
  let startTime: string;
  let serviceManaged = false;
  if (installResult.outcome === "installed") {
    if (installResult.restartFailed) {
      r.log(
        `✗ The connector service for "${r.tunnelName}" is installed, but restarting it failed. Check ${r.logPath} and retry.`,
      );
      if (!prior?.serviceManaged) {
        if (prior) {
          r.log(
            `  To remove the unit if unwanted: parachute expose public --cloudflare off --tunnel-name ${r.tunnelName}`,
          );
        } else {
          const target = installResult.servicePath ?? `the connector service for "${r.tunnelName}"`;
          r.log(
            `  No state record was written; if unwanted, disable/remove ${target} via systemctl/launchctl.`,
          );
        }
      }
      return 1;
    }
    serviceManaged = true;
    let verifiedPid: number | undefined;
    let verifiedStart: string | undefined;
    for (let attempt = 0; attempt < 5; attempt++) {
      const candidate = r.readServicePid({ tunnelName: r.tunnelName });
      if (
        isValidPid(candidate) &&
        !refusedOrphanPids.has(candidate) &&
        !signalledPids.has(candidate) &&
        probeAlive(r, candidate) !== "dead"
      ) {
        const candidateStart = r.readStartTime(candidate);
        if (candidateStart !== undefined && staleIdentities.get(candidate) !== candidateStart) {
          verifiedPid = candidate;
          verifiedStart = candidateStart;
          break;
        }
      }
      if (attempt < 4) await r.sleep(200);
    }
    if (verifiedPid === undefined || verifiedStart === undefined) {
      r.log(
        `✗ The connector service for "${r.tunnelName}" was installed, but its running PID and start time could not be verified.`,
      );
      if (!prior?.serviceManaged) {
        const rollback = r.removeService({ tunnelName: r.tunnelName });
        for (const line of rollback.messages) r.log(line);
        const lingering = r.readServicePid({ tunnelName: r.tunnelName });
        if (rollback.failed) {
          r.log(
            `⚠ Could not stop or remove the newly enabled connector service for "${r.tunnelName}". Stop it with:`,
          );
          r.log(
            r.platform === "darwin"
              ? `    launchctl bootout gui/$(id -u)/${launchdLabel(r.tunnelName)}`
              : `    systemctl ${process.getuid?.() === 0 ? "" : "--user "}stop ${systemdUnitName(r.tunnelName)}`,
          );
        } else if (isValidPid(lingering)) {
          r.log(
            `⚠ Rolled back install, but the service still reports PID ${lingering}; stop it via your service manager.`,
          );
        } else if (typeof lingering === "string") {
          r.log("⚠ Rolled back install, but could not confirm with the service manager.");
        } else if (rollback.removed) {
          r.log("  Rolled back the newly enabled connector service.");
        }
      }
      r.log("  Did not start a duplicate transient connector while the service is enabled.");
      r.log(`  Check the service status and logs (${r.logPath}) before retrying.`);
      return 1;
    }
    pid = verifiedPid;
    startTime = verifiedStart;
  } else {
    if (priorCheck?.kind === "service-managed") {
      // Ask again: on macOS a failed install has already told the old service to
      // stop, so wait out its drain. On Linux it was left running.
      let servicePid = r.readServicePid({ tunnelName: r.tunnelName });
      let observedPid = priorCheck.servicePid;
      let observedStart = priorCheck.serviceStartTime;
      const trackServicePid = (candidate: ServicePid) => {
        if (isValidPid(candidate) && candidate !== observedPid) {
          observedPid = candidate;
          const st = r.readStartTime(candidate);
          observedStart = typeof st === "string" && st.length > 0 ? st : undefined;
        }
      };
      trackServicePid(servicePid);
      for (
        let i = 0;
        r.platform === "darwin" && typeof servicePid === "number" && i < STOP_WAIT_POLLS;
        i++
      ) {
        if (i === STOP_NOTICE_POLL) r.log(STOP_NOTICE);
        await r.sleep(STOP_POLL_MS);
        servicePid = r.readServicePid({ tunnelName: r.tunnelName });
        trackServicePid(servicePid);
      }
      if (servicePid !== undefined) {
        r.log(
          typeof servicePid === "string"
            ? "✗ Could not refresh the connector service or ask whether the existing one is running. Did not start a duplicate transient connector."
            : `✗ Could not refresh the connector service, and the existing service is still running (pid ${servicePid}). Did not start a duplicate transient connector.`,
        );
        return 1;
      }
      // Not running now, but a unit between restarts would come back beside the
      // transient connector. Remove it first.
      const removal = r.removeService({ tunnelName: r.tunnelName });
      for (const line of removal.messages) r.log(line);
      if (removal.failed) {
        r.log(
          `✗ Could not stop or remove the existing connector service for tunnel "${r.tunnelName}". Did not start a duplicate transient connector.`,
        );
        return 1;
      }
      // The prior PID may still be draining; the second wait below covers it.
      const stopped = await verifyServiceStopped(
        r,
        prior!,
        observedPid,
        observedStart,
        new Set(priorCheck.servicePid !== undefined ? [priorCheck.servicePid] : []),
      );
      if (stopped.status === "failed") return 1;
      if (priorCheck.servicePid !== undefined && priorCheck.servicePid !== observedPid) {
        const priorStopped = await verifyServiceStopped(
          r,
          prior!,
          priorCheck.servicePid,
          priorCheck.serviceStartTime,
        );
        if (priorStopped.status === "failed") return 1;
      }
    }
    // Fallback: no boot service. Spawn the transient connector (won't survive
    // a reboot — warned below).
    const connector = r.spawner.spawn(
      ["cloudflared", "tunnel", "--config", r.configPath, "run"],
      r.logPath,
      pathFsOpts(r, r.logPath),
    );
    pid = connector.pid;
    // Read once, in the same tick as the spawn: until this process reaps the
    // child, its PID can't be reused. A later retry could read another process.
    const spawnedStart = r.readStartTime(pid);
    if (spawnedStart === undefined) {
      r.log(
        `✗ Could not read the start time of the new cloudflared connector (pid ${pid}), so a later \`off\` could not prove it is ours. Stopping it.`,
      );
      await connector.stop();
      r.log(
        `  Stopped it. ${hostname} is not being served from this machine. See ${r.logPath}, then re-run this command.`,
      );
      return 1;
    }
    startTime = spawnedStart;
  }

  const record: CloudflaredTunnelRecord = {
    pid,
    startTime,
    tunnelUuid: tunnel.id,
    tunnelName: r.tunnelName,
    hostname,
    startedAt: r.now().toISOString(),
    configPath: r.configPath,
    // Only serialize the flag when true — keep the state JSON clean for the
    // common (transient-fallback) case; absent reads as unmanaged.
    ...(serviceManaged ? { serviceManaged: true } : {}),
  };
  // Persist the shared cross-provider expose record. Without this, the
  // Tailscale path was the only one writing expose-state.json — so after a
  // Cloudflare bring-up `readExposeState()` returned undefined and downstream
  // consumers fell back to loopback:
  //   - init's `resolveAdminUrl` printed http://127.0.0.1:1939/admin/ instead
  //     of the public URL.
  //   - lifecycle's `resolveHubOrigin` (and the hub#460 vault `.env`
  //     PARACHUTE_HUB_ORIGIN persistence) kept the loopback origin, so vault's
  //     OAuth `iss` claim didn't match the public host — the "rejected on
  //     reconnect" P0 on Cloudflare deploys.
  // Mode is "subdomain": cloudflared routes the whole FQDN at the hub catchall
  // (one ingress → hub), unlike the Tailscale path's "path" routing. The single
  // proxy entry mirrors the hub-catchall shape the Tailscale Funnel path plans.
  const exposeState: ExposeState = {
    version: 1,
    layer: "public",
    mode: "subdomain",
    canonicalFqdn: hostname,
    port: hubPort,
    funnel: false,
    entries: [
      {
        kind: "proxy",
        mount: "/",
        target: `http://localhost:${hubPort}`,
        service: "hub",
      },
    ],
    hubOrigin,
  };
  // Re-read the latest state under lock immediately before writing so
  // concurrent `up`/`off` calls never clobber one another (Codex N4 / R2 N5).
  // Update expose-state.json under the same lock so concurrent `off` never
  // observes the new tunnel record without its shared expose record.
  let recorded = false;
  try {
    await withCloudflaredStateLock(
      r.statePath,
      () => {
        let latestState = readCloudflaredState(r.statePath, fsOpts);
        if (
          legacyHandled &&
          legacy &&
          sameTunnelRecord(findTunnelRecord(latestState, DEFAULT_TUNNEL_NAME), legacy)
        ) {
          latestState = withoutTunnelRecord(latestState, DEFAULT_TUNNEL_NAME);
        }
        writeCloudflaredState(withTunnelRecord(latestState, record), r.statePath, fsOpts);
        writeExposeState(exposeState, r.exposeStatePath);
        recorded = true;
      },
      fsOpts,
    );
  } catch (err) {
    if (!recorded) {
      r.log(
        `✗ The connector (pid ${pid}) is running, but its state could not be saved, so \`off\` may not find it. Fix the error below, then re-run ${upHint(pid)}.`,
      );
    } else {
      // The lock was lost while saving, so another `off` or `up` may have changed
      // the exposure since. Leave vault's origin as it is (Codex R5 N3).
      r.log(
        `✗ The connector (pid ${pid}) is running, but another parachute expose may have changed the saved state, so nothing was changed in vault. Once no other expose is running, re-run ${upHint(pid)}.`,
      );
    }
    throw err;
  }

  // Persist the public hub origin into vault's `.env` and restart vault — the
  // durable half of the OAuth issuer-mismatch fix on Cloudflare deploys.
  //
  // The bug (vault 401s every hub token on a Cloudflare deploy): the Tailscale
  // path gets this for free because it auto-restarts vault, and that restart
  // flows the freshly-written expose-state `hubOrigin` into `vault/.env` via
  // lifecycle's `persistVaultHubOrigin`. The Cloudflare path wrote expose-state
  // but never touched vault's `.env` or restarted it, so the launchd / systemd
  // daemon kept booting vault with NO `PARACHUTE_HUB_ORIGIN` → vault fell back
  // to loopback as its expected issuer → every hub-minted token (whose `iss`
  // is the public origin) failed the `iss` check → 401 → "You're not signed in
  // to the hub." We mirror the Tailscale path here exactly.
  //
  // The supervised restart helper writes the durable `.env` (skipping loopback,
  // so a `--hub-origin http://127.0.0.1` override never bakes a dead issuer in)
  // and makes the running vault re-read it immediately rather than waiting for
  // the next reboot.
  //
  // hub#564: vault may not be installed yet (init exposes BEFORE installing the
  // vault module). Resolve the entry once, here, and gate the vault-restart +
  // the Vault-URL footer on it — restarting a not-installed vault would just
  // fail and print a spurious warning. When present, a well-formed manifest
  // always lists at least one mount path.
  const vaultEntry = (() => {
    try {
      return readManifestLenient(r.manifestPath).services.find((s) => s.name === "parachute-vault");
    } catch {
      return undefined;
    }
  })();

  // §4.3c: drive the restart through the running Supervisor
  // (`driveModuleOp("vault", "restart")`), which re-injects the hub's current
  // origin; `restartHubDependentViaSupervisor` also persists the durable `.env`
  // + self-heals the operator-token issuer. Phase 5b retired the detached
  // `lifecycle.restart` arm. Skipped entirely when vault isn't installed.
  if (vaultEntry) {
    r.log("");
    r.log("Restarting vault to pick up new hub origin…");
    const rcode = await restartHubDependentViaSupervisor({
      short: "vault",
      hubOrigin,
      configDir: r.configDir,
      sup: r.sup,
      log: r.log,
    });
    if (rcode !== 0) {
      r.log(
        "⚠ vault restart failed. Run manually once the issue is resolved: parachute restart vault",
      );
    }
  }

  // Post-start connection verification (#593). The connector pid existing is
  // NOT proof it connected — the field repro had a live pid crash-looping on a
  // missing creds file, with every public request returning Cloudflare error
  // 1033 (tunnel registered, no connector) while the CLI printed "✓ tunnel up".
  // Poll `cloudflared tunnel info` for a live edge connection, bounded. On
  // timeout, fail LOUDLY with the connector log path + the crash-loop signature
  // to grep for, instead of claiming success.
  r.log("");
  r.log("Verifying the connector established a tunnel connection…");
  const connected = await r.verifyConnection({
    runner: r.runner,
    tunnelName: r.tunnelName,
    timeoutMs: r.verifyTimeoutMs,
    pollMs: r.verifyPollMs,
    sleep: r.sleep,
  });
  if (!connected) {
    r.log("");
    r.log(
      `✗ The cloudflared connector (pid ${pid}) started but never registered a tunnel connection`,
    );
    r.log(`  within ${Math.round(r.verifyTimeoutMs / 1000)}s. Public requests to ${hostname} will`);
    r.log("  return Cloudflare error 1033 (tunnel registered, no connector) until this resolves.");
    r.log("");
    r.log("Check the connector log for the crash-loop cause:");
    r.log(`    tail -n 50 ${r.logPath}`);
    r.log('  A repeating "credentials file … doesn\'t exist" line means the local credentials are');
    r.log(
      "  gone — re-run this command (it auto-recreates the tunnel). Other repeating errors point",
    );
    r.log("  at the specific failure. Confirm the connector once it's healthy with:");
    r.log(`    cloudflared tunnel info ${r.tunnelName}`);
    return 1;
  }
  r.log("✓ Connector connected.");

  const baseUrl = `https://${hostname}`;
  let vaultUrl: string | undefined;
  if (vaultEntry) {
    if (!vaultEntry.paths[0]) {
      r.log(
        `⚠ vault entry in services.json has no paths[]; defaulting to "/vault/default". Check the manifest.`,
      );
    }
    vaultUrl = `${baseUrl}${vaultEntry.paths[0] ?? "/vault/default"}`;
  }

  r.log("");
  r.log(`✓ Cloudflare tunnel up (pid ${pid}).`);
  r.log(`  Tunnel:  ${r.tunnelName} (dedicated to this machine)`);
  r.log(`  Open:    ${baseUrl}/`);
  r.log(`  Admin:   ${baseUrl}/admin/`);
  if (vaultUrl) r.log(`  Vault:   ${vaultUrl}`);
  r.log(`  OAuth:   ${hubOrigin}`);
  r.log(`  Logs:    ${r.logPath}`);
  r.log("");
  if (serviceManaged) {
    // The connector is now an OS service (launchd LaunchAgent on macOS, systemd
    // unit on Linux), so it starts on boot — no need to re-run expose after a
    // reboot. `parachute expose public --cloudflare off` stops + removes it.
    r.log("The connector runs on boot (via launchd/systemd) — it survives reboots. Re-running");
    r.log("the same command is still idempotent (same hostname → same dedicated tunnel).");
  } else {
    // Honest reboot caveat for the fallback path: the boot service couldn't be
    // installed (tool missing / unsupported platform / install failed — see the
    // warning printed above), so the connector is a detached background process
    // that does NOT survive a reboot. Re-running the same command brings it back.
    r.log("Note: a boot service couldn't be installed (see above), so the connector runs in the");
    r.log("background but does NOT survive a reboot. After a reboot, re-run:");
    r.log(`  parachute expose public --cloudflare --domain ${hostname}`);
  }
  // The connector guidance points at a vault MCP URL — only meaningful once a
  // vault is installed (hub#564: it may not be yet, when init exposes first).
  if (vaultUrl) {
    r.log("");
    r.log("Point a claude.ai / ChatGPT connector at:");
    r.log(`  ${vaultUrl}`);
    printAuthGuidance(r.log, vaultUrl);
  }
  // 2FA-enrollment warning when /admin/login is now reachable on the public
  // internet but the operator hasn't enrolled TOTP. Cloudflare exposure is
  // always public; tailnet/funnel mirrors this in `expose.ts`. See #186.
  printPublic2FAWarning({
    log: r.log,
    publicUrl: baseUrl,
    ...(r.vaultHome !== undefined ? { vaultHome: r.vaultHome } : {}),
    ...(r.vaultAuthStatus !== undefined ? { status: r.vaultAuthStatus } : {}),
  });
  return 0;
}

/**
 * Tear down ONE tunnel's processes: SIGTERM its connector and sweep any orphan
 * connectors for it (hub#487). Returns whether its record may be dropped plus
 * an exit code, so the caller commits the disk write once after tearing down
 * one or many tunnels. The connector kill is non-fatal-on-already-gone, fatal only
 * when SIGTERM itself errors on a live pid.
 */
interface PlannedTeardown {
  record: CloudflaredTunnelRecord;
  check: RecordCheck;
  orphanTargets: Map<number, string>;
  /** PIDs (with start times) that match this tunnel but that another target's teardown stops. */
  sharedPids: Map<number, string>;
}

async function teardownOne(
  r: Resolved,
  plan: PlannedTeardown,
  /** Records this run is stopping, without those it already failed to stop. */
  stoppable: readonly CloudflaredTunnelRecord[],
  /** Records whose service this run has proven stopped. */
  stoppedServices: readonly CloudflaredTunnelRecord[],
): Promise<{ removed: boolean; code: number }> {
  const { record, check, orphanTargets, sharedPids } = plan;
  // Remove the reboot-persistent connector service FIRST (when one owns this
  // tunnel) so a still-enabled launchd/systemd service doesn't immediately
  // restart the connector we SIGTERM below.
  const removal = r.removeService({ tunnelName: record.tunnelName });
  for (const line of removal.messages) r.log(line);
  if (removal.failed) {
    r.log(
      `✗ Could not stop or remove the connector service for tunnel "${record.tunnelName}"; keeping state.`,
    );
    return { removed: false, code: 1 };
  }

  if (check.kind === "service-managed") {
    const stopRes = await verifyServiceStopped(
      r,
      record,
      check.servicePid,
      check.serviceStartTime,
      new Set([...orphanTargets.keys(), ...sharedPids.keys()]),
    );
    if (stopRes.status === "failed") {
      return { removed: false, code: 1 };
    }
    if (check.servicePid !== undefined || removal.removed) {
      r.log(`✓ Stopped connector service for tunnel "${record.tunnelName}".`);
    } else {
      r.log(
        `No running connector service for tunnel "${record.tunnelName}"; clearing stale state.`,
      );
    }
  } else if (check.kind === "verified") {
    const stopRes = await stopVerifiedProcess(r, record.pid, check.startTime, {
      tunnels: [record],
      expectedRecord: record,
      ignoreExactRecords: stoppable,
      servicesStoppedFirst: stoppedServices,
    });
    if (stopRes.status === "failed") {
      return { removed: false, code: 1 };
    }
    if (stopRes.status === "stale") {
      // PID was reused during removeService; never clear state if it now serves
      // this tunnel (Claude N3).
      const recheck = safeConnectorPids(r, record.tunnelUuid, record.configPath, record.tunnelName);
      if (!recheck.ok || recheck.pids.includes(record.pid)) {
        r.log(
          `Refusing to clear state for tunnel "${record.tunnelName}": PID ${record.pid} changed start time during service removal and may still serve this tunnel.`,
        );
        return { removed: false, code: 1 };
      }
    } else if (stopRes.signalled) {
      r.log(`✓ Stopped cloudflared (pid ${record.pid}, tunnel "${record.tunnelName}").`);
    } else {
      r.log(`cloudflared (pid ${record.pid}) wasn't running; clearing stale state.`);
    }
  } else if (check.kind === "stale") {
    r.log(`${check.message} Clearing stale state without signalling.`);
  } else {
    r.log(`cloudflared (pid ${record.pid}) wasn't running; clearing stale state.`);
  }

  const ignoreServiceRecord = record.serviceManaged ? [record] : undefined;
  for (const [orphanPid, expectedStart] of orphanTargets) {
    const stopRes = await stopVerifiedProcess(r, orphanPid, expectedStart, {
      tunnels: [record],
      ignoreExactRecords: ignoreServiceRecord,
      // This tunnel's own service was proven stopped above.
      servicesStoppedFirst: [...stoppedServices, record],
    });
    if (stopRes.status === "failed") {
      return { removed: false, code: 1 };
    }
    if (stopRes.status === "stale") {
      const recheck = safeConnectorPids(r, record.tunnelUuid, record.configPath, record.tunnelName);
      if (!recheck.ok || recheck.pids.includes(orphanPid)) {
        r.log(
          `Refusing to clear state for tunnel "${record.tunnelName}": orphan PID ${orphanPid} changed start time during service removal and may still serve this tunnel.`,
        );
        return { removed: false, code: 1 };
      }
    } else if (stopRes.signalled) {
      r.log(`✓ Stopped orphan cloudflared connector (pid ${orphanPid}).`);
    }
  }

  return { removed: true, code: 0 };
}

function logTornDown(r: Resolved, record: CloudflaredTunnelRecord): void {
  r.log(`  ${record.hostname} is no longer reachable through this machine.`);
  r.log(
    `  Tunnel "${record.tunnelName}" (${record.tunnelUuid}) remains defined in Cloudflare; re-running`,
  );
  // Only suggest `--tunnel-name` for a custom name. The auto-derived name
  // (and the legacy shared "parachute" name) need no flag — re-running with
  // just --domain re-derives the per-hostname name (and migrates a legacy
  // record off the shared tunnel), which is exactly what we want.
  const isAutoName =
    record.tunnelName === deriveTunnelName(record.hostname) ||
    record.tunnelName === DEFAULT_TUNNEL_NAME;
  r.log(
    `  \`parachute expose public --cloudflare --domain ${record.hostname}${isAutoName ? "" : ` --tunnel-name ${record.tunnelName}`}\` reuses it.`,
  );
}

function tailscaleOwnsExposeState(path: string, fsOpts: { allowedRoot?: string }): boolean {
  if (isEmbeddedHome(dirname(path))) return false;
  const res = readRegularFileNoFollowResult(path, {
    maxBytes: 256 * 1024,
    ...fsOpts,
  });
  if (!res.ok) return false;
  try {
    const state = validateExposeState(JSON.parse(res.content), path);
    return state.layer !== "public" || state.funnel;
  } catch {
    return false;
  }
}

export async function exposeCloudflareOff(opts: ExposeCloudflareOpts = {}): Promise<number> {
  // The off-path has no hostname to derive a name from. When `--tunnel-name`
  // is set we use it; otherwise we resolve from cloudflared-state.json (below).
  // `DEFAULT_TUNNEL_NAME` is only the inert `resolve` fallback here — the
  // state-driven branch never relies on it.
  const r = resolve(opts, DEFAULT_TUNNEL_NAME);
  if (opts.tunnelName !== undefined && !isValidTunnelName(r.tunnelName)) {
    r.log(
      `parachute expose public --cloudflare off: --tunnel-name must be alphanumeric with -/_ (got "${r.tunnelName}").`,
    );
    return 1;
  }
  if (r.forcePid !== undefined && !isValidPid(r.forcePid)) {
    r.log("parachute expose public --cloudflare off: --force-pid requires an integer PID > 1.");
    return 1;
  }
  const fsOpts = stateFsOpts(r);
  const stateBefore = readCloudflaredState(r.statePath, fsOpts);
  const records = listTunnelRecords(stateBefore);

  // Decide which records to tear down.
  //   - explicit `--tunnel-name` → exactly that one (or a not-found message).
  //   - no flag, 0 tunnels        → nothing to do.
  //   - no flag, exactly 1        → that one.
  //   - no flag, ≥2               → ALL of them. A bare `expose public
  //     --cloudflare off` means "stop all public Cloudflare exposure on this
  //     machine"; tearing down only one would leave the box half-exposed with
  //     no obvious signal which tunnel survived.
  let targets: CloudflaredTunnelRecord[];
  if (opts.tunnelName !== undefined) {
    const record = findTunnelRecord(stateBefore, r.tunnelName);
    if (!record) {
      if (records.length > 0) {
        const others = records.map((t) => t.tunnelName).join(", ");
        r.log(
          `No Cloudflare exposure recorded for tunnel "${r.tunnelName}". Other tunnels: ${others}.`,
        );
      } else {
        r.log("No Cloudflare exposure recorded. Nothing to tear down.");
      }
      return 0;
    }
    targets = [record];
  } else {
    if (records.length === 0) {
      r.log("No Cloudflare exposure recorded. Nothing to tear down.");
      return 0;
    }
    if (records.length > 1) {
      r.log(
        `Tearing down all ${records.length} recorded Cloudflare tunnels: ${records
          .map((t) => t.tunnelName)
          .join(", ")}.`,
      );
    }
    targets = records;
  }

  // Prove the state lock can be taken before stopping anything.
  await withCloudflaredStateLock(r.statePath, () => {}, { ...fsOpts, createParent: false });

  // Rule 1 (Check, then act): verify every target record and orphan connector
  // BEFORE removing any service, signalling any process, or modifying state.
  const plans: PlannedTeardown[] = [];
  const blockers: string[] = [];
  for (const record of targets) {
    const offHint = (pid: number) =>
      `with \`parachute expose public --cloudflare off --tunnel-name ${record.tunnelName} --force-pid ${pid}\``;
    const check = record.serviceManaged
      ? checkServiceManagedRecord(r, record)
      : checkRecordIdentity(r, record);
    const sweepRes = safeConnectorPids(r, record.tunnelUuid, record.configPath, record.tunnelName);
    if (!sweepRes.ok) return 1;
    const orphanTargets = new Map<number, string>();
    const sharedPids = new Map<number, string>();
    const recordSeenAsOrphan =
      check.kind !== "service-managed" && sweepRes.pids.includes(record.pid);

    if (
      check.kind === "eperm" ||
      check.kind === "service-unknown" ||
      check.kind === "unreadable-start-time" ||
      check.kind === "refused-no-start-time" ||
      check.kind === "not-our-connector"
    ) {
      blockers.push(check.message);
    } else if (check.kind === "stale" && recordSeenAsOrphan) {
      // Claude N3: never report stopped or clear state while a connector for
      // this tunnel may still be running at `record.pid` with a mismatched startTime.
      blockers.push(
        `${check.message} Process still matches this tunnel's command line; stop it manually before tearing down.`,
      );
    } else if (check.kind === "verified") {
      const owner = findPidOwner(r, stateBefore, record.pid, check.startTime, {
        ignoreExactRecords: targets,
        servicesStoppedFirst: targets,
      });
      if (owner) blockers.push(formatSharedPid(r, record.pid, record.tunnelName, owner));
    }

    for (const orphanPid of sweepRes.pids) {
      if (check.kind === "service-managed" && check.servicePid === orphanPid) continue;
      if (check.kind !== "service-managed" && orphanPid === record.pid) continue;
      const liveness = probeAlive(r, orphanPid);
      if (liveness === "dead") continue;
      if (liveness === "eperm") {
        blockers.push(
          `Refusing to signal orphan cloudflared PID ${orphanPid}: permission denied (EPERM). Stop it as its owner, then re-run.`,
        );
        continue;
      }
      const st = r.readStartTime(orphanPid);
      if (st === undefined) {
        if (probeAlive(r, orphanPid) === "dead") continue;
        blockers.push(
          `Refusing to signal orphan cloudflared PID ${orphanPid} (${safeCommand(r, orphanPid)}): its start time could not be read. Stop it yourself, then re-run this command.`,
        );
      } else {
        const found = findPidOwner(r, stateBefore, orphanPid, st, {
          ignoreTunnelName: record.tunnelName,
        });
        if (found?.unclear) {
          blockers.push(formatUnclearOwner(r, orphanPid, found.record));
        } else if (found) {
          const recordedOwner = found.record;
          // That tunnel's own teardown, in this same run, stops or refuses it. A
          // service-managed one stops only the PID its service manager reports.
          if (
            targets.includes(recordedOwner) &&
            (!recordedOwner.serviceManaged ||
              r.readServicePid({ tunnelName: recordedOwner.tunnelName }) === orphanPid)
          ) {
            sharedPids.set(orphanPid, st);
            continue;
          }
          blockers.push(
            `Refusing to signal PID ${orphanPid} as an orphan of tunnel "${record.tunnelName}": it is recorded for tunnel "${recordedOwner.tunnelName}". ${
              targets.includes(recordedOwner)
                ? `Its service manager doesn't report that PID. ${UNPROVEN_PID_ADVICE}`
                : "Stop every tunnel together with `parachute expose public --cloudflare off`."
            }`,
          );
        } else if (r.forcePid !== undefined && r.forcePid === orphanPid && isValidPid(orphanPid)) {
          orphanTargets.set(orphanPid, st);
        } else {
          blockers.push(
            formatRefuseNoStartTime(orphanPid, safeCommand(r, orphanPid), offHint(orphanPid)),
          );
        }
      }
    }

    plans.push({ record, check, orphanTargets, sharedPids });
  }

  if (blockers.length > 0) {
    for (const msg of blockers) r.log(msg);
    return 1;
  }

  const stoppedPlans: PlannedTeardown[] = [];
  let failed = false;
  // Services first: a connector that a service owns is stopped by its service
  // manager, never by a signal sent for another record that names the same PID.
  const ordered = [
    ...plans.filter((plan) => plan.check.kind === "service-managed"),
    ...plans.filter((plan) => plan.check.kind !== "service-managed"),
  ];
  let stoppable: readonly CloudflaredTunnelRecord[] = targets;
  const failedServices: SeenService[] = [];
  // Not asked about again: a slow answer would refuse with the teardown half done.
  const stoppedServices: CloudflaredTunnelRecord[] = [];
  for (const plan of ordered) {
    const { record, check } = plan;
    // A tunnel that couldn't be stopped keeps its PID, whoever else names it.
    const owner =
      check.kind === "verified"
        ? findPidOwner(r, stateBefore, record.pid, check.startTime, {
            ignoreExactRecords: stoppable,
            servicesStoppedFirst: stoppedServices,
            failedServices,
          })
        : undefined;
    if (owner && probeAlive(r, record.pid) !== "dead") {
      r.log(
        !owner.unclear && targets.includes(owner.record)
          ? `✗ Did not signal PID ${record.pid} (tunnel "${record.tunnelName}"): it is also recorded for tunnel "${owner.record.tunnelName}", which could not be stopped. Fix the error above, then re-run this command.`
          : `✗ ${formatSharedPid(r, record.pid, record.tunnelName, owner)}`,
      );
      failed = true;
      stoppable = stoppable.filter((t) => t !== record);
      continue;
    }
    const result = await teardownOne(r, plan, stoppable, stoppedServices);
    if (result.removed) {
      stoppedPlans.push(plan);
      if (check.kind === "service-managed") stoppedServices.push(record);
    }
    if (result.code !== 0) {
      failed = true;
      if (check.kind === "service-managed") {
        failedServices.push({ record, pid: check.servicePid, startTime: check.serviceStartTime });
      }
      stoppable = stoppable.filter((t) => t !== record);
    }
  }
  // A connector left to another tunnel's teardown must be gone before this
  // tunnel's record is dropped.
  const removedPlans = stoppedPlans.filter((plan) => {
    const { record } = plan;
    const running = [...plan.sharedPids].filter(([pid, start]) => {
      if (probeAlive(r, pid) === "dead") return false;
      const live = r.readStartTime(pid);
      if (!live || live === start) return true;
      // Reused: still ours to worry about if the new process serves this tunnel.
      const found = safeConnectorPids(r, record.tunnelUuid, record.configPath, record.tunnelName);
      return !found.ok || found.pids.includes(pid);
    });
    if (running.length === 0) {
      logTornDown(r, record);
      return true;
    }
    failed = true;
    r.log(
      `✗ PID ${running.map(([pid]) => pid).join(", ")} may still serve tunnel "${record.tunnelName}"; keeping state.`,
    );
    return false;
  });

  let anyReplaced = false;
  if (removedPlans.length > 0) {
    await withCloudflaredStateLock(
      r.statePath,
      () => {
        let state: CloudflaredState | undefined = readCloudflaredState(r.statePath, fsOpts);
        let droppedAny = false;
        for (const plan of removedPlans) {
          const current = findTunnelRecord(state, plan.record.tunnelName);
          if (!current) continue;
          if (sameTunnelRecord(current, plan.record)) {
            state = withoutTunnelRecord(state, plan.record.tunnelName);
            droppedAny = true;
          } else {
            anyReplaced = true;
            r.log(
              `⚠ Tunnel "${plan.record.tunnelName}" was replaced concurrently during teardown; preserved the new state record.`,
            );
          }
        }
        // Check the new state fits within the 256 KiB write limit before
        // removing expose-state.json or clearing vault's origin, so an oversize
        // refusal keeps every existing file intact.
        if (droppedAny && state) {
          serializeCloudflaredState(state, r.statePath);
        }
        // Clear the shared expose-state.json only when no Cloudflare tunnels
        // remain, no record was replaced concurrently, and no teardown failed,
        // under the same lock so a concurrent `up` never loses its expose-state.json.
        //
        // TODO(multi-tunnel) #588: with TWO CF tunnels up, tearing down the
        // last-written-up one while the other survives leaves vault/.env carrying
        // the dead tunnel's origin; retention remains the only safe choice here.
        // A saved pendingHostname keeps the state file alive with no tunnels in it.
        //
        // The tunnel records are dropped last: if deleting this file or clearing
        // vault's origin fails, re-running `off` still finds them and finishes.
        let clearedExpose = false;
        if (listTunnelRecords(state).length === 0 && !anyReplaced && !failed) {
          // A Tailscale exposure brought up later owns expose-state.json and the
          // vault's origin now. Leave both, or its teardown finds nothing.
          const exposeFsOpts = pathFsOpts(r, r.exposeStatePath);
          if (!tailscaleOwnsExposeState(r.exposeStatePath, exposeFsOpts)) {
            const gone =
              unlinkNoFollow(r.exposeStatePath, {
                allowedRoot: exposeFsOpts.allowedRoot ?? dirname(r.exposeStatePath),
              }) || lstatSync(r.exposeStatePath, { throwIfNoEntry: false }) === undefined;
            if (!gone) {
              failed = true;
              r.log(
                `✗ Could not delete ${r.exposeStatePath}; the hub may keep using the old public address. Delete it by hand, then re-run this command.`,
              );
              return;
            }
            clearedExpose = true;
          }
        }
        // Drop the persisted PARACHUTE_HUB_ORIGIN from vault's `.env` (#503). With
        // the last Cloudflare tunnel gone, the hub is loopback-only and mints
        // loopback-`iss` tokens; a stale public origin left in `vault/.env` would
        // pin a public expected issuer and 401 every request on the next vault
        // daemon restart ("not signed in to the hub" — the inverse of the bug
        // selfHealVaultHubOrigin closed). This mirrors exactly what the Tailscale
        // off-path does (`exposeOff` in expose.ts) — the Cloudflare path had been
        // the asymmetric gap. expose-state's own `hubOrigin` is cleared above,
        // so hub's per-request `resolveIssuer`/`exposeIssuerOrigin`
        // (which read expose-state) also stop minting the public iss after teardown.
        // No restart needed for the gap this closes — the next vault restart picks
        // up the cleared `.env` — but tell the operator so an already-running vault
        // doesn't keep validating against the now-dead public origin.
        //
        // Only once expose-state.json is gone, and still under the lock: a
        // concurrent `up` writes its origin after its own locked write, so this
        // never erases it, and a lost-lock error can't leave the origin behind.
        if (clearedExpose && clearVaultHubOrigin(r.configDir, r.log)) {
          r.log("  Restart vault to apply the loopback issuer now: `parachute restart vault`.");
        }
        if (droppedAny) {
          if (state) {
            writeCloudflaredState(state, r.statePath, fsOpts);
          } else {
            clearCloudflaredState(r.statePath, fsOpts);
          }
        }
      },
      { ...fsOpts, createParent: false },
    );
  }
  if (anyReplaced) failed = true;
  return failed ? 1 : 0;
}

function reportCloudflaredError(err: unknown, log: (line: string) => void): number {
  if (err instanceof CloudflaredError) {
    log(`✗ ${err.message}`);
    return 1;
  }
  throw err;
}
