/**
 * OAuth client registry. Backs the `/oauth/register` endpoint (RFC 7591
 * Dynamic Client Registration) and the client-lookup side of
 * `/oauth/authorize` and `/oauth/token`.
 *
 * Two flavors:
 *   - **Public clients** (PKCE-only): no `client_secret`. Browser-side apps
 *     register themselves with one or more `redirect_uris` and rely on PKCE
 *     for the auth-code exchange. `client_secret_hash` is NULL for these.
 *   - **Confidential clients**: server-side apps. We mint a random
 *     `client_secret` on registration, store its sha256 hash, return the
 *     plaintext exactly once. The token endpoint enforces client_secret per
 *     RFC 6749 §3.2.1 (closes #72).
 *
 * Status column (`pending` | `approved`): every row carries one. New
 * self-registrations default to `pending`; registrations that authenticate
 * with an operator token bearing `hub:admin` (the install-time path for
 * first-party modules) land as `approved`.
 *
 * Single-consent change (2026-05-29): the separate operator "approve this
 * client" gate was retired. The user's OAuth consent IS the authorization —
 * `handleAuthorizeGet` now session-gates a `pending` client: a request
 * carrying a valid session auto-approves the client (status → `approved`,
 * audit-logged) and FALLS THROUGH to the normal consent screen; a session-
 * less request still renders the unauth pending page ("Sign in to your hub to continue", T-476) whose
 * sign-in CTA round-trips back to authorize (after login the user re-enters
 * with a session → auto-approve → consent). The `status` column, the DCR
 * `pending` default, the `/oauth/token` pending rejection, and the
 * `parachute auth approve-client` / SPA approve surfaces all persist but are
 * near-vestigial — kept for defense-in-depth and back-compat. Motivation:
 * Notes/Claude DCR a fresh `client_id` per instance, so a per-client_id
 * approval gate re-prompted the operator constantly.
 */
import type { Database } from "bun:sqlite";
import { createHash, randomBytes, randomUUID } from "node:crypto";

export type ClientStatus = "pending" | "approved";

export interface OAuthClient {
  clientId: string;
  /** SHA-256 hex digest of the client secret. Null for public clients. */
  clientSecretHash: string | null;
  redirectUris: string[];
  scopes: string[];
  clientName: string | null;
  registeredAt: string;
  /** Whether the client may participate in OAuth flows. See file header. */
  status: ClientStatus;
  /**
   * True when the DCR registrant authenticated as the operator of this hub
   * (bearer `hub:admin` OR session-cookie + same-origin). The
   * `/oauth/authorize` consent gate auto-approves same-hub clients for
   * non-admin scopes — the operator who registered the client is the
   * implicit consent. External DCR clients (unauthenticated, or auto-
   * approved via the wizard window) land `sameHub: false` and require
   * explicit consent regardless of scope (closes hub#312, parachute-app
   * design §6).
   */
  sameHub: boolean;
}

export class ClientNotFoundError extends Error {
  constructor(clientId: string) {
    super(`oauth client "${clientId}" is not registered`);
    this.name = "ClientNotFoundError";
  }
}

export class InvalidRedirectUriError extends Error {
  constructor(uri: string) {
    super(`redirect_uri "${uri}" is not registered for this client`);
    this.name = "InvalidRedirectUriError";
  }
}

interface Row {
  client_id: string;
  client_secret_hash: string | null;
  redirect_uris: string;
  scopes: string;
  client_name: string | null;
  registered_at: string;
  status: string;
  same_hub: number;
}

function rowToClient(r: Row): OAuthClient {
  return {
    clientId: r.client_id,
    clientSecretHash: r.client_secret_hash,
    redirectUris: JSON.parse(r.redirect_uris) as string[],
    scopes: r.scopes.split(" ").filter((s) => s.length > 0),
    clientName: r.client_name,
    registeredAt: r.registered_at,
    status: r.status === "approved" ? "approved" : "pending",
    sameHub: r.same_hub === 1,
  };
}

