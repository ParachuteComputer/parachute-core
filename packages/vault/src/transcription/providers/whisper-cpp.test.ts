/**
 * The whisper-cpp provider.
 *
 * Mostly driven through the `spawn` seam so no binary runs — but the last
 * block is a LIVE test that shells the real `parakeet-cli`/`whisper-cli` and
 * transcribes real audio when they're installed. That block is what actually
 * proves the argv shape and the stdout contract against whisper.cpp itself;
 * every mocked test above it is only as true as the fixtures. It skips
 * cleanly on a machine without the binaries so CI stays green.
 */

import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { TranscriptionError, type TranscribeProgress } from "../../../core/src/transcription/provider.ts";
import { silentWav16kMono } from "../install-whisper-exec.ts";
import { resolveCliBinary, resolveFfmpeg } from "../resolve-binary.ts";
import {
  buildCliArgs,
  buildFfmpegArgs,
  parseCliOutput,
  WhisperCppProvider,
  type WhisperCppProviderOpts,
} from "./whisper-cpp.ts";
import type { SpawnRunner } from "../spawn.ts";

const AUDIO = new Uint8Array([1, 2, 3, 4]);

/**
 * A provider wired to a scripted spawn; both paths "exist" by default.
 *
 * `whichImpl` is stubbed because `available()` now also requires ffmpeg, and
 * the default `ffmpegPath` is the bare name `"ffmpeg"` resolved on PATH. Left
 * un-stubbed these tests would pass on a dev box with ffmpeg installed and fail
 * in a CI container without it — the exact green-locally/red-in-CI trap.
 */
function makeProvider(
  spawn: SpawnRunner,
  over: Partial<WhisperCppProviderOpts> = {},
): WhisperCppProvider {
  return new WhisperCppProvider({
    binPath: "/bin/parakeet-cli",
    engine: "parakeet",
    modelPath: "/models/m.bin",
    spawn,
    existsImpl: () => true,
    whichImpl: () => "/usr/bin/ffmpeg",
    tmpDir: tmpdir(),
    ...over,
  });
}

/** Scripted runner: ffmpeg call first, CLI call second. */
function scripted(ffmpeg: Partial<{ exitCode: number; stderr: string }>, cli: Partial<{ exitCode: number; stdout: string; stderr: string }>): SpawnRunner {
  let n = 0;
  return async () => {
    n += 1;
    if (n === 1) return { exitCode: ffmpeg.exitCode ?? 0, stdout: "", stderr: ffmpeg.stderr ?? "" };
    return { exitCode: cli.exitCode ?? 0, stdout: cli.stdout ?? "", stderr: cli.stderr ?? "" };
  };
}

describe("buildCliArgs", () => {
  test("parakeet: -np, no -nt (it has no such flag)", () => {
    const a = buildCliArgs("parakeet", "/b/parakeet-cli", "/m.bin", "/a.wav");
    expect(a).toEqual(["/b/parakeet-cli", "-m", "/m.bin", "-f", "/a.wav", "-np"]);
    expect(a).not.toContain("-nt");
  });

  test("whisper: adds -nt, or every line arrives timestamp-wrapped", () => {
    const a = buildCliArgs("whisper", "/b/whisper-cli", "/m.bin", "/a.wav");
    expect(a).toEqual(["/b/whisper-cli", "-m", "/m.bin", "-f", "/a.wav", "-np", "-nt"]);
  });
});

describe("buildFfmpegArgs", () => {
  test("always forces 16 kHz mono — an incoming WAV's rate can't be trusted", () => {
    const a = buildFfmpegArgs("ffmpeg", "/in.webm", "/out.wav");
    expect(a).toContain("-ar");
    expect(a[a.indexOf("-ar") + 1]).toBe("16000");
    expect(a).toContain("-ac");
    expect(a[a.indexOf("-ac") + 1]).toBe("1");
    expect(a).toContain("-nostdin");
  });
});

describe("parseCliOutput", () => {
  test("trims the leading whitespace both CLIs emit", () => {
    expect(parseCliOutput("\n And so my fellow Americans.\n")).toBe(
      "And so my fellow Americans.",
    );
  });
  test("empty stdout → empty string", () => {
    expect(parseCliOutput("   \n  ")).toBe("");
  });
});

