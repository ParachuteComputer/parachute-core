/**
 * Server-side WAV windowing for `local` (`whisper-cpp`) long-audio transcription
 * (T-701 Slice C5).
 *
 * ## Why this exists
 *
 * Local whisper.cpp / parakeet-cli runs in a single subprocess over a 16 kHz
 * mono PCM WAV. On a multi-hour recording, one giant invocation has no progress
 * visibility, can blow past a single timeout, and loses every transcribed word
 * if anything blips at minute 59.
 *
 * Instead:
 *   1. Transcode once to 16 kHz mono PCM WAV on disk (streaming from the stored
 *      file path — never double-buffering in RAM).
 *   2. Measure exact duration from the WAV header (`readWavInfo`) — zero extra
 *      subprocess and O(1) header reads even on multi-hour WAVs.
 *   3. When duration > `windowSec` (default 600 s = 10 min), locate quiet cut
 *      points in the last `silenceSearchSec` (default 30 s) of each window via
 *      `ffmpeg silencedetect`, falling back to the exact `windowSec` mark if
 *      no silence is found.
 *   4. Stream each PCM slice `[startSec, endSec)` to a temporary 44-byte-header
 *      WAV file (1 MiB copy buffer, sample-aligned), transcribe sequentially
 *      with per-window timeout + retry, and merge transcripts (and segments,
 *      shifted by each window's `startSec`).
 */

import { closeSync, openSync, readSync, statSync } from "fs";
import { open } from "fs/promises";
import type { TranscribeResult, TranscriptSegment } from "../../core/src/transcription/provider.ts";
import type { SpawnRunner } from "./spawn.ts";

/** Default maximum length of one window in seconds (10 minutes). */
export const DEFAULT_WINDOW_SEC = 600;
/** Default tail of each window searched for silence before cutting (30 seconds). */
export const DEFAULT_SILENCE_SEARCH_SEC = 30;
/** Default retry cap for a single failing window before ending with partial words. */
export const DEFAULT_MAX_WINDOW_ATTEMPTS = 3;
/** Minimum per-window transcription timeout (ms): 120 seconds. */
export const MIN_WINDOW_TIMEOUT_MS = 120_000;
/** Upper cap for per-window transcription timeout (ms): 60 minutes. */
export const MAX_WINDOW_TIMEOUT_MS = 3_600_000;
/** Timeout for a single `ffmpeg silencedetect` scan over a 30 s window tail. */
export const SILENCEDETECT_TIMEOUT_MS = 30_000;

/** Max RIFF chunks scanned while locating `fmt ` and `data`. */
const MAX_WAV_CHUNKS = 128;
/** Bytes read from the start of a WAV to find its `fmt ` and `data` chunks. */
const WAV_HEADER_SCAN_BYTES = 64 * 1024;
/** Streaming copy buffer size when slicing a PCM WAV window (1 MiB). */
const SLICE_COPY_CHUNK_BYTES = 1024 * 1024;
/** Ignore sub-50 ms rounding slivers at the end of a recording. */
const MIN_TAIL_SLIVER_SEC = 0.05;

/** Parsed PCM layout + exact duration from a RIFF/WAVE header. */
export interface WavInfo {
  /** WAV format tag (`1` = uncompressed PCM). */
  audioFormat: number;
  channels: number;
  sampleRate: number;
  byteRate: number;
  blockAlign: number;
  bitsPerSample: number;
  /** Byte offset in the file where raw sample data starts. */
  dataOffset: number;
  /** Length of the sample payload in bytes. */
  dataBytes: number;
  /** Exact duration in seconds (`dataBytes / byteRate`). */
  durationSec: number;
}

/** One detected silence span (in seconds relative to the search slice start). */
export interface SilenceInterval {
  start: number;
  end: number;
  duration: number;
}

/** One planned transcription window over the transcoded WAV. */
export interface AudioWindow {
  /** 0-based window index. */
  index: number;
  /** Start offset in seconds within the full WAV. */
  startSec: number;
  /** End offset in seconds within the full WAV. */
  endSec: number;
  /** Length of this window in seconds (`endSec - startSec`). */
  durationSec: number;
}

function readAscii(bytes: Uint8Array, offset: number, length: number): string {
  let out = "";
  for (let i = 0; i < length; i++) {
    out += String.fromCharCode(bytes[offset + i]!);
  }
  return out;
}

