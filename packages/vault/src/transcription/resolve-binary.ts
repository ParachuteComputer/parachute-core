/**
 * Where the whisper.cpp CLIs live, on a box we didn't install.
 *
 * The binaries arrive by more than one route and we should find them however
 * they got there, because "it's installed but Parachute can't see it" is the
 * worst version of this failure — the operator did the work and got told no.
 *
 * The ladder, first hit wins:
 *
 *   1. **`WHISPER_CPP_BIN_DIR`** — explicit operator override. Always wins;
 *      an operator who set it has a reason.
 *   2. **`<PARACHUTE_HOME>/transcription/bin/`** — where `transcription
 *      install` puts the Linux release tarball's binaries. Ours, so we check
 *      it before anything system-wide.
 *   3. **Homebrew prefix** — `brew install whisper-cpp` is the macOS path and
 *      lands in `/opt/homebrew/bin` (Apple Silicon) or `/usr/local/bin`
 *      (Intel). Checked explicitly rather than relying on PATH because a
 *      launchd-supervised daemon does NOT inherit a login shell's PATH, so
 *      `whisper-cli` can be perfectly installed and still invisible to the
 *      running vault. That's the single most likely way this breaks on a Mac.
 *   4. **`PATH`** — the ordinary case on Linux, and the escape hatch for any
 *      packaging we didn't anticipate.
 *
 * Returns absolute paths, never bare names, so the spawn can't be re-resolved
 * against a different PATH than the one we probed.
 */

import { closeSync, existsSync, openSync, readSync, statSync } from "fs";
import { homedir } from "os";
import { basename, delimiter, join } from "path";
import type { TranscriptionEngine } from "./models.ts";

/**
 * True when `p` sits under the Homebrew prefix that `brew reinstall` writes to on
 * this Mac: /opt/homebrew on Apple Silicon, /usr/local on Intel. A /usr/local
 * binary on Apple Silicon is an old Intel brew or a manual copy, not this brew's.
 */
export function isUnderBrewPrefix(p: string, arch: string): boolean {
  return p.startsWith(normalizeArch(arch) === "arm64" ? "/opt/homebrew/" : "/usr/local/");
}

/** Binary name for an engine. */
export function binaryNameFor(engine: TranscriptionEngine): string {
  return engine === "whisper" ? "whisper-cli" : "parakeet-cli";
}

/** Homebrew prefixes worth probing, most likely first. */
const BREW_PREFIXES = ["/opt/homebrew", "/usr/local", "/home/linuxbrew/.linuxbrew"] as const;

export interface ResolveBinaryDeps {
  env?: NodeJS.ProcessEnv;
  existsImpl?: (p: string) => boolean;
}

/** The ecosystem root, mirroring `config.ts`'s resolution. */
function ecosystemRoot(env: NodeJS.ProcessEnv): string {
  return env.PARACHUTE_HOME ?? join(homedir(), ".parachute");
}

/** Where `transcription install` writes downloaded binaries. */
export function managedBinDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(ecosystemRoot(env), "transcription", "bin");
}

/** Where `transcription install` writes downloaded models. */
export function managedModelDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(ecosystemRoot(env), "transcription", "models");
}

/**
 * Every directory the ladder will probe, in order. Exported so the install
 * verb and the admin UI can SHOW the operator where we looked — a "not found"
 * that lists the searched paths is debuggable; one that doesn't isn't.
 */
export function candidateBinDirs(deps: ResolveBinaryDeps = {}): string[] {
  const env = deps.env ?? process.env;
  const dirs: string[] = [];

  const override = env.WHISPER_CPP_BIN_DIR?.trim();
  if (override) dirs.push(override);

  dirs.push(managedBinDir(env));

  for (const prefix of BREW_PREFIXES) dirs.push(join(prefix, "bin"));

  for (const p of (env.PATH ?? "").split(delimiter)) {
    const t = p.trim();
    if (t.length > 0) dirs.push(t);
  }

  // Dedupe, preserving order.
  return [...new Set(dirs)];
}

/**
 * Resolve a CLI to an absolute path, or `undefined` when it isn't anywhere we
 * look. See the module header for the ladder and why brew is probed explicitly.
 */
