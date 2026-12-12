/**
 * Transcription provider & model selection.
 *
 * Vault supports two transcription providers behind the `TranscriptionProvider`
 * seam:
 *
 *   - `whisper-cpp` — the local, no-Python provider using whisper.cpp's
 *     prebuilt `parakeet-cli` / `whisper-cli` binaries (DEFAULT on any box
 *     with no reachable scribe);
 *   - `scribe-http` — the legacy remote HTTP provider (kept for existing
 *     boxes with a configured `SCRIBE_URL` / `services.json` scribe entry).
 *
 * The active provider is chosen by the `TRANSCRIPTION_PROVIDER` env var
 * (persisted in `~/.parachute/vault/.env`), resolved here so the worker boot
 * (`start-vault.ts`) and the capability flag (`capability.ts`) agree on one
 * source of truth.
 */

import { DEFAULT_MODEL_ID } from "./models.ts";
import { resolveScribeUrl } from "../scribe-discovery.ts";

export const TRANSCRIPTION_PROVIDERS = [
  "whisper-cpp",
  "scribe-http",
] as const;
export type TranscriptionProviderName = (typeof TRANSCRIPTION_PROVIDERS)[number];

/**
 * Legacy provider names removed in T-701 Slice C2. Checked explicitly so
 * CLI flags, API writes, and old `.env` files surface a clear message naming
 * the supported providers instead of failing opaquely.
 */
export const REMOVED_TRANSCRIPTION_PROVIDERS = [
  "transcribe-cpp",
  "parakeet-mlx",
  "onnx-asr",
] as const;

export function isRemovedTranscriptionProvider(name: string): boolean {
  return (REMOVED_TRANSCRIPTION_PROVIDERS as readonly string[]).includes(name);
}

/** Injection seam: "is a scribe actually reachable from here?" */
export interface ProviderResolveDeps {
  scribeConfiguredImpl?: () => boolean;
}

/**
 * The default provider when nothing is configured.
 *
 * `whisper-cpp` is the default on a fresh box with no reachable scribe. When a
 * scribe is reachable (`SCRIBE_URL` or `services.json`), unset defers to
 * `scribe-http` so existing scribe boxes keep working without writing a pinned
 * value into `.env`.
 */
function defaultProviderName(
  env: NodeJS.ProcessEnv,
  deps: ProviderResolveDeps,
): TranscriptionProviderName {
  const scribeConfigured =
    deps.scribeConfiguredImpl ?? (() => resolveScribeUrl(env, undefined, { warn: undefined }) !== undefined);
  return scribeConfigured() ? "scribe-http" : "whisper-cpp";
}

/** Values already warned about, per logger, so a bad `.env` line warns once. */
const warnedValues = new WeakMap<object, Set<string>>();

/**
 * Resolve the configured provider name. `TRANSCRIPTION_PROVIDER` selects it;
 * unset (or blank) ⇒ {@link defaultProviderName}. A removed or unrecognized
 * value warns once (naming the supported providers) and falls back rather
 * than crashing boot.
 */
export function resolveTranscriptionProviderName(
  env: NodeJS.ProcessEnv = process.env,
  logger: { warn?: (...args: unknown[]) => void } = console,
  deps: ProviderResolveDeps = {},
): TranscriptionProviderName {
  const raw = env.TRANSCRIPTION_PROVIDER?.trim();
  if (!raw) return defaultProviderName(env, deps);
  if ((TRANSCRIPTION_PROVIDERS as readonly string[]).includes(raw)) {
    return raw as TranscriptionProviderName;
  }
  const fallback = defaultProviderName(env, deps);
  // Resolution runs on every status read and capability check; say it once per
  // value (per logger), not on every request.
  let seen = warnedValues.get(logger);
  if (!seen) warnedValues.set(logger, (seen = new Set()));
  if (seen.has(raw)) return fallback;
  seen.add(raw);
  if (isRemovedTranscriptionProvider(raw)) {
    logger.warn?.(
      `[transcribe] TRANSCRIPTION_PROVIDER="${raw}" was removed — falling back to ${fallback}. ` +
        `Supported providers: ${TRANSCRIPTION_PROVIDERS.join(", ")}. ` +
        (fallback === "whisper-cpp" ? "Run `parachute-vault transcription install` to set it up, and remove " : "Remove ") +
        `TRANSCRIPTION_PROVIDER=${raw} from the vault .env.`,
    );
  } else {
    logger.warn?.(
      `[transcribe] unknown TRANSCRIPTION_PROVIDER="${raw}" — falling back to ${fallback}. ` +
        `Supported providers: ${TRANSCRIPTION_PROVIDERS.join(", ")}.`,
    );
  }
  return fallback;
}

/**
 * Resolve the configured model id for the `whisper-cpp` provider.
 * `TRANSCRIPTION_MODEL` selects it; unset ⇒ the catalog default.
 *
 * Unlike the provider name, an unknown value is NOT silently coerced — the
 * caller reports it, because a typo'd model id should be visible rather than
 * quietly transcribing with something the operator didn't choose.
 */
export function resolveTranscriptionModelId(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.TRANSCRIPTION_MODEL?.trim();
  return raw && raw.length > 0 ? raw : DEFAULT_MODEL_ID;
}
