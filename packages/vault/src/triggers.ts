/**
 * Generic webhook trigger system.
 *
 * Replaces the hardcoded tts-hook and transcription-hook with a declarative
 * config-driven approach. Each trigger defines a predicate (tags, content,
 * metadata) and an action (webhook URL + send/response modes). When a note
 * mutation matches, the trigger fires a webhook and applies the response.
 *
 * ## Two-phase marker discipline (inherited from the old hooks)
 *
 *   1. On entry: write `metadata.<trigger_name>_pending_at = <now>`.
 *      The predicate checks `missing_metadata` which includes the pending
 *      and rendered markers, so a concurrent update cannot start a second run.
 *   2. On success: replace `_pending_at` with `_rendered_at` and apply the
 *      webhook response (content, metadata, attachments).
 *   3. On failure: leave `_pending_at` set. Manual recovery required.
 *
 * ## Send modes
 *
 *   - `json` (default): POST `{ trigger, event, note }` as JSON.
 *     Response: `{ content?, metadata?, attachments? }`.
 *   - `attachment` (DEPRECATED — kept until 1.0): Read the first audio
 *     attachment, POST as multipart/form-data. Response: `{ text }` (Whisper
 *     API shape). Written to note.content. Use `transcription.engine: http`
 *     plus the `attachment.transcribed` trigger event instead.
 *   - `content`: POST `{ input: note.content }` as JSON (OpenAI TTS shape).
 *     Response: binary audio bytes. Saved to assets + attachment.
 */

import { join } from "path";
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "fs";
import crypto from "node:crypto";
import type { Note, Store, Attachment } from "../core/src/types.ts";
import type {
  AttachmentTranscribedEvent,
  HookRegistry,
  HookEvent,
  NoteHookPayload,
} from "../core/src/hooks.ts";
import { matchesOperator } from "../core/src/query-operators.ts";
import { filterAttachmentsForDisplay } from "../core/src/transcription/segments.ts";
import type { TriggerConfig, TriggerWhen } from "./config.ts";
import { canonicalAssetPath, confineAssetPath, mayAttachPath } from "./asset-paths.ts";
import type { StoredTrigger } from "../core/src/triggers-store.ts";
import { getVaultNameForStore } from "./vault-store.ts";
import { assetsDir } from "./routes.ts";
import { appendContextPart, fetchContextEntries, type ContextPayload } from "./context.ts";
import { offlineFetchInit, outboundAllowed } from "./offline.ts";
import { hasAppletType, isSkillTags, skillTypeNames } from "../core/src/skills.ts";

const DEFAULT_TIMEOUT = 60_000;

/**
 * Build the optional auth headers for a trigger's webhook POST. When
 * `action.auth.bearer` is set we send `Authorization: Bearer <bearer>` (the
 * JWT webhook-auth path, frictionless-channel-setup PR 1). Returns an empty
 * object otherwise — back-compat with webhook URLs carrying a `?secret=`
 * query param, which is unaffected by this.
 */
function buildAuthHeaders(action: TriggerConfig["action"]): Record<string, string> {
  const bearer = action.auth?.bearer;
  return bearer ? { Authorization: `Bearer ${bearer}` } : {};
}

export interface WebhookResponse {
  content?: string;
  metadata?: Record<string, unknown>;
  attachments?: Array<{
    path: string;
    mimeType: string;
    meta?: Record<string, unknown>;
  }>;
  /** If set, the trigger is considered skipped (not failed). */
  skipped_reason?: string;
}

/**
 * Build a HookRegistry predicate from a TriggerWhen config.
 */