export function resolveCliBinary(
  engine: TranscriptionEngine,
  deps: ResolveBinaryDeps = {},
): string | undefined {
  const exists = deps.existsImpl ?? existsSync;
  const name = binaryNameFor(engine);
  for (const dir of candidateBinDirs(deps)) {
    const candidate = join(dir, name);
    if (exists(candidate)) return candidate;
  }
  return undefined;
}

/** Resolve `ffmpeg` the same way. Same launchd-PATH problem, same fix. */
export function resolveFfmpeg(deps: ResolveBinaryDeps = {}): string | undefined {
  const exists = deps.existsImpl ?? existsSync;
  for (const dir of candidateBinDirs(deps)) {
    const candidate = join(dir, "ffmpeg");
    if (exists(candidate)) return candidate;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Binary header architecture check (T-701 Slice C1)
//
// Instant, zero-subprocess verification of ELF (Linux) and Mach-O (macOS thin
// + universal fat) headers against the host's platform + arch. Catches a
// wrong-architecture binary on disk (e.g. an x86-64 `parakeet-cli` dropped on
// an ARM64 Linux box — the Spark incident) before we advertise readiness or
// burn 3 retries per upload.
// ---------------------------------------------------------------------------

/** Canonical repair command when a local transcription binary is broken/mismatched. */
export const TRANSCRIPTION_REPAIR_COMMAND = "parachute setup transcription";

/** ELF e_machine values we identify explicitly. */
const EM_386 = 3;
const EM_ARM = 40;
const EM_X86_64 = 62;
const EM_AARCH64 = 183;
const EM_RISCV = 243;

/** Mach-O magic constants (big-endian u32 representation of the first 4 bytes). */
const MH_MAGIC_64_BE = 0xfeedfacf;
const MH_CIGAM_64_BE = 0xcffaedfe;
const MH_MAGIC_32_BE = 0xfeedface;
const MH_CIGAM_32_BE = 0xcefaedfe;
const FAT_MAGIC_BE = 0xcafebabe;
const FAT_CIGAM_BE = 0xbebafeca;
const FAT_MAGIC_64_BE = 0xcafebabf;
const FAT_CIGAM_64_BE = 0xbfbafeca;

/** Mach-O cputype constants (<mach/machine.h>). */
const CPU_TYPE_X86 = 7;
const CPU_TYPE_X86_64 = 0x01000007;
const CPU_TYPE_ARM = 12;
const CPU_TYPE_ARM64 = 0x0100000c;
const CPU_TYPE_POWERPC = 18;
const CPU_TYPE_POWERPC64 = 0x01000012;

export type BinaryHeaderInfo =
  | { format: "elf"; arch: string; eMachine: number }
  | { format: "macho"; arches: string[] }
  | { format: "script" }
  | { format: "empty" }
  | { format: "corrupt"; detail: string }
  | { format: "unknown" };

export type BinaryArchCheckResult =
  | { ok: true; header: BinaryHeaderInfo }
  | {
      ok: false;
      code: "engine_broken";
      binaryFormat: "elf" | "macho" | "empty" | "corrupt";
      binaryArch: string;
      hostPlatform: string;
      hostArch: string;
      reason: string;
      fixCommand: string;
    };

export interface CheckBinaryArchOpts {
  platform?: string;
  arch?: string;
  /** Test seam: provide raw header bytes instead of reading from disk. Return `null` if absent/unreadable. */
  readHeaderImpl?: (path: string) => Uint8Array | null;
}

/** Normalize platform architecture names to Node/Bun `process.arch` conventions. */
function normalizeArch(arch: string): string {
  const a = arch.toLowerCase();
  if (a === "aarch64") return "arm64";
  if (a === "x86_64" || a === "amd64") return "x64";
  return a;
}

/** Human-friendly arch label for operator-facing diagnostics. */
function formatArchLabel(arch: string): string {
  const n = normalizeArch(arch);
  if (n === "x64") return "x86-64";
  return n;
}

/** Arches whose ELF compatibility we can judge from the header alone. */
const KNOWN_ELF_ARCHES = new Set(["x64", "arm64", "ia32", "arm"]);

/** Whether an ELF built for `binArch` runs on a `hostArch` kernel (32-bit on its 64-bit parent counts). */
function elfArchRunsOn(binArch: string, hostArch: string): boolean {
  if (binArch === hostArch) return true;
  if (hostArch === "x64" && binArch === "ia32") return true;
  if (hostArch === "arm64" && binArch === "arm") return true;
  return false;
}

function elfMachineToArch(eMachine: number): string {
  switch (eMachine) {
    case EM_X86_64:
      return "x64";
    case EM_AARCH64:
      return "arm64";
    case EM_386:
      return "ia32";
    case EM_ARM:
      return "arm";
    case EM_RISCV:
      return "riscv64";
    default:
      return `unknown(e_machine=${eMachine})`;
  }
}

function machoCpuTypeToArch(cpuType: number): string {
  switch (cpuType) {
    case CPU_TYPE_X86_64:
      return "x64";
    case CPU_TYPE_ARM64:
      return "arm64";
    case CPU_TYPE_X86:
      return "ia32";
    case CPU_TYPE_ARM:
      return "arm";
    case CPU_TYPE_POWERPC:
      return "ppc";
    case CPU_TYPE_POWERPC64:
      return "ppc64";
    default:
      return `unknown(cputype=0x${cpuType.toString(16)})`;
  }
}

/**
 * Inspect the leading bytes of an executable file and classify its format and
 * target architecture(s). Pure — performs no I/O.
 */
export function inspectBinaryHeader(bytes: Uint8Array): BinaryHeaderInfo {
  if (bytes.byteLength === 0) return { format: "empty" };

  // Shebang script (`#!`) — wrapper scripts are architecture-neutral; the boot
  // probe verifies whether they actually execute.
  if (bytes.byteLength >= 2 && bytes[0] === 0x23 && bytes[1] === 0x21) {
    return { format: "script" };
  }

  if (bytes.byteLength < 4) return { format: "unknown" };

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  // ELF: 0x7f 'E' 'L' 'F'
  if (bytes[0] === 0x7f && bytes[1] === 0x45 && bytes[2] === 0x4c && bytes[3] === 0x46) {
    if (bytes.byteLength < 20) {
      return { format: "corrupt", detail: "truncated ELF header" };
    }
    const eiData = bytes[5];
    if (eiData !== 1 && eiData !== 2) {
      return { format: "corrupt", detail: `invalid ELF endianness (${eiData})` };
    }
    const littleEndian = eiData === 1;
    const eMachine = view.getUint16(18, littleEndian);
    return { format: "elf", arch: elfMachineToArch(eMachine), eMachine };
  }

  const magicBE = view.getUint32(0, false);

  // Thin Mach-O (64-bit or 32-bit, either endianness)
  if (
    magicBE === MH_MAGIC_64_BE ||
    magicBE === MH_CIGAM_64_BE ||
    magicBE === MH_MAGIC_32_BE ||
    magicBE === MH_CIGAM_32_BE
  ) {
    if (bytes.byteLength < 8) {
      return { format: "corrupt", detail: "truncated Mach-O header" };
    }
    const littleEndian = magicBE === MH_CIGAM_64_BE || magicBE === MH_CIGAM_32_BE;
    const cpuType = view.getUint32(4, littleEndian);
    return { format: "macho", arches: [machoCpuTypeToArch(cpuType)] };
  }

  // Fat / Universal Mach-O (32-bit or 64-bit slice descriptors)
  if (
    magicBE === FAT_MAGIC_BE ||
    magicBE === FAT_CIGAM_BE ||
    magicBE === FAT_MAGIC_64_BE ||
    magicBE === FAT_CIGAM_64_BE
  ) {
    if (bytes.byteLength < 8) {
      return { format: "corrupt", detail: "truncated universal Mach-O header" };
    }
    const littleEndian = magicBE === FAT_CIGAM_BE || magicBE === FAT_CIGAM_64_BE;
    const is64 = magicBE === FAT_MAGIC_64_BE || magicBE === FAT_CIGAM_64_BE;
    const nfatArch = view.getUint32(4, littleEndian);
    // Guard against Java .class files which share the 0xcafebabe magic
    // (their bytes 4..7 hold minor/major classfile versions, e.g. >= 45).
    if (nfatArch < 1 || nfatArch > 32) {
      return { format: "unknown" };
    }
    const entrySize = is64 ? 32 : 20;
    const arches: string[] = [];
    for (let i = 0; i < nfatArch; i++) {
      const off = 8 + i * entrySize;
      if (off + 4 > bytes.byteLength) {
        return { format: "corrupt", detail: "truncated universal Mach-O slice table" };
      }
      const cpuType = view.getUint32(off, littleEndian);
      arches.push(machoCpuTypeToArch(cpuType));
    }
    return { format: "macho", arches: [...new Set(arches)] };
  }

  return { format: "unknown" };
}

/** Read up to `maxBytes` from the head of a file (follows symlinks). Returns `null` if absent/unreadable. */
export function readBinaryHeaderBytes(binPath: string, maxBytes = 4096): Uint8Array | null {
  let fd: number | undefined;
  try {
    fd = openSync(binPath, "r");
    const buf = Buffer.allocUnsafe(maxBytes);
    const n = readSync(fd, buf, 0, maxBytes, 0);
    return new Uint8Array(buf.buffer, buf.byteOffset, n);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* best effort */
      }
    }
  }
}

