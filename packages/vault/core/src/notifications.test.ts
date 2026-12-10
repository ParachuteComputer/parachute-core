/**
 * `parachute/notification` (T-668 Phase 1.4): the built-in type a person's Parachute shows them and pushes to their
 * devices. These run the real store on a real SQLite database: the registry entry, the engine-written `for` and
 * placement, the sealed record, expiry, the embedding skip, the outbox seam and the per-person limits.
 */
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { SqliteStore, type BuiltinWriteStanding } from "./store.js";
import { BUILTIN_TYPES, builtinOf, isBuiltinType, scopeableBuiltinProblem, validateBuiltinRecord } from "./builtin-types.js";
import { getNotesPendingEmbedding, countNotesPendingEmbedding } from "./embedding/vectors.js";
import { sweepDeletedHistory, DEFAULT_HISTORY_POLICY } from "./history.js";
import { NOTIFICATION_LIMITS, NOTIFICATION_TYPE, isNoEmbedNote, refuseNotificationSideChanges, safeSegment, type NotificationEvent } from "./notifications.js";
import { exportVaultToDir, importPortableVault } from "./portable-md.js";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const NT = NOTIFICATION_TYPE;
const DAY = 86_400_000;

const as = (person: string | undefined, extra: Partial<BuiltinWriteStanding> = {}): BuiltinWriteStanding => ({
  admin: false,
  scoped: false,
  member: false,
  shell: false,
  requireShellClaim: false,
  actor: person ? `user:${person}` : "operator",
  via: "key:reminders",
  ...(person ? { person } : {}),
  ...extra,
});

const ALICE = as("alice");
const BOB = as("bob", { member: true });
const OWNER = as("owner", { admin: true, via: "key:owner-app" });
const OPERATOR = as(undefined, { admin: true, via: "operator" });
const ALICE_SCRIPT = as("alice", { scoped: true, via: "key:alice-script" });

function fresh(): SqliteStore {
  return new SqliteStore(new Database(":memory:"));
}

function notify(
  store: SqliteStore,
  standing: BuiltinWriteStanding,
  metadata: Record<string, unknown> = { title: "Water the plants" },
  extra: { content?: string; path?: string; tags?: string[]; id?: string; created_at?: string; types?: string[] } = {},
) {
  return store.createNote(extra.content ?? "The ferns on the porch.", {
    types: extra.types ?? [NT],
    ...(extra.tags ? { tags: extra.tags } : {}),
    ...(extra.path !== undefined ? { path: extra.path } : {}),
    ...(extra.id ? { id: extra.id } : {}),
    ...(extra.created_at ? { created_at: extra.created_at } : {}),
    metadata,
    actor: standing.actor,
    via: standing.via,
    skillAuthority: standing.admin ? "caller-may" : "caller-may-not",
    standing,
  });
}

async function refused(p: Promise<unknown>): Promise<{ status: number; code: string; field?: string; message: string }> {
  try {
    await p;
  } catch (e: any) {
    return { status: e.status, code: e.code, field: e.field, message: e.message };
  }
  throw new Error("expected a refusal");
}

