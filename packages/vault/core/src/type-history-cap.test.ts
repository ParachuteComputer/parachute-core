/**
 * A type's history cap (`types.max_versions`): which records it applies to, what pruning and the backfill keep, and
 * that only admin's change can bring one onto records. The doors are pinned in
 * contracts/suites/compat/type-history-limit.test.ts.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BunSqliteStore } from "./store.js";
import { transactionAsync } from "./txn.js";
import { SCHEMA_VERSION } from "./schema.js";
import { exportVaultToDir, importPortableVault } from "./portable-md.js";
import { writeMergeProblem, writeRenameProblem, writeTypeProblem } from "./type-write.js";

let db: Database;
let store: BunSqliteStore;
beforeEach(() => {
  db = new Database(":memory:");
  store = new BunSqliteStore(db);
});
afterEach(() => db.close());

const own = { skillAuthority: "owner" as const };
async function record(types: string[], edits: number): Promise<string> {
  const n = await store.createNote("start", { types, ...own });
  for (let i = 1; i <= edits; i++) await store.updateNote(n.id, { content: `edit ${i}` });
  return n.id;
}
const kept = async (id: string) => (await store.listNoteVersions(id, { limit: 1000 })).map((v) => v.version_ix);
const cap = (name: string, max_versions: number | null, more: object = {}) => store.upsertTagRecord(name, { kind: "type", max_versions, ...more });

describe("which cap a record follows", () => {
  test("the cap beats the vault's 20-version floor, and numbering goes on", async () => {
    await cap("run", 5);
    expect(await kept(await record(["run"], 30))).toEqual([29, 28, 27, 26, 25]);
  });
  test("a cap above the vault's ceiling keeps the vault's ceiling", async () => {
    store = new BunSqliteStore(db, { history: { min_versions: 2, max_versions: 4 } });
    await cap("run", 50);
    expect(await kept(await record(["run"], 8))).toHaveLength(4);
  });
  test("a subtype follows its nearest ancestor's cap; its own wins", async () => {
    await cap("log", 3);
    await cap("log/mid", 6, { parent_names: ["log"] });
    await store.upsertTagRecord("log/leaf", { kind: "type", parent_names: ["log/mid"] });
    expect(await kept(await record(["log/leaf"], 10))).toHaveLength(6);
    await cap("log/leaf", 2);
    expect(await kept(await record(["log/leaf"], 10))).toHaveLength(2);
  });
  test("every type must have a cap, and the largest wins; a built-in or no type is the vault's own setting", async () => {
    await cap("run", 5);
    await cap("sync", 10);
    await store.upsertTagRecord("essay", { kind: "type" });
    expect(await kept(await record(["run", "sync"], 15))).toHaveLength(10);
    expect(await kept(await record(["run", "essay"], 15))).toHaveLength(15);
    expect(await kept(await record([], 15))).toHaveLength(15);
    const guide = await record(["run"], 0);
    db.prepare("INSERT INTO record_types (note_id, type_name) VALUES (?, 'parachute/held')").run(guide);
    for (let i = 0; i < 15; i++) await store.updateNote(guide, { content: `g ${i}`, ...own });
    expect(await kept(guide)).toHaveLength(15);
  });
  test("a delete marker stays, and a deleted record is left to deleted_retention_days", async () => {
    await cap("run", 3);
    const id = await record(["run"], 6);
    await store.deleteNote(id, own);
    const before = await kept(id);
    expect(before[0]).toBe(6);
    await cap("run", 1);
    expect(store.compactHistory({ budgetMs: null, maxNotes: null }).versions_dropped).toBe(0);
    expect(await kept(id)).toEqual(before);
  });
  test("a rename that rewrites a record's body prunes by the cap the type kept", async () => {
    await cap("run", 3);
    const n = await store.createNote("about #run", { types: ["run"], ...own });
    for (let i = 0; i < 5; i++) await store.updateNote(n.id, { content: `about #run ${i}` });
    await store.renameTag("run", "job");
    expect((await store.getTagRecord("job"))!.max_versions).toBe(3);
    expect((await store.listNoteVersions(n.id)).map((v) => [v.version_ix, v.op])).toEqual([[5, "tag-rename"], [4, "update"], [3, "update"]]);
  });
  test("a merge keeps the target's cap", async () => {
    await cap("run", 3);
    await cap("job", 7);
    await store.mergeTags(["run"], "job");
    expect((await store.getTagRecord("job"))!.max_versions).toBe(7);
  });
});

describe("setting a cap", () => {
  test("deletes nothing, counts what is over it (subtypes too), and 'compactHistory' trims in steps", async () => {
    await store.upsertTagRecord("run", { kind: "type" });
    await store.upsertTagRecord("run/sub", { kind: "type", parent_names: ["run"] });
    const ids = [await record(["run"], 12), await record(["run"], 9), await record(["run/sub"], 6), await record(["run"], 2)];
    const set = await cap("run", 5);
    expect((set as any).over_limit).toEqual({ records: 3, versions: 7 + 4 + 1 });
    expect((await Promise.all(ids.map(kept))).map((v) => v.length)).toEqual([12, 9, 6, 2]);
    const steps = [];
    for (let i = 0; i < 3; i++) steps.push(store.compactHistory({ budgetMs: null, maxNotes: 1 }));
    expect(steps.map((r) => [r.versions_dropped, r.remaining_over_limit])).toEqual([[7, 2], [4, 1], [1, 0]]);
    expect((await Promise.all(ids.map(kept))).map((v) => v.length)).toEqual([5, 5, 5, 2]);
  });
  test("the smallest time budget still trims one record", async () => {
    await store.upsertTagRecord("run", { kind: "type" });
    await record(["run"], 6);
    await record(["run"], 6);
    await cap("run", 1);
    const now = performance.now;
    let t = 0;
    performance.now = () => (t += 1000);
    try {
      expect(store.compactHistory({ budgetMs: 1, maxNotes: null })).toMatchObject({ remaining_over_limit: 1, stopped_by: "budget" });
    } finally {
      performance.now = now;
    }
  });
  test("a record that can't be trimmed doesn't hold up the others", async () => {
    await store.upsertTagRecord("run", { kind: "type" });
    const stuck = await record(["run"], 9);
    const other = await record(["run"], 6);
    await cap("run", 1);
    db.exec(`CREATE TRIGGER stuck BEFORE DELETE ON note_versions WHEN OLD.note_id = '${stuck}' BEGIN SELECT RAISE(ABORT, 'stuck'); END`);
    expect(store.compactHistory({ maxNotes: 1, budgetMs: null })).toMatchObject({ remaining_over_limit: 1 });
    expect(await kept(other)).toHaveLength(1);
    expect(await kept(stuck)).toHaveLength(9);
  });
  test("a cap that was rolled back prunes nothing", async () => {
    await store.upsertTagRecord("run", { kind: "type" });
    const id = await record(["run"], 9);
    await expect(transactionAsync(db, async () => {
      await cap("run", 2);
      throw new Error("the import failed");
    })).rejects.toThrow("the import failed");
    await store.updateNote(id, { content: "after" });
    expect(await kept(id)).toHaveLength(10);
  });
  test("trims with compaction off, and not with history off", async () => {
    await store.upsertTagRecord("run", { kind: "type" });
    const id = await record(["run"], 6);
    await cap("run", 2);
    const off = new BunSqliteStore(db, { history: { enabled: false } });
    expect(off.compactHistory()).toMatchObject({ versions_dropped: 0, stopped_by: "disabled" });
    const noCompact = new BunSqliteStore(db, { history: { compact_enabled: false } });
    expect(noCompact.compactHistory()).toMatchObject({ versions_dropped: 4, remaining_over_limit: 0, stopped_by: "disabled" });
    expect(await kept(id)).toEqual([5, 4]);
  });
  test.each([0, -1, 1.5, 10_001, "5"])("refuses %p, and leaves the type as it was", async (bad) => {
    await cap("run", 5);
    await expect(cap("run", bad as number)).rejects.toMatchObject({ error_type: "invalid_request", field: "max_versions" });
    expect((await store.getTagRecord("run"))!.max_versions).toBe(5);
  });
  test("a capped type can't be made a plain tag, which would lose the cap unsaid", async () => {
    await cap("run", 5);
    await expect(store.upsertTagRecord("run", { kind: "tag" })).rejects.toThrow("max_versions");
    expect((db.prepare("SELECT max_versions FROM types WHERE name = 'run'").get() as { max_versions: number }).max_versions).toBe(5);
  });
  test("_default takes none: it is every record's parent, and the vault's own setting covers them", async () => {
    await expect(cap("_default", 5)).rejects.toMatchObject({ error_type: "invalid_request", field: "max_versions" });
  });
  test("taking it off says what a parent's smaller cap will now trim", async () => {
    await cap("log", 2);
    await cap("run", 50, { parent_names: ["log"] });
    await record(["run"], 9);
    expect(await cap("run", null)).toMatchObject({ over_limit: { records: 1, versions: 7 } });
  });
  test("null takes it off; another change leaves it; a built-in takes none", async () => {
    await cap("run", 5);
    expect((await store.upsertTagRecord("run", { description: "Runs" })).max_versions).toBe(5);
    expect((await cap("run", null)).max_versions).toBeUndefined();
    expect(await kept(await record(["run"], 12))).toHaveLength(12);
    await expect(store.upsertTagRecord("parachute/view", { max_versions: 5 })).rejects.toMatchObject({ error_type: "builtin_type_locked" });
  });
});

describe("write access can't bring a cap onto others' records", () => {
  const me = { by: "u1", via: "mcp" };
  test("not by setting or clearing it, nor by a capped parent, merge target or rename", async () => {
    await cap("run", 5);
    await store.upsertTagRecord("essay", { kind: "type" });
    await store.upsertTagRecord("child", { kind: "type", parent_names: ["base"] });
    await record(["essay"], 1);
    for (const change of [{ max_versions: 5 }, { max_versions: null }, { parent_names: ["run"] }]) {
      expect(writeTypeProblem(db, "essay", change, me, false)?.needsAdmin).toBe(true);
    }
    expect(writeMergeProblem(db, ["essay"], "run", me, false)?.needsAdmin).toBe(true);
    expect(writeRenameProblem(db, "run", "base", me, false)?.needsAdmin).toBe(true);
    // the same calls with no cap in the way are write's, as before
    await cap("run", null);
    expect(writeTypeProblem(db, "essay", { parent_names: ["run"] }, me, false)).toBeNull();
    expect(writeMergeProblem(db, ["essay"], "run", me, false)).toBeNull();
    expect(writeRenameProblem(db, "run", "base", me, false)).toBeNull();
  });
  test("a type that has only a cap is defined: write can't claim it and add binding fields", async () => {
    await cap("bare", 5);
    db.exec("UPDATE types SET created_by = NULL, created_via = NULL");
    expect(writeTypeProblem(db, "bare", { fields: { x: { type: "string", strict: true, required: true } } }, me, false)?.needsAdmin).toBe(true);
  });
  test("not by taking away or merging the parent whose larger cap held", async () => {
    await cap("big", 50);
    await cap("small", 2);
    await store.upsertTagRecord("other", { kind: "type" });
    await store.upsertTagRecord("kid", { kind: "type", parent_names: ["big", "small"] });
    await store.upsertTagRecord("grandkid", { kind: "type", parent_names: ["kid"] });
    await record(["grandkid"], 1);
    expect(writeTypeProblem(db, "kid", { parent_names: ["small"] }, me, false)?.message).toContain("would keep only 2 past versions, not 50");
    expect(writeMergeProblem(db, ["big"], "other", me, false)?.needsAdmin).toBe(true);
    // what keeps as much or more is still write's
    expect(writeTypeProblem(db, "kid", { parent_names: ["big"] }, me, false)).toBeNull();
    expect(writeTypeProblem(db, "kid", { parent_names: null }, me, false)).toBeNull();
    expect(writeMergeProblem(db, ["small"], "other", me, false)).toBeNull();
  });
});

describe("write access can't change a record's types so that it keeps fewer versions", () => {
  const write = { skillAuthority: "caller-may-not" as const, standing: { admin: false, actor: "me", via: "key:w" } };
  const admin = { skillAuthority: "caller-may-not" as const, standing: { admin: true, scoped: true } }; // a tag-scoped admin
  const types = async (id: string) => ((await store.getNote(id))!.types ?? []).slice().sort();
  beforeEach(async () => {
    await cap("run", 5);
    await cap("sync", 10);
    await cap("run/sub", null, { parent_names: ["run"] });
    await store.upsertTagRecord("essay", { kind: "type" });
  });

  test("every store write that changes types checks it; admin and the owner below the door pass", async () => {
    const id = await record(["essay"], 12);
    for (const t of ["run", "run/sub"]) {
      const both = await record(["essay", t], 0);
      await expect(store.untagNote(both, ["essay"], write)).rejects.toThrow("needs admin");
      await expect(store.untypeNote(both, ["essay"], write)).rejects.toThrow("needs admin");
      await expect(store.batchUntag([id, both], ["essay"], write)).rejects.toThrow("needs admin");
      expect(await types(both)).toEqual(["essay", t]);
    }
    const bare = await record([], 12);
    await expect(store.tagNote(bare, ["#run"], write)).rejects.toMatchObject({ error_type: "insufficient_scope", required_scope: "vault:admin" });
    await expect(store.typeNote(bare, ["run"], write)).rejects.toThrow("needs admin");
    await expect(store.batchTag([bare], ["run"], write)).rejects.toThrow("needs admin");
    await expect(store.tagNote(bare, ["run"], { skillAuthority: "caller-may-not" })).rejects.toThrow("needs admin");
    expect(await types(bare)).toEqual([]);
    await store.tagNote(bare, ["run"], admin);
    await store.untagNote(id, ["essay"], write); // none left: the vault's own setting
    await store.tagNote(id, ["run"], { skillAuthority: "owner-below-door" });
    expect([await types(bare), await types(id)]).toEqual([["run"], ["run"]]);
  });

  test("a cap at or over the vault's own ceiling lowers nothing", async () => {
    store = new BunSqliteStore(db, { history: { min_versions: 2, max_versions: 5 } });
    const id = await record([], 8);
    await store.tagNote(id, ["run"], write);
    expect(await types(id)).toEqual(["run"]);
  });

  test("a deleted record can't come back under a cap its history is over, whatever became of its types meanwhile", async () => {
    const id = await record(["essay"], 12);
    await store.deleteNote(id, own);
    const all = await kept(id);
    await store.upsertTagRecord("essay", { parent_names: ["run"] });
    await expect(store.restoreNoteVersion(id, 11, write)).rejects.toThrow("needs admin");
    await expect(store.createNote("again", { id, types: ["run"], ...write })).rejects.toThrow("needs admin");
    await expect(store.createNoteRaw("again", { id, tags: ["run"], skillAuthority: "caller-may-not" })).rejects.toThrow("needs admin");
    await expect(store.createNotes([{ content: "again", id, tags: ["run"] }], { skillAuthority: "caller-may-not" })).rejects.toThrow("needs admin");
    expect([await store.getNote(id), await kept(id)]).toEqual([null, all]);
    expect((await store.restoreNoteVersion(id, 11, admin)).types).toEqual(["essay"]);
  });

  test("nor under a smaller cap than it was deleted with, before its history is over it; under the same one it can", async () => {
    const id = await record(["essay"], 2);
    await store.deleteNote(id, own);
    await expect(store.createNote("again", { id, types: ["run"], ...write })).rejects.toThrow("needs admin");
    await store.createNote("again", { id, types: ["essay"], ...write });
    const capped = await record(["run"], 2);
    await store.deleteNote(capped, own);
    await store.createNote("again", { id: capped, types: ["run"], ...write });
    expect(await types(capped)).toEqual(["run"]);
  });

  test("nor once a type it had is gone, or its own type is under a cap; under its old cap it can, whatever the type is called now", async () => {
    const me = { by: "me", via: "key:w" };
    const both = await record(["essay", "run"], 2);
    await store.deleteNote(both, own);
    await store.deleteTag("essay");
    await expect(store.restoreNoteVersion(both, 1, write)).rejects.toThrow("needs admin");

    const mine = await record(["mine"], 2);
    await store.deleteNote(mine, own);
    expect(writeTypeProblem(db, "mine", { parent_names: ["run"] }, me, false)).toBeNull(); // no record carries it
    await store.upsertTagRecord("mine", { parent_names: ["run"] });
    await expect(store.restoreNoteVersion(mine, 1, write)).rejects.toThrow("needs admin");
    // Another type renamed to its name, capped, is no way round either.
    await store.deleteTag("mine");
    await store.upsertTagRecord("x", { kind: "type", parent_names: ["run"] });
    await store.renameTag("x", "mine");
    await expect(store.restoreNoteVersion(mine, 1, write)).rejects.toThrow("needs admin");
    expect((await store.restoreNoteVersion(mine, 1, admin)).types).toEqual(["mine"]);

    // An older delete's cap doesn't speak for a delete that saved no version.
    const twice = await record(["run"], 2);
    await store.deleteNote(twice, own);
    await store.restoreNoteVersion(twice, 1, admin);
    await store.tagNote(twice, ["other"], admin);
    await store.deleteNote(twice, { ...own, captureHistory: false });
    await expect(store.createNote("again", { id: twice, types: ["run"], ...write })).rejects.toThrow("needs admin");

    // Capped by an admin since: an admin brings it back.
    await store.upsertTagRecord("log", { kind: "type" });
    const later = await record(["log"], 2);
    await store.deleteNote(later, own);
    await cap("log", 5);
    await expect(store.restoreNoteVersion(later, 1, write)).rejects.toThrow("needs admin");

    const capped = await record(["sync"], 2);
    await store.deleteNote(capped, own);
    await store.renameTag("sync", "job");
    await store.createNote("again", { id: capped, types: ["job"], ...write });
    expect(await types(capped)).toEqual(["job"]);
  });

  test("its own type can't take its records under a smaller cap, by a parent or a merge", async () => {
    const me = { by: "me", via: "key:w" };
    const problem = (name: string) => writeTypeProblem(db, name, { parent_names: ["run"] }, me, false);
    await store.createNote("x", { types: ["mine"], actor: "me", via: "key:w", ...own });
    expect(problem("mine")?.needsAdmin).toBe(true);
    for (const target of ["run", "#run"]) expect(writeMergeProblem(db, ["mine"], target, me, false)?.needsAdmin).toBe(true);
    await cap("mini", 3);
    await store.createNote("x", { types: ["mini"], actor: "me", via: "key:w", ...own });
    expect(writeMergeProblem(db, ["mini"], "run", me, false)).toBeNull(); // 3 to 5
    await store.createNote("x", { types: ["kept", "essay"], actor: "me", via: "key:w", ...own });
    expect(writeMergeProblem(db, ["kept"], "run", me, false)).toBeNull(); // essay has no cap, before and after
    expect(problem("unused")).toBeNull();
  });
});

describe("export and import", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "type-cap-")); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  test("carry the cap, and leave out one that isn't a cap", async () => {
    await cap("run", 5);
    await cap("bad", 6);
    db.prepare("UPDATE types SET max_versions = 0 WHERE name = 'bad'").run();
    await exportVaultToDir(store, { outDir: dir, exportedAt: "2026-12-21T00:00:00.000Z" });
    const into = new BunSqliteStore(new Database(":memory:"));
    await importPortableVault(into, { inDir: dir, blowAway: false } as any);
    expect((await into.getTagRecord("run"))!.max_versions).toBe(5);
    expect(await into.getTagRecord("bad")).toMatchObject({ tag: "bad" });
    expect((await into.getTagRecord("bad"))!.max_versions).toBeUndefined();
  });
});

describe("doctor", () => {
  function fill(type: string, records: number, versions: number) {
    db.exec("BEGIN");
    const note = db.prepare("INSERT INTO notes (id, content, created_at, updated_at) VALUES (?, 'x', '2026-12-01', '2026-12-01')");
    const typed = db.prepare("INSERT INTO record_types (note_id, type_name) VALUES (?, ?)");
    const version = db.prepare("INSERT INTO note_versions (note_id, version_ix, superseded_at, op, content_len) VALUES (?, ?, '2026-12-01T00:00:00.000Z', 'update', 1)");
    for (let i = 0; i < records; i++) {
      note.run(`${type}${i}`);
      typed.run(`${type}${i}`, type);
      for (let v = 0; v < versions; v++) version.run(`${type}${i}`, v);
    }
    db.exec("COMMIT");
  }
  const warned = async () => (await store.doctor()).findings.filter((f) => f.type === "history_by_type").map((f) => [f.severity, f.subject]);
  test("lists the types that hold the most versions, and warns about an uncapped one over 10,000 and half", async () => {
    for (const t of ["run", "a", "b", "c", "d", "e"]) await store.upsertTagRecord(t, { kind: "type" });
    fill("run", 101, 99); // 9,999
    for (const [i, t] of ["a", "b", "c", "d", "e"].entries()) fill(t, 1, i + 1);
    expect(await warned()).toEqual([]);
    db.prepare("INSERT INTO note_versions (note_id, version_ix, superseded_at, op, content_len) VALUES ('run0', 100, '2026-12-01T00:00:00.000Z', 'update', 1), ('run0', 101, '2026-12-01T00:00:00.000Z', 'update', 1)").run();
    expect(await warned()).toEqual([["warning", "run"]]);
    const report = await store.doctor();
    expect(report.history_by_type!.map((t) => [t.type, t.records, t.versions, t.max_versions])).toEqual([
      ["run", 101, 10_001, null], ["e", 1, 5, null], ["d", 1, 4, null], ["c", 1, 3, null], ["b", 1, 2, null],
    ]);
    // half the vault, not just many
    db.prepare("INSERT INTO notes (id, content, created_at, updated_at) VALUES ('plain', 'x', '2026-12-01', '2026-12-01')").run();
    db.exec("INSERT INTO note_versions (note_id, version_ix, superseded_at, op, content_len) SELECT 'plain', value, '2026-12-01T00:00:00.000Z', 'update', 1 FROM (WITH RECURSIVE s(value) AS (SELECT 0 UNION ALL SELECT value + 1 FROM s WHERE value < 10100) SELECT value FROM s)");
    expect(await warned()).toEqual([]);
    db.exec("DELETE FROM note_versions WHERE note_id = 'plain'");
    await cap("run", 5);
    expect(await warned()).toEqual([]);
    expect((await store.doctor()).history_by_type![0]).toMatchObject({ type: "run", max_versions: 5 });
    expect((await store.doctor({ allowedTags: new Set(["run"]) })).history_by_type).toBeUndefined();
  });
});

test("a vault an engine without the column opened last gets it once, and its types read", async () => {
  await cap("run", 5);
  db.exec("ALTER TABLE types DROP COLUMN max_versions");
  db.query("INSERT OR REPLACE INTO schema_version (version, applied_at) VALUES (?, ?)").run(SCHEMA_VERSION, "2999-01-01T00:00:00.000Z");
  const cookie = () => (db.query("PRAGMA schema_version").get() as { schema_version: number }).schema_version;
  store = new BunSqliteStore(db);
  expect((await store.getTagRecord("run"))!.max_versions).toBeUndefined();
  const after = cookie();
  store = new BunSqliteStore(db);
  expect(cookie()).toBe(after);
  expect(SCHEMA_VERSION).toBe(35);
});

/**
 * Two connections on one vault file. `between` runs once, on the other connection, just before this one's next
 * `BEGIN IMMEDIATE`: what a second process could commit after a check read and before the write took the lock.
 */
