/**
 * Sending one notification to a person's devices (T-668 Phase 2.3).
 *
 * A vault on this box reports each `parachute/notification` it writes (and each one marked read) to the hub over
 * loopback (push-routes.ts `POST /internal/push/deliver`). For each of the person's devices the hub:
 *
 *   1. skips it when the person no longer reaches the vault, muted the vault or this source, the device is quiet (a
 *      push service said 429), or it asked for visible pushes only and this is a `read`;
 *   2. builds the app's v2 envelope (`@openparachute/push`, vendored in vendor/push: the one definition a door, Cloud
 *      and the phone share) and lets `shape()` cut it to the device's `detail` (`none`: no words of the notification;
 *      `sender`: who sent it and the title; `preview`: the start of the body too); a visible-only device (a browser)
 *      gets the declarative Web Push JSON instead; sealed to exactly 1,638 bytes;
 *   3. POSTs it to the endpoint, pinned to an address checked again now (push-ssrf.ts), with a VAPID signature;
 *   4. records the answer: 2xx keeps the device 60 more days, 404/410 deletes it, 429 makes it quiet, anything else
 *      counts a failure.
 *
 * The source label is the anti-spoofing frame: it comes from the write stamp the vault signed in (the key's name),
 * never from the notification's own words, and an app that names itself "Parachute" is shown as one.
 */
import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { isShellClient } from "./clients.ts";
import { type Envelope, shape, shapeWebPush } from "#push";
import { cutUtf8, sealWebPush, vapidAuthorization, b64urlDecode } from "./push-crypto.ts";
import { pinnedPost, resolvePushEndpoint, type Resolver } from "./push-ssrf.ts";
import {
  isMuted,
  listDevices,
  livePushKey,
  markDeviceFailed,
  markDeviceOk,
  purgeExpiredDevices,
  quietDevice,
  removeDevice,
  type PushDevice,
} from "./push-store.ts";
import { getUserById, isHubAdmin, vaultVerbsForUserVault } from "./users.ts";

/** A 429 without a usable Retry-After quiets the device this long; a Retry-After is honoured up to a day. */
export const DEFAULT_QUIET_MS = 15 * 60 * 1000;
export const MAX_QUIET_MS = 24 * 60 * 60 * 1000;

export interface PushEvent {
  kind: "notice" | "read" | "test";
  /** The notification's id (a test's own id). */
  id: string;
  /** The person (hub user id) it is for. */
  for: string;
  vault: string | null;
  /** The write stamp's via (`key:<name>`, `api`, `mcp`, …), as the vault recorded it. */
  source?: string | null;
  title?: string | null;
  body?: string | null;
  target?: string | null;
  group?: string | null;
  priority?: "low" | "normal" | "high";
  /** When it happened (ms). */
  ts: number;
}

export interface DeliverDeps {
  db: Database;
  /** VAPID `sub`: a mailto: or https: contact. */
  contact: string;
  resolve?: Resolver;
  trusted?: Set<string>;
  fetchImpl?: typeof fetch;
  now?: () => number;
  /** Where a tap on a browser's notification opens (a visible-only device): the hub's own page. */
  navigate?: string;
}

export type DeviceOutcome = "sent" | "refused" | "unreachable" | "skipped";

/** Whether `userId` still reaches `vault` on this hub: a hub admin reaches every vault; anyone else needs a row. */
export function reachesVault(db: Database, userId: string, vault: string): boolean {
  if (isHubAdmin(db, userId)) return true;
  const verbs = vaultVerbsForUserVault(db, userId, vault);
  return !!verbs && verbs.length > 0;
}

/**
 * The name a push shows for who sent it, from the write stamp. A key's own name; "You" for the person's own
 * Parachute app; "An app" when the stamp names no key. A key that isn't Parachute's own calling itself Parachute is
 * shown as `an app calling itself "…"`.
 */
