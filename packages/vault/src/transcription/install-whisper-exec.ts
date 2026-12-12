/**
 * Executing a {@link WhisperInstallPlan}.
 *
 * The planner decides; this does. Kept separate so every decision stays
 * testable without a network, and so the one genuinely irreversible-feeling
 * step — spawning a package manager — sits in a small, obvious place.
 *
 * ## The verification step is the point
 *
 * The provider this replaces was activated by an install verb that never
 * checked whether what it configured could run. That is precisely how
 * `TRANSCRIPTION_PROVIDER=transcribe-cpp` came to point at a CLI that has
 * never shipped, and why local transcription silently did nothing for anyone
 * who "installed" it.
 *
 * So {@link verifyTranscription} generates a real WAV, runs the real CLI
 * against the real model, and requires a real exit code. `TRANSCRIPTION_
 * PROVIDER` flips only after that passes. An install that cannot transcribe is
 * a failed install, and it says so at install time rather than silently at the
 * operator's first voice memo.
 */

import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  downloadTo,
  fetchUpstreamDigest,
  sha256OfFile,
  type DownloadOptions,
  type UpstreamDigest,
} from "./download.ts";
import { planWhisperInstall, type WhisperInstallPlan } from "./install-whisper-cpp.ts";
import {
  binaryNameFor,
  checkBinaryArch,
  isPermanentEngineFailure,
  isUnderBrewPrefix,
  type BinaryArchCheckResult,
  type CheckBinaryArchOpts,
} from "./resolve-binary.ts";
import { defaultSpawnRunner, type SpawnRunner } from "./providers/transcribe-cpp.ts";

export interface ExecDeps {
  spawn?: SpawnRunner;
  download?: (url: string, dest: string, opts?: DownloadOptions) => Promise<void>;
  existsImpl?: (p: string) => boolean;
  checkBinaryArch?: (binPath: string, opts?: CheckBinaryArchOpts) => BinaryArchCheckResult;
  fetchDigest?: (url: string) => Promise<UpstreamDigest | null>;
  statSize?: (p: string) => number | null;
  sha256File?: (p: string) => Promise<string>;
  forceReplace?: boolean;
  log?: (line: string) => void;
}

export interface StepResult {
  ok: boolean;
  /** What happened, for the operator. */
  message: string;
  /** Verify only: the failure points at the binary itself (can't execute, missing library). */
  binaryBroken?: boolean;
}

/**
 * Ensure the CLI binaries exist.
 *
 * `already-present` is a no-op by design — re-running install shouldn't drag a
 * package manager through a reinstall, and an operator who installed
 * whisper.cpp themselves has already solved this.
 */
