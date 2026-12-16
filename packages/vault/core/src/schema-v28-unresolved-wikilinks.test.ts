/**
 * Migration v27 → v28: fold the lazy unresolved_wikilinks relationship-column
 * self-heal into the versioned chain (vault#567 item 2).
 *
 * The interesting path is an EXISTING vault whose `unresolved_wikilinks`
 * table still has the pre-#555 2-column PK — not a fresh vault (those
 * create the 3-column table lazily, or never create it). Gating is the
 * load-bearing claim: a vault that never queued a dangling link must NOT
 * grow the table on open.
 */
import { describe, it, expect, beforeEach } from "bun:test";
import { Database } from "bun:sqlite";
import { initSchema, SCHEMA_VERSION } from "./schema.js";
import { SqliteStore } from "./store.js";
import { ensureRelationshipColumn } from "./wikilinks.js";

function hasTable(db: Database, name: string): boolean {
  return !!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(name);
}

function columnNames(db: Database, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
}

describe("SCHEMA_VERSION v28", () => {
  it("bumped SCHEMA_VERSION to at least 28 (unresolved_wikilinks heal is versioned)", () => {
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(28);
  });
});

describe("migrateToV28 — does NOT create unresolved_wikilinks on a vault that never needed it", () => {
  it("a fresh vault (no dangling links) still has no unresolved_wikilinks table after initSchema", () => {
    const db = new Database(":memory:");
    const store = new SqliteStore(db);
    expect(store).toBeDefined();
    expect(hasTable(db, "unresolved_wikilinks")).toBe(false);
    expect(
      (db.prepare("SELECT MAX(version) AS v FROM schema_version").get() as { v: number }).v,
    ).toBe(SCHEMA_VERSION);
  });
});

describe("migrateToV28 — heals a pre-#555 2-column table at boot", () => {
  let db: Database;
  let store: SqliteStore;
  let sourceId: string;

  beforeEach(async () => {
    db = new Database(":memory:");
    store = new SqliteStore(db);
    const src = await store.createNote("plain body, no wikilinks", { path: "src-note" });
    await store.createNote("plain target", { path: "Target A" });
    sourceId = src.id;
    db.exec(`
      CREATE TABLE unresolved_wikilinks (
        source_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
        target_path TEXT NOT NULL COLLATE NOCASE,
        PRIMARY KEY (source_id, target_path)
      )
    `);
    db.prepare("INSERT INTO unresolved_wikilinks (source_id, target_path) VALUES (?, ?)").run(
      src.id,
      "Target B",
    );
    db.prepare("INSERT INTO unresolved_wikilinks (source_id, target_path) VALUES (?, ?)").run(
      src.id,
      "Target A",
    );
    // A pre-#555 table belongs to a vault last opened before v28: say so, or initSchema skips the migrations.
    db.exec("DELETE FROM schema_version");
    db.prepare("INSERT INTO schema_version (version, applied_at) VALUES (?, ?)").run(27, "2020-01-01T00:00:00.000Z");
  });

  // Schema 35 then folds the healed table into `links` (missing body rows) and drops it, so what v28 promised is read
  // there: both pending rows kept, as wikilink rows of their source.
  const pending = () =>
    db.prepare(
      "SELECT source_id, written AS target_path, relationship FROM links WHERE state = 'missing' ORDER BY written",
    ).all() as { source_id: string; target_path: string; relationship: string }[];

  it("initSchema heals the pre-#555 rows as relationship='wikilink' and keeps them (folded into links at 35)", () => {
    expect(columnNames(db, "unresolved_wikilinks")).not.toContain("relationship");
    initSchema(db);
    expect(hasTable(db, "unresolved_wikilinks")).toBe(false);
    expect(hasTable(db, "unresolved_wikilinks_pre_v555")).toBe(false);
    const rows = pending();
    expect(rows.map((r) => r.target_path)).toEqual(["Target A", "Target B"]);
    expect(rows.every((r) => r.relationship === "wikilink")).toBe(true);
    expect(rows.every((r) => r.source_id === sourceId)).toBe(true);
    expect(
      (db.prepare("SELECT MAX(version) AS v FROM schema_version").get() as { v: number }).v,
    ).toBe(SCHEMA_VERSION);
  });

  it("is idempotent — a second initSchema neither throws nor duplicates rows", () => {
    initSchema(db);
    initSchema(db);
    expect(pending()).toHaveLength(2);
  });

  it("the heal is a no-op on a table that already has the column", () => {
    db.exec("DROP TABLE unresolved_wikilinks");
    db.exec(`CREATE TABLE unresolved_wikilinks (source_id TEXT NOT NULL, target_path TEXT NOT NULL COLLATE NOCASE,
      relationship TEXT NOT NULL DEFAULT 'wikilink', PRIMARY KEY (source_id, target_path, relationship))`);
    db.prepare("INSERT INTO unresolved_wikilinks VALUES (?, ?, ?)").run(sourceId, "Target C", "cites");
    const before = db.prepare("SELECT * FROM unresolved_wikilinks").all();
    ensureRelationshipColumn(db);
    expect(db.prepare("SELECT * FROM unresolved_wikilinks").all()).toEqual(before);
  });
});