describe("another connection, between a check and the write", () => {
  let dir: string;
  let mine: Database;
  let theirs: Database;
  let other: BunSqliteStore;
  let armed: (() => Promise<void> | void) | null;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "type-history-cap-"));
    mine = new Database(join(dir, "vault.db"));
    store = new BunSqliteStore(mine);
    theirs = new Database(join(dir, "vault.db"));
    other = new BunSqliteStore(theirs);
    armed = null;
    const exec = mine.exec.bind(mine);
    (mine as unknown as { exec: (sql: string) => unknown }).exec = (sql: string) => {
      if (armed && /^BEGIN IMMEDIATE/i.test(sql)) {
        const run = armed;
        armed = null;
        void run();
      }
      return exec(sql);
    };
  });
  afterEach(() => {
    theirs.close();
    mine.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const theirCap = (name: string, max_versions: number | null) => other.upsertTagRecord(name, { kind: "type", max_versions });

  test("a cap taken off during a maintenance pass trims nothing more", async () => {
    await store.upsertTagRecord("run", { kind: "type" });
    const ids = [await record(["run"], 12), await record(["run"], 9)];
    await cap("run", 5);
    armed = () => theirCap("run", null);
    const pass = store.compactHistory({ budgetMs: null, maxNotes: null });
    expect(pass.versions_dropped).toBe(0);
    expect((await Promise.all(ids.map(kept))).map((v) => v.length)).toEqual([12, 9]);
  });

  test("write access can't add a type that was capped after the check passed", async () => {
    const write = { skillAuthority: "caller-may-not" as const, standing: { admin: false, actor: "me", via: "key:w" } };
    await store.upsertTagRecord("run", { kind: "type" });
    const ids = [await record([], 12), await record([], 12), await record([], 12)];
    for (const [i, add] of [
      (id: string) => store.tagNote(id, ["run"], write),
      (id: string) => store.typeNote(id, ["run"], write),
      (id: string) => store.batchTag([id], ["run"], write),
    ].entries()) {
      armed = () => theirCap("run", 1);
      await expect(add(ids[i]!)).rejects.toThrow("needs admin");
      expect((await store.getNote(ids[i]!))!.types ?? []).toEqual([]);
      await theirCap("run", null);
    }
  });
});
