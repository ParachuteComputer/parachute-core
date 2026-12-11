/**
 * T-700 F10: saving a note with `[[links]]` to pages not written yet read the body of every note in the vault, once
 * per such link. Each link that missed on path and basename fell to the H1-title fallback, which loaded
 * `id, path, content` of every note and matched the first heading in JS; the basename step before it read every
 * path too. An editor that autosaves every 800 ms paid that on each save (260-760 ms per link at 50,000 notes).
 *
 * Now both steps ask the search index (`notes_fts`) for the target's words and check the few notes it returns. These
 * tests hold that a save reads no note it doesn't need (no statement SCANs `notes`), that it is fast on a
 * 5,000-note vault, and that both steps give exactly what the all-notes lookup gives (the import's in-memory index,
 * `withTitleIndex`, is that lookup: it reads every note and answers the old SQL's way).
 *
 * RED without the fix: make `ftsCandidates` in notes.ts return null and the first two tests fail (the plan shows
 * `SCAN notes`, and a save takes ~20 ms here instead of under 1 ms).
 */
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStore } from "./store.ts";
import { findNotesByBasename, findNotesByTitle, withTitleIndex } from "./notes.ts";
import { resolveWikilinkDetailed } from "./wikilinks.ts";

/** A Database that remembers every statement the engine prepares. */
class Recording extends Database {
  seen = new Set<string>();
  override prepare(sql: string, ...rest: any[]): any {
    this.seen.add(sql);
    return (super.prepare as any)(sql, ...rest);
  }
  override query(sql: string): any {
    this.seen.add(sql);
    return super.query(sql);
  }
}

/** Plan steps that walk the whole `notes` table (or one of its indexes). */
function scansOfNotes(db: Database, sql: string): string[] {
  if (!/^\s*(SELECT|UPDATE|DELETE|WITH)\b/i.test(sql)) return [];
  let plan: { detail: string }[];
  try {
    plan = db.query(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[];
  } catch {
    return [];
  }
  const names = new Set(["notes"]);
  for (const m of sql.matchAll(/\bnotes\s+(?:AS\s+)?([a-z_][a-z0-9_]*)\b/gi)) {
    const alias = m[1]!.toLowerCase();
    if (!["where", "set", "on", "join", "left", "inner", "order", "group", "limit", "values", "using", "union", "natural", "cross"].includes(alias)) names.add(alias);
  }
  return plan.map((p) => p.detail).filter((d) => {
    const m = d.match(/^SCAN (\S+)/);
    return m !== null && names.has(m[1]!.toLowerCase());
  });
}

const N = 5000;
let dir: string;
let db: Recording;
/** A second connection for EXPLAIN, so planning never holds a statement open on the store's connection. */
let planner: Database;
let store: SqliteStore;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "t700-f10-"));
  db = new Recording(join(dir, "vault.db"));
  store = new SqliteStore(db);
  const filler = "made up filler words for a body of some length ".repeat(40);
  await store.createNotes(
    Array.from({ length: N }, (_, i) => ({ content: `# Topic ${i}\n\n${filler}\n\nSee [[seed/Note ${(i + 1) % N}]].`, path: `seed/Note ${i}` })),
  );
  planner = new Database(join(dir, "vault.db"));
});

