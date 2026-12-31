/**
 * Shared filesystem, terminal, loopback-fetch, temp-log, and PID-ownership
 * trust helpers (AUDIT-fs-trust.md).
 *
 * NOTE: `packages/hub` and `packages/vault` are independent packages (neither
 * depends on the other); `packages/hub/src/fs-trust.ts` and
 * `packages/vault/src/fs-trust.ts` must stay byte-identical. `packages/cli`
 * imports from `@openparachute/hub/src/fs-trust.ts`. Checked by
 * `packages/cli/src/fs-trust-highs.test.ts`.
 */
import { dlopen, FFIType, ptr } from "bun:ffi";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  writeSync,
  type Stats,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";

// ---------------------------------------------------------------------------
// Terminal sanitizing (reused from packages/vault/src/cli.ts sanitizeLogLine)
// ---------------------------------------------------------------------------

/**
 * Strip terminal escape sequences (DCS/OSC/SOS/PM/APC, CSI, and other ESC
 * sequences) and remaining control, format, and line-separator characters.
 * Keep regexes inside the function so callers hit no TDZ on top-level dispatch.
 */
export function sanitizeLogLine(line: string): string {
  return line
    .replace(
      /(?:\x1b[\]PX^_]|[\x90\x98\x9d\x9e\x9f])[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)?|(?:\x1b\[|\x9b)[\x30-\x3f]*[\x20-\x2f]*(?:[\x40-\x7e]|$)|\x1b[\x20-\x2f]*[\x30-\x7e]/g,
      "",
    )
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "");
}

export const sanitizeForTerminal = sanitizeLogLine;

// ---------------------------------------------------------------------------
// Safe open / read / append / atomic write (O_NOFOLLOW + regular file)
// ---------------------------------------------------------------------------

export type OpenRegularResult =
  | { ok: true; fd: number; stat: Stats }
  | { ok: false; code: string; message: string };

export type ReadRegularResult =
  | { ok: true; content: string; stat: Stats }
  | { ok: false; code: string; message: string };

type OpenAtFn = (dirfd: number, name: string, flags: number) => number;
let cachedOpenAt: OpenAtFn | null | undefined;

