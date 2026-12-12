/**
 * Live-query WebSocket binding — the SELF-HOST (Bun.serve) integration
 * (WS-hibernation migration, 2026-07-04; contract
 * `parachute-cloud/workers/vault/docs/live-query-ws.md`).
 *
 * The cloud door runs this logic inside a per-vault Durable Object with
 * Hibernatable WebSockets; the self-host door runs it in the single long-lived
 * `Bun.serve` process (`server.ts`). Same wire contract, minus hibernation — a
 * self-run Bun box has no per-connection duration bill, so a socket just lives
 * in memory (free): no attachment / rehydration / eviction, no lifetime cap.
 * Per-socket state lives on `ws.data` and is mutated in place.
 *
 * ## Where the pieces live
 *   - `ws-subscribe.ts` — the PURE half (close codes, query validation, chunked
 *     snapshot, message parsing, verb-rank) shared byte-shaped with cloud.
 *   - `subscriptions.ts` — the transport-agnostic manager + `WsSink`
 *     (`{ type, ...data }`), the sole live-transport sink since Phase 5.
 *   - this module — the Bun.serve upgrade decision + `open`/`message`/`close`
 *     handlers + the per-vault live-socket registry (the WS cap).
 *
 * ## First-message auth (fork 2, ratified)
 * The socket is accepted pre-auth; the FIRST message must be
 * `{"type":"auth","token"}` (browsers can't header-auth a WebSocket and the hub
 * ws-bridge drops subprotocols). Auth reuses the FULL self-host auth seam by
 * synthesizing a `Bearer` request — the WS token validates exactly as an HTTP
 * `Authorization` header would (operator bearer / hub JWT / legacy YAML keys /
 * dropped pvt_* → 401). A pending socket that never auths within ~10s is closed
 * 4408. Re-auth on the open socket (client re-sends `auth` on token refresh) may
 * only narrow-or-equal the granted verb (a widen → 4403); no re-snapshot.
 *
 * ## The token keeps counting after the socket opens (T-700 B2)
 * A socket's token is held to what a fresh request with it would get, as the
 * cloud door does:
 *   - Expiry: the token's `exp` is kept on the socket. No frame goes out after
 *     it (checked before every event and on every client frame); the socket
 *     closes 4401 "token expired".
 *   - Everything else that ends a token: every {@link WS_REVALIDATE_MS} each
 *     ready socket's token goes through the full auth seam again. A jti the
 *     hub revoked (a key revoked, a member removed, a password reset; the
 *     vault's list is cached up to 60 s), a grant ended, a YAML key removed:
 *     close 4401. A scope it no longer holds: 4403.
 *   - A re-auth with a fresh token replaces the held token and its `exp`, so a
 *     client that refreshes before expiry stays connected.
 */

import type { Server, ServerWebSocket, WebSocketHandler } from "bun";
import type { Note, Store } from "../core/src/types.ts";
import { toNoteIndex } from "../core/src/notes.ts";
import type { VaultConfig } from "./config.ts";
import { readVaultConfig } from "./config.ts";
import { getVaultStore } from "./vault-store.ts";
import { authenticateVaultRequest, type AuthResult } from "./auth.ts";
import { resetRevocationCache } from "./hub-jwt.ts";
import { hasScopeForVault } from "./scopes.ts";
import {
  expandTokenTagScope,
  filterNotesByTagScope,
  filterNotesByVisibility,
  scopeQueryTags,
  scrubNotesTagsByScope,
} from "./tag-scope.ts";
import { buildLiveMatcher } from "../core/src/live-match.ts";
import {
  subscriptionManager,
  WsSink,
  type SubscriptionHandle,
  type SubscriptionManager,
  type SubscriptionSink,
} from "./subscriptions.ts";
import {
  MAX_WS_SUBSCRIPTIONS,
  WS_AUTH_DEADLINE_MS,
  WS_CLOSE,
  WS_REVALIDATE_MS,
  buildSnapshotFrames,
  SNAPSHOT_NONE_FRAME,
  parseClientMessage,
  sameTagScope,
  subscriptionCapResponse,
  urlFromQuery,
  validateWsSubscribeQuery,
  vaultVerbRank,
} from "./ws-subscribe.ts";