describe("(a) registry entry", () => {
  test("parachute/notification is a built-in: open class, builder audience, sealed read_at, expires, no embedding, closed top level", () => {
    expect(isBuiltinType(NT)).toBe(true);
    const def = builtinOf(NT)!;
    expect(def.description).toBe(
      "Something to tell one person: shown in their Parachute and sent to their devices. Others in a shared vault can read it. Write it in the person's own vault unless it is about a shared one.",
    );
    expect(def.legacy).toEqual([]);
    expect(def.blob).toBeNull();
    expect(def.audience).toBe("builder");
    expect(def.cls).toBe("open");
    expect(def.sealed).toEqual(["read_at"]);
    expect(def.expires).toBe(true);
    expect(def.embed).toBe(false);
    expect(def.openTopLevel).toBe(false);
    expect(Object.keys(def.fields).sort()).toEqual(["deliver_at", "expires_at", "for", "group", "priority", "read_at", "target", "title"]);
    expect(def.fields.title).toMatchObject({ type: "string", required: true });
    expect(def.fields.target.type).toBe("reference");
    expect(def.fields.priority).toMatchObject({ type: "string", enum: ["low", "normal", "high"], default: "normal" });
    expect(BUILTIN_TYPES[NT]).toBe(def);
    // open: a scoped key may be held to it
    expect(scopeableBuiltinProblem(NT)).toBeNull();
    expect(validateBuiltinRecord(def, { title: "x", colour: "red" }).violations.map((v) => v.path)).toEqual(["colour"]);
  });

  test("a vault opened at schema 34 gets the type's row with no migration, and lists it with builtin: true", async () => {
    const db = new Database(":memory:");
    const store = new SqliteStore(db);
    const version = (db.prepare("SELECT MAX(version) AS v FROM schema_version").get() as { v: number }).v;
    expect(version).toBe(34);
    // An existing schema-34 vault that predates the type: drop the row, reopen, and it is back.
    db.prepare("DELETE FROM types WHERE name = ?").run(NT);
    new SqliteStore(db);
    expect(db.prepare("SELECT origin, hidden FROM types WHERE name = ?").get(NT)).toEqual({ origin: "builtin", hidden: 1 });
    expect((db.prepare("SELECT MAX(version) AS v FROM schema_version").get() as { v: number }).v).toBe(34);
    const listed = await store.listTypes({ builtin: true });
    expect(listed.map((t: any) => t.name ?? t.tag)).toContain(NT);
  });

  test("field limits: title, group, priority, deliver_at, expires_at and undeclared fields are refused on create", async () => {
    const store = fresh();
    const now = Date.now();
    const cases: [Record<string, unknown>, string][] = [
      [{}, "title"],
      [{ title: "x".repeat(81) }, "title"],
      [{ title: "ok", group: "g".repeat(65) }, "group"],
      [{ title: "ok", priority: "urgent" }, "priority"],
      [{ title: "ok", deliver_at: "not a date" }, "deliver_at"],
      [{ title: "ok", deliver_at: new Date(now + 367 * DAY).toISOString() }, "deliver_at"],
      [{ title: "ok", expires_at: new Date(now + 91 * DAY).toISOString() }, "expires_at"],
      [{ title: "ok", expires_at: new Date(now - DAY).toISOString() }, "expires_at"],
      [{ title: "ok", deliver_at: new Date(now + 10 * DAY).toISOString(), expires_at: new Date(now + 5 * DAY).toISOString() }, "expires_at"],
      [{ title: "ok", colour: "red" }, "colour"],
    ];
    for (const [meta, field] of cases) {
      const r = await refused(notify(store, ALICE, meta));
      expect(r.status).toBe(422);
      expect(r.field).toBe(field);
    }
    // At the limits, it is made.
    const ok = await notify(store, ALICE, {
      title: "x".repeat(80),
      group: "g".repeat(64),
      deliver_at: new Date(now + 365 * DAY).toISOString(),
      expires_at: new Date(now + 365 * DAY + 89 * DAY).toISOString(),
    });
    expect(ok.metadata?.title).toBe("x".repeat(80));
  });

  test("defaults: priority normal, expires_at 30 days after delivery", async () => {
    const store = fresh();
    const n = await notify(store, ALICE, { title: "Hello" });
    expect(n.metadata?.priority).toBe("normal");
    const expires = Date.parse(n.metadata!.expires_at as string);
    expect(Math.abs(expires - (Date.parse(n.createdAt) + 30 * DAY))).toBeLessThan(2000);
    const at = new Date(Date.now() + 2 * DAY).toISOString();
    const later = await notify(store, ALICE, { title: "Later", deliver_at: at });
    expect(Date.parse(later.metadata!.expires_at as string)).toBe(Date.parse(at) + 30 * DAY);
  });

  test("PUT on the type: no fields may be added to a closed built-in", async () => {
    const store = fresh();
    await expect(store.upsertTagRecord(NT, { fields: { colour: { type: "string" } } })).rejects.toMatchObject({ code: "BUILTIN_TYPE_LOCKED" });
  });
});

