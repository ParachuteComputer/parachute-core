/**
 * Regression tests for T-668 (P0-1): Schema 32 -> 35 migration under Cloudflare
 * Durable Object SQLite semantics, where `PRAGMA foreign_keys = ON` cannot be
 * disabled (`PRAGMA foreign_keys = OFF` is ignored or rejected).
 *
 * Before the fix, `migrateToV34` created `_note_tags_v34` with
 * `tag_name REFERENCES tags(name)` pointing at the OLD `tags` table, populated
 * it, and then ran `DROP TABLE tags`. With `PRAGMA foreign_keys = ON` still
 * enforced, SQLite threw `FOREIGN KEY constraint failed` whenever any note
 * carried a plain tag, rolling back the migration and leaving the vault stuck
 * at schema 32.
 */
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { initSchema, SCHEMA_VERSION } from "./schema.js";

const PRAGMA_FK_OFF_RE = /\bPRAGMA\s+foreign_keys\s*=\s*(?:0|OFF|FALSE|NO)\b/i;

/**
 * Wrap a bun:sqlite Database so `PRAGMA foreign_keys = ON` is locked on and
 * any attempt to turn foreign keys OFF is either silently ignored or throws —
 * matching Cloudflare Durable Object SQLite semantics.
 */
function lockForeignKeysOn(db: Database, mode: "ignore" | "throw" = "ignore"): Database {
  db.exec("PRAGMA foreign_keys = ON");

  const origExec = db.exec.bind(db);
  const origRun = db.run.bind(db);
  const origPrepare = db.prepare.bind(db);

  (db as unknown as { exec: typeof db.exec }).exec = ((sql: string) => {
    if (PRAGMA_FK_OFF_RE.test(sql)) {
      if (mode === "throw") {
        throw new Error("not authorized: PRAGMA foreign_keys = OFF is disallowed");
      }
      return db;
    }
    return origExec(sql);
  }) as typeof db.exec;

  (db as unknown as { run: typeof db.run }).run = ((sql: string, ...args: unknown[]) => {
    if (PRAGMA_FK_OFF_RE.test(sql)) {
      if (mode === "throw") {
        throw new Error("not authorized: PRAGMA foreign_keys = OFF is disallowed");
      }
      return { changes: 0, lastInsertRowid: 0 };
    }
    return (origRun as (...a: unknown[]) => unknown)(sql, ...args);
  }) as typeof db.run;

  (db as unknown as { prepare: typeof db.prepare }).prepare = ((sql: string, ...args: unknown[]) => {
    if (PRAGMA_FK_OFF_RE.test(sql)) {
      if (mode === "throw") {
        throw new Error("not authorized: PRAGMA foreign_keys = OFF is disallowed");
      }
      return origPrepare("SELECT 1 WHERE 0");
    }
    return (origPrepare as (...a: unknown[]) => unknown)(sql, ...args);
  }) as typeof db.prepare;

  return db;
}