export interface RegisterClientOpts {
  redirectUris: string[];
  scopes?: string[];
  clientName?: string;
  /** Defaults to public (PKCE-only). Set to true for a server-side client. */
  confidential?: boolean;
  /** Override the generated client_id. Mostly for tests + first-party seeds. */
  clientId?: string;
  /**
   * Approval status to write. Defaults to `approved` — direct callers
   * (tests, install-time first-party seeds) want a row that can OAuth.
   * The public DCR endpoint (`POST /oauth/register`) passes `pending`
   * explicitly so self-served registrations require operator approval
   * before they can run an OAuth flow (closes #74).
   */
  status?: ClientStatus;
  /**
   * True when the registrant is the operator of this hub (bearer hub:admin
   * OR session-cookie + same-origin POST). Drives the consent-screen
   * auto-approve for non-admin scopes (closes hub#312). Defaults to false
   * — direct callers (tests, install-time seeds) opt in explicitly.
   */
  sameHub?: boolean;
  now?: () => Date;
}

export interface RegisteredClient {
  client: OAuthClient;
  /** Plaintext secret for confidential clients. NOT recoverable from the DB. */
  clientSecret: string | null;
}

export function registerClient(db: Database, opts: RegisterClientOpts): RegisteredClient {
  if (opts.redirectUris.length === 0) {
    throw new Error("registerClient: at least one redirect_uri is required");
  }
  for (const uri of opts.redirectUris) {
    if (!isValidRedirectUri(uri)) {
      throw new Error(`registerClient: invalid redirect_uri "${uri}"`);
    }
  }
  const clientId = opts.clientId ?? randomUUID();
  const clientSecret = opts.confidential ? randomBytes(32).toString("base64url") : null;
  const clientSecretHash = clientSecret
    ? createHash("sha256").update(clientSecret).digest("hex")
    : null;
  const registeredAt = (opts.now?.() ?? new Date()).toISOString();
  const scopes = (opts.scopes ?? []).join(" ");
  const status: ClientStatus = opts.status ?? "approved";
  const sameHub = opts.sameHub ?? false;
  db.prepare(
    `INSERT INTO clients
     (client_id, client_secret_hash, redirect_uris, scopes, client_name, registered_at, status, same_hub)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    clientId,
    clientSecretHash,
    JSON.stringify(opts.redirectUris),
    scopes,
    opts.clientName ?? null,
    registeredAt,
    status,
    sameHub ? 1 : 0,
  );
  return {
    client: {
      clientId,
      clientSecretHash,
      redirectUris: opts.redirectUris,
      scopes: opts.scopes ?? [],
      clientName: opts.clientName ?? null,
      registeredAt,
      status,
      sameHub,
    },
    clientSecret,
  };
}

/**
 * Promote a `pending` client to `approved`. Idempotent — calling on an
 * already-approved row is a no-op. Returns true when the row was found and
 * is now approved (whether by this call or already), false when no such
 * client exists. Used by `parachute auth approve-client`.
 */
export function approveClient(db: Database, clientId: string): boolean {
  const existing = getClient(db, clientId);
  if (!existing) return false;
  if (existing.status === "approved") return true;
  db.prepare("UPDATE clients SET status = 'approved' WHERE client_id = ?").run(clientId);
  return true;
}

/** List clients filtered by status. Used by `parachute auth pending-clients`. */
export function listClientsByStatus(db: Database, status: ClientStatus): OAuthClient[] {
  const rows = db
    .query<Row, [string]>("SELECT * FROM clients WHERE status = ? ORDER BY registered_at")
    .all(status);
  return rows.map(rowToClient);
}

export function getClient(db: Database, clientId: string): OAuthClient | null {
  const row = db.query<Row, [string]>("SELECT * FROM clients WHERE client_id = ?").get(clientId);
  return row ? rowToClient(row) : null;
}

/**
 * Delete an OAuth client and everything that references it. Returns true when
 * a client row was removed, false when no such client existed.
 *
 * Backs the RFC 7592 `DELETE /oauth/clients/<id>` deregistration endpoint
 * (closes hub#640): parachute-surface fires a best-effort DELETE on every
 * Notes/Claude remove-flow, so without this helper + route every reconnect
 * orphaned a `clients` row in the operator's hub DB.
 *
 * CASCADE-BY-HAND. `auth_codes.client_id` and `grants.client_id` both
 * `REFERENCES clients(client_id)` with NO `ON DELETE CASCADE`, and the hub
 * opens its DB with `PRAGMA foreign_keys = ON` — so a bare
 * `DELETE FROM clients` while a dependent auth_code or grant row exists
 * throws a FOREIGN KEY constraint violation. We delete the dependents FIRST,
 * then the client row, all inside a single transaction so a mid-cascade
 * failure rolls the whole thing back (no half-deleted client). Modelled on
 * `grants.revokeGrant` + the vault-delete cascade in `admin-vaults`.
 *
 * Note on tokens: access tokens already minted for this client are NOT
 * touched here (the `tokens` registry is keyed by jti, not client_id, and
 * carries no FK to `clients`). They expire on their own; an operator who
 * wants to kill live sessions runs `/oauth/revoke` separately. Same posture
 * `revokeGrant` documents.
 */
export function deleteClient(db: Database, clientId: string): boolean {
  return db.transaction(() => {
    // Delete dependents first — FK ON, no cascade, so the client row can't
    // go while an auth_code or grant still points at it.
    db.prepare("DELETE FROM auth_codes WHERE client_id = ?").run(clientId);
    db.prepare("DELETE FROM grants WHERE client_id = ?").run(clientId);
    const res = db.prepare("DELETE FROM clients WHERE client_id = ?").run(clientId);
    return res.changes > 0;
  })();
}

/**
 * Default reaper age threshold: 30 days. A client registered more recently
 * than this is NEVER reaped — it may be mid-first-OAuth-flow (registered →
 * user is on the consent screen → no grant/token/code written yet). The
 * threshold buys generous headroom over the worst-case human consent latency.
 */
export const DEFAULT_REAP_AGE_MS = 30 * 24 * 60 * 60 * 1000;

/** A client the reaper has proven dead. Carries enough to display a dry-run row. */
export interface ReapableClient {
  clientId: string;
  clientName: string | null;
  registeredAt: string;
  status: ClientStatus;
  /** Whole days since registration, floored. For the dry-run/`--json` display. */
  ageDays: number;
}

export interface FindReapableOpts {
  /** Reap only clients older than this many ms. Defaults to 30 days. */
  olderThanMs?: number;
  /** Injectable clock — all age + liveness comparisons use this. */
  now?: () => Date;
}

/**
 * Find OAuth clients that are PROVABLY DEAD and safe to garbage-collect.
 *
 * THE SAFETY GATE (maximally conservative — see hub#640). DCR churn (Notes /
 * Claude mint a fresh `client_id` per reconnect) accumulates dead `clients`
 * rows; this reaps them. But a reaper that deletes a LIVE client breaks a
 * user's active connection, and we've been bitten by over-eager pruning
 * before (a derived-key divergence wrongly pruned still-wanted grants). So a
 * client is reapable IFF **ALL** of:
 *
 *   1. ZERO rows in `grants` — no standing consent. A grant means the user
 *      approved this client; never touch it.
 *   2. ZERO live tokens — no row in `tokens` with `expires_at > now AND
 *      revoked_at IS NULL`. A live token means an active session.
 *   3. ZERO live auth_codes — no row in `auth_codes` with `expires_at > now`.
 *      A live code means an OAuth exchange is in flight RIGHT NOW.
 *   4. `registered_at` older than `olderThanMs` (default 30d) — a freshly-
 *      registered client may be mid-first-flow before any of the above rows
 *      land.
 *
 * This reaps abandoned-never-consented `pending` DCR registrations and fully-
 * dead (revoked/expired) clients, and NEVER a client with a live grant, live
 * token, or in-flight code. Pure read — touches nothing. `reapClient` does the
 * deletion.
 *
 * Implemented as a single `NOT EXISTS` SELECT so the gate is evaluated
 * atomically per row against one consistent DB snapshot (no read-modify-write
 * window where a token could land between the check and a later delete — the
 * delete re-derives nothing; callers re-run the gate, see below).
 */
export function findReapableClients(db: Database, opts: FindReapableOpts = {}): ReapableClient[] {
  const now = opts.now?.() ?? new Date();
  const olderThanMs = opts.olderThanMs ?? DEFAULT_REAP_AGE_MS;
  const nowIso = now.toISOString();
  // Registered strictly before this cutoff to qualify on age (condition 4).
  const cutoffIso = new Date(now.getTime() - olderThanMs).toISOString();

  const rows = db
    .query<Row, [string, string, string]>(
      `SELECT c.* FROM clients c
       WHERE c.registered_at < ?1
         AND NOT EXISTS (SELECT 1 FROM grants g WHERE g.client_id = c.client_id)
         AND NOT EXISTS (
           SELECT 1 FROM tokens t
           WHERE t.client_id = c.client_id
             AND t.revoked_at IS NULL
             AND t.expires_at > ?2
         )
         AND NOT EXISTS (
           SELECT 1 FROM auth_codes a
           WHERE a.client_id = c.client_id
             AND a.expires_at > ?3
         )
       ORDER BY c.registered_at`,
    )
    .all(cutoffIso, nowIso, nowIso);

  return rows.map((r) => {
    const client = rowToClient(r);
    const ageMs = now.getTime() - new Date(client.registeredAt).getTime();
    return {
      clientId: client.clientId,
      clientName: client.clientName,
      registeredAt: client.registeredAt,
      status: client.status,
      ageDays: Math.floor(ageMs / (24 * 60 * 60 * 1000)),
    };
  });
}

/**
 * Garbage-collect a single PROVABLY-DEAD client. Wraps the `deleteClient`
 * cascade (grants + auth_codes + client row) AND a `DELETE FROM tokens` for
 * the same client_id, all in ONE transaction.
 *
 * Why also delete tokens here when `deleteClient` deliberately leaves them?
 * `deleteClient` is the general deregistration path — it can run against a
 * client that still has LIVE tokens (an operator force-removing an app mid-
 * session), so it leaves the `tokens` rows to expire on their own (they carry
 * no FK to `clients`). The reaper, by contrast, only ever runs on a client the
 * gate has PROVEN has no live tokens — every remaining `tokens` row for it is
 * already expired or revoked (dead). Deleting them completes the GC instead of
 * leaving dead registry rows behind forever. Callers MUST pass only client_ids
 * returned by `findReapableClients` (the safety gate); see the CLI's reap loop.
 *
 * TOCTOU note: `reapClient` does NOT re-check the gate — it trusts the caller's
 * list. There is a theoretical window where a grant/token lands between the
 * `findReapableClients` snapshot and this delete, reaping a client that just
 * went live. On the single-operator hub this is cosmetically impossible: the
 * OAuth flow that would create a grant runs synchronously on the same SQLite
 * connection and never races a CLI invocation. Re-running `findReapableClients`
 * immediately before each call would close the window at the cost of N extra
 * round-trips; not worth it under the current trust model.
 */
export function reapClient(db: Database, clientId: string): boolean {
  return db.transaction(() => {
    // Dead token rows first — the gate proved none are live; this completes
    // the GC (deleteClient leaves tokens alone for the general delete path).
    db.prepare("DELETE FROM tokens WHERE client_id = ?").run(clientId);
    // The cascade: auth_codes + grants (both dead per the gate) + the client.
    return deleteClient(db, clientId);
  })();
}

/**
 * Returns the registered redirect URI matching `candidate` exactly, or throws.
 * RFC 8252 + 6749 require exact-match for redirect URIs (no wildcards, no
 * loose comparison) — anything looser is an open-redirect waiting to happen.
 */
export function requireRegisteredRedirectUri(client: OAuthClient, candidate: string): string {
  if (!client.redirectUris.includes(candidate)) {
    throw new InvalidRedirectUriError(candidate);
  }
  return candidate;
}

/**
 * Cross-hub-origin redirect_uri expansion for hub-served DCR clients
 * (surface#118; the "hub assist" half of the fix).
 *
 * THE PROBLEM. A hub-served module (surface-host, notes) registers its OAuth
 * client at install time, when the only origin it knows is the loopback hub
 * URL (`http://127.0.0.1:1939`). Once the operator runs `parachute expose`,
 * the browser loads the surface from the PUBLIC hub origin and the
 * surface-client runtime computes its `redirect_uri` from `window.location.
 * origin` (the public one) — which was never registered. Authorize-time
 * matching is deliberately strict exact-match (`requireRegisteredRedirectUri`,
 * RFC 8252 anti-open-redirect), so the public-origin redirect_uri is rejected
 * ("Redirect mismatch") and no off-localhost user can sign in.
 *
 * THE FIX. At DCR time, for each submitted redirect_uri WHOSE ORIGIN IS ONE
 * OF THE HUB'S OWN KNOWN ORIGINS (issuer, expose-state hubOrigin, platform
 * origin, loopback aliases — i.e. the same set `buildHubBoundOrigins`
 * produces), ALSO register the same PATH on every OTHER known hub origin. A
 * loopback-registered hub-served client thus becomes valid on the public hub
 * origin too, without ever loosening the strict authorize-time match.
 *
 * THE INVARIANT (no open redirect). Expansion ONLY ever produces URIs rooted
 * at the hub's OWN known origins. A submitted redirect_uri whose origin is
 * FOREIGN — a separate-origin surface on its own domain (e.g. my-vault-ui at
 * `https://notes.example`), a third-party app — is stored VERBATIM: not
 * expanded onto any hub origin, and not dropped. Only hub-origin-rooted URIs
 * receive the cross-origin fan-out. Because authorize-time matching stays
 * strict exact-match against this stored set, an attacker who registers a
 * foreign redirect_uri gets back exactly what they submitted (no hub-origin
 * variant minted for them), and a hub-origin-rooted URI only ever fans out to
 * other hub origins the operator already controls.
 *
 * Order-preserving + de-duplicated: the originally-submitted URIs come first
 * (preserving caller order), with the synthesized hub-origin variants
 * appended in a stable order; duplicates are collapsed.
 */
export function expandRedirectUrisForHubOrigins(
  submitted: readonly string[],
  hubOrigins: readonly string[],
): string[] {
  // Parse the hub's known origins into a Set for membership tests. Malformed
  // entries are skipped — the function fails safe (no expansion) rather than
  // throwing.
  const hubOriginSet = new Set<string>();
  for (const raw of hubOrigins) {
    try {
      hubOriginSet.add(new URL(raw).origin);
    } catch {
      // Skip malformed hub origin.
    }
  }

  // Preserve submitted order + dedupe; append synthesized variants after.
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (uri: string) => {
    if (seen.has(uri)) return;
    seen.add(uri);
    out.push(uri);
  };

  // 1) Every submitted URI is stored as-is (foreign + hub-origin alike). This
  //    is what guarantees a foreign redirect_uri is never dropped.
  for (const uri of submitted) push(uri);

  // 2) For each submitted URI rooted at a hub origin, synthesize the same path
  //    on every OTHER hub origin. Foreign-origin URIs are skipped here — they
  //    never spawn a hub-origin variant (the open-redirect guard).
  if (hubOriginSet.size > 1) {
    for (const uri of submitted) {
      let parsed: URL;
      try {
        parsed = new URL(uri);
      } catch {
        continue;
      }
      if (!hubOriginSet.has(parsed.origin)) continue; // foreign → no expansion
      const pathSuffix = `${parsed.pathname}${parsed.search}${parsed.hash}`;
      for (const origin of hubOriginSet) {
        if (origin === parsed.origin) continue;
        push(`${origin}${pathSuffix}`);
      }
    }
  }

  return out;
}

// ---------------------------------------------------------------------------
// Who may call itself Parachute (audit L3-04, consent phishing)
// ---------------------------------------------------------------------------
//
// Public DCR needs no sign-in, so anyone can register "Parachute Console
// (official)" pointing at their own host and send a person the authorize link.
// The consent page now shows where the app sends you back; on top of that, a
// name that looks like Parachute's own is kept for Parachute's own apps.

/** Longest `client_name` DCR accepts. Names render on the consent page. */
export const CLIENT_NAME_MAX_LENGTH = 100;

/**
 * Parachute's own app origins, which register Notes ("Parachute Notes")
 * against a box: the cloud's app and account hosts and the standalone Notes
 * deploy. Exact origins only: other `*.parachute.computer` hosts include
 * boxes and vaults run for other people.
 */
export const PARACHUTE_APP_ORIGINS: readonly string[] = [
  "https://app.parachute.computer",
  "https://my.parachute.computer",
  "https://notes.parachute.computer",
];

/**
 * Names first-party clients send from origins that aren't this hub's: another
 * Parachute hub registering itself as an agent connector
 * (`oauth-client.ts` `registerClient`) has a redirect on ITS own origin.
 * Exact match; the consent page shows that origin.
 */
const FIRST_PARTY_NAMES_FROM_ANYWHERE: ReadonlySet<string> = new Set([
  "Parachute Hub (agent connector)",
]);

/** Letters from other scripts that read as Latin in the word "parachute". */
const LOOKALIKES: Readonly<Record<string, string>> = {
  а: "a", // Cyrillic
  с: "c",
  е: "e",
  һ: "h",
  р: "p",
  т: "t",
  υ: "u", // Greek
  α: "a",
  ε: "e",
  ρ: "p",
  τ: "t",
  ϲ: "c",
  ս: "u", // Armenian
  ⲣ: "p", // Coptic
  ɑ: "a", // Latin alpha, upsilon, small capitals
  ʋ: "u",
  ᴀ: "a",
  ᴄ: "c",
  ᴇ: "e",
  ʜ: "h",
  ᴘ: "p",
  ʀ: "r",
  ᴛ: "t",
  ᴜ: "u",
  "4": "a", // digits standing in for letters
  "3": "e",
  "7": "t",
  "@": "a", // symbols standing in for letters (T-419 review)
  "€": "e",
  г: "r", // more Cyrillic, Greek and Latin extras (T-419 review)
  н: "h",
  и: "u",
  η: "h",
  ɛ: "e",
  ʈ: "t",
  ꓑ: "p", // Lisu
  ᑭ: "p", // Canadian syllabics
};

/**
 * "parachute" with some of its letters swapped for letters the table above doesn't know (shown as "?"): at least
 * five of the nine must be the real ASCII letter, so a word that merely shares letters doesn't count. Catches a
 * look-alike from a script the table lacks ("Parachutɛ" before ɛ was added). A name with no ASCII letter at all
 * isn't caught here; the consent page's redirect origin is the defence for those.
 */
function nearParachute(folded: string[]): boolean {
  const target = "parachute";
  for (let i = 0; i + target.length <= folded.length; i++) {
    let real = 0;
    let ok = true;
    for (let j = 0; j < target.length; j++) {
      const c = folded[i + j]!;
      if (c === target[j]) real++;
      else if (c !== "?") { ok = false; break; }
    }
    if (ok && real >= 5) return true;
  }
  return false;
}

/**
 * True when `name` reads as "parachute" once case, accents, width, spacing,
 * punctuation and common look-alike letters are set aside: "Para-chute",
 * "P.A.R.A.C.H.U.T.E", fullwidth or Cyrillic spellings all count.
 */
export function looksLikeParachute(name: string): boolean {
  const folded: string[] = [];
  for (const raw of name) {
    // Map before NFKD too (a capital look-alike may decompose or lowercase to a letter the table doesn't hold).
    for (const ch of (LOOKALIKES[raw] ?? raw).normalize("NFKD").toLowerCase()) {
      const c = LOOKALIKES[ch] ?? ch;
      if (/[a-z0-9]/.test(c)) folded.push(c);
      else if (/[\p{L}\p{N}]/u.test(c)) folded.push("?");
    }
  }
  return folded.join("").includes("parachute") || nearParachute(folded);
}

function isLoopbackHost(hostname: string): boolean {
  const h = hostname.replace(/^\[|\]$/g, "");
  return h === "localhost" || h === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
}

/**
 * Where a redirect sends the person, for comparing two clients: the origin,
 * or `"loopback"` for any loopback host and port (RFC 8252 §7.3: a native app
 * picks a fresh port each run, and only software on the person's own machine
 * can receive it). Null when it doesn't parse.
 */
export function redirectHome(uri: string): string | null {
  try {
    const u = new URL(uri);
    return isLoopbackHost(u.hostname) ? "loopback" : u.origin;
  } catch {
    return null;
  }
}

/** A redirect that only Parachute (or the person's own machine) can receive. */
export function isFirstPartyRedirect(uri: string, hubOrigins: readonly string[]): boolean {
  const home = redirectHome(uri);
  if (home === null) return false;
  if (home === "loopback" || PARACHUTE_APP_ORIGINS.includes(home)) return true;
  return hubOrigins.some((o) => redirectHome(o) === home);
}

/**
 * The names Parachute's own app registers with (exact). The app (desktop, phone and its web build) registers as
 * "Parachute" with a hub (parachute `src/vault/oauth.ts` CLIENT_NAME). Exact on purpose: `looksLikeParachute` reserves
 * any name containing the word, and Claude Code registers as "Claude Code (<server>)", which is
 * "Claude Code (parachute)" when connected the way the hub's own commands say (`mcp-connect-commands.ts`).
 */
export const PARACHUTE_APP_NAMES: ReadonlySet<string> = new Set(["Parachute"]);

/**
 * Schema 34 (T-643 §6.2): Reserved first-party client ids that represent Parachute's own shell/UI on this hub.
 * Public DCR generates a fresh random UUID and can never claim these ids; an operator-authenticated same-hub client
 * (`clients.same_hub === 1`) is also trusted as first-party.
 */
export const RESERVED_SHELL_CLIENT_IDS: ReadonlySet<string> = new Set([
  "parachute-app",
  "parachute-web",
  "parachute-hub-spa",
  "parachute-account",
]);

/**
 * Whether `clientId` identifies Parachute's own pre-registered shell client on this hub (eligible for the top-level
 * `shell: true` JWT claim). Public DCR clients (`same_hub = 0`, even claiming `client_name = "Parachute"` with a
 * loopback redirect) are NEVER shell clients.
 */
export function isShellClient(db: Database, clientId: string): boolean {
  if (RESERVED_SHELL_CLIENT_IDS.has(clientId)) return true;
  try {
    const row = db.query<{ same_hub: number }, [string]>("SELECT same_hub FROM clients WHERE client_id = ?").get(clientId);
    return row?.same_hub === 1;
  } catch (err) {
    if (/no such table/i.test(err instanceof Error ? err.message : String(err))) return false;
    throw err;
  }
}

/**
 * Where Parachute's own app returns, for the consent page's marker (T-476): `"device"` when every redirect is
 * loopback, `"elsewhere"` when every redirect is first-party but not all on this device, or null when the client
 * isn't Parachute's own. Parachute's own means one of `PARACHUTE_APP_NAMES` (reserved by `clientNameProblem` for
 * first-party redirects) AND every registered redirect first-party (`isFirstPartyRedirect`), checked again here because
 * an operator's registration may use the name for any redirect. A loopback redirect alone is not enough: Claude Code
 * returns to loopback too, and what it reads goes to its maker. Accepted: software already on the person's machine
 * can register "Parachute" with a loopback redirect, as it could before; the page still shows where it returns.
 */
export function parachuteAppHome(
  name: string | null,
  redirectUris: readonly string[],
  hubOrigins: readonly string[],
): "device" | "elsewhere" | null {
  if (!name || !PARACHUTE_APP_NAMES.has(name) || redirectUris.length === 0) return null;
  if (!redirectUris.every((u) => isFirstPartyRedirect(u, hubOrigins))) return null;
  return redirectUris.every((u) => redirectHome(u) === "loopback") ? "device" : "elsewhere";
}

/**
 * Why DCR must refuse this `client_name`, or null when it may register.
 * `operatorRegistered`: the registration authenticated as this hub's admin
 * (bearer `hub:admin`, or an admin's session on the hub's own origin), which
 * may use any name. Otherwise a Parachute-looking name needs every redirect_uri to be
 * first-party (`isFirstPartyRedirect`), or be a known first-party name.
 */
export function clientNameProblem(
  name: unknown,
  redirectUris: readonly string[],
  hubOrigins: readonly string[],
  operatorRegistered: boolean,
): string | null {
  if (name === undefined || name === null) return null;
  if (typeof name !== "string") return "client_name must be a string";
  if (name.length > CLIENT_NAME_MAX_LENGTH) {
    return `client_name must be at most ${CLIENT_NAME_MAX_LENGTH} characters`;
  }
  if (operatorRegistered || !looksLikeParachute(name)) return null;
  if (FIRST_PARTY_NAMES_FROM_ANYWHERE.has(name)) return null;
  if (redirectUris.every((u) => isFirstPartyRedirect(u, hubOrigins))) return null;
  return "client_name is reserved for Parachute's own apps; choose a name of your own";
}

export function verifyClientSecret(client: OAuthClient, presented: string): boolean {
  if (!client.clientSecretHash) return false;
  const presentedHash = createHash("sha256").update(presented).digest("hex");
  return timingSafeEqualHex(client.clientSecretHash, presentedHash);
}

function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

/**
 * Light validation — refuses obviously-wrong shapes (relative paths, javascript:
 * URIs). Doesn't try to match a registered URI; that's `requireRegisteredRedirectUri`.
 */
export function isValidRedirectUri(uri: string): boolean {
  // hub#663: reject control chars (C0 0x00-0x1f + DEL 0x7f) in the RAW input
  // BEFORE URL parsing normalizes/strips them. A `\r`/`\n`/NUL smuggled into a
  // redirect_uri is a header/log-injection vector even though our exact-match +
  // verbatim foreign-storage neutralize it downstream — spec-forbidden hygiene.
  // (Charcode scan rather than a control-char regex literal, which biome's
  // noControlCharactersInRegex rightly flags as an easy footgun.)
  for (let i = 0; i < uri.length; i++) {
    const c = uri.charCodeAt(i);
    if (c <= 0x1f || c === 0x7f) return false;
  }
  try {
    const u = new URL(uri);
    if (u.protocol === "javascript:" || u.protocol === "data:") return false;
    // hub#663: reject userinfo (`https://x@evil.com/cb`). A redirect target
    // carrying credentials is spec-forbidden and an open-redirect / phishing
    // shape; the protocol allowlist alone let it through.
    if (u.username !== "" || u.password !== "") return false;
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}
