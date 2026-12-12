/**
 * Automatic & explicit transcription readiness decisions (#751, T-701 Slice C1).
 *
 * One three-answer readiness classifier (`ready` | `starting` | `unavailable`
 * with `missing_provider` or `engine_broken`) feeds BOTH auto-transcribe AND
 * explicit `transcribe: true` on REST and ticket upload routes (B12) so audio
 * never sits in "Transcript pending" forever when transcription is absent or
 * broken, while uploads arriving during the one-time startup boot probe wait
 * cleanly in `pending`.
 */
import type { Note, Store } from "../core/src/types.ts";
import { readGlobalConfig } from "./config.ts";
import { buildTranscriptionSnapshot } from "./transcription-routes.ts";
import { getTranscriptionWorker, getTranscriptionWorkerProvider } from "./transcription-registry.ts";
import { normalizeTranscriptionEngine } from "./transcription/select.ts";

export type TranscriptionReadiness =
  | { kind: "ready" }
  | { kind: "starting"; reason: string }
  | {
      kind: "unavailable";
      code: "missing_provider" | "engine_broken";
      reason: string;
      localProvider: string | null;
      fixCommand?: string;
      /** The operator turned transcription off (`transcription.engine: off`): auto uploads skip, not fail. */
      off?: boolean;
    };

/**
 * Three-answer readiness check for the live transcription engine:
 *   - `ready`       → active, healthy worker ready to transcribe now.
 *   - `starting`    → startup boot probe is in flight; uploads should queue as
 *                     `pending` and wait cleanly rather than failing.
 *   - `unavailable` → either `engine_broken` (wrong-arch binary or failed boot
 *                     probe) or `missing_provider` (not installed / worker off).
 */
export function classifyTranscriptionReadiness(): TranscriptionReadiness {
  try {
    const snapshot = buildTranscriptionSnapshot();
    if (snapshot.status === "engine_broken") {
      return {
        kind: "unavailable",
        code: "engine_broken",
        reason: snapshot.reason ?? "transcription engine is broken — run `parachute setup transcription`",
        localProvider: snapshot.provider === "local" && snapshot.binary.path
          ? snapshot.provider : null,
        fixCommand: snapshot.fix_command ?? "parachute setup transcription",
      };
    }
    const rawWorkerProvider = getTranscriptionWorkerProvider();
    const workerProvider = rawWorkerProvider ? (normalizeTranscriptionEngine(rawWorkerProvider) ?? rawWorkerProvider) : null;
    const workerMatches = workerProvider === snapshot.provider;
    if (snapshot.status === "starting" && workerMatches) {
      return {
        kind: "starting",
        reason: snapshot.reason ?? "transcription engine is starting up (boot probe in progress)",
      };
    }
    if (snapshot.active && snapshot.ready && workerMatches) {
      return { kind: "ready" };
    }
    // The snapshot's binary field describes whisper.cpp tools, not every
    // engine. Do not use it to claim another engine is installed.
    const localProvider = snapshot.provider === "local" && snapshot.binary.path
      ? snapshot.provider : null;
    if (snapshot.provider === "off") {
      return {
        kind: "unavailable",
        code: "missing_provider",
        reason: snapshot.reason ?? "Transcription is turned off (transcription.engine=off).",
        localProvider: null,
        off: true,
      };
    }
    return {
      kind: "unavailable",
      code: "missing_provider",
      reason: noProviderErrorFor(localProvider),
      localProvider,
    };
  } catch {
    // A failed readiness probe must not break attachment upload.
    return {
      kind: "unavailable",
      code: "missing_provider",
      reason: NO_PROVIDER_ERROR,
      localProvider: null,
    };
  }
}

type ProviderState = { ready: boolean; localProvider: string | null };
function providerState(): ProviderState {
  const r = classifyTranscriptionReadiness();
  if (r.kind === "ready" || r.kind === "starting") {
    return { ready: true, localProvider: null };
  }
  return { ready: false, localProvider: r.localProvider };
}

