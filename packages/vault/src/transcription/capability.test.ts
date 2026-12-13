import { describe, test, expect, afterEach } from "bun:test";
import { randomUUID } from "crypto";
import { tmpdir } from "os";
import { join } from "path";
import { resolveTranscriptionCapability, defaultTranscriptionProvider } from "./capability.ts";
import { HttpTranscriptionProvider } from "./providers/http.ts";
import { WhisperCppProvider } from "./providers/whisper-cpp.ts";
import { setTranscriptionReadiness } from "../transcription-registry.ts";
import type { TranscriptionProvider } from "../../core/src/transcription/provider.ts";

/**
 * Capability-flag tests (scribe-fold Phase 1). The vault landing surfaces
 * `transcription: { enabled, provider? }`; `enabled` iff a provider is
 * configured AND available. Notes gates its mic on this.
 */

/** A minimal fake provider so tests don't depend on live scribe discovery. */
function fakeProvider(available: boolean, name = "fake"): TranscriptionProvider {
  return {
    name,
    available: async () => (available ? { ok: true } : { ok: false, reason: "off" }),
    transcribe: async () => ({ text: "" }),
  };
}

describe("resolveTranscriptionCapability", () => {
  test("enabled:true + provider name + long_audio + diarize when the provider is available", async () => {
    const cap = await resolveTranscriptionCapability(fakeProvider(true, "http"));
    expect(cap).toEqual({ enabled: true, state: "ready", provider: "http", long_audio: true, diarize: true });
    const shortOnly = await resolveTranscriptionCapability(fakeProvider(true, "custom"));
    expect(shortOnly).toEqual({ enabled: true, state: "ready", provider: "custom", long_audio: false, diarize: false });
  });

  test("enabled:false + no provider name when the provider is unavailable", async () => {
    const cap = await resolveTranscriptionCapability(fakeProvider(false));
    expect(cap).toEqual({ enabled: false, state: "unavailable" });
    expect(cap.provider).toBeUndefined();
    expect(cap.long_audio).toBeUndefined();
    expect(cap.diarize).toBeUndefined();
  });

  test("no provider configured (http with no URL) resolves to disabled, no throw", async () => {
    const cap = await resolveTranscriptionCapability(new HttpTranscriptionProvider({ url: undefined }));
    expect(cap.enabled).toBe(false);
    expect(cap.state).toBe("unavailable");
    expect(cap.provider).toBeUndefined();
  });

  test("a configured http provider resolves to enabled: http with long_audio: true and diarize reflecting httpExtensions", async () => {
    const cap = await resolveTranscriptionCapability(new HttpTranscriptionProvider({ url: "http://asr.test" }));
    expect(cap).toEqual({ enabled: true, state: "ready", provider: "http", long_audio: true, diarize: true });
    const strictCap = await resolveTranscriptionCapability(
      new HttpTranscriptionProvider({ url: "http://asr.test", httpExtensions: false }),
    );
    expect(strictCap).toEqual({ enabled: true, state: "ready", provider: "http", long_audio: true, diarize: false });
  });

  test("never omits minutes_remaining as an unmetered self-host concern", async () => {
    const cap = await resolveTranscriptionCapability(fakeProvider(true));
    expect("minutes_remaining" in cap).toBe(false);
  });

  test("a local whisper-cpp provider (installed) resolves to enabled: local with long_audio: true and diarize: false", async () => {
    const p = new WhisperCppProvider({
      binPath: "/bin/parakeet-cli",
      engine: "parakeet",
      modelPath: "/models/parakeet.gguf",
      existsImpl: () => true,
      whichImpl: () => "/usr/bin/ffmpeg",
    });
    const cap = await resolveTranscriptionCapability(p);
    expect(cap).toEqual({ enabled: true, state: "ready", provider: "local", long_audio: true, diarize: false });
  });

  test("a whisper-cpp provider (not installed) resolves to disabled", async () => {
    const p = new WhisperCppProvider({
      binPath: "/bin/parakeet-cli",
      engine: "parakeet",
      modelPath: "/models/parakeet.gguf",
      existsImpl: () => false,
      whichImpl: () => "/usr/bin/ffmpeg",
    });
    const cap = await resolveTranscriptionCapability(p);
    expect(cap.enabled).toBe(false);
    expect(cap.state).toBe("unavailable");
    expect(cap.provider).toBeUndefined();
  });

  test("runtime engine_broken makes live capability { enabled: false, state: unavailable }", async () => {
    try {
      setTranscriptionReadiness({
        status: "engine_broken",
        provider: "whisper-cpp",
        reason: "wrong arch",
        fixCommand: "parachute setup transcription",
      });
      expect(await resolveTranscriptionCapability()).toEqual({ enabled: false, state: "unavailable" });
    } finally {
      setTranscriptionReadiness(null);
    }
  });
});

