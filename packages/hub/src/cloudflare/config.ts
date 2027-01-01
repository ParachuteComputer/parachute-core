import { FFIType, dlopen, read as ffiRead, ptr } from "bun:ffi";
import {
  closeSync,
  existsSync,
  fchmodSync,
  constants as fsConstants,
  fstatSync,
  fsyncSync,
  mkdirSync,
  openSync,
  realpathSync,
  writeSync,
} from "node:fs";
import { constants as osConstants } from "node:os";
import { basename, dirname, isAbsolute, join, sep } from "node:path";
import { CONFIG_DIR } from "../config.ts";
import { writeFileAtomicNoFollow } from "../fs-trust.ts";

interface CloudflareDirOps {
  openat: (dirfd: number, name: string, flags: number, mode?: number) => number;
  mkdirat: (dirfd: number, name: string, mode: number) => number;
  flock: (fd: number, operation: number) => number;
  errno: () => number | null;
}

const LOCK_EX = 2;
const LOCK_NB = 4;
const LOCK_UN = 8;
// `node:fs` does not export O_CLOEXEC. Without it a connector spawned while the
// lock is held could inherit the descriptor and keep the lock after we exit.
const O_CLOEXEC = process.platform === "darwin" ? 0x1000000 : 0x80000;

let cachedDirOps: CloudflareDirOps | null | undefined;

