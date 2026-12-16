import { describe, test, expect } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findModel } from "./transcription/models.ts";
import {
  classifyAutoTranscribe,
  classifyTranscriptionReadiness,
  decideAttachmentTranscription,
  noProviderErrorFor,
  NO_PROVIDER_ERROR,
  warnNoTranscriptionProvider,
  _resetNoProviderWarnForTest,
} from "./auto-transcribe.ts";
import {
  getTranscriptionWorker,
  getTranscriptionWorkerProvider,
  setTranscriptionReadiness,
  setTranscriptionWorker,
} from "./transcription-registry.ts";

const config = (enabled?: boolean) => () => ({ port: 1940, auto_transcribe: { enabled } }) as any;
const ready = () => ({ ready: true, localProvider: "whisper-cpp" });
const absent = () => ({ ready: false, localProvider: null });

describe("automatic transcription eligibility", () => {
  for (const mime of ["audio/wav", "audio/mp4", "audio/webm", "AUDIO/WAV"]) {
    test(`ready worker accepts ${mime}`, () => {
      expect(classifyAutoTranscribe(mime, { readGlobalConfigImpl: config(), providerStateImpl: ready }).kind).toBe("transcribe");
    });
  }
  for (const mime of ["image/png", "video/mp4", "application/pdf", "", null as any]) {
    test(`non-audio ${mime} never probes readiness`, () => {
      expect(classifyAutoTranscribe(mime, { providerStateImpl: () => { throw Error("unexpected probe"); } }).kind).toBe("not-audio");
    });
  }
  for (const global of [undefined, true, false]) {
    for (const vault of [undefined, true, false]) {
      for (const override of [undefined, true, false]) {
        test(`precedence global=${global} vault=${vault} override=${override}`, () => {
          const enabled = override ?? vault ?? global ?? true;
          const d = classifyAutoTranscribe("audio/wav", { readGlobalConfigImpl: config(global),
            perVaultEnabled: vault, enabledOverride: override, providerStateImpl: ready });
          expect(d.kind).toBe(enabled ? "transcribe" : "disabled");
        });
      }
    }
  }
  test("disabled bypasses readiness entirely", () => {
    expect(classifyAutoTranscribe("audio/wav", { perVaultEnabled: false,
      providerStateImpl: () => { throw Error("unexpected probe"); } }).kind).toBe("disabled");
  });
  for (const local of [null, "whisper-cpp"]) {
    test(`not ready remains unavailable with installed=${local}`, () => {
      expect(classifyAutoTranscribe("audio/wav", { readGlobalConfigImpl: config(),
        providerStateImpl: () => ({ ready: false, localProvider: local }) })).toEqual({ kind: "unavailable", localProvider: local });
    });
  }
  test("unavailable does not enqueue", () => {
    expect(classifyAutoTranscribe("audio/wav", { readGlobalConfigImpl: config(), providerStateImpl: absent }).kind).toBe("unavailable");
  });
});