type AutoTranscribeOptions = {
  readGlobalConfigImpl?: typeof readGlobalConfig;
  /** Test seam; production uses the registered worker and shared status probe. */
  providerStateImpl?: () => ProviderState;
  /** Per-vault → global → true; explicit caller overrides still win. */
  perVaultEnabled?: boolean;
  enabledOverride?: boolean;
};
export type AutoTranscribeDecision =
  | { kind: "transcribe" }
  | { kind: "not-audio" }
  | { kind: "disabled" }
  | { kind: "unavailable"; localProvider: string | null };

export function classifyAutoTranscribe(
  mimeType: string,
  opts: AutoTranscribeOptions = {},
): AutoTranscribeDecision {
  if (typeof mimeType !== "string" || !mimeType.toLowerCase().startsWith("audio/")) {
    return { kind: "not-audio" };
  }
  const enabled = opts.enabledOverride ?? opts.perVaultEnabled ??
    (opts.readGlobalConfigImpl ?? readGlobalConfig)().auto_transcribe?.enabled ?? true;
  if (!enabled) return { kind: "disabled" };
  const state = (opts.providerStateImpl ?? providerState)();
  return state.ready
    ? { kind: "transcribe" }
    : { kind: "unavailable", localProvider: state.localProvider };
}

export type AttachmentTranscriptionDecision =
  | { action: "skip" }
  | { action: "enqueue"; origin: "legacy" | "auto"; starting?: boolean }
  | {
      action: "fail";
      origin: "legacy" | "auto";
      code: "missing_provider" | "engine_broken";
      reason: string;
    };

/**
 * Shared transcription decision for both REST `POST /notes/:id/attachments`
 * and upload tickets / `add-attachment` (`attachment-tickets.ts`).
 *
 * - `transcribe === false` → explicit opt-out, never transcribes or marks failed.
 * - `transcribe === true`  → explicit opt-in (overrides auto-transcribe policy),
 *   gated on three-answer readiness (`ready` / `starting` / `unavailable` |
 *   `engine_broken`) so uploads never hang in "Transcript pending" forever.
 * - `transcribe === undefined` → auto-transcribe policy (`audio/*` + enabled +
 *   readiness).
 */
export function decideAttachmentTranscription(opts: {
  mimeType: string;
  transcribe?: boolean;
  perVaultEnabled?: boolean;
  readGlobalConfigImpl?: typeof readGlobalConfig;
  readinessImpl?: () => TranscriptionReadiness;
  /** Test seam; production asks the registry whether a worker is running. */
  workerLiveImpl?: () => boolean;
}): AttachmentTranscriptionDecision {
  if (opts.transcribe === false) return { action: "skip" };
  const getReadiness = opts.readinessImpl ?? classifyTranscriptionReadiness;

  if (opts.transcribe === true) {
    const readiness = getReadiness();
    if (readiness.kind === "ready") return { action: "enqueue", origin: "legacy" };
    if (readiness.kind === "starting") return { action: "enqueue", origin: "legacy", starting: true };
    // The caller asked. A running worker will try it even when the snapshot
    // disagrees (a provider edit waiting on a restart, a snapshot that threw),
    // so only a broken engine or no worker at all refuses an explicit request.
    const workerLive = (opts.workerLiveImpl ?? (() => getTranscriptionWorker() !== null))();
    if (readiness.code === "missing_provider" && workerLive) {
      return { action: "enqueue", origin: "legacy" };
    }
    return {
      action: "fail",
      origin: "legacy",
      code: readiness.code,
      reason: readiness.reason,
    };
  }

  if (typeof opts.mimeType !== "string" || !opts.mimeType.toLowerCase().startsWith("audio/")) {
    return { action: "skip" };
  }
  const enabled = opts.perVaultEnabled ??
    (opts.readGlobalConfigImpl ?? readGlobalConfig)().auto_transcribe?.enabled ?? true;
  if (!enabled) return { action: "skip" };

  const readiness = getReadiness();
  if (readiness.kind === "ready") return { action: "enqueue", origin: "auto" };
  if (readiness.kind === "starting") return { action: "enqueue", origin: "auto", starting: true };
  // Turned off on purpose: an unasked-for upload is not a failure to record.
  if (readiness.off) return { action: "skip" };
  return {
    action: "fail",
    origin: "auto",
    code: readiness.code,
    reason: readiness.reason,
  };
}