/**
 * Check whether the binary at `binPath` matches the host's platform +
 * architecture by inspecting its ELF or Mach-O header (no subprocess).
 *
 * Returns `{ ok: false, code: "engine_broken", ... }` with an actionable
 * message naming the mismatch and `parachute setup transcription` when the
 * header is incompatible, empty, or corrupt.
 */
export function checkBinaryArch(
  binPath: string,
  opts: CheckBinaryArchOpts = {},
): BinaryArchCheckResult {
  const hostPlatform = opts.platform ?? process.platform;
  const hostArch = normalizeArch(opts.arch ?? process.arch);
  const readHeader = opts.readHeaderImpl ?? readBinaryHeaderBytes;
  const bytes = readHeader(binPath);

  // If the file can't be opened (e.g. unit tests with a mocked existsImpl and
  // no real file on disk), don't fabricate an arch mismatch here — existence
  // checks handle genuinely missing files.
  if (bytes === null) {
    return { ok: true, header: { format: "unknown" } };
  }

  const header = inspectBinaryHeader(bytes);
  const name = basename(binPath) || binPath;
  const hostLabel = `${hostPlatform}/${formatArchLabel(hostArch)}`;

  if (header.format === "empty") {
    return {
      ok: false,
      code: "engine_broken",
      binaryFormat: "empty",
      binaryArch: "empty",
      hostPlatform,
      hostArch,
      reason:
        `${name} at ${binPath} is empty (0 bytes) and cannot run on ${hostLabel} — ` +
        `run \`${TRANSCRIPTION_REPAIR_COMMAND}\` to reinstall it.`,
      fixCommand: TRANSCRIPTION_REPAIR_COMMAND,
    };
  }

  if (header.format === "corrupt") {
    return {
      ok: false,
      code: "engine_broken",
      binaryFormat: "corrupt",
      binaryArch: "corrupt",
      hostPlatform,
      hostArch,
      reason:
        `${name} at ${binPath} has a corrupt executable header (${header.detail}) — ` +
        `run \`${TRANSCRIPTION_REPAIR_COMMAND}\` to reinstall it.`,
      fixCommand: TRANSCRIPTION_REPAIR_COMMAND,
    };
  }

  if (header.format === "elf") {
    const binArchLabel = formatArchLabel(header.arch);
    const platformOk = hostPlatform !== "darwin" && hostPlatform !== "win32";
    // Only a mismatch we can name for sure is refused. A machine type this
    // table doesn't know (ppc64le, s390x, loong64, …) or a host arch outside
    // the main pair is left to the boot probe, which runs the binary for real.
    const archKnown = KNOWN_ELF_ARCHES.has(header.arch) && KNOWN_ELF_ARCHES.has(hostArch);
    const archOk = !archKnown || elfArchRunsOn(header.arch, hostArch);
    if (!platformOk || !archOk) {
      return {
        ok: false,
        code: "engine_broken",
        binaryFormat: "elf",
        binaryArch: `linux/${binArchLabel}`,
        hostPlatform,
        hostArch,
        reason:
          `${name} at ${binPath} is built for linux/${binArchLabel} (ELF), which does not match ` +
          `this ${hostLabel} host — run \`${TRANSCRIPTION_REPAIR_COMMAND}\` to install the matching binary.`,
        fixCommand: TRANSCRIPTION_REPAIR_COMMAND,
      };
    }
    return { ok: true, header };
  }

  if (header.format === "macho") {
    const binArchesLabel = header.arches.map(formatArchLabel).join("+");
    const platformOk = hostPlatform === "darwin";
    // Apple Silicon runs both arm64 and x86_64 Mach-O (Rosetta 2), and Bun
    // itself may be x64 under Rosetta, so `process.arch` can't settle it. On a
    // Mac, any arm64 or x86_64 slice is left to the boot probe; only a binary
    // with neither (ppc, i386, an ELF) is refused here.
    const archOk = header.arches.some((a) => a === "arm64" || a === "x64");
    if (!platformOk || !archOk) {
      return {
        ok: false,
        code: "engine_broken",
        binaryFormat: "macho",
        binaryArch: `darwin/${binArchesLabel}`,
        hostPlatform,
        hostArch,
        reason:
          `${name} at ${binPath} is built for darwin/${binArchesLabel} (Mach-O), which does not match ` +
          `this ${hostLabel} host — run \`${TRANSCRIPTION_REPAIR_COMMAND}\` to install the matching binary.`,
        fixCommand: TRANSCRIPTION_REPAIR_COMMAND,
      };
    }
    return { ok: true, header };
  }

  return { ok: true, header };
}