function getDirOps(): CloudflareDirOps | null {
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
      openat: { args: [FFIType.i32, FFIType.ptr, FFIType.i32, FFIType.u32], returns: FFIType.i32 },
      mkdirat: { args: [FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
      flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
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
      flock: (fd, operation) => lib.symbols.flock(fd, operation),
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
  if (num === e.EISDIR) return "EISDIR";
  if (num === e.EEXIST) return "EEXIST";
  if (num === e.EACCES) return "EACCES";
  if (num === e.EPERM) return "EPERM";
  if (num === e.ENXIO) return "ENXIO";
  if (num === e.EAGAIN) return "EAGAIN";
  if (num === e.EWOULDBLOCK) return "EWOULDBLOCK";
  if (num === e.EINTR) return "EINTR";
  if (num === e.ENOSPC) return "ENOSPC";
  if (num === e.EROFS) return "EROFS";
  if (num === e.EMFILE) return "EMFILE";
  if (num === e.ENFILE) return "ENFILE";
  return fallback;
}

function makeErrnoError(code: string, message: string): NodeJS.ErrnoException {
  const err = new Error(message) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

function errCode(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === "string" && code.length > 0 ? code : "EIO";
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
  if (!segments || segments.length === 0) return null;
  for (const seg of segments) {
    if (!seg || seg === "." || seg === ".." || seg.includes("\0")) return null;
  }
  return { root: realRoot, segments };
}

function requireDirOps(): {
  ops: CloudflareDirOps;
  oNofollow: number;
  oDirectory: number;
  oRdonly: number;
  oNonblock: number;
} {
  const ops = getDirOps();
  const oNofollow = fsConstants.O_NOFOLLOW;
  const oDirectory = fsConstants.O_DIRECTORY;
  if (!ops || !oNofollow || !oDirectory) {
    throw makeErrnoError(
      "ENOSYS",
      "O_NOFOLLOW/O_DIRECTORY/openat are unavailable on this platform",
    );
  }
  return {
    ops,
    oNofollow,
    oDirectory,
    oRdonly: fsConstants.O_RDONLY,
    oNonblock: fsConstants.O_NONBLOCK ?? 0,
  };
}

/**
 * Open the parent directory of `path` with `O_RDONLY | O_DIRECTORY | O_NOFOLLOW`.
 * When `allowedRoot` is set, every directory segment below `realpath(allowedRoot)`
 * is walked via `openat(..., O_RDONLY | O_DIRECTORY | O_NOFOLLOW)` so intermediate
 * symlinks are also refused. Missing directories are created only when
 * `createMissing` is true and only on `ENOENT` (never following symlinks).
 */
function openParentDirFdNoFollow(
  path: string,
  opts: { allowedRoot?: string; createMissing: boolean },
): { dirFd: number; baseName: string; ops: CloudflareDirOps } {
  const { ops, oNofollow, oDirectory, oRdonly } = requireDirOps();
  if (!path || path.includes("\0") || path.endsWith(sep)) {
    throw makeErrnoError("EINVAL", `invalid target path: ${path}`);
  }
  let dirFd: number | undefined;
  try {
    if (opts.allowedRoot !== undefined) {
      if (opts.createMissing && !existsSync(opts.allowedRoot)) {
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
          if (code !== "ENOENT" || !opts.createMissing) {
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
      const opened = dirFd;
      dirFd = undefined;
      return { dirFd: opened, baseName: target.segments[target.segments.length - 1]!, ops };
    }

    const parent = dirname(path);
    const baseName = basename(path);
    if (!baseName || baseName === "." || baseName === ".." || baseName.includes("\0")) {
      throw makeErrnoError("EINVAL", `invalid filename for ${path}`);
    }
    try {
      dirFd = openSync(parent, oRdonly | oDirectory | oNofollow);
    } catch (err) {
      if (errCode(err) !== "ENOENT" || !opts.createMissing) throw err;
      mkdirSync(parent, { recursive: true, mode: 0o700 });
      dirFd = openSync(parent, oRdonly | oDirectory | oNofollow);
    }
    const opened = dirFd;
    dirFd = undefined;
    return { dirFd: opened, baseName, ops };
  } finally {
    if (dirFd !== undefined) {
      try {
        closeSync(dirFd);
      } catch {}
    }
  }
}

/**
 * Verify that `path` either does not exist yet (or a parent segment does not
 * exist yet) or is a regular non-symlink file inside non-symlink parent
 * directories opened with `O_NOFOLLOW | O_DIRECTORY`. Throws on symlinks,
 * FIFOs, directories at the leaf, or intermediate symlink directories.
 */
export function assertRegularOrMissingNoFollow(
  path: string,
  opts: { allowedRoot?: string } = {},
): void {
  const { oNofollow, oRdonly, oNonblock } = requireDirOps();
  let dirFd: number | undefined;
  let fileFd: number | undefined;
  try {
    const parent = openParentDirFdNoFollow(path, { ...opts, createMissing: false });
    dirFd = parent.dirFd;
    const opened = parent.ops.openat(dirFd, parent.baseName, oRdonly | oNofollow | oNonblock);
    if (opened < 0) {
      const code = errnoCodeFromNum(parent.ops.errno(), "EIO");
      if (code === "ENOENT") return;
      throw makeErrnoError(code, `refusing to use ${path} (${code})`);
    }
    fileFd = opened;
    if (!fstatSync(fileFd).isFile()) {
      throw makeErrnoError("ENOTFILE", `${path} is not a regular file`);
    }
  } catch (err) {
    if (errCode(err) === "ENOENT") return;
    throw err;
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

/**
 * Overwrite an existing regular file in place without following symlinks in the
 * leaf or any parent directory below `allowedRoot`. Refuses non-regular files,
 * multiply-linked files (`nlink !== 1`), and files owned by another uid.
 *
 * Only for when `writeFileAtomicNoFollow` can't create its temp file (read-only
 * parent directory, full disk). The content is padded with spaces to the current
 * size and written in one call, so the file never grows or shrinks; content that
 * doesn't fit is refused before anything is written.
 */
export function overwriteRegularFileInPlaceNoFollow(
  path: string,
  content: string,
  opts: { allowedRoot?: string } = {},
): void {
  const { ops, oNofollow, oNonblock } = requireDirOps();
  const parent = openParentDirFdNoFollow(path, {
    ...(opts.allowedRoot !== undefined ? { allowedRoot: opts.allowedRoot } : {}),
    createMissing: false,
  });
  let fd: number | undefined;
  try {
    const opened = ops.openat(
      parent.dirFd,
      parent.baseName,
      fsConstants.O_WRONLY | oNofollow | oNonblock | O_CLOEXEC,
    );
    if (opened < 0) {
      const code = errnoCodeFromNum(ops.errno(), "EIO");
      throw makeErrnoError(code, `could not open ${path} for in-place update (${code})`);
    }
    fd = opened;
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw makeErrnoError("ENOTFILE", `refusing to overwrite non-regular file ${path}`);
    }
    if (st.nlink !== 1) {
      throw makeErrnoError(
        "EMLINK",
        `refusing to overwrite multiply-linked file ${path} (nlink=${st.nlink})`,
      );
    }
    const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
    if (uid !== undefined && st.uid !== uid) {
      throw makeErrnoError("EACCES", `refusing to overwrite ${path} owned by uid ${st.uid}`);
    }
    const text = Buffer.from(content, "utf8");
    if (text.length > st.size) {
      throw makeErrnoError("EFBIG", `refusing to grow ${path} in place`);
    }
    const buf = Buffer.alloc(st.size, " ");
    text.copy(buf);
    if (writeSync(fd, buf, 0, buf.length, 0) !== buf.length) {
      throw makeErrnoError("EIO", `short write updating ${path}`);
    }
    fsyncSync(fd);
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {}
    }
    try {
      closeSync(parent.dirFd);
    } catch {}
  }
}

/**
 * Open a regular file for appending while opening its parent directory (and
 * every segment below `allowedRoot` when provided) with
 * `O_RDONLY | O_DIRECTORY | O_NOFOLLOW`, and opening the leaf via
 * `openat(..., O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW | O_NONBLOCK, mode)`.
 */
export function openAppendNoFollowWithDirs(
  path: string,
  mode = 0o600,
  opts: { allowedRoot?: string } = {},
): number {
  const { oNofollow, oNonblock } = requireDirOps();
  const parent = openParentDirFdNoFollow(path, { ...opts, createMissing: true });
  let fd: number | undefined;
  try {
    const opened = parent.ops.openat(
      parent.dirFd,
      parent.baseName,
      fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | oNofollow | oNonblock,
      mode,
    );
    if (opened < 0) {
      const code = errnoCodeFromNum(parent.ops.errno(), "EIO");
      throw makeErrnoError(code, `refusing to open ${path} for append (${code})`);
    }
    fd = opened;
    if (!fstatSync(fd).isFile()) {
      throw makeErrnoError("ENOTFILE", `${path} is not a regular file`);
    }
    fchmodSync(fd, mode);
    const out = fd;
    fd = undefined;
    return out;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {}
    }
    try {
      closeSync(parent.dirFd);
    } catch {}
  }
}

type LockInodeCheck =
  | { ok: true }
  | { ok: false; reason: "missing"; code: "ENOENT" }
  | { ok: false; reason: "replaced"; code: "ESTALE" }
  | { ok: false; reason: "invalid"; code: string };

function verifyLockInode(
  ops: CloudflareDirOps,
  dirFd: number,
  baseName: string,
  expected: { dev: number; ino: number },
  flags: number,
): LockInodeCheck {
  const checkFd = ops.openat(dirFd, baseName, flags);
  if (checkFd < 0) {
    const code = errnoCodeFromNum(ops.errno(), "EIO");
    return code === "ENOENT"
      ? { ok: false, reason: "missing", code: "ENOENT" }
      : { ok: false, reason: "invalid", code };
  }
  try {
    const checkSt = fstatSync(checkFd);
    if (!checkSt.isFile()) return { ok: false, reason: "invalid", code: "ENOTFILE" };
    if (checkSt.ino !== expected.ino || checkSt.dev !== expected.dev) {
      return { ok: false, reason: "replaced", code: "ESTALE" };
    }
    if (checkSt.nlink === 0) return { ok: false, reason: "missing", code: "ENOENT" };
    if (checkSt.nlink > 1) return { ok: false, reason: "invalid", code: "EMLINK" };
    return { ok: true };
  } finally {
    try {
      closeSync(checkFd);
    } catch {}
  }
}

/**
 * Run `fn` while holding an exclusive `flock(2)` on a regular lockfile inside a
 * parent directory opened with `O_RDONLY | O_DIRECTORY | O_NOFOLLOW`.
 *
 * New lockfiles are created with `O_CREAT | O_EXCL | O_NOFOLLOW` at mode `0o600`
 * (and mode-repaired via `fchmodSync` only when we just created them). Existing
 * lockfiles are opened without `O_CREAT` and never chmodded; any non-regular,
 * multiply-linked (`nlink !== 1`), or foreign-owned lockfile is refused.
 *
 * The `.lock` file is intentionally left in place when unlocked: `flock` lives
 * on the inode and is released automatically by the kernel on exit or crash,
 * avoiding stale-lock reclaim and unlink races. Both right after acquiring
 * `flock` and again before releasing it, we verify the path still names the
 * same regular inode so an external unlink or replacement aborts the critical
 * section instead of allowing concurrent holders across inodes.
 */
export async function withExclusiveLockNoFollow<T>(
  lockPath: string,
  fn: () => T | Promise<T>,
  opts: {
    allowedRoot?: string;
    timeoutMs?: number;
    pollMs?: number;
    createParent?: boolean;
  } = {},
): Promise<T> {
  const { ops, oNofollow, oRdonly, oNonblock } = requireDirOps();
  const timeoutMs = opts.timeoutMs ?? 5_000;
  const pollMs = opts.pollMs ?? 20;
  const deadline = Date.now() + timeoutMs;
  const parent = openParentDirFdNoFollow(lockPath, {
    ...(opts.allowedRoot !== undefined ? { allowedRoot: opts.allowedRoot } : {}),
    createMissing: opts.createParent ?? true,
  });

  let lockFd: number | undefined;
  let locked = false;
  const releaseLockFd = () => {
    if (lockFd === undefined) return;
    const fd = lockFd;
    const wasLocked = locked;
    lockFd = undefined;
    locked = false;
    if (wasLocked) {
      try {
        ops.flock(fd, LOCK_UN);
      } catch {}
    }
    try {
      closeSync(fd);
    } catch {}
  };

  const checkFlags = oRdonly | oNofollow | oNonblock | O_CLOEXEC;

  try {
    let lockedStat: { dev: number; ino: number };
    while (true) {
      let created = false;
      let fd = ops.openat(
        parent.dirFd,
        parent.baseName,
        fsConstants.O_RDWR |
          fsConstants.O_CREAT |
          fsConstants.O_EXCL |
          oNofollow |
          oNonblock |
          O_CLOEXEC,
        0o600,
      );
      if (fd >= 0) {
        created = true;
      } else {
        const createCode = errnoCodeFromNum(ops.errno(), "EIO");
        if (createCode !== "EEXIST") {
          throw makeErrnoError(createCode, `could not create lock ${lockPath} (${createCode})`);
        }
        fd = ops.openat(
          parent.dirFd,
          parent.baseName,
          fsConstants.O_RDWR | oNofollow | oNonblock | O_CLOEXEC,
        );
        if (fd < 0) {
          const openCode = errnoCodeFromNum(ops.errno(), "EIO");
          if (openCode === "ENOENT" && Date.now() < deadline) continue;
          const hint =
            openCode === "EACCES"
              ? ". Another user, such as root, may have created it. If no parachute expose is running, delete it and re-run."
              : "";
          throw makeErrnoError(openCode, `refusing to use lock ${lockPath} (${openCode})${hint}`);
        }
      }
      lockFd = fd;
      const st = fstatSync(fd);
      if (!st.isFile()) {
        releaseLockFd();
        throw makeErrnoError("ENOTFILE", `refusing to use non-regular lock ${lockPath}`);
      }
      if (st.nlink === 0) {
        releaseLockFd();
        if (Date.now() < deadline) continue;
        throw makeErrnoError("ENOENT", `refusing to use unlinked lock ${lockPath} (ENOENT)`);
      }
      if (st.nlink > 1) {
        releaseLockFd();
        throw makeErrnoError(
          "EMLINK",
          `refusing to use multiply-linked lock ${lockPath} (nlink=${st.nlink}). If no parachute expose is running, delete it and re-run.`,
        );
      }
      const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
      if (uid !== undefined && st.uid !== uid) {
        releaseLockFd();
        throw makeErrnoError(
          "EACCES",
          `refusing to use lock ${lockPath} owned by uid ${st.uid}. Another user, such as root, may have created it. If no parachute expose is running, delete it and re-run.`,
        );
      }
      // Only repair permissions on a lock file we just created via O_CREAT|O_EXCL:
      // on macOS arm64 `openat` doesn't get `mode` (see fs-trust.ts), and a
      // restrictive umask could otherwise lock us out. Never chmod an existing file.
      if (created && (st.mode & 0o777) !== 0o600) fchmodSync(fd, 0o600);
      if (ops.flock(fd, LOCK_EX | LOCK_NB) !== 0) {
        const code = errnoCodeFromNum(ops.errno(), "EIO");
        releaseLockFd();
        if (code !== "EAGAIN" && code !== "EWOULDBLOCK" && code !== "EINTR") {
          throw makeErrnoError(code, `failed to acquire lock ${lockPath} (${code})`);
        }
        if (Date.now() >= deadline) {
          throw makeErrnoError(
            "EAGAIN",
            `timed out waiting for ${lockPath}. Another parachute expose command may be holding the lock.`,
          );
        }
        await new Promise((resolve) => setTimeout(resolve, pollMs));
        continue;
      }
      locked = true;
      const beforeCheck = verifyLockInode(ops, parent.dirFd, parent.baseName, st, checkFlags);
      if (!beforeCheck.ok) {
        releaseLockFd();
        if (beforeCheck.reason === "missing" || beforeCheck.reason === "replaced") {
          if (Date.now() < deadline) continue;
          if (beforeCheck.reason === "replaced") {
            throw makeErrnoError(
              "EAGAIN",
              `timed out waiting for ${lockPath}. Another parachute expose command may be holding the lock.`,
            );
          }
        }
        throw makeErrnoError(
          beforeCheck.code,
          `refusing to use lock ${lockPath} (${beforeCheck.code})`,
        );
      }
      lockedStat = { dev: st.dev, ino: st.ino };
      break;
    }

    const result = await fn();
    const afterCheck = verifyLockInode(ops, parent.dirFd, parent.baseName, lockedStat, checkFlags);
    if (!afterCheck.ok) {
      const what = { missing: "removed", replaced: "replaced", invalid: "changed" };
      throw makeErrnoError(
        afterCheck.code,
        `lock ${lockPath} was ${what[afterCheck.reason]} while held (${afterCheck.code}), so another parachute expose may have run at the same time. Check the exposure, then re-run.`,
      );
    }
    return result;
  } finally {
    releaseLockFd();
    try {
      closeSync(parent.dirFd);
    } catch {}
  }
}

/**
 * The legacy shared tunnel name. Pre-#491, every machine defaulted its
 * Cloudflare tunnel to this single constant — but Cloudflare tunnels are
 * account-wide, so a second machine exposing a *different* hostname found and
 * reused the SAME tunnel, both connectors registered on one UUID, and the edge
 * load-balanced requests across them → a request for host B could land on host
 * A's connector (whose config.yml only routes host A) → ~50% cross-host 404s.
 *
 * The default is now a per-hostname derived name (`deriveTunnelName`). This
 * constant's role narrows to "the legacy shared name we migrate away from":
 *   - the up-path legacy-sweep kills a stale `"parachute"` connector on the box
 *     so running deploys self-heal on the next expose, and
 *   - the off-path reuse-hint compares against it (records no longer equal it,
 *     so the hint always includes `--tunnel-name`, which is now correct).
 */
export const DEFAULT_TUNNEL_NAME = "parachute";

/**
 * Derive a dedicated, per-hostname tunnel name from a hostname. Cloudflare
 * tunnels are account-wide, so each machine/hostname needs its OWN tunnel —
 * sharing one name across boxes collides their connectors (#491). The name is
 * deterministic (same hostname → same name) so re-exposing the same hostname
 * is idempotent: it finds and reuses the tunnel it created last time.
 *
 * Sanitization: lowercase, dots → hyphens, drop anything outside `[a-z0-9_-]`,
 * then prefix `parachute-`. Examples:
 *   `our.parachute.computer` → `parachute-our-parachute-computer`
 *   `vault.example.com`      → `parachute-vault-example-com`
 *
 * Length: tunnel names must satisfy `isValidTunnelName` (≤64 chars). When the
 * derived name would exceed 64, truncate the sanitized body and append a short
 * stable suffix (`-<8-hex>`) computed deterministically from the FULL hostname
 * so two long hostnames sharing a 64-char prefix can't collide on the same
 * tunnel. The hash is a non-crypto FNV-1a-style fold — deterministic, no
 * Math.random / Date dependency (those would break idempotent re-expose).
 */
const TUNNEL_NAME_PREFIX = "parachute-";
const MAX_TUNNEL_NAME = 64;

function shortStableHash(input: string): string {
  // FNV-1a 32-bit. Deterministic, dependency-free, good enough to disambiguate
  // two hostnames that sanitize to the same truncated prefix. >>> 0 keeps it
  // unsigned so the hex is stable across runtimes.
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

export function deriveTunnelName(hostname: string): string {
  const body = hostname
    .toLowerCase()
    .replace(/\./g, "-")
    .replace(/[^a-z0-9_-]/g, "");
  const full = `${TUNNEL_NAME_PREFIX}${body}`;
  if (full.length <= MAX_TUNNEL_NAME) return full;
  // Too long — truncate the body and append a stable 8-hex suffix derived from
  // the full hostname. Reserve room for the prefix + "-" + 8 hex chars.
  const suffix = `-${shortStableHash(hostname)}`;
  const room = MAX_TUNNEL_NAME - TUNNEL_NAME_PREFIX.length - suffix.length;
  // Strip any trailing hyphen the truncation left behind (e.g. a slice that
  // lands on a dot-turned-hyphen) so the body doesn't abut the suffix as `--`.
  const truncated = body.slice(0, room).replace(/-+$/, "");
  return `${TUNNEL_NAME_PREFIX}${truncated}${suffix}`;
}

/**
 * Per-tunnel config + log file paths. Each tunnel gets its own subdirectory
 * under `~/.parachute/cloudflared/<tunnelName>/` so multiple tunnels on one
 * box don't trample each other's config.yml or interleave log lines.
 *
 * The per-hostname tunnel (`deriveTunnelName(host)`, e.g.
 * `parachute-our-parachute-computer`) lives at
 * `~/.parachute/cloudflared/<tunnelName>/{config.yml,cloudflared.log}`.
 * Re-running `parachute expose public --cloudflare` regenerates the file
 * at that path; any legacy `parachute/` file is left in place but unused.
 *
 * `configDir` overrides the base (`~/.parachute` by default). Tests pass a
 * tmp dir so per-tunnel-derived paths never resolve against the operator's
 * real `CONFIG_DIR` — otherwise running the suite scribbles fixture
 * config.yml + log files into `~/.parachute/cloudflared/<name>/`.
 */
export function cloudflaredPathsFor(
  tunnelName: string,
  configDir: string = CONFIG_DIR,
): {
  configPath: string;
  logPath: string;
} {
  const dir = join(configDir, "cloudflared", tunnelName);
  return {
    configPath: join(dir, "config.yml"),
    logPath: join(dir, "cloudflared.log"),
  };
}

export interface TunnelConfigOpts {
  tunnelUuid: string;
  /** Absolute path to the per-tunnel credentials JSON (`~/.cloudflared/<uuid>.json`). */
  credentialsFile: string;
  hostname: string;
  /** Loopback port the tunnel forwards traffic to (vault = 1940). */
  servicePort: number;
}

/**
 * Emit a cloudflared config.yml. The shape is pinned to the documented
 * Named Tunnel + ingress rules schema; we route every request for the
 * configured hostname to the local service port and 404 everything else.
 *
 * Single-hostname ingress today. Multi-service routing (hub at /, vault
 * under /vault/…, etc.) is deferred — the hub/OAuth seam lives on the
 * Tailscale Funnel path and wasn't worth duplicating into the Cloudflare
 * shape before we have a second CF user pushing on it.
 */
/**
 * Double-quote `credentials-file` so a `$HOME` with a space (e.g. macOS
 * "John Doe") doesn't break YAML parsing. Tunnel UUIDs and `http://localhost`
 * URLs don't need quoting by the YAML spec, so only this one path gets it.
 * Backslashes and double-quotes inside the path are escaped.
 */
function yamlQuote(s: string): string {
  return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

export function renderConfig(opts: TunnelConfigOpts): string {
  return `# Generated by parachute expose public --cloudflare — do not edit by hand.
# Re-running the command regenerates this file.
tunnel: ${opts.tunnelUuid}
credentials-file: ${yamlQuote(opts.credentialsFile)}

ingress:
  - hostname: ${opts.hostname}
    service: http://localhost:${opts.servicePort}
  - service: http_status:404
`;
}

export function writeConfig(
  opts: TunnelConfigOpts,
  configPath: string,
  fsOpts: { allowedRoot?: string } = {},
): string {
  assertRegularOrMissingNoFollow(configPath, fsOpts);
  writeFileAtomicNoFollow(configPath, renderConfig(opts), 0o644, fsOpts);
  return configPath;
}
