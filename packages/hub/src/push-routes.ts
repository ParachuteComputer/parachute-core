/**
 * The hub's push routes (T-668 Phase 2.3).
 *
 *   GET    /account/push/key                 the VAPID key a device subscribes with: { key_id, vapid, account_id, relay, play }
 *   POST   /account/push/devices             register or renew this device (Parachute's own app only: `shell`)
 *                                            { endpoint, keys, key_id, platform, label, detail?, visible_only?: true/false/1/0 }
 *   GET    /account/push/devices             the caller's devices (never their endpoints or keys)
 *   DELETE /account/push/devices/:id         remove one of the caller's devices
 *   POST   /account/push/devices/:id/test    send a real test push (shell only; 6 an hour per person)
 *   GET    /account/push/mutes               the caller's mutes
 *   PUT    /account/push/mutes               { vault, source? } mute a vault ('' or no source) or one source in it
 *                                            (source: the label the hub gives the key, push-deliver.ts sourceLabel, uncut;
 *                                            a push shows it cut to 64 characters)
 *   DELETE /account/push/mutes               { vault, source? } unmute
 *   POST   /internal/push/deliver            a vault on this box hands over a notification event (loopback only)
 *
 * Who may call: a hub-signed token that names a person (its `person` claim, jwt-sign.ts), or the person's hub
 * session cookie. Registering a device and sending a test need Parachute's own app (`shell: true`), so a third-party
 * app holding the person's token can't point their notifications somewhere else. A cookie mutation needs the same
 * origin and the CSRF token in `x-csrf-token`. Unknown body fields are ignored, so an app newer than its hub works.
 */
import type { Database } from "bun:sqlite";
import { networkInterfaces } from "node:os";
import { verifyCsrfToken } from "./csrf.ts";
import { validateAccessToken } from "./jwt-sign.ts";
import { isSameOriginRequest } from "./origin-check.ts";
import { b64urlDecode, b64urlEncode, isP256Point } from "./push-crypto.ts";
import { deliverEvent, type DeliverDeps, type PushEvent, sendToDevice } from "./push-deliver.ts";
import { checkVaultPushCredential, ensurePushLoopbackSecret } from "./push-loopback.ts";
import { resolvePushEndpoint, type Resolver } from "./push-ssrf.ts";
import {
  clearMute,
  currentPushKey,
  deleteDevice,
  getDevice,
  listDevices,
  listMutes,
  livePushKey,
  PUSH_DETAILS,
  PUSH_PLATFORMS,
  publicDevice,
  registerDevice,
  setMute,
  type PushDetail,
  type PushPlatform,
} from "./push-store.ts";
import { RateLimiter } from "./rate-limit.ts";
import { layerOf } from "./request-layer.ts";
import { findActiveSession } from "./sessions.ts";
import { getUserById } from "./users.ts";

export const PUSH_TEST_MAX_PER_HOUR = 6;
export const pushTestRateLimiter = new RateLimiter(PUSH_TEST_MAX_PER_HOUR, 60 * 60 * 1000);

export interface PushRoutesDeps {
  db: Database;
  /** Origins this hub signs and answers on (`iss` set, and the same-origin check for cookie mutations). */
  knownIssuers: readonly string[];
  /** VAPID contact (push-deliver.ts pushContact). */
  contact: string;
  /** Where the home's loopback secret lives (push-loopback.ts). */
  loopbackKeyPath: string;
  resolve?: Resolver;
  trusted?: Set<string>;
  fetchImpl?: typeof fetch;
  now?: () => number;
  /** Where a tap on a browser's notification opens (push-deliver.ts pushNavigate). */
  navigate?: string;
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...headers },
  });
}
const err = (status: number, error: string, message: string, extra: Record<string, unknown> = {}) =>
  json(status, { error, message, ...extra });

interface Caller {
  userId: string;
  shell: boolean;
  clientId: string;
  cookie: boolean;
}

