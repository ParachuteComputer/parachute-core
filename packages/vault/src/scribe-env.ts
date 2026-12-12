/**
 * Auth-token env plumbing for the `http` transcription engine.
 *
 * Canonical secret key: `TRANSCRIPTION_TOKEN` (stored in `.env`, never in
 * `parachute.yaml`). Legacy fallback `SCRIBE_AUTH_TOKEN` is still accepted for
 * one release with a once-per-logger deprecation warning. The older
 * `SCRIBE_TOKEN` alias has been removed (T-701 Slice C3 / B5).
 *
 * The vault no longer mints a bearer at boot: an http server's token is the
 * operator's (or the provider's API key), set in `.env`.
 *
 * Kept pure and dependency-free so boot-time resolution is directly unit-testable.
 */

const warnedLegacyTokenLoggers = new WeakSet<object>();

/**
 * Resolve the bearer token for the `http` transcription engine.
 *
 * Precedence:
 *   1. `TRANSCRIPTION_TOKEN` (canonical `.env` secret)
 *   2. `SCRIBE_AUTH_TOKEN` (legacy fallback for one release; warns once per logger)
 *   3. `undefined` (no `Authorization` header — valid for unauthenticated local servers)
 *
 * `SCRIBE_TOKEN` is no longer read (dropped in T-701 Slice C3 / B5).
 */
export function resolveTranscriptionToken(
  env: NodeJS.ProcessEnv = process.env,
  logger: { warn?: (...args: unknown[]) => void } = console,
): string | undefined {
  const canonical = env.TRANSCRIPTION_TOKEN?.trim();
  if (canonical) return canonical;
  const legacy = env.SCRIBE_AUTH_TOKEN?.trim();
  if (legacy) {
    if (!warnedLegacyTokenLoggers.has(logger)) {
      warnedLegacyTokenLoggers.add(logger);
      logger.warn?.(
        "[transcribe] SCRIBE_AUTH_TOKEN is deprecated; rename to TRANSCRIPTION_TOKEN. " +
          "The legacy name will stop being read in a future release.",
      );
    }
    return legacy;
  }
  return undefined;
}

/** Back-compat export name for callers importing `resolveScribeAuthToken`. */
export const resolveScribeAuthToken = resolveTranscriptionToken;
