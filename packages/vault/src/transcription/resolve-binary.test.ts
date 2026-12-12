/**
 * Binary resolution across the routes whisper.cpp actually arrives by.
 *
 * The case worth the most care is Homebrew: a launchd-supervised vault does
 * NOT inherit a login shell's PATH, so on macOS `whisper-cli` is routinely
 * installed and simultaneously invisible to the running daemon. Probing brew's
 * prefixes explicitly is what stops "I installed it and it still says not
 * configured" — the worst failure available here, because the operator did the
 * work and got told no.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  binaryNameFor,
  candidateBinDirs,
  checkBinaryArch,
  inspectBinaryHeader,
  managedBinDir,
  managedModelDir,
  resolveCliBinary,
  resolveFfmpeg,
  TRANSCRIPTION_REPAIR_COMMAND,
} from "./resolve-binary.ts";

/** An existsImpl that only knows about an explicit allow-list. */
function only(...present: string[]) {
  const set = new Set(present);
  return (p: string) => set.has(p);
}

describe("binaryNameFor", () => {
  test("maps engine → CLI name", () => {
    expect(binaryNameFor("whisper")).toBe("whisper-cli");
    expect(binaryNameFor("parakeet")).toBe("parakeet-cli");
  });
});

describe("candidateBinDirs — the ladder", () => {
  const env = { PARACHUTE_HOME: "/ph", PATH: "/usr/bin:/bin" } as NodeJS.ProcessEnv;

  test("managed dir precedes brew, which precedes PATH", () => {
    const dirs = candidateBinDirs({ env });
    expect(dirs.indexOf("/ph/transcription/bin")).toBeLessThan(dirs.indexOf("/opt/homebrew/bin"));
    expect(dirs.indexOf("/opt/homebrew/bin")).toBeLessThan(dirs.indexOf("/usr/bin"));
  });

  test("an explicit override leads everything", () => {
    const dirs = candidateBinDirs({ env: { ...env, WHISPER_CPP_BIN_DIR: "/custom" } });
    expect(dirs[0]).toBe("/custom");
  });

  test("brew prefixes are probed even when absent from PATH — the launchd case", () => {
    // A launchd-supervised daemon gets a minimal PATH with no /opt/homebrew.
    const dirs = candidateBinDirs({ env: { PATH: "/usr/bin:/bin" } as NodeJS.ProcessEnv });
    expect(dirs).toContain("/opt/homebrew/bin");
    expect(dirs).toContain("/usr/local/bin");
  });

  test("no duplicates, order preserved", () => {
    const dirs = candidateBinDirs({
      env: { PATH: "/usr/bin:/opt/homebrew/bin:/usr/bin" } as NodeJS.ProcessEnv,
    });
    expect(dirs.length).toBe(new Set(dirs).size);
  });

  test("an empty PATH doesn't produce empty-string dirs", () => {
    const dirs = candidateBinDirs({ env: { PATH: "" } as NodeJS.ProcessEnv });
    expect(dirs).not.toContain("");
  });
});

describe("resolveCliBinary", () => {
  const env = { PARACHUTE_HOME: "/ph", PATH: "/usr/bin" } as NodeJS.ProcessEnv;

  test("finds a brew-installed binary a bare PATH lookup would miss", () => {
    const got = resolveCliBinary("parakeet", {
      env,
      existsImpl: only("/opt/homebrew/bin/parakeet-cli"),
    });
    expect(got).toBe("/opt/homebrew/bin/parakeet-cli");
  });

  test("our managed install wins over a brew one", () => {
    const got = resolveCliBinary("whisper", {
      env,
      existsImpl: only("/ph/transcription/bin/whisper-cli", "/opt/homebrew/bin/whisper-cli"),
    });
    expect(got).toBe("/ph/transcription/bin/whisper-cli");
  });

  test("the override beats everything", () => {
    const got = resolveCliBinary("whisper", {
      env: { ...env, WHISPER_CPP_BIN_DIR: "/custom" },
      existsImpl: only("/custom/whisper-cli", "/ph/transcription/bin/whisper-cli"),
    });
    expect(got).toBe("/custom/whisper-cli");
  });

  test("returns an ABSOLUTE path, never a bare name", () => {
    const got = resolveCliBinary("parakeet", { env, existsImpl: only("/usr/bin/parakeet-cli") });
    // A bare name would be re-resolved against the spawn's PATH, which may
    // differ from the one we probed.
    expect(got?.startsWith("/")).toBe(true);
  });

  test("undefined when genuinely absent", () => {
    expect(resolveCliBinary("whisper", { env, existsImpl: () => false })).toBeUndefined();
  });

  test("engine selects the binary — a whisper install doesn't satisfy parakeet", () => {
    const deps = { env, existsImpl: only("/usr/bin/whisper-cli") };
    expect(resolveCliBinary("whisper", deps)).toBe("/usr/bin/whisper-cli");
    expect(resolveCliBinary("parakeet", deps)).toBeUndefined();
  });
});