test("real gate requires a matching registered worker; stale URL cannot enable a missing local worker", () => {
  const keys = ["PARACHUTE_HOME", "WHISPER_CPP_BIN_DIR", "TRANSCRIPTION_PROVIDER", "TRANSCRIPTION_MODEL", "SCRIBE_URL"] as const;
  const previous = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  const home = mkdtempSync(join(tmpdir(), "auto-gate-"));
  const worker = getTranscriptionWorker();
  const provider = getTranscriptionWorkerProvider();
  const fake = { stop: async () => {}, tick: async () => 0, kick: async () => {} };
  try {
    process.env.PARACHUTE_HOME = home;
    process.env.WHISPER_CPP_BIN_DIR = join(home, "bin");
    process.env.TRANSCRIPTION_PROVIDER = "whisper-cpp";
    process.env.TRANSCRIPTION_MODEL = "whisper-base.en";
    process.env.SCRIBE_URL = "http://stale.invalid";
    mkdirSync(join(home, "bin"), { recursive: true });
    mkdirSync(join(home, "transcription", "models"), { recursive: true });
    writeFileSync(join(home, "bin", "whisper-cli"), "fixture");
    writeFileSync(join(home, "bin", "ffmpeg"), "fixture");
    writeFileSync(join(home, "transcription", "models", findModel("whisper-base.en")!.filename), "fixture");
    setTranscriptionWorker(null);
    expect(classifyAutoTranscribe("audio/wav", { perVaultEnabled: true }).kind).toBe("unavailable");
    setTranscriptionWorker(fake, "scribe-http");
    expect(classifyAutoTranscribe("audio/wav", { perVaultEnabled: true }).kind).toBe("unavailable");
    setTranscriptionWorker(fake, "whisper-cpp");
    expect(classifyAutoTranscribe("audio/wav", { perVaultEnabled: true }).kind).toBe("transcribe");
    process.env.TRANSCRIPTION_PROVIDER = "scribe-http";
    expect(classifyAutoTranscribe("audio/wav", { perVaultEnabled: true }).kind).toBe("unavailable");
    setTranscriptionWorker(fake, "scribe-http");
    expect(classifyAutoTranscribe("audio/wav", { perVaultEnabled: true }).kind).toBe("transcribe");
  } finally {
    setTranscriptionWorker(worker, provider);
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
    rmSync(home, { recursive: true, force: true });
  }
});

test("diagnostics distinguish installed from ready without reviving Scribe", () => {
  expect(noProviderErrorFor(null)).toBe(NO_PROVIDER_ERROR);
  expect(NO_PROVIDER_ERROR).toContain("transcription status");
  expect(NO_PROVIDER_ERROR).toContain("standalone Scribe service is retired");
  const message = noProviderErrorFor("whisper-cpp");
  expect(message).toContain("binary is installed");
  expect(message).toContain("not active and ready");
  expect(message).toContain("transcription status");
  expect(message).not.toContain("point SCRIBE_URL");
  expect(message).not.toContain("resolves only a scribe URL");
});

test("whisper-cpp real readiness requires model plus matching active worker, without Scribe", () => {
  const keys = ["PARACHUTE_HOME", "WHISPER_CPP_BIN_DIR", "TRANSCRIPTION_PROVIDER", "TRANSCRIPTION_MODEL", "SCRIBE_URL"] as const;
  const original = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  const home = mkdtempSync(join(tmpdir(), "auto-whisper-"));
  const oldWorker = getTranscriptionWorker();
  const oldProvider = getTranscriptionWorkerProvider();
  try {
    process.env.PARACHUTE_HOME = home;
    process.env.WHISPER_CPP_BIN_DIR = join(home, "bin");
    process.env.TRANSCRIPTION_PROVIDER = "whisper-cpp";
    process.env.TRANSCRIPTION_MODEL = "whisper-base.en";
    delete process.env.SCRIBE_URL;
    mkdirSync(join(home, "bin"));
    // Snapshot checks presence only; these are never executed.
    writeFileSync(join(home, "bin", "whisper-cli"), "fixture");
    writeFileSync(join(home, "bin", "ffmpeg"), "fixture");
    const worker = { stop: async () => {}, tick: async () => 0, kick: async () => {} };
    setTranscriptionWorker(worker, "whisper-cpp");
    expect(classifyAutoTranscribe("audio/wav", { perVaultEnabled: true }).kind).toBe("unavailable");
    const models = join(home, "transcription", "models");
    mkdirSync(models, { recursive: true });
    writeFileSync(join(models, findModel("whisper-base.en")!.filename), "fixture");
    expect(classifyAutoTranscribe("audio/wav", { perVaultEnabled: true }).kind).toBe("transcribe");
    setTranscriptionWorker(null);
    expect(classifyAutoTranscribe("audio/wav", { perVaultEnabled: true }).kind).toBe("unavailable");
  } finally {
    setTranscriptionWorker(oldWorker, oldProvider);
    for (const key of keys) {
      if (original[key] === undefined) delete process.env[key]; else process.env[key] = original[key];
    }
    rmSync(home, { recursive: true, force: true });
  }
});

