/**
 * The box's notification outbox (T-668 Phase 2.3, push-outbox.ts) on a real SQLite store:
 *
 *   - Gate G7: the outbox row is written inside the record's transaction, so a write that rolls back leaves no row
 *     (and no table, when it was the first);
 *   - the table is made on first use, never by initSchema (SCHEMA_VERSION stays 35, a fresh vault's schema unchanged);
 *   - an import never enqueues;
 *   - the drain's retry schedule (1m, 5m, 30m, 2h, then dropped) and its 24-hour cut-off.
 *
 * The drain's hand-over goes to a stand-in hub on a real local port; the real hub is in the end-to-end test
 * (packages/cli/src/push-e2e.test.ts).
 */
import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStore, type BuiltinWriteStanding } from "../core/src/store.ts";
import { SCHEMA_VERSION } from "../core/src/schema.ts";
import { exportVaultToDir, importPortableVault } from "../core/src/portable-md.ts";
import { NOTIFICATION_TYPE as NT } from "../core/src/notifications.ts";
import { clearOutbox, drainVault, enqueueNotification, RETRY_DELAYS_MS, STALE_MS } from "./push-outbox.ts";

const ALICE: BuiltinWriteStanding = {
  admin: false, scoped: false, member: false, shell: false, requireShellClaim: false, actor: "user:alice", via: "key:reminders", person: "alice",
};

function boxStore(): SqliteStore {
  const db = new Database(":memory:");
  return new SqliteStore(db, { onNotification: (e) => enqueueNotification(db, e) });
}

const notify = (store: SqliteStore, title = "Water the plants", extra: Record<string, unknown> = {}) =>
  store.createNote("The ferns on the porch.", {
    types: [NT], metadata: { title, ...extra }, actor: ALICE.actor, via: ALICE.via, skillAuthority: "caller-may-not", standing: ALICE,
  });

const hasTable = (db: Database) => !!db.query("SELECT 1 FROM sqlite_master WHERE name = 'notification_outbox'").get();
const rows = (db: Database) => db.query("SELECT kind, note_id, for_id, attempts, due_ms, next_ms FROM notification_outbox ORDER BY seq").all() as any[];
const schema = (db: Database) => db.query("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name").all();

describe("the table: made on first use only", () => {
  test("SCHEMA_VERSION stays 35; a fresh vault's schema has no outbox and matches one with no outbox wired", () => {
    expect(SCHEMA_VERSION).toBe(35);
    const plain = new SqliteStore(new Database(":memory:"));
    const box = boxStore();
    expect(hasTable(box.db)).toBe(false);
    expect(schema(box.db)).toEqual(schema(plain.db));
  });

  test("the first notification makes it, inside its write", async () => {
    const store = boxStore();
    const n = await notify(store);
    expect(rows(store.db)).toMatchObject([{ kind: "notice", note_id: n.id, for_id: "alice", attempts: 0 }]);
  });
});

describe("Gate G7: the row commits with the record or not at all", () => {
  test("a write that fails after the row is written leaves no record, no row and (the first time) no table", async () => {
    const db = new Database(":memory:");
    let failAfter = true;
    const store = new SqliteStore(db, {
      onNotification: (e) => {
        enqueueNotification(db, e);
        if (failAfter) throw new Error("the write fails after the outbox row");
      },
    });
    await expect(notify(store)).rejects.toThrow("the write fails after the outbox row");
    expect(hasTable(db)).toBe(false);
    expect(db.query("SELECT COUNT(*) AS n FROM notes").get()).toEqual({ n: 0 });

    // The table, once committed, stays; a second failed write still leaves no row.
    failAfter = false;
    await notify(store, "first");
    expect(rows(db)).toHaveLength(1);
    failAfter = true;
    await expect(notify(store, "second")).rejects.toThrow();
    expect(rows(db)).toHaveLength(1);
    expect(db.query("SELECT COUNT(*) AS n FROM notes").get()).toEqual({ n: 1 });
  });

  test("marking read enqueues a read row in the same way", async () => {
    const store = boxStore();
    const n = await notify(store);
    await store.updateNote(n.id, { metadata: { ...n.metadata, read_at: new Date().toISOString() }, skillAuthority: "caller-may-not", standing: ALICE });
    expect(rows(store.db).map((r) => r.kind)).toEqual(["notice", "read"]);
  });

  test("a notice for later is due at its deliver_at", async () => {
    const store = boxStore();
    const at = new Date(Date.now() + 3_600_000).toISOString();
    await notify(store, "later", { deliver_at: at });
    expect(rows(store.db)[0].due_ms).toBe(Date.parse(at));
  });
});