describe("resolveFfmpeg", () => {
  test("uses the same ladder, so a brew ffmpeg is found under launchd too", () => {
    const got = resolveFfmpeg({
      env: { PATH: "/usr/bin" } as NodeJS.ProcessEnv,
      existsImpl: only("/opt/homebrew/bin/ffmpeg"),
    });
    expect(got).toBe("/opt/homebrew/bin/ffmpeg");
  });
});

describe("managed paths honour PARACHUTE_HOME", () => {
  test("bin + model dirs sit under the ecosystem root", () => {
    const env = { PARACHUTE_HOME: "/custom/root" } as NodeJS.ProcessEnv;
    expect(managedBinDir(env)).toBe(join("/custom/root", "transcription", "bin"));
    expect(managedModelDir(env)).toBe(join("/custom/root", "transcription", "models"));
  });
});

// ---------------------------------------------------------------------------
// Synthetic binary header builders for ELF & Mach-O architecture checks
// ---------------------------------------------------------------------------

/** Build a synthetic 64-byte ELF header with the given e_machine + endianness. */
function makeElfHeader(eMachine: number, littleEndian = true): Uint8Array {
  const buf = new ArrayBuffer(64);
  const bytes = new Uint8Array(buf);
  const view = new DataView(buf);
  bytes[0] = 0x7f;
  bytes[1] = 0x45; // 'E'
  bytes[2] = 0x4c; // 'L'
  bytes[3] = 0x46; // 'F'
  bytes[4] = 2; // ELFCLASS64
  bytes[5] = littleEndian ? 1 : 2; // ELFDATA2LSB / ELFDATA2MSB
  bytes[6] = 1; // EV_CURRENT
  view.setUint16(16, 2, littleEndian); // ET_EXEC
  view.setUint16(18, eMachine, littleEndian);
  return bytes;
}

/** Build a synthetic thin Mach-O 64-bit header (`MH_CIGAM_64` LE or `MH_MAGIC_64` BE). */
function makeMachO64Header(cpuType: number, littleEndian = true): Uint8Array {
  const buf = new ArrayBuffer(32);
  const view = new DataView(buf);
  view.setUint32(0, littleEndian ? 0xcffaedfe : 0xfeedfacf, false);
  view.setUint32(4, cpuType, littleEndian);
  return new Uint8Array(buf);
}

/** Build a synthetic universal/fat Mach-O header with the given slice cputypes. */
function makeFatMachOHeader(
  cpuTypes: number[],
  opts: { littleEndian?: boolean; fat64?: boolean } = {},
): Uint8Array {
  const le = opts.littleEndian ?? false;
  const fat64 = opts.fat64 ?? false;
  const entrySize = fat64 ? 32 : 20;
  const buf = new ArrayBuffer(8 + cpuTypes.length * entrySize);
  const view = new DataView(buf);
  const magic = fat64
    ? (le ? 0xbfbafeca : 0xcafebabf)
    : (le ? 0xbebafeca : 0xcafebabe);
  view.setUint32(0, magic, false);
  view.setUint32(4, cpuTypes.length, le);
  cpuTypes.forEach((cpu, i) => {
    view.setUint32(8 + i * entrySize, cpu, le);
  });
  return new Uint8Array(buf);
}

const EM_X86_64 = 62;
const EM_AARCH64 = 183;
const CPU_TYPE_X86_64 = 0x01000007;
const CPU_TYPE_ARM64 = 0x0100000c;

