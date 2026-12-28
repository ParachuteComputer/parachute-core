/**
 * The friend's side of sharing a vault, and the names every sharer reads (share-invites.ts; app docs/design/SHARING.md).
 *
 *   POST /account/invites/look    {code}   anyone holding the code → {vault, from, name, role, can, expires_at}; nothing used
 *   POST /account/invites/accept  {code}   NIP-98 by the friend's key → the same, and the friend joins at that role
 *   GET  /account/vaults/<v>/names?by=…    a token for <v> (aud `vault.<v>`) → {names: {<by>: {name, you}}}
 *   DELETE /account/vaults/<v>/membership  NIP-98 by the person's key, Parachute's own sign-in, or cookie session → leaves <v>
 *
 * `look` and `accept` answer every failure with one 404 `no_invite` (a bad, used, taken-back or expired code; a key
 * that is a hub admin or already reaches the vault), so a stranger learns nothing. Both are rate limited per address;
 * the code is 256 bits, so the limit is a floor, not the defense.
 */
import type { Database } from "bun:sqlite";
import { extractBearerToken } from "./admin-auth.ts";
import { HOST_ADMIN_SCOPE } from "./admin-vaults.ts";
import { channelGrantVia } from "./channel-reconciler.ts";
import { listChannelVaults } from "./channel-vaults.ts";
import {
  RESERVED_SHELL_CLIENT_IDS,
  getClient,
  parachuteAppHome,
  redirectHome,
} from "./clients.ts";
import { verifyCsrfToken } from "./csrf.ts";
import { validateAccessToken } from "./jwt-sign.ts";
import {
  NostrHttpAuthError,
  type NostrReplayCache,
  extractNostrEvent,
  isNostrAuthorization,
  resolveNostrPrincipal,
  verifyNostrHttpEvent,
} from "./nostr-http-auth.ts";
import { isSameOriginRequest } from "./origin-check.ts";
import { RateLimiter, clientIpFromRequest } from "./rate-limit.ts";
import { ACCOUNT_SELF_ADMIN_SCOPE } from "./scope-explanations.ts";
import { findActiveSession } from "./sessions.ts";
import { acceptInvite, lookInvite, namesFor, reachesVault } from "./share-invites.ts";
import { getUserById, isHubAdmin } from "./users.ts";
import { type VaultGrantsDeps, endMembership } from "./vault-grants.ts";
import { listVaultNamesFromPath } from "./vault-names.ts";
import { getVaultOwner } from "./vault-owners.ts";
import { notThePersonsOwn } from "./vault-words.ts";

export interface ApiShareInvitesDeps {
  db: Database;
  /** The hub's origins a token's `iss` may name. */
  knownIssuers: readonly string[];
  manifestPath: string;
  now?: () => Date;
  replay?: NostrReplayCache;
}

/** 30 looks or accepts per address per 10 minutes. */
export const shareInviteRateLimiter = new RateLimiter(30, 10 * 60 * 1000);

/** Bearer or NIP-98, never a cookie, so any origin may call (as the account MCP: account-mcp-http.ts). */
const CORS = { "access-control-allow-origin": "*", "access-control-expose-headers": "Retry-After" };
const jsonNoCors = (status: number, body: unknown, extraHeaders: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...extraHeaders },
  });
const json = (status: number, body: unknown) => jsonNoCors(status, body, CORS);
const preflight = (methods: string) =>
  new Response(null, {
    status: 204,
    headers: {
      ...CORS,
      "access-control-allow-methods": methods,
      "access-control-allow-headers": "Authorization, Content-Type",
      "access-control-max-age": "86400",
    },
  });
const noInvite = () =>
  json(404, {
    error: "no_invite",
    message: "That invite isn't open: it may be used, taken back or past its date.",
  });

async function readCode(bytes: Uint8Array): Promise<unknown> {
  try {
    const body = JSON.parse(new TextDecoder().decode(bytes)) as { code?: unknown };
    return body && typeof body === "object" ? body.code : null;
  } catch {
    return null;
  }
}

