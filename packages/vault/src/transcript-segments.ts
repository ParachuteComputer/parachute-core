/**
 * Box-side helpers for T-701 Slice C6:
 *   - storing/replacing timed transcript segments as a real derived attachment
 *     (`<audio path>.transcript.json`, `role: "transcript-segments"`),
 *   - emitting `attachment.transcribed` hook events on terminal states,
 *   - applying `PUT /api/notes/:id/attachments/:attachmentId/transcript`
 *     write-backs cleanly.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Attachment, Note, Store } from "../core/src/types.ts";
import type { SkillAuthority } from "../core/src/skills.ts";
import { isSkillTags, skillTypeNames } from "../core/src/skills.ts";
import type { AttachmentTranscribedEvent } from "../core/src/hooks.ts";
import {
  collectSpeakers,
  formatSpeakerTurns,
  segmentsPathFor,
  TRANSCRIPT_SEGMENTS_ROLE,
  type TranscriptSegmentsFile,
  type TranscriptSegmentsPointer,
  type ValidatedTranscriptWriteback,
} from "../core/src/transcription/segments.ts";
import { confineAssetPath } from "./asset-paths.ts";
import { invalidateUsageCache } from "./usage.ts";
import { transcriptPathFor, upsertTranscriptNote } from "./transcript-note.ts";
import { normalizeTranscriptionEngine } from "./transcription/select.ts";

/**
 * Create or replace the derived `<audio path>.transcript.json` attachment on
 * the same note as `audioAttachment`, cleaning up any duplicate derived rows
 * for this audio attachment without unlinking the freshly written file.
 */
export async function upsertSegmentsAttachment(opts: {
  store: Store;
  vault: string;
  assetsRoot: string;
  audioAttachment: Attachment;
  filePayload: TranscriptSegmentsFile;
  skillAuthority: SkillAuthority;
}): Promise<{ attachment: Attachment; pointer: TranscriptSegmentsPointer }> {
  const { store, vault, assetsRoot, audioAttachment, filePayload, skillAuthority } = opts;
  // The audio may have been deleted while it was transcribing; its cascade has already
  // run, so a segments row made now would never be removed.
  if (!(await store.getAttachment(audioAttachment.id))) {
    throw new Error(`audio attachment ${audioAttachment.id} is gone; not writing its segments`);
  }
  const existingAll = await store.getAttachments(audioAttachment.noteId);
  // This audio's own segments rows. Two attachment rows may share one audio file, so a
  // row is ours only by `transcript_of`, never by path alone.
  const matching = existingAll.filter(
    (a) => a.metadata?.role === TRANSCRIPT_SEGMENTS_ROLE && a.metadata?.transcript_of === audioAttachment.id,
  );
  const canonical = segmentsPathFor(audioAttachment.path);
  const canonicalHeldByOther = await pathHeldByOtherSource(store, audioAttachment, canonical);
  const relPath = canonicalHeldByOther ? segmentsPathFor(`${audioAttachment.path}.${audioAttachment.id}`) : canonical;
  const diskPath = confineAssetPath(assetsRoot, relPath);
  if (!diskPath) {
    throw new Error(`refusing to write segments outside assets dir for "${audioAttachment.path}"`);
  }

  // Keep a row already at the path we write, so removing the others never sees the
  // path unheld and releases the file we are about to write.
  const keeper = matching.find((a) => a.path === relPath) ?? null;
  const duplicates = matching.filter((a) => !keeper || a.id !== keeper.id);

  const bytes = Buffer.from(JSON.stringify(filePayload, null, 2), "utf8");
  const derivedMeta: Record<string, unknown> = {
    role: TRANSCRIPT_SEGMENTS_ROLE,
    transcript_of: audioAttachment.id,
    size: bytes.byteLength,
  };

  // Row first, then the file: a refused row write (skill standing, a DB error) leaves
  // no unlisted file behind, and the earlier rows are untouched until both succeed.
  let derivedAttachment: Attachment;
  if (keeper) {
    await store.setAttachmentMetadata(keeper.id, derivedMeta, { skillAuthority });
    derivedAttachment = (await store.getAttachment(keeper.id)) ?? { ...keeper, metadata: derivedMeta };
  } else {
    derivedAttachment = await store.addAttachment(
      audioAttachment.noteId,
      relPath,
      "application/json",
      derivedMeta,
      { skillAuthority },
    );
  }
  mkdirSync(dirname(diskPath), { recursive: true });
  writeFileSync(diskPath, bytes);
  invalidateUsageCache(vault);

  for (const dup of duplicates) {
    await store.deleteAttachment(audioAttachment.noteId, dup.id, { skillAuthority });
  }

  const pointer: TranscriptSegmentsPointer = {
    path: relPath,
    count: filePayload.segments.length,
    speakers: filePayload.speakers,
  };

  return { attachment: derivedAttachment, pointer };
}

