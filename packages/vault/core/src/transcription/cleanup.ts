/**
 * Optional OpenAI-compatible chat-completions transcript cleanup pass with
 * deterministic faithfulness verification.
 *
 * Raw transcript text is sacred: this pass only runs when a cleanup endpoint
 * URL is explicitly configured, and it ALWAYS falls back to the raw transcript
 * on any missing endpoint, HTTP/network/timeout error, malformed response, or
 * faithfulness guard rejection.
 *
 * 100% Web-standard / `workerd`-safe (zero Node, Bun, or Cloudflare-specific
 * imports or globals) so both the box vault and Parachute Cloud import it
 * directly.
 */

import {
  checkTranscriptFaithfulness,
  type FaithfulnessResult,
} from "./faithfulness.ts";

/** Default per-request timeout for the cleanup LLM call (15 seconds). */
export const DEFAULT_CLEANUP_TIMEOUT_MS = 15_000;

/**
 * Strict system prompt instructing the model to perform punctuation, casing,
 * paragraphing, and pure hesitation-filler cleanup only.
 */
export const CLEANUP_SYSTEM_PROMPT =
  "You clean up raw speech-to-text transcripts. Fix punctuation, capitalization, and paragraph breaks, " +
  "and remove pure hesitation fillers (um, uh, erm, ah, hmm) that are not next to a number. " +
  "Preserve every single other word in the exact same order. " +
  "Never add, substitute, rephrase, summarize, translate, or add commentary. " +
  "Return ONLY the cleaned transcript text.";

export interface TranscriptCleanupConfig {
  /**
   * OpenAI-compatible base URL (e.g. `https://api.openai.com/v1`,
   * `http://127.0.0.1:11434`, or full `.../v1/chat/completions`).
   * Unset/blank disables cleanup and returns the raw transcript unchanged.
   */
  url?: string;
  /** Optional bearer token sent as `Authorization: Bearer <token>`. */
  token?: string;
  /** Optional model id sent in the JSON request body when set. */
  model?: string;
  /** Per-request timeout in ms (default 15_000). */
  timeoutMs?: number;
  /** Injectable fetch implementation for tests; defaults to global `fetch`. */
  fetchImpl?: typeof fetch;
  /** Aborts the request early (the caller is stopping); the result falls back to raw. */
  signal?: AbortSignal;
  /** Optional logger for non-fatal fallback warnings. */
  logger?: { warn?: (...args: unknown[]) => void };
}

export type CleanupFallbackReason =
  | "disabled"
  | "empty_input"
  | "http_error"
  | "network_error"
  | "aborted"
  | "invalid_response"
  | "faithfulness_rejected";

export interface TranscriptCleanupResult {
  /** Text for the note body: cleaned text if guard passed, otherwise `raw`. */
  text: string;
  /** Original raw transcript, always preserved verbatim. */
  raw: string;
  /** True ONLY when cleanup ran AND passed `checkTranscriptFaithfulness`. */
  cleaned: boolean;
  /** Machine-readable fallback reason when `cleaned` is false. */
  fallbackReason?: CleanupFallbackReason;
  /** Faithfulness verification details when the guard ran. */
  faithfulness?: FaithfulnessResult;
}

/**
 * Normalize a configured cleanup endpoint URL to its `/v1/chat/completions`
 * endpoint. Accepts:
 *   - bare host/prefix (`http://127.0.0.1:11434` → `.../v1/chat/completions`)
 *   - `/v1` base URL (`https://api.openai.com/v1` → `.../v1/chat/completions`)
 *   - full completions URL (`.../chat/completions` → unchanged)
 */
export function resolveCleanupEndpointUrl(url: string | undefined): string | undefined {
  const trimmed = (url ?? "").trim().replace(/\/+$/, "");
  if (!trimmed) return undefined;
  if (trimmed.endsWith("/chat/completions")) return trimmed;
  if (trimmed.endsWith("/v1")) return `${trimmed}/chat/completions`;
  return `${trimmed}/v1/chat/completions`;
}