/** Routes `/account/invites/look` and `/account/invites/accept`; null for any other path. */
export async function routeShareInvites(
  req: Request,
  pathname: string,
  deps: ApiShareInvitesDeps,
): Promise<Response | null> {
  if (pathname !== "/account/invites/look" && pathname !== "/account/invites/accept") return null;
  if (req.method === "OPTIONS") return preflight("POST, OPTIONS");
  if (req.method !== "POST") return json(405, { error: "method_not_allowed", message: "use POST" });
  const now = deps.now ?? (() => new Date());
  const limited = shareInviteRateLimiter.checkAndRecord(clientIpFromRequest(req), now());
  if (!limited.allowed) {
    return new Response(
      JSON.stringify({ error: "rate_limited", message: "Too many tries. Wait a few minutes." }),
      {
        status: 429,
        headers: {
          "content-type": "application/json",
          "retry-after": String(limited.retryAfterSeconds ?? 60),
          ...CORS,
        },
      },
    );
  }
  const bytes = new Uint8Array(await req.arrayBuffer());
  if (bytes.byteLength > 4096) return noInvite();
  const code = await readCode(bytes);
  if (pathname === "/account/invites/look") {
    const view = lookInvite(deps.db, code, now());
    return view ? json(200, view) : noInvite();
  }
  // accept: the friend's key signs this request (NIP-98: this URL, POST, the body's hash, fresh, once)
  let pubkey: string;
  try {
    const event = extractNostrEvent(req);
    verifyNostrHttpEvent(req, event, { now, replay: deps.replay, body: bytes });
    pubkey = event.pubkey;
  } catch {
    return json(401, {
      error: "unauthorized",
      message: "Accepting an invite is signed with your key.",
    });
  }
  const outcome = await acceptInvite(
    deps.db,
    pubkey,
    code,
    new Set(listVaultNamesFromPath(deps.manifestPath)),
    now,
  );
  return outcome.ok ? json(200, outcome.view) : noInvite();
}

/** `GET /account/vaults/<v>/names?by=<stamp>&by=…`, with a token minted for that vault. */
export async function handleVaultNames(
  req: Request,
  vault: string,
  deps: ApiShareInvitesDeps,
): Promise<Response> {
  if (req.method === "OPTIONS") return preflight("GET, OPTIONS");
  if (req.method !== "GET") return json(405, { error: "method_not_allowed", message: "use GET" });
  let sub: string;
  try {
    const { payload } = await validateAccessToken(
      deps.db,
      extractBearerToken(req),
      deps.knownIssuers,
    );
    if (payload.aud !== `vault.${vault}` || typeof payload.sub !== "string")
      throw new Error("not for this vault");
    sub = payload.sub;
  } catch {
    return json(401, { error: "unauthorized", message: "A token for this vault is needed." });
  }
  // the token's person still reaches the vault (an ended member's tokens are revoked too; this is the second lock)
  if (!reachesVault(deps.db, sub, vault))
    return json(401, { error: "unauthorized", message: "A token for this vault is needed." });
  const stamps = new URL(req.url).searchParams.getAll("by");
  return json(200, { names: namesFor(deps.db, vault, sub, stamps) });
}

/**
 * Why a token isn't a sign-in: the hub's registry says it was minted on request (`POST /account/vault-token/<v>`,
 * `/api/auth/mint-token`, `parachute auth mint-token`, …), so a script may hold it; null for an OAuth sign-in, or a
 * short account token the hub keeps no row for. Every kind but a sign-in is refused, so a new kind is too.
 */
function mintedForAScript(db: Database, payload: Record<string, unknown>): string | null {
  if (typeof payload.jti !== "string") return null;
  const row = db
    .query<{ created_via: string | null }, [string]>("SELECT created_via FROM tokens WHERE jti = ?")
    .get(payload.jti);
  return row && row.created_via !== "oauth_refresh" ? "this is a token minted for a script" : null;
}

