/**
 * `local` (`whisper-cpp`) — the local, no-Python transcription engine.
 *
 * Drives whisper.cpp's prebuilt CLIs as a subprocess: `parakeet-cli` for
 * Parakeet models, `whisper-cli` for Whisper ones. Which binary runs is derived
 * from the chosen model's `engine` (see `../models.ts`), so an operator picks a
 * MODEL and never has to think about binaries.
 *
 * ## The audio path — ffmpeg is still required
 *
 * `parakeet-cli` advertises flac/mp3/ogg/wav, which looks like it removes the
 * ffmpeg dependency. It doesn't, for the case that matters: browser voice
 * capture produces **webm/opus**, which is on neither CLI's list. And
 * `whisper-cli` strictly wants 16 kHz mono WAV — a 44.1 kHz WAV exits non-zero.
 *
 * So we ALWAYS transcode through `ffmpeg -ar 16000 -ac 1` first, even when the
 * input is already `.wav`, because an incoming WAV's sample rate can't be
 * trusted. One path, no format sniffing, no class of bug where a particular
 * recorder's output silently fails.
 *
 * ## Reading the output
 *
 * Both CLIs, run with `-np` (no prints), write the bare transcript to STDOUT
 * and their backend chatter to STDERR. `whisper-cli` additionally needs `-nt`
 * to suppress the `[00:00:00.000 --> ...]` timestamp prefixes. Verified against
 * whisper.cpp 1.9.1: stdout is the transcript with leading whitespace and
 * nothing else, so parsing is a trim.
 *
 * ## Error mapping (same terminal-vs-retriable contract as `http`)
 *
 *   - binary / model missing → non-retriable `missing_provider`; never spawns.
 *   - ffmpeg not found → non-retriable `ffmpeg_missing`.
 *   - ffmpeg non-zero → non-retriable `transcode_failed` (a re-run on the same
 *     undecodable blob won't help).
 *   - CLI non-zero → RETRIABLE `whisper_cli_error` (could be a transient
 *     resource blip; a deterministic failure still terminates after
 *     maxAttempts).
 *   - empty stdout → plain `Error` (retriable), matching `http`'s
 *     "missing text field".
 */

