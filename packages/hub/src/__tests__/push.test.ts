/**
 * The hub as a push sender (T-668 Phase 2.3), on a real hub.db: the `person` claim, the push routes, the
 * resolve-and-pin guard, and what each push service answer does to a device. Only what is outside the hub is faked:
 * DNS (a resolver) and the push service (a fetch that records and answers). The end-to-end test with a real vault and
 * a real TLS push server is packages/cli/src/push-e2e.test.ts.
 */
import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { decodeJwt } from "jose";
import { hubDbPath, openHubDb } from "../hub-db.ts";
import { signAccessToken } from "../jwt-sign.ts";
import { mintOperatorToken } from "../operator-token.ts";
import { b64urlDecode, b64urlEncode, generateP256, openWebPush, SEALED_PUSH_BYTES, verifyVapidJwt } from "../push-crypto.ts";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { open as openPush, SEALED_BYTES, shape } from "#push";
import { deliverEvent, frameFor, payloadFor, sourceLabel, type PushEvent } from "../push-deliver.ts";
import { pushLoopbackKeyPath, vaultPushCredential, ensurePushLoopbackSecret } from "../push-loopback.ts";
import { handleInternalPushDeliver, pushTestRateLimiter, routeAccountPush, type PushRoutesDeps } from "../push-routes.ts";
import { isPublicAddress, resolvePushEndpoint } from "../push-ssrf.ts";
import { getDevice, listDevices, MAX_PUSH_DEVICES_PER_USER, PUSH_DEVICE_TTL_MS } from "../push-store.ts";
import { rotateSigningKey } from "../signing-keys.ts";
import { createUser, setUserVaults } from "../users.ts";

const ISSUER = "https://hub.test";
const DAY = 86_400_000;
/** When the notification was written (ms, as the vault says); the push carries seconds. */
const TS_MS = 1_765_000_000_123;
const TS_S = 1_765_000_000;
/** A push's subject: an opaque id, never the vault's name. */
const SUBJECT = expect.stringMatching(/^[A-Za-z0-9_-]{22}$/);
const PUSH_DETAIL_LEVELS = ["none", "sender", "preview"] as const;

/** What `@openparachute/push` would send for this envelope at this detail: the exact JSON bytes to seal. */
function canonical(env: unknown, detail: (typeof PUSH_DETAIL_LEVELS)[number]): Uint8Array {
  const s = shape(env, { detail });
  if (!s.ok) throw new Error(`not a v2 push: ${s.error}`);
  return s.value.json;
}

let db: Database;
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "phub-push-"));
  db = openHubDb(hubDbPath(dir));
  rotateSigningKey(db);
  pushTestRateLimiter.reset();
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

/** A push service: records each POST and answers with `status()`. */
function pushService(status: () => number | Response = () => 201) {
  const got: { url: string; headers: Record<string, string>; body: Uint8Array }[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    got.push({ url: String(url), headers: init.headers as Record<string, string>, body: new Uint8Array(init.body as ArrayBufferLike) });
    const s = status();
    return typeof s === "number" ? new Response(null, { status: s }) : s;
  }) as unknown as typeof fetch;
  return { got, fetchImpl };
}

/** Public DNS for push.example.test; private for the rest. */
const resolve = async (host: string) =>
  host === "push.example.test" ? [{ address: "203.0.114.7", family: 4 }] : host === "rebind.example.test" ? [{ address: "8.8.8.8", family: 4 }, { address: "10.0.0.5", family: 4 }] : [{ address: "192.168.1.20", family: 4 }];

async function device() {
  const ua = await generateP256();
  const authSecret = crypto.getRandomValues(new Uint8Array(16));
  return { ua, authSecret, keys: { p256dh: b64urlEncode(ua.publicKey), auth: b64urlEncode(authSecret) } };
}

function deps(over: Partial<PushRoutesDeps> = {}): PushRoutesDeps {
  return { db, knownIssuers: [ISSUER], contact: "mailto:owner@example.test", loopbackKeyPath: pushLoopbackKeyPath(dir), resolve, trusted: new Set(), ...over };
}

async function token(sub: string, clientId: string) {
  return (await signAccessToken(db, { sub, scopes: ["account:self:read"], audience: "account", clientId, issuer: ISSUER, ttlSeconds: 600 })).token;
}

