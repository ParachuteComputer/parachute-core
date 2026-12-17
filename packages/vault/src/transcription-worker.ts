/**
 * Event-driven transcription with a safety-net sweep.
 *
 * ## Shape (event-driven happy path, timer-driven failure path)
 *
 * - **Event path (hot):** `POST /api/notes/:id/attachments` with
 *   `{transcribe: true}` writes `attachment.metadata.transcribe_status =
 *   "pending"` via `store.addAttachment`, which dispatches an
 *   `attachment:created` hook. A handler registered via
 *   `registerTranscriptionHook` calls `worker.kick()` on the owning vault,
 *   so the cycle begins in the microtask after the HTTP response returns —
 *   upload latency is not gated on transcription latency.
 * - **Sweep path (safety net):** Every `pollIntervalMs` (default 30s), the
 *   worker lists pending attachments across all vaults and runs them. This
 *   catches items queued during a server restart, items whose backoff just
 *   elapsed, and anything that got orphaned by a dropped hook dispatch.
 *
 * The DB remains the queue — `metadata.transcribe_status = "pending"` is
 * the source of truth; the hook is a shortcut for cache warmth.
 *
 * ## What the worker does per pending attachment
 *
 * 1. Read the audio file from the vault's assets dir.
 * 2. Hand the audio + optional vault context to the configured
 *    `TranscriptionProvider` (`local` whisper.cpp or `http` OpenAI-compatible
 *    endpoint).
 * 3. On success:
 *    - If `note.metadata.transcribe_stub === true`, replace the
 *      `_Transcript pending._` placeholder (or a prior `_Transcription
 *      unavailable._` failure marker, on a retry) with the transcript. If
 *      neither marker is present (user edited the note while pending),
 *      APPEND the transcript rather than overwriting the body. Clear the
 *      stub marker.
 *    - Mark `attachment.metadata.transcribe_status = "done"` and record
 *      `transcript` + `transcribe_done_at`.
 *    - If the vault's `audio_retention` is `"until_transcribed"`, unlink
 *      the audio file on disk (the attachment row stays, so the transcript
 *      metadata is still addressable).
 * 4. On failure:
 *    - Up to `maxAttempts` retries with exponential backoff encoded as
 *      `transcribe_backoff_until`. Status stays `"pending"`; the sweep
 *      skips ones whose backoff hasn't expired.
 *    - After `maxAttempts`, flip status to `"failed"` with `transcribe_error`.
 *
 * ## Concurrency
 *
 * FIFO across all vaults. Hook-driven and sweep-driven paths race on the
 * same attachment if an upload arrives just before a sweep runs; an
 * in-memory `inFlight` set dedupes within the process so we don't double-
 * POST to scribe. Cross-process guarantees still live in the DB — a sweep
 * on another process would see `transcribe_status = "pending"` and try
 * again, which scribe and the metadata writes handle idempotently.
 */

import { cancelTranscriptionScope, runInTranscriptionScope, type TranscriptionScope } from "./transcription/spawn.ts";
import { existsSync } from "fs";
import type { Store, Attachment, Note } from "../core/src/types.ts";
import type { SkillAuthority } from "../core/src/skills.ts";
import type { HookRegistry } from "../core/src/hooks.ts";
import { fetchContextEntries, type ContextPayload } from "./context.ts";
import type { TriggerIncludeContext } from "./config.ts";
import { transcriptPathFor, upsertTranscriptNote } from "./transcript-note.ts";
import { confineAssetPath, releaseAssetIfUnheld, removeAssetFile } from "./asset-paths.ts";
import type { Database } from "bun:sqlite";
import {
  TranscriptionError,
  type DiarizeHint,
  type TranscriptionProvider,
  type TranscriptSegment,
} from "../core/src/transcription/provider.ts";
import {
  cleanupTranscript,
  type TranscriptCleanupConfig,
} from "../core/src/transcription/cleanup.ts";
import {
  collectSpeakers,
  formatSpeakerTurns,
  type TranscriptSegmentsPointer,
} from "../core/src/transcription/segments.ts";
import { HttpTranscriptionProvider } from "./transcription/providers/http.ts";
import { engineSupportsDiarize, normalizeTranscriptionEngine } from "./transcription/select.ts";
import { hasAppletType, isSkillTags, skillTypeNames } from "../core/src/skills.ts";
import {
  emitAttachmentTranscribedEvent,
  markersFor,
  partialBlock,
  removeSegmentsAttachment,
  upsertSegmentsAttachment,
} from "./transcript-segments.ts";

/**
 * The in-body transcription markers.
 *
 * The BARE markers are the un-segmented default; voice W2 (segmented
 * recordings) targets per-part variants built by `markersFor`. Both are a
 * BYTE-EXACT cross-door + cross-repo contract — the cloud Workers-AI
 * transcription path ships the identical strings, and the notes-ui status
 * chip (parachute-surface TranscriptionStatus.tsx) keys off the failure
 * marker's exact copy. Don't change any of this text without a coordinated
 * change in both places. A friendlier "retry available" copy + chip
 * affordance is a tracked parachute-surface follow-up.
 *
 * Owning the failure marker here (it used to be written by Lens's now-removed
 * scribe client) means a failed upload stops reading "Transcript pending"
 * forever regardless of which client uploaded the audio. The markers are
 * defined once, in transcript-segments.ts (`markersFor`), for this worker and
 * the external write-back alike.
 */

/** Escape a literal string for safe embedding in a `RegExp`. */
function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * A valid segment index (integer ≥ 0) off attachment metadata, else
 * `undefined` — the un-segmented path. Client-set at link time; anything that
 * isn't a non-negative integer falls back to the bare markers rather than
 * fabricating a `(part N)`.
 */
function segmentIndexOf(meta: { segment_index?: unknown }): number | undefined {
  const raw = meta.segment_index;
  return typeof raw === "number" && Number.isInteger(raw) && raw >= 0 ? raw : undefined;
}

/**
 * Default sweep cadence (ms). The sweep is the safety net for backoff-
 * queued items, items that arrived while the server was down, or dispatches
 * that got dropped — not the hot path. Fresh uploads land in single-digit
 * ms via the `attachment:created` hook (see `registerTranscriptionHook`).
 *
 * Operators can override this with the `TRANSCRIPTION_SWEEP_MS` env var
 * (read at `startTranscriptionWorker()` time, not module load, so values
 * in `~/.parachute/vault/.env` apply — ES module import happens before
 * `loadEnvFile()` in server.ts). Per-caller override via the
 * `pollIntervalMs` opt wins over both.
 */
const DEFAULT_POLL_MS = 30_000;
const DEFAULT_MAX_ATTEMPTS = 3;

export type AudioRetention = "keep" | "until_transcribed" | "never";

