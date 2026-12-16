import { describe, test, expect } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  HttpTranscriptionProvider,
  MIN_HTTP_TIMEOUT_MS,
  MAX_HTTP_TIMEOUT_MS,
  computeHttpTimeoutMs,
  parseVerboseJsonResponse,
  probeHttpHealth,
} from "./http.ts";
import { TranscriptionError } from "../../../core/src/transcription/provider.ts";

/**
 * Conformance tests for the `http` transcription engine (T-701 Slice C3).
 *
 * Pins the OpenAI-compatible `verbose_json` request & response contract,
 * `http_extensions` gating (`diarize`/`context`), duration-scaled timeout,
 * `GET <url>/health` status probe, and terminal 4xx vs retriable 5xx mapping.
 */

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function recordingFetch(response: Response | ((url: string, init?: RequestInit) => Response | Promise<Response>)): {
  fetchImpl: typeof fetch;
  calls: Array<{ url: string; init: RequestInit | undefined }>;
} {
  const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
  const fetchImpl = (async (url: RequestInfo | URL, init?: RequestInit) => {
    const s = String(url);
    calls.push({ url: s, init });
    return typeof response === "function" ? await response(s, init) : response;
  }) as typeof fetch;
  return { fetchImpl, calls };
}

const AUDIO = new Uint8Array([1, 2, 3, 4]);

describe("HttpTranscriptionProvider.available", () => {
  test("ok:true when a URL is configured", async () => {
    const p = new HttpTranscriptionProvider({ url: "http://asr.test" });
    expect(await p.available()).toEqual({ ok: true });
  });

  test("ok:false with a reason when no URL is configured", async () => {
    const p = new HttpTranscriptionProvider({ url: undefined });
    const avail = await p.available();
    expect(avail.ok).toBe(false);
    expect(avail.reason).toBeTruthy();
  });

  test("ok:false for an empty/whitespace URL", async () => {
    expect((await new HttpTranscriptionProvider({ url: "   " }).available()).ok).toBe(false);
  });

  test("name is canonical 'http'", () => {
    expect(new HttpTranscriptionProvider({ url: "http://asr.test" }).name).toBe("http");
  });
});