export function sourceLabel(db: Database, source: string | null | undefined, person: string): string {
  const via = typeof source === "string" ? source.trim() : "";
  if (!via.startsWith("key:") || via.length <= 4) return "An app";
  const name = via.slice(4);
  let row: { owner: string | null; client_id: string } | null = null;
  try {
    row = db
      .query<{ owner: string | null; client_id: string }, [string]>(
        "SELECT k.owner, t.client_id FROM keys k JOIN tokens t ON t.jti = k.jti WHERE k.name = ?",
      )
      .get(name);
  } catch {
    row = null;
  }
  const shell = !!row && isShellClient(db, row.client_id);
  if (shell && row?.owner === person) return "You";
  // Every label fits a mute's 96 characters (push_mutes.source), the wrapped form too.
  const label = cutUtf8(name, 80);
  const squashed = label.normalize("NFKC").toLowerCase().replace(/[^a-z0-9]/g, "");
  // A key may not pass for Parachute itself, nor for the labels the hub gives ("You", "An app").
  if (!shell && (squashed.startsWith("parachute") || squashed === "you" || squashed === "anapp")) return `an app calling itself "${cutUtf8(name, 70)}"`;
  return label;
}

const TOKEN = /^[A-Za-z0-9_-]{1,64}$/;
/** A note's id (a ULID): the only target a push names in `at`. A target may also be a path or a title, which are
 *  words, and `at` rides at every detail. */
const NOTE_ID = /^[0-9A-HJKMNP-TV-Z]{26}$/;

/** An opaque token (22 characters of base64url) from its parts: what a push names instead of words. */
function hashToken(...parts: string[]): string {
  return createHash("sha256").update(parts.join("\u0000")).digest("base64url").slice(0, 22);
}

/**
 * The v2 envelope for one event (`@openparachute/push` shape.ts), before a device's detail cuts it (shape() does
 * that), built as Cloud builds it (parachute-cloud push-send.ts `vaultEnvelope`): `subject` an opaque id for the vault,
 * `to` the person (the `account_id` GET /account/push/key gives), `thread` the notification's group (or itself), `ts`
 * in seconds. A notice carries who sent it, the vault, the title and the body; a read carries no words.
 */
export function boxEnvelope(ev: PushEvent, label: string): Envelope {
  const ts = Math.floor(ev.ts / 1000);
  if (ev.kind === "test") {
    return {
      v: 2,
      kind: "test",
      subject: hashToken("parachute-core", "account", ev.for),
      to: ev.for,
      thread: "test",
      id: TOKEN.test(ev.id) ? ev.id : hashToken("id", ev.id),
      ts,
      from: { name: label },
      ...(ev.title ? { title: ev.title } : {}),
      ...(ev.body ? { body: ev.body } : {}),
    };
  }
  const vault = ev.vault ?? "";
  const id = TOKEN.test(ev.id) ? ev.id : hashToken("id", ev.id);
  const thread = ev.group ? hashToken("group", vault, ev.source ?? "", ev.group) : id;
  const env: Envelope = { v: 2, kind: ev.kind, subject: hashToken("parachute-core", "vault", vault), to: ev.for, thread, id, ts };
  if (ev.kind === "notice") {
    if (ev.target && NOTE_ID.test(ev.target)) env.at = ev.target;
    env.from = ev.vault ? { name: label, vault: ev.vault } : { name: label };
    if (ev.title) env.title = ev.title;
    if (ev.body) env.body = ev.body;
  }
  return env;
}

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/**
 * A browser notification's title: `<source> · <vault>`, or only the app's name at detail `none` (as Cloud's). One line
 * of at most 64 UTF-16 units, as shapeWebPush checks it (an emoji counts two), cut on whole characters.
 */
export function frameFor(detail: PushDevice["detail"], label: string, vault: string | null): string {
  if (detail === "none") return "Parachute";
  const s = (vault ? `${label} · ${vault}` : label).replace(/\p{Cc}+/gu, " ");
  if (s.length <= 64) return s;
  let out = "";
  for (const { segment } of graphemes.segment(s)) {
    if (out.length + segment.length > 63) break;
    out += segment;
  }
  return `${out}…`;
}

