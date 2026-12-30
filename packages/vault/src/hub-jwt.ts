/**
 * Hub-issued JWT validation. Vault as resource server: trusts tokens that the
 * hub signs against keys we fetch from the hub's `/.well-known/jwks.json`.
 *
 * The trust kernel — JWKS fetch + verify, issuer pin, audience strict-check,
 * RFC 7519 string-or-array `aud` handling — lives in the shared
 * `@openparachute/scope-guard` library so vault, scribe, and paraclaw can't
 * silently drift on the worst place to drift. This file is the vault-side
 * adapter: hub-origin resolution (env-var precedence + loopback fallback),
 * a process-wide guard instance, and re-exports preserving the public
 * surface every existing call site already imports.
 *
 * Vault#169 / hub-as-issuer Phase B2; vault#TBD / scope-guard adoption.
 */
import { createRemoteJWKSet, customFetch, type JSONWebKeySet } from "jose";
import {
  createScopeGuard,
  defaultRevocationFetcher,
  HubJwtError,
  type HubJwtClaims,
  type JwksGetter,
  looksLikeJwt,
  type RevocationFetcher,
  type ScopeGuard,
  type ValidateHubJwtOptions,
} from "@openparachute/scope-guard";
import { resolveHubPort } from "./config.ts";

/**
 * In-process JWKS reader shape (T-1003): returns the hub's current JSON Web Key Set directly from hub.db
 * without making a loopback HTTP request to `/.well-known/jwks.json`.
 */
export type JwksFetcher = () => JSONWebKeySet | Promise<JSONWebKeySet>;

/**
 * The hub's values, when a host passes them in rather than through the environment: `parachute-core serve` runs the
 * vault inside the hub's own process, where the environment is the hub's (v0.8 PLAN §2.2 item 2). Each value set here
 * wins over its environment variable (`hubOrigin` over PARACHUTE_HUB_ORIGIN, `hubOrigins` over PARACHUTE_HUB_ORIGINS,
 * `jwksOrigin` over PARACHUTE_HUB_JWKS_ORIGIN); an unset one falls back to it, as before.
 */
export interface HubValues {
  hubOrigin?: string;
  /** Comma-separated, as PARACHUTE_HUB_ORIGINS. */
  hubOrigins?: string;
  jwksOrigin?: string;
  /**
   * In-process revocation-list reader (T-1003): when `parachute serve` runs the hub and vault in one process, reads
   * revocations directly from hub.db with zero loopback HTTP (avoids single-threaded self-deadlock under heavy write
   * stalls). Unset → standalone HTTP fetch (`defaultRevocationFetcher(getJwksOrigin())`).
   */
  revocationFetcher?: RevocationFetcher;
  /**
   * In-process JWKS reader (T-1003): when `parachute serve` runs the hub and vault in one process, reads the hub's
   * public keys directly from hub.db with zero loopback HTTP. Unset → standalone HTTP fetch via `jwksOrigin`. When
   * set it wins over `jwksOrigin` (a vault/.env PARACHUTE_HUB_JWKS_ORIGIN included): the vault inside `parachute serve`
   * verifies only the tokens of the hub it runs with.
   */
  jwksFetcher?: JwksFetcher;
  /**
   * Schema 34 (T-643 §6.2): door switch telling the vault that its hub issues the `shell` claim and shell/trust
   * built-in records must now require it. Defaults to false (fallback: any write key, as before) until enabled via
   * `setHubValues({ requireShellClaim: true })` or `PARACHUTE_REQUIRE_SHELL_CLAIM=1`.
   */
  requireShellClaim?: boolean;
}
let passedIn: HubValues = {};
let inProcessJwks: { getter: JwksGetter; reset: () => void } | null = null;
let guard: ScopeGuard = buildGuard();

function createInProcessJwksGetter(fetcher: JwksFetcher): { getter: JwksGetter; reset: () => void } {
  const makeInner = (): JwksGetter =>
    createRemoteJWKSet(new URL("http://in-process.invalid/.well-known/jwks.json"), {
      cacheMaxAge: 5 * 60 * 1000,
      cooldownDuration: 30 * 1000,
      [customFetch]: async () => {
        try {
          const jwks = await fetcher();
          return Response.json(jwks);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return Response.json({ error: `in-process jwks failed: ${msg}` }, { status: 503 });
        }
      },
    });

  let inner = makeInner();
  const getter = ((protectedHeader, token) => inner(protectedHeader, token)) as JwksGetter;
  Object.defineProperties(getter, {
    coolingDown: { get: () => inner.coolingDown, enumerable: true },
    fresh: { get: () => inner.fresh, enumerable: true },
    reloading: { get: () => inner.reloading, enumerable: true },
    reload: { value: () => inner.reload(), enumerable: true },
    jwks: { value: () => inner.jwks(), enumerable: true },
  });
  return {
    getter,
    reset: () => {
      inner = makeInner();
    },
  };
}

