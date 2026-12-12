import { describe, test, expect } from "bun:test";
import {
  REMOVED_TRANSCRIPTION_PROVIDERS,
  TRANSCRIPTION_PROVIDERS,
  isRemovedTranscriptionProvider,
  resolveTranscriptionModelId,
  resolveTranscriptionProviderName,
} from "./select.ts";
import { DEFAULT_MODEL_ID } from "./models.ts";

/**
 * Provider- and model-selection tests. All env is passed explicitly so the
 * shared bun-test process isn't polluted.
 */

const silent = { warn: () => {} };

describe("resolveTranscriptionProviderName", () => {
  // Scribe presence is injected in every case. Left to production resolution it
  // would read the developer's real ~/.parachute/services.json, so "unset" would
  // resolve differently on a box that happens to have scribe installed.
  const noScribe = { scribeConfiguredImpl: () => false };
  const withScribe = { scribeConfiguredImpl: () => true };

  test("only whisper-cpp and scribe-http are supported providers", () => {
    expect(TRANSCRIPTION_PROVIDERS).toEqual(["whisper-cpp", "scribe-http"]);
  });

  test("unset + no scribe → whisper-cpp (the local default)", () => {
    expect(resolveTranscriptionProviderName({}, silent, noScribe)).toBe("whisper-cpp");
  });

  test("unset + a reachable scribe → scribe-http (a working box keeps working)", () => {
    expect(resolveTranscriptionProviderName({}, silent, withScribe)).toBe("scribe-http");
  });

  test("blank → same default resolution as unset", () => {
    expect(resolveTranscriptionProviderName({ TRANSCRIPTION_PROVIDER: "  " }, silent, noScribe)).toBe(
      "whisper-cpp",
    );
    expect(resolveTranscriptionProviderName({ TRANSCRIPTION_PROVIDER: "  " }, silent, withScribe)).toBe(
      "scribe-http",
    );
  });

  test("an EXPLICIT scribe-http is honored even with no scribe reachable", () => {
    expect(
      resolveTranscriptionProviderName({ TRANSCRIPTION_PROVIDER: "scribe-http" }, silent, noScribe),
    ).toBe("scribe-http");
  });

  test("an EXPLICIT whisper-cpp is honored even when scribe IS reachable", () => {
    expect(
      resolveTranscriptionProviderName({ TRANSCRIPTION_PROVIDER: "whisper-cpp" }, silent, withScribe),
    ).toBe("whisper-cpp");
  });

  for (const removed of REMOVED_TRANSCRIPTION_PROVIDERS) {
    test(`removed provider "${removed}" warns clearly naming supported providers and falls back`, () => {
      expect(isRemovedTranscriptionProvider(removed)).toBe(true);
      let warned = "";
      const name = resolveTranscriptionProviderName(
        { TRANSCRIPTION_PROVIDER: removed },
        { warn: (...a: unknown[]) => (warned = a.join(" ")) },
        noScribe,
      );
      expect(name).toBe("whisper-cpp");
      expect(warned).toContain(removed);
      expect(warned).toContain("removed");
      expect(warned).toContain("whisper-cpp");
      expect(warned).toContain("scribe-http");
    });
  }

  test("a removed provider warns once per logger, with the fix, however often it is resolved", () => {
    const warnings: string[] = [];
    const logger = { warn: (...a: unknown[]) => warnings.push(a.join(" ")) };
    for (let i = 0; i < 3; i++) {
      expect(resolveTranscriptionProviderName({ TRANSCRIPTION_PROVIDER: "parakeet-mlx" }, logger, noScribe)).toBe(
        "whisper-cpp",
      );
    }
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("parachute-vault transcription install");
  });

  test("unknown value → warns + falls back to the DEFAULT, not to scribe-http", () => {
    let warned = "";
    const name = resolveTranscriptionProviderName(
      { TRANSCRIPTION_PROVIDER: "whisper-magic" },
      { warn: (...a: unknown[]) => (warned = a.join(" ")) },
      noScribe,
    );
    expect(name).toBe("whisper-cpp");
    expect(warned).toContain("whisper-magic");
    expect(warned).toContain("whisper-cpp");
    expect(warned).toContain("scribe-http");
  });

  test("unknown value on a scribe box falls back to scribe-http", () => {
    let warned = "";
    const name = resolveTranscriptionProviderName(
      { TRANSCRIPTION_PROVIDER: "whisper-magic" },
      { warn: (...a: unknown[]) => (warned = a.join(" ")) },
      withScribe,
    );
    expect(name).toBe("scribe-http");
    expect(warned).toContain("scribe-http");
  });

  test("the scribe probe is consulted ONLY when there's no explicit provider", () => {
    let probes = 0;
    const counting = { scribeConfiguredImpl: () => (probes++, false) };
    resolveTranscriptionProviderName({ TRANSCRIPTION_PROVIDER: "whisper-cpp" }, silent, counting);
    expect(probes).toBe(0);
    resolveTranscriptionProviderName({}, silent, counting);
    expect(probes).toBe(1);
  });
});

describe("resolveTranscriptionModelId", () => {
  test("unset or blank → catalog default", () => {
    expect(resolveTranscriptionModelId({})).toBe(DEFAULT_MODEL_ID);
    expect(resolveTranscriptionModelId({ TRANSCRIPTION_MODEL: "   " })).toBe(DEFAULT_MODEL_ID);
  });

  test("explicit value is returned trimmed", () => {
    expect(resolveTranscriptionModelId({ TRANSCRIPTION_MODEL: " whisper-base.en " })).toBe("whisper-base.en");
  });
});