describe("inspectBinaryHeader + checkBinaryArch — ELF & Mach-O (T-701 C1)", () => {
  const tmpDirs: string[] = [];
  afterEach(() => {
    for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  test("Spark regression: ELF x86-64 parakeet-cli on linux/arm64 → engine_broken with repair hint", () => {
    const res = checkBinaryArch("/home/user/.parachute/transcription/bin/parakeet-cli", {
      platform: "linux",
      arch: "arm64",
      readHeaderImpl: () => makeElfHeader(EM_X86_64),
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe("engine_broken");
      expect(res.binaryArch).toBe("linux/x86-64");
      expect(res.hostPlatform).toBe("linux");
      expect(res.hostArch).toBe("arm64");
      expect(res.reason).toContain("parakeet-cli");
      expect(res.reason).toContain("x86-64");
      expect(res.reason).toContain("linux/arm64");
      expect(res.reason).toContain(TRANSCRIPTION_REPAIR_COMMAND);
      expect(res.fixCommand).toBe(TRANSCRIPTION_REPAIR_COMMAND);
    }
  });

  test("ELF arm64 on linux/arm64 passes; ELF arm64 on linux/x64 fails", () => {
    const ok = checkBinaryArch("/bin/parakeet-cli", {
      platform: "linux",
      arch: "arm64",
      readHeaderImpl: () => makeElfHeader(EM_AARCH64),
    });
    expect(ok.ok).toBe(true);

    const bad = checkBinaryArch("/bin/parakeet-cli", {
      platform: "linux",
      arch: "x64",
      readHeaderImpl: () => makeElfHeader(EM_AARCH64),
    });
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.code).toBe("engine_broken");
      expect(bad.reason).toContain("arm64");
      expect(bad.reason).toContain("linux/x86-64");
    }
  });

  test("ELF x86-64 on linux/x64 passes (both LE and BE header parsing)", () => {
    expect(
      checkBinaryArch("/bin/whisper-cli", {
        platform: "linux",
        arch: "x64",
        readHeaderImpl: () => makeElfHeader(EM_X86_64, true),
      }).ok,
    ).toBe(true);
    expect(inspectBinaryHeader(makeElfHeader(EM_AARCH64, false))).toEqual({
      format: "elf",
      arch: "arm64",
      eMachine: EM_AARCH64,
    });
  });

  test("an ELF machine or host this table can't judge is left to the boot probe", () => {
    // ppc64le (EM_PPC64 = 21) built from source on a ppc64 host.
    expect(
      checkBinaryArch("/opt/stt/whisper-cli", {
        platform: "linux",
        arch: "ppc64",
        readHeaderImpl: () => makeElfHeader(21),
      }).ok,
    ).toBe(true);
    // A known ELF on an unknown host arch, and a 32-bit build on its 64-bit parent.
    expect(
      checkBinaryArch("/opt/stt/whisper-cli", {
        platform: "linux",
        arch: "s390x",
        readHeaderImpl: () => makeElfHeader(EM_X86_64),
      }).ok,
    ).toBe(true);
    expect(
      checkBinaryArch("/opt/stt/whisper-cli", {
        platform: "linux",
        arch: "x64",
        readHeaderImpl: () => makeElfHeader(3),
      }).ok,
    ).toBe(true);
  });

  test("ELF binary on darwin/arm64 is rejected as platform mismatch", () => {
    const res = checkBinaryArch("/bin/parakeet-cli", {
      platform: "darwin",
      arch: "arm64",
      readHeaderImpl: () => makeElfHeader(EM_AARCH64),
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe("engine_broken");
      expect(res.reason).toContain("ELF");
      expect(res.reason).toContain("darwin/arm64");
    }
  });

  test("Mach-O 64-bit thin headers (MH_CIGAM_64 & MH_MAGIC_64): arm64 vs x86_64", () => {
    expect(
      checkBinaryArch("/opt/homebrew/bin/whisper-cli", {
        platform: "darwin",
        arch: "arm64",
        readHeaderImpl: () => makeMachO64Header(CPU_TYPE_ARM64, true),
      }).ok,
    ).toBe(true);

    // Big-endian MH_MAGIC_64 variant
    expect(
      checkBinaryArch("/opt/homebrew/bin/whisper-cli", {
        platform: "darwin",
        arch: "x64",
        readHeaderImpl: () => makeMachO64Header(CPU_TYPE_X86_64, false),
      }).ok,
    ).toBe(true);

    // x86_64 on Apple Silicon runs under Rosetta 2 (Intel Homebrew in
    // /usr/local), and arm64 on an x64 Bun means Bun itself is under Rosetta:
    // both are left to the boot probe, never refused from the header.
    expect(
      checkBinaryArch("/usr/local/bin/whisper-cli", {
        platform: "darwin",
        arch: "arm64",
        readHeaderImpl: () => makeMachO64Header(CPU_TYPE_X86_64, true),
      }).ok,
    ).toBe(true);
    expect(
      checkBinaryArch("/opt/homebrew/bin/whisper-cli", {
        platform: "darwin",
        arch: "x64",
        readHeaderImpl: () => makeMachO64Header(CPU_TYPE_ARM64, true),
      }).ok,
    ).toBe(true);

    // A Mach-O that no Mac today runs (ppc64), and a Mach-O on Linux.
    const mismatch = checkBinaryArch("/usr/local/bin/whisper-cli", {
      platform: "darwin",
      arch: "arm64",
      readHeaderImpl: () => makeMachO64Header(0x01000012, true),
    });
    expect(mismatch.ok).toBe(false);
    if (!mismatch.ok) {
      expect(mismatch.code).toBe("engine_broken");
      expect(mismatch.reason).toContain("Mach-O");
      expect(mismatch.reason).toContain("ppc64");
      expect(mismatch.reason).toContain("darwin/arm64");
      expect(mismatch.fixCommand).toBe(TRANSCRIPTION_REPAIR_COMMAND);
    }
    const onLinux = checkBinaryArch("/usr/local/bin/whisper-cli", {
      platform: "linux",
      arch: "arm64",
      readHeaderImpl: () => makeMachO64Header(CPU_TYPE_ARM64, true),
    });
    expect(onLinux.ok).toBe(false);
    if (!onLinux.ok) {
      expect(onLinux.reason).toContain("linux/arm64");
    }
  });

  test("Mach-O universal fat binary (FAT_MAGIC, FAT_CIGAM, FAT_MAGIC_64)", () => {
    const universal = makeFatMachOHeader([CPU_TYPE_X86_64, CPU_TYPE_ARM64]);
    expect(
      checkBinaryArch("/bin/whisper-cli", {
        platform: "darwin",
        arch: "arm64",
        readHeaderImpl: () => universal,
      }).ok,
    ).toBe(true);
    expect(
      checkBinaryArch("/bin/whisper-cli", {
        platform: "darwin",
        arch: "x64",
        readHeaderImpl: () => universal,
      }).ok,
    ).toBe(true);

    // FAT_CIGAM + FAT_MAGIC_64 variants
    expect(
      checkBinaryArch("/bin/whisper-cli", {
        platform: "darwin",
        arch: "arm64",
        readHeaderImpl: () => makeFatMachOHeader([CPU_TYPE_ARM64], { littleEndian: true }),
      }).ok,
    ).toBe(true);
    expect(
      checkBinaryArch("/bin/whisper-cli", {
        platform: "darwin",
        arch: "arm64",
        readHeaderImpl: () => makeFatMachOHeader([CPU_TYPE_X86_64, CPU_TYPE_ARM64], { fat64: true }),
      }).ok,
    ).toBe(true);

    // A fat binary with neither an arm64 nor an x86_64 slice fails on a Mac.
    const ppcOnlyFat = makeFatMachOHeader([0x01000012, 18]);
    const fail = checkBinaryArch("/bin/whisper-cli", {
      platform: "darwin",
      arch: "arm64",
      readHeaderImpl: () => ppcOnlyFat,
    });
    expect(fail.ok).toBe(false);
    if (!fail.ok) expect(fail.code).toBe("engine_broken");
  });

  test("Mach-O binary on linux/arm64 is rejected as platform mismatch", () => {
    const res = checkBinaryArch("/bin/parakeet-cli", {
      platform: "linux",
      arch: "arm64",
      readHeaderImpl: () => makeMachO64Header(CPU_TYPE_ARM64, true),
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe("engine_broken");
      expect(res.reason).toContain("darwin/arm64");
      expect(res.reason).toContain("linux/arm64");
    }
  });

  test("empty file and truncated ELF/Mach-O headers report engine_broken", () => {
    const empty = checkBinaryArch("/bin/parakeet-cli", {
      platform: "linux",
      arch: "arm64",
      readHeaderImpl: () => new Uint8Array(0),
    });
    expect(empty.ok).toBe(false);
    if (!empty.ok) expect(empty.code).toBe("engine_broken");

    const truncElf = checkBinaryArch("/bin/parakeet-cli", {
      platform: "linux",
      arch: "arm64",
      readHeaderImpl: () => new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 2, 1]),
    });
    expect(truncElf.ok).toBe(false);
    if (!truncElf.ok) expect(truncElf.code).toBe("engine_broken");
  });

  test("shebang wrapper script passes header check (verified by boot probe)", () => {
    const res = checkBinaryArch("/bin/parakeet-cli", {
      platform: "linux",
      arch: "arm64",
      readHeaderImpl: () => new TextEncoder().encode("#!/bin/sh\nexec /real/bin \"$@\"\n"),
    });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.header.format).toBe("script");
  });

  test("reads a real ELF file from disk without spawning", () => {
    const dir = mkdtempSync(join(tmpdir(), "bin-arch-"));
    tmpDirs.push(dir);
    const bin = join(dir, "parakeet-cli");
    writeFileSync(bin, makeElfHeader(EM_X86_64));

    const bad = checkBinaryArch(bin, { platform: "linux", arch: "arm64" });
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.code).toBe("engine_broken");
      expect(bad.fixCommand).toBe(TRANSCRIPTION_REPAIR_COMMAND);
    }

    const good = checkBinaryArch(bin, { platform: "linux", arch: "x64" });
    expect(good.ok).toBe(true);
  });
});
