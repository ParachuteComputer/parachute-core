/**
 * Native OAuth handlers for the hub. Each handler is a pure function over
 * `(db, req)` returning a `Response` — no global state, no side channels —
 * so the test harness can drive the full OAuth dance without standing up
 * `Bun.serve` or going near the network.
 *
 * Endpoints implemented:
 *   - GET  /.well-known/oauth-authorization-server  (RFC 8414 metadata)
 *   - GET  /oauth/authorize                          (login → consent → code)
 *   - POST /oauth/authorize                          (form posts: login + consent)
 *   - POST /oauth/authorize/approve                  (operator-driven inline DCR approval, #208)
 *   - POST /oauth/token                              (grant_type=authorization_code | refresh_token)
 *   - POST /oauth/register                           (RFC 7591 DCR)
 *   - POST /oauth/revoke                             (RFC 7009 token revocation)
 *
 * `client_credentials` is intentionally unimplemented — it's not in the
 * launch surface (no machine-to-machine clients yet); the token endpoint
 * stubs it with `unsupported_grant_type`.
 *
 * HTML for login + consent + error views lives in `oauth-ui.ts` so the
 * handlers stay focused on protocol logic and the templates stay focused
 * on presentation.
 */
import { createHash, createHmac, randomBytes } from "node:crypto";
import { isSameOriginPath } from "./same-origin-path.ts";
import type { Database } from "bun:sqlite";
import {
  ACCOUNT_VAULTS_UNNARROWED,
  accountVaultsScope,
  isRequestableAccountScope,
} from "@openparachute/door-contract";
import { AdminAuthError, adminAuthErrorResponse, requireScope } from "./admin-auth.ts";
import { recordLoginUnlock } from "./admin-lock.ts";
import { renderTotpChallenge } from "./admin-login-ui.ts";
import type { ProvisionVaultResult } from "./admin-vaults.ts";
import {
  AuthCodeExpiredError,
  AuthCodeNotFoundError,
  AuthCodePkceMismatchError,
  AuthCodeRedirectMismatchError,
  AuthCodeUsedError,
  authCodeGeneration,
  codeStillOut,
  issueAuthCode,
  redeemAuthCode,
} from "./auth-codes.ts";
import {
  type ClientStatus,
  type OAuthClient,
  type RegisteredClient,
  approveClient,
  clientNameProblem,
  expandRedirectUrisForHubOrigins,
  getClient,
  isValidRedirectUri,
  parachuteAppHome,
  registerClient,
  requireRegisteredRedirectUri,
  verifyClientSecret,
} from "./clients.ts";
import { CSRF_FIELD_NAME, ensureCsrfToken, verifyCsrfToken } from "./csrf.ts";
import {
  findGrant,
  inReachOfAsk,
  isCoveredByGrant,
  isCoveredByGrantForClientName,
  isFirstPartyBrowserClient,
  recordGrant,
  releaseGrantScopes,
} from "./grants.ts";
import {
  GrantChangedError,
  type PerVaultLevel,
  bumpGrantGeneration,
  isAccountDoorChoiceScope,
  isAccountVaultsConnectionScope,
  parsePerVaultScope,
} from "./grant-generation.ts";
import { consumeFirstClientAutoApproveWindow } from "./hub-settings.ts";
import { VAULT_VERBS, inferAudience } from "./jwt-audience.ts";
import {
  ACCESS_TOKEN_TTL_SECONDS,
  MemberAdminError,
  REFRESH_GRACE_MS,
  RefreshTokenInsertError,
  type RefreshTokenRow,
  VaultNameReservedError,
  findRefreshToken,
  findTokenRowByJti,
  linkRotation,
  liveFamilyRefreshRows,
  refreshRowGeneration,
  revokeFamily,
  revokeTokenByJti,
  signAccessToken,
  signRefreshToken,
  KeyNameTakenError,
} from "./jwt-sign.ts";
import {
  type AppGrant,
  askedPaths,
  askedTypes,
  endAppGrants,
  fileAppGrant,
  grantEnd,
  grantOfRow,
  lastHeldTo,
  MAX_TYPES,
  narrowApp,
  narrowedUntil,
  pathsAskProblem,
  storedPermissions,
  takeAbandoned,
  typedLevels,
  typedScopesProblem,
  typesAskProblem,
  typesListProblem,
  vaultOf,
  vaultTypes,
} from "./oauth-narrowed.ts";
import {
  type AuthorizeFormParams,
  type CardError,
  VAULT_PICK_ACCOUNT,
  VAULT_PICK_NEW,
  type VaultPicker,
  canonicalConsentScope,
  renderApprovePending,
  renderConsent,
  renderError,
  renderLogin,
  renderUnknownClient,
} from "./oauth-ui.ts";
import { isSameOriginRequest } from "./origin-check.ts";
import { buildPendingLoginCookie, createPendingLogin } from "./pending-login.ts";
import {
  authIpCeilingRateLimiter,
  clientIpFromRequest,
  compositeKey,
  loginRateLimiter,
} from "./rate-limit.ts";
import { isHttpsRequest } from "./request-protocol.ts";
import {
  isAccountMcpResource,
  isRootMcpResource,
  narrowResourceVaultScopes,
  narrowRootMcpScopes,
  resolveRefreshResource,
  resolveResourceVault,
  resolveRootMcpTokenAudience,
  resourceLogShape,
} from "./resource-binding.ts";
import {
  ACCOUNT_SELF_ADMIN_SCOPE,
  ACCOUNT_SELF_READ_SCOPE,
  ACCOUNT_SELF_WRITE_SCOPE,
  forcesExplicitConsent,
  isNonRequestableScope,
  isRequestableScope,
} from "./scope-explanations.ts";
import { findUnknownScopes, loadDeclaredScopes } from "./scope-registry.ts";
import { shortNameForManifest } from "./service-spec.ts";
import {
  type ServicesManifest,
  // Hot-path OAuth flows use the lenient reader so a single malformed
  // services.json row (e.g. from a buggy module install) doesn't crash
  // the entire OAuth dispatch. See hub#406.
  readManifestLenient as readServicesManifest,
} from "./services-manifest.ts";
import {
  SESSION_TTL_MS,
  buildSessionCookie,
  createSession,
  findActiveSession,
  findSession,
  parseSessionCookie,
} from "./sessions.ts";
import { isTotpEnrolled } from "./two-factor-store.ts";
import {
  getUserById,
  getUserByUsername,
  isHubAdmin,
  vaultVerbsForUserVault,
  verifyPassword,
} from "./users.ts";
import { validateVaultName } from "./vault-name.ts";
import { listVaultNames } from "./vault-names.ts";
import { grantPermissions, within } from "./vault-grants.ts";
import { recordVaultMadeFor, vaultsMadeFor, vaultsReached } from "./vault-owners.ts";
import { isVaultEntry, shortName, vaultInstanceNameFor } from "./well-known.ts";
import { familyKeyName, keyClaim, nextKeyName } from "./keys.ts";

/** Verbs whose unnamed `vault:<verb>` form needs picker disambiguation. */
function unnamedVaultVerbs(scopes: string[]): string[] {
  const verbs: string[] = [];
  for (const s of scopes) {
    const parts = s.split(":");
    const verb = parts[1];
    if (parts.length === 2 && parts[0] === "vault" && verb && VAULT_VERBS.has(verb)) {
      verbs.push(verb);
    }
  }
  return verbs;
}

/** Rewrite each unnamed `vault:<verb>` to `vault:<picked>:<verb>`. */
function narrowVaultScopes(scopes: string[], pickedVault: string): string[] {
  return scopes.map((s) => {
    const parts = s.split(":");
    const verb = parts[1];
    if (parts.length === 2 && parts[0] === "vault" && verb && VAULT_VERBS.has(verb)) {
      return `vault:${pickedVault}:${verb}`;
    }
    return s;
  });
}

function isUnnamedVaultScope(scope: string): boolean {
  const parts = scope.split(":");
  const verb = parts[1];
  return parts.length === 2 && parts[0] === "vault" && !!verb && VAULT_VERBS.has(verb);
}

/**
 * XOR rewrite: unnamed `vault:<verb>` becomes the account-MCP connection
 * grant. Named vault scopes stay put here; the `:account:` picker path
 * drops them after this rewrite so they cannot combine-refuse. Same-
 * audience `account:self:{read,write,admin}` extras ride through.
 */
function replaceUnnamedVaultScopesWithAccountVaults(scopes: readonly string[]): string[] {
  const rest = scopes.filter((s) => !isUnnamedVaultScope(s));
  return [...new Set([...rest, ACCOUNT_VAULTS_UNNARROWED])];
}

/**
 * A prior `account:vaults` / `account:self:vaults` grant covers a later
 * unnamed `vault:<verb>` request at root `/mcp`. Without this, skip-consent
 * refuses unnamed verbs forever (they never match the stored bound form)
 * and the picker re-prompts on every catalog-copy reconnect.
 *
 * Does NOT change `isCoveredByGrant` — that helper stays exact-match (plus
 * the account-vaults equivalent pair) so trust-by-client_name cannot record
 * unnamed verbs onto a fresh client_id.
 */
function accountGrantCoversUnnamedAtRoot(
  db: Database,
  userId: string,
  clientId: string,
  requestedScopes: readonly string[],
): boolean {
  if (unnamedVaultVerbs([...requestedScopes]).length === 0) return false;
  const grant = findGrant(db, userId, clientId);
  if (!grant) return false;
  const granted = new Set(grant.scopes);
  if (!granted.has(ACCOUNT_VAULTS_UNNARROWED) && !granted.has(accountVaultsScope("self"))) {
    return false;
  }
  for (const s of requestedScopes) {
    if (isUnnamedVaultScope(s)) continue;
    if (s === ACCOUNT_VAULTS_UNNARROWED || s === accountVaultsScope("self")) continue;
    if (!granted.has(s)) return false;
  }
  return true;
}

/**
 * Derive the `vault_scope` claim value for a given hub user. Multi-user
 * Phase 2 PR 2 (design 2026-05-20-multi-user-phase-1.md §Phase 2 —
 * many-to-many membership via the `user_vaults` table).
 *
 *   - `userId` resolves to no row → `[]`. Defensive: the caller already
 *     validated the user existed (auth-code redemption / refresh row's
 *     user_id), but a delete-between-mint-and-now race shouldn't 500.
 *     Empty is the safe sentinel — the scope-bearing `scope` claim is
 *     still the gate.
 *   - Hub admin → `[]`. Admin posture is unrestricted by design (see
 *     `isHubAdmin`; ANY account with `hub_role = 'admin'`, not just the
 *     first — hub#881). The consent picker is the source of truth and
 *     the scope-guard reads an empty `vault_scope` claim as "no
 *     narrowing" — first admin can request scope against any vault.
 *   - Non-admin user → the list of vault names from `user_vaults`. The
 *     scope-guard at vault/notes/scribe enforces that the user can
 *     only request scope against vaults in their list (Phase 1 pinned
 *     to a single vault; Phase 2 lifts that to N). A non-admin with
 *     zero assignments returns `[]` — distinct semantics from the
 *     admin's `[]` because the consent picker plus the picked-must-
 *     match-assignment defense in `handleConsentSubmit` enforces that
 *     non-admin tokens carry a non-empty `vault_scope`.
 *
 * Always returns an array (never undefined) so the JWT carries the claim
 * unconditionally — readers don't have to distinguish "absent" from "empty."
 */
export function vaultScopeForUser(db: Database, userId: string): string[] {
  if (isHubAdmin(db, userId)) return [];
  const user = getUserById(db, userId);
  if (!user) return [];
  return [...user.assignedVaults];
}

export interface OAuthDeps {
  /** Hub origin used for `iss`, `authorization_endpoint`, etc. */
  issuer: string;
  /** Override the clock for deterministic tests. */
  now?: () => Date;
  /**
   * Resolve the declared-scope set the issuer is willing to sign. Production
   * walks `services.json` + each module's `.parachute/module.json`
   * `scopes.defines` and unions with `FIRST_PARTY_SCOPES`. Tests inject a
   * pinned set so the gate is deterministic without a fixture services.json.
   * See cli#71 + `oauth-scopes.md`.
   */
  loadDeclaredScopes?: () => ReadonlySet<string>;
  /**
   * Resolve the installed-services manifest used to populate the `services`
   * catalog in /oauth/token responses (cli#81). Production reads
   * `~/.parachute/services.json`; tests inject a fixture.
   */
  loadServicesManifest?: () => ServicesManifest;
  /**
   * Set of origins (`scheme://host:port`) the hub considers itself bound to.
   * Drives the same-origin defense on cookie-based POST endpoints: a request
   * whose Origin/Referer matches any bound origin is accepted; everything
   * else is rejected as cross-origin. Production wires this from
   * `buildHubBoundOrigins` with the hub's port + expose-state hostname so
   * loopback + tailnet + funnel access all work without restarting hub
   * after `parachute expose`. Tests inject deterministic sets. When absent,
   * the gate falls back to `[issuer]` — pre-#245 behavior — so callers that
   * don't yet thread this through stay correct on a single-origin hub.
   */
  hubBoundOrigins?: () => readonly string[];
  /**
   * Every issuer this hub knows of, beyond the bound set: the stored `hub_origin`, the configured issuer, the
   * expose origin, the vault `.env`'s `PARACHUTE_HUB_ORIGIN(S)`, an embedded home's earlier issuers. Only the
   * refresh path reads it, to recognise a `resource` a client saved under an earlier setup (10-29).
   * Absent → the bound set alone.
   */
  knownIssuers?: () => readonly string[];
  /** The hub's own vault proxy: files and ends the grant of an app held to types (oauth-narrowed.ts). */
  forward?: (req: Request) => Promise<Response | undefined>;
  /** How long an Allow waits for a vault's answer (oauth-narrowed.ts); set by tests. */
  vaultAnswersMs?: number;
  /** How long an Allow waits for a vault to be made (`VAULT_MADE_MS`); set by tests. */
  vaultMadeMs?: number;
  /** Make a vault owned by this person, for "a new vault" on the consent page. Absent: the page doesn't offer it. */
  createVault?: (name: string, ownerUserId: string) => Promise<ProvisionVaultResult>;
}

export interface ServicesCatalogEntry {
  url: string;
  version: string;
}

export type ServicesCatalog = Record<string, ServicesCatalogEntry>;

/**
 * Build the `services` map embedded in /oauth/token responses. Each entry maps
 * a short service name (`vault`, `scribe`, `notes`, …) to its absolute URL +
 * version, so OAuth clients don't have to re-probe `/.well-known/parachute.json`
 * to know where vault lives.
 *
 * URL source: `entry.paths[*]` from services.json verbatim — never hardcode
 * `/vault/default`. Users who installed with `parachute install vault
 * --vault-name work` have `paths: ["/vault/work"]` in their manifest, and the
 * catalog URL must follow that. The custom-vault-name regression test in
 * oauth-handlers.test.ts pins this for single-vault.
 *
 * Filtering: only services for which the token has at least one scope are
 * included. A scope `vault:read` admits the `vault` service; a token with only
 * `scribe:transcribe` gets a catalog with no vault entry. The check is on the
 * audience prefix (`<aud>:<verb>`) — same shape `inferAudience` uses.
 *
 * Multi-vault (closes #247): emits per-vault keys `vault:<name>` alongside
 * the collapsed `vault` key. A scope `vault:boulder:write` admits only
 * boulder → emits `vault:boulder` (and the legacy `vault` key, pointing at
 * boulder so it resolves consistently). A broad scope `vault:read` admits
 * every vault on the hub → emits `vault:<name>` for each vault path plus
 * the legacy `vault` key (pointing at `entry.paths[0]` of the first vault,
 * unchanged from Phase 1). Notes' OAuthCallback (notes#115 ships the
 * picker; per-vault consumer change is the post-#247 Notes-side PR) reads
 * `services["vault:<name>"]` so it stops collapsing multi-vault grants
 * onto a single VaultRecord URL.
 *
 * Pre-popover clients still see `services.vault` and behave unchanged —
 * that key never goes away. Per-vault keys are additive.
 */
export function buildServicesCatalog(
  manifest: ServicesManifest,
  issuer: string,
  scopes: readonly string[],
): ServicesCatalog {
  // Two scope-derived sets:
  //   - audiences: bare service prefix (`vault`, `scribe`) → admits the
  //     collapsed key + every per-vault key.
  //   - namedVaults: per-vault narrowed scopes (`vault:<name>:<verb>`) →
  //     admits only `vault:<name>` and the collapsed `vault`.
  //
  // A token with both `vault:read` and `vault:boulder:write` should land in
  // the "any vault" bucket — the bare scope is permissive, the named one
  // is informational. Detect this via the bare-prefix presence; the named
  // scope's per-vault narrowing still works for clients that prefer it.
  const audiences = new Set<string>();
  const namedVaults = new Set<string>();
  for (const s of scopes) {
    const parts = s.split(":");
    if (
      parts.length === 3 &&
      parts[0] === "vault" &&
      parts[1] &&
      parts[2] &&
      VAULT_VERBS.has(parts[2])
    ) {
      namedVaults.add(parts[1]);
      audiences.add("vault");
      continue;
    }
    const colon = s.indexOf(":");
    if (colon > 0) audiences.add(s.slice(0, colon));
  }
  const broadVaultScope =
    audiences.has("vault") &&
    scopes.some((s) => {
      const parts = s.split(":");
      return (
        parts.length === 2 &&
        parts[0] === "vault" &&
        parts[1] !== undefined &&
        VAULT_VERBS.has(parts[1])
      );
    });

  // Count total admitted vault paths across the manifest. Per-vault keys
  // are only worth emitting when there are >1 admitted vaults to
  // disambiguate (or when the token's own scopes are per-vault narrowed —
  // a per-vault scope is an explicit consumer signal that the per-vault
  // key matters even on a single-vault hub). The check is on admitted
  // paths, not raw vault rows: a broad token on a multi-path vault row
  // sees N paths; a per-vault token sees only its own.
  let admittedVaultPathCount = 0;
  if (audiences.has("vault")) {
    for (const entry of manifest.services) {
      if (!isVaultEntry(entry)) continue;
      // #478: an empty-paths vault row is "installed but no servable instance"
      // — skip it so it never counts toward (or, below, fabricates) a phantom
      // vault. Mirrors the continue in well-known.ts / admin-vaults.ts.
      if (entry.paths.length === 0) continue;
      for (const path of entry.paths) {
        const instance = vaultInstanceNameFor(entry.name, path);
        if (broadVaultScope || namedVaults.has(instance)) admittedVaultPathCount++;
      }
    }
  }
  const emitPerVaultKeys = admittedVaultPathCount > 1 || namedVaults.size > 0;

  const base = issuer.replace(/\/$/, "");
  const catalog: ServicesCatalog = {};
  for (const entry of manifest.services) {
    if (isVaultEntry(entry)) {
      if (!audiences.has("vault")) continue;
      // #478: an empty-paths vault row is "installed but no servable instance"
      // — skip it so the catalog never offers a phantom `vault` / `vault:default`
      // entry pointing at root before any vault exists. Mirrors well-known.ts /
      // admin-vaults.ts / vault-names.ts.
      if (entry.paths.length === 0) continue;
      // Walk every path the row exposes. Real multi-vault on the hub is a
      // single `parachute-vault` row with N paths (one per vault instance);
      // legacy per-vault rows (`parachute-vault-<name>`) are handled by the
      // same loop because each contributes one path.
      for (const path of entry.paths) {
        const instance = vaultInstanceNameFor(entry.name, path);
        const admit = broadVaultScope || namedVaults.has(instance);
        if (!admit) continue;
        if (emitPerVaultKeys) {
          const perVaultKey = `vault:${instance}`;
          if (!catalog[perVaultKey]) {
            catalog[perVaultKey] = { url: `${base}${path}`, version: entry.version };
          }
        }
        // Collapsed `vault` key stays for backwards compat. First admitted
        // vault wins (deterministic — `entry.paths[0]` for a broad scope,
        // or the only admitted instance for a per-vault scope).
        if (!catalog.vault) {
          catalog.vault = { url: `${base}${path}`, version: entry.version };
        }
      }
      continue;
    }
    const key = shortName(entry.name);
    if (!audiences.has(key)) continue;
    if (catalog[key]) continue;
    const path = entry.paths[0] ?? "/";
    catalog[key] = { url: `${base}${path}`, version: entry.version };
  }
  return catalog;
}

// --- helpers ---------------------------------------------------------------

function jsonResponse(body: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...extra },
  });
}

function htmlResponse(body: string, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(body, {
    status,
    headers: { "content-type": "text/html; charset=utf-8", ...extra },
  });
}

function redirectResponse(location: string, extra: Record<string, string> = {}): Response {
  return new Response(null, { status: 302, headers: { location, ...extra } });
}

function htmlError(title: string, message: string, status: number): Response {
  return htmlResponse(renderError({ title, message, status }), status);
}

function oauthErrorRedirect(
  redirectUri: string,
  error: string,
  description: string,
  state: string | null,
): Response {
  const u = new URL(redirectUri);
  u.searchParams.set("error", error);
  u.searchParams.set("error_description", description);
  if (state) u.searchParams.set("state", state);
  return redirectResponse(u.toString());
}

// --- /.well-known/oauth-protected-resource ---------------------------------

/**
 * RFC 9728 (April 2025) — OAuth 2.0 Protected Resource Metadata. The
 * resource-server-side companion to `authorizationServerMetadata`. MCP
 * clients (since the 2025-06-18 spec draft) probe this endpoint to
 * discover which authorization server signs tokens for the resource,
 * which scopes the resource accepts, and how tokens are presented.
 *
 * Hub-as-resource posture: hub itself is the protected resource. The
 * authorization server is also hub (the issuer). The advertised scopes
 * mirror `authorizationServerMetadata.scopes_supported` — same set, same
 * filtering (operator-only scopes hidden per RFC 8414 §2 framing).
 *
 * Per-vault metadata could also live at
 * `/vault/<name>/.well-known/oauth-protected-resource` to scope the
 * advertised resource indicator and scope subset to one vault. Deferred
 * until an MCP client actually probes that path — today the spec
 * accepts the hub-level form for the resource indicator.
 *
 * Closes hub#393.
 */

/**
 * Optional first-party modules whose scopes `FIRST_PARTY_SCOPES` carries
 * statically (it's `Object.keys(SCOPE_EXPLANATIONS)`), paired with the module
 * SHORT name that means "installed." Vault + hub are core and always
 * advertised; these are the modules a hub may not have.
 *
 * Keyed on the SHORT name (resolved from each services.json row via
 * `shortNameForManifest`) rather than the raw manifest name so a row written
 * under a legacy manifest name still counts as installed — e.g. an un-upgraded
 */
const OPTIONAL_MODULE_SCOPES: ReadonlyArray<readonly [prefix: string, short: string]> = [
  ["scribe:", "scribe"],
  ["surface:", "surface"],
];

/**
 * The scope set to advertise in `scopes_supported` (RFC 8414 + RFC 9728): the
 * requestable declared scopes, minus any OPTIONAL module's scopes when that
 * module isn't installed.
 *
 * Why: `FIRST_PARTY_SCOPES` is static, so a vault-only hub still advertised
 * `scribe:*` + `agent:send`. Discovery clients list the advertised catalog
 * verbatim — claude.ai's connector UI showed a friend connecting ONE vault a
 * request for Scribe + Agent access the hub can't even honor. So advertise an
 * optional module's scopes only when its service is present in services.json.
 * (Trims the ADVERTISEMENT only; issuance/validation still use the full
 * `loadDeclaredScopes` set, and the per-vault PRM stays vault-narrowed.)
 */
function advertisedScopes(declared: ReadonlySet<string>, manifest: ServicesManifest): string[] {
  const installedShorts = new Set(
    manifest.services.map((s) => shortNameForManifest(s.name) ?? s.name),
  );
  return (
    Array.from(declared)
      .filter(isRequestableScope)
      // REQUESTABLE is not the same as ADVERTISED, and conflating them was a
      // mistake. Advertising a scope tells every discovery client "ask for this"
      // — and clients routinely request the whole advertised catalog. With
      // `account:self:*` in the list, a plain note-taking integration asked for
      // PERMANENT DELETE over every vault, so the scariest grant on the box
      // became the default ask. Observed live: a consent screen listing six
      // scopes topped by account-wide admin, for a client that only wanted to
      // read and write notes.
      //
      // Account scopes stay fully requestable — a client that genuinely manages
      // vaults asks for them explicitly and the consent screen renders them at
      // risk tier "high". They just aren't in the menu that teaches clients what
      // to ask for. Discovery advertises the ordinary surface; account-wide
      // authority is opt-in by intent, not by catalog-copying.
      .filter((scope) => !scope.toLowerCase().startsWith("account:"))
      // Vault admin, the same way (T-476 claudereal): claude.ai requested `vault:admin` because it was listed, so every
      // Claude connection asked for the vault's schema, settings, triggers, backup and key minting. It stays
      // requestable: an app that needs it asks by name, and the consent page offers it unticked under "Grant
      // additional access", so the person who wants Claude to manage tags ticks it there. Parachute Cloud never
      // listed it; now both doors say the same.
      .filter((scope) => !isAnyVaultAdminScope(scope))
      .filter((scope) => {
        for (const [prefix, short] of OPTIONAL_MODULE_SCOPES) {
          if (scope.startsWith(prefix) && !installedShorts.has(short)) return false;
        }
        return true;
      })
  );
}

/** `vault:admin` or `vault:<name>:admin`, any casing (scope-explanations.ts `isVaultAdminScope` matches the named form only). */
function isAnyVaultAdminScope(scope: string): boolean {
  const parts = scope.toLowerCase().split(":");
  return parts[0] === "vault" && parts[parts.length - 1] === "admin" && (parts.length === 2 || parts.length === 3);
}

/**
 * RFC 9728 PRM for the ROOT `/mcp` resource, authored HERE rather than
 * forwarded from the vault daemon (hub#789).
 *
 * Root `/mcp` is a HUB resource — hub owns the endpoint, the issuer, and the
 * scope registry. Until now hub proxied this document straight from the vault
 * daemon, which meant the metadata describing a hub resource was written by a
 * service that doesn't know hub's scope set. Two consequences, both observed
 * live:
 *
 *   - **`vault:admin` was missing.** (T-476 took it out again on purpose: see
 *     `advertisedScopes`. Admin stays reachable over MCP through the consent
 *     page's unticked "additional access" box, not through the catalog.)
 *     Vault's root PRM hard-codes
 *     `[read, write]` on the reasoning that "admin is an operator concern, not
 *     something the consent picker offers". That reasoning predates the
 *     2026-05-29 single-consent change, which made per-vault
 *     `vault:<name>:admin` genuinely requestable through public consent
 *     (capped to the consenting user's own authority at the mint
 *     choke-point). So the issuer would happily grant admin — the
 *     advertisement was the only thing withholding it, and a spec-following
 *     client reads the advertisement and requests exactly what it lists.
 *     Admin is what MCP clients need to manage tag schemas, so the gap made a
 *     core workflow unreachable over MCP.
 *
 *   - **Hub-level scopes now have an explicit door boundary.** The root PRM
 *     starts from hub's authoritative requestable/module-installed catalog,
 *     then filters to vault scopes. `account:vaults` is requestable at this
 *     door (`narrowRootMcpScopes` keeps it) but is NOT advertised here: a
 *     spec-following client copies the whole catalog, and combining
 *     `account:vaults` with vault scopes is refused. Advertise it on
 *     `/account/mcp`'s PRM; request it explicitly at root `/mcp`.
 *     `scribe:*` / `agent:send` / `hub:admin` stay dropped.
 *
 * Both documents start from `advertisedScopes`. The root document then applies
 * `narrowRootMcpScopes`, which still drops `account:vaults` out of this
 * advertisement because `advertisedScopes` already stripped `account:*`.
 */
