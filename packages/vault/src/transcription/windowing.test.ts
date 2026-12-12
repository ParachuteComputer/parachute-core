import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  buildPcmWavHeader,
  buildSilenceDetectArgs,
  computeWindowTimeoutMs,
  MAX_WINDOW_TIMEOUT_MS,
  mergeWindowResults,
  MIN_WINDOW_TIMEOUT_MS,
  parseSilenceIntervals,
  parseWavHeader,
  pickSilenceCutPoint,
  planAudioWindows,
  readWavInfo,
  sliceWavWindow,
} from "./windowing.ts";
import { resolveFfmpeg } from "./resolve-binary.ts";
import { defaultSpawnRunner, type SpawnRunner } from "./spawn.ts";

/** Build a 16 kHz mono 16-bit PCM WAV with an optional `LIST/INFO` chunk before `data`. */
function makeSyntheticWav(durationSec: number, opts: { withListChunk?: boolean; streamingSize?: boolean } = {}): Uint8Array {
  const sampleRate = 16000;
  const channels = 1;
  const bitsPerSample = 16;
  const blockAlign = 2;
  const byteRate = sampleRate * blockAlign;
  const dataBytes = Math.round(durationSec * sampleRate) * blockAlign;

  const listChunk = opts.withListChunk
    ? (() => {
        // LIST chunk with 26-byte payload (matches ffmpeg's real Lavf INFO chunk).
        const payload = 26;
        const b = new Uint8Array(8 + payload);
        const v = new DataView(b.buffer);
        b.set([0x4c, 0x49, 0x53, 0x54], 0); // "LIST"
        v.setUint32(4, payload, true);
        return b;
      })()
    : new Uint8Array(0);

  const totalSize = 12 + 24 + listChunk.byteLength + 8 + dataBytes;
  const out = new Uint8Array(totalSize);
  const v = new DataView(out.buffer);
  const ascii = (off: number, s: string) => {
    for (let i = 0; i < s.length; i++) out[off + i] = s.charCodeAt(i);
  };
  ascii(0, "RIFF");
  v.setUint32(4, totalSize - 8, true);
  ascii(8, "WAVE");

  // fmt chunk
  ascii(12, "fmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); // PCM
  v.setUint16(22, channels, true);
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, byteRate, true);
  v.setUint16(32, blockAlign, true);
  v.setUint16(34, bitsPerSample, true);

  let off = 36;
  if (listChunk.byteLength > 0) {
    out.set(listChunk, off);
    off += listChunk.byteLength;
  }

  ascii(off, "data");
  v.setUint32(off + 4, opts.streamingSize ? 0xffffffff : dataBytes, true);
  // Fill PCM with recognizable ramp bytes so slice integrity can be verified.
  for (let i = 0; i < dataBytes; i++) {
    out[off + 8 + i] = i & 0xff;
  }
  return out;
}