test("missing-provider warning is throttled and resets", () => {
  const previous = console.warn;
  const messages: unknown[] = [];
  console.warn = (...args) => { messages.push(args); };
  try {
    _resetNoProviderWarnForTest();
    warnNoTranscriptionProvider(() => 60_000);
    warnNoTranscriptionProvider(() => 60_001);
    expect(messages).toHaveLength(1);
    warnNoTranscriptionProvider(() => 120_000);
    expect(messages).toHaveLength(2);
    _resetNoProviderWarnForTest();
    warnNoTranscriptionProvider(() => 120_001);
    expect(messages).toHaveLength(3);
  } finally { console.warn = previous; _resetNoProviderWarnForTest(); }
});

describe("T-701 C1 (B12): three-answer readiness for explicit transcribe: true", () => {
  test("ready → enqueue (legacy), even when auto_transcribe policy is off", () => {
    const d = decideAttachmentTranscription({
      mimeType: "audio/webm",
      transcribe: true,
      perVaultEnabled: false,
      readinessImpl: () => ({ kind: "ready" }),
    });
    expect(d).toEqual({ action: "enqueue", origin: "legacy" });
  });

  test("starting (boot probe in flight) → enqueue (legacy, starting: true), never falsely failed", () => {
    const d = decideAttachmentTranscription({
      mimeType: "audio/webm",
      transcribe: true,
      readinessImpl: () => ({ kind: "starting", reason: "boot probe in flight" }),
    });
    expect(d).toEqual({ action: "enqueue", origin: "legacy", starting: true });
  });

  test("unavailable (missing_provider) → fail immediately with missing_provider", () => {
    const d = decideAttachmentTranscription({
      mimeType: "audio/webm",
      transcribe: true,
      readinessImpl: () => ({
        kind: "unavailable",
        code: "missing_provider",
        reason: NO_PROVIDER_ERROR,
        localProvider: null,
      }),
      workerLiveImpl: () => false,
    });
    expect(d).toEqual({
      action: "fail",
      origin: "legacy",
      code: "missing_provider",
      reason: NO_PROVIDER_ERROR,
    });
  });

  test("a running worker takes an explicit request the snapshot doubts; a broken engine still refuses", () => {
    // A provider edit waiting on a restart, or a snapshot that threw: the old
    // worker is still running and will try it, so the caller's ask is queued.
    const missing = () => ({
      kind: "unavailable" as const,
      code: "missing_provider" as const,
      reason: NO_PROVIDER_ERROR,
      localProvider: null,
    });
    expect(decideAttachmentTranscription({
      mimeType: "audio/webm",
      transcribe: true,
      readinessImpl: missing,
      workerLiveImpl: () => true,
    })).toEqual({ action: "enqueue", origin: "legacy" });
    // The auto path stays strict: no guess on a doubtful snapshot.
    expect(decideAttachmentTranscription({
      mimeType: "audio/webm",
      perVaultEnabled: true,
      readinessImpl: missing,
      workerLiveImpl: () => true,
    }).action).toBe("fail");
    expect(decideAttachmentTranscription({
      mimeType: "audio/webm",
      transcribe: true,
      readinessImpl: () => ({
        kind: "unavailable",
        code: "engine_broken",
        reason: "broken",
        localProvider: "whisper-cpp",
      }),
      workerLiveImpl: () => true,
    }).action).toBe("fail");
  });

  test("engine_broken → fail immediately with engine_broken and repair hint", () => {
    const reason = "parakeet-cli wrong arch — run `parachute setup transcription`";
    const d = decideAttachmentTranscription({
      mimeType: "audio/webm",
      transcribe: true,
      readinessImpl: () => ({
        kind: "unavailable",
        code: "engine_broken",
        reason,
        localProvider: "whisper-cpp",
        fixCommand: "parachute setup transcription",
      }),
    });
    expect(d).toEqual({
      action: "fail",
      origin: "legacy",
      code: "engine_broken",
      reason,
    });
  });

  test("explicit transcribe: false skips readiness entirely", () => {
    const d = decideAttachmentTranscription({
      mimeType: "audio/webm",
      transcribe: false,
      readinessImpl: () => { throw new Error("should not probe"); },
    });
    expect(d).toEqual({ action: "skip" });
  });

  test("live classifyTranscriptionReadiness distinguishes ready, starting, engine_broken, missing_provider", () => {
    const keys = ["PARACHUTE_HOME", "WHISPER_CPP_BIN_DIR", "TRANSCRIPTION_PROVIDER", "TRANSCRIPTION_MODEL", "SCRIBE_URL"] as const;
    const original = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    const home = mkdtempSync(join(tmpdir(), "readiness-c1-"));
    const oldWorker = getTranscriptionWorker();
    const oldProvider = getTranscriptionWorkerProvider();
    try {
      process.env.PARACHUTE_HOME = home;
      process.env.WHISPER_CPP_BIN_DIR = join(home, "bin");
      process.env.TRANSCRIPTION_PROVIDER = "whisper-cpp";
      process.env.TRANSCRIPTION_MODEL = "whisper-base.en";
      delete process.env.SCRIBE_URL;
      mkdirSync(join(home, "bin"));
      mkdirSync(join(home, "transcription", "models"), { recursive: true });
      writeFileSync(join(home, "bin", "whisper-cli"), "#!/bin/sh\nexit 0\n");
      writeFileSync(join(home, "bin", "ffmpeg"), "#!/bin/sh\nexit 0\n");
      writeFileSync(join(home, "transcription", "models", findModel("whisper-base.en")!.filename), "model");
      const fake = { stop: async () => {}, tick: async () => 0, kick: async () => {} };

      // No worker → missing_provider
      setTranscriptionWorker(null);
      expect(classifyTranscriptionReadiness()).toMatchObject({ kind: "unavailable", code: "missing_provider" });

      // Worker live + boot probe starting → starting
      setTranscriptionWorker(fake, "whisper-cpp", {
        status: "starting",
        provider: "whisper-cpp",
        reason: "boot probe in flight",
      });
      expect(classifyTranscriptionReadiness()).toMatchObject({ kind: "starting" });

      // Boot probe passed → ready
      setTranscriptionWorker(fake, "whisper-cpp", { status: "ready", provider: "whisper-cpp" });
      expect(classifyTranscriptionReadiness()).toEqual({ kind: "ready" });

      // Boot probe failed → engine_broken
      setTranscriptionWorker(fake, "whisper-cpp", {
        status: "engine_broken",
        provider: "whisper-cpp",
        reason: "boot probe failed — run `parachute setup transcription`",
        fixCommand: "parachute setup transcription",
      });
      expect(classifyTranscriptionReadiness()).toMatchObject({ kind: "unavailable", code: "engine_broken" });

      // Wrong-arch binary at boot (no worker started) → engine_broken
      setTranscriptionWorker(null);
      setTranscriptionReadiness({
        status: "engine_broken",
        provider: "whisper-cpp",
        reason: "wrong arch — run `parachute setup transcription`",
        fixCommand: "parachute setup transcription",
      });
      expect(classifyTranscriptionReadiness()).toMatchObject({ kind: "unavailable", code: "engine_broken" });
    } finally {
      setTranscriptionWorker(oldWorker, oldProvider);
      setTranscriptionReadiness(null);
      for (const key of keys) {
        if (original[key] === undefined) delete process.env[key]; else process.env[key] = original[key];
      }
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("T-701 C3: transcription.engine off", () => {
  test("an unasked-for audio upload is skipped, not recorded as failed; an explicit transcribe: true still fails at once", () => {
    const prev = process.env.TRANSCRIPTION_ENGINE;
    process.env.TRANSCRIPTION_ENGINE = "off";
    try {
      expect(classifyTranscriptionReadiness()).toMatchObject({ kind: "unavailable", off: true });
      expect(decideAttachmentTranscription({ mimeType: "audio/webm", perVaultEnabled: true })).toEqual({ action: "skip" });
      const explicit = decideAttachmentTranscription({ mimeType: "audio/webm", transcribe: true, workerLiveImpl: () => false });
      expect(explicit).toMatchObject({ action: "fail", code: "missing_provider" });
    } finally {
      if (prev === undefined) delete process.env.TRANSCRIPTION_ENGINE;
      else process.env.TRANSCRIPTION_ENGINE = prev;
    }
  });
});