/**
 * Parse a RIFF/WAVE header buffer into `WavInfo` (pure — no fs I/O).
 *
 * Walks arbitrary chunks (`fmt `, `LIST`, `JUNK`, `fact`, `data`, …) with
 * RIFF word-alignment padding so real `ffmpeg` WAV output (which typically
 * inserts a `LIST/INFO` chunk before `data`) is parsed accurately.
 */
export function parseWavHeader(bytes: Uint8Array, totalFileSize?: number): WavInfo | null {
  if (bytes.byteLength < 12) return null;
  if (readAscii(bytes, 0, 4) !== "RIFF" || readAscii(bytes, 8, 4) !== "WAVE") {
    return null;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const fileSize = totalFileSize ?? bytes.byteLength;

  let fmt:
    | {
        audioFormat: number;
        channels: number;
        sampleRate: number;
        byteRate: number;
        blockAlign: number;
        bitsPerSample: number;
      }
    | null = null;
  let dataOffset: number | null = null;
  let dataBytes: number | null = null;

  let offset = 12;
  let chunks = 0;
  while (offset + 8 <= bytes.byteLength && chunks < MAX_WAV_CHUNKS) {
    chunks++;
    const id = readAscii(bytes, offset, 4);
    const size = view.getUint32(offset + 4, true);
    const bodyStart = offset + 8;

    if (id === "fmt ") {
      if (size < 16 || bodyStart + 16 > bytes.byteLength) return null;
      fmt = {
        audioFormat: view.getUint16(bodyStart, true),
        channels: view.getUint16(bodyStart + 2, true),
        sampleRate: view.getUint32(bodyStart + 4, true),
        byteRate: view.getUint32(bodyStart + 8, true),
        blockAlign: view.getUint16(bodyStart + 12, true),
        bitsPerSample: view.getUint16(bodyStart + 14, true),
      };
    } else if (id === "data") {
      dataOffset = bodyStart;
      // Streaming WAVs may stamp 0xffffffff as data size; clamp to actual file size.
      const remaining = Math.max(0, fileSize - bodyStart);
      dataBytes = size === 0xffffffff || size > remaining ? remaining : size;
      if (fmt) break;
    }

    const padded = size + (size % 2);
    const next = bodyStart + padded;
    if (next <= offset) break;
    offset = next;
  }

  if (!fmt || dataOffset === null || dataBytes === null) return null;
  const effectiveByteRate =
    fmt.byteRate > 0 ? fmt.byteRate : fmt.sampleRate * fmt.channels * (fmt.bitsPerSample / 8);
  if (!Number.isFinite(effectiveByteRate) || effectiveByteRate <= 0) return null;
  const blockAlign =
    fmt.blockAlign > 0 ? fmt.blockAlign : Math.max(1, Math.floor(fmt.channels * (fmt.bitsPerSample / 8)));

  return {
    audioFormat: fmt.audioFormat,
    channels: fmt.channels,
    sampleRate: fmt.sampleRate,
    byteRate: effectiveByteRate,
    blockAlign,
    bitsPerSample: fmt.bitsPerSample,
    dataOffset,
    dataBytes,
    durationSec: dataBytes / effectiveByteRate,
  };
}

/**
 * Read RIFF/WAVE metadata and exact duration from an on-disk WAV file without
 * loading the audio payload into memory. Walks chunk headers with `readSync`
 * so even multi-hundred-MB WAVs only read a few dozen bytes.
 *
 * Returns `null` if the file does not exist or is not a valid WAV.
 */
export function readWavInfo(wavPath: string): WavInfo | null {
  let fd: number | null = null;
  try {
    const fileSize = statSync(wavPath).size;
    fd = openSync(wavPath, "r");
    // ffmpeg's header (RIFF, fmt, LIST/INFO, data) sits in the first few hundred bytes.
    const head = new Uint8Array(Math.min(fileSize, WAV_HEADER_SCAN_BYTES));
    const n = readSync(fd, head, 0, head.byteLength, 0);
    return parseWavHeader(head.subarray(0, n), fileSize);
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close error.
      }
    }
  }
}

