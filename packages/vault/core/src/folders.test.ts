// A grant's folders (folders.ts). The contracts (contracts/suites/safety/folder-scope.test.ts) hold what a key can reach;
// these hold the rule itself: what is a folder, and that the check in code and the one in SQL agree on every path, so a
// list, a search and a count never differ from a read by id.
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { MAX_FOLDERS, foldersParam, foldersProblem, inFolders, inFoldersSql } from "./folders.ts";
import { getVaultStats, searchNotes } from "./notes.ts";
import { expandTokenTagScope, noteVisibleWithSkillsPin, scopedCountFilter, scrubTagCountsForPrivateTags, tagScopeVisibility } from "./rest/scope.ts";
import { SqliteStore } from "./store.ts";
import type { Note } from "./types.ts";

describe("what can be granted", () => {
  test("folders that can", () => {
    for (const ok of [["Todo/"], ["Todo/2026/", "Work Notes/"], ["Todo/", "Todo-2026/"], ["_x/"], Array.from({ length: MAX_FOLDERS }, (_, i) => `f${i}/`)]) expect(foldersProblem(ok), JSON.stringify(ok)).toBeNull();
  });
  test("anything else is refused, in words", () => {
    const bad: unknown[] = [undefined, null, "Todo/", {}, [], [1], [null], [""], ["/"], ["Todo"], ["/Todo/"], ["Todo//x/"], ["./"], ["../"], ["Todo/../"], ["Todo/./"], ["To\\do/"], ["100%/"], ["Todo/\n"], ["Tödo/"], [" Todo/"], ["Todo /"], ["Todo/ x/"],
      [".hidden/"], ["Todo/.x/"], ["Parachute/"], ["parachute/x/"], ["Applets/"], ["Components/"], ["Todo/", "todo/"], ["Todo/", "Todo/2026/"], ["todo/2026/may/", "x/", "Todo/"], [`${"x".repeat(300)}/`], Array.from({ length: MAX_FOLDERS + 1 }, (_, i) => `f${i}/`)];
    for (const b of bad) expect(foldersProblem(b), JSON.stringify(b)).toBeString();
  });
});

const PATHS = [null, "Todo", "Todo/a", "todo/a", "TODO/A/b", "Todo-private/x", "Todo.md/x", "xTodo/a", "x/Todo/a", "Todo/2026/a", "Todo 2/a", "Tod_/a", "T%/a", "Work Notes/a", "Work/a", "ÉTÉ/a", "été/a", "Keep/a", "Keep/a", "keep/a", "[a]/x", "a*/x", "'q'/x", "Todo/é"];
const FOLDERS = [["Todo/"], ["TODO/"], ["Tod_/"], ["Todo/2026/", "Work Notes/"], ["Keep/"], ["[a]/"], ["a*/", "'q'/"], ["nothing/"]];

test("in code and in SQL the answer is the same for every path", async () => {
  const db = new Database(":memory:");
  const store = new SqliteStore(db);
  for (const [i, path] of PATHS.entries()) await store.createNote("zz", { id: `n${i}`, ...(path ? { path } : {}), tags: ["task", ...(i % 5 === 0 ? ["secret"] : [])], skillAuthority: "owner-below-door" });
  await store.createNote("zz", { id: "other", path: "Todo/other", tags: ["diary"], skillAuthority: "owner-below-door" });
  const all = await store.getNotes([...PATHS.map((_, i) => `n${i}`), "other"]);
  let some = 0;
  for (const folders of FOLDERS) {
    const sql = new Set((db.prepare(`SELECT id FROM notes n WHERE ${inFoldersSql("n.path")}`).all(foldersParam(folders)) as { id: string }[]).map((r) => r.id));
    for (const n of all) expect(sql.has(n.id), `${n.path} in ${folders}`).toBe(inFolders(n.path, folders));

    // and through the vault's own checkpoint: one predicate, its SQL twin, the figures and the type counts
    const allowed = await expandTokenTagScope(store, ["task"], folders, ["secret"]);
    const seen = all.filter((n) => noteVisibleWithSkillsPin(db, n, allowed, ["task"])).map((n) => n.id).sort();
    expect(seen).toEqual(all.filter((n) => inFolders(n.path, folders) && n.tags!.includes("task") && !n.tags!.includes("secret")).map((n) => n.id).sort());
    // a caller that has only the id and the tags gets the same answer
    expect(all.filter((n) => noteVisibleWithSkillsPin(db, { id: n.id, tags: n.tags } as Note, allowed, ["task"])).map((n) => n.id).sort()).toEqual(seen);
    const visible = tagScopeVisibility(() => ({ allowed, rawRoots: ["task"] }));
    expect(searchNotes(db, '"zz"', { mode: "advanced", limit: 1000, visible }).map((n) => n.id).sort()).toEqual(seen);
    expect(getVaultStats(db, scopedCountFilter(store, allowed)).totalNotes).toBe(seen.length);
    const [count] = await scrubTagCountsForPrivateTags(store, [{ name: "task", count: PATHS.length }], allowed);
    expect(count?.count ?? 0).toBe(seen.length);
    some += seen.length;
  }
  expect(some).toBeGreaterThan(8);
});

test("folders that can't be read, or with no types beside them, never come out as no limit", async () => {
  const store = new SqliteStore(new Database(":memory:"));
  await expect(expandTokenTagScope(store, ["task"], [], [])).rejects.toThrow("scoped_paths");
  await expect(expandTokenTagScope(store, ["task"], ["Todo"], [])).rejects.toThrow("scoped_paths");
  await expect(expandTokenTagScope(store, null, ["Todo/"], [])).rejects.toThrow("scoped_paths");
});

test("the store refuses a path outside a writer's folders and places a record with none", async () => {
  const store = new SqliteStore(new Database(":memory:"));
  const by = { folders: ["Todo/", "Work/"], skillAuthority: "owner-below-door" as const };
  await expect(store.createNote("x", { path: "Home/a", ...by })).rejects.toMatchObject({ error_type: "not_granted" });
  const placed = await store.createNote("x", { ...by });
  expect(placed.path).toBe(`Todo/${placed.id}`);
  expect((await store.updateNote(placed.id, { path: "work/b", ...by })).path).toBe("work/b");
  for (const path of ["Home/a", "Work", "", null as unknown as string]) await expect(store.updateNote(placed.id, { path, ...by })).rejects.toMatchObject({ error_type: "not_granted" });
  expect((await store.updateNote(placed.id, { content: "y", ...by })).path).toBe("work/b");
});
