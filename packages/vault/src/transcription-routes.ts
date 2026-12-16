/**
 * `GET|PUT /vault/<name>/.parachute/transcription` — the transcription setup
 * surface for the admin SPA.
 *
 * ## Why this exists
 *
 * Configuring local transcription meant reading source: which provider is
 * resolved, whether a binary is anywhere findable, whether the model is on
 * disk, and — the part nobody could see — whether the running worker actually
 * picked any of it up. All of it lived in env vars and a boot log line the
 * operator had usually scrolled past. A box could sit for weeks accepting audio
 * and transcribing nothing with no way to tell from the UI (vault#643).
 *
 * So this endpoint answers, in one shot, the three questions an operator
 * actually has:
 *
 *   1. **Is transcription working right now?** (`ready` + `active`)
 *   2. **If not, exactly what's missing?** (`reason`, `binary`, `model`)
 *   3. **What do I run to fix it?** (`fix_command`)
 *
 * Deliberately reports paths and the directories searched, not just booleans.
 * "Not installed" is unactionable when it could mean two different things with
 * two different fixes — and on macOS the likeliest cause is that the binary IS
 * installed but a launchd-supervised vault can't see it (no login-shell PATH),
 * which a boolean can never express.
 *
 * ## What PUT does, and deliberately doesn't
 *
 * PUT writes the *preference* — provider + model — to the vault's `.env`. It
 * does NOT download anything or run a package manager. Installing needs to
 * fetch hundreds of megabytes and shell `brew`/`tar`, which is a CLI job with a
 * progress bar, not a web request that a browser tab can abandon halfway. The
 * UI's job is to make the state legible and hand over the exact command; the
 * CLI's job is to do the work. `restart_required` is honest about the gap
 * between a persisted preference and the running worker, exactly like the
 * embeddings toggle it mirrors.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { readEnvFile, setEnvVar } from "./config.ts";
import {
  getTranscriptionReadiness,
  getTranscriptionWorker,
  type RuntimeTranscriptionReadiness,
} from "./transcription-registry.ts";
import {
  DEFAULT_MODEL_ID,
  findModel,
  TRANSCRIPTION_MODELS,
  type TranscriptionModel,
} from "./transcription/models.ts";
import {
  binaryNameFor,
  candidateBinDirs,
  checkBinaryArch,
  engineFingerprint,
  managedModelDir,
  resolveCliBinary,
  resolveFfmpeg,
  type BinaryArchCheckResult,
} from "./transcription/resolve-binary.ts";
import { getCachedTranscriptionUrl } from "./scribe-discovery.ts";
import {
  engineSupportsDiarize,
  engineSupportsLongAudio,
  isRemovedTranscriptionProvider,
  normalizeTranscriptionEngine,
  resolveTranscriptionEngine,
  resolveTranscriptionModelId,
  TRANSCRIPTION_ENGINES,
} from "./transcription/select.ts";

/** One entry in the model picker. */
export interface TranscriptionModelOption {
  id: string;
  label: string;
  engine: "parakeet" | "whisper";
  size_mb: number;
  min_ram_mb: number;
  note: string;
  /** Whether this specific model's file is already downloaded. */
  installed: boolean;
}

export interface TranscriptionSnapshot {
  /** Resolved engine name (`local`, `http`, `off`). */
  provider: string;
  /** Every engine the build knows about, for the picker. */
  available_providers: readonly string[];
  /** Configured model id (for `local`, defaults to the catalog default). */
  model_id: string;
  /** The resolved model, or `null` when `model_id` names nothing known. */
  model: TranscriptionModelOption | null;
  /** Catalog for the picker, smallest first. */
  available_models: TranscriptionModelOption[];
  /** The CLI this model needs, and whether we can find it. */
  binary: {
    name: string;
    path: string | null;
    /** Directories probed, in order — so a "not found" is debuggable. */
    searched: string[];
  };
  /** ffmpeg, required for transcoding regardless of provider. */
  ffmpeg: { path: string | null };
  /**
   * True when everything needed to transcribe is present and healthy. Distinct
   * from `active`: flipping a preference changes `ready` immediately, but the
   * running worker only picks it up on restart.
   */
  ready: boolean;
  /**
   * Machine-readable readiness state: `"ready"`, `"starting"` (one-time boot
   * probe in flight), `"engine_broken"` (wrong-arch binary or failed probe),
   * or `"unavailable"` (missing provider/binary/model/ffmpeg).
   */
  status: "ready" | "starting" | "engine_broken" | "unavailable";
  /** Machine-readable refusal/error code when not ready/starting; `null` otherwise. */
  error_code: "engine_broken" | "missing_provider" | null;
  /** Whether the running process has a transcription worker live. */
  active: boolean;
  /** `true` when `ready !== active` (and not `starting`/`engine_broken`) — restart to apply. */
  restart_required: boolean;
  /** Human-readable reason when `ready` is false; `null` when ready. */
  reason: string | null;
  /** The exact command that fixes a not-ready state; `null` when ready. */
  fix_command: string | null;
  /**
   * True when the active engine is ready and supports long recordings without
   * client slicing (`local` with server windowing or `http` with scaled
   * timeouts); `false` when `off`, unavailable, or `engine_broken`.
   */
  long_audio: boolean;
  /**
   * True when the active engine is ready and supports speaker diarization
   * inline (`http` with `http_extensions: true`); `false` otherwise.
   */
  diarize: boolean;
}