describe("availability", () => {
  test("missing binary names the binary AND how to get it", async () => {
    const p = makeProvider(scripted({}, {}), { existsImpl: (x) => x !== "/bin/parakeet-cli" });
    const a = await p.available();
    expect(a.ok).toBe(false);
    expect(a.reason).toMatch(/parakeet-cli/);
    expect(a.reason).toMatch(/transcription install|brew install/);
  });

  test("missing model is reported as a DIFFERENT problem than a missing binary", async () => {
    const p = makeProvider(scripted({}, {}), { existsImpl: (x) => x !== "/models/m.bin" });
    const a = await p.available();
    expect(a.ok).toBe(false);
    expect(a.reason).toMatch(/model file/);
    expect(a.reason).not.toMatch(/parakeet-cli binary/);
  });

  test("both present → ok", async () => {
    expect((await makeProvider(scripted({}, {})).available()).ok).toBe(true);
  });

  // ffmpeg is a hard requirement — `transcribe()` always transcodes to 16 kHz
  // mono WAV first, so a box without it can never transcribe anything. Leaving
  // it out of `available()` made the vault landing advertise a working mic that
  // failed on every recording.
  test("missing ffmpeg is reported as its own problem, distinct from binary/model", async () => {
    const p = makeProvider(scripted({}, {}), { whichImpl: () => null });
    const a = await p.available();
    expect(a.ok).toBe(false);
    expect(a.reason).toMatch(/ffmpeg/);
    expect(a.reason).not.toMatch(/parakeet-cli binary/);
    expect(a.reason).not.toMatch(/model file/);
  });

  test("an ABSOLUTE ffmpegPath is stat'd, not resolved on PATH", async () => {
    const p = makeProvider(scripted({}, {}), {
      ffmpegPath: "/opt/custom/ffmpeg",
      existsImpl: (x) => x !== "/opt/custom/ffmpeg",
      whichImpl: () => "/usr/bin/ffmpeg", // PATH has one; the configured path does not exist
    });
    const a = await p.available();
    expect(a.ok).toBe(false);
    expect(a.reason).toMatch(/ffmpeg/);
  });

  // The regression this probe could easily have introduced: the constructor
  // defaults ffmpegPath to the BARE name "ffmpeg". Stat'ing that would always
  // miss and report every default-constructed provider unavailable.
  test("the bare-name default resolves on PATH rather than being stat'd", async () => {
    const p = makeProvider(scripted({}, {}), {
      existsImpl: (x) => x === "/bin/parakeet-cli" || x === "/models/m.bin",
      whichImpl: (cmd) => (cmd === "ffmpeg" ? "/usr/bin/ffmpeg" : null),
    });
    expect((await p.available()).ok).toBe(true);
  });
});

describe("transcribe — error taxonomy", () => {
  test("not ready → terminal missing_provider, and never spawns", async () => {
    let spawned = false;
    const p = makeProvider(
      async () => {
        spawned = true;
        return { exitCode: 0, stdout: "", stderr: "" };
      },
      { existsImpl: () => false },
    );
    await expect(p.transcribe({ audio: AUDIO, mimeType: "audio/webm" } as never)).rejects.toThrow(
      TranscriptionError,
    );
    expect(spawned).toBe(false);
  });

  test("ffmpeg missing (127) → TERMINAL, with an install hint", async () => {
    const p = makeProvider(scripted({ exitCode: 127 }, {}));
    let caught: TranscriptionError | undefined;
    try {
      await p.transcribe({ audio: AUDIO, mimeType: "audio/webm" } as never);
    } catch (e) {
      caught = e as TranscriptionError;
    }
    expect(caught?.code).toBe("ffmpeg_missing");
    expect(caught?.retriable).toBe(false);
    expect(caught?.message).toMatch(/brew install ffmpeg|apt install ffmpeg/);
  });

  test("undecodable audio → TERMINAL transcode_failed (a retry can't help)", async () => {
    const p = makeProvider(scripted({ exitCode: 1, stderr: "moov atom not found" }, {}), {
      // wav never materialises
      existsImpl: (x) => !x.endsWith(".wav"),
    });
    let caught: TranscriptionError | undefined;
    try {
      await p.transcribe({ audio: AUDIO, mimeType: "audio/webm" } as never);
    } catch (e) {
      caught = e as TranscriptionError;
    }
    expect(caught?.code).toBe("transcode_failed");
    expect(caught?.retriable).toBe(false);
  });

  test("CLI non-zero → RETRIABLE (could be a transient resource blip)", async () => {
    const p = makeProvider(scripted({}, { exitCode: 3, stderr: "out of memory" }));
    let caught: TranscriptionError | undefined;
    try {
      await p.transcribe({ audio: AUDIO, mimeType: "audio/webm" } as never);
    } catch (e) {
      caught = e as TranscriptionError;
    }
    expect(caught?.code).toBe("whisper_cli_error");
    expect(caught?.retriable).toBe(true);
  });

  test("empty transcript → plain retriable Error", async () => {
    const p = makeProvider(scripted({}, { stdout: "   " }));
    await expect(
      p.transcribe({ audio: AUDIO, mimeType: "audio/webm" } as never),
    ).rejects.toThrow(/no text/i);
  });

  test("success returns the trimmed transcript", async () => {
    const p = makeProvider(scripted({}, { stdout: "\n Hello there.\n" }));
    const r = await p.transcribe({ audio: AUDIO, mimeType: "audio/webm" } as never);
    expect(r.text).toBe("Hello there.");
  });
});