describe("(b) standing person, engine-written for, placement", () => {
  test("no person: operator, server-wide token, service token cannot create a notification", async () => {
    const store = fresh();
    for (const st of [OPERATOR, as(undefined), as(undefined, { scoped: true })]) {
      const r = await refused(notify(store, st));
      expect(r.status).toBe(403);
      expect(r.code).toBe("notification_person_required");
    }
    // nor by naming the type as a tag
    const r = await refused(notify(store, OPERATOR, { title: "x" }, { types: [], tags: [NT] }));
    expect(r.code).toBe("notification_person_required");
  });

  test("caller-supplied for, id or created_at are refused, even for a caller's own id", async () => {
    const store = fresh();
    expect((await refused(notify(store, ALICE, { title: "x", for: "alice" }))).field).toBe("for");
    expect((await refused(notify(store, ALICE, { title: "x", for: "bob" }))).field).toBe("for");
    expect((await refused(notify(store, ALICE, { title: "x" }, { id: "my-id" }))).field).toBe("id");
    expect((await refused(notify(store, ALICE, { title: "x" }, { created_at: "2026-01-01T00:00:00Z" }))).field).toBe("created_at");
  });

  test("the engine writes for and places the record under Notifications/<for>/<source>/<name>", async () => {
    const store = fresh();
    const named = await notify(store, ALICE, { title: "x" }, { path: "anything/here/plants" });
    expect(named.metadata?.for).toBe("alice");
    expect(named.path).toBe("Notifications/alice/key:reminders/plants");
    const unnamed = await notify(store, ALICE, { title: "y" });
    expect(unnamed.path).toMatch(/^Notifications\/alice\/key:reminders\/\d{8}T\d{6}-[0-9a-z]+$/);
    // traversal in any segment cannot escape
    const sneaky = await notify(store, as("../../etc", { via: "../x/.." }), { title: "z" }, { path: "../../passwd" });
    expect(sneaky.path!.startsWith("Notifications/")).toBe(true);
    expect(sneaky.path!.split("/")).toHaveLength(4);
    expect(sneaky.path!.split("/").some((s) => s === ".." || s === "." || s === "")).toBe(false);
  });

  test("if_exists: update and replace are refused; ignore matches only the same person's notification", async () => {
    const store = fresh();
    const { notificationCreatePlan } = await import("./notifications.js");
    const first = await notify(store, ALICE, { title: "x" }, { path: "plants" });
    const item = { types: [NT], path: "plants", metadata: { title: "x" } };
    for (const mode of ["update", "replace"] as const) {
      expect(() => notificationCreatePlan(item, mode, ALICE)).toThrow(expect.objectContaining({ code: "notification_if_exists" }));
    }
    const plan = notificationCreatePlan(item, "ignore", ALICE)!;
    expect(plan.path).toBe(first.path!);
    expect(plan.matches(first)).toBe(true);
    // Bob's plan lands at Bob's path, never at Alice's record
    const bobPlan = notificationCreatePlan(item, "ignore", BOB)!;
    expect(bobPlan.path).toBe("Notifications/bob/key:reminders/plants");
    expect(bobPlan.matches(first)).toBe(false);
    // not a notification: no plan
    expect(notificationCreatePlan({ path: "x", tags: ["task"] }, "ignore", ALICE)).toBeNull();
    // links ride only on target
    expect(() => notificationCreatePlan({ ...item, links: [{ target: "x", relationship: "about" }] }, "error", ALICE)).toThrow(
      expect.objectContaining({ field: "links" }),
    );
  });
});