describe("HttpTranscriptionProvider.checkHealth / probeHttpHealth", () => {
  test("GET <url>/health → ok:true on 200, forwards Bearer token when set", async () => {
    const { fetchImpl, calls } = recordingFetch(jsonResponse({ status: "ok" }, 200));
    const p = new HttpTranscriptionProvider({ url: "http://asr.test/", token: "tok", fetchImpl });
    const res = await p.checkHealth();
    expect(res).toEqual({ ok: true, status: 200 });
    expect(calls[0]!.url).toBe("http://asr.test/health");
    expect(calls[0]!.init?.method).toBe("GET");
    expect((calls[0]!.init?.headers as Record<string, string>)["Authorization"]).toBe("Bearer tok");
  });

  test("non-2xx /health returns ok:false with status", async () => {
    const { fetchImpl } = recordingFetch(new Response("down", { status: 503 }));
    const res = await probeHttpHealth("http://asr.test", { fetchImpl });
    expect(res.ok).toBe(false);
    expect(res.status).toBe(503);
  });

  test("network failure returns ok:false with error message", async () => {
    const fetchImpl = (async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;
    const res = await probeHttpHealth("http://asr.test", { fetchImpl });
    expect(res.ok).toBe(false);
    expect(res.error).toContain("ECONNREFUSED");
  });
});

describe("computeHttpTimeoutMs — scaled timeout (§3.5)", () => {
  test("falls back to 120s minimum when duration is unknown or non-positive", () => {
    expect(computeHttpTimeoutMs(undefined)).toBe(MIN_HTTP_TIMEOUT_MS);
    expect(computeHttpTimeoutMs(0)).toBe(MIN_HTTP_TIMEOUT_MS);
    expect(computeHttpTimeoutMs(-10)).toBe(MIN_HTTP_TIMEOUT_MS);
    expect(computeHttpTimeoutMs(Number.NaN)).toBe(MIN_HTTP_TIMEOUT_MS);
    expect(computeHttpTimeoutMs(Number.POSITIVE_INFINITY)).toBe(MIN_HTTP_TIMEOUT_MS);
  });

  test("short audio stays at 120s minimum", () => {
    expect(computeHttpTimeoutMs(30)).toBe(120_000);
    expect(computeHttpTimeoutMs(60)).toBe(120_000);
  });

  test("longer audio scales to ceil(duration * 2 * 1000)", () => {
    expect(computeHttpTimeoutMs(60.1)).toBe(120_200);
    expect(computeHttpTimeoutMs(120)).toBe(240_000);
    expect(computeHttpTimeoutMs(600)).toBe(1_200_000);
  });

  test("huge audio duration is capped so hung connections still fail", () => {
    expect(computeHttpTimeoutMs(10_000)).toBe(MAX_HTTP_TIMEOUT_MS);
  });
});

describe("HttpTranscriptionProvider.transcribe — verbose_json request & response", () => {
  test("POSTs multipart with response_format=verbose_json, optional model/language/prompt", async () => {
    const { fetchImpl, calls } = recordingFetch(
      jsonResponse({
        text: "Hello there, general.",
        duration: 4.5,
        language: "en",
        segments: [
          { start: 0.0, end: 2.1, text: "Hello there,", speaker: "SPEAKER_00" },
          { start: 2.1, end: 4.5, text: " general.", speaker: "SPEAKER_01" },
        ],
        speakers: ["SPEAKER_00", "SPEAKER_01"],
      }),
    );
    const p = new HttpTranscriptionProvider({
      url: "http://asr.test/",
      model: "whisper-large-v3",
      fetchImpl,
    });

    const result = await p.transcribe({
      audio: AUDIO,
      filename: "memo.webm",
      mimeType: "audio/webm",
      language: "en",
      prompt: "Parachute vault",
      diarize: true,
      context: { entries: [{ name: "Aaron", summary: "founder" }] },
    });

    expect(calls[0]!.url).toBe("http://asr.test/v1/audio/transcriptions");
    expect(calls[0]!.init?.method).toBe("POST");
    const form = calls[0]!.init?.body as FormData;
    expect(form.get("file")).toBeInstanceOf(File);
    expect(form.get("response_format")).toBe("verbose_json");
    expect(form.get("model")).toBe("whisper-large-v3");
    expect(form.get("language")).toBe("en");
    expect(form.get("prompt")).toBe("Parachute vault");
    // Default httpExtensions: true sends Parachute extension parts.
    expect(form.get("diarize")).toBe("true");
    expect(form.get("context")).toBeInstanceOf(Blob);

    expect(result).toEqual({
      text: "Hello there, general.",
      duration: 4.5,
      audioSeconds: 4.5,
      language: "en",
      segments: [
        { start: 0.0, end: 2.1, text: "Hello there,", speaker: "SPEAKER_00" },
        { start: 2.1, end: 4.5, text: " general.", speaker: "SPEAKER_01" },
      ],
      speakers: ["SPEAKER_00", "SPEAKER_01"],
    });
  });

  test("httpExtensions: false omits diarize and context (pure OpenAI-compatible fields only)", async () => {
    const { fetchImpl, calls } = recordingFetch(jsonResponse({ text: "clean openai" }));
    const p = new HttpTranscriptionProvider({
      url: "https://api.openai.com",
      token: "sk-test",
      model: "whisper-1",
      httpExtensions: false,
      fetchImpl,
    });

    const result = await p.transcribe({
      audio: AUDIO,
      filename: "memo.webm",
      mimeType: "audio/webm",
      language: "en",
      prompt: "context hint",
      diarize: true,
      context: { entries: [{ name: "Aaron", summary: "founder" }] },
    });

    expect(result).toEqual({ text: "clean openai" });
    const form = calls[0]!.init?.body as FormData;
    expect(form.get("file")).toBeInstanceOf(File);
    expect(form.get("response_format")).toBe("verbose_json");
    expect(form.get("model")).toBe("whisper-1");
    expect(form.get("language")).toBe("en");
    expect(form.get("prompt")).toBe("context hint");
    // Extension parts MUST NOT be sent when httpExtensions is false.
    expect(form.get("diarize")).toBeNull();
    expect(form.get("context")).toBeNull();
  });

  test("plain { text } response remains 100% valid without extra keys", async () => {
    const { fetchImpl } = recordingFetch(jsonResponse({ text: "plain hello" }));
    const p = new HttpTranscriptionProvider({ url: "http://asr.test", fetchImpl });
    const result = await p.transcribe({ audio: AUDIO, filename: "a.webm", mimeType: "audio/webm" });
    expect(result).toEqual({ text: "plain hello" });
    expect("segments" in result).toBe(false);
    expect("speakers" in result).toBe(false);
    expect("duration" in result).toBe(false);
  });

  test("parseVerboseJsonResponse handles segments without speaker and skips malformed segment items", () => {
    const parsed = parseVerboseJsonResponse({
      text: "hello",
      duration: 1.2,
      segments: [
        { start: 0, end: 1.2, text: "hello" },
        { start: "bad", end: 2, text: "skip me" },
        null,
      ],
    });
    expect(parsed).toEqual({
      text: "hello",
      duration: 1.2,
      audioSeconds: 1.2,
      segments: [{ start: 0, end: 1.2, text: "hello" }],
    });
  });

  test("sends Authorization: Bearer when token is set and omits when unset", async () => {
    const withTok = recordingFetch(jsonResponse({ text: "x" }));
    await new HttpTranscriptionProvider({ url: "http://asr.test", token: "sekret", fetchImpl: withTok.fetchImpl })
      .transcribe({ audio: AUDIO, filename: "a.webm", mimeType: "audio/webm" });
    expect((withTok.calls[0]!.init?.headers as Record<string, string>)["Authorization"]).toBe("Bearer sekret");

    const noTok = recordingFetch(jsonResponse({ text: "x" }));
    await new HttpTranscriptionProvider({ url: "http://asr.test", fetchImpl: noTok.fetchImpl })
      .transcribe({ audio: AUDIO, filename: "a.webm", mimeType: "audio/webm" });
    expect((noTok.calls[0]!.init?.headers as Record<string, string>)["Authorization"]).toBeUndefined();
  });

  test("no context part when entries is empty", async () => {
    const { fetchImpl, calls } = recordingFetch(jsonResponse({ text: "x" }));
    const p = new HttpTranscriptionProvider({ url: "http://asr.test", fetchImpl });
    await p.transcribe({ audio: AUDIO, filename: "a.webm", mimeType: "audio/webm", context: { entries: [] } });
    expect((calls[0]!.init?.body as FormData).get("context")).toBeNull();
  });

  test("aborts a hung request when timeout elapses", async () => {
    const fetchImpl = ((_url: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      })) as typeof fetch;
    const p = new HttpTranscriptionProvider({ url: "http://asr.test", timeoutMs: 25, fetchImpl });
    await expect(
      p.transcribe({ audio: AUDIO, filename: "a.webm", mimeType: "audio/webm" }),
    ).rejects.toThrow(/aborted/);
  });
});