function sha256Hex(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

function seedRealisticSchema32Vault(db: Database) {
  const ts = "2026-12-09T11:00:00.000Z";
  const tsMs = Date.parse(ts);

  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE notes (
      id TEXT PRIMARY KEY,
      content TEXT DEFAULT '',
      path TEXT,
      metadata TEXT DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT,
      extension TEXT NOT NULL DEFAULT 'md',
      created_by TEXT,
      created_via TEXT,
      last_updated_by TEXT,
      last_updated_via TEXT,
      updated_at_ms INTEGER,
      "meta_prep_minutes" INTEGER GENERATED ALWAYS AS (json_extract(metadata, '$."prep_minutes"')) VIRTUAL
    );
    CREATE INDEX idx_notes_meta_prep_minutes ON notes("meta_prep_minutes");
    CREATE TABLE tags (
      name TEXT PRIMARY KEY,
      description TEXT,
      fields TEXT,
      relationships TEXT,
      parent_names TEXT,
      created_at TEXT,
      updated_at TEXT,
      kind TEXT,
      created_by TEXT,
      created_via TEXT
    );
    CREATE TABLE note_tags (
      note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
      tag_name TEXT NOT NULL REFERENCES tags(name),
      PRIMARY KEY (note_id, tag_name)
    );
    CREATE TABLE attachments (
      id TEXT PRIMARY KEY,
      note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
      path TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      metadata TEXT DEFAULT '{}',
      created_at TEXT NOT NULL
    );
    CREATE TABLE links (
      source_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
      target_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
      relationship TEXT NOT NULL,
      metadata TEXT DEFAULT '{}',
      created_at TEXT NOT NULL,
      UNIQUE(source_id, target_id, relationship)
    );
    CREATE TABLE unresolved_wikilinks (
      source_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
      target_path TEXT NOT NULL COLLATE NOCASE,
      relationship TEXT NOT NULL DEFAULT 'wikilink',
      PRIMARY KEY (source_id, target_path, relationship)
    );
    CREATE TABLE ambiguous_wikilinks (
      source_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
      target_path TEXT NOT NULL COLLATE NOCASE,
      relationship TEXT NOT NULL DEFAULT 'wikilink',
      PRIMARY KEY (source_id, target_path, relationship)
    );
    CREATE TABLE note_blobs (
      hash TEXT PRIMARY KEY,
      content TEXT NOT NULL,
      byte_size INTEGER NOT NULL,
      encoding TEXT,
      delta_of TEXT REFERENCES note_blobs(hash)
    );
    CREATE TABLE note_versions (
      note_id TEXT NOT NULL,
      version_ix INTEGER NOT NULL,
      content_hash TEXT REFERENCES note_blobs(hash),
      path TEXT,
      metadata TEXT,
      extension TEXT,
      superseded_at TEXT NOT NULL,
      actor TEXT,
      via TEXT,
      via_kind TEXT,
      op TEXT NOT NULL,
      content_len INTEGER NOT NULL,
      encoding TEXT,
      created_at TEXT,
      PRIMARY KEY (note_id, version_ix)
    );
    CREATE TABLE indexed_fields (
      field TEXT PRIMARY KEY,
      sqlite_type TEXT NOT NULL,
      declarer_tags TEXT NOT NULL DEFAULT '[]'
    );
    CREATE TABLE schema_version (
      version INTEGER PRIMARY KEY,
      applied_at TEXT NOT NULL
    );
    CREATE TABLE notes_field_text (
      note_id TEXT PRIMARY KEY,
      text TEXT NOT NULL
    ) WITHOUT ROWID;
    CREATE TABLE history_compact_state (
      note_id TEXT PRIMARY KEY, versions INTEGER NOT NULL, stored INTEGER NOT NULL,
      live INTEGER NOT NULL, refused INTEGER NOT NULL DEFAULT 0, refreshed_at INTEGER NOT NULL
    );
    CREATE TABLE key_names (via TEXT PRIMARY KEY, name TEXT, kind TEXT, seen_at TEXT NOT NULL);
    CREATE VIEW notes_fts_source AS
      SELECT n.rowid AS rid, COALESCE(n.path, '') AS path, n.content AS content, COALESCE(f.text, '') AS fields
      FROM notes n LEFT JOIN notes_field_text f ON f.note_id = n.id;
    CREATE VIRTUAL TABLE notes_fts USING fts5(
      path,
      content,
      fields,
      content='notes_fts_source',
      content_rowid='rid',
      tokenize='porter unicode61'
    );
    CREATE TRIGGER notes_fts_insert AFTER INSERT ON notes BEGIN
      DELETE FROM notes_field_text WHERE note_id = new.id;
      INSERT INTO notes_field_text(note_id, text) SELECT new.id, t FROM (SELECT COALESCE(CASE WHEN json_valid(new.metadata) THEN (SELECT group_concat(CASE type WHEN 'true' THEN 'true' WHEN 'false' THEN 'false' ELSE value END, ' ') FROM json_tree(new.metadata) WHERE type NOT IN ('object', 'array')) END, '') AS t) WHERE t <> '';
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
      INSERT OR REPLACE INTO notes_field_text(note_id, text) SELECT new.id, t FROM (SELECT COALESCE(CASE WHEN json_valid(new.metadata) THEN (SELECT group_concat(CASE type WHEN 'true' THEN 'true' WHEN 'false' THEN 'false' ELSE value END, ' ') FROM json_tree(new.metadata) WHERE type NOT IN ('object', 'array')) END, '') AS t) WHERE t <> '';
      INSERT INTO notes_fts(rowid, path, content, fields) VALUES (new.rowid, COALESCE(new.path, ''), new.content, COALESCE((SELECT text FROM notes_field_text WHERE note_id = new.id), ''));
    END;
    INSERT INTO schema_version (version, applied_at) VALUES (32, '${ts}');
  `);

  const tags: Array<[string, string | null, string | null, string | null, string | null]> = [
    ["recipe", "Cooking recipes", JSON.stringify({ prep_minutes: { type: "integer", indexed: true }, difficulty: { type: "string", enum: ["easy", "medium", "hard"] } }), null, "type"],
    ["area", "Areas of focus", null, null, "type"],
    ["project", "Active projects", JSON.stringify({ lead: { type: "reference" } }), JSON.stringify(["area"]), "type"],
    ["journal", "Daily journal", null, null, "tag"],
    ["pinned", "Pinned items", null, null, "tag"],
    ["unused-tag", "Unused plain tag", null, null, "tag"],
    ["skill", "Vault skills", null, null, "type"],
    ["team-skill", "Team writing skills", null, JSON.stringify(["skill"]), "type"],
    ["applet", null, null, null, "tag"],
    ["parachute-settings", null, null, null, "tag"],
    ["parachute-bundle", null, null, null, "tag"],
  ];
  const insTag = db.prepare(
    "INSERT INTO tags (name, description, fields, parent_names, kind, created_at, updated_at, created_by, created_via) VALUES (?, ?, ?, ?, ?, ?, ?, 'owner-1', 'key:app')",
  );
  for (const [name, desc, fields, parents, kind] of tags) {
    insTag.run(name, desc, fields, parents, kind, ts, ts);
  }
  db.exec("INSERT INTO indexed_fields (field, sqlite_type, declarer_tags) VALUES ('prep_minutes', 'INTEGER', '[\"recipe\"]')");

  const IDS = {
    applet: "01FK0000000000000000000001",
    settings: "01FK0000000000000000000002",
    bundle: "01FK0000000000000000000003",
    recipe: "01FK0000000000000000000004",
    project: "01FK0000000000000000000005",
    journal: "01FK0000000000000000000006",
    dupA: "01FK0000000000000000000007",
    dupB: "01FK0000000000000000000008",
    skill: "01FK0000000000000000000009",
    subSkill: "01FK0000000000000000000010",
  };

  const insNote = db.prepare(
    `INSERT INTO notes (id, path, extension, content, metadata, created_at, updated_at, updated_at_ms, created_by, created_via, last_updated_by, last_updated_via)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'owner-1', 'key:app', 'owner-1', 'key:app')`,
  );

  insNote.run(
    IDS.applet,
    "Parachute/Applets/Budget",
    "tsx",
    "export default function Budget() { return null; }",
    JSON.stringify({
      applet: {
        contract: 2,
        id: "budget",
        name: "Budget",
        glyph: "wallet",
        access: [{ vault: "here", allow: [{ path: "Recipes/", verbs: ["read"] }] }],
      },
      custom_keep: "yes",
    }),
    ts, ts, tsMs,
  );
  insNote.run(
    IDS.settings,
    "Parachute/Settings",
    "md",
    "Parachute app settings.",
    JSON.stringify({ parachute: { contract: 1, bar: ["Vault", "Capture"] } }),
    ts, ts, tsMs,
  );
  insNote.run(
    IDS.bundle,
    "Parachute/Bundles/main",
    "md",
    "Main setup.",
    JSON.stringify({ bundle: { contract: 1, id: "main", name: "Main" } }),
    ts, ts, tsMs,
  );
  insNote.run(
    IDS.recipe,
    "Recipes/Pasta",
    "md",
    "# Pasta\nBoil water and add salt.",
    JSON.stringify({ prep_minutes: 15, difficulty: "easy" }),
    ts, ts, tsMs,
  );
  insNote.run(
    IDS.project,
    "Projects/Kitchen",
    "md",
    "# Kitchen\nRedesign kitchen workflow.",
    JSON.stringify({ lead: "Recipes/Pasta" }),
    ts, ts, tsMs,
  );
  insNote.run(
    IDS.journal,
    "Journal/2026-12-09",
    "md",
    "Made [[Recipes/Pasta]] today. Next up [[Future Dish]] and [[Shared]]. Reference: [Parachute](https://parachute.computer).",
    JSON.stringify({ mood: "happy" }),
    ts, ts, tsMs,
  );
  insNote.run(IDS.dupA, "FolderA/Shared", "md", "Shared A", "{}", ts, ts, tsMs);
  insNote.run(IDS.dupB, "FolderB/Shared", "md", "Shared B", "{}", ts, ts, tsMs);
  insNote.run(IDS.skill, "Skills/Cook", "md", "Always check salt.", JSON.stringify({ description: "Cooking guide" }), ts, ts, tsMs);
  insNote.run(IDS.subSkill, "Skills/Team", "md", "Use plain sentences.", JSON.stringify({ description: "Team voice" }), ts, ts, tsMs);

  const insNoteTag = db.prepare("INSERT INTO note_tags (note_id, tag_name) VALUES (?, ?)");
  const memberships: Array<[string, string]> = [
    [IDS.applet, "applet"],
    [IDS.settings, "parachute-settings"],
    [IDS.bundle, "parachute-bundle"],
    [IDS.recipe, "recipe"],
    [IDS.recipe, "pinned"],
    [IDS.project, "project"],
    [IDS.journal, "journal"],
    [IDS.journal, "pinned"],
    [IDS.skill, "skill"],
    [IDS.subSkill, "team-skill"],
  ];
  for (const [nid, tname] of memberships) {
    insNoteTag.run(nid, tname);
  }

  // Links: bound wikilink, reference-field link, direct link, unresolved, ambiguous
  db.prepare("INSERT INTO links (source_id, target_id, relationship, metadata, created_at) VALUES (?, ?, 'wikilink', '{}', ?)").run(IDS.journal, IDS.recipe, ts);
  db.prepare("INSERT INTO links (source_id, target_id, relationship, metadata, created_at) VALUES (?, ?, 'lead', '{}', ?)").run(IDS.project, IDS.recipe, ts);
  db.prepare("INSERT INTO links (source_id, target_id, relationship, metadata, created_at) VALUES (?, ?, 'inspired-by', '{\"note\":\"classic\"}', ?)").run(IDS.project, IDS.journal, ts);
  db.prepare("INSERT INTO unresolved_wikilinks (source_id, target_path, relationship) VALUES (?, 'Future Dish', 'wikilink')").run(IDS.journal);
  db.prepare("INSERT INTO ambiguous_wikilinks (source_id, target_path, relationship) VALUES (?, 'Shared', 'wikilink')").run(IDS.journal);

  // Version history (2 prior versions on Recipes/Pasta)
  const v0Body = "# Pasta v0\nJust water.";
  const v1Body = "# Pasta v1\nBoil water.";
  const h0 = sha256Hex(v0Body);
  const h1 = sha256Hex(v1Body);
  db.prepare("INSERT INTO note_blobs (hash, content, byte_size, encoding, delta_of) VALUES (?, ?, ?, NULL, NULL)").run(h0, v0Body, v0Body.length);
  db.prepare("INSERT INTO note_blobs (hash, content, byte_size, encoding, delta_of) VALUES (?, ?, ?, NULL, NULL)").run(h1, v1Body, v1Body.length);
  db.prepare(
    `INSERT INTO note_versions (note_id, version_ix, content_hash, path, metadata, extension, superseded_at, actor, via, via_kind, op, content_len, encoding, created_at)
     VALUES (?, 0, ?, 'Recipes/Pasta', '{"prep_minutes":10,"difficulty":"easy"}', 'md', '2026-12-08T10:00:00.000Z', 'owner-1', 'key:app', 'person', 'update', ?, NULL, '2026-12-08T09:00:00.000Z')`,
  ).run(IDS.recipe, h0, v0Body.length);
  db.prepare(
    `INSERT INTO note_versions (note_id, version_ix, content_hash, path, metadata, extension, superseded_at, actor, via, via_kind, op, content_len, encoding, created_at)
     VALUES (?, 1, ?, 'Recipes/Pasta', '{"prep_minutes":12,"difficulty":"easy"}', 'md', '2026-12-09T09:00:00.000Z', 'owner-1', 'key:app', 'person', 'update', ?, NULL, '2026-12-08T09:00:00.000Z')`,
  ).run(IDS.recipe, h1, v1Body.length);

  // Attachment row
  db.prepare(
    "INSERT INTO attachments (id, note_id, path, mime_type, metadata, created_at) VALUES ('01ATT000000000000000000001', ?, '2026-12-09/pasta.txt', 'text/plain', '{\"original_name\":\"pasta.txt\",\"size\":35}', ?)",
  ).run(IDS.journal, ts);

  db.prepare("INSERT INTO key_names (via, name, kind, seen_at) VALUES ('key:app', 'Parachute', 'person', ?)").run(ts);

  return { IDS };
}

describe("T-668: Schema 32 -> 35 migration with locked PRAGMA foreign_keys = ON (Cloudflare DO SQLite)", () => {
  for (const mode of ["ignore", "throw"] as const) {
    test(`migrates realistic Schema 32 vault cleanly when PRAGMA foreign_keys = OFF is ${mode === "ignore" ? "ignored" : "rejected"}`, () => {
      const db = new Database(":memory:");
      const { IDS } = seedRealisticSchema32Vault(db);
      lockForeignKeysOn(db, mode);

      // Confirm FK enforcement is on before migration
      expect((db.prepare("PRAGMA foreign_keys").get() as { foreign_keys: number }).foreign_keys).toBe(1);

      initSchema(db);

      // FK enforcement stayed on, schema reached v35, zero FK violations
      expect((db.prepare("PRAGMA foreign_keys").get() as { foreign_keys: number }).foreign_keys).toBe(1);
      expect((db.prepare("SELECT MAX(version) AS v FROM schema_version").get() as { v: number }).v).toBe(SCHEMA_VERSION);
      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);

      // All 10 notes preserved
      expect((db.prepare("SELECT COUNT(*) AS n FROM notes").get() as { n: number }).n).toBe(10);

      // Plain tags preserved in slim `tags` and `note_tags`
      const tagCols = (db.prepare("PRAGMA table_info(tags)").all() as { name: string }[]).map((c) => c.name);
      expect(tagCols).toEqual(["name", "description", "created_at", "updated_at", "created_by", "created_via"]);
      const plainTagNames = (db.prepare("SELECT name FROM tags ORDER BY name").all() as { name: string }[]).map((r) => r.name);
      expect(plainTagNames).toEqual(["journal", "pinned", "unused-tag"]);

      const noteTagPairs = db.prepare("SELECT note_id, tag_name FROM note_tags ORDER BY note_id, tag_name").all();
      expect(noteTagPairs).toEqual([
        { note_id: IDS.recipe, tag_name: "pinned" },
        { note_id: IDS.journal, tag_name: "journal" },
        { note_id: IDS.journal, tag_name: "pinned" },
      ]);

      // Structured types, parent-child hierarchy, skill subtypes, and built-in types preserved
      const userTypes = db
        .prepare("SELECT name, parents FROM types WHERE origin = 'user' ORDER BY name")
        .all() as { name: string; parents: string }[];
      expect(userTypes).toEqual([
        { name: "area", parents: "[]" },
        { name: "project", parents: '["area"]' },
        { name: "recipe", parents: "[]" },
        { name: "team-skill", parents: "[]" },
      ]);

      const recTypes = (id: string) =>
        (db.prepare("SELECT type_name FROM record_types WHERE note_id = ? ORDER BY type_name").all(id) as { type_name: string }[]).map(
          (r) => r.type_name,
        );
      expect(recTypes(IDS.applet)).toEqual(["parachute/applet"]);
      expect(recTypes(IDS.settings)).toEqual(["parachute/settings"]);
      expect(recTypes(IDS.bundle)).toEqual(["parachute/setup"]);
      expect(recTypes(IDS.recipe)).toEqual(["recipe"]);
      expect(recTypes(IDS.project)).toEqual(["project"]);
      expect(recTypes(IDS.skill)).toEqual(["parachute/skill"]);
      expect(recTypes(IDS.subSkill)).toEqual(["parachute/skill", "team-skill"]);

      // Unified v35 links table has bound, field, direct, missing, ambiguous, and external rows
      const links = db
        .prepare("SELECT source_id, via, relationship, state, target_id FROM links ORDER BY source_id, via, relationship, text_key")
        .all();
      expect(links).toEqual([
        { source_id: IDS.project, via: "direct", relationship: "inspired-by", state: "bound", target_id: IDS.journal },
        { source_id: IDS.project, via: "field", relationship: "lead", state: "bound", target_id: IDS.recipe },
        { source_id: IDS.journal, via: "body", relationship: "wikilink", state: "missing", target_id: null },
        { source_id: IDS.journal, via: "body", relationship: "wikilink", state: "external", target_id: null },
        { source_id: IDS.journal, via: "body", relationship: "wikilink", state: "bound", target_id: IDS.recipe },
        { source_id: IDS.journal, via: "body", relationship: "wikilink", state: "ambiguous", target_id: null },
      ]);

      // History and attachments intact
      expect((db.prepare("SELECT COUNT(*) AS n FROM note_blobs").get() as { n: number }).n).toBe(2);
      expect((db.prepare("SELECT COUNT(*) AS n FROM note_versions").get() as { n: number }).n).toBe(2);
      expect((db.prepare("SELECT COUNT(*) AS n FROM attachments").get() as { n: number }).n).toBe(1);

      // `note_tags` FK still enforced after migration (inserting an unknown tag fails),
      // and no temp tables remain.
      expect(
        db.prepare("SELECT name FROM sqlite_master WHERE name IN ('_tags_v34', '_note_tags_v34')").all(),
      ).toEqual([]);
      expect(() => {
        db.prepare("INSERT INTO note_tags (note_id, tag_name) VALUES (?, 'nonexistent-tag')").run(IDS.journal);
      }).toThrow(/FOREIGN KEY/i);

      // Deleting a note cascades its `note_tags` rows cleanly
      db.prepare("DELETE FROM notes WHERE id = ?").run(IDS.journal);
      expect(
        db.prepare("SELECT COUNT(*) AS n FROM note_tags WHERE note_id = ?").get(IDS.journal),
      ).toEqual({ n: 0 });
      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);

      // Second open is idempotent and stays FK-clean
      initSchema(db);
      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      db.close();
    });
  }

  test("handles orphaned pre-v34 note_tags rows cleanly with locked PRAGMA foreign_keys = ON", () => {
    const db = new Database(":memory:");
    const { IDS } = seedRealisticSchema32Vault(db);
    // Simulate historical pre-FK-enforcement orphan rows before locking FKs on
    db.exec("PRAGMA foreign_keys = OFF");
    db.prepare("INSERT INTO note_tags (note_id, tag_name) VALUES (?, 'orphan-tag')").run(IDS.journal);
    db.prepare("INSERT INTO note_tags (note_id, tag_name) VALUES ('01GONENOTE0000000000000001', 'journal')").run();
    lockForeignKeysOn(db, "throw");

    initSchema(db);

    expect((db.prepare("SELECT MAX(version) AS v FROM schema_version").get() as { v: number }).v).toBe(SCHEMA_VERSION);
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    // Orphaned tag_name on live note was healed into `tags` + kept in `note_tags`
    expect(db.prepare("SELECT name FROM tags WHERE name = 'orphan-tag'").get()).toEqual({ name: "orphan-tag" });
    expect(
      db.prepare("SELECT tag_name FROM note_tags WHERE note_id = ? AND tag_name = 'orphan-tag'").get(IDS.journal),
    ).toEqual({ tag_name: "orphan-tag" });
    // Orphaned note_id was dropped cleanly
    expect(
      db.prepare("SELECT 1 FROM note_tags WHERE note_id = '01GONENOTE0000000000000001'").get(),
    ).toBeNull();
    db.close();
  });

  test("migrates all three real 0.9.0 vault fixtures (home, studio, desk) with locked PRAGMA foreign_keys = ON", () => {
    const dir = join(import.meta.dir, "__fixtures__", "v33-vaults");
    // Row counts the migration produced on these fixtures before T-668, with foreign keys off on plain SQLite:
    // the FK-safe rebuild must give the same memberships, not only a clean foreign_key_check.
    const expected = {
      home: { note_tags: 5, record_types: 8, tags: 4, types: 21 },
      studio: { note_tags: 3, record_types: 13, tags: 2, types: 16 },
      desk: { note_tags: 2, record_types: 7, tags: 4, types: 16 },
    };
    const count = (db: Database, t: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n;
    for (const fixture of ["home", "studio", "desk"] as const) {
      const db = new Database(":memory:");
      db.exec(readFileSync(join(dir, `${fixture}.sql`), "utf8"));
      const beforeNoteCount = (db.prepare("SELECT COUNT(*) AS n FROM notes").get() as { n: number }).n;

      lockForeignKeysOn(db, "ignore");
      initSchema(db);

      expect((db.prepare("SELECT MAX(version) AS v FROM schema_version").get() as { v: number }).v).toBe(SCHEMA_VERSION);
      expect((db.prepare("SELECT COUNT(*) AS n FROM notes").get() as { n: number }).n).toBe(beforeNoteCount);
      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      expect({
        note_tags: count(db, "note_tags"),
        record_types: count(db, "record_types"),
        tags: count(db, "tags"),
        types: count(db, "types"),
      }).toEqual(expected[fixture]);
      db.close();
    }
  });
});