/**
 * What the engine on disk is right now: path, size and mtime of the binary and
 * the model. Recorded when the engine is found broken, so a later status read
 * can tell "still broken" from "repaired on disk, restart to load it".
 */
export function engineFingerprint(binPath: string | undefined, modelPath: string | undefined): string {
  const one = (p: string | undefined): string => {
    if (!p) return "-";
    try {
      const st = statSync(p);
      return `${p}:${st.size}:${st.mtimeMs}`;
    } catch {
      return `${p}:absent`;
    }
  };
  return `${one(binPath)}|${one(modelPath)}`;
}

// ---------------------------------------------------------------------------
// Which CLI failures mean the engine itself can't run (shared by the provider
// and the installer's verify).
// ---------------------------------------------------------------------------

/** Stderr/exit indicators of a permanent binary/environment failure (not a transient blip). */
export const PERMANENT_ENGINE_FAILURE_RE =
  /exec format error|cannot execute binary file|error while loading shared libraries|library not loaded|symbol not found|bad cpu type/i;

/**
 * `defaultSpawnRunner` returns 127 whenever `Bun.spawn` throws. Some of those
 * throws are the box being busy (out of file descriptors, processes or memory),
 * not a broken engine; they must never latch `engine_broken` for the process.
 */
export const TRANSIENT_SPAWN_FAILURE_RE = /EMFILE|ENFILE|EAGAIN|ENOMEM|EBUSY|ETXTBSY/;