import { randomUUID } from "crypto";
import { existsSync } from "fs";
import { unlink, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import {
  TranscriptionError,
  type ProviderAvailability,
  type TranscribeInput,
  type TranscribeResult,
  type TranscriptionProvider,
} from "../../../core/src/transcription/provider.ts";
import type { TranscriptionEngine } from "../models.ts";
import { silentWav16kMono } from "../install-whisper-exec.ts";
import {
  checkBinaryArch,
  ENGINE_CRASH_EXIT_CODES,
  engineFingerprint,
  isPermanentEngineFailure,
  TRANSIENT_SPAWN_FAILURE_RE,
  TRANSCRIPTION_REPAIR_COMMAND,
  type BinaryArchCheckResult,
} from "../resolve-binary.ts";
import { defaultSpawnRunner, type SpawnRunner } from "../spawn.ts";

/** Local CPU inference on long audio can be slow; generous default. */
const DEFAULT_TIMEOUT_MS = 600_000;
/** Startup silent-WAV probe timeout (ms). */
const DEFAULT_PROBE_TIMEOUT_MS = 60_000;

export type BootProbeResult =
  | { ok: true; /** Set when the probe settled without proof either way (timeout, kill, busy box). */ unproven?: string }
  | { ok: false; code: "engine_broken"; reason: string; fixCommand: string };

export type BootProbeState =
  | { status: "idle" }
  | { status: "starting"; promise: Promise<BootProbeResult> }
  | { status: "ready" }
  | {
      status: "engine_broken";
      reason: string;
      fixCommand: string;
      /** `engineFingerprint()` of the binary + model when this was latched. */
      fingerprint: string;
    };

export interface WhisperCppProviderOpts {
  /** Path to `parakeet-cli` or `whisper-cli`. Undefined ⇒ unavailable. */
  binPath?: string;
  /** Which CLI `binPath` is — decides the argv shape. */
  engine: TranscriptionEngine;
  /** Configured catalog model id (e.g. `parakeet-tdt-0.6b-v3-q8_0`), recorded on attachment metadata. */
  modelId?: string;
  /** Path to the ggml model `.bin`. Undefined ⇒ unavailable. */
  modelPath?: string;
  /** ffmpeg binary (default "ffmpeg", resolved on PATH). */
  ffmpegPath?: string;
  /** Per-transcription timeout (ms). Default 600s. */
  timeoutMs?: number;
  /** Boot-probe timeout (ms). Default 60s. */
  probeTimeoutMs?: number;
  /** Subprocess runner (tests inject a mock). */
  spawn?: SpawnRunner;
  /** Existence probe (tests inject). */
  existsImpl?: (p: string) => boolean;
  /** PATH lookup for a bare command name, e.g. the default `"ffmpeg"` (tests inject). */
  whichImpl?: (cmd: string) => string | null;
  /** Scratch dir for temp audio. Default `os.tmpdir()`. */
  tmpDir?: string;
  /** Host platform override for binary header architecture check (tests inject). */
  platform?: string;
  /** Host arch override for binary header architecture check (tests inject). */
  arch?: string;
  /** Header reader override for binary architecture check (tests inject). */
  readHeaderImpl?: (p: string) => Uint8Array | null;
  /** Optional dynamic binary resolver used on P1-9 retry re-probe so path changes are detected. */
  resolveBinPath?: () => string | undefined;
  /** Optional dynamic model path resolver used on P1-9 retry re-probe. */
  resolveModelPath?: () => string | undefined;
  /** Optional engine fingerprint override (tests inject). */
  fingerprintImpl?: (binPath: string | undefined, modelPath: string | undefined) => string;
}

/**
 * Build the CLI argv for a transcription.
 *
 * `-np` silences backend logs on both. `whisper-cli` also needs `-nt` or every
 * line arrives wrapped in `[00:00:00.000 --> 00:00:11.000]` timestamps.
 * `parakeet-cli` has no `-nt` flag and doesn't print timestamps by default.
 * Exported so a test pins the shape per engine.
 */
export function buildCliArgs(
  engine: TranscriptionEngine,
  binPath: string,
  modelPath: string,
  wavPath: string,
): string[] {
  const base = [binPath, "-m", modelPath, "-f", wavPath, "-np"];
  return engine === "whisper" ? [...base, "-nt"] : base;
}

/** Build the ffmpeg transcode argv → 16 kHz mono WAV. Exported for tests. */
export function buildFfmpegArgs(
  ffmpegPath: string,
  inputPath: string,
  wavPath: string,
): string[] {
  return [ffmpegPath, "-nostdin", "-y", "-i", inputPath, "-ar", "16000", "-ac", "1", wavPath];
}

/**
 * Extract the transcript from CLI stdout.
 *
 * With `-np` both binaries emit the bare transcript and nothing else, so this
 * is a trim. It stays a named function rather than an inline `.trim()` because
 * it is the contract with an external binary: if a future whisper.cpp adds a
 * banner to stdout, this is the one place that has to learn about it, and the
 * test that pins it is the one that fails.
 */
export function parseCliOutput(stdout: string): string {
  return stdout.trim();
}

export class WhisperCppProvider implements TranscriptionProvider {
  readonly name = "local";
  readonly model: string | undefined;

  private binPath: string | undefined;
  private readonly engine: TranscriptionEngine;
  private modelPath: string | undefined;
  private readonly ffmpegPath: string;
  private readonly timeoutMs: number;
  private readonly probeTimeoutMs: number;
  private readonly spawn: SpawnRunner;
  private readonly existsImpl: (p: string) => boolean;
  private readonly whichImpl: (cmd: string) => string | null;
  private readonly tmpDir: string;
  private readonly platform: string | undefined;
  private readonly arch: string | undefined;
  private readonly readHeaderImpl: ((p: string) => Uint8Array | null) | undefined;
  private readonly resolveBinPath: (() => string | undefined) | undefined;
  private readonly resolveModelPath: (() => string | undefined) | undefined;
  private readonly fingerprintImpl: (binPath: string | undefined, modelPath: string | undefined) => string;
  /** Once available, stays available for this process — avoids re-statting. */
  private cachedAvailable = false;
  /** Cached header-check / startup boot-probe state. */
  private probeState: BootProbeState = { status: "idle" };

  constructor(opts: WhisperCppProviderOpts) {
    this.binPath = opts.binPath;
    this.engine = opts.engine;
    this.model = opts.modelId?.trim() || undefined;
    this.modelPath = opts.modelPath;
    this.ffmpegPath = opts.ffmpegPath ?? "ffmpeg";
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.probeTimeoutMs = opts.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
    this.spawn = opts.spawn ?? defaultSpawnRunner;
    this.existsImpl = opts.existsImpl ?? existsSync;
    this.whichImpl = opts.whichImpl ?? ((cmd) => Bun.which(cmd));
    this.tmpDir = opts.tmpDir ?? tmpdir();
    this.platform = opts.platform;
    this.arch = opts.arch;
    this.readHeaderImpl = opts.readHeaderImpl;
    this.resolveBinPath = opts.resolveBinPath;
    this.resolveModelPath = opts.resolveModelPath;
    this.fingerprintImpl = opts.fingerprintImpl ?? engineFingerprint;
  }

  /** Latch `engine_broken` with `reason` and return the matching probe result. */
  private latchBroken(reason: string): BootProbeResult {
    this.probeState = {
      status: "engine_broken",
      reason,
      fixCommand: TRANSCRIPTION_REPAIR_COMMAND,
      fingerprint: this.fingerprintImpl(this.binPath, this.modelPath),
    };
    this.cachedAvailable = false;
    return { ok: false, code: "engine_broken", reason, fixCommand: TRANSCRIPTION_REPAIR_COMMAND };
  }

  /** Current cached startup probe / header check state. */
  getProbeState(): BootProbeState {
    return this.probeState;
  }

  /**
   * P1-9: when `engine_broken` is latched, check whether the binary or model
   * files on disk changed (mtime, size, or resolved path) since the failure
   * was latched. If changed, reset the latch and re-run the 1-second silence
   * probe automatically; if unchanged, refuse immediately without spawning.
   */
  async reprobeIfChanged(): Promise<BootProbeResult> {
    if (this.probeState.status === "starting") return this.probeState.promise;
    if (this.probeState.status === "ready") return { ok: true };
    if (this.probeState.status === "idle") return this.startBootProbe();

    // Currently `engine_broken`: compare current disk fingerprint against latched.
    const nextBinPath = this.resolveBinPath ? this.resolveBinPath() : this.binPath;
    const nextModelPath = this.resolveModelPath ? this.resolveModelPath() : this.modelPath;
    const currentFp = this.fingerprintImpl(nextBinPath, nextModelPath);
    if (currentFp === this.probeState.fingerprint) {
      return {
        ok: false,
        code: "engine_broken",
        reason: this.probeState.reason,
        fixCommand: this.probeState.fixCommand,
      };
    }

    // Binary/model changed on disk — clear latch and re-probe automatically.
    this.binPath = nextBinPath;
    this.modelPath = nextModelPath;
    this.probeState = { status: "idle" };
    this.cachedAvailable = false;
    return this.startBootProbe();
  }

  /** Instant, spawn-free binary header architecture check. Latches `engine_broken` on mismatch. */
  private checkArch(): BinaryArchCheckResult {
    if (!this.binPath) return { ok: true, header: { format: "unknown" } };
    const res = checkBinaryArch(this.binPath, {
      platform: this.platform,
      arch: this.arch,
      readHeaderImpl: this.readHeaderImpl,
    });
    if (!res.ok) {
      this.probeState = {
        status: "engine_broken",
        reason: res.reason,
        fixCommand: res.fixCommand,
        fingerprint: this.fingerprintImpl(this.binPath, this.modelPath),
      };
      this.cachedAvailable = false;
    }
    return res;
  }

  /**
   * Run the one-time startup probe against a tiny 1-second silent 16 kHz mono
   * WAV to verify the binary + model actually launch and exit 0 (catching
   * missing shared libraries, corrupt models, bad flags, etc.).
   *
   * Idempotent: returns the in-flight promise if already `starting`, or the
   * cached result once settled. Never spawns if the binary is absent, the
   * model is absent, or the ELF/Mach-O header arch check fails.
   */
  startBootProbe(): Promise<BootProbeResult> {
    if (this.probeState.status === "starting") return this.probeState.promise;
    if (this.probeState.status === "ready") return Promise.resolve({ ok: true });
    if (this.probeState.status === "engine_broken") {
      return Promise.resolve({
        ok: false,
        code: "engine_broken",
        reason: this.probeState.reason,
        fixCommand: this.probeState.fixCommand,
      });
    }

    const cliName = this.engine === "whisper" ? "whisper-cli" : "parakeet-cli";
    if (!this.binPath || !this.existsImpl(this.binPath)) {
      return Promise.resolve(this.latchBroken(`${cliName} binary is missing — run \`${TRANSCRIPTION_REPAIR_COMMAND}\`.`));
    }

    // Header check BEFORE spawning: wrong-arch binary fails instantly without exec.
    const archCheck = this.checkArch();
    if (!archCheck.ok) {
      return Promise.resolve({
        ok: false,
        code: "engine_broken",
        reason: archCheck.reason,
        fixCommand: archCheck.fixCommand,
      });
    }

    if (!this.modelPath || !this.existsImpl(this.modelPath)) {
      return Promise.resolve(this.latchBroken(`transcription model file is missing — run \`${TRANSCRIPTION_REPAIR_COMMAND}\`.`));
    }

    const binPath = this.binPath;
    const modelPath = this.modelPath;
    const wavPath = join(this.tmpDir, `parachute-boot-probe-${randomUUID()}.wav`);

    const promise = (async (): Promise<BootProbeResult> => {
      try {
        await writeFile(wavPath, silentWav16kMono(1));
        const res = await this.spawn(
          buildCliArgs(this.engine, binPath, modelPath, wavPath),
          { timeoutMs: this.probeTimeoutMs },
        );
        if (res.exitCode === 0) {
          this.probeState = { status: "ready" };
          return { ok: true };
        }
        // Exit 124 is the runner's timeout: the binary launched and was still
        // working when the probe gave up (a large model on a slow or busy CPU).
        // Slow is not broken, so don't refuse uploads for the whole process.
        if (res.exitCode === 124) {
          this.probeState = { status: "ready" };
          return { ok: true, unproven: "probe timed out while the engine was still running" };
        }
        // A spawn the box was too busy to start says nothing about the engine.
        // Go back to idle: transcribe() runs normally and its own errors decide.
        if (res.exitCode === 127 && TRANSIENT_SPAWN_FAILURE_RE.test(res.stderr)) {
          this.probeState = { status: "idle" };
          return { ok: true, unproven: `the box couldn't start the probe: ${tail(res.stderr)}` };
        }
        // Killed from outside (exit > 128 that isn't a crash): `stop()` on
        // shutdown (143) or the OOM killer (137). Neither says the engine is
        // broken; go back to idle. A crash (SIGILL, SIGABRT, SIGSEGV, SIGBUS)
        // falls through and latches below.
        if (
          res.exitCode > 128 &&
          !ENGINE_CRASH_EXIT_CODES.has(res.exitCode) &&
          !isPermanentEngineFailure(res.exitCode, res.stderr)
        ) {
          this.probeState = { status: "idle" };
          return { ok: true, unproven: `probe killed by a signal (exit ${res.exitCode})` };
        }
        // Exit 125 is `defaultSpawnRunner`'s sentinel when the worker's scope
        // was cancelled (shutdown) before the probe spawned. Reset to idle
        // rather than poisoning readiness.
        if (res.exitCode === 125 && res.stderr.includes("transcription stopped")) {
          this.probeState = { status: "idle" };
          return {
            ok: false,
            code: "engine_broken",
            reason: "boot probe cancelled on shutdown",
            fixCommand: TRANSCRIPTION_REPAIR_COMMAND,
          };
        }
        const detail = tail(res.stderr);
        const reason =
          `${cliName} failed startup probe (exit ${res.exitCode})` +
          `${detail ? `: ${detail}` : ""} — run \`${TRANSCRIPTION_REPAIR_COMMAND}\` to repair.`;
        this.probeState = {
          status: "engine_broken",
          reason,
          fixCommand: TRANSCRIPTION_REPAIR_COMMAND,
          fingerprint: this.fingerprintImpl(this.binPath, this.modelPath),
        };
        this.cachedAvailable = false;
        return {
          ok: false,
          code: "engine_broken",
          reason,
          fixCommand: TRANSCRIPTION_REPAIR_COMMAND,
        };
      } catch (err) {
        // The probe itself couldn't run (for example the temp WAV couldn't be
        // written: disk full). That proves nothing about the engine, so don't
        // latch it broken; transcribe() runs normally and its own errors decide.
        this.probeState = { status: "idle" };
        return { ok: true, unproven: `the probe couldn't run: ${err instanceof Error ? err.message : String(err)}` };
      } finally {
        await unlink(wavPath).catch(() => {});
      }
    })();

    // Transition synchronously BEFORE returning so concurrent callers observe
    // `starting` immediately.
    this.probeState = { status: "starting", promise };
    return promise;
  }

  /**
   * Is ffmpeg actually invokable?
   *
   * `ffmpegPath` arrives in two shapes and they need different probes. A
   * resolved absolute path (what `resolveFfmpeg()` returns) can be stat'd. The
   * constructor's `"ffmpeg"` default is a BARE COMMAND NAME to be resolved on
   * PATH — stat'ing that would always miss, and reporting every default-
   * constructed provider unavailable would be a far worse bug than the one this
   * check exists to catch.
   */
  private ffmpegReady(): boolean {
    const p = this.ffmpegPath;
    if (p.includes("/")) return this.existsImpl(p);
    return this.whichImpl(p) != null;
  }

  /**
   * Ready iff the CLI, the model AND ffmpeg are all present. Reports WHICH is
   * missing — "not installed" is not an actionable message when there are
   * several things it could mean and different fixes for each.
   *
   * ffmpeg is a hard requirement, not a nicety: `transcribe()` ALWAYS transcodes
   * to 16 kHz mono WAV before invoking the CLI (browser capture is webm/opus,
   * which neither CLI reads), so without ffmpeg every transcription fails with
   * `ffmpeg_missing`. Omitting it here made the vault landing advertise
   * `transcription: {enabled:true}` on a box that could never transcribe a
   * single file — a mic that appears and then fails is worse than one that
   * honestly isn't offered.
   */
  async available(): Promise<ProviderAvailability> {
    if (this.probeState.status === "engine_broken") {
      return {
        ok: false,
        code: "engine_broken",
        reason: this.probeState.reason,
        fixCommand: this.probeState.fixCommand,
      };
    }
    if (this.probeState.status === "starting") {
      return {
        ok: false,
        code: "starting",
        reason: "whisper-cpp is starting up (boot probe in progress)",
      };
    }
    if (this.cachedAvailable) return { ok: true };
    const missing: string[] = [];
    const binPresent = Boolean(this.binPath && this.existsImpl(this.binPath));
    if (!binPresent) {
      missing.push(
        `the ${this.engine === "whisper" ? "whisper-cli" : "parakeet-cli"} binary ` +
          "(install it with `parachute-vault transcription install`, or `brew install whisper-cpp` on macOS)",
      );
    } else {
      const archCheck = this.checkArch();
      if (!archCheck.ok) {
        return {
          ok: false,
          code: "engine_broken",
          reason: archCheck.reason,
          fixCommand: archCheck.fixCommand,
        };
      }
    }
    if (!this.modelPath || !this.existsImpl(this.modelPath)) {
      missing.push("the model file (`parachute-vault transcription install` downloads it)");
    }
    if (!this.ffmpegReady()) {
      missing.push("ffmpeg (`brew install ffmpeg` on macOS, `apt install ffmpeg` on Linux)");
    }
    if (missing.length > 0) {
      return {
        ok: false,
        code: "missing_provider",
        reason: `whisper-cpp is not ready — missing ${missing.join(" and ")}`,
      };
    }
    this.cachedAvailable = true;
    return { ok: true };
  }

  async transcribe(input: TranscribeInput): Promise<TranscribeResult> {
    // Uploads arriving while the boot probe is in flight wait cleanly for it
    // to settle rather than falsely failing or racing the startup check.
    if (this.probeState.status === "starting") {
      const probeRes = await this.probeState.promise;
      if (!probeRes.ok) {
        throw new TranscriptionError(probeRes.reason, {
          code: "engine_broken",
          retriable: false,
        });
      }
    }
    const avail = await this.available();
    if (!avail.ok) {
      throw new TranscriptionError(avail.reason ?? "whisper-cpp is not ready", {
        code: avail.code ?? "missing_provider",
        retriable: false,
      });
    }
    // Non-null after `available()`.
    const binPath = this.binPath as string;
    const modelPath = this.modelPath as string;

    const stem = join(this.tmpDir, `parachute-stt-${randomUUID()}`);
    const srcPath = `${stem}.src`;
    const wavPath = `${stem}.wav`;

    try {
      await writeFile(srcPath, input.audio);

      // --- transcode -------------------------------------------------------
      const ff = await this.spawn(buildFfmpegArgs(this.ffmpegPath, srcPath, wavPath), {
        timeoutMs: this.timeoutMs,
      });
      if (ff.exitCode === 127) {
        throw new TranscriptionError(
          "ffmpeg was not found. Audio has to be transcoded to 16 kHz mono WAV before " +
            "transcription — install ffmpeg (`brew install ffmpeg`, `apt install ffmpeg`).",
          { code: "ffmpeg_missing", retriable: false },
        );
      }
      if (ff.exitCode !== 0 || !this.existsImpl(wavPath)) {
        throw new TranscriptionError(
          `ffmpeg could not decode this audio (exit ${ff.exitCode}): ${tail(ff.stderr)}`,
          { code: "transcode_failed", retriable: false },
        );
      }

      // --- transcribe ------------------------------------------------------
      const run = await this.spawn(buildCliArgs(this.engine, binPath, modelPath, wavPath), {
        timeoutMs: this.timeoutMs,
      });
      if (run.exitCode !== 0) {
        const cliName = this.engine === "whisper" ? "whisper-cli" : "parakeet-cli";
        const detail = tail(run.stderr);
        if (isPermanentEngineFailure(run.exitCode, run.stderr)) {
          const reason =
            `${cliName} cannot execute (exit ${run.exitCode})` +
            `${detail ? `: ${detail}` : ""} — run \`${TRANSCRIPTION_REPAIR_COMMAND}\` to repair.`;
          this.probeState = {
            status: "engine_broken",
            reason,
            fixCommand: TRANSCRIPTION_REPAIR_COMMAND,
            fingerprint: this.fingerprintImpl(this.binPath, this.modelPath),
          };
          this.cachedAvailable = false;
          throw new TranscriptionError(reason, { code: "engine_broken", retriable: false });
        }
        throw new TranscriptionError(
          `${cliName} exited ${run.exitCode}: ${detail}`,
          { code: "whisper_cli_error", retriable: true },
        );
      }
      const text = parseCliOutput(run.stdout);
      if (text.length === 0) {
        // Retriable, matching scribe-http's missing-text behaviour: an empty
        // result on a genuinely silent clip terminates after maxAttempts
        // anyway, and a transient blip gets its retry.
        throw new Error("transcription produced no text");
      }
      return { text, ...(this.model ? { model: this.model } : {}) };
    } finally {
      await Promise.all([
        unlink(srcPath).catch(() => {}),
        unlink(wavPath).catch(() => {}),
      ]);
    }
  }
}

/** Last few lines of a stream, for error messages that stay readable. */
function tail(s: string, lines = 3): string {
  const parts = s.trim().split("\n");
  return parts.slice(-lines).join(" | ").slice(0, 500);
}
