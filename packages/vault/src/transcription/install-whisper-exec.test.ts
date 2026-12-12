/**
 * The install executor.
 *
 * Driven through the spawn/download seams so no package manager runs and
 * nothing is fetched. The behaviours worth pinning are the ones that decide
 * whether an operator ends up with a working install or a convincing-looking
 * broken one: refusing when brew is absent instead of emitting exit 127,
 * never trusting a partial download, and failing the whole install when
 * verification can't transcribe.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { planWhisperInstall } from "./install-whisper-cpp.ts";
import {
  ensureBinaries,
  ensureModel,
  silentWav16kMono,
  verifyOrReplaceBinary,
  verifyTranscription,
} from "./install-whisper-exec.ts";
import type { SpawnRunner } from "./providers/transcribe-cpp.ts";

const GB = 1024 * 1024 * 1024;
const env = { PARACHUTE_HOME: "/ph" } as NodeJS.ProcessEnv;

const macPlan = () =>
  planWhisperInstall(undefined, { platform: "darwin", arch: "arm64", totalRamBytes: 16 * GB, env });
const tmpHomes: string[] = [];
/** A Linux plan rooted in a real temp dir — the executor genuinely mkdirs. */
const linuxPlan = () => {
  const home = mkdtempSync(join(tmpdir(), "wcpp-install-"));
  tmpHomes.push(home);
  return planWhisperInstall(undefined, {
    platform: "linux",
    arch: "x64",
    totalRamBytes: 8 * GB,
    env: { PARACHUTE_HOME: home } as NodeJS.ProcessEnv,
  });
};

afterEach(() => {
  for (const h of tmpHomes.splice(0)) rmSync(h, { recursive: true, force: true });
});

/** A spawn that answers per-command from a lookup. */
function spawnFor(map: Record<string, { exitCode?: number; stdout?: string; stderr?: string }>): SpawnRunner {
  return async (cmd) => {
    const key = Object.keys(map).find((k) => cmd.join(" ").includes(k));
    const r = key ? map[key]! : {};
    return { exitCode: r.exitCode ?? 0, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  };
}

describe("ensureBinaries — macOS", () => {
  test("no Homebrew → honest refusal, and brew install is never attempted", async () => {
    // The alternative is an opaque exit 127 the operator has to decode.
    let attempted = false;
    const spawn: SpawnRunner = async (cmd) => {
      if (cmd[1] === "install") attempted = true;
      return { exitCode: cmd[1] === "--version" ? 1 : 0, stdout: "", stderr: "" };
    };
    const r = await ensureBinaries(macPlan(), { spawn });
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/Homebrew isn't installed/);
    expect(r.message).toMatch(/brew\.sh/);
    // And it explains WHY there's no alternative, so this doesn't read as laziness.
    expect(r.message).toMatch(/no macOS CLI tarball|xcframework/);
    expect(attempted).toBe(false);
  });

  test("brew present → installs the formula", async () => {
    const r = await ensureBinaries(macPlan(), { spawn: spawnFor({}) });
    expect(r.ok).toBe(true);
    expect(r.message).toMatch(/whisper-cli \+ parakeet-cli/);
  });

  test("a failing brew install surfaces brew's own stderr", async () => {
    const r = await ensureBinaries(macPlan(), {
      spawn: spawnFor({ "brew install": { exitCode: 1, stderr: "No available formula" } }),
    });
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/No available formula/);
  });
});

describe("ensureBinaries — Linux", () => {
  test("downloads + extracts, then confirms the binary really landed", async () => {
    const seen: string[] = [];
    // Model the real sequence: the binary is ABSENT before extraction and
    // present after. A flat `true` would short-circuit at the already-present
    // check and never download at all.
    let extracted = false;
    const r = await ensureBinaries(linuxPlan(), {
      spawn: async (cmd) => {
        if (cmd[0] === "tar") extracted = true;
        return { exitCode: 0, stdout: "", stderr: "" };
      },
      download: async (url) => {
        seen.push(url);
      },
      existsImpl: (p) => extracted && p.endsWith("parakeet-cli"),
    });
    expect(r.ok).toBe(true);
    expect(seen[0]).toContain("whisper-bin-ubuntu-x64.tar.gz");
  });

  test("extraction that doesn't produce the binary is a FAILURE, not a shrug", async () => {
    // Otherwise the install reports success and the first transcription is
    // the thing that discovers the truth.
    const r = await ensureBinaries(linuxPlan(), {
      spawn: spawnFor({}),
      download: async () => {},
      existsImpl: () => false,
    });
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/isn't in/);
  });

  test("a tar failure surfaces tar's stderr", async () => {
    const r = await ensureBinaries(linuxPlan(), {
      spawn: spawnFor({ tar: { exitCode: 2, stderr: "unexpected EOF" } }),
      download: async () => {},
      existsImpl: () => false,
    });
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/unexpected EOF/);
  });
});