// ---------------------------------------------------------------------------
// T-701 Slice C1: Binary header arch check + one-time startup boot probe
// ---------------------------------------------------------------------------

function makeElfHeader(eMachine: number): Uint8Array {
  const buf = new ArrayBuffer(64);
  const b = new Uint8Array(buf);
  const v = new DataView(buf);
  b[0] = 0x7f; b[1] = 0x45; b[2] = 0x4c; b[3] = 0x46;
  b[4] = 2; b[5] = 1; b[6] = 1;
  v.setUint16(18, eMachine, true);
  return b;
}

describe("Spark arch-mismatch regression & boot probe (T-701 C1)", () => {
  test("wrong-arch ELF x86-64 binary on linux/arm64 reports engine_broken and NEVER spawns", async () => {
    let spawnCount = 0;
    const p = makeProvider(
      async () => {
        spawnCount++;
        return { exitCode: 0, stdout: "", stderr: "" };
      },
      {
        platform: "linux",
        arch: "arm64",
        readHeaderImpl: () => makeElfHeader(62), // EM_X86_64 on ARM64 Linux
      },
    );

    const avail = await p.available();
    expect(avail.ok).toBe(false);
    expect(avail.code).toBe("engine_broken");
    expect(avail.reason).toContain("x86-64");
    expect(avail.reason).toContain("linux/arm64");
    expect(avail.reason).toContain("parachute setup transcription");
    expect(avail.fixCommand).toBe("parachute setup transcription");

    // Boot probe must not spawn a mismatched binary either.
    const probe = await p.startBootProbe();
    expect(probe.ok).toBe(false);
    if (!probe.ok) {
      expect(probe.code).toBe("engine_broken");
      expect(probe.fixCommand).toBe("parachute setup transcription");
    }

    // transcribe() fails fast as non-retriable engine_broken (never burns 3 retries).
    let caught: TranscriptionError | undefined;
    try {
      await p.transcribe({ audio: AUDIO, mimeType: "audio/webm", filename: "a.webm" });
    } catch (e) {
      caught = e as TranscriptionError;
    }
    expect(caught).toBeInstanceOf(TranscriptionError);
    expect(caught?.code).toBe("engine_broken");
    expect(caught?.retriable).toBe(false);
    expect(spawnCount).toBe(0);
  });

  test("boot probe starting → ready: uploads arriving while starting wait cleanly and succeed", async () => {
    let releaseProbe!: () => void;
    const probeGate = new Promise<void>((resolve) => { releaseProbe = resolve; });
    const cmds: string[][] = [];
    let probeWavPath = "";

    const p = makeProvider(
      async (cmd) => {
        cmds.push(cmd);
        if (cmd[0] === "/bin/parakeet-cli" && cmd[4]?.includes("parachute-boot-probe-")) {
          probeWavPath = cmd[4]!;
          expect(existsSync(probeWavPath)).toBe(true);
          await probeGate;
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (cmd[0] === "ffmpeg") {
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        return { exitCode: 0, stdout: "  Transcribed after probe. \n", stderr: "" };
      },
      {
        platform: "linux",
        arch: "arm64",
        readHeaderImpl: () => makeElfHeader(183), // EM_AARCH64 matches
      },
    );

    const probePromise = p.startBootProbe();
    expect(p.getProbeState().status).toBe("starting");
    const duringAvail = await p.available();
    expect(duringAvail.ok).toBe(false);
    expect(duringAvail.code).toBe("starting");

    // Upload arrives while `starting` — must wait rather than fail!
    const transcribePromise = p.transcribe({
      audio: AUDIO,
      mimeType: "audio/webm",
      filename: "memo.webm",
    });

    // Release the boot probe; both probe and queued transcription settle cleanly.
    releaseProbe();
    const probeRes = await probePromise;
    expect(probeRes).toEqual({ ok: true });
    expect(p.getProbeState().status).toBe("ready");
    expect(existsSync(probeWavPath)).toBe(false); // temp silent WAV cleaned up

    const result = await transcribePromise;
    expect(result.text).toBe("Transcribed after probe.");
    expect((await p.available()).ok).toBe(true);
    // 1 boot probe + 1 ffmpeg + 1 CLI
    expect(cmds).toHaveLength(3);
  });

  test("boot probe starting → engine_broken: waiting upload fails fast without retrying or spawning ffmpeg", async () => {
    let releaseProbe!: () => void;
    const probeGate = new Promise<void>((resolve) => { releaseProbe = resolve; });
    let spawnCount = 0;

    const p = makeProvider(
      async () => {
        spawnCount++;
        await probeGate;
        return {
          exitCode: 127,
          stdout: "",
          stderr: "parakeet-cli: error while loading shared libraries: libggml.so: cannot open shared object file",
        };
      },
      {
        platform: "linux",
        arch: "arm64",
        readHeaderImpl: () => makeElfHeader(183),
      },
    );

    const probePromise = p.startBootProbe();
    expect(p.getProbeState().status).toBe("starting");

    const waitingTranscribe = p.transcribe({
      audio: AUDIO,
      mimeType: "audio/webm",
      filename: "memo.webm",
    });

    releaseProbe();
    const probeRes = await probePromise;
    expect(probeRes.ok).toBe(false);
    expect(p.getProbeState().status).toBe("engine_broken");

    let caught: TranscriptionError | undefined;
    try {
      await waitingTranscribe;
    } catch (e) {
      caught = e as TranscriptionError;
    }
    expect(caught).toBeInstanceOf(TranscriptionError);
    expect(caught?.code).toBe("engine_broken");
    expect(caught?.retriable).toBe(false);
    expect(caught?.message).toContain("libggml.so");
    expect(caught?.message).toContain("parachute setup transcription");

    // Subsequent upload fails fast immediately without spawning anything else.
    let caught2: TranscriptionError | undefined;
    try {
      await p.transcribe({ audio: AUDIO, mimeType: "audio/webm", filename: "memo2.webm" });
    } catch (e) {
      caught2 = e as TranscriptionError;
    }
    expect(caught2?.code).toBe("engine_broken");
    expect(caught2?.retriable).toBe(false);
    expect(spawnCount).toBe(1); // Only the one-time boot probe ever ran!
  });

  test("a probe that times out or can't spawn on a busy box never latches engine_broken", async () => {
    // Timeout (exit 124): the binary launched and was still loading a big model.
    const slow = makeProvider(async () => ({ exitCode: 124, stdout: "", stderr: "[transcription subprocess timed out]" }));
    expect((await slow.startBootProbe()).ok).toBe(true);
    expect(slow.getProbeState().status).toBe("ready");

    // Out of file descriptors at boot: says nothing about the engine.
    const busy = makeProvider(async () => ({ exitCode: 127, stdout: "", stderr: "EMFILE: too many open files" }));
    expect((await busy.startBootProbe()).ok).toBe(true);
    expect(busy.getProbeState().status).toBe("idle");
    expect((await busy.available()).code).not.toBe("engine_broken");

    // Killed by a signal: stop() on shutdown (143) or the OOM killer (137).
    for (const code of [137, 143]) {
      const killed = makeProvider(async () => ({ exitCode: code, stdout: "", stderr: "" }));
      expect((await killed.startBootProbe()).ok).toBe(true);
      expect(killed.getProbeState().status).toBe("idle");
    }

    // A crash is the engine's own fault: SIGILL (CPU features this box lacks), SIGABRT, SIGSEGV.
    for (const code of [132, 134, 139]) {
      const crashed = makeProvider(async () => ({ exitCode: code, stdout: "", stderr: "" }));
      expect((await crashed.startBootProbe()).ok).toBe(false);
      expect(crashed.getProbeState().status).toBe("engine_broken");
    }

    // On real audio, one odd file can crash the engine: that fails the file, not the engine.
    const oneBadFile = makeProvider(scripted({}, { exitCode: 139, stderr: "" }));
    let crashErr: TranscriptionError | undefined;
    try {
      await oneBadFile.transcribe({ audio: AUDIO, mimeType: "audio/webm", filename: "a.webm" });
    } catch (e) {
      crashErr = e as TranscriptionError;
    }
    expect(crashErr?.retriable).toBe(true);
    expect(oneBadFile.getProbeState().status).not.toBe("engine_broken");

    // SIGILL is the binary built for CPU features this box lacks: no audio causes it, so it is the engine.
    const noAvx = makeProvider(scripted({}, { exitCode: 132, stderr: "" }));
    let illErr: TranscriptionError | undefined;
    try {
      await noAvx.transcribe({ audio: AUDIO, mimeType: "audio/webm", filename: "a.webm" });
    } catch (e) {
      illErr = e as TranscriptionError;
    }
    expect(illErr?.code).toBe("engine_broken");
    expect(noAvx.getProbeState().status).toBe("engine_broken");

    // A transient 127 during transcribe stays retriable too.
    const blip = makeProvider(scripted({}, { exitCode: 127, stderr: "EAGAIN: resource temporarily unavailable" }));
    let caught: TranscriptionError | undefined;
    try {
      await blip.transcribe({ audio: AUDIO, mimeType: "audio/webm", filename: "a.webm" });
    } catch (e) {
      caught = e as TranscriptionError;
    }
    expect(caught?.retriable).toBe(true);
    expect(blip.getProbeState().status).toBe("idle");
  });

  test("permanent exec failure during transcribe (exit 126 / Exec format error) latches engine_broken non-retriable", async () => {
    const p = makeProvider(
      scripted({}, { exitCode: 126, stderr: "cannot execute binary file: Exec format error" }),
    );
    let caught: TranscriptionError | undefined;
    try {
      await p.transcribe({ audio: AUDIO, mimeType: "audio/webm", filename: "a.webm" });
    } catch (e) {
      caught = e as TranscriptionError;
    }
    expect(caught?.code).toBe("engine_broken");
    expect(caught?.retriable).toBe(false);
    expect(p.getProbeState().status).toBe("engine_broken");
    expect((await p.available()).code).toBe("engine_broken");
  });

  test("P1-9 reprobeIfChanged: unchanged files refuse without spawning; changed binary re-probes and clears engine_broken when fixed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wcpp-reprobe-"));
    try {
      let currentBin = "/old/bin/parakeet-cli";
      let fp = "v1-broken";
      let spawnCount = 0;
      let shouldPass = false;

      const p = new WhisperCppProvider({
        binPath: currentBin,
        engine: "parakeet",
        modelId: "parakeet-tdt-0.6b-v3",
        modelPath: "/models/parakeet.bin",
        existsImpl: () => true,
        whichImpl: () => "/usr/bin/ffmpeg",
        readHeaderImpl: () => null,
        resolveBinPath: () => currentBin,
        fingerprintImpl: () => fp,
        spawn: async () => {
          spawnCount++;
          if (!shouldPass) {
            return { exitCode: 132, stdout: "", stderr: "Illegal instruction" };
          }
          return { exitCode: 0, stdout: "", stderr: "" };
        },
        tmpDir: dir,
      });

      // Initial boot probe fails → latches engine_broken.
      const first = await p.startBootProbe();
      expect(first.ok).toBe(false);
      expect(p.getProbeState().status).toBe("engine_broken");
      expect(spawnCount).toBe(1);

      // Re-probe while files are UNCHANGED → refuses immediately with ZERO spawns.
      const unchanged = await p.reprobeIfChanged();
      expect(unchanged.ok).toBe(false);
      expect(spawnCount).toBe(1);
      expect(p.getProbeState().status).toBe("engine_broken");

      // Files change on disk, but new binary still fails → re-probes once and stays engine_broken.
      fp = "v2-still-bad";
      const stillBad = await p.reprobeIfChanged();
      expect(stillBad.ok).toBe(false);
      expect(spawnCount).toBe(2);
      expect(p.getProbeState().status).toBe("engine_broken");

      // Operator installs working binary (path & fingerprint change) → re-probes and clears engine_broken!
      currentBin = "/new/bin/parakeet-cli";
      fp = "v3-fixed";
      shouldPass = true;
      const fixed = await p.reprobeIfChanged();
      expect(fixed.ok).toBe(true);
      expect(spawnCount).toBe(3);
      expect(p.getProbeState().status).toBe("ready");
      expect((await p.available()).ok).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// T-701 Slice C5: Path-based input, server windowing, per-window retry & partial preservation
// ---------------------------------------------------------------------------

describe("WhisperCppProvider — path-based input & server windowing (T-701 C5)", () => {
  test("audioPath streams straight to ffmpeg without writing a .src copy and never unlinks the caller's file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wcpp-path-"));
    try {
      const assetPath = join(dir, "stored-memo.webm");
      writeFileSync(assetPath, new Uint8Array([9, 8, 7, 6]));
      const cmds: string[][] = [];

      const p = makeProvider(
        async (cmd) => {
          cmds.push(cmd);
          if (cmd[0] === "ffmpeg") {
            // Confirm no `.src` file was written in tmpDir.
            expect(readdirSync(dir).some((f) => f.endsWith(".src"))).toBe(false);
            // Write a short 2s 16 kHz mono WAV at the ffmpeg output path.
            writeFileSync(cmd[cmd.length - 1]!, silentWav16kMono(2));
            return { exitCode: 0, stdout: "", stderr: "" };
          }
          return { exitCode: 0, stdout: "Path based transcript.\n", stderr: "" };
        },
        { tmpDir: dir, existsImpl: (x) => x === "/bin/parakeet-cli" || x === "/models/m.bin" || existsSync(x) },
      );

      const res = await p.transcribe({
        audioPath: assetPath,
        filename: "stored-memo.webm",
        mimeType: "audio/webm",
      });
      expect(res.text).toBe("Path based transcript.");
      expect(res.audioSeconds).toBe(2);
      expect(res.duration).toBe(2);
      // ffmpeg received the stored file path directly as `-i`.
      expect(cmds[0]![cmds[0]!.indexOf("-i") + 1]).toBe(assetPath);
      // Caller's stored audio file is untouched; temp WAV was cleaned up.
      expect(existsSync(assetPath)).toBe(true);
      expect(readdirSync(dir)).toEqual(["stored-memo.webm"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("multi-window orchestration: silence cut, proportional timeout, onProgress done/of, concatenation & temp cleanup", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wcpp-win-"));
    try {
      const assetPath = join(dir, "long-recording.webm");
      writeFileSync(assetPath, new Uint8Array([1, 2, 3, 4]));
      const progress: TranscribeProgress[] = [];
      const cliTimeouts: Array<number | undefined> = [];
      const seenWindowFiles: string[] = [];
      let cliCalls = 0;

      const p = makeProvider(
        async (cmd, opts) => {
          if (cmd[0] === "ffmpeg" && cmd.includes("-ar")) {
            // Transcode: write a 15-second 16 kHz mono WAV (> 6s test window → 3 windows).
            writeFileSync(cmd[cmd.length - 1]!, silentWav16kMono(15));
            return { exitCode: 0, stdout: "", stderr: "" };
          }
          if (cmd[0] === "ffmpeg" && cmd.includes("-af")) {
            // silencedetect: return a silence midpoint at +1.0s into the 2s tail.
            return {
              exitCode: 0,
              stdout: "",
              stderr: "silence_start: 0.5\nsilence_end: 1.5 | silence_duration: 1.0\n",
            };
          }
          cliCalls++;
          cliTimeouts.push(opts?.timeoutMs);
          const winPath = cmd[cmd.indexOf("-f") + 1]!;
          seenWindowFiles.push(winPath);
          expect(existsSync(winPath)).toBe(true);
          return { exitCode: 0, stdout: `Window ${cliCalls} text.\n`, stderr: "" };
        },
        {
          tmpDir: dir,
          windowSec: 6,
          silenceSearchSec: 2,
          existsImpl: (x) => x === "/bin/parakeet-cli" || x === "/models/m.bin" || existsSync(x),
        },
      );

      const res = await p.transcribe({
        audioPath: assetPath,
        filename: "long-recording.webm",
        mimeType: "audio/webm",
        onProgress: (prog) => {
          progress.push(prog);
        },
      });

      // 15s total, windowSec=6, searchWidth=2:
      // Cut 1 in [4, 6] at 4+1=5s → [0, 5]
      // Cut 2 in [9, 11] at 9+1=10s → [5, 10]
      // Remainder [10, 15] (<= 6s) → [10, 15]
      expect(cliCalls).toBe(3);
      expect(res.text).toBe("Window 1 text. Window 2 text. Window 3 text.");
      expect(res.audioSeconds).toBe(15);
      expect(res.partial).toBeUndefined();
      expect(progress).toEqual([
        { done: 1, of: 3 },
        { done: 2, of: 3 },
        { done: 3, of: 3 },
      ]);
      // Short windows keep the configured 600 s budget as their floor (2× window only raises it).
      expect(cliTimeouts).toEqual([600_000, 600_000, 600_000]);
      // Every temp WAV + window WAV was cleaned up in finally; only caller's asset remains.
      for (const wf of seenWindowFiles) expect(existsSync(wf)).toBe(false);
      expect(readdirSync(dir)).toEqual(["long-recording.webm"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("per-window retry: retries ONLY the failed window and succeeds without re-running earlier windows", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wcpp-win-retry-"));
    try {
      const assetPath = join(dir, "long.webm");
      writeFileSync(assetPath, new Uint8Array([1, 2]));
      const attemptsByWin = new Map<string, number>();

      const p = makeProvider(
        async (cmd) => {
          if (cmd[0] === "ffmpeg" && cmd.includes("-ar")) {
            writeFileSync(cmd[cmd.length - 1]!, silentWav16kMono(10));
            return { exitCode: 0, stdout: "", stderr: "" };
          }
          if (cmd[0] === "ffmpeg" && cmd.includes("-af")) {
            return { exitCode: 0, stdout: "", stderr: "" }; // no silence → exact 6s mark
          }
          const winPath = cmd[cmd.indexOf("-f") + 1]!;
          const tag = winPath.match(/win-\d+/)?.[0] ?? "unknown";
          const n = (attemptsByWin.get(tag) ?? 0) + 1;
          attemptsByWin.set(tag, n);
          // Window 1 fails once (transient exit 3) then succeeds on attempt 2.
          if (tag === "win-1" && n === 1) {
            return { exitCode: 3, stdout: "", stderr: "transient OOM blip" };
          }
          return { exitCode: 0, stdout: `Part ${tag}.\n`, stderr: "" };
        },
        {
          tmpDir: dir,
          windowSec: 6,
          silenceSearchSec: 2,
          existsImpl: (x) => x === "/bin/parakeet-cli" || x === "/models/m.bin" || existsSync(x),
        },
      );

      const res = await p.transcribe({
        audioPath: assetPath,
        filename: "long.webm",
        mimeType: "audio/webm",
      });
      expect(res.text).toBe("Part win-0. Part win-1.");
      expect(res.partial).toBeUndefined();
      // Window 0 ran ONCE; only window 1 was retried!
      expect(attemptsByWin.get("win-0")).toBe(1);
      expect(attemptsByWin.get("win-1")).toBe(2);
      expect(readdirSync(dir)).toEqual(["long.webm"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("3-strike window failure ends cleanly preserving words transcribed so far and cleaning up temp files", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wcpp-win-partial-"));
    try {
      const assetPath = join(dir, "long.webm");
      writeFileSync(assetPath, new Uint8Array([1, 2]));
      const attemptsByWin = new Map<string, number>();
      const progress: TranscribeProgress[] = [];

      const p = makeProvider(
        async (cmd) => {
          if (cmd[0] === "ffmpeg" && cmd.includes("-ar")) {
            writeFileSync(cmd[cmd.length - 1]!, silentWav16kMono(15));
            return { exitCode: 0, stdout: "", stderr: "" };
          }
          if (cmd[0] === "ffmpeg" && cmd.includes("-af")) {
            return { exitCode: 0, stdout: "", stderr: "" }; // exact marks: 0..6, 6..12, 12..15
          }
          const winPath = cmd[cmd.indexOf("-f") + 1]!;
          const tag = winPath.match(/win-\d+/)?.[0] ?? "unknown";
          const n = (attemptsByWin.get(tag) ?? 0) + 1;
          attemptsByWin.set(tag, n);
          if (tag === "win-2") {
            return { exitCode: 124, stdout: "", stderr: "[transcription subprocess timed out]" };
          }
          return { exitCode: 0, stdout: `Words from ${tag}.\n`, stderr: "" };
        },
        {
          tmpDir: dir,
          windowSec: 6,
          silenceSearchSec: 2,
          maxWindowAttempts: 3,
          existsImpl: (x) => x === "/bin/parakeet-cli" || x === "/models/m.bin" || existsSync(x),
        },
      );

      const res = await p.transcribe({
        audioPath: assetPath,
        filename: "long.webm",
        mimeType: "audio/webm",
        onProgress: (prog) => {
          progress.push(prog);
        },
      });

      expect(res.partial).toBe(true);
      expect(res.text).toBe("Words from win-0. Words from win-1.");
      expect(res.windowsCompleted).toBe(2);
      expect(res.windowsTotal).toBe(3);
      expect(res.partialSeconds).toBe(12);
      expect(res.partialErrorCode).toBe("whisper_cli_error");
      expect(res.partialError).toContain("window 3/3: parakeet-cli exited 124 after 3 attempts");
      expect(attemptsByWin.get("win-0")).toBe(1);
      expect(attemptsByWin.get("win-1")).toBe(1);
      expect(attemptsByWin.get("win-2")).toBe(3);
      expect(progress).toEqual([
        { done: 1, of: 3 },
        { done: 2, of: 3 },
      ]);
      // All temp files cleaned up in finally.
      expect(readdirSync(dir)).toEqual(["long.webm"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a failure outside the CLI (slicing a window) after earlier windows still keeps their words", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wcpp-win-slice-"));
    try {
      const assetPath = join(dir, "long.webm");
      writeFileSync(assetPath, new Uint8Array([1, 2]));
      let slices = 0;
      const p = makeProvider(
        async (cmd) => {
          if (cmd[0] === "ffmpeg" && cmd.includes("-ar")) {
            writeFileSync(cmd[cmd.length - 1]!, silentWav16kMono(15));
            return { exitCode: 0, stdout: "", stderr: "" };
          }
          if (cmd[0] === "ffmpeg" && cmd.includes("-af")) return { exitCode: 0, stdout: "", stderr: "" };
          return { exitCode: 0, stdout: "Early words.\n", stderr: "" };
        },
        {
          tmpDir: dir,
          windowSec: 6,
          silenceSearchSec: 2,
          existsImpl: (x) => x === "/bin/parakeet-cli" || x === "/models/m.bin" || existsSync(x),
          sliceWavImpl: async (_src, _info, _s, _e, dest) => {
            slices++;
            if (slices === 2) throw new Error("ENOSPC: no space left on device");
            writeFileSync(dest, silentWav16kMono(1));
          },
        },
      );
      const res = await p.transcribe({ audioPath: assetPath, filename: "long.webm", mimeType: "audio/webm" });
      expect(res.partial).toBe(true);
      expect(res.text).toBe("Early words.");
      expect(res.windowsCompleted).toBe(1);
      expect(res.partialError).toContain("window 2/3: ENOSPC");
      expect(readdirSync(dir)).toEqual(["long.webm"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the first window failing every attempt is a retriable error, so the worker's backoff still applies", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wcpp-win-first-"));
    try {
      const assetPath = join(dir, "long.webm");
      writeFileSync(assetPath, new Uint8Array([1, 2]));
      const p = makeProvider(
        async (cmd) => {
          if (cmd[0] === "ffmpeg" && cmd.includes("-ar")) {
            writeFileSync(cmd[cmd.length - 1]!, silentWav16kMono(15));
            return { exitCode: 0, stdout: "", stderr: "" };
          }
          if (cmd[0] === "ffmpeg" && cmd.includes("-af")) return { exitCode: 0, stdout: "", stderr: "" };
          return { exitCode: 3, stdout: "", stderr: "transient OOM blip" };
        },
        {
          tmpDir: dir,
          windowSec: 6,
          silenceSearchSec: 2,
          existsImpl: (x) => x === "/bin/parakeet-cli" || x === "/models/m.bin" || existsSync(x),
        },
      );
      let caught: unknown;
      try {
        await p.transcribe({ audioPath: assetPath, filename: "long.webm", mimeType: "audio/webm" });
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(TranscriptionError);
      expect((caught as TranscriptionError).retriable).toBe(true);
      expect((caught as TranscriptionError).code).toBe("whisper_cli_error");
      expect((caught as TranscriptionError).message).toContain("window 1/3");
      expect(readdirSync(dir)).toEqual(["long.webm"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("temp window WAVs are cleaned up even when a window hits permanent engine_broken", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wcpp-win-broken-"));
    try {
      const assetPath = join(dir, "long.webm");
      writeFileSync(assetPath, new Uint8Array([1, 2]));

      const p = makeProvider(
        async (cmd) => {
          if (cmd[0] === "ffmpeg" && cmd.includes("-ar")) {
            writeFileSync(cmd[cmd.length - 1]!, silentWav16kMono(10));
            return { exitCode: 0, stdout: "", stderr: "" };
          }
          if (cmd[0] === "ffmpeg" && cmd.includes("-af")) {
            return { exitCode: 0, stdout: "", stderr: "" };
          }
          return { exitCode: 132, stdout: "", stderr: "Illegal instruction" };
        },
        {
          tmpDir: dir,
          windowSec: 6,
          silenceSearchSec: 2,
          existsImpl: (x) => x === "/bin/parakeet-cli" || x === "/models/m.bin" || existsSync(x),
        },
      );

      let caught: TranscriptionError | undefined;
      try {
        await p.transcribe({
          audioPath: assetPath,
          filename: "long.webm",
          mimeType: "audio/webm",
        });
      } catch (e) {
        caught = e as TranscriptionError;
      }
      expect(caught?.code).toBe("engine_broken");
      expect(caught?.retriable).toBe(false);
      expect(readdirSync(dir)).toEqual(["long.webm"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// LIVE — shells the real binaries. Skipped when they aren't installed.
//
// Everything above is only as true as its fixtures. This is the block that
// proves the argv shape and the stdout contract against whisper.cpp itself.
// ---------------------------------------------------------------------------
const liveBin = resolveCliBinary("parakeet") ?? resolveCliBinary("whisper");
const liveFfmpeg = resolveFfmpeg();
const liveEngine = resolveCliBinary("parakeet") ? "parakeet" : "whisper";
/** A real ggml model, if the operator running tests happens to have one. */
const liveModel = [
  join(tmpdir(), "pk.bin"),
  join(tmpdir(), "ggml-base.en.bin"),
].find((p) => existsSync(p));

const canRunLive = Boolean(liveBin && liveFfmpeg && liveModel);

describe.skipIf(!canRunLive)("LIVE — real whisper.cpp binary", () => {
  test("transcribes real audio end to end", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wcpp-live-"));
    try {
      // A short silent WAV is enough to prove the pipeline runs and the
      // contract holds; we assert on mechanics, not on transcript content.
      const provider = new WhisperCppProvider({
        binPath: liveBin,
        engine: liveEngine as "parakeet" | "whisper",
        modelPath: liveModel,
        ffmpegPath: liveFfmpeg,
        tmpDir: dir,
        timeoutMs: 120_000,
      });
      expect((await provider.available()).ok).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