function toOption(
  m: TranscriptionModel,
  modelDir: string,
  exists: (p: string) => boolean = existsSync,
): TranscriptionModelOption {
  return {
    id: m.id,
    label: m.label,
    engine: m.engine,
    size_mb: m.sizeMb,
    min_ram_mb: m.minRamMb,
    note: m.note,
    installed: exists(join(modelDir, m.filename)),
  };
}

/**
 * Injection seams. All optional; production passes nothing.
 *
 * These exist because binary resolution deliberately probes Homebrew's
 * prefixes whether or not they're on PATH (the launchd case — see
 * `resolve-binary.ts`). That's correct in production and makes the snapshot
 * NON-HERMETIC in tests: a developer with `brew install whisper-cpp` would see
 * "installed" no matter what the test set up, so a test asserting the
 * not-installed path would pass for the wrong reason on one machine and fail on
 * another. Injecting resolution is what makes those assertions mean something.
 */
export interface SnapshotDeps {
  /** Whether a worker is live. Production reads the shared registry. */
  active?: boolean;
  resolveBinaryImpl?: (engine: "parakeet" | "whisper") => string | undefined;
  resolveFfmpegImpl?: () => string | undefined;
  existsImpl?: (p: string) => boolean;
  checkBinaryArchImpl?: (binPath: string) => BinaryArchCheckResult;
  readiness?: RuntimeTranscriptionReadiness | null;
  fingerprintImpl?: (binPath: string | undefined, modelPath: string | undefined) => string;
}

/**
 * Build the snapshot. `deps.active` is how the server tells us whether a worker
 * is actually running — this module can't know that on its own, and guessing
 * would reintroduce the exact "looks configured, transcribes nothing" gap the
 * endpoint exists to close.
 *
 * Accepts a bare boolean for back-compat with the `handleTranscription*`
 * callers, which only ever passed `active`.
 */
