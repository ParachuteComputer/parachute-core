// T-655 Phase 2: a rollback exports the notes that changed since the backup, links included (exportChanged). A
// schema 35 vault keeps links that reach no record (target_id NULL) in `links`, and can hold one link twice (in the
// text and by `links.add`); a schema 34 backup holds neither. Neither alone makes a note "changed".
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportChanged } from "./takeover.ts";

const NOTE = ["n1", "Plan", "see [[T]] and [[Nowhere]]", "{}", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z"];

function vault(home: string, links: string, rows: unknown[][]): void {
  const dir = join(home, "vault", "data", "v");
  mkdirSync(dir, { recursive: true });
  const db = new Database(join(dir, "vault.db"));
  db.run("CREATE TABLE notes (id TEXT PRIMARY KEY, path TEXT, content TEXT, metadata TEXT, created_at TEXT, updated_at TEXT)");
  db.run("CREATE TABLE note_tags (note_id TEXT, tag_name TEXT)");
  db.run(links);
  db.run("INSERT INTO notes VALUES (?, ?, ?, ?, ?, ?)", NOTE as any);
  db.run("INSERT INTO notes VALUES ('t1', 'T', 't', '{}', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')");
  for (const r of rows) db.run(`INSERT INTO links VALUES (${r.map(() => "?").join(", ")})`, r as any);
  db.close();
}

describe("exportChanged on a schema 35 home against a schema 34 backup", () => {
  test("a note whose links only gained a row for an unresolved [[link]] and a duplicate is not changed; a new link is", () => {
    const root = mkdtempSync(join(tmpdir(), "takeover-links35-"));
    try {
      const backupHome = join(root, "backup");
      vault(backupHome, "CREATE TABLE links (source_id TEXT, target_id TEXT, relationship TEXT)", [["n1", "t1", "wikilink"]]);
      const home = join(root, "home");
      vault(home, "CREATE TABLE links (source_id TEXT, via TEXT, relationship TEXT, text_key TEXT, state TEXT, target_id TEXT)", [
        ["n1", "body", "wikilink", "t", "bound", "t1"],
        ["n1", "direct", "wikilink", "t1", "bound", "t1"],
        ["n1", "body", "wikilink", "nowhere", "missing", null],
      ]);
      expect(exportChanged(home, backupHome, join(root, "out1"))).toBe(0);

      const db = new Database(join(home, "vault", "data", "v", "vault.db"));
      db.run("INSERT INTO links VALUES ('n1', 'direct', 'cites', 't1', 'bound', 't1')");
      db.close();
      expect(exportChanged(home, backupHome, join(root, "out2"))).toBe(1);
      const out = JSON.parse(readFileSync(join(root, "out2", "v.json"), "utf8"));
      expect(out.changed[0].links).toEqual([{ target_id: "t1", relationship: "cites" }, { target_id: "t1", relationship: "wikilink" }]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