export function setHubValues(values: HubValues): void {
  const prevJwksFetcher = passedIn.jwksFetcher;
  const prevRevocationFetcher = passedIn.revocationFetcher;
  passedIn = { ...values };
  if (passedIn.jwksFetcher !== prevJwksFetcher) {
    inProcessJwks = passedIn.jwksFetcher ? createInProcessJwksGetter(passedIn.jwksFetcher) : null;
    guard = buildGuard(inProcessJwks?.getter);
  } else if (passedIn.revocationFetcher !== prevRevocationFetcher) {
    guard.resetRevocationCache();
  }
}

/** Whether this vault door requires the hub's `shell: true` claim on shell/trust built-in writes (§6.2). */
export function isShellClaimRequired(): boolean {
  if (typeof passedIn.requireShellClaim === "boolean") return passedIn.requireShellClaim;
  const env = process.env.PARACHUTE_REQUIRE_SHELL_CLAIM?.trim().toLowerCase();
  return env === "1" || env === "true";
}

/**
 * Resolve the hub origin used to validate the token's `iss` claim. Strips a
 * trailing slash so we get a single canonical form.
 *
 * Order: `PARACHUTE_HUB_ORIGIN` env var → loopback on `resolveHubPort()`
 * (`PARACHUTE_HUB_PORT` → `~/.parachute/parachute.yaml` `server.port` → 1939).
 * We deliberately don't read `~/.parachute/services.json` — the hub is the
 * dispatcher, not a registered service in that file. If a deployment exposes
 * the hub on a non-default origin, the env var is the contract.
 *
 * `parachute expose` pins `PARACHUTE_HUB_ORIGIN` to the PUBLIC FQDN so the
 * `iss` we validate against matches what the hub stamps on the tokens it
 * mints — keep using this origin for iss-validation. The JWKS *fetch* origin
 * is resolved separately by `getJwksOrigin()`; see vault#464.
 */
export function getHubOrigin(): string {
  if (passedIn.hubOrigin) return passedIn.hubOrigin.replace(/\/$/, "");
  const env = process.env.PARACHUTE_HUB_ORIGIN?.replace(/\/$/, "");
  if (env && env.length > 0) return env;
  return `http://127.0.0.1:${resolveHubPort()}`;
}

/**
 * Resolve the origin used to FETCH the hub's JWKS — kept distinct from
 * `getHubOrigin()` (the iss-validation origin) per vault#464.
 *
 * Vault is co-located with its hub (the hub supervises vault on the same box,
 * the common deploy). After `parachute expose --cloudflare`, `getHubOrigin()`
 * is the public Cloudflare FQDN. If we fetched JWKS from that public origin we
 * would hairpin out through the tunnel and back to the same box — a round-trip
 * that times out (hard fail under Docker NAT-loopback, slow/flaky on a real
 * VPS) and 401s the first MCP connect after expose. So we always read keys
 * from the LOCAL hub on loopback instead.
 *
 * Order: `PARACHUTE_HUB_JWKS_ORIGIN` override → loopback on `resolveHubPort()`
 * (`PARACHUTE_HUB_PORT` → `~/.parachute/parachute.yaml` `server.port` → 1939).
 * The override exists for the rare non-co-located case — a vault running on a
 * DIFFERENT box than its hub sets `PARACHUTE_HUB_JWKS_ORIGIN` to the hub's
 * reachable internal address. Trailing-slash-stripped, matching `getHubOrigin()`.
 */
export function getJwksOrigin(): string {
  if (passedIn.jwksOrigin) return passedIn.jwksOrigin.replace(/\/$/, "");
  const env = process.env.PARACHUTE_HUB_JWKS_ORIGIN?.replace(/\/$/, "");
  if (env && env.length > 0) return env;
  return `http://127.0.0.1:${resolveHubPort()}`;
}

/**
 * Parse the hub's comma-separated legitimate-origin SET from
 * `PARACHUTE_HUB_ORIGINS` into a clean string array. Mirrors the hub's own
 * `parseHubOrigins` semantics: split on `,`, trim each, strip a trailing
 * slash, drop empties, dedupe. We write the ~6-line helper locally rather than
 * import from a private hub path.
 *
 * The multi-origin iss-set (onboarding-streamline 2026-06-25, hub#692): one box
 * reachable on several URLs at once (loopback + `<ip>.sslip.io` + a custom
 * domain) mints tokens whose `iss` is whichever origin the request arrived on.
 * The signing KEY is stable and origin-independent, so a token minted under
 * URL-A must validate when this resource is reached via URL-B on the SAME box.
 * The hub publishes its legitimate-origin set here (out-of-band, never from an
 * unvalidated request Host); scope-guard layers it on top of the signature
 * verify, never as a substitute for it.
 *
 * BACK-COMPAT INVARIANT: when `PARACHUTE_HUB_ORIGINS` is UNSET this returns
 * `[]`. scope-guard's `resolveAcceptedIssuers` sees an empty set and collapses
 * to the single canonical `getHubOrigin()` — byte-identical to today. A vault
 * that never receives the new env var behaves exactly as before.
 */