export function rootMcpProtectedResourceMetadata(deps: OAuthDeps): Response {
  const iss = deps.issuer;
  const declared = (deps.loadDeclaredScopes ?? loadDeclaredScopes)();
  return jsonResponse({
    // The resource is the root MCP endpoint, not the origin — that's what
    // distinguishes this document from the bare PRM, and what the client
    // matches against the endpoint it got the 401 from.
    resource: `${iss}/mcp`,
    authorization_servers: [iss],
    scopes_supported: narrowRootMcpScopes(
      advertisedScopes(declared, (deps.loadServicesManifest ?? readServicesManifest)()),
    ),
    bearer_methods_supported: ["header"],
    resource_documentation: "https://parachute.computer",
  });
}

export function protectedResourceMetadata(deps: OAuthDeps): Response {
  const iss = deps.issuer;
  const declared = (deps.loadDeclaredScopes ?? loadDeclaredScopes)();
  return jsonResponse({
    resource: iss,
    authorization_servers: [iss],
    scopes_supported: advertisedScopes(
      declared,
      (deps.loadServicesManifest ?? readServicesManifest)(),
    ),
    bearer_methods_supported: ["header"],
    resource_documentation: "https://parachute.computer",
    // Intentional omission: `resource_signing_alg_values_supported` +
    // `signed_metadata`. Hub serves the resource metadata document
    // unsigned today — MCP clients that probe for a signed metadata
    // JWT will fall back to verifying the resource via the
    // authorization-server's JWKS-signed access tokens. When the signed
    // metadata path lands here (likely once a downstream MCP client
    // requires it for offline verification), add the alg list + the
    // `signed_metadata` JWT alongside.
  });
}

// --- /.well-known/oauth-authorization-server -------------------------------

export function authorizationServerMetadata(deps: OAuthDeps): Response {
  const iss = deps.issuer;
  // Advertise the full declared-scope set — FIRST_PARTY ∪ each registered
  // module's `scopes.defines` — so standards-following clients discover
  // third-party scopes (e.g. parachute-agent's `agent:*`) the same way they discover
  // first-party ones. The token-issuance path already consults
  // `loadDeclaredScopes` (see #90); metadata had to follow or the issuer's
  // public advertisement would be a strict subset of what it'll actually
  // sign. Closes #91.
  const declared = (deps.loadDeclaredScopes ?? loadDeclaredScopes)();
  return jsonResponse({
    issuer: iss,
    authorization_endpoint: `${iss}/oauth/authorize`,
    token_endpoint: `${iss}/oauth/token`,
    registration_endpoint: `${iss}/oauth/register`,
    revocation_endpoint: `${iss}/oauth/revoke`,
    jwks_uri: `${iss}/.well-known/jwks.json`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none", "client_secret_post"],
    // Operator-only scopes (NON_REQUESTABLE_SCOPES) are intentionally absent
    // — RFC 8414 §2 frames `scopes_supported` as "the OAuth 2.0 [...] scope
    // values that this authorization server supports" for clients to request.
    // Advertising what we always reject would mislead clients.
    scopes_supported: advertisedScopes(
      declared,
      (deps.loadServicesManifest ?? readServicesManifest)(),
    ),
  });
}

/** Find any requested scopes that the public flow refuses to mint. */
function findNonRequestableScopes(scopes: readonly string[]): string[] {
  return scopes.filter(isNonRequestableScope);
}

/**
 * `account:<id>:vaults:…` past the connection scope: a vault, or a vault and a level (T-446). Only the consent screen
 * narrows the account door to vaults and levels; an app that asks for one itself would choose the level for the
 * person. So the public flow drops it from the request and from `extra_scope` before anything reads them (drop, not
 * refuse: the same answer the cap always gave a non-owner's pre-narrowed ask). Any casing.
 */
function isNarrowedAccountVaultsScope(scope: string): boolean {
  const parts = scope.toLowerCase().split(":");
  return parts[0] === "account" && parts[2] === "vaults" && parts.length > 3;
}

function withoutNarrowedAccountVaults(scope: string): string {
  return scope
    .split(" ")
    .filter((s) => s.length > 0 && !isNarrowedAccountVaultsScope(s))
    .join(" ");
}

/** Every `vault:<name>:<verb>` name actually present in `scopes` (verb ∈ VAULT_VERBS). */
function namedVaultScopeNames(scopes: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (const s of scopes) {
    const parts = s.split(":");
    if (
      parts.length === 3 &&
      parts[0] === "vault" &&
      parts[1] &&
      parts[2] &&
      VAULT_VERBS.has(parts[2])
    ) {
      out.add(parts[1]);
    }
  }
  return out;
}

/** The one vault named by the granted scopes, or nothing when absent/ambiguous. */
function singleVaultName(scopes: readonly string[]): string | undefined {
  const names = [...namedVaultScopeNames(scopes)];
  return names.length === 1 ? names[0] : undefined;
}

function invalidTargetResponse(resource: string): Response {
  return jsonResponse(
    {
      error: "invalid_target",
      error_description: `resource "${resource}" does not match the resource this token was granted for`,
    },
    400,
  );
}

/**
 * RFC 8707 §2.2 resource validation + audience resolution at /oauth/token.
 * `requestResource` is optional; absent → return `fallbackAudience`
 * UNCHANGED (today's `inferAudience` behavior, byte-for-byte — no client
 * that never sends `resource` observes any difference).
 *
 * When present, it must resolve (via `resolveResourceVault` /
 * `isRootMcpResource`, the SAME shape-recognition the authorize side uses)
 * to a resource this token can actually serve:
 *   - names a specific vault → that vault's name must be among
 *     `grantedVaultNames`; audience becomes `vault.<name>` EXPLICITLY
 *     (this is the "override inferAudience" the design calls for: a grant
 *     can legally carry more than one named vault scope — a client can ask
 *     for e.g. `vault:read` bound to one resource while also naming another
 *     vault's scope explicitly — and inferAudience's first-scope-wins scan
 *     can't tell which one the CALLER wants THIS token bound to; an explicit
 *     `resource` disambiguates).
 *   - names the vault-agnostic root door → vault-named grants stay on
 *     `fallbackAudience` (`vault.<name>`); an account-vaults-only grant
 *     (no named vault, `inferAudience` → `"account"`) mints `aud=account`.
 *     Empty/foreign grants still reject.
 *   - resolves to neither (off-origin, malformed, non-MCP path, or a vault
 *     name not in `grantedVaultNames`) → reject.
 */
function resolveTokenResourceAudience(
  requestResource: string | null,
  grantedVaultNames: ReadonlySet<string>,
  boundOrigins: readonly string[],
  fallbackAudience: string,
): { audience: string } | { errorResponse: Response } {
  if (!requestResource) return { audience: fallbackAudience };
  const boundVault = resolveResourceVault(requestResource, boundOrigins);
  if (boundVault) {
    if (!grantedVaultNames.has(boundVault)) {
      return { errorResponse: invalidTargetResponse(requestResource) };
    }
    return { audience: `vault.${boundVault}` };
  }
  if (isRootMcpResource(requestResource, boundOrigins)) {
    const audience = resolveRootMcpTokenAudience(grantedVaultNames, fallbackAudience);
    if (audience === null) return { errorResponse: invalidTargetResponse(requestResource) };
    return { audience };
  }
  // The account door by its own URL: only an account-audience grant (no named vault scope) may bind to it.
  if (isAccountMcpResource(requestResource, boundOrigins) && fallbackAudience === "account") {
    return { audience: "account" };
  }
  return { errorResponse: invalidTargetResponse(requestResource) };
}

/**
 * Audience for a refresh, given the `resource` the client sent. A refresh never fails because of `resource`
 * (10-29: two connectors authorized months earlier replayed a `resource` v0.8 refused, so they were
 * never renewed and signed out). 0.7.x never read `resource` on refresh; v0.8 checked it like a code exchange.
 *
 *   - names a vault in the grant, on any origin `resolveRefreshResource` counts as the hub's → `vault.<name>`
 *     (as the code exchange does: an explicit resource picks among the grant's vaults);
 *   - names the root MCP door → the root-door audience, as the code exchange gives it;
 *   - anything else (another host, no /mcp, a vault outside the grant, malformed, a root door the grant can't
 *     serve) → the resource is ignored: the grant's own audience (`inferAudience(row.scopes)`, 0.7.x), with a
 *     reason the caller logs.
 *
 * Ignoring can't widen access: the audience is either a vault the grant's scopes name or the grant's own, and the
 * minted token carries the row's scopes unchanged.
 */
function resolveRefreshAudience(
  requestResource: string | null,
  grantedVaultNames: ReadonlySet<string>,
  knownOrigins: readonly string[],
  grantAudience: string,
): { audience: string; ignored?: string } {
  if (!requestResource) return { audience: grantAudience };
  const target = resolveRefreshResource(requestResource, knownOrigins);
  if (!target) return { audience: grantAudience, ignored: "not this hub's MCP resource" };
  if ("vault" in target) {
    if (!grantedVaultNames.has(target.vault)) return { audience: grantAudience, ignored: "names a vault outside the grant" };
    return { audience: `vault.${target.vault}` };
  }
  const root = resolveRootMcpTokenAudience(grantedVaultNames, grantAudience);
  if (root === null) return { audience: grantAudience, ignored: "root MCP door, grant names no vault" };
  return { audience: root };
}

/** A client_id as a log may show it: the first 6 characters, or `?` for anything but [A-Za-z0-9_-]. */
function clientIdLogPrefix(clientId: string): string {
  const head = clientId.slice(0, 6);
  return head && /^[A-Za-z0-9_-]+$/.test(head) ? head : "?";
}

/** The origins whose hosts a token log line may name: the bound set and every earlier issuer. A source that throws names none. */
function tokenLogOrigins(deps: OAuthDeps): readonly string[] {
  try {
    return [...resolveBoundOrigins(deps), ...(deps.knownIssuers?.() ?? [])];
  } catch {
    return [];
  }
}

/** /oauth/token's answer to a body that isn't application/x-www-form-urlencoded (or multipart). */
const TOKEN_BODY_NOT_FORM = "body must be application/x-www-form-urlencoded";

/** The token endpoint's fixed error descriptions; any other (they can carry scopes, names or URLs) isn't logged. */
const LOGGABLE_TOKEN_ERRORS = new Set([
  TOKEN_BODY_NOT_FORM,
  "body must be JSON",
  "client_id mismatch",
  "client is registered but has not been approved by the hub operator (#74)",
  "code already redeemed",
  "code expired",
  "code not found",
  "code_verifier mismatch",
  "missing required parameter",
  "redirect_uri mismatch",
  "refresh_token expired",
  "refresh_token has no associated user",
  "refresh_token not found",
  "refresh_token revoked",
  "refresh_token rotation conflict",
  "unknown client_id",
]);

/** An error_description a log may carry: one of the fixed phrases above, else nothing. */
function safeErrorDescription(d: unknown): string | null {
  return typeof d === "string" && LOGGABLE_TOKEN_ERRORS.has(d) ? d : null;
}

/**
 * One line per non-2xx answer from /oauth/token: grant_type, status, error code, the error description when it is
 * a fixed phrase, the client_id's first 6 characters, and the `resource` shape (`resourceLogShape`). Never a token,
 * code, verifier or secret. v0.8 answered refused refreshes silently, which hid the failure (10-29).
 */
async function logRefusedToken(
  form: Pick<Awaited<ReturnType<Request["formData"]>>, "get">,
  res: Response,
  knownOrigins: readonly string[],
): Promise<void> {
  let error = "?";
  let description: string | null = null;
  try {
    const body = (await res.clone().json()) as { error?: unknown; error_description?: unknown };
    if (typeof body.error === "string" && /^[a-z_]{1,40}$/.test(body.error)) error = body.error;
    description = safeErrorDescription(body.error_description);
  } catch {
    // Not JSON: the status says enough.
  }
  const grantType = String(form.get("grant_type") ?? "");
  console.warn(
    `[oauth] /oauth/token refused: grant_type=${grantType === "authorization_code" || grantType === "refresh_token" ? grantType : "<other>"} status=${res.status} error=${error}${description ? ` (${description})` : ""} client=${clientIdLogPrefix(String(form.get("client_id") ?? ""))} resource=${resourceLogShape(form.get("resource") as string | null, knownOrigins)}`,
  );
}

// --- /oauth/authorize ------------------------------------------------------

function parseAuthorizeFormParams(url: URL): AuthorizeFormParams | { error: string } {
  const required = (k: string) => {
    const v = url.searchParams.get(k);
    return v && v.length > 0 ? v : null;
  };
  const clientId = required("client_id");
  const redirectUri = required("redirect_uri");
  const responseType = required("response_type");
  const scope = url.searchParams.get("scope") ?? "";
  const codeChallenge = required("code_challenge");
  const codeChallengeMethod = required("code_challenge_method");
  if (!clientId) return { error: "missing client_id" };
  if (!redirectUri) return { error: "missing redirect_uri" };
  if (!responseType) return { error: "missing response_type" };
  if (!codeChallenge) return { error: "missing code_challenge" };
  if (!codeChallengeMethod) return { error: "missing code_challenge_method" };
  return {
    clientId,
    redirectUri,
    responseType,
    scope,
    codeChallenge,
    codeChallengeMethod,
    state: url.searchParams.get("state"),
    // RFC 8707 resource indicator (optional). When present and resolvable to
    // a per-vault MCP resource, drives the narrow-consent + named-scope path.
    resource: url.searchParams.get("resource"),
    types: oneParam(url.searchParams.getAll("types")),
    paths: oneParam(url.searchParams.getAll("paths")),
    onlyTypes: url.searchParams.get("only_types") === "1",
  };
}

/** The `types` or `paths` ask as sent. Sent twice, it is not one ask: the empty list, which is refused. */
const oneParam = (all: readonly unknown[]): string | null => (all.length === 0 ? null : all.length === 1 ? String(all[0]) : "");

/**
 * "App not yet approved" page (#74) for /oauth/authorize. When the request
 * carries a valid operator session AND a same-origin Origin/Referer, render
 * the inline approve form (#208) so one click flips the client to `approved`
 * and the OAuth flow re-enters at consent. Otherwise render the unauth CTAs
 * (Sign-in primary + shareable deep link secondary; the CLI fallback was
 * retired in rc.19).
 *
 * The session-bound approve gate mirrors the same-origin DCR auto-approve
 * gate on `/oauth/register` (#199, #200): valid session cookie + matching
 * Origin/Referer = trusted operator action. Cross-origin or session-less
 * GETs see the unauth CTA; the button never renders for them, so the POST
 * handler can't be tricked into approving via a hand-crafted form either
 * (CSRF token won't match).
 *
 * BOTH branches plumb the original `/oauth/authorize?...` URL into the
 * rendered page so the OAuth flow can resume after the operator's action:
 *
 *   - Authed branch: form's `return_to` is the authorize URL; the approve
 *     POST handler 302s there after flipping status (open-redirect defense
 *     in the POST handler validates `return_to` is hub-relative).
 *   - Unauth branch: CTA's `next` is the authorize URL; `/login` 302s there
 *     after sign-in (`safeNext` in admin-handlers.ts gates the target to
 *     hub-relative paths). The operator lands back on this same page,
 *     now authenticated → enters the authed branch above → one-click
 *     approve resumes the OAuth flow.
 *
 * Pre-fix the unauth CTA pointed at `/admin/approve-client/<id>` (the SPA
 * approve page) — which approves the client but discards the in-flight
 * authorize URL, so the calling app (e.g. Claude MCP via Claude.ai) is
 * never told and the user loops on retry. Caught when Aaron hit it on the
 * Render deploy via Claude.ai's MCP connector.
 */
function pendingClientResponse(
  db: Database,
  req: Request,
  client: OAuthClient,
  authorizeUrl: URL,
  deps: OAuthDeps,
): Response {
  const requestedScopes = (authorizeUrl.searchParams.get("scope") ?? "")
    .split(" ")
    .filter((s) => s.length > 0);
  // Vault hint (closes #244): Notes' VaultPopover (notes#115) sets this on
  // the authorize URL when kicking OAuth for a specific vault. Empty-string
  // values normalize to undefined so the approve UI omits the row rather
  // than rendering a blank vault label.
  const vaultParam = authorizeUrl.searchParams.get("vault");
  const requestedVault = vaultParam && vaultParam.length > 0 ? vaultParam : undefined;
  const session = findActiveSession(db, req, deps.now ?? (() => new Date()));
  const sameOrigin = isSameOriginRequest(req, resolveBoundOrigins(deps));

  // Trust-by-client_name auto-approve (closes hub#409). When the requesting
  // user has previously approved a client with the SAME client_name AND the
  // current request's scopes are covered by that prior grant, auto-promote
  // this pending client to approved + carry on as if status had been
  // approved from the start.
  //
  // Motivation: CLI MCP clients (Claude Code et al.) re-DCR each session,
  // each landing a fresh client_id. Strict (user, client_id) approval forces
  // the operator to click Approve every single time even though they
  // already approved the same client by name on every prior session. Aaron
  // 2026-05-26: "once we've approved something like claude once it should
  // not need admin approval every other time."
  //
  // Constraints (security guardrails kept):
  //   1. Requires an active operator session — anonymous DCR can't ride
  //      another operator's prior trust.
  //   2. Requires same-origin — defends against an attacker registering a
  //      malicious "claude-code" client on a different hub and tricking
  //      the operator into authorizing it.
  //   3. Requires a non-empty client_name — DCR allows omitting it, in
  //      which case the prior-grant lookup has nothing to match against.
  //   3b. Requires every redirect of this client to have a home (origin, or
  //      loopback) that a client the user granted under that name had
  //      (audit L3-04, `findGrantByClientName`). The same-
  //      origin check above passes for any plain link (no Origin or Referer
  //      falls back to Host), so without this a stranger's "Claude" pointing
  //      at their own host got a code silently.
  //   4. Requires scope coverage — a strict superset (the new request asks
  //      for scopes the prior grant didn't cover) falls through to the
  //      approve-pending screen so the operator explicitly approves the
  //      addition.
  //   5. Low-risk scopes only — any scope with elevated/high blast-radius risk
  //      requires explicit per-session consent, even when its verb is merely
  //      `write` (for example, account:self:write). Unknown scopes also fail
  //      closed through `forcesExplicitConsent` until they have a known risk
  //      classification.
  if (
    session &&
    sameOrigin &&
    client.clientName &&
    !authorizeUrl.searchParams.has("types") &&
    requestedScopes.length > 0 &&
    !requestedScopes.some(forcesExplicitConsent) &&
    isCoveredByGrantForClientName(
      db,
      session.userId,
      client.clientName,
      client.redirectUris,
      requestedScopes,
      isAnyVaultAdminScope,
    )
  ) {
    console.log(
      `[oauth] auto-approved pending client by prior client_name trust client_id=${client.clientId} client_name=${JSON.stringify(client.clientName)} user_id=${session.userId} scopes=${requestedScopes.join(" ")} (hub#409)`,
    );
    approveClient(db, client.clientId);
    // Re-record the grant for this fresh client_id so the standard
    // (user, client_id) consent-skip path also fires on the IMMEDIATE
    // continuation below — without this, the very next /oauth/authorize
    // dispatch would re-enter the "is grant covered?" check against the
    // new client_id, find nothing (we matched by name, not id), and
    // render the consent screen anyway.
    recordGrant(db, session.userId, client.clientId, requestedScopes, deps.now?.() ?? new Date());
    // Fall through to the standard approved-client flow: re-fetch the
    // refreshed row + let handleAuthorizeGet continue past the
    // status-check + into the consent-skip / same-hub auto-trust path.
    const refreshed = getClient(db, client.clientId);
    if (refreshed && refreshed.status === "approved") {
      return handleAuthorizeGet(db, req, deps);
    }
    // If for some reason the refresh failed, fall through to render the
    // approve-pending page (defensive — should never happen given the
    // approveClient call just above).
  }
  const csrf = ensureCsrfToken(req);
  const extra: Record<string, string> = csrf.setCookie ? { "set-cookie": csrf.setCookie } : {};
  // Hub-relative URL of the original `/oauth/authorize?...` request. Used in
  // BOTH branches so the post-approve path (authed: form's `return_to`) and
  // the post-login path (unauthed: CTA's `next`) round-trip the operator
  // back to the same OAuth flow. Without `loginNextUrl` on the unauth
  // branch, the operator post-login would land on the SPA approve page
  // with no knowledge of the in-flight authorize URL — the SPA approves
  // the client but the OAuth flow never completes, the calling app (e.g.
  // Claude MCP) is never told, and the user loops on retry. Fix lands the
  // unauth flow on the same authorize URL, post-login the operator hits
  // the authed branch's inline approve form, and the flow resumes.
  const returnTo = `${authorizeUrl.pathname}${authorizeUrl.search}`;
  if (session && sameOrigin) {
    // Plumb redirect_uri + state for the Deny path (hub#390): an operator
    // who clicks Deny gets routed back to the client's redirect_uri with
    // an RFC 6749 §4.1.2.1 error response. redirect_uri is required by
    // the spec on /oauth/authorize so it's reliably present; state is
    // optional per the spec, so undefined-passes-through.
    //
    // We round-trip both values through hidden form inputs rather than
    // re-parsing them from `return_to` in the handler. Reason: keeps the
    // handler stateless about authorize-URL shape — it just reads the
    // form. State is also not stored server-side (it never was; OAuth
    // state lives in the query string by design).
    const requestRedirectUri = authorizeUrl.searchParams.get("redirect_uri") ?? "";
    const requestState = authorizeUrl.searchParams.get("state") ?? undefined;
    return htmlResponse(
      renderApprovePending({
        clientName: client.clientName ?? client.clientId,
        clientId: client.clientId,
        redirectUris: client.redirectUris,
        requestedScopes,
        ...(requestedVault !== undefined && { requestedVault }),
        hubOrigin: deps.issuer,
        approveForm: {
          csrfToken: csrf.token,
          returnTo,
          redirectUri: requestRedirectUri,
          ...(requestState !== undefined && { state: requestState }),
        },
        loginNextUrl: returnTo,
      }),
      403,
      extra,
    );
  }
  return htmlResponse(
    renderApprovePending({
      clientName: client.clientName ?? client.clientId,
      clientId: client.clientId,
      redirectUris: client.redirectUris,
      requestedScopes,
      ...(requestedVault !== undefined && { requestedVault }),
      hubOrigin: deps.issuer,
      loginNextUrl: returnTo,
    }),
    403,
    extra,
  );
}

/**
 * JSON response for pending clients hitting /oauth/token. Carries two
 * actionability hints alongside the OAuth error so consumers (Notes, future
 * cross-origin SPAs) can surface an inline approval path instead of dead-
 * ending on a CLI message:
 *
 *   - `approve_url` — hub-served SPA route the operator can open in a
 *     browser to approve the client in one click. Same-origin to the hub.
 *   - `cli_alternative` — the `parachute auth approve-client <id>` shell
 *     command, retained for terminal-first operators or scripted flows.
 *
 * Spec note: the OAuth error class stays `invalid_client` per RFC 6749 §5.2
 * — "this client cannot use this endpoint right now" is the semantic match.
 * `access_denied` is reserved for /authorize "user said no" flows; using it
 * here would conflate two distinct error families and break clients doing
 * strict spec-shaped handling. The extra fields are spec-permitted
 * extensions ("other parameters").
 */
/**
 * Render the "Unknown application" page surfaced by /oauth/authorize when
 * `getClient(db, clientId)` returns null. Promotes the recovery affordance
 * (a "Reset connection" button that clears `lens:dcr:*` localStorage on the
 * hub's own origin) when the request's redirect_uri points at one of the
 * hub's bound origins — that's the Notes-mounted-at-hub-origin case where
 * we can safely run inline JS against the SPA's storage.
 *
 * Root-cause shape (rc.11 fresh-machine connect bug): an operator who wipes
 * `~/.parachute/hub.db` between testing iterations strands their browser's
 * cached client_id, and the SPA has no signal to clear it without
 * operator action. The hub-side fix is to give the operator one click on
 * the error page. See `renderUnknownClient` in oauth-ui.ts for the full
 * design + the localStorage key the snippet clears.
 *
 * Cross-origin SPA redirect_uris fall back to the static error variant —
 * we can't reach a third-party SPA's storage from this page. Malformed
 * redirect_uris likewise fall back (we never trust an unparsed URL).
 */
function unknownClientResponse(
  clientId: string,
  redirectUri: string | null,
  deps: OAuthDeps,
  madeVault?: string,
): Response {
  const selfOriginRedirectPath = resolveSelfOriginRedirectPath(redirectUri, deps);
  return htmlResponse(
    renderUnknownClient({
      clientId,
      ...(madeVault ? { madeVault } : {}),
      selfOriginRedirectPath,
    }),
    400,
  );
}

/**
 * Parse a redirect_uri and return its pathname iff its origin is one the
 * hub serves itself (any entry in `hubBoundOrigins`). Returns null when
 * the URL is missing, malformed, or points at a non-hub origin — the
 * caller falls back to a static error in those cases. The pathname is
 * what the "Reset connection" button navigates to after clearing the
 * SPA's cached client_id; e.g. for `http://localhost:1939/notes/oauth/callback`
 * we return `/notes/oauth/callback`. The SPA then routes that internally
 * (Notes' /oauth/callback handler harmlessly errors on missing code +
 * state, and the user gets dropped onto the connect screen for a fresh
 * DCR — that's the recovery path).
 *
 * Pathname-only (not the full URL) is deliberate: same-origin navigation
 * is trivially safe, and we don't want to surface a redirect that
 * leaves the hub's origin even when the redirect_uri claims it. If a
 * future SPA needs different recovery semantics, this is the seam.
 */
function resolveSelfOriginRedirectPath(redirectUri: string | null, deps: OAuthDeps): string | null {
  if (!redirectUri) return null;
  let parsed: URL;
  try {
    parsed = new URL(redirectUri);
  } catch {
    return null;
  }
  const bound = resolveBoundOrigins(deps);
  if (!bound.includes(parsed.origin)) return null;
  return parsed.pathname || "/";
}

function pendingClientJson(clientId: string, issuer: string): Response {
  const base = issuer.replace(/\/$/, "");
  return jsonResponse(
    {
      error: "invalid_client",
      error_description: "client is registered but has not been approved by the hub operator (#74)",
      approve_url: `${base}/admin/approve-client/${encodeURIComponent(clientId)}`,
      cli_alternative: `parachute auth approve-client ${clientId}`,
    },
    401,
  );
}

/**
 * GET /oauth/authorize — entrypoint. Validates client + redirect_uri, then
 * either renders the login form (no session) or the consent screen (session
 * present). All authorize-time params are echoed back via hidden inputs so
 * the form POST keeps the binding intact.
 *
 * ## Silent-approve flow (skip-consent gate, hub#75, hub#236)
 *
 * Cross-surface session smoothness ("first Notes use prompts for consent;
 * subsequent uses are seamless") rides on a single gate further down in
 * this function. The end-to-end flow:
 *
 *   1. **First use.** A client lands on `/oauth/authorize` with scope `S`.
 *      The user has a session but no prior `grants` row for this
 *      (user, client) pair. `isCoveredByGrant` returns false; the gate
 *      falls through; the consent screen renders. User clicks approve →
 *      `handleAuthorizePost` records a `grants` row keyed on
 *      (user_id, client_id) with the approved scopes, then mints the
 *      auth code.
 *   2. **Subsequent use, same scopes.** Same client lands on
 *      `/oauth/authorize` with scope `S` again. `isCoveredByGrant` finds
 *      the row and returns true. The gate fires: auth code minted
 *      directly via `issueAuthCodeRedirect`; no consent screen renders;
 *      operator sees a silent redirect. This is the seamless second-use
 *      experience.
 *   3. **Subsequent use, subset.** Client asks for scope `S' ⊂ S`. The
 *      grant covers every requested scope; gate fires.
 *   4. **Subsequent use, novel scope.** Client asks for scope `S''`
 *      where `S'' ⊄ S` (a strict superset, or any new scope). The grant
 *      doesn't cover the new ask; gate falls through; consent re-renders
 *      with the new scope explicit. User must approve to extend the grant.
 *   5. **Grant revoked.** Operator revokes via `/admin/permissions` or
 *      `parachute auth revoke-grant`. The next /authorize re-renders
 *      consent — already-minted refresh tokens keep working until they
 *      expire (or are revoked separately via `/oauth/revoke`).
 *
 * Two important constraints on the gate itself:
 *
 *   - **Unnamed vault verbs (`vault:read`) always render consent.** The
 *     vault-picker UI is the only path that binds an unnamed scope to a
 *     specific vault (grants store narrowed `vault:<name>:<verb>`, so
 *     `vault:read` never matches a stored grant literally). Re-flowing
 *     with `vault:read` must always show the picker even if any prior
 *     grant exists.
 *   - **Client re-registration breaks the grant link.** Dynamic Client
 *     Registration mints a fresh `client_id` each time; grants are keyed
 *     on `(user_id, client_id)` so a re-registered client looks brand-
 *     new and re-prompts for consent. (Intentional: the operator should
 *     re-consent to an app whose registration was destroyed and re-made
 *     — that's a stronger signal of "this is the same app I trusted"
 *     than the redirect URI alone.)
 *
 * The full grant-scope subset semantics live in `grants.ts`
 * `isCoveredByGrant`; the gate itself is the if-block below the
 * "Skip-consent gate" comment in this function.
 *
 * Pinned by the regression test "first-use consent → silent-approve →
 * novel scope re-prompts" in `oauth-handlers.test.ts` (hub#236), plus
 * the per-branch tests in the same describe block (subset / superset /
 * revoke / unnamed-vault / re-registered-client).
 */