export function buildPredicate(when: TriggerWhen, triggerName: string): (note: Note) => boolean {
  const pendingKey = `${triggerName}_pending_at`;
  const renderedKey = `${triggerName}_rendered_at`;

  // Hook dispatcher passes `NoteHookPayload` (Note | DeletedNoteRef). All
  // triggers default to events `["created", "updated"]` so deleted shapes
  // never reach this predicate, but we still type the parameter as Note
  // — narrowing here keeps the rest of the predicate body unchanged.
  return (note: Note) => {
    const meta = note.metadata as Record<string, unknown> | undefined;

    // Always check our own markers (two-phase discipline)
    if (meta?.[pendingKey] || meta?.[renderedKey]) return false;

    // Tag filter
    if (when.tags?.length) {
      if (!when.tags.every((t) => note.tags?.includes(t))) return false;
    }

    // Content filter
    if (when.has_content === true) {
      if (!note.content || !note.content.trim()) return false;
    }
    if (when.has_content === false) {
      if (note.content && note.content.trim().length > 0) return false;
    }

    // Missing metadata filter
    if (when.missing_metadata?.length) {
      for (const key of when.missing_metadata) {
        if (meta?.[key] != null) return false;
      }
    }

    // Has metadata filter
    if (when.has_metadata?.length) {
      for (const key of when.has_metadata) {
        if (meta?.[key] == null) return false;
      }
    }

    // Value-matched metadata filter (vault#299 Part B). Each field's
    // operator-object is evaluated against the note's live metadata with the
    // SAME engine query-notes uses. ALL fields must match (AND). A malformed
    // operator throws at registration-time validation, not here — by the time
    // the predicate runs the shape is known-good, but we guard defensively so
    // a bad config can never crash the hook dispatch loop (treat as no-match).
    if (when.metadata) {
      for (const [field, opObj] of Object.entries(when.metadata)) {
        try {
          if (!matchesOperator(field, meta?.[field], opObj)) return false;
        } catch {
          return false;
        }
      }
    }

    return true;
  };
}

/**
 * Evaluate a trigger's `when` predicate for an `attachment.transcribed` event.
 * Matches tag/content predicates against the owning note and metadata
 * predicates against the note's metadata plus the event's fields under an
 * `event.` prefix (`event.status`, `event.source`, `event.transcribe_diarize`,
 * `event.mime_type`, `event.audio_seconds`), so they never shadow a note's own
 * `status` or `source`. Unlike note-mutation
 * triggers, does NOT gate on note-level `_pending_at`/`_rendered_at` markers
 * so retries and multiple attachments on the same note still fire.
 */
function matchesTranscribedWhen(
  note: Note,
  event: AttachmentTranscribedEvent,
  when: TriggerWhen,
): boolean {
  if (when.tags?.length) {
    if (!when.tags.every((t) => note.tags?.includes(t))) return false;
  }
  if (when.has_content === true) {
    if (!note.content || !note.content.trim()) return false;
  }
  if (when.has_content === false) {
    if (note.content && note.content.trim().length > 0) return false;
  }

  const combinedMeta: Record<string, unknown> = {
    ...((note.metadata as Record<string, unknown> | undefined) ?? {}),
    "event.status": event.status,
    "event.transcribe_diarize": event.transcribe_diarize,
    "event.mime_type": event.mime_type,
    "event.audio_seconds": event.audio_seconds,
    "event.source": event.source,
  };

  if (when.missing_metadata?.length) {
    for (const key of when.missing_metadata) {
      if (combinedMeta[key] != null) return false;
    }
  }
  if (when.has_metadata?.length) {
    for (const key of when.has_metadata) {
      if (combinedMeta[key] == null) return false;
    }
  }
  if (when.metadata) {
    for (const [field, opObj] of Object.entries(when.metadata)) {
      try {
        if (!matchesOperator(field, combinedMeta[field], opObj)) return false;
      } catch {
        return false;
      }
    }
  }
  return true;
}

// ---------------------------------------------------------------------------
// Dispatch helpers — one per send mode
// ---------------------------------------------------------------------------

const AUDIO_MIME_TYPES = new Set(["audio/wav", "audio/mpeg", "audio/mp4", "audio/ogg", "audio/webm"]);

/** Resolve the assets directory for a store. */
function resolveAssetsDir(store: Store): string {
  const vaultName = getVaultNameForStore(store as never);
  return assetsDir(vaultName ?? "default");
}

