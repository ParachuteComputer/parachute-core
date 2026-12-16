/**
 * Pure, runtime-agnostic helpers for T-701 Slice C6:
 *   - diarization hint validation (`transcription.diarize`),
 *   - derived-attachment hiding (`metadata.role`),
 *   - timed segments payload & speaker-turn note formatting,
 *   - `PUT /api/notes/:id/attachments/:attachmentId/transcript` body validation.
 *
 * Lives in `core/src/transcription/` with zero Node/Bun imports so both
 * `core/src/rest/` (workerd-safe) and the box runtime share one exact contract.
 */

import type { Attachment } from "../types.js";
import type { DiarizeHint, TranscriptSegment } from "./provider.js";

/** Attachment metadata `role` stamped on derived timed-segments JSON files. */
export const TRANSCRIPT_SEGMENTS_ROLE = "transcript-segments";

/** On-disk JSON payload stored in `<audio path>.transcript.json`. */
export interface TranscriptSegmentsFile {
  version: 1;
  engine: string | null;
  model: string | null;
  text: string;
  duration: number | null;
  language: string | null;
  segments: TranscriptSegment[];
  speakers: string[];
}

/** Compact pointer stored on the owning audio attachment's `metadata.transcript_segments`. */
export interface TranscriptSegmentsPointer {
  path: string;
  count: number;
  speakers: string[];
}

/** Validated payload for `PUT /api/notes/:id/attachments/:attachmentId/transcript`. */
export interface ValidatedTranscriptWriteback {
  text?: string;
  duration?: number;
  language?: string;
  segments?: TranscriptSegment[];
  speakers?: string[];
  engine?: string;
  model?: string | null;
}

/** Compute the canonical derived segments attachment path for an audio attachment. */
export function segmentsPathFor(audioPath: string): string {
  return `${audioPath}.transcript.json`;
}

/**
 * Roles the vault itself stamps on rows it derives from another attachment.
 * Only these are hidden: a `role` a client or webhook set on its own upload
 * before this existed keeps its row listed.
 */
export const DERIVED_ATTACHMENT_ROLES: ReadonlySet<string> = new Set([TRANSCRIPT_SEGMENTS_ROLE]);

/**
 * True when an attachment row is derived (its `metadata.role` is one of
 * `DERIVED_ATTACHMENT_ROLES`). Hidden from default attachment listings unless
 * `?include=derived` is requested, while remaining visible to internal storage,
 * deletion, and export paths.
 */
export function isDerivedAttachment(att: { metadata?: Record<string, unknown> }): boolean {
  const role = att.metadata?.role;
  return typeof role === "string" && DERIVED_ATTACHMENT_ROLES.has(role);
}

/** Filter attachment rows for REST/MCP display, hiding derived rows unless requested. */
export function filterAttachmentsForDisplay(
  attachments: Attachment[],
  opts?: { includeDerived?: boolean },
): Attachment[] {
  if (opts?.includeDerived) return attachments;
  return attachments.filter((att) => !isDerivedAttachment(att));
}

/** Validate a single `diarize` value (`boolean | "auto"`). */
export function isDiarizeHint(value: unknown): value is DiarizeHint {
  return value === true || value === false || value === "auto";
}

/**
 * Validate the optional `transcription` object on attach / upload-ticket routes:
 * `{ diarize?: boolean | "auto" }`.
 */
export function parseTranscriptionAttachOptions(
  raw: unknown,
): { ok: true; diarize: DiarizeHint | undefined } | { ok: false; field: string; message: string } {
  if (raw === undefined) return { ok: true, diarize: undefined };
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      ok: false,
      field: "transcription",
      message: "`transcription` must be an object (e.g. { diarize: true | false | \"auto\" })",
    };
  }
  const obj = raw as Record<string, unknown>;
  if (obj.diarize === undefined) return { ok: true, diarize: undefined };
  if (!isDiarizeHint(obj.diarize)) {
    return {
      ok: false,
      field: "transcription.diarize",
      message: '`transcription.diarize` must be true, false, or "auto"',
    };
  }
  return { ok: true, diarize: obj.diarize };
}

/**
 * Collect distinct non-empty speaker labels in order of appearance across an
 * explicit `speakers` array and `segments[].speaker`.
 */
export function collectSpeakers(
  segments?: readonly TranscriptSegment[],
  speakers?: readonly string[],
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const add = (raw: string | undefined) => {
    const trimmed = raw?.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    out.push(trimmed);
  };
  if (speakers) {
    for (const s of speakers) add(s);
  }
  if (segments) {
    for (const seg of segments) add(seg.speaker);
  }
  return out;
}

/**
 * Format timestamped segments carrying speaker attribution into one paragraph
 * per speaker turn, merging consecutive segments by the same speaker.
 *
 * Returns `null` when no segment carries a speaker label so callers keep plain
 * transcript text unchanged. Generic engine speaker IDs (`SPEAKER_00`,
 * `SPEAKER_01`, ...) are humanized to `"Speaker 1"`, `"Speaker 2"`, ...; named
 * speakers (e.g. `"Alice"`, `"Bob"`, `"Speaker 1"`) are kept verbatim.
 */
