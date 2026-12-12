/**
 * Endpoint URL resolution for the `http` transcription engine.
 *
 * Resolution order (first hit wins):
 *
 *   1. `TRANSCRIPTION_URL` env var (canonical; populated from `parachute.yaml`
 *      `transcription.url` or explicit env override).
 *   2. `SCRIBE_URL` env var (legacy fallback for one release).
 *   3. Entry `name === "parachute-scribe"` in `~/.parachute/services.json`
 *      (`origin` if set, else `http://127.0.0.1:<port>` — kept for legacy
 *      boxes until migrated or uninstalled).
 *   4. `undefined` (no HTTP transcription server configured).
 *
 * Auth token resolution lives separately in `./scribe-env.ts`
 * (`TRANSCRIPTION_TOKEN`, falling back to legacy `SCRIBE_AUTH_TOKEN`).
 */

import { readManifest, ServicesManifestError } from "./services-manifest.ts";

/**
 * Resolve the HTTP transcription base URL (no trailing slash).
 * Returns `undefined` when no URL is configured and no legacy scribe row exists.
 */
export function resolveTranscriptionUrl(
  env: NodeJS.ProcessEnv = process.env,
  readManifestImpl: typeof readManifest = readManifest,
  logger: { warn?: (...args: unknown[]) => void } = console,
): string | undefined {
  const canonical = env.TRANSCRIPTION_URL?.trim();
  if (canonical) return canonical.replace(/\/$/, "");

  const legacy = env.SCRIBE_URL?.trim();
  if (legacy) return legacy.replace(/\/$/, "");

  let manifest;
  try {
    manifest = readManifestImpl();
  } catch (err) {
    if (err instanceof ServicesManifestError) {
      logger.warn?.(`[transcription-url] services.json unreadable: ${err.message}`);
    } else {
      logger.warn?.(`[transcription-url] services.json read failed: ${err}`);
    }
    return undefined;
  }
  const entry = manifest.services.find((s) => s.name === "parachute-scribe");
  if (!entry) return undefined;
  const origin = (entry as { origin?: string }).origin;
  if (typeof origin === "string" && origin.trim()) {
    return origin.trim().replace(/\/$/, "");
  }
  return `http://127.0.0.1:${entry.port}`;
}

/** Back-compat alias for callers importing `resolveScribeUrl`. */
export const resolveScribeUrl = resolveTranscriptionUrl;

const URL_CACHE_TTL_MS = 30_000;

let cachedManifestUrl: string | undefined | null = null;
let cachedAt = 0;

/**
 * Resolve the HTTP transcription URL, checking env overrides immediately and
 * caching only the `services.json` manifest lookup for 30 s.
 */
export function getCachedTranscriptionUrl(
  env: NodeJS.ProcessEnv = process.env,
  readManifestImpl: typeof readManifest = readManifest,
  logger: { warn?: (...args: unknown[]) => void } = console,
  now: () => number = Date.now,
): string | undefined {
  const canonical = env.TRANSCRIPTION_URL?.trim();
  if (canonical) return canonical.replace(/\/$/, "");
  const legacy = env.SCRIBE_URL?.trim();
  if (legacy) return legacy.replace(/\/$/, "");

  const t = now();
  if (cachedManifestUrl === null || t - cachedAt >= URL_CACHE_TTL_MS) {
    cachedManifestUrl = resolveTranscriptionUrl(env, readManifestImpl, logger);
    cachedAt = t;
  }
  return cachedManifestUrl;
}

/** Back-compat alias for callers importing `getCachedScribeUrl`. */
export const getCachedScribeUrl = getCachedTranscriptionUrl;

export function clearTranscriptionUrlCache(): void {
  cachedManifestUrl = null;
  cachedAt = 0;
}

/** Back-compat alias for callers importing `clearScribeUrlCache`. */
export const clearScribeUrlCache = clearTranscriptionUrlCache;