/** True when some row other than `audio`'s own segments rows holds `path` (on any note). */
async function pathHeldByOtherSource(store: Store, audio: Attachment, path: string): Promise<boolean> {
  const rows = store.db
    .prepare("SELECT metadata FROM attachments WHERE path = ?")
    .all(path) as { metadata: string | null }[];
  return rows.some((r) => {
    try {
      const m = r.metadata ? (JSON.parse(r.metadata) as Record<string, unknown>) : {};
      return !(m.role === TRANSCRIPT_SEGMENTS_ROLE && m.transcript_of === audio.id);
    } catch {
      return true;
    }
  });
}

/**
 * Remove the derived segments row (and, with its last row, its file) made from
 * `audioAttachment`. Used when a newer transcript carries no segments, so the
 * old timings and speakers never sit beside words they no longer match.
 */
export async function removeSegmentsAttachment(opts: {
  store: Store;
  audioAttachment: Attachment;
  skillAuthority: SkillAuthority;
}): Promise<void> {
  const { store, audioAttachment, skillAuthority } = opts;
  const rows = await store.getAttachments(audioAttachment.noteId);
  for (const row of rows) {
    if (row.metadata?.role === TRANSCRIPT_SEGMENTS_ROLE && row.metadata?.transcript_of === audioAttachment.id) {
      await store.deleteAttachment(audioAttachment.noteId, row.id, { skillAuthority });
    }
  }
}

/**
 * Emit the `attachment.transcribed` hook event on `store.hooks` with the exact
 * §4.3 payload shape. Best-effort lookup of `note_path` when the caller didn't
 * already hold the note.
 */
export async function emitAttachmentTranscribedEvent(opts: {
  store: Store;
  vault: string;
  attachment: Attachment;
  meta: Record<string, unknown>;
  status: "done" | "failed";
  note?: Note | null;
  source?: AttachmentTranscribedEvent["source"];
}): Promise<void> {
  const { store, vault, attachment, meta, status } = opts;
  if (!store.hooks) return;
  const note = opts.note !== undefined ? opts.note : await store.getNote(attachment.noteId);
  const rawSeconds = meta.transcribe_audio_seconds;
  const audioSeconds =
    typeof rawSeconds === "number" && Number.isFinite(rawSeconds) && rawSeconds >= 0
      ? rawSeconds
      : null;
  const diarize =
    typeof meta.transcribe_diarize === "string" && meta.transcribe_diarize.length > 0
      ? meta.transcribe_diarize
      : null;

  const event: AttachmentTranscribedEvent = {
    vault,
    note_id: attachment.noteId,
    note_path: note?.path ?? null,
    attachment_id: attachment.id,
    path: attachment.path,
    mime_type: attachment.mimeType,
    status,
    transcribe_diarize: diarize,
    audio_seconds: audioSeconds,
    source: opts.source ?? "worker",
  };
  store.hooks.dispatchAttachmentTranscribed(event, store);
}

