import { describe, expect, test } from "bun:test";
import {
  collectSpeakers,
  filterAttachmentsForDisplay,
  formatSpeakerTurns,
  isDerivedAttachment,
  parseTranscriptionAttachOptions,
  segmentsPathFor,
  TRANSCRIPT_SEGMENTS_ROLE,
  validateTranscriptWritebackBody,
} from "./segments.ts";
import type { Attachment } from "../types.ts";

describe("T-701 C6 pure transcription segment helpers", () => {
  test("segmentsPathFor appends .transcript.json", () => {
    expect(segmentsPathFor("2026-12-12/abc-123.m4a")).toBe("2026-12-12/abc-123.m4a.transcript.json");
  });

  test("parseTranscriptionAttachOptions validates boolean | 'auto' | undefined", () => {
    expect(parseTranscriptionAttachOptions(undefined)).toEqual({ ok: true, diarize: undefined });
    expect(parseTranscriptionAttachOptions({})).toEqual({ ok: true, diarize: undefined });
    expect(parseTranscriptionAttachOptions({ diarize: true })).toEqual({ ok: true, diarize: true });
    expect(parseTranscriptionAttachOptions({ diarize: false })).toEqual({ ok: true, diarize: false });
    expect(parseTranscriptionAttachOptions({ diarize: "auto" })).toEqual({ ok: true, diarize: "auto" });

    expect(parseTranscriptionAttachOptions(null).ok).toBe(false);
    expect(parseTranscriptionAttachOptions("auto").ok).toBe(false);
    expect(parseTranscriptionAttachOptions([]).ok).toBe(false);
    expect(parseTranscriptionAttachOptions({ diarize: "always" }).ok).toBe(false);
    expect(parseTranscriptionAttachOptions({ diarize: 1 }).ok).toBe(false);
  });

  test("formatSpeakerTurns merges consecutive same-speaker turns and humanizes unnamed speaker IDs", () => {
    expect(formatSpeakerTurns(undefined)).toBeNull();
    expect(formatSpeakerTurns([])).toBeNull();
    expect(formatSpeakerTurns([{ start: 0, end: 2, text: "plain words" }])).toBeNull();

    const named = formatSpeakerTurns([
      { start: 0, end: 2, text: "Hello there.", speaker: "Alice" },
      { start: 2, end: 4, text: "How is it going?", speaker: "Alice" },
      { start: 4, end: 6, text: "Going well!", speaker: "Bob" },
    ]);
    expect(named).toBe("**Alice:** Hello there. How is it going?\n\n**Bob:** Going well!");

    const genericZero = formatSpeakerTurns([
      { start: 0, end: 2, text: "First speaker.", speaker: "SPEAKER_00" },
      { start: 2, end: 4, text: "Second speaker.", speaker: "SPEAKER_01" },
    ]);
    expect(genericZero).toBe("**Speaker 1:** First speaker.\n\n**Speaker 2:** Second speaker.");

    const mixedUnnamed = formatSpeakerTurns([
      { start: 0, end: 1, text: "Opening line." },
      { start: 1, end: 2, text: "Reply.", speaker: "Alice" },
    ]);
    expect(mixedUnnamed).toBe("**Speaker 1:** Opening line.\n\n**Alice:** Reply.");
  });

  test("collectSpeakers preserves order and deduplicates across speakers array and segments", () => {
    expect(
      collectSpeakers(
        [
          { start: 0, end: 1, text: "hi", speaker: "Bob" },
          { start: 1, end: 2, text: "hey", speaker: "Alice" },
          { start: 2, end: 3, text: "again", speaker: "Bob" },
        ],
        ["Alice"],
      ),
    ).toEqual(["Alice", "Bob"]);
  });

  test("isDerivedAttachment and filterAttachmentsForDisplay hide rows with metadata.role unless includeDerived", () => {
    const audio: Attachment = {
      id: "att-1",
      noteId: "n1",
      path: "2026-12-12/memo.m4a",
      mimeType: "audio/mp4",
      metadata: { size: 100 },
      createdAt: "2026-12-12T00:00:00.000Z",
    };
    const derived: Attachment = {
      id: "att-2",
      noteId: "n1",
      path: "2026-12-12/memo.m4a.transcript.json",
      mimeType: "application/json",
      metadata: { role: TRANSCRIPT_SEGMENTS_ROLE, transcript_of: "att-1" },
      createdAt: "2026-12-12T00:00:01.000Z",
    };
    expect(isDerivedAttachment(audio)).toBe(false);
    expect(isDerivedAttachment(derived)).toBe(true);
    // A `role` a client or webhook set on its own upload is not a vault-made row: it stays listed.
    expect(isDerivedAttachment({ ...audio, metadata: { role: "cover" } })).toBe(false);
    expect(filterAttachmentsForDisplay([audio, derived])).toEqual([audio]);
    expect(filterAttachmentsForDisplay([audio, derived], { includeDerived: true })).toEqual([audio, derived]);
  });

  test("validateTranscriptWritebackBody validates full verbose_json shape and rejects malformed bodies", () => {
    const ok = validateTranscriptWritebackBody({
      text: "Hello world",
      duration: 12.5,
      language: "en",
      engine: "http",
      model: "whisper-large-v3",
      speakers: ["Alice", "Bob"],
      segments: [
        { start: 0, end: 6, text: "Hello", speaker: "Alice" },
        { start: 6, end: 12.5, text: "world", speaker: "Bob" },
      ],
    });
    expect(ok.ok).toBe(true);

    // Segments-only is valid
    expect(
      validateTranscriptWritebackBody({
        segments: [{ start: 0, end: 1, text: "hi", speaker: "Alice" }],
      }).ok,
    ).toBe(true);

    // Rejects empty object / bad types
    expect(validateTranscriptWritebackBody({}).ok).toBe(false);
    expect(validateTranscriptWritebackBody(null).ok).toBe(false);
    expect(validateTranscriptWritebackBody({ text: 123 }).ok).toBe(false);
    expect(validateTranscriptWritebackBody({ text: "ok", duration: -1 }).ok).toBe(false);
    expect(validateTranscriptWritebackBody({ segments: [{ start: "0", end: 1, text: "hi" }] }).ok).toBe(false);
    expect(validateTranscriptWritebackBody({ text: "ok", speakers: [1] }).ok).toBe(false);
  });
});