export async function ensureBinaries(
  plan: WhisperInstallPlan,
  deps: ExecDeps = {},
): Promise<StepResult> {
  const spawn = deps.spawn ?? defaultSpawnRunner;
  const exists = deps.existsImpl ?? existsSync;
  const checkArch = deps.checkBinaryArch ?? checkBinaryArch;
  const log = deps.log ?? (() => {});

  switch (plan.binary.kind) {
    case "already-present": {
      const archCheck = checkArch(plan.binary.path, {
        platform: plan.platform,
        arch: plan.arch,
      });
      if (!archCheck.ok) {
        return { ok: false, message: archCheck.reason };
      }
      return { ok: true, message: `${binaryNameFor(plan.model.engine)} already installed at ${plan.binary.path}` };
    }

    case "unsupported":
      return { ok: false, message: plan.binary.reason };

    case "homebrew": {
      // Probe brew first so a box without it gets an honest refusal rather
      // than an opaque exit 127 from the install attempt.
      const probe = await spawn(["brew", "--version"], { timeoutMs: 30_000 });
      if (probe.exitCode !== 0) {
        return {
          ok: false,
          message:
            "Homebrew isn't installed, and it's the only way to get whisper.cpp's CLIs on macOS " +
            "(upstream ships no macOS CLI tarball — the macOS artifact is an xcframework for " +
            "embedding). Install Homebrew from https://brew.sh, then re-run this. Or build " +
            "whisper.cpp yourself and set WHISPER_CPP_BIN_DIR.",
        };
      }
      if (plan.replacingBinary || deps.forceReplace) {
        log(`Running: brew reinstall ${plan.binary.formula} …`);
        const reinstall = await spawn(["brew", "reinstall", plan.binary.formula], { timeoutMs: 900_000 });
        if (reinstall.exitCode === 0) {
          return { ok: true, message: `Reinstalled ${plan.binary.formula} (whisper-cli + parakeet-cli)` };
        }
        // Formula may not have been installed via brew (e.g. wrong-arch binary
        // placed manually); fall back to `brew install`.
      }
      log(`Running: brew install ${plan.binary.formula} …`);
      const res = await spawn(["brew", "install", plan.binary.formula], { timeoutMs: 900_000 });
      if (res.exitCode !== 0) {
        return { ok: false, message: `brew install ${plan.binary.formula} failed: ${tail(res.stderr)}` };
      }
      return { ok: true, message: `Installed ${plan.binary.formula} (whisper-cli + parakeet-cli)` };
    }

    case "tarball": {
      const download = deps.download ?? downloadTo;
      mkdirSync(plan.binDir, { recursive: true });
      const marker = join(plan.binDir, binaryNameFor(plan.model.engine));
      if (exists(marker) && !deps.forceReplace) {
        const existingArch = checkArch(marker, { platform: plan.platform, arch: plan.arch });
        if (existingArch.ok) {
          return { ok: true, message: `Binaries already present in ${plan.binDir}` };
        }
        log(`Replacing incompatible binary at ${marker} (${existingArch.reason}) …`);
      } else if (exists(marker) && deps.forceReplace) {
        log(`Reinstalling binaries into ${plan.binDir} …`);
      }
      const tmp = join(plan.binDir, `.${plan.binary.assetName}.part`);
      log(`Downloading ${plan.binary.assetName} …`);
      try {
        await download(plan.binary.url, tmp);
      } catch (err) {
        // The old binaries are still in place: a failed download never leaves
        // the box with less than it had.
        rmSync(tmp, { force: true });
        throw err;
      }
      // Extract into a staging dir beside binDir and check it there. Only a
      // good extract is moved into place, file by file (binaries and their
      // shared libraries alike), each rename replacing the old file at once.
      // A failed or wrong reinstall leaves binDir exactly as it was.
      const staging = join(plan.binDir, ".staging");
      rmSync(staging, { recursive: true, force: true });
      mkdirSync(staging, { recursive: true });
      try {
        // --strip-components=1: the tarball nests everything under
        // `whisper-bin-ubuntu-<arch>/`, and we want the binaries and their
        // shared objects side by side so the loader finds them.
        const res = await spawn(["tar", "xzf", tmp, "-C", staging, "--strip-components=1"], {
          timeoutMs: 300_000,
        });
        if (res.exitCode !== 0) {
          return { ok: false, message: `extracting ${plan.binary.assetName} failed: ${tail(res.stderr)}` };
        }
        const staged = join(staging, binaryNameFor(plan.model.engine));
        if (!exists(staged)) {
          return {
            ok: false,
            message: `${plan.binary.assetName} extracted but ${binaryNameFor(plan.model.engine)} isn't in it`,
          };
        }
        const postArch = checkArch(staged, { platform: plan.platform, arch: plan.arch });
        if (!postArch.ok) {
          return {
            ok: false,
            message: `extracted ${binaryNameFor(plan.model.engine)} failed architecture check: ${postArch.reason}`,
          };
        }
        // Libraries first, the engine binaries last, so a running vault never
        // starts a new binary against old libraries mid-move.
        const engines = new Set(["whisper-cli", "parakeet-cli"]);
        const names = readdirSync(staging).sort((a, b) => Number(engines.has(a)) - Number(engines.has(b)));
        try {
          for (const name of names) renameSync(join(staging, name), join(plan.binDir, name));
        } catch (err) {
          return { ok: false, message: `moving the new binaries into ${plan.binDir} failed: ${err instanceof Error ? err.message : String(err)}` };
        }
      } finally {
        rmSync(tmp, { force: true });
        rmSync(staging, { recursive: true, force: true });
      }
      await spawn(["chmod", "+x", marker], { timeoutMs: 30_000 });
      return {
        ok: true,
        message:
          plan.replacingBinary || deps.forceReplace
            ? `Replaced whisper.cpp binaries in ${plan.binDir}`
            : `Installed whisper.cpp binaries to ${plan.binDir}`,
      };
    }
  }
}

/**
 * Ensure the model file is on disk.
 *
 * Downloads to a `.part`, verifies non-empty + sha256 (catalog pin or upstream
 * HuggingFace git-LFS digest when available), and atomically renames on
 * success, so an interrupted or corrupt install never leaves a bad file that
 * looks complete to the readiness probe.
 */