export function formatSpeakerTurns(segments?: readonly TranscriptSegment[]): string | null {
  if (!segments || segments.length === 0) return null;
  const hasAnySpeaker = segments.some(
    (s) => typeof s.speaker === "string" && s.speaker.trim().length > 0,
  );
  if (!hasAnySpeaker) return null;

  // Detect whether generic `SPEAKER_NN` labels are 0-indexed (e.g. pyannote `SPEAKER_00`).
  const numericSpeakerIds: number[] = [];
  for (const seg of segments) {
    const m = seg.speaker?.trim().match(/^SPEAKER_(\d+)$/i);
    if (m) numericSpeakerIds.push(Number.parseInt(m[1]!, 10));
  }
  const zeroIndexed = numericSpeakerIds.includes(0);

  const usedLabels = new Set<string>();
  const resolveLabel = (raw: string | undefined): string => {
    const trimmed = raw?.trim();
    if (trimmed) {
      const m = trimmed.match(/^SPEAKER_(\d+)$/i);
      if (m) {
        const n = Number.parseInt(m[1]!, 10);
        const label = `Speaker ${zeroIndexed ? n + 1 : Math.max(1, n)}`;
        usedLabels.add(label);
        return label;
      }
      usedLabels.add(trimmed);
      return trimmed;
    }
    // Unnamed segment mixed into a diarized transcript → first free "Speaker N".
    let idx = 1;
    while (usedLabels.has(`Speaker ${idx}`)) idx++;
    const fallback = `Speaker ${idx}`;
    usedLabels.add(fallback);
    return fallback;
  };

  // Pre-seed named labels so unnamed fallbacks never collide with an explicit "Speaker 1".
  for (const seg of segments) {
    const trimmed = seg.speaker?.trim();
    if (trimmed && !/^SPEAKER_\d+$/i.test(trimmed)) usedLabels.add(trimmed);
  }

  const turns: Array<{ speaker: string; parts: string[] }> = [];
  for (const seg of segments) {
    const text = seg.text.trim();
    if (!text) continue;
    const speaker = resolveLabel(seg.speaker);
    const prev = turns[turns.length - 1];
    if (prev && prev.speaker === speaker) {
      prev.parts.push(text);
    } else {
      turns.push({ speaker, parts: [text] });
    }
  }

  if (turns.length === 0) return null;
  return turns.map((t) => `**${t.speaker}:** ${t.parts.join(" ")}`).join("\n\n");
}

/**
 * Validate the JSON body for `PUT /api/notes/:id/attachments/:attachmentId/transcript`.
 * Accepts the exact `http` transcription response shape:
 * `{ text?, duration?, language?, segments?, speakers?, engine?, model? }`.
 */
export function validateTranscriptWritebackBody(
  raw: unknown,
): { ok: true; value: ValidatedTranscriptWriteback } | { ok: false; field: string; message: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, field: "body", message: "Request body must be a JSON object" };
  }
  const b = raw as Record<string, unknown>;
  const out: ValidatedTranscriptWriteback = {};

  if (b.text !== undefined) {
    if (typeof b.text !== "string") {
      return { ok: false, field: "text", message: "`text` must be a string" };
    }
    out.text = b.text;
  }

  if (b.duration !== undefined) {
    if (typeof b.duration !== "number" || !Number.isFinite(b.duration) || b.duration < 0) {
      return { ok: false, field: "duration", message: "`duration` must be a non-negative finite number" };
    }
    out.duration = b.duration;
  }

  if (b.language !== undefined) {
    if (typeof b.language !== "string" || b.language.trim().length === 0) {
      return { ok: false, field: "language", message: "`language` must be a non-empty string" };
    }
    out.language = b.language.trim();
  }

  if (b.engine !== undefined) {
    if (typeof b.engine !== "string" || b.engine.trim().length === 0) {
      return { ok: false, field: "engine", message: "`engine` must be a non-empty string" };
    }
    out.engine = b.engine.trim();
  }

  if (b.model !== undefined) {
    if (b.model !== null && typeof b.model !== "string") {
      return { ok: false, field: "model", message: "`model` must be a string or null" };
    }
    out.model = b.model === null ? null : b.model.trim() || null;
  }

  if (b.speakers !== undefined) {
    if (!Array.isArray(b.speakers) || !b.speakers.every((s) => typeof s === "string")) {
      return { ok: false, field: "speakers", message: "`speakers` must be an array of strings" };
    }
    out.speakers = b.speakers.map((s) => s.trim()).filter((s) => s.length > 0);
  }

  if (b.segments !== undefined) {
    if (!Array.isArray(b.segments)) {
      return { ok: false, field: "segments", message: "`segments` must be an array of { start, end, text, speaker? }" };
    }
    const segments: TranscriptSegment[] = [];
    for (let i = 0; i < b.segments.length; i++) {
      const item = b.segments[i];
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        return { ok: false, field: `segments[${i}]`, message: `segments[${i}] must be an object` };
      }
      const seg = item as Record<string, unknown>;
      if (typeof seg.start !== "number" || !Number.isFinite(seg.start) || seg.start < 0) {
        return { ok: false, field: `segments[${i}].start`, message: `segments[${i}].start must be a non-negative finite number` };
      }
      if (typeof seg.end !== "number" || !Number.isFinite(seg.end) || seg.end < 0) {
        return { ok: false, field: `segments[${i}].end`, message: `segments[${i}].end must be a non-negative finite number` };
      }
      if (typeof seg.text !== "string") {
        return { ok: false, field: `segments[${i}].text`, message: `segments[${i}].text must be a string` };
      }
      if (seg.speaker !== undefined && typeof seg.speaker !== "string") {
        return { ok: false, field: `segments[${i}].speaker`, message: `segments[${i}].speaker must be a string` };
      }
      const entry: TranscriptSegment = { start: seg.start, end: seg.end, text: seg.text };
      if (typeof seg.speaker === "string" && seg.speaker.trim().length > 0) {
        entry.speaker = seg.speaker.trim();
      }
      segments.push(entry);
    }
    out.segments = segments;
  }

  if ((out.text === undefined || out.text.trim().length === 0) && (!out.segments || out.segments.length === 0)) {
    return {
      ok: false,
      field: "text",
      message: "Provide a non-empty `text` and/or a non-empty `segments` array",
    };
  }

  return { ok: true, value: out };
}