export function handleAuthorizeGet(db: Database, req: Request, deps: OAuthDeps): Response {
  return authorizePage(db, req, deps);
}

/**
 * The consent page drawn again in answer to an Allow: one that couldn't go through (`error`), or one that asked to pick
 * types (`pickIn`, the vault whose types the page lists). And what the person had chosen.
 */
interface CardAgain {
  error?: CardError;
  pickIn?: { vault: string; unnamable: number };
  pick: string;
  newVault: string;
  scopes: readonly string[] | null;
  extras: readonly string[];
  types: readonly string[];
  paths: readonly string[];
  /** On the page to pick types from: "anywhere in this vault instead" of the folders it was held to. */
  anyFolder?: boolean;
  /** The person ticked "Only some types". */
  onlyTypes: boolean;
  /** The vault an Allow of this app made and left behind, which the page starts on. */
  madeVault?: string;
}

function authorizePage(db: Database, req: Request, deps: OAuthDeps, again?: CardAgain): Response {
  const url = new URL(req.url);
  const parsed = parseAuthorizeFormParams(url);
  if ("error" in parsed) {
    return htmlError("Invalid authorization request", parsed.error, 400);
  }
  // NOTE: response_type / code_challenge_method validation is DELIBERATELY
  // deferred until after the (client_id, redirect_uri) pair is confirmed
  // registered (below, just past `requireRegisteredRedirectUri`). RFC 6749
  // §4.1.2.1: when the redirect_uri can't be validated against the client,
  // errors MUST be shown to the user — NOT redirected to the supplied URI.
  // Redirecting here (pre-validation) on a crafted redirect_uri is an open
  // redirect (hub#570). Once the pair is validated, redirecting these errors
  // back to the now-trusted URI is spec-correct.
  let client = getClient(db, parsed.clientId);
  if (!client) {
    // Can't safely redirect — we don't trust the redirect_uri until we've
    // matched it against a registered client. Render an HTML error that
    // promotes a one-click recovery when the redirect_uri points at one
    // of our own origins (the canonical fresh-machine repro: an operator
    // wiped hub.db, the SPA still holds the old client_id in
    // localStorage, the recovery is "clear that key and reload the SPA").
    return unknownClientResponse(parsed.clientId, parsed.redirectUri, deps);
  }

  // RFC 8707 resource binding. When the client named a per-vault MCP resource
  // (`<origin>/vault/<name>/mcp` or its PRM URL), narrow the requested scopes
  // to that vault BEFORE the pending/consent branches below, so EVERY
  // downstream consumer sees the narrowed set:
  //
  //   1. The consent screen — and the session-less "Sign in to your hub to continue"
  //      page (`pendingClientResponse`) — shows ONLY that vault's scopes
  //      instead of the whole-hub catalog. Narrowing DROPS non-vault scopes
  //      (`scribe:*`, `agent:send`, `hub:admin`) outright: the token this
  //      flow mints is stamped `aud=vault.<name>`, so they're unusable inside
  //      it and only inflate the consent surface — the exact "scary consent"
  //      a friend hit connecting Claude to ONE vault (scribe isn't even
  //      installed; `agent:send` is meaningless to them).
  //   2. The minted token carries the named scope, so `inferAudience` stamps
  //      `aud=vault.<name>` and a current-line vault accepts it (an unnamed
  //      `vault:read` token is rejected by `findBroadVaultScopes`).
  //   3. The trust-by-client_name coverage checks (the auto-approve branch
  //      below + the one inside `pendingClientResponse`) compare the narrowed
  //      request against the narrowed prior grant. Before this ran early they
  //      compared the RAW whole-hub request against a vault-only grant, never
  //      matched, and re-prompted consent every session for a client the
  //      operator had already approved.
  //
  // We rewrite both `parsed.scope` (consent/grant/mint read it) AND the `url`
  // scope param (`pendingClientResponse` + its login round-trip read it off
  // the URL) so the two never diverge. Re-entry after login re-narrows
  // idempotently (no foreign scopes left to drop).
  //
  // The ROOT `/mcp` door takes the same treatment minus the naming. Vault
  // grants still pick a vault at consent; `account:vaults` is the other
  // legitimate root resource and mints `aud=account` (no picker). Foreign
  // scopes are unusable in either token. Without this branch the root door
  // was the one place the whole-hub catalog still reached consent.
  //
  // No resource, or one that isn't an MCP resource we front (off-origin,
  // malformed, non-vault path) → neither branch fires and the flow is
  // byte-for-byte the pre-#461 behavior (manual picker, etc.).
  // T-446: an app never names a vault or a level on the account door itself; the person chooses them at consent.
  if (parsed.scope.split(" ").some(isNarrowedAccountVaultsScope)) {
    parsed.scope = withoutNarrowedAccountVaults(parsed.scope);
    url.searchParams.set("scope", parsed.scope);
  }
  let rootNarrowedToEmpty = false;
  const boundOrigins = resolveBoundOrigins(deps);
  const boundVault = resolveResourceVault(parsed.resource, boundOrigins);
  if (boundVault) {
    parsed.scope = narrowResourceVaultScopes(
      parsed.scope.split(" ").filter((s) => s.length > 0),
      boundVault,
    ).join(" ");
    url.searchParams.set("scope", parsed.scope);
  } else if (isRootMcpResource(parsed.resource, boundOrigins)) {
    const preNarrow = parsed.scope.split(" ").filter((s) => s.length > 0);
    const narrowed = narrowRootMcpScopes(preNarrow);
    rootNarrowedToEmpty = preNarrow.length > 0 && narrowed.length === 0;
    parsed.scope = narrowed.join(" ");
    url.searchParams.set("scope", parsed.scope);
  }

  // Validate the FULL request BEFORE any state mutation (the pending-client
  // auto-approve below calls `approveClient`). Two reasons, both #570:
  //
  //   1. RFC 6749 §4.1.2.1 — an unvalidated redirect_uri error is shown to
  //      the user, never redirected. `requireRegisteredRedirectUri` first
  //      confirms the (client_id, redirect_uri) pair is registered; only then
  //      may we redirect the protocol errors (response_type / PKCE) to it.
  //   2. We must not permanently promote a pending client to `approved` for a
  //      request we're about to reject. Pre-fix the redirect-uri + protocol
  //      checks sat BELOW the auto-approve block, so a malformed request
  //      (bad response_type / PKCE) against a registered-but-pending client
  //      mutated the DB before validation ever ran (#570 reviewer fold).
  //
  // So: redirect_uri registration → response_type → PKCE, all ahead of the
  // pending-client auto-approve.
  try {
    requireRegisteredRedirectUri(client, parsed.redirectUri);
  } catch {
    return htmlError(
      "Redirect mismatch",
      "The redirect_uri does not match any URI registered for this app.",
      400,
    );
  }
  // The pair is confirmed registered, so redirecting these protocol errors to
  // it is spec-correct (RFC 6749 §4.1.2.1).
  if (parsed.responseType !== "code") {
    return oauthErrorRedirect(
      parsed.redirectUri,
      "unsupported_response_type",
      "only response_type=code is supported",
      parsed.state,
    );
  }
  if (parsed.codeChallengeMethod !== "S256") {
    return oauthErrorRedirect(
      parsed.redirectUri,
      "invalid_request",
      "PKCE S256 is required",
      parsed.state,
    );
  }

  if (rootNarrowedToEmpty) {
    return oauthErrorRedirect(
      parsed.redirectUri,
      "invalid_scope",
      "none of the requested scopes are usable at the root MCP resource",
      parsed.state,
    );
  }

  // An app that asks to be held to types (oauth-narrowed.ts): an ask that can't be held is refused here, before the
  // client is approved, and one that can is always shown to the person (the skips below).
  const typesAsked = parsed.types != null;
  const pathsProblem = pathsAskProblem(parsed.paths, parsed.types);
  if (pathsProblem) return oauthErrorRedirect(parsed.redirectUri, "invalid_request", pathsProblem, parsed.state);
  const mustShow = typesAsked || parsed.onlyTypes === true || again !== undefined;
  if (typesAsked) {
    // the list a person picks from (`again`) may be longer than an app may ask for
    const problem = appTypesProblem(client, parsed.types ?? "", parsed.scope.split(" ").filter((s) => s.length > 0), deps, again ? typesListProblem : typesAskProblem);
    if (problem) return oauthErrorRedirect(parsed.redirectUri, "invalid_request", problem, parsed.state);
  }

  if (client.status !== "approved") {
    // Single-consent change (2026-05-29): the separate operator "approve this
    // client" gate is retired — the user's OAuth consent IS the authorization.
    // A request carrying a valid session auto-approves the pending client and
    // FALLS THROUGH into the normal consent path below (resource-narrow →
    // non-requestable gate → skip-consent / same-hub → consent render). A
    // session-less request still renders the unauth "Sign in to your hub to continue"
    // page (`pendingClientResponse`), whose sign-in CTA (`loginNextUrl`)
    // round-trips back to this authorize URL; after login the user re-enters
    // WITH a session → hits this auto-approve branch → consent.
    //
    // We resolve the session via the same `parseSessionCookie` + `findSession`
    // pair the consent path uses below (not `findActiveSession`) so the
    // auto-approve predicate and the consent render agree on session identity.
    const earlySessionId = parseSessionCookie(req.headers.get("cookie"));
    const earlySession = earlySessionId ? findSession(db, earlySessionId) : null;
    if (!earlySession) {
      return pendingClientResponse(db, req, client, url, deps);
    }
    console.log(
      `[oauth] auto-approved client on user consent (single-consent) client_id=${client.clientId} user_id=${earlySession.userId} (2026-05-29)`,
    );
    approveClient(db, client.clientId);

    // Trust-by-client_name carry-over (hub#409, preserved through the
    // single-consent change). Notes/Claude DCR a fresh client_id per session;
    // when the user has a prior grant under the SAME client_name that covers
    // the requested scopes, re-link must stay SILENT. The skip-consent gate
    // below keys on (user, client_id) and the fresh client_id has no grant
    // yet — so we re-record that prior coverage onto the fresh client_id here.
    // The mint downstream goes through `issueAuthCodeRedirect`, which caps to
    // held authority, so this carry-over can never silently re-grant an
    // un-held verb. Guarded identically to the in-`pendingClientResponse`
    // block: same-origin + non-empty client_name + low-risk requested scopes
    // (`forcesExplicitConsent` is risk-based, not verb-based) + prior-grant
    // coverage by a same-named client with the same redirect homes (audit
    // L3-04: same-origin alone passes for any plain link, see
    // `findGrantByClientName`). When it doesn't apply, fall through to the consent render (the
    // single-consent payoff: one consent screen, then silent).
    const earlyRequested = parsed.scope.split(" ").filter((s) => s.length > 0);
    if (
      isSameOriginRequest(req, resolveBoundOrigins(deps)) &&
      client.clientName &&
      !mustShow &&
      earlyRequested.length > 0 &&
      !earlyRequested.some(forcesExplicitConsent) &&
      isCoveredByGrantForClientName(
        db,
        earlySession.userId,
        client.clientName,
        client.redirectUris,
        earlyRequested,
        isAnyVaultAdminScope,
      )
    ) {
      console.log(
        `[oauth] carried prior client_name trust onto fresh client_id=${client.clientId} client_name=${JSON.stringify(client.clientName)} user_id=${earlySession.userId} scopes=${earlyRequested.join(" ")} (hub#409)`,
      );
      recordGrant(
        db,
        earlySession.userId,
        client.clientId,
        earlyRequested,
        deps.now?.() ?? new Date(),
      );
    }

    // Re-fetch so `client.status` reflects `approved` for the rest of this
    // function (the same-hub gate and consent props read `client`). Fall
    // through on success; if the refresh somehow failed, render the unauth
    // pending page defensively (should never happen given approveClient).
    const refreshed = getClient(db, client.clientId);
    if (!refreshed || refreshed.status !== "approved") {
      return pendingClientResponse(db, req, client, url, deps);
    }
    client = refreshed;
  }

  // Operator-only scope gate (#96). Reject any request that names a scope
  // we'll never mint via this flow — `parachute:host:admin` and friends.
  // Per RFC 6749 §4.1.2.1, errors that aren't redirect-uri-related are
  // delivered by redirect with `error=invalid_scope`.
  const requestedScopes = parsed.scope.split(" ").filter((s) => s.length > 0);
  if (accountVaultsCombinedWithOtherScopes(requestedScopes)) {
    return oauthErrorRedirect(
      parsed.redirectUri,
      "invalid_scope",
      "account:vaults cannot be combined with other scopes",
      parsed.state,
    );
  }
  const blocked = findNonRequestableScopes(requestedScopes);
  if (blocked.length > 0) {
    return oauthErrorRedirect(
      parsed.redirectUri,
      "invalid_scope",
      `requested scopes are not available via the public authorization endpoint: ${blocked.join(", ")}`,
      parsed.state,
    );
  }

  const sessionId = parseSessionCookie(req.headers.get("cookie"));
  const session = sessionId ? findSession(db, sessionId) : null;
  const csrf = ensureCsrfToken(req);
  const extra: Record<string, string> = csrf.setCookie ? { "set-cookie": csrf.setCookie } : {};
  if (!session) {
    return htmlResponse(renderLogin({ params: parsed, csrfToken: csrf.token }), 200, extra);
  }

  // Multi-user Phase 2 PR 2: non-admin users see the picker narrowed to
  // their assigned vault list — they can't pick a vault they don't own.
  // First admin (admin posture) sees the full dropdown of every vault on
  // the hub.
  //
  // Two shapes for non-admin users emerge:
  //   - exactly one assigned vault → picker renders locked to that name
  //     (same shape as Phase 1; smallest diff for the common case).
  //   - two or more assigned vaults → picker renders a free dropdown
  //     filtered to those names — user picks one per consent.
  //
  // Defensive null-coalesce: the session points at a deleted user
  // shouldn't 500; treat as admin posture (the broader scope-validation
  // gate will catch any actual privilege issue).
  //
  // Resolved here (before the fast-paths) because the stale-assignment
  // predicate below — which gates both skip-consent (#75) and same-hub
  // auto-trust (hub#312) — needs both the user's assignment AND the live
  // vault list. Keeping the manifest read in the hot path is the price of
  // closing the silent-mint-on-stale-vault gap; the read is one JSON parse
  // off-disk per /authorize.
  const user = getUserById(db, session.userId);
  const userIsAdmin = isHubAdmin(db, session.userId);
  // Non-admin user's assigned vaults; admin posture (or no row) → empty.
  const assignedVaults: string[] = userIsAdmin ? [] : (user?.assignedVaults ?? []);
  const manifest = (deps.loadServicesManifest ?? readServicesManifest)();
  const vaultNames = listVaultNames(manifest);

  // Stale-assignment predicate (hub#284, generalized in Phase 2 PR 2 from
  // single-vault to N-vault). For a non-admin user, "stale" means at
  // least one of their assigned vaults no longer exists in services.json
  // AND no vault in their list still exists — i.e. they have *zero*
  // valid vaults to consent against. The banner surfaces this state with
  // an admin-remediation hint instead of silently minting a token
  // against a missing vault. If at least one of their vaults still
  // exists, the consent flow proceeds normally — the missing ones drop
  // out of the picker without ceremony.
  //
  // Admin users are never stale (they aren't pinned to any vault list).
  const remainingValidVaults = assignedVaults.filter((v) => vaultNames.includes(v));
  const hasStaleAssignment = assignedVaults.length > 0 && remainingValidVaults.length === 0;

  // Skip-consent gate (#75). If the user has previously granted every
  // requested scope to this client, mint the auth code immediately. Three
  // important constraints:
  //   - Unnamed vault verbs (`vault:read`) need the picker even if a prior
  //     *named-vault* grant exists, because the operator's vault choice isn't
  //     recorded literally — grants store narrowed `vault:<name>:<verb>`
  //     scopes, so a fresh unnamed request never matches. Exception: a prior
  //     `account:self:vaults` grant covers unnamed-at-root (rewrite at skip
  //     to the bound connection grant). Same-hub auto-trust does not get
  //     that rewrite.
  //   - The grant covers `requestedScopes` exactly when every requested
  //     scope appears in the stored set. A strict superset (client wants
  //     something new) falls through to the consent screen.
  //   - Stale-assignment (above) also forces the consent render so the
  //     banner explains the broken state rather than silently minting a
  //     token against the missing vault.
  //   - The user is admin OR has at least one assigned vault (hub#429
  //     reviewer fold, follow-up). A zero-vault non-admin whose prior
  //     grants survived a `setUserVaults(_, [])` admin action would
  //     otherwise silently re-mint a token against the now-revoked
  //     vault assignment. (Since core #129 every `user_vaults` write also
  //     takes the vault out of the user's grants and revokes their tokens
  //     there, `endVaultAuthorityBeyondRole`; this gate stays as the
  //     second line, for grants from before that.) Same privesc shape as the same-hub auto-trust gate below;
  //     identical guard (`userHasVaultPosture`). Force fall-through to
  //     the consent render where the zero-vault gate in
  //     `handleConsentSubmit` also refuses (defense in depth). This
  //     also transitively defends the trust-by-client_name auto-
  //     promote path (~line 554) which recursively re-enters
  //     `handleAuthorizeGet` after promoting the pending client.
  const hasUnnamedVault = unnamedVaultVerbs(requestedScopes).length > 0;
  const userHasVaultPosture = userIsAdmin || assignedVaults.length > 0;
  // Unnamed `vault:<verb>` still needs the picker on first contact — except
  // when a prior whole-account grant already covers this client. Then skip
  // and mint `account:vaults` (bound at the choke-point) instead of
  // re-prompting forever. Same-hub auto-trust below does NOT get this
  // rewrite: silently upgrading unnamed `vault:read` to whole-account on
  // first contact is the privilege-creep that path exists to prevent.
  const unnamedCoveredByAccountGrant = accountGrantCoversUnnamedAtRoot(
    db,
    session.userId,
    client.clientId,
    requestedScopes,
  );
  // T-446: a per-vault account-door grant covers a later `account:vaults` ask from the same app (its levels again).
  const perVaultCovered = hasUnnamedVault
    ? null
    : perVaultGrantCovering(db, session.userId, client.clientId, requestedScopes);
  if (
    !mustShow &&
    !hasStaleAssignment &&
    userHasVaultPosture &&
    ((!hasUnnamedVault && isCoveredByGrant(db, session.userId, client.clientId, requestedScopes, isAnyVaultAdminScope)) ||
      unnamedCoveredByAccountGrant ||
      perVaultCovered !== null)
  ) {
    const mintScopes = unnamedCoveredByAccountGrant
      ? replaceUnnamedVaultScopesWithAccountVaults(requestedScopes)
      : (perVaultCovered ?? requestedScopes);
    console.log(
      `consent skipped: existing grant covers requested scope client_id=${client.clientId} user_id=${session.userId} scopes=${mintScopes.join(" ")}`,
    );
    return issueAuthCodeRedirect(db, parsed, mintScopes, session.userId, deps);
  }

  // -------------------------------------------------------------------------
  // HUB/CLOUD DRIFT #2 — consent-shortcut surface at /oauth/authorize.
  // Cloud twin: `workers/identity/src/oauth-authorize.ts`.
  //
  // The same-hub auto-trust gate (#312) and the trust-by-client_name carry-over
  // (#409, in `pendingClientResponse` and the early block above) are hub-only
  // self-host / single-operator shortcuts: they exist because the operator who
  // installed the app IS the account. Cloud has neither TRUSTED-CLIENT
  // shortcut.
  //
  // That is narrower than "cloud always shows a consent screen", and the
  // difference matters. Cloud keeps the ordinary prior-grant skip-consent gate
  // (`oauth-authorize.ts:293` — `isCoveredByGrant` covers the request, so it
  // mints through `issueAuthCodeRedirect`), exactly as the hub does a few lines
  // above this comment. What cloud lacks is any way to skip consent for a
  // client the user has NEVER granted to. The hub-only shortcuts are dangerous
  // precisely because they are first-contact trust; the prior-grant skip is
  // shared, and rests on a consent screen the user already saw for those
  // scopes.
  //
  // Be precise about which half is missing, because it decides who inherits
  // this bug:
  //
  //   - Client-name trust: absent from cloud outright. Cloud's `grants.ts`
  //     keys every lookup on (user_id, client_id) — `findGrant`,
  //     `isCoveredByGrant`, `revokeGrant` all take a `clientId` and there is
  //     no name-based path to carry a grant onto a different client_id.
  //   - Same-hub: cloud DOES have the `same_hub` MARKER. It is a column
  //     (`migrations/0001_init.sql`), it is set at DCR when a same-origin
  //     request carries a valid operator session (`oauth-register.ts` →
  //     `status = "approved"`, `sameHub = true`), it is persisted and read
  //     back by `clients.ts`, and it is echoed in the DCR 201 body. What
  //     cloud lacks is the CONSUMER: `oauth-authorize.ts` never consults it,
  //     so the marker is inert there today.
  //
  // Consequence for `forcesExplicitConsent`: it has no cloud counterpart to
  // keep in step. It is a hub-side compensating control for hub-only
  // shortcuts, not half of a two-door contract, so a change here does NOT
  // imply a matching cloud change.
  //
  // But the same-hub asymmetry is dormant, not structural: the marker cloud
  // would need is already populated on live rows. If cloud ever wires
  // `same_hub` to a consent shortcut, it inherits THIS defect on day one
  // rather than having to build its way into it, and it must port this risk
  // gate in the same change — not the `scopeIsAdmin` verb test this replaced.
  //
  // Same-hub auto-trust gate (hub#312, parachute-app design §6). When the
  // DCR registrant authenticated as the operator (bearer hub:admin OR
  // session-cookie + same-origin), the resulting client is "owned by this
  // hub" — the operator who installed the app IS the implicit consent for
  // each UI the app registers. Skip the consent screen and mint the auth
  // code immediately, but only when:
  //
  //   1. The client is marked same_hub=true in the DB (set at DCR time).
  //   2. Every requested scope is low-risk. Elevated/high-risk scopes require
  //      explicit consent even when their verb is `write`; account-wide
  //      `account:self:write` is the motivating example. Unknown scopes also
  //      force consent through `forcesExplicitConsent`.
  //   3. No unnamed vault verbs are requested — those need the picker to
  //      narrow `vault:<verb>` → `vault:<name>:<verb>` before mint.
  //   4. The user's assigned_vaults list is not stale (hub#284 reviewer
  //      fold) — otherwise the same-hub gate would silently mint a token
  //      for a removed vault before the consent-render path's stale
  //      detection ever runs.
  //   5. The user is admin OR has at least one assigned vault (Phase 2
  //      PR 2 reviewer fold). A zero-vault non-admin has
  //      `hasStaleAssignment=false` (length===0 short-circuits the stale
  //      predicate above) and would otherwise sail through the auto-
  //      trust gate. The resulting `vault_scope: []` claim is the admin
  //      "unrestricted" sentinel — minting it for a non-admin grants
  //      hub-wide vault access. Force fall-through to the consent
  //      render where the zero-vault gate in `handleConsentSubmit` also
  //      refuses (defense in depth).
  //
  // The grant is also recorded so subsequent flows with the same scopes
  // hit the standard skip-consent gate above. Logged so an operator
  // auditing "who did this" can trace it back to a same-hub DCR.
  const consentDisplayVault =
    !hasStaleAssignment && remainingValidVaults.length === 1
      ? (remainingValidVaults[0] ?? null)
      : null;
  const ungrantableScopes = ungrantableRequestedScopes(db, session.userId, {
    userIsAdmin,
    requestedScopes,
    assignedVaults,
    validAssignedVaults: remainingValidVaults,
    displayVault: consentDisplayVault,
    staleBannerShown: hasStaleAssignment,
  });
  const hasUngrantableRequestedScope = Object.keys(ungrantableScopes).length > 0;
  const hasExplicitConsentScope = requestedScopes.some(forcesExplicitConsent);
  if (
    client.sameHub &&
    !mustShow &&
    !hasExplicitConsentScope &&
    !hasUnnamedVault &&
    !hasStaleAssignment &&
    !hasUngrantableRequestedScope &&
    userHasVaultPosture
  ) {
    console.log(
      `[oauth] auto-approved same-hub client client_id=${client.clientId} user_id=${session.userId} scopes=${requestedScopes.join(" ")} (hub#312)`,
    );
    // The grant is recorded INSIDE issueAuthCodeRedirect with the CAPPED
    // scopes (single choke-point, single source of truth) so the next
    // /authorize for this (user, client, scopes) hits the standard
    // skip-consent path (#75) — and can never replay an un-held verb. The
    // `hasExplicitConsentScope` above already keeps elevated/high-risk scopes
    // off this path (they fall through to consent), so the cap is a no-op here
    // for the common case, but it still runs unconditionally for defense in
    // depth.
    return issueAuthCodeRedirect(db, parsed, requestedScopes, session.userId, deps);
  }

  const extras = grantableExtraScopes(db, session.userId, {
    userIsAdmin,
    requested: parsed.scope.split(" ").filter((s) => s.length > 0),
    vaultName: assignedVaults.length === 1 ? assignedVaults[0] : undefined,
  });
  // "Only some types", for an app that asks for one vault and names none. With no scope asked at all, the vault access
  // the person may add themselves counts.
  const levels = typedLevels(requestedScopes.length > 0 ? requestedScopes : extras);
  const offerTypes = !typesAsked && !isParachutesOwn(client, deps) && typedScopesProblem(levels) === null;

  return htmlResponse(
    renderConsent({
      pageId: pageIdOf(session.id, parsed),
      ...consentProps(
        client,
        parsed,
        vaultNames,
        csrf.token,
        assignedVaults,
        userIsAdmin,
        // held to types, an app takes nothing beside them
        typesAsked ? [] : extras,
        requestedScopes.some(isAccountVaultsConnectionScope)
          ? [...perVaultOffer(db, session.userId, userIsAdmin, assignedVaults, vaultNames)].map(([vault, max]) => ({ vault, max }))
          : undefined,
        resolveBoundOrigins(deps),
        url.searchParams.get("nothing_ticked") === "1",
        ungrantableScopes,
        userIsAdmin && deps.createVault ? ownVaultOffer(db, session.userId, client, vaultNames, again) : undefined,
        again?.pick,
      ),
      ...(typesAsked ? { types: { names: askedTypes(parsed.types), ...(parsed.paths != null ? { paths: askedPaths(parsed.paths) } : {}), until: grantEnd(deps.now?.() ?? new Date()), ...(again?.pickIn ? { pickIn: again.pickIn } : {}) } } : {}),
      ...(offerTypes ? { onlyTypes: { on: again ? again.onlyTypes : parsed.onlyTypes || lastHeldTo(db, session.userId, client.clientId, vaultOf(levels)) !== null } } : {}),
      ...(again ? { ...(again.error ? { cardError: again.error } : {}), ...(again.madeVault ? { madeVault: again.madeVault } : {}), ticked: { scopes: again.scopes, extras: again.extras, types: again.types, paths: again.paths, anyFolder: again.anyFolder === true } } : {}),
    }),
    again?.error ? 400 : 200,
    // never a kept copy: it would carry the id of a page drawn before
    { ...extra, "cache-control": "no-store" },
  );
}