function getOpenAt(): OpenAtFn | null {
  if (cachedOpenAt !== undefined) return cachedOpenAt;
  const libName =
    process.platform === "darwin"
      ? "libSystem.B.dylib"
      : process.platform === "linux"
        ? "libc.so.6"
        : null;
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

function relativeSegments(
  path: string,
  allowedRoot: string,
): { root: string; segments: string[] } | null {
  if (!path || path.includes("\0") || path.endsWith(sep)) return null;
  if (!allowedRoot || allowedRoot.includes("\0")) return null;
  const pathParts = splitRawAbsolute(path);
  const rawRootParts = splitRawAbsolute(allowedRoot);
  if (!pathParts || pathParts.length === 0 || !rawRootParts) return null;

  const realRoot = realpathSync.native(allowedRoot);
  const realRootParts = splitRawAbsolute(realRoot);
  if (!realRootParts) return null;

  let segments =
    suffixAfterPrefix(pathParts, rawRootParts) ?? suffixAfterPrefix(pathParts, realRootParts);
  if (!segments) {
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

function errnoCode(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === "string" && code.length > 0 ? code : "EIO";
}

function errnoMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function requireNoFollowFlag(): number | null {
  const oNofollow = fsConstants.O_NOFOLLOW;
  return typeof oNofollow === "number" && oNofollow !== 0 ? oNofollow : null;
}

/**
 * Open a regular file for reading with `O_NOFOLLOW | O_NONBLOCK` and verify
 * `fstatSync(fd).isFile()`. When `allowedRoot` is supplied, every directory
 * segment below `realpath(allowedRoot)` is walked via `openat(..., O_NOFOLLOW |
 * O_DIRECTORY)` so intermediate symlinks under the root are also refused.
 */
export function openRegularNoFollowResult(
  path: string,
  opts: { allowedRoot?: string } = {},
): OpenRegularResult {
  const oNofollow = requireNoFollowFlag();
  if (oNofollow === null) {
    return { ok: false, code: "ENOSYS", message: "O_NOFOLLOW is unavailable on this platform" };
  }
  const oRdonly = fsConstants.O_RDONLY;
  const oNonblock = fsConstants.O_NONBLOCK ?? 0;

  if (opts.allowedRoot !== undefined) {
    const oDirectory = fsConstants.O_DIRECTORY;
    const openAt = getOpenAt();
    if (!openAt || typeof oDirectory !== "number" || oDirectory === 0) {
      return { ok: false, code: "ENOSYS", message: "openat/O_DIRECTORY is unavailable on this platform" };
    }
    let dirFd: number | undefined;
    let fileFd: number | undefined;
    try {
      const target = relativeSegments(path, opts.allowedRoot);
      if (!target) {
        return { ok: false, code: "EINVAL", message: `path ${path} is outside ${opts.allowedRoot}` };
      }
      dirFd = openSync(target.root, oRdonly | oDirectory | oNofollow);
      for (let i = 0; i < target.segments.length - 1; i++) {
        const nextFd = openAt(dirFd, target.segments[i]!, oRdonly | oDirectory | oNofollow);
        if (nextFd < 0) {
          return { ok: false, code: "ELOOP", message: `refusing to traverse ${path}` };
        }
        const prev = dirFd;
        dirFd = nextFd;
        try {
          closeSync(prev);
        } catch {}
      }
      const openedFd = openAt(
        dirFd,
        target.segments[target.segments.length - 1]!,
        oRdonly | oNofollow | oNonblock,
      );
      if (openedFd < 0) {
        // Distinguish ENOENT when safe? openat via ffi doesn't reliably expose errno in Bun,
        // so return ENOENT only when caller's target genuinely isn't there; otherwise ELOOP/EIO.
        return { ok: false, code: "EOPENAT", message: `failed to open ${path} safely` };
      }
      fileFd = openedFd;
      const parentFd = dirFd;
      dirFd = undefined;
      try {
        closeSync(parentFd);
      } catch {}
      const stat = fstatSync(fileFd);
      if (!stat.isFile()) {
        closeSync(fileFd);
        fileFd = undefined;
        return { ok: false, code: "ENOTFILE", message: `${path} is not a regular file` };
      }
      const fd = fileFd;
      fileFd = undefined;
      return { ok: true, fd, stat };
    } catch (err) {
      return { ok: false, code: errnoCode(err), message: errnoMessage(err) };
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

  let fd: number | undefined;
  try {
    fd = openSync(path, oRdonly | oNofollow | oNonblock);
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      closeSync(fd);
      fd = undefined;
      return { ok: false, code: "ENOTFILE", message: `${path} is not a regular file` };
    }
    const opened = fd;
    fd = undefined;
    return { ok: true, fd: opened, stat };
  } catch (err) {
    return { ok: false, code: errnoCode(err), message: errnoMessage(err) };
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {}
    }
  }
}

export function openRegularNoFollow(path: string, opts: { allowedRoot?: string } = {}): number | null {
  const res = openRegularNoFollowResult(path, opts);
  return res.ok ? res.fd : null;
}

export function statRegularNoFollow(path: string, allowedRoot?: string): Stats | null {
  const res = openRegularNoFollowResult(path, allowedRoot !== undefined ? { allowedRoot } : {});
  if (!res.ok) return null;
  try {
    return res.stat;
  } finally {
    try {
      closeSync(res.fd);
    } catch {}
  }
}

function readAllFromFd(fd: number, maxBytes?: number): { ok: true; buf: Buffer } | { ok: false; code: string; message: string } {
  const chunks: Buffer[] = [];
  let total = 0;
  const chunkSize = 64 * 1024;
  while (true) {
    const cap = maxBytes !== undefined ? Math.min(chunkSize, maxBytes - total + 1) : chunkSize;
    const buf = Buffer.allocUnsafe(cap);
    const n = readSync(fd, buf, 0, cap, null);
    if (n === 0) break;
    total += n;
    if (maxBytes !== undefined && total > maxBytes) {
      return { ok: false, code: "EFBIG", message: `file exceeds ${maxBytes} bytes` };
    }
    chunks.push(n === cap ? buf : buf.subarray(0, n));
  }
  return { ok: true, buf: chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total) };
}

export function readRegularFileNoFollowResult(
  path: string,
  opts: { allowedRoot?: string; maxBytes?: number } = {},
): ReadRegularResult {
  const opened = openRegularNoFollowResult(path, opts.allowedRoot !== undefined ? { allowedRoot: opts.allowedRoot } : {});
  if (!opened.ok) return opened;
  try {
    if (opts.maxBytes !== undefined && opened.stat.size > opts.maxBytes) {
      return { ok: false, code: "EFBIG", message: `${path} exceeds ${opts.maxBytes} bytes` };
    }
    const read = readAllFromFd(opened.fd, opts.maxBytes);
    if (!read.ok) return read;
    return { ok: true, content: read.buf.toString("utf8"), stat: opened.stat };
  } catch (err) {
    return { ok: false, code: errnoCode(err), message: errnoMessage(err) };
  } finally {
    try {
      closeSync(opened.fd);
    } catch {}
  }
}

export function readRegularFileNoFollow(
  path: string,
  opts: { allowedRoot?: string; maxBytes?: number } = {},
): string | null {
  const res = readRegularFileNoFollowResult(path, opts);
  return res.ok ? res.content : null;
}

/**
 * Shared reader for `operator.token`: opens with `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`,
 * requires a regular file, and returns content + `fstat` mode (so callers avoid
 * a second `stat` race when checking permissions).
 */
export function readOperatorTokenFileNoFollow(
  path: string,
): { ok: true; content: string; mode: number } | { ok: false; code: string; message: string } {
  const res = readRegularFileNoFollowResult(path, { maxBytes: 64 * 1024 });
  if (!res.ok) return res;
  return { ok: true, content: res.content, mode: res.stat.mode };
}

/**
 * Open a regular file for append with `O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW`
 * and verify `fstatSync(fd).isFile()`. Throws on symlinks or non-regular files.
 */
export function openAppendRegularNoFollow(path: string, mode = 0o600): number {
  const oNofollow = requireNoFollowFlag();
  if (oNofollow === null) {
    const err = new Error("O_NOFOLLOW is unavailable on this platform") as NodeJS.ErrnoException;
    err.code = "ENOSYS";
    throw err;
  }
  const fd = openSync(
    path,
    fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | oNofollow,
    mode,
  );
  try {
    if (!fstatSync(fd).isFile()) {
      const err = new Error(`${path} is not a regular file`) as NodeJS.ErrnoException;
      err.code = "ENOTFILE";
      throw err;
    }
    return fd;
  } catch (err) {
    try {
      closeSync(fd);
    } catch {}
    throw err;
  }
}

/**
 * Atomically write a file using a random sibling temp name opened with
 * `O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW`, `fchmod` to `mode`, then rename.
 */
export function writeFileAtomicNoFollow(
  path: string,
  content: string | Uint8Array,
  mode = 0o600,
): void {
  const oNofollow = requireNoFollowFlag();
  if (oNofollow === null) {
    const err = new Error("O_NOFOLLOW is unavailable on this platform") as NodeJS.ErrnoException;
    err.code = "ENOSYS";
    throw err;
  }
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${randomBytes(12).toString("hex")}.tmp`;
  const buf = typeof content === "string" ? Buffer.from(content, "utf8") : Buffer.from(content);
  let fd: number | undefined;
  try {
    fd = openSync(
      tmp,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | oNofollow,
      mode,
    );
    let offset = 0;
    while (offset < buf.length) {
      offset += writeSync(fd, buf, offset, buf.length - offset);
    }
    fchmodSync(fd, mode);
    closeSync(fd);
    fd = undefined;
    renameSync(tmp, path);
  } catch (err) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {}
    }
    try {
      rmSync(tmp, { force: true });
    } catch {}
    throw err;
  }
}

// ---------------------------------------------------------------------------
// PID reading & ownership verification
// ---------------------------------------------------------------------------

export function readPidWithStatNoFollow(path: string): { pid: number; mtime: Date } | undefined {
  const res = readRegularFileNoFollowResult(path, { maxBytes: 64 });
  if (!res.ok) return undefined;
  const raw = res.content.trim();
  if (!/^\d+$/.test(raw)) return undefined;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0 || n > 0x7fffffff) return undefined;
  return { pid: n, mtime: res.stat.mtime };
}

/**
 * Read a positive integer PID from a regular non-symlink file opened with
 * `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`. Returns `undefined` for missing files,
 * symlinks, FIFOs/directories, oversized files, or non-integer contents.
 */
export function readPidNoFollow(path: string): number | undefined {
  return readPidWithStatNoFollow(path)?.pid;
}

export interface ProcessSnapshot {
  /** Process command line joined with spaces. */
  cmdline: string;
  /** Individual argv tokens when available (from `/proc/<pid>/cmdline`). */
  argv?: string[];
  /** Environment variables map (from `/proc/<pid>/environ` or macOS `ps eww`). */
  environ?: Record<string, string>;
  /** Raw macOS `ps eww` output line when structured environ could not be parsed unambiguously. */
  rawEnvironLine?: string;
}

export interface ProcessOwnerMarker {
  /** Required `PARACHUTE_HOME` match (canonicalized). */
  home?: string;
  /** Executable basename (case-insensitive) that `argv[0]` / first token must match. */
  executable?: string;
  /** Every substring (case-insensitive) must appear in cmdline. */
  cmdlineAll?: readonly string[];
  /** At least one substring (case-insensitive) must appear in cmdline. */
  cmdlineAny?: readonly string[];
}

export interface ProcessInspectDeps {
  inspect?: (pid: number) => ProcessSnapshot | null;
}

function canonicalPath(p: string): string {
  try {
    return realpathSync.native(p);
  } catch {
    return resolve(p);
  }
}

function parseEnvironEntries(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of raw.split("\0")) {
    const eq = entry.indexOf("=");
    if (eq > 0) out[entry.slice(0, eq)] = entry.slice(eq + 1);
  }
  return out;
}

function defaultInspectProcess(pid: number): ProcessSnapshot | null {
  if (process.platform === "linux") {
    try {
      const cmdRaw = readRegularFileNoFollow(`/proc/${pid}/cmdline`, { maxBytes: 128 * 1024 });
      if (cmdRaw === null) return null;
      const argv = cmdRaw.split("\0").filter((s) => s.length > 0);
      if (argv.length === 0) return null;
      const envRaw = readRegularFileNoFollow(`/proc/${pid}/environ`, { maxBytes: 256 * 1024 });
      const environ = envRaw !== null ? parseEnvironEntries(envRaw) : undefined;
      return { cmdline: argv.join(" "), argv, environ };
    } catch {
      return null;
    }
  }
  if (process.platform === "darwin") {
    try {
      const cmdRes = spawnSync("ps", ["-o", "command=", "-p", String(pid)], {
        encoding: "utf8",
        timeout: 2000,
      });
      if (cmdRes.status !== 0 || typeof cmdRes.stdout !== "string") return null;
      const cmdline = cmdRes.stdout.trim();
      if (!cmdline) return null;
      let rawEnvironLine: string | undefined;
      try {
        const envRes = spawnSync("ps", ["eww", "-o", "command=", "-p", String(pid)], {
          encoding: "utf8",
          timeout: 2000,
        });
        if (envRes.status === 0 && typeof envRes.stdout === "string") {
          rawEnvironLine = envRes.stdout.trim();
        }
      } catch {}
      return { cmdline, rawEnvironLine };
    } catch {
      return null;
    }
  }
  return null;
}

function extractEnvValue(snap: ProcessSnapshot, key: string): string | undefined {
  if (snap.environ !== undefined) return snap.environ[key];
  if (snap.rawEnvironLine !== undefined) {
    // On macOS `ps eww` appends ` KEY=VALUE` tokens after argv; find a space-delimited token.
    const prefix = ` ${key}=`;
    const idx = snap.rawEnvironLine.lastIndexOf(prefix);
    if (idx === -1) return undefined;
    const after = snap.rawEnvironLine.slice(idx + prefix.length);
    // Stop at the next ` VAR=` token (uppercase env key) or end of line.
    const next = /\s+[A-Z_][A-Z0-9_]*=/.exec(after);
    return next ? after.slice(0, next.index) : after;
  }
  return undefined;
}

function hasEnvData(snap: ProcessSnapshot): boolean {
  return snap.environ !== undefined || snap.rawEnvironLine !== undefined;
}

function matchHome(snap: ProcessSnapshot, expectedHome: string): boolean {
  if (!hasEnvData(snap)) return false;
  const want = canonicalPath(expectedHome);
  const theirs = extractEnvValue(snap, "PARACHUTE_HOME");
  if (theirs !== undefined) {
    return theirs.length > 0 && canonicalPath(theirs) === want;
  }
  // When PARACHUTE_HOME is unset, accept only if the process's HOME/.parachute
  // matches the expected home (the default layout).
  const theirHome = extractEnvValue(snap, "HOME");
  if (theirHome && canonicalPath(join(theirHome, ".parachute")) === want) {
    return true;
  }
  return false;
}

function firstCommandToken(snap: ProcessSnapshot): string {
  if (snap.argv && snap.argv.length > 0) return snap.argv[0]!;
  return snap.cmdline.trim().split(/\s+/)[0] ?? "";
}

/**
 * Verify that `pid` is a real user process (> 1) owned by this Parachute home
 * or service before sending any signal or trusting a recorded port/URL.
 * Fails closed whenever process metadata cannot be read or the marker is empty.
 */
export function processOwnedBy(
  pid: number,
  marker: ProcessOwnerMarker,
  deps: ProcessInspectDeps = {},
): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid > 0x7fffffff) return false;
  const hasHome = typeof marker.home === "string" && marker.home.length > 0;
  const hasExec = typeof marker.executable === "string" && marker.executable.length > 0;
  const all = (marker.cmdlineAll ?? []).filter((s) => s.length > 0);
  const any = (marker.cmdlineAny ?? []).filter((s) => s.length > 0);
  if (!hasHome && !hasExec && all.length === 0 && any.length === 0) return false;

  const snap = (deps.inspect ?? defaultInspectProcess)(pid);
  if (!snap || !snap.cmdline.trim()) return false;

  const lowerCmd = snap.cmdline.toLowerCase();
  if (hasExec) {
    const exeBase = basename(firstCommandToken(snap)).toLowerCase();
    if (exeBase !== marker.executable!.toLowerCase()) return false;
  }
  if (all.length > 0 && !all.every((needle) => lowerCmd.includes(needle.toLowerCase()))) {
    return false;
  }
  if (any.length > 0 && !any.some((needle) => lowerCmd.includes(needle.toLowerCase()))) {
    return false;
  }
  if (hasHome && !matchHome(snap, marker.home!)) {
    return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Loopback fetch (loopback only, redirect: "manual", status 200, shape check)
// ---------------------------------------------------------------------------

export function isLoopbackUrl(raw: string, opts: { allowHttps?: boolean } = {}): boolean {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.username || u.password) return false;
  const allowedProtocol = u.protocol === "http:" || (opts.allowHttps === true && u.protocol === "https:");
  if (!allowedProtocol) return false;
  const host = u.hostname;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host) || host === "localhost" || host === "[::1]";
}

export interface FetchLocalOptions {
  method?: string;
  headers?: RequestInit["headers"];
  body?: RequestInit["body"];
  signal?: AbortSignal;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  /** Require `content-type` to contain `application/json` (default true). */
  requireJsonContentType?: boolean;
  /** Body shape check run on the parsed JSON value. */
  validate?: (body: unknown) => boolean;
}

export type FetchLocalResult<T> =
  | { ok: true; status: 200; body: T }
  | { ok: false; status: number; reason: string; error?: string };

/**
 * Fetch a local loopback endpoint safely:
 *   - refuses non-loopback URLs (and URLs with userinfo) without touching the network
 *   - forces `redirect: "manual"`
 *   - requires HTTP `200` strictly
 *   - checks JSON `content-type` (by default) and optional body shape predicate
 */
export async function fetchLocal<T = unknown>(
  url: string,
  opts: FetchLocalOptions = {},
): Promise<FetchLocalResult<T>> {
  if (!isLoopbackUrl(url)) {
    return { ok: false, status: 0, reason: "non_loopback_url" };
  }
  const fetchImpl = opts.fetchImpl ?? fetch;
  const signal = opts.signal ?? (opts.timeoutMs !== undefined ? AbortSignal.timeout(opts.timeoutMs) : undefined);
  try {
    const res = await fetchImpl(url, {
      method: opts.method ?? "GET",
      headers: opts.headers,
      body: opts.body,
      redirect: "manual",
      signal,
    });
    if (res.status !== 200) {
      try {
        await res.body?.cancel();
      } catch {}
      return { ok: false, status: res.status, reason: "unexpected_status" };
    }
    if (opts.requireJsonContentType !== false) {
      const ct = (res.headers.get("content-type") ?? "").toLowerCase();
      if (!ct.includes("application/json")) {
        try {
          await res.body?.cancel();
        } catch {}
        return { ok: false, status: 200, reason: "unexpected_content_type" };
      }
    }
    let body: unknown;
    try {
      body = await res.json();
    } catch (err) {
      return { ok: false, status: 200, reason: "invalid_json", error: errnoMessage(err) };
    }
    if (opts.validate && !opts.validate(body)) {
      return { ok: false, status: 200, reason: "invalid_shape" };
    }
    return { ok: true, status: 200, body: body as T };
  } catch (err) {
    return { ok: false, status: 0, reason: "fetch_error", error: errnoMessage(err) };
  }
}

// ---------------------------------------------------------------------------
// Temp logs (0700 mkdtemp directory + O_CREAT | O_EXCL | O_NOFOLLOW)
// ---------------------------------------------------------------------------

export interface TempLog {
  dir: string;
  path: string;
  fd: number;
  readTail(lines: number, maxBytes?: number): string[];
  cleanup(): void;
}

export function createTempLog(prefix = "parachute-log-"): TempLog {
  const oNofollow = requireNoFollowFlag();
  if (oNofollow === null) {
    const err = new Error("O_NOFOLLOW is unavailable on this platform") as NodeJS.ErrnoException;
    err.code = "ENOSYS";
    throw err;
  }
  const dir = mkdtempSync(join(tmpdir(), prefix));
  chmodSync(dir, 0o700);
  const path = join(dir, "output.log");
  let fd: number;
  try {
    fd = openSync(
      path,
      fsConstants.O_RDWR | fsConstants.O_CREAT | fsConstants.O_EXCL | oNofollow,
      0o600,
    );
    if (!fstatSync(fd).isFile()) {
      closeSync(fd);
      throw new Error("temp log is not a regular file");
    }
  } catch (err) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
    throw err;
  }
  let closed = false;
  return {
    dir,
    path,
    fd,
    readTail(lines: number, maxBytes = 64 * 1024): string[] {
      return readTailLinesFromFd(fd, lines, maxBytes);
    },
    cleanup(): void {
      if (!closed) {
        closed = true;
        try {
          closeSync(fd);
        } catch {}
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

// ---------------------------------------------------------------------------
// Bounded tail & fd-based log following (no raw path passed to `tail`)
// ---------------------------------------------------------------------------

function splitLinesPreserveTrailing(text: string): string[] {
  const trimmed = text.replace(/\n$/, "");
  return trimmed === "" ? [] : trimmed.split("\n");
}

export function readTailLinesFromFd(fd: number, lines: number, maxBytes = 256 * 1024): string[] {
  if (lines <= 0) return [];
  const size = fstatSync(fd).size;
  if (size <= 0) return [];
  const start = Math.max(0, size - maxBytes);
  const len = size - start;
  const buf = Buffer.allocUnsafe(len);
  let got = 0;
  while (got < len) {
    const n = readSync(fd, buf, got, len - got, start + got);
    if (n === 0) break;
    got += n;
  }
  let text = buf.subarray(0, got).toString("utf8");
  if (start > 0) {
    const nl = text.indexOf("\n");
    text = nl === -1 ? "" : text.slice(nl + 1);
  }
  return splitLinesPreserveTrailing(text).slice(-lines);
}

export function readTailLinesNoFollow(
  path: string,
  lines: number,
  opts: { allowedRoot?: string; maxBytes?: number } = {},
): string[] | null {
  const opened = openRegularNoFollowResult(
    path,
    opts.allowedRoot !== undefined ? { allowedRoot: opts.allowedRoot } : {},
  );
  if (!opened.ok) return null;
  try {
    return readTailLinesFromFd(opened.fd, lines, opts.maxBytes);
  } catch {
    return null;
  } finally {
    try {
      closeSync(opened.fd);
    } catch {}
  }
}

/**
 * Stream newly appended bytes from a file opened safely with `O_NOFOLLOW`
 * (and `openat` directory walk when `allowedRoot` is set). Throws on missing,
 * symlinked, or non-regular files.
 */
export function followFileStreamNoFollow(
  path: string,
  opts: { allowedRoot?: string; fromEnd?: boolean; pollMs?: number; signal?: AbortSignal } = {},
): ReadableStream<Uint8Array> {
  const opened = openRegularNoFollowResult(
    path,
    opts.allowedRoot !== undefined ? { allowedRoot: opts.allowedRoot } : {},
  );
  if (!opened.ok) {
    const err = new Error(opened.message) as NodeJS.ErrnoException;
    err.code = opened.code;
    throw err;
  }
  const fd = opened.fd;
  let offset = opts.fromEnd ? opened.stat.size : 0;
  let stopped = false;
  let timer: ReturnType<typeof setInterval> | undefined;

  const stop = (controller?: ReadableStreamDefaultController<Uint8Array>) => {
    if (stopped) return;
    stopped = true;
    if (timer !== undefined) clearInterval(timer);
    try {
      closeSync(fd);
    } catch {}
    if (controller) {
      try {
        controller.close();
      } catch {}
    }
  };

  return new ReadableStream<Uint8Array>({
    start(controller) {
      const readNew = () => {
        if (stopped) return;
        try {
          const st = fstatSync(fd);
          if (st.size < offset) offset = 0;
          if (st.size <= offset) return;
          const remaining = st.size - offset;
          const chunk = Buffer.allocUnsafe(Math.min(remaining, 64 * 1024));
          const n = readSync(fd, chunk, 0, chunk.length, offset);
          if (n > 0) {
            offset += n;
            controller.enqueue(new Uint8Array(chunk.subarray(0, n)));
          }
        } catch {
          stop(controller);
        }
      };
      opts.signal?.addEventListener("abort", () => stop(controller), { once: true });
      if (opts.signal?.aborted) {
        stop(controller);
        return;
      }
      readNew();
      timer = setInterval(readNew, opts.pollMs ?? 150);
    },
    cancel() {
      stop();
    },
  });
}

/**
 * Safely tail and follow one or more regular files under `allowedRoot`, passing
 * every emitted line through `sanitizeLogLine`. Refuses symlinks and non-regular
 * files anywhere below `allowedRoot`.
 */
export async function followFilesNoFollow(
  paths: readonly string[],
  opts: {
    allowedRoot: string;
    lines?: number;
    pollMs?: number;
    signal?: AbortSignal;
    write: (line: string) => void;
    onError?: (msg: string) => void;
  },
): Promise<number> {
  const handles: Array<{ path: string; fd: number; offset: number; carry: string }> = [];
  const closeAll = () => {
    for (const h of handles) {
      try {
        closeSync(h.fd);
      } catch {}
    }
  };

  const lines = opts.lines ?? 10;
  for (const path of paths) {
    const opened = openRegularNoFollowResult(path, { allowedRoot: opts.allowedRoot });
    if (!opened.ok) {
      if (opened.code === "ENOENT") continue;
      // Note: openat via ffi may report EOPENAT when missing OR symlink; check with lstat ONLY to distinguish ENOENT vs refusal.
      if (opened.code === "EOPENAT") {
        const target = relativeSegments(path, opts.allowedRoot);
        let missing = false;
        if (target) {
          let cur = target.root;
          for (let i = 0; i < target.segments.length; i++) {
            cur = join(cur, target.segments[i]!);
            try {
              const st = lstatSync(cur);
              if (i < target.segments.length - 1 && !st.isDirectory()) break;
            } catch (err) {
              if (errnoCode(err) === "ENOENT") missing = true;
              break;
            }
          }
        }
        if (missing) continue;
      }
      closeAll();
      opts.onError?.(sanitizeLogLine(`refusing to read ${path}: ${opened.message}`));
      return 1;
    }
    handles.push({ path, fd: opened.fd, offset: opened.stat.size, carry: "" });
  }

  if (handles.length === 0) {
    opts.onError?.(sanitizeLogLine(`no readable log files at ${paths.join(", ")}`));
    return 1;
  }

  try {
    for (const h of handles) {
      if (lines > 0) {
        for (const line of readTailLinesFromFd(h.fd, lines)) {
          opts.write(sanitizeLogLine(line));
        }
      }
    }
    const decoder = new TextDecoder();
    const drain = () => {
      for (const h of handles) {
        const st = fstatSync(h.fd);
        if (st.size < h.offset) {
          h.offset = 0;
          h.carry = "";
        }
        while (st.size > h.offset) {
          const chunk = Buffer.allocUnsafe(Math.min(st.size - h.offset, 64 * 1024));
          const n = readSync(h.fd, chunk, 0, chunk.length, h.offset);
          if (n <= 0) break;
          h.offset += n;
          h.carry += decoder.decode(chunk.subarray(0, n), { stream: true });
          let nl = h.carry.indexOf("\n");
          while (nl !== -1) {
            opts.write(sanitizeLogLine(h.carry.slice(0, nl)));
            h.carry = h.carry.slice(nl + 1);
            nl = h.carry.indexOf("\n");
          }
        }
      }
    };

    if (opts.signal?.aborted) return 0;
    await new Promise<void>((resolveDone) => {
      const timer = setInterval(() => {
        try {
          drain();
        } catch {
          clearInterval(timer);
          resolveDone();
        }
      }, opts.pollMs ?? 150);
      const onAbort = () => {
        clearInterval(timer);
        resolveDone();
      };
      opts.signal?.addEventListener("abort", onAbort, { once: true });
    });
    return 0;
  } finally {
    closeAll();
  }
}
