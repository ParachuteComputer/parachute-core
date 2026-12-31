/**
 * Healthcheck + error-log helpers for the CLI.
 *
 * Used by `vault status`, `vault restart`, and `vault doctor` to distinguish
 * three distinct failure modes that production wedged us on once already:
 *
 *   1. Launchd says the agent is loaded, but nothing is bound to the port.
 *   2. Something is bound to the port, but /health doesn't return 200.
 *   3. Everything is fine.
 *
 * The original CLI conflated these and reported "running" in cases where
 * start.sh was failing and the daemon was respawning in a crash loop.
 */

import { dlopen, FFIType, ptr } from "bun:ffi";
import { readFileSync, existsSync, realpathSync, openSync, fstatSync, closeSync, constants as fsConstants } from "fs";
import { isAbsolute, join, sep } from "path";
import { discoverRunningVaultUrl } from "./transcription-status.ts";
import { configRoot, DEFAULT_PORT, parsePort, processAlive, resolveVaultPort, savedVaultPort } from "./config.ts";
import {
  matchesProcessIdentity,
  parseExactLoopbackOrigin,
  readProcessStartTime,
  readRegularFileNoFollow,
} from "./fs-trust.ts";

export type HealthStatus =
  | "healthy"         // port bound + /health 200
  | "unhealthy"       // port bound but /health not 200
  | "not-listening"   // port closed (nothing accepting connections)
  | "error";          // other fetch failure

export interface HealthResult {
  status: HealthStatus;
  statusCode?: number;
  error?: string;
  latencyMs?: number;
  /** The 200 has the shape of a vault's `/health`. */
  vault?: boolean;
}

function vaultShaped(body: any): boolean {
  return body?.status === "ok" && (typeof body.embeddings?.enabled === "boolean" || typeof body.transcription?.status === "string");
}

/**
 * Probe http://127.0.0.1:<port>/health once. Short timeout so callers can
 * poll without hanging. Treats ECONNREFUSED as "not listening" explicitly so
 * the CLI can tell "daemon crashed" apart from "daemon running but wedged."
 */