/**
 * Replace an in-body `_Transcript pending._` (or per-part `(part N)`) marker
 * with `_Transcription unavailable._` when an explicit `transcribe: true`
 * upload is refused immediately at upload time, so the note never sits in
 * "Transcript pending" forever. Preserves all surrounding content and leaves
 * notes without a pending marker untouched.
 */
export async function markNotePendingMarkerUnavailable(
  store: Store,
  note: Note,
  segmentIndex: number | undefined,
): Promise<void> {
  const pending = segmentIndex === undefined
    ? "_Transcript pending._"
    : `_Transcript pending (part ${segmentIndex + 1})._`;
  const unavailable = segmentIndex === undefined
    ? "_Transcription unavailable._"
    : `_Transcription unavailable (part ${segmentIndex + 1})._`;

  // Read fresh and write with `if_updated_at`, so an edit that landed since the
  // caller read the note (a client append while the upload was in flight) is
  // never overwritten. One retry on a conflict; after that, leave the note as
  // the user last left it. The attachment's own `failed` status is already set.
  for (let attempt = 0; attempt < 2; attempt++) {
    const current = await store.getNote(note.id);
    if (!current || !current.content.includes(pending)) return;
    const noteMeta = (current.metadata as Record<string, unknown> | undefined) ?? {};
    const updates: {
      content: string;
      metadata?: Record<string, unknown>;
      skipUpdatedAt: true;
      if_updated_at?: string;
      skillAuthority: "caller-may-not";
    } = {
      content: current.content.replace(pending, () => unavailable),
      skipUpdatedAt: true,
      if_updated_at: current.updatedAt,
      skillAuthority: "caller-may-not",
    };
    if (segmentIndex === undefined && noteMeta.transcribe_stub === true) {
      const { transcribe_stub: _drop, ...rest } = noteMeta;
      updates.metadata = rest;
    }
    try {
      await store.updateNote(current.id, updates);
      return;
    } catch (err: any) {
      if (!err || err.code !== "CONFLICT") throw err;
    }
  }
}

export const NO_PROVIDER_ERROR =
  "no transcription provider configured or ready — check `parachute-vault transcription status` " +
  "and TRANSCRIPTION_ENGINE (or legacy TRANSCRIPTION_PROVIDER). For local transcription use `parachute-vault transcription install`. " +
  "For the `http` engine, check TRANSCRIPTION_URL (or legacy SCRIBE_URL) and worker status. " +
  "The standalone Scribe service is retired.";
export function noProviderErrorFor(localProvider: string | null): string {
  if (!localProvider) return NO_PROVIDER_ERROR;
  return `transcription is unavailable: a local ${localProvider} binary is installed, ` +
    "but the selected worker is not active and ready. Check `parachute-vault transcription status` " +
    "for missing model/runtime dependencies or a required server restart. " +
    "A binary alone does not establish readiness; reinstalling it is not necessarily the fix.";
}
const NO_PROVIDER_WARN_INTERVAL_MS = 60_000;
let lastNoProviderWarnAt = 0;
const lastWarnByReason = new Map<string, number>();
export function warnNoTranscriptionProvider(now: () => number = Date.now, reason?: string): void {
  const t = now();
  // Rate-limited per reason: a new reason (say, missing_provider turning into
  // engine_broken) is logged at once, and alternating reasons each keep their own limit.
  const key = reason ?? "";
  const last = key === "" ? lastNoProviderWarnAt : lastWarnByReason.get(key) ?? 0;
  if (t - last < NO_PROVIDER_WARN_INTERVAL_MS) return;
  if (key === "") lastNoProviderWarnAt = t;
  else {
    // Reasons can carry per-failure detail; keep the map small.
    if (lastWarnByReason.size >= 16) lastWarnByReason.clear();
    lastWarnByReason.set(key, t);
  }
  console.warn(reason
    ? `[transcribe] attachment accepted, transcription refused: ${reason}`
    : `[transcribe] audio attachment accepted but ${NO_PROVIDER_ERROR}`);
}
export function _resetNoProviderWarnForTest(): void { lastNoProviderWarnAt = 0; lastWarnByReason.clear(); }
