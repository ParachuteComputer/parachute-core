import { describe, test, expect } from "bun:test";
import {
  REMOVED_TRANSCRIPTION_PROVIDERS,
  TRANSCRIPTION_ENGINES,
  TRANSCRIPTION_PROVIDERS,
  isRemovedTranscriptionProvider,
  normalizeTranscriptionEngine,
  resolveExplicitTranscriptionModel,
  resolveTranscriptionCleanupConfig,
  resolveTranscriptionEngine,
  resolveTranscriptionHttpExtensions,
  resolveTranscriptionModelId,
  resolveTranscriptionProviderName,
} from "./select.ts";
import { DEFAULT_MODEL_ID } from "./models.ts";

const silent = { warn: () => {} };

describe("resolveTranscriptionEngine / resolveTranscriptionProviderName", () => {
  const noHttp = { scribeConfiguredImpl: () => false };
  const withHttp = { scribeConfiguredImpl: () => true };

  test("canonical supported engines are local, http, off", () => {
    expect(TRANSCRIPTION_ENGINES).toEqual(["local", "http", "off"]);
    expect(TRANSCRIPTION_PROVIDERS).toEqual(["local", "http", "off"]);
  });

  test("unset + no HTTP URL → local (the local default)", () => {
    expect(resolveTranscriptionEngine({}, silent, noHttp)).toBe("local");
    expect(resolveTranscriptionProviderName({}, silent, noHttp)).toBe("local");
  });

  test("unset + configured HTTP URL / scribe row → http (a working box keeps working)", () => {
    expect(resolveTranscriptionEngine({}, silent, withHttp)).toBe("http");
  });

  test("blank → same default resolution as unset", () => {
    expect(resolveTranscriptionEngine({ TRANSCRIPTION_ENGINE: "  " }, silent, noHttp)).toBe("local");
    expect(resolveTranscriptionEngine({ TRANSCRIPTION_PROVIDER: "  " }, silent, withHttp)).toBe("http");
  });

  test("canonical TRANSCRIPTION_ENGINE values (local | http | off) are honored", () => {
    expect(resolveTranscriptionEngine({ TRANSCRIPTION_ENGINE: "http" }, silent, noHttp)).toBe("http");
    expect(resolveTranscriptionEngine({ TRANSCRIPTION_ENGINE: "local" }, silent, withHttp)).toBe("local");
    expect(resolveTranscriptionEngine({ TRANSCRIPTION_ENGINE: "off" }, silent, withHttp)).toBe("off");
  });

  test("legacy aliases whisper-cpp → local and scribe-http → http accepted in both TRANSCRIPTION_ENGINE and TRANSCRIPTION_PROVIDER", () => {
    expect(normalizeTranscriptionEngine("whisper-cpp")).toBe("local");
    expect(normalizeTranscriptionEngine("scribe-http")).toBe("http");
    expect(resolveTranscriptionEngine({ TRANSCRIPTION_PROVIDER: "whisper-cpp" }, silent, withHttp)).toBe("local");
    expect(resolveTranscriptionEngine({ TRANSCRIPTION_PROVIDER: "scribe-http" }, silent, noHttp)).toBe("http");
    expect(resolveTranscriptionEngine({ TRANSCRIPTION_ENGINE: "scribe-http" }, silent, noHttp)).toBe("http");
    expect(resolveTranscriptionEngine({ TRANSCRIPTION_ENGINE: "whisper-cpp" }, silent, withHttp)).toBe("local");
  });

  test("TRANSCRIPTION_ENGINE wins over legacy TRANSCRIPTION_PROVIDER when both are set", () => {
    expect(
      resolveTranscriptionEngine(
        { TRANSCRIPTION_ENGINE: "local", TRANSCRIPTION_PROVIDER: "scribe-http" },
        silent,
        withHttp,
      ),
    ).toBe("local");
    expect(
      resolveTranscriptionEngine(
        { TRANSCRIPTION_ENGINE: "off", TRANSCRIPTION_PROVIDER: "whisper-cpp" },
        silent,
        noHttp,
      ),
    ).toBe("off");
  });

  for (const removed of REMOVED_TRANSCRIPTION_PROVIDERS) {
    test(`removed provider "${removed}" warns clearly naming supported engines and falls back`, () => {
      expect(isRemovedTranscriptionProvider(removed)).toBe(true);
      let warned = "";
      const name = resolveTranscriptionEngine(
        { TRANSCRIPTION_PROVIDER: removed },
        { warn: (...a: unknown[]) => (warned = a.join(" ")) },
        noHttp,
      );
      expect(name).toBe("local");
      expect(warned).toContain(removed);
      expect(warned).toContain("removed");
      expect(warned).toContain("local");
      expect(warned).toContain("http");
      expect(warned).toContain("off");
    });
  }

  test("a removed provider warns once per logger, with the fix, however often it is resolved", () => {
    const warnings: string[] = [];
    const logger = { warn: (...a: unknown[]) => warnings.push(a.join(" ")) };
    for (let i = 0; i < 3; i++) {
      expect(resolveTranscriptionEngine({ TRANSCRIPTION_PROVIDER: "parakeet-mlx" }, logger, noHttp)).toBe("local");
    }
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("parachute-vault transcription install");
  });

  test("unknown value → warns + falls back to the DEFAULT", () => {
    let warned = "";
    const name = resolveTranscriptionEngine(
      { TRANSCRIPTION_ENGINE: "whisper-magic" },
      { warn: (...a: unknown[]) => (warned = a.join(" ")) },
      noHttp,
    );
    expect(name).toBe("local");
    expect(warned).toContain("whisper-magic");
    expect(warned).toContain("local");
    expect(warned).toContain("http");
  });

  test("unknown value on a box with HTTP URL falls back to http", () => {
    let warned = "";
    const name = resolveTranscriptionEngine(
      { TRANSCRIPTION_PROVIDER: "whisper-magic" },
      { warn: (...a: unknown[]) => (warned = a.join(" ")) },
      withHttp,
    );
    expect(name).toBe("http");
    expect(warned).toContain("http");
  });

  test("the HTTP URL probe is consulted ONLY when there is no explicit engine", () => {
    let probes = 0;
    const counting = { scribeConfiguredImpl: () => (probes++, false) };
    resolveTranscriptionEngine({ TRANSCRIPTION_ENGINE: "local" }, silent, counting);
    expect(probes).toBe(0);
    resolveTranscriptionEngine({}, silent, counting);
    expect(probes).toBe(1);
  });
});