/**
 * Compute per-window transcription timeout in milliseconds:
 * `Math.max(120_000, Math.ceil(windowSeconds * 2 * 1000))`, capped at 60 min.
 */
export function computeWindowTimeoutMs(
  windowSeconds: number,
  opts: { minMs?: number; maxMs?: number } = {},
): number {
  const minMs = opts.minMs ?? MIN_WINDOW_TIMEOUT_MS;
  const maxMs = opts.maxMs ?? MAX_WINDOW_TIMEOUT_MS;
  if (typeof windowSeconds !== "number" || !Number.isFinite(windowSeconds) || windowSeconds <= 0) {
    return minMs;
  }
  const scaled = Math.ceil(windowSeconds * 2 * 1000);
  return Math.min(maxMs, Math.max(minMs, scaled));
}

/**
 * Build the `ffmpeg silencedetect` argv for scanning a slice `[searchStartSec,
 * searchStartSec + searchDurationSec]` of the transcoded WAV.
 *
 * `-ss` is placed before `-i` for fast input seeking on PCM WAV, so reported
 * `silence_start` / `silence_end` offsets are relative to `searchStartSec`.
 */
export function buildSilenceDetectArgs(
  ffmpegPath: string,
  wavPath: string,
  searchStartSec: number,
  searchDurationSec: number,
  opts: { noiseDb?: number; minSilenceSec?: number } = {},
): string[] {
  const noiseDb = opts.noiseDb ?? -30;
  const minSilenceSec = opts.minSilenceSec ?? 0.3;
  return [
    ffmpegPath,
    "-nostdin",
    "-ss",
    searchStartSec.toFixed(3),
    "-t",
    searchDurationSec.toFixed(3),
    "-i",
    wavPath,
    "-af",
    `silencedetect=noise=${noiseDb}dB:d=${minSilenceSec}`,
    "-f",
    "null",
    "-",
  ];
}

const SILENCE_START_RE = /silence_start:\s*(-?\d+(?:\.\d+)?)/;
const SILENCE_END_RE = /silence_end:\s*(-?\d+(?:\.\d+)?)(?:\s*\|\s*silence_duration:\s*(-?\d+(?:\.\d+)?))?/;

/**
 * Parse `ffmpeg silencedetect` stderr lines into relative silence intervals
 * clamped to `[0, searchDurationSec]`. Handles an open trailing `silence_start`
 * that extends through the end of the searched slice.
 */
export function parseSilenceIntervals(stderr: string, searchDurationSec: number): SilenceInterval[] {
  const intervals: SilenceInterval[] = [];
  let openStart: number | null = null;

  for (const line of stderr.split(/\r?\n/)) {
    const startMatch = SILENCE_START_RE.exec(line);
    if (startMatch) {
      const raw = Number(startMatch[1]);
      if (Number.isFinite(raw)) {
        openStart = Math.max(0, Math.min(searchDurationSec, raw));
      }
      continue;
    }
    const endMatch = SILENCE_END_RE.exec(line);
    if (endMatch) {
      const rawEnd = Number(endMatch[1]);
      const rawDur = endMatch[2] !== undefined ? Number(endMatch[2]) : undefined;
      if (Number.isFinite(rawEnd)) {
        const end = Math.max(0, Math.min(searchDurationSec, rawEnd));
        const start =
          openStart !== null
            ? openStart
            : rawDur !== undefined && Number.isFinite(rawDur)
              ? Math.max(0, end - rawDur)
              : null;
        openStart = null;
        if (start !== null && end > start) {
          intervals.push({ start, end, duration: end - start });
        }
      }
    }
  }

  // Silence extending through the end of the search slice emits `silence_start`
  // with no closing `silence_end`.
  if (openStart !== null && searchDurationSec > openStart) {
    intervals.push({
      start: openStart,
      end: searchDurationSec,
      duration: searchDurationSec - openStart,
    });
  }

  return intervals;
}

/**
 * Pick the best cut point (in absolute seconds) from detected silence intervals
 * inside `[searchStartSec, targetEndSec]`.
 *
 * Chooses the midpoint of the longest detected silence (cleanest pause between
 * phrases). Falls back to exact `targetEndSec` when no usable silence was found.
 */
