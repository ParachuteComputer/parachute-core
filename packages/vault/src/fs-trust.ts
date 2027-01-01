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
import { dlopen, FFIType, ptr, read as ffiRead } from "bun:ffi";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readSync,
  realpathSync,
  rmSync,
  writeSync,
  type Stats,
} from "node:fs";
import { constants as osConstants, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, sep } from "node:path";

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

interface DirOps {
  openat: (dirfd: number, name: string, flags: number, mode?: number) => number;
  mkdirat: (dirfd: number, name: string, mode: number) => number;
  renameat: (olddirfd: number, oldpath: string, newdirfd: number, newpath: string) => number;
  unlinkat: (dirfd: number, name: string, flags: number) => number;
  errno: () => number | null;
}

let cachedDirOps: DirOps | null | undefined;

function getDirOps(): DirOps | null {
  if (cachedDirOps !== undefined) return cachedDirOps;
  const libName =
    process.platform === "darwin"
      ? "libSystem.B.dylib"
      : process.platform === "linux"
        ? "libc.so.6"
        : null;
  if (!libName) {
    cachedDirOps = null;
    return null;
  }
  const errnoSym = process.platform === "darwin" ? "__error" : "__errno_location";
  try {
    const lib = dlopen(libName, {
      // Note: on Linux x86_64/arm64 `openat` takes its 4th `mode` arg in a register;
      // on macOS arm64 variadic args use the stack, so callers always follow O_CREAT
      // with `fchmodSync(fd, mode)`.
      openat: { args: [FFIType.i32, FFIType.ptr, FFIType.i32, FFIType.u32], returns: FFIType.i32 },
      mkdirat: { args: [FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
      renameat: { args: [FFIType.i32, FFIType.ptr, FFIType.i32, FFIType.ptr], returns: FFIType.i32 },
      unlinkat: { args: [FFIType.i32, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
      [errnoSym]: { args: [], returns: FFIType.ptr },
    });
    const readErrno = (): number | null => {
      try {
        const p = (lib.symbols[errnoSym] as () => ReturnType<typeof ptr>)();
        return p ? ffiRead.i32(p, 0) : null;
      } catch {
        return null;
      }
    };
    cachedDirOps = {
      openat: (dirfd, name, flags, mode = 0) => {
        const buf = Buffer.from(`${name}\0`, "utf8");
        return lib.symbols.openat(dirfd, ptr(buf), flags, mode);
      },
      mkdirat: (dirfd, name, mode) => {
        const buf = Buffer.from(`${name}\0`, "utf8");
        return lib.symbols.mkdirat(dirfd, ptr(buf), mode);
      },
      renameat: (olddirfd, oldpath, newdirfd, newpath) => {
        const oldBuf = Buffer.from(`${oldpath}\0`, "utf8");
        const newBuf = Buffer.from(`${newpath}\0`, "utf8");
        return lib.symbols.renameat(olddirfd, ptr(oldBuf), newdirfd, ptr(newBuf));
      },
      unlinkat: (dirfd, name, flags) => {
        const buf = Buffer.from(`${name}\0`, "utf8");
        return lib.symbols.unlinkat(dirfd, ptr(buf), flags);
      },
      errno: readErrno,
    };
  } catch {
    cachedDirOps = null;
  }
  return cachedDirOps;
}

function errnoCodeFromNum(num: number | null, fallback = "EIO"): string {
  if (num === null) return fallback;
  const e = osConstants.errno;
  if (num === e.ENOENT) return "ENOENT";
  if (num === e.ELOOP) return "ELOOP";
  if (num === e.ENOTDIR) return "ENOTDIR";
  if (num === e.EEXIST) return "EEXIST";
  if (num === e.EACCES) return "EACCES";
  if (num === e.EPERM) return "EPERM";
  if (num === e.ENXIO) return "ENXIO";
  return fallback;
}

function makeErrnoError(code: string, message: string): NodeJS.ErrnoException {
  const err = new Error(message) as NodeJS.ErrnoException;
  err.code = code;
  return err;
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
    const ops = getDirOps();
    if (!ops || typeof oDirectory !== "number" || oDirectory === 0) {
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
        const nextFd = ops.openat(dirFd, target.segments[i]!, oRdonly | oDirectory | oNofollow);
        if (nextFd < 0) {
          const code = errnoCodeFromNum(ops.errno(), "ELOOP");
          return { ok: false, code, message: `refusing to traverse ${path}` };
        }
        const prev = dirFd;
        dirFd = nextFd;
        try {
          closeSync(prev);
        } catch {}
      }
      const openedFd = ops.openat(
        dirFd,
        target.segments[target.segments.length - 1]!,
        oRdonly | oNofollow | oNonblock,
      );
      if (openedFd < 0) {
        const code = errnoCodeFromNum(ops.errno(), "EOPENAT");
        return { ok: false, code, message: `failed to open ${path} safely` };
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
 * Open a regular file for append with `O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW | O_NONBLOCK`
 * and verify `fstatSync(fd).isFile()`. Throws on symlinks, FIFOs, or other non-regular files
 * without blocking.
 */
export function openAppendRegularNoFollow(path: string, mode = 0o600): number {
  const oNofollow = requireNoFollowFlag();
  if (oNofollow === null) {
    throw makeErrnoError("ENOSYS", "O_NOFOLLOW is unavailable on this platform");
  }
  const oNonblock = fsConstants.O_NONBLOCK ?? 0;
  const fd = openSync(
    path,
    fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | oNofollow | oNonblock,
    mode,
  );
  try {
    if (!fstatSync(fd).isFile()) {
      throw makeErrnoError("ENOTFILE", `${path} is not a regular file`);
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
 * Atomically write a file inside its parent directory opened with
 * `O_RDONLY | O_DIRECTORY | O_NOFOLLOW`, using a random temp name created via
 * `openat(dirFd, ..., O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, mode)`,
 * `fchmod` to `mode`, and `renameat(dirFd, tmpName, dirFd, baseName)`.
 *
 * When `opts.allowedRoot` is supplied, every directory segment below
 * `realpath(allowedRoot)` is walked (and created on `ENOENT` only) via
 * `mkdirat` + `openat(..., O_RDONLY | O_DIRECTORY | O_NOFOLLOW)` so an
 * intermediate symlinked directory can never redirect the write or rename.
 */
export function writeFileAtomicNoFollow(
  path: string,
  content: string | Uint8Array,
  mode = 0o600,
  opts: { allowedRoot?: string } = {},
): void {
  const oNofollow = requireNoFollowFlag();
  const oDirectory = fsConstants.O_DIRECTORY;
  const ops = getDirOps();
  if (oNofollow === null || typeof oDirectory !== "number" || oDirectory === 0 || !ops) {
    throw makeErrnoError("ENOSYS", "O_NOFOLLOW/O_DIRECTORY/openat are unavailable on this platform");
  }
  if (!path || path.includes("\0") || path.endsWith(sep)) {
    throw makeErrnoError("EINVAL", `invalid target path: ${path}`);
  }
  const oRdonly = fsConstants.O_RDONLY;
  const buf = typeof content === "string" ? Buffer.from(content, "utf8") : Buffer.from(content);

  let dirFd: number | undefined;
  let baseName: string;
  let fd: number | undefined;
  let tmpName: string | undefined;
  try {
    if (opts.allowedRoot !== undefined) {
      if (!existsSync(opts.allowedRoot)) {
        mkdirSync(opts.allowedRoot, { recursive: true, mode: 0o700 });
      }
      const target = relativeSegments(path, opts.allowedRoot);
      if (!target) {
        throw makeErrnoError("EINVAL", `path ${path} is outside ${opts.allowedRoot}`);
      }
      dirFd = openSync(target.root, oRdonly | oDirectory | oNofollow);
      for (let i = 0; i < target.segments.length - 1; i++) {
        const seg = target.segments[i]!;
        let nextFd = ops.openat(dirFd, seg, oRdonly | oDirectory | oNofollow);
        if (nextFd < 0) {
          const code = errnoCodeFromNum(ops.errno(), "ELOOP");
          if (code !== "ENOENT") {
            throw makeErrnoError(code, `refusing to traverse ${path} (${code})`);
          }
          const mk = ops.mkdirat(dirFd, seg, 0o700);
          if (mk < 0) {
            const mkCode = errnoCodeFromNum(ops.errno(), "EIO");
            if (mkCode !== "EEXIST") {
              throw makeErrnoError(mkCode, `failed to create directory segment ${seg} for ${path}`);
            }
          }
          nextFd = ops.openat(dirFd, seg, oRdonly | oDirectory | oNofollow);
          if (nextFd < 0) {
            const retryCode = errnoCodeFromNum(ops.errno(), "ELOOP");
            throw makeErrnoError(retryCode, `refusing to traverse ${path} (${retryCode})`);
          }
        }
        const prev = dirFd;
        dirFd = nextFd;
        try {
          closeSync(prev);
        } catch {}
      }
      baseName = target.segments[target.segments.length - 1]!;
    } else {
      const parent = dirname(path);
      baseName = basename(path);
      if (!baseName || baseName === "." || baseName === ".." || baseName.includes("\0")) {
        throw makeErrnoError("EINVAL", `invalid filename for ${path}`);
      }
      try {
        dirFd = openSync(parent, oRdonly | oDirectory | oNofollow);
      } catch (err) {
        if (errnoCode(err) !== "ENOENT") throw err;
        mkdirSync(parent, { recursive: true, mode: 0o700 });
        dirFd = openSync(parent, oRdonly | oDirectory | oNofollow);
      }
    }

    tmpName = `${baseName}.${randomBytes(12).toString("hex")}.tmp`;
    const createdFd = ops.openat(
      dirFd,
      tmpName,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | oNofollow,
      mode,
    );
    if (createdFd < 0) {
      const code = errnoCodeFromNum(ops.errno(), "EIO");
      tmpName = undefined;
      throw makeErrnoError(code, `failed to create temp file for ${path} (${code})`);
    }
    fd = createdFd;
    let offset = 0;
    while (offset < buf.length) {
      offset += writeSync(fd, buf, offset, buf.length - offset);
    }
    fchmodSync(fd, mode);
    closeSync(fd);
    fd = undefined;
    const renamed = ops.renameat(dirFd, tmpName, dirFd, baseName);
    if (renamed < 0) {
      const code = errnoCodeFromNum(ops.errno(), "EIO");
      throw makeErrnoError(code, `failed to rename temp file into ${path} (${code})`);
    }
    tmpName = undefined;
  } catch (err) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {}
    }
    if (dirFd !== undefined && tmpName !== undefined) {
      try {
        ops.unlinkat(dirFd, tmpName, 0);
      } catch {}
    }
    throw err;
  } finally {
    if (dirFd !== undefined) {
      try {
        closeSync(dirFd);
      } catch {}
    }
  }
}

/**
 * Unlink a file inside `opts.allowedRoot` without following any symlinked
 * parent directory or leaf. Walks every parent segment below
 * `realpath(allowedRoot)` via `openat(..., O_RDONLY | O_DIRECTORY | O_NOFOLLOW)`
 * and removes the entry with `unlinkat`. Returns `true` when unlinked, `false`
 * when absent, refused (e.g. symlinked parent), or unavailable.
 */
export function unlinkNoFollow(path: string, opts: { allowedRoot: string }): boolean {
  const oNofollow = requireNoFollowFlag();
  const oDirectory = fsConstants.O_DIRECTORY;
  const ops = getDirOps();
  if (oNofollow === null || typeof oDirectory !== "number" || oDirectory === 0 || !ops) {
    return false;
  }
  let dirFd: number | undefined;
  try {
    const target = relativeSegments(path, opts.allowedRoot);
    if (!target) return false;
    dirFd = openSync(target.root, fsConstants.O_RDONLY | oDirectory | oNofollow);
    for (let i = 0; i < target.segments.length - 1; i++) {
      const nextFd = ops.openat(
        dirFd,
        target.segments[i]!,
        fsConstants.O_RDONLY | oDirectory | oNofollow,
      );
      if (nextFd < 0) return false;
      const prev = dirFd;
      dirFd = nextFd;
      try {
        closeSync(prev);
      } catch {}
    }
    const baseName = target.segments[target.segments.length - 1]!;
    return ops.unlinkat(dirFd, baseName, 0) === 0;
  } catch {
    return false;
  } finally {
    if (dirFd !== undefined) {
      try {
        closeSync(dirFd);
      } catch {}
    }
  }
}

// ---------------------------------------------------------------------------
// Process identity: (pid, startTime) + PID record reading
// ---------------------------------------------------------------------------

export interface ProcessIdentity {
  pid: number;
  startTime?: string;
}

export type ReadStartTimeFn = (pid: number) => string | undefined;

/**
 * Parse field 22 (`starttime`, clock ticks since boot) from Linux
 * `/proc/<pid>/stat`. Handles process names (`comm`) containing spaces and
 * parentheses by splitting after the final `)`.
 */
export function parseProcStatStartTime(statText: string): string | undefined {
  const closeParen = statText.lastIndexOf(")");
  if (closeParen === -1) return undefined;
  const fields = statText.slice(closeParen + 1).trim().split(/\s+/);
  // After `<pid> (<comm>)`, fields[0] is field 3 (state), so fields[19] is field 22 (starttime).
  if (fields.length <= 19) return undefined;
  const startTime = fields[19]!;
  return /^\d+$/.test(startTime) ? startTime : undefined;
}

/**
 * Read the live start time token for `pid`:
 *   - Linux: `/proc/<pid>/stat` field 22 (`starttime`)
 *   - macOS: `LC_ALL=C TZ=UTC ps -o lstart= -p <pid>`
 * Returns `undefined` when unavailable or invalid.
 */
export function readProcessStartTime(
  pid: number,
  opts: { platform?: NodeJS.Platform; spawnSyncImpl?: typeof spawnSync; env?: NodeJS.ProcessEnv } = {},
): string | undefined {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return undefined;
  const platform = opts.platform ?? process.platform;
  if (platform === "linux") {
    const raw = readRegularFileNoFollow(`/proc/${pid}/stat`, { maxBytes: 16 * 1024 });
    return raw !== null ? parseProcStatStartTime(raw) : undefined;
  }
  if (platform === "darwin") {
    try {
      const runSpawn = opts.spawnSyncImpl ?? spawnSync;
      const baseEnv = opts.env ?? process.env;
      const res = runSpawn("ps", ["-o", "lstart=", "-p", String(pid)], {
        encoding: "utf8",
        timeout: 2000,
        env: { ...baseEnv, LC_ALL: "C", TZ: "UTC" },
      });
      if (res.status !== 0 || typeof res.stdout !== "string") return undefined;
      const line = res.stdout.trim();
      return line.length > 0 && !/[\0\r\n]/.test(line) ? line : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/**
 * Best-effort sanitized command string for human refusal messages naming a PID.
 */
export function readProcessCommand(pid: number): string | undefined {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return undefined;
  if (process.platform === "linux") {
    const raw = readRegularFileNoFollow(`/proc/${pid}/cmdline`, { maxBytes: 16 * 1024 });
    if (raw !== null) {
      const text = raw.split("\0").filter(Boolean).join(" ").trim();
      if (text.length > 0) return sanitizeLogLine(text).slice(0, 240);
    }
    const comm = readRegularFileNoFollow(`/proc/${pid}/comm`, { maxBytes: 256 });
    if (comm !== null) {
      const text = comm.trim();
      if (text.length > 0) return sanitizeLogLine(text).slice(0, 240);
    }
    return undefined;
  }
  if (process.platform === "darwin") {
    try {
      const res = spawnSync("ps", ["-o", "command=", "-p", String(pid)], {
        encoding: "utf8",
        timeout: 2000,
      });
      if (res.status !== 0 || typeof res.stdout !== "string") return undefined;
      const line = res.stdout
        .split("\n")
        .map((s) => s.trim())
        .find((s) => s.length > 0);
      return line ? sanitizeLogLine(line).slice(0, 240) : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/**
 * Exact `(pid, startTime)` match before signalling or trusting a recorded address.
 * Fails closed when `pid <= 1`, `startTime` is missing, or live `startTime` is unreadable.
 */
export function matchesProcessIdentity(
  recorded: ProcessIdentity,
  readStartTime: ReadStartTimeFn = readProcessStartTime,
): boolean {
  if (!Number.isSafeInteger(recorded.pid) || recorded.pid <= 1 || recorded.pid > 0x7fffffff) {
    return false;
  }
  if (typeof recorded.startTime !== "string" || recorded.startTime.length === 0) {
    return false;
  }
  const live = readStartTime(recorded.pid);
  return typeof live === "string" && live.length > 0 && live === recorded.startTime;
}

export function formatRefuseNoStartTime(
  pid: number,
  command: string | undefined,
  rerunHint?: string,
): string {
  const cmd = command && command.length > 0 ? sanitizeLogLine(command) : "command unavailable";
  const hint = rerunHint ? `or re-run ${rerunHint}` : `or re-run with --force-pid ${pid}`;
  return `Refusing to signal PID ${pid} (${cmd}): no start time is recorded. Stop it yourself, ${hint}.`;
}

export function formatRefuseStartTimeMismatch(pid: number, command: string | undefined): string {
  const cmd = command && command.length > 0 ? sanitizeLogLine(command) : "command unavailable";
  return `Refusing to signal PID ${pid} (${cmd}): recorded start time does not match the running process.`;
}

export function parseForcePid(raw: string): number | undefined {
  if (!/^\d+$/.test(raw)) return undefined;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 1 && n <= 0x7fffffff ? n : undefined;
}

/**
 * Parse a pidfile containing either JSON `{"pid": n, "startTime": "..."}` or a
 * legacy plain integer `n`. Legacy files return `{ pid }` with no `startTime`.
 */
export function parsePidRecord(raw: string): ProcessIdentity | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (/^\d+$/.test(trimmed)) {
    const n = Number(trimmed);
    return Number.isSafeInteger(n) && n > 0 && n <= 0x7fffffff ? { pid: n } : undefined;
  }
  if (!trimmed.startsWith("{")) return undefined;
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const pid = parsed.pid;
    if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) {
      return undefined;
    }
    const startTime = parsed.startTime;
    if (startTime === undefined) return { pid };
    if (typeof startTime !== "string" || startTime.length === 0 || /[\0\r\n]/.test(startTime)) {
      return undefined;
    }
    return { pid, startTime };
  } catch {
    return undefined;
  }
}

export function readPidRecordWithStatNoFollow(
  path: string,
  opts: { allowedRoot?: string } = {},
): (ProcessIdentity & { mtime: Date }) | undefined {
  const res = readRegularFileNoFollowResult(path, {
    maxBytes: 512,
    ...(opts.allowedRoot !== undefined ? { allowedRoot: opts.allowedRoot } : {}),
  });
  if (!res.ok) return undefined;
  const rec = parsePidRecord(res.content);
  if (!rec) return undefined;
  return { ...rec, mtime: res.stat.mtime };
}

export function readPidRecordNoFollow(
  path: string,
  opts: { allowedRoot?: string } = {},
): ProcessIdentity | undefined {
  const rec = readPidRecordWithStatNoFollow(path, opts);
  if (!rec) return undefined;
  return rec.startTime !== undefined ? { pid: rec.pid, startTime: rec.startTime } : { pid: rec.pid };
}

export function readPidWithStatNoFollow(
  path: string,
  opts: { allowedRoot?: string } = {},
): { pid: number; mtime: Date } | undefined {
  const rec = readPidRecordWithStatNoFollow(path, opts);
  return rec ? { pid: rec.pid, mtime: rec.mtime } : undefined;
}

/**
 * Read a positive integer PID from a regular non-symlink pidfile opened with
 * `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` (accepts JSON `{pid, startTime}` and
 * legacy plain integer files).
 */
export function readPidNoFollow(
  path: string,
  opts: { allowedRoot?: string } = {},
): number | undefined {
  return readPidRecordWithStatNoFollow(path, opts)?.pid;
}

/**
 * Parse an exact concrete loopback HTTP origin (with explicit port) from a
 * recorded `listen` / `vault_listen` value, ignoring any path/query/fragment.
 * Wildcards (`0.0.0.0`, `[::]`), non-loopback hosts, `https:`, and userinfo
 * return `null` — no wildcard or cross-family address inference.
 */
export function parseExactLoopbackOrigin(raw: string): string | null {
  const trimmed = raw.trim();
  const match = /^(?:http:\/\/)?(\[[^\]]+\]|[A-Za-z0-9.-]+):(\d+)(?:[/?#]|$)/i.exec(trimmed);
  if (!match) return null;
  if (!/^\d{1,5}$/.test(match[2]!)) return null;
  const port = Number(match[2]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  const candidate = `http://${match[1]}:${port}`;
  if (!isLoopbackUrl(candidate)) return null;
  try {
    const u = new URL(candidate);
    return `http://${u.hostname}:${port}`;
  } catch {
    return null;
  }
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
const DEFAULT_MAX_FOLLOW_CARRY = 64 * 1024;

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
  const handles: Array<{
    path: string;
    fd: number;
    offset: number;
    carry: string;
    decoder: TextDecoder;
  }> = [];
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
    handles.push({ path, fd: opened.fd, offset: opened.stat.size, carry: "", decoder: new TextDecoder() });
  }

  if (handles.length === 0) {
    opts.onError?.(sanitizeLogLine(`no readable log files at ${paths.join(", ")}`));
    return 1;
  }

  const flushCarry = (h: { carry: string }) => {
    while (h.carry.length >= DEFAULT_MAX_FOLLOW_CARRY) {
      opts.write(sanitizeLogLine(h.carry.slice(0, DEFAULT_MAX_FOLLOW_CARRY)));
      h.carry = h.carry.slice(DEFAULT_MAX_FOLLOW_CARRY);
    }
  };

  try {
    for (const h of handles) {
      if (lines > 0) {
        for (const line of readTailLinesFromFd(h.fd, lines)) {
          opts.write(sanitizeLogLine(line));
        }
      }
    }
    const drain = () => {
      for (const h of handles) {
        if (opts.signal?.aborted) return;
        const st = fstatSync(h.fd);
        if (st.size < h.offset) {
          h.offset = 0;
          h.carry = "";
          h.decoder = new TextDecoder();
        }
        while (st.size > h.offset) {
          if (opts.signal?.aborted) return;
          const chunk = Buffer.allocUnsafe(Math.min(st.size - h.offset, 64 * 1024));
          const n = readSync(h.fd, chunk, 0, chunk.length, h.offset);
          if (n <= 0) break;
          h.offset += n;
          const text = h.decoder.decode(chunk.subarray(0, n), { stream: true });
          const parts = text.split("\n");
          if (parts.length === 1) {
            h.carry += parts[0]!;
            flushCarry(h);
          } else {
            opts.write(sanitizeLogLine(h.carry + parts[0]!));
            for (let i = 1; i < parts.length - 1; i++) {
              opts.write(sanitizeLogLine(parts[i]!));
            }
            h.carry = parts[parts.length - 1]!;
            flushCarry(h);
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
