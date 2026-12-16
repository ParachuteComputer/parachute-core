/**
 * Schema 35 (T-655 Phase 2): one `links` table with a state per row.
 *
 * - The survival gate: a real schema-34 vault (`__fixtures__/v34-links/links.sql`, written by the schema-34 engine)
 *   opens at 35 with every link it had, its metadata, its words and its state; nothing else changes.
 * - The table's rules: the five states and the named CHECKs refuse rows that break them.
 * - The lookups: each one the engine makes uses its index (EXPLAIN QUERY PLAN).
 * - D7: a deleted record's outgoing links come back on restore; links elsewhere that pointed at it heal.
 */
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { initSchema, SCHEMA_VERSION } from "./schema.ts";
import { SqliteStore } from "./store.ts";
import { linksAtV35 } from "./link-schema.ts";
import { addDirectLink, resolveUnresolvedWikilinks, setLinkScopeResolver } from "./wikilinks.ts";
import { getNoteTags } from "./notes.ts";

const FIXTURE = readFileSync(new URL("./__fixtures__/v34-links/links.sql", import.meta.url), "utf8");
const own = { skillAuthority: "owner" as const };

function openFixture(): Database {
  const db = new Database(":memory:");
  db.exec(FIXTURE);
  return db;
}

const idOf = (db: Database, path: string): string =>
  (db.prepare("SELECT id FROM notes WHERE path = ?").get(path) as { id: string }).id;

interface Row {
  source_id: string; via: string; relationship: string; written: string; text_key: string; state: string;
  target_id: string | null; was_id: string | null; scope: string | null; bound_at: string | null; metadata: string; created_at: string;
}
const rows = (db: Database): Row[] =>
  db.prepare("SELECT * FROM links ORDER BY source_id, via, relationship, text_key").all() as Row[];