export function pickSilenceCutPoint(
  searchStartSec: number,
  targetEndSec: number,
  intervals: readonly SilenceInterval[],
): number {
  const maxRel = Math.max(0, targetEndSec - searchStartSec);
  let best: SilenceInterval | null = null;
  for (const interval of intervals) {
    const start = Math.max(0, Math.min(maxRel, interval.start));
    const end = Math.max(0, Math.min(maxRel, interval.end));
    const duration = end - start;
    if (duration <= 0) continue;
    if (!best || duration > best.duration) {
      best = { start, end, duration };
    }
  }
  if (!best) return targetEndSec;
  const cut = searchStartSec + (best.start + best.end) / 2;
  if (!Number.isFinite(cut) || cut <= searchStartSec || cut > targetEndSec) {
    return targetEndSec;
  }
  return roundSec(cut);
}

/**
 * Plan silence-aligned windows covering `[0, totalDurationSec]` with no gaps
 * and no overlap.
 *
 * Returns a single window with zero `ffmpeg` calls when `totalDurationSec <=
 * windowSec`. For longer recordings, scans the last `silenceSearchSec` (default
 * 30 s) of each window using `ffmpeg silencedetect` and cuts at the longest
 * pause's midpoint, falling back to the exact `cursor + windowSec` boundary if
 * `silencedetect` finds nothing or fails.
 */
export async function planAudioWindows(
  wavPath: string,
  totalDurationSec: number,
  opts: {
    ffmpegPath: string;
    spawn: SpawnRunner;
    windowSec?: number;
    silenceSearchSec?: number;
    silenceTimeoutMs?: number;
  },
): Promise<AudioWindow[]> {
  const windowSec = opts.windowSec ?? DEFAULT_WINDOW_SEC;
  const silenceSearchSec = opts.silenceSearchSec ?? DEFAULT_SILENCE_SEARCH_SEC;
  const silenceTimeoutMs = opts.silenceTimeoutMs ?? SILENCEDETECT_TIMEOUT_MS;

  if (totalDurationSec <= windowSec || windowSec <= 0) {
    return [
      {
        index: 0,
        startSec: 0,
        endSec: totalDurationSec,
        durationSec: totalDurationSec,
      },
    ];
  }

  const windows: AudioWindow[] = [];
  let cursor = 0;

  while (totalDurationSec - cursor > windowSec) {
    const targetEnd = cursor + windowSec;
    // Clamp search width to at most half the window so cuts always advance well past `cursor`.
    const searchWidth = Math.min(silenceSearchSec, windowSec / 2);
    const searchStart = targetEnd - searchWidth;

    let cut = targetEnd;
    if (searchWidth > 0) {
      const res = await opts.spawn(
        buildSilenceDetectArgs(opts.ffmpegPath, wavPath, searchStart, searchWidth),
        { timeoutMs: silenceTimeoutMs },
      );
      if (res.exitCode === 125 && res.stderr.includes("transcription stopped")) {
        throw new Error("transcription stopped");
      }
      if (res.exitCode === 0) {
        const intervals = parseSilenceIntervals(res.stderr, searchWidth);
        cut = pickSilenceCutPoint(searchStart, targetEnd, intervals);
      }
    }

    // Defensive forward-progress guard.
    if (!Number.isFinite(cut) || cut <= cursor + MIN_TAIL_SLIVER_SEC || cut > targetEnd) {
      cut = targetEnd;
    }

    windows.push({
      index: windows.length,
      startSec: cursor,
      endSec: cut,
      durationSec: roundSec(cut - cursor),
    });
    cursor = cut;
  }

  const remaining = totalDurationSec - cursor;
  if (remaining > MIN_TAIL_SLIVER_SEC || windows.length === 0) {
    windows.push({
      index: windows.length,
      startSec: cursor,
      endSec: totalDurationSec,
      durationSec: roundSec(remaining),
    });
  } else if (remaining > 0 && windows.length > 0) {
    // Absorb sub-50 ms rounding dust into the last window so zero samples are lost.
    const last = windows[windows.length - 1]!;
    last.endSec = totalDurationSec;
    last.durationSec = roundSec(totalDurationSec - last.startSec);
  }

  return windows;
}