export function buildTranscriptionSnapshot(
  depsOrActive?: SnapshotDeps | boolean,
): TranscriptionSnapshot {
  const deps: SnapshotDeps =
    typeof depsOrActive === "boolean" ? { active: depsOrActive } : (depsOrActive ?? {});
  const activeOverride = deps.active;
  const exists = deps.existsImpl ?? existsSync;
  const resolveBin = deps.resolveBinaryImpl ?? resolveCliBinary;
  const resolveFf = deps.resolveFfmpegImpl ?? resolveFfmpeg;
  const checkArch = deps.checkBinaryArchImpl ?? ((p: string) => checkBinaryArch(p));
  const fingerprintOf = deps.fingerprintImpl ?? engineFingerprint;
  const runtimeReadiness = deps.readiness !== undefined ? deps.readiness : getTranscriptionReadiness();

  const provider = resolveTranscriptionEngine();
  const modelId = resolveTranscriptionModelId();
  const model = findModel(modelId);
  const modelDir = managedModelDir();

  const engine = model?.engine ?? "parakeet";
  const binPath = resolveBin(engine) ?? null;
  const ffmpegPath = resolveFf() ?? null;
  const modelInstalled = model ? exists(join(modelDir, model.filename)) : false;

  // Readiness is engine-specific: `local` needs a host-compatible binary +
  // model + ffmpeg (plus a passing boot probe when running); `http` needs a
  // configured URL and running worker; `off` is explicitly disabled.
  let ready: boolean;
  let status: "ready" | "starting" | "engine_broken" | "unavailable";
  let errorCode: "engine_broken" | "missing_provider" | null = null;
  let reason: string | null = null;
  let fix: string | null = null;
  // The running engine is broken, but the binary or model on disk changed
  // since it was found broken (the operator likely ran the repair). Whether
  // the new files work only a fresh start's probe can tell, so say a restart
  // is needed to try them, instead of repeating the old reason.
  let repairedOnDisk = false;

  if (provider === "local") {
    const runtimeBroken =
      runtimeReadiness &&
      normalizeTranscriptionEngine(runtimeReadiness.provider) === provider &&
      runtimeReadiness.status === "engine_broken"
        ? runtimeReadiness
        : null;
    repairedOnDisk = Boolean(
      runtimeBroken?.fingerprint &&
        runtimeBroken.fingerprint !== fingerprintOf(binPath ?? undefined, model ? join(modelDir, model.filename) : undefined),
    );
    const archCheck = binPath ? checkArch(binPath) : null;
    if (archCheck && !archCheck.ok) {
      // The files on disk are still wrong: a restart wouldn't help.
      repairedOnDisk = false;
      ready = false;
      status = "engine_broken";
      errorCode = "engine_broken";
      reason = archCheck.reason;
      fix = archCheck.fixCommand;
    } else if (runtimeBroken && !repairedOnDisk) {
      ready = false;
      status = "engine_broken";
      errorCode = "engine_broken";
      reason = runtimeBroken.reason;
      fix = runtimeBroken.fixCommand;
    } else {
      const missing: string[] = [];
      if (!model) missing.push(`the model id "${modelId}" isn't in the catalog`);
      if (!binPath) missing.push(`the ${binaryNameFor(engine)} binary`);
      if (model && !modelInstalled) missing.push(`the model file (${model.label}, ${model.sizeMb} MB)`);
      if (!ffmpegPath) missing.push("ffmpeg (needed to transcode audio to 16 kHz mono WAV)");

      if (missing.length > 0) {
        ready = false;
        status = "unavailable";
        errorCode = "missing_provider";
        reason = `Not ready — missing ${missing.join("; ")}.`;
        fix = !ffmpegPath && binPath && modelInstalled
          ? "brew install ffmpeg   # or: sudo apt install ffmpeg"
          : "parachute-vault transcription install";
      } else if (repairedOnDisk) {
        // Changed on disk; the running process still holds the broken engine.
        ready = false;
        status = "engine_broken";
        errorCode = "engine_broken";
        reason =
          "The transcription engine's files changed since it failed. Retry a failed transcription to try them, or restart the vault.";
        fix = "parachute restart";
      } else if (
        runtimeReadiness &&
        normalizeTranscriptionEngine(runtimeReadiness.provider) === provider &&
        runtimeReadiness.status === "starting"
      ) {
        ready = false;
        status = "starting";
        errorCode = null;
        reason = runtimeReadiness.reason;
        fix = null;
      } else {
        ready = true;
        status = "ready";
        errorCode = null;
      }
    }
  } else if (provider === "off") {
    ready = false;
    status = "unavailable";
    errorCode = "missing_provider";
    reason = "Transcription is turned off (transcription.engine=off).";
    fix = "parachute config set transcription.engine local";
  } else {
    // `http` engine: needs a configured URL and an active worker.
    const httpUrl = getCachedTranscriptionUrl();
    ready = Boolean(httpUrl) && (activeOverride ?? getTranscriptionWorker() !== null);
    status = ready ? "ready" : "unavailable";
    errorCode = ready ? null : "missing_provider";
    if (!ready) {
      if (!httpUrl) {
        reason =
          `Engine "${provider}" has no reachable backend (set transcription.url or TRANSCRIPTION_URL). ` +
          `Local transcription needs transcription.engine=local.`;
        fix = "parachute-vault transcription install";
      } else {
        reason = `Engine "${provider}" (${httpUrl}) is configured, but the worker is not running. Restart the vault to apply.`;
        fix = "parachute restart vault";
      }
    }
  }

  // Read the SHARED registry the server populates at boot, mirroring how the
  // embeddings snapshot reads its provider state. Defaulting to `false` here
  // would report "not active" on a perfectly working box.
  const workerLive = activeOverride ?? getTranscriptionWorker() !== null;
  const active = status === "engine_broken" || provider === "off" ? false : workerLive;
  const restart_required = repairedOnDisk
    ? true
    : status === "starting" || status === "engine_broken" || provider === "off"
      ? false
      : ready !== active;

  return {
    provider,
    available_providers: TRANSCRIPTION_ENGINES,
    model_id: modelId,
    model: model ? toOption(model, modelDir, exists) : null,
    available_models: TRANSCRIPTION_MODELS.map((m) => toOption(m, modelDir, exists)),
    binary: {
      name: binaryNameFor(engine),
      path: binPath,
      // Only the first few — the full PATH is noise, and the ones that matter
      // (our managed dir, then Homebrew) lead.
      searched: candidateBinDirs().slice(0, 5),
    },
    ffmpeg: { path: ffmpegPath },
    ready,
    status,
    error_code: errorCode,
    active,
    restart_required,
    reason,
    fix_command: fix,
    long_audio: ready && engineSupportsLongAudio(provider),
    diarize: ready && engineSupportsDiarize(provider),
  };
}