/**
 * Replace the last occurrence of `prior` that stands as whole lines (starts
 * at the body's start or after a line break, ends at its end or before one), so a
 * short earlier transcript like "Yes." never swaps the user's own words. Null when
 * there is no such occurrence.
 */
function replaceWholeLines(content: string, prior: string, next: string): string | null {
  if (prior.length === 0) return null;
  let i = content.lastIndexOf(prior);
  while (i >= 0) {
    const end = i + prior.length;
    const startOk = i === 0 || content[i - 1] === "\n";
    const endOk = end === content.length || content[end] === "\n" || content[end] === "\r";
    if (startOk && endOk) return content.slice(0, i) + next + content.slice(end);
    i = i === 0 ? -1 : content.lastIndexOf(prior, i - 1);
  }
  return null;
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const BARE_PENDING = "_Transcript pending._";
const BARE_UNAVAILABLE = "_Transcription unavailable._";
const BARE_INCOMPLETE = "_Transcription incomplete: earlier words kept; retry to finish._";

/**
 * The in-body markers for an attachment, honoring `segment_index` (voice W2, segmented recordings). `undefined`
 * yields the bare markers; an integer ≥ 0 yields this part's, with part number N = segment_index + 1:
 *   `_Transcript pending (part N)._` / `_Transcription unavailable (part N)._` /
 *   `_Transcription incomplete (part N): earlier words kept; retry to finish._`
 * One definition for the worker and the write-back.
 */
export function markersFor(segmentIndex: number | undefined): { pending: string; unavailable: string; incomplete: string } {
  if (segmentIndex === undefined) return { pending: BARE_PENDING, unavailable: BARE_UNAVAILABLE, incomplete: BARE_INCOMPLETE };
  const n = segmentIndex + 1;
  return {
    pending: `_Transcript pending (part ${n})._`,
    unavailable: `_Transcription unavailable (part ${n})._`,
    incomplete: `_Transcription incomplete (part ${n}): earlier words kept; retry to finish._`,
  };
}

/** The body block a partial run writes: the words so far, then the note that says they stop short (R3-P2-05). */
export function partialBlock(words: string, incomplete: string): string {
  return words.length > 0 ? `${words}\n\n${incomplete}` : incomplete;
}

/**
 * Apply an external transcript write-back (`PUT /api/notes/:id/attachments/:attachmentId/transcript`)
 * to the attachment, optional derived segments attachment, and owning / sibling note body,
 * then emit `attachment.transcribed`.
 */
export async function applyTranscriptWriteback(opts: {
  store: Store;
  vault: string;
  assetsRoot: string;
  note: Note;
  attachment: Attachment;
  payload: ValidatedTranscriptWriteback;
  skillAuthority: SkillAuthority;
  /** Whether the caller's scope covers a note (`null`: creating a new transcript note). Default: all. */
  inScope?: (note: Note | null) => boolean;
}): Promise<Attachment> {
  const { store, vault, assetsRoot, note, attachment, payload, skillAuthority } = opts;
  const inScope = opts.inScope ?? (() => true);
  const prevMeta = { ...(attachment.metadata ?? {}) } as Record<string, unknown>;
  const prevTranscript =
    typeof prevMeta.transcript === "string" && prevMeta.transcript.length > 0
      ? prevMeta.transcript
      : undefined;

  const segments = payload.segments;
  const speakers = collectSpeakers(segments, payload.speakers);
  const rawText =
    payload.text !== undefined
      ? payload.text
      : (segments ?? [])
          .map((s) => s.text.trim())
          .filter(Boolean)
          .join(" ");

  // An explicit diarize:false keeps the body plain, as the worker does.
  const diarizeOff = prevMeta.transcribe_diarize === "off";
  const speakerBody = diarizeOff ? null : formatSpeakerTurns(segments);
  const noteBodyText = speakerBody ?? rawText;

  // A write-back that names no engine came from outside: "external", never the engine of an earlier run (R3-P2-08).
  const engine = payload.engine ? (normalizeTranscriptionEngine(payload.engine) ?? payload.engine) : "external";

  const model =
    payload.model !== undefined
      ? payload.model
      : typeof prevMeta.transcribe_model === "string"
        ? prevMeta.transcribe_model
        : null;

  const audioSeconds =
    payload.duration !== undefined
      ? payload.duration
      : typeof prevMeta.transcribe_audio_seconds === "number" &&
          Number.isFinite(prevMeta.transcribe_audio_seconds)
        ? prevMeta.transcribe_audio_seconds
        : null;

  const language =
    payload.language !== undefined
      ? payload.language
      : typeof prevMeta.transcribe_language === "string"
        ? prevMeta.transcribe_language
        : null;

  // What an earlier run may have put in the body: speaker turns from the previous
  // segments file, else the raw transcript. Read before the file is replaced.
  const prevBodyCandidates: string[] = [];
  const prevPointer = prevMeta.transcript_segments as { path?: unknown } | undefined;
  if (typeof prevPointer?.path === "string") {
    const prevDisk = confineAssetPath(assetsRoot, prevPointer.path);
    try {
      const prevFile = prevDisk ? (JSON.parse(readFileSync(prevDisk, "utf8")) as Partial<TranscriptSegmentsFile>) : null;
      const prevTurns = formatSpeakerTurns(Array.isArray(prevFile?.segments) ? prevFile.segments : undefined);
      if (prevTurns) prevBodyCandidates.push(prevTurns);
    } catch {
      // A missing or unreadable earlier file only means there is no turn layout to replace.
    }
  }
  if (prevTranscript) prevBodyCandidates.push(prevTranscript);

  let segmentsPointer: TranscriptSegmentsPointer | undefined;
  if (segments && segments.length > 0) {
    const filePayload: TranscriptSegmentsFile = {
      version: 1,
      engine,
      model,
      text: rawText,
      duration: audioSeconds,
      language,
      segments,
      speakers,
    };
    const res = await upsertSegmentsAttachment({
      store,
      vault,
      assetsRoot,
      audioAttachment: attachment,
      filePayload,
      skillAuthority,
    });
    segmentsPointer = res.pointer;
  }

  const nextMeta: Record<string, unknown> = {
    ...prevMeta,
    transcribe_status: "done",
    transcribe_done_at: new Date().toISOString(),
    transcribe_engine: engine,
    transcribe_model: model,
    transcribe_audio_seconds: audioSeconds,
    transcript: rawText,
    ...(language !== null ? { transcribe_language: language } : {}),
    ...(segmentsPointer ? { transcript_segments: segmentsPointer } : {}),
  };

  if (!segmentsPointer) {
    // A text-only write-back replaces the words; the old timings no longer match them.
    delete nextMeta.transcript_segments;
    await removeSegmentsAttachment({ store, audioAttachment: attachment, skillAuthority });
  }

  // Clear `transcribe_diarize: "wanted"` to `"done"` once speakers are provided (labels or a `speakers` list).
  if (speakers.length > 0 && !diarizeOff) {
    nextMeta.transcribe_diarize = "done";
  }

  delete nextMeta.transcribe_backoff_until;
  delete nextMeta.transcribe_error;
  delete nextMeta.transcribe_error_code;
  delete nextMeta.transcribe_progress;
  delete nextMeta.transcribe_partial;
  delete nextMeta.transcribe_partial_seconds;
  delete nextMeta.transcribe_partial_body;

  await store.setAttachmentMetadata(attachment.id, nextMeta, { skillAuthority });

  // Update note body (or sibling transcript note for auto-origin attachments).
  const hasBodyUpdate = payload.text !== undefined || (segments !== undefined && segments.length > 0);
  if (hasBodyUpdate && noteBodyText.length > 0) {
    const sibling = await store.getNoteByPath(transcriptPathFor(attachment.path));
    const isAutoOrigin = prevMeta.transcribe_origin === "auto" || sibling !== null;

    if (isAutoOrigin) {
      // A token whose scope doesn't cover the transcript note leaves it alone; the
      // words still land on the attachment.
      if (inScope(sibling)) await upsertTranscriptNote(store, {
        attachmentPath: attachment.path,
        attachmentId: attachment.id,
        attachmentNoteId: attachment.noteId,
        status: "complete",
        text: noteBodyText,
        provider: engine,
      });
    } else if (!isSkillTags(note.tags, skillTypeNames(store.db))) {
      const segIdx =
        typeof prevMeta.segment_index === "number" &&
        Number.isInteger(prevMeta.segment_index) &&
        prevMeta.segment_index >= 0
          ? prevMeta.segment_index
          : undefined;
      const { pending, unavailable, incomplete } = markersFor(segIdx);
      // A partial run's kept words (R3-P2-05) are replaced whole, block first.
      const priorPartial = typeof prevMeta.transcribe_partial_body === "string" ? partialBlock(prevMeta.transcribe_partial_body, incomplete) : null;
      const markerRe = new RegExp([...(priorPartial ? [priorPartial] : []), pending, unavailable, incomplete].map(escapeRegExp).join("|"));

      const transform = (fresh: Note): { content?: string; metadata?: Record<string, unknown> } | null => {
        const noteMeta = (fresh.metadata as Record<string, unknown> | undefined) ?? {};
        let nextContent = fresh.content;
        let nextNoteMeta: Record<string, unknown> | undefined;

        if (markerRe.test(fresh.content)) {
          nextContent = fresh.content.replace(markerRe, () => noteBodyText);
          if (segIdx === undefined && noteMeta.transcribe_stub === true) {
            const { transcribe_stub: _drop, ...rest } = noteMeta;
            nextNoteMeta = rest;
          }
        } else {
          // Enriching an already-transcribed memo in place: swap what an earlier run
          // wrote (speaker turns or plain transcript) while keeping embeds and edits.
          const replaced = prevBodyCandidates
            .map((c) => replaceWholeLines(fresh.content, c, noteBodyText))
            .find((r) => r !== null);
          if (replaced != null) {
            nextContent = replaced;
          } else if (fresh.content.trim().length === 0) {
            nextContent = noteBodyText;
          } else if (!prevTranscript && !fresh.content.includes(noteBodyText)) {
            // First transcript for this memo: append. With an earlier transcript the
            // body was edited (or cleaned) past recognition, so leave it be rather than
            // add a second copy; the new words are on the attachment's metadata.
            nextContent = `${fresh.content}\n\n${noteBodyText}`;
          }
        }
        if (nextContent === fresh.content && nextNoteMeta === undefined) return null;
        return {
          ...(nextContent !== fresh.content ? { content: nextContent } : {}),
          ...(nextNoteMeta !== undefined ? { metadata: nextNoteMeta } : {}),
        };
      };

      // Optimistic concurrency, as the worker's apply-transcript: a user edit that lands
      // between read and write is re-read and the same surgical change re-applied once;
      // a second conflict leaves the body as the user left it (the words stay on the attachment).
      for (let attempt = 0; attempt < 2; attempt++) {
        const fresh = await store.getNote(note.id);
        if (!fresh || isSkillTags(fresh.tags, skillTypeNames(store.db))) break;
        const update = transform(fresh);
        if (update === null) break;
        try {
          await store.updateNote(fresh.id, {
            ...update,
            skipUpdatedAt: true,
            if_updated_at: fresh.updatedAt,
            skillAuthority,
          });
          break;
        } catch (err: any) {
          if (!err || err.code !== "CONFLICT") throw err;
        }
      }
    }
  }

  const updated = (await store.getAttachment(attachment.id)) ?? {
    ...attachment,
    metadata: nextMeta,
  };

  await emitAttachmentTranscribedEvent({
    store,
    vault,
    attachment: updated,
    meta: nextMeta,
    status: "done",
    note,
    source: "writeback",
  });

  return updated;
}