const call = (d: PushRoutesDeps, path: string, tok: string | null, method = "GET", body?: unknown) =>
  routeAccountPush(
    new Request(`${ISSUER}${path}`, {
      method,
      headers: { ...(tok ? { authorization: `Bearer ${tok}` } : {}), ...(body ? { "content-type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    }),
    path,
    d,
  ) as Promise<Response>;

describe("the person claim (jwt-sign.ts)", () => {
  test("a user's token carries person = sub; the operator's and a service's never do", async () => {
    const u = await createUser(db, "alice", "alice-passphrase-1");
    expect(decodeJwt(await token(u.id, "parachute-account")).person).toBe(u.id);
    expect(decodeJwt(await token(u.id, "some-third-party")).person).toBe(u.id);
    const op = await mintOperatorToken(db, u.id, { issuer: ISSUER });
    expect(decodeJwt(op.token).person).toBeUndefined();
    const svc = await signAccessToken(db, { sub: "scribe", scopes: ["vault:garden:read"], audience: "vault.garden", clientId: "x", issuer: ISSUER });
    expect(decodeJwt(svc.token).person).toBeUndefined();
    // a caller can't put one in
    const forged = await signAccessToken(db, { sub: "scribe", scopes: [], audience: "account", clientId: "x", issuer: ISSUER, extraClaims: { person: u.id } });
    expect(decodeJwt(forged.token).person).toBeUndefined();
  });

  test("the shell claim goes only to Parachute's own clients", async () => {
    const u = await createUser(db, "alice", "alice-passphrase-1");
    expect(decodeJwt(await token(u.id, "parachute-account")).shell).toBe(true);
    expect(decodeJwt(await token(u.id, "some-third-party")).shell).toBeUndefined();
  });
});

describe("resolve-and-pin", () => {
  test("private, loopback, link-local, CGNAT and ULA addresses are not public", () => {
    for (const ip of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.0.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "::", "fd00::1", "fe80::1", "::ffff:10.0.0.1", "::ffff:127.0.0.1", "64:ff9b::a00:1"]) {
      expect(isPublicAddress(ip), ip).toBe(false);
    }
    for (const ip of ["8.8.8.8", "203.0.114.7", "2606:4700::1111", "::ffff:8.8.8.8"]) expect(isPublicAddress(ip), ip).toBe(true);
  });

  test("a host resolving to any private address is refused unless the owner trusts it; the target pins the checked address", async () => {
    const pub = await resolvePushEndpoint("https://push.example.test/sub/1", { resolve, trusted: new Set() });
    expect(pub.ok && pub.target.address).toBe("203.0.114.7");
    const priv = await resolvePushEndpoint("https://ntfy.lan.test/sub/1", { resolve, trusted: new Set() });
    expect(!priv.ok && priv.code).toBe("endpoint_private");
    const mixed = await resolvePushEndpoint("https://rebind.example.test/x", { resolve, trusted: new Set() });
    expect(!mixed.ok && mixed.code).toBe("endpoint_private");
    const trusted = await resolvePushEndpoint("https://ntfy.lan.test/sub/1", { resolve, trusted: new Set(["ntfy.lan.test"]) });
    expect(trusted.ok && trusted.target.address).toBe("192.168.1.20");
    const dual = await resolvePushEndpoint("https://dual.example.test/x", {
      resolve: async () => [{ address: "2606:4700::1111", family: 6 }, { address: "8.8.8.8", family: 4 }],
      trusted: new Set(),
    });
    expect(dual.ok && dual.target.address).toBe("8.8.8.8");
    const literal = await resolvePushEndpoint("https://127.0.0.1/x", { resolve, trusted: new Set() });
    expect(literal.ok).toBe(false);
    expect((await resolvePushEndpoint("http://push.example.test/x", { resolve })).ok).toBe(false);
  });
});

describe("/account/push routes", () => {
  async function setup() {
    const alice = await createUser(db, "alice", "alice-passphrase-1");
    const bob = await createUser(db, "bob", "bob-passphrase-1", { allowMulti: true });
    return { alice, bob, aliceShell: await token(alice.id, "parachute-account"), aliceApp: await token(alice.id, "some-third-party"), bobShell: await token(bob.id, "parachute-account") };
  }

  test("key, register (shell only, unknown fields ignored), renew in place, list without secrets, delete", async () => {
    const { aliceShell, aliceApp, alice } = await setup();
    const d = deps();
    const key = (await (await call(d, "/account/push/key", aliceApp)).json()) as any;
    expect(key).toMatchObject({ relay: null, play: "webpush", account_id: alice.id });
    expect(b64urlDecode(key.vapid)!.length).toBe(65);
    const dev = await device();
    const reg = { endpoint: "https://push.example.test/sub/1", keys: dev.keys, key_id: key.key_id, platform: "android", label: "Phone", future_field: { anything: true } };

    expect((await call(d, "/account/push/devices", aliceApp, "POST", reg)).status).toBe(403);
    const made = await call(d, "/account/push/devices", aliceShell, "POST", reg);
    expect(made.status).toBe(201);
    const { id, expires_at } = (await made.json()) as any;
    expect(id).toHaveLength(22);
    expect(expires_at).toBeGreaterThan(Date.now() + 59 * DAY);

    const renewed = await call(d, "/account/push/devices", aliceShell, "POST", { ...reg, label: "Phone 2", detail: "none" });
    expect(renewed.status).toBe(200);
    expect(((await renewed.json()) as any).id).toBe(id);
    expect(getDevice(db, id)).toMatchObject({ label: "Phone 2", detail: "none", fail_count: 0 });

    const list = (await (await call(d, "/account/push/devices", aliceApp)).json()) as any;
    expect(list.devices).toHaveLength(1);
    expect(JSON.stringify(list)).not.toContain(dev.keys.p256dh);
    expect(JSON.stringify(list)).not.toContain("push.example.test");

    // a third-party app holding alice's token can't take her devices away
    expect((await call(d, `/account/push/devices/${id}`, aliceApp, "DELETE")).status).toBe(403);
    expect((await call(d, `/account/push/devices/${id}`, aliceShell, "DELETE")).status).toBe(200);
    expect(listDevices(db, alice.id)).toEqual([]);
  });

  test("an operator token names no person and is refused", async () => {
    const { alice } = await setup();
    const op = await mintOperatorToken(db, alice.id, { issuer: ISSUER });
    const r = await call(deps(), "/account/push/key", op.token);
    expect(r.status).toBe(403);
    expect(((await r.json()) as any).error).toBe("person_required");
  });

  test("bad keys, unknown key_id, private endpoint are refused; trusted host passes", async () => {
    const { aliceShell } = await setup();
    const d = deps();
    const key = (await (await call(d, "/account/push/key", aliceShell)).json()) as any;
    const dev = await device();
    const base = { endpoint: "https://push.example.test/s", keys: dev.keys, key_id: key.key_id, platform: "web", label: "Laptop" };
    const notOnCurve = "B" + "A".repeat(86);
    for (const [body, code] of [
      [{ ...base, keys: { ...dev.keys, p256dh: notOnCurve } }, "invalid_keys"],
      [{ ...base, keys: { ...dev.keys, auth: "short" } }, "invalid_keys"],
      [{ ...base, key_id: "nope" }, "unknown_key_id"],
      [{ ...base, endpoint: "https://ntfy.lan.test/s" }, "endpoint_private"],
      [{ ...base, endpoint: "http://push.example.test/s" }, "invalid_endpoint"],
      [{ ...base, platform: "toaster" }, "invalid_request"],
    ] as const) {
      const r = await call(d, "/account/push/devices", aliceShell, "POST", body);
      expect(r.status, JSON.stringify(body)).toBe(400);
      expect(((await r.json()) as any).error).toBe(code);
    }
    const ok = await call(deps({ trusted: new Set(["ntfy.lan.test"]) }), "/account/push/devices", aliceShell, "POST", { ...base, endpoint: "https://ntfy.lan.test/s" });
    expect(ok.status).toBe(201);
  });

  test("an endpoint never moves between people (409); 16 devices per person (429)", async () => {
    const { aliceShell, bobShell } = await setup();
    const d = deps();
    const key = (await (await call(d, "/account/push/key", aliceShell)).json()) as any;
    const dev = await device();
    const reg = (n: number) => ({ endpoint: `https://push.example.test/s/${n}`, keys: dev.keys, key_id: key.key_id, platform: "web", label: `D${n}` });
    expect((await call(d, "/account/push/devices", aliceShell, "POST", reg(0))).status).toBe(201);
    const hijack = await call(d, "/account/push/devices", bobShell, "POST", reg(0));
    expect(hijack.status).toBe(409);
    expect(((await hijack.json()) as any).error).toBe("endpoint_in_use");
    for (let i = 1; i < MAX_PUSH_DEVICES_PER_USER; i++) expect((await call(d, "/account/push/devices", aliceShell, "POST", reg(i))).status).toBe(201);
    const over = await call(d, "/account/push/devices", aliceShell, "POST", reg(99));
    expect(over.status).toBe(429);
    expect(((await over.json()) as any).error).toBe("push_device_limit");
    // renewing one already there is not a new device
    expect((await call(d, "/account/push/devices", aliceShell, "POST", reg(3))).status).toBe(200);
    // another person's device is not found
    const id = listDevices(db, decodeJwt(aliceShell).sub!)[0]!.id;
    expect((await call(d, `/account/push/devices/${id}`, bobShell, "DELETE")).status).toBe(404);
  });

  test("a test push: shell only, real sealed v2, 6 an hour", async () => {
    const { aliceShell, aliceApp, alice } = await setup();
    const svc = pushService();
    const d = deps({ fetchImpl: svc.fetchImpl });
    const key = (await (await call(d, "/account/push/key", aliceShell)).json()) as any;
    const dev = await device();
    const { id } = (await (await call(d, "/account/push/devices", aliceShell, "POST", { endpoint: "https://push.example.test/s", keys: dev.keys, key_id: key.key_id, platform: "android", label: "L" })).json()) as any;
    expect((await call(d, `/account/push/devices/${id}/test`, aliceApp, "POST")).status).toBe(403);
    for (let i = 0; i < 6; i++) {
      const r = await call(d, `/account/push/devices/${id}/test`, aliceShell, "POST");
      expect(r.status).toBe(200);
      expect(((await r.json()) as any).status).toBe("sent");
    }
    expect((await call(d, `/account/push/devices/${id}/test`, aliceShell, "POST")).status).toBe(429);
    expect(svc.got).toHaveLength(6);
    // the app's own package opens it, and it is the canonical v2 test push, byte for byte
    const sealed = svc.got[0]!.body;
    expect(sealed.length).toBe(SEALED_BYTES);
    const plain = await openPush(sealed, { privateKey: dev.ua.privateKey, publicKey: dev.ua.publicKey, auth: dev.authSecret });
    const env = JSON.parse(new TextDecoder().decode(plain));
    expect(env).toEqual({
      v: 2, kind: "test", subject: expect.stringMatching(/^[A-Za-z0-9_-]{22}$/), to: alice.id, thread: "test", id: expect.stringMatching(/^[A-Za-z0-9_-]{16}$/),
      ts: expect.any(Number), from: { name: "Parachute" }, title: "Test notification", body: "Notifications from Parachute reach this device.",
    });
    expect(Math.abs(env.ts - Date.now() / 1000)).toBeLessThan(60); // seconds, as the phone reads it
    expect(plain).toEqual(canonical(env, "preview"));
  });

  test("mutes: put, list, delete; a third-party app can read them but not change them", async () => {
    const { aliceApp, aliceShell } = await setup();
    const d = deps();
    expect((await call(d, "/account/push/mutes", aliceApp, "PUT", { vault: "garden" })).status).toBe(403);
    expect((await call(d, "/account/push/mutes", aliceShell, "PUT", { vault: "garden" })).status).toBe(200);
    expect((await call(d, "/account/push/mutes", aliceShell, "PUT", { vault: "garden", source: "reminders", extra: 1 })).status).toBe(200);
    expect(((await (await call(d, "/account/push/mutes", aliceApp)).json()) as any).mutes.map((m: any) => m.source)).toEqual(["", "reminders"]);
    expect((await call(d, "/account/push/mutes", aliceApp, "DELETE", { vault: "garden" })).status).toBe(403);
    expect(((await (await call(d, "/account/push/mutes", aliceShell, "DELETE", { vault: "garden" })).json()) as any).unmuted).toBe(true);
  });

  test("an expired device frees its endpoint for whoever registers it next (a shared browser)", async () => {
    const { aliceShell, bobShell, bob } = await setup();
    const d = deps();
    const key = (await (await call(d, "/account/push/key", aliceShell)).json()) as any;
    const dev = await device();
    const reg = { endpoint: "https://push.example.test/shared", keys: dev.keys, key_id: key.key_id, platform: "web", label: "Shared" };
    expect((await call(d, "/account/push/devices", aliceShell, "POST", reg)).status).toBe(201);
    expect((await call(d, "/account/push/devices", bobShell, "POST", reg)).status).toBe(409);
    db.query("UPDATE push_devices SET renewed_at = 1, expires_at = 2").run();
    expect((await call(d, "/account/push/devices", bobShell, "POST", reg)).status).toBe(201);
    expect(listDevices(db, bob.id)).toHaveLength(1);
  });
});

describe("delivery: what each device gets and what each answer does", () => {
  async function registered(over: Record<string, unknown> = {}) {
    const alice = await createUser(db, "alice", "alice-passphrase-1");
    const shell = await token(alice.id, "parachute-account");
    const key = (await (await call(deps(), "/account/push/key", shell)).json()) as any;
    const dev = await device();
    const { id } = (await (await call(deps(), "/account/push/devices", shell, "POST", { endpoint: "https://push.example.test/s", keys: dev.keys, key_id: key.key_id, platform: "android", label: "L", ...over })).json()) as any;
    return { alice, dev, id, vapid: b64urlDecode(key.vapid)! };
  }
  const notice = (person: string, over: Partial<PushEvent> = {}): PushEvent => ({
    kind: "notice", id: "n1", for: person, vault: "garden", source: "key:reminders", title: "Water the plants", body: "The ferns on the porch.", priority: "high", ts: TS_MS, ...over,
  });

  test("preview: 1,638 bytes, valid VAPID for the endpoint's origin, the v2 envelope, the delivery headers; 2xx extends 60 days", async () => {
    const { alice, dev, id, vapid } = await registered();
    const svc = pushService();
    const r = await deliverEvent({ db, contact: "mailto:owner@example.test", resolve, fetchImpl: svc.fetchImpl }, notice(alice.id));
    expect(r).toMatchObject({ sent: 1, retry: false });
    const sent = svc.got[0]!;
    expect(sent.url).toBe("https://203.0.114.7/s"); // pinned to the checked address
    expect(sent.headers.host).toBe("push.example.test");
    expect(sent.body.length).toBe(SEALED_PUSH_BYTES);
    expect(sent.headers).toMatchObject({ "content-encoding": "aes128gcm", "content-type": "application/octet-stream", ttl: "86400", urgency: "high" });
    const [, t, k] = sent.headers.authorization!.match(/^vapid t=([^,]+), k=(.+)$/)!;
    expect(k).toBe(b64urlEncode(vapid));
    expect(await verifyVapidJwt(t!, vapid)).toMatchObject({ aud: "https://push.example.test", sub: "mailto:owner@example.test" });
    const env = JSON.parse(new TextDecoder().decode(await openWebPush(sent.body, { ...dev.ua, authSecret: dev.authSecret })));
    expect(env).toEqual({
      v: 2, kind: "notice", subject: SUBJECT, to: alice.id, thread: "n1", id: "n1", ts: TS_S,
      from: { name: "reminders", vault: "garden" }, title: "Water the plants", body: "The ferns on the porch.",
    });
    const d = getDevice(db, id)!;
    expect(d.last_ok_at).not.toBeNull();
    expect(d.expires_at).toBeGreaterThanOrEqual(d.last_ok_at! + PUSH_DEVICE_TTL_MS);
  });

  test("detail none sends no words of the notification", async () => {
    const { alice, dev } = await registered({ detail: "none", platform: "android" });
    const svc = pushService();
    const dd = { db, contact: "mailto:o@example.test", resolve, fetchImpl: svc.fetchImpl };
    await deliverEvent(dd, notice(alice.id, { title: "SECRET-TITLE", body: "SECRET-BODY" }));
    const plain = new TextDecoder().decode(await openWebPush(svc.got[0]!.body, { ...dev.ua, authSecret: dev.authSecret }));
    expect(plain).not.toContain("SECRET");
    expect(plain).not.toContain("reminders");
    expect(plain).not.toContain("garden");
    expect(JSON.parse(plain)).toEqual({ v: 2, kind: "notice", subject: SUBJECT, to: alice.id, thread: "n1", id: "n1", ts: TS_S });
  });

  test("404/410 delete the device; 429 quiets it (Retry-After honoured); 5xx counts a failure and asks for a retry", async () => {
    for (const s of [404, 410]) {
      const { alice, id } = await registered();
      await deliverEvent({ db, contact: "mailto:o@example.test", resolve, fetchImpl: pushService(() => s).fetchImpl }, notice(alice.id));
      expect(getDevice(db, id)).toBeNull();
      db.query("DELETE FROM users").run();
    }
    const { alice, id } = await registered();
    const now = Date.now() + 1000;
    const quiet = await deliverEvent(
      { db, contact: "mailto:o@example.test", resolve, now: () => now, fetchImpl: pushService(() => new Response(null, { status: 429, headers: { "retry-after": "120" } })).fetchImpl },
      notice(alice.id),
    );
    expect(quiet.retry).toBe(true);
    expect(getDevice(db, id)!.quiet_until).toBe(now + 120_000);
    // quiet: passed over, not sent
    const svc = pushService();
    expect(await deliverEvent({ db, contact: "mailto:o@example.test", resolve, now: () => now + 1000, fetchImpl: svc.fetchImpl }, notice(alice.id))).toMatchObject({ passed: 1, sent: 0 });
    const down = await deliverEvent({ db, contact: "mailto:o@example.test", resolve, now: () => now + 200_000, fetchImpl: pushService(() => 503).fetchImpl }, notice(alice.id));
    expect(down).toMatchObject({ unreachable: 1, retry: true });
    expect(getDevice(db, id)!.fail_count).toBe(1);
  });

  test("a muted vault or source is skipped; a person who no longer reaches the vault is skipped", async () => {
    const { alice } = await registered();
    const svc = pushService();
    const dd = { db, contact: "mailto:o@example.test", resolve, fetchImpl: svc.fetchImpl };
    const app = await token(alice.id, "parachute-account");
    await call(deps(), "/account/push/mutes", app, "PUT", { vault: "garden", source: "reminders" });
    expect((await deliverEvent(dd, notice(alice.id))).skipped).toBe("muted");
    expect((await deliverEvent(dd, notice(alice.id, { source: "key:calendar" }))).sent).toBe(1);
    await call(deps(), "/account/push/mutes", app, "PUT", { vault: "garden" });
    expect((await deliverEvent(dd, notice(alice.id, { source: "key:calendar" }))).skipped).toBe("muted");

    const bob = await createUser(db, "bob", "bob-passphrase-1", { allowMulti: true });
    setUserVaults(db, bob.id, ["garden"]);
    const bobShell = await token(bob.id, "parachute-account");
    const key = (await (await call(deps(), "/account/push/key", bobShell)).json()) as any;
    const dev = await device();
    await call(deps(), "/account/push/devices", bobShell, "POST", { endpoint: "https://push.example.test/bob", keys: dev.keys, key_id: key.key_id, platform: "web", label: "B" });
    expect((await deliverEvent(dd, notice(bob.id))).sent).toBe(1);
    setUserVaults(db, bob.id, []);
    expect((await deliverEvent(dd, notice(bob.id))).skipped).toBe("not_member");
  });

  test("a read goes even when its source or vault was muted after the notice: it only clears", async () => {
    const { alice } = await registered();
    const svc = pushService();
    const dd = { db, contact: "mailto:o@example.test", resolve, fetchImpl: svc.fetchImpl };
    expect((await deliverEvent(dd, notice(alice.id))).sent).toBe(1);
    const app = await token(alice.id, "parachute-account");
    await call(deps(), "/account/push/mutes", app, "PUT", { vault: "garden", source: "reminders" });
    await call(deps(), "/account/push/mutes", app, "PUT", { vault: "garden" });
    expect((await deliverEvent(dd, { kind: "read", id: "n1", for: alice.id, vault: "garden", source: "key:reminders", ts: TS_MS }))).toMatchObject({ sent: 1 });
  });

  test("the source label comes from the stamp; an app calling itself Parachute says so", async () => {
    const alice = await createUser(db, "alice", "alice-passphrase-1");
    expect(sourceLabel(db, "key:reminders", alice.id)).toBe("reminders");
    expect(sourceLabel(db, "key:Parachute", alice.id)).toBe('an app calling itself "Parachute"');
    // the longest label still fits a mute (96 characters)
    expect(Array.from(sourceLabel(db, `key:parachute-${"x".repeat(200)}`, alice.id)).length).toBeLessThanOrEqual(96);
    expect(Array.from(sourceLabel(db, `key:${"y".repeat(200)}`, alice.id)).length).toBeLessThanOrEqual(96);
    expect(sourceLabel(db, "api", alice.id)).toBe("An app");
    expect(sourceLabel(db, "key:You", alice.id)).toBe('an app calling itself "You"');
    expect(sourceLabel(db, "key:an-app", alice.id)).toBe('an app calling itself "an-app"');
    expect(sourceLabel(db, null, alice.id)).toBe("An app");
  });

  test("preview cuts a long title and body as the package does, and still fits one push", async () => {
    const { alice, dev } = await registered({ platform: "android" });
    const svc = pushService();
    await deliverEvent({ db, contact: "mailto:o@example.test", resolve, fetchImpl: svc.fetchImpl }, notice(alice.id, { title: "🌱".repeat(600), body: "é".repeat(5000) }));
    const plain = await openPush(svc.got[0]!.body, { privateKey: dev.ua.privateKey, publicKey: dev.ua.publicKey, auth: dev.authSecret });
    expect(plain.length).toBeLessThanOrEqual(1535);
    const env = JSON.parse(new TextDecoder().decode(plain));
    expect(env.title).toMatch(/^(🌱)+…$/u);
    expect(Array.from(env.body).length).toBeLessThanOrEqual(200);
  });
});

describe("wire parity with @openparachute/push (the app's package opens and reads every box push)", () => {
  async function phone(over: Record<string, unknown> = {}) {
    const alice = await createUser(db, "alice", "alice-passphrase-1");
    const shell = await token(alice.id, "parachute-account");
    const key = (await (await call(deps(), "/account/push/key", shell)).json()) as any;
    const dev = await device();
    const reg = { endpoint: `https://push.example.test/${crypto.randomUUID()}`, keys: dev.keys, key_id: key.key_id, platform: "android", label: "Phone", visible_only: 0, ...over };
    const r = await call(deps(), "/account/push/devices", shell, "POST", reg);
    expect(r.status).toBe(201);
    const opened = async (sealed: Uint8Array) => {
      expect(sealed.length).toBe(SEALED_BYTES);
      return openPush(sealed, { privateKey: dev.ua.privateKey, publicKey: dev.ua.publicKey, auth: dev.authSecret });
    };
    return { alice, key, opened };
  }
  const long = { title: "Water the plants, the ferns and the 🌱 on the porch ".repeat(6), body: "Before noon, é and 🌱 alike. ".repeat(80) };

  for (const detail of PUSH_DETAIL_LEVELS) {
    test(`a notice at detail ${detail}: 1,638 bytes, the package opens it, and it is the package's own v2 bytes`, async () => {
      const { alice, key, opened } = await phone({ detail });
      const svc = pushService();
      const dd = { db, contact: "mailto:o@example.test", resolve, fetchImpl: svc.fetchImpl };
      const ev: PushEvent = { kind: "notice", id: "01JNOTE", for: alice.id, vault: "garden", source: "key:reminders", target: "01JTARGETXYZ0123456789ABCD", group: "watering", priority: "normal", ts: TS_MS, ...long };
      expect(await deliverEvent(dd, ev)).toMatchObject({ sent: 1 });
      const plain = await opened(svc.got[0]!.body);
      const env = JSON.parse(new TextDecoder().decode(plain));
      // the head every detail carries: ids only, `to` is the account_id GET /account/push/key gave, ts in seconds
      // (on a copy: bun's toMatchObject writes its matchers into what it checks)
      expect({ ...env }).toMatchObject({ v: 2, kind: "notice", subject: SUBJECT, to: key.account_id, thread: expect.stringMatching(/^[A-Za-z0-9_-]{22}$/), id: "01JNOTE", ts: TS_S, at: "01JTARGETXYZ0123456789ABCD" });
      expect(Object.keys(env).filter((k) => !["v", "kind", "subject", "to", "thread", "id", "ts", "at", "from", "title", "body"].includes(k))).toEqual([]);
      if (detail === "none") expect(env.from ?? env.title ?? env.body).toBeUndefined();
      if (detail === "sender") {
        expect(env.from).toEqual({ name: "reminders", vault: "garden" });
        expect(env.body).toBeUndefined();
      }
      if (detail === "preview") expect(env.body).toBeDefined();
      // what the package's shape() makes of the whole notification at this detail: the same bytes, cut the same way
      const whole = { ...env, from: { name: "reminders", vault: "garden" }, title: long.title, body: long.body };
      expect(new TextDecoder().decode(plain)).toBe(new TextDecoder().decode(canonical(whole, detail)));
    });
  }

  test("a read: no words, the same subject and thread as its notice, so the phone clears it", async () => {
    const { alice, opened } = await phone({ detail: "preview" });
    const svc = pushService();
    const dd = { db, contact: "mailto:o@example.test", resolve, fetchImpl: svc.fetchImpl };
    for (const group of ["watering", null]) {
      svc.got.length = 0;
      await deliverEvent(dd, { kind: "notice", id: "01JNOTE", for: alice.id, vault: "garden", source: "key:reminders", group, title: "T", body: "B", ts: TS_MS });
      const r = await deliverEvent(dd, { kind: "read", id: "01JNOTE", for: alice.id, vault: "garden", source: "key:reminders", group, ts: TS_MS + 5000 });
      expect(r).toMatchObject({ sent: 1 });
      const [n, rd] = await Promise.all(svc.got.map(async (g) => JSON.parse(new TextDecoder().decode(await opened(g.body)))));
      // the push service groups them as the phone does: a read replaces its notice if that hasn't gone out yet
      expect(svc.got[1]!.headers.topic).toBe(svc.got[0]!.headers.topic);
      expect(rd).toEqual({ v: 2, kind: "read", subject: n.subject, to: alice.id, thread: n.thread, id: "01JNOTE", ts: TS_S + 5 });
      expect(new TextDecoder().decode(canonical(rd, "preview"))).toBe(JSON.stringify(rd));
      if (!group) expect(n.thread).toBe("01JNOTE");
    }
  });

  test("ids the package can't carry are hashed; another vault is another subject", async () => {
    const { alice, opened } = await phone();
    const svc = pushService();
    setUserVaults(db, alice.id, ["garden", "kitchen"]);
    const dd = { db, contact: "mailto:o@example.test", resolve, fetchImpl: svc.fetchImpl };
    await deliverEvent(dd, { kind: "notice", id: "a note id with spaces/and slashes", for: alice.id, vault: "garden", target: "not an id!", ts: TS_MS });
    await deliverEvent(dd, { kind: "notice", id: "n2", for: alice.id, vault: "kitchen", ts: TS_MS });
    // a target that is a path or a title is words: `at` rides at every detail, so it carries only a note's id
    await deliverEvent(dd, { kind: "notice", id: "n3", for: alice.id, vault: "garden", target: "Biopsy-results", ts: TS_MS });
    // two sources' groups of the same name are two threads, and two topics
    await deliverEvent(dd, { kind: "notice", id: "n4", for: alice.id, vault: "garden", source: "key:a", group: "daily", ts: TS_MS });
    await deliverEvent(dd, { kind: "notice", id: "n5", for: alice.id, vault: "garden", source: "key:b", group: "daily", ts: TS_MS });
    const [a, b, c, d4, d5] = await Promise.all(svc.got.map(async (g) => JSON.parse(new TextDecoder().decode(await opened(g.body)))));
    expect(a.id).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    expect(a.at).toBeUndefined();
    expect(c.at).toBeUndefined();
    expect(JSON.stringify(c)).not.toContain("Biopsy");
    expect(a.subject).not.toBe(b.subject);
    expect(d4.thread).not.toBe(d5.thread);
    expect(svc.got[3]!.headers.topic).not.toBe(svc.got[4]!.headers.topic);
    expect(shape(a, { detail: "preview" }).ok).toBe(true);
  });

  test("a visible-only device (a browser) gets the declarative Web Push JSON a browser shows, and never a read", async () => {
    const { alice, opened } = await phone({ platform: "web", visible_only: 1, detail: "sender" });
    const svc = pushService();
    const dd = { db, contact: "mailto:o@example.test", resolve, fetchImpl: svc.fetchImpl, navigate: "https://hub.test/" };
    await deliverEvent(dd, { kind: "notice", id: "n1", for: alice.id, vault: "garden", source: "key:reminders", title: "Water the plants", body: "SECRET-BODY", ts: TS_MS });
    const msg = JSON.parse(new TextDecoder().decode(await opened(svc.got[0]!.body)));
    expect(msg).toEqual({ web_push: 8030, notification: { title: "reminders · garden", body: "Water the plants", navigate: "https://hub.test/", tag: expect.any(String) } });
    expect(await deliverEvent(dd, { kind: "read", id: "n1", for: alice.id, vault: "garden", ts: TS_MS })).toMatchObject({ sent: 0, passed: 1 });
    expect(svc.got).toHaveLength(1);
  });

  test("a browser's frame fits shapeWebPush whatever the label: emoji count double there, control characters go", () => {
    const env = { v: 2 as const, kind: "notice" as const, subject: "s", to: "u", thread: "t", id: "i", ts: 1, from: { name: "x" }, title: "T" };
    for (const label of ["🌱".repeat(40), "tab\there", "a".repeat(200), "👨‍👩‍👧".repeat(30)]) {
      const frame = frameFor("sender", label, "garden");
      expect(frame.length).toBeLessThanOrEqual(64);
      expect(frame).not.toMatch(/\p{Cc}/u);
      expect(frame).not.toMatch(/\u200d…$/u); // never half a character before the ellipsis
      const p = payloadFor({ detail: "sender", visible_only: 1, platform: "web" }, env, label, "garden", "https://hub.test/");
      expect(p.ok).toBe(true);
    }
  });

  test("an envelope the package refuses is not sent, and says why without its words", async () => {
    const { alice } = await phone();
    const svc = pushService();
    const warned: string[] = [];
    const warn = console.warn;
    console.warn = (...a: unknown[]) => void warned.push(a.join(" "));
    try {
      // a person id the envelope can't carry as `to` (a legacy or imported account), devices and all
      db.exec("PRAGMA foreign_keys = OFF");
      db.query("UPDATE users SET id = ? WHERE id = ?").run("not a token!", alice.id);
      db.query("UPDATE push_devices SET user_id = ? WHERE user_id = ?").run("not a token!", alice.id);
      const r = await deliverEvent({ db, contact: "mailto:o@example.test", resolve, fetchImpl: svc.fetchImpl }, { kind: "notice", id: "n1", for: "not a token!", vault: "garden", title: "SECRET-TITLE", body: "SECRET-BODY", ts: TS_MS });
      expect(r).toMatchObject({ sent: 0, refused: 1 });
    } finally {
      db.exec("PRAGMA foreign_keys = ON");
      console.warn = warn;
    }
    expect(svc.got).toHaveLength(0);
    expect(warned.join("\n")).toContain("to is the key it is for");
    expect(warned.join("\n")).not.toContain("SECRET");
  });

  test("visible_only: true, false, 1, 0 or left out; anything else is refused", async () => {
    const alice = await createUser(db, "alice", "alice-passphrase-1");
    const shell = await token(alice.id, "parachute-account");
    const key = (await (await call(deps(), "/account/push/key", shell)).json()) as any;
    const cases: [unknown, number | null][] = [[true, 1], [false, 0], [1, 1], [0, 0], [undefined, 0], ["yes", null], [2, null], [null, null], ["1", null]];
    // a browser shows every push it gets: registered as web, it is visible-only whatever it says
    {
      const dev = await device();
      const r = await call(deps(), "/account/push/devices", shell, "POST", { endpoint: "https://push.example.test/web", keys: dev.keys, key_id: key.key_id, platform: "web", label: "Browser", visible_only: 0 });
      expect(r.status).toBe(201);
      expect(getDevice(db, ((await r.json()) as any).id)!.visible_only).toBe(1);
    }
    let n = 0;
    for (const [v, want] of cases) {
      const dev = await device();
      const reg: Record<string, unknown> = { endpoint: `https://push.example.test/v${n++}`, keys: dev.keys, key_id: key.key_id, platform: "android", label: "Phone" };
      if (v !== undefined) reg.visible_only = v;
      const r = await call(deps(), "/account/push/devices", shell, "POST", reg);
      if (want === null) {
        expect([v, r.status]).toEqual([v, 400]);
        expect(((await r.json()) as any).field).toBe("visible_only");
      } else {
        expect([v, r.status]).toEqual([v, 201]);
        expect([v, getDevice(db, ((await r.json()) as any).id)!.visible_only]).toEqual([v, want]);
      }
    }
  });

  test("a label with a control character is refused, as Cloud refuses it", async () => {
    const alice = await createUser(db, "alice", "alice-passphrase-1");
    const shell = await token(alice.id, "parachute-account");
    const key = (await (await call(deps(), "/account/push/key", shell)).json()) as any;
    const dev = await device();
    const r = await call(deps(), "/account/push/devices", shell, "POST", { endpoint: "https://push.example.test/l", keys: dev.keys, key_id: key.key_id, platform: "android", label: "Phone\u0007" });
    expect(r.status).toBe(400);
    expect(((await r.json()) as any).field).toBe("label");
  });

  test("the vendored package is the app's, byte for byte (VENDORED.md)", () => {
    const base = join(import.meta.dir, "..", "vendor", "push");
    const rows = [...readFileSync(join(base, "VENDORED.md"), "utf8").matchAll(/^\| ((?:src|types)\/[\w.]+) \| ([0-9a-f]{64}) \|$/gm)];
    expect(rows.length).toBe(16);
    for (const [, file, hash] of rows) expect([file, createHash("sha256").update(readFileSync(join(base, file!))).digest("hex")]).toEqual([file, hash]);
  });
});

describe("POST /internal/push/deliver", () => {
  test("loopback only, with the vault's own credential", async () => {
    const alice = await createUser(db, "alice", "alice-passphrase-1");
    const d = deps();
    const secret = ensurePushLoopbackSecret(d.loopbackKeyPath);
    const ev = { vault: "garden", kind: "notice", id: "n1", for: alice.id, ts: 1, title: "x" };
    const req = (cred: string, body = ev, headers: Record<string, string> = {}) =>
      new Request("http://127.0.0.1:1939/internal/push/deliver", { method: "POST", headers: { authorization: `Bearer ${cred}`, "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
    const ok = await handleInternalPushDeliver(req(vaultPushCredential(secret, "garden")), "127.0.0.1", d);
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as any).skipped).toBe("no_devices");
    // another vault's credential can't speak for this one
    expect((await handleInternalPushDeliver(req(vaultPushCredential(secret, "other")), "127.0.0.1", d)).status).toBe(401);
    // a proxied public request never reaches it, credential or not
    expect((await handleInternalPushDeliver(req(vaultPushCredential(secret, "garden"), ev, { "cf-connecting-ip": "1.2.3.4" }), "127.0.0.1", d)).status).toBe(404);
    expect((await handleInternalPushDeliver(req(vaultPushCredential(secret, "garden")), "198.51.100.9", d)).status).toBe(404);
    // a hub bound to one of this machine's own addresses: the vault dials that address, and is let in
    const own = Object.values(networkInterfaces()).flat().find((a) => a && !a.internal && a.family === "IPv4")?.address;
    if (own) expect((await handleInternalPushDeliver(req(vaultPushCredential(secret, "garden")), own, d)).status).toBe(200);
  });
});
