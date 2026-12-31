import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { CONFIG_DIR } from "./config.ts";
import { isEmbeddedHome } from "./embedded-home.ts";
import {
  type ProcessIdentity,
  type ReadStartTimeFn,
  formatRefuseNoStartTime,
  formatRefuseStartTimeMismatch,
  matchesProcessIdentity,
  readProcessCommand,
  readProcessStartTime,
} from "./fs-trust.ts";
import { readHubInstanceFile } from "./hub-instance.ts";
import { type AliveFn, clearPid, defaultAlive, readPidRecord, runDir } from "./process-state.ts";

/**
 * Hub identity + port helpers + `stopHub` (the detached-stop path the migrate
 * cutover still uses). The hub is *not* a user-facing service (not in
 * services.json). Phase 5b retired the detached `ensureHubRunning` bringup — the
 * hub now runs under a platform unit (`parachute serve`, see `hub-unit.ts` /
 * `managed-unit.ts`); `init` brings it up via `installAndStartHubUnit`. This
 * file keeps `stopHub` (used by `migrate` to stop a legacy detached hub during
 * the cutover) + the canonical-port readers/writers.
 *
 * The hub lives under `svc = "hub"` in the process-state world, so its PID,
 * logs, and runtime files land at `~/.parachute/hub/{run,logs}/…`.
 */

export const HUB_SVC = "hub";
export const HUB_PACKAGE = "@openparachute/hub";
export const HUB_DEFAULT_PORT = 1939;
/**
 * The container `PARACHUTE_HOME` — the Render Blueprint (and the shared Fly
 * image) pins this exact path. `PARACHUTE_HOME === CONTAINER_HOME` is the most
 * reliable container-mode signal the hub has. Single source of truth so the
 * `/api/hub` status surface (`api-hub.ts`) and the in-place-vs-redeploy
 * detection (`hub-upgrade-mode.ts`) can't drift on the magic path.
 */
export const CONTAINER_HOME = "/parachute";

export function hubPortPath(configDir: string = CONFIG_DIR): string {
  return join(runDir(HUB_SVC, configDir), `${HUB_SVC}.port`);
}

const validPort = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n > 0 && n <= 65535;

export function readHubPort(configDir: string = CONFIG_DIR): number | undefined {
  // An embedded home never reads hub/run/hub.port (v0.8 PLAN §3 "Issuer"); its ports are in run/ready.json.
  if (isEmbeddedHome(configDir)) return undefined;
  const p = hubPortPath(configDir);
  if (!existsSync(p)) return undefined;
  const n = Number.parseInt(readFileSync(p, "utf8").trim(), 10);
  return validPort(n) ? n : undefined;
}

/**
 * Read the hub port from `run/ready.json` (written by `parachute serve --embedded` and any host-managed runner).
 * Its `pid` must be present and alive, so a stale file from a hard-killed process is ignored.
 */