/**
 * Why a sign-in for the vault is another app's and not the person's own Parachute; null when it is theirs. A vault
 * scope lets an app use the vault, never end the person's place in it, so only a client nobody else can be counts: this
 * hub's own pages (reserved ids), or one named Parachute that returns only to Parachute's own web addresses. Not one
 * that may return to this device, which any program here can register as (the app there signs with the person's key), nor
 * `same_hub`, which an owner's registration gives any app.
 */
function anotherApp(
  db: Database,
  payload: Record<string, unknown>,
  hubOrigins: readonly string[],
): string | null {
  const id = typeof payload.client_id === "string" ? payload.client_id : "";
  if (RESERVED_SHELL_CLIENT_IDS.has(id)) return null;
  const client = getClient(db, id);
  const own =
    client &&
    parachuteAppHome(client.clientName, client.redirectUris, hubOrigins) !== null &&
    client.redirectUris.every((u) => redirectHome(u) !== "loopback");
  return own ? null : "this is another app's sign-in";
}

/**
 * `DELETE /account/vaults/<v>/membership`: a person the vault is shared with leaves it, on their own.
 *
 * Only the person themself may: a request signed by a key linked to them (NIP-98, as accepting an invite), Parachute's
 * own sign-in for `<v>` (a Bearer with `aud: vault.<v>` and a `vault:<v>:*` scope, {@link anotherApp}), their account's
 * admin Bearer (`aud: account`, `account:self:admin`, as `/account/delete` takes), or their browser session (same
 * origin, with the CSRF token). Refused: any other app or AI they signed in to by OAuth, a key made for an app or an
 * agent, one held to part of the vault (vault-words.ts `notThePersonsOwn`), and a token minted for a script.
 * The hub's owner and the person who made the vault (`vault_owners`) can't leave it: 403 `owner_cannot_leave`.
 * Someone a bound channel's roster let in leaves by leaving the channel: 409 `channel_member` (its reconciler would
 * file the role again).
 *
 * Leaving ends the membership exactly as the owner ending it does (vault-grants.ts `endMembership`): the role, every
 * credential of theirs naming `<v>`, their consent, and the grants the vault keeps for their typed keys.
 * 200 `{ok, left}`; 404 `not_member` (a key, cookie or account Bearer) or 401 (a vault sign-in, revoked once they left)
 * when there is nothing to leave.
 *
 * Carries no wildcard CORS itself: hub-server.ts adds the bearer-only CORS headers when no cookie came.
 */