/** Find the first audio attachment for a note and return its absolute path. */
function findAudioAttachment(
  attachments: Attachment[],
  assetsRoot: string,
): { attachment: Attachment; filePath: string } | null {
  for (const att of attachments) {
    if (!AUDIO_MIME_TYPES.has(att.mimeType)) continue;
    const filePath = confineAssetPath(assetsRoot, att.path);
    if (filePath && existsSync(filePath)) {
      return { attachment: att, filePath };
    }
  }
  return null;
}

/** Save binary audio to the assets dir, return relative path + MIME. */
function saveAudioToAssets(
  assetsRoot: string,
  audio: Buffer,
  contentType: string,
): { relativePath: string; mimeType: string } {
  const ext = contentType.includes("ogg") ? ".ogg"
    : contentType.includes("mpeg") ? ".mp3"
    : contentType.includes("wav") ? ".wav"
    : contentType.includes("mp4") ? ".m4a"
    : ".ogg"; // default to ogg

  const date = new Date().toISOString().split("T")[0]!;
  const dir = join(assetsRoot, date);
  mkdirSync(dir, { recursive: true });

  const filename = `${Date.now()}-${crypto.randomUUID()}${ext}`;
  const filePath = join(dir, filename);
  writeFileSync(filePath, audio);

  return {
    relativePath: `${date}/${filename}`,
    mimeType: contentType || "audio/ogg",
  };
}

interface DispatchResult {
  webhookResult: WebhookResponse;
}

/** send=json (default): POST the note as JSON, expect standard webhook response. */
async function dispatchJson(
  url: string,
  trigger: TriggerConfig,
  note: Note,
  attachments: Attachment[],
  existingMeta: Record<string, unknown>,
  hookEvent: HookEvent | undefined,
  context: ContextPayload | null,
  authHeaders: Record<string, string>,
  signal: AbortSignal,
): Promise<DispatchResult> {
  const resp = await fetch(url, {
    ...offlineFetchInit(),
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders },
    body: JSON.stringify({
      trigger: trigger.name,
      event: hookEvent ?? "updated",
      note: {
        id: note.id,
        content: note.content,
        path: note.path,
        tags: note.tags,
        metadata: existingMeta,
        attachments,
        createdAt: note.createdAt,
        updatedAt: note.updatedAt,
      },
      // Inline when include_context is configured and matched anything; the
      // receiver can key off a top-level `context` field without having to
      // parse multipart.
      ...(context && context.entries.length ? { context } : {}),
    }),
    signal,
  });

  if (!resp.ok) {
    throw new Error(`webhook returned ${resp.status}: ${await resp.text().catch(() => "")}`);
  }

  const text = await resp.text();
  return { webhookResult: text ? JSON.parse(text) : {} };
}

/**
 * send=attachment: Read the first audio attachment from the vault assets dir,
 * POST it as multipart/form-data. Expects `{ text }` response (Whisper shape).
 */
async function dispatchAttachment(
  url: string,
  note: Note,
  attachments: Attachment[],
  store: Store,
  context: ContextPayload | null,
  authHeaders: Record<string, string>,
  signal: AbortSignal,
): Promise<DispatchResult> {
  const assetsRoot = resolveAssetsDir(store);
  const audio = findAudioAttachment(attachments, assetsRoot);
  if (!audio) {
    return { webhookResult: { skipped_reason: "no audio attachment found" } };
  }

  const fileBuffer = readFileSync(audio.filePath);
  const filename = audio.attachment.path.split("/").pop() ?? "audio";
  const file = new File([fileBuffer], filename, { type: audio.attachment.mimeType });

  const form = new FormData();
  form.append("file", file);
  if (context) appendContextPart(form, context);

  // multipart boundary is set by fetch from the FormData body; only the auth
  // header is added here (no Content-Type — that would clobber the boundary).
  const resp = await fetch(url, { method: "POST", body: form, headers: authHeaders, signal, ...offlineFetchInit() });
  if (!resp.ok) {
    throw new Error(`webhook returned ${resp.status}: ${await resp.text().catch(() => "")}`);
  }

  const result = await resp.json() as { text?: string };
  const webhookResult: WebhookResponse = {};
  if (result.text) {
    webhookResult.content = result.text;
  }
  return { webhookResult };
}