describe("HttpTranscriptionProvider.transcribe — error mapping", () => {
  test("4xx with error_code → non-retriable TranscriptionError carrying code", async () => {
    const { fetchImpl } = recordingFetch(
      jsonResponse({ error: "no transcription provider configured", error_code: "missing_provider" }, 400),
    );
    const p = new HttpTranscriptionProvider({ url: "http://asr.test", fetchImpl });

    let thrown: unknown;
    try {
      await p.transcribe({ audio: AUDIO, filename: "a.webm", mimeType: "audio/webm" });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(TranscriptionError);
    const e = thrown as TranscriptionError;
    expect(e.code).toBe("missing_provider");
    expect(e.httpStatus).toBe(400);
    expect(e.retriable).toBe(false);
    expect(e.message).toBe("no transcription provider configured");
  });

  test("4xx OpenAI nested error object → non-retriable TranscriptionError carrying code + message", async () => {
    const { fetchImpl } = recordingFetch(
      jsonResponse({ error: { message: "Invalid API key", code: "invalid_api_key" } }, 401),
    );
    const p = new HttpTranscriptionProvider({ url: "https://api.openai.com", fetchImpl });

    let thrown: unknown;
    try {
      await p.transcribe({ audio: AUDIO, filename: "a.webm", mimeType: "audio/webm" });
    } catch (err) {
      thrown = err;
    }
    const e = thrown as TranscriptionError;
    expect(e).toBeInstanceOf(TranscriptionError);
    expect(e.httpStatus).toBe(401);
    expect(e.code).toBe("invalid_api_key");
    expect(e.retriable).toBe(false);
    expect(e.message).toBe("Invalid API key");
  });

  test("4xx without error_code → non-retriable TranscriptionError with raw body", async () => {
    const { fetchImpl } = recordingFetch(new Response("bad multipart", { status: 400 }));
    const p = new HttpTranscriptionProvider({ url: "http://asr.test", fetchImpl });

    let thrown: unknown;
    try {
      await p.transcribe({ audio: AUDIO, filename: "a.webm", mimeType: "audio/webm" });
    } catch (err) {
      thrown = err;
    }
    const e = thrown as TranscriptionError;
    expect(e).toBeInstanceOf(TranscriptionError);
    expect(e.code).toBeUndefined();
    expect(e.retriable).toBe(false);
    expect(e.message).toContain("400");
    expect(e.message).toContain("bad multipart");
  });

  test("5xx → retriable TranscriptionError", async () => {
    const { fetchImpl } = recordingFetch(new Response("upstream boom", { status: 503 }));
    const p = new HttpTranscriptionProvider({ url: "http://asr.test", fetchImpl });

    let thrown: unknown;
    try {
      await p.transcribe({ audio: AUDIO, filename: "a.webm", mimeType: "audio/webm" });
    } catch (err) {
      thrown = err;
    }
    const e = thrown as TranscriptionError;
    expect(e).toBeInstanceOf(TranscriptionError);
    expect(e.retriable).toBe(true);
    expect(e.httpStatus).toBe(503);
  });

  test("200 with missing text field → plain Error (retriable via worker)", async () => {
    const { fetchImpl } = recordingFetch(jsonResponse({ not_text: 1 }));
    const p = new HttpTranscriptionProvider({ url: "http://asr.test", fetchImpl });

    let thrown: unknown;
    try {
      await p.transcribe({ audio: AUDIO, filename: "a.webm", mimeType: "audio/webm" });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect(thrown).not.toBeInstanceOf(TranscriptionError);
    expect((thrown as Error).message).toBe("transcription response missing text field");
  });

  test("no URL configured → non-retriable missing_provider (never fetches)", async () => {
    const { fetchImpl, calls } = recordingFetch(jsonResponse({ text: "should not run" }));
    const p = new HttpTranscriptionProvider({ url: undefined, fetchImpl });

    let thrown: unknown;
    try {
      await p.transcribe({ audio: AUDIO, filename: "a.webm", mimeType: "audio/webm" });
    } catch (err) {
      thrown = err;
    }
    const e = thrown as TranscriptionError;
    expect(e).toBeInstanceOf(TranscriptionError);
    expect(e.code).toBe("missing_provider");
    expect(e.retriable).toBe(false);
    expect(calls.length).toBe(0);
  });
});

describe("HttpTranscriptionProvider — base URL", () => {
  test("a base URL ending in /v1 (the OpenAI SDK convention) posts to /v1/audio/transcriptions once, not /v1/v1", async () => {
    const { fetchImpl, calls } = recordingFetch(() => jsonResponse({ text: "ok" }));
    const p = new HttpTranscriptionProvider({ url: "https://api.example.test/v1/", fetchImpl });
    await p.transcribe({ audio: AUDIO, filename: "a.webm", mimeType: "audio/webm" });
    await p.checkHealth();
    expect(calls.map((c) => c.url)).toEqual([
      "https://api.example.test/v1/audio/transcriptions",
      "https://api.example.test/health",
    ]);
  });
});

describe("HttpTranscriptionProvider — path-based input (T-701 C5)", () => {
  test("audioPath streams from disk via Bun.file without leaking the local path in multipart filename", async () => {
    const dir = mkdtempSync(join(tmpdir(), "http-stt-path-"));
    try {
      const audioPath = join(dir, "secret-local-disk-name.webm");
      writeFileSync(audioPath, new Uint8Array([0x41, 0x42, 0x43, 0x44]));
      const { fetchImpl, calls } = recordingFetch(jsonResponse({ text: "streamed ok", duration: 1200 }));
      const p = new HttpTranscriptionProvider({ url: "http://asr.test", fetchImpl });

      const res = await p.transcribe({
        audioPath,
        filename: "memo.webm",
        mimeType: "audio/webm",
        audioDurationSec: 1200,
      });

      expect(res.text).toBe("streamed ok");
      expect(res.audioSeconds).toBe(1200);
      const form = calls[0]!.init?.body as FormData;
      const wire = await new Response(form).text();
      expect(wire).toContain('filename="memo.webm"');
      expect(wire).not.toContain("secret-local-disk-name.webm");
      expect(wire).toContain("ABCD");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("missing audioPath throws before fetching", async () => {
    const { fetchImpl, calls } = recordingFetch(jsonResponse({ text: "should not run" }));
    const p = new HttpTranscriptionProvider({ url: "http://asr.test", fetchImpl });
    await expect(
      p.transcribe({
        audioPath: "/definitely/missing/recording.webm",
        filename: "recording.webm",
        mimeType: "audio/webm",
      }),
    ).rejects.toThrow(/audio file not found/);
    expect(calls).toHaveLength(0);
  });
});