describe("(c) sealed after create", () => {
  test("the type cannot be added to an existing record, nor removed from a notification", async () => {
    const store = fresh();
    const plain = await store.createNote("plain", { path: "plain", skillAuthority: "caller-may", standing: OWNER });
    expect((await refused(store.typeNote(plain.id, [NT], { skillAuthority: "caller-may", standing: OWNER }))).code).toBe("notification_sealed");
    expect((await refused(store.tagNote(plain.id, [NT], { skillAuthority: "caller-may", standing: OWNER }))).code).toBe("notification_sealed");
    const n = await notify(store, ALICE);
    expect((await refused(store.untypeNote(n.id, [NT], { skillAuthority: "caller-may", standing: OWNER }))).code).toBe("notification_sealed");
  });

  test("only read_at may change: body, path, tags, types, links and fields are fixed", async () => {
    const store = fresh();
    const n = await notify(store, ALICE, { title: "Water the plants" }, { tags: ["garden"] });
    expect(n.tags).toContain("garden");
    const up = (u: Record<string, unknown>) =>
      refused(store.updateNote(n.id, { ...u, skillAuthority: "caller-may", standing: { ...OWNER, person: "alice" } } as any));
    for (const u of [
      { content: "changed" },
      { append: "more" },
      { prepend: "more" },
      { path: "Elsewhere/x" },
      { metadata: { ...n.metadata, title: "renamed" } },
      { metadata: { ...n.metadata, for: "bob" } },
      { metadata: { ...n.metadata, expires_at: new Date(Date.now() + DAY).toISOString() } },
      { created_at: "2020-01-01T00:00:00Z" },
    ]) {
      expect((await up(u)).code).toBe("notification_sealed");
    }
    expect((await refused(store.tagNote(n.id, ["later"], { skillAuthority: "caller-may", standing: OWNER }))).code).toBe("notification_sealed");
    expect((await refused(store.untagNote(n.id, ["garden"], { skillAuthority: "caller-may", standing: OWNER }))).code).toBe("notification_sealed");
    expect((await refused(store.typeNote(n.id, ["task"], { skillAuthority: "caller-may", standing: OWNER }))).code).toBe("notification_sealed");
    const other = await store.createNote("other", { path: "other", skillAuthority: "caller-may" });
    expect((await refused(store.createLink(n.id, other.id, "about"))).code).toBe("notification_sealed");
  });

  test("read_at: the person it is for sets it; nobody else does", async () => {
    const store = fresh();
    const n = await notify(store, ALICE);
    const read = (st: BuiltinWriteStanding) =>
      store.updateNote(n.id, {
        metadata: { ...n.metadata, read_at: new Date().toISOString() },
        skillAuthority: st.admin ? "caller-may" : "caller-may-not",
        standing: st,
      });
    for (const st of [BOB, OWNER, OPERATOR, ALICE_SCRIPT]) {
      const r = await refused(read(st));
      expect(r.status).toBe(403);
      expect(r.code).toBe("notification_read_forbidden");
    }
    const done = await read(ALICE);
    expect(typeof done.metadata?.read_at).toBe("string");
    expect(done.content).toBe(n.content);
  });

  test("delete: the person, the vault owner, or the key that created it", async () => {
    const store = fresh();
    const del = (id: string, st: BuiltinWriteStanding) =>
      store.deleteNote(id, { actor: st.actor, via: st.via, skillAuthority: st.admin ? "caller-may" : "caller-may-not", standing: st });

    const a = await notify(store, ALICE);
    expect((await refused(del(a.id, BOB))).code).toBe("notification_delete_forbidden");
    await del(a.id, ALICE);
    expect(await store.getNote(a.id)).toBeNull();

    const b = await notify(store, ALICE);
    await del(b.id, OWNER);
    expect(await store.getNote(b.id)).toBeNull();

    // a scoped script key deletes only what it created
    const mine = await notify(store, ALICE_SCRIPT);
    const theirs = await notify(store, ALICE);
    expect((await refused(del(theirs.id, ALICE_SCRIPT))).code).toBe("notification_delete_forbidden");
    await del(mine.id, ALICE_SCRIPT);
    expect(await store.getNote(mine.id)).toBeNull();

    // a member who wrote one for themselves deletes their own
    const bobs = await notify(store, BOB);
    await del(bobs.id, BOB);
    expect(await store.getNote(bobs.id)).toBeNull();
  });
});