export type Payload = { ok: true; json: Uint8Array } | { ok: true; json: null } | { ok: false; error: string };

/**
 * What one device is sent, before sealing: the v2 envelope cut to its detail, or for a visible-only device (a browser,
 * which shows every push it gets) the declarative Web Push JSON. `json: null`: nothing goes (a read to a browser).
 * `ok: false`: the package refuses it, with its reason (the package's own words about the shape, never the push's).
 */
export function payloadFor(device: Pick<PushDevice, "detail" | "visible_only" | "platform">, env: Envelope, label: string, vault: string | null, navigate: string): Payload {
  if (visibleOnly(device)) {
    const w = shapeWebPush(env, { detail: device.detail, frame: frameFor(device.detail, label, vault), navigate, visibleOnly: true });
    return w.ok ? { ok: true, json: w.value ? w.value.json : null } : { ok: false, error: w.error };
  }
  const s = shape(env, { detail: device.detail });
  return s.ok ? { ok: true, json: s.value.json } : { ok: false, error: s.error };
}

/** Where a tap on a browser notification opens: the hub's own page when it can be one, else the project's site. */
export function pushNavigate(issuer: string | undefined): string {
  try {
    const u = new URL(issuer ?? "");
    const local = u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "[::1]";
    if (u.protocol === "https:" || (u.protocol === "http:" && local)) return `${u.origin}/`;
  } catch {}
  return "https://parachute.computer/";
}

/** A device that must show every push it gets: one that said so, and any browser (registered before web was forced). */
export const visibleOnly = (d: Pick<PushDevice, "visible_only" | "platform">) => d.visible_only === 1 || d.platform === "web";

/**
 * An opaque Topic (RFC 8030 §5.4): a later push with the same topic replaces one not yet delivered. The envelope's
 * own person, subject and thread, so the push service groups exactly what the phone groups.
 */
export function pushTopic(env: Pick<Envelope, "to" | "subject" | "thread">): string {
  return createHash("sha256").update(`${env.to}\0${env.subject}\0${env.thread}`).digest("base64url").slice(0, 32);
}

function retryAfterMs(h: string | null, now: number): number {
  if (!h) return DEFAULT_QUIET_MS;
  const secs = Number(h);
  let ms = Number.isFinite(secs) && /^\d+$/.test(h.trim()) ? secs * 1000 : Date.parse(h) - now;
  if (!Number.isFinite(ms) || ms <= 0) ms = DEFAULT_QUIET_MS;
  return Math.min(ms, MAX_QUIET_MS);
}

/** Seal and send one event to one device, and record what its push service said. */
export async function sendToDevice(deps: DeliverDeps, device: PushDevice, ev: PushEvent, label: string): Promise<DeviceOutcome> {
  const now = deps.now?.() ?? Date.now();
  const key = livePushKey(deps.db, device.key_id);
  if (!key) {
    // The device registered against a key the hub has since retired; it must register again.
    markDeviceFailed(deps.db, device.id);
    return "refused";
  }
  const pin = await resolvePushEndpoint(device.endpoint, { resolve: deps.resolve, trusted: deps.trusted });
  if (!pin.ok) {
    markDeviceFailed(deps.db, device.id);
    return pin.code === "endpoint_unresolvable" ? "unreachable" : "refused";
  }
  const env = boxEnvelope(ev, label);
  const payload = payloadFor(device, env, label, ev.vault, deps.navigate ?? pushNavigate(undefined));
  if (!payload.ok) {
    // Not a push the app would read: nothing goes. The reason names the envelope's shape, never its words.
    console.warn(`[push] not sent to device ${device.id} (${ev.kind}): ${payload.error}`);
    return "refused";
  }
  // Nothing for this device (a read to a browser).
  if (!payload.json) return "skipped";
  const plaintext = payload.json;
  const body = await sealWebPush(plaintext, { uaPublic: b64urlDecode(device.p256dh)!, authSecret: b64urlDecode(device.auth)! });
  const headers: Record<string, string> = {
    authorization: await vapidAuthorization(key, device.endpoint, deps.contact, now),
    "content-type": "application/octet-stream",
    "content-encoding": "aes128gcm",
    ttl: ev.kind === "notice" ? "86400" : "3600",
    urgency: ev.kind === "read" ? "low" : ev.kind === "test" ? "normal" : (ev.priority ?? "normal"),
    topic: pushTopic(env),
  };
  let res: Response;
  try {
    res = await pinnedPost(pin.target, { headers, body }, deps.fetchImpl);
  } catch {
    markDeviceFailed(deps.db, device.id);
    return "unreachable";
  }
  try {
    await res.body?.cancel();
  } catch {}
  if (res.status >= 200 && res.status < 300) {
    markDeviceOk(deps.db, device.id, now);
    return "sent";
  }
  if (res.status === 404 || res.status === 410) {
    removeDevice(deps.db, device.id);
    return "refused";
  }
  if (res.status === 429) {
    quietDevice(deps.db, device.id, now + retryAfterMs(res.headers.get("retry-after"), now));
    return "unreachable";
  }
  markDeviceFailed(deps.db, device.id);
  return res.status >= 500 ? "unreachable" : "refused";
}

