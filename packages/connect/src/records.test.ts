import { describe, expect, test } from "bun:test";
import type { ConflictHandler, Patch, WebSocketLike } from "./session.ts";
import { Session, splitConflict } from "./session.ts";
import { memoryCache, type CacheFactory } from "./storage.ts";
import { fakeDoor, signedIn } from "./testing.ts";
import { TokenKeeper } from "./tokens.ts";

const T = "dev.example.natal/chart";

/** A WebSocket the test drives. */
class FakeWS implements WebSocketLike {
  static all: FakeWS[] = [];
  readyState = 0;
  sent: any[] = [];
  onopen: ((ev: any) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { code: number; reason: string }) => void) | null = null;
  onerror: ((ev: any) => void) | null = null;
  constructor(public url: string) {
    FakeWS.all.push(this);
    queueMicrotask(() => {
      this.readyState = 1;
      this.onopen?.({});
    });
  }
  send(d: string) {
    this.sent.push(JSON.parse(d));
  }
  close() {
    this.readyState = 3;
  }
  frame(f: unknown) {
    this.onmessage?.({ data: JSON.stringify(f) });
  }
  serverClose(code: number, reason = "") {
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
}

const until = async (ok: () => boolean | Promise<boolean>, what: string) => {
  for (let i = 0; i < 200; i++) {
    if (await ok()) return;
    await Bun.sleep(5);
  }
  throw new Error(`timed out waiting for ${what}`);
};

/** A door whose first record POST (of `id`, when given) lands and whose reply is then lost on the way back. */
function losesFirstReply(door = fakeDoor(), id?: string) {
  let lose = 1;
  const fetch = (async (u: string, init?: RequestInit) => {
    const r = await door.fetch(u, init);
    const post = init?.method === "POST" && u.endsWith("/api/records");
    if (post && (!id || JSON.parse(String(init.body)).id === id) && lose-- > 0) throw new TypeError("reply lost");
    return r;
  }) as typeof globalThis.fetch;
  return { door, fetch };
}