/** Who is asking: a person's hub token (its `person` claim) or the person's session cookie. */
async function caller(req: Request, deps: PushRoutesDeps): Promise<Caller | Response> {
  const auth = req.headers.get("authorization");
  if (auth) {
    const m = auth.match(/^Bearer\s+(.+)$/i);
    if (!m) return err(401, "unauthenticated", "send Authorization: Bearer <token>");
    let payload: Record<string, unknown>;
    try {
      payload = (await validateAccessToken(deps.db, m[1]!.trim(), deps.knownIssuers)).payload as Record<string, unknown>;
    } catch {
      return err(401, "unauthenticated", "the token isn't one this hub signed, or it has expired or been revoked");
    }
    const person = payload.person;
    if (typeof person !== "string" || person !== payload.sub || !getUserById(deps.db, person)) {
      return err(
        403,
        "person_required",
        "push devices belong to a person; this token names none (an operator or service token). Sign in as the person.",
      );
    }
    return {
      userId: person,
      shell: payload.shell === true,
      clientId: typeof payload.client_id === "string" ? payload.client_id : "unknown",
      cookie: false,
    };
  }
  const session = findActiveSession(deps.db, req);
  if (!session) return err(401, "unauthenticated", "sign in, or send a bearer token");
  if (req.method !== "GET") {
    if (!isSameOriginRequest(req, deps.knownIssuers)) return err(403, "forbidden", "cross-origin request");
    if (!verifyCsrfToken(req, req.headers.get("x-csrf-token"))) return err(403, "csrf", "send the CSRF token in x-csrf-token");
  }
  return { userId: session.userId, shell: false, clientId: "hub-session", cookie: true };
}

const needShell = () =>
  err(403, "shell_required", "only Parachute's own app (or the person's own hub session) may change their push devices and mutes");

/**
 * Who may change where a person's notifications go, or silence them: Parachute's own app (`shell`), or the person's
 * own hub session. Never a third-party app holding the person's token, which could otherwise remove their devices or
 * mute every vault. Registering and test pushes need `shell` itself (a session has no device keys to give).
 */
const mayChange = (who: Caller) => who.shell || who.cookie;