describe("parseWavHeader & readWavInfo — exact PCM duration without subprocesses", () => {
  test("computes exact duration from a standard 44-byte 16 kHz mono WAV", () => {
    const wav = makeSyntheticWav(2.5);
    const info = parseWavHeader(wav);
    expect(info).not.toBeNull();
    expect(info!.sampleRate).toBe(16000);
    expect(info!.channels).toBe(1);
    expect(info!.bitsPerSample).toBe(16);
    expect(info!.byteRate).toBe(32000);
    expect(info!.dataOffset).toBe(44);
    expect(info!.dataBytes).toBe(80_000);
    expect(info!.durationSec).toBe(2.5);
  });

  test("skips ffmpeg's LIST/INFO metadata chunk before data when computing duration", () => {
    const dir = mkdtempSync(join(tmpdir(), "wav-info-"));
    try {
      const wavPath = join(dir, "ffmpeg-like.wav");
      writeFileSync(wavPath, makeSyntheticWav(3.25, { withListChunk: true }));
      const info = readWavInfo(wavPath);
      expect(info).not.toBeNull();
      expect(info!.dataOffset).toBe(78); // 44 + 34-byte LIST chunk
      expect(info!.dataBytes).toBe(104_000);
      expect(info!.durationSec).toBe(3.25);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("handles streaming WAV 0xffffffff data size by clamping to file size", () => {
    const dir = mkdtempSync(join(tmpdir(), "wav-stream-"));
    try {
      const wavPath = join(dir, "stream.wav");
      writeFileSync(wavPath, makeSyntheticWav(1.5, { streamingSize: true }));
      const info = readWavInfo(wavPath);
      expect(info).not.toBeNull();
      expect(info!.durationSec).toBe(1.5);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("returns null for non-WAV bytes or missing files", () => {
    expect(parseWavHeader(new Uint8Array([1, 2, 3, 4]))).toBeNull();
    expect(readWavInfo("/definitely/missing/audio.wav")).toBeNull();
  });
});

describe("silence parsing & cut point selection", () => {
  test("parseSilenceIntervals handles multiple intervals and trailing open silence_start", () => {
    const stderr = [
      "[Parsed_silencedetect_0 @ 0x1] silence_start: 2.0",
      "[Parsed_silencedetect_0 @ 0x1] silence_end: 2.6 | silence_duration: 0.6",
      "[Parsed_silencedetect_0 @ 0x1] silence_start: 14.0",
      "[Parsed_silencedetect_0 @ 0x1] silence_end: 16.4 | silence_duration: 2.4",
      "[Parsed_silencedetect_0 @ 0x1] silence_start: 28.5",
    ].join("\n");
    const intervals = parseSilenceIntervals(stderr, 30);
    expect(intervals).toHaveLength(3);
    expect(intervals[0]).toEqual({ start: 2.0, end: 2.6, duration: expect.closeTo(0.6, 5) });
    expect(intervals[1]).toEqual({ start: 14.0, end: 16.4, duration: expect.closeTo(2.4, 5) });
    expect(intervals[2]).toEqual({ start: 28.5, end: 30, duration: expect.closeTo(1.5, 5) });
  });

  test("pickSilenceCutPoint picks the midpoint of the longest silence interval", () => {
    const cut = pickSilenceCutPoint(570, 600, [
      { start: 2, end: 2.6, duration: 0.6 },
      { start: 14, end: 16.4, duration: 2.4 },
      { start: 28.5, end: 30, duration: 1.5 },
    ]);
    expect(cut).toBe(585.2); // 570 + (14 + 16.4) / 2
  });

  test("pickSilenceCutPoint falls back to exact targetEnd when no silence is found", () => {
    expect(pickSilenceCutPoint(570, 600, [])).toBe(600);
  });

  test("buildSilenceDetectArgs seeks with -ss/-t and runs silencedetect to null muxer", () => {
    const args = buildSilenceDetectArgs("ffmpeg", "/tmp/a.wav", 570, 30);
    expect(args).toEqual([
      "ffmpeg",
      "-nostdin",
      "-ss",
      "570.000",
      "-t",
      "30.000",
      "-i",
      "/tmp/a.wav",
      "-af",
      "silencedetect=noise=-30dB:d=0.3",
      "-f",
      "null",
      "-",
    ]);
  });
});

describe("planAudioWindows", () => {
  test("short audio (<= windowSec) returns a single window with zero silencedetect spawns", async () => {
    let spawns = 0;
    const spawn: SpawnRunner = async () => {
      spawns++;
      return { exitCode: 0, stdout: "", stderr: "" };
    };
    const windows = await planAudioWindows("/tmp/short.wav", 600, {
      ffmpegPath: "ffmpeg",
      spawn,
      windowSec: 600,
    });
    expect(windows).toEqual([{ index: 0, startSec: 0, endSec: 600, durationSec: 600 }]);
    expect(spawns).toBe(0);
  });

  test("long audio cuts at quietest point in last 30s and falls back to exact mark when no silence exists", async () => {
    const calls: string[][] = [];
    const spawn: SpawnRunner = async (cmd) => {
      calls.push(cmd);
      // First cut (around 600s): silence found from +10s to +14s (midpoint = 570 + 12 = 582s).
      if (calls.length === 1) {
        return {
          exitCode: 0,
          stdout: "",
          stderr: "silence_start: 10.0\nsilence_end: 14.0 | silence_duration: 4.0\n",
        };
      }
      // Second cut (around 1182s): no silence detected → falls back to exact 1182s.
      return { exitCode: 0, stdout: "", stderr: "" };
    };

    const windows = await planAudioWindows("/tmp/long.wav", 1500, {
      ffmpegPath: "ffmpeg",
      spawn,
      windowSec: 600,
      silenceSearchSec: 30,
    });
    expect(windows).toEqual([
      { index: 0, startSec: 0, endSec: 582, durationSec: 582 },
      { index: 1, startSec: 582, endSec: 1182, durationSec: 600 },
      { index: 2, startSec: 1182, endSec: 1500, durationSec: 318 },
    ]);
    expect(calls).toHaveLength(2);
    // Cut 1 searched [570, 600], cut 2 searched [1152, 1182].
    expect(calls[0]![calls[0]!.indexOf("-ss") + 1]).toBe("570.000");
    expect(calls[1]![calls[1]!.indexOf("-ss") + 1]).toBe("1152.000");
  });

  test("gracefully falls back to exact window mark when silencedetect exits non-zero", async () => {
    const windows = await planAudioWindows("/tmp/long.wav", 1250, {
      ffmpegPath: "ffmpeg",
      spawn: async () => ({ exitCode: 1, stdout: "", stderr: "filter error" }),
      windowSec: 600,
      silenceSearchSec: 30,
    });
    expect(windows).toEqual([
      { index: 0, startSec: 0, endSec: 600, durationSec: 600 },
      { index: 1, startSec: 600, endSec: 1200, durationSec: 600 },
      { index: 2, startSec: 1200, endSec: 1250, durationSec: 50 },
    ]);
  });
});

describe("sliceWavWindow & buildPcmWavHeader", () => {
  test("slices a PCM WAV into standalone readable WAV windows with exact durations", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wav-slice-"));
    try {
      const srcPath = join(dir, "full.wav");
      writeFileSync(srcPath, makeSyntheticWav(5.0, { withListChunk: true }));
      const info = readWavInfo(srcPath)!;
      expect(info.durationSec).toBe(5.0);

      const w1 = join(dir, "w1.wav");
      const w2 = join(dir, "w2.wav");
      await sliceWavWindow(srcPath, info, 0, 2.25, w1);
      await sliceWavWindow(srcPath, info, 2.25, 5.0, w2);

      const i1 = readWavInfo(w1)!;
      const i2 = readWavInfo(w2)!;
      expect(i1.durationSec).toBe(2.25);
      expect(i2.durationSec).toBe(2.75);
      expect(i1.dataOffset).toBe(44);
      expect(i2.dataOffset).toBe(44);
      expect(buildPcmWavHeader(info, 64000).byteLength).toBe(44);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("computeWindowTimeoutMs", () => {
  test("scales proportionally to window length with 120s floor and 60m cap", () => {
    expect(computeWindowTimeoutMs(0)).toBe(MIN_WINDOW_TIMEOUT_MS);
    expect(computeWindowTimeoutMs(30)).toBe(MIN_WINDOW_TIMEOUT_MS);
    expect(computeWindowTimeoutMs(60)).toBe(MIN_WINDOW_TIMEOUT_MS);
    expect(computeWindowTimeoutMs(300)).toBe(600_000);
    expect(computeWindowTimeoutMs(600)).toBe(1_200_000);
    expect(computeWindowTimeoutMs(5000)).toBe(MAX_WINDOW_TIMEOUT_MS);
  });
});

describe("mergeWindowResults", () => {
  test("concatenates window text, shifts segment timestamps by startSec, and merges speakers", () => {
    const merged = mergeWindowResults([
      {
        startSec: 0,
        result: {
          text: "First window words.",
          language: "en",
          segments: [
            { start: 0.5, end: 4.2, text: "First window words.", speaker: "SPEAKER_00" },
          ],
          speakers: ["SPEAKER_00"],
        },
      },
      {
        startSec: 582.5,
        result: {
          text: "   ", // silent window skipped in text join
        },
      },
      {
        startSec: 1182.5,
        result: {
          text: "Third window words.",
          segments: [
            { start: 1.25, end: 6.75, text: "Third window words.", speaker: "SPEAKER_01" },
          ],
          speakers: ["SPEAKER_00", "SPEAKER_01"],
        },
      },
    ]);

    expect(merged.text).toBe("First window words. Third window words.");
    expect(merged.language).toBe("en");
    expect(merged.speakers).toEqual(["SPEAKER_00", "SPEAKER_01"]);
    expect(merged.segments).toEqual([
      { start: 0.5, end: 4.2, text: "First window words.", speaker: "SPEAKER_00" },
      { start: 1183.75, end: 1189.25, text: "Third window words.", speaker: "SPEAKER_01" },
    ]);
  });
});

const liveFfmpeg = resolveFfmpeg();

describe.skipIf(!liveFfmpeg)("LIVE ffmpeg — real WAV duration, silencedetect & slicing", () => {
  test("transcodes, reads exact duration, finds real silence cut, and slices valid window WAVs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wav-live-ff-"));
    try {
      const fullWav = join(dir, "spoken-and-silent.wav");
      // 2.5s tone + 1.0s silence (2.5..3.5, midpoint 3.0) + 2.5s tone = 6.0s total.
      const gen = await defaultSpawnRunner([
        liveFfmpeg!,
        "-nostdin",
        "-y",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:duration=2.5",
        "-f",
        "lavfi",
        "-i",
        "anullsrc=r=16000:cl=mono:d=1.0",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:duration=2.5",
        "-filter_complex",
        "[0:a][1:a][2:a]concat=n=3:v=0:a=1",
        "-ar",
        "16000",
        "-ac",
        "1",
        fullWav,
      ]);
      expect(gen.exitCode).toBe(0);

      const info = readWavInfo(fullWav)!;
      expect(info).not.toBeNull();
      expect(info.sampleRate).toBe(16000);
      expect(info.channels).toBe(1);
      expect(info.durationSec).toBeCloseTo(6.0, 1);

      // Window size 4.0s, silence search last 2.0s ([2.0, 4.0]) → should cut near 3.0s inside the 2.5..3.5s silence!
      const windows = await planAudioWindows(fullWav, info.durationSec, {
        ffmpegPath: liveFfmpeg!,
        spawn: defaultSpawnRunner,
        windowSec: 4.0,
        silenceSearchSec: 2.0,
      });
      expect(windows).toHaveLength(2);
      expect(windows[0]!.endSec).toBeGreaterThan(2.5);
      expect(windows[0]!.endSec).toBeLessThan(3.5);
      expect(windows[1]!.startSec).toBe(windows[0]!.endSec);

      const w0 = join(dir, "w0.wav");
      const w1 = join(dir, "w1.wav");
      await sliceWavWindow(fullWav, info, windows[0]!.startSec, windows[0]!.endSec, w0);
      await sliceWavWindow(fullWav, info, windows[1]!.startSec, windows[1]!.endSec, w1);
      expect(existsSync(w0)).toBe(true);
      expect(existsSync(w1)).toBe(true);
      expect(readWavInfo(w0)!.durationSec + readWavInfo(w1)!.durationSec).toBeCloseTo(6.0, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