export interface DeliverSummary {
  /** Why nothing was sent, when nothing could be. */
  skipped?: "no_person" | "not_member" | "muted" | "no_devices";
  sent: number;
  refused: number;
  unreachable: number;
  /** Devices passed over (quiet, or visible-only for a `read`). */
  passed: number;
  /** Ask the vault to try again later: nothing went out and a push service was unreachable. */
  retry: boolean;
}

/** Deliver one vault event to every device of the person it is for. */
export async function deliverEvent(deps: DeliverDeps, ev: PushEvent): Promise<DeliverSummary> {
  const out: DeliverSummary = { sent: 0, refused: 0, unreachable: 0, passed: 0, retry: false };
  const now = deps.now?.() ?? Date.now();
  if (!getUserById(deps.db, ev.for)) return { ...out, skipped: "no_person" };
  if (ev.vault !== null && !reachesVault(deps.db, ev.for, ev.vault)) return { ...out, skipped: "not_member" };
  const label = sourceLabel(deps.db, ev.source, ev.for);
  // A read shows nothing and only clears a notification already shown, so a mute made since never holds it back.
  if (ev.kind !== "read" && ev.vault !== null && isMuted(deps.db, ev.for, ev.vault, label)) return { ...out, skipped: "muted" };
  purgeExpiredDevices(deps.db, now);
  const devices = listDevices(deps.db, ev.for, now);
  if (devices.length === 0) return { ...out, skipped: "no_devices" };
  const due = devices.filter((d) => !((d.quiet_until ?? 0) > now || (ev.kind === "read" && visibleOnly(d))));
  out.passed = devices.length - due.length;
  // All at once: the hand-over answers within one push's timeout however many devices there are, well inside the
  // vault's wait, so the vault never gives up on a delivery the hub then finishes (which would repeat it).
  // One device's fault (a busy database after its POST went out) must not fail the rest: a failed hand-over makes
  // the vault try again, which would repeat the push on every device that got it.
  const send = (d: PushDevice) => sendToDevice(deps, d, ev, label).catch((): DeviceOutcome => "unreachable");
  for (const r of await Promise.all(due.map(send))) {
    if (r === "sent") out.sent++;
    else if (r === "refused") out.refused++;
    else if (r === "unreachable") out.unreachable++;
    else out.passed++;
  }
  // A retry would repeat the push on every device that got it, so retry only when none did.
  out.retry = out.sent === 0 && out.unreachable > 0;
  return out;
}

/** The VAPID contact: PARACHUTE_PUSH_CONTACT, else the hub's origin when it is https, else the project's site. */
export function pushContact(issuer: string | undefined, env: NodeJS.ProcessEnv = process.env): string {
  const c = env.PARACHUTE_PUSH_CONTACT?.trim();
  if (c && (c.startsWith("mailto:") || c.startsWith("https://"))) return c;
  if (issuer?.startsWith("https://")) return issuer;
  return "https://parachute.computer";
}
