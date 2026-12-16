/**
 * `http` — OpenAI-compatible HTTP transcription engine.
 *
 * POSTs audio as multipart/form-data to `<url>/v1/audio/transcriptions` with
 * `response_format=verbose_json` (plus optional `model`, `language`, `prompt`).
 * Parachute extension parts (`diarize`, `context`) are gated on
 * `httpExtensions` (default `true` on a box so self-hosted servers receive
 * them; set `false` for strict third-party OpenAI-compatible APIs).
 *
 * Response parsing handles both `verbose_json` (`{ text, duration?, language?,
 * segments?: [{ start, end, text, speaker? }], speakers? }`) and plain
 * `{ text }` payloads.
 *
 * Timeout scales with known audio duration: `max(120 s, ceil(duration * 2 s))`,
 * capped so hung connections still fail.
 *
 * Error mapping:
 *   - 4xx with JSON `error_code` (or OpenAI `{ error: { code, message } }`) →
 *     non-retriable `TranscriptionError` carrying `code`.
 *   - 4xx without `error_code` → non-retriable `TranscriptionError`.
 *   - 5xx → retriable `TranscriptionError` (worker backs off).
 *   - network error / timeout → raw `Error` (worker treats as retriable).
 *   - 200 with missing/invalid `text` → plain `Error` (retriable).
 */

import { appendContextPart } from "../../context.ts";
import {
  TranscriptionError,
  type TranscriptionProvider,
  type TranscribeInput,
  type TranscribeResult,
  type TranscriptSegment,
  type ProviderAvailability,
} from "../../../core/src/transcription/provider.ts";

/** Minimum request timeout (120 seconds) when audio duration is short or unknown. */
export const MIN_HTTP_TIMEOUT_MS = 120_000;
/** Upper bound (60 minutes) so hung connections still fail. */
export const MAX_HTTP_TIMEOUT_MS = 3_600_000;
/** Default timeout for `GET <url>/health` status probes. */
export const DEFAULT_HEALTH_TIMEOUT_MS = 3_000;

/**
 * Compute the per-request HTTP transcription timeout in milliseconds.
 *
 * Scales to `Math.max(120_000, Math.ceil(audioDurationSec * 2 * 1000))` when
 * duration is known, falling back to `minMs` (120 s) when unknown or invalid,
 * and capped at `maxMs` (60 min) so hung connections still fail.
 */
export function computeHttpTimeoutMs(
  audioDurationSec?: number,
  opts: { minMs?: number; maxMs?: number } = {},
): number {
  const minMs = opts.minMs ?? MIN_HTTP_TIMEOUT_MS;
  const maxMs = opts.maxMs ?? MAX_HTTP_TIMEOUT_MS;
  if (typeof audioDurationSec !== "number" || !Number.isFinite(audioDurationSec) || audioDurationSec <= 0) {
    return minMs;
  }
  const scaled = Math.ceil(audioDurationSec * 2 * 1000);
  return Math.min(maxMs, Math.max(minMs, scaled));
}

/**
 * Normalize a configured server URL to the base the engine appends paths to:
 * trimmed, without trailing slashes, and without a trailing `/v1` (the
 * OpenAI SDK `base_url` convention), so `https://api.openai.com/v1` doesn't
 * become `/v1/v1/audio/transcriptions`.
 */
export function httpBaseUrl(url: string | undefined): string {
  return (url ?? "").trim().replace(/\/+$/, "").replace(/\/v1$/, "");
}

/** Result of a `GET <url>/health` probe for status reporting. */
export interface HttpHealthResult {
  ok: boolean;
  status?: number;
  error?: string;
}

/**
 * Probe `GET <url>/health` for status pages and CLI diagnostics.
 */