export function readReadyHubPort(
  configDir: string = CONFIG_DIR,
  alive: AliveFn = defaultAlive,
): number | undefined {
  const p = join(configDir, "run", "ready.json");
  if (!existsSync(p)) return undefined;
  try {
    const raw = JSON.parse(readFileSync(p, "utf8")) as { pid?: unknown; listen?: unknown };
    // No live pid, no hub: a file without one can't be told from one a killed runner left.
    if (typeof raw?.pid !== "number" || !(raw.pid > 0 && alive(raw.pid))) return undefined;
    if (typeof raw?.listen !== "string") return undefined;
    const m = /:(\d+)$/.exec(raw.listen.trim());
    if (!m) return undefined;
    const n = Number(m[1]);
    return validPort(n) ? n : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Read `server.port` directly from `<configDir>/parachute.yaml` as a fallback when `PORT` was not already
 * copied into the environment by the top-level CLI dispatcher. Returns undefined if absent or invalid.
 */
export function readParachuteYamlServerPort(configDir: string = CONFIG_DIR): number | undefined {
  const p = join(configDir, "parachute.yaml");
  if (!existsSync(p)) return undefined;
  try {
    const lines = readFileSync(p, "utf8").split(/\r?\n/);
    let inServer = false;
    let childIndent: string | undefined; // the indent of server's own keys; deeper lines belong to nested maps
    for (const line of lines) {
      if (/^\s*(?:#.*)?$/.test(line)) continue;
      if (!/^\s/.test(line)) {
        inServer = /^server:\s*(?:#.*)?$/.test(line);
        childIndent = undefined;
        continue;
      }
      if (!inServer) continue;
      const indent = /^\s+/.exec(line)![0];
      childIndent ??= indent;
      if (indent !== childIndent) continue;
      const m = /^\s+port:\s*(?:['"]?(\d+)['"]?)\s*(?:#.*)?$/.exec(line);
      if (m) {
        const n = Number(m[1]);
        return validPort(n) ? n : undefined;
      }
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * The port the hub is running on right now: `run/ready.json` while its pid lives, else `hub/run/hub.port`, else
 * `hub-instance.json` while its pid lives (core's `parachute serve` runs the hub in its own process and never writes
 * hub.port: T-700 P1-2). Undefined when nothing runs.
 */
export function runningHubPort(configDir: string = CONFIG_DIR, alive: AliveFn = defaultAlive): number | undefined {
  const ready = readReadyHubPort(configDir, alive);
  if (ready !== undefined) return ready;
  const written = readHubPort(configDir);
  if (written !== undefined || isEmbeddedHome(configDir)) return written;
  const rec = readHubInstanceFile(configDir);
  return rec && rec.pid > 0 && validPort(rec.port) && alive(rec.pid) ? rec.port : undefined;
}

/**
 * The hub port CLI commands (`status`, `doctor`, `vault rename|rm|channel`, module-ops) talk to:
 *   1. The running hub's recorded port ({@link runningHubPort}: `run/ready.json` → `hub/run/hub.port` → `hub-instance.json`)
 *   2. `PORT` env var (beats `parachute.yaml`)
 *   3. `server.port` in `parachute.yaml`
 *   4. Canonical default (`1939`)
 */
export function hubPort(configDir: string = CONFIG_DIR, env: NodeJS.ProcessEnv = process.env): number {
  const running = runningHubPort(configDir);
  if (running !== undefined) return running;
  const raw = env.PORT ?? "";
  const envPort = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (validPort(envPort)) return envPort;
  const yamlPort = readParachuteYamlServerPort(configDir);
  if (yamlPort !== undefined) return yamlPort;
  return HUB_DEFAULT_PORT;
}

/**
 * The hub's port from recorded state only: the running hub's ({@link runningHubPort}), else `server.port` in
 * `parachute.yaml`, else 1939. The port CLI commands send the operator bearer to and the port an operator token's
 * `iss` names. Unlike {@link hubPort} it never reads an ambient `PORT`, which a shell may carry for an unrelated
 * server: the bearer never goes there, and no token is minted for a port the hub never had (T-700 R2-P1-09).
 */
export function recordedHubPort(configDir: string = CONFIG_DIR): number {
  return runningHubPort(configDir) ?? readParachuteYamlServerPort(configDir) ?? HUB_DEFAULT_PORT;
}

/**
 * The loopback hub base URL every hub-calling CLI command sends its operator bearer to (`vault rename`, `vault rm`,
 * `vault channel …`, module ops): {@link recordedHubPort}'s, so `run/ready.json` → `hub/run/hub.port` →
 * `hub-instance.json` → `parachute.yaml`'s `server.port` → 1939.
 */
export function resolveHubBaseUrl(configDir: string = CONFIG_DIR): string {
  return `http://127.0.0.1:${recordedHubPort(configDir)}`;
}

export function writeHubPort(port: number, configDir: string = CONFIG_DIR): void {
  const p = hubPortPath(configDir);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, `${port}\n`);
}

export function clearHubPort(configDir: string = CONFIG_DIR): void {
  const p = hubPortPath(configDir);
  if (existsSync(p)) rmSync(p, { force: true });
}

export type HubPortProbe = (port: number) => Promise<boolean>;
export type KillFn = (pid: number, signal: NodeJS.Signals | number) => void;
export type SleepFn = (ms: number) => Promise<void>;

/**
 * Find the PID of the process currently bound to `port` on the local host.
 * Returns undefined when nothing is listening (or when we couldn't determine
 * a PID — `lsof` missing, permission errors, etc.; the caller treats that
 * as "no orphan to adopt").
 *
 * The signature is injectable so tests can stub orphan detection without
 * shelling out to `lsof`. Production callers use `defaultPidOnPort` which
 * wraps `lsof -ti :<port> -sTCP:LISTEN`. macOS + Linux ship `lsof` by
 * default; Windows is out of scope for v0.6 — see hub#287.
 */
export type PidOnPortFn = (port: number) => number | undefined;

export const defaultKill: KillFn = (pid, signal) => {
  process.kill(pid, signal);
};

export const defaultSleep: SleepFn = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Default orphan-PID probe: `lsof -ti :<port> -sTCP:LISTEN` returns the
 * single PID listening on `port`, one per line. We take the first numeric
 * line — multiple PIDs would be unusual for a TCP LISTEN socket and would
 * still resolve to a valid target. Any failure (lsof not installed, no
 * output, garbage) returns undefined so callers fall through to the
 * "port held by something we can't see" path.
 */
export const defaultPidOnPort: PidOnPortFn = (port) => {
  try {
    const result = spawnSync("lsof", ["-ti", `:${port}`, "-sTCP:LISTEN"], {
      encoding: "utf8",
      timeout: 2000,
    });
    if (result.status !== 0) return undefined;
    const first = result.stdout
      .split("\n")
      .map((s) => s.trim())
      .find((s) => s.length > 0);
    if (first === undefined) return undefined;
    const pid = Number.parseInt(first, 10);
    return Number.isInteger(pid) && pid > 0 ? pid : undefined;
  } catch {
    return undefined;
  }
};

/**
 * True if `port` accepts a listen() on 127.0.0.1. We bind-then-close to
 * avoid racing: the common failure is "Aaron already has something on 1939",
 * and a listen probe catches both EADDRINUSE and EACCES without parsing
 * anything.
 */
export const defaultPortProbe: HubPortProbe = (port) =>
  new Promise((resolve) => {
    const server = createServer();
    server.once("error", () => resolve(false));
    server.once("listening", () => {
      server.close(() => resolve(true));
    });
    server.listen(port, "127.0.0.1");
  });

/**
 * Ensure-hub options shape. Phase 5b retired the detached `ensureHubRunning`
 * spawn this used to drive; `init`'s `defaultEnsureHubViaUnit` (hub-unit-backed)
 * reuses this opts shape for its parameter signature. Only `configDir` /
 * `startPort` / `log` are read on that path.
 */
export interface EnsureHubOpts {
  configDir?: string;
  /** Starting port (default 1939). */
  startPort?: number;
  log?: (line: string) => void;
}

export interface StopHubOpts {
  configDir?: string;
  kill?: KillFn;
  alive?: AliveFn;
  sleep?: SleepFn;
  now?: () => number;
  /** How long SIGTERM gets before SIGKILL. */
  killWaitMs?: number;
  pollIntervalMs?: number;
  /**
   * Look up the PID listening on a port. Defaults to `lsof -ti :<port>`
   * (macOS + Linux). Used by `stopHub` for orphan adoption when hub.port
   * is missing/stale but something is still bound to the canonical hub
   * port — see hub#287. Tests inject a stub.
   */
  pidOnPort?: PidOnPortFn;
  /**
   * Canonical hub port to probe for orphan adoption. Defaults to
   * `HUB_DEFAULT_PORT` (1939). The `hub.port` file is the primary source
   * when present; this is the fallback when the file is missing or its
   * PID is dead but the port is still bound.
   */
  canonicalPort?: number;
  /**
   * Live start-time reader for exact `(pid, startTime)` verification before any
   * signal (defaults to `readProcessStartTime`).
   */
  readStartTime?: ReadStartTimeFn;
  /**
   * Best-effort command reader for refusal messages (defaults to `readProcessCommand`).
   */
  readCommand?: (pid: number) => string | undefined;
  /**
   * Explicit operator authorization to signal this exact PID when no start time
   * was recorded (legacy pidfile or `lsof` orphan). Never overrides a recorded
   * start-time mismatch.
   */
  forcePid?: number;
  log?: (line: string) => void;
}

export async function stopHub(opts: StopHubOpts = {}): Promise<boolean> {
  const configDir = opts.configDir ?? CONFIG_DIR;
  const kill = opts.kill ?? defaultKill;
  const alive = opts.alive ?? defaultAlive;
  const sleep = opts.sleep ?? defaultSleep;
  const now = opts.now ?? Date.now;
  const killWaitMs = opts.killWaitMs ?? 5_000;
  const pollIntervalMs = opts.pollIntervalMs ?? 100;
  const pidOnPort = opts.pidOnPort ?? defaultPidOnPort;
  const canonicalPort = opts.canonicalPort ?? HUB_DEFAULT_PORT;
  const readStartTime = opts.readStartTime ?? readProcessStartTime;
  const readCommand = opts.readCommand ?? readProcessCommand;
  const log = opts.log ?? (() => {});

  // Resolve target PID: prefer the recorded pidfile, requiring an exact
  // `(pid, startTime)` match. Legacy pidfiles without a start time and `lsof`
  // port orphans are never signalled unless the operator passes matching `forcePid`.
  const rec = readPidRecord(HUB_SVC, configDir);
  let target: ProcessIdentity | undefined;
  let authorizedBy: "identity" | "force" | undefined;
  let killedOrphan = false;

  if (rec !== undefined && !alive(rec.pid)) {
    // Stale pidfile — clear it. Fall through to the port-probe below in
    // case the *port* is still held by an orphan (different PID than the
    // stale one we just cleared).
    clearPid(HUB_SVC, configDir);
  } else if (rec !== undefined) {
    if (rec.startTime !== undefined) {
      if (!matchesProcessIdentity(rec, readStartTime)) {
        log(formatRefuseStartTimeMismatch(rec.pid, readCommand(rec.pid)));
      } else {
        target = rec;
        authorizedBy = "identity";
      }
    } else if (Number.isSafeInteger(opts.forcePid) && opts.forcePid === rec.pid && rec.pid > 1) {
      target = { pid: rec.pid };
      authorizedBy = "force";
    } else {
      log(formatRefuseNoStartTime(rec.pid, readCommand(rec.pid)));
    }
  }

  if (target === undefined) {
    const orphanPid = pidOnPort(canonicalPort);
    if (orphanPid !== undefined && alive(orphanPid)) {
      if (!Number.isSafeInteger(opts.forcePid) || opts.forcePid !== orphanPid || orphanPid <= 1) {
        log(formatRefuseNoStartTime(orphanPid, readCommand(orphanPid)));
        return false;
      }
      log(
        `Detected orphan hub process holding port ${canonicalPort} (PID ${orphanPid}); stopping it (--force-pid).`,
      );
      target = { pid: orphanPid };
      authorizedBy = "force";
      killedOrphan = true;
    }
  }

  if (target === undefined) {
    clearHubPort(configDir);
    return false;
  }

  const pid = target.pid;
  const initialStartTime = authorizedBy === "force" ? readStartTime(pid) : target.startTime;

  try {
    kill(pid, "SIGTERM");
  } catch {
    // PID gone between alive() and kill(); treat as stopped.
    clearPid(HUB_SVC, configDir);
    clearHubPort(configDir);
    return true;
  }

  const deadline = now() + killWaitMs;
  while (now() < deadline && alive(pid)) {
    await sleep(pollIntervalMs);
  }
  if (alive(pid)) {
    if (authorizedBy === "identity") {
      if (!matchesProcessIdentity(target, readStartTime)) {
        log(`${formatRefuseStartTimeMismatch(pid, readCommand(pid))} Skipping SIGKILL.`);
        return false;
      }
    } else if (initialStartTime !== undefined && readStartTime(pid) !== initialStartTime) {
      log(`${formatRefuseStartTimeMismatch(pid, readCommand(pid))} Skipping SIGKILL.`);
      return false;
    }
    log(`hub didn't exit after ${killWaitMs}ms; sending SIGKILL.`);
    try {
      kill(pid, "SIGKILL");
    } catch {
      // Swallowed — racing against a just-exited process.
    }
  }

  clearPid(HUB_SVC, configDir);
  clearHubPort(configDir);
  if (killedOrphan) log(`✓ orphan hub process (PID ${pid}) stopped.`);
  return true;
}
