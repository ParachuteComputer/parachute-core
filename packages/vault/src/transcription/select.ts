/**
 * Transcription engine, model, and HTTP extension selection.
 *
 * Unified configuration vocabulary (T-701 Slice C3):
 *   - `transcription.engine` / `TRANSCRIPTION_ENGINE`: `"local"` | `"http"` | `"off"`
 *     (falls back to legacy `TRANSCRIPTION_PROVIDER` for one release, mapping
 *     `"whisper-cpp"` → `"local"` and `"scribe-http"` → `"http"`).
 *   - `transcription.model` / `TRANSCRIPTION_MODEL`: model id (defaults to the
 *     catalog default for `local`; omitted for `http` unless explicitly set).
 *   - `transcription.url` / `TRANSCRIPTION_URL` (fallback: legacy `SCRIBE_URL`).
 *   - `TRANSCRIPTION_TOKEN` (`.env` secret; fallback: legacy `SCRIBE_AUTH_TOKEN`).
 *   - `transcription.http_extensions` / `TRANSCRIPTION_HTTP_EXTENSIONS`: boolean
 *     (default `true` on a box).
 */

import { DEFAULT_MODEL_ID, findModel } from "./models.ts";
import { resolveTranscriptionUrl } from "../scribe-discovery.ts";

export const TRANSCRIPTION_ENGINES = [
  "local",
  "http",
  "off",
] as const;
export type TranscriptionEngineName = (typeof TRANSCRIPTION_ENGINES)[number];

/** Back-compat alias for callers importing `TRANSCRIPTION_PROVIDERS`. */
export const TRANSCRIPTION_PROVIDERS = TRANSCRIPTION_ENGINES;
export type TranscriptionProviderName = TranscriptionEngineName;

/**
 * Engines that take a long recording whole, without the client slicing it (T-701 C5): `local` cuts it into
 * windows on the server, `http` sends the whole file with a timeout scaled to its length. The one source for the
 * `long_audio` flag on `GET /api/vault` and on the transcription snapshot.
 */
export function engineSupportsLongAudio(engine: string): boolean {
  const name = normalizeTranscriptionEngine(engine);
  return name === "local" || name === "http";
}

/**
 * Engines that can perform speaker diarization inline (T-701 C6): only `http`
 * when Parachute extensions (`transcription.http_extensions`, default `true`)
 * are enabled. `local` (whisper.cpp) and strict OpenAI-compatible HTTP
 * endpoints cannot diarize inline and instead record `transcribe_diarize:
 * "wanted"` when diarization was requested.
 */
export function engineSupportsDiarize(
  engine: string,
  httpExtensions: boolean = resolveTranscriptionHttpExtensions(),
): boolean {
  const name = normalizeTranscriptionEngine(engine);
  return name === "http" && httpExtensions;
}

/** Legacy provider names accepted for one release and normalized to canonical engine names. */
export const LEGACY_ENGINE_ALIASES: Readonly<Record<string, TranscriptionEngineName>> = {
  "whisper-cpp": "local",
  "scribe-http": "http",
};

/**
 * Normalize a canonical engine name or one-release legacy alias into the
 * canonical engine name (`"local" | "http" | "off"`), or `undefined` if unknown.
 */
export function normalizeTranscriptionEngine(raw: string): TranscriptionEngineName | undefined {
  const trimmed = raw.trim().toLowerCase();
  if ((TRANSCRIPTION_ENGINES as readonly string[]).includes(trimmed)) {
    return trimmed as TranscriptionEngineName;
  }
  return LEGACY_ENGINE_ALIASES[trimmed];
}

/**
 * Legacy provider names removed in T-701 Slice C2. Checked explicitly so
 * CLI flags, API writes, and old `.env` files surface a clear message naming
 * the supported engines instead of failing opaquely.
 */
