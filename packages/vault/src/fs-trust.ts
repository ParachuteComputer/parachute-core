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
  readdirSync,
  readlinkSync,
  readSync,
  realpathSync,
  rmSync,
  writeSync,
  type Stats,
} from "node:fs";
import { constants as osConstants, endianness, tmpdir } from "node:os";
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
// PID reading & ownership verification
// ---------------------------------------------------------------------------

export function readPidWithStatNoFollow(
  path: string,
  opts: { allowedRoot?: string } = {},
): { pid: number; mtime: Date } | undefined {
  const res = readRegularFileNoFollowResult(path, {
    maxBytes: 64,
    ...(opts.allowedRoot !== undefined ? { allowedRoot: opts.allowedRoot } : {}),
  });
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
export function readPidNoFollow(
  path: string,
  opts: { allowedRoot?: string } = {},
): number | undefined {
  return readPidWithStatNoFollow(path, opts)?.pid;
}

export interface ProcessSnapshot {
  /** Process command line joined with spaces. */
  cmdline: string;
  /** Individual argv tokens when available (from `/proc/<pid>/cmdline`). */
  argv?: string[];
  /** Process working directory when available (from `/proc/<pid>/cwd`). */
  cwd?: string;
  /** Environment variables map (from `/proc/<pid>/environ` or macOS `ps eww`). */
  environ?: Record<string, string>;
  /** Raw macOS `ps eww` output line when structured environ could not be parsed unambiguously. */
  rawEnvironLine?: string;
}

export interface ProcessArgvFlagSpec {
  flag: string;
  value: string;
  isPath?: boolean;
  /** When `isPath` is true, walk segments below `allowedRoot` with `lstat` and refuse symlinks. */
  allowedRoot?: string;
}

export interface ServiceCommandSpec {
  /** Configured command argv (e.g. `["node", "server.js"]` from `module.json`). */
  argv: readonly string[];
  /** Configured working directory (e.g. `entry.installDir`). */
  cwd?: string;
}

export interface ProcessOwnerMarker {
  /** Required Parachute home match (canonicalized; `--home` argv flag overrides env when present). */
  home?: string;
  /**
   * Executable matcher on `argv[0]`:
   * - absolute/relative path (contains `/` or `\`): exact canonical path equality
   * - bare name: exact `basename(argv[0])` equality (never substring)
   */
  executable?: string;
  /** Exact argv elements required at specific indices (e.g. `{ 1: "tunnel" }`). */
  argvAt?: Readonly<Record<number, string>>;
  /** Exact argv elements that must appear as complete tokens (never substrings). */
  argvTokens?: readonly string[];
  /** Exact flag+value pairs (`[flag, value]` or `[flag=value]`) that must appear unambiguously once. */
  argvFlags?: readonly ProcessArgvFlagSpec[];
  /** Exact Parachute service role matcher (`"hub"`, `"vault"`, or `"module"`). */
  role?: "hub" | "vault" | "module";
  /** Module short name when `role === "module"` (e.g. `"vault"`, `"scribe"`). */
  moduleShort?: string;
  /** Optional explicit executable/entrypoint paths allowed for `role` (from our config). */
  entryPaths?: readonly string[];
  /** Optional configured service commands allowed for `role === "module"` (from our config / module.json). */
  serviceCommands?: readonly ServiceCommandSpec[];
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

/**
 * Resolve a path under `allowedRoot` without following any symlink below
 * `realpath(allowedRoot)`. Existing segments are checked via `lstatSync`;
 * symlinks, non-directory intermediates, and non-regular leaves return `null`.
 * Missing suffixes (e.g. already-deleted config during teardown) return the
 * normalized path under `realpath(allowedRoot)`.
 */
function canonicalPathNoFollowUnder(path: string, allowedRoot: string): string | null {
  try {
    const target = relativeSegments(path, allowedRoot);
    if (!target) return null;
    let cur = target.root;
    for (let i = 0; i < target.segments.length; i++) {
      cur = join(cur, target.segments[i]!);
      try {
        const st = lstatSync(cur);
        if (st.isSymbolicLink()) return null;
        if (i < target.segments.length - 1) {
          if (!st.isDirectory()) return null;
        } else if (!st.isFile()) {
          return null;
        }
      } catch (err) {
        if (errnoCode(err) === "ENOENT") break;
        return null;
      }
    }
    return join(target.root, ...target.segments);
  } catch {
    return null;
  }
}

function canonicalPathNoFollowLeaf(path: string): string | null {
  if (!path || path.includes("\0") || path.endsWith(sep)) return null;
  const abs = isAbsolute(path) ? path : resolve(path);
  const base = basename(abs);
  if (!base || base === "." || base === "..") return null;
  try {
    const st = lstatSync(abs);
    if (st.isSymbolicLink() || !st.isFile()) return null;
  } catch (err) {
    if (errnoCode(err) !== "ENOENT") return null;
  }
  return join(canonicalPath(dirname(abs)), base);
}

export interface ParsedKernProcArgs2 {
  execPath: string;
  argv: string[];
  environ: Record<string, string>;
}

/**
 * Parse a macOS `sysctl([CTL_KERN, KERN_PROCARGS2, pid])` buffer into its
 * executable path, exact structured `argv`, and `environ` map. Fails closed
 * (returns `null`) on truncated buffers or invalid `argc`.
 */
export function parseKernProcArgs2(buf: Buffer): ParsedKernProcArgs2 | null {
  if (buf.length < 4) return null;
  const argc = endianness() === "BE" ? buf.readInt32BE(0) : buf.readInt32LE(0);
  if (argc <= 0 || argc > 100_000) return null;

  let pos = 4;
  const execEnd = buf.indexOf(0, pos);
  if (execEnd <= pos) return null;
  const execPath = buf.subarray(pos, execEnd).toString("utf8");
  pos = execEnd + 1;

  // XNU pads exec_path with zero bytes before argv[0].
  while (pos < buf.length && buf[pos] === 0) pos++;
  if (pos >= buf.length) return null;

  const argv: string[] = [];
  for (let i = 0; i < argc; i++) {
    const end = buf.indexOf(0, pos);
    if (end === -1) return null;
    argv.push(buf.subarray(pos, end).toString("utf8"));
    pos = end + 1;
  }

  const environ: Record<string, string> = {};
  while (pos < buf.length) {
    const end = buf.indexOf(0, pos);
    if (end === -1) break;
    if (end === pos) break;
    const entry = buf.subarray(pos, end).toString("utf8");
    const eq = entry.indexOf("=");
    if (eq > 0) environ[entry.slice(0, eq)] = entry.slice(eq + 1);
    pos = end + 1;
  }
  return { execPath, argv, environ };
}

let cachedDarwinSysctl: ((mib: Int32Array, oldp: Buffer | null, oldlenp: BigUint64Array) => number) | null | undefined;

function getDarwinSysctl(): ((mib: Int32Array, oldp: Buffer | null, oldlenp: BigUint64Array) => number) | null {
  if (cachedDarwinSysctl !== undefined) return cachedDarwinSysctl;
  if (process.platform !== "darwin") {
    cachedDarwinSysctl = null;
    return null;
  }
  try {
    const lib = dlopen("libSystem.B.dylib", {
      sysctl: {
        args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u64],
        returns: FFIType.i32,
      },
    });
    cachedDarwinSysctl = (mib, oldp, oldlenp) =>
      lib.symbols.sysctl(ptr(mib), mib.length, oldp ? ptr(oldp) : null, ptr(oldlenp), null, 0n);
  } catch {
    cachedDarwinSysctl = null;
  }
  return cachedDarwinSysctl;
}

function readDarwinCwd(pid: number): string | undefined {
  try {
    const res = spawnSync("lsof", ["-nP", "-a", "-p", String(pid), "-d", "cwd", "-Fn"], {
      encoding: "utf8",
      timeout: 2000,
    });
    if (res.status !== 0 || typeof res.stdout !== "string") return undefined;
    for (const line of res.stdout.split("\n")) {
      if (line.startsWith("n") && line.length > 1) return line.slice(1);
    }
  } catch {}
  return undefined;
}

function resolveSnapshotPath(p: string, cwd?: string): string | null {
  if (!p || p.includes("\0")) return null;
  if (isAbsolute(p)) return canonicalPath(p);
  if (!cwd) return null;
  return canonicalPath(join(cwd, p));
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
      let cwd: string | undefined;
      try {
        cwd = readlinkSync(`/proc/${pid}/cwd`);
      } catch {}
      const envRaw = readRegularFileNoFollow(`/proc/${pid}/environ`, { maxBytes: 256 * 1024 });
      const environ = envRaw !== null ? parseEnvironEntries(envRaw) : undefined;
      return { cmdline: argv.join(" "), argv, cwd, environ };
    } catch {
      return null;
    }
  }
  if (process.platform === "darwin") {
    try {
      const sysctl = getDarwinSysctl();
      if (!sysctl) return null;
      const CTL_KERN = 1;
      const KERN_PROCARGS2 = 49;
      const mib = new Int32Array([CTL_KERN, KERN_PROCARGS2, pid]);
      const sizeBuf = new BigUint64Array(1);
      if (sysctl(mib, null, sizeBuf) !== 0) return null;
      const needed = Number(sizeBuf[0]);
      if (!Number.isSafeInteger(needed) || needed <= 0 || needed > 2 * 1024 * 1024) return null;
      const allocSize = Math.min(2 * 1024 * 1024, needed + 4096);
      const buf = Buffer.alloc(allocSize);
      sizeBuf[0] = BigInt(allocSize);
      if (sysctl(mib, buf, sizeBuf) !== 0) return null;
      const actual = Number(sizeBuf[0]);
      if (!Number.isSafeInteger(actual) || actual <= 0 || actual > allocSize) return null;
      const parsed = parseKernProcArgs2(buf.subarray(0, actual));
      if (!parsed || parsed.argv.length === 0) return null;
      const cwd = readDarwinCwd(pid);
      return {
        cmdline: parsed.argv.join(" "),
        argv: parsed.argv,
        cwd,
        environ: parsed.environ,
      };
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

function argvFlagValues(argv: readonly string[], flag: string): string[] {
  const out: string[] = [];
  const prefix = `${flag}=`;
  for (let i = 1; i < argv.length; i++) {
    const tok = argv[i]!;
    if (tok === flag) {
      if (i + 1 < argv.length) out.push(argv[i + 1]!);
      i++;
    } else if (tok.startsWith(prefix)) {
      out.push(tok.slice(prefix.length));
    }
  }
  return out;
}

function matchHome(snap: ProcessSnapshot, argv: readonly string[], expectedHome: string): boolean {
  const want = canonicalPath(expectedHome);
  const homeFlags = argvFlagValues(argv, "--home");
  if (homeFlags.length > 1) return false;
  if (homeFlags.length === 1) {
    const resolvedFlag = resolveSnapshotPath(homeFlags[0]!, snap.cwd);
    return resolvedFlag !== null && resolvedFlag === want;
  }
  if (!hasEnvData(snap)) return false;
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

function endsWithSegments(segs: readonly string[], suffix: readonly string[]): boolean {
  if (segs.length < suffix.length) return false;
  const offset = segs.length - suffix.length;
  for (let i = 0; i < suffix.length; i++) {
    if (segs[offset + i] !== suffix[i]) return false;
  }
  return true;
}

const BUN_VALUE_FLAGS = new Set(["--config", "--env-file", "--cwd", "--preload", "-r", "--main-fields", "--conditions"]);
const BUN_BOOL_FLAGS = new Set(["--no-env-file", "--watch", "--hot", "--smol", "--bun", "--no-deprecation", "--no-install"]);

function findBunScriptIndex(argv: readonly string[]): number | null {
  let i = 1;
  while (i < argv.length) {
    const tok = argv[i]!;
    if (tok === "--") {
      return i + 1 < argv.length ? i + 1 : null;
    }
    if (tok === "-e" || tok === "--eval" || tok === "-p" || tok === "--print") {
      return null;
    }
    if (BUN_BOOL_FLAGS.has(tok)) {
      i++;
      continue;
    }
    if (BUN_VALUE_FLAGS.has(tok)) {
      i += 2;
      continue;
    }
    if (
      tok.startsWith("--config=") ||
      tok.startsWith("--env-file=") ||
      tok.startsWith("--cwd=") ||
      tok.startsWith("--preload=")
    ) {
      i++;
      continue;
    }
    if (tok.startsWith("-")) return null;
    return i;
  }
  return null;
}

function isHubScript(segs: readonly string[], scriptBase: string, nextArg: string | undefined): boolean {
  if ((scriptBase === "parachute" || scriptBase === "parachute-core") && nextArg === "serve") {
    return true;
  }
  if (
    nextArg === "serve" &&
    (endsWithSegments(segs, ["packages", "cli", "src", "parachute.ts"]) ||
      endsWithSegments(segs, ["packages", "cli", "src", "parachute-core.ts"]) ||
      endsWithSegments(segs, ["lib", "packages", "cli", "src", "parachute.ts"]) ||
      endsWithSegments(segs, ["lib", "packages", "cli", "src", "parachute-core.ts"]) ||
      endsWithSegments(segs, ["packages", "hub", "src", "cli.ts"]) ||
      endsWithSegments(segs, ["@openparachute", "hub", "src", "cli.ts"]) ||
      endsWithSegments(segs, ["parachute-hub", "src", "cli.ts"]))
  ) {
    return true;
  }
  return (
    endsWithSegments(segs, ["packages", "hub", "src", "hub-server.ts"]) ||
    endsWithSegments(segs, ["@openparachute", "hub", "src", "hub-server.ts"]) ||
    endsWithSegments(segs, ["parachute-hub", "src", "hub-server.ts"])
  );
}

function isVaultScript(segs: readonly string[], scriptBase: string, nextArg: string | undefined): boolean {
  if (scriptBase === "parachute-vault" && nextArg === "serve") return true;
  if (
    nextArg === "serve" &&
    (endsWithSegments(segs, ["packages", "cli", "src", "parachute-vault.ts"]) ||
      endsWithSegments(segs, ["lib", "packages", "cli", "src", "parachute-vault.ts"]) ||
      endsWithSegments(segs, ["packages", "vault", "src", "cli.ts"]) ||
      endsWithSegments(segs, ["@openparachute", "vault", "src", "cli.ts"]) ||
      endsWithSegments(segs, ["parachute-vault", "src", "cli.ts"]))
  ) {
    return true;
  }
  return (
    endsWithSegments(segs, ["packages", "vault", "src", "server.ts"]) ||
    endsWithSegments(segs, ["@openparachute", "vault", "src", "server.ts"]) ||
    endsWithSegments(segs, ["parachute-vault", "src", "server.ts"])
  );
}

const GENERIC_RUNTIMES = new Set([
  "node",
  "bun",
  "deno",
  "python",
  "python3",
  "sh",
  "bash",
  "zsh",
  "dash",
  "env",
  "pnpm",
  "npm",
  "npx",
  "yarn",
  "tsx",
]);

const WRAPPER_SUBCOMMANDS = new Set(["exec", "run", "dlx", "--"]);
const SCRIPT_TOKEN_RE = /\.(?:[cm]?[jt]s|py|rb|sh)$/i;

function isHubArgv(snap: ProcessSnapshot, argv: readonly string[]): boolean {
  const exe = argv[0]!;
  const exeBase = basename(exe);
  if ((exeBase === "parachute" || exeBase === "parachute-core") && argv[1] === "serve") return true;
  const resolvedExe = resolveSnapshotPath(exe, snap.cwd);
  const isBun = exeBase === "bun" || (resolvedExe !== null && basename(resolvedExe) === "bun");
  if (!isBun) return false;
  const scriptIdx = findBunScriptIndex(argv);
  if (scriptIdx === null) return false;
  const script = argv[scriptIdx]!;
  const resolvedScript = resolveSnapshotPath(script, snap.cwd);
  if (resolvedScript === null) return false;
  return isHubScript(resolvedScript.split(sep).filter(Boolean), basename(script), argv[scriptIdx + 1]);
}

function matchServiceCommand(
  snap: ProcessSnapshot,
  argv: readonly string[],
  spec: ServiceCommandSpec,
  moduleShort?: string,
): boolean {
  if (!Array.isArray(spec.argv) || spec.argv.length === 0) return false;
  for (const tok of spec.argv) {
    if (typeof tok !== "string" || tok.length === 0 || tok.includes("\0")) return false;
  }
  // Never allow a module's configured startCmd to authorize signalling a hub process.
  if (moduleShort !== "hub" && isHubArgv(snap, argv)) return false;

  const wantExe = spec.argv[0]!;
  const wantExeBase = basename(wantExe);
  const wantIsGeneric = GENERIC_RUNTIMES.has(wantExeBase);
  if (wantIsGeneric && spec.argv.length < 2) return false;

  const cwdMatches =
    spec.cwd === undefined
      ? true
      : snap.cwd !== undefined && canonicalPath(snap.cwd) === canonicalPath(spec.cwd);

  const gotExe = argv[0]!;
  const exeMatches =
    wantExe.includes("/") || wantExe.includes("\\")
      ? (() => {
          const got = resolveSnapshotPath(gotExe, snap.cwd);
          return got !== null && got === canonicalPath(wantExe);
        })()
      : basename(gotExe) === wantExe;

  // Direct argv prefix match (handles both direct binaries and `node server.js` / `pnpm exec tsx server.ts`).
  if (exeMatches && argv.length >= spec.argv.length) {
    let ok = true;
    let hasRelativeScriptArg = false;
    for (let i = 1; i < spec.argv.length; i++) {
      const wantTok = spec.argv[i]!;
      const gotTok = argv[i]!;
      if (gotTok === wantTok) {
        if (!wantTok.startsWith("-") && (wantTok.includes("/") || SCRIPT_TOKEN_RE.test(wantTok)) && !isAbsolute(wantTok)) {
          hasRelativeScriptArg = true;
        }
        continue;
      }
      if (!wantTok.startsWith("-") && (wantTok.includes("/") || SCRIPT_TOKEN_RE.test(wantTok))) {
        const wantPath = isAbsolute(wantTok)
          ? canonicalPath(wantTok)
          : spec.cwd
            ? canonicalPath(join(spec.cwd, wantTok))
            : null;
        const gotPath = resolveSnapshotPath(gotTok, snap.cwd);
        if (wantPath !== null && gotPath !== null && wantPath === gotPath) {
          continue;
        }
      }
      ok = false;
      break;
    }
    if (ok && (!wantIsGeneric || !hasRelativeScriptArg || spec.cwd === undefined || cwdMatches)) {
      return true;
    }
  }

  // Wrapper grandchild match (e.g. `pnpm exec tsx server.ts` exited, grandchild runs `<installDir>/server.ts`).
  if (spec.cwd === undefined) return false;
  for (let i = 1; i < spec.argv.length; i++) {
    const tok = spec.argv[i]!;
    if (tok.startsWith("-") || WRAPPER_SUBCOMMANDS.has(tok) || GENERIC_RUNTIMES.has(basename(tok))) {
      continue;
    }
    if (!tok.includes("/") && !SCRIPT_TOKEN_RE.test(tok)) continue;
    const wantScript = isAbsolute(tok) ? canonicalPath(tok) : canonicalPath(join(spec.cwd, tok));
    for (let j = 1; j < argv.length; j++) {
      const gotTok = argv[j]!;
      const gotPath = resolveSnapshotPath(gotTok, snap.cwd);
      if (gotPath !== null && gotPath === wantScript) {
        if (isAbsolute(gotTok) || cwdMatches) return true;
      }
    }
  }
  return false;
}

function matchModuleScript(
  segs: readonly string[],
  scriptBase: string,
  nextArg: string | undefined,
  moduleShort: string,
): boolean {
  if (moduleShort === "hub") return isHubScript(segs, scriptBase, nextArg);
  if (moduleShort === "vault") return isVaultScript(segs, scriptBase, nextArg);
  if (!/^[a-z0-9][a-z0-9_-]*$/i.test(moduleShort)) return false;
  const pkgName = `parachute-${moduleShort}`;
  if (scriptBase === pkgName && nextArg === "serve") return true;
  if (
    nextArg === "serve" &&
    (endsWithSegments(segs, ["packages", moduleShort, "src", "cli.ts"]) ||
      endsWithSegments(segs, ["@openparachute", moduleShort, "src", "cli.ts"]) ||
      endsWithSegments(segs, ["@openparachute", pkgName, "src", "cli.ts"]) ||
      endsWithSegments(segs, [pkgName, "src", "cli.ts"]))
  ) {
    return true;
  }
  return (
    endsWithSegments(segs, ["packages", moduleShort, "src", "server.ts"]) ||
    endsWithSegments(segs, ["@openparachute", moduleShort, "src", "server.ts"]) ||
    endsWithSegments(segs, ["@openparachute", pkgName, "src", "server.ts"]) ||
    endsWithSegments(segs, [pkgName, "src", "server.ts"])
  );
}

function matchRole(
  snap: ProcessSnapshot,
  argv: readonly string[],
  role: "hub" | "vault" | "module",
  moduleShort?: string,
  entryPaths?: readonly string[],
  serviceCommands?: readonly ServiceCommandSpec[],
): boolean {
  const exe = argv[0]!;
  const exeBase = basename(exe);
  const resolvedExe = resolveSnapshotPath(exe, snap.cwd);
  const entrySet = entryPaths && entryPaths.length > 0 ? new Set(entryPaths.map(canonicalPath)) : null;

  if (entrySet && resolvedExe && entrySet.has(resolvedExe)) {
    const base = basename(resolvedExe);
    if (base === "hub-server.ts" || base === "server.ts" || argv[1] === "serve") return true;
  }

  // Direct executable invocation (no bun wrapper).
  if (role === "hub") {
    if ((exeBase === "parachute" || exeBase === "parachute-core") && argv[1] === "serve") return true;
  } else if (role === "vault") {
    if (exeBase === "parachute-vault" && argv[1] === "serve") return true;
  } else if (role === "module") {
    if (!moduleShort) return false;
    if (moduleShort === "hub") {
      if ((exeBase === "parachute" || exeBase === "parachute-core") && argv[1] === "serve") return true;
    } else if (moduleShort === "vault") {
      if (exeBase === "parachute-vault" && argv[1] === "serve") return true;
    } else if (/^[a-z0-9][a-z0-9_-]*$/i.test(moduleShort)) {
      if (exeBase === `parachute-${moduleShort}` && argv[1] === "serve") return true;
    } else {
      return false;
    }
  }

  // Bun script invocation: check exact script path segments, never substrings.
  const isBun = exeBase === "bun" || (resolvedExe !== null && basename(resolvedExe) === "bun");
  if (isBun) {
    const scriptIdx = findBunScriptIndex(argv);
    if (scriptIdx !== null) {
      const script = argv[scriptIdx]!;
      const nextArg = argv[scriptIdx + 1];
      const resolvedScript = resolveSnapshotPath(script, snap.cwd);
      if (resolvedScript !== null) {
        if (entrySet && entrySet.has(resolvedScript)) {
          const base = basename(resolvedScript);
          if (base === "hub-server.ts" || base === "server.ts" || nextArg === "serve") return true;
        } else {
          const segs = resolvedScript.split(sep).filter(Boolean);
          const scriptBase = basename(script);
          if (role === "hub" && isHubScript(segs, scriptBase, nextArg)) return true;
          if (role === "vault" && isVaultScript(segs, scriptBase, nextArg)) return true;
          if (role === "module" && moduleShort && matchModuleScript(segs, scriptBase, nextArg, moduleShort)) {
            return true;
          }
        }
      }
    }
  }

  // Configured module command (e.g. third-party module.json startCmd lacking "parachute").
  if (
    role === "module" &&
    moduleShort &&
    moduleShort !== "vault" &&
    serviceCommands &&
    serviceCommands.length > 0
  ) {
    if (serviceCommands.some((sc) => matchServiceCommand(snap, argv, sc, moduleShort))) {
      return true;
    }
  }

  return false;
}

/**
 * Verify that `pid` is a real user process (> 1) owned by this Parachute home
 * or service before sending any signal or trusting a recorded port/URL.
 * Matches exact argv elements and environment/home values (never substrings).
 * Fails closed whenever structured argv/metadata cannot be read or the marker is empty.
 */
export function processOwnedBy(
  pid: number,
  marker: ProcessOwnerMarker,
  deps: ProcessInspectDeps = {},
): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid > 0x7fffffff) return false;
  const hasHome = typeof marker.home === "string" && marker.home.length > 0;
  const hasExec = typeof marker.executable === "string" && marker.executable.length > 0;
  const hasRole = marker.role === "hub" || marker.role === "vault" || marker.role === "module";
  const argvAtEntries = marker.argvAt ? Object.entries(marker.argvAt) : [];
  const argvTokens = marker.argvTokens ?? [];
  const argvFlags = marker.argvFlags ?? [];
  if (
    !hasHome &&
    !hasExec &&
    !hasRole &&
    argvAtEntries.length === 0 &&
    argvTokens.length === 0 &&
    argvFlags.length === 0
  ) {
    return false;
  }

  const snap = (deps.inspect ?? defaultInspectProcess)(pid);
  // Require structured argv tokens so spaces inside filenames/args cannot spoof element boundaries.
  if (!snap || !Array.isArray(snap.argv) || snap.argv.length === 0) return false;
  const argv = snap.argv;

  if (hasExec) {
    const exe = marker.executable!;
    if (exe.includes("/") || exe.includes("\\")) {
      const got = resolveSnapshotPath(argv[0]!, snap.cwd);
      const want = canonicalPath(exe);
      if (got === null || got !== want) return false;
    } else if (basename(argv[0]!) !== exe) {
      return false;
    }
  }
  if (
    hasRole &&
    !matchRole(snap, argv, marker.role!, marker.moduleShort, marker.entryPaths, marker.serviceCommands)
  ) {
    return false;
  }
  for (const [idxStr, expected] of argvAtEntries) {
    const idx = Number(idxStr);
    if (!Number.isInteger(idx) || idx < 0 || argv[idx] !== expected) return false;
  }
  for (const token of argvTokens) {
    if (!argv.includes(token)) return false;
  }
  for (const spec of argvFlags) {
    const values = argvFlagValues(argv, spec.flag);
    if (values.length !== 1) return false;
    if (spec.isPath) {
      const rawGot = isAbsolute(values[0]!)
        ? values[0]!
        : snap.cwd
          ? join(snap.cwd, values[0]!)
          : null;
      if (rawGot === null) return false;
      const got =
        spec.allowedRoot !== undefined
          ? canonicalPathNoFollowUnder(rawGot, spec.allowedRoot)
          : canonicalPathNoFollowLeaf(rawGot);
      const want =
        spec.allowedRoot !== undefined
          ? canonicalPathNoFollowUnder(spec.value, spec.allowedRoot)
          : canonicalPathNoFollowLeaf(spec.value);
      if (got === null || want === null || got !== want) return false;
    } else if (values[0] !== spec.value) {
      return false;
    }
  }
  if (hasHome && !matchHome(snap, argv, marker.home!)) {
    return false;
  }
  return true;
}

interface ProcTableEntry {
  pid: number;
  ppid: number;
  pgid: number;
  state: string;
}

function listProcTableEntries(): ProcTableEntry[] {
  const out: ProcTableEntry[] = [];
  if (process.platform === "linux") {
    let entries: string[];
    try {
      entries = readdirSync("/proc");
    } catch {
      return out;
    }
    for (const name of entries) {
      if (!/^\d+$/.test(name)) continue;
      const pid = Number(name);
      if (!Number.isSafeInteger(pid) || pid <= 0) continue;
      const stat = readRegularFileNoFollow(`/proc/${name}/stat`, { maxBytes: 16 * 1024 });
      if (stat === null) continue;
      const closeParen = stat.lastIndexOf(")");
      if (closeParen === -1) continue;
      const fields = stat.slice(closeParen + 2).trim().split(/\s+/);
      if (fields.length < 3) continue;
      const state = fields[0]!;
      const ppid = Number(fields[1]);
      const pgid = Number(fields[2]);
      if (!Number.isSafeInteger(ppid) || !Number.isSafeInteger(pgid)) continue;
      out.push({ pid, ppid, pgid, state });
    }
    return out;
  }
  if (process.platform === "darwin") {
    try {
      const res = spawnSync("ps", ["-axo", "pid=,ppid=,pgid=,stat="], {
        encoding: "utf8",
        timeout: 2000,
      });
      if (res.status !== 0 || typeof res.stdout !== "string") return out;
      for (const line of res.stdout.split("\n")) {
        const fields = line.trim().split(/\s+/);
        if (fields.length < 4) continue;
        const pid = Number(fields[0]);
        const ppid = Number(fields[1]);
        const pgid = Number(fields[2]);
        const state = fields[3]!;
        if (
          Number.isSafeInteger(pid) &&
          pid > 0 &&
          Number.isSafeInteger(ppid) &&
          Number.isSafeInteger(pgid)
        ) {
          out.push({ pid, ppid, pgid, state });
        }
      }
    } catch {}
  }
  return out;
}

/**
 * Verify that process group `pgid` is owned by `marker`. If the group leader
 * itself is live and non-zombie, it must match `marker` directly (fail closed if
 * an unrelated leader holds `pgid`). If the leader exited (or is a zombie) while
 * members remain in `pgid`, at least one live member must match `marker` and no
 * live member may declare a conflicting `PARACHUTE_HOME`.
 */
export function processGroupOwnedBy(
  pgid: number,
  marker: ProcessOwnerMarker,
  deps: ProcessInspectDeps = {},
): boolean {
  if (!Number.isSafeInteger(pgid) || pgid <= 1 || pgid > 0x7fffffff) return false;
  const entries = listProcTableEntries();
  const leader = entries.find((e) => e.pid === pgid);
  if (leader && !leader.state.startsWith("Z")) {
    return processOwnedBy(pgid, marker, deps);
  }
  const members = entries.filter((e) => e.pgid === pgid && !e.state.startsWith("Z"));
  if (members.length === 0) return false;
  const inspect = deps.inspect ?? defaultInspectProcess;
  const wantHome = typeof marker.home === "string" && marker.home.length > 0 ? canonicalPath(marker.home) : null;
  let anyOwned = false;
  for (const m of members) {
    if (wantHome !== null) {
      const snap = inspect(m.pid);
      if (snap) {
        const theirs = extractEnvValue(snap, "PARACHUTE_HOME");
        if (theirs !== undefined && theirs.length > 0 && canonicalPath(theirs) !== wantHome) {
          return false;
        }
      }
    }
    if (!anyOwned && processOwnedBy(m.pid, marker, deps)) {
      anyOwned = true;
    }
  }
  return anyOwned;
}

function normalizeHostName(raw: string): string {
  const lower = raw.toLowerCase();
  if (lower.startsWith("[") && lower.endsWith("]")) return lower.slice(1, -1);
  return lower;
}

function decodeProcIpv4(bytes: Buffer): string {
  if (endianness() === "LE") {
    return `${bytes[3]}.${bytes[2]}.${bytes[1]}.${bytes[0]}`;
  }
  return `${bytes[0]}.${bytes[1]}.${bytes[2]}.${bytes[3]}`;
}

function procTcpAddrMatchesHost(ipHex: string, isV6: boolean, expectedHost?: string): boolean {
  const want = expectedHost ? normalizeHostName(expectedHost) : undefined;
  const isLoopbackWant =
    want === undefined || want === "localhost" || want === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(want);
  if (!isLoopbackWant) return false;

  if (!isV6) {
    if (ipHex.length !== 8) return false;
    const ip = decodeProcIpv4(Buffer.from(ipHex, "hex"));
    if (ip === "0.0.0.0") return true;
    if (want === undefined || want === "localhost") return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(ip);
    if (want === "::1") return false;
    return ip === want;
  }

  if (ipHex.length !== 32) return false;
  const raw = Buffer.from(ipHex, "hex");
  const w0 = raw.subarray(0, 4);
  const w1 = raw.subarray(4, 8);
  const w2 = raw.subarray(8, 12);
  const w3 = raw.subarray(12, 16);
  const isZero = (b: Buffer) => b[0] === 0 && b[1] === 0 && b[2] === 0 && b[3] === 0;
  // Wildcard :: accepts both ::1 and dual-stack 127.x.y.z.
  if (isZero(w0) && isZero(w1) && isZero(w2) && isZero(w3)) return true;
  // Check exact ::1 (on LE Linux, s6_addr32[3] prints as "01000000" -> bytes [01, 00, 00, 00]).
  const isLoopbackV6 =
    endianness() === "LE"
      ? w3[0] === 0x01 && w3[1] === 0x00 && w3[2] === 0x00 && w3[3] === 0x00
      : w3[0] === 0x00 && w3[1] === 0x00 && w3[2] === 0x00 && w3[3] === 0x01;
  if (isZero(w0) && isZero(w1) && isZero(w2) && isLoopbackV6) {
    return want === undefined || want === "localhost" || want === "::1";
  }
  // IPv4-mapped IPv6 ::ffff:a.b.c.d (on LE Linux, s6_addr32[2] prints as "FFFF0000" -> bytes [ff, ff, 00, 00]).
  const isV4Mapped =
    endianness() === "LE"
      ? isZero(w0) && isZero(w1) && w2.equals(Buffer.from([0xff, 0xff, 0x00, 0x00]))
      : isZero(w0) && isZero(w1) && w2.equals(Buffer.from([0x00, 0x00, 0xff, 0xff]));
  if (isV4Mapped) {
    const ip = decodeProcIpv4(w3);
    if (ip === "0.0.0.0") return true;
    if (want === undefined || want === "localhost") return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(ip);
    if (want === "::1") return false;
    return ip === want;
  }
  return false;
}

function directPidOwnsLoopbackPort(pid: number, port: number, expectedHost?: string): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid > 0x7fffffff) return false;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return false;

  if (process.platform === "linux") {
    const inodes = new Set<string>();
    let fds: string[];
    try {
      fds = readdirSync(`/proc/${pid}/fd`);
    } catch {
      return false;
    }
    for (const fd of fds) {
      try {
        const m = /^socket:\[(\d+)\]$/.exec(readlinkSync(`/proc/${pid}/fd/${fd}`));
        if (m) inodes.add(m[1]!);
      } catch {}
    }
    if (inodes.size === 0) return false;

    for (const [table, isV6] of [
      ["/proc/net/tcp", false],
      ["/proc/net/tcp6", true],
    ] as const) {
      const raw = readRegularFileNoFollow(table, { maxBytes: 4 * 1024 * 1024 });
      if (raw === null) continue;
      const lines = raw.split("\n");
      for (let i = 1; i < lines.length; i++) {
        const fields = lines[i]!.trim().split(/\s+/);
        if (fields.length <= 9 || fields[3] !== "0A" || !inodes.has(fields[9]!)) continue;
        const local = fields[1]!;
        const colon = local.lastIndexOf(":");
        if (colon === -1) continue;
        const listenPort = Number.parseInt(local.slice(colon + 1), 16);
        if (listenPort !== port) continue;
        if (procTcpAddrMatchesHost(local.slice(0, colon), isV6, expectedHost)) return true;
      }
    }
    return false;
  }

  if (process.platform === "darwin") {
    try {
      const res = spawnSync(
        "lsof",
        ["-nP", "-a", "-p", String(pid), `-iTCP:${port}`, "-sTCP:LISTEN", "-F", "pn"],
        { encoding: "utf8", timeout: 2000 },
      );
      if (res.status !== 0 || typeof res.stdout !== "string") return false;
      const want = expectedHost ? normalizeHostName(expectedHost) : undefined;
      let inPid = false;
      for (const line of res.stdout.split("\n")) {
        if (line.startsWith("p")) {
          inPid = line === `p${pid}`;
          continue;
        }
        if (!inPid || !line.startsWith("n")) continue;
        const name = line.slice(1);
        const m = /^(.+):(\d+)$/.exec(name);
        if (!m || Number(m[2]) !== port) continue;
        const addr = normalizeHostName(m[1]!);
        if (addr === "*" || addr === "0.0.0.0" || addr === "::") return true;
        if (want === undefined || want === "localhost") {
          if (addr === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(addr)) return true;
        } else if (addr === want) {
          return true;
        }
      }
    } catch {}
    return false;
  }

  return false;
}