async function body(req: Request): Promise<Record<string, unknown> | null> {
  try {
    const raw = await req.json();
    return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function deliverDeps(deps: PushRoutesDeps): DeliverDeps {
  return { db: deps.db, contact: deps.contact, resolve: deps.resolve, trusted: deps.trusted, fetchImpl: deps.fetchImpl, now: deps.now, navigate: deps.navigate };
}

/** Route `/account/push/*`. Null for any other path. */
export async function routeAccountPush(req: Request, pathname: string, deps: PushRoutesDeps): Promise<Response | null> {
  if (!pathname.startsWith("/account/push/")) return null;
  const now = deps.now?.() ?? Date.now();
  const who = await caller(req, deps);
  if (who instanceof Response) return who;

  if (pathname === "/account/push/key") {
    if (req.method !== "GET") return err(405, "method_not_allowed", "use GET");
    const key = await currentPushKey(deps.db, now);
    // account_id: the `to` every push for this person carries (push-deliver.ts boxEnvelope), so the app can check it.
    return json(200, { key_id: key.keyId, vapid: b64urlEncode(key.publicKey), account_id: who.userId, relay: null, play: "webpush" });
  }

  if (pathname === "/account/push/devices") {
    if (req.method === "GET") return json(200, { devices: listDevices(deps.db, who.userId, now).map(publicDevice) });
    if (req.method !== "POST") return err(405, "method_not_allowed", "use GET or POST");
    if (!who.shell) return needShell();
    const b = await body(req);
    if (!b) return err(400, "invalid_request", "send JSON: { endpoint, keys: { p256dh, auth }, key_id, platform, label, visible_only?, detail? }");
    const keys = (b.keys && typeof b.keys === "object" ? b.keys : {}) as Record<string, unknown>;
    const { endpoint, key_id, platform, label } = b;
    if (typeof endpoint !== "string" || endpoint.length > 1024 || !endpoint.startsWith("https://")) {
      return err(400, "invalid_endpoint", "endpoint: an https:// URL of at most 1024 characters", { field: "endpoint" });
    }
    const p256dh = keys.p256dh;
    if (typeof p256dh !== "string" || p256dh.length !== 87 || !(await isP256Point(b64urlDecode(p256dh)))) {
      return err(400, "invalid_keys", "keys.p256dh: the subscription's P-256 public key, 87 characters of base64url", { field: "keys.p256dh" });
    }
    const auth = keys.auth;
    if (typeof auth !== "string" || auth.length !== 22 || b64urlDecode(auth)?.length !== 16) {
      return err(400, "invalid_keys", "keys.auth: the subscription's 16-byte auth secret, 22 characters of base64url", { field: "keys.auth" });
    }
    if (typeof key_id !== "string" || !livePushKey(deps.db, key_id)) {
      return err(400, "unknown_key_id", "key_id: the key_id from GET /account/push/key; subscribe again with the current key", { field: "key_id" });
    }
    if (typeof platform !== "string" || !(PUSH_PLATFORMS as readonly string[]).includes(platform)) {
      return err(400, "invalid_request", `platform: one of ${PUSH_PLATFORMS.join(", ")}`, { field: "platform" });
    }
    if (typeof label !== "string" || label.trim().length < 1 || Array.from(label.trim()).length > 80 || /\p{Cc}/u.test(label)) {
      return err(400, "invalid_request", "label: the device's name, 1 to 80 characters", { field: "label" });
    }
    const detail = b.detail === undefined || b.detail === null ? "preview" : b.detail;
    if (typeof detail !== "string" || !(PUSH_DETAILS as readonly string[]).includes(detail)) {
      return err(400, "invalid_request", `detail: one of ${PUSH_DETAILS.join(", ")}`, { field: "detail" });
    }
    // true/false, or 1/0 as the app sends it (Cloud takes both); a browser shows every push it gets, so is always one.
    const vis = b.visible_only === undefined ? false : b.visible_only;
    if (vis !== true && vis !== false && vis !== 1 && vis !== 0) {
      return err(400, "invalid_request", "visible_only: true or false (or 1 or 0)", { field: "visible_only" });
    }
    const visibleOnly = platform === "web" || vis === true || vis === 1;
    const pin = await resolvePushEndpoint(endpoint, { resolve: deps.resolve, trusted: deps.trusted });
    if (!pin.ok) return err(400, pin.code, pin.message, { field: "endpoint" });
    const r = registerDevice(
      deps.db,
      who.userId,
      {
        endpoint,
        p256dh,
        auth,
        key_id,
        platform: platform as PushPlatform,
        label: label.trim(),
        visible_only: visibleOnly,
        detail: detail as PushDetail,
        client_id: who.clientId,
      },
      now,
    );
    if (!r.ok) {
      return r.code === "endpoint_in_use"
        ? err(409, "endpoint_in_use", "this endpoint is registered to another person; a device's endpoint never moves between people")
        : err(429, "push_device_limit", "a person may have 16 devices; remove one first");
    }
    return json(r.created ? 201 : 200, { id: r.id, expires_at: r.expires_at });
  }

  const m = pathname.match(/^\/account\/push\/devices\/([A-Za-z0-9_-]{22})(\/test)?$/);
  if (m) {
    const id = m[1]!;
    const device = getDevice(deps.db, id);
    if (!device || device.user_id !== who.userId) return err(404, "not_found", "no such device of yours");
    if (!m[2]) {
      if (req.method !== "DELETE") return err(405, "method_not_allowed", "use DELETE");
      if (!mayChange(who)) return needShell();
      deleteDevice(deps.db, who.userId, id);
      return json(200, { deleted: id });
    }
    if (req.method !== "POST") return err(405, "method_not_allowed", "use POST");
    if (!who.shell) return needShell();
    const limit = pushTestRateLimiter.checkAndRecord(who.userId, new Date(now));
    if (!limit.allowed) {
      return json(
        429,
        { error: "rate_limited", message: `at most ${PUSH_TEST_MAX_PER_HOUR} test pushes an hour` },
        { "retry-after": String(limit.retryAfterSeconds ?? 60) },
      );
    }
    const ev: PushEvent = {
      kind: "test",
      id: b64urlEncode(crypto.getRandomValues(new Uint8Array(12))),
      for: who.userId,
      vault: null,
      source: null,
      title: "Test notification",
      body: "Notifications from Parachute reach this device.",
      ts: now,
    };
    const outcome = await sendToDevice(deliverDeps(deps), device, ev, "Parachute");
    return json(200, { status: outcome === "skipped" ? "refused" : outcome });
  }

  if (pathname === "/account/push/mutes") {
    if (req.method === "GET") return json(200, { mutes: listMutes(deps.db, who.userId) });
    if (req.method !== "PUT" && req.method !== "DELETE") return err(405, "method_not_allowed", "use GET, PUT or DELETE");
    if (!mayChange(who)) return needShell();
    const b = await body(req);
    const vault = b?.vault;
    const source = b?.source === undefined || b?.source === null ? "" : b.source;
    if (typeof vault !== "string" || vault.length < 1 || vault.length > 128) return err(400, "invalid_request", "vault: the vault's name", { field: "vault" });
    if (typeof source !== "string" || source.length > 96) return err(400, "invalid_request", "source: the sender as a push names it, at most 96 characters ('' for the whole vault)", { field: "source" });
    if (req.method === "PUT") {
      setMute(deps.db, who.userId, vault, source, now);
      return json(200, { muted: { vault, source } });
    }
    return json(200, { unmuted: clearMute(deps.db, who.userId, vault, source) });
  }

  return err(404, "not_found", "no such push route");
}

/** This machine's own addresses (loopback included). A remote peer can't complete a TCP handshake as one of them. */
function ownAddresses(): Set<string> {
  const out = new Set<string>(["127.0.0.1", "::1"]);
  for (const list of Object.values(networkInterfaces())) for (const a of list ?? []) out.add(a.address.replace(/%.*$/, ""));
  return out;
}

/**
 * A request from a vault on this box: the peer is loopback, or one of this machine's own addresses (a hub bound to a
 * specific address, which a vault child dials as its hub; cli embedded.ts), and it carries no proxy header (a public
 * request a same-box proxy or tunnel forwarded is not one, request-layer.ts).
 */
function fromThisMachine(req: Request, peerAddr: string | null): boolean {
  if (!peerAddr) return false;
  const peer = peerAddr.replace(/^::ffff:/, "").replace(/%.*$/, "");
  if (layerOf(req, peerAddr) === "loopback") return true;
  return ownAddresses().has(peer) && layerOf(req, "127.0.0.1") === "loopback";
}

const str = (v: unknown, max: number): string | null => (typeof v === "string" && v.length <= max ? v : null);

/**
 * `POST /internal/push/deliver`: a vault on this box hands over one event. Loopback only, with the vault's own
 * credential (push-loopback.ts). Answers `{ retry }` so the vault's outbox knows whether to try again.
 */
export async function handleInternalPushDeliver(req: Request, peerAddr: string | null, deps: PushRoutesDeps): Promise<Response> {
  if (req.method !== "POST") return err(405, "method_not_allowed", "use POST");
  if (!fromThisMachine(req, peerAddr)) return err(404, "not_found", "not found");
  const b = await body(req);
  const vault = str(b?.vault, 128);
  const m = req.headers.get("authorization")?.match(/^Bearer\s+(\S+)$/i);
  if (!b || !vault || !m) return err(401, "unauthenticated", "send the vault's push credential and its name");
  let secret: Buffer;
  try {
    secret = ensurePushLoopbackSecret(deps.loopbackKeyPath);
  } catch {
    return err(503, "unavailable", "the push loopback key can't be read");
  }
  if (!checkVaultPushCredential(secret, vault, m[1]!)) return err(401, "unauthenticated", "not this vault's push credential");
  const kind = b.kind;
  const id = str(b.id, 64);
  const person = str(b.for, 128);
  const ts = typeof b.ts === "number" && Number.isFinite(b.ts) && b.ts > 0 ? b.ts : null;
  if ((kind !== "notice" && kind !== "read") || !id || !person || ts === null) {
    return err(400, "invalid_request", "send { vault, kind: notice|read, id, for, ts, source?, title?, body?, target?, group?, priority? }");
  }
  const priority = b.priority === "low" || b.priority === "high" ? b.priority : "normal";
  const ev: PushEvent = {
    kind,
    id,
    for: person,
    vault,
    source: str(b.source, 512),
    title: str(b.title, 4096),
    body: str(b.body, 65536),
    target: str(b.target, 4096),
    group: str(b.group, 256),
    priority,
    ts,
  };
  const summary = await deliverEvent(deliverDeps(deps), ev);
  return json(200, summary);
}