/** The name an app's own vault starts with: the app's, made a vault name nobody has, else a plain one. */
function suggestVaultName(clientName: string | null, taken: readonly string[]): string {
  const slug = (clientName ?? "").normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 28).replace(/-+$/, "");
  const base = validateVaultName(slug).ok ? slug : "my-app";
  for (let i = 1; ; i++) {
    const name = i === 1 ? base : `${base}-${i}`;
    if (!taken.includes(name)) return name;
  }
}

/**
 * "A new vault" on the consent page (BYOP §3.6), for the hub's owner: the name it starts with, and what the picker
 * starts on. An app that got its own vault here before starts on that vault. After an Allow that couldn't go through,
 * the page keeps what the person had chosen and typed.
 */
function ownVaultOffer(db: Database, userId: string, client: OAuthClient, vaultNames: readonly string[], again?: CardAgain): { name: string; chosen?: string } {
  const typed = again?.pick === VAULT_PICK_NEW ? again.newVault : undefined;
  const made = vaultsMadeFor(db, userId, client.clientId).find((v) => vaultNames.includes(v.name))?.name;
  return { name: typed ?? suggestVaultName(client.clientName, vaultNames), ...(made ? { chosen: made } : {}) };
}

/** Parachute's own apps are the person's whole vault, always. */
const isParachutesOwn = (client: OAuthClient, deps: OAuthDeps): boolean =>
  parachuteAppHome(client.clientName, client.redirectUris, resolveBoundOrigins(deps)) !== null || (client.sameHub && isFirstPartyBrowserClient(client.clientId, client.clientName));

/** Why this app can't be held to types; null when it can. */
function appTypesProblem(client: OAuthClient, raw: string, scopes: readonly string[], deps: OAuthDeps, check = typesAskProblem): string | null {
  return isParachutesOwn(client, deps) ? "types: Parachute's own apps aren't held to types" : check(raw, scopes);
}

const turns = new Map<string, Promise<unknown>>();
/** One at a time per `key`, in this process. */
async function inTurn<T>(key: string, run: () => Promise<T>): Promise<T> {
  const mine = (turns.get(key) ?? Promise.resolve()).then(run);
  const settled = mine.catch(() => undefined);
  turns.set(key, settled);
  try {
    return await mine;
  } finally {
    if (turns.get(key) === settled) turns.delete(key);
  }
}

/** An Allow being answered, or waiting its turn. */
interface Pending {
  userId: string;
  clientId: string;
  /** Its page (`pageOf`); null when it has none of the hub's. */
  page: string | null;
  /** What the app held as this was pressed. */
  held: Held;
  /** Why it may give nothing any more: its page was denied, or the person took access of the app's back since. */
  stopped?: CardError;
}
/** The Allows not answered yet. */
const pendingAllows = new Set<Pending>();

/** What of a person's can be taken back from an app: its remembered consent, and its sign-ins, told by those ended so far. */
interface Held {
  scopes: string[];
  ended: string[];
}
function heldBy(db: Database, userId: string, clientId: string): Held {
  const rows = db
    .query<{ family: string }, [string, string]>("SELECT coalesce(family_id, jti) AS family FROM tokens WHERE user_id = ? AND client_id = ? GROUP BY family HAVING count(*) = count(revoked_at)")
    .all(userId, clientId);
  return { scopes: findGrant(db, userId, clientId)?.scopes ?? [], ended: rows.map((r) => r.family) };
}
/** Read from what is stored, so it counts wherever it was done: on any page, by the app, or from the command line. */
function stopIfTakenBack(db: Database, p: Pending): void {
  const now = heldBy(db, p.userId, p.clientId);
  if (!p.held.scopes.every((s) => now.scopes.includes(s)) || !now.ended.every((f) => p.held.ended.includes(f))) p.stopped ??= "grant_failed";
}
/** Give (or end) access, in one step. What that itself ends is no reason to stop this person's Allows still waiting. */
function giving<T>(db: Database, userId: string, give: () => T): T {
  const waiting = [...pendingAllows].filter((p) => p.userId === userId);
  for (const p of waiting) stopIfTakenBack(db, p);
  const out = give();
  for (const p of waiting) p.held = heldBy(db, p.userId, p.clientId);
  return out;
}

type Reached = ReturnType<typeof vaultsReached>;
const overlap = (a: Reached, b: Reached): boolean =>
  a.all ? b.all || b.named.size > 0 : b.all ? a.named.size > 0 : [...a.named].some((v) => b.named.has(v));

/** What an Allow was answered with: the code it gave and where it sent the browser, or why it failed. */
interface Answer {
  at: number;
  userId: string;
  clientId: string;
  reached: Reached;
  given?: { code: string; location: string };
  /** The vault it made; `late`: only after it was answered. */
  made?: string;
  late?: true;
  failed: CardError;
  /** That app was given one of those vaults on another page since: this one is spent. */
  over?: true;
}
/** What giving an app access came to: the answer, and the code in it with what that gives. No code: it was refused. */
interface Given {
  res: Response;
  code?: string;
  scopes: readonly string[];
}
/** How long the answer to a press is known. A code lasts a minute; a failure is worth naming for longer. */
const ANSWER_MS = 15 * 60_000;
/**
 * The answers to presses (`pressOf`), so a second press gets the first one's and does nothing more; and the pages denied.
 * Kept in memory only: what an old page may still do is then never read from rows that other pages, other apps or
 * an older release have changed since. After a restart such a page is one the hub doesn't know: it is answered anew,
 * and the name of a vault it made is in use.
 */
const answersOf = new WeakMap<Database, { presses: Map<string, Answer>; denied: Map<string, { at: number }> }>();
function answers(db: Database, now: number) {
  const all = answersOf.get(db) ?? { presses: new Map(), denied: new Map() };
  answersOf.set(db, all);
  for (const kept of [all.presses, all.denied]) for (const [k, a] of kept) if (now - a.at >= ANSWER_MS) kept.delete(k);
  return all;
}

/** Making a vault takes seconds, and longer where the vault module has to be installed first. A browser waits this long. */
const VAULT_MADE_MS = 90_000;

/** Make the vault the person named for this app. A vault that is there already, this app's own too, is not a new one. */
async function makeVaultFor(
  db: Database,
  deps: OAuthDeps,
  name: string,
  userId: string,
  clientId: string,
  /** `stopped`: it isn't wanted any more. `made`: it is there, in time or (`late`) after this gave up. */
  press: { stopped: () => boolean; made: (late: boolean) => void },
): Promise<CardError | null> {
  const create = deps.createVault;
  if (!create) return "vault_failed";
  if (!validateVaultName(name).ok) return "vault_name";
  try {
    let gaveUp = false;
    // one that is made after all is noted too: the app's next page starts on it
    const work = inTurn(`vault ${name}`, async () => {
      const made = gaveUp || press.stopped() ? null : await create(name, userId);
      if (made?.ok && made.created) {
        recordVaultMadeFor(db, name, clientId);
        press.made(gaveUp);
      }
      return made;
    });
    const made = (await within(deps.vaultMadeMs ?? VAULT_MADE_MS, work))?.done;
    if (!made) {
      gaveUp = true;
      console.warn(`[oauth] a vault for client=${clientIdLogPrefix(clientId)} wasn't made: stopped, or not in time`);
      return "vault_failed";
    }
    if (!made.ok) {
      console.warn(`[oauth] a vault for client=${clientIdLogPrefix(clientId)} was not made: ${made.status} ${made.message}`);
      return made.status === 409 ? "vault_taken" : made.status === 400 ? "vault_name" : "vault_failed";
    }
    return made.created ? null : "vault_taken";
  } catch (err) {
    console.warn(`[oauth] a vault for client=${clientIdLogPrefix(clientId)} was not made: ${err instanceof Error ? err.message : String(err)}`);
    return "vault_failed";
  }
}

/**
 * Anti-privilege-escalation cap (THE security crux of the single-consent
 * change, 2026-05-29). A user may only delegate authority they themselves
 * hold: the OAuth consent that authorizes a client must never grant a named
 * vault verb the consenting user doesn't actually hold on that vault.
 *
 * For each scope shaped `vault:<name>:<verb>` (verb ∈ VAULT_VERBS) when the
 * user is NOT the hub owner, the verb is admitted only if it appears in
 * `vaultVerbsForUserVault(db, userId, name)` (the verbs the user holds on
 * that vault, derived from their `user_vaults` role). Otherwise the scope is
 * DROPPED. Non-vault scopes and unnamed `vault:<verb>` (which never reach
 * mint without picker-narrowing) pass through untouched.
 *
 * A hub admin (`isHubAdmin`) bypasses the cap entirely — they hold admin on
 * every vault by construction (admin posture is the unrestricted sentinel;
 * see `vaultScopeForUser`). Owner=isHubAdmin is the post-#881 definition of
 * "holds admin everywhere"; revisit when multi-admin lands.
 *
 * Security argument (documented at the call site too):
 *   - The authority source of truth today is `isHubAdmin` for owner-wide
 *     authority and `user_vaults.role` (via `vaultVerbsForRole`) for assigned
 *     users.
 *   - `vaultVerbsForRole` maps write→[read,write,admin] (2026-05-30: any
 *     assigned user holds FULL vault authority, incl. admin), read→[read],
 *     unknown→[]. This helper reads the held verb set and admits ONLY held
 *     verbs — no hardcoded allow/deny of admin. So an assigned user gets
 *     `vault:<their-vault>:admin`, while a user gets NOTHING for a vault they
 *     aren't assigned (held=null → every verb dropped). The cap is the
 *     forward-compatible single source: it admitted admin automatically the
 *     moment the role mapping changed — no edit here was needed.
 *   - Applied inside `issueAuthCodeRedirect` (the single choke-point ALL mint
 *     paths funnel through: consent-submit, skip-consent, and same-hub
 *     auto-trust), the CAPPED set is what gets both recorded (`recordGrant`)
 *     and minted (`issueAuthCode`). No mint path can bypass it, and a later
 *     skip-consent flow can never replay an un-held admin verb because it was
 *     never recorded.
 */
function bindAccountVaultsScopes(scopes: readonly string[]): string[] {
  return scopes.map((s) => (s === ACCOUNT_VAULTS_UNNARROWED ? accountVaultsScope("self") : s));
}

/**
 * What the person may offer per vault on the account-door consent: the vaults they reach on this box, each at the
 * highest of read/write they hold there. The owner reaches every vault at write; anyone else, the vaults assigned to
 * them that still exist, at their role (a role without read offers nothing).
 */
function perVaultOffer(
  db: Database,
  userId: string,
  userIsAdmin: boolean,
  assignedVaults: readonly string[],
  vaultNames: readonly string[],
): Map<string, PerVaultLevel> {
  const out = new Map<string, PerVaultLevel>();
  for (const v of userIsAdmin ? vaultNames : assignedVaults.filter((a) => vaultNames.includes(a))) {
    if (userIsAdmin) {
      out.set(v, "write");
      continue;
    }
    const verbs = vaultVerbsForUserVault(db, userId, v) ?? [];
    if (verbs.includes("write")) out.set(v, "write");
    else if (verbs.includes("read")) out.set(v, "read");
  }
  return out;
}

/**
 * A per-vault account-door choice (or all-none) for (user, client), applied in the caller's transaction BEFORE the
 * grant write it goes with (round 7, grant-generation.ts). A refresh token re-mints from its own row's scopes and a
 * code from its own, so when the new choice removes or lowers any account-door scope the prior grant, a live refresh
 * row or an auth code of this (user, client) carries (a vault dropped, write → read, the level-less grant), the
 * choice NARROWS, and then:
 *   - the grant generation is bumped, so no mint in flight under the wider choice can insert (the check in
 *     `signRefreshToken` re-reads its code's or row's generation after signing and refuses a stale one);
 *   - the live refresh rows and codes the new choice covers on every vault move to the new generation, so they
 *     keep working (an equal or wider family is left alone, as before);
 *   - the ones it doesn't cover are tidied: their families revoked, unused codes deleted. That is a tidy-up now,
 *     not the defence: the generation already stops them.
 * An equal or wider choice bumps nothing and touches nothing.
 */
function applyAccountDoorChoice(db: Database, userId: string, clientId: string, choice: readonly string[], now: Date): void {
  const chosen = new Map<string, PerVaultLevel>();
  for (const s of choice) {
    const p = parsePerVaultScope(s);
    if (p && (p.level === "write" || !chosen.has(p.vault))) chosen.set(p.vault, p.level);
  }
  const covered = (scope: string): boolean => {
    const p = parsePerVaultScope(scope);
    if (!p) return false; // the level-less grant is wider than any per-vault choice
    const level = chosen.get(p.vault);
    return level === "write" || level === p.level;
  };
  const wider = (scopes: string): boolean =>
    scopes.split(" ").some((s) => s.length > 0 && isAccountDoorChoiceScope(s) && !covered(s));
  const rows = db
    .query<{ jti: string; family_id: string; scopes: string }, [string, string, string]>(
      "SELECT jti, family_id, scopes FROM tokens WHERE user_id = ? AND client_id = ? AND revoked_at IS NULL AND refresh_token_hash IS NOT NULL AND expires_at > ?",
    )
    .all(userId, clientId, now.toISOString());
  // Every code of this (user, client), used ones included: a used code may be a redeem still signing.
  const codes = db
    .query<{ code: string; scopes: string; used_at: string | null }, [string, string]>(
      "SELECT code, scopes, used_at FROM auth_codes WHERE user_id = ? AND client_id = ?",
    )
    .all(userId, clientId);
  const prior = findGrant(db, userId, clientId);
  const narrows =
    (prior !== null && wider(prior.scopes.join(" "))) || rows.some((r) => wider(r.scopes)) || codes.some((c) => wider(c.scopes));
  if (!narrows) return;
  const generation = bumpGrantGeneration(db, userId, clientId);
  const restampRow = db.prepare("UPDATE tokens SET grant_generation = ? WHERE jti = ?");
  const restampCode = db.prepare("UPDATE auth_codes SET grant_generation = ? WHERE code = ?");
  const deleteCode = db.prepare("DELETE FROM auth_codes WHERE code = ?");
  for (const row of rows) {
    if (wider(row.scopes)) revokeFamily(db, row.family_id, now);
    else restampRow.run(generation, row.jti);
  }
  for (const c of codes) {
    if (!wider(c.scopes)) restampCode.run(generation, c.code);
    else if (c.used_at === null) deleteCode.run(c.code);
  }
}

/**
 * The per-vault form fields (`account_vault_levels=1`, `vault_level:<vault>` = none|read|write) turned into the
 * grant. Every posted field must name a vault on offer, once, at a level no higher than offered; anything else is
 * refused, never silently narrowed, so a forged form can't pass for a choice. A vault not posted is none. Without the
 * marker (a consent page from before 0.9.1) the level-less grant stays as it was (Open 1, Aaron's decision).
 */
function applyPerVaultLevels(
  scopes: readonly string[],
  form: Awaited<ReturnType<Request["formData"]>>,
  offer: ReadonlyMap<string, PerVaultLevel>,
): { scopes: string[] } | { error: string } | { none: true } {
  if (!scopes.some(isAccountVaultsConnectionScope)) return { scopes: [...scopes] };
  if (String(form.get("account_vault_levels") ?? "") !== "1") return { scopes: [...scopes] };
  const chosen: string[] = [];
  const seen = new Set<string>();
  for (const key of new Set([...form.keys()])) {
    if (!key.startsWith("vault_level:")) continue;
    const vault = key.slice("vault_level:".length);
    const values = form.getAll(key).map(String);
    const max = offer.get(vault);
    if (max === undefined) return { error: `you can't grant access to a vault called "${vault}" here` };
    if (values.length !== 1 || seen.has(vault)) return { error: `choose one level for ${vault}` };
    seen.add(vault);
    const level = values[0]!;
    if (level === "none") continue;
    if (level !== "read" && level !== "write") return { error: `${vault}: choose none, read or write` };
    if (level === "write" && max !== "write") return { error: `${vault}: you hold read there, so you can grant read at most` };
    chosen.push(`account:self:vaults:${vault}:${level}`);
  }
  if (chosen.length === 0) return { none: true };
  return { scopes: [...scopes.filter((s) => !isAccountVaultsConnectionScope(s)), ...chosen.sort()] };
}

/**
 * Skip-consent for a per-vault grant: an app that asks for the account door again (`account:vaults`) and already
 * holds a per-vault grant from this person gets that grant again, not a fresh level-less one. Covered only when the
 * stored grant has per-vault scopes and no level-less one, and holds every other scope asked for.
 */
function perVaultGrantCovering(
  db: Database,
  userId: string,
  clientId: string,
  requestedScopes: readonly string[],
): string[] | null {
  if (!requestedScopes.some(isAccountVaultsConnectionScope)) return null;
  const grant = findGrant(db, userId, clientId);
  if (!grant) return null;
  const perVault = grant.scopes.filter((s) => parsePerVaultScope(s) !== null);
  if (perVault.length === 0 || grant.scopes.some(isAccountVaultsConnectionScope)) return null;
  const granted = new Set(grant.scopes);
  const rest = requestedScopes.filter((s) => !isAccountVaultsConnectionScope(s));
  if (!rest.every((s) => granted.has(s))) return null;
  return [...rest, ...perVault];
}

function isAccountSelfRestScope(scope: string): boolean {
  return (
    scope === ACCOUNT_SELF_READ_SCOPE ||
    scope === ACCOUNT_SELF_WRITE_SCOPE ||
    scope === ACCOUNT_SELF_ADMIN_SCOPE
  );
}

/** Same `aud=account` companions of the connection grant. RFC 8707 forbids
 * mixing vault-audience scopes with `account:vaults`; it does not forbid
 * `account:self:{read,write,admin}` — they share the account audience. */
function isAccountAudienceCompanion(scope: string): boolean {
  return isAccountVaultsConnectionScope(scope) || isAccountSelfRestScope(scope) || parsePerVaultScope(scope) !== null;
}

function isNamedVaultScope(scope: string): boolean {
  const parts = scope.split(":");
  const name = parts[1];
  const verb = parts[2];
  return parts.length === 3 && parts[0] === "vault" && !!name && !!verb && VAULT_VERBS.has(verb);
}

function accountVaultsCombinedWithOtherScopes(scopes: readonly string[]): boolean {
  const has = scopes.some((s) => isAccountVaultsConnectionScope(s) || parsePerVaultScope(s) !== null);
  if (!has) return false;
  return scopes.some((s) => !isAccountAudienceCompanion(s));
}

function describeUngrantableVaultScope(
  vaultName: string,
  verb: string,
  held: readonly string[] | null,
): string {
  if (verb === "export") {
    return "Only the hub owner can grant backup export access.";
  }
  if (held === null) {
    return `You don't have access to ${vaultName}, so you can't grant ${verb} access here.`;
  }
  if (held.includes("read") && !held.includes("write")) {
    return `You have read-only access to ${vaultName}, so you can't grant ${verb} access here.`;
  }
  if (verb === "admin") {
    return `You don't have admin access to ${vaultName}, so you can't grant admin access here.`;
  }
  return `You don't have ${verb} access to ${vaultName}, so you can't grant ${verb} access here.`;
}

/**
 * Map every requested scope the signed-in user cannot grant (keyed by its
 * canonical consent display form) to a calm plain-English explanation.
 * Mirrors `capScopesToUserAuthority` so the consent screen never presents a
 * pre-checked box or an active Approve button for a write/admin elevation
 * the server will refuse (NEW-5).
 */
export function ungrantableRequestedScopes(
  db: Database,
  userId: string,
  opts: {
    userIsAdmin: boolean;
    requestedScopes: readonly string[];
    assignedVaults: readonly string[];
    validAssignedVaults: readonly string[];
    displayVault: string | null;
    /** Every assigned vault is gone and the page says so (`staleBanner`); a partly stale set has no banner. */
    staleBannerShown: boolean;
  },
): Record<string, string> {
  if (opts.userIsAdmin) return {};
  // The decision is `capScopesToUserAuthority`'s, the same cap the mint choke-point runs, so the page and the
  // server can't disagree about what this person may grant. Only the words are worked out here.
  // Dropped or narrowed (a per-vault account-door write the cap turns into read) both mean "not as asked".
  const capDrops = (scope: string) => {
    const kept = capScopesToUserAuthority(db, userId, [scope], { userIsAdmin: false });
    return !(kept.length === 1 && kept[0] === scope);
  };
  const out: Record<string, string> = {};
  for (const raw of opts.requestedScopes) {
    const displayed = canonicalConsentScope(raw, opts.displayVault);
    const parts = displayed.split(":");
    const isVaultVerb = parts.length === 3 && parts[0] === "vault" && !!parts[1] && !!parts[2];
    if (isVaultVerb && parts[1] === "<TBD>") {
      // Unnamed: the picker binds one of the person's vaults, so it is grantable if any of them allows the verb.
      const verb = parts[2] as string;
      if (opts.validAssignedVaults.length === 0 || !VAULT_VERBS.has(verb)) continue;
      if (opts.validAssignedVaults.some((v) => !capDrops(`vault:${v}:${verb}`))) continue;
      const allReadOnly = opts.validAssignedVaults.every((v) => {
        const held = vaultVerbsForUserVault(db, userId, v) ?? [];
        return held.includes("read") && !held.includes("write");
      });
      out[displayed] = allReadOnly
        ? `You have read-only access to your vaults, so you can't grant ${verb} access here.`
        : `You don't have ${verb} access to any of your vaults, so you can't grant ${verb} access here.`;
      continue;
    }
    // A stale assigned vault is already explained by `staleBanner`, when the page draws it.
    if (
      opts.staleBannerShown &&
      isVaultVerb &&
      opts.assignedVaults.includes(parts[1] as string) &&
      !opts.validAssignedVaults.includes(parts[1] as string)
    ) {
      continue;
    }
    if (capDrops(displayed)) out[displayed] = describeUngrantableScope(db, userId, displayed);
  }
  return out;
}

/** Plain words for why this person can't grant `scope` (one `capScopesToUserAuthority` drops). */
function describeUngrantableScope(db: Database, userId: string, scope: string): string {
  if (scope.toLowerCase().startsWith("account:")) return "Only the hub owner can grant account-wide access.";
  const parts = scope.split(":");
  if (parts.length === 3 && parts[0] === "vault" && parts[1] && parts[2]) {
    return describeUngrantableVaultScope(parts[1], parts[2], vaultVerbsForUserVault(db, userId, parts[1]));
  }
  return "You can grant only the access you hold.";
}

export function capScopesToUserAuthority(
  db: Database,
  userId: string,
  scopes: readonly string[],
  opts: { userIsAdmin: boolean },
): string[] {
  if (opts.userIsAdmin) return [...scopes];
  // A per-vault account-door grant above the person's current role there narrows to read when they still read it
  // (T-446), rather than losing the vault. The narrowed set is what gets recorded (it replaces the per-vault scopes),
  // so raising the role again doesn't silently bring write back.
  const narrowed = scopes.map((s) => {
    const pv = parsePerVaultScope(s);
    if (!pv || pv.level !== "write") return s;
    const verbs = vaultVerbsForUserVault(db, userId, pv.vault) ?? [];
    return !verbs.includes("write") && verbs.includes("read") ? `account:self:vaults:${pv.vault}:read` : s;
  });
  return narrowed.filter((s) => {
    // Account scopes are ACCOUNT-WIDE, and on self-host the account IS the box
    // (`account-api.ts`: "operator ≡ account ≡ box… the operator owns every
    // vault, so the ownership gate the cloud twin runs per-vault is trivially
    // satisfied here"). So `account:self:admin` reaches every vault with no
    // per-vault gate behind it.
    //
    // That makes it the one scope a non-admin must never be able to consent
    // into: an assigned user holding exactly one vault could otherwise walk
    // the public OAuth flow and mint a token with authority over ALL of them.
    // The vault-verb branch below can't catch it — it only inspects
    // `vault:<name>:<verb>` and passes everything else through — so it needs
    // its own rule, here, at the same choke-point every mint path funnels
    // through.
    //
    // Admins are unaffected: they returned above, and on self-host the admin
    // IS the account holder, so they're delegating authority they actually
    // have.
    // Account scopes are ACCOUNT-WIDE, and on self-host the account IS the
    // box. `account:self:{read,write,admin}` must never be consentable by a
    // non-owner. The one exception is the account-MCP connection grant —
    // 2-part `account:vaults` or 3-part `account:<id>:vaults` — which
    // account-MCP intersects with the caller's assignment (`resolveCoverage`).
    // Reuse `isRequestableAccountScope` rather than re-deriving the shape:
    // that helper deliberately excludes the 4-part consent-narrowed form
    // (`account:<id>:vaults:<vault>`), so a client cannot pre-narrow itself
    // by asking for it here.
    //
    // Exact-lowercase: casing variants (`Account:vaults`) fail closed, same
    // as the door-contract. Detect the family case-insensitively so
    // `ACCOUNT:self:admin` is still dropped rather than passing through to
    // the vault-verb branch.
    // A per-vault account-door grant (T-446): only at a level the person holds on that vault.
    const perVault = parsePerVaultScope(s);
    if (perVault) return (vaultVerbsForUserVault(db, userId, perVault.vault) ?? []).includes(perVault.level);
    if (s.toLowerCase().startsWith("account:")) return isRequestableAccountScope(s);
    const parts = s.split(":");
    if (parts.length !== 3 || parts[0] !== "vault") return true; // non-named — pass through
    const name = parts[1];
    const verb = parts[2];
    // The backup key (`vault:<name>:export`, 0.9.3) reads the whole vault as one download. It is not a verb a role
    // holds, so a non-owner can't consent into it, whatever vault it names.
    if (verb === "export") return false;
    if (name === undefined || verb === undefined || !VAULT_VERBS.has(verb)) return true;
    // Named vault verb requested by a non-owner: admit only if the user holds
    // it. `vaultVerbsForUserVault` returns null for an unassigned vault (drop)
    // or the held verb list — a `write` role holds [read, write, admin], a
    // `read` role holds [read] (see `vaultVerbsForRole`).
    const held = vaultVerbsForUserVault(db, userId, name);
    return held !== null && (held as readonly string[]).includes(verb);
  });
}

/**
 * The scopes this user could ADD to what the client asked for — the menu behind
 * the consent screen's "additional access" section.
 *
 * ## Why the consent screen offers anything at all
 *
 * Consent used to be approve/deny on exactly the client's request, which left
 * two dead ends. A client that requests NOTHING (scope omitted — legal in RFC
 * 6749, and common among MCP clients) got a zero-scope token: a credential that
 * looks like success and can do nothing. And a client that doesn't know to ask
 * for `account:self:*` made that authority unreachable through OAuth entirely,
 * no matter who was consenting.
 *
 * So the user picks. There's precedent — the vault verb radio picker already
 * lets an owner grant a level the client didn't request.
 *
 * ## The menu IS the cap
 *
 * Built by running the full candidate set through `capScopesToUserAuthority`,
 * the same function the mint choke-point uses, rather than by re-deriving "what
 * may this user grant". Two different answers to that question would eventually
 * disagree, and the failure mode of disagreement is offering a checkbox that
 * escalates — or one that silently does nothing when ticked.
 *
 * Nothing here is trusted at submit time regardless: the choke-point re-caps
 * whatever comes back, so a hand-crafted form gains nothing.
 */