/**
 * Verify that `pid` (or, when `opts.allowEmbeddedVaultChild` is true and `pid`
 * is an owned `serve --embedded` hub for `opts.home`, one of its direct owned
 * vault children) currently holds a TCP LISTEN socket on the loopback `port`
 * (compatible with `opts.host`). Fails closed when socket state is unreadable.
 */
export function processOwnsLoopbackPort(
  pid: number,
  port: number,
  opts: { host?: string; home?: string; allowEmbeddedVaultChild?: boolean; inspect?: (pid: number) => ProcessSnapshot | null } = {},
): boolean {
  if (directPidOwnsLoopbackPort(pid, port, opts.host)) return true;
  if (!opts.allowEmbeddedVaultChild || !opts.home) return false;
  const inspectDeps: ProcessInspectDeps = opts.inspect ? { inspect: opts.inspect } : {};
  if (!processOwnedBy(pid, { home: opts.home, role: "hub", argvTokens: ["--embedded"] }, inspectDeps)) {
    return false;
  }
  const inspect = opts.inspect ?? defaultInspectProcess;
  for (const entry of listProcTableEntries()) {
    if (entry.ppid !== pid || entry.state.startsWith("Z") || entry.pid <= 1) continue;
    if (!processOwnedBy(entry.pid, { home: opts.home, role: "vault" }, inspectDeps)) continue;
    const snap = inspect(entry.pid);
    const parentEnv = snap ? extractEnvValue(snap, "PARACHUTE_EMBEDDED_PARENT") : undefined;
    if (parentEnv !== undefined && parentEnv !== String(pid)) continue;
    if (directPidOwnsLoopbackPort(entry.pid, port, opts.host)) return true;
  }
  return false;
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
