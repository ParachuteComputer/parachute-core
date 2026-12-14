/**
 * Attachment transcripts in search (T-701 C8): a fourth notes_fts column, `transcripts`, fed by
 * `notes_attachment_text` and kept right by triggers on `attachments`, added without a schema number. Every test ends
 * with FTS5's integrity-check in its content-comparing form (`rank = 1`), which fails when the index and what the view
 * says it should hold disagree in any way.
 */
import { describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initSchema, SCHEMA_VERSION, unnumberedStepsDone } from "./schema.js";
import { SqliteStore } from "./store.js";
import { generateMcpTools } from "./mcp.js";

/** The 0.9.3 field-text expression, copied so the hand-made older shape doesn't move when schema.ts does. */
function fieldTextSqlForTests(m: string): string {
  return `COALESCE(CASE WHEN json_valid(${m}) THEN (SELECT group_concat(CASE type WHEN 'true' THEN 'true' WHEN 'false' THEN 'false' ELSE value END, ' ') FROM json_tree(${m}) WHERE type NOT IN ('object', 'array')) END, '')`;
}

const OWNER = { skillAuthority: "caller-may" as const };

function fresh(): { db: Database; store: SqliteStore } {
  const db = new Database(":memory:");
  return { db, store: new SqliteStore(db) };
}

function check(db: Database): void {
  db.exec("INSERT INTO notes_fts(notes_fts, rank) VALUES('integrity-check', 1)");
  // No side-table row without its note, and none for a note with no transcript.
  expect(db.prepare("SELECT count(*) c FROM notes_attachment_text WHERE note_id NOT IN (SELECT id FROM notes)").get()).toEqual({ c: 0 });
  expect(db.prepare("SELECT count(*) c FROM notes_attachment_text WHERE text = ''").get()).toEqual({ c: 0 });
}

async function find(store: SqliteStore, q: string): Promise<string[]> {
  return (await store.searchNotes(q)).map((n) => n.id).sort();
}

async function findHybrid(store: SqliteStore, q: string): Promise<string[]> {
  return (await store.hybridSearch(q)).notes.map((n) => n.id).sort();
}

const audio = (transcript?: string, extra: Record<string, unknown> = {}) => ({
  transcribe_status: transcript === undefined ? "pending" : "done",
  ...(transcript === undefined ? {} : { transcript }),
  ...extra,
});

