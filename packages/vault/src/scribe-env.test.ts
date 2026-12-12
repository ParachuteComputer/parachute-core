import { describe, test, expect } from "bun:test";
import {
  resolveTranscriptionToken,
  resolveScribeAuthToken,
} from "./scribe-env.ts";

function captureWarn() {
  const calls: unknown[][] = [];
  return { logger: { warn: (...args: unknown[]) => calls.push(args) }, calls };
}

describe("resolveTranscriptionToken / resolveScribeAuthToken", () => {
  test("returns TRANSCRIPTION_TOKEN when set (canonical, silent)", () => {
    const { logger, calls } = captureWarn();
    const token = resolveTranscriptionToken(
      { TRANSCRIPTION_TOKEN: "canonical-v2" } as NodeJS.ProcessEnv,
      logger,
    );
    expect(token).toBe("canonical-v2");
    expect(calls.length).toBe(0);
  });

  test("prefers TRANSCRIPTION_TOKEN over legacy SCRIBE_AUTH_TOKEN when both set", () => {
    const { logger, calls } = captureWarn();
    const token = resolveTranscriptionToken(
      { TRANSCRIPTION_TOKEN: "new-tok", SCRIBE_AUTH_TOKEN: "old-tok" } as NodeJS.ProcessEnv,
      logger,
    );
    expect(token).toBe("new-tok");
    expect(calls.length).toBe(0);
  });

  test("falls back to legacy SCRIBE_AUTH_TOKEN for one release with once-per-logger deprecation warning", () => {
    const { logger, calls } = captureWarn();
    const token1 = resolveScribeAuthToken(
      { SCRIBE_AUTH_TOKEN: "legacy-v1" } as NodeJS.ProcessEnv,
      logger,
    );
    const token2 = resolveTranscriptionToken(
      { SCRIBE_AUTH_TOKEN: "legacy-v1" } as NodeJS.ProcessEnv,
      logger,
    );
    expect(token1).toBe("legacy-v1");
    expect(token2).toBe("legacy-v1");
    expect(calls.length).toBe(1);
    expect(String(calls[0]![0])).toContain("SCRIBE_AUTH_TOKEN is deprecated");
    expect(String(calls[0]![0])).toContain("TRANSCRIPTION_TOKEN");
  });

  test("B5: drops removed SCRIBE_TOKEN completely (returns undefined)", () => {
    const { logger, calls } = captureWarn();
    const token = resolveTranscriptionToken(
      { SCRIBE_TOKEN: "removed-v0" } as NodeJS.ProcessEnv,
      logger,
    );
    expect(token).toBeUndefined();
    expect(calls.length).toBe(0);
  });

  test("returns undefined when neither is set (loopback back-compat)", () => {
    const { logger, calls } = captureWarn();
    const token = resolveTranscriptionToken({} as NodeJS.ProcessEnv, logger);
    expect(token).toBeUndefined();
    expect(calls.length).toBe(0);
  });
});