export interface TranscriptionWorkerOpts {
  /** Vault names to scan each cycle. */
  vaultList: () => string[];
  /** Get a store for a vault name. */
  getStore: (name: string) => Store;
  /**
   * HTTP transcription base URL (no trailing slash). Only used to build the
   * default `http` provider when no `provider` is injected.
   */
  scribeUrl?: string;
  /** Optional bearer token for the HTTP transcription server. */
  scribeToken?: string;
  /** Resolve the assets root for a vault name. */
  resolveAssetsDir: (vault: string) => string;
  /** Per-vault audio retention. Default "keep". */
  getAudioRetention?: (vault: string) => AudioRetention;
  /** Per-vault default diarization setting (`true | false | "auto"`). Default `false`. */
  getTranscriptionDiarize?: (vault: string) => DiarizeHint | undefined;
  /**
   * Per-vault context predicates for enriching the scribe POST. When present,
   * the worker runs each predicate against the vault store and attaches the
   * resulting entries as a `context` multipart part. Matches triggers'
   * `action.include_context` so scribe sees the same shape via either path.
   * Returning `undefined` or `[]` means no context is attached.
   */
  getContextPredicates?: (vault: string) => TriggerIncludeContext[] | undefined;
  pollIntervalMs?: number;
  maxAttempts?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  /**
   * Transcription provider. When omitted, an `http` provider is built from
   * scribeUrl/scribeToken/timeoutMs/fetchImpl.
   */
  provider?: TranscriptionProvider;
  /**
   * Optional OpenAI-compatible post-transcription cleanup pass (default OFF).
   * When `cleanup.url` is configured, cleaned text is verified by the
   * faithfulness guard and written to the note body while raw words always
   * remain in attachment `metadata.transcript`.
   */
  cleanup?: TranscriptCleanupConfig;
  /**
   * When true and the provider implements `startBootProbe()`, run the one-time
   * startup silent-WAV probe immediately inside this worker's cancellation
   * scope (so `stop()` cleanly kills an in-flight probe). Default false so
   * unit tests with mock providers never spawn unexpectedly.
   */
  runBootProbe?: boolean;
  /** Invoked once the startup boot probe settles (when `runBootProbe` is true). */
  onBootProbeSettled?: (result: { ok: boolean; code?: string; reason?: string; fixCommand?: string; unproven?: string }) => void;
  logger?: { info?: (...args: unknown[]) => void; error: (...args: unknown[]) => void };
}

export interface TranscriptionWorker {
  /** Stop the loop and wait for in-flight work to finish. */
  stop(): Promise<void>;
  /** Run one poll cycle now. Returns number of attachments processed. */
  tick(): Promise<number>;
  /**
   * Process a single attachment immediately. Called by the
   * `attachment:created` hook to short-circuit the sweep wait.
   *
   * Safe to race with `tick()` — an in-memory `inFlight` guard dedupes
   * same-attachment requests within this process. The handler returns
   * once processing finishes (or is skipped as a dup / backoff / non-
   * pending status). Errors are logged and swallowed so a thrown hook
   * handler never crashes the dispatcher.
   */
  kick(vault: string, attachment: Attachment): Promise<void>;
}

interface PendingMeta {
  transcribe_status?: string;
  transcribe_attempts?: number;
  transcribe_backoff_until?: string;
  transcribe_requested_at?: string;
  transcribe_error?: string;
  transcribe_error_code?: string;
  transcribe_progress?: { done: number; of: number };
  transcribe_partial?: boolean;
  /** Seconds of audio a partial run's words cover (T-701 C5); a retry's partial replaces them unless it covers less. */
  transcribe_partial_seconds?: number;
  /** The words a partial run wrote into an in-body memo's body, before its "incomplete" note (R3-P2-05). */
  transcribe_partial_body?: string;
  transcript?: string;
  transcribe_cleaned?: boolean;
  transcribe_audio_seconds?: number | null;
  transcribe_duration_ms?: number;
  transcribe_engine?: string;
  transcribe_model?: string | null;
  transcribe_done_at?: string;
  transcribe_diarize?: string;
  transcribe_language?: string;
  transcript_segments?: TranscriptSegmentsPointer;
  /**
   * Marker stamped by the attachment-write code path (vault#353) when the
   * audio attachment was queued via the auto-transcribe pipeline (mime-type
   * matched `audio/*` AND `autoTranscribe.enabled === true`). When set to
   * `"auto"`, the worker materializes a `<attachment-path>.transcript.md`
   * note on terminal states (success OR failure) so the transcript surface
   * is uniform regardless of outcome. Absent or set to `"legacy"`, the
   * worker preserves the original stub-patching behavior (Lens flow).
   */
  transcribe_origin?: "auto" | "legacy";
  /**
   * Voice W2 (segmented recordings): a client-set 0-based index marking this
   * attachment as one segment of a longer recording sliced into ~10-min parts,
   * all linked on ONE note. When present, the legacy in-body path targets this
   * part's markers (`… (part N)._`, N = segment_index + 1) rather than the bare
   * ones — making per-part ordering structurally guaranteed. See `markersFor`.
   */
  segment_index?: number;
  [k: string]: unknown;
}

/**
 * Start the worker loop. Returns a handle with `stop()` + `tick()`.
 * Tests should build the worker and call `tick()` directly; production
 * calls `start()` implicitly by constructing the worker.
 */