/** Build a canonical 44-byte RIFF/WAVE PCM header matching `wavInfo` for `dataBytes`. */
export function buildPcmWavHeader(wavInfo: WavInfo, dataBytes: number): Uint8Array {
  const buf = new ArrayBuffer(44);
  const view = new DataView(buf);
  const ascii = (off: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i));
  };
  ascii(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, wavInfo.channels, true);
  view.setUint32(24, wavInfo.sampleRate, true);
  view.setUint32(28, wavInfo.byteRate, true);
  view.setUint16(32, wavInfo.blockAlign, true);
  view.setUint16(34, wavInfo.bitsPerSample, true);
  ascii(36, "data");
  view.setUint32(40, dataBytes, true);
  return new Uint8Array(buf);
}

/**
 * Slice `[startSec, endSec)` from an uncompressed PCM WAV on disk into a new
 * standalone 44-byte-header WAV file, streaming in bounded 1 MiB chunks (never
 * loading the source WAV into RAM).
 */
export async function sliceWavWindow(
  srcWavPath: string,
  wavInfo: WavInfo,
  startSec: number,
  endSec: number,
  destWavPath: string,
): Promise<void> {
  const totalFrames = Math.floor(wavInfo.dataBytes / wavInfo.blockAlign);
  const startFrame = Math.max(0, Math.min(totalFrames, Math.floor(startSec * wavInfo.sampleRate)));
  const endFrame = Math.max(startFrame, Math.min(totalFrames, Math.ceil(endSec * wavInfo.sampleRate)));
  const startByte = startFrame * wavInfo.blockAlign;
  const sliceBytes = (endFrame - startFrame) * wavInfo.blockAlign;

  const src = await open(srcWavPath, "r");
  let dst: Awaited<ReturnType<typeof open>> | null = null;
  try {
    dst = await open(destWavPath, "w");
    await dst.write(buildPcmWavHeader(wavInfo, sliceBytes), 0, 44, 0);
    const chunkBuf = new Uint8Array(Math.min(SLICE_COPY_CHUNK_BYTES, Math.max(4096, sliceBytes)));
    let copied = 0;
    while (copied < sliceBytes) {
      const toRead = Math.min(chunkBuf.byteLength, sliceBytes - copied);
      const { bytesRead } = await src.read(chunkBuf, 0, toRead, wavInfo.dataOffset + startByte + copied);
      if (bytesRead <= 0) break;
      await dst.write(chunkBuf, 0, bytesRead, 44 + copied);
      copied += bytesRead;
    }
  } finally {
    await Promise.all([src.close().catch(() => {}), dst?.close().catch(() => {})]);
  }
}

/**
 * Concatenate transcripts from sequentially transcribed windows and shift any
 * timestamped segments by each window's `startSec` offset.
 */
export function mergeWindowResults(
  parts: ReadonlyArray<{ startSec: number; result: TranscribeResult }>,
): {
  text: string;
  segments?: TranscriptSegment[];
  speakers?: string[];
  language?: string;
} {
  const texts: string[] = [];
  const segments: TranscriptSegment[] = [];
  let sawSegments = false;
  const speakersSeen = new Set<string>();
  const speakers: string[] = [];
  let language: string | undefined;

  for (const part of parts) {
    const trimmed = part.result.text.trim();
    if (trimmed.length > 0) {
      texts.push(trimmed);
    }
    if (part.result.segments) {
      sawSegments = true;
      for (const seg of part.result.segments) {
        const shifted: TranscriptSegment = {
          start: roundSec(seg.start + part.startSec),
          end: roundSec(seg.end + part.startSec),
          text: seg.text,
          ...(seg.speaker ? { speaker: seg.speaker } : {}),
        };
        segments.push(shifted);
        if (seg.speaker && !speakersSeen.has(seg.speaker)) {
          speakersSeen.add(seg.speaker);
          speakers.push(seg.speaker);
        }
      }
    }
    if (part.result.speakers) {
      for (const sp of part.result.speakers) {
        if (!speakersSeen.has(sp)) {
          speakersSeen.add(sp);
          speakers.push(sp);
        }
      }
    }
    if (!language && part.result.language) {
      language = part.result.language;
    }
  }

  return {
    text: texts.join(" "),
    ...(sawSegments ? { segments } : {}),
    ...(speakers.length > 0 ? { speakers } : {}),
    ...(language ? { language } : {}),
  };
}

function roundSec(n: number): number {
  return Math.round(n * 1000) / 1000;
}