describe("ensureBinaries — short circuits", () => {
  test("already-present skips every package manager", async () => {
    let spawned = false;
    const plan = planWhisperInstall(undefined, {
      platform: "darwin",
      arch: "arm64",
      totalRamBytes: 16 * GB,
      env,
      resolveExisting: () => "/opt/homebrew/bin/parakeet-cli",
    });
    const r = await ensureBinaries(plan, {
      spawn: async () => {
        spawned = true;
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });
    expect(r.ok).toBe(true);
    expect(spawned).toBe(false);
  });

  test("an unsupported host fails with the planner's reason", async () => {
    const plan = planWhisperInstall(undefined, {
      platform: "freebsd",
      arch: "x64",
      totalRamBytes: 8 * GB,
      env,
    });
    const r = await ensureBinaries(plan, { spawn: spawnFor({}) });
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/WHISPER_CPP_BIN_DIR/);
  });
});

describe("ensureModel", () => {
  test("an existing model isn't re-downloaded", async () => {
    let downloads = 0;
    const r = await ensureModel(linuxPlan(), {
      existsImpl: () => true,
      download: async () => {
        downloads += 1;
      },
    });
    expect(r.ok).toBe(true);
    expect(downloads).toBe(0);
  });

  test("downloads to a .part first — a truncated file must never look complete", async () => {
    // A half-file at the real path would pass the readiness probe and then
    // fail mysteriously at the first transcription.
    const targets: string[] = [];
    await ensureModel(linuxPlan(), {
      existsImpl: () => false,
      download: async (_url, dest) => {
        targets.push(dest);
        // Materialise it so the rename can succeed.
        await Bun.write(dest, "x");
      },
    }).catch(() => {});
    expect(targets[0]).toMatch(/\.part$/);
  });
});

describe("verifyTranscription", () => {
  test("a clean exit means verified", async () => {
    const r = await verifyTranscription(linuxPlan(), "/bin/parakeet-cli", { spawn: spawnFor({}) });
    expect(r.ok).toBe(true);
  });

  test("a non-zero exit FAILS the install and names the likely cause", async () => {
    const r = await verifyTranscription(linuxPlan(), "/bin/parakeet-cli", {
      spawn: spawnFor({ "parakeet-cli": { exitCode: 1, stderr: "failed to load model" } }),
    });
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/truncated download or a model\/binary mismatch/);
    expect(r.message).toMatch(/failed to load model/);
  });

  test("engine picks the flags — whisper needs -nt, parakeet has no such flag", async () => {
    let seen: string[] = [];
    const capture: SpawnRunner = async (cmd) => {
      seen = cmd;
      return { exitCode: 0, stdout: "", stderr: "" };
    };
    await verifyTranscription(
      planWhisperInstall("whisper-base.en", { platform: "linux", arch: "x64", totalRamBytes: 8 * GB, env }),
      "/bin/whisper-cli",
      { spawn: capture },
    );
    expect(seen).toContain("-nt");

    await verifyTranscription(linuxPlan(), "/bin/parakeet-cli", { spawn: capture });
    expect(seen).not.toContain("-nt");
  });
});