describe("schema 35 survival gate on a real schema-34 vault", () => {
  test("every link survives: bound with its target, metadata and created_at; words, via and state are right", () => {
    const db = openFixture();
    expect((db.prepare("SELECT MAX(version) AS v FROM schema_version").get() as { v: number }).v).toBe(34);
    const before = {
      links: db.prepare("SELECT source_id, target_id, relationship, metadata, created_at FROM links").all() as
        { source_id: string; target_id: string; relationship: string; metadata: string; created_at: string }[],
      pending: db.prepare("SELECT source_id, target_path, relationship FROM unresolved_wikilinks").all(),
      ambiguous: db.prepare("SELECT source_id, target_path, relationship FROM ambiguous_wikilinks").all(),
      notes: db.prepare("SELECT id, path, content, metadata, created_at, updated_at FROM notes ORDER BY id").all(),
      attachments: db.prepare("SELECT * FROM attachments ORDER BY id").all(),
      versions: db.prepare("SELECT note_id, version_ix, content_hash, path, metadata, op FROM note_versions ORDER BY note_id, version_ix").all(),
    };
    expect(before.links.length).toBe(8);

    initSchema(db);

    expect((db.prepare("SELECT MAX(version) AS v FROM schema_version").get() as { v: number }).v).toBe(SCHEMA_VERSION);
    expect(SCHEMA_VERSION).toBe(35);
    expect(linksAtV35(db)).toBe(true);
    // Records, attachments and history are untouched.
    expect(db.prepare("SELECT id, path, content, metadata, created_at, updated_at FROM notes ORDER BY id").all()).toEqual(before.notes);
    expect(db.prepare("SELECT * FROM attachments ORDER BY id").all()).toEqual(before.attachments);
    expect(db.prepare("SELECT note_id, version_ix, content_hash, path, metadata, op FROM note_versions ORDER BY note_id, version_ix").all()).toEqual(before.versions);
    expect((db.prepare("SELECT COUNT(*) AS n FROM note_versions WHERE links IS NOT NULL").get() as { n: number }).n).toBe(0);

    const after = rows(db);
    const journal = idOf(db, "Journal/2026-12-01");
    const engine = idOf(db, "Projects/Engine");
    const ada = idOf(db, "People/Ada");
    const grace = idOf(db, "People/Grace");
    const t1 = idOf(db, "Transcripts/standup");
    const t2 = idOf(db, "Transcripts/retro");
    const a1 = idOf(db, "Audio/standup");
    const a2 = idOf(db, "Audio/retro");

    // Every old link is one bound row with its target, metadata and created_at (the transcript pair is one).
    const bound = after.filter((r) => r.state === "bound");
    expect(bound.length).toBe(7);
    for (const old of before.links) {
      const rel = old.relationship === "transcript_of" ? "transcript-of" : old.relationship;
      const now = bound.find((r) => r.source_id === old.source_id && r.target_id === old.target_id && r.relationship === rel);
      expect(now).toBeDefined();
      expect(now!.bound_at).not.toBeNull();
      const twinned = before.links.some((o) => o !== old && o.source_id === old.source_id && o.target_id === old.target_id &&
        [o.relationship, old.relationship].sort().join() === "transcript-of,transcript_of");
      if (old.relationship !== "transcript_of" && !twinned) {
        expect(JSON.parse(now!.metadata)).toEqual(JSON.parse(old.metadata));
        expect(now!.created_at).toBe(old.created_at);
      }
    }

    const at = (source: string, via: string, rel: string, key: string) =>
      after.find((r) => r.source_id === source && r.via === via && r.relationship === rel && r.text_key === key);
    // Body links keep the words the text names them by: the first bracket that names the target.
    expect(at(journal, "body", "wikilink", "people/ada")).toMatchObject({ written: "People/Ada", state: "bound", target_id: ada });
    expect(at(journal, "body", "wikilink", "grace")).toMatchObject({ written: "Grace", state: "bound", target_id: grace });
    expect(at(journal, "body", "wikilink", "nowhere")).toMatchObject({ written: "Nowhere", state: "missing", target_id: null });
    expect(at(journal, "body", "wikilink", "dup")).toMatchObject({ written: "Dup", state: "ambiguous", target_id: null });
    // Structured links: direct, written as the target's id; the forward reference is a missing direct row.
    expect(at(journal, "direct", "mentors", grace.toLowerCase())).toMatchObject({ written: grace, state: "bound", metadata: '{"since":2024}' });
    expect(at(journal, "direct", "cites", "people/future")).toMatchObject({ written: "People/Future", state: "missing" });
    // Reference fields: their own rows, written as the field's values.
    expect(at(engine, "field", "lead", "people/ada")).toMatchObject({ written: "People/Ada", state: "bound", target_id: ada });
    expect(at(engine, "field", "team", "people/grace")).toMatchObject({ written: "People/Grace", state: "bound", target_id: grace });
    expect(at(engine, "field", "team", "people/carol")).toMatchObject({ written: "People/Carol", state: "missing" });
    // transcript_of became transcript-of; the pair merged, the transcript-of row's metadata winning a clash.
    expect(after.filter((r) => r.relationship === "transcript_of")).toEqual([]);
    expect(JSON.parse(at(t1, "direct", "transcript-of", a1.toLowerCase())!.metadata)).toEqual({ language: "en" });
    expect(JSON.parse(at(t2, "direct", "transcript-of", a2.toLowerCase())!.metadata)).toEqual({ language: "en", speakers: 3 });
    // External links already in the text.
    expect(at(journal, "body", "wikilink", "https://example.com/spec")).toMatchObject({ state: "external", metadata: '{"label":"the spec"}' });
    expect(at(journal, "body", "wikilink", "https://example.org/faq")).toMatchObject({ state: "external" });
    // Nothing migrated carries a scope; the old tables are gone.
    expect(after.every((r) => r.scope === null)).toBe(true);
    for (const t of ["unresolved_wikilinks", "ambiguous_wikilinks", "links_v35"]) {
      expect(db.prepare("SELECT 1 FROM sqlite_master WHERE name = ?").get(t)).toBeNull();
    }

    // Idempotent: opening again changes nothing.
    initSchema(db);
    expect(rows(db)).toEqual(after);
  });

  test("a direct link whose name matches a field that isn't a declared reference stays direct", () => {
    const db = openFixture();
    // Before 35, `links.add {relationship: "project"}` beside a plain `project` field naming the same record: a direct
    // link. Only a declared reference field's links are the field's.
    const grace = idOf(db, "People/Grace");
    const engine = idOf(db, "Projects/Engine");
    const meta = JSON.parse((db.prepare("SELECT metadata FROM notes WHERE id = ?").get(grace) as { metadata: string }).metadata || "{}");
    db.prepare("UPDATE notes SET metadata = ? WHERE id = ?").run(JSON.stringify({ ...meta, project: "Projects/Engine" }), grace);
    db.prepare("INSERT INTO links (source_id, target_id, relationship, metadata, created_at) VALUES (?, ?, 'project', '{}', '2026-12-01T00:00:00.000Z')").run(grace, engine);
    initSchema(db);
    const got = rows(db).filter((r) => r.source_id === grace && r.relationship === "project");
    expect(got).toEqual([expect.objectContaining({ via: "direct", state: "bound", target_id: engine })]);
    // The declared reference fields' links are still the fields'.
    const lead = rows(db).filter((r) => r.source_id === engine && r.relationship === "lead");
    expect(lead.map((r) => r.via)).toEqual(["field"]);
  });

  test("an old link whose record is gone doesn't stop the migration: a missing target is orphaned, a missing source dropped", () => {
    const db = openFixture();
    const ada = idOf(db, "People/Ada");
    db.exec("PRAGMA foreign_keys = OFF");
    db.prepare("INSERT INTO links (source_id, target_id, relationship, metadata, created_at) VALUES (?, ?, 'cites', '{}', '2026-12-01T00:00:00.000Z')").run(ada, "01GONEGONEGONEGONEGONEGONE");
    db.prepare("INSERT INTO links (source_id, target_id, relationship, metadata, created_at) VALUES (?, ?, 'cites', '{}', '2026-12-01T00:00:00.000Z')").run("01NOSOURCENOSOURCENOSOURC", ada);
    // A body link to a record that is gone: its words are in the body, so the row goes (the next save lists them).
    db.prepare("INSERT INTO links (source_id, target_id, relationship, metadata, created_at) VALUES (?, ?, 'wikilink', '{}', '2026-12-01T00:00:00.000Z')").run(ada, "01GONEBODYGONEBODYGONEBODY");
    // Twins to a gone record: one orphan, both rows' metadata.
    db.prepare("INSERT INTO links (source_id, target_id, relationship, metadata, created_at) VALUES (?, ?, 'transcript-of', '{\"a\":1}', '2026-12-01T00:00:00.000Z')").run(ada, "01GONETWINGONETWINGONETWIN");
    db.prepare("INSERT INTO links (source_id, target_id, relationship, metadata, created_at) VALUES (?, ?, 'transcript_of', '{\"b\":2}', '2026-12-01T00:00:01.000Z')").run(ada, "01GONETWINGONETWINGONETWIN");
    // A declared reference field naming a record that is gone stays the field's.
    const engine = idOf(db, "Projects/Engine");
    const meta = JSON.parse((db.prepare("SELECT metadata FROM notes WHERE id = ?").get(engine) as { metadata: string }).metadata || "{}");
    db.prepare("UPDATE notes SET metadata = ? WHERE id = ?").run(JSON.stringify({ ...meta, lead: "01GONELEADGONELEADGONELEAD" }), engine);
    db.prepare("INSERT INTO links (source_id, target_id, relationship, metadata, created_at) VALUES (?, ?, 'lead', '{}', '2026-12-01T00:00:00.000Z')").run(engine, "01GONELEADGONELEADGONELEAD");
    // Gone records its history still names: a body link and a field link to them, written by that path.
    const version = db.prepare("INSERT INTO note_versions (note_id, version_ix, path, superseded_at, op, content_len) VALUES (?, 1, ?, '2026-12-01T00:00:00.000Z', 'delete', 0)");
    version.run("01GONEPATHGONEPATHGONEPATH", "People/Gone");
    version.run("01GONEFLDPGONEFLDPGONEFLDP", "People/Lead");
    const adaBody = (db.prepare("SELECT content FROM notes WHERE id = ?").get(ada) as { content: string }).content;
    db.prepare("UPDATE notes SET content = ? WHERE id = ?").run(`${adaBody}\nSee [[People/Gone]].`, ada);
    db.prepare("INSERT INTO links (source_id, target_id, relationship, metadata, created_at) VALUES (?, ?, 'wikilink', '{}', '2026-12-01T00:00:00.000Z')").run(ada, "01GONEPATHGONEPATHGONEPATH");
    const grace = idOf(db, "People/Grace");
    db.prepare("INSERT INTO record_types (note_id, type_name) VALUES (?, 'project')").run(grace);
    db.prepare("UPDATE notes SET metadata = ? WHERE id = ?").run(JSON.stringify({ lead: "People/Lead" }), grace);
    db.prepare("INSERT INTO links (source_id, target_id, relationship, metadata, created_at) VALUES (?, ?, 'lead', '{}', '2026-12-01T00:00:00.000Z')").run(grace, "01GONEFLDPGONEFLDPGONEFLDP");
    db.exec("PRAGMA foreign_keys = ON");
    initSchema(db);
    expect(rows(db).filter((r) => r.was_id === "01GONEPATHGONEPATHGONEPATH")).toEqual([expect.objectContaining({ via: "body", written: "People/Gone", state: "orphaned" })]);
    expect(rows(db).filter((r) => r.relationship === "cites" && r.source_id === ada)).toEqual([
      expect.objectContaining({ state: "orphaned", target_id: null, was_id: "01GONEGONEGONEGONEGONEGONE" }),
    ]);
    expect(rows(db).filter((r) => r.was_id === "01GONEBODYGONEBODYGONEBODY")).toEqual([]);
    const twin = rows(db).filter((r) => r.was_id === "01GONETWINGONETWINGONETWIN");
    expect(twin).toEqual([expect.objectContaining({ via: "direct", relationship: "transcript-of", state: "orphaned" })]);
    expect(JSON.parse((twin[0] as any).metadata)).toEqual({ a: 1, b: 2 });
    expect(rows(db).filter((r) => r.was_id === "01GONELEADGONELEADGONELEAD")).toEqual([expect.objectContaining({ via: "field", relationship: "lead", state: "orphaned" })]);
    expect(rows(db).filter((r) => r.was_id === "01GONEFLDPGONEFLDPGONEFLDP")).toEqual([expect.objectContaining({ via: "field", written: "People/Lead", state: "orphaned" })]);
    expect(rows(db).filter((r) => r.source_id === "01NOSOURCENOSOURCENOSOURC")).toEqual([]);
    expect((db.prepare("PRAGMA foreign_key_check").all() as unknown[]).length).toBe(0);
  });

  test("a gone record's old path, now a live record's, stays the live record's link in a body and in a field", () => {
    const db = openFixture();
    const ada = idOf(db, "People/Ada");
    const grace = idOf(db, "People/Grace");
    const engine = idOf(db, "Projects/Engine");
    db.exec("PRAGMA foreign_keys = OFF");
    // An earlier record lived at Projects/Engine; the dangling rows to it are older than the live ones.
    db.prepare("INSERT INTO note_versions (note_id, version_ix, path, superseded_at, op, content_len) VALUES (?, 1, 'Projects/Engine', '2026-11-01T00:00:00.000Z', 'delete', 0)").run("01OLDENGINEOLDENGINEOLDENG");
    const adaBody = (db.prepare("SELECT content FROM notes WHERE id = ?").get(ada) as { content: string }).content;
    db.prepare("UPDATE notes SET content = ? WHERE id = ?").run(`${adaBody}\nOn [[Projects/Engine]].`, ada);
    db.prepare("INSERT INTO record_types (note_id, type_name) VALUES (?, 'project')").run(grace);
    db.prepare("UPDATE notes SET metadata = ? WHERE id = ?").run(JSON.stringify({ lead: "Projects/Engine" }), grace);
    const link = db.prepare("INSERT INTO links (source_id, target_id, relationship, metadata, created_at) VALUES (?, ?, ?, '{}', ?)");
    link.run(ada, "01OLDENGINEOLDENGINEOLDENG", "wikilink", "2026-10-01T00:00:00.000Z");
    link.run(ada, engine, "wikilink", "2026-12-01T00:00:00.000Z");
    db.prepare("INSERT INTO links (source_id, target_id, relationship, metadata, created_at) VALUES (?, ?, 'lead', ?, '2026-10-01T00:00:00.000Z')").run(grace, "01OLDENGINEOLDENGINEOLDENG", JSON.stringify({ role: "owner", since: 2020 }));
    db.prepare("INSERT INTO links (source_id, target_id, relationship, metadata, created_at) VALUES (?, ?, 'lead', ?, '2026-12-01T00:00:00.000Z')").run(grace, engine, JSON.stringify({ since: 2026 }));
    db.exec("PRAGMA foreign_keys = ON");
    initSchema(db);
    const body = rows(db).filter((r) => r.source_id === ada && r.via === "body" && r.text_key === "projects/engine");
    expect(body).toEqual([expect.objectContaining({ state: "bound", target_id: engine })]);
    expect(rows(db).filter((r) => r.source_id === ada && r.was_id === "01OLDENGINEOLDENGINEOLDENG")).toEqual([]);
    const lead = rows(db).filter((r) => r.source_id === grace && r.relationship === "lead");
    // The field names the live record, whose link holds the value: the gone record's link stays its own, direct under
    // its id, with its own metadata, and heals if that record comes back.
    expect(lead).toEqual(expect.arrayContaining([
      expect.objectContaining({ via: "field", written: "Projects/Engine", state: "bound", target_id: engine }),
      expect.objectContaining({ via: "direct", written: "01OLDENGINEOLDENGINEOLDENG", state: "orphaned", was_id: "01OLDENGINEOLDENGINEOLDENG" }),
    ]));
    expect(lead).toHaveLength(2);
    expect(JSON.parse((lead.find((r) => r.via === "field") as any).metadata)).toEqual({ since: 2026 });
    expect(JSON.parse((lead.find((r) => r.via === "direct") as any).metadata)).toEqual({ role: "owner", since: 2020 });
  });

  test("twins to a gone record that a reference field names merge into one field orphan", async () => {
    const db = openFixture();
    const grace = idOf(db, "People/Grace");
    db.exec("PRAGMA foreign_keys = OFF");
    db.prepare("UPDATE types SET fields = ? WHERE name = 'project'").run(JSON.stringify({ lead: { type: "reference" }, "transcript-of": { type: "reference", cardinality: "many" } }));
    db.prepare("INSERT INTO record_types (note_id, type_name) VALUES (?, 'project')").run(grace);
    // The field names the gone record twice (by path and by id): the twins still become one.
    db.prepare("UPDATE notes SET metadata = ? WHERE id = ?").run(JSON.stringify({ "transcript-of": ["Audio/Old", "01OLDAUDIOOLDAUDIOOLDAUDIO"] }), grace);
    db.prepare("INSERT INTO note_versions (note_id, version_ix, path, superseded_at, op, content_len) VALUES ('01OLDAUDIOOLDAUDIOOLDAUDIO', 1, 'Audio/Old', '2026-11-01T00:00:00.000Z', 'delete', 0)").run();
    const link = db.prepare("INSERT INTO links (source_id, target_id, relationship, metadata, created_at) VALUES (?, '01OLDAUDIOOLDAUDIOOLDAUDIO', ?, ?, ?)");
    link.run(grace, "transcript-of", JSON.stringify({ a: 1 }), "2026-10-01T00:00:00.000Z");
    link.run(grace, "transcript_of", JSON.stringify({ b: 2 }), "2026-10-02T00:00:00.000Z");
    db.exec("PRAGMA foreign_keys = ON");
    initSchema(db);
    const got = rows(db).filter((r) => r.was_id === "01OLDAUDIOOLDAUDIOOLDAUDIO");
    expect(got).toEqual([expect.objectContaining({ via: "field", relationship: "transcript-of", written: "Audio/Old", state: "orphaned" })]);
    expect(JSON.parse((got[0] as any).metadata)).toEqual({ a: 1, b: 2 });
  });

  test("after the migration the vault keeps working: a re-save keeps rows (D2), a forward reference binds", async () => {
    const db = openFixture();
    const store = new SqliteStore(db);
    const journal = idOf(db, "Journal/2026-12-01");
    const keep = rows(db).filter((r) => r.source_id === journal && r.via === "body" && r.text_key === "grace")[0]!;
    const note = await store.getNote(journal);
    await store.updateNote(journal, { content: `${note!.content}\nAnd more.`, ...own });
    const again = rows(db).filter((r) => r.source_id === journal && r.via === "body" && r.text_key === "grace")[0]!;
    expect(again).toEqual(keep);

    const future = await store.createNote("Hello.", { path: "People/Future", ...own });
    const cites = rows(db).find((r) => r.source_id === journal && r.relationship === "cites")!;
    expect(cites).toMatchObject({ state: "bound", target_id: future.id });
    db.close();
  });
});