describe("(d) expiry and embedding", () => {
  test("upkeep deletes notifications past expires_at; the pruner drops their history 30 days after", async () => {
    const db = new Database(":memory:");
    const store = new SqliteStore(db);
    const gone = await notify(store, ALICE, { title: "old", expires_at: new Date(Date.now() + 60_000).toISOString() });
    const kept = await notify(store, ALICE, { title: "new" });
    const plain = await store.createNote("keep me", { path: "Notifications/alice/key:reminders/mine", metadata: { for: "alice", expires_at: "2020-01-01T00:00:00Z" }, skillAuthority: "caller-may" });
    const purged = store.purgeExpiredNotifications(new Date(Date.now() + 120_000));
    expect(purged).toBe(1);
    expect(await store.getNote(gone.id)).toBeNull();
    expect(await store.getNote(kept.id)).not.toBeNull();
    expect(await store.getNote(plain.id)).not.toBeNull();
    // the tombstone stays (history) until 30 days after deletion, even under a keep-forever policy
    const versions = () => (db.prepare("SELECT COUNT(*) AS n FROM note_versions WHERE note_id = ?").get(gone.id) as { n: number }).n;
    expect(versions()).toBeGreaterThan(0);
    expect(DEFAULT_HISTORY_POLICY.deleted_retention_days).toBeNull();
    store.purgeExpiredNotifications(new Date(Date.now() + 29 * DAY));
    expect(versions()).toBeGreaterThan(0);
    // an ordinary deleted record keeps its history under that policy, even at a notification's place
    await store.deleteNote(plain.id, { skillAuthority: "caller-may" });
    store.purgeExpiredNotifications(new Date(Date.now() + 31 * DAY));
    expect(versions()).toBe(0);
    expect((db.prepare("SELECT COUNT(*) AS n FROM note_versions WHERE note_id = ?").get(plain.id) as { n: number }).n).toBeGreaterThan(0);

    // a vault that keeps deleted history 90 days: its own sweep takes a notification's at 30
    const kept90 = new SqliteStore(new Database(":memory:"), { history: { deleted_retention_days: 90 } });
    const n90 = await notify(kept90, ALICE);
    const other = await kept90.createNote("other", { path: "other", skillAuthority: "caller-may" });
    await kept90.deleteNote(n90.id, { skillAuthority: "caller-may", standing: OWNER });
    await kept90.deleteNote(other.id, { skillAuthority: "caller-may" });
    const left = (id: string) => (kept90.db.prepare("SELECT COUNT(*) AS n FROM note_versions WHERE note_id = ?").get(id) as { n: number }).n;
    sweepDeletedHistory(kept90.db, { ...DEFAULT_HISTORY_POLICY, deleted_retention_days: 90 }, new Date(Date.now() + 31 * DAY));
    expect(left(n90.id)).toBe(0);
    expect(left(other.id)).toBeGreaterThan(0);
  });

  test("notifications are never pending embedding, and the write hook skips them", async () => {
    const store = fresh();
    const n = await notify(store, ALICE, { title: "x" }, { content: "plenty of words to embed here" });
    const note = await store.createNote("an ordinary note", { path: "ordinary", skillAuthority: "caller-may" });
    const pending = getNotesPendingEmbedding(store.db, "m").map((r) => r.id);
    expect(pending).toContain(note.id);
    expect(pending).not.toContain(n.id);
    expect(countNotesPendingEmbedding(store.db, "m")).toEqual({ total: 1, pending: 1 });
    expect(isNoEmbedNote(n)).toBe(true);
    expect(isNoEmbedNote(note)).toBe(false);
  });
});