/** `GET` — the snapshot. Admin-gated upstream in routing.ts. */
export function handleTranscriptionGet(activeOverride?: boolean): Response {
  return Response.json(buildTranscriptionSnapshot(activeOverride), {
    headers: { "Access-Control-Allow-Origin": "*", "cache-control": "no-store" },
  });
}

/**
 * `PUT` — persist a provider and/or model preference to the vault `.env`.
 *
 * Writes only; never downloads. See the module docstring for why installing
 * stays a CLI job. Returns the fresh snapshot so the UI can render the new
 * state — including `restart_required`, which will now be true.
 */
export async function handleTranscriptionPut(
  req: Request,
  activeOverride?: boolean,
): Promise<Response> {
  let body: { provider?: unknown; engine?: unknown; model_id?: unknown };
  try {
    body = (await req.json()) as { provider?: unknown; engine?: unknown; model_id?: unknown };
  } catch (err) {
    return Response.json(
      {
        error: "Invalid JSON body",
        error_type: "invalid_json",
        message: (err as Error).message ?? String(err),
      },
      { status: 400 },
    );
  }

  const requestedProvider = body.engine !== undefined ? body.engine : body.provider;
  const providerField = body.engine !== undefined ? "engine" : "provider";
  let normalizedEngine: string | undefined;

  if (requestedProvider !== undefined) {
    normalizedEngine =
      typeof requestedProvider === "string"
        ? normalizeTranscriptionEngine(requestedProvider)
        : undefined;
    if (!normalizedEngine) {
      const removed =
        typeof requestedProvider === "string" && isRemovedTranscriptionProvider(requestedProvider);
      return Response.json(
        {
          error: removed ? "provider removed" : "provider invalid",
          error_type: "validation",
          field: providerField,
          message: removed
            ? `provider "${requestedProvider}" has been removed. Supported engines: ${TRANSCRIPTION_ENGINES.join(", ")}.`
            : `provider must be one of: ${TRANSCRIPTION_ENGINES.join(", ")}.`,
        },
        { status: 400 },
      );
    }
  }

  if (body.model_id !== undefined) {
    if (typeof body.model_id !== "string" || !findModel(body.model_id)) {
      return Response.json(
        {
          error: "model_id invalid",
          error_type: "validation",
          field: "model_id",
          message:
            `model_id must be a known model. Valid ids: ` +
            `${TRANSCRIPTION_MODELS.map((m) => m.id).join(", ")}.`,
        },
        { status: 400 },
      );
    }
  }

  if (requestedProvider === undefined && body.model_id === undefined) {
    return Response.json(
      {
        error: "nothing to set",
        error_type: "validation",
        message: "Provide `provider` (or `engine`) and/or `model_id`.",
      },
      { status: 400 },
    );
  }

  // Touch the env file only for keys actually supplied, so setting a model
  // doesn't silently pin an engine the operator didn't choose.
  if (normalizedEngine !== undefined) setEnvVar("TRANSCRIPTION_ENGINE", normalizedEngine);
  if (typeof body.model_id === "string") setEnvVar("TRANSCRIPTION_MODEL", body.model_id);

  // `setEnvVar` writes the file; the running process's `process.env` is what
  // `resolve*` reads, so mirror the write in-process or the snapshot we return
  // would describe the OLD preference and look like the write failed.
  const env = readEnvFile();
  if (env.TRANSCRIPTION_ENGINE) process.env.TRANSCRIPTION_ENGINE = env.TRANSCRIPTION_ENGINE;
  if (env.TRANSCRIPTION_MODEL) process.env.TRANSCRIPTION_MODEL = env.TRANSCRIPTION_MODEL;

  return Response.json(buildTranscriptionSnapshot(activeOverride), {
    headers: { "Access-Control-Allow-Origin": "*", "cache-control": "no-store" },
  });
}

/** Re-exported for the SPA's typing convenience. */
export { DEFAULT_MODEL_ID };