describe("the links table's rules", () => {
  const db = new Database(":memory:");
  initSchema(db);
  db.exec("INSERT INTO notes (id, content, created_at, updated_at) VALUES ('a', '', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'), ('b', '', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')");
  const insert = (over: Partial<Row>) => {
    const r: Row = {
      source_id: "a", via: "direct", relationship: "cites", written: "b", text_key: "b", state: "bound",
      target_id: "b", was_id: null, scope: null, bound_at: "2026-01-01T00:00:00Z", metadata: "{}", created_at: "2026-01-01T00:00:00Z",
      ...over,
    };
    db.prepare(
      "INSERT INTO links (source_id, via, relationship, written, text_key, state, target_id, was_id, scope, bound_at, metadata, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(r.source_id, r.via, r.relationship, r.written, r.text_key, r.state, r.target_id, r.was_id, r.scope, r.bound_at, r.metadata, r.created_at);
  };
  const refused = (over: Partial<Row>, constraint: string) => {
    expect(() => insert(over)).toThrow(new RegExp(constraint));
  };

  test("each named CHECK refuses what breaks it", () => {
    refused({ via: "elsewhere" }, "links_via");
    refused({ state: "pending" }, "links_state");
    refused({ state: "bound", target_id: null }, "links_bound");
    refused({ state: "bound", bound_at: null }, "links_bound");
    refused({ state: "missing", target_id: "b", bound_at: null }, "links_bound");
    refused({ state: "orphaned", target_id: null, bound_at: null, was_id: null }, "links_orphaned");
    refused({ state: "missing", target_id: null, bound_at: null, was_id: "b" }, "links_orphaned");
    refused({ state: "external", target_id: null, bound_at: null, scope: "key:x", text_key: "https://x" }, "links_external");
  });

  test("the five states each hold a good row", () => {
    insert({});
    insert({ text_key: "m", written: "m", state: "missing", target_id: null, bound_at: null });
    insert({ text_key: "x", written: "x", state: "ambiguous", target_id: null, bound_at: null });
    insert({ text_key: "o", written: "o", state: "orphaned", target_id: null, bound_at: null, was_id: "gone" });
    insert({ text_key: "https://example.com", written: "https://example.com", state: "external", target_id: null, bound_at: null });
    expect((db.prepare("SELECT COUNT(DISTINCT state) AS n FROM links").get() as { n: number }).n).toBe(5);
  });

  test("a record's delete orphans the links pointing at it (the trigger), and its own rows go with it", () => {
    db.exec("INSERT INTO notes (id, content, created_at, updated_at) VALUES ('c', '', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')");
    insert({ source_id: "c", target_id: "a", written: "a", text_key: "a" });
    db.exec("DELETE FROM notes WHERE id = 'b'");
    expect(db.prepare("SELECT state, target_id, was_id, bound_at FROM links WHERE source_id = 'a' AND text_key = 'b'").get())
      .toEqual({ state: "orphaned", target_id: null, was_id: "b", bound_at: null });
    db.exec("DELETE FROM notes WHERE id = 'c'");
    expect(db.prepare("SELECT COUNT(*) AS n FROM links WHERE source_id = 'c'").get()).toEqual({ n: 0 });
  });
});

describe("every link lookup uses its index (EXPLAIN QUERY PLAN)", () => {
  const db = new Database(":memory:");
  initSchema(db);
  const plan = (sql: string, ...params: unknown[]): string =>
    (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...(params as [])) as { detail: string }[]).map((r) => r.detail).join(" | ");

  test("outbound: the primary key", () => {
    expect(plan("SELECT * FROM links WHERE source_id = ?", "a")).toMatch(/SEARCH links USING (INDEX sqlite_autoindex_links_1|PRIMARY KEY) \(source_id=\?/);
    expect(plan("SELECT * FROM links WHERE source_id = ? AND via = ? AND relationship = ? AND text_key = ?", "a", "body", "wikilink", "x"))
      .toMatch(/USING INDEX sqlite_autoindex_links_1 \(source_id=\? AND via=\? AND relationship=\? AND text_key=\?\)/);
  });
  test("inbound: links_in", () => {
    expect(plan("SELECT * FROM links WHERE target_id = ?", "a")).toMatch(/SEARCH links USING INDEX links_in \(target_id=\?\)/);
    expect(plan("SELECT * FROM links WHERE target_id = ? AND relationship = ?", "a", "r")).toMatch(/links_in \(target_id=\? AND relationship=\?\)/);
  });
  test("by words, never an external row: links_by_words", () => {
    expect(plan("SELECT * FROM links WHERE state <> 'external' AND text_key IN (?, ?) AND state IN ('missing', 'orphaned')", "a", "b"))
      .toMatch(/USING INDEX links_by_words \(text_key=\?/);
    expect(plan("SELECT * FROM links WHERE state <> 'external' AND text_key IN (?) AND state = 'ambiguous'", "a"))
      .toMatch(/USING INDEX links_by_words \(text_key=\?/);
  });
  test("reverse lookup by an external URI: links_ext", () => {
    expect(plan("SELECT source_id FROM links WHERE state = 'external' AND text_key = ?", "https://x"))
      .toMatch(/USING (COVERING )?INDEX links_ext \(text_key=\?\)/);
    expect(plan("SELECT source_id FROM links WHERE state = 'external' AND text_key = ? AND relationship = ?", "https://x", "r"))
      .toMatch(/links_ext \(text_key=\? AND relationship=\?\)/);
  });
  test("the reply reads (include_links) walk the primary key outward and links_in inward", () => {
    expect(plan("SELECT via, relationship, target_id FROM links WHERE source_id = ? AND (target_id IS NOT NULL OR state = 'external') LIMIT ?", "a", 10))
      .toMatch(/USING INDEX sqlite_autoindex_links_1 \(source_id=\?\)/);
    expect(plan("SELECT via, relationship, source_id FROM links WHERE target_id = ? LIMIT ?", "a", 10)).toMatch(/USING INDEX links_in \(target_id=\?\)/);
  });
  test("query-notes {href}: the reverse lookup of a link out uses links_ext", () => {
    expect(plan("SELECT n.id FROM notes n WHERE n.id IN (SELECT lx.source_id FROM links lx WHERE lx.state = 'external' AND lx.text_key = ?)", "https://x"))
      .toMatch(/links_ext \(text_key=\?\)/);
  });
  test("orphans of a restored record: links_by_was", () => {
    expect(plan("SELECT * FROM links WHERE was_id = ? AND state = 'orphaned'", "a")).toMatch(/USING INDEX links_by_was \(was_id=\?\)/);
  });
  test("the walks' frontier queries use the primary key and links_in", () => {
    expect(plan("SELECT source_id AS f, target_id AS o, relationship FROM links WHERE source_id IN (?, ?) AND target_id IS NOT NULL", "a", "b"))
      .toMatch(/USING INDEX sqlite_autoindex_links_1 \(source_id=\?\)/);
    expect(plan("SELECT target_id AS f, source_id AS o, relationship FROM links WHERE target_id IN (?, ?) AND target_id IS NOT NULL", "a", "b"))
      .toMatch(/USING INDEX links_in \(target_id=\?\)/);
  });
});

describe("D7: a deleted record's links come back with it", () => {
  test("its direct, body and field links return with metadata and scope; links pointing at it heal", async () => {
    const db = new Database(":memory:");
    const store = new SqliteStore(db);
    await store.upsertTagSchema("project", { fields: { lead: { type: "reference" } } });
    const ada = await store.createNote("Ada.", { path: "People/Ada", ...own });
    const grace = await store.createNote("Grace.", { path: "People/Grace", ...own });
    const doc = await store.createNote("About [[People/Grace]] and [site](https://example.com).", {
      path: "Projects/Doc", tags: ["project"], metadata: { lead: "People/Ada" }, ...own,
    });
    const { addDirectLink } = await import("./wikilinks.ts");
    addDirectLink(db, doc.id, { target: ada.id, relationship: "credits", metadata: { role: "author" } });
    addDirectLink(db, doc.id, { target: "People/Later", relationship: "cites", metadata: { page: 4 } });
    addDirectLink(db, doc.id, { href: "https://example.net/paper", relationship: "cites", label: "Paper" });
    // Someone else points at the doc.
    const other = await store.createNote("See [[Projects/Doc]].", { path: "Other", ...own });
    addDirectLink(db, ada.id, { target: doc.id, relationship: "wrote" });
    const before = rows(db).filter((r) => r.source_id === doc.id).map(({ created_at, bound_at, ...r }) => r);
    expect(before.length).toBe(6);

    await store.deleteNote(doc.id, own);
    expect(rows(db).filter((r) => r.source_id === doc.id)).toEqual([]);
    // Inbound links are orphaned, remembering the doc.
    const inbound = rows(db).filter((r) => r.was_id === doc.id);
    expect(inbound.map((r) => [r.source_id, r.state]).sort()).toEqual([[ada.id, "orphaned"], [other.id, "orphaned"]].sort());
    // The delete version keeps the outgoing links; a version read never shows them.
    const saved = db.prepare("SELECT links FROM note_versions WHERE note_id = ? AND op = 'delete'").get(doc.id) as { links: string };
    // Six links, and (T-797 M3) one entry no link reader takes: the record's types and plain tags.
    const savedEntries = JSON.parse(saved.links) as { via: string }[];
    expect(savedEntries.filter((e) => e.via !== "membership")).toHaveLength(6);
    expect(savedEntries.filter((e) => e.via === "membership")).toHaveLength(1);
    const versions = await store.listNoteVersions(doc.id, { limit: 10 });
    expect(JSON.stringify(versions)).not.toContain("credits");

    const tomb = db.prepare("SELECT version_ix FROM note_versions WHERE note_id = ? AND op = 'delete'").get(doc.id) as { version_ix: number };
    await store.restoreNoteVersion(doc.id, tomb.version_ix, own);
    const after = rows(db).filter((r) => r.source_id === doc.id).map(({ created_at, bound_at, ...r }) => r);
    expect(after).toEqual(before);
    expect(rows(db).filter((r) => r.target_id === doc.id).map((r) => r.source_id).sort()).toEqual([ada.id, other.id].sort());
    expect(rows(db).filter((r) => r.state === "orphaned")).toEqual([]);
    expect(grace.id).toBeTruthy();
    db.close();
  });

  test("restoring a record puts a narrow key's body link back in that key's view, not the restorer's", async () => {
    const db = new Database(":memory:");
    const store = new SqliteStore(db);
    const scope = 'view:{"tags":["work"],"pin":null}';
    const work = (id: string) => getNoteTags(db, id).includes("work");
    setLinkScopeResolver(db, (s) => (s === scope ? work : null));
    await store.createNote("secret", { path: "Secret", tags: ["personal"], ...own });
    const n = await store.createNote("see [[Secret]]", { path: "Work/N", tags: ["work"], linkVisible: work, linkScope: scope, ...own });
    expect(rows(db).filter((r) => r.source_id === n.id)).toEqual([expect.objectContaining({ state: "missing", scope })]);
    await store.deleteNote(n.id, own);
    const tomb = db.prepare("SELECT version_ix FROM note_versions WHERE note_id = ? AND op = 'delete'").get(n.id) as { version_ix: number };
    await store.restoreNoteVersion(n.id, tomb.version_ix, own); // an unscoped restorer: the text binds in its view
    expect(rows(db).filter((r) => r.source_id === n.id)).toEqual([expect.objectContaining({ state: "missing", target_id: null, scope })]);
    setLinkScopeResolver(db, null);
    db.close();
  });

  test("an orphan whose words turn ambiguous still heals when its record is restored", async () => {
    const db = new Database(":memory:");
    const store = new SqliteStore(db);
    const x = await store.createNote("# Ada\nx", { path: "X", ...own });
    const n = await store.createNote("see [[Ada]]", { path: "N", ...own });
    await store.deleteNote(x.id, own);
    expect(rows(db).filter((r) => r.source_id === n.id)).toEqual([expect.objectContaining({ state: "orphaned", was_id: x.id })]);
    // Two records come to be named "Ada" with no heal in between (as a scoped orphan sees two visible ones).
    const y = await store.createNote("# Bob\ny", { path: "Y", ...own });
    const z = await store.createNote("# Bob\nz", { path: "Z", ...own });
    db.prepare("UPDATE notes SET path = ? WHERE id = ?").run("Y/Ada", y.id);
    db.prepare("UPDATE notes SET path = ? WHERE id = ?").run("Z/Ada", z.id);
    await store.updateNote(n.id, { content: "see [[Ada]] again" }, own);
    expect(rows(db).filter((r) => r.source_id === n.id)).toEqual([expect.objectContaining({ was_id: x.id })]);
    const tomb = db.prepare("SELECT version_ix FROM note_versions WHERE note_id = ? AND op = 'delete'").get(x.id) as { version_ix: number };
    await store.restoreNoteVersion(x.id, tomb.version_ix, own);
    expect(rows(db).filter((r) => r.source_id === n.id)).toEqual([expect.objectContaining({ state: "bound", target_id: x.id })]);
    db.close();
  });

  test("re-adding a direct link whose words turned ambiguous leaves the orphan healable", async () => {
    const db = new Database(":memory:");
    const store = new SqliteStore(db);
    const x = await store.createNote("# Ada\nx", { path: "Ada", ...own });
    const a = await store.createNote("a", { path: "A", ...own });
    addDirectLink(db, a.id, { target: "Ada", relationship: "knows" });
    await store.deleteNote(x.id, own);
    const y = await store.createNote("y", { path: "Y", ...own });
    const z = await store.createNote("z", { path: "Z", ...own });
    db.prepare("UPDATE notes SET path = ? WHERE id = ?").run("Y/Ada", y.id);
    db.prepare("UPDATE notes SET path = ? WHERE id = ?").run("Z/Ada", z.id);
    expect(addDirectLink(db, a.id, { target: "Ada", relationship: "knows" })).toEqual({ status: "queued" });
    expect(rows(db).filter((r) => r.source_id === a.id)).toEqual([expect.objectContaining({ state: "orphaned", was_id: x.id })]);
    const tomb = db.prepare("SELECT version_ix FROM note_versions WHERE note_id = ? AND op = 'delete'").get(x.id) as { version_ix: number };
    await store.restoreNoteVersion(x.id, tomb.version_ix, own);
    expect(rows(db).filter((r) => r.source_id === a.id)).toEqual([expect.objectContaining({ state: "bound", target_id: x.id })]);
    db.close();
  });

  test("adding a link whose words are bound to another record answers with the record it holds", async () => {
    const db = new Database(":memory:");
    const store = new SqliteStore(db);
    const x = await store.createNote("# Ada\nx", { path: "People/Ada", ...own });
    const a = await store.createNote("a", { path: "A", ...own });
    expect(addDirectLink(db, a.id, { target: "Ada", relationship: "knows" })).toEqual({ status: "resolved", note_id: x.id });
    await store.updateNote(x.id, { content: "# Ada Lovelace\nx", path: "People/Lovelace" }, own);
    await store.createNote("# Ada\ny", { path: "Other/Ada", ...own });
    expect(addDirectLink(db, a.id, { target: "Ada", relationship: "knows" })).toEqual({ status: "resolved", note_id: x.id });
    db.close();
  });

  test("a restore never binds a scoped row to a record its key can't see", async () => {
    const db = new Database(":memory:");
    const store = new SqliteStore(db);
    const hidden = await store.createNote("Secret.", { path: "Hidden", ...own });
    const src = await store.createNote("Mine.", { path: "Mine", ...own });
    const { addDirectLink, setLinkScopeResolver } = await import("./wikilinks.ts");
    // A narrow key wrote a link it could see then; by the restore it can't see the target any more.
    setLinkScopeResolver(db, (scope) => (scope === "key:narrow" ? (id: string) => id !== hidden.id : null));
    addDirectLink(db, src.id, { target: "Hidden", relationship: "cites" }, { visible: () => true, scope: "key:narrow" });
    expect(rows(db).find((r) => r.source_id === src.id)).toMatchObject({ state: "bound", scope: "key:narrow" });
    await store.deleteNote(src.id, own);
    const tomb = db.prepare("SELECT version_ix FROM note_versions WHERE note_id = ? AND op = 'delete'").get(src.id) as { version_ix: number };
    await store.restoreNoteVersion(src.id, tomb.version_ix, own);
    expect(rows(db).find((r) => r.source_id === src.id)).toMatchObject({ state: "missing", target_id: null, scope: "key:narrow" });
    // With no resolver the key can't be placed: the row stays frozen, unbound, by every sweep.
    setLinkScopeResolver(db, null);
    expect(resolveUnresolvedWikilinks(db, "Hidden", hidden.id)).toBe(0);
    db.close();
  });
});