describe("restore and import never send old notifications", () => {
  let dir = "";
  afterEach(() => dir && rmSync(dir, { recursive: true, force: true }));

  test("an import of a vault holding notifications enqueues nothing; clearOutbox empties a queue", async () => {
    const src = boxStore();
    await notify(src);
    expect(rows(src.db)).toHaveLength(1);
    dir = mkdtempSync(join(tmpdir(), "outbox-import-"));
    await exportVaultToDir(src, { outDir: dir, vaultName: "src", exportedAt: "2026-12-01T00:00:00.000Z" });
    const dest = boxStore();
    await importPortableVault(dest, { inDir: dir, blowAway: true });
    expect((await dest.queryNotes({ types: [NT] } as any)).length).toBe(1);
    expect(hasTable(dest.db) ? rows(dest.db) : []).toEqual([]);
    expect(clearOutbox(src.db)).toBe(1);
    expect(rows(src.db)).toEqual([]);
    expect(clearOutbox(new Database(":memory:"))).toBe(0);
  });
});

describe("the drain", () => {
  let hub: ReturnType<typeof Bun.serve> | null = null;
  let home = "";
  afterEach(() => {
    hub?.stop(true);
    hub = null;
    if (home) rmSync(home, { recursive: true, force: true });
  });

  function standIn(answer: () => Response) {
    const got: any[] = [];
    hub = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        got.push({ auth: req.headers.get("authorization"), body: await req.json() });
        return answer();
      },
    });
    home = mkdtempSync(join(tmpdir(), "outbox-drain-"));
    return { got, deps: { deliverUrl: `http://127.0.0.1:${hub.port}/internal/push/deliver`, keyPath: join(home, "push-loopback.key") } };
  }

  test("hands the event over with the vault's credential and deletes the row once the hub has it", async () => {
    const store = boxStore();
    const n = await notify(store);
    const { got, deps } = standIn(() => Response.json({ sent: 1, retry: false }));
    const r = await drainVault(store, "garden", deps);
    expect(r).toEqual({ delivered: 1, dropped: 0, retrying: 0 });
    expect(rows(store.db)).toEqual([]);
    expect(got[0].auth).toMatch(/^Bearer [A-Za-z0-9_-]{43}$/);
    expect(got[0].body).toMatchObject({ vault: "garden", kind: "notice", id: n.id, for: "alice", source: "key:reminders", title: "Water the plants", body: "The ferns on the porch.", priority: "normal" });
  });

  test("a read carries the notice's source and group, so the hub threads it with its notice", async () => {
    const store = boxStore();
    const n = await notify(store, "grouped", { group: "watering" });
    await store.updateNote(n.id, { metadata: { ...n.metadata, read_at: new Date().toISOString() }, skillAuthority: "caller-may-not", standing: ALICE });
    const { got, deps } = standIn(() => Response.json({ sent: 1, retry: false }));
    await drainVault(store, "garden", deps);
    expect(got.map((g) => g.body.kind)).toEqual(["notice", "read"]);
    const [notice, read] = got.map((g) => g.body);
    expect(read).toMatchObject({ kind: "read", id: n.id, for: "alice", source: notice.source, group: notice.group });
    expect(read.source).toBe("key:reminders");
    expect(read.group).toBe("watering");
  });

  test("retries at 1m, 5m, 30m, 2h and drops the row at the fifth failure", async () => {
    const store = boxStore();
    await notify(store);
    const { got, deps } = standIn(() => new Response("down", { status: 503 }));
    const due = rows(store.db)[0].due_ms as number;
    let now = due;
    for (const [i, delay] of RETRY_DELAYS_MS.entries()) {
      const r = await drainVault(store, "garden", { ...deps, now: () => now });
      expect(r.retrying).toBe(1);
      expect(rows(store.db)[0]).toMatchObject({ attempts: i + 1, next_ms: now + delay });
      // not due yet: nothing goes
      expect((await drainVault(store, "garden", { ...deps, now: () => now + delay - 1 })).retrying).toBe(0);
      now += delay;
    }
    await drainVault(store, "garden", { ...deps, now: () => now });
    expect(rows(store.db)).toEqual([]);
    expect(got).toHaveLength(5);
  });

  test("a hub that says retry keeps the row; a row 24 hours past due is dropped unsent; a gone record is dropped", async () => {
    const store = boxStore();
    const n = await notify(store);
    const { got, deps } = standIn(() => Response.json({ sent: 0, unreachable: 1, retry: true }));
    const due = rows(store.db)[0].due_ms as number;
    await drainVault(store, "garden", { ...deps, now: () => due });
    expect(rows(store.db)[0].attempts).toBe(1);
    const r = await drainVault(store, "garden", { ...deps, now: () => due + STALE_MS + 1 });
    expect(r.dropped).toBe(1);
    expect(got).toHaveLength(1);

    // A record deleted before its push went: the row goes, nothing is handed over.
    const other = await notify(store, "another");
    await store.deleteNote(other.id, { skillAuthority: "caller-may" });
    const before = got.length;
    const gone = await drainVault(store, "garden", deps);
    expect(gone.dropped).toBe(1);
    expect(got.length).toBe(before);
    expect(rows(store.db)).toEqual([]);
  });
});