/**
 * send=content: POST `{ input: note.content, model?, voice? }` as JSON
 * (OpenAI TTS shape). Response is binary audio bytes. Saved as attachment.
 */
async function dispatchContent(
  url: string,
  note: Note,
  store: Store,
  authHeaders: Record<string, string>,
  signal: AbortSignal,
): Promise<DispatchResult> {
  if (!note.content || !note.content.trim()) {
    return { webhookResult: { skipped_reason: "note has no content to synthesize" } };
  }

  const resp = await fetch(url, {
    ...offlineFetchInit(),
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders },
    body: JSON.stringify({ input: note.content }),
    signal,
  });

  if (!resp.ok) {
    throw new Error(`webhook returned ${resp.status}: ${await resp.text().catch(() => "")}`);
  }

  const contentType = resp.headers.get("Content-Type") ?? "audio/ogg";
  const audioBuffer = Buffer.from(await resp.arrayBuffer());
  const assetsRoot = resolveAssetsDir(store);
  const { relativePath, mimeType } = saveAudioToAssets(assetsRoot, audioBuffer, contentType);

  const webhookResult: WebhookResponse = {
    attachments: [{ path: relativePath, mimeType }],
    metadata: {
      ...(resp.headers.get("X-TTS-Provider") ? { tts_provider: resp.headers.get("X-TTS-Provider") } : {}),
      ...(resp.headers.get("X-TTS-Voice") ? { tts_voice: resp.headers.get("X-TTS-Voice") } : {}),
    },
  };
  return { webhookResult };
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

export interface TriggerLogger {
  error: (...args: unknown[]) => void;
  warn?: (...args: unknown[]) => void;
  info?: (...args: unknown[]) => void;
}

export interface RegisterTriggersOptions {
  logger?: TriggerLogger;
  /**
   * When set, the registered handler early-returns unless the firing event's
   * vault (resolved via `getVaultNameForStore(store)`) equals this value.
   * Used by the runtime per-vault trigger system: a trigger registered for
   * vault A never acts on a vault-B note event. `config.yaml` triggers omit
   * this and stay global (fire for every vault). See `registerVaultTrigger`.
   */
  vaultName?: string;
  /**
   * Internal: suppress per-call deprecation warning for `send: "attachment"`
   * when a batch loader (such as `loadVaultTriggers`) emits one summary
   * warning across all loaded triggers for a vault.
   */
  suppressAttachmentSendWarning?: boolean;
}

/**
 * Format the deprecation warning for webhook triggers configured with
 * `send: "attachment"` (T-701 C7 / B20, D11). Kept functional until 1.0;
 * operators should migrate to `transcription.engine: http` plus a JSON
 * trigger on the `attachment.transcribed` event.
 */
export function formatAttachmentSendDeprecationWarning(
  triggerNames: readonly string[],
  vaultName?: string,
): string {
  const scope = vaultName ? ` in vault "${vaultName}"` : "";
  const names = triggerNames.map((n) => `"${n}"`).join(", ");
  return (
    `[triggers] DEPRECATION WARNING: trigger(s) ${names}${scope} use deprecated \`send: "attachment"\` mode ` +
    `(kept for backward compatibility until 1.0). ` +
    `Migrate to the \`http\` transcription engine (\`transcription.engine: http\`) ` +
    `and the \`attachment.transcribed\` trigger event (\`send: "json"\`) instead.`
  );
}

/**
 * Emit a single deprecation warning when one or more configured triggers use
 * `send: "attachment"`. Returns the number of deprecated triggers warned about
 * (0 = silent).
 */
export function warnDeprecatedAttachmentSend(
  triggerNames: readonly string[],
  opts: { vaultName?: string; logger?: Pick<TriggerLogger, "warn"> } = {},
): number {
  if (triggerNames.length === 0) return 0;
  const message = formatAttachmentSendDeprecationWarning(triggerNames, opts.vaultName);
  // A logger without `warn` (the historical `{ error, info? }` shape) still gets the warning, on the console.
  if (opts.logger?.warn) opts.logger.warn(message);
  else console.warn(message);
  return triggerNames.length;
}