export function grantableExtraScopes(
  db: Database,
  userId: string,
  opts: { userIsAdmin: boolean; requested: readonly string[]; vaultName?: string | undefined },
): string[] {
  const v = opts.vaultName;
  // An ask with every vault already named (a connector at `/vault/<name>/mcp`) draws no picker to bind an unnamed
  // extra, so ticking `vault:admin` there ended on "Pick a vault" (T-476): name the extras for those vaults instead.
  // An ask with an unnamed vault verb draws the picker, which binds the unnamed extras as before.
  const askedVaults = new Set(
    opts.requested.flatMap((s) => {
      const parts = s.split(":");
      return parts.length === 3 && parts[0] === "vault" && parts[1] !== "*" ? [parts[1]!] : [];
    }),
  );
  const unnamedAsked = opts.requested.some((s) => {
    const parts = s.split(":");
    return parts.length === 2 && parts[0] === "vault";
  });
  const extraVaults = v ? [v] : askedVaults.size > 0 && !unnamedAsked ? [...askedVaults] : [];
  // The picker is the only path to `account:vaults`. Offering it as an extra
  // next to the client's vault scopes hits `accountVaultsCombinedWithOtherScopes`
  // at mint — a checkbox that looks grantable and then bounces the whole
  // authorize. When the client already asked for the connection grant,
  // vault extras are still that landmine (cross-audience), but the REST
  // ladder is the same `aud=account` and is what "plus account access" means.
  const restLadder = [ACCOUNT_SELF_READ_SCOPE, ACCOUNT_SELF_WRITE_SCOPE, ACCOUNT_SELF_ADMIN_SCOPE];
  if (opts.requested.some(isAccountVaultsConnectionScope)) {
    const already = new Set(opts.requested);
    return capScopesToUserAuthority(
      db,
      userId,
      restLadder.filter((c) => !already.has(c)),
      { userIsAdmin: opts.userIsAdmin },
    );
  }
  const candidates = [
    ...(extraVaults.length > 0
      ? extraVaults.flatMap((x) => [`vault:${x}:read`, `vault:${x}:write`, `vault:${x}:admin`])
      : ["vault:read", "vault:write", "vault:admin"]),
    ...restLadder,
  ];

  // Compare both naming shapes in one canonical key space. When an admin's
  // candidate list is unnamed but the request was already narrowed to a
  // named vault, include that requested name as a display context too; the
  // shared normalizer then maps the unnamed candidate to the same key. When a
  // vault name is resolved, the ordinary context handles the reverse case
  // (unnamed request versus named candidate).
  const comparisonVaults: Array<string | undefined> = [v];
  for (const requested of opts.requested) {
    const parts = requested.split(":");
    const requestedVault = parts.length === 3 && parts[0] === "vault" ? parts[1] : undefined;
    if (requestedVault !== undefined && !comparisonVaults.includes(requestedVault)) {
      comparisonVaults.push(requestedVault);
    }
  }
  const canonicalKeys = (scope: string): string[] =>
    comparisonVaults.map((displayVault) => canonicalConsentScope(scope, displayVault));
  const already = new Set(opts.requested.flatMap(canonicalKeys));
  return capScopesToUserAuthority(
    db,
    userId,
    candidates.filter((candidate) => canonicalKeys(candidate).every((key) => !already.has(key))),
    { userIsAdmin: opts.userIsAdmin },
  );
}

/**
 * Mint an auth code and redirect to the client's redirect_uri. The SINGLE
 * mint choke-point — shared by the consent-submit path (`handleConsentSubmit`),
 * the skip-consent path (#75), and the same-hub auto-trust path (hub#312) in
 * `handleAuthorizeGet`. Caller is responsible for having already validated the
 * client + redirect_uri and for having narrowed unnamed `vault:<verb>` scopes
 * to their named form (so the cap below sees final shapes).
 *
 * This is the single choke-point for two responsibilities, so NO mint path can
 * bypass them:
 *   1. Anti-privilege-escalation cap (`capScopesToUserAuthority`): a non-owner
 *      can only delegate vault verbs they hold; un-held verbs (notably admin)
 *      are dropped. An admin-only request from a non-owner caps to EMPTY → we
 *      refuse with `invalid_scope` rather than mint a zero-scope token. EVERY
 *      auth code is minted through here, so the cap runs before every mint —
 *      even when a stale `grants` row already lists an un-held admin verb (the
 *      cap, not the grant lookup, is what blocks the mint).
 *   2. Grant recording (`recordGrant`) with the CAPPED scopes for THIS mint —
 *      so a later skip-consent flow re-entering with the same (user, client)
 *      can never replay an un-held verb. Recording is a UNION, except that a
 *      per-vault account-door choice replaces the earlier account-door scopes
 *      and, when it narrows, bumps the grant generation in the same
 *      transaction (applyAccountDoorChoice, grant-generation.ts), so a
 *      narrower choice stays narrower and nothing minted under the wider one
 *      mints again (T-446).
 *
 * Not the ONLY `recordGrant` call in this module, though: two other guarded
 * fast-path records exist — the trust-by-client_name auto-promote in
 * `pendingClientResponse` (~L585) and the auto-approve carry-over in
 * `handleAuthorizeGet` (~L895). Both are gated by
 * `!some(forcesExplicitConsent)`, so neither can record an elevated/high-risk
 * scope without explicit consent, and any mint they unlock still flows back
 * through this function's cap. So the invariant "no trusted-client shortcut
 * silently records a non-low-risk scope" holds across all paths.
 */
function giveCode(
  db: Database,
  params: AuthorizeFormParams,
  scopes: string[],
  userId: string,
  deps: OAuthDeps,
  /**
   * The ask the person just approved on the consent page (T-476): the grant keeps no vault admin for a vault this ask
   * reaches that they didn't grant this time, so an admin left unticked stops bringing the page back on every Reconnect
   * (the skip gates read the grant). Absent on every silent path, which never drops anything.
   */
  consentedAsk?: readonly string[],
): Given {
  // Anti-privesc cap at the single choke-point. Runs AFTER any narrowing the
  // callers did (unnamed `vault:admin` → `vault:<picked>:admin`), so it sees
  // the final named shapes. Hub admin (isHubAdmin) bypasses — holds admin
  // everywhere by construction.
  const userIsAdmin = isHubAdmin(db, userId);
  // RFC 9728 walk: PRM advertises un-narrowed `account:vaults`; the token
  // must carry the id-bound blanket `account:self:vaults`. Bind here at the
  // single mint choke-point so skip-consent and form-consent cannot diverge.
  const boundScopes = bindAccountVaultsScopes(scopes);
  const refused = (why: string): Given => ({ res: oauthErrorRedirect(params.redirectUri, "invalid_scope", why, params.state), scopes: [] });
  if (accountVaultsCombinedWithOtherScopes(boundScopes)) return refused("account:vaults cannot be combined with other scopes");
  const cappedScopes = capScopesToUserAuthority(db, userId, boundScopes, { userIsAdmin });
  // Dedup HERE, after the cap, at the single mint choke-point every path funnels
  // through — so the auth-code row, the JWT `scope` claim, the refresh row, the
  // token response, and the recorded grant all carry the same set.
  //
  // Three requested verbs that converge on one string used to stay three
  // strings: nothing on this path deduped (map → map → filter). A token reading
  // `vault:x:admin vault:x:admin vault:x:admin` is cosmetic, but it made the
  // scope claim hard to read and trivially wrong-looking in a bug report.
  //
  // After the cap, never before: deduping the pre-cap set would change what the
  // cap sees and could mask a dropped verb.
  const dedupedScopes = [...new Set(cappedScopes)];

  // Drop-not-refuse UX, with one hard floor: if capping leaves an EMPTY set
  // (e.g. a non-owner requested ONLY `vault:<name>:admin`, which they don't
  // hold), never mint a zero-scope token — refuse with a clear invalid_scope.
  // A request that started empty (no scopes at all) is a separate, legitimate
  // "session token only" case the consent UI supports, so we only refuse when
  // the cap itself removed every scope.
  if (cappedScopes.length === 0 && scopes.length > 0) return refused("You can grant only the access you hold on this vault.");

  // Record the grant with the CAPPED scopes (single source of truth) so
  // skip-consent re-entry can never widen back to an un-held verb.
  // T-446: a per-vault account-door grant is the person's whole choice of vaults and levels. It replaces the earlier
  // per-vault and level-less account-door scopes instead of adding to them, so a narrower choice stays narrower.
  // A refresh token or code from the earlier consent would keep the old levels, so a choice that narrows bumps the
  // grant generation (applyAccountDoorChoice): nothing minted under the wider choice mints again, in flight or not.
  // The choice, the grant write and the new code (stamped with the generation) are one synchronous transaction.
  const perVaultChoice = dedupedScopes.some((s) => parsePerVaultScope(s) !== null);
  const grantNow = deps.now?.() ?? new Date();
  const give = db.transaction(() => {
    if (perVaultChoice) applyAccountDoorChoice(db, userId, params.clientId, dedupedScopes, grantNow);
    const replaces = (scope: string) =>
      (perVaultChoice && isAccountDoorChoiceScope(scope)) ||
      (consentedAsk !== undefined &&
        isAnyVaultAdminScope(scope) &&
        !dedupedScopes.includes(scope) &&
        inReachOfAsk(scope, [...consentedAsk, ...dedupedScopes]));
    recordGrant(db, userId, params.clientId, dedupedScopes, grantNow, replaces);
    return issueAuthCode(db, {
      clientId: params.clientId,
      userId,
      redirectUri: params.redirectUri,
      scopes: dedupedScopes,
      codeChallenge: params.codeChallenge,
      codeChallengeMethod: params.codeChallengeMethod,
      now: deps.now,
    });
  });
  const { code } = giving(db, userId, give);
  return { res: codeRedirect(params, code), code, scopes: dedupedScopes };
}
/** `giveCode` where nobody is asked: the answer alone. */
const issueAuthCodeRedirect = (...args: Parameters<typeof giveCode>): Response => giveCode(...args).res;

function codeRedirect(params: AuthorizeFormParams, code: string): Response {
  const u = new URL(params.redirectUri);
  u.searchParams.set("code", code);
  if (params.state) u.searchParams.set("state", params.state);
  return redirectResponse(u.toString());
}

/**
 * Allow, for an app held to types (oauth-narrowed.ts). The same cap as any mint, then: file the grant at the vault, and
 * only once it is there, in one synchronous step, end what the app held there before and write its code. A vault that
 * doesn't take the grant, or a person who lost the access or stopped this meanwhile (`stopped`), leaves nothing granted
 * and nothing recorded.
 */
async function allowHeldToTypes(
  db: Database,
  deps: OAuthDeps,
  ask: { params: AuthorizeFormParams; client: OAuthClient; userId: string; scopes: readonly string[]; types: readonly string[]; paths: readonly string[] | null; stopped: () => boolean },
): Promise<Given | { error: CardError }> {
  const { params, client, userId, types, paths } = ask;
  const cap = () => [...new Set(capScopesToUserAuthority(db, userId, ask.scopes, { userIsAdmin: isHubAdmin(db, userId) }))];
  const scopes = cap();
  const vault = scopes[0]?.split(":")[1];
  if (!vault) return { res: oauthErrorRedirect(params.redirectUri, "invalid_scope", "You can grant only the access you hold on this vault.", params.state), scopes: [] };
  void endAppGrants(db, deps, takeAbandoned(db, deps.now?.() ?? new Date()));
  const filed = await fileAppGrant(db, deps, { clientName: client.clientName, vault, scopes, types, paths });
  if ("error" in filed) return filed;
  let ended: AppGrant[];
  let code: string;
  try {
    const give = db.transaction((): [AppGrant[], string] => {
      if (ask.stopped() || getClient(db, client.clientId)?.status !== "approved" || cap().join(" ") !== scopes.join(" ")) throw new GrantChangedError();
      const was = narrowApp(db, { userId, clientId: client.clientId, vault, scopes, types, paths }, deps.now?.() ?? new Date());
      const issued = issueAuthCode(db, {
        clientId: client.clientId,
        userId,
        redirectUri: params.redirectUri,
        scopes,
        codeChallenge: params.codeChallenge,
        codeChallengeMethod: params.codeChallengeMethod,
        narrowed: { permissions: JSON.stringify(grantPermissions(filed.id, paths)), types, paths },
        now: deps.now,
      });
      return [was, issued.code];
    });
    [ended, code] = giving(db, userId, give);
  } catch (err) {
    void endAppGrants(db, deps, [{ vault, id: filed.id }]);
    if (err instanceof GrantChangedError) return { error: "grant_failed" };
    throw err;
  }
  // not waited for: their tokens are dead at the hub, and nothing may come between this Allow and its answer
  void endAppGrants(db, deps, ended);
  return { res: codeRedirect(params, code), code, scopes };
}

/**
 * POST /oauth/authorize — handles two distinct submissions:
 *   - login form: `__action=login` with username + password. On success,
 *     create a session, set the cookie, redirect back to GET /oauth/authorize
 *     so the user lands on the consent screen.
 *   - consent submission: `__action=consent` with `approve=yes|no`. On
 *     approve, mint an auth code and redirect to the client's redirect_uri.
 *     On deny, redirect with `error=access_denied`.
 */
export async function handleAuthorizePost(
  db: Database,
  req: Request,
  deps: OAuthDeps,
): Promise<Response> {
  const form = await req.formData();
  const formCsrf = form.get(CSRF_FIELD_NAME);
  if (!verifyCsrfToken(req, typeof formCsrf === "string" ? formCsrf : null)) {
    // Same response shape for missing-cookie, missing-form-field, and mismatch
    // — we don't want to leak which side failed. The browser can recover by
    // GETting /oauth/authorize again, which mints a fresh cookie + token.
    return htmlError(
      "Invalid form submission",
      "The form's CSRF token did not match. Reload the page and try again.",
      400,
    );
  }
  // Token is already verified above; reuse the form value for re-rendering
  // any error views so the next submit keeps the same cookie/form pairing.
  const csrfToken = typeof formCsrf === "string" ? formCsrf : "";
  const action = String(form.get("__action") ?? "");
  if (action === "login") return await handleLoginSubmit(db, req, form, deps, csrfToken);
  if (action === "consent") {
    // One Allow at a time for a person and an app: a vault made or a grant filed takes a while, and what another page
    // gives meanwhile must count as given after, not before. A second press then finds the first one's answer.
    const session = findActiveSession(db, req, deps.now ?? (() => new Date()));
    if (!session || form.get("approve") !== "yes") return await handleConsentSubmit(db, req, form, deps, csrfToken);
    const clientId = String(form.get("client_id") ?? "");
    const pending: Pending = { userId: session.userId, clientId, page: pageOf(form, session.id), held: heldBy(db, session.userId, clientId) };
    pendingAllows.add(pending);
    try {
      return await inTurn(`allow ${session.userId} ${clientId}`, () => handleConsentSubmit(db, req, form, deps, csrfToken, pending));
    } finally {
      pendingAllows.delete(pending);
    }
  }
  return htmlError("Invalid form submission", "Unknown form action.", 400);
}

async function handleLoginSubmit(
  db: Database,
  req: Request,
  form: Awaited<ReturnType<Request["formData"]>>,
  deps: OAuthDeps,
  csrfToken: string,
): Promise<Response> {
  const username = String(form.get("username") ?? "");
  const password = String(form.get("password") ?? "");
  const params = paramsFromForm(form);
  // Rate-limit gate — AFTER CSRF (verified by the `handleAuthorizePost` caller)
  // and BEFORE the credential check. This `/oauth/authorize` password door had
  // NO rate-limit before; without it an attacker got an unbounded brute-force
  // channel that bypassed `/login`'s floor entirely. Two tiers, reusing the
  // SAME `loginRateLimiter` instance + the SAME `compositeKey(ip, username)`
  // scheme as `/login`, so the two password doors share ONE per-account bucket
  // (an attacker can't get 5 tries at `/login` PLUS another 5 here). The coarse
  // per-IP CEILING backstops username-rotation; the per-(ip,username) FLOOR is
  // the brute-force floor.
  const clientIp = clientIpFromRequest(req);
  const now = deps.now ? deps.now() : new Date();
  const ceiling = authIpCeilingRateLimiter.checkAndRecord(clientIp, now);
  const floor = loginRateLimiter.checkAndRecord(compositeKey(clientIp, username), now);
  if (!ceiling.allowed || !floor.allowed) {
    const retryAfterSeconds = Math.max(
      ceiling.allowed ? 0 : (ceiling.retryAfterSeconds ?? 1),
      floor.allowed ? 0 : (floor.retryAfterSeconds ?? 1),
    );
    return htmlResponse(
      renderLogin({
        params,
        csrfToken,
        errorMessage: `Too many login attempts. Try again in ${retryAfterSeconds} seconds.`,
      }),
      429,
      { "retry-after": String(retryAfterSeconds) },
    );
  }
  if (!username || !password) {
    return htmlResponse(
      renderLogin({ params, csrfToken, errorMessage: "Username and password are required." }),
      400,
    );
  }
  const user = getUserByUsername(db, username);
  if (!user) {
    return htmlResponse(
      renderLogin({ params, csrfToken, errorMessage: "Invalid credentials." }),
      401,
    );
  }
  const ok = await verifyPassword(user, password);
  if (!ok) {
    return htmlResponse(
      renderLogin({ params, csrfToken, errorMessage: "Invalid credentials." }),
      401,
    );
  }

  // Where to land after a successful sign-in: back at GET /oauth/authorize
  // with the original query string so the user resumes the OAuth flow on the
  // consent screen with full params re-validated.
  const authorizeReturnUrl = buildAuthorizeReturnUrl(params);

  // 2FA gate (hub#473 — security fix). The OAuth login POST is the MORE-common
  // sign-in path (every OAuth client: vault, notes-ui, `parachute auth login`).
  // It must enforce the second factor exactly like `/login` does: after the
  // password verifies, if the user has TOTP enrolled, do NOT mint a session.
  // Stash a pending-login whose `next` is the FULL /oauth/authorize return URL
  // (so the post-TOTP redirect resumes the OAuth flow), and render the TOTP
  // challenge. The challenge form posts to `/login/2fa` — the shared
  // completion path (`handleAdminLoginTotpPost`) — which verifies the factor,
  // mints the session, and 302s to the stored `next`. The pending-login cookie
  // is scoped `Path=/login`, so it rides the `/login/2fa` POST. Without this
  // gate a 2FA-enrolled user could obtain a full session with password ONLY.
  if (isTotpEnrolled(db, user.id)) {
    const pendingToken = createPendingLogin(user.id, authorizeReturnUrl);
    return htmlResponse(renderTotpChallenge({ next: authorizeReturnUrl, csrfToken }), 200, {
      "set-cookie": buildPendingLoginCookie(pendingToken, req),
    });
  }

  const session = createSession(db, { userId: user.id });
  recordLoginUnlock(db, session.id);
  const cookie = buildSessionCookie(session.id, Math.floor(SESSION_TTL_MS / 1000), {
    secure: isHttpsRequest(req),
  });
  return redirectResponse(authorizeReturnUrl, { "set-cookie": cookie });
}

/**
 * Build the `/oauth/authorize?...` return URL (path + query, same-origin) that
 * a successful sign-in redirects back to so the OAuth flow resumes on the
 * consent screen. Shared by the password-only path and the post-TOTP path
 * (the latter via the pending-login's `next`).
 */
function buildAuthorizeReturnUrl(params: AuthorizeFormParams): string {
  const u = new URL("/oauth/authorize", "http://placeholder");
  for (const [k, v] of Object.entries(authorizeParamsToQuery(params))) {
    u.searchParams.set(k, v);
  }
  return `${u.pathname}${u.search}`;
}