export const REMOVED_TRANSCRIPTION_PROVIDERS = [
  "transcribe-cpp",
  "parakeet-mlx",
  "onnx-asr",
] as const;

export function isRemovedTranscriptionProvider(name: string): boolean {
  return (REMOVED_TRANSCRIPTION_PROVIDERS as readonly string[]).includes(name);
}

/** Injection seam: "is an HTTP transcription endpoint configured?" */
export interface ProviderResolveDeps {
  scribeConfiguredImpl?: () => boolean;
}

/**
 * The default engine when nothing is configured.
 *
 * `local` is the default on a fresh box with no configured HTTP endpoint. When
 * a `TRANSCRIPTION_URL`, legacy `SCRIBE_URL`, or `services.json` scribe row is
 * present, unset defers to `http` so existing boxes keep working unchanged.
 */
function defaultEngineName(
  env: NodeJS.ProcessEnv,
  deps: ProviderResolveDeps,
): TranscriptionEngineName {
  const httpConfigured =
    deps.scribeConfiguredImpl ?? (() => resolveTranscriptionUrl(env, undefined, { warn: undefined }) !== undefined);
  return httpConfigured() ? "http" : "local";
}

/** Values already warned about, per logger, so a bad `.env` line warns once. */
const warnedValues = new WeakMap<object, Set<string>>();

/**
 * Resolve the configured transcription engine (`"local"` | `"http"` | `"off"`).
 *
 * Precedence:
 *   1. `TRANSCRIPTION_ENGINE` (populated from `parachute.yaml` `transcription.engine` or env)
 *   2. Legacy `TRANSCRIPTION_PROVIDER` (`"whisper-cpp"` → `"local"`, `"scribe-http"` → `"http"`)
 *   3. Default (`"http"` if an HTTP URL / legacy scribe row is configured, else `"local"`).
 *
 * A removed or unrecognized value warns once (naming the supported engines)
 * and falls back rather than crashing boot.
 */
export function resolveTranscriptionEngine(
  env: NodeJS.ProcessEnv = process.env,
  logger: { warn?: (...args: unknown[]) => void } = console,
  deps: ProviderResolveDeps = {},
): TranscriptionEngineName {
  const fromEngine = env.TRANSCRIPTION_ENGINE?.trim();
  const fromLegacy = env.TRANSCRIPTION_PROVIDER?.trim();
  const raw = fromEngine || fromLegacy;
  const envKey = fromEngine ? "TRANSCRIPTION_ENGINE" : "TRANSCRIPTION_PROVIDER";

  if (!raw) return defaultEngineName(env, deps);
  const normalized = normalizeTranscriptionEngine(raw);
  if (normalized) return normalized;
  // A bad canonical value must not hide a good legacy one (it still warns below).
  const legacy = fromEngine && fromLegacy ? normalizeTranscriptionEngine(fromLegacy) : undefined;

  const fallback = legacy ?? defaultEngineName(env, deps);
  let seen = warnedValues.get(logger);
  if (!seen) warnedValues.set(logger, (seen = new Set()));
  if (seen.has(raw)) return fallback;
  seen.add(raw);
  if (isRemovedTranscriptionProvider(raw)) {
    logger.warn?.(
      `[transcribe] ${envKey}="${raw}" was removed — falling back to ${fallback}. ` +
        `Supported engines: ${TRANSCRIPTION_ENGINES.join(", ")}. ` +
        (fallback === "local" ? "Run `parachute-vault transcription install` to set it up, and remove " : "Remove ") +
        `${envKey}=${raw} from the vault .env.`,
    );
  } else {
    logger.warn?.(
      `[transcribe] unknown ${envKey}="${raw}" — falling back to ${fallback}. ` +
        `Supported engines: ${TRANSCRIPTION_ENGINES.join(", ")}.`,
    );
  }
  return fallback;
}

/** Back-compat alias for callers importing `resolveTranscriptionProviderName`. */
export const resolveTranscriptionProviderName = resolveTranscriptionEngine;