describe("silentWav16kMono", () => {
  test("is a valid RIFF/WAVE header at 16 kHz mono 16-bit", () => {
    // Hand-built so verification doesn't depend on ffmpeg — the very tool
    // whose absence we're trying to report clearly elsewhere.
    const wav = silentWav16kMono(1);
    const dv = new DataView(wav.buffer);
    expect(String.fromCharCode(...wav.slice(0, 4))).toBe("RIFF");
    expect(String.fromCharCode(...wav.slice(8, 12))).toBe("WAVE");
    expect(dv.getUint16(22, true)).toBe(1); // mono
    expect(dv.getUint32(24, true)).toBe(16000); // sample rate
    expect(dv.getUint16(34, true)).toBe(16); // bits
    expect(wav.length).toBe(44 + 16000 * 2);
  });

  test("a zero/negative duration still yields a structurally valid file", () => {
    expect(silentWav16kMono(0).length).toBeGreaterThan(44);
  });
});

function elfHeader(eMachine: number): Uint8Array {
  const buf = new ArrayBuffer(64);
  const b = new Uint8Array(buf);
  const v = new DataView(buf);
  b[0] = 0x7f; b[1] = 0x45; b[2] = 0x4c; b[3] = 0x46;
  b[4] = 2; b[5] = 1; b[6] = 1;
  v.setUint16(18, eMachine, true);
  return b;
}