describe("(e) outbox seam", () => {
  test("notice on create, read on the read_at transition, inside the write transaction", async () => {
    const store = fresh();
    const events: NotificationEvent[] = [];
    let inTxn: boolean[] = [];
    store.onNotification = (e) => {
      inTxn.push(store.db.inTransaction);
      events.push(e);
    };
    const n = await notify(store, ALICE, { title: "Plants", group: "garden", priority: "low" }, { content: "x".repeat(300), path: "plants" });
    expect(events).toHaveLength(1);
    expect(events[0]).toEqual({
      kind: "notice",
      id: n.id,
      path: "Notifications/alice/key:reminders/plants",
      for: "alice",
      source: "key:reminders",
      title: "Plants",
      bodyPreview: "x".repeat(NOTIFICATION_LIMITS.bodyPreview),
      target: null,
      priority: "low",
      group: "garden",
      deliverAt: n.createdAt,
      createdAt: n.createdAt,
    });
    const readAt = new Date().toISOString();
    await store.updateNote(n.id, { metadata: { ...n.metadata, read_at: readAt }, skillAuthority: "caller-may-not", standing: ALICE });
    expect(events[1]).toEqual({ kind: "read", id: n.id, for: "alice", group: "garden", readAt });
    // setting it again is not a transition
    await store.updateNote(n.id, { metadata: { ...n.metadata, read_at: readAt }, skillAuthority: "caller-may-not", standing: ALICE });
    expect(events).toHaveLength(2);
    expect(inTxn).toEqual([true, true]);
  });

  test("a throwing callback rolls the write back", async () => {
    const store = fresh();
    store.onNotification = () => {
      throw new Error("outbox down");
    };
    await expect(notify(store, ALICE, { title: "x" }, { path: "p" })).rejects.toThrow("outbox down");
    expect(await store.getNoteByPath("Notifications/alice/key:reminders/p")).toBeNull();
    store.onNotification = undefined;
    const n = await notify(store, ALICE);
    store.onNotification = () => {
      throw new Error("outbox down");
    };
    await expect(
      store.updateNote(n.id, { metadata: { ...n.metadata, read_at: new Date().toISOString() }, skillAuthority: "caller-may-not", standing: ALICE }),
    ).rejects.toThrow("outbox down");
    expect((await store.getNote(n.id))!.metadata?.read_at).toBeUndefined();
  });

  test("import, restore and seed writes never emit", async () => {
    const store = fresh();
    const events: NotificationEvent[] = [];
    const n = await notify(store, ALICE, { title: "x" });
    store.onNotification = (e) => events.push(e);
    // below the door (imports, seed packs, CLI)
    await store.createNote("imported", { types: [NT], path: "Notifications/alice/imp/one", metadata: { title: "x", for: "alice" }, skillAuthority: "owner-below-door" });
    // a portable export/import round trip
    const dir = mkdtempSync(join(tmpdir(), "notif-"));
    try {
      await exportVaultToDir(store, { outDir: dir, vaultName: "src", exportedAt: "2026-12-01T00:00:00.000Z" });
      const other = fresh();
      other.onNotification = (e) => events.push(e);
      await importPortableVault(other, { inDir: dir, blowAway: true });
      expect((await other.getNote(n.id))?.types).toContain(NT);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    // a restore of a version
    await store.deleteNote(n.id, { skillAuthority: "caller-may", standing: OWNER });
    const v = (await store.listNoteVersions(n.id))[0];
    await store.restoreNoteVersion(n.id, v.version_ix, { skillAuthority: "caller-may", standing: OWNER });
    expect(events).toEqual([]);
  });
});

describe("row costs (cloud bills rows read)", () => {
  test("a notification's create never scans the whole history table", async () => {
    const store = fresh();
    // history to scan: old versions of many records
    for (let i = 0; i < 30; i++) {
      const n = await store.createNote(`v${i}`, { path: `old/${i}`, skillAuthority: "caller-may" });
      await store.updateNote(n.id, { content: `v${i}b`, skillAuthority: "caller-may" });
      await store.deleteNote(n.id, { skillAuthority: "caller-may" });
    }
    await notify(store, ALICE);
    const db = store.db;
    const seen: string[] = [];
    const prepare = db.prepare.bind(db);
    (db as any).prepare = (sql: string) => {
      // the statements the notification rules add (budget tombstones, history prune)
      if (/note_versions/.test(sql) && /op = 'delete'/.test(sql)) seen.push(sql);
      return prepare(sql);
    };
    try {
      await notify(store, ALICE);
    } finally {
      (db as any).prepare = prepare;
    }
    expect(seen.length).toBe(3);
    for (const sql of seen) {
      const holes = (sql.match(/\?/g) ?? []).map(() => "x");
      const plan = (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...holes) as { detail: string }[]).map((p) => p.detail);
      expect(plan.filter((d) => /^SCAN (v|w|note_versions)\b/.test(d) || /^SCAN .* USING (COVERING )?INDEX idx_note_versions_note\b/.test(d)), sql).toEqual([]);
    }
  });
});