describe("resolveTranscriptionModelId & resolveExplicitTranscriptionModel", () => {
  test("unset or blank → catalog default for local, undefined for explicit", () => {
    expect(resolveTranscriptionModelId({})).toBe(DEFAULT_MODEL_ID);
    expect(resolveTranscriptionModelId({ TRANSCRIPTION_MODEL: "   " })).toBe(DEFAULT_MODEL_ID);
    expect(resolveExplicitTranscriptionModel({})).toBeUndefined();
    expect(resolveExplicitTranscriptionModel({ TRANSCRIPTION_MODEL: "   " })).toBeUndefined();
  });

  test("explicit value is returned trimmed", () => {
    expect(resolveTranscriptionModelId({ TRANSCRIPTION_MODEL: " whisper-base.en " })).toBe("whisper-base.en");
    expect(resolveExplicitTranscriptionModel({ TRANSCRIPTION_MODEL: " whisper-1 " })).toBe("whisper-1");
  });
});

describe("resolveTranscriptionHttpExtensions", () => {
  test("defaults to true when unset", () => {
    expect(resolveTranscriptionHttpExtensions({})).toBe(true);
    expect(resolveTranscriptionHttpExtensions({ TRANSCRIPTION_HTTP_EXTENSIONS: "true" })).toBe(true);
  });

  test("returns false when explicitly disabled", () => {
    expect(resolveTranscriptionHttpExtensions({ TRANSCRIPTION_HTTP_EXTENSIONS: "false" })).toBe(false);
    expect(resolveTranscriptionHttpExtensions({ TRANSCRIPTION_HTTP_EXTENSIONS: "0" })).toBe(false);
    expect(resolveTranscriptionHttpExtensions({ TRANSCRIPTION_HTTP_EXTENSIONS: "off" })).toBe(false);
  });
});