/**
 * `defaultTranscriptionProvider` honors `TRANSCRIPTION_PROVIDER` so the
 * capability flag reflects whichever provider is configured (scribe-fold 2a).
 */
describe("defaultTranscriptionProvider — provider selection", () => {
  const saved = process.env.TRANSCRIPTION_PROVIDER;
  const savedEngine = process.env.TRANSCRIPTION_ENGINE;
  const savedUrl = process.env.TRANSCRIPTION_URL;
  const savedScribe = process.env.SCRIBE_URL;
  const savedHome = process.env.PARACHUTE_HOME;
  afterEach(() => {
    for (const [k, v] of [
      ["TRANSCRIPTION_PROVIDER", saved],
      ["TRANSCRIPTION_ENGINE", savedEngine],
      ["TRANSCRIPTION_URL", savedUrl],
      ["SCRIBE_URL", savedScribe],
      ["PARACHUTE_HOME", savedHome],
    ] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  test("default (unset) with a reachable URL / legacy SCRIBE_URL → the http provider", () => {
    delete process.env.TRANSCRIPTION_ENGINE;
    delete process.env.TRANSCRIPTION_PROVIDER;
    delete process.env.TRANSCRIPTION_URL;
    process.env.SCRIBE_URL = "http://scribe.test";
    expect(defaultTranscriptionProvider().name).toBe("http");
  });

  test("default (unset) with no HTTP URL → the local provider, not http", () => {
    delete process.env.TRANSCRIPTION_ENGINE;
    delete process.env.TRANSCRIPTION_PROVIDER;
    delete process.env.TRANSCRIPTION_URL;
    delete process.env.SCRIBE_URL;
    process.env.PARACHUTE_HOME = join(tmpdir(), `pv-cap-${randomUUID()}`);
    expect(defaultTranscriptionProvider().name).toBe("local");
  });

  test("TRANSCRIPTION_ENGINE=off → off provider: state off, not unavailable (the owner turned it off)", async () => {
    process.env.TRANSCRIPTION_ENGINE = "off";
    const p = defaultTranscriptionProvider();
    expect(p.name).toBe("off");
    expect(await resolveTranscriptionCapability(p)).toEqual({ enabled: false, state: "off" });
    // The live path (no provider passed) says the same, even when the boot probe marked the engine broken.
    expect(await resolveTranscriptionCapability()).toEqual({ enabled: false, state: "off" });
    try {
      setTranscriptionReadiness({ status: "engine_broken", provider: "off", reason: "x", fixCommand: "x" });
      expect(await resolveTranscriptionCapability()).toEqual({ enabled: false, state: "off" });
    } finally {
      setTranscriptionReadiness(null);
    }
  });

  test("TRANSCRIPTION_PROVIDER=whisper-cpp (legacy alias) → local provider", () => {
    delete process.env.TRANSCRIPTION_ENGINE;
    process.env.TRANSCRIPTION_PROVIDER = "whisper-cpp";
    expect(defaultTranscriptionProvider().name).toBe("local");
  });

  test("local with no installed model resolves to disabled (no throw)", async () => {
    process.env.TRANSCRIPTION_ENGINE = "local";
    process.env.PARACHUTE_HOME = join(tmpdir(), `pv-cap-${randomUUID()}`);
    const cap = await resolveTranscriptionCapability(defaultTranscriptionProvider());
    expect(cap.enabled).toBe(false);
    expect(cap.state).toBe("unavailable");
    expect(cap.provider).toBeUndefined();
  });

  test("removed provider name in TRANSCRIPTION_PROVIDER falls back cleanly without throwing", () => {
    delete process.env.TRANSCRIPTION_ENGINE;
    delete process.env.TRANSCRIPTION_URL;
    delete process.env.SCRIBE_URL;
    process.env.PARACHUTE_HOME = join(tmpdir(), `pv-cap-${randomUUID()}`);
    const origWarn = console.warn;
    const warnings: string[] = [];
    console.warn = (...args) => { warnings.push(args.join(" ")); };
    try {
      for (const removed of ["transcribe-cpp", "parakeet-mlx", "onnx-asr"]) {
        process.env.TRANSCRIPTION_PROVIDER = removed;
        expect(defaultTranscriptionProvider().name).toBe("local");
      }
      expect(warnings.length).toBe(3);
      for (const w of warnings) {
        expect(w).toContain("removed");
        expect(w).toContain("local");
        expect(w).toContain("http");
      }
    } finally {
      console.warn = origWarn;
    }
  });
});