export async function handleVaultLeave(
  req: Request,
  vault: string,
  deps: ApiShareInvitesDeps &
    VaultGrantsDeps & {
      /** The hub's origins as set, never one from the request's Host, which an app picks ({@link anotherApp}). */
      setOrigins: readonly string[];
    },
): Promise<Response> {
  if (req.method !== "DELETE") {
    return jsonNoCors(
      405,
      { error: "method_not_allowed", message: "use DELETE" },
      { allow: "DELETE" },
    );
  }
  const now = deps.now ?? (() => new Date());
  const refuse = (status: number, error: string, message: string) =>
    jsonNoCors(status, { error, message });
  let userId: string;
  let isVaultBearer = false;

  if (isNostrAuthorization(req)) {
    try {
      const event = extractNostrEvent(req);
      const body = new Uint8Array(await req.arrayBuffer());
      verifyNostrHttpEvent(req, event, { now, replay: deps.replay, body });
      userId = (await resolveNostrPrincipal(deps.db, event, { autoProvision: false, now })).userId;
    } catch (e) {
      if (!(e instanceof NostrHttpAuthError)) throw e;
      return refuse(401, "unauthorized", "Leaving a vault is signed with your own key.");
    }
  } else if (req.headers.has("authorization")) {
    let payload: Record<string, unknown>;
    try {
      payload = (await validateAccessToken(deps.db, extractBearerToken(req), deps.knownIssuers))
        .payload as Record<string, unknown>;
    } catch {
      return refuse(401, "unauthorized", "A valid token for this vault is needed.");
    }
    const sub = typeof payload.sub === "string" && payload.sub.length > 0 ? payload.sub : null;
    if (!sub || !getUserById(deps.db, sub))
      return refuse(401, "unauthorized", "A valid token for this vault is needed.");
    const scopes =
      typeof payload.scope === "string" ? payload.scope.split(/\s+/).filter(Boolean) : [];
    isVaultBearer =
      payload.aud === `vault.${vault}` &&
      !scopes.some((s) => s.startsWith("account:")) &&
      ["read", "write", "admin"].some((verb) => scopes.includes(`vault:${vault}:${verb}`));
    const isAccountAdminBearer =
      payload.aud === "account" &&
      (scopes.includes(ACCOUNT_SELF_ADMIN_SCOPE) || scopes.includes(HOST_ADMIN_SCOPE));
    if (!isVaultBearer && !isAccountAdminBearer) {
      return refuse(
        403,
        "insufficient_scope",
        "Leaving a vault takes your own sign-in for it, or your account's own credential.",
      );
    }
    const notYours =
      notThePersonsOwn(deps.db, payload) ??
      mintedForAScript(deps.db, payload) ??
      (isVaultBearer ? anotherApp(deps.db, payload, deps.setOrigins) : null);
    if (notYours)
      return refuse(
        403,
        "insufficient_scope",
        `${notYours}: leaving a vault is done by you, signed with your key or in your browser on the hub.`,
      );
    userId = sub;
  } else {
    const session = findActiveSession(deps.db, req, now);
    if (!session) return refuse(401, "unauthenticated", "Sign in, or send a token for this vault.");
    if (!isSameOriginRequest(req, deps.knownIssuers))
      return refuse(403, "foreign_origin", "Cross-origin request refused.");
    if (!verifyCsrfToken(req, req.headers.get("x-csrf-token")))
      return refuse(403, "csrf_failed", "Missing or invalid CSRF token.");
    userId = session.userId;
  }

  const notMember = () =>
    isVaultBearer
      ? refuse(401, "unauthorized", "A token for this vault is needed.")
      : refuse(404, "not_member", `You are not a member of vault "${vault}".`);
  if (isHubAdmin(deps.db, userId))
    return refuse(
      403,
      "owner_cannot_leave",
      "The hub's owner reaches every vault and can't leave one.",
    );
  if (getVaultOwner(deps.db, vault) === userId) {
    return refuse(
      403,
      "owner_cannot_leave",
      "You made this vault, so you can't leave it. Delete it instead, or ask the hub's owner.",
    );
  }
  const row = deps.db
    .query<{ granted_via: string | null }, [string, string]>(
      "SELECT granted_via FROM user_vaults WHERE user_id = ? AND vault_name = ?",
    )
    .get(userId, vault);
  if (!row) return notMember();
  // a channel binding's roster wrote this row, and its reconciler writes it again on its next pass (a `frozen` binding
  // only waits to: set back to `sync`, it files everyone on its roster): leaving here would answer 200 and let them
  // back in unasked, so they leave by leaving the channel. A row whose binding was detached (DELETE
  // /api/channel-vaults) is no longer rewritten, so it is left like any other.
  const rewrittenBy = listChannelVaults(deps.db, vault).find(
    (b) => channelGrantVia(b.relayHost, b.channelId) === row.granted_via,
  );
  if (rewrittenBy) {
    return refuse(
      409,
      "channel_member",
      "You're in this vault through a channel it's bound to: leave the channel to leave the vault.",
    );
  }

  if (!(await endMembership(deps, userId, vault, now()))) return notMember();
  console.log(`vault access left: vault=${vault} subject_user_id=${userId} via=membership`);
  return jsonNoCors(200, { ok: true, left: vault });
}