async function handleConsentSubmit(
  db: Database,
  req: Request,
  form: Awaited<ReturnType<Request["formData"]>>,
  deps: OAuthDeps,
  csrfToken: string,
  /** This Allow, for the hub to stop; none for a Deny. */
  pending?: Pending,
): Promise<Response> {
  const params = paramsFromForm(form);
  params.scope = withoutNarrowedAccountVaults(params.scope); // T-446: see isNarrowedAccountVaultsScope
  // RFC 8707 resource binding — defense-in-depth (mirror of the GET handler).
  // The consent form's hidden inputs already carry the narrowed named scopes
  // (the GET handler rewrote `parsed.scope` before rendering), but a hand-
  // crafted POST could re-supply an unnamed `vault:read` alongside the
  // `resource` field. Re-narrow here so the minted token is always named +
  // correctly-audienced regardless of what the form body claims. Same
  // semantics as the GET path: only when `resource` resolves to one of our
  // MCP resources — per-vault (narrow + name) or root (drop foreign scopes,
  // picker still names); no-op otherwise (manual-pick path unchanged).
  let rootNarrowedToEmpty = false;
  const boundOrigins = resolveBoundOrigins(deps);
  const boundVault = resolveResourceVault(params.resource, boundOrigins);
  if (boundVault) {
    params.scope = narrowResourceVaultScopes(
      params.scope.split(" ").filter((s) => s.length > 0),
      boundVault,
    ).join(" ");
  } else if (isRootMcpResource(params.resource, boundOrigins)) {
    const preNarrow = params.scope.split(" ").filter((s) => s.length > 0);
    const narrowed = narrowRootMcpScopes(preNarrow);
    rootNarrowedToEmpty = preNarrow.length > 0 && narrowed.length === 0;
    params.scope = narrowed.join(" ");
  }
  const approve = String(form.get("approve") ?? "") === "yes";
  const sessionId = parseSessionCookie(req.headers.get("cookie"));
  const session = sessionId ? findSession(db, sessionId) : null;
  if (!session) {
    // Session expired between login and consent submit. Send back to login. The types a person was picking from, and
    // the folders beside them, aren't the app's ask: after the sign-in they start at the first page again, "Only some types" ticked.
    return htmlResponse(
      renderLogin({
        params: form.get("types_of") !== null ? { ...params, types: null, paths: null, onlyTypes: true } : params,
        csrfToken,
        errorMessage: "Your session expired — please sign in again.",
      }),
      401,
    );
  }
  const client = getClient(db, params.clientId);
  if (!client) {
    // Same shape as the GET handler — see the comment there. Reaching
    // this branch on the consent POST means the client_id was deleted
    // between render and submit (vanishingly rare) or the form was
    // hand-crafted; the recovery affordance is still the right answer
    // for both cases.
    return unknownClientResponse(params.clientId, params.redirectUri, deps);
  }
  const notApproved = (made?: string) =>
    htmlError(
      "App not yet approved",
      `This client_id is registered but has not been approved. Sign in as admin and approve at /admin/approve-client/${client.clientId}, or send the link to your hub operator.${made ? ` The vault "${made}" was made for this app, and nothing was granted.` : ""}`,
      403,
    );
  if (client.status !== "approved") {
    // Defensive: consent only renders for approved clients, so a non-approved
    // status here means the row was unapproved between render and submit (or
    // the form was hand-crafted). The approve UI requires a known authorize
    // URL to round-trip via `return_to`, which we don't reconstruct here —
    // surface the static error pointing at the web approval path (the
    // canonical recovery post-#277; rc.19 retired the CLI mention from
    // every browser-visible surface so the path advertised here matches
    // what the unauth GET-on-pending page now shows).
    return notApproved();
  }
  try {
    requireRegisteredRedirectUri(client, params.redirectUri);
  } catch {
    return htmlError(
      "Redirect mismatch",
      "The redirect_uri does not match any URI registered for this app.",
      400,
    );
  }
  if (rootNarrowedToEmpty) {
    return oauthErrorRedirect(
      params.redirectUri,
      "invalid_scope",
      "none of the requested scopes are usable at the root MCP resource",
      params.state,
    );
  }
  if (!approve) {
    // Heard at once, not after an Allow of this page that is still waiting for a vault: that one gives nothing now.
    // What an Allow has given already is ended where access is ended, not here.
    const page = pageOf(form, session.id);
    if (page !== null) {
      const now = (deps.now?.() ?? new Date()).getTime();
      answers(db, now).denied.set(page, { at: now });
      for (const p of pendingAllows) if (p.page === page) p.stopped = "page_used";
    }
    return oauthErrorRedirect(
      params.redirectUri,
      "access_denied",
      "user denied the authorization request",
      params.state,
    );
  }
  /** The new vault this press made, or its first press did. */
  let madeNow: string | undefined;
  /** What a second press of this page will be answered with. */
  let answer: Answer | undefined;
  /** Why this Allow may give nothing any more, if so. */
  const stopped = (): CardError | undefined => {
    if (pending) stopIfTakenBack(db, pending);
    return pending?.stopped;
  };
  /** `name` when it is a vault made for this app that no app was ever given: left behind by an Allow that failed. */
  const leftBehind = (name: string | undefined): string | undefined =>
    name &&
    listVaultNames((deps.loadServicesManifest ?? readServicesManifest)()).includes(name) &&
    vaultsMadeFor(db, session.userId, client.clientId).some((v) => v.name === name && !v.given)
      ? name
      : undefined;
  const pickedVaultLeft = () => {
    const pick = String(form.get("vault_pick") ?? "");
    return leftBehind(pick === VAULT_PICK_NEW ? madeNow : pick);
  };
  const noLongerApproved = (): Response | null => {
    const made = pickedVaultLeft();
    const now = getClient(db, client.clientId);
    return !now ? unknownClientResponse(params.clientId, params.redirectUri, deps, made) : now.status !== "approved" ? notApproved(made) : null;
  };
  const answered = ({ res, code, scopes: gives }: Given): Response => {
    if (!code) return res;
    const reached = vaultsReached(gives);
    if (answer) Object.assign(answer, { given: { code, location: res.headers.get("location")! }, reached });
    for (const a of answers(db, (deps.now?.() ?? new Date()).getTime()).presses.values())
      if (a !== answer && a.userId === session.userId && a.clientId === client.clientId && overlap(a.reached, reached)) a.over = true;
    return res;
  };
  // The page again, in answer to this post, saying why nothing was granted and keeping what was chosen. Nothing of it
  // goes through the address, which the app writes: an app can't pick a vault for the person or make up an error.
  // A vault left behind (`leftBehind`), by this Allow or an earlier try that is picked by name, is said and starts picked:
  // nobody should find it unexplained. "A new vault" that wasn't made stays just that, also when the name typed is one
  // this app has already: that one has things in it, and the person asked for an empty one.
  // `pick`: no error; the person asked to pick types, and the page lists that vault's.
  const cardAgain = (error: CardError | { pickIn: { vault: string; unnamable: number }; scopes: readonly string[]; types: readonly string[]; held: { types: readonly string[]; paths: readonly string[] | null } | null }): Response => {
    const pick = String(form.get("vault_pick") ?? "");
    const made = pickedVaultLeft();
    // drawing the page approves a pending app; one unapproved while this Allow ran stays so
    const gone = noLongerApproved();
    if (gone) return gone;
    if (answer && typeof error === "string") answer.failed = error;
    if (typeof error !== "string") {
      // held to folders before, it is offered the same ones again: picking types never drops them unsaid
      const folders = error.held?.paths ?? null;
      const ask = { ...paramsFromForm(form), scope: error.scopes.join(" "), types: error.types.join(" "), ...(folders ? { paths: folders.join(" ") } : {}) };
      return authorizePage(db, new Request(new URL(buildAuthorizeReturnUrl(ask), req.url).href, { headers: req.headers }), deps, {
        pickIn: error.pickIn, pick: "", newVault: "", scopes: error.scopes, extras: [], types: error.held?.types ?? [], paths: folders ?? [], onlyTypes: true,
      });
    }
    const boxes = form.getAll("granted_scope").flatMap((v) => String(v).split(" ")).filter(Boolean);
    return authorizePage(db, new Request(new URL(buildAuthorizeReturnUrl(paramsFromForm(form)), req.url).href, { headers: req.headers }), deps, {
      error,
      ...(form.get("types_of") !== null ? { pickIn: { vault: String(form.get("types_of")), unnamable: Number(form.get("types_unnamable")) || 0 } } : {}),
      pick: made ?? pick,
      ...(made ? { madeVault: made } : {}),
      newVault: String(form.get("new_vault") ?? "").slice(0, 64),
      scopes: String(form.get("granted_scope_present") ?? "") === "1" ? boxes : null,
      extras: form.getAll("extra_scope").map(String),
      types: form.getAll("granted_type").map(String),
      paths: form.getAll("granted_path").map(String),
      anyFolder: form.get("any_folder") === "1",
      onlyTypes: form.get("only_types") === "1",
    });
  };
  // A second press of a page gets the first one's answer, while that can be used; a page is good for one.
  const press = pressOf(form, session.id);
  if (press !== null) {
    const now = deps.now?.() ?? new Date();
    const { presses, denied } = answers(db, now.getTime());
    const before = presses.get(press);
    const spent = denied.has(pageOf(form, session.id)!) || before?.over;
    if (!spent && before?.given && codeStillOut(db, before.given.code, now)) return redirectResponse(before.given.location);
    madeNow = before?.made;
    // its code was used or taken back, or the vault it made was given or removed since
    if (spent || before?.given || (madeNow && !leftBehind(madeNow))) return cardAgain("page_used");
    if (before && madeNow) return cardAgain(before.failed);
    // new, or it failed and made nothing: tried (again)
    const mine: Answer = before ?? { at: 0, userId: session.userId, clientId: client.clientId, reached: { all: false, named: new Set() }, failed: "grant_failed" };
    mine.at = now.getTime();
    presses.set(press, mine);
    answer = mine;
  }
  let scopes = params.scope.split(" ").filter((s) => s.length > 0);
  // Scopes the USER ticked in the "additional access" section — access the
  // client didn't request but the consenting user chose to grant. Unioned in
  // here so everything downstream (the non-requestable check just below, the
  // named-scope narrowing, and the cap at the mint choke-point) treats them
  // exactly like requested scopes. They get no special trust: a hand-crafted
  // POST can name anything it likes and `capScopesToUserAuthority` still drops
  // whatever the user doesn't hold.
  const extraScopes = form
    .getAll("extra_scope")
    .map((v) => String(v))
    .filter((v) => v.length > 0 && !isNarrowedAccountVaultsScope(v));

  // Per-scope consent (granular approval). The consent screen renders one
  // checkbox per REQUESTED scope, so a user can approve the notes access an
  // app needs while declining the account-wide admin it also asked for —
  // rather than facing an all-or-nothing choice that pushes people to approve
  // things they don't want.
  //
  // Squarely within OAuth: RFC 6749 §3.3 says the AS MAY issue a token with a
  // narrower scope than requested, and the token response's `scope` tells the
  // client what it actually got. Google, GitHub and Slack all ship this.
  //
  // Honoured whenever the page drew the boxes (`granted_scope_present=1`, see
  // below), even with none ticked: that is the denial further down. A
  // programmatic POST (or an older cached consent page) that sends neither the
  // marker nor any `granted_scope` keeps the previous approve-everything-
  // requested behaviour, so no scripted flow breaks.
  // One box may carry several wire forms that read the same (space-separated). `granted_scope_present` says the page
  // drew the boxes (T-476): then only what is ticked is granted, even nothing, which is the denial below. Without it
  // (a programmatic POST, an older page), the fallback above holds.
  // The ask as the page drew it, named forms only (an unnamed verb is bound to the picked vault, which the granted
  // scopes name): the vaults this consent speaks for, whatever the person ticks (review round 3).
  const askedHere = scopes.filter((sc) => sc.split(":").length !== 2 || !sc.startsWith("vault:"));
  const grantedFields = form
    .getAll("granted_scope")
    .flatMap((v) => String(v).split(" "))
    .filter((v) => v.length > 0);
  const boxesShown = String(form.get("granted_scope_present") ?? "") === "1";
  if (boxesShown || grantedFields.length > 0) {
    const kept = new Set(grantedFields);
    scopes = scopes.filter((sc) => kept.has(sc));
  }

  if (extraScopes.length > 0) {
    scopes = [...new Set([...scopes, ...extraScopes])];
  }
  params.scope = scopes.join(" ");

  // Declining everything is a real choice, but it must not mint an empty
  // token: a zero-scope credential looks like success and can do nothing,
  // which is the failure mode this whole area keeps producing. Treat it as
  // the denial it is, using the OAuth error the client already handles.
  if (approve && scopes.length === 0) {
    // Unless the page drew nothing ticked (admin or account-wide alone, T-476 pre.3): Approve as drawn there was never
    // a choice to decline, it is a box not yet ticked. Parachute's app asks for one vault's admin alone when the person
    // presses Manage, and sending it away denied left Manage unusable. The same page comes back, saying nothing was
    // ticked; nothing is granted until the person ticks.
    if (String(form.get("drawn_unticked") ?? "") === "1") {
      // the request as the page was drawn for it (the form's own params; GET narrows them again), marked for the banner
      const again = `${buildAuthorizeReturnUrl(paramsFromForm(form))}&nothing_ticked=1`;
      return new Response(null, { status: 303, headers: { location: again } });
    }
    return oauthErrorRedirect(
      params.redirectUri,
      "access_denied",
      "No permissions were granted — every requested scope was declined.",
      params.state,
    );
  }
  // Defense-in-depth (#96). The GET handler already rejects non-requestable
  // scopes before consent renders, but a hand-crafted POST could carry one
  // anyway — block it here too.
  const blockedHere = findNonRequestableScopes(scopes);
  if (blockedHere.length > 0) {
    return oauthErrorRedirect(
      params.redirectUri,
      "invalid_scope",
      `requested scopes are not available via the public authorization endpoint: ${blockedHere.join(", ")}`,
      params.state,
    );
  }
  // An app that asked for types gets those the person left ticked, of the ones it asked for, and nothing beside them.
  let types: string[] | null = null;
  if (params.types != null) {
    const problem = appTypesProblem(client, params.types, scopes, deps, typesListProblem);
    if (problem) return htmlError("Access not allowed", `${problem}.`, 400);
    const asked = askedTypes(params.types);
    const ticked = [...new Set(form.getAll("granted_type").map(String))];
    if (ticked.some((t) => !asked.includes(t))) return htmlError("Access not allowed", "This app didn't ask for one of these types.", 400);
    if (ticked.length === 0) return cardAgain("types_none");
    if (ticked.length > MAX_TYPES) return cardAgain("types_many");
    types = ticked;
  }
  // The same for the folders it asked for beside them (S15). In the app's order: a record it makes with no path goes in the first.
  // Folders the page to pick types from kept from last time (`types_of`) are the person's own: they may let them go.
  let paths: string[] | null = null;
  if (params.paths != null && !(form.get("types_of") !== null && form.get("any_folder") === "1")) {
    const problem = pathsAskProblem(params.paths, params.types);
    if (problem) return htmlError("Access not allowed", `${problem}.`, 400);
    const asked = askedPaths(params.paths);
    const ticked = new Set(form.getAll("granted_path").map(String));
    if ([...ticked].some((f) => !asked.includes(f))) return htmlError("Access not allowed", "This app didn't ask for one of these folders.", 400);
    if (ticked.size === 0) return cardAgain("paths_none");
    paths = asked.filter((f) => ticked.has(f));
  }
  // The person holds an app that asked for no types to some of them: the page comes back with the vault's to pick from,
  // as if the app had asked for them all, and nothing is granted yet. Checked before a vault could be made below.
  const pickTypes = types === null && form.get("only_types") === "1";
  if (pickTypes) {
    if (isParachutesOwn(client, deps)) return htmlError("Access not allowed", "Parachute's own apps aren't held to types.", 400);
    scopes = typedLevels(scopes);
    if (typedScopesProblem(scopes)) return cardAgain("types_level");
    const pick = form.get("vault_pick");
    if (unnamedVaultVerbs(scopes).length > 0 && pick === VAULT_PICK_ACCOUNT) return cardAgain("types_pick_vault");
    if (unnamedVaultVerbs(scopes).length > 0 && pick === VAULT_PICK_NEW) return cardAgain("types_new_vault");
  }
  // Multi-user Phase 2 PR 2: non-admin users are pinned to a list of one
  // or more vaults via `user_vaults`. The consent screen renders the
  // picker narrowed to that list and any named scopes (`vault:<name>:
  // <verb>`) requested by the client must target a vault in the list.
  // The server-side defense here refuses any mint where the user's
  // submission disagrees, so a hand-crafted POST or a misbehaving SPA
  // can't bypass the narrowing. First admin (admin posture) keeps the
  // existing picker-as-source-of-truth behavior (empty `assignedVaults`).
  const userIsAdmin = isHubAdmin(db, session.userId);
  const sessionUser = getUserById(db, session.userId);
  const assignedVaults: string[] = userIsAdmin ? [] : (sessionUser?.assignedVaults ?? []);
  const isPinned = assignedVaults.length > 0;
  // By design: the resource-bound re-narrow above does NOT check the bound
  // vault exists in services.json for the admin path — admin (isPinned=false)
  // can already consent to any vault via the manual picker, so the asymmetry
  // (named-scope mint against a possibly-missing vault) is deliberate, not an
  // oversight. Non-admins still hit the assignment + stale-vault defenses below.

  // Zero-vault non-admin gate (Phase 2 PR 2 reviewer fold). A non-admin
  // user with no `user_vaults` rows is a known-but-not-yet-assigned
  // posture — they can sign in to /account/, change their password, and
  // see the home page, but they have no vaults to authorize against.
  // Block any vault-scoped consent at the submit boundary so an OAuth
  // client can't trick them into minting a token: an empty `vault_scope`
  // claim is the admin "unrestricted" sentinel (see `vaultScopeForUser`),
  // and we must keep that sentinel reserved for true admins. Non-vault
  // scopes (`scribe:transcribe`, etc.) still consent normally — only
  // `vault:...` scopes are gated here. The defense pairs with the GET-
  // path same-hub-auto-trust gate below (which falls through to the
  // consent render that would otherwise show the picker).
  if (!userIsAdmin && assignedVaults.length === 0) {
    const submittedScopes = params.scope.split(" ").filter((s) => s.length > 0);
    const hasVaultScope = submittedScopes.some((s) => {
      if (s === "vault:read" || s === "vault:write" || s === "vault:admin") return true;
      const parts = s.split(":");
      return parts.length === 3 && parts[0] === "vault" && parts[2] && VAULT_VERBS.has(parts[2]);
    });
    if (hasVaultScope) {
      return htmlError(
        "No vaults assigned",
        "vault_scope_mismatch: you have no assigned vaults on this hub yet, so you can't authorize an app for vault access. Ask the hub admin to assign you at least one vault via /admin/users, then try again.",
        400,
      );
    }
  }

  // Vault picker (Q1 of the vault-config-and-scopes design): an unnamed
  // `vault:<verb>` scope is ambiguous about which vault it grants access to.
  // Force the operator to pick before the JWT is minted, then rewrite the
  // unnamed scope to `vault:<picked>:<verb>` so vault's strict per-resource
  // enforcement (Phase 1) sees a name it can match against the URL.
  const unnamedVerbs = unnamedVaultVerbs(scopes);
  if (unnamedVerbs.length > 0) {
    const pickedVault = String(form.get("vault_pick") ?? "").trim();
    if (!pickedVault) {
      return htmlError(
        "Pick a vault",
        "This app requested vault access without naming a vault. Pick which vault to grant access to and try again.",
        400,
      );
    }
    if (pickedVault === VAULT_PICK_ACCOUNT && types) {
      return htmlError("Pick a vault", "An app held to some types reaches one vault. Pick which.", 400);
    }
    if (pickedVault === VAULT_PICK_NEW) {
      // A vault of the app's own (BYOP §3.6), for the hub's owner. Made before anything is granted: if it can't be, the
      // page comes back and nothing is.
      if (!userIsAdmin || !deps.createVault) return htmlError("Pick a vault", "Only the hub's owner can make a vault here.", 403);
      const name = String(form.get("new_vault") ?? "").trim();
      const problem = await makeVaultFor(db, deps, name, session.userId, client.clientId, {
        stopped: () => stopped() !== undefined || getClient(db, client.clientId)?.status !== "approved",
        made: (late) => {
          if (answer) Object.assign(answer, { made: name, ...(late ? { late } : {}), reached: { all: false, named: new Set([name]) }, failed: "grant_failed" });
        },
      });
      if (problem) {
        // there after all: the vault an Allow of this app gave up on. Said, as if it had been in time. Not one that was
        // in time: its own page said so, and this one asks for an empty vault.
        const late = [...answers(db, (deps.now?.() ?? new Date()).getTime()).presses.values()].some((a) => a.late && a.made === name && !a.given && a.userId === session.userId && a.clientId === client.clientId);
        if (late) madeNow = name;
        return cardAgain(pending?.stopped ?? problem);
      }
      madeNow = name;
      // making it took a while: the app may have been unapproved meanwhile
      const gone = noLongerApproved();
      if (gone) return gone;
      scopes = narrowVaultScopes(scopes, name);
    } else if (pickedVault === VAULT_PICK_ACCOUNT) {
      // Whole-account sentinel. Not a vault name (colon is outside the
      // charset). A zero-vault non-admin cannot mint this — they have
      // nothing to cover. Friends with assignments can: account-MCP
      // intersects Bearer coverage with assignment.
      if (!userIsAdmin && assignedVaults.length === 0) {
        return htmlError(
          "No vaults assigned",
          "vault_scope_mismatch: you have no assigned vaults on this hub yet, so you can't authorize an app for vault access. Ask the hub admin to assign you at least one vault via /admin/users, then try again.",
          400,
        );
      }
      scopes = replaceUnnamedVaultScopesWithAccountVaults(scopes).filter(
        (s) => !isNamedVaultScope(s),
      );
    } else {
      const manifest = (deps.loadServicesManifest ?? readServicesManifest)();
      const validNames = listVaultNames(manifest);
      if (!validNames.includes(pickedVault)) {
        // Stale-assignment branch (hub#284, generalized Phase 2 PR 2). The
        // user is consenting via an assignment that points at a vault no
        // longer in services.json. The new copy names the actual condition
        // (assignment removed) and points at the admin remediation surface.
        //
        // The check fires when the picked vault is in the user's assigned
        // list — narrows the special-case to the "user is consenting via
        // a now-stale assignment" shape rather than swallowing every
        // Unknown-vault. A hand-crafted POST naming a never-existed vault
        // still hits the generic branch.
        if (isPinned && assignedVaults.includes(pickedVault)) {
          return htmlError(
            "Assigned vault was removed",
            `Your assigned vault "${pickedVault}" is no longer registered on this hub. Ask the hub admin to reassign you to an existing vault via /admin/users, then try again.`,
            400,
          );
        }
        return htmlError(
          "Unknown vault",
          `vault "${pickedVault}" is not registered on this host.`,
          400,
        );
      }
      // Server-side defense: non-admin user submitted a vault that's not in
      // their assigned list. The picker rendered as narrowed, so a UI-path
      // user couldn't reach this — but a hand-crafted form bypassing the
      // narrowed input lands here. Refuse the mint instead of silently
      // overwriting; the explicit error tells the operator the assignment
      // is load-bearing.
      if (isPinned && !assignedVaults.includes(pickedVault)) {
        return htmlError(
          "Vault assignment mismatch",
          `vault_scope_mismatch: the picked vault "${pickedVault}" is not in your vault assignment. Ask the hub admin to update your assignment, or pick a vault shown on the consent screen.`,
          400,
        );
      }
      // hub#689's owner verb-widening selector is GONE (retired 2026-07-30).
      //
      // It was one radio applied to every requested verb, so a multi-verb request
      // could not survive it: `vault:read vault:write vault:admin` with the
      // selector's admin default rewrote to `vault:admin` three times. Observed
      // live by an external team — a read-only research agent was simply not
      // expressible, because both agents got admin or neither ran.
      //
      // Worse, it now CONTRADICTS per-scope consent (#804): a user unchecks
      // write and admin, and this block rewrote their surviving `vault:read`
      // back to admin. The checkboxes said read-only; the token said admin.
      //
      // Both of the selector's jobs are covered elsewhere now:
      //   - downgrade → uncheck the scope row (per-scope consent)
      //   - upgrade   → tick it in the additional-access list, which
      //                 `grantableExtraScopes` builds through the SAME cap the
      //                 mint uses, so it can't offer more than the user holds
      //
      // A stale `verb_select` from a cached consent page is now simply ignored,
      // which fails NARROWER — it mints what was requested and checked. That's
      // the safe direction for an unread field.
      scopes = narrowVaultScopes(scopes, pickedVault);
    }
  }

  // Server-side defense for named-vault scopes (`vault:<name>:<verb>`) too.
  // A non-admin user can't request scope against any vault outside their
  // assignment list — same invariant as the picker check above, applied
  // to scopes that arrived already-named (e.g. a client that knows the
  // user's vault and asked for `vault:bob:read` directly). Admin posture
  // (`isPinned === false`) skips this check.
  if (isPinned) {
    const mismatched: string[] = [];
    for (const s of scopes) {
      const parts = s.split(":");
      if (
        parts.length === 3 &&
        parts[0] === "vault" &&
        parts[1] &&
        parts[2] &&
        VAULT_VERBS.has(parts[2]) &&
        !assignedVaults.includes(parts[1])
      ) {
        mismatched.push(s);
      }
    }
    if (mismatched.length > 0) {
      return htmlError(
        "Vault assignment mismatch",
        `vault_scope_mismatch: requested scopes ${mismatched.join(", ")} target a vault outside your assignment.`,
        400,
      );
    }

    // Stale-assignment defense (hub#284, generalized Phase 2 PR 2). A
    // named scope shaped `vault:<assigned>:<verb>` passes the mismatch
    // check above but points at a vault that no longer exists in
    // services.json. Minting a token here would silently issue scope
    // against a vault the resource server can't find — the user thinks
    // consent succeeded but the subsequent API calls fail with no
    // actionable signal. Refuse the mint and surface the same admin-
    // remediation hint the GET path's banner uses.
    const namedStaleScopes: string[] = [];
    for (const s of scopes) {
      const parts = s.split(":");
      if (
        parts.length === 3 &&
        parts[0] === "vault" &&
        parts[1] !== undefined &&
        parts[2] &&
        VAULT_VERBS.has(parts[2]) &&
        assignedVaults.includes(parts[1])
      ) {
        namedStaleScopes.push(s);
      }
    }
    if (namedStaleScopes.length > 0) {
      // Only consult the manifest when there's something to check — keeps
      // the no-vault-scope hot path off-disk for the common admin flows.
      const manifest = (deps.loadServicesManifest ?? readServicesManifest)();
      const validNames = listVaultNames(manifest);
      // Collect the stale vault names embedded in the named scopes.
      const staleNames = new Set<string>();
      for (const s of namedStaleScopes) {
        const parts = s.split(":");
        if (parts[1] !== undefined && !validNames.includes(parts[1])) {
          staleNames.add(parts[1]);
        }
      }
      if (staleNames.size > 0) {
        const exemplar = [...staleNames][0];
        return htmlError(
          "Assigned vault was removed",
          `Your assigned vault "${exemplar}" is no longer registered on this hub. Ask the hub admin to reassign you to an existing vault via /admin/users, then try again.`,
          400,
        );
      }
    }
  }

  // The grant is recorded (or extended) INSIDE issueAuthCodeRedirect with the
  // CAPPED scopes — the single mint choke-point owns both the anti-privesc cap
  // and the recordGrant so no path can record an un-held verb. UNION semantics
  // there (except the account door's per-vault choice, which replaces the
  // earlier one) mean a subset re-flow still matches a prior grant, and an admin-only
  // request from a non-owner caps to empty → refused (no zero-scope token).
  // (#75 skip-consent depends on this recording.)
  // Consent per vault (T-446): the levels the person chose replace the level-less account-door grant.
  if (scopes.some(isAccountVaultsConnectionScope)) {
    const manifest = (deps.loadServicesManifest ?? readServicesManifest)();
    const offer = perVaultOffer(db, session.userId, userIsAdmin, assignedVaults, listVaultNames(manifest));
    const applied = applyPerVaultLevels(scopes, form, offer);
    if ("error" in applied) return htmlError("Vault access not allowed", `vault_scope_mismatch: ${applied.error}.`, 400);
    if ("none" in applied) {
      // Every vault at none is a choice too: drop the earlier account-door choice from the grant and bump the grant
      // generation (applyAccountDoorChoice), in one step, so nothing minted under it mints again and the next plain
      // ask shows the page instead of replaying the old levels.
      const noneAt = deps.now?.() ?? new Date();
      const userId = session.userId;
      const end = db.transaction(() => {
        applyAccountDoorChoice(db, userId, params.clientId, [], noneAt);
        if (findGrant(db, userId, params.clientId)) recordGrant(db, userId, params.clientId, [], noneAt, isAccountDoorChoiceScope);
      });
      giving(db, userId, end);
      return oauthErrorRedirect(
        params.redirectUri,
        "access_denied",
        "No vault was granted — every vault was left at none.",
        params.state,
      );
    }
    scopes = applied.scopes;
  }

  if (pickTypes) {
    // only what the person may grant there, so nobody reads the type names of a vault they don't reach
    const levels = [...new Set(capScopesToUserAuthority(db, session.userId, scopes, { userIsAdmin }))];
    const vault = vaultOf(levels);
    if (!vault) return oauthErrorRedirect(params.redirectUri, "invalid_scope", "You can grant only the access you hold on this vault.", params.state);
    const has = await vaultTypes(db, deps, vault);
    if (!has) return cardAgain("types_unknown");
    if (has.names.length === 0) return cardAgain(has.unnamable ? "types_unnamable" : "types_empty");
    return cardAgain({ pickIn: { vault, unnamable: has.unnamable }, scopes: levels, types: has.names, held: lastHeldTo(db, session.userId, client.clientId, vault) });
  }
  if (answer) answer.reached = vaultsReached(scopes);
  // checked again as a grant that has to be filed first is recorded
  const why = stopped();
  if (why) return cardAgain(why);
  if (types) {
    const allowed = await allowHeldToTypes(db, deps, { params, client, userId: session.userId, scopes, types, paths, stopped: () => stopped() !== undefined });
    return "error" in allowed ? cardAgain(pending?.stopped ?? allowed.error) : answered(allowed);
  }
  return answered(giveCode(db, params, scopes, session.userId, deps, askedHere));
}

/**
 * POST /oauth/authorize/approve — operator-driven inline approval of a
 * pending DCR client (closes #208). The cross-origin SPA case the
 * same-origin DCR auto-approve (#199, #200) doesn't cover: an SPA on a
 * different origin can't ride the cookie path during DCR, so its
 * freshly-registered client_id lands `pending` and the operator hits
 * "App not yet approved" on /oauth/authorize. This endpoint flips that
 * client to `approved` in one click and redirects back into the OAuth flow.
 *
 * Three-belt security model. All three must pass:
 *
 *   1. Valid CSRF token (double-submit cookie). Defends against a malicious
 *      cross-origin POST that rides the session cookie's SameSite=Lax.
 *      Token was minted at GET render time and embedded in the form.
 *   2. Active operator session (`findActiveSession`). The operator must be
 *      logged into this hub from the browser submitting the form — no
 *      session means no operator authority to approve anything.
 *   3. Origin/Referer matches a hub-bound origin (`isSameOriginRequest`).
 *      Same shape as the DCR auto-approve gate (#199, #200, #245): a same-
 *      origin POST proves the form was rendered by *this hub*, not a forged
 *      page. Bound origins include issuer + loopback + tailnet hostname
 *      (#245); pre-#245 was issuer-only and rejected legitimate operator
 *      paths from loopback / tailnet.
 *
 * `return_to` validation: the form embeds the original authorize URL so
 * the post-approve redirect lands the operator back on `/oauth/authorize`
 * with the now-approved client. We refuse anything that doesn't start with
 * `/oauth/authorize?` — open-redirect defense, plus a hand-crafted form
 * trying to use this endpoint as a generic redirect-after-approve gadget
 * shouldn't succeed at smuggling an off-path target.
 */
export async function handleApproveClientPost(
  db: Database,
  req: Request,
  deps: OAuthDeps,
): Promise<Response> {
  const form = await req.formData();
  const formCsrf = form.get(CSRF_FIELD_NAME);
  if (!verifyCsrfToken(req, typeof formCsrf === "string" ? formCsrf : null)) {
    return htmlError(
      "Invalid form submission",
      "The form's CSRF token did not match. Reload the page and try again.",
      403,
    );
  }
  const session = findActiveSession(db, req, deps.now ?? (() => new Date()));
  if (!session) {
    return htmlError(
      "Sign in required",
      "You must be signed in to this hub to approve an app. Sign in and try again.",
      401,
    );
  }
  const bound = resolveBoundOrigins(deps);
  if (!isSameOriginRequest(req, bound)) {
    // Diagnostic: log the headers we saw + the bound set so an operator
    // chasing a rejection on a real deploy can see exactly what didn't
    // match. The same-origin check is the most opaque CSRF gate — without
    // this log, a misconfigured hub_settings.hub_origin or a proxy
    // stripping Origin/Referer produces a flat 403 with no way to debug.
    // Headers logged are non-sensitive (Origin/Referer/Host are public);
    // the bound set is hub's own configuration. Body content not logged.
    console.warn(
      `[oauth] approve POST same-origin check failed. headers: origin=${JSON.stringify(req.headers.get("origin"))} referer=${JSON.stringify(req.headers.get("referer"))} host=${JSON.stringify(req.headers.get("host"))} xff-host=${JSON.stringify(req.headers.get("x-forwarded-host"))} xff-proto=${JSON.stringify(req.headers.get("x-forwarded-proto"))}. bound origins: ${JSON.stringify(bound)}`,
    );
    return htmlError(
      "Cross-origin request rejected",
      "The approve form must be submitted from this hub's own origin.",
      403,
    );
  }
  const clientId = String(form.get("client_id") ?? "");
  if (!clientId) {
    return htmlError("Invalid form submission", "Missing client_id.", 400);
  }
  const client = getClient(db, clientId);
  if (!client) {
    return htmlError("Unknown application", "This client_id is not registered with this hub.", 404);
  }

  // Deny branch (hub#390): RFC 6749 §4.1.2.1 — when the resource owner
  // denies an access request, the AS bounces back to the client's
  // redirect_uri with `error=access_denied` (+ original state). Validate
  // redirect_uri against the client's registered URIs to prevent open
  // redirect via a hand-crafted form; refuse with 400 if it doesn't match.
  // Deny does NOT mutate the client row — the client stays `pending` and
  // the operator can revisit later from /admin/permissions or re-trigger
  // OAuth from the calling app.
  //
  // The decision default is `"approve"` — that covers both back-compat
  // (older forms that don't carry the field at all) AND any unexpected
  // value (e.g. `decision="garbage"`). The reasoning: only the literal
  // string `"deny"` triggers the destructive-from-the-client's-perspective
  // path; everything else is treated as the safe, prior behavior. A user
  // can't accidentally land on the error redirect by clicking a malformed
  // button.
  const decision = String(form.get("decision") ?? "approve");
  if (decision === "deny") {
    const denyRedirectUri = String(form.get("redirect_uri") ?? "");
    if (!denyRedirectUri || !client.redirectUris.includes(denyRedirectUri)) {
      return htmlError(
        "Invalid form submission",
        "The redirect_uri does not match any URI registered for this app.",
        400,
      );
    }
    const stateRaw = form.get("state");
    const denyState = typeof stateRaw === "string" && stateRaw.length > 0 ? stateRaw : undefined;
    // `new URL()` could in principle throw if a legacy code path bypassed
    // `isValidRedirectUri` at registration and wrote a non-http(s) URI.
    // Current DCR enforces validity at write time, so this catch is
    // belt-and-suspenders, but cost is near-zero.
    let target: URL;
    try {
      target = new URL(denyRedirectUri);
    } catch {
      return htmlError(
        "Invalid form submission",
        "The registered redirect_uri for this app is not a valid URL.",
        400,
      );
    }
    target.searchParams.set("error", "access_denied");
    target.searchParams.set("error_description", "The user denied the authorization request.");
    if (denyState !== undefined) target.searchParams.set("state", denyState);
    return redirectResponse(target.toString());
  }

  // Approve branch (default — also the back-compat path for any form that
  // doesn't carry an explicit `decision` field). Validate return_to BEFORE
  // the DB mutation: if an authenticated operator submits a hand-crafted
  // form with a bad return_to, we refuse without committing the client to
  // `approved`. Practical risk is low (all three belts already passed),
  // but ordering matters — validate, then mutate.
  const returnTo = String(form.get("return_to") ?? "");
  if (!isSafeAuthorizeReturnTo(returnTo)) {
    return htmlError(
      "Invalid form submission",
      "The return_to value is not a hub-relative /oauth/authorize URL.",
      400,
    );
  }
  approveClient(db, clientId);
  return redirectResponse(returnTo);
}