/**
 * Register all triggers from config onto a HookRegistry.
 * Returns a cleanup function that unregisters all hooks.
 *
 * `opts.logger` defaults to console. `opts.vaultName`, when set, scopes every
 * registered handler to that vault (early-return on mismatch) — the
 * load-bearing isolation for runtime per-vault triggers. A plain logger object
 * is still accepted as the third arg for back-compat with existing callers.
 */
export function registerTriggers(
  hooks: HookRegistry,
  triggers: TriggerConfig[],
  optsOrLogger: RegisterTriggersOptions | TriggerLogger = {},
): () => void {
  // Back-compat: callers historically passed a bare logger as the 3rd arg.
  // Distinguish it from the new options object by the presence of `error`.
  const opts: RegisterTriggersOptions =
    optsOrLogger && typeof (optsOrLogger as { error?: unknown }).error === "function"
      ? { logger: optsOrLogger as TriggerLogger }
      : (optsOrLogger as RegisterTriggersOptions);
  const logger = opts.logger ?? console;
  const scopedVault = opts.vaultName;
  const unregisters: Array<() => void> = [];
  const deprecatedAttachmentNames: string[] = [];

  for (const trigger of triggers) {
    // Validate webhook URL at registration time so typos fail fast
    try {
      const url = new URL(trigger.action.webhook);
      if (url.protocol !== "http:" && url.protocol !== "https:") {
        logger.error(`[triggers] skipping "${trigger.name}": webhook URL must use http or https (got ${url.protocol})`);
        continue;
      }
    } catch {
      logger.error(`[triggers] skipping "${trigger.name}": invalid webhook URL "${trigger.action.webhook}"`);
      continue;
    }

    const predicate = buildPredicate(trigger.when, trigger.name);
    const events = trigger.events ?? ["created", "updated"];
    const noteEvents = events.filter((e): e is "created" | "updated" => e === "created" || e === "updated");
    const wantsTranscribed = events.includes("attachment.transcribed");
    const pendingKey = `${trigger.name}_pending_at`;
    const renderedKey = `${trigger.name}_rendered_at`;
    const timeout = trigger.action.timeout ?? DEFAULT_TIMEOUT;
    const sendMode = trigger.action.send ?? "json";
    const authHeaders = buildAuthHeaders(trigger.action);

    if (noteEvents.length > 0) {
    const unregister = hooks.onNote({
      name: trigger.name,
      event: noteEvents,
      when: (payload: NoteHookPayload) => {
        // Triggers don't subscribe to "deleted"; if the union ever
        // widens via config, the predicate sees a partial shape that
        // simply doesn't match anything tag/metadata-based and returns
        // false. Safe by construction.
        return predicate(payload as Note);
      },
      handler: async (payload: NoteHookPayload, store: Store, hookEvent?: HookEvent) => {
        // Per-vault scoping (runtime triggers): the process-wide hook registry
        // is shared across every vault, so a trigger registered for vault A
        // would otherwise fire on vault-B note events too. Resolve the firing
        // store's vault and early-return on mismatch. `config.yaml` triggers
        // leave `scopedVault` undefined and stay global. This is the
        // load-bearing isolation check — see the per-vault firing test.
        if (scopedVault !== undefined && getVaultNameForStore(store) !== scopedVault) {
          return;
        }

        // Same shape contract as the predicate — triggers don't
        // subscribe to deleted events, so narrow back to Note.
        const note = payload as Note;
        const existingMeta = (note.metadata as Record<string, unknown> | undefined) ?? {};

        // Handler-side re-check (same race-window protection as the old hooks)
        if (existingMeta[pendingKey] || existingMeta[renderedKey]) return;

        // Offline: a webhook off the machine is not called, and the note is left unclaimed so it fires once the
        // vault runs online again.
        if (!outboundAllowed(trigger.action.webhook)) {
          logger.error(`[trigger:${trigger.name}] offline: not calling ${new URL(trigger.action.webhook).origin} for note ${note.id}`);
          return;
        }

        // T-641 K0 / T-685: a trigger has no admin standing (its webhook answers from outside the vault), so a skill or
        // applet record is never claimed, sent or written; the store would refuse each write anyway. Skipped quietly: not a failure.
        if (note.tags?.length && (isSkillTags(note.tags, store.db ? skillTypeNames(store.db) : undefined) || hasAppletType(note.tags))) {
          logger.info?.(`[trigger:${trigger.name}] skipped admin-protected record ${note.id}: a trigger never writes a skill or applet`);
          return;
        }

        const pendingAt = new Date().toISOString();

        // Phase 1: claim (T-641 K0: triggers never have skill-write standing; store refuses skills).
        try {
          await store.updateNote(note.id, {
            metadata: { ...existingMeta, [pendingKey]: pendingAt },
            skipUpdatedAt: true,
            skillAuthority: "caller-may-not",
          });
        } catch (err) {
          logger.error(`[trigger:${trigger.name}] failed to claim note ${note.id}:`, err);
          throw err;
        }

        // Fire the webhook using the configured send mode
        let webhookResult: WebhookResponse;
        const attachments = await store.getAttachments(note.id);
        // Pre-fetch context once per fire. Predicate errors are logged and
        // the fire continues — context is additive, never blocking.
        const context = trigger.action.include_context?.length
          ? await fetchContextEntries(store, trigger.action.include_context, logger)
          : null;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeout);
        try {
          let result: DispatchResult;
          switch (sendMode) {
            case "attachment":
              result = await dispatchAttachment(trigger.action.webhook, note, attachments, store, context, authHeaders, controller.signal);
              break;
            case "content":
              // send=content is pure TTS (audio out); vault context makes no
              // sense here and would confuse the server contract.
              result = await dispatchContent(trigger.action.webhook, note, store, authHeaders, controller.signal);
              break;
            case "json":
            default:
              result = await dispatchJson(trigger.action.webhook, trigger, note, attachments, existingMeta, hookEvent, context, authHeaders, controller.signal);
              break;
          }
          webhookResult = result.webhookResult;
        } catch (err) {
          logger.error(
            `[trigger:${trigger.name}] webhook failed for note ${note.id}; note left in ${pendingKey} state (manual recovery required):`,
            err,
          );
          throw err;
        } finally {
          clearTimeout(timer);
        }

        // Handle skipped result. We write `_rendered_at` even for skips so the
        // predicate won't re-fire on future note edits — a permanently-skippable
        // note (e.g. code-only content with no speakable text) would otherwise
        // trigger an infinite webhook loop on every update.
        if (webhookResult.skipped_reason) {
          try {
            await store.updateNote(note.id, {
              metadata: {
                ...existingMeta,
                [pendingKey]: undefined,
                [renderedKey]: new Date().toISOString(),
                [`${trigger.name}_skipped_reason`]: webhookResult.skipped_reason,
              },
              skipUpdatedAt: true,
              skillAuthority: "caller-may-not",
            });
          } catch (err) {
            logger.error(`[trigger:${trigger.name}] failed to mark note ${note.id} as skipped:`, err);
          }
          return;
        }

        // Phase 2: apply webhook response and mark as rendered
        try {
          // Add attachments first
          let refusedAttachments = 0;
          if (webhookResult.attachments?.length) {
            const assetsRoot = resolveAssetsDir(store);
            for (const att of webhookResult.attachments) {
              // T-684 0.1: a webhook's answer names a path; it may attach only a file this note already has or one
              // just written (the upload path shape, at most an hour old, on disk: a send=content synthesis is).
              // Any other path, a hidden record's file included, is skipped, logged, and counted on the note.
              const path = typeof att?.path === "string" ? canonicalAssetPath(assetsRoot, att.path) : null;
              const ok = path !== null && typeof att.mimeType === "string" &&
                await mayAttachPath(store, assetsRoot, path, (owner) => owner.id === note.id);
              if (!ok) {
                refusedAttachments++;
                logger.error(`[trigger:${trigger.name}] refused webhook attachment path for note ${note.id}: not a fresh upload or a file of this note`);
                continue;
              }
              // `file_released` is the store's own mark (audio retention let the file go); an answer can't set it.
              let meta = att.meta;
              if (meta && typeof meta === "object" && !Array.isArray(meta)) {
                const { file_released: _released, ...rest } = meta as Record<string, unknown>;
                meta = rest;
              }
              await store.addAttachment(note.id, path, att.mimeType, att.meta ? meta : undefined, { skillAuthority: "caller-may-not" });
            }
          }

          // Read fresh metadata to avoid clobbering concurrent edits
          const fresh = await store.getNote(note.id);
          const freshMeta = (fresh?.metadata as Record<string, unknown> | undefined) ?? existingMeta;
          const { [pendingKey]: _drop, ...restMeta } = freshMeta;

          await store.updateNote(note.id, {
            ...(webhookResult.content !== undefined ? { content: webhookResult.content } : {}),
            metadata: {
              ...restMeta,
              ...(webhookResult.metadata ?? {}),
              // The answer named files the note may not take (T-684): say so, as a skip does, since the note is
              // marked rendered and won't fire again.
              ...(refusedAttachments > 0 ? { [`${trigger.name}_attachments_refused`]: refusedAttachments } : {}),
              [renderedKey]: new Date().toISOString(),
            },
            skipUpdatedAt: true,
            skillAuthority: "caller-may-not",
          });
        } catch (err) {
          logger.error(`[trigger:${trigger.name}] failed to apply webhook result for note ${note.id}:`, err);
          throw err;
        }
      },
    });

    unregisters.push(unregister);
    }

    if (wantsTranscribed && sendMode !== "json") {
      logger.error(
        `[trigger:${trigger.name}] attachment.transcribed posts the event as JSON; send=${sendMode} is not supported, so this trigger skips that event`,
      );
    }
    if (wantsTranscribed && sendMode === "json") {
      const unregisterTranscribed = hooks.onAttachmentTranscribed({
        name: `${trigger.name}:attachment.transcribed`,
        handler: async (event: AttachmentTranscribedEvent, store: Store) => {
          if (scopedVault !== undefined && getVaultNameForStore(store) !== scopedVault) {
            return;
          }

          // A write-back's own event would wake the enricher that wrote it, without end.
          // Skipped unless the trigger names `event.source` in its `when.metadata`.
          if (event.source === "writeback" && !(trigger.when.metadata && "event.source" in trigger.when.metadata)) return;
          const note = await store.getNote(event.note_id);
          if (!note) return;
          if (!matchesTranscribedWhen(note, event, trigger.when)) return;

          if (!outboundAllowed(trigger.action.webhook)) {
            logger.error(
              `[trigger:${trigger.name}] offline: not calling ${new URL(trigger.action.webhook).origin} for attachment ${event.attachment_id}`,
            );
            return;
          }

          if (note.tags?.length && (isSkillTags(note.tags, store.db ? skillTypeNames(store.db) : undefined) || hasAppletType(note.tags))) {
            logger.info?.(`[trigger:${trigger.name}] skipped admin-protected record ${note.id}: a trigger never writes a skill or applet`);
            return;
          }

          const existingMeta = (note.metadata as Record<string, unknown> | undefined) ?? {};
          const attachments = filterAttachmentsForDisplay(await store.getAttachments(note.id));
          const context = trigger.action.include_context?.length
            ? await fetchContextEntries(store, trigger.action.include_context, logger)
            : null;

          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), timeout);
          let webhookResult: WebhookResponse = {};
          try {
            const resp = await fetch(trigger.action.webhook, {
              ...offlineFetchInit(),
              method: "POST",
              headers: { "Content-Type": "application/json", ...authHeaders },
              body: JSON.stringify({
                trigger: trigger.name,
                event: "attachment.transcribed",
                ...event,
                note: {
                  id: note.id,
                  content: note.content,
                  path: note.path,
                  tags: note.tags,
                  metadata: existingMeta,
                  attachments,
                  createdAt: note.createdAt,
                  updatedAt: note.updatedAt,
                },
                ...(context && context.entries.length ? { context } : {}),
              }),
              signal: controller.signal,
            });
            if (!resp.ok) {
              throw new Error(`webhook returned ${resp.status}: ${await resp.text().catch(() => "")}`);
            }
            const text = await resp.text();
            webhookResult = text ? (JSON.parse(text) as WebhookResponse) : {};
          } finally {
            // A failure is thrown on to the hook runner (hooks.ts), which logs it once.
            clearTimeout(timer);
          }

          if (webhookResult.skipped_reason) return;

          if (webhookResult.attachments?.length) {
            const assetsRoot = resolveAssetsDir(store);
            for (const att of webhookResult.attachments) {
              const path = typeof att?.path === "string" ? canonicalAssetPath(assetsRoot, att.path) : null;
              const ok =
                path !== null &&
                typeof att.mimeType === "string" &&
                (await mayAttachPath(store, assetsRoot, path, (owner) => owner.id === note.id));
              if (!ok) {
                logger.error(
                  `[trigger:${trigger.name}] refused webhook attachment path for note ${note.id}: not a fresh upload or a file of this note`,
                );
                continue;
              }
              let meta = att.meta;
              if (meta && typeof meta === "object" && !Array.isArray(meta)) {
                const { file_released: _released, ...rest } = meta as Record<string, unknown>;
                meta = rest;
              }
              await store.addAttachment(note.id, path, att.mimeType, att.meta ? meta : undefined, {
                skillAuthority: "caller-may-not",
              });
            }
          }

          if (webhookResult.content !== undefined || webhookResult.metadata !== undefined) {
            const fresh = await store.getNote(note.id);
            const freshMeta = (fresh?.metadata as Record<string, unknown> | undefined) ?? existingMeta;
            await store.updateNote(note.id, {
              ...(webhookResult.content !== undefined ? { content: webhookResult.content } : {}),
              ...(webhookResult.metadata !== undefined
                ? { metadata: { ...freshMeta, ...webhookResult.metadata } }
                : {}),
              skipUpdatedAt: true,
              skillAuthority: "caller-may-not",
            });
          }
        },
      });
      unregisters.push(unregisterTranscribed);
    }

    if (sendMode === "attachment") {
      deprecatedAttachmentNames.push(trigger.name);
    }

    const modeStr = sendMode !== "json" ? ` (send=${sendMode})` : "";
    logger.info?.(`[triggers] registered: ${trigger.name} → ${trigger.action.webhook}${modeStr}`);
  }

  if (!opts.suppressAttachmentSendWarning && deprecatedAttachmentNames.length > 0) {
    warnDeprecatedAttachmentSend(deprecatedAttachmentNames, { vaultName: scopedVault, logger });
  }

  return () => unregisters.forEach((fn) => fn());
}