describe("records", () => {
  test("create makes its id on the client, and a retry after a lost reply (409 id_conflict) is recognised as its own", async () => {
    const { door, fetch } = losesFirstReply();
    const { session } = await signedIn({ fetch }, door);
    const charts = session.records(T);
    const made = await charts.create({ fields: { place: "Lisbon" } });
    expect(made.id).toMatch(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
    expect(made.pending).toBe(true);
    expect(door.records.get(made.id)?.types).toEqual([T]);
    // The retry sends the same id, and the vault says it's taken: read back, it is this app's.
    await session.flush();
    expect(session.lastError).toBeNull();
    expect((await charts.get(made.id))?.pending).toBeUndefined();
    expect(door.records.size).toBe(1);
    expect(door.calls.filter((c) => c === `GET /vault/v/api/records/${made.id}`)).toHaveLength(1);
  });

  test("an id already held by a record this app never sent is refused, even when it can be read (Astra P3)", async () => {
    const { session, door } = await signedIn();
    door.put({ id: "settings", types: [T], metadata: { theme: "dark" } });
    const charts = session.records(T);
    await expect(charts.create({ id: "settings", fields: { theme: "light" } })).rejects.toMatchObject({ code: "id_conflict", status: 409 });
    expect(await charts.list()).toEqual([]);
    expect(door.records.get("settings")?.metadata).toEqual({ theme: "dark" });
  });

  test("a refused create of an id the cache already holds leaves the cached record as it was", async () => {
    const { session, door } = await signedIn();
    const charts = session.records(T);
    const r = await charts.create({ fields: { place: "Lisbon" } });
    await expect(charts.create({ id: r.id, fields: { place: "Porto" } })).rejects.toMatchObject({ code: "id_conflict" });
    expect((await charts.list()).map((x) => [x.id, x.fields.place, x.pending])).toEqual([[r.id, "Lisbon", undefined]]);
    expect((await charts.update(r.id, { fields: { place: "Faro" } })).record.fields.place).toBe("Faro");
    expect(door.records.get(r.id)?.metadata.place).toBe("Faro");
  });

  test("an edit queued offline, then a delete of the same record: if the delete is refused, the edit hasn't overwritten the vault's newer copy (Astra P2)", async () => {
    const { session, door } = await signedIn();
    const charts = session.records(T);
    const r = await charts.create({ fields: { place: "Lisbon" } });
    door.failNext(1);
    await charts.update(r.id, { fields: { place: "Porto" } }); // queued: offline
    door.failNext(1);
    await charts.remove(r.id); // queued behind it
    door.edit(r.id, { fields: { place: "Faro" } }); // someone else, meanwhile
    door.hooks.intercept = (m) => (m === "DELETE" ? Response.json({ error: "forbidden", error_type: "forbidden" }, { status: 403 }) : undefined);
    await session.flush();
    expect(door.records.get(r.id)?.metadata.place).toBe("Faro");
    expect((await charts.list()).map((x) => x.fields.place)).toEqual(["Faro"]);
  });

  test("two edits queued offline, then a delete that is refused: both edits land, the second against the first's answer (Astra P2)", async () => {
    const asked: unknown[] = [];
    const { session, door } = await signedIn({ onConflict: (c) => void asked.push(c) });
    const charts = session.records(T);
    const r = await charts.create({ fields: { n: 0 } });
    door.failNext(1);
    await charts.update(r.id, { fields: { n: 1 } });
    door.failNext(1);
    await charts.update(r.id, { fields: { n: 2 } });
    door.failNext(1);
    await charts.remove(r.id);
    door.hooks.intercept = (m) => (m === "DELETE" ? Response.json({ error: "forbidden", error_type: "forbidden" }, { status: 403 }) : undefined);
    await session.flush();
    expect([door.records.get(r.id)?.metadata.n, asked]).toEqual([2, []]);
  });

  test("an id taken by a record this sign-in can't read is not treated as its own", async () => {
    const { session, door } = await signedIn();
    door.put({ id: "01HZZZZZZZZZZZZZZZZZZZZZZZ", types: ["journal"] });
    const charts = session.records(T);
    // The fake hides nothing, so make the read-back fail the way a hidden record's would.
    door.hooks.intercept = (m, u) => (m === "GET" && u.pathname.endsWith("/01HZZZZZZZZZZZZZZZZZZZZZZZ") ? Response.json({ error_type: "not_found" }, { status: 404 }) : undefined);
    await expect(charts.create({ id: "01HZZZZZZZZZZZZZZZZZZZZZZZ" })).rejects.toMatchObject({ code: "id_conflict", status: 409 });
    expect(await charts.list()).toEqual([]);
  });

  test("someone else changed another field: both changes are kept, sent with the new if_updated_at, never force", async () => {
    const { session, door } = await signedIn();
    const charts = session.records(T);
    const r = await charts.create({ fields: { place: "Lisbon", time: "09:00" } });
    door.edit(r.id, { fields: { time: "10:30" } });
    const out = await charts.update(r.id, { fields: { place: "Porto" } });
    expect(out.rejected).toBeNull();
    expect(door.records.get(r.id)!.metadata).toEqual({ place: "Porto", time: "10:30" });
    expect(out.record.fields).toEqual({ place: "Porto", time: "10:30" });
    expect(door.calls.filter((c) => c.startsWith("PATCH"))).toHaveLength(2);
  });

  test("someone else changed the same field: the app's onConflict decides", async () => {
    const seen: any[] = [];
    const { session, door } = await signedIn({
      onConflict: (c) => {
        seen.push(c);
        return { fields: { place: `${c.server.fields.place} / ${c.local.fields!.place}` } };
      },
    });
    const charts = session.records(T);
    const r = await charts.create({ fields: { place: "Lisbon", note: "a" } });
    door.edit(r.id, { fields: { place: "Faro" } });
    const out = await charts.update(r.id, { fields: { place: "Porto", note: "b" } });
    expect(seen).toHaveLength(1);
    expect(seen[0].fields).toEqual(["place"]);
    expect(seen[0].local).toEqual({ fields: { place: "Porto" } });
    expect(door.records.get(r.id)!.metadata).toEqual({ place: "Faro / Porto", note: "b" });
    expect(out.rejected).toBeNull();
  });

  test("by default the vault's value wins a clash, and the local value comes back as `rejected`", async () => {
    const { session, door } = await signedIn();
    const charts = session.records(T);
    const r = await charts.create({ fields: { place: "Lisbon", note: "a" } });
    door.edit(r.id, { fields: { place: "Faro" } });
    const out = await charts.update(r.id, { fields: { place: "Porto", note: "b" } });
    expect(door.records.get(r.id)!.metadata).toEqual({ place: "Faro", note: "b" });
    expect(out.rejected).toEqual({ fields: { place: "Porto" } });
    expect((await charts.get(r.id))!.fields).toEqual({ place: "Faro", note: "b" });
  });

  test("offline, a change waits in the outbox and goes out on the next sync", async () => {
    const { session, door } = await signedIn();
    const charts = session.records(T);
    door.failNext(1);
    const local = await charts.create({ fields: { place: "Oslo" } });
    expect(local.pending).toBe(true);
    expect(door.records.size).toBe(0);
    expect((await charts.list()).map((x) => x.id)).toEqual([local.id]);
    await charts.sync();
    expect(door.records.get(local.id)?.metadata).toEqual({ place: "Oslo" });
    expect((await charts.get(local.id))!.pending).toBeUndefined();
  });

  test("sync loads changes, and the id pass drops records deleted while away (B7)", async () => {
    const { session, door } = await signedIn();
    door.put({ id: "01J00000000000000000000001", types: [T] });
    door.put({ id: "01J00000000000000000000002", types: [T] });
    door.put({ id: "01J00000000000000000000003", types: ["other"] });
    const charts = session.records(T);
    await charts.sync();
    expect((await charts.list()).map((r) => r.id)).toEqual(["01J00000000000000000000001", "01J00000000000000000000002"]);
    // While the app was closed: one deleted, one changed. Catch-up asks only for what changed since.
    door.records.delete("01J00000000000000000000001");
    door.edit("01J00000000000000000000002", { content: "new" });
    door.calls.length = 0;
    await charts.sync();
    expect(door.calls.some((c) => c.startsWith("GET /vault/v/api/records"))).toBe(true);
    const list = await charts.list();
    expect(list.map((r) => [r.id, r.body])).toEqual([["01J00000000000000000000002", "new"]]);
  });

  test("the grant ends (401 grant_ended): tokens cleared, onEnded once, the cache still readable, writes refused", async () => {
    const { session, door, storage } = await signedIn();
    const charts = session.records(T);
    const r = await charts.create({ fields: { place: "Lima" } });
    const reasons: string[] = [];
    session.onEnded((why) => reasons.push(why));
    door.endGrant();
    await expect(charts.update(r.id, { fields: { place: "Quito" } })).rejects.toMatchObject({ code: "ended" });
    expect(reasons).toEqual(["grant_ended"]);
    expect(storage.local.getItem("parachute-connect:https://app.test/.well-known/parachute-app.json:grant")).toBeNull();
    expect(session.ended).toBe(true);
    expect((await charts.list()).map((x) => x.fields.place)).toEqual(["Lima"]);
    expect((await charts.get(r.id))?.fields.place).toBe("Lima");
    await expect(charts.create({})).rejects.toMatchObject({ code: "ended" });
  });

  test("live: auth first, upsert and remove applied; a 4401 with the grant gone ends access and stops reconnecting", async () => {
    FakeWS.all = [];
    const { session, door } = await signedIn({ WebSocket: FakeWS });
    const charts = session.records(T, { pathPrefix: "Charts/" });
    const lists: string[][] = [];
    const ended: string[] = [];
    session.onEnded((w) => ended.push(w));
    charts.subscribe((l) => lists.push(l.map((r) => r.id)));
    await until(() => FakeWS.all[0]?.sent.length === 1, "the auth frame");
    const ws = FakeWS.all[0]!;
    expect(ws.url).toBe(`wss://door.test/vault/v/api/subscribe?snapshot=none&path_prefix=Charts%2F`);
    expect(ws.sent[0]).toEqual({ type: "auth", token: expect.any(String) });
    ws.frame({ type: "upsert", note: { id: "01J0000000000000000000000A", path: "Charts/a", content: "x", metadata: { place: "Bern" }, tags: [T], createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" } });
    await until(async () => (await charts.list()).length === 1, "the upsert");
    expect((await charts.get("01J0000000000000000000000A"))!.fields).toEqual({ place: "Bern" });
    ws.frame({ type: "remove", id: "01J0000000000000000000000A" });
    await until(async () => (await charts.list()).length === 0 && lists.at(-1)?.length === 0, "the remove, to listeners too");
    expect(lists.at(-1)).toEqual([]);
    door.endGrant();
    ws.serverClose(4401, "grant ended");
    await until(() => ended.length === 1, "onEnded");
    expect(ended).toEqual(["invalid_grant"]);
    await Bun.sleep(1200);
    expect(FakeWS.all).toHaveLength(1);
  });

  // The real vault's frames are in contracts/suites/today/connect-live.test.ts. Here, what a test must time itself.
  const NOTE = { id: "01J0000000000000000000000B", path: "Charts/b", content: "", metadata: { place: "Bern" }, tags: [T], createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" };

  test("live: frames count in the order they came, on one socket and across two", async () => {
    FakeWS.all = [];
    const { session } = await signedIn({ WebSocket: FakeWS });
    const [charts, archive] = [session.records(T, { pathPrefix: "Charts/" }), session.records(T, { pathPrefix: "Archive/" })];
    charts.subscribe(() => {});
    archive.subscribe(() => {});
    await until(() => FakeWS.all.length === 2 && FakeWS.all.every((w) => w.sent.length === 1), "the auth frames");
    await Bun.sleep(20); // both first syncs, of an empty vault
    const [a, b] = FakeWS.all as [FakeWS, FakeWS];
    a.frame({ type: "upsert", note: NOTE });
    a.frame({ type: "remove", id: NOTE.id });
    await Bun.sleep(20);
    expect(await charts.list()).toEqual([]);
    a.frame({ type: "upsert", note: NOTE });
    b.frame({ type: "upsert", note: { ...NOTE, path: "Archive/b", updatedAt: "2026-01-01T00:00:01Z" } });
    a.frame({ type: "remove", id: NOTE.id });
    await Bun.sleep(20);
    expect([await charts.list(), (await archive.list()).map((r) => r.path)]).toEqual([[], ["Archive/b"]]);
    // One socket lags: its old copy, and the remove after it, come when the other has already brought the new one.
    a.frame({ type: "upsert", note: NOTE });
    a.frame({ type: "remove", id: NOTE.id });
    await Bun.sleep(20);
    expect((await archive.list()).map((r) => r.path)).toEqual(["Archive/b"]);
    session.close();
  });

  test("live: a record deleted right after the app's own change to it, before that change is answered, doesn't stay", async () => {
    FakeWS.all = [];
    const { session, door } = await signedIn({ WebSocket: FakeWS });
    const charts = session.records(T, { pathPrefix: "Charts/" });
    const r = await charts.create({ fields: { place: "Lisbon" } });
    charts.subscribe(() => {});
    await until(() => FakeWS.all[0]?.sent.length === 1, "the auth frame");
    await Bun.sleep(20);
    // The vault takes the change, then someone deletes the record; the app hears of the delete first.
    door.hooks.intercept = (method) => {
      if (method !== "PATCH") return;
      const { content: body, metadata: fields, ...rec } = door.records.get(r.id)!;
      door.records.delete(r.id);
      FakeWS.all[0]!.frame({ type: "remove", id: r.id });
      return Response.json({ ...rec, body, fields: { ...fields, place: "Porto" }, updatedAt: "2027-01-01T00:00:00Z" });
    };
    await charts.update(r.id, { fields: { place: "Porto" } });
    await until(async () => !(await charts.list()).length, "the record to go");
    expect(await charts.get(r.id)).toBeUndefined();
    session.close();
  });

  test("live: a remove from elsewhere whose read fails is tried again at the next sync", async () => {
    FakeWS.all = [];
    const { session, door } = await signedIn({ WebSocket: FakeWS });
    const charts = session.records(T, { pathPrefix: "Charts/" });
    door.put({ id: NOTE.id, path: "Archive/b", types: [T] });
    expect((await charts.get(NOTE.id))?.path).toBe("Archive/b");
    charts.subscribe(() => {});
    await until(() => FakeWS.all[0]?.sent.length === 1, "the auth frame");
    await Bun.sleep(20);
    door.records.delete(NOTE.id);
    door.failWith(503, 1);
    FakeWS.all[0]!.frame({ type: "remove", id: NOTE.id });
    await Bun.sleep(20);
    expect(await charts.get(NOTE.id)).toBeDefined();
    await charts.sync();
    await until(async () => (await charts.get(NOTE.id)) === undefined, "the record to go");
    session.close();
  });

  test("live: the folder is the vault's, which ignores case", async () => {
    FakeWS.all = [];
    const { session } = await signedIn({ WebSocket: FakeWS });
    const charts = session.records(T, { pathPrefix: "Charts/" });
    charts.subscribe(() => {});
    await until(() => FakeWS.all[0]?.sent.length === 1, "the auth frame");
    await Bun.sleep(20);
    FakeWS.all[0]!.frame({ type: "upsert", note: { ...NOTE, path: "charts/b" } });
    await until(async () => (await charts.list()).length === 1, "the record");
    FakeWS.all[0]!.frame({ type: "remove", id: NOTE.id });
    await until(async () => (await charts.list()).length === 0, "it gone");
    session.close();
  });

  test("live: a record leaves the folder while a local change to it is queued: the clash is still seen, not written over", async () => {
    FakeWS.all = [];
    const asked: string[][] = [];
    const { session, door } = await signedIn({ WebSocket: FakeWS, onConflict: (c) => (asked.push(c.fields), null) });
    const charts = session.records(T, { pathPrefix: "Charts/" });
    const r = await charts.create({ fields: { place: "Lisbon" } });
    charts.subscribe(() => {});
    await until(() => FakeWS.all[0]?.sent.length === 1, "the auth frame");
    await Bun.sleep(20);
    door.failWith(503, 1);
    await charts.update(r.id, { fields: { place: "mine" } });
    door.edit(r.id, { fields: { place: "theirs" } });
    door.records.get(r.id)!.path = "Archive/moved";
    FakeWS.all[0]!.frame({ type: "remove", id: r.id });
    await Bun.sleep(20);
    await session.flush();
    expect(asked).toEqual([["place"]]);
    expect(door.records.get(r.id)!.metadata.place).toBe("theirs");
    expect(await charts.list()).toEqual([]);
    session.close();
  });

  test("live: a 4401 from an expired token renews it and reconnects", async () => {
    FakeWS.all = [];
    const { session } = await signedIn({ WebSocket: FakeWS });
    const charts = session.records(T);
    charts.subscribe(() => {});
    await until(() => FakeWS.all[0]?.sent.length === 1, "the auth frame");
    const first = FakeWS.all[0]!.sent[0].token;
    FakeWS.all[0]!.serverClose(4401, "token expired");
    await until(() => FakeWS.all[1]?.sent.length === 1, "a second socket");
    expect(FakeWS.all[1]!.sent[0].token).not.toBe(first);
    expect(session.ended).toBe(false);
    session.close();
  });

  test("remove deletes in the vault and the cache", async () => {
    const { session, door } = await signedIn();
    const charts = session.records(T);
    const r = await charts.create({});
    await charts.remove(r.id);
    expect(door.records.has(r.id)).toBe(false);
    expect(await charts.list()).toEqual([]);
  });
});

describe("review fixes (each test reproduces the bug it guards)", () => {
  const GRANT = "parachute-connect:https://app.test/.well-known/parachute-app.json:grant";

  test("offline past the access token's expiry, an edit stays queued (the refresh can't reach the door) and goes out later", async () => {
    const { session, door, storage } = await signedIn();
    const charts = session.records(T);
    const r = await charts.create({ fields: { place: "Lima" } });
    const g = JSON.parse(storage.local.getItem(GRANT)!);
    storage.local.setItem(GRANT, JSON.stringify({ ...g, expiresAt: Date.now() - 1000 }));
    door.failNext(1); // the refresh's call to the door
    const out = await charts.update(r.id, { fields: { place: "Cusco" } });
    expect(out.record.pending).toBe(true);
    expect((await charts.get(r.id))!.fields.place).toBe("Cusco");
    expect(session.ended).toBe(false);
    await charts.sync();
    expect(door.records.get(r.id)!.metadata.place).toBe("Cusco");
  });

  test("a 503 from the vault leaves the change queued, not dropped", async () => {
    const { session, door } = await signedIn();
    const charts = session.records(T);
    door.failWith(503, 1);
    const local = await charts.create({ fields: { place: "Quito" } });
    expect(local.pending).toBe(true);
    await charts.sync();
    expect(door.records.get(local.id)?.metadata.place).toBe("Quito");
  });

  test("a delete made right after a create or an update, neither awaited, goes after it", async () => {
    const { session, door } = await signedIn();
    const charts = session.records(T);
    const sent = () => door.calls.filter((c) => /^(POST|PATCH|DELETE) .*records/.test(c)).map((c) => c.split(" ")[0]);
    const id = "01J00000000000000000000009";
    await Promise.all([charts.create({ id }), charts.remove(id)]);
    expect([sent(), door.records.size, await charts.list()]).toEqual([["POST", "DELETE"], 0, []]);
    const r = await charts.create({ fields: { n: 1 } });
    // The delete is refused, so the edit made before it must be in the vault.
    door.hooks.intercept = (m) => (m === "DELETE" ? Response.json({ error_type: "scope" }, { status: 403 }) : undefined);
    const edit = charts.update(r.id, { fields: { n: 2 } });
    await expect(charts.remove(r.id)).rejects.toMatchObject({ status: 403 });
    expect((await edit).record.fields.n).toBe(2);
    expect([door.records.get(r.id)!.metadata.n, (await charts.list()).map((x) => x.fields.n)]).toEqual([2, [2]]);
  });

  test("changes made in the same millisecond go out in the order they were made", async () => {
    const { session, door } = await signedIn();
    const charts = session.records(T);
    for (let i = 0; i < 5; i++) {
      const id = `01J0000000000000000000000${i}`;
      const made = charts.create({ id, fields: { n: 0 } });
      const edits = [1, 2, 3].map((n) => charts.update(id, { fields: { n } }));
      await Promise.all([made, ...edits]);
      expect(door.records.get(id)!.metadata.n).toBe(3);
    }
  });

  test("a live frame for a record with a queued change doesn't replace the base: the clash still reaches onConflict", async () => {
    FakeWS.all = [];
    const seen: string[][] = [];
    const { session, door } = await signedIn({ WebSocket: FakeWS, onConflict: (c) => (seen.push(c.fields), null) });
    const charts = session.records(T);
    const r = await charts.create({ fields: { place: "Lima" } });
    charts.subscribe(() => {});
    await until(() => FakeWS.all[0]?.sent.length === 1, "the socket");
    await Bun.sleep(20);
    door.failNext(1);
    await charts.update(r.id, { fields: { place: "Mine" } }); // queued: offline
    door.edit(r.id, { fields: { place: "Theirs" } });
    const theirs = door.records.get(r.id)!;
    FakeWS.all[0]!.frame({ type: "upsert", note: { id: r.id, path: theirs.path, content: "", metadata: { ...theirs.metadata }, tags: [T], updatedAt: theirs.updatedAt } });
    await Bun.sleep(20);
    await charts.sync();
    expect(seen).toEqual([["place"]]);
    expect(door.records.get(r.id)!.metadata.place).toBe("Theirs");
    session.close();
  });

  test("a record that arrives while sync is listing is not dropped by the id pass", async () => {
    FakeWS.all = [];
    const { session, door } = await signedIn({ WebSocket: FakeWS });
    door.put({ id: "01J00000000000000000000001", types: [T] });
    const charts = session.records(T);
    await charts.sync();
    charts.subscribe(() => {});
    await until(() => FakeWS.all[0]?.sent.length === 1, "the socket");
    await Bun.sleep(30);
    // After the vault made the id listing, someone creates a record and its live frame lands before the reply.
    door.onIdList(async () => {
      door.onIdList(null);
      door.put({ id: "01J00000000000000000000009", types: [T] });
      const n = door.records.get("01J00000000000000000000009")!;
      FakeWS.all[0]!.frame({ type: "upsert", note: { id: n.id, path: n.path, content: "", metadata: {}, tags: [T], updatedAt: "2099-01-01T00:00:00.000Z" } });
      await Bun.sleep(20);
    });
    await charts.sync();
    expect((await charts.list()).map((r) => r.id)).toContain("01J00000000000000000000009");
    session.close();
  });

  test("another tab signing in elsewhere ends this tab's session without signing the other tab out", async () => {
    const { session, storage } = await signedIn();
    const charts = session.records(T);
    const other = { ...JSON.parse(storage.local.getItem(GRANT)!), vault: "w", vaultUrl: "https://door.test/vault/w", sub: "user-2" };
    storage.local.setItem(GRANT, JSON.stringify(other));
    await expect(charts.create({})).rejects.toMatchObject({ code: "ended" });
    await expect(session.api("GET", "/api/vault")).rejects.toMatchObject({ reason: "replaced" });
    expect(JSON.parse(storage.local.getItem(GRANT)!).sub).toBe("user-2");
  });

  test("a sign-in that never came back registers afresh next time (a door that forgot the app shows a page, no redirect)", async () => {
    const { c, door } = await signedIn();
    const regs = () => door.calls.filter((x) => x === "POST /oauth/register").length;
    // After a completed sign-in, the registration is reused.
    await c.signIn({ door: "https://door.test" });
    expect(regs()).toBe(1);
    // That one never came back: the next one registers again.
    await c.signIn({ door: "https://door.test" });
    expect(regs()).toBe(2);
  });

  test("a token reply of invalid_client drops that door's registration only", async () => {
    const { c, door, storage } = await signedIn();
    const key = "parachute-connect:https://app.test/.well-known/parachute-app.json:clients";
    storage.local.setItem(key, JSON.stringify({ ...JSON.parse(storage.local.getItem(key)!), "https://other.test": { clientId: "x", redirectUri: "r" } }));
    const state = new URL(await c.signIn({ door: "https://door.test" })).searchParams.get("state");
    door.codes.set("bad", "ok");
    door.rejectClient();
    await expect(c.resume(`https://app.test/connected?code=bad&state=${state}`)).rejects.toMatchObject({ code: "invalid_client" });
    expect(Object.keys(JSON.parse(storage.local.getItem(key)!))).toEqual(["https://other.test"]);
  });

  test("a change the vault fails with 500 is refused and reverted; it doesn't hold up the next one", async () => {
    const { session, door } = await signedIn();
    const charts = session.records(T);
    door.failWith(500, 1);
    await expect(charts.create({ fields: { n: 1 } })).rejects.toMatchObject({ status: 500 });
    expect(await charts.list()).toEqual([]);
    const ok = await charts.create({ fields: { n: 2 } });
    expect(ok.pending).toBeUndefined();
    expect(door.records.size).toBe(1);
  });

  test("after another tab signs in, resume() serves that sign-in rather than reporting signed out", async () => {
    const { c, session, storage } = await signedIn();
    const other = { ...JSON.parse(storage.local.getItem(GRANT)!), sub: "user-2" };
    storage.local.setItem(GRANT, JSON.stringify(other));
    await expect(session.api("GET", "/api/vault")).rejects.toMatchObject({ reason: "replaced" });
    const again = await c.resume("https://app.test/");
    expect(again).not.toBeNull();
    expect(again).not.toBe(session);
    expect(again!.ended).toBe(false);
    // The old session stays ended: it holds the other sign-in's vault and cache, and must never write with these tokens.
    expect(session.ended).toBe(true);
    await expect(session.records(T).create({})).rejects.toMatchObject({ code: "ended" });
  });

  test("a frame heard while a change was queued is what a revert falls back to, not the older base", async () => {
    FakeWS.all = [];
    const { session, door } = await signedIn({ WebSocket: FakeWS });
    const charts = session.records(T);
    const r = await charts.create({ fields: { place: "Lima" } });
    charts.subscribe(() => {});
    await until(() => FakeWS.all[0]?.sent.length === 1, "the socket");
    await Bun.sleep(20);
    door.failNext(1);
    await charts.update(r.id, { fields: { note: "mine" } }); // queued
    door.edit(r.id, { fields: { place: "Theirs" } });
    const t = door.records.get(r.id)!;
    FakeWS.all[0]!.frame({ type: "upsert", note: { id: r.id, path: t.path, content: "", metadata: { ...t.metadata }, tags: [T], updatedAt: t.updatedAt } });
    await Bun.sleep(20);
    door.endGrant(); // the queued change can't be sent now: it is reverted
    await charts.sync().catch(() => {});
    expect((await charts.get(r.id))!.fields).toEqual({ place: "Theirs" });
    session.close();
  });

  test("catch-up: a record changed and then deleted between the two lists is dropped", async () => {
    const { session, door } = await signedIn();
    door.put({ id: "01J00000000000000000000001", types: [T] });
    door.put({ id: "01J00000000000000000000002", types: [T] });
    const charts = session.records(T);
    await charts.sync();
    door.edit("01J00000000000000000000002", { content: "changed" });
    // Deleted after the changed list, before the id list.
    door.hooks.intercept = (m, u) => {
      if (m === "GET" && u.searchParams.get("include_body") === "false") door.records.delete("01J00000000000000000000002");
      return undefined;
    };
    await charts.sync();
    expect((await charts.list()).map((r) => r.id)).toEqual(["01J00000000000000000000001"]);
  });

  test("a record deleted while the delete is queued doesn't come back when someone else's edit arrives live", async () => {
    FakeWS.all = [];
    const { session, door } = await signedIn({ WebSocket: FakeWS });
    const charts = session.records(T);
    const r = await charts.create({ fields: { place: "Lima" } });
    charts.subscribe(() => {});
    await until(() => FakeWS.all[0]?.sent.length === 1, "the socket");
    await Bun.sleep(20);
    door.failNext(1);
    await charts.remove(r.id); // queued
    const t = door.records.get(r.id)!;
    FakeWS.all[0]!.frame({ type: "upsert", note: { id: r.id, path: t.path, content: "", metadata: { place: "Theirs" }, tags: [T], updatedAt: "2099-01-01T00:00:00.000Z" } });
    await Bun.sleep(30);
    expect(await charts.list()).toEqual([]);
    session.close();
  });

  test("the door answering a refresh with 500 keeps queued changes queued", async () => {
    const { session, door, storage } = await signedIn();
    const charts = session.records(T);
    const r = await charts.create({ fields: { n: 1 } });
    const g = JSON.parse(storage.local.getItem(GRANT)!);
    storage.local.setItem(GRANT, JSON.stringify({ ...g, expiresAt: Date.now() - 1000 }));
    door.failRefresh(1);
    const out = await charts.update(r.id, { fields: { n: 2 } });
    expect(out.record.pending).toBe(true);
    await charts.sync();
    expect(door.records.get(r.id)!.metadata.n).toBe(2);
  });

  test("a retried create whose read-back meets a 500 stays queued, and is confirmed once the vault answers", async () => {
    const { door, fetch } = losesFirstReply();
    const { session } = await signedIn({ fetch }, door);
    const charts = session.records(T);
    let once = true;
    door.hooks.intercept = (m, u) => {
      if (m === "GET" && u.pathname.endsWith("/01J0000000000000000000000Z") && once) return (once = false), Response.json({}, { status: 500 });
      return undefined;
    };
    const local = await charts.create({ id: "01J0000000000000000000000Z" }); // the first try landed; its reply was lost
    expect(local.pending).toBe(true);
    await session.flush(); // the retry meets id_conflict, and the read-back a 500
    expect([door.records.size, session.lastError?.status]).toEqual([1, 500]);
    await charts.sync();
    expect((await charts.get("01J0000000000000000000000Z"))!.pending).toBeUndefined();
  });

  test("a second local edit keeps the vault copy heard live, for a revert", async () => {
    FakeWS.all = [];
    const { session, door } = await signedIn({ WebSocket: FakeWS });
    const charts = session.records(T);
    const r = await charts.create({ fields: { place: "Lima" } });
    charts.subscribe(() => {});
    await until(() => FakeWS.all[0]?.sent.length === 1, "the socket");
    await Bun.sleep(20);
    door.failNext(1);
    await charts.update(r.id, { fields: { a: 1 } });
    door.edit(r.id, { fields: { place: "Theirs" } });
    const t = door.records.get(r.id)!;
    FakeWS.all[0]!.frame({ type: "upsert", note: { id: r.id, path: t.path, content: "", metadata: { ...t.metadata }, tags: [T], updatedAt: t.updatedAt } });
    await Bun.sleep(20);
    door.endGrant();
    await charts.update(r.id, { fields: { b: 2 } }).catch(() => {});
    await charts.sync().catch(() => {});
    // The first edit is reverted; the second is still in the outbox, so it still shows.
    expect((await session.queued()).size).toBe(1);
    expect(await charts.get(r.id)).toMatchObject({ pending: true, fields: { place: "Theirs", b: 2 } });
    expect((await charts.get(r.id))!.fields.a).toBeUndefined();
    session.close();
  });

  test("reading through the old session after resume() took over another tab's sign-in doesn't end the new one", async () => {
    const { c, session, storage } = await signedIn();
    storage.local.setItem(GRANT, JSON.stringify({ ...JSON.parse(storage.local.getItem(GRANT)!), sub: "user-2" }));
    const fresh = (await c.resume("https://app.test/"))!;
    const endedNew: string[] = [];
    fresh.onEnded((w) => endedNew.push(w));
    await session.records(T).sync().catch(() => {}); // the old session tries the vault
    expect(session.ended).toBe(true);
    expect(fresh.ended).toBe(false);
    await fresh.api("GET", "/api/vault");
    expect(endedNew).toEqual([]);
  });

  test("another tab signing out: this tab's next call ends its session and tells onEnded", async () => {
    const { session, storage } = await signedIn();
    const ended: string[] = [];
    session.onEnded((w) => ended.push(w));
    storage.local.removeItem(GRANT);
    await expect(session.records(T).sync()).rejects.toMatchObject({ code: "ended" });
    expect(ended).toEqual(["signed_out"]);
  });

  test("an old session signing out leaves a newer sign-in (another tab's) alone: no revoke, tokens kept", async () => {
    const { session, storage, door } = await signedIn();
    storage.local.setItem(GRANT, JSON.stringify({ ...JSON.parse(storage.local.getItem(GRANT)!), sub: "user-2", refresh: "theirs" }));
    await session.signOut();
    expect(JSON.parse(storage.local.getItem(GRANT)!).sub).toBe("user-2");
    expect(door.calls).not.toContain("POST /oauth/revoke");
  });

  test("a write after another tab signed out tells onEnded, not only throws", async () => {
    const { session, storage } = await signedIn();
    const ended: string[] = [];
    session.onEnded((w) => ended.push(w));
    storage.local.removeItem(GRANT);
    await expect(session.records(T).create({})).rejects.toMatchObject({ code: "ended" });
    expect(ended).toEqual(["signed_out"]);
  });

  test("a create that never left (the token couldn't be renewed) doesn't count as tried: a taken id is still refused", async () => {
    const { session, door, storage } = await signedIn();
    door.put({ id: "settings", types: [T], metadata: { theme: "dark" } });
    const charts = session.records(T);
    storage.local.setItem(GRANT, JSON.stringify({ ...JSON.parse(storage.local.getItem(GRANT)!), expiresAt: Date.now() - 1000 }));
    door.failNext(1); // the refresh can't reach the door: no POST goes
    expect((await charts.create({ id: "settings", fields: { theme: "light" } })).pending).toBe(true);
    expect(door.calls.some((c) => c.startsWith("POST /vault"))).toBe(false);
    await session.flush();
    expect(await charts.list()).toEqual([]);
    expect(door.records.get("settings")?.metadata).toEqual({ theme: "dark" });
  });

  test("odd answers keep changes queued: the door's refresh answering 404, a read-back answering 408", async () => {
    const { door, fetch } = losesFirstReply(fakeDoor(), "01J0000000000000000000000Y");
    const { session, storage } = await signedIn({ fetch }, door);
    const charts = session.records(T);
    const r = await charts.create({ fields: { n: 1 } });
    storage.local.setItem(GRANT, JSON.stringify({ ...JSON.parse(storage.local.getItem(GRANT)!), expiresAt: Date.now() - 1000 }));
    let refresh404 = true;
    door.hooks.intercept = (m, u) => (u.pathname === "/oauth/token" && refresh404 ? ((refresh404 = false), Response.json({}, { status: 404 })) : undefined);
    expect((await charts.update(r.id, { fields: { n: 2 } })).record.pending).toBe(true);
    expect((await charts.create({ id: "01J0000000000000000000000Y" })).pending).toBe(true); // it landed; its reply was lost
    let readback408 = true;
    door.hooks.intercept = (m, u) => (m === "GET" && u.pathname.endsWith("/01J0000000000000000000000Y") && readback408 ? ((readback408 = false), Response.json({}, { status: 408 })) : undefined);
    await session.flush(); // the retry meets id_conflict, and the read-back a 408
    expect([readback408, (await charts.get("01J0000000000000000000000Y"))!.pending]).toEqual([false, true]);
    door.hooks.intercept = null;
    await charts.sync();
    expect(door.records.get(r.id)!.metadata.n).toBe(2);
    expect((await charts.get("01J0000000000000000000000Y"))!.pending).toBeUndefined();
  });

  test("signing out after another tab renewed the sign-in revokes the newest refresh token", async () => {
    const door = fakeDoor();
    const revoked: string[] = [];
    const f = (async (u: string, init?: RequestInit) => {
      if (String(u).endsWith("/oauth/revoke")) revoked.push(new URLSearchParams(String(init?.body)).get("token")!);
      return door.fetch(u, init);
    }) as typeof fetch;
    const { session, storage } = await signedIn({ fetch: f }, door);
    storage.local.setItem(GRANT, JSON.stringify({ ...JSON.parse(storage.local.getItem(GRANT)!), refresh: "renewed-in-tab-2" }));
    await session.signOut();
    expect(revoked).toEqual(["renewed-in-tab-2"]);
    expect(storage.local.getItem(GRANT)).toBeNull();
  });

  test("signing in again as the same person keeps the session: no onEnded, live updates go on", async () => {
    const { c, session, door } = await signedIn({ WebSocket: FakeWS });
    const ended: string[] = [];
    session.onEnded((w) => ended.push(w));
    const url = new URL(await c.signIn({ door: "https://door.test" }));
    door.codes.set("code-again", "ok");
    const again = await c.resume(`https://app.test/connected?code=code-again&state=${url.searchParams.get("state")}`);
    expect(again).toBe(session);
    expect(session.ended).toBe(false);
    await Bun.sleep(10);
    expect(ended).toEqual([]);
  });

  test("signOut through an old, ended session leaves the cache of the same person's new session", async () => {
    const { c, session, door } = await signedIn();
    const charts = session.records(T);
    await charts.create({ fields: { place: "Lisbon" } });
    door.endGrant();
    await charts.sync().catch(() => {});
    expect(session.ended).toBe(true);
    const url = new URL(await c.signIn({ door: "https://door.test" }));
    door.codes.set("code-back", "ok");
    const back = (await c.resume(`https://app.test/connected?code=code-back&state=${url.searchParams.get("state")}`))!;
    expect(back).not.toBe(session);
    expect(await back.records(T).list()).toHaveLength(1);
    await session.signOut();
    expect(back.ended).toBe(false);
    expect(await back.records(T).list()).toHaveLength(1);
  });

  test("a read-back answering 400 refuses the create: the id isn't this sign-in's", async () => {
    const { session, door } = await signedIn();
    const charts = session.records(T);
    door.put({ id: "01J0000000000000000000000Z", types: [T] });
    door.hooks.intercept = (m, u) => (m === "GET" && u.pathname.endsWith("/01J0000000000000000000000Z") ? Response.json({}, { status: 400 }) : undefined);
    await expect(charts.create({ id: "01J0000000000000000000000Z" })).rejects.toMatchObject({ status: 409 });
    expect((await session.queued()).size).toBe(0);
  });

  test("a refresh the door answers with 403 (a firewall, say) keeps every change queued and sends it later", async () => {
    const { session, door, storage } = await signedIn();
    const charts = session.records(T);
    const r = await charts.create({ fields: { n: 1 } });
    storage.local.setItem(GRANT, JSON.stringify({ ...JSON.parse(storage.local.getItem(GRANT)!), expiresAt: Date.now() - 1000 }));
    door.hooks.intercept = (m, u) => (u.pathname === "/oauth/token" ? Response.json({ error: "forbidden" }, { status: 403 }) : undefined);
    expect((await charts.update(r.id, { fields: { n: 2 } })).record.pending).toBe(true);
    expect((await charts.create({ fields: { n: 3 } })).pending).toBe(true);
    expect((await session.queued()).size).toBe(2);
    expect(session.ended).toBe(false);
    expect(session.lastError).toMatchObject({ code: "refresh_failed", status: 403 }); // what the app can show
    door.hooks.intercept = null;
    await charts.sync();
    expect(session.lastError).toBeNull();
    expect(door.records.get(r.id)!.metadata.n).toBe(2);
    expect(door.records.size).toBe(2);
  });

  test("a change still queued when the same person signs in to the vault's new address is sent by the new session", async () => {
    const door = fakeDoor();
    let gate: { open: () => void; wait: Promise<void> } | null = null;
    const f = (async (u: string, init?: RequestInit) => {
      if (init?.method === "PATCH" && gate) {
        const g = gate;
        gate = null;
        await g.wait;
      }
      return door.fetch(u, init);
    }) as typeof fetch;
    const { c, session } = await signedIn({ fetch: f }, door);
    const charts = session.records(T);
    const [r1, r2] = [await charts.create({ fields: { n: 1 } }), await charts.create({ fields: { n: 1 } })];
    door.hooks.intercept = (m) => (m === "PATCH" ? Response.json({}, { status: 503 }) : undefined);
    await charts.update(r1.id, { fields: { n: 2 } });
    await charts.update(r2.id, { fields: { n: 2 } });
    door.hooks.intercept = null;
    const patches = () => door.calls.filter((x) => x.startsWith("PATCH ") && x.endsWith(`/api/records/${r1.id}`)).length;
    const before = patches();
    let open = () => {};
    gate = { open: () => open(), wait: new Promise<void>((y) => (open = y)) };
    const flushing = session.flush(); // the first change is on its way...
    door.vaultUrl = "https://door.test/vault/v-moved";
    const url = new URL(await c.signIn({ door: "https://door.test" }));
    door.codes.set("code-moved-2", "ok");
    const moved = (await c.resume(`https://app.test/connected?code=code-moved-2&state=${url.searchParams.get("state")}`))!;
    open(); // ...and lands after the old session has ended
    await flushing;
    // The new session sends the rest by itself, after the old one's flush, and nothing goes twice.
    await until(() => door.records.get(r2.id)!.metadata.n === 2, "the queued change sent by the new session");
    expect(door.calls).toContain(`PATCH /vault/v-moved/api/records/${r2.id}`);
    expect(patches()).toBe(before + 1);
    expect(moved.lastError).toBeNull();
  });

  test("a captive portal answering the refresh with a 200 page keeps changes queued", async () => {
    const { door, fetch } = losesFirstReply();
    const { session, storage } = await signedIn({ fetch }, door);
    const charts = session.records(T);
    await charts.create({ id: "01J0000000000000000000000Y" }); // the first try landed; its reply was lost
    const r = await charts.create({ fields: { n: 1 } });
    storage.local.setItem(GRANT, JSON.stringify({ ...JSON.parse(storage.local.getItem(GRANT)!), expiresAt: Date.now() - 1000 }));
    door.hooks.intercept = (m, u) => (u.pathname === "/oauth/token" ? new Response("<html>Sign in to the Wi-Fi</html>") : undefined);
    expect((await charts.update(r.id, { fields: { n: 2 } })).record.pending).toBe(true);
    door.hooks.intercept = null;
    await charts.sync();
    expect(door.records.get(r.id)!.metadata.n).toBe(2);
  });

  test("signing in again to a vault that moved gives a session on the new address", async () => {
    const door = fakeDoor();
    const { c, session } = await signedIn({}, door);
    door.vaultUrl = "https://door.test/vault/v-moved";
    const url = new URL(await c.signIn({ door: "https://door.test" }));
    door.codes.set("code-moved", "ok");
    const again = (await c.resume(`https://app.test/connected?code=code-moved&state=${url.searchParams.get("state")}`))!;
    expect(again).not.toBe(session);
    expect(again.vault.url).toBe("https://door.test/vault/v-moved");
  });

  test("the same change sent twice (two tabs share the outbox) lands once and asks nobody", async () => {
    const asked: unknown[] = [];
    const { session, door } = await signedIn({ onConflict: async (c) => (asked.push(c), null) });
    const charts = session.records(T);
    const r = await charts.create({ fields: { place: "Lisbon" } });
    door.edit(r.id, { fields: { place: "Porto" } }); // the other tab's copy of this very change landed first
    const res = await charts.update(r.id, { fields: { place: "Porto" } });
    expect(asked).toEqual([]);
    expect(res.rejected).toBeNull();
    expect(res.record.fields.place).toBe("Porto");
  });

  test("two tabs flushing one outbox send each change once: a stale copy never overwrites a newer edit", async () => {
    // Web Locks as a browser gives them to every tab of the origin: one holder per name; ifAvailable doesn't wait.
    const held = new Map<string, Promise<unknown>>();
    const locks = {
      request(name: string, a: any, b?: any): Promise<any> {
        const [opts, cb] = b ? [a, b] : [{}, a];
        if (opts.ifAvailable && held.has(name)) return Promise.resolve(cb(null));
        const run = (held.get(name) ?? Promise.resolve()).then(() => cb({ name }));
        const tail = run.catch(() => {});
        held.set(name, tail);
        void tail.then(() => held.get(name) === tail && held.delete(name));
        return run;
      },
    };
    const idb = (n: string) => memoryCache(`two-tabs:${n}`);
    const door = fakeDoor();
    const { session: tabA, storage } = await signedIn({ locks, idb }, door);
    // Tab B: the same sign-in from the shared storage, on the shared cache.
    const tabB = new Session({ keeper: new TokenKeeper(storage.local, GRANT, door.fetch as typeof fetch, locks), locks, fetch: door.fetch as typeof fetch, cache: idb });
    const r = await tabA.records(T).create({ fields: { x: 0 } });
    door.hooks.intercept = (m) => (m === "PATCH" ? Response.json({}, { status: 503 }) : undefined);
    await tabA.records(T).update(r.id, { fields: { x: 1 } });
    await tabA.records(T).update(r.id, { fields: { x: 2 } });
    door.hooks.intercept = null;
    const before = door.calls.filter((x) => x.startsWith("PATCH ")).length;
    await Promise.all([tabA.tryFlush(), tabB.tryFlush(), tabA.flush(), tabB.flush()]);
    expect(door.records.get(r.id)!.metadata.x).toBe(2);
    expect(door.calls.filter((x) => x.startsWith("PATCH ")).length - before).toBe(2); // each edit once
  });

  test("a field deletion sent twice asks nobody", async () => {
    const asked: unknown[] = [];
    const { session, door } = await signedIn({ onConflict: async (c) => (asked.push(c), null) });
    const charts = session.records(T);
    const r = await charts.create({ fields: { place: "Lisbon", n: 1 } });
    door.edit(r.id, { fields: { n: 2 } });
    delete door.records.get(r.id)!.metadata.place; // the other tab's copy of this deletion landed first
    const res = await charts.update(r.id, { fields: { place: null } });
    expect(asked).toEqual([]);
    expect(res.rejected).toBeNull();
  });

  test("onConflict may write (say, a note of the clash) without deadlocking the flush that asked it", async () => {
    let charts!: ReturnType<Session["records"]>;
    const { session, door } = await signedIn({
      onConflict: async (c) => {
        await charts.create({ fields: { clashOn: c.id } });
        return c.local;
      },
    });
    charts = session.records(T);
    const r = await charts.create({ fields: { place: "Lisbon" } });
    door.edit(r.id, { fields: { place: "Porto" } });
    const res = await Promise.race([charts.update(r.id, { fields: { place: "Faro" } }), Bun.sleep(1000).then(() => "stuck" as const)]);
    expect(res).not.toBe("stuck");
    await session.flush();
    expect(door.records.get(r.id)!.metadata.place).toBe("Faro");
    expect([...door.records.values()].some((x) => x.metadata.clashOn === r.id)).toBe(true);
  });

  test("a write made while this page's flush runs still gets the vault's answer, a refusal included", async () => {
    const { session, door } = await signedIn();
    const charts = session.records(T);
    const [a, b] = [await charts.create({ fields: { n: 1 } }), await charts.create({ fields: { n: 1 } })];
    door.hooks.intercept = (m, u) => {
      if (m === "PATCH" && u.pathname.endsWith(b.id)) return Response.json({ error_type: "invalid" }, { status: 422 });
      return undefined;
    };
    const first = charts.update(a.id, { fields: { n: 2 } });
    const second = charts.update(b.id, { fields: { n: 2 } }); // made while the first one's flush holds the lock
    expect((await first).record.fields.n).toBe(2);
    await expect(second).rejects.toMatchObject({ status: 422 });
    expect((await charts.get(b.id))!.fields.n).toBe(1);
  });

  // The vault takes `tags: {add, remove}` on a PATCH and refuses a plain list, as the fake does.
  describe("tags on an update", () => {
    const start = async (tags: string[], extra: Parameters<typeof signedIn>[0] = {}, on = fakeDoor()) => {
      const { session, door } = await signedIn(extra, on);
      const charts = session.records(T, { pathPrefix: "Charts/" });
      const { id } = await charts.create({ fields: { place: "Lisbon" }, tags });
      return { session, door, charts, id, inVault: () => door.records.get(id)! };
    };

    test("the list given is the list the vault holds afterwards: some added, some dropped, or none left", async () => {
      const { charts, id, inVault } = await start(["draft", "family"]);
      const out = await charts.update(id, { tags: ["family", "done"], fields: { place: "Porto" } });
      expect(inVault()).toMatchObject({ tags: ["done", "family"], types: [T], metadata: { place: "Porto" } });
      expect([out.record.tags, out.rejected]).toEqual([["done", "family"], null]);
      // "#family" is the same tag to the vault, so it is kept, not added and then dropped.
      await charts.update(id, { tags: ["#family"] });
      expect(inVault().tags).toEqual(["family"]);
      await charts.update(id, { tags: [] });
      expect(inVault().tags).toEqual([]);
    });

    test("someone else changed another thing: the tags go with the new if_updated_at", async () => {
      const { door, charts, id, inVault } = await start(["draft"]);
      door.edit(id, { fields: { place: "Porto" } });
      expect((await charts.update(id, { tags: ["done"] })).rejected).toBeNull();
      expect(inVault()).toMatchObject({ tags: ["done"], metadata: { place: "Porto" } });
    });

    test("someone else changed the tags too: the vault's are kept and the app is told, or onConflict decides", async () => {
      const a = await start(["draft"]);
      a.door.edit(a.id, { tags: ["draft", "theirs"] });
      expect((await a.charts.update(a.id, { tags: ["mine"] })).rejected).toEqual({ tags: ["mine"] });
      expect(a.inVault().tags).toEqual(["draft", "theirs"]);

      // Also when what the app wanted off is off already: the list isn't the one it gave.
      a.door.edit(a.id, { tags: ["other"] });
      expect((await a.charts.update(a.id, { tags: [] })).rejected).toEqual({ tags: [] });

      const b = await start(["draft"], { onConflict: (c) => c.local });
      b.door.edit(b.id, { tags: ["draft", "theirs"] });
      expect((await b.charts.update(b.id, { tags: ["mine"] })).rejected).toBeNull();
      expect(b.inVault().tags).toEqual(["mine"]);
    });

    test("the same tags in another order are no clash: a retry after a lost reply asks nobody", async () => {
      const { door, charts, id } = await start(["draft"]);
      door.edit(id, { tags: ["a", "b"] });
      expect((await charts.update(id, { tags: ["b", "a"] })).rejected).toBeNull();
    });

    test("queued behind another change: a tag someone else added meanwhile, which the app never saw, isn't dropped", async () => {
      const { session, door, charts, id, inVault } = await start(["draft"]);
      door.failNext(2);
      await charts.update(id, { fields: { place: "Porto" } });
      await charts.update(id, { tags: ["draft", "mine"] });
      door.edit(id, { tags: ["draft", "theirs"] });
      await session.flush();
      expect(inVault()).toMatchObject({ tags: ["draft", "mine", "theirs"], metadata: { place: "Porto" } });
    });

    test("that change lands but its reply is lost: the retry finds it done, and asks nobody", async () => {
      const asked: string[][] = [];
      let lose = false;
      const real = fakeDoor();
      const lossy = async (u: string, init?: RequestInit) => {
        const r = await real.fetch(u, init);
        if (!lose || init?.method !== "PATCH" || !String(init.body).includes('"tags"') || r.status !== 200) return r;
        lose = false;
        throw new TypeError("reply lost");
      };
      const { session, charts, id, inVault } = await start(["draft"], { fetch: lossy as typeof fetch, onConflict: (c) => (asked.push(c.fields), c.local) }, real);
      real.failNext(2);
      await charts.update(id, { fields: { place: "Porto" } });
      await charts.update(id, { tags: ["draft", "mine", ""] });
      real.edit(id, { tags: ["draft", "theirs"] });
      lose = true;
      await session.flush();
      expect([lose, session.lastError?.code]).toEqual([false, "offline"]);
      await session.flush();
      expect([asked, inVault().tags, (await session.queued()).size]).toEqual([[], ["draft", "mine", "theirs"], 0]);
    });

    test("a tag added and taken off again while offline is off", async () => {
      const { session, door, charts, id, inVault } = await start(["draft"]);
      door.failNext(2);
      await charts.update(id, { tags: ["draft", "mine"] });
      await charts.update(id, { tags: ["draft"] });
      await session.flush();
      expect(inVault().tags).toEqual(["draft"]);
    });

    test("queued behind a change the vault refuses: its tags are all written, not only what it added to the refused one", async () => {
      const { session, door, charts, id, inVault } = await start(["draft"]);
      door.failNext(2);
      await charts.update(id, { tags: ["draft", "a"], fields: { place: "refused" } });
      await charts.update(id, { tags: ["draft", "a", "b"] });
      let first = true;
      door.hooks.intercept = (m) => (m === "PATCH" && first ? ((first = false), Response.json({ error_type: "invalid" }, { status: 422 })) : undefined);
      await session.flush();
      expect(inVault().tags).toEqual(["a", "b", "draft"]);
      // The same when the refused one took a tag off, and the next leaves it out too.
      door.failNext(2);
      await charts.update(id, { tags: ["a", "b"], fields: { place: "refused" } });
      await charts.update(id, { tags: ["a"] });
      first = true;
      await session.flush();
      expect(inVault().tags).toEqual(["a"]);
    });

    // A live frame is in the note words: its `tags` name the record's types too.
    test.each([
      ["", [T, "memo"]],
      [" from a door on 0.9.1 or older, the first record of two new types", []],
      [" from such a door, the first of one new type", [T]],
    ])("after a live frame%s: an update takes no type off, and asks nobody about one", async (_, types) => {
      FakeWS.all = [];
      const { door, charts, id, inVault } = await start(["draft"], { WebSocket: FakeWS });
      inVault().types.push("memo");
      charts.subscribe(() => {});
      await until(() => FakeWS.all[0]?.sent.length === 1, "the auth frame");
      await Bun.sleep(20);
      door.edit(id, { fields: { place: "live" } });
      const { path, updatedAt, metadata } = inVault();
      FakeWS.all[0]!.frame({ type: "upsert", note: { id, path, content: "", metadata, tags: [T, "draft", "memo"], types, updatedAt } });
      await until(async () => (await charts.get(id))!.fields.place === "live", "the frame");
      if (types.length === 2) expect((await charts.get(id))!.tags).toEqual(["draft"]);
      door.edit(id, { fields: { place: "Porto" } });
      const out = await charts.update(id, { tags: ["done"] });
      expect([out.rejected, inVault().tags, inVault().types]).toEqual([null, ["done"], [T, "memo"]]);
    });

    test("a tag made a type since, which doesn't move updatedAt: the type stays on, left out of the list or named in it", async () => {
      const { charts, id, inVault } = await start(["draft", "trip"]);
      Object.assign(inVault(), { tags: ["draft"], types: [T, "trip"] });
      await charts.update(id, { tags: ["trip", "done"] });
      expect(inVault()).toMatchObject({ tags: ["done"], types: [T, "trip"] });
      Object.assign(inVault(), { tags: [], types: [T, "trip", "done"] });
      await charts.update(id, { tags: ["new"] });
      expect(inVault()).toMatchObject({ tags: ["new"], types: [T, "trip", "done"] });
    });

    test("the record can't be read: refused, and gone from the list only when it is gone from the vault", async () => {
      const { door, charts, id } = await start(["draft"]);
      door.hooks.intercept = (m) => (m === "GET" ? Response.json({ error_type: "scope" }, { status: 403 }) : undefined);
      await expect(charts.update(id, { tags: ["done"] })).rejects.toMatchObject({ code: "scope", status: 403 });
      expect((await charts.list()).map((r) => r.tags)).toEqual([["draft"]]);
      door.hooks.intercept = null;
      door.records.delete(id);
      await expect(charts.update(id, { tags: ["done"] })).rejects.toMatchObject({ code: "not_found" });
      expect(await charts.list()).toEqual([]);
    });
  });

  // Someone else changed the record first (409), the clash is settled, and then something goes wrong or is still queued.
  describe("after a settled clash", () => {
    const start = async (onConflict?: ConflictHandler, extra: Parameters<typeof signedIn>[0] = {}, on = fakeDoor()) => {
      const { session, door } = await signedIn({ onConflict, ...extra }, on);
      const charts = session.records(T);
      const { id } = await charts.create({ body: "b", fields: { place: "Lisbon", time: "09:00" }, tags: ["draft"] });
      /** The vault is down for every PATCH after the first `n`, until `back()`. */
      const downAfter = (n: number) => {
        door.hooks.intercept = (m) => (m === "PATCH" && n-- <= 0 ? Response.json({}, { status: 503 }) : undefined);
      };
      return { session, door, charts, id, downAfter, back: () => void (door.hooks.intercept = null), inVault: () => door.records.get(id)! };
    };

    test("the vault goes away before the decision is written: the next flush sends the decision, not the change it settled", async () => {
      const asked: string[][] = [];
      const { session, door, charts, id, downAfter, back, inVault } = await start((c) => (asked.push(c.fields), { fields: { place: "Both" }, tags: ["both"] }));
      door.edit(id, { fields: { place: "Theirs" }, tags: ["theirs"] });
      downAfter(1);
      const out = await charts.update(id, { fields: { place: "Mine", note: "n" }, tags: ["mine"] });
      expect(out.record).toMatchObject({ pending: true, fields: { place: "Both", time: "09:00", note: "n" }, tags: ["both"] });
      expect((await charts.get(id))!).toEqual(out.record);
      back();
      await session.flush();
      expect(inVault()).toMatchObject({ metadata: { place: "Both", time: "09:00", note: "n" }, tags: ["both"], types: [T] });
      expect([asked, (await session.queued()).size, (await charts.get(id))!.pending]).toEqual([[["place", "tags"]], 0, undefined]);
    });

    test("the same when the vault's values are kept: they stay, and the app is told what wasn't written", async () => {
      const { session, door, charts, id, downAfter, back, inVault } = await start();
      door.edit(id, { fields: { place: "Theirs" }, tags: ["theirs"] });
      downAfter(1);
      const out = await charts.update(id, { fields: { place: "Mine", note: "n" }, tags: ["mine"] });
      expect(out.rejected).toEqual({ fields: { place: "Mine" }, tags: ["mine"] });
      expect(out.record).toMatchObject({ pending: true, fields: { place: "Theirs", note: "n" }, tags: ["theirs"] });
      back();
      await session.flush();
      expect(inVault()).toMatchObject({ metadata: { place: "Theirs", note: "n" }, tags: ["theirs"] });
    });

    test("someone changes it again before the decision lands: that is a new clash, and what was rejected before stays rejected", async () => {
      const { session, door, charts, id, downAfter, back, inVault } = await start();
      door.edit(id, { fields: { place: "Theirs" } });
      downAfter(1);
      await charts.update(id, { fields: { place: "Mine", note: "n" } });
      door.edit(id, { fields: { note: "theirs" } });
      back();
      await session.flush();
      expect(inVault().metadata).toEqual({ place: "Theirs", time: "09:00", note: "theirs" });

      // In one go: the second clash comes between the first one's 409 and its PATCH.
      let patches = 0;
      door.edit(id, { fields: { place: "Theirs 2" } });
      door.hooks.intercept = (m) => {
        if (m === "PATCH" && ++patches === 2) door.edit(id, { fields: { note: "theirs 2" } });
        return undefined;
      };
      expect((await charts.update(id, { fields: { place: "Mine", note: "mine" } })).rejected).toEqual({ fields: { place: "Mine", note: "mine" } });
    });

    test("an answer that leaves out a clashing part keeps the vault's, and the app is told that part was rejected", async () => {
      let answer: Patch = { fields: { place: "Both" } };
      const { door, charts, id, inVault } = await start(() => answer);
      const clash = () => door.edit(id, { fields: { place: "Theirs", time: "10:30" }, content: `theirs ${door.calls.length}`, tags: [`theirs${door.calls.length}`] });
      const mine = { body: "mine", fields: { place: "Mine", time: "11:00", note: "n" }, tags: ["mine"] };
      clash();
      expect((await charts.update(id, mine)).rejected).toEqual({ body: "mine", fields: { time: "11:00" }, tags: ["mine"] });
      expect(inVault().metadata).toEqual({ place: "Both", time: "10:30", note: "n" });
      expect(inVault().content).toStartWith("theirs");

      // Answered by null (a delete) or by an empty text is answered.
      answer = { body: "", fields: { place: null, time: "both" }, tags: [] };
      clash();
      expect((await charts.update(id, mine)).rejected).toBeNull();
      expect(inVault()).toMatchObject({ content: "", metadata: { time: "both", note: "n" }, tags: [] });

      answer = { fields: { time: undefined } };
      clash();
      expect((await charts.update(id, { fields: { time: "12:00" } })).rejected).toEqual({ fields: { time: "12:00" } });
    });

    test("an answer built from `local` names parts that didn't clash as undefined: those edits are still written", async () => {
      const { door, charts, id, inVault } = await start(({ local }) => ({ body: local.body, tags: local.tags, fields: { place: local.fields?.place, note: local.fields?.note } }));
      door.edit(id, { fields: { place: "Theirs" } });
      expect((await charts.update(id, { body: "mine", tags: ["mine"], fields: { place: "Mine", note: "n" } })).rejected).toBeNull();
      expect(inVault()).toMatchObject({ content: "mine", tags: ["mine"], metadata: { place: "Mine", note: "n" } });
    });

    test("a part the app deletes from `local` before giving it back is left out too: it is reported as rejected", async () => {
      const { door, charts, id } = await start(({ local }) => (delete local.fields!.time, local));
      door.edit(id, { fields: { place: "Theirs", time: "10:30" } });
      expect((await charts.update(id, { fields: { place: "Mine", time: "11:00" } })).rejected).toEqual({ fields: { time: "11:00" } });
    });

    test("a part left out of one answer and written by the next isn't reported as rejected", async () => {
      const answers: Patch[] = [{ fields: { place: "Both" } }, { fields: { place: "Both 2", time: "11:00" } }];
      const { door, charts, id, inVault } = await start(() => answers.shift());
      door.edit(id, { fields: { place: "Theirs", time: "10:30" } });
      let patches = 0;
      door.hooks.intercept = (m) => {
        if (m === "PATCH" && ++patches === 2) door.edit(id, { fields: { place: "Theirs 2" } });
        return undefined;
      };
      expect((await charts.update(id, { fields: { place: "Mine", time: "11:00" } })).rejected).toBeNull();
      expect(inVault().metadata).toEqual({ place: "Both 2", time: "11:00" });
    });

    test("the page closes between keeping the decision and the list's copy: nobody is asked again", async () => {
      let asked = 0;
      const { session, door, charts, id, downAfter, back, inVault } = await start(() => (asked++, { fields: { place: "Both" } }));
      const db = await session.cache();
      const before = await db.get("records", id);
      door.edit(id, { fields: { place: "Theirs" } });
      downAfter(1);
      await charts.update(id, { fields: { place: "Mine" } });
      await db.put("records", id, before); // the second write never happened
      back();
      await session.flush();
      expect([asked, inVault().metadata.place, (await charts.get(id))!.fields.place]).toEqual([1, "Both", "Both"]);
    });

    test("an edit made as the one before it is answered stays in the list, and doesn't clash with it", async () => {
      // B is in the list but not yet in the outbox when A's answer comes.
      const gate = Promise.withResolvers<void>();
      let writingB = false;
      const idb: CacheFactory = async (name) => {
        const db = await memoryCache(`race:${name}`);
        return { ...db, put: async (s, k, v) => (s === "outbox" && (v as any).data?.fields?.b && ((writingB = true), await gate.promise), db.put(s, k, v)) };
      };
      const answerA = Promise.withResolvers<void>();
      const real = fakeDoor();
      let patched = false;
      const slow = async (u: string, init?: RequestInit) => {
        const r = await real.fetch(u, init);
        if (init?.method === "PATCH" && !patched) (patched = true), await answerA.promise;
        return r;
      };
      const asked: string[][] = [];
      const { door, charts, id } = await start((c) => (asked.push(c.fields), null), { idb, fetch: slow as typeof fetch }, real);
      const a = charts.update(id, { fields: { place: "A" } });
      await until(() => patched, "A's PATCH");
      door.hooks.intercept = (m) => (m === "PATCH" ? Response.json({}, { status: 503 }) : undefined);
      const b = charts.update(id, { fields: { place: "B", b: 1 } });
      await until(() => writingB, "B's outbox write");
      answerA.resolve();
      await Bun.sleep(20);
      gate.resolve();
      await Promise.all([a, b]);
      expect(await charts.get(id)).toMatchObject({ pending: true, fields: { place: "B", b: 1 } });
      door.hooks.intercept = null;
      await charts.sync();
      expect([door.records.get(id)!.metadata.place, asked]).toEqual(["B", []]);
    });

    test.each([
      ["decided", { fields: { place: "Both" } }, "Both"],
      ["the vault's kept", null, "Theirs"],
    ])("edits queued behind it stay in the list while they wait (%s)", async (_, answer, place) => {
      let late: () => Promise<unknown> = async () => {};
      const { session, door, charts, id, downAfter, back, inVault } = await start(async () => (await late(), answer));
      const other = await charts.create({ fields: { place: "Recife" } });
      late = async () => {
        await charts.update(other.id, { fields: { elsewhere: true } });
        await charts.update(id, { fields: { note: "later" } });
        await charts.update(id, { body: "later", tags: ["later"] });
      };
      door.edit(id, { fields: { place: "Theirs", time: "10:30" } });
      downAfter(1);
      await charts.update(id, { fields: { place: "Mine" } });
      expect(await charts.get(id)).toMatchObject({ pending: true, body: "later", tags: ["later"] });
      expect((await charts.get(id))!.fields).toEqual({ place, time: "10:30", note: "later" });
      back();
      await session.flush();
      expect(inVault()).toMatchObject({ content: "later", metadata: { place, time: "10:30", note: "later" }, tags: ["later"] });
      expect((await charts.get(id))!.pending).toBeUndefined();
    });

    test("a delete queued behind it: the record doesn't come back to the list", async () => {
      let late: () => Promise<unknown> = async () => {};
      const { session, door, charts, id, back } = await start(async () => (await late(), { fields: { place: "Both" } }));
      late = () => charts.remove(id);
      door.edit(id, { fields: { place: "Theirs" } });
      door.hooks.intercept = (m) => (m === "DELETE" ? Response.json({}, { status: 503 }) : undefined);
      await charts.update(id, { fields: { place: "Mine" } });
      expect(await charts.list()).toEqual([]);
      back();
      await session.flush();
      expect([door.records.size, await charts.list()]).toEqual([0, []]);
    });

    test("a refused change with a delete behind it: the record is gone from the list once the delete lands", async () => {
      const { session, door, charts, id, back } = await start();
      door.failNext(2);
      await charts.update(id, { fields: { place: "refused" } });
      await charts.remove(id);
      door.hooks.intercept = (m) => (m === "PATCH" ? Response.json({ error_type: "invalid" }, { status: 422 }) : undefined);
      await session.flush();
      back();
      expect([door.records.size, await charts.list()]).toEqual([0, []]);
    });

    test("a change the vault refuses is reverted alone: an edit queued behind it stays in the list", async () => {
      const { session, door, charts, id, back, inVault } = await start();
      door.failNext(2);
      await charts.update(id, { fields: { place: "refused" } });
      await charts.update(id, { fields: { note: "later" } });
      let n = 0;
      door.hooks.intercept = (m) => (m === "PATCH" ? Response.json({ error_type: "invalid" }, { status: n++ ? 503 : 422 }) : undefined);
      await session.flush();
      expect(await charts.get(id)).toMatchObject({ pending: true, fields: { place: "Lisbon", note: "later" } });
      back();
      await session.flush();
      expect(inVault().metadata).toEqual({ place: "Lisbon", time: "09:00", note: "later" });
    });
  });

  test("a field the vault holds as null counts as deleted: deleting it again asks nobody", () => {
    const rec = (fields: Record<string, unknown>) => ({ id: "x", path: "x", body: "", fields, tags: [], updatedAt: "" }) as any;
    expect(splitConflict(rec({ place: "Lisbon" }), rec({ place: null, n: 2 }), { fields: { place: null } }).names).toEqual([]);
  });

  test("a grant_ended answer to a token another tab has since replaced doesn't end the new sign-in: it retries", async () => {
    const { session, door, storage } = await signedIn();
    const stored = JSON.parse(storage.local.getItem(GRANT)!);
    // Another tab renews: new tokens in storage, while this tab's request is out with the old one, which then ends.
    const renewed = await (await door.fetch("https://door.test/oauth/token", { method: "POST", body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: stored.refresh, client_id: stored.clientId }) })).json();
    let first = true;
    door.hooks.intercept = (m, u) => {
      if (!first || !u.pathname.endsWith("/api/vault")) return undefined;
      first = false;
      storage.local.setItem(GRANT, JSON.stringify({ ...stored, access: renewed.access_token, refresh: renewed.refresh_token }));
      return Response.json({ error: "grant_ended" }, { status: 401 });
    };
    expect((await session.api("GET", "/api/vault")).status).toBe(200);
    expect(session.ended).toBe(false);
    expect(storage.local.getItem(GRANT)).not.toBeNull();
  });

  test("two people whose door gives tokens that don't name them get a cache each", async () => {
    const door = fakeDoor();
    let n = 0;
    const opaque = () => {
      const real = door.fetch;
      return (async (u: string, init?: RequestInit) => {
        const r = await real(u, init);
        if (!String(u).endsWith("/oauth/token")) return r;
        const body = await r.json();
        const token = `opaque${++n}`;
        door.live.add(token);
        return Response.json({ ...body, access_token: token }, { status: r.status });
      }) as typeof fetch;
    };
    const idb = (n: string) => memoryCache(`opaque:${n}`);
    const a = await signedIn({ fetch: opaque(), idb }, door);
    door.hooks.intercept = (m) => (m === "POST" ? Response.json({}, { status: 503 }) : undefined);
    expect((await a.session.records(T).create({ fields: { owner: "a" } })).pending).toBe(true); // only in A's cache
    await a.session.signOut({ keepCache: true });
    door.hooks.intercept = null;
    // Someone else signs in on the same browser (the same registration).
    const url = new URL(await a.c.signIn({ door: "https://door.test" }));
    door.codes.set("code-person-b", "ok");
    const b = (await a.c.resume(`https://app.test/connected?code=code-person-b&state=${url.searchParams.get("state")}`))!;
    expect(await b.records(T).list()).toEqual([]);
    await b.flush();
    expect([...door.records.values()].some((x) => x.metadata.owner === "a")).toBe(false); // nor sent as B
  });

  test("after another tab's sign-out deletes the cache, this tab opens it again (empty) and keeps working", async () => {
    // An IndexedDB connection closes on versionchange (storage.ts); stand in for that with a closable memory cache.
    let opened = 0;
    let current: { closed: boolean } | null = null;
    const idb = async (n: string) => {
      const db = await memoryCache(`closed-elsewhere:${n}:${++opened}`);
      const conn = { closed: false };
      current = conn;
      const live = <F extends (...a: any[]) => Promise<any>>(f: F) => ((...a: any[]) => (conn.closed ? Promise.reject(new Error("InvalidStateError")) : f(...a))) as F;
      return {
        get closed() {
          return conn.closed;
        },
        get: live(db.get),
        put: live(db.put),
        del: live(db.del),
        all: live(db.all),
        destroy: db.destroy,
      };
    };
    const { session } = await signedIn({ idb });
    const charts = session.records(T);
    await charts.create({ fields: { n: 1 } });
    current!.closed = true; // the other tab deleted the database; this tab's connection closed
    expect(await charts.list()).toEqual([]);
    const again = await charts.create({ fields: { n: 2 } });
    expect((await charts.list()).map((r) => r.id)).toEqual([again.id]);
    expect(opened).toBe(2);
  });

  test("after a sign-out, here or in another tab, nothing opens the deleted cache again (no records back on disk)", async () => {
    for (const where of ["here", "another tab", "another tab, on a cache that doesn't say why it closed"] as const) {
      let opened = 0;
      let conn = { closed: false, deleted: false };
      const idb = async (n: string) => {
        opened++;
        const db = await memoryCache(`signed-out-${where}:${n}:${opened}`);
        conn = { closed: false, deleted: false };
        const c = conn;
        return {
          ...db,
          get closed() {
            return c.closed;
          },
          get deleted() {
            return where.endsWith("closed") ? undefined : c.deleted;
          },
        };
      };
      const { session, storage } = await signedIn({ idb });
      const charts = session.records(T);
      await charts.create({ fields: { n: 1 } });
      if (where === "here") await session.signOut();
      else storage.local.removeItem(GRANT), (conn.closed = conn.deleted = true); // their sign-out: tokens gone, database deleted
      expect(await charts.list()).toEqual([]);
      await expect(charts.create({ fields: { n: 2 } })).rejects.toMatchObject({ code: "ended" });
      expect(opened).toBe(1);
    }
  });

  test("an ended session whose cache another tab upgraded (not deleted) still reads it; a failed sign-out delete can be retried", async () => {
    let conn = { closed: false };
    let failDestroy = 1;
    let destroyed = 0;
    const idb = async (n: string) => {
      const db = await memoryCache(`upgraded:${n}`);
      const c = (conn = { closed: false });
      return {
        ...db,
        get closed() {
          return c.closed;
        },
        deleted: false,
        destroy: async () => {
          if (failDestroy-- > 0) throw new Error("QuotaExceededError");
          destroyed++;
          await db.destroy();
        },
      };
    };
    const { session, door } = await signedIn({ idb });
    const charts = session.records(T);
    await charts.create({ fields: { n: 1 } });
    door.endGrant();
    await charts.sync().catch(() => {});
    expect(session.ended).toBe(true);
    conn.closed = true; // a newer build in another tab opened a newer version: closed, not deleted
    expect(await charts.list()).toHaveLength(1);
    await expect(session.signOut()).rejects.toThrow("QuotaExceededError");
    await session.signOut();
    expect(destroyed).toBe(1);
    expect(await charts.list()).toEqual([]);
  });
});