/** `port` probes loopback; an origin (`http://host:port`) probes that address. */
export async function checkHealth(port: number | string, timeoutMs = 2000): Promise<HealthResult> {
  const start = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const base = typeof port === "string" ? port.replace(/\/+$/, "") : `http://127.0.0.1:${port}`;
    const resp = await fetch(`${base}/health`, {
      signal: controller.signal,
      redirect: "manual", // a vault never redirects, and another server must not send us elsewhere
    });
    const latencyMs = Date.now() - start;
    if (resp.status === 200) {
      const text = await resp.text();
      let vault = false;
      try {
        vault = vaultShaped(JSON.parse(text));
      } catch {} // not JSON: not a vault
      return { status: "healthy", statusCode: resp.status, latencyMs, vault };
    }
    try {
      await resp.body?.cancel();
    } catch {}
    return { status: "unhealthy", statusCode: resp.status, latencyMs };
  } catch (err: any) {
    const latencyMs = Date.now() - start;
    const msg = String(err?.message ?? err);
    // Bun surfaces ECONNREFUSED as "Unable to connect" / error code
    // "ConnectionRefused" depending on the version. Also catch DNS failures.
    if (
      /ECONNREFUSED|ConnectionRefused|Unable to connect|refused/i.test(msg) ||
      err?.code === "ECONNREFUSED"
    ) {
      return { status: "not-listening", error: msg, latencyMs };
    }
    if (err?.name === "AbortError" || /aborted|timeout/i.test(msg)) {
      return { status: "error", error: `timeout after ${timeoutMs}ms`, latencyMs };
    }
    return { status: "error", error: msg, latencyMs };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Poll /health until it returns a vault's healthy response or the overall budget expires.
 * Used by `vault restart` to turn a fire-and-forget launchctl bounce into a
 * blocking operation with a clear success/failure signal.
 */
export async function waitForHealthy(
  port: number,
  opts: { totalMs?: number; intervalMs?: number; perProbeTimeoutMs?: number } = {},
): Promise<HealthResult> {
  const totalMs = opts.totalMs ?? 10_000;
  const intervalMs = opts.intervalMs ?? 500;
  const perProbeTimeoutMs = opts.perProbeTimeoutMs ?? 1_500;
  const deadline = Date.now() + totalMs;

  let last: HealthResult = { status: "error", error: "never probed" };
  while (Date.now() < deadline) {
    // Never let a single probe's timeout push us past the total budget —
    // otherwise the worst case is totalMs + perProbeTimeoutMs, and the
    // "10s" the user sees from the CLI wouldn't match reality.
    const remainingBeforeProbe = deadline - Date.now();
    const probeBudget = Math.min(perProbeTimeoutMs, remainingBeforeProbe);
    if (probeBudget <= 0) break;
    last = await checkHealth(port, probeBudget);
    if (last.status === "healthy" && last.vault) return last;
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await new Promise((r) => setTimeout(r, Math.min(intervalMs, remaining)));
  }
  return last;
}

interface LiveReadyRecord {
  pid: number;
  url: string;
  startTime?: string;
  pidVerified: boolean;
}

function readLiveReadyRecord(home: string): LiveReadyRecord | undefined {
  const raw = readRegularFileNoFollow(join(home, "run", "ready.json"), { maxBytes: 256 * 1024 });
  if (raw === null) return undefined;
  try {
    const ready = JSON.parse(raw) as { pid?: unknown; startTime?: unknown; vault_listen?: unknown };
    if (
      typeof ready.pid !== "number" ||
      !Number.isSafeInteger(ready.pid) ||
      ready.pid <= 0 ||
      ready.pid > 0x7fffffff ||
      !processAlive(ready.pid)
    ) {
      return undefined;
    }
    if (typeof ready.vault_listen !== "string") return undefined;
    const url = parseExactLoopbackOrigin(ready.vault_listen);
    if (!url) return undefined;
    const hasStartTime = typeof ready.startTime === "string" && ready.startTime.length > 0;
    const pidVerified =
      hasStartTime &&
      matchesProcessIdentity({ pid: ready.pid, startTime: ready.startTime as string }, readProcessStartTime);
    return {
      pid: ready.pid,
      url,
      ...(hasStartTime ? { startTime: ready.startTime as string } : {}),
      pidVerified,
    };
  } catch {
    return undefined;
  }
}

/**
 * Every origin where a vault daemon belonging to `home` could answer (F-05); empty when this `PARACHUTE_HOME` has
 * no vault that could be running. The import guard probes each and refuses if any answers.
 *
 *   1. a live `<home>/run/ready.json` (exact loopback http `vault_listen` with a port, path/query ignored, while its
 *      safe-integer `pid` is alive — even if `startTime` is missing or mismatched; strict `(pid, startTime)` matching
 *      is for sending credentials, not this safety probe)
 *   2. non-embedded, as well: the `services.json` row (it may be stale) and each valid port in `ports` (where this
 *      home's settings say a standalone vault listens), else the default port
 *
 * An embedded `PARACHUTE_HOME` (`bootstrap --embedded`) omits `port:` and its vault never listens on the default
 * port, so it never probes an unrelated daemon on `127.0.0.1:1940`.
 */
export function vaultOriginsForHome(home: string, ...ports: Array<number | undefined>): string[] {
  const out = new Set<string>();
  const ready = readLiveReadyRecord(home);
  if (ready?.pidVerified) out.add(ready.url);
  // An embedded home publishes its running vault only in `run/ready.json`.
  if (existsSync(join(home, "embedded.json"))) {
    if (ready) out.add(ready.url);
    return [...out];
  }
  // A standalone home: its registered row and its own port come first so an
  // unverified ready.json (e.g. a reused pid) does not hijack status probes.
  const registered = discoverRunningVaultUrl({ homeDir: home, existsImpl: (p) => !p.endsWith("ready.json") && existsSync(p) });
  if (registered) out.add(registered);
  const valid = ports.filter((p) => parsePort(p) !== undefined);
  for (const port of valid.length > 0 ? valid : [DEFAULT_PORT]) out.add(`http://127.0.0.1:${port}`);
  if (ready) out.add(ready.url);
  return [...out];
}

/**
 * Probe every origin where this home's vault daemon could be listening ({@link vaultOriginsForHome}), and return
 * the ones that answer (or time out).
 *
 * Anything answering where this home's own files put its vault counts: commands that must not run beside a live
 * daemon rely on this. The port only the shell's `PORT` names (a foreground `serve` whose services.json row was
 * rewritten since) is as likely an unrelated server's, so there an answer that isn't shaped like a vault's doesn't
 * count. Each origin is asked once, so no second answer can contradict the first. No answer in time, or a 503 there,
 * says neither: it comes back as `error`, and the imports refuse on it. An unproven live `pid` in `run/ready.json`
 * (missing or mismatched `startTime`) also comes back as `error` with `unverifiedPid: true` even if its port is not
 * listening, so callers never treat it as stopped.
 */
export async function probeVaultPorts(): Promise<
  Array<{ origin: string; port: string; health: HealthResult; unverifiedPid?: true }>
> {
  const home = configRoot();
  const ready = readLiveReadyRecord(home);
  const own = vaultOriginsForHome(home, savedVaultPort());
  const origins = vaultOriginsForHome(home, savedVaultPort(), resolveVaultPort());
  const probes = await Promise.all(
    origins.map(async (origin) => {
      let health = await checkHealth(origin);
      if (health.statusCode === 503 && !own.includes(origin)) health = { ...health, status: "error", error: "answered 503" };
      return { origin, port: new URL(origin).port || origin, health };
    }),
  );
  const hits: Array<{ origin: string; port: string; health: HealthResult; unverifiedPid?: true }> = probes.filter(
    ({ origin, health }) => health.status === "error" || health.vault || (own.includes(origin) && health.status !== "not-listening"),
  );
  if (ready && !ready.pidVerified) {
    const reason =
      ready.startTime === undefined
        ? `PID ${ready.pid} in run/ready.json is alive with no start time recorded; cannot prove the vault is stopped`
        : `PID ${ready.pid} in run/ready.json is alive with a mismatched start time; cannot prove the vault is stopped`;
    const existing = hits.find((p) => p.origin === ready.url);
    if (existing) {
      if (existing.health.status === "error") {
        existing.unverifiedPid = true;
        existing.health = {
          ...existing.health,
          error: existing.health.error ? `${reason} (${existing.health.error})` : reason,
        };
      }
    } else {
      hits.push({
        origin: ready.url,
        port: new URL(ready.url).port || ready.url,
        health: {
          status: "error",
          error: reason,
        },
        unverifiedPid: true,
      });
    }
  }
  return hits;
}

/** True when `candidate` is strictly inside `root` (both already resolved). */
export function isPathWithinDir(candidate: string, root: string): boolean {
  const prefix = root.endsWith(sep) ? root : root + sep;
  return candidate.startsWith(prefix);
}

type OpenAtFn = (dirfd: number, name: string, flags: number) => number;
let cachedOpenAt: OpenAtFn | null | undefined;

function getOpenAt(): OpenAtFn | null {
  if (cachedOpenAt !== undefined) return cachedOpenAt;
  const libName =
    process.platform === "darwin" ? "libSystem.B.dylib" :
    process.platform === "linux" ? "libc.so.6" :
    null;
  if (!libName) {
    cachedOpenAt = null;
    return null;
  }
  try {
    const lib = dlopen(libName, {
      openat: { args: [FFIType.i32, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
    });
    cachedOpenAt = (dirfd, name, flags) => {
      const buf = Buffer.from(`${name}\0`, "utf8");
      return lib.symbols.openat(dirfd, ptr(buf), flags);
    };
  } catch {
    cachedOpenAt = null;
  }
  return cachedOpenAt;
}

function splitRawAbsolute(p: string): string[] | null {
  if (!p || p.includes("\0")) return null;
  const abs = isAbsolute(p) ? p : `${process.cwd()}${sep}${p}`;
  return abs.split(sep).filter(Boolean);
}

function suffixAfterPrefix(parts: string[], prefixParts: string[]): string[] | null {
  if (parts.length <= prefixParts.length) return null;
  for (let i = 0; i < prefixParts.length; i++) {
    if (parts[i] !== prefixParts[i]) return null;
  }
  return parts.slice(prefixParts.length);
}

function isValidSegments(segments: string[] | null): segments is string[] {
  if (!segments || segments.length === 0) return false;
  for (const seg of segments) {
    if (!seg || seg === "." || seg === ".." || seg.includes("\0")) return false;
  }
  return true;
}

function relativeSegments(path: string, allowedRoot?: string): { root: string; segments: string[] } | null {
  if (!path || path.includes("\0") || path.endsWith(sep)) return null;
  if (allowedRoot !== undefined && (!allowedRoot || allowedRoot.includes("\0"))) return null;

  const pathParts = splitRawAbsolute(path);
  if (!pathParts || pathParts.length === 0) return null;

  let rawRoot: string;
  let rawRootParts: string[];
  if (allowedRoot !== undefined) {
    const parts = splitRawAbsolute(allowedRoot);
    if (!parts) return null;
    rawRoot = allowedRoot;
    rawRootParts = parts;
  } else {
    // Reject `.` and `..` segments when deriving the implicit root so
    // `realpathSync.native` cannot follow a symlink through `..` in `path`.
    if (!isValidSegments(pathParts)) return null;
    const defaultRootParts = pathParts.slice(0, Math.max(0, pathParts.length - 2));
    rawRoot = defaultRootParts.length === 0 ? sep : `${sep}${defaultRootParts.join(sep)}`;
    rawRootParts = defaultRootParts;
  }

  // Use native realpath(3) so symlinks are resolved before `..` (path.resolve
  // and JS realpathSync collapse `..` lexically and can change the root).
  const realRoot = realpathSync.native(rawRoot);
  const realRootParts = splitRawAbsolute(realRoot);
  if (!realRootParts) return null;

  let segments = suffixAfterPrefix(pathParts, rawRootParts) ?? suffixAfterPrefix(pathParts, realRootParts);
  if (!segments && allowedRoot !== undefined) {
    // When both `allowedRoot` and `path` sit under symlinked directories above
    // the root (e.g., `/home/uni` -> `/home/agi` plus `link/vault`), match the
    // shortest ancestor prefix of `path` that resolves to `realRoot`.
    for (let len = 1; len < pathParts.length; len++) {
      const seg = pathParts[len - 1]!;
      if (seg === "." || seg === "..") return null;
      const prefix = `${sep}${pathParts.slice(0, len).join(sep)}`;
      if (realpathSync.native(prefix) === realRoot) {
        segments = pathParts.slice(len);
        break;
      }
    }
  }
  if (!isValidSegments(segments)) return null;
  return { root: realRoot, segments };
}

export interface TailFileOptions {
  /** Test seam: invoked after opening the root directory fd, before walking path components. */
  beforeOpen?: () => void;
}

/**
 * Return the last `n` lines of a regular file. Safe on missing files (returns null
 * so callers can render "no log file" rather than propagating ENOENT). Resolves
 * `allowedRoot` (defaults to two levels above `path`, matching `<vault>/logs/vault.err`)
 * once with native `realpath`, opens it as a directory descriptor, walks each directory
 * component below it with `O_NOFOLLOW | O_DIRECTORY`, opens the final component with
 * `O_NOFOLLOW | O_NONBLOCK`, requires `fstat` to report a regular file, and reads from
 * that descriptor. Symlinks above `allowedRoot` are permitted; symlinks below it are refused.
 * When `allowedRoot` is omitted, paths containing `.` or `..` segments are refused.
 */
export function tailFile(path: string, n: number, allowedRoot?: string, opts?: TailFileOptions): string | null {
  const openAt = getOpenAt();
  const oNofollow = fsConstants.O_NOFOLLOW;
  const oDirectory = fsConstants.O_DIRECTORY;
  if (!openAt || typeof oNofollow !== "number" || oNofollow === 0 || typeof oDirectory !== "number" || oDirectory === 0) {
    return null;
  }
  const oRdonly = fsConstants.O_RDONLY;
  const oNonblock = fsConstants.O_NONBLOCK ?? 0;

  let dirFd: number | undefined;
  let fileFd: number | undefined;
  try {
    const target = relativeSegments(path, allowedRoot);
    if (!target) return null;
    dirFd = openSync(target.root, oRdonly | oDirectory | oNofollow);
    opts?.beforeOpen?.();
    for (let i = 0; i < target.segments.length - 1; i++) {
      const nextFd = openAt(dirFd, target.segments[i]!, oRdonly | oDirectory | oNofollow);
      if (nextFd < 0) return null;
      const prevFd = dirFd;
      dirFd = nextFd;
      try {
        closeSync(prevFd);
      } catch {}
    }
    const openedFd = openAt(dirFd, target.segments[target.segments.length - 1]!, oRdonly | oNofollow | oNonblock);
    if (openedFd < 0) return null;
    fileFd = openedFd;
    const parentFd = dirFd;
    dirFd = undefined;
    try {
      closeSync(parentFd);
    } catch {}
    if (!fstatSync(fileFd).isFile()) return null;
    const content = readFileSync(fileFd, "utf8");
    if (!content) return "";
    const lines = content.split("\n");
    // Drop trailing empty line from a terminating \n so the tail isn't blank.
    if (lines[lines.length - 1] === "") lines.pop();
    return lines.slice(-n).join("\n");
  } catch {
    return null;
  } finally {
    if (fileFd !== undefined) {
      try {
        closeSync(fileFd);
      } catch {}
    }
    if (dirFd !== undefined) {
      try {
        closeSync(dirFd);
      } catch {}
    }
  }
}