/**
 * The load-bearing open-redirect guard, shared by every hub `return_to` gate.
 * A safe hub-relative target is a SINGLE-slash root-relative path: same-origin
 * to the hub, no scheme, no `//host` scheme-relative escape. Empty string is
 * rejected.
 *
 * This is the same-origin core that `isSafeAuthorizeReturnTo` (OAuth-resume)
 * builds on, and that broader same-origin gates (the agent-grant OAuth
 * callback's `returnTo`) reuse directly — they need to return the operator to
 * a `/admin/...` page, not specifically `/oauth/authorize`. Single source of
 * truth for "is this an open redirect?" on return-to: its same-origin core is
 * `isSameOriginPath` (same-origin-path.ts), which sign-in's `next` shares.
 */
export function isSafeHubReturnTo(value: string): boolean {
  // A path on this hub only (`isSameOriginPath`): no scheme, no `//`, no backslash (`/\host` is `//host` to a
  // browser), no control characters.
  if (!isSameOriginPath(value)) return false;
  // Reject `..` traversal sequences — literal AND percent-encoded (`%2e%2e`),
  // since redirectToReturn's `new URL()` parse decodes them before emitting the
  // path. They stay same-origin but a target that walks the path tree is never a
  // legitimate return-to and lets a crafted value reach an unexpected hub path.
  // (`/oauth/authorize?…` callers never carry `..`, so this is free for them.)
  if (value.includes("..")) return false;
  let decoded: string;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    return false; // malformed percent-encoding → reject rather than guess
  }
  return !decoded.includes("..");
}

/**
 * Validate a form-submitted `return_to` value. Must be a hub-relative URL
 * (no scheme, no double-slash) targeting `/oauth/authorize` with a query
 * string — anything else is either an open-redirect attempt or a misuse of
 * the endpoint. Empty string is rejected (the form always supplies one).
 *
 * Exported so the SPA approve-client endpoint (`handleApproveClient` in
 * admin-clients.ts) can apply the same gate when echoing a `return_to` back
 * to the caller — workstream D. Single helper = single shape of "what's a
 * valid OAuth-resume target?" for the whole hub.
 */
export function isSafeAuthorizeReturnTo(value: string): boolean {
  // Same-origin open-redirect guard first (shared single source of truth)…
  if (!isSafeHubReturnTo(value)) return false;
  // …then the authorize-specific path constraint: the OAuth flow re-enters
  // via GET /oauth/authorize?<original-params>; anything off-path is a misuse.
  return value.startsWith("/oauth/authorize?");
}

function paramsFromForm(form: Awaited<ReturnType<Request["formData"]>>): AuthorizeFormParams {
  return {
    clientId: String(form.get("client_id") ?? ""),
    redirectUri: String(form.get("redirect_uri") ?? ""),
    responseType: String(form.get("response_type") ?? "code"),
    scope: String(form.get("scope") ?? ""),
    codeChallenge: String(form.get("code_challenge") ?? ""),
    codeChallengeMethod: String(form.get("code_challenge_method") ?? "S256"),
    state: (form.get("state") as string | null) ?? null,
    resource: (form.get("resource") as string | null) ?? null,
    types: oneParam(form.getAll("types")),
    paths: oneParam(form.getAll("paths")),
    onlyTypes: form.get("only_types") === "1",
  };
}

/**
 * The id the hub gives a consent page as it draws it: new each time, and signed for this session (whose id only the
 * browser and the hub know) and this ask, so an id from anywhere else is none.
 */
function pageIdOf(sessionId: string, params: AuthorizeFormParams, nonce = randomBytes(16).toString("base64url")): string {
  // whether "Only some types" is ticked is the person's, not the ask's
  const ask = JSON.stringify([nonce, authorizeParamsToQuery({ ...params, onlyTypes: false })]);
  return `${nonce}.${createHmac("sha256", sessionId).update(ask).digest("base64url")}`;
}

/** The id of the page this was sent from; null when that isn't the hub's. */
function pageOf(form: Awaited<ReturnType<Request["formData"]>>, sessionId: string): string | null {
  const id = String(form.get("page_id") ?? "");
  return id === pageIdOf(sessionId, paramsFromForm(form), id.split(".")[0]) ? id : null;
}

/**
 * One press of Allow, as one value: the page's id (`pageIdOf`), with all the page sent. The same page pressed twice
 * gives the same; a page drawn again for the very same address, or with another choice on it, does not. The app writes
 * the address, so nothing in it can tell the two apart. Null for a form whose page id isn't the hub's.
 */
function pressOf(form: Awaited<ReturnType<Request["formData"]>>, sessionId: string): string | null {
  if (pageOf(form, sessionId) === null) return null;
  return createHash("sha256").update(JSON.stringify([...form].map(([k, v]) => [k, String(v)]))).digest("hex");
}

function authorizeParamsToQuery(p: AuthorizeFormParams): Record<string, string> {
  const q: Record<string, string> = {
    client_id: p.clientId,
    redirect_uri: p.redirectUri,
    response_type: p.responseType,
    scope: p.scope,
    code_challenge: p.codeChallenge,
    code_challenge_method: p.codeChallengeMethod,
  };
  if (p.state) q.state = p.state;
  // Round-trip the RFC 8707 resource indicator through the login redirect so
  // the resource-bound narrowing survives a sign-in (it re-enters GET
  // /oauth/authorize with the original params).
  if (p.resource) q.resource = p.resource;
  if (p.types != null) q.types = p.types;
  if (p.paths != null) q.paths = p.paths;
  if (p.onlyTypes) q.only_types = "1";
  return q;
}

// --- /oauth/token ----------------------------------------------------------

/**
 * Extract a presented client_secret from either the `Authorization: Basic`
 * header (RFC 6749 §2.3.1 preferred) or the form-body `client_secret`. If
 * both are present, the header wins — the spec says clients SHOULD use one
 * mechanism per request; when they don't, picking deterministically (header
 * = the more-secure form, harder to log accidentally than a body field)
 * keeps the auth gate predictable.
 *
 * Returns `{ clientId, clientSecret }` so callers can cross-check the body's
 * `client_id` against the header's. RFC §2.3.1 doesn't explicitly require
 * matching, but a mismatch is a client bug we shouldn't paper over.
 *
 * Returns null secret when no credential was presented at all.
 */
function extractClientCredentials(
  req: Request,
  form: Awaited<ReturnType<Request["formData"]>>,
): { headerClientId: string | null; clientSecret: string | null } {
  const auth = req.headers.get("authorization");
  // RFC 7235 §2.1 — auth-scheme is case-insensitive ("Basic" / "basic" / "BASIC").
  if (auth && /^basic\s+/i.test(auth)) {
    try {
      const decoded = atob(auth.replace(/^basic\s+/i, "").trim());
      const colon = decoded.indexOf(":");
      if (colon >= 0) {
        // RFC 6749 §2.3.1 mandates form-encoding the basic-auth values
        // (because client_id may legitimately contain `:`). Decode them
        // back so a client that registered the spec-correct way works.
        const headerClientId = decodeURIComponent(decoded.slice(0, colon));
        const clientSecret = decodeURIComponent(decoded.slice(colon + 1));
        return { headerClientId, clientSecret };
      }
    } catch {
      // Malformed base64 → treat as no header credential, fall through to
      // form body. The auth gate will reject if the client is confidential
      // and didn't also send a body secret.
    }
  }
  const bodySecret = form.get("client_secret");
  return {
    headerClientId: null,
    clientSecret: typeof bodySecret === "string" && bodySecret.length > 0 ? bodySecret : null,
  };
}

/**
 * 401 response shape for token-endpoint client-auth failures. WWW-Authenticate
 * declares Basic per RFC 6749 §5.2 + RFC 7235 — it tells a compliant client
 * "this endpoint accepts Basic auth" so it can retry with credentials.
 */
function clientAuthFailure(description: string): Response {
  return jsonResponse({ error: "invalid_client", error_description: description }, 401, {
    "www-authenticate": 'Basic realm="hub"',
  });
}

/**
 * Gate the per-grant handlers behind RFC 6749 §3.2.1 client authentication.
 * Public clients (clientSecretHash == null) pass through unchanged — PKCE
 * already binds their auth-code redemption. Confidential clients must
 * present a matching client_secret via Basic header or form body.
 *
 * Returns null on success; a 401 Response on failure for the caller to
 * return directly.
 */
function authenticateClient(
  client: OAuthClient,
  req: Request,
  form: Awaited<ReturnType<Request["formData"]>>,
  bodyClientId: string,
): Response | null {
  if (!client.clientSecretHash) return null; // public client: no secret required
  const { headerClientId, clientSecret } = extractClientCredentials(req, form);
  if (!clientSecret) {
    return clientAuthFailure("client_secret required for confidential client");
  }
  // If the Basic header was used, its client_id must match the body's —
  // RFC 6749 §3.2.1 says the auth identifies the client; a body claiming
  // a different client_id is a bug or an attempt to confuse the gate.
  if (headerClientId !== null && headerClientId !== bodyClientId) {
    return clientAuthFailure("authorization header client_id does not match request body");
  }
  if (!verifyClientSecret(client, clientSecret)) {
    return clientAuthFailure("client_secret mismatch");
  }
  return null;
}

/**
 * POST /oauth/token — supports `authorization_code` + `refresh_token`.
 * Confidential clients (registered with a client_secret) must authenticate
 * via the Authorization: Basic header or a form-body `client_secret` per
 * RFC 6749 §2.3.1; public clients (PKCE-only) need no client_secret because
 * PKCE already binds the redemption. Errors return the RFC 6749 §5.2 shape:
 * 400/401 + `{error, error_description}`.
 */
export async function handleToken(db: Database, req: Request, deps: OAuthDeps): Promise<Response> {
  let form: Awaited<ReturnType<Request["formData"]>>;
  try {
    form = await req.formData();
  } catch {
    // Not a form body (a client posting JSON, say). Without this the throw leaves the handler: no refusal log
    // line, and Bun's listener answers with its development error page (stack, source, paths) when NODE_ENV is
    // unset, as the hub's own unit runs it. RFC 6749 §5.2: invalid_request.
    const res = jsonResponse(
      { error: "invalid_request", error_description: TOKEN_BODY_NOT_FORM },
      400,
    );
    await logRefusedToken(new URLSearchParams(), res, tokenLogOrigins(deps));
    return res;
  }
  let res: Response;
  try {
    res = await dispatchToken(db, req, form, deps);
  } catch (err) {
    await logRefusedToken(form, new Response(null, { status: 500 }), tokenLogOrigins(deps));
    throw err;
  }
  if (res.status < 200 || res.status > 299) await logRefusedToken(form, res, tokenLogOrigins(deps));
  return res;
}

async function dispatchToken(
  db: Database,
  req: Request,
  form: Awaited<ReturnType<Request["formData"]>>,
  deps: OAuthDeps,
): Promise<Response> {
  const grantType = String(form.get("grant_type") ?? "");
  if (grantType === "authorization_code")
    return await handleTokenAuthorizationCode(db, req, form, deps);
  if (grantType === "refresh_token") return await handleTokenRefresh(db, req, form, deps);
  return jsonResponse(
    {
      error: "unsupported_grant_type",
      error_description: `grant_type "${grantType}" is not supported`,
    },
    400,
  );
}

async function handleTokenAuthorizationCode(
  db: Database,
  req: Request,
  form: Awaited<ReturnType<Request["formData"]>>,
  deps: OAuthDeps,
): Promise<Response> {
  const code = String(form.get("code") ?? "");
  const clientId = String(form.get("client_id") ?? "");
  const redirectUri = String(form.get("redirect_uri") ?? "");
  const codeVerifier = String(form.get("code_verifier") ?? "");
  if (!code || !clientId || !redirectUri || !codeVerifier) {
    return jsonResponse(
      { error: "invalid_request", error_description: "missing required parameter" },
      400,
    );
  }
  const client = getClient(db, clientId);
  if (!client) {
    return jsonResponse({ error: "invalid_client", error_description: "unknown client_id" }, 401);
  }
  if (client.status !== "approved") return pendingClientJson(client.clientId, deps.issuer);
  const authFailure = authenticateClient(client, req, form, clientId);
  if (authFailure) return authFailure;
  let redeemed: ReturnType<typeof redeemAuthCode>;
  try {
    redeemed = redeemAuthCode(db, { code, clientId, redirectUri, codeVerifier, now: deps.now });
  } catch (err) {
    return mapAuthCodeError(err);
  }
  // Scope-validation gate (cli#71). Reject any requested scope that the
  // issuer never declared — `FIRST_PARTY_SCOPES` ∪ each module's `module.json`
  // `scopes.defines`. Per RFC 6749 §5.2: `error: "invalid_scope"`. We add
  // `invalid_scopes: [...]` as an extension field so clients can report the
  // exact culprits without re-parsing the description string.
  const declared = (deps.loadDeclaredScopes ?? loadDeclaredScopes)();
  const unknown = findUnknownScopes(redeemed.scopes, declared);
  if (unknown.length > 0) {
    return jsonResponse(
      {
        error: "invalid_scope",
        error_description: `unknown scopes: ${unknown.join(", ")}`,
        invalid_scopes: unknown,
      },
      400,
    );
  }
  const requestResource = (form.get("resource") as string | null) ?? null;
  const audienceResolution = resolveTokenResourceAudience(
    requestResource,
    namedVaultScopeNames(redeemed.scopes),
    resolveBoundOrigins(deps),
    inferAudience(redeemed.scopes),
  );
  if ("errorResponse" in audienceResolution) return audienceResolution.errorResponse;
  const audience = audienceResolution.audience;
  // An app held to types: its tokens carry the stored permissions, and its key is the grant's name (oauth-narrowed.ts).
  const permissions = redeemed.permissions === null ? undefined : storedPermissions(redeemed.permissions);
  const grantId = permissions?.grant;
  if (redeemed.permissions !== null && typeof grantId !== "string") {
    return jsonResponse({ error: "invalid_grant", error_description: "this authorization can't be used here; authorize again" }, 400);
  }
  try {
    // The write stamp (ROADMAP 0.9.1): an approved app is a key named for its client, one per grant (refresh
    // family), so the vault stamps its writes `via key:<name>`. Named before signing; the family's key gets it.
    let access!: Awaited<ReturnType<typeof signAccessToken>>;
    let refresh!: ReturnType<typeof signRefreshToken>;
    for (let attempt = 1; ; attempt++) {
      const appKeyName = typeof grantId === "string" ? grantId : nextKeyName(db, { subject: null, user_id: redeemed.userId, client_id: redeemed.clientId, created_via: "oauth_refresh" });
      const appKey = appKeyClaims(db, keyClaim(appKeyName, "app"), redeemed.clientId);
      access = await signAccessToken(db, {
        sub: redeemed.userId,
        scopes: redeemed.scopes,
        audience,
        clientId: redeemed.clientId,
        issuer: deps.issuer,
        ...("key" in appKey || permissions ? { extraClaims: { ...appKey, ...(permissions ? { permissions } : {}) } } : {}),
        // vault_scope claim — Phase 2 per-user vault pin (Phase 1 had a single
        // `assigned_vault` column; Phase 2 PR 2 generalized to `assigned_vaults`
        // via `user_vaults`). Non-empty list for non-admin users with at least
        // one assigned vault; empty for first-admin (unrestricted sentinel).
        // Zero-vault non-admin is also empty by `vaultScopeForUser`, but the
        // OAuth flow refuses to mint a vault-scoped token for them upstream
        // (see the zero-vault gate in `handleConsentSubmit` + the same-hub
        // auto-trust posture check), so we never reach here with that user
        // posture. The narrowing in `handleConsentSubmit` already rewrote
        // `vault:<verb>` → `vault:<assigned>:<verb>`, so the auth code's
        // scopes are pre-aligned; this claim is the explicit "owned vaults"
        // signal PR 5 consumes downstream.
        vaultScope: vaultScopeForUser(db, redeemed.userId),
        now: deps.now,
      });
      // Phase 1 (#212) registry exemption: code-grant access tokens piggyback
      // on the paired refresh token's `tokens` row (they share `jti` by
      // design). We don't write a separate access-token row — revocation acts
      // on the shared jti / family, and the 15-min access TTL bounds the
      // window before per-jti re-validation is needed. A separate per-jti
      // access-token row would double registry write volume on every OAuth
      // grant + every refresh rotation; not worth the trade today.
      try {
        refresh = signRefreshToken(db, {
          jti: access.jti,
          userId: redeemed.userId,
          clientId: redeemed.clientId,
          scopes: redeemed.scopes,
          ...("key" in appKey ? { keyName: appKeyName } : {}),
          ...(redeemed.permissions !== null ? { permissions: redeemed.permissions, types: redeemed.grantTypes ?? [], paths: redeemed.grantPaths } : {}),
          // Re-read from the code's row after signing: a narrowing that landed meanwhile has bumped the generation
          // (and left this code behind unless the new choice covers it), so nothing is inserted or returned.
          artifactGeneration: () => authCodeGeneration(db, code),
          now: deps.now,
        });
        break;
      } catch (err) {
        // Another grant took the predicted name between signing and recording: nothing was kept; sign again.
        if (err instanceof KeyNameTakenError && attempt < 5 && !permissions) continue;
        throw err;
      }
    }
    const services = buildServicesCatalog(
      (deps.loadServicesManifest ?? readServicesManifest)(),
      deps.issuer,
      redeemed.scopes,
    );
    const vault = singleVaultName(redeemed.scopes);
    return jsonResponse({
      access_token: access.token,
      token_type: "Bearer",
      expires_in: ACCESS_TOKEN_TTL_SECONDS,
      refresh_token: refresh.token,
      scope: redeemed.scopes.join(" "),
      ...(vault ? { vault } : {}),
      services,
    });
  } catch (err) {
    if (err instanceof VaultNameReservedError || err instanceof GrantChangedError || err instanceof MemberAdminError)
      return jsonResponse({ error: "invalid_grant", error_description: err.message }, 400);
    throw err;
  }
}

async function handleTokenRefresh(
  db: Database,
  req: Request,
  form: Awaited<ReturnType<Request["formData"]>>,
  deps: OAuthDeps,
): Promise<Response> {
  const refreshToken = String(form.get("refresh_token") ?? "");
  const clientId = String(form.get("client_id") ?? "");
  const requestResource = (form.get("resource") as string | null) ?? null;
  if (!refreshToken || !clientId) {
    return jsonResponse(
      { error: "invalid_request", error_description: "missing required parameter" },
      400,
    );
  }
  const client = getClient(db, clientId);
  if (!client) {
    return jsonResponse({ error: "invalid_client", error_description: "unknown client_id" }, 401);
  }
  if (client.status !== "approved") return pendingClientJson(client.clientId, deps.issuer);
  const authFailure = authenticateClient(client, req, form, clientId);
  if (authFailure) return authFailure;
  const row = findRefreshToken(db, refreshToken);
  if (!row) {
    return jsonResponse(
      { error: "invalid_grant", error_description: "refresh_token not found" },
      400,
    );
  }
  if (row.clientId !== clientId) {
    return jsonResponse({ error: "invalid_grant", error_description: "client_id mismatch" }, 400);
  }
  // Refresh-token rows always have a non-null user_id (the caller's hub
  // user). Post-v6 the column is nullable to accommodate non-OAuth mints
  // (operator/cli mints), but those rows have no `refresh_token_hash` so
  // `findRefreshToken` can't return them. Defensive: surface a clean
  // invalid_grant if a hand-crafted row shows up here without a user.
  if (!row.userId) {
    return jsonResponse(
      { error: "invalid_grant", error_description: "refresh_token has no associated user" },
      400,
    );
  }
  const refreshUserId: string = row.userId;
  const now = deps.now?.() ?? new Date();
  if (row.revokedAt) return await refreshRevokedRow(db, row, deps, now, requestResource);
  if (now.getTime() > new Date(row.expiresAt).getTime()) {
    return jsonResponse(
      { error: "invalid_grant", error_description: "refresh_token expired" },
      400,
    );
  }
  return await rotateAndRespond(db, row, deps, now, requestResource);
}

/**
 * A refresh token presented after its row was revoked: the one-generation grace window, else reuse detection
 * (revoke the family, invalid_grant). Also where a refresh lands that lost the race to its own rotation.
 * `now` must be read at the time of this decision, after the row was found revoked, never a clock from before an
 * await: a sibling's `revoked_at` later than a stale `now` reads as outside the window and ends the family.
 */
async function refreshRevokedRow(
  db: Database,
  row: RefreshTokenRow,
  deps: OAuthDeps,
  now: Date,
  requestResource: string | null,
): Promise<Response> {
  // Replay of an already-rotated refresh token. Per RFC 6819 §5.2.2.3 the
  // working assumption is theft — the legitimate client received a new
  // refresh token at the prior rotation, so anyone presenting the old one
  // either lost a race or stole it (the case we must defend against).
  //
  // ONE-GENERATION GRACE WINDOW (hub#685). Benign concurrent/retried
  // refreshes — a multi-tab SPA, a bfcache/stale-tab resume, a network
  // retry — legitimately present the *just-rotated* token a moment after
  // it rotated. To avoid forcing those real clients to re-login, we let
  // through the SINGLE immediately-previous token, and ONLY it, for
  // ~REFRESH_GRACE_MS. The grace case rotates the live tip and converges
  // the replaying client onto the current token; it does NOT mint a
  // second live token into a forked lineage.
  //
  // The window is narrow ON PURPOSE — both conditions must hold:
  //   (a) WINDOW: this row was revoked within the last REFRESH_GRACE_MS.
  //   (b) IMMEDIATE-PREDECESSOR: this row's recorded successor (rotated_to)
  //       IS the family's single live refresh row. That proves it's the
  //       direct parent of the current tip — not an older ancestor (whose
  //       successor is itself revoked) and not a sibling fork.
  //
  // HARD SECURITY INVARIANT: anything outside (a)∧(b) — an OLDER/ancestor
  // token, any replay past the window, a family with zero or multiple live
  // tips (already a theft-revoked or forked family) — falls through to the
  // unchanged zero-tolerance path: revokeFamily + invalid_grant. The grace
  // window NEVER tolerates more than the one immediate predecessor, and
  // never beyond REFRESH_GRACE_MS.
  const live = liveFamilyRefreshRows(db, row.familyId, now);
  const revokedAtMs = new Date(row.revokedAt!).getTime(); // both callers pass a revoked row
  const withinWindow =
    now.getTime() - revokedAtMs <= REFRESH_GRACE_MS && now.getTime() >= revokedAtMs;
  const tip = live.length === 1 ? live[0]! : null;
  const isImmediatePredecessor =
    tip !== null && row.rotatedTo !== null && row.rotatedTo === tip.jti;
  if (withinWindow && isImmediatePredecessor && tip) {
    // Benign replay of the immediate predecessor. Rotate the live tip and
    // hand the client the new pair — it converges on the current lineage
    // (single live token preserved), no family revocation. Equivalent to
    // what the client would have received had it presented the tip itself.
    return await rotateAndRespond(db, tip, deps, now, requestResource, false);
  }
  // Genuine theft (or a too-late replay): revoke every descendant so the
  // attacker can't keep refreshing, and force re-authorization.
  const grant = grantOfRow(db, row);
  if (revokeFamily(db, row.familyId, now) > 0 && grant) await endAppGrants(db, deps, [grant]);
  return jsonResponse(
    { error: "invalid_grant", error_description: "refresh_token revoked" },
    400,
  );
}

/** The refresh row stopped being live between its read and the rotation; the transaction rolls back. */
class RefreshRowNotLiveError extends Error {}

/**
 * Rotate a single live refresh-token row: revoke it, mint + insert a new
 * access + refresh pair bound to the same family, and link old→new
 * (`rotated_to`) so a future grace-window check can identify the direct
 * predecessor (hub#685). Returns the spec-shaped token response.
 *
 * Both call sites pass a row that is live at the moment they read it: the
 * normal path passes the presented (non-revoked) token; the grace path
 * passes the family's single live tip. It may stop being live during the
 * signing await (a sibling rotation, a narrowing): then nothing is written
 * and the request is judged as a replay, on a fresh clock. A narrowing
 * that bumps the grant generation also refuses the mint (GrantChangedError). Used for both so the benign-replay
 * client receives exactly what a direct refresh of the tip would yield.
 */
async function rotateAndRespond(
  db: Database,
  row: RefreshTokenRow,
  deps: OAuthDeps,
  now: Date,
  requestResource: string | null,
  /** A row that stopped being live before it rotated goes through the replay path once (not again from there). */
  replayIfNotLive = true,
): Promise<Response> {
  const refreshUserId = row.userId ?? "";
  // Mint the access token *before* opening the rotation transaction. JWT
  // signing is async (jose returns a Promise) and bun:sqlite's
  // `db.transaction()` is sync — running async work inside the closure
  // would silently break atomicity. Once we have the JWT, the UPDATE
  // (revoke old) + INSERT (mint new refresh row) + link (rotated_to) commit
  // or roll back as a unit, so a mid-rotation crash can't
  // dead-old-without-replacement (#107).
  // A refresh row has no separate authorization artifact to consult. Its
  // final named vault scopes are the resource binding already baked into the
  // grant, so the audience derives from the row itself. A `resource` that
  // doesn't match is ignored, never refused (resolveRefreshAudience).
  const audienceResolution = resolveRefreshAudience(
    requestResource,
    namedVaultScopeNames(row.scopes),
    [...resolveBoundOrigins(deps), ...(deps.knownIssuers?.() ?? [])],
    inferAudience(row.scopes),
  );
  if (audienceResolution.ignored) {
    console.warn(
      `[oauth] refresh ignored its resource (${audienceResolution.ignored}); the grant's own audience kept: client=${clientIdLogPrefix(row.clientId)} resource=${resourceLogShape(requestResource, tokenLogOrigins(deps))}`,
    );
  }
  const audience = audienceResolution.audience;
  // An app held to types: what is stored goes into the next token whole, and the same text stays beside its refresh
  // token (oauth-narrowed.ts). Not read here: a limit this release doesn't know is for the vault to refuse, not for the
  // hub to drop. What isn't a claim at all mints nothing.
  const permissions = row.permissions === null ? undefined : storedPermissions(row.permissions);
  const until = row.permissions === null ? undefined : narrowedUntil(db, row.familyId);
  if (permissions === null || until === null || (until && until <= now)) {
    return jsonResponse({ error: "invalid_grant", error_description: "this authorization has ended; authorize again" }, 400);
  }
  try {
    // The write stamp: the grant keeps its one key through rotation, so its writes keep its name.
    const familyKey = row.familyId ? familyKeyName(db, row.familyId) : null;
    const appKey = familyKey ? appKeyClaims(db, keyClaim(familyKey, "app"), row.clientId) : {};
    const access = await signAccessToken(db, {
      sub: refreshUserId,
      scopes: row.scopes,
      audience,
      clientId: row.clientId,
      issuer: deps.issuer,
      ...("key" in appKey || permissions ? { extraClaims: { ...appKey, ...(permissions ? { permissions } : {}) } } : {}),
      // vault_scope claim — re-derived from the user's *current*
      // `assigned_vaults` at refresh time (not snapshotted onto the refresh-
      // token row). An admin who changes a user's vault assignments between
      // mint and refresh sees the new value on the next refresh; existing
      // access tokens carry their original claim until their 15-minute TTL
      // elapses. Same posture as the design's "OAuth issuer reads
      // `assigned_vaults` at mint time, not at session-creation time" pin.
      vaultScope: vaultScopeForUser(db, refreshUserId),
      now: deps.now,
    });
    let refresh: ReturnType<typeof signRefreshToken>;
    try {
      refresh = db.transaction(() => {
        // Only a row that is still live rotates. The row was read before the await above, and in that gap a
        // narrower consent may have revoked its family (or a sibling refresh rotated it). Then mint nothing
        // here: no new refresh row into an ended family (the catch below decides as for a replay). The grant
        // generation check inside signRefreshToken is the second gate: a narrowing that left this row behind
        // refuses the mint even if the row is still live.
        const rotated = db
          .prepare("UPDATE tokens SET revoked_at = ? WHERE jti = ? AND revoked_at IS NULL")
          .run(now.toISOString(), row.jti);
        if (rotated.changes === 0) throw new RefreshRowNotLiveError();
        const minted = signRefreshToken(db, {
          jti: access.jti,
          userId: refreshUserId,
          clientId: row.clientId,
          scopes: row.scopes,
          familyId: row.familyId,
          ...(row.permissions !== null && until ? { permissions: row.permissions, notAfter: until } : {}),
          // The rotated row's generation, read now (after the await), not the copy read before it: a narrowing that
          // covers this family moved it to the new generation; one that doesn't left it behind.
          artifactGeneration: () => refreshRowGeneration(db, row.jti),
          now: deps.now,
        });
        // Link old→new so the grace-window check (hub#685) can tell the
        // immediate predecessor apart from an older ancestor on replay.
        linkRotation(db, row.jti, access.jti);
        return minted;
      })();
    } catch (err) {
      // Concurrent rotation: a sibling refresh of the same row already
      // committed and ours collides on the `tokens.jti` PRIMARY KEY (or any
      // other INSERT-time DB error). Surface a clean `invalid_grant` 400 —
      // RFC 6749 §5.2 — instead of letting the SQLite error bubble as a 500
      // (#108). The transaction is already rolled back at this point, so
      // the row's revoked_at is unchanged for the losing request.
      if (err instanceof RefreshRowNotLiveError) {
        // Nothing was written. Decide as for a replay of the now-revoked row: a sibling's rotation within the
        // grace window converges on its tip; a row whose family was ended (no successor) gets invalid_grant.
        // The grace window is judged on the clock read NOW, not this request's `now` from before its await: a
        // sibling that rotated meanwhile stamped `revoked_at` with its own, later clock, and judging that against
        // our stale `now` read it as "revoked in the future", outside the window, and ended the whole family
        // (round 6: about 6% of simultaneous double refreshes).
        const current = replayIfNotLive ? findTokenRowByJti(db, row.jti) : null;
        if (current?.revokedAt) return await refreshRevokedRow(db, current, deps, deps.now?.() ?? new Date(), requestResource);
        return jsonResponse({ error: "invalid_grant", error_description: "refresh_token revoked" }, 400);
      }
      if (err instanceof GrantChangedError) {
        // The person narrowed this app's account-door choice while this rotation was signing: nothing was written.
        return jsonResponse({ error: "invalid_grant", error_description: err.message }, 400);
      }
      if (err instanceof RefreshTokenInsertError) {
        return jsonResponse(
          { error: "invalid_grant", error_description: "refresh_token rotation conflict" },
          400,
        );
      }
      throw err;
    }
    const services = buildServicesCatalog(
      (deps.loadServicesManifest ?? readServicesManifest)(),
      deps.issuer,
      row.scopes,
    );
    const vault = singleVaultName(row.scopes);
    return jsonResponse({
      access_token: access.token,
      token_type: "Bearer",
      expires_in: ACCESS_TOKEN_TTL_SECONDS,
      refresh_token: refresh.token,
      scope: row.scopes.join(" "),
      ...(vault ? { vault } : {}),
      services,
    });
  } catch (err) {
    if (err instanceof VaultNameReservedError || err instanceof MemberAdminError)
      return jsonResponse({ error: "invalid_grant", error_description: err.message }, 400);
    throw err;
  }
}