describe("attachment transcripts in search", () => {
  it("finds an empty-body note by the words of its recording, literal and hybrid", async () => {
    const { db, store } = fresh();
    const note = await store.createNote("", { path: "Voice/one" });
    await store.createNote("nothing to see", { path: "Other/two" });
    await store.addAttachment(note.id, "2026-12-14/a.opus", "audio/ogg", audio("we planted the zucchiniqq by the fence"), OWNER);
    expect(await find(store, "zucchiniqq")).toEqual([note.id]);
    expect(await find(store, "planted the zucchiniqq")).toEqual([note.id]);
    expect(await findHybrid(store, "where did we plant zucchiniqq")).toEqual([note.id]);
    // The column can be named in advanced mode, and only there is the word.
    expect((await store.searchNotes("transcripts:zucchiniqq", { mode: "advanced" })).map((n) => n.id)).toEqual([note.id]);
    expect(await store.searchNotes("content:zucchiniqq", { mode: "advanced" })).toEqual([]);
    check(db);
  });

  it("indexes a transcript when it arrives (pending, then done), and a rewrite replaces the old words", async () => {
    const { db, store } = fresh();
    const note = await store.createNote("a memo", { path: "Voice/memo" });
    const att = await store.addAttachment(note.id, "2026-12-14/m.opus", "audio/ogg", audio(), OWNER);
    expect(await find(store, "harpsichordqq")).toEqual([]);
    await store.setAttachmentMetadata(att.id, audio("a harpsichordqq in the hall"), OWNER);
    expect(await find(store, "harpsichordqq")).toEqual([note.id]);
    // Write-back of an edited transcript (C6) or a retry that replaces it.
    await store.setAttachmentMetadata(att.id, audio("a clavichordqq in the hall"), OWNER);
    expect(await find(store, "harpsichordqq")).toEqual([]);
    expect(await find(store, "clavichordqq")).toEqual([note.id]);
    // The note's own words and fields are untouched by it.
    expect(await find(store, "memo")).toEqual([note.id]);
    check(db);
  });

  it("two recordings on one note: both searchable; deleting one leaves the other, the body and the fields", async () => {
    const { db, store } = fresh();
    const note = await store.createNote("body wordqq", { path: "Voice/pair", metadata: { place: "fieldwordqq" } });
    const a = await store.addAttachment(note.id, "2026-12-14/1.opus", "audio/ogg", audio("first recording alphaqq"), OWNER);
    await store.addAttachment(note.id, "2026-12-14/2.opus", "audio/ogg", audio("second recording betaqq"), OWNER);
    expect(await find(store, "alphaqq")).toEqual([note.id]);
    expect(await find(store, "betaqq")).toEqual([note.id]);
    check(db);

    await store.deleteAttachment(note.id, a.id, OWNER);
    expect(await find(store, "alphaqq")).toEqual([]);
    expect(await find(store, "betaqq")).toEqual([note.id]);
    expect(await find(store, "body")).toEqual([note.id]);
    expect(await find(store, "fieldwordqq")).toEqual([note.id]);
    expect(await find(store, "pair")).toEqual([note.id]);
    check(db);
  });

  it("an attachment with no transcript (an image, a pending recording) changes nothing", async () => {
    const { db, store } = fresh();
    const note = await store.createNote("photo note", { path: "P/one" });
    await store.addAttachment(note.id, "2026-12-14/p.png", "image/png", { alt: "a gate" }, OWNER);
    await store.addAttachment(note.id, "2026-12-14/q.opus", "audio/ogg", { transcript: 42 }, OWNER); // not text
    await store.addAttachment(note.id, "2026-12-14/r.opus", "audio/ogg", { transcript: "" }, OWNER);
    expect(db.prepare("SELECT count(*) c FROM notes_attachment_text").get()).toEqual({ c: 0 });
    check(db);
  });

  it("malformed attachment metadata never makes a write fail", async () => {
    const { db, store } = fresh();
    const note = await store.createNote("x", { path: "M/one" });
    db.prepare("INSERT INTO attachments (id, note_id, path, mime_type, metadata, created_at) VALUES ('bad', ?, 'p', 'audio/ogg', '{not json', '2026-12-14')").run(note.id);
    db.prepare("UPDATE attachments SET metadata = '{\"transcript\":\"recoveredqq\"}' WHERE id = 'bad'").run();
    expect(await find(store, "recoveredqq")).toEqual([note.id]);
    db.prepare("UPDATE attachments SET metadata = 'still {bad' WHERE id = 'bad'").run();
    expect(await find(store, "recoveredqq")).toEqual([]);
    db.prepare("DELETE FROM attachments WHERE id = 'bad'").run();
    check(db);
  });

  it("progress ticks and status changes on the same metadata don't touch the index", async () => {
    const { db, store } = fresh();
    const note = await store.createNote("", { path: "Voice/long" });
    const att = await store.addAttachment(note.id, "2026-12-14/l.opus", "audio/ogg", audio("steadyqq words"), OWNER);
    const changes = () => (db.prepare("SELECT total_changes() AS n").get() as { n: number }).n;
    for (let i = 1; i <= 5; i++) {
      const before = changes();
      await store.setAttachmentMetadata(att.id, audio("steadyqq words", { transcribe_progress: { done: i, of: 5 }, transcribe_status: "running" }), OWNER);
      // One row: the attachment itself. A re-index would also write the side table and the FTS shadow tables.
      expect(changes() - before).toBe(1);
    }
    expect(await find(store, "steadyqq")).toEqual([note.id]);
    check(db);
  });

  it("deleting or forgetting a note leaves no side-table row and a sound index (the cascade runs first)", async () => {
    const { db, store } = fresh();
    const keep = await store.createNote("", { path: "Voice/keep" });
    await store.addAttachment(keep.id, "2026-12-14/k.opus", "audio/ogg", audio("keeperqq"), OWNER);
    const del = await store.createNote("", { path: "Voice/del" });
    await store.addAttachment(del.id, "2026-12-14/d1.opus", "audio/ogg", audio("goneqq one"), OWNER);
    await store.addAttachment(del.id, "2026-12-14/d2.opus", "audio/ogg", audio("goneqq two"), OWNER);
    const forget = await store.createNote("", { path: "Voice/forget" });
    await store.addAttachment(forget.id, "2026-12-14/f.opus", "audio/ogg", audio("forgottenqq"), OWNER);

    await store.deleteNote(del.id, OWNER);
    check(db);
    await store.forgetNote(forget.id, OWNER);
    check(db);
    expect(await find(store, "goneqq")).toEqual([]);
    expect(await find(store, "forgottenqq")).toEqual([]);
    expect(await find(store, "keeperqq")).toEqual([keep.id]);
    expect((db.prepare("SELECT note_id FROM notes_attachment_text").all() as { note_id: string }[]).map((r) => r.note_id)).toEqual([keep.id]);
    expect(db.prepare("SELECT count(*) c FROM attachments WHERE note_id IN (?, ?)").get(del.id, forget.id)).toEqual({ c: 0 });

    // Restoring the deleted note brings its text back, not its attachments (the cascade took them), and the index
    // stays sound.
    const versions = await store.listNoteVersions(del.id);
    expect(versions.length).toBeGreaterThan(0);
    await store.restoreNoteVersion(del.id, versions[0]!.version_ix, OWNER);
    expect(await store.getNote(del.id)).not.toBeNull();
    expect(await find(store, "goneqq")).toEqual([]);
    check(db);
    // An FTS rebuild from the view gives the same index.
    db.exec("INSERT INTO notes_fts(notes_fts) VALUES('rebuild')");
    check(db);
    expect(await find(store, "keeperqq")).toEqual([keep.id]);
  });

  it("note edits (body, path, fields) keep the transcript text in the entry", async () => {
    const { db, store } = fresh();
    const note = await store.createNote("old body", { path: "Voice/edit" });
    await store.addAttachment(note.id, "2026-12-14/e.opus", "audio/ogg", audio("persistqq"), OWNER);
    await store.updateNote(note.id, { content: "new body", path: "Voice/edited", metadata: { k: "v" }, ...OWNER });
    expect(await find(store, "persistqq")).toEqual([note.id]);
    check(db);
  });

  it("moving an attachment to another note moves its words", async () => {
    const { db, store } = fresh();
    const a = await store.createNote("", { path: "A" });
    const b = await store.createNote("", { path: "B" });
    const att = await store.addAttachment(a.id, "2026-12-14/mv.opus", "audio/ogg", audio("travelqq"), OWNER);
    db.prepare("UPDATE attachments SET note_id = ? WHERE id = ?").run(b.id, att.id);
    expect(await find(store, "travelqq")).toEqual([b.id]);
    check(db);
  });

  it("a tag-scoped key can't find a hidden record through its recording's transcript", async () => {
    const { db, store } = fresh();
    const open = await store.createNote("", { path: "Work/open", tags: ["work"] });
    const hidden = await store.createNote("", { path: "Home/hidden", tags: ["private"] });
    await store.addAttachment(open.id, "2026-12-14/o.opus", "audio/ogg", audio("sharedqq budget"), OWNER);
    await store.addAttachment(hidden.id, "2026-12-14/h.opus", "audio/ogg", audio("sharedqq secretqq"), OWNER);
    const visible = Object.assign((n: { tags?: string[] }) => (n.tags ?? []).includes("work"), {
      byTag: (t: string) => ({ admits: t === "work", denies: false }),
    });
    const q = generateMcpTools(store, { searchVisibility: visible }).find((t) => t.name === "query-notes")!;
    const ids = async (args: Record<string, unknown>) => {
      const out = (await q.execute(args)) as any;
      return ((Array.isArray(out) ? out : out.notes ?? out.results) as { id: string }[]).map((n) => n.id);
    };
    expect(await ids({ search: "secretqq" })).toEqual([]);
    expect(await ids({ search: "sharedqq" })).toEqual([open.id]);
    expect(await ids({ search: "sharedqq", search_mode: "hybrid" })).toEqual([open.id]);
    // Without a byTag rule the line-by-line path filters the same way.
    expect((await store.searchNotes("secretqq", { visible: (n) => (n.tags ?? []).includes("work") })).map((n) => n.id)).toEqual([]);
    // Unscoped, both are there.
    expect(await find(store, "sharedqq")).toEqual([open.id, hidden.id].sort());
    check(db);
  });

  it("ranks a body hit above a transcript-only hit, and a transcript hit above a field-only hit", async () => {
    const { db, store } = fresh();
    const body = await store.createNote("talk about the orchardqq today", { path: "R/body" });
    const voice = await store.createNote("", { path: "R/voice" });
    await store.addAttachment(voice.id, "2026-12-14/v.opus", "audio/ogg", audio("talk about the orchardqq today"), OWNER);
    const field = await store.createNote("", { path: "R/field", metadata: { topic: "orchardqq" } });
    expect((await store.searchNotes("orchardqq")).map((n) => n.id)).toEqual([body.id, voice.id, field.id]);
    check(db);
  });
});