/**
 * Resolve the configured model id for the `local` (`whisper-cpp`) engine.
 * `TRANSCRIPTION_MODEL` selects it; unset ⇒ the catalog default.
 */
export function resolveTranscriptionModelId(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.TRANSCRIPTION_MODEL?.trim();
  return raw && raw.length > 0 ? raw : DEFAULT_MODEL_ID;
}

/**
 * The `model` the `http` engine sends: an explicitly configured
 * `TRANSCRIPTION_MODEL`, with no catalog default substituted, so the server
 * uses its own default unless the operator set one. A local whisper.cpp
 * catalog id (left behind by `transcription install` or the model picker
 * before a switch to http) is not a model any HTTP server knows; sending it
 * would turn every request into a terminal 4xx, so it is not sent. One id
 * overlaps a hosted one (`whisper-large-v3-turbo`, also Groq's); a box can't
 * tell a leftover from a choice, so for Groq set `whisper-large-v3`.
 */
export function resolveExplicitTranscriptionModel(
  env: NodeJS.ProcessEnv = process.env,
  logger: { warn?: (...args: unknown[]) => void } = console,
): string | undefined {
  const raw = env.TRANSCRIPTION_MODEL?.trim();
  if (!raw) return undefined;
  if (!findModel(raw)) return raw;
  if (!warnedWithheldModels.has(raw)) {
    warnedWithheldModels.add(raw);
    logger.warn?.(
      `[transcribe] TRANSCRIPTION_MODEL="${raw}" is a local whisper.cpp model; the http engine sends no model, so the ` +
        "server uses its default. Set a model your server knows (for Groq: whisper-large-v3) to send one.",
    );
  }
  return undefined;
}
const warnedWithheldModels = new Set<string>();

/**
 * Whether the `http` engine sends Parachute extension multipart fields
 * (`diarize`, `context`). Defaults to `true` on a box; set
 * `transcription.http_extensions: false` (`TRANSCRIPTION_HTTP_EXTENSIONS=false`)
 * for strict OpenAI-compatible third-party APIs.
 */
export function resolveTranscriptionHttpExtensions(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.TRANSCRIPTION_HTTP_EXTENSIONS?.trim().toLowerCase();
  if (raw === "false" || raw === "0" || raw === "no" || raw === "off") return false;
  return true;
}

/** Resolved optional transcript-cleanup endpoint settings (default OFF on a box). */
export interface ResolvedTranscriptionCleanupConfig {
  url: string;
  token?: string;
  model?: string;
}

/**
 * Resolve optional post-transcription cleanup settings (`transcription.cleanup.url` /
 * `TRANSCRIPTION_CLEANUP_URL`, optional `TRANSCRIPTION_CLEANUP_TOKEN` and
 * `transcription.cleanup.model` / `TRANSCRIPTION_CLEANUP_MODEL`).
 *
 * Returns `undefined` when no cleanup URL is configured (default OFF on a box) or it isn't an http(s) URL.
 */
export function resolveTranscriptionCleanupConfig(
  env: NodeJS.ProcessEnv = process.env,
): ResolvedTranscriptionCleanupConfig | undefined {
  const url = env.TRANSCRIPTION_CLEANUP_URL?.trim();
  if (!url) return undefined;
  // An http(s) URL, as parachute.yaml requires of `transcription.cleanup.url`; anything else leaves cleanup off.
  try {
    const u = new URL(url);
    if ((u.protocol !== "http:" && u.protocol !== "https:") || u.username || u.password) return undefined;
  } catch {
    return undefined;
  }
  const token = env.TRANSCRIPTION_CLEANUP_TOKEN?.trim() || undefined;
  const model = env.TRANSCRIPTION_CLEANUP_MODEL?.trim() || undefined;
  return {
    url,
    ...(token ? { token } : {}),
    ...(model ? { model } : {}),
  };
}