/**
 * Extract the assistant message content from an OpenAI-compatible
 * `/v1/chat/completions` JSON response, or `undefined` if missing/invalid.
 */
function extractCompletionText(payload: unknown): string | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const choices = (payload as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) return undefined;
  const first = choices[0];
  if (!first || typeof first !== "object") return undefined;
  const message = (first as { message?: unknown }).message;
  if (!message || typeof message !== "object") return undefined;
  const content = (message as { content?: unknown }).content;
  if (typeof content !== "string") return undefined;
  return content.trim();
}

/**
 * Run the optional OpenAI-compatible transcript cleanup pass and verify the
 * output against the deterministic faithfulness guard.
 *
 * Never throws: any error or guard rejection falls back cleanly to `raw` with
 * `cleaned: false`.
 */
export async function cleanupTranscript(
  raw: string,
  config?: TranscriptCleanupConfig,
): Promise<TranscriptCleanupResult> {
  const endpoint = resolveCleanupEndpointUrl(config?.url);
  if (!endpoint) {
    return { text: raw, raw, cleaned: false, fallbackReason: "disabled" };
  }

  if (raw.trim().length === 0) {
    return { text: raw, raw, cleaned: false, fallbackReason: "empty_input" };
  }

  const fetchImpl = config?.fetchImpl ?? fetch;
  const timeoutMs = config?.timeoutMs ?? DEFAULT_CLEANUP_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onAbort = () => controller.abort();
  config?.signal?.addEventListener("abort", onAbort, { once: true });
  if (config?.signal?.aborted) controller.abort();

  try {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    const token = config?.token?.trim();
    if (token) headers["Authorization"] = `Bearer ${token}`;

    const body: Record<string, unknown> = {
      temperature: 0,
      messages: [
        { role: "system", content: CLEANUP_SYSTEM_PROMPT },
        { role: "user", content: raw },
      ],
    };
    const model = config?.model?.trim();
    if (model) body.model = model;

    const resp = await fetchImpl(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    if (!resp.ok) {
      config?.logger?.warn?.(
        `[transcribe-cleanup] endpoint returned HTTP ${resp.status}; falling back to raw transcript`,
      );
      return { text: raw, raw, cleaned: false, fallbackReason: "http_error" };
    }

    let payload: unknown;
    try {
      payload = await resp.json();
    } catch {
      config?.logger?.warn?.(
        "[transcribe-cleanup] endpoint returned non-JSON response; falling back to raw transcript",
      );
      return { text: raw, raw, cleaned: false, fallbackReason: "invalid_response" };
    }

    const candidate = extractCompletionText(payload);
    if (candidate === undefined) {
      config?.logger?.warn?.(
        "[transcribe-cleanup] response missing choices[0].message.content; falling back to raw transcript",
      );
      return { text: raw, raw, cleaned: false, fallbackReason: "invalid_response" };
    }

    const faithfulness = checkTranscriptFaithfulness(raw, candidate);
    if (!faithfulness.ok) {
      config?.logger?.warn?.(
        `[transcribe-cleanup] faithfulness guard rejected output (${faithfulness.reason}: ${faithfulness.detail}); falling back to raw transcript`,
      );
      return {
        text: raw,
        raw,
        cleaned: false,
        fallbackReason: "faithfulness_rejected",
        faithfulness,
      };
    }

    return {
      text: candidate,
      raw,
      cleaned: true,
      faithfulness,
    };
  } catch (err) {
    // The caller is stopping: not a failure worth a warning.
    if (config?.signal?.aborted) return { text: raw, raw, cleaned: false, fallbackReason: "aborted" };
    config?.logger?.warn?.(
      `[transcribe-cleanup] request failed (${err instanceof Error ? err.message : String(err)}); falling back to raw transcript`,
    );
    return { text: raw, raw, cleaned: false, fallbackReason: "network_error" };
  } finally {
    clearTimeout(timer);
    config?.signal?.removeEventListener("abort", onAbort);
  }
}