// --- /oauth/revoke ---------------------------------------------------------

/**
 * POST /oauth/revoke — RFC 7009 token revocation.
 *
 * Accepts `token` + optional `token_type_hint` (`refresh_token` or
 * `access_token`) form-encoded. Authenticates the client (confidential
 * clients via `client_secret`; public clients pass through with PKCE-style
 * client_id-only auth, same gate as the token endpoint).
 *
 * Lookup strategy: try the refresh-token-hash first when the hint is
 * `refresh_token` or absent (the common case — clients usually revoke
 * refresh tokens), then fall back to JWT decode + jti lookup for access
 * tokens. JWT decode here is unverified-decode of the payload only; we
 * just need the jti to find the row. A signature check would be
 * ceremonial — if the row exists we own it; if it doesn't, we return 200
 * anyway per spec.
 *
 * Response: 200 with empty body on success OR when the token is unknown
 * (RFC 7009 §2.2 — "the authorization server responds with HTTP status
 * code 200 [...] or if the client submitted an invalid token"). We
 * intentionally don't surface "found vs not-found" so a caller probing
 * with random strings can't enumerate live tokens.
 *
 * A revoke that ends a live row of the calling client also trims the
 * (user, client) grant to the vault scopes its other live tokens still hold
 * (RFC 7009 §2.1; `releaseGrantScopes`, T-476), so the consent page shows
 * again for what the app gave back. Rotation's revokes don't trim.
 *
 * Closes #73.
 */
export async function handleRevoke(
  db: Database,
  req: Request,
  deps: OAuthDeps,
): Promise<Response> {
  const form = await req.formData();
  const token = String(form.get("token") ?? "");
  const hint = String(form.get("token_type_hint") ?? "");
  const bodyClientId = String(form.get("client_id") ?? "");
  if (!token || !bodyClientId) {
    return jsonResponse(
      { error: "invalid_request", error_description: "missing required parameter" },
      400,
    );
  }
  const client = getClient(db, bodyClientId);
  if (!client) {
    return jsonResponse({ error: "invalid_client", error_description: "unknown client_id" }, 401);
  }
  const authFailure = authenticateClient(client, req, form, bodyClientId);
  if (authFailure) return authFailure;

  // Lookup. Hint is advisory per RFC 7009 §2.1 — clients that get it wrong
  // still expect revocation to succeed, so we always try both shapes.
  const now = new Date();
  let row = hint === "access_token" ? null : findRefreshToken(db, token);
  if (!row) {
    const jti = unverifiedJtiOf(token);
    if (jti) row = findTokenRowByJti(db, jti);
    if (!row && hint === "access_token" && !row) {
      // hint said access_token but the JWT didn't decode; check
      // refresh-token shape as a last resort.
      row = findRefreshToken(db, token);
    }
  }
  if (row && row.clientId !== client.clientId) {
    // RFC 7009 §2.1: revocation must be authenticated to the same client
    // the token was issued to. A different client presenting a valid
    // token is invalid_grant; we collapse it to 200 to avoid existence
    // disclosure to unrelated clients.
    return new Response(null, { status: 200 });
  }
  if (row && !row.revokedAt) {
    // RFC 7009 §2.1: revoking a refresh token may also end the authorization grant behind it. The grant keeps only
    // the vault scopes a live token of this (user, client) still holds, so a scope the app gave back is asked for
    // again (T-476, `releaseGrantScopes`). Only a row this revoke ended: one already revoked changes nothing.
    // An app held to types has no remembered consent to trim; its grant at the vault ends instead.
    const target = row;
    const grant = grantOfRow(db, target);
    const ended = db.transaction(() => {
      const did = revokeTokenByJti(db, target.jti, now);
      if (did && target.userId && !grant) releaseGrantScopes(db, target.userId, target.clientId, target.scopes, now);
      return did;
    })();
    if (ended && grant) await endAppGrants(db, deps, [grant]);
  }
  return new Response(null, { status: 200 });
}

/**
 * Best-effort jti extraction for revocation lookup. Not signature-checked —
 * we only need the claim to find a row. If the row doesn't exist or the
 * client doesn't own it, the caller bails out anyway.
 */
function unverifiedJtiOf(token: string): string | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const payload = parts[1];
  if (!payload) return null;
  try {
    const json = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as {
      jti?: unknown;
    };
    return typeof json.jti === "string" ? json.jti : null;
  } catch {
    return null;
  }
}

function mapAuthCodeError(err: unknown): Response {
  if (err instanceof AuthCodeNotFoundError) {
    return jsonResponse({ error: "invalid_grant", error_description: "code not found" }, 400);
  }
  if (err instanceof AuthCodeExpiredError) {
    return jsonResponse({ error: "invalid_grant", error_description: "code expired" }, 400);
  }
  if (err instanceof AuthCodeUsedError) {
    return jsonResponse(
      { error: "invalid_grant", error_description: "code already redeemed" },
      400,
    );
  }
  if (err instanceof AuthCodePkceMismatchError) {
    return jsonResponse(
      { error: "invalid_grant", error_description: "code_verifier mismatch" },
      400,
    );
  }
  if (err instanceof AuthCodeRedirectMismatchError) {
    return jsonResponse(
      { error: "invalid_grant", error_description: "redirect_uri mismatch" },
      400,
    );
  }
  const msg = err instanceof Error ? err.message : String(err);
  return jsonResponse({ error: "server_error", error_description: msg }, 500);
}

// --- /oauth/register -------------------------------------------------------

interface RegisterRequestBody {
  redirect_uris?: string[];
  scope?: string;
  client_name?: string;
  token_endpoint_auth_method?: string;
}

/**
 * Resolve the hub-bound origin set for a given `OAuthDeps`. Pre-#245 this
 * was implicit (just `deps.issuer`); post-#245 callers can thread a richer
 * set through `deps.hubBoundOrigins` so loopback + tailnet + funnel access
 * all match. Fallback to `[issuer]` keeps callers that haven't migrated
 * correct on single-origin hubs.
 */
function resolveBoundOrigins(deps: OAuthDeps): readonly string[] {
  if (deps.hubBoundOrigins) return deps.hubBoundOrigins();
  return [deps.issuer];
}

/**
 * POST /oauth/register — RFC 7591 Dynamic Client Registration.
 *
 * Approval gate (closes #74). New rows land as `pending` by default and
 * cannot participate in OAuth flows until an operator runs
 * `parachute auth approve-client <id>`. Two bypass paths:
 *
 * 1. **Operator-bearer** (#74). `Authorization: Bearer <operator-token>` whose
 *    token carries the `hub:admin` scope — the install-time path used by
 *    first-party modules so `parachute install vault` can self-register
 *    without a human follow-up.
 * 2. **Operator-session** (#199). A valid `parachute_hub_session` cookie
 *    plus a same-origin `Origin`/`Referer` header. The browser path: an
 *    operator hitting their own SPA from their own browser is by definition
 *    operator-authenticated, so re-requiring approval is friction without
 *    benefit. CSRF defense is `isSameOriginRequest` + the cookie's
 *    `SameSite=Lax` attribute.
 *
 * If a bearer is presented but invalid or insufficient, we reject with the
 * RFC 6750 shape rather than silently downgrading to the public path: a
 * caller who tried to authenticate but failed wants to know why, not get
 * `pending` back and wonder why their module can't OAuth.
 *
 * Access-control matrix (status):
 *   no auth                       → pending
 *   bearer (hub:admin)            → approved (#74)
 *   bearer (other scope)          → 403 insufficient_scope
 *   bearer (malformed)            → 401 invalid_token
 *   session cookie + same-origin  → approved (#199)
 *   session cookie + cross-origin → pending (CSRF defense)
 *   session cookie + no Origin/Referer → pending
 *   expired/unknown session       → pending
 *
 * Same-hub marker (closes hub#312). Orthogonal to status — the marker
 * records "was this client registered BY this hub's operator". Wired here:
 *
 *   bearer (hub:admin)            → same_hub=true
 *   session cookie + same-origin  → same_hub=true
 *   first-client wizard window    → same_hub=false (auto-approved, but the
 *                                   registrant is external — wizard window
 *                                   approves, doesn't claim ownership)
 *   anything else                 → same_hub=false
 *
 * The same_hub marker drives the consent-screen auto-trust path at
 * `/oauth/authorize` for low-risk scopes (parachute-app design §6); elevated
 * and high-risk scopes still require explicit consent.
 */
export async function handleRegister(
  db: Database,
  req: Request,
  deps: OAuthDeps,
): Promise<Response> {
  let body: RegisterRequestBody;
  try {
    body = (await req.json()) as RegisterRequestBody;
  } catch {
    return jsonResponse(
      { error: "invalid_client_metadata", error_description: "body must be JSON" },
      400,
    );
  }
  const redirectUris = Array.isArray(body.redirect_uris) ? body.redirect_uris : [];
  if (redirectUris.length === 0) {
    return jsonResponse(
      {
        error: "invalid_redirect_uri",
        error_description: "redirect_uris is required and must be non-empty",
      },
      400,
    );
  }
  for (const uri of redirectUris) {
    if (typeof uri !== "string" || !isValidRedirectUri(uri)) {
      return jsonResponse(
        { error: "invalid_redirect_uri", error_description: `invalid redirect_uri "${uri}"` },
        400,
      );
    }
  }
  // Operator-bearer auto-approve. No header → public DCR path (status=pending).
  // Header present → must validate as a hub:admin operator token; any failure
  // is surfaced (don't silently fall through to pending).
  //
  // Both operator-authenticated paths (bearer + session-cookie) also mark
  // same_hub=true so the consent-screen gate at /oauth/authorize can auto-
  // trust the client for low-risk scopes (hub#312).
  let status: ClientStatus = "pending";
  let sameHub = false;
  // Only the hub's admin may register a Parachute-looking name for a foreign
  // redirect (audit L3-04): a friend account's session also makes `sameHub`,
  // and must not let them pass an app off as Parachute's own to the others.
  let mayUseReservedName = false;
  if (req.headers.get("authorization")) {
    try {
      // Validate the operator bearer's `iss` against the SET of origins the
      // hub answers on (`deps.hubBoundOrigins` — loopback ∪ expose-state ∪
      // platform ∪ per-request issuer), not just the single per-request
      // `issuer`, so a host-admin credential minted under a still-valid prior
      // origin keeps auto-approving across an origin switch (hub#516 parity).
      // Falls back to `[deps.issuer]` when no set getter is wired (tests).
      await requireScope(db, req, "hub:admin", deps.hubBoundOrigins?.() ?? deps.issuer);
      status = "approved";
      sameHub = true;
      mayUseReservedName = true;
    } catch (err) {
      if (err instanceof AdminAuthError) return adminAuthErrorResponse(err);
      throw err;
    }
  }
  // Operator-session auto-approve (closes #199). The browser path:
  // operator-authenticated SPA on the hub's own origin can self-register a
  // client without dropping to a terminal. Two gates: (1) a live (un-expired)
  // session row keyed by the cookie, (2) Origin/Referer matches the issuer
  // origin so a cross-site forgery can't ride the cookie. Quietly stays
  // `pending` on any failure — unlike the bearer path, we don't surface an
  // error, because absence of session/origin is the *normal* unauthenticated
  // public-DCR shape.
  if (status === "pending") {
    const session = findActiveSession(db, req, deps.now ?? (() => new Date()));
    if (session && isSameOriginRequest(req, resolveBoundOrigins(deps))) {
      status = "approved";
      sameHub = true;
      mayUseReservedName = isHubAdmin(db, session.userId);
    }
  }
  // Reserved names and the length cap (audit L3-04). Checked before the wizard
  // window below so a refused registration doesn't spend it.
  const nameProblem = clientNameProblem(
    body.client_name,
    redirectUris,
    resolveBoundOrigins(deps),
    mayUseReservedName,
  );
  if (nameProblem) {
    return jsonResponse({ error: "invalid_client_metadata", error_description: nameProblem }, 400);
  }
  // First-client auto-approve window (hub#268 Item 3). The wizard's expose
  // step opens a 60-minute window where the very next registration is
  // auto-approved. Single-use — the consume call clears the row on
  // success, so client #2 falls through to the standard pending-approval
  // flow. Logged so an operator chasing odd behavior can see it fired
  // and which client got the free pass.
  //
  // Wizard-window approval does NOT set same_hub=true. The window says
  // "approve the next external client" — the registrant is still external
  // (a browser, a third-party app, an install script). Approval ≠
  // ownership; the operator deliberately ran the wizard but didn't
  // register-as-themselves the way the bearer/session paths do.
  let autoApprovedByWizardWindow = false;
  if (status === "pending") {
    if (consumeFirstClientAutoApproveWindow(db, deps.now ?? (() => new Date()))) {
      status = "approved";
      autoApprovedByWizardWindow = true;
    }
  }
  const confidential = body.token_endpoint_auth_method === "client_secret_post";
  const scopes = (body.scope ?? "").split(" ").filter((s) => s.length > 0);
  // Cross-hub-origin expansion (surface#118). A hub-served module (surface,
  // notes) registers at install time knowing only the loopback hub origin;
  // once exposed, the browser computes its redirect_uri from the PUBLIC hub
  // origin, which strict authorize-time matching would reject. We expand each
  // submitted URI rooted at one of THIS hub's known origins onto every other
  // known hub origin, so a loopback-registered hub-served client is valid on
  // the public origin too. FOREIGN-origin redirect_uris (a separate-origin
  // surface on its own domain) are stored verbatim — never expanded onto hub
  // origins, never dropped — preserving the strict anti-open-redirect
  // invariant. Authorize-time matching stays exact-match
  // (`requireRegisteredRedirectUri`); this only ever ADDS correct hub-origin
  // URIs the operator already controls.
  const expandedRedirectUris = expandRedirectUrisForHubOrigins(
    redirectUris,
    resolveBoundOrigins(deps),
  );
  let registered: RegisteredClient;
  try {
    registered = registerClient(db, {
      redirectUris: expandedRedirectUris,
      scopes,
      clientName: body.client_name,
      confidential,
      status,
      sameHub,
      now: deps.now,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return jsonResponse({ error: "invalid_client_metadata", error_description: msg }, 400);
  }
  if (autoApprovedByWizardWindow) {
    console.log(
      `[oauth] auto-approved first client clientId=${registered.client.clientId} within wizard window (hub#268 Item 3)`,
    );
  }
  if (sameHub) {
    console.log(
      `[oauth] same-hub DCR registration clientId=${registered.client.clientId} (hub#312)`,
    );
  }
  const respBody: Record<string, unknown> = {
    client_id: registered.client.clientId,
    redirect_uris: registered.client.redirectUris,
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: confidential ? "client_secret_post" : "none",
    client_id_issued_at: Math.floor(new Date(registered.client.registeredAt).getTime() / 1000),
    status: registered.client.status,
    same_hub: registered.client.sameHub,
  };
  if (registered.client.scopes.length > 0) respBody.scope = registered.client.scopes.join(" ");
  if (registered.client.clientName) respBody.client_name = registered.client.clientName;
  if (registered.clientSecret) respBody.client_secret = registered.clientSecret;
  return jsonResponse(respBody, 201);
}

function consentProps(
  client: OAuthClient,
  params: AuthorizeFormParams,
  vaultNames: string[],
  csrfToken: string,
  assignedVaults: readonly string[],
  userIsAdmin: boolean,
  // The additional-access menu, already capped to this user's authority.
  // Passed IN rather than computed here because it needs the db + userId,
  // which this pure props builder deliberately doesn't take.
  grantableExtras: readonly string[] = [],
  vaultLevels?: ReadonlyArray<{ vault: string; max: "read" | "write" }>,
  // The origins this hub answers on, to tell Parachute's own app from the rest (T-476, `parachuteAppHome`).
  hubOrigins: readonly string[] = [],
  // Approve came with nothing ticked on a page that drew nothing ticked: the page says so (T-476 pre.3).
  nothingTicked = false,
  // Requested scopes this user's vault role cannot grant (NEW-5).
  ungrantableScopes: Readonly<Record<string, string>> = {},
  // A new vault may be made for this app at Allow (`ownVaultOffer`); never for Parachute's own app, which makes its own.
  ownVault?: { name: string; chosen?: string },
  // What the person had picked, when the page is drawn again.
  picked?: string,
) {
  const requestedScopes = params.scope.split(" ").filter((s) => s.length > 0);
  const parachuteApp = parachuteAppHome(client.clientName, client.redirectUris, hubOrigins);
  const unnamedVerbs = unnamedVaultVerbs(requestedScopes);
  // Zero-vault non-admin can't authorize a vault-scoped request (hub#431).
  // The POST handler already 400s this case ("No vaults assigned"); this
  // flag lets the consent screen render Approve disabled + explain why,
  // instead of showing an enabled button that lands the user on an error.
  // Mirrors the vault-scope detection in `handleConsentSubmit`'s zero-vault
  // gate. Non-vault scopes (`scribe:transcribe`, etc.) stay authorizable.
  const requestsVaultScope = requestedScopes.some((s) => {
    if (s === "vault:read" || s === "vault:write" || s === "vault:admin") return true;
    const parts = s.split(":");
    return (
      parts.length === 3 &&
      parts[0] === "vault" &&
      parts[2] !== undefined &&
      VAULT_VERBS.has(parts[2])
    );
  });
  const userCanAuthorizeRequest = userIsAdmin || assignedVaults.length > 0 || !requestsVaultScope;
  // Multi-user Phase 2 PR 2 stale-assignment branch (hub#284 generalized
  // from one vault to N). A non-admin user whose entire vault list has
  // been removed from services.json — admin removed / renamed the vaults
  // without reassigning. The banner surfaces this state with an admin-
  // remediation hint instead of silently minting against a missing vault.
  //
  // The user-facing surface is "your assigned vault(s) were removed" —
  // the banner names the first stale vault as the canonical example. The
  // exact list is unimportant for the recovery path (operator goes to
  // /admin/users either way), and pluralizing the banner copy doesn't
  // change the action.
  //
  // Security posture: we deliberately do NOT relax the picked-must-be-in-
  // assigned-list check. Stale-assignment is admin-remediated.
  const remainingValidAssigned = assignedVaults.filter((v) => vaultNames.includes(v));
  const hasStaleAssignment = assignedVaults.length > 0 && remainingValidAssigned.length === 0;
  const staleAssignedVault =
    hasStaleAssignment && assignedVaults[0] !== undefined ? assignedVaults[0] : undefined;
  // A named scope like `vault:<old>:<verb>` requested by the client where
  // <old> is one of the user's stale vaults. The server-side named-scope
  // defense allows this through because the scope matches an assigned
  // vault, but the token it mints would point at a vault that no longer
  // exists. Gate Approve on this case too so the user doesn't burn a
  // consent into a token that fails at the resource server.
  const hasNamedStaleVaultScope =
    hasStaleAssignment &&
    requestedScopes.some((s) => {
      const parts = s.split(":");
      if (
        parts.length !== 3 ||
        parts[0] !== "vault" ||
        parts[1] === undefined ||
        parts[2] === undefined ||
        !VAULT_VERBS.has(parts[2])
      ) {
        return false;
      }
      // Named for one of the user's vaults — and given hasStaleAssignment,
      // none of the user's vaults exist on this hub, so this scope points
      // at a stale name.
      return assignedVaults.includes(parts[1]);
    });

  // Multi-user Phase 2 PR 2: non-admin users see the picker narrowed to
  // their assigned vault list. Four shapes emerge:
  //
  //   - Single assigned vault (still valid) → render locked to that name
  //     (same shape as Phase 1).
  //   - Two-or-more assigned vaults → render a dropdown filtered to the
  //     user's list. Same control as the admin dropdown but narrowed.
  //   - Stale-assigned (all vaults gone) → render no-vaults-available so
  //     the form gracefully rejects an Approve click instead of silently
  //     submitting a missing name.
  //   - First admin (admin posture, empty `assignedVaults`) → full hub-
  //     wide dropdown of every vault on the hub.
  //   - Zero-vault non-admin (Phase 2 PR 2 reviewer fold) → no-vaults-
  //     available so the form gracefully rejects an Approve click. The
  //     prior shape rendered the full hub-wide list for non-admins with
  //     zero assignments, which let them pick a vault they had no
  //     business consenting to. The consent-submit gate refuses any
  //     vault-scoped POST from a zero-vault non-admin (defense in depth);
  //     this branch keeps the picker UI honest.
  let vaultPicker: VaultPicker | undefined;
  if (unnamedVerbs.length > 0) {
    if (hasStaleAssignment) {
      vaultPicker = { unnamedVerbs, availableVaults: [] };
    } else if (remainingValidAssigned.length === 1) {
      const only = remainingValidAssigned[0];
      if (only !== undefined) {
        vaultPicker = { unnamedVerbs, availableVaults: [only], lockedVault: only };
      }
    } else if (remainingValidAssigned.length > 1) {
      vaultPicker = { unnamedVerbs, availableVaults: remainingValidAssigned };
    } else if (userIsAdmin) {
      // Admin posture (no assignments) → full hub-wide list.
      vaultPicker = { unnamedVerbs, availableVaults: vaultNames };
    } else {
      // Zero-vault non-admin → no-vaults-available picker with the
      // "ask your admin to assign you" copy. The Approve button renders
      // disabled (same shape as the empty-services-json case) so the
      // form can't post a hand-picked name. The consent-submit gate
      // refuses any vault-scoped POST from this user too (defense in
      // depth — see `handleConsentSubmit`).
      vaultPicker = { unnamedVerbs, availableVaults: [], emptyReason: "no-assignments" };
    }
  }
  if (vaultPicker) {
    if (ownVault && !parachuteApp) {
      vaultPicker.newVault = { name: ownVault.name };
      if (ownVault.chosen) vaultPicker.chosen = ownVault.chosen;
    }
    if (picked) vaultPicker.chosen = picked;
    if (params.types != null) vaultPicker.oneVaultOnly = true;
  }
  // Named-scope display: substitute unnamed `vault:<verb>` rows with the
  // resolved form the operator will actually consent to.
  //   - Non-admin with exactly one valid assigned vault → render that name.
  //   - Stale-assigned → null; the row carries the `<TBD>` placeholder.
  //     The banner explains why a name isn't bound.
  //   - Non-admin with multiple assigned vaults → null sentinel (the user
  //     hasn't picked yet).
  //   - Admin with exactly one vault available → render that name.
  //   - Admin with multiple / no vaults → null sentinel.
  let displayVault: string | null = null;
  if (!hasStaleAssignment && remainingValidAssigned.length === 1) {
    const only = remainingValidAssigned[0];
    if (only !== undefined) displayVault = only;
  }
  // Admin (free picker) defaults to whole-account, not the first vault —
  // do not substitute unnamed rows as `vault:<that-vault>:<verb>` or the
  // consent screen would lie about what Approve mints. Multi-vault already
  // used the `<TBD>` placeholder; single-vault admin now does too.
  return {
    params,
    clientId: client.clientId,
    clientName: client.clientName ?? client.clientId,
    // every requested wire form: the page groups them, one box posting all of a row's forms (T-476)
    scopes: requestedScopes,
    csrfToken,
    vaultPicker,
    displayVault,
    staleAssignedVault,
    // Approve stays enabled for non-vault scopes even when assigned_vault
    // is stale — the user can still consent to e.g. `scribe:transcribe`
    // without a working vault. Disable only when the requested scope
    // depends on a vault (unnamed verb that needs the picker, or a named
    // verb against the stale assignment).
    blockApproveForStaleAssignment:
      staleAssignedVault !== undefined && (unnamedVerbs.length > 0 || hasNamedStaleVaultScope),
    userCanAuthorizeRequest,
    // hub#314 — surface the client's provenance (same-hub first-party vs
    // external third-party DCR) so the operator sees the trust level on the
    // consent screen. Clean DB-backed signal: the `same_hub` column written
    // at DCR time (bearer hub:admin / same-origin session → true).
    sameHub: client.sameHub,
    // T-476: Parachute's own app says so instead of "Self-registered", and has no company its reads go to. Words only.
    ...(parachuteApp ? { parachuteApp } : {}),
    ...(nothingTicked ? { nothingTicked } : {}),
    ...(Object.keys(ungrantableScopes).length > 0 ? { ungrantableScopes } : {}),
    grantableExtras,
    ...(vaultLevels ? { vaultLevels } : {}),
  };
}

/**
 * An approved app's key claim and its plain name (T-476 picks, "changes say who"): the name the person approved on
 * the consent page (the client's registered `client_name`), signed top-level as `key_label` beside `key`, so the
 * vault can say "Claude" where it said the client id (vault core write-stamp.ts parseKeyLabel). Display only.
 */
function appKeyClaims(db: Database, claim: ReturnType<typeof keyClaim>, clientId: string): Record<string, unknown> {
  if (!("key" in claim)) return claim;
  const name = getClient(db, clientId)?.clientName;
  // Cut by character, never inside one (the vault cleans and cuts it again: write-stamp.ts parseKeyLabel).
  return typeof name === "string" && name.trim() ? { ...claim, key_label: [...name.trim()].slice(0, 64).join("") } : claim;
}