/**
 * Crash signals (128 + n) that mean the engine itself can't run here: SIGILL
 * (built for CPU features this box lacks), SIGABRT (a ggml assert on a bad
 * model), SIGBUS, SIGSEGV. A kill from outside (SIGTERM on shutdown, SIGKILL
 * from the OOM killer) is not in this list: it says nothing about the engine.
 */
export const ENGINE_CRASH_EXIT_CODES = new Set([132, 134, 135, 139]);

/**
 * True when a CLI exit means the binary itself can't run here (not a blip, not
 * slowness): it can't execute, or a library or symbol is missing. Crash signals
 * other than SIGILL are NOT counted here: on real audio one odd file can crash the engine, which
 * must fail that file, not the engine. The boot probe (a fixed second of
 * silence) checks `ENGINE_CRASH_EXIT_CODES` itself.
 */
export function isPermanentEngineFailure(exitCode: number, stderr: string): boolean {
  if (PERMANENT_ENGINE_FAILURE_RE.test(stderr)) return true;
  // SIGILL: built for CPU features this box lacks. No input audio causes it.
  if (exitCode === 132) return true;
  if (exitCode === 126) return true;
  if (exitCode === 127) return !TRANSIENT_SPAWN_FAILURE_RE.test(stderr);
  return false;
}