export function startTranscriptionWorker(opts: TranscriptionWorkerOpts): TranscriptionWorker {
  const logger = opts.logger ?? console;
  const fetchImpl = opts.fetchImpl ?? fetch;
  // Precedence: opts.pollIntervalMs > TRANSCRIPTION_SWEEP_MS env > DEFAULT_POLL_MS.
  // Reading env here (not at module scope) means `~/.parachute/vault/.env`
  // values loaded by start-vault.ts still apply.
  const envPoll = Number(process.env.TRANSCRIPTION_SWEEP_MS);
  const defaultPollMs = Number.isFinite(envPoll) && envPoll > 0 ? envPoll : DEFAULT_POLL_MS;
  const pollMs = opts.pollIntervalMs ?? defaultPollMs;
  const maxAttempts = opts.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const retentionFor = opts.getAudioRetention ?? (() => "keep" as const);

  // Resolve the transcription provider. When omitted, build the `http`
  // provider from the supplied URL/token/fetch (scaled timeout unless
  // opts.timeoutMs is explicitly set).
  const provider: TranscriptionProvider = opts.provider ?? new HttpTranscriptionProvider({
    url: opts.scribeUrl,
    token: opts.scribeToken,
    ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    fetchImpl,
  });

  let stopped = false;
  /** This worker's cleanup requests: aborted by stop(), so a slow cleanup endpoint never holds shutdown. */
  const cleanupAbort = new AbortController();
  /** This worker's provider calls: cancelled by stop() (see transcription/spawn.ts). */
  const scope: TranscriptionScope = { cancelled: false };
  let inflight: Promise<void> = Promise.resolve();
  let bootProbeInflight: Promise<void> = Promise.resolve();
  let timer: ReturnType<typeof setTimeout> | null = null;

  /**
   * In-process dedupe: holds attachment IDs currently being worked. The
   * event-driven `kick()` path can race the sweep on the same attachment
   * when an upload lands moments before a tick starts. Without this guard
   * both paths would fetch the audio and POST to scribe twice.
   */
  const inFlightAttachments = new Set<string>();

  /**
   * Apply a surgical note transform under optimistic concurrency (vault#435).
   *
   * The worker's marker/transcript writes are read-modify-write cycles
   * (`getNote` → transform → `updateNote`). Without a precondition, a user
   * edit landing between the read and the write is silently clobbered —
   * the same static-write/stale-read class as vault#208.
   *
   * `transform(note)` returns the surgical update to apply (`content` and/or
   * `metadata`), or `null` when the fresh state means there's nothing to do
   * (e.g. the stub was cleared, or the marker is already present — the
   * idempotency guards from #434 live inside the transform, so they re-run
   * against whatever we re-read). The transform MUST be pure w.r.t. the note
   * it's handed — it's invoked once per read, and re-invoked on the fresh
   * read after a conflict.
   *
   * Policy on conflict (worker = resilient, never crash the sweep):
   *   1. First write conflicts → re-read, re-run the transform against fresh
   *      content, write with the fresh precondition.
   *   2. Second write also conflicts → fall back to a precondition-less write
   *      ONLY when `safeWithoutPrecondition(freshNote)` says the transform is
   *      still safe against the latest content (e.g. the surgical-replace
   *      target is still present, or an append is always-safe). Otherwise
   *      skip + log — better to leave the note as the user last left it than
   *      to blind-overwrite a third concurrent edit.
   *
   * All errors are logged + swallowed: a note-write failure must not mask the
   * attachment-level result we already recorded, nor crash the sweep.
   */
  async function applyNoteTransformWithOC(
    store: Store,
    noteId: string,
    op: string,
    transform: (note: Note) => { content?: string; metadata?: Record<string, unknown> } | null,
    safeWithoutPrecondition: (note: Note) => boolean,
  ): Promise<void> {
    try {
      const note = await store.getNote(noteId);
      if (!note) return;
      // T-476: a skill's body is instructions every connected AI may follow, and only an admin key may change it. A
      // recording anyone attached never writes its words there; the transcript stays on the attachment.
      if (isSkillTags(note.tags, skillTypeNames(store.db)) || hasAppletType(note.tags)) return;
      const update = transform(note);
      if (update === null) return;

      try {
        await store.updateNote(note.id, {
          ...update,
          skipUpdatedAt: true,
          if_updated_at: note.updatedAt,
          skillAuthority: "caller-may-not",
        });
        return;
      } catch (err: any) {
        if (!err || err.code !== "CONFLICT") throw err;
      }

      // Conflict — a user edit landed between read and write. Re-read,
      // re-apply the same surgical transform against the fresh content, and
      // write with the fresh precondition.
      const fresh = await store.getNote(noteId);
      if (!fresh) return;
      if (isSkillTags(fresh.tags, skillTypeNames(store.db)) || hasAppletType(fresh.tags)) return; // it may have become a skill/applet since the first read
      const reUpdate = transform(fresh);
      if (reUpdate === null) return;

      try {
        await store.updateNote(fresh.id, {
          ...reUpdate,
          skipUpdatedAt: true,
          if_updated_at: fresh.updatedAt,
          skillAuthority: "caller-may-not",
        });
        return;
      } catch (err: any) {
        if (!err || err.code !== "CONFLICT") throw err;
      }

      // Double conflict (a third edit raced the retry). Last resort: apply
      // without a precondition ONLY if the transform is still safe against
      // the latest content. Otherwise skip — don't clobber the user.
      const latest = await store.getNote(noteId);
      if (!latest) return;
      if (isSkillTags(latest.tags, skillTypeNames(store.db)) || hasAppletType(latest.tags)) return; // as above: never into a skill/applet body
      if (!safeWithoutPrecondition(latest)) {
        logger.error(
          `[transcribe] ${op}: note ${noteId} kept changing under us (double conflict); skipping to avoid clobbering a concurrent edit`,
        );
        return;
      }
      const finalUpdate = transform(latest);
      if (finalUpdate === null) return;
      await store.updateNote(latest.id, {
        ...finalUpdate,
        skipUpdatedAt: true,
        skillAuthority: "caller-may-not",
      });
    } catch (err) {
      logger.error(`[transcribe] ${op}: failed to apply to note ${noteId}:`, err);
    }
  }

  async function processOne(vault: string, attachment: Attachment): Promise<void> {
    // Dedupe: another path (sweep vs hook kick, or a duplicate dispatch)
    // is already working this attachment. Drop — its result is durable
    // in the DB, and the sweep will re-pick anything that truly needs it.
    if (inFlightAttachments.has(attachment.id)) return;
    inFlightAttachments.add(attachment.id);
    try {
      await processOneLocked(vault, attachment);
    } finally {
      inFlightAttachments.delete(attachment.id);
    }
  }

  /**
   * On a terminal failure (maxAttempts exhausted, or audio file missing),
   * record the "unavailable" marker on the note — otherwise the voice memo
   * sits reading "Transcript pending" forever. Only touches the note when
   * `transcribe_stub === true`, clears the stub marker, uses `skipUpdatedAt`
   * so the note's modification time still reflects user intent. Errors
   * are logged and swallowed so a note-write failure doesn't mask the
   * attachment failure we're trying to record.
   *
   * Body policy (finding F — never destroy content):
   *   - Pending marker PRESENT → surgical replace of the pending marker with
   *     the failure marker. The `![[memo]]` embed + any surrounding text
   *     survive. For a segmented attachment (`segment_index` set) this is the
   *     per-part `_Transcript pending (part N)._`; otherwise the bare marker.
   *   - Failure marker ALREADY PRESENT → no-op (idempotent; a double-terminal-
   *     failure must not stack markers).
   *   - Otherwise (pending marker absent — the user edited the note while it
   *     was pending) → APPEND `\n\n` + failure marker to the existing content.
   *     The old code full-replaced the body here, destroying the embed AND the
   *     user's edits. We append instead so nothing is lost. If the content is
   *     empty, the marker alone becomes the body (avoids a leading blank line).
   */
  async function applyFailureMarker(
    store: Store,
    noteId: string,
    segmentIndex: number | undefined,
  ): Promise<void> {
    // Bare markers by default; this segment's `(part N)` markers when the
    // attachment carries a `segment_index` (voice W2). String-search replace
    // targets the FIRST occurrence (a canonical body holds exactly one), and
    // the includes-guard below keeps a repeated terminal failure from stacking.
    const { pending, unavailable, incomplete } = markersFor(segmentIndex);
    // OC-guarded (vault#435): the read-transform-write below is re-run against
    // fresh content on a conflict so a concurrent user edit isn't clobbered.
    // The transform is pure w.r.t. the note it's handed; the stub-set and
    // marker-already-present idempotency guards re-evaluate on the re-read.
    await applyNoteTransformWithOC(
      store,
      noteId,
      "apply-failure-marker",
      (note) => {
        const noteMeta = (note.metadata as Record<string, unknown> | undefined) ?? {};
        if (noteMeta.transcribe_stub !== true) return null;

        let body: string;
        if (note.content.includes(pending)) {
          // Function replacer so the search string is treated literally and the
          // (fixed) failure marker is inserted verbatim.
          body = note.content.replace(pending, () => unavailable);
        } else if (note.content.includes(unavailable) || note.content.includes(incomplete)) {
          // Marker already present (or a partial run's kept words, which say
          // they're incomplete) — nothing to do. Clear the stub and return
          // without rewriting the body so we don't stack markers.
          body = note.content;
        } else {
          body = note.content.length > 0
            ? `${note.content}\n\n${unavailable}`
            : unavailable;
        }
        // Segmented: the stub is SHARED across this note's parts — keep it set
        // so sibling parts still resolve their own slots. Return content only
        // (leave note metadata untouched). Un-segmented: clear the one-shot
        // stub as before (byte-unchanged).
        if (segmentIndex !== undefined) return { content: body };
        const { transcribe_stub: _drop, ...restMeta } = noteMeta;
        return { content: body, metadata: restMeta };
      },
      // Last-resort (double-conflict) safety: only blind-write while the note
      // still carries the stub opt-in. If a racing edit cleared it, the user
      // opted out — skip rather than re-stamp the marker. The body transform
      // itself is non-destructive (surgical replace / no-op / append).
      (note) => ((note.metadata as Record<string, unknown> | undefined)?.transcribe_stub === true),
    );
  }

  /**
   * A partial run on an in-body memo (R3-P2-05): put the words so far in the body, followed by the note that they
   * stop short, in place of the marker (or of the block an earlier partial run wrote, `prior`). A retry's success
   * replaces the whole block with the full text, so nothing is duplicated. Same stub rules as the failure marker.
   */
  async function applyPartialBody(
    store: Store,
    noteId: string,
    segmentIndex: number | undefined,
    words: string,
    prior: string | undefined,
  ): Promise<void> {
    const { pending, unavailable, incomplete } = markersFor(segmentIndex);
    const block = partialBlock(words, incomplete);
    const priorBlock = prior !== undefined ? partialBlock(prior, incomplete) : undefined;
    await applyNoteTransformWithOC(
      store,
      noteId,
      "apply-partial-transcript",
      (note) => {
        const noteMeta = (note.metadata as Record<string, unknown> | undefined) ?? {};
        if (noteMeta.transcribe_stub !== true) return null;
        let body: string;
        if (note.content.includes(block)) body = note.content;
        else if (priorBlock !== undefined && note.content.includes(priorBlock)) body = note.content.replace(priorBlock, () => block);
        else if (note.content.includes(pending)) body = note.content.replace(pending, () => block);
        else if (note.content.includes(unavailable)) body = note.content.replace(unavailable, () => block);
        // Kept words the user has since edited: leave them be.
        else if (note.content.includes(incomplete)) body = note.content;
        else body = note.content.length > 0 ? `${note.content}\n\n${block}` : block;
        if (segmentIndex !== undefined) return { content: body };
        const { transcribe_stub: _drop, ...restMeta } = noteMeta;
        return { content: body, metadata: restMeta };
      },
      (note) => ((note.metadata as Record<string, unknown> | undefined)?.transcribe_stub === true),
    );
  }

  /** The body of the attachment's transcript note, when there is one. */
  async function savedTranscriptBody(store: Store, attachment: Attachment): Promise<string | undefined> {
    const note = await store.getNoteByPath(transcriptPathFor(attachment.path));
    return note?.content;
  }

  /**
   * On a terminal failure for an attachment with `transcribe_origin: "auto"`,
   * write (or update) a `<attachment-path>.transcript.md` note with
   * `transcript_status: failed` so the user has a queryable record of the
   * failure and a target for the retry endpoint. Best-effort: any error
   * materializing the transcript note is logged, never propagated — the
   * attachment metadata write is the durable record of failure.
   */
  async function writeFailureTranscriptNote(
    store: Store,
    attachment: Attachment,
    errMsg: string,
    errorCode: string | undefined,
    durationMs: number | undefined,
    keepBody = false,
  ): Promise<void> {
    try {
      // After a partial run the note already holds the words so far (cleaned, perhaps edited): keep its body.
      const kept = keepBody ? await savedTranscriptBody(store, attachment) : undefined;
      await upsertTranscriptNote(store, {
        attachmentPath: attachment.path,
        attachmentId: attachment.id,
        attachmentNoteId: attachment.noteId,
        status: "failed",
        ...(kept !== undefined ? { text: kept } : {}),
        error: errorCode ? `${errorCode}: ${errMsg}` : errMsg,
        durationMs,
      });
    } catch (err) {
      logger.error(
        `[transcribe] failed to write failure transcript note for attachment ${attachment.id}:`,
        err,
      );
    }
  }

  async function processOneLocked(vault: string, attachment: Attachment): Promise<void> {
    const store = opts.getStore(vault);
    // Re-read metadata — the in-memory `attachment` may be stale (the hook
    // path hands us the row from just after insert; a concurrent completion
    // in another path may have already flipped status). Skip if not pending.
    const fresh = (await store.getAttachment(attachment.id)) ?? attachment;
    const meta: PendingMeta = { ...(fresh.metadata ?? {}) };
    if (meta.transcribe_status !== "pending") return;

    const attempts = (meta.transcribe_attempts as number | undefined) ?? 0;
    // T-701 C5: an earlier run saved partial words. Until a run succeeds, no failure (and no partial that got less
    // far) replaces them.
    const hasSavedPartial = meta.transcribe_partial === true && typeof meta.transcript === "string";
    // Whether to materialize a transcript note (vault#353 auto-transcribe path)
    // vs. the legacy stub-patching path (Lens flow). Auto-write notes also
    // surface failures so the user can retry from the transcript note.
    const isAutoOrigin = meta.transcribe_origin === "auto";
    // T-641: the uploader's skill standing, stamped on the attachment by the door at upload (never from the caller's
    // body). It governs this attachment's own status writes; note body writes above always pass "caller-may-not", so a
    // recording never writes into a skill's instructions.
    const attSkillAuthority = meta.transcribe_skill_authority === "caller-may" ? "caller-may" as const : "caller-may-not" as const;
    // A recording on a skill from someone without skill standing (attached before T-641, or before the record became
    // a skill) is not transcribed: mark it failed so it leaves the pending queue (the sweep reads the oldest 50) and
    // the provider is never called for it. This one status write is the server recording its own refusal, so it goes
    // below the door; an admin's retry re-arms it with the admin's standing.
    if (attSkillAuthority === "caller-may-not") {
      const owner = await store.getNote(fresh.noteId);
      const ownerIsSkill = owner ? isSkillTags(owner.tags, skillTypeNames(store.db)) : false;
      const ownerIsApplet = owner ? hasAppletType(owner.tags) : false;
      if (owner && (ownerIsSkill || ownerIsApplet)) {
        const why = ownerIsSkill
          ? "this recording is on a skill; only an admin key may transcribe it (retry with an admin key)"
          : "this recording is on an applet; only an admin key may transcribe it (retry with an admin key)";
        const code = ownerIsSkill ? "skill_needs_admin" : "applet_needs_admin";
        const skillFailMeta: PendingMeta = {
          ...meta,
          transcribe_status: "failed",
          transcribe_error: why,
          transcribe_error_code: code,
        };
        await store.setAttachmentMetadata(attachment.id, skillFailMeta, { skillAuthority: "owner-below-door" });
        // As every auto failure: a failed transcript note, which is where a retry starts from (and keeps it auto).
        if (isAutoOrigin) await writeFailureTranscriptNote(store, attachment, why, code, undefined, hasSavedPartial);
        await emitAttachmentTranscribedEvent({
          store,
          vault,
          attachment: fresh,
          meta: skillFailMeta,
          status: "failed",
          note: owner,
        });
        return;
      }
    }
    // Voice W2: when this attachment is one segment of a longer recording
    // (client-set `segment_index`), the legacy in-body path targets this
    // part's markers instead of the bare ones. Undefined for un-segmented
    // attachments — byte-unchanged behavior. Only the legacy path consults it;
    // the auto/transcript-note path is untouched (segments are a memo concern).
    const segmentIndex = segmentIndexOf(meta);

    // Honor backoff — we re-check here in case another tick queued this
    // attachment between the listing and now.
    if (meta.transcribe_backoff_until) {
      const until = Date.parse(String(meta.transcribe_backoff_until));
      if (Number.isFinite(until) && until > Date.now()) return;
    }

    const assetsRoot = opts.resolveAssetsDir(vault);
    const filePath = confineAssetPath(assetsRoot, attachment.path);
    if (!filePath || !existsSync(filePath)) {
      // Audio gone — nothing to transcribe. Mark failed so we don't loop.
      const missingMeta: PendingMeta = {
        ...meta,
        transcribe_status: "failed",
        transcribe_error: "audio file not found",
        transcribe_error_code: "audio_missing",
      };
      await store.setAttachmentMetadata(attachment.id, missingMeta, { skillAuthority: attSkillAuthority });
      if (isAutoOrigin) {
        await writeFailureTranscriptNote(store, attachment, "audio file not found", undefined, undefined, hasSavedPartial);
      } else {
        await applyFailureMarker(store, attachment.noteId, segmentIndex);
      }
      await emitAttachmentTranscribedEvent({
        store,
        vault,
        attachment: fresh,
        meta: missingMeta,
        status: "failed",
      });
      return;
    }

    // Resolve effective diarization intent (T-701 C6 §4.1):
    //   - Attachment explicit `"off"` → never diarize.
    //   - Attachment explicit `"wanted"` → want diarization (pass `diarize: true`
    //     when engine supports it; keep `"wanted"` when it cannot).
    //   - Otherwise consult vault setting `transcription.diarize` (default `false`):
    //     - `true` → want diarization (`diarize: true` or `"wanted"`).
    //     - `"auto"` → diarize iff engine supports it (never `"wanted"`).
    //     - `false` / unset → do not diarize.
    const providerCanDiarize =
      typeof provider.supportsDiarize === "boolean"
        ? provider.supportsDiarize
        : engineSupportsDiarize(provider.name);
    const vaultDiarize = opts.getTranscriptionDiarize?.(vault);
    let wantDiarize = false;
    let diarizeExplicitlyWanted = false;
    if (meta.transcribe_diarize === "off") {
      wantDiarize = false;
    } else if (meta.transcribe_diarize === "wanted") {
      wantDiarize = true;
      diarizeExplicitlyWanted = true;
    } else if (meta.transcribe_diarize === "auto") {
      // The upload asked for "auto" itself: diarize iff the engine can, whatever the vault says.
      wantDiarize = providerCanDiarize;
    } else if (vaultDiarize === true) {
      wantDiarize = true;
      diarizeExplicitlyWanted = true;
    } else if (meta.transcribe_diarize === "done" && vaultDiarize !== false) {
      // A retry of a row that got speakers asks a capable engine again, but is not an
      // explicit request: an incapable engine does not mark it "wanted".
      wantDiarize = providerCanDiarize;
    } else if (vaultDiarize === "auto") {
      wantDiarize = providerCanDiarize;
    }
    const passDiarizeToProvider = wantDiarize && providerCanDiarize;

    // Fetch context predicates for this vault. Errors are logged inside
    // fetchContextEntries — we always have a payload (possibly empty) to
    // pass through, so a bad predicate doesn't block transcription.
    let context: ContextPayload | null = null;
    const predicates = opts.getContextPredicates?.(vault);
    if (predicates && predicates.length) {
      context = await fetchContextEntries(store, predicates, logger);
    }

    let scribeResult: {
      text: string;
      durationMs: number;
      audioSeconds: number | null;
      model: string | null;
      language?: string;
      segments?: TranscriptSegment[];
      speakers?: string[];
      partial?: boolean;
      partialError?: string;
      partialErrorCode?: string;
      partialSeconds?: number;
    };
    try {
      // Pass the stored audio file path directly to the provider (T-701 C5) so
      // multi-hour recordings are never buffered twice in RAM (ffmpeg reads
      // from disk; HTTP streams via `Bun.file`). Any race deleting the file
      // between existsSync and provider open is handled as a retriable error.
      // The worker owns wall-clock timing (`durationMs`) and metadata updates.
      const startedAt = Date.now();
      // Uploads record the length as `duration_ms` (routes.ts attachment metadata); it scales the http timeout.
      const durationMs = meta.duration_ms;
      const audioDurationSec =
        typeof durationMs === "number" && Number.isFinite(durationMs) && durationMs > 0
          ? durationMs / 1000
          : undefined;
      const result = await runInTranscriptionScope(scope, () =>
        provider.transcribe({
          audioPath: filePath,
          filename: attachment.path.split("/").pop() ?? "audio",
          mimeType: attachment.mimeType,
          context,
          ...(passDiarizeToProvider ? { diarize: true } : {}),
          ...(audioDurationSec !== undefined ? { audioDurationSec } : {}),
          onProgress: async (progress) => {
            if (stopped) return;
            try {
              const latest = await store.getAttachment(attachment.id);
              const latestMeta: PendingMeta = {
                ...((latest?.metadata as PendingMeta | undefined) ?? meta),
              };
              if (latestMeta.transcribe_status !== "pending") return;
              latestMeta.transcribe_progress = { done: progress.done, of: progress.of };
              await store.setAttachmentMetadata(attachment.id, latestMeta, {
                skillAuthority: attSkillAuthority,
              });
            } catch (err) {
              logger.error(
                `[transcribe] failed to persist progress for attachment ${attachment.id}:`,
                err,
              );
            }
          },
        }),
      );
      const rawAudioSeconds = result.audioSeconds ?? result.duration;
      const audioSeconds =
        typeof rawAudioSeconds === "number" && Number.isFinite(rawAudioSeconds) && rawAudioSeconds >= 0
          ? rawAudioSeconds
          : null;
      const reportedModel = result.model?.trim() || provider.model?.trim() || null;
      scribeResult = {
        text: result.text,
        durationMs: Date.now() - startedAt,
        audioSeconds,
        model: reportedModel,
        ...(result.language ? { language: result.language } : {}),
        ...(result.segments && result.segments.length > 0 ? { segments: result.segments } : {}),
        ...(result.speakers && result.speakers.length > 0 ? { speakers: result.speakers } : {}),
        ...(result.partial
          ? {
              partial: true,
              partialError: result.partialError,
              partialErrorCode: result.partialErrorCode,
              partialSeconds: result.partialSeconds,
            }
          : {}),
      };
    } catch (err) {
      // Stopped while the provider worked (its subprocess killed by stop()): write nothing, the attachment stays
      // pending for the next start; the store may be closed now.
      if (stopped) return;
      const errMsg = err instanceof Error ? err.message : String(err);
      const apiErr = err instanceof TranscriptionError ? err : null;
      const errorCode =
        apiErr?.code ??
        (apiErr?.httpStatus !== undefined ? `http_${apiErr.httpStatus}` : "transcription_error");
      // A non-retriable provider error (a 4xx the operator must fix — no
      // provider configured, bad auth) is terminal immediately. Re-POSTing the
      // same audio would keep failing; retries don't help. This is the
      // "graceful first-boot path" from design Q5.
      const nonRetriable = apiErr !== null && !apiErr.retriable;
      const nextAttempts = attempts + 1;
      const terminal = nonRetriable || nextAttempts >= maxAttempts;

      if (terminal) {
        if (nonRetriable) {
          logger.error(`[transcribe] non-retriable provider error on attachment ${attachment.id} (status ${apiErr!.httpStatus ?? "n/a"}${apiErr!.code ? `, ${apiErr!.code}` : ""}):`, errMsg);
        } else {
          logger.error(`[transcribe] giving up on attachment ${attachment.id} after ${nextAttempts} attempts:`, errMsg);
        }
        const failedMeta: PendingMeta = {
          ...meta,
          transcribe_status: "failed",
          transcribe_attempts: nextAttempts,
          transcribe_error: errMsg,
          transcribe_error_code: errorCode,
          ...(diarizeExplicitlyWanted ? { transcribe_diarize: "wanted" } : {}),
        };
        delete failedMeta.transcribe_progress;
        await store.setAttachmentMetadata(attachment.id, failedMeta, { skillAuthority: attSkillAuthority });
        if (isAutoOrigin) {
          await writeFailureTranscriptNote(
            store,
            attachment,
            errMsg,
            apiErr?.code,
            undefined,
            hasSavedPartial,
          );
        } else {
          await applyFailureMarker(store, attachment.noteId, segmentIndex);
        }
        // retention=never drops the audio on any terminal state, including
        // failure. The user opted in to "I don't want the audio kept around
        // regardless of outcome" — honor it.
        if (retentionFor(vault) === "never") {
          await releaseRetainedAudio(store, attachment, failedMeta, attSkillAuthority, assetsRoot, logger);
        }
        await emitAttachmentTranscribedEvent({
          store,
          vault,
          attachment: fresh,
          meta: failedMeta,
          status: "failed",
        });
        return;
      }
      // Exponential backoff: 30s, 2m, 8m, ...
      const backoffMs = 30_000 * Math.pow(4, nextAttempts - 1);
      const backoffUntil = new Date(Date.now() + backoffMs).toISOString();
      logger.error(`[transcribe] attachment ${attachment.id} attempt ${nextAttempts} failed; retrying at ${backoffUntil}:`, errMsg);
      const retryMeta: PendingMeta = {
        ...meta,
        transcribe_status: "pending",
        transcribe_attempts: nextAttempts,
        transcribe_backoff_until: backoffUntil,
        transcribe_error: errMsg,
        transcribe_error_code: errorCode,
      };
      delete retryMeta.transcribe_progress;
      await store.setAttachmentMetadata(attachment.id, retryMeta, { skillAuthority: attSkillAuthority });
      return;
    }

    if (stopped) return; // as above: no write after stop()
    const {
      text: rawTranscript,
      durationMs,
      audioSeconds,
      model: modelId,
      language,
      segments,
      speakers: resultSpeakers,
      partial,
      partialError,
      partialErrorCode,
      partialSeconds,
    } = scribeResult;

    // An explicit diarize:false keeps the body plain even if the engine labelled speakers.
    const speakerTurns = meta.transcribe_diarize === "off" ? null : formatSpeakerTurns(segments);

    // Optional post-transcription cleanup pass (T-701 C4, default OFF on a box).
    // Cleaned text is verified by the deterministic faithfulness guard and
    // written to the note body; raw words ALWAYS remain in attachment
    // `metadata.transcript`. Any error or guard rejection falls back to raw.
    // When speaker turns were formatted from diarized segments, preserve the
    // turn layout verbatim in the note body (raw words remain on `metadata.transcript`).
    const cleanupOutcome =
      !speakerTurns && opts.cleanup?.url
        ? await cleanupTranscript(rawTranscript, {
            ...opts.cleanup,
            fetchImpl: opts.cleanup.fetchImpl ?? fetchImpl,
            signal: cleanupAbort.signal,
            logger: { warn: (...args) => logger.error(...args) },
          })
        : { text: speakerTurns ?? rawTranscript, raw: rawTranscript, cleaned: false };
    if (stopped) return;
    const noteBodyText = cleanupOutcome.text;
    const transcribeCleaned = cleanupOutcome.cleaned;
    const transcribeEngine = normalizeTranscriptionEngine(provider.name) ?? provider.name;

    // Partial transcription (T-701 C5): a later window failed all retry attempts
    // after earlier windows succeeded. End the job cleanly while preserving the
    // words transcribed so far — never discard an hour of words because the
    // last window failed. Keeps status "failed" so audio_retention=until_transcribed
    // retains the audio and the user can retry later.
    if (partial) {
      let partialBodyWords: string | undefined;
      const errMsg = partialError ?? "transcription ended partially after window failure";
      const errCode = partialErrorCode ?? "partial_transcription";
      logger.error(`[transcribe] attachment ${attachment.id} ended partially (${errCode}):`, errMsg);
      // A retry that covers less audio than the run before it keeps the earlier run's words and fields (by seconds
      // covered, or by length when either run didn't say); only the status and the error are this attempt's. One that
      // covers as much or more replaces them, as a success would, including the transcript note's body.
      const savedSeconds = meta.transcribe_partial_seconds;
      const keepSaved =
        hasSavedPartial &&
        (typeof savedSeconds === "number" && typeof partialSeconds === "number"
          ? savedSeconds > partialSeconds
          : (meta.transcript as string).length > rawTranscript.length);

      if (isAutoOrigin) {
        try {
          await upsertTranscriptNote(store, {
            attachmentPath: attachment.path,
            attachmentId: attachment.id,
            attachmentNoteId: attachment.noteId,
            status: "failed",
            text: keepSaved
              ? ((await savedTranscriptBody(store, attachment)) ?? (meta.transcript as string))
              : noteBodyText,
            error: `${errCode}: ${errMsg}`,
            durationMs: keepSaved ? meta.transcribe_duration_ms : durationMs,
          });
        } catch (err) {
          logger.error(
            `[transcribe] failed to write partial transcript note for attachment ${attachment.id}:`,
            err,
          );
        }
      } else {
        // An in-body memo keeps the words so far in its body, with a note that
        // they stop short (R3-P2-05). The block written is remembered
        // (`transcribe_partial_body`) so a retry replaces it whole, never
        // duplicating it. A shorter retry leaves the earlier block as it is.
        const priorWords = typeof meta.transcribe_partial_body === "string" ? meta.transcribe_partial_body : undefined;
        const words = keepSaved ? (priorWords ?? (meta.transcript as string)) : noteBodyText;
        await applyPartialBody(store, attachment.noteId, segmentIndex, words, priorWords);
        partialBodyWords = words;
      }

      const partialMeta: PendingMeta = {
        ...meta,
        ...(keepSaved
          ? {}
          : {
              transcribe_duration_ms: durationMs,
              transcribe_audio_seconds: audioSeconds,
              transcribe_engine: transcribeEngine,
              transcribe_model: modelId,
              transcribe_cleaned: transcribeCleaned,
              transcript: rawTranscript,
              ...(partialSeconds !== undefined ? { transcribe_partial_seconds: partialSeconds } : {}),
            }),
        transcribe_status: "failed",
        transcribe_partial: true,
        transcribe_attempts: attempts + 1,
        transcribe_error: errMsg,
        transcribe_error_code: errCode,
        ...(diarizeExplicitlyWanted ? { transcribe_diarize: "wanted" } : {}),
      };
      if (!keepSaved && partialSeconds === undefined) delete partialMeta.transcribe_partial_seconds;
      if (partialBodyWords !== undefined) partialMeta.transcribe_partial_body = partialBodyWords;
      if (!keepSaved) {
        // These words replace the saved ones; an earlier run's timings no longer match them.
        delete partialMeta.transcript_segments;
        try {
          await removeSegmentsAttachment({ store, audioAttachment: fresh, skillAuthority: attSkillAuthority });
        } catch (err) {
          logger.error(`[transcribe] failed to remove stale segments attachment for ${attachment.id}:`, err);
        }
      }
      delete partialMeta.transcribe_backoff_until;
      delete partialMeta.transcribe_progress;
      await store.setAttachmentMetadata(attachment.id, partialMeta, { skillAuthority: attSkillAuthority });
      if (retentionFor(vault) === "never") {
        await releaseRetainedAudio(store, attachment, partialMeta, attSkillAuthority, assetsRoot, logger);
      }
      await emitAttachmentTranscribedEvent({
        store,
        vault,
        attachment: fresh,
        meta: partialMeta,
        status: "failed",
      });
      return;
    }

    // Auto-origin success: materialize the transcript note (vault#353). The
    // note's path is `<attachment-path>.transcript.md`, its frontmatter links
    // back to the audio attachment via `transcript_of`.
    if (isAutoOrigin) {
      try {
        await upsertTranscriptNote(store, {
          attachmentPath: attachment.path,
          attachmentId: attachment.id,
          attachmentNoteId: attachment.noteId,
          status: "complete",
          text: noteBodyText,
          durationMs,
        });
      } catch (err) {
        // Note write failure doesn't invalidate the transcript — it's still
        // stored on the attachment row below. Log + continue so retention
        // still applies and the attachment row reflects success.
        logger.error(`[transcribe] failed to write transcript note for attachment ${attachment.id}:`, err);
      }
    } else {
      // Legacy stub-patching path (voice memo flow). Only acts when the note
      // still carries the `transcribe_stub` opt-in — a user edit clearing it
      // before the transcript arrives opts out of the overwrite. OC-guarded
      // (vault#435): re-applied against fresh content on a conflict so a
      // concurrent user edit isn't clobbered.
      //
      // Success replaces whichever of THIS part's markers is present (bare, or
      // `(part N)` when segmented). Built with no `/g` flag so `.replace`
      // swaps only the FIRST match — a canonical capture body holds exactly
      // one marker per part; alternation preserves positional-first semantics
      // (a retried success replaces the failure marker where a first-try
      // success replaced the pending one) so byte-for-byte matching today's
      // un-segmented behavior.
      const { pending, unavailable, incomplete } = markersFor(segmentIndex);
      // A partial run's kept words (R3-P2-05) are replaced whole: the block first, then the bare note if the words
      // were edited since (the note no longer holds once the full text is in).
      const priorPartial = typeof meta.transcribe_partial_body === "string" ? partialBlock(meta.transcribe_partial_body, incomplete) : null;
      const successTarget = new RegExp(
        [...(priorPartial ? [priorPartial] : []), pending, unavailable, incomplete].map(escapeRegExp).join("|"),
      );
      await applyNoteTransformWithOC(
        store,
        attachment.noteId,
        "apply-transcript",
        (note) => {
          const noteMeta = (note.metadata as Record<string, unknown> | undefined) ?? {};
          if (noteMeta.transcribe_stub !== true) return null;
          // Body policy (finding F — never destroy content):
          //   - pending OR failure marker present → surgical replace in place.
          //     The embed + surrounding capture body survive.
          //   - neither present (user edited the note while pending) → APPEND
          //     the transcript instead of full-replacing the body, so the
          //     user's edits + the `![[memo]]` embed are preserved. The old
          //     code full-replaced here, which destroyed both.
          let body: string;
          if (successTarget.test(note.content)) {
            // Function replacer, NOT a string — speech-to-text is arbitrary
            // user content, and String.replace treats `$&`, `$\``, `$'`,
            // `$1`-`$9` as special patterns in a string replacement. A
            // transcript containing `$&` would otherwise inject the matched
            // marker text into the body. `() => noteBodyText` returns the text
            // verbatim.
            body = note.content.replace(successTarget, () => noteBodyText);
          } else {
            body = note.content.length > 0
              ? `${note.content}\n\n${noteBodyText}`
              : noteBodyText;
          }
          // Segmented: the stub is SHARED across this note's parts — keep it
          // set so sibling parts still resolve their own slots. Return content
          // only (leave note metadata untouched). Un-segmented: clear the
          // one-shot stub as before (byte-unchanged).
          if (segmentIndex !== undefined) return { content: body };
          const { transcribe_stub: _drop, ...restMeta } = noteMeta;
          return { content: body, metadata: restMeta };
        },
        // Last-resort (double-conflict) safety: only blind-write while the
        // stub opt-in survives. A racing edit that cleared it opts out.
        (note) => ((note.metadata as Record<string, unknown> | undefined)?.transcribe_stub === true),
      );
    }

    // Store timed segments as a derived `<audio path>.transcript.json` attachment
    // on the same note when the engine produced them (T-701 C6 §4.2).
    let segmentsPointer: TranscriptSegmentsPointer | undefined;
    if (segments && segments.length > 0) {
      const speakers = collectSpeakers(segments, resultSpeakers);
      try {
        const res = await upsertSegmentsAttachment({
          store,
          vault,
          assetsRoot,
          audioAttachment: fresh,
          filePayload: {
            version: 1,
            engine: transcribeEngine,
            model: modelId,
            text: rawTranscript,
            duration: audioSeconds,
            language: language ?? null,
            segments,
            speakers,
          },
          skillAuthority: attSkillAuthority,
        });
        segmentsPointer = res.pointer;
      } catch (err) {
        logger.error(`[transcribe] failed to persist segments attachment for ${attachment.id}:`, err);
      }
    }

    // Always record the raw transcript + canonical metadata contract (T-701 C4)
    // on the attachment, even if the note already moved on.
    const doneMeta: PendingMeta = {
      ...meta,
      transcribe_status: "done",
      transcribe_attempts: attempts + 1,
      transcribe_done_at: new Date().toISOString(),
      transcribe_duration_ms: durationMs,
      transcribe_audio_seconds: audioSeconds,
      transcribe_engine: transcribeEngine,
      transcribe_model: modelId,
      transcribe_cleaned: transcribeCleaned,
      transcript: rawTranscript,
      ...(language ? { transcribe_language: language } : {}),
      ...(segmentsPointer ? { transcript_segments: segmentsPointer } : {}),
    };
    if (!segmentsPointer) {
      // A run without segments (a retry on another engine, or a failed segments write)
      // must not keep pointing at an earlier run's timings and speakers.
      delete doneMeta.transcript_segments;
      try {
        await removeSegmentsAttachment({ store, audioAttachment: fresh, skillAuthority: attSkillAuthority });
      } catch (err) {
        logger.error(`[transcribe] failed to remove stale segments attachment for ${attachment.id}:`, err);
      }
    }
    if (!language) delete doneMeta.transcribe_language;
    // "done" only when speakers actually came back; an engine that ignored the
    // request leaves "wanted" for an enricher (T-701 C6 §4.1).
    // Speakers nobody asked for (an engine that diarizes by default) keep an explicit "off".
    const diarizeState = meta.transcribe_diarize === "off"
      ? "off"
      : collectSpeakers(segments, resultSpeakers).length > 0
      ? "done"
      : diarizeExplicitlyWanted
        ? "wanted"
        : meta.transcribe_diarize === "auto"
          ? "auto"
          : undefined;
    if (diarizeState === undefined) delete doneMeta.transcribe_diarize;
    else doneMeta.transcribe_diarize = diarizeState;
    delete doneMeta.transcribe_backoff_until;
    delete doneMeta.transcribe_error;
    delete doneMeta.transcribe_error_code;
    delete doneMeta.transcribe_progress;
    delete doneMeta.transcribe_partial;
    delete doneMeta.transcribe_partial_seconds;
    delete doneMeta.transcribe_partial_body;
    await store.setAttachmentMetadata(attachment.id, doneMeta, { skillAuthority: attSkillAuthority });

    // Retention: drop the file but keep the row so the transcript stays
    // addressable. "until_transcribed" and "never" both unlink on success.
    const retention = retentionFor(vault);
    if (retention === "until_transcribed" || retention === "never") {
      await releaseRetainedAudio(store, attachment, doneMeta, attSkillAuthority, assetsRoot, logger);
    }

    await emitAttachmentTranscribedEvent({
      store,
      vault,
      attachment: fresh,
      meta: doneMeta,
      status: "done",
    });
  }

  /**
   * Retention drops the audio but keeps this row, so its transcript stays addressable. The row is marked
   * `file_released`, so it no longer holds the file; the file goes now unless another row still holds it (T-684 0.2),
   * and then it goes with that row's delete.
   */
  async function releaseRetainedAudio(
    store: Store,
    attachment: Attachment,
    written: Record<string, unknown>,
    skillAuthority: SkillAuthority,
    assetsRoot: string,
    logger: { error: (...args: unknown[]) => void },
  ): Promise<void> {
    try {
      await store.setAttachmentMetadata(attachment.id, { ...written, file_released: true }, { skillAuthority });
      const db = (store as { db?: Database }).db;
      if (db) {
        releaseAssetIfUnheld(db, assetsRoot, attachment.path, attachment.id);
        return;
      }
      const others = (await store.getAttachmentsByPath(attachment.path))
        .filter((a) => a.id !== attachment.id && a.metadata?.file_released !== true);
      if (others.length === 0) removeAssetFile(assetsRoot, attachment.path);
    } catch (err) {
      logger.error(`[transcribe] retention unlink failed for ${attachment.path}:`, err);
    }
  }

  async function tick(): Promise<number> {
    let processed = 0;
    for (const vault of opts.vaultList()) {
      if (stopped) return processed; // no vault opened after stop()
      const store = opts.getStore(vault);
      let pending: Attachment[];
      try {
        pending = await store.listAttachmentsByTranscribeStatus("pending", 50);
      } catch (err) {
        logger.error(`[transcribe] list failed for vault "${vault}":`, err);
        continue;
      }

      for (const attachment of pending) {
        if (stopped) return processed;
        // Backoff gate — skip without touching.
        const meta = (attachment.metadata as PendingMeta | undefined) ?? {};
        if (meta.transcribe_backoff_until) {
          const until = Date.parse(String(meta.transcribe_backoff_until));
          if (Number.isFinite(until) && until > Date.now()) continue;
        }
        try {
          await processOne(vault, attachment);
          processed++;
        } catch (err) {
          logger.error(`[transcribe] unexpected error on attachment ${attachment.id}:`, err);
        }
      }
    }
    return processed;
  }

  function schedule(): void {
    if (stopped) return;
    timer = setTimeout(() => {
      inflight = tick().catch((err) => {
        logger.error("[transcribe] tick error:", err);
      }).then(() => {
        schedule();
      });
    }, pollMs);
  }

  schedule();

  // Optional one-time startup boot probe (T-701 Slice C1): runs inside `scope`
  // so `stop()` kills any in-flight probe subprocess cleanly. Uploads arriving
  // while `starting` queue as `pending` and wait inside `provider.transcribe()`
  // until the probe settles; once ready, run a tick to catch anything queued
  // before boot.
  type BootProbable = {
    startBootProbe: () => Promise<{ ok: boolean; code?: string; reason?: string; fixCommand?: string; unproven?: string }>;
  };
  if (opts.runBootProbe && typeof (provider as unknown as Partial<BootProbable>).startBootProbe === "function") {
    bootProbeInflight = runInTranscriptionScope(scope, () =>
      (provider as unknown as BootProbable).startBootProbe(),
    )
      .then((res) => {
        if (stopped) return;
        opts.onBootProbeSettled?.(res);
        if (res.ok) {
          inflight = inflight
            .then(() => (stopped ? undefined : tick().then(() => {})))
            .catch((err) => {
              logger.error("[transcribe] post-probe tick error:", err);
            });
        }
      })
      .catch((err) => {
        if (stopped) return;
        logger.error("[transcribe] boot probe error:", err);
      });
  }

  async function kick(vault: string, attachment: Attachment): Promise<void> {
    if (stopped) return;
    try {
      await processOne(vault, attachment);
    } catch (err) {
      logger.error(`[transcribe] kick error on attachment ${attachment.id}:`, err);
    }
  }

  return {
    async stop() {
      stopped = true;
      if (timer) { clearTimeout(timer); timer = null; }
      // A local provider's subprocess would otherwise run on until its timeout (600 s), or start after this.
      cancelTranscriptionScope(scope);
      cleanupAbort.abort();
      await Promise.allSettled([inflight, bootProbeInflight]);
    },
    tick,
    kick,
  };
}