describe("the index step on a vault an older engine left", () => {
  /** A vault in the 0.9.3 shape: three-column index, no transcript triggers, stamped current. */
  function asLeftBy093(db: Database): void {
    db.exec(`
      DROP TRIGGER notes_fts_insert; DROP TRIGGER notes_fts_delete; DROP TRIGGER notes_fts_update;
      DROP TRIGGER attachments_fts_insert; DROP TRIGGER attachments_fts_update; DROP TRIGGER attachments_fts_move; DROP TRIGGER attachments_fts_delete;
      DROP TABLE notes_fts; DROP VIEW notes_fts_source; DROP TABLE notes_attachment_text;
      CREATE VIEW notes_fts_source AS
        SELECT n.rowid AS rid, COALESCE(n.path, '') AS path, n.content AS content, COALESCE(f.text, '') AS fields
        FROM notes n LEFT JOIN notes_field_text f ON f.note_id = n.id;
      CREATE VIRTUAL TABLE notes_fts USING fts5(path, content, fields, content='notes_fts_source', content_rowid='rid', tokenize='porter unicode61');
      CREATE TRIGGER notes_fts_insert AFTER INSERT ON notes BEGIN
        DELETE FROM notes_field_text WHERE note_id = new.id;
        INSERT INTO notes_field_text(note_id, text) SELECT new.id, t FROM (SELECT ${fieldTextSqlForTests("new.metadata")} AS t) WHERE t <> '';
        INSERT INTO notes_fts(rowid, path, content, fields) VALUES (new.rowid, COALESCE(new.path, ''), new.content, COALESCE((SELECT text FROM notes_field_text WHERE note_id = new.id), ''));
      END;
      CREATE TRIGGER notes_fts_delete AFTER DELETE ON notes BEGIN
        INSERT INTO notes_fts(notes_fts, rowid, path, content, fields) VALUES('delete', old.rowid, COALESCE(old.path, ''), old.content, COALESCE((SELECT text FROM notes_field_text WHERE note_id = old.id), ''));
        DELETE FROM notes_field_text WHERE note_id = old.id;
      END;
      CREATE TRIGGER notes_fts_update AFTER UPDATE OF content, path, metadata ON notes
      WHEN old.content IS NOT new.content OR old.path IS NOT new.path OR old.metadata IS NOT new.metadata BEGIN
        INSERT INTO notes_fts(notes_fts, rowid, path, content, fields) VALUES('delete', old.rowid, COALESCE(old.path, ''), old.content, COALESCE((SELECT text FROM notes_field_text WHERE note_id = old.id), ''));
        DELETE FROM notes_field_text WHERE note_id = old.id;
        INSERT OR REPLACE INTO notes_field_text(note_id, text) SELECT new.id, t FROM (SELECT ${fieldTextSqlForTests("new.metadata")} AS t) WHERE t <> '';
        INSERT INTO notes_fts(rowid, path, content, fields) VALUES (new.rowid, COALESCE(new.path, ''), new.content, COALESCE((SELECT text FROM notes_field_text WHERE note_id = new.id), ''));
      END;
      INSERT INTO notes_fts(notes_fts) VALUES('rebuild');
    `);
    db.query("INSERT OR REPLACE INTO schema_version (version, applied_at) VALUES (?, ?)").run(SCHEMA_VERSION, "2999-01-01T00:00:00.000Z");
  }

  it("backfills existing transcripts on open, once, then opens with no writes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "c8-upgrade-"));
    try {
      const file = join(dir, "vault.db");
      let db = new Database(file);
      let store = new SqliteStore(db);
      const one = await store.createNote("", { path: "Voice/one", metadata: { mood: "fieldqq" } });
      await store.addAttachment(one.id, "2026-12-14/1.opus", "audio/ogg", audio("backfillqq first"), OWNER);
      await store.addAttachment(one.id, "2026-12-14/2.opus", "audio/ogg", audio("backfillqq second"), OWNER);
      const two = await store.createNote("body", { path: "Voice/two" });
      await store.addAttachment(two.id, "2026-12-14/3.opus", "audio/ogg", audio("lateqq"), OWNER);
      asLeftBy093(db);
      expect(unnumberedStepsDone(db)).toBe(false);
      expect(db.prepare("SELECT rowid FROM notes_fts WHERE notes_fts MATCH 'backfillqq'").all()).toEqual([]); // not indexed yet
      db.close();

      db = new Database(file);
      store = new SqliteStore(db);
      expect(unnumberedStepsDone(db)).toBe(true);
      expect((db.prepare("SELECT MAX(version) v FROM schema_version").get() as { v: number }).v).toBe(SCHEMA_VERSION);
      expect((db.prepare("PRAGMA table_info(notes_fts)").all() as { name: string }[]).map((c) => c.name)).toEqual(["path", "content", "fields", "transcripts"]);
      expect(await find(store, "backfillqq")).toEqual([one.id]);
      expect(await find(store, "second")).toEqual([one.id]);
      expect(await find(store, "lateqq")).toEqual([two.id]);
      expect(await find(store, "fieldqq")).toEqual([one.id]);
      check(db);
      const cookie = (db.prepare("PRAGMA schema_version").get() as { schema_version: number }).schema_version;
      db.close();

      // Fast path: no schema change and no row written on the next open.
      db = new Database(file);
      const before = (db.prepare("PRAGMA data_version").get() as { data_version: number }).data_version;
      initSchema(db);
      expect((db.prepare("SELECT total_changes() AS n").get() as { n: number }).n).toBe(0);
      expect((db.prepare("PRAGMA schema_version").get() as { schema_version: number }).schema_version).toBe(cookie);
      expect((db.prepare("PRAGMA data_version").get() as { data_version: number }).data_version).toBe(before);
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("an engine without the step, writing to a vault that has it, keeps the index sound (the triggers are in the file)", async () => {
    // What a 0.9.3 engine's writes are: plain SQL on notes and attachments. Run them through bare SQL here.
    const { db, store } = fresh();
    const n = await store.createNote("", { path: "Voice/x" });
    db.prepare("INSERT INTO attachments (id, note_id, path, mime_type, metadata, created_at) VALUES ('o1', ?, 'p', 'audio/ogg', ?, '2026-12-14')").run(n.id, JSON.stringify(audio("olderqq")));
    db.prepare("UPDATE notes SET content = 'older body' WHERE id = ?").run(n.id);
    expect(await find(store, "olderqq")).toEqual([n.id]);
    db.prepare("DELETE FROM notes WHERE id = ?").run(n.id);
    check(db);
    expect(db.prepare("SELECT count(*) c FROM notes_attachment_text").get()).toEqual({ c: 0 });
  });
});