/**
 * Convert a persisted `StoredTrigger` (core/src/triggers-store.ts) into the
 * `TriggerConfig` shape `registerTriggers` consumes. The two are structurally
 * compatible — this is a thin, explicit bridge so the type boundary between
 * core (storage) and src (config types) stays visible.
 */
export function storedTriggerToConfig(t: StoredTrigger): TriggerConfig {
  return {
    name: t.name,
    events: t.events,
    when: t.when as TriggerWhen,
    action: t.action as unknown as TriggerConfig["action"],
  };
}

/**
 * Register a single runtime trigger scoped to `vaultName`. The handler
 * early-returns unless the firing store resolves to `vaultName` (see the
 * scoping check in `registerTriggers`), so a trigger registered for vault A
 * never acts on a vault-B event. Otherwise identical to a config.yaml trigger
 * — same two-phase claim + webhook fire. Returns an unregister function the
 * caller keys by (vault, name) so POST-replace and DELETE can unwind it.
 */
export function registerVaultTrigger(
  hooks: HookRegistry,
  trigger: StoredTrigger,
  vaultName: string,
  logger: TriggerLogger = console,
  opts: { suppressAttachmentSendWarning?: boolean } = {},
): () => void {
  return registerTriggers(hooks, [storedTriggerToConfig(trigger)], {
    logger,
    vaultName,
    suppressAttachmentSendWarning: opts.suppressAttachmentSendWarning,
  });
}