describe("post-merge review fixes", () => {
  test("a caller that sets only standing.via is placed, stamped and counted under that one source", async () => {
    const store = fresh();
    const st = as("alice", { via: "key:only-standing" });
    const n = await store.createNote("x", { types: [NT], metadata: { title: "x" }, skillAuthority: "caller-may-not", standing: st });
    expect(n.path!.startsWith("Notifications/alice/key:only-standing/")).toBe(true);
    expect(n.createdVia).toBe("key:only-standing");
    const insert = store.db.prepare(
      "INSERT INTO notes (id, content, path, metadata, created_at, updated_at, extension, created_by, created_via, updated_at_ms) VALUES (?, '', ?, ?, ?, ?, 'md', 'x', 'key:only-standing', 0)",
    );
    const type = store.db.prepare("INSERT INTO record_types (note_id, type_name) VALUES (?, ?)");
    const now = new Date().toISOString();
    for (let i = 0; i < 199; i++) {
      insert.run(`s${i}`, `Notifications/alice/key:only-standing/s${i}`, JSON.stringify({ title: "t", for: "alice", priority: "normal", expires_at: "2099-01-01T00:00:00.000Z", read_at: now }), now, now);
      type.run(`s${i}`, NT);
    }
    const r = await refused(store.createNote("x", { types: [NT], metadata: { title: "x" }, skillAuthority: "caller-may-not", standing: st }));
    expect(r.code).toBe("notification_budget");
    // padded or empty: the same trimmed source, counted the same
    expect((await refused(store.createNote("x", { types: [NT], metadata: { title: "x" }, via: " key:only-standing ", skillAuthority: "caller-may-not", standing: st }))).code).toBe("notification_budget");
    expect((await refused(store.createNote("x", { types: [NT], metadata: { title: "x" }, via: "", skillAuthority: "caller-may-not", standing: st }))).code).toBe("notification_budget");
  });

  test("a side change of any shape on a notification is refused before the write", () => {
    const n = { types: [NT] };
    for (const change of [{ links: { add: { target: "x", relationship: "r" } } }, { links: { remove: "x" } }, { tags: { add: "x" } }, { tags: { remove: ["x"] } }]) {
      expect(() => refuseNotificationSideChanges(n, change as any)).toThrow(expect.objectContaining({ code: "notification_sealed" }));
    }
    refuseNotificationSideChanges(n, { tags: { add: [] }, links: { add: [] } });
    refuseNotificationSideChanges({ types: ["task"] }, { links: { add: { target: "x" } } });
  });

  test("a refused create prunes no history", async () => {
    const store = fresh();
    const gone = await notify(store, ALICE, { title: "old" }, { path: "old" });
    await store.deleteNote(gone.id, { skillAuthority: "caller-may", standing: OWNER });
    const longAgo = new Date(Date.now() - 31 * DAY + 3_600_000).toISOString();
    store.db.prepare("UPDATE note_versions SET superseded_at = ? WHERE note_id = ?").run(longAgo, gone.id);
    const versions = () => (store.db.prepare("SELECT COUNT(*) AS n FROM note_versions WHERE note_id = ?").get(gone.id) as { n: number }).n;
    expect(versions()).toBeGreaterThan(0);
    expect((await refused(notify(store, ALICE, { title: "x".repeat(81) }))).status).toBe(422);
    // over budget: refused by the limits, after the plan
    const insert = store.db.prepare(
      "INSERT INTO notes (id, content, path, metadata, created_at, updated_at, extension, created_by, created_via, updated_at_ms) VALUES (?, '', ?, ?, ?, ?, 'md', 'x', 'key:reminders', 0)",
    );
    const type = store.db.prepare("INSERT INTO record_types (note_id, type_name) VALUES (?, ?)");
    const now = new Date().toISOString();
    for (let i = 0; i < 200; i++) {
      insert.run(`b${i}`, `Notifications/alice/key:reminders/b${i}`, JSON.stringify({ title: "t", for: "alice", priority: "normal", expires_at: "2099-01-01T00:00:00.000Z", read_at: now }), now, now);
      type.run(`b${i}`, NT);
    }
    expect((await refused(notify(store, ALICE))).code).toBe("notification_budget");
    expect(versions()).toBeGreaterThan(0);
    // an accepted one prunes it
    await notify(store, as("alice", { via: "key:other" }));
    expect(versions()).toBe(0);
  });

  test("a long segment is cut by code point, never mid-surrogate", () => {
    const seg = safeSegment("a".repeat(119) + "😀" + "b");
    expect(Array.from(seg)).toHaveLength(120);
    expect(seg.endsWith("😀")).toBe(true);
    expect(/[\ud800-\udbff](?![\udc00-\udfff])/.test(seg)).toBe(false);
  });
});