afterAll(() => {
  planner.close();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("a save with links to pages not written yet", () => {
  test("runs no statement that walks the notes table", async () => {
    await store.createNote("warm up [[Warm]]", { path: "drafts/warm" });
    db.seen.clear();
    const made = await store.createNote("Draft. [[Unwritten one]] [[Unwritten two]] [[Projects/Unwritten three]]", { path: "drafts/d1" });
    await store.updateNote(made.id, { content: "Draft, again. [[Unwritten one]] [[Unwritten two]] [[Projects/Unwritten three]] [[Unwritten four]]" });
    const scanning = [...db.seen]
      .map((s) => ({ s: s.replace(/\s+/g, " ").trim().slice(0, 160), scans: scansOfNotes(planner, s) }))
      .filter((x) => x.scans.length > 0);
    expect(scanning).toEqual([]);
  });

  test("takes milliseconds on a 5,000-note vault", async () => {
    const t0 = performance.now();
    for (let k = 0; k < 10; k++) {
      await store.createNote(`Draft ${k}. [[Not yet A${k}]] [[Not yet B${k}]] [[Not yet C${k}]]`, { path: `drafts/t${k}` });
    }
    const perSave = (performance.now() - t0) / 10;
    // under 1 ms with the index, ~20 ms reading every body here; the bound leaves room for a slow CI box.
    expect(perSave).toBeLessThan(8);
  });

  test("still resolves by title and by basename", async () => {
    const made = await store.createNote("[[Topic 42]] and [[Note 43]]", { path: "drafts/resolves" });
    const links = db.query("SELECT target_id FROM links WHERE source_id = ? AND target_id IS NOT NULL ORDER BY target_id").all(made.id) as { target_id: string }[];
    const ids = [42, 43].map((i) => (db.query("SELECT id FROM notes WHERE path = ?").get(`seed/Note ${i}`) as { id: string }).id).sort();
    expect(links.map((l) => l.target_id)).toEqual(ids);
  });
});

describe("the indexed lookups answer as reading every note does", () => {
  test("basename and title, over case, stems, punctuation, quotes and other scripts", async () => {
    const pdb = new Database(":memory:");
    const p = new SqliteStore(pdb);
    const notes: [string, string][] = [
      ["Projects/README", "# Read me first"],
      ["Archive/readme", "# READ ME FIRST"],
      ["Projects/Running notes", "# Runs"],
      ["Projects/Run", "# Running"],
      ["Café/Crème brûlée", "# Crème Brûlée"],
      ["Café/CRÈME BRÛLÉE x", "# crème brûlée"],
      ["a/Quote \"marks\"", "# Say \"hi\""],
      ["a/C++ tips", "# C++ tips"],
      ["a/C tips", "# C tips"],
      ["a/日本語のノート", "# 日本語のノート"],
      ["a/ünïcode", "# Ünïcode"],
      ["deep/x/y/Leaf", "Intro.\n\n# Leaf title\n\n# Second heading"],
      ["deep/x/y/LeafX", "no heading at all, just Leaf title words"],
      ["solo", "## Not an H1\n\n#NoSpace"],
      ["!!!", "# !!!"],
    ];
    for (const [path, content] of notes) await p.createNote(content, { path });
    const targets = [
      "README", "readme", "Readme", "Projects/README", "projects/readme", "jects/README", "Read me first", "read ME first",
      "Run", "Running", "Runs", "Running notes", "running Notes", "Crème brûlée", "CRÈME BRÛLÉE", "crème brûlée",
      "Crème Brûlée x", "Quote \"marks\"", "Say \"hi\"", "C++ tips", "c tips", "tips", "日本語のノート", "ノート", "ünïcode", "Ünïcode",
      "Leaf", "y/Leaf", "Leaf title", "Second heading", "Not an H1", "NoSpace", "solo", "!!!", "x/y", "Nobody",
    ];
    const direct = targets.map((t) => ({ t, base: findNotesByBasename(pdb, t), title: findNotesByTitle(pdb, t), detail: resolveWikilinkDetailed(pdb, t) }));
    const scanned = withTitleIndex(pdb, () =>
      targets.map((t) => ({ t, base: findNotesByBasename(pdb, t), title: findNotesByTitle(pdb, t), detail: resolveWikilinkDetailed(pdb, t) })),
    );
    expect(direct).toEqual(scanned);
    // The fixture must exercise every branch: a hit, an ambiguity, and a miss, on each step.
    const hits = (k: "base" | "title", n: number) => direct.filter((d) => (n === 2 ? d[k].length >= 2 : d[k].length === n)).length;
    for (const k of ["base", "title"] as const) for (const n of [0, 1, 2]) expect(hits(k, n)).toBeGreaterThan(0);
    pdb.close();
  });
});