/** Per-connection state on `ws.data`. Mutated in place (no hibernation). */
export interface SubscribeWsData {
  vaultName: string;
  /** Raw query string incl. leading `?` (e.g. `?tag=watch`). */
  rawQuery: string;
  state: "pending" | "ready";
  /** Granted scopes recorded at auth (the re-auth narrow-or-equal check). */
  grantedScopes: string[];
  /** Granted tag-scope (`scoped_tags`) recorded at auth. The live matcher's
   *  tag-scope is frozen at initial auth, so a re-auth that changes this is
   *  refused (4403) rather than silently keeping the old scope. */
  grantedTagScope: string[] | null;
  /** `permissions.skills_pin` recorded at auth (T-641 K2). Frozen in the subscription like the tag scope, so a
   *  re-auth that changes it is refused (4403) and the client reconnects under the new pin. Absent = unpinned. */
  grantedSkillsPin?: string | null;
  /** The token the socket is live under (the last one that authed), checked again every {@link WS_REVALIDATE_MS}.
   *  Null while pending. */
  token: string | null;
  /** The hub JWT's `jti` claim (`AuthResult.caller_jti`), kept so a same-box revocation hook (`revokeTokens`) can
   *  close every live socket under a revoked key immediately (<1 s) without waiting for the periodic B2 sweep. */
  jti?: string | null;
  /** The token's expiry (ms since the epoch); null when it has none (operator bearer, YAML key). No frame after it. */
  expiresAt: number | null;
  /** Counts client re-auths, so an earlier one that answers late doesn't overwrite a later one's token. */
  reauths?: number;
  /** Manager handle once the sub is live (null while pending). */
  handle: SubscriptionHandle | null;
  /** Pending-auth deadline timer (cleared on auth success / close). */
  authTimer: ReturnType<typeof setTimeout> | null;
}

/** Upgrade decision returned to `server.ts`'s fetch. */
export type WsUpgradeVerdict =
  | { kind: "upgraded" }
  | { kind: "response"; response: Response }
  | { kind: "pass" };

export interface SubscribeWsDeps {
  /** Resolve a vault's store. Defaults to the process-wide `getVaultStore`. */
  getStore?: (vaultName: string) => Store;
  /** Read a vault's config. Defaults to `readVaultConfig`. */
  getVaultConfig?: (vaultName: string) => VaultConfig | null;
  /** The subscription manager. Defaults to the process-wide singleton. */
  manager?: SubscriptionManager;
  /**
   * Authenticate a synthesized Bearer request. Defaults to
   * `authenticateVaultRequest` (the full self-host auth seam). Injectable so
   * tests can drive every close-code path (401 → 4401, 403 → 4403) without a
   * live hub JWKS.
   */
  authenticate?: (
    req: Request,
    vaultConfig: VaultConfig,
  ) => Promise<{ error: Response } | AuthResult>;
  /** Per-vault concurrent WS-subscription cap. Defaults to
   *  {@link MAX_WS_SUBSCRIPTIONS}; tests set it low to exercise the 503. */
  maxSubscriptions?: number;
  /** Pending-auth deadline (ms). Defaults to {@link WS_AUTH_DEADLINE_MS};
   *  tests set it low to exercise the 4408 close without a 10s wait. */
  authDeadlineMs?: number;
  /** How often a ready socket's token is checked again. Defaults to {@link WS_REVALIDATE_MS}; tests set it low. */
  revalidateMs?: number;
  /** Test seam for invalidating the revocation cache when `revokeTokens` is called. Defaults to `resetRevocationCache`. */
  resetRevocationCache?: () => void;
}

function json(data: unknown, status = 200): Response {
  return Response.json(data, { status });
}

/** True iff the request is a WebSocket upgrade. */
export function isWebSocketUpgrade(req: Request): boolean {
  return (req.headers.get("upgrade") ?? "").toLowerCase() === "websocket";
}

const SUBSCRIBE_PATH = /^\/vault\/([^/]+)\/api\/subscribe$/;

/**
 * The self-host live-query WebSocket binding: an upgrade-decision function
 * (called from `server.ts`'s fetch BEFORE the normal route pipeline) plus the
 * `Bun.serve` `websocket` handlers. Both share the per-vault live-socket
 * registry (closure state) that enforces the WS cap.
 */