export async function ensureModel(
  plan: WhisperInstallPlan,
  deps: ExecDeps = {},
): Promise<StepResult> {
  const exists = deps.existsImpl ?? existsSync;
  const download = deps.download ?? downloadTo;
  const log = deps.log ?? (() => {});
  const readSize = deps.statSize ?? ((p: string): number | null => {
    try {
      return statSync(p).size;
    } catch {
      return null;
    }
  });
  const hashFile = deps.sha256File ?? sha256OfFile;

  // Probe upstream digest automatically only when using the real downloader so
  // mocked unit tests stay completely offline.
  const fetchDigest =
    deps.fetchDigest ?? (deps.download === undefined ? fetchUpstreamDigest : undefined);
  const catalogSha = plan.model.sha256?.trim().toLowerCase() ?? null;
  const upstreamSha = !catalogSha && fetchDigest
    ? (await fetchDigest(plan.model.url))?.sha256 ?? null
    : null;
  const expectedSha = catalogSha ?? upstreamSha;

  if (exists(plan.modelPath) && !deps.forceReplace) {
    const size = readSize(plan.modelPath);
    // A bad existing model stays in place until its replacement has been
    // downloaded and verified: a failed download must never leave the box with
    // no model at all. The rename below swaps the new file in atomically.
    if (size === 0) {
      log(`Existing model at ${plan.modelPath} is empty (0 bytes) — re-downloading …`);
    } else if (expectedSha && (size !== null || deps.sha256File)) {
      const actual = await hashFile(plan.modelPath);
      if (actual === expectedSha) {
        return { ok: true, message: `Model already downloaded (${plan.model.label})` };
      }
      log(`Existing model at ${plan.modelPath} failed checksum — re-downloading …`);
    } else {
      return { ok: true, message: `Model already downloaded (${plan.model.label})` };
    }
  }

  mkdirSync(dirOf(plan.modelPath), { recursive: true });
  const part = `${plan.modelPath}.part`;
  log(`Downloading ${plan.model.label} (${plan.model.sizeMb} MB) …`);
  try {
    await download(plan.model.url, part, expectedSha ? { sha256: expectedSha } : undefined);
  } catch (err) {
    rmSync(part, { force: true });
    throw err;
  }

  const partSize = readSize(part);
  if (partSize === 0) {
    rmSync(part, { force: true });
    return {
      ok: false,
      message: `Downloaded model ${plan.model.filename} is empty (0 bytes)`,
    };
  }
  if (expectedSha && (partSize !== null || deps.sha256File)) {
    const actual = await hashFile(part);
    if (actual !== expectedSha) {
      rmSync(part, { force: true });
      return {
        ok: false,
        message:
          `Downloaded model ${plan.model.filename} failed checksum ` +
          `(got ${actual}, expected ${expectedSha})`,
      };
    }
  }

  renameSync(part, plan.modelPath);
  return { ok: true, message: `Downloaded ${plan.model.label} to ${plan.modelPath}` };
}

/**
 * Verify an already-installed binary; if it was skipped as `already-present`
 * yet fails verification (e.g. missing shared libraries or broken binary),
 * replace it cleanly via the platform's install strategy and re-verify once.
 */