/**
 * Wire the transcription worker up as an `attachment:created` hook. This
 * is the event-driven fast path — when a new attachment is inserted with
 * `transcribe_status = "pending"`, the hook fires within a microtask and
 * the worker begins processing without waiting for the next sweep.
 *
 * `resolveVault(store)` maps the store handle delivered to the hook back
 * to its vault name (needed so the worker can resolve the assets dir,
 * retention policy, and context predicates). Returns an unregister
 * function so tests can tear down cleanly.
 */
export function registerTranscriptionHook(
  registry: HookRegistry,
  worker: TranscriptionWorker,
  resolveVault: (store: Store) => string | undefined,
  logger: { error: (...args: unknown[]) => void } = console,
): () => void {
  return registry.onAttachment({
    name: "transcription-kickoff",
    event: "created",
    when: (att) => {
      // Only "created" payloads reach this predicate (we don't subscribe
      // to "deleted"), so `metadata` is populated. The union widening
      // post-deletion-events just means we narrow here defensively.
      const meta = (att as Attachment).metadata as { transcribe_status?: string } | undefined;
      return meta?.transcribe_status === "pending";
    },
    handler: async (payload, store) => {
      const attachment = payload as Attachment;
      const vault = resolveVault(store);
      if (!vault) {
        logger.error(
          `[transcribe] could not resolve vault for attachment ${attachment.id}; sweep will pick it up`,
        );
        return;
      }
      await worker.kick(vault, attachment);
    },
  });
}

/**
 * Re-export the structured provider error so tests + callers can
 * `instanceof`-check for terminal-failure semantics. The HTTP engine lives in
 * `src/transcription/providers/http.ts` behind the `TranscriptionProvider` seam.
 */
export { TranscriptionError };