describe("T-701 C3 review fixes", () => {
  test("the http engine never sends a local whisper.cpp catalog id as its model", () => {
    expect(resolveExplicitTranscriptionModel({ TRANSCRIPTION_MODEL: "parakeet-tdt-0.6b-v3" }, silent)).toBeUndefined();
    expect(resolveExplicitTranscriptionModel({ TRANSCRIPTION_MODEL: "whisper-base.en" }, silent)).toBeUndefined();
    expect(resolveExplicitTranscriptionModel({ TRANSCRIPTION_MODEL: "whisper-1" })).toBe("whisper-1");
    // Also a Groq id, but most often a leftover from a local install: not sent.
    const warned: unknown[][] = [];
    const logger = { warn: (...a: unknown[]) => warned.push(a) };
    expect(resolveExplicitTranscriptionModel({ TRANSCRIPTION_MODEL: "whisper-large-v3-turbo" }, logger)).toBeUndefined();
    resolveExplicitTranscriptionModel({ TRANSCRIPTION_MODEL: "whisper-large-v3-turbo" }, logger);
    expect(warned).toHaveLength(1); // said once, naming the fix
    expect(String(warned[0]![0])).toContain("whisper-large-v3");
    expect(resolveExplicitTranscriptionModel({ TRANSCRIPTION_MODEL: "whisper-large-v3" })).toBe("whisper-large-v3");
  });

  test("engine names are case-insensitive, and a bad TRANSCRIPTION_ENGINE falls back to a good legacy TRANSCRIPTION_PROVIDER", () => {
    const quiet = { warn: () => {} };
    const none = { scribeConfiguredImpl: () => false };
    expect(resolveTranscriptionEngine({ TRANSCRIPTION_ENGINE: "HTTP" }, quiet, none)).toBe("http");
    expect(
      resolveTranscriptionEngine({ TRANSCRIPTION_ENGINE: "bogus", TRANSCRIPTION_PROVIDER: "scribe-http" }, quiet, none),
    ).toBe("http");
  });
});

describe("resolveTranscriptionCleanupConfig (T-701 C4)", () => {
  test("defaults OFF when TRANSCRIPTION_CLEANUP_URL is unset or blank", () => {
    expect(resolveTranscriptionCleanupConfig({})).toBeUndefined();
    expect(resolveTranscriptionCleanupConfig({ TRANSCRIPTION_CLEANUP_URL: "   " })).toBeUndefined();
    expect(resolveTranscriptionCleanupConfig({ TRANSCRIPTION_CLEANUP_MODEL: "gpt-4o-mini" })).toBeUndefined();
  });

  test("resolves url, optional token, and optional model when configured", () => {
    expect(
      resolveTranscriptionCleanupConfig({
        TRANSCRIPTION_CLEANUP_URL: " https://api.openai.com/v1 ",
        TRANSCRIPTION_CLEANUP_TOKEN: " sk-abc ",
        TRANSCRIPTION_CLEANUP_MODEL: " gpt-4o-mini ",
      }),
    ).toEqual({
      url: "https://api.openai.com/v1",
      token: "sk-abc",
      model: "gpt-4o-mini",
    });

    expect(
      resolveTranscriptionCleanupConfig({
        TRANSCRIPTION_CLEANUP_URL: "http://127.0.0.1:11434",
      }),
    ).toEqual({
      url: "http://127.0.0.1:11434",
    });
  });

  test("leaves cleanup off for a URL that isn't http(s) or carries credentials", () => {
    for (const bad of ["localhost:11434", "ftp://host/v1", "https://user:pw@host/v1", "not a url"]) {
      expect(resolveTranscriptionCleanupConfig({ TRANSCRIPTION_CLEANUP_URL: bad }), bad).toBeUndefined();
    }
  });
});