export async function probeHttpHealth(
  url: string,
  opts: { token?: string; timeoutMs?: number; fetchImpl?: typeof fetch } = {},
): Promise<HttpHealthResult> {
  const base = httpBaseUrl(url);
  if (!base) return { ok: false, error: "no transcription URL configured" };
  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const headers: Record<string, string> = {};
    if (opts.token) headers["Authorization"] = `Bearer ${opts.token}`;
    const resp = await fetchImpl(`${base}/health`, {
      method: "GET",
      headers,
      signal: controller.signal,
    });
    if (resp.ok) return { ok: true, status: resp.status };
    return { ok: false, status: resp.status, error: `HTTP ${resp.status}` };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Parse a transcription response (`verbose_json` or plain `{ text }`) into a
 * normalized `TranscribeResult`.
 */
export function parseVerboseJsonResponse(raw: unknown): TranscribeResult {
  if (!raw || typeof raw !== "object" || typeof (raw as { text?: unknown }).text !== "string") {
    throw new Error("transcription response missing text field");
  }
  const body = raw as {
    text: string;
    duration?: unknown;
    language?: unknown;
    segments?: unknown;
    speakers?: unknown;
    model?: unknown;
  };

  const result: TranscribeResult = { text: body.text };

  if (typeof body.model === "string" && body.model.trim().length > 0) {
    result.model = body.model.trim();
  }

  if (typeof body.duration === "number" && Number.isFinite(body.duration) && body.duration >= 0) {
    result.duration = body.duration;
    result.audioSeconds = body.duration;
  }

  if (typeof body.language === "string" && body.language.trim().length > 0) {
    result.language = body.language.trim();
  }

  if (Array.isArray(body.segments)) {
    const segments: TranscriptSegment[] = [];
    for (const item of body.segments) {
      if (!item || typeof item !== "object") continue;
      const seg = item as { start?: unknown; end?: unknown; text?: unknown; speaker?: unknown };
      if (
        typeof seg.start !== "number" || !Number.isFinite(seg.start) ||
        typeof seg.end !== "number" || !Number.isFinite(seg.end) ||
        typeof seg.text !== "string"
      ) {
        continue;
      }
      const entry: TranscriptSegment = { start: seg.start, end: seg.end, text: seg.text };
      if (typeof seg.speaker === "string" && seg.speaker.trim().length > 0) {
        entry.speaker = seg.speaker.trim();
      }
      segments.push(entry);
    }
    result.segments = segments;
  }

  if (Array.isArray(body.speakers)) {
    const speakers = body.speakers
      .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
      .map((s) => s.trim());
    if (speakers.length > 0) {
      result.speakers = speakers;
    }
  }

  return result;
}

export interface HttpTranscriptionProviderOpts {
  /**
   * Resolved transcription server base URL (no trailing slash required — trimmed here).
   * `undefined`/empty means no endpoint is configured → `available()` is false
   * and `transcribe()` throws a non-retriable `missing_provider` error.
   */
  url?: string;
  /** Optional bearer token (`TRANSCRIPTION_TOKEN` / legacy `SCRIBE_AUTH_TOKEN`). */
  token?: string;
  /** Optional model name forwarded as the `model` multipart field when set. */
  model?: string;
  /**
   * Whether to send Parachute extension form parts (`diarize`, `context`).
   * Default `true` on a box so self-hosted servers receive them; set `false`
   * for strict OpenAI-compatible third-party APIs.
   */
  httpExtensions?: boolean;
  /**
   * Explicit per-request timeout override (ms). When omitted, timeout scales
   * via `computeHttpTimeoutMs(input.audioDurationSec)`.
   */
  timeoutMs?: number;
  /** Optional upper cap for scaled timeouts (ms). Default 60 minutes. */
  maxTimeoutMs?: number;
  /** Injection seam for tests; production omits it and uses global `fetch`. */
  fetchImpl?: typeof fetch;
}

export class HttpTranscriptionProvider implements TranscriptionProvider {
  readonly name = "http";

  private readonly url: string | undefined;
  private readonly token: string | undefined;
  readonly model: string | undefined;
  private readonly httpExtensions: boolean;
  private readonly timeoutMs: number | undefined;
  private readonly maxTimeoutMs: number | undefined;
  private readonly fetchImpl: typeof fetch;

  /** True when Parachute HTTP extensions (`diarize`, `context`) are enabled. */
  get supportsDiarize(): boolean {
    return this.httpExtensions;
  }

  constructor(opts: HttpTranscriptionProviderOpts = {}) {
    this.url = httpBaseUrl(opts.url) || undefined;
    this.token = opts.token?.trim() || undefined;
    this.model = opts.model?.trim() || undefined;
    this.httpExtensions = opts.httpExtensions ?? true;
    this.timeoutMs = opts.timeoutMs;
    this.maxTimeoutMs = opts.maxTimeoutMs;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  /**
   * Availability is purely "do we have a configured URL" — no network probe.
   * The capability flag is read on config reads, so this must stay cheap.
   */
  async available(): Promise<ProviderAvailability> {
    if (!this.url) {
      return {
        ok: false,
        reason: "no transcription URL configured (set transcription.url or TRANSCRIPTION_URL)",
      };
    }
    return { ok: true };
  }

  /** Probe `GET <url>/health` for status reporting. */
  async checkHealth(opts: { timeoutMs?: number } = {}): Promise<HttpHealthResult> {
    if (!this.url) return { ok: false, error: "no transcription URL configured" };
    return probeHttpHealth(this.url, {
      token: this.token,
      timeoutMs: opts.timeoutMs,
      fetchImpl: this.fetchImpl,
    });
  }

  async transcribe(input: TranscribeInput): Promise<TranscribeResult> {
    if (!this.url) {
      throw new TranscriptionError("no transcription URL configured", {
        code: "missing_provider",
        retriable: false,
      });
    }

    const effectiveTimeoutMs =
      this.timeoutMs ?? computeHttpTimeoutMs(input.audioDurationSec, { maxMs: this.maxTimeoutMs });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), effectiveTimeoutMs);
    try {
      const form = new FormData();
      if (input.audioPath) {
        const diskFile = Bun.file(input.audioPath, { type: input.mimeType });
        if (!(await diskFile.exists())) {
          throw new Error(`audio file not found: ${input.audioPath}`);
        }
        form.append("file", diskFile, input.filename);
      } else if (input.audio) {
        const file = new File([input.audio], input.filename, { type: input.mimeType });
        form.append("file", file);
      } else {
        throw new TranscriptionError("transcription input missing audio and audioPath", {
          code: "invalid_input",
          retriable: false,
        });
      }
      form.append("response_format", "verbose_json");

      const model = input.model?.trim() || this.model;
      if (model) form.append("model", model);

      const language = input.language?.trim();
      if (language) form.append("language", language);

      const prompt = input.prompt?.trim();
      if (prompt) form.append("prompt", prompt);

      if (this.httpExtensions) {
        if (input.diarize !== undefined) {
          form.append("diarize", input.diarize ? "true" : "false");
        }
        if (input.context) {
          appendContextPart(form, input.context);
        }
      }

      const endpoint = `${this.url}/v1/audio/transcriptions`;
      const headers: Record<string, string> = {};
      if (this.token) headers["Authorization"] = `Bearer ${this.token}`;

      const resp = await this.fetchImpl(endpoint, {
        method: "POST",
        headers,
        body: form,
        signal: controller.signal,
      });
      if (!resp.ok) {
        const body = await resp.text().catch(() => "");
        let errorCode: string | undefined;
        let errorMessage: string | undefined;
        try {
          const parsed = JSON.parse(body) as {
            error?: string | { message?: string; code?: string };
            error_code?: string;
            message?: string;
          };
          if (typeof parsed.error_code === "string") errorCode = parsed.error_code;
          if (typeof parsed.error === "string") {
            errorMessage = parsed.error;
          } else if (parsed.error && typeof parsed.error === "object") {
            if (typeof parsed.error.message === "string") errorMessage = parsed.error.message;
            if (!errorCode && typeof parsed.error.code === "string") errorCode = parsed.error.code;
          } else if (typeof parsed.message === "string") {
            errorMessage = parsed.message;
          }
        } catch {
          // Not JSON — leave errorCode undefined; the raw body becomes the message.
        }
        const retriable = resp.status >= 500;
        const message = errorMessage
          ?? (errorCode ? `transcription server ${errorCode}` : `transcription server returned ${resp.status}: ${body}`);
        throw new TranscriptionError(message, {
          code: errorCode,
          httpStatus: resp.status,
          retriable,
        });
      }
      const raw = await resp.json();
      return parseVerboseJsonResponse(raw);
    } finally {
      clearTimeout(timer);
    }
  }
}