describe("T-701 C1: installer replaces wrong-arch / broken binaries & verifies models", () => {
  test("Linux ensureBinaries replaces an existing x86-64 binary on arm64 instead of saying 'already present'", async () => {
    const home = mkdtempSync(join(tmpdir(), "wcpp-replace-"));
    tmpHomes.push(home);
    const binDir = join(home, "transcription", "bin");
    mkdirSync(binDir, { recursive: true });
    const marker = join(binDir, "parakeet-cli");
    // Drop a wrong-arch x86-64 ELF binary on disk before install runs.
    writeFileSync(marker, elfHeader(62));

    const plan = planWhisperInstall(undefined, {
      platform: "linux",
      arch: "arm64",
      totalRamBytes: 8 * GB,
      env: { PARACHUTE_HOME: home } as NodeJS.ProcessEnv,
      resolveExisting: () => marker,
    });
    expect(plan.binary.kind).toBe("tarball");

    const downloaded: string[] = [];
    const r = await ensureBinaries(plan, {
      download: async (url) => {
        downloaded.push(url);
      },
      spawn: async (cmd) => {
        if (cmd[0] === "tar") {
          // Simulate tar extracting the correct ARM64 ELF binary into its -C dir.
          writeFileSync(join(cmd[4]!, "parakeet-cli"), elfHeader(183));
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });
    expect(r.ok).toBe(true);
    expect(r.message).toContain("Replaced");
    expect(downloaded[0]).toContain("whisper-bin-ubuntu-arm64.tar.gz");
    // On-disk binary is now ARM64, not the stale x86-64 file.
    expect(new DataView(readFileSync(marker).buffer).getUint16(18, true)).toBe(183);
  });

  test("ensureBinaries fails if the extracted tarball STILL contains a wrong-arch binary", async () => {
    const home = mkdtempSync(join(tmpdir(), "wcpp-bad-tar-"));
    tmpHomes.push(home);
    const plan = planWhisperInstall(undefined, {
      platform: "linux",
      arch: "arm64",
      totalRamBytes: 8 * GB,
      env: { PARACHUTE_HOME: home } as NodeJS.ProcessEnv,
    });
    const marker = join(plan.binDir, "parakeet-cli");
    const r = await ensureBinaries(plan, {
      download: async () => {},
      spawn: async (cmd) => {
        if (cmd[0] === "tar") writeFileSync(join(cmd[4]!, "parakeet-cli"), elfHeader(62)); // wrong arch!
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });
    expect(r.ok).toBe(false);
    expect(r.message).toContain("failed architecture check");
    expect(existsSync(marker)).toBe(false);
  });

  test("verifyOrReplaceBinary replaces an already-present binary that fails verification and re-verifies", async () => {
    const home = mkdtempSync(join(tmpdir(), "wcpp-reverify-"));
    tmpHomes.push(home);
    const binDir = join(home, "transcription", "bin");
    mkdirSync(binDir, { recursive: true });
    const marker = join(binDir, "parakeet-cli");
    writeFileSync(marker, elfHeader(183)); // right arch, but broken runtime (e.g. missing .so)

    const plan = planWhisperInstall(undefined, {
      platform: "linux",
      arch: "arm64",
      totalRamBytes: 8 * GB,
      env: { PARACHUTE_HOME: home } as NodeJS.ProcessEnv,
      resolveExisting: () => marker,
    });
    expect(plan.binary.kind).toBe("already-present");

    let verifyCalls = 0;
    let tarCalls = 0;
    const res = await verifyOrReplaceBinary(plan, marker, {
      env: { PARACHUTE_HOME: home } as NodeJS.ProcessEnv,
      resolveBinary: () => marker,
      download: async () => {},
      spawn: async (cmd) => {
        if (cmd[0] === "tar") {
          tarCalls++;
          writeFileSync(join(cmd[4]!, "parakeet-cli"), elfHeader(183));
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (cmd[0] === marker) {
          verifyCalls++;
          // First verification fails (missing libggml.so); after reinstall it passes!
          return verifyCalls === 1
            ? { exitCode: 127, stdout: "", stderr: "libggml.so: cannot open shared object file" }
            : { exitCode: 0, stdout: "", stderr: "" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });
    expect(res.ok).toBe(true);
    expect(res.replaced).toBe(true);
    expect(tarCalls).toBe(1);
    expect(verifyCalls).toBe(2);
  });

  test("a brew reinstall in place is re-verified, not reported as shadowed", async () => {
    const binPath = "/opt/homebrew/bin/parakeet-cli";
    const plan = planWhisperInstall(undefined, {
      platform: "darwin",
      arch: "arm64",
      totalRamBytes: 16 * GB,
      env,
      resolveExisting: () => binPath,
      checkBinaryArch: () => ({ ok: true, header: { format: "unknown" } }),
    });
    expect(plan.binary.kind).toBe("already-present");
    let verifies = 0;
    const res = await verifyOrReplaceBinary(plan, binPath, {
      env,
      resolveBinary: () => binPath,
      spawn: async (cmd) => {
        if (cmd[0] === binPath) {
          verifies++;
          return verifies === 1
            ? { exitCode: 1, stdout: "", stderr: "dyld: Library not loaded: libwhisper.1.dylib" }
            : { exitCode: 0, stdout: "", stderr: "" };
        }
        return { exitCode: 0, stdout: "", stderr: "" }; // brew --version, brew reinstall
      },
    });
    expect(res.ok).toBe(true);
    expect(res.replaced).toBe(true);
    expect(verifies).toBe(2);
  });

  test("a verify that times out or trips on the model never reinstalls a working binary; a failed download keeps it", async () => {
    const home = mkdtempSync(join(tmpdir(), "wcpp-keep-"));
    tmpHomes.push(home);
    const binDir = join(home, "transcription", "bin");
    mkdirSync(binDir, { recursive: true });
    const marker = join(binDir, "parakeet-cli");
    writeFileSync(marker, elfHeader(183));
    const plan = planWhisperInstall(undefined, {
      platform: "linux",
      arch: "arm64",
      totalRamBytes: 8 * GB,
      env: { PARACHUTE_HOME: home } as NodeJS.ProcessEnv,
      resolveExisting: () => marker,
    });

    for (const failure of [
      { exitCode: 124, stderr: "[transcribe-cli timed out]" },
      { exitCode: 1, stderr: "error: failed to load model" },
    ]) {
      let tarCalls = 0;
      const res = await verifyOrReplaceBinary(plan, marker, {
        env: { PARACHUTE_HOME: home } as NodeJS.ProcessEnv,
        resolveBinary: () => marker,
        download: async () => {},
        spawn: async (cmd) => {
          if (cmd[0] === "tar") tarCalls++;
          return cmd[0] === marker ? { exitCode: failure.exitCode, stdout: "", stderr: failure.stderr } : { exitCode: 0, stdout: "", stderr: "" };
        },
      });
      expect(res.ok).toBe(false);
      expect(res.replaced).toBe(false);
      expect(tarCalls).toBe(0);
      expect(existsSync(marker)).toBe(true);
    }

    // Forced reinstall while offline: the download fails, and the binary that was there stays.
    const tarballPlan = planWhisperInstall(undefined, {
      platform: "linux",
      arch: "arm64",
      totalRamBytes: 8 * GB,
      env: { PARACHUTE_HOME: home } as NodeJS.ProcessEnv,
      force: true,
    });
    await expect(ensureBinaries(tarballPlan, {
      forceReplace: true,
      download: async () => { throw new Error("offline"); },
      spawn: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    })).rejects.toThrow("offline");
    expect(existsSync(marker)).toBe(true);

    // The download arrives but won't extract (truncated): the old binary is put back.
    const r = await ensureBinaries(tarballPlan, {
      forceReplace: true,
      download: async (_url, dest) => { writeFileSync(dest, "truncated"); },
      spawn: async (cmd) => (cmd[0] === "tar"
        ? { exitCode: 2, stdout: "", stderr: "gzip: unexpected end of file" }
        : { exitCode: 0, stdout: "", stderr: "" }),
    });
    expect(r.ok).toBe(false);
    expect(existsSync(marker)).toBe(true);
    expect(readdirSync(binDir).filter((n) => n.startsWith("."))).toEqual([]);

    // A half-written extract overwrote nothing: the old binary and its library stay byte-identical.
    writeFileSync(join(binDir, "libwhisper.so"), "old-lib");
    const before = readFileSync(marker);
    const half = await ensureBinaries(tarballPlan, {
      forceReplace: true,
      download: async (_url, dest) => { writeFileSync(dest, "tarball"); },
      spawn: async (cmd) => {
        if (cmd[0] !== "tar") return { exitCode: 0, stdout: "", stderr: "" };
        writeFileSync(join(cmd[4]!, "libwhisper.so"), "half-new-lib");
        return { exitCode: 2, stdout: "", stderr: "tar: Unexpected EOF in archive" };
      },
    });
    expect(half.ok).toBe(false);
    expect(readFileSync(join(binDir, "libwhisper.so"), "utf8")).toBe("old-lib");
    expect(readFileSync(marker)).toEqual(before);
  });

  test("ensureModel rejects 0-byte existing model, rejects 0-byte download, and verifies sha256", async () => {
    const plan = linuxPlan();
    mkdirSync(plan.modelPath.slice(0, plan.modelPath.lastIndexOf("/")), { recursive: true });
    // Empty existing model must be replaced, not trusted!
    writeFileSync(plan.modelPath, new Uint8Array(0));
    const goodBytes = new TextEncoder().encode("valid-ggml-model-bytes");
    const goodSha = new Bun.CryptoHasher("sha256").update(goodBytes).digest("hex");

    // 1. Empty downloaded .part is rejected and cleaned up (never renamed to final path).
    const emptyRes = await ensureModel(plan, {
      download: async (_url, dest) => {
        writeFileSync(dest, new Uint8Array(0));
      },
    });
    expect(emptyRes.ok).toBe(false);
    expect(emptyRes.message).toContain("empty");
    expect(existsSync(`${plan.modelPath}.part`)).toBe(false);

    // 2. Checksum mismatch is rejected and .part removed.
    const badShaRes = await ensureModel(plan, {
      fetchDigest: async () => ({ sha256: goodSha, source: "test" }),
      download: async (_url, dest) => {
        writeFileSync(dest, new TextEncoder().encode("corrupted-bytes"));
      },
    });
    expect(badShaRes.ok).toBe(false);
    expect(badShaRes.message).toContain("failed checksum");
    expect(existsSync(`${plan.modelPath}.part`)).toBe(false);
    // The old file is only ever replaced by a verified one: a failed download
    // leaves it where it was, never a box with no model at all.
    expect(existsSync(plan.modelPath)).toBe(true);

    // 3. Valid download passes sha256 and atomically renames .part → modelPath.
    const okRes = await ensureModel(plan, {
      fetchDigest: async () => ({ sha256: goodSha, source: "test" }),
      download: async (_url, dest) => {
        writeFileSync(dest, goodBytes);
      },
    });
    expect(okRes.ok).toBe(true);
    expect(existsSync(`${plan.modelPath}.part`)).toBe(false);
    expect(readFileSync(plan.modelPath, "utf8")).toBe("valid-ggml-model-bytes");
  });
});