export async function verifyOrReplaceBinary(
  plan: WhisperInstallPlan,
  binPath: string,
  deps: ExecDeps & {
    resolveBinary: (engine: "whisper" | "parakeet") => string | undefined;
    env?: NodeJS.ProcessEnv;
  },
): Promise<{ ok: boolean; message: string; binPath: string; replaced: boolean }> {
  const log = deps.log ?? (() => {});
  const first = await verifyTranscription(plan, binPath, deps);
  // Reinstall only when the failure points at the binary itself (it can't
  // execute, or a library is missing). A timeout or a model error says nothing
  // against a working binary, which must not be replaced over it.
  if (first.ok || plan.binary.kind !== "already-present" || !first.binaryBroken) {
    return { ok: first.ok, message: first.message, binPath, replaced: false };
  }

  const reinstallPlan = planWhisperInstall(plan.model.id, {
    platform: plan.platform,
    arch: plan.arch,
    env: deps.env,
    force: true,
  });
  if (!reinstallPlan.supported) {
    return { ...first, binPath, replaced: false };
  }

  log(`Existing binary at ${binPath} failed verification — reinstalling cleanly …`);
  const replaced = await ensureBinaries(reinstallPlan, { ...deps, forceReplace: true });
  if (!replaced.ok) {
    return { ok: false, message: replaced.message, binPath, replaced: false };
  }
  const freshBin = deps.resolveBinary(plan.model.engine);
  if (!freshBin) {
    return {
      ok: false,
      message: `${binaryNameFor(plan.model.engine)} still isn't resolvable after reinstall.`,
      binPath,
      replaced: true,
    };
  }
  // Brew reinstalls in place (its own prefix), so the same path is the new
  // binary there; elsewhere, the same path outside the dir we installed into
  // means an earlier entry on the search path still wins.
  const reinstalledHere =
    binPath.startsWith(`${reinstallPlan.binDir}/`) ||
    (reinstallPlan.binary.kind === "homebrew" && isUnderBrewPrefix(binPath, reinstallPlan.arch));
  if (freshBin === binPath && !reinstalledHere) {
    return {
      ok: false,
      message:
        `Installed a fresh copy into ${reinstallPlan.binDir}, but ${binPath} is found first and still fails. ` +
        `Remove it${(deps.env ?? process.env).WHISPER_CPP_BIN_DIR ? " or unset WHISPER_CPP_BIN_DIR" : ""}, then run this again.`,
      binPath,
      replaced: true,
    };
  }
  const second = await verifyTranscription(reinstallPlan, freshBin, deps);
  return { ok: second.ok, message: second.message, binPath: freshBin, replaced: true };
}

/**
 * Prove the install can actually transcribe.
 *
 * Generates a one-second silent 16 kHz mono WAV in-process (no ffmpeg needed —
 * the CLIs take WAV directly, and this sidesteps making verification depend on
 * a second tool) and runs the real CLI against the real model. We assert on the
 * EXIT CODE, not on transcript content: silence legitimately produces no text,
 * and a model that loads and runs cleanly is what we're checking.
 */
export async function verifyTranscription(
  plan: WhisperInstallPlan,
  binPath: string,
  deps: ExecDeps = {},
): Promise<StepResult> {
  const spawn = deps.spawn ?? defaultSpawnRunner;
  const log = deps.log ?? (() => {});
  // Scratch, so it belongs in tmp — NOT beside the models, where a leftover
  // from an interrupted run would sit next to real downloads forever.
  const wav = join(tmpdir(), `parachute-verify-${process.pid}-16k-mono.wav`);
  try {
    await Bun.write(wav, silentWav16kMono(1));
    log("Verifying the install can transcribe …");
    const args =
      plan.model.engine === "whisper"
        ? [binPath, "-m", plan.modelPath, "-f", wav, "-np", "-nt"]
        : [binPath, "-m", plan.modelPath, "-f", wav, "-np"];
    const res = await spawn(args, { timeoutMs: 300_000 });
    if (res.exitCode !== 0) {
      return {
        ok: false,
        message:
          `${binaryNameFor(plan.model.engine)} could not run the model (exit ${res.exitCode}). ` +
          `This usually means a truncated download or a model/binary mismatch: ${tail(res.stderr)}`,
        // SIGABRT/SIGSEGV on the silent WAV are as likely a bad model, which
        // must not get a working binary replaced; SIGILL counts (see resolve-binary.ts).
        binaryBroken: isPermanentEngineFailure(res.exitCode, res.stderr),
      };
    }
    return { ok: true, message: "Verified — the model loads and transcribes." };
  } finally {
    try {
      const { unlinkSync } = await import("fs");
      unlinkSync(wav);
    } catch {
      /* best effort */
    }
  }
}

/**
 * A minimal valid RIFF/WAVE file: `seconds` of 16-bit PCM silence at 16 kHz
 * mono — exactly the shape both CLIs want.
 *
 * Written by hand rather than shelling ffmpeg so verification doesn't depend
 * on the very tool whose absence we're trying to report clearly elsewhere.
 */
export function silentWav16kMono(seconds: number): Uint8Array {
  const sampleRate = 16000;
  const samples = Math.max(1, Math.floor(sampleRate * seconds));
  const dataBytes = samples * 2; // 16-bit mono
  const buf = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buf);
  const ascii = (off: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i));
  };
  ascii(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  ascii(36, "data");
  view.setUint32(40, dataBytes, true);
  // Samples stay zero — silence.
  return new Uint8Array(buf);
}

function dirOf(p: string): string {
  return p.slice(0, p.lastIndexOf("/"));
}

function tail(s: string, lines = 3): string {
  return s.trim().split("\n").slice(-lines).join(" | ").slice(0, 400);
}