export function createSubscribeWsBinding(deps: SubscribeWsDeps = {}): {
  tryUpgrade: (req: Request, server: Server<SubscribeWsData>, path: string) => WsUpgradeVerdict;
  handlers: WebSocketHandler<SubscribeWsData>;
  /** Close every live socket of one vault (it was deleted), as a server restart did: 1001. */
  closeVault: (vaultName: string) => void;
  /**
   * Immediately close every live socket authenticated by any of `jtis` (4401 "token revoked"), unregister their
   * subscriptions synchronously so zero subsequent writes fan out, and drop the vault's revocation cache (P1-7).
   */
  revokeTokens: (jtis: readonly string[]) => number;
} {
  const getStore = deps.getStore ?? getVaultStore;
  const getVaultConfig = deps.getVaultConfig ?? readVaultConfig;
  const manager = deps.manager ?? subscriptionManager;
  const authenticate = deps.authenticate ?? authenticateVaultRequest;
  const maxSubscriptions = deps.maxSubscriptions ?? MAX_WS_SUBSCRIPTIONS;
  const authDeadlineMs = deps.authDeadlineMs ?? WS_AUTH_DEADLINE_MS;
  const revalidateMs = deps.revalidateMs ?? WS_REVALIDATE_MS;
  const dropRevocationCache = deps.resetRevocationCache ?? resetRevocationCache;

  // Short-lived in-memory set of recently pushed revocations (120 s > the 60 s revocation-list TTL), so an
  // in-flight `authenticatePendingSocket` or `reauthReadySocket` that was awaiting auth/snapshot when `revokeTokens`
  // ran closes immediately instead of registering a revoked socket.
  const RECENT_REVOKE_TTL_MS = 120_000;
  const recentlyRevokedJtis = new Map<string, number>();
  const isRecentlyRevoked = (jti: string | null | undefined): boolean => {
    if (!jti) return false;
    const until = recentlyRevokedJtis.get(jti);
    if (until === undefined) return false;
    if (Date.now() > until) {
      recentlyRevokedJtis.delete(jti);
      return false;
    }
    return true;
  };

  // Per-vault live sockets (pending + ready) — the WS cap counts over these,
  // mirroring the cloud door's `getWebSockets()` live count. A pending socket
  // that never auths self-heals off this set via the ~10s deadline close.
  const liveSockets = new Map<string, Set<ServerWebSocket<SubscribeWsData>>>();
  const liveCount = (vaultName: string): number => liveSockets.get(vaultName)?.size ?? 0;
  const addLiveSocket = (vaultName: string, ws: ServerWebSocket<SubscribeWsData>): void => {
    let set = liveSockets.get(vaultName);
    if (!set) {
      set = new Set();
      liveSockets.set(vaultName, set);
    }
    set.add(ws);
  };
  const removeLiveSocket = (vaultName: string, ws: ServerWebSocket<SubscribeWsData>): void => {
    const set = liveSockets.get(vaultName);
    if (!set) return;
    set.delete(ws);
    if (set.size === 0) liveSockets.delete(vaultName);
  };

  const clearAuthTimer = (ws: ServerWebSocket<SubscribeWsData>): void => {
    if (ws.data.authTimer) {
      clearTimeout(ws.data.authTimer);
      ws.data.authTimer = null;
    }
  };

  /** Drop a socket's manager subscription + registry slot (idempotent). */
  const cleanupSocket = (ws: ServerWebSocket<SubscribeWsData>): void => {
    clearAuthTimer(ws);
    removeLiveSocket(ws.data.vaultName, ws);
    if (ws.data.handle) {
      ws.data.handle.close();
      ws.data.handle = null;
    }
  };

  /** Close a socket with an explicit application code, then tear down its sub
   *  IMMEDIATELY (so no further event fans out to the closing socket). The
   *  `close` handler re-runs cleanup idempotently. */
  const closeWs = (ws: ServerWebSocket<SubscribeWsData>, code: number, reason: string): void => {
    try {
      ws.close(code, reason);
    } catch {
      /* already closing / closed */
    }
    cleanupSocket(ws);
  };

  const closeCodeForAuthError = (res: Response): number =>
    res.status === 403 ? WS_CLOSE.FORBIDDEN : WS_CLOSE.UNAUTHORIZED;

  /** Run the full self-host auth seam on `token`, as a request with it as its `Bearer` would. */
  const authenticateToken = (vaultName: string, rawQuery: string, token: string, vaultConfig: VaultConfig) =>
    authenticate(
      new Request(`http://ws.local/vault/${vaultName}/api/subscribe${rawQuery}`, {
        headers: { Authorization: `Bearer ${token}` },
      }),
      vaultConfig,
    );

  /** Past the held token's `exp`: close 4401 and say so (the caller then sends nothing). */
  const closeIfExpired = (ws: ServerWebSocket<SubscribeWsData>): boolean => {
    const exp = ws.data.expiresAt;
    if (exp === null || Date.now() < exp) return false;
    closeWs(ws, WS_CLOSE.UNAUTHORIZED, "token expired");
    return true;
  };

  /**
   * Hold a ready socket to a fresh auth answer for `token` (a client re-auth, or the periodic check). Refused → close
   * (4401 / 4403). Otherwise the answer may only narrow-or-equal the verb, must still read this vault, and must keep
   * the frozen tag scope and skills pin (any change → 4403, the client reconnects and the initial path re-derives
   * scope; SSE reconnects did that every time, see `sameTagScope`). Kept: the socket now lives under `token` and its
   * `exp`.
   */
  function holdTo(
    ws: ServerWebSocket<SubscribeWsData>,
    token: string,
    auth: { error: Response } | AuthResult,
    source: "re-auth" | "recheck",
  ): void {
    const reauth = source === "re-auth";
    const { vaultName, grantedScopes, grantedTagScope, grantedSkillsPin } = ws.data;
    if ("error" in auth) {
      closeWs(ws, closeCodeForAuthError(auth.error), reauth ? "re-auth failed" : "token no longer valid");
      return;
    }
    if (!hasScopeForVault(auth.scopes, vaultName, "read")) {
      closeWs(ws, WS_CLOSE.FORBIDDEN, "insufficient scope");
      return;
    }
    if (vaultVerbRank(auth.scopes, vaultName) > vaultVerbRank(grantedScopes, vaultName)) {
      closeWs(ws, WS_CLOSE.FORBIDDEN, reauth ? "re-auth widens scope" : "scope changed");
      return;
    }
    if (!sameTagScope(auth.scoped_tags, grantedTagScope)) {
      closeWs(ws, WS_CLOSE.FORBIDDEN, reauth ? "re-auth changes tag scope" : "tag scope changed");
      return;
    }
    // The same for the skills pin: a subscription opened unpinned (or under another pin) must not keep streaming skills.
    if ((auth.skills_pin ?? null) !== (grantedSkillsPin ?? null)) {
      closeWs(ws, WS_CLOSE.FORBIDDEN, reauth ? "re-auth changes skills pin" : "skills pin changed");
      return;
    }
    if (isRecentlyRevoked(auth.caller_jti)) {
      closeWs(ws, WS_CLOSE.UNAUTHORIZED, "token revoked");
      return;
    }
    ws.data.grantedScopes = auth.scopes;
    ws.data.token = token;
    ws.data.jti = auth.caller_jti ?? null;
    ws.data.expiresAt = auth.expires_at ?? null;
  }

  // The periodic check: one timer for the binding, running only while some socket is ready.
  let revalidateTimer: ReturnType<typeof setInterval> | null = null;
  let revalidating = false;
  const ensureRevalidating = (): void => {
    if (revalidateTimer || revalidateMs <= 0) return;
    revalidateTimer = setInterval(() => void revalidateAll(), revalidateMs);
    (revalidateTimer as { unref?: () => void }).unref?.();
  };

  /** Check every ready socket's token again through the full auth seam (each distinct token once per round). */
  async function revalidateAll(): Promise<void> {
    if (revalidating) return; // a slow round (the revocation list refetching) isn't stacked on
    const ready = [...liveSockets.values()].flatMap((set) => [...set]).filter((ws) => ws.data.handle !== null);
    if (ready.length === 0) {
      if (revalidateTimer) clearInterval(revalidateTimer);
      revalidateTimer = null;
      return;
    }
    revalidating = true;
    const answers = new Map<string, Promise<{ error: Response } | AuthResult>>();
    try {
      await Promise.all(
        ready.map(async (ws) => {
          if (closeIfExpired(ws)) return;
          const { vaultName, rawQuery, token } = ws.data;
          if (token === null) return;
          const vaultConfig = getVaultConfig(vaultName);
          if (!vaultConfig) {
            closeWs(ws, WS_CLOSE.PROTOCOL, "vault not found");
            return;
          }
          const key = `${vaultName}\n${token}`;
          let answer = answers.get(key);
          if (!answer) {
            answer = authenticateToken(vaultName, rawQuery, token, vaultConfig);
            answers.set(key, answer);
          }
          let auth: { error: Response } | AuthResult;
          try {
            auth = await answer;
          } catch (err) {
            console.warn(`[ws] re-checking a live socket's token in ${vaultName} threw: ${err instanceof Error ? err.message : String(err)}`);
            return;
          }
          // Closed meanwhile, or the client re-authed with a newer token: this answer is about a token it no longer holds.
          if (ws.data.handle === null || ws.data.token !== token) return;
          holdTo(ws, token, auth, "recheck");
        }),
      );
    } finally {
      revalidating = false;
    }
  }

  /**
   * First auth on a pending socket. On success: build the matcher + tag-scope +
   * snapshot (all awaited), then SYNCHRONOUSLY flip → ready, register, and flush
   * the chunked snapshot (no await between register and flush, so a deferred
   * hook dispatch can't slip a live event ahead of the snapshot — the SSE
   * ordering). Failure → 4401 (auth) / 4403 (scope) / 4400 (bad query).
   */
  async function authenticatePendingSocket(ws: ServerWebSocket<SubscribeWsData>, token: string): Promise<void> {
    const { vaultName, rawQuery } = ws.data;
    const vaultConfig = getVaultConfig(vaultName);
    if (!vaultConfig) {
      closeWs(ws, WS_CLOSE.PROTOCOL, "vault not found");
      return;
    }
    let store: Store;
    try {
      store = getStore(vaultName);
    } catch {
      closeWs(ws, WS_CLOSE.PROTOCOL, "vault not available");
      return;
    }

    // Reuse the FULL self-host auth seam via a synthesized Bearer request.
    const auth = await authenticateToken(vaultName, rawQuery, token, vaultConfig);
    if ("error" in auth) {
      closeWs(ws, closeCodeForAuthError(auth.error), "auth failed");
      return;
    }
    if (isRecentlyRevoked(auth.caller_jti)) {
      closeWs(ws, WS_CLOSE.UNAUTHORIZED, "token revoked");
      return;
    }
    // Subscribe is a READ operation (admin ⊇ write ⊇ read).
    if (!hasScopeForVault(auth.scopes, vaultName, "read")) {
      closeWs(ws, WS_CLOSE.FORBIDDEN, "insufficient scope");
      return;
    }

    // Query was validated at upgrade; re-validate from the stored raw string.
    const validated = validateWsSubscribeQuery(urlFromQuery(rawQuery));
    if ("error" in validated) {
      closeWs(ws, WS_CLOSE.PROTOCOL, "invalid subscription query");
      return;
    }
    // Lean list subscriptions (`include_content=false`) ship the `NoteIndex`
    // projection — snapshot + live upserts — instead of full note bodies.
    const lean = !validated.includeContent;
    // `snapshot=none` (T-700 F11): no snapshot notes, one `{type:"snapshot", mode:"none", notes:[], done:true}` frame
    // instead. A tag-scoped or skills-pinned sub still reads the matching set, because it holds those ids (`heldIds`)
    // to know which removals to send; an unscoped one holds nothing, so it skips the read too.
    const snapshotNone = validated.snapshotNone;

    let tagScopeAllowed: Set<string> | null;
    let matcher;
    let snapshotNotes: Note[];
    try {
      tagScopeAllowed = await expandTokenTagScope(store, auth.scoped_tags);
      // Neutralise out-of-scope tags NAMED IN THE SUBSCRIPTION QUERY
      // (vault#675) — subscribing to `?tag=<out-of-scope>` and watching for
      // frames is the same existence oracle as the one-shot query, just
      // spread over time. Scoped ONCE here, after auth (the upgrade-time
      // parse in `validateWsSubscribeQuery` runs before the socket has a
      // token), and the SAME opts feed both the matcher and the snapshot —
      // so live/snapshot predicate parity holds by construction.
      const scopedOpts = scopeQueryTags(validated.queryOpts, tagScopeAllowed, auth.scoped_tags);
      matcher = await buildLiveMatcher(store, scopedOpts);
      const holdsIds = auth.scoped_tags !== null || !!auth.skills_pin;
      if (snapshotNone && !holdsIds) {
        snapshotNotes = [];
      } else {
        // Snapshot = the COMPLETE scoped matching set — strip paging so snapshot ⊇ live.
        const raw = await store.queryNotes({
          ...scopedOpts,
          limit: Number.MAX_SAFE_INTEGER,
          offset: undefined,
        });
        snapshotNotes = filterNotesByVisibility(store.db, raw, tagScopeAllowed, auth.scoped_tags, auth.skills_pin ?? null);
      }
    } catch {
      closeWs(ws, WS_CLOSE.PROTOCOL, "snapshot query failed");
      return;
    }
    // Project AFTER the tag-scope filter (which reads note.tags). `toNoteIndex`
    // is the SAME lean shape the REST list route returns, so a client that
    // renders REST lists renders these snapshot frames unchanged.
    //
    // Then scrub each surviving note's `.tags` down to the in-scope subset
    // (vault#568) — a snapshot is a read, and it must not disclose the NAMES
    // of a visible note's out-of-scope co-tags any more than `GET /api/notes`
    // does. Scrubbing AFTER the projection keeps the filter reading the full
    // tag set. No-op for an unscoped subscription.
    const frames = snapshotNone ? [SNAPSHOT_NONE_FRAME] : buildSnapshotFrames(
      lean
        ? scrubNotesTagsByScope(snapshotNotes.map(toNoteIndex), tagScopeAllowed, auth.scoped_tags)
        : scrubNotesTagsByScope(snapshotNotes, tagScopeAllowed, auth.scoped_tags),
    );

    // --- SYNCHRONOUS from here (no await) so no write interleaves between
    //     register and the snapshot flush.
    if (isRecentlyRevoked(auth.caller_jti)) {
      closeWs(ws, WS_CLOSE.UNAUTHORIZED, "token revoked");
      return;
    }
    clearAuthTimer(ws);
    ws.data.state = "ready";
    ws.data.grantedScopes = auth.scopes;
    ws.data.grantedTagScope = auth.scoped_tags;
    ws.data.grantedSkillsPin = auth.skills_pin ?? null;
    ws.data.token = token;
    ws.data.jti = auth.caller_jti ?? null;
    ws.data.expiresAt = auth.expires_at ?? null;
    // Every live event passes the expiry check first: past `exp`, the socket closes 4401 and the event isn't sent.
    const wsSink = new WsSink(ws);
    const sink: SubscriptionSink = {
      send: (event, data) => (closeIfExpired(ws) ? false : wsSink.send(event, data)),
      close: () => wsSink.close(),
    };
    const handle = manager.register({
      vaultName,
      matcher,
      tagScopeAllowed,
      tagScopeRaw: auth.scoped_tags,
      sink,
      heldIds: snapshotNotes.map((n) => n.id),
      lean,
      tracksFlush: false,
      countsTowardCap: false,
      grant: auth.grant ?? null,
      skillsPin: auth.skills_pin ?? null,
    });
    if (!handle) {
      closeWs(ws, WS_CLOSE.PROTOCOL, "could not register subscription");
      return;
    }
    ws.data.handle = handle;
    ensureRevalidating();

    // The snapshot was built after awaits: a token that ran out meanwhile gets none of it.
    if (closeIfExpired(ws)) return;
    for (const frame of frames) if (!wsSink.sendRaw(frame)) break;
  }

  /**
   * Re-auth on an open socket (client re-sends `auth` on token refresh): re-validate, then hold the socket to the new
   * token (`holdTo`: narrow-or-equal verb, same tag scope and skills pin). NO re-snapshot, NO re-register: the matcher
   * and socket are unchanged; the socket now lives under the new token and its `exp`, so a client that refreshes before
   * expiry stays connected.
   */
  async function reauthReadySocket(ws: ServerWebSocket<SubscribeWsData>, token: string): Promise<void> {
    const { vaultName, rawQuery } = ws.data;
    const vaultConfig = getVaultConfig(vaultName);
    if (!vaultConfig) {
      closeWs(ws, WS_CLOSE.PROTOCOL, "vault not found");
      return;
    }
    const seq = (ws.data.reauths = (ws.data.reauths ?? 0) + 1);
    const auth = await authenticateToken(vaultName, rawQuery, token, vaultConfig);
    if (ws.data.handle === null || ws.data.reauths !== seq) return; // closed, or a later re-auth came, while this ran
    holdTo(ws, token, auth, "re-auth");
  }

  function tryUpgrade(req: Request, server: Server<SubscribeWsData>, path: string): WsUpgradeVerdict {
    const match = path.match(SUBSCRIBE_PATH);
    if (!match) return { kind: "pass" };
    const vaultName = match[1]!;

    // WS upgrades are GET.
    if (req.method !== "GET") {
      return { kind: "response", response: json({ error: "Method not allowed", message: "subscribe is GET-only" }, 405) };
    }
    if (!getVaultConfig(vaultName)) {
      return { kind: "response", response: json({ error: "Vault not found", vault: vaultName }, 404) };
    }

    const url = new URL(req.url);
    // Same query rejects as the SSE route (byte-identical 400 body), plus a bad `snapshot`, which only this route takes.
    const validated = validateWsSubscribeQuery(url);
    if ("error" in validated) return { kind: "response", response: validated.error };

    // Per-vault WS cap (over the live sockets) — pending sockets count, and
    // self-heal off the set via the ~10s auth-deadline close.
    if (liveCount(vaultName) >= maxSubscriptions) {
      return { kind: "response", response: subscriptionCapResponse() };
    }

    const data: SubscribeWsData = {
      vaultName,
      rawQuery: url.search,
      state: "pending",
      grantedScopes: [],
      grantedTagScope: null,
      token: null,
      jti: null,
      expiresAt: null,
      handle: null,
      authTimer: null,
    };
    const ok = server.upgrade(req, { data });
    if (ok) return { kind: "upgraded" };
    // Not a valid WS handshake (missing Sec-WebSocket-* headers).
    return {
      kind: "response",
      response: json({ error: "Expected a WebSocket upgrade request" }, 426),
    };
  }

  const handlers: WebSocketHandler<SubscribeWsData> = {
    open(ws) {
      addLiveSocket(ws.data.vaultName, ws);
      // Pending-auth deadline: an accepted socket that never auths is closed
      // 4408. `unref` so the timer never holds the process (or a test) open.
      const timer = setTimeout(() => {
        if (ws.data.state === "pending") closeWs(ws, WS_CLOSE.AUTH_TIMEOUT, "auth timeout");
      }, authDeadlineMs);
      (timer as { unref?: () => void }).unref?.();
      ws.data.authTimer = timer;
    },

    async message(ws, message) {
      // Any frame on a ready socket past its token's `exp` (a ping, a late re-auth): closed 4401, nothing answered.
      if (ws.data.state === "ready" && closeIfExpired(ws)) return;
      // Client-driven liveness: the literal `ping` string → `pong`. Never JSON,
      // so it short-circuits before `parseClientMessage`.
      if (typeof message === "string" && message === "ping") {
        try {
          ws.send("pong");
        } catch {
          /* socket gone */
        }
        return;
      }

      const parsed = parseClientMessage(message as string | Uint8Array);
      if (parsed.kind === "malformed") {
        closeWs(ws, WS_CLOSE.PROTOCOL, "malformed message");
        return;
      }

      if (ws.data.state === "pending") {
        if (parsed.kind !== "auth") {
          closeWs(ws, WS_CLOSE.PROTOCOL, "expected auth message");
          return;
        }
        await authenticatePendingSocket(ws, parsed.token);
      } else if (parsed.kind === "auth") {
        await reauthReadySocket(ws, parsed.token);
      }
      // Any other message on a ready socket: ignored (forward-compat).
    },

    close(ws) {
      cleanupSocket(ws);
    },
  };

  const closeVault = (vaultName: string): void => {
    for (const ws of [...(liveSockets.get(vaultName) ?? [])]) closeWs(ws, 1001, "Server closed");
  };

  const revokeTokens = (jtis: readonly string[]): number => {
    const clean = new Set<string>();
    for (const jti of jtis) {
      if (typeof jti === "string" && jti.length > 0) clean.add(jti);
    }
    if (clean.size === 0) return 0;
    dropRevocationCache();
    const now = Date.now();
    for (const [k, until] of recentlyRevokedJtis) {
      if (now > until) recentlyRevokedJtis.delete(k);
    }
    const expiresAt = now + RECENT_REVOKE_TTL_MS;
    for (const jti of clean) recentlyRevokedJtis.set(jti, expiresAt);
    let closed = 0;
    for (const set of liveSockets.values()) {
      for (const ws of [...set]) {
        if (ws.data.jti !== null && ws.data.jti !== undefined && clean.has(ws.data.jti)) {
          closeWs(ws, WS_CLOSE.UNAUTHORIZED, "token revoked");
          closed++;
        }
      }
    }
    return closed;
  };

  return { tryUpgrade, handlers, closeVault, revokeTokens };
}