export function parseHubOrigins(raw: string | undefined): string[] {
  if (!raw) return [];
  const seen = new Set<string>();
  for (const part of raw.split(",")) {
    const origin = part.trim().replace(/\/$/, "");
    if (origin.length > 0) seen.add(origin);
  }
  return Array.from(seen);
}

// Process-wide guard. The resolver form lets tests flip
// `PARACHUTE_HUB_ORIGIN` / `PARACHUTE_HUB_JWKS_ORIGIN` between cases — the lib
// re-resolves on every `validateHubJwt` and `resetJwksCache` call so the
// env-var change picks up without a server restart. JWKS cache (5min/30s
// defaults) lives inside the guard, shared across requests.
//
// The iss/jwks split (vault#464): `hubOrigin` validates the token's `iss`
// (public FQDN post-expose, via PARACHUTE_HUB_ORIGIN); `jwksOrigin` fetches
// the keys from the local hub (loopback by default, via
// PARACHUTE_HUB_JWKS_ORIGIN). Co-located vault never egresses to read its own
// hub's keys, so no tunnel hairpin.
function buildGuard(jwksGetter?: JwksGetter): ScopeGuard {
  return createScopeGuard({
    hubOrigin: () => getHubOrigin(),
    jwksOrigin: () => getJwksOrigin(),
    // Multi-origin iss-set (hub#692): accept the hub's full legitimate-origin set
    // (published via PARACHUTE_HUB_ORIGINS), not just the single PARACHUTE_HUB_ORIGIN.
    // Re-evaluated per call so an operator widening the box's origins is picked up
    // without a vault restart. When the env var is unset → `[]` → scope-guard
    // collapses to the single canonical hubOrigin (byte-identical to before).
    allowedIssuers: () => parseHubOrigins(passedIn.hubOrigins ?? process.env.PARACHUTE_HUB_ORIGINS),
    ...(jwksGetter ? { jwksGetter } : {}),
    // The revocation list comes from the in-process hub when wired (T-1003), otherwise from the same local hub as
    // the keys over HTTP (v0.8 PLAN §2.3, fix 1). scope-guard 0.5.0 fetches it from the issuer origin, which in
    // embedded mode is whatever PARACHUTE_HUB_ORIGIN the host chose and need not be where the hub listens; the
    // list's cache stays keyed per issuer. 0.5.1 does the same by default (`revocationOrigin ?? jwksOrigin`).
    revocationFetcher: (origin) => passedIn.revocationFetcher ? passedIn.revocationFetcher(origin) : defaultRevocationFetcher(getJwksOrigin()),
  });
}

/**
 * Verify a presented JWT against the hub's JWKS. Throws `HubJwtError` on any
 * failure (bad signature, wrong issuer, expired, missing kid, JWKS
 * unreachable, audience mismatch). On success returns the surfaced claims
 * plus the parsed scope list.
 *
 * Trust model:
 *   - `iss` MUST equal the configured hub origin. Without this, anyone could
 *     mint a token against any RSA key and pass verification.
 *   - `aud` is strict-checked against `opts.expectedAudience` when provided
 *     — the resource-server backstop for per-vault binding.
 *
 * Scope-shape policy (e.g. "hub-issued tokens may not carry broad
 * `vault:<verb>` scopes") is enforced one layer up in `authenticateHubJwt`,
 * not here — this function stays focused on JWT-level concerns.
 *
 * The returned `HubJwtClaims` carries the native `permissions` claim
 * (scope-guard ≥0.4.0-rc.2 parses + surfaces it; `undefined` when absent or
 * not a JSON object). Tag-scope enforcement reads `permissions.scoped_tags`
 * in `authenticateHubJwt` — see auth-unification arc C0.
 *
 * jti policy: scope-guard's `createScopeGuard` defaults `allowMissingJti:
 * false` (per hub#218 / scope-guard #322), so a hub JWT lacking a `jti`
 * claim is rejected here. Vault doesn't opt out — every hub mint stamps a
 * jti, and revocation can't be enforced on tokens we can't index.
 */
export async function validateHubJwt(
  token: string,
  opts: ValidateHubJwtOptions = {},
): Promise<HubJwtClaims> {
  return guard.validateHubJwt(token, opts);
}

/**
 * Reset the cached JWKS getter. Tests use this to switch origins between
 * cases; production callers shouldn't need it (origin is process-stable).
 */
export function resetJwksCache(): void {
  guard.resetJwksCache();
  inProcessJwks?.reset();
}

/**
 * Reset the cached revocation list. Tests use this to start from a clean
 * fail-closed state between cases; production callers shouldn't need it
 * (the cache refreshes itself on TTL expiry).
 */
export function resetRevocationCache(): void {
  guard.resetRevocationCache();
}

export { HubJwtError, looksLikeJwt };
export type { HubJwtClaims, RevocationFetcher, ValidateHubJwtOptions };