describe("(f) per-person and per-source limits", () => {
  function seed(store: SqliteStore, person: string, source: string, count: number, opts: { read?: boolean; ageMs?: number } = {}) {
    // Fill the vault quickly below the door; the shape matches what the engine writes.
    const created = new Date(Date.now() - (opts.ageMs ?? 0)).toISOString();
    const insert = store.db.prepare(
      "INSERT INTO notes (id, content, path, metadata, created_at, updated_at, extension, created_by, created_via, updated_at_ms) VALUES (?, '', ?, ?, ?, ?, 'md', ?, ?, 0)",
    );
    const type = store.db.prepare("INSERT INTO record_types (note_id, type_name) VALUES (?, ?)");
    store.db.transaction(() => {
      for (let i = 0; i < count; i++) {
        const id = `${person}-${source}-${i}-${Math.random().toString(36).slice(2)}`;
        const meta = { title: `n${i}`, for: person, priority: "normal", expires_at: new Date(Date.now() + 20 * DAY).toISOString(), ...(opts.read ? { read_at: created } : {}) };
        insert.run(id, `Notifications/${person}/${source}/${id}`, JSON.stringify(meta), created, created, `user:${person}`, source);
        type.run(id, NT);
      }
    })();
  }

  test("200 a day per (person, source), then 429 notification_budget", async () => {
    const store = fresh();
    seed(store, "alice", "key:reminders", 200, { ageMs: 60_000 });
    const r = await refused(notify(store, ALICE));
    expect(r.status).toBe(429);
    expect(r.code).toBe("notification_budget");
    // another source still may
    await notify(store, as("alice", { via: "key:calendar" }));
    // yesterday's do not count
    const store2 = fresh();
    seed(store2, "alice", "key:reminders", 200, { ageMs: 2 * DAY, read: true });
    await notify(store2, ALICE);
  });

  test("deleting does not refill the daily budget", async () => {
    const store = fresh();
    seed(store, "alice", "key:reminders", 199, { ageMs: 60_000 });
    const n = await notify(store, ALICE);
    await store.deleteNote(n.id, { skillAuthority: "caller-may-not", standing: ALICE, actor: ALICE.actor, via: ALICE.via });
    expect((await refused(notify(store, ALICE))).code).toBe("notification_budget");
  });

  test("400 a day per person across sources", async () => {
    const store = fresh();
    seed(store, "alice", "key:a", 199, { ageMs: 60_000 });
    seed(store, "alice", "key:b", 199, { ageMs: 60_000 });
    seed(store, "alice", "key:c", 2, { ageMs: 60_000 });
    const r = await refused(notify(store, ALICE));
    expect(r.status).toBe(429);
    expect(r.code).toBe("notification_budget");
    await notify(store, BOB);
  });

  test("500 live per person: the oldest read one makes room; never an unread one", async () => {
    const store = fresh();
    seed(store, "alice", "key:old", 10, { read: true, ageMs: 5 * DAY });
    seed(store, "alice", "key:older", 490, { ageMs: 3 * DAY });
    const before = store.db.prepare("SELECT id FROM notes WHERE created_via = 'key:old' ORDER BY created_at, id").all() as { id: string }[];
    const n = await notify(store, ALICE);
    expect(n.metadata?.for).toBe("alice");
    const live = (store.db.prepare("SELECT COUNT(*) AS n FROM record_types WHERE type_name = ?").get(NT) as { n: number }).n;
    expect(live).toBe(500);
    expect(store.db.prepare("SELECT COUNT(*) AS n FROM notes WHERE created_via = 'key:old'").get()).toEqual({ n: 9 });
    expect(store.db.prepare("SELECT COUNT(*) AS n FROM notes WHERE created_via = 'key:older'").get()).toEqual({ n: 490 });
    expect(before).toHaveLength(10);

    const full = fresh();
    seed(full, "alice", "key:older", 500, { ageMs: 3 * DAY });
    const r = await refused(notify(full, ALICE));
    expect(r.status).toBe(429);
    expect(r.code).toBe("notification_inbox_full");
    expect((full.db.prepare("SELECT COUNT(*) AS n FROM record_types WHERE type_name = ?").get(NT) as { n: number }).n).toBe(500);
  });

  test("200 unread per (person, source): refused with notification_inbox_full", async () => {
    const store = fresh();
    seed(store, "alice", "key:reminders", 200, { ageMs: 3 * DAY });
    const r = await refused(notify(store, ALICE));
    expect(r.status).toBe(429);
    expect(r.code).toBe("notification_inbox_full");
    await notify(store, as("alice", { via: "key:calendar" }));
  });
});
