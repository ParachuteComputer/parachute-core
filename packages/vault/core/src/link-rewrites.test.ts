/**
 * Links stay right when the vault rewrites a record's text for someone: a rename, a tag rename, `links.point` and
 * `links.remove`.
 *
 * The rule a rename must keep (D1, D2): a link a narrow key wrote heals only onto records that key can see. The row's
 * `scope` says whose link it is, so a rewrite of its words moves the row, and never makes a new, unscoped one.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportVaultToDir, importPortableVault } from "./portable-md.ts";
import { SqliteStore } from "./store.ts";
import { getNoteTags } from "./notes.ts";
import { getTagDescendants } from "./tag-hierarchy.ts";
import { moveLinkRows, restoreLinkScopes } from "./link-rewrites.ts";
import { planLinkEdits, applyLinkRemovals, type LinkPointItem, type LinkRemoveItem } from "./link-writes.ts";
import { parseExternalLinks, parseWikilinks, restoreLinkScope, restoreSavedLinks, rewriteWikilinkTargets, setLinkScopeResolver, snapshotLinks, type LinkRow } from "./wikilinks.ts";

const own = { skillAuthority: "owner" as const };
let db: Database;
let store: SqliteStore;
/** The narrow key's view: records tagged `mine`. */
const sees = (id: string) => getNoteTags(db, id).includes("mine");
const narrow = { linkVisible: sees, linkScope: "key-a", ...own };

beforeEach(() => {
  db = new Database(":memory:");
  store = new SqliteStore(db);
  setLinkScopeResolver(db, (s) => (s === "key-a" ? sees : null));
});

const links = (id: string): LinkRow[] => db.prepare("SELECT * FROM links WHERE source_id = ? ORDER BY via, relationship, text_key").all(id) as LinkRow[];
const brief = (id: string) => links(id).map((r) => ({ words: r.written, state: r.state, target: r.target_id, scope: r.scope }));
const body = async (id: string) => (await store.getNote(id))!.content;

/** What both doors do with `links.remove` and `links.point`. */
async function edit(id: string, edits: { remove?: LinkRemoveItem[]; point?: LinkPointItem[] }) {
  const note = (await store.getNote(id))!;
  const plan = planLinkEdits(db, note, edits, note.content);
  if (plan.content !== undefined) await store.updateNote(id, { content: plan.content, ...own });
  applyLinkRemovals(db, plan.rows);
  return plan;
}

describe("a rename keeps each link's writer", () => {
  test("the target is renamed: the narrow key's row moves to the new words with its scope, metadata and dates", async () => {
    const target = await store.createNote("t", { path: "People/Old", tags: ["mine"], ...own });
    const src = await store.createNote("see [[Old]] and [[People/Old|them]]", { path: "Src", tags: ["mine"], ...narrow });
    db.prepare(`UPDATE links SET metadata = '{"since":2024}', created_at = '2020-01-01T00:00:00.000Z' WHERE source_id = ? AND text_key = 'old'`).run(src.id);

    await store.updateNote(target.id, { path: "People/New", ...own });

    expect(await body(src.id)).toBe("see [[New]] and [[People/New|them]]");
    expect(brief(src.id)).toEqual([
      { words: "New", state: "bound", target: target.id, scope: "key-a" },
      { words: "People/New", state: "bound", target: target.id, scope: "key-a" },
    ]);
    expect(links(src.id)[0]).toMatchObject({ created_at: "2020-01-01T00:00:00.000Z", metadata: '{"since":2024}' });
  });

  test("after a rename the link still never heals onto a record its key can't see", async () => {
    const target = await store.createNote("t", { path: "Old", tags: ["mine"], ...own });
    const src = await store.createNote("[[Old]]", { path: "Src", tags: ["mine"], ...narrow });
    await store.updateNote(target.id, { path: "New", ...own });
    await store.deleteNote(target.id, own);
    // Someone else's record takes the name.
    await store.createNote("hidden", { path: "New", tags: ["theirs"], ...own });
    expect(links(src.id).map((r) => [r.state, r.target_id])).toEqual([["orphaned", null]]);
  });

  test("the source is renamed, its own [[self]] link with it: its other links keep their scope", async () => {
    const target = await store.createNote("t", { path: "Target", tags: ["mine"], ...own });
    const src = await store.createNote("[[Src]] [[Target]] [[Hidden]]", { path: "Src", tags: ["mine"], ...narrow });
    await store.createNote("h", { path: "Hidden", tags: ["theirs"], ...own });
    await store.updateNote(src.id, { path: "Moved", ...own });
    expect(await body(src.id)).toBe("[[Moved]] [[Target]] [[Hidden]]");
    expect(brief(src.id)).toEqual([
      { words: "Hidden", state: "missing", target: null, scope: "key-a" },
      { words: "Target", state: "bound", target: target.id, scope: "key-a" },
    ]);
  });

  test("a moved record whose old name still finds it: the field's row moves all the same, and links.remove takes the value", async () => {
    await store.upsertTagRecord("task", { fields: { refs: { type: "reference", many: true } as any } });
    const target = await store.createNote("t", { path: "Old", tags: ["mine"], ...own });
    const src = await store.createNote("", { path: "Src", tags: ["mine", "task"], metadata: { refs: ["Old"] }, ...narrow });
    await store.updateNote(target.id, { path: "Archive/Old", ...own });
    expect(brief(src.id)).toEqual([{ words: "Archive/Old", state: "bound", target: target.id, scope: "key-a" }]);
    const plan = planLinkEdits(db, { id: src.id }, { remove: [{ target: "Archive/Old" }] }, "");
    expect(plan.editMetadata({ refs: ["Archive/Old"] })).toEqual({ refs: [] });
  });

  test("a new path that isn't read as a link takes no other link's writer away", async () => {
    await store.createNote("t", { path: "Team/Old", tags: ["mine"], ...own });
    const src = await store.createNote("[[Old]] and [[Team/Old]]", { path: "Src", tags: ["mine"], ...narrow });
    await store.updateNote((await store.getNoteByPath("Team/Old"))!.id, { path: "[2024]/New", ...own });
    expect(await body(src.id)).toBe("[[New]] and [[[2024]/New]]");
    expect(links(src.id).find((r) => r.text_key === "new")).toMatchObject({ state: "bound", scope: "key-a" });
  });

  test("words that came to name the renamed record point at it, not at the one they were bound to before", async () => {
    await store.createNote("# Old", { path: "X", tags: ["mine"], ...own });
    const target = await store.createNote("t", { path: "Draft", tags: ["mine"], ...own });
    const src = await store.createNote("[[Old]] [[Draft]]", { path: "Src", tags: ["mine"], ...narrow });
    await store.updateNote(target.id, { path: "Old", ...own });
    await store.updateNote(target.id, { path: "New", ...own });
    expect(await body(src.id)).toBe("[[New]] [[New]]");
    expect(brief(src.id)).toEqual([{ words: "New", state: "bound", target: target.id, scope: "key-a" }]);
    // In the renamed record's own body they come to name itself: no link, and none to X.
    const self = await store.createNote("[[Old]]", { path: "Draft", tags: ["mine"], ...narrow });
    expect(links(self.id).map((r) => r.state)).toEqual(["bound"]);
    await store.updateNote(self.id, { path: "Old", ...own });
    await store.updateNote(self.id, { path: "New2", ...own });
    expect(await body(self.id)).toBe("[[New2]]");
    expect(links(self.id)).toEqual([]);
  });

  test("a table link kept under its old reading (`Hidden\\`) stays its writer's when the record is next saved or rewritten", async () => {
    const other = await store.createNote("o", { path: "Other", tags: ["mine"], ...own });
    await store.createNote("h", { path: "Hidden", tags: ["theirs"], ...own });
    const legacy = async (path: string) => {
      const n = await store.createNote("| [[Hidden\\|x]] | [[Other]] |", { path, tags: ["mine"], ...narrow });
      db.prepare("UPDATE links SET written = 'Hidden\\', text_key = 'hidden\\' WHERE source_id = ? AND text_key = 'hidden'").run(n.id);
      expect(links(n.id).map((r) => r.written)).toContain("Hidden\\");
      return n.id;
    };
    const saved = await legacy("Saved");
    const renamed = await legacy("Renamed");
    await store.updateNote(saved, { content: "| [[Hidden\\|x]] | [[Other]] | more", ...own });
    await store.updateNote(other.id, { path: "Another", ...own });
    for (const id of [saved, renamed]) {
      expect(links(id).find((r) => r.text_key === "hidden")).toMatchObject({ state: "missing", target_id: null, scope: "key-a" });
      expect(links(id).length).toBe(2);
    }
  });

  test("only a link written with the escaped pipe takes over a `Hidden\\` row, and never the owner's own [[Hidden\\]]", async () => {
    await store.createNote("h", { path: "Hidden", tags: ["theirs"], ...own });
    const missing = { state: "missing", target_id: null, scope: "key-a" };
    const hidden = (id: string) => links(id).find((r) => r.text_key === "hidden");
    // The narrow key writes [[Hidden]] for the first time, beside an escaped pipe that isn't Hidden's.
    const a = await store.createNote("[[Hidden\\]]", { path: "A", tags: ["mine"], ...own });
    await store.updateNote(a.id, { content: "[[Hidden\\]] [[Hidden]] | [[Other\\|label]] |", ...narrow });
    expect(hidden(a.id)).toMatchObject(missing);
    // The same, in place of the owner's words.
    const b = await store.createNote("[[Hidden\\]]", { path: "B", tags: ["mine"], ...own });
    await store.updateNote(b.id, { content: "[[Hidden]] | [[Other\\|label]] |", ...narrow });
    expect(hidden(b.id)).toMatchObject(missing);
    // The escaped pipe is Hidden's, but the owner's row is for the words [[Hidden\]], which had no label.
    for (const content of ["[[Hidden\\]] | [[Hidden\\|x]] |", "| [[Hidden\\|x]] |"]) {
      const c = await store.createNote("[[Hidden\\]]", { tags: ["mine"], ...own });
      await store.updateNote(c.id, { content, ...narrow });
      expect(hidden(c.id)).toMatchObject(missing);
    }
    // Two backslashes are one of the words' own, before a plain pipe.
    const d = await store.createNote("[[Hidden\\\\|x]]", { path: "D", tags: ["mine"], ...own });
    await store.updateNote(d.id, { content: "| [[Hidden\\|x]] |", ...narrow });
    expect(hidden(d.id)).toMatchObject(missing);
  });

  test("a `Hidden\\` row goes to another key's link only where the text shows it was that link's", async () => {
    // key-a sees `theirs` too; key-b only `mine`.
    const seesB = sees;
    const seesA = (id: string) => ["mine", "theirs"].some((t) => getNoteTags(db, id).includes(t));
    setLinkScopeResolver(db, (s) => (s === "key-a" ? seesA : s === "key-b" ? seesB : null));
    const a = { linkVisible: seesA, linkScope: "key-a", ...own };
    const b = { linkVisible: seesB, linkScope: "key-b", ...own };
    const h = await store.createNote("h", { path: "Hidden", tags: ["theirs"], ...own });
    const hidden = (id: string) => links(id).find((r) => r.text_key === "hidden");
    // key-a wrote [[Hidden\]]; key-b puts its own link in its place, or beside it.
    for (const content of ["[[Hidden\\|x]]", "[[Hidden\\]] [[Hidden\\|x]]"]) {
      const n = await store.createNote("[[Hidden\\]]", { tags: ["mine"], ...a });
      await store.updateNote(n.id, { content, ...b });
      expect(hidden(n.id)).toMatchObject({ state: "missing", target_id: null, scope: "key-b" });
    }
    // key-a's own [[Hidden\|x]], kept under the old reading, stays key-a's when key-b edits (or adds) other text, and
    // when the owner does.
    for (const edit of [{ content: "[[Hidden\\|x]] more", ...b }, { append: " more", ...b }, { content: "[[Hidden\\|x]] more", ...own }]) {
      const n = await store.createNote("[[Hidden\\|x]]", { tags: ["mine"], ...a });
      db.prepare("UPDATE links SET written = 'Hidden\\', text_key = 'hidden\\', state = 'missing', target_id = NULL, bound_at = NULL WHERE source_id = ?").run(n.id);
      await store.updateNote(n.id, edit);
      expect(links(n.id)).toMatchObject([{ text_key: "hidden", state: "bound", target_id: h.id, scope: "key-a" }]);
    }
    // With a space before the pipe the old reading was `Hidden \\`.
    const spaced = await store.createNote("[[Hidden \\| x]]", { tags: ["mine"], ...b });
    db.prepare("UPDATE links SET written = 'Hidden \\', text_key = 'hidden \\' WHERE source_id = ?").run(spaced.id);
    await store.updateNote(spaced.id, { content: "[[Hidden \\| x]] more", ...own });
    expect(links(spaced.id)).toMatchObject([{ text_key: "hidden", state: "missing", scope: "key-b" }]);
  });

  test("a rename takes over no `Hidden\\` row without a scope: whose words it was for isn't known", async () => {
    await store.createNote("h", { path: "Hidden", tags: ["theirs"], ...own });
    const old = await store.createNote("o", { path: "Old", tags: ["mine"], ...own });
    const src = await store.createNote("[[Hidden\\]] [[Old]]", { path: "S", tags: ["mine"], ...own });
    // As the parser before this change left it when the narrow key wrote [[Hidden\|x]]: the owner's row, kept.
    db.prepare("UPDATE notes SET content = '| [[Hidden\\|x]] | [[Old]]' WHERE id = ?").run(src.id);
    await store.updateNote(old.id, { path: "New", ...narrow });
    expect(links(src.id).filter((r) => r.target_id !== old.id && r.state === "bound")).toEqual([]);
  });

  test("a delete or an export from before the pipe was read keeps the key's scope when it comes back", async () => {
    await store.createNote("h", { path: "Hidden", tags: ["theirs"], ...own });
    const text = "| [[Hidden\\|x]] |";
    const saved = { via: "body", relationship: "wikilink", written: "Hidden\\", target: null, metadata: {}, scope: "key-a" } as const;
    const restored = await store.createNote(text, { path: "Restored", ...own });
    restoreSavedLinks(db, restored.id, [saved]);
    const imported = await store.createNote(text, { path: "Imported", ...own });
    restoreLinkScope(db, imported.id, "body", "wikilink", "Hidden\\", "key-a");
    const both = await store.createNote(`${text} [[Hidden]] [x](https://Ex.com/A\\)`, { path: "Both", ...own });
    const ext = { ...saved, written: "https://Ex.com/A\\", scope: null, external: true as const };
    restoreSavedLinks(db, both.id, [{ ...saved, written: "Hidden", scope: null }, { ...saved, metadata: { note: "x" } }, ext]);
    expect(links(both.id).find((r) => r.written === "Hidden")!.metadata).toContain('"note":"x"');
    expect(links(both.id).map((r) => [r.written, r.state, r.scope])).toEqual([["Hidden", "bound", null], ["https://Ex.com/A\\", "external", null]].sort((a, b) => (String(a[0]).toLowerCase() < String(b[0]).toLowerCase() ? -1 : 1)));
    // A link out with the same words is no plain reading of it.
    const uri = await store.createNote("[[https://Ex.com/b\\|x]] <https://Ex.com/b>", { path: "Uri", ...own });
    restoreSavedLinks(db, uri.id, [{ ...saved, written: "https://Ex.com/b\\" }, { ...ext, written: "https://Ex.com/b" }]);
    expect(links(uri.id).filter((r) => r.state !== "external").map((r) => r.scope)).toEqual(["key-a"]);
    for (const { id } of [restored, imported]) {
      expect(brief(id)).toEqual([{ words: "Hidden", state: "missing", target: null, scope: "key-a" }]);
    }
  });

  test("words that named the record itself have no row, and a rewrite doesn't make one for someone else", async () => {
    await store.createNote("tagged", { path: "T", tags: ["work"], ...own });
    const target = await store.createNote("t", { path: "Old", tags: ["mine"], ...own });
    const src = await store.createNote("# Foo\n[[Foo]] [[Old]] #work", { path: "S", tags: ["mine"], ...narrow });
    await store.createNote("h", { path: "Foo", tags: ["theirs"], ...own });
    await store.renameTag("work", "job");
    await store.updateNote(target.id, { path: "New", ...own });
    expect(await body(src.id)).toBe("# Foo\n[[Foo]] [[New]] #job");
    expect(brief(src.id)).toEqual([{ words: "New", state: "bound", target: target.id, scope: "key-a" }]);
  });

  test("words two writers come to share stay with the one who had them", async () => {
    const seesTheirs = (id: string) => getNoteTags(db, id).some((t) => t === "mine" || t === "theirs");
    setLinkScopeResolver(db, (s) => (s === "key-a" ? sees : s === "key-wide" ? seesTheirs : null));
    const wide = { linkVisible: seesTheirs, linkScope: "key-wide", ...own };
    const target = await store.createNote("t", { path: "Old", tags: ["theirs"], ...own });
    for (const [i, other] of [wide, own].entries()) {
      const src = await store.createNote("[[New]]", { path: `S${i}`, tags: ["mine"], ...narrow });
      await store.updateNote(src.id, { content: "[[New]] [[Old]]", ...other });
    }
    const seen = await store.createNote("s", { path: "Seen", tags: ["mine"], ...own });
    const both = await store.createNote("[[Now]]", { path: "Both", tags: ["mine"], ...wide });
    await store.updateNote(both.id, { content: "[[Now]] [[Seen]]", ...narrow });

    await store.updateNote(target.id, { path: "New", ...own });
    await store.updateNote(seen.id, { path: "Now", ...own });

    // key-a wrote `[[New]]` and can't see the record: it doesn't bind there in the other writer's view.
    for (const path of ["S0", "S1"]) {
      expect(brief((await store.getNoteByPath(path))!.id)).toEqual([{ words: "New", state: "missing", target: null, scope: "key-a" }]);
    }
    expect(brief(both.id)).toEqual([{ words: "Now", state: "bound", target: seen.id, scope: "key-wide" }]);
  });

  test("two writers' links that a rename gives the same words: the one that doesn't see the record stays, in either order", async () => {
    const target = await store.createNote("t", { path: "A/Old", tags: ["theirs"], ...own });
    for (const [i, text] of ["[[Old]] [[A/Old]]", "[[A/Old]] [[Old]]"].entries()) {
      const src = await store.createNote("[[Old]]", { path: `S${i}`, tags: ["mine"], ...narrow });
      await store.updateNote(src.id, { content: text, ...own });
    }
    await store.updateNote(target.id, { path: "New", ...own });
    for (const path of ["S0", "S1"]) {
      const src = (await store.getNoteByPath(path))!;
      expect(src.content).toBe("[[New]] [[New]]");
      expect(brief(src.id)).toEqual([{ words: "New", state: "missing", target: null, scope: "key-a" }]);
    }
  });

  test("two keys' links that come to share words: the key that can't see the record keeps them", async () => {
    const seesAll = (id: string) => getNoteTags(db, id).some((t) => t === "mine" || t === "theirs");
    setLinkScopeResolver(db, (s) => (s === "key-a" ? sees : s === "key-wide" ? seesAll : null));
    await store.createNote("h", { path: "Hidden", tags: ["theirs"], ...own });
    const insert = db.prepare("INSERT INTO links (source_id, via, relationship, written, text_key, state, scope, metadata, created_at) VALUES (?, 'body', 'wikilink', ?, lower(?), 'missing', ?, '{}', '')");
    const waits = [{ words: "Hidden", state: "missing", target: null, scope: "key-a" }];
    for (const [spaced, tight] of [["key-a", "key-wide"], ["key-wide", "key-a"]]) {
      // Both kept under an old reading: saved, imported and restored.
      const text = "[[Hidden \\|x]] [[Hidden\\|y]]";
      const src = await store.createNote(text, { tags: ["mine"], ...own });
      db.prepare("DELETE FROM links WHERE source_id = ?").run(src.id);
      insert.run(src.id, "Hidden \\", "Hidden \\", spaced);
      insert.run(src.id, "Hidden\\", "Hidden\\", tight);
      const saved = snapshotLinks(db, src.id);
      await store.updateNote(src.id, { append: " more", ...own });
      expect(brief(src.id)).toEqual(waits);
      const restored = await store.createNote(text, { tags: ["mine"], ...own });
      restoreSavedLinks(db, restored.id, saved);
      expect(brief(restored.id)).toEqual(waits);
      const exported = await store.createNote(text, { path: `By ${spaced}`, tags: ["mine"], ...own });
      db.prepare("DELETE FROM links WHERE source_id = ?").run(exported.id);
      insert.run(exported.id, "Hidden \\", "Hidden \\", spaced);
      insert.run(exported.id, "Hidden\\", "Hidden\\", tight);
      // A rename gives them the same words.
      const moved = await store.createNote("[[One]] [[Two]]", { tags: ["mine"], ...own });
      db.prepare("DELETE FROM links WHERE source_id = ?").run(moved.id);
      insert.run(moved.id, "One", "One", spaced);
      insert.run(moved.id, "Two", "Two", tight);
      moveLinkRows(db, moved.id, "body", "wikilink", [["One", "Hidden"], ["Two", "Hidden"]]);
      expect(brief(moved.id)).toEqual(waits);
    }
    const both = await store.createNote("[[Hidden]]", { path: "Rewritten", tags: ["mine"], linkVisible: seesAll, linkScope: "key-wide", ...own });
    const dir = mkdtempSync(join(tmpdir(), "link-rewrites-"));
    try {
      await exportVaultToDir(store, { outDir: dir, exportedAt: "2026-12-10T00:00:00.000Z" });
      // Merged into a vault where the words are another key's by now: the export's key has them back.
      db.prepare("UPDATE links SET scope = 'key-a', state = 'missing', target_id = NULL, bound_at = NULL WHERE source_id = ?").run(both.id);
      await importPortableVault(store, { inDir: dir });
      expect(brief(both.id)).toMatchObject([{ state: "bound", scope: "key-wide" }]);
      await importPortableVault(store, { inDir: dir, blowAway: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    for (const key of ["key-a", "key-wide"]) expect(brief((await store.getNoteByPath(`By ${key}`))!.id)).toEqual(waits);
  });

  test("a narrow key's one old row for `[[Hidden\\]]` and `[[Hidden\\|x]]` covers both, whoever writes, restores or imports next", async () => {
    const seesAll = (id: string) => getNoteTags(db, id).some((t) => t === "mine" || t === "theirs");
    setLinkScopeResolver(db, (s) => (s === "key-a" ? sees : s === "key-wide" ? seesAll : null));
    const wide = { linkVisible: seesAll, linkScope: "key-wide", ...own };
    const h = await store.createNote("h", { path: "Hidden", tags: ["theirs"], ...own });
    const old = await store.createNote("o", { path: "Old", tags: ["mine"], ...own });
    const text = "[[Hidden\\]] [[Hidden\\|x]] [[Old]]";
    // The old reader kept one row, `Hidden\\`, for both links.
    const legacy = async (path: string, as: object) => {
      const n = await store.createNote(text, { path, tags: ["mine"], ...as });
      db.prepare("DELETE FROM links WHERE source_id = ? AND text_key = 'hidden'").run(n.id);
      return n.id;
    };
    const hidden = (id: string) => links(id).find((r) => r.text_key === "hidden");
    const waits = { state: "missing", target_id: null, scope: "key-a" };

    const appended = await legacy("Appended", narrow);
    await store.updateNote(appended, { append: " more", ...wide });
    expect(hidden(appended)).toMatchObject(waits);
    expect(links(appended).find((r) => r.text_key === "hidden\\")).toMatchObject(waits);

    // The other way round, the link isn't given the wide key's view by a narrow one's edit.
    const wides = await legacy("Wides", wide);
    await store.updateNote(wides, { append: " more", ...narrow });
    expect(hidden(wides)).toMatchObject(waits);

    const saved = snapshotLinks(db, await legacy("Deleted", narrow));
    const restored = await store.createNote(text, { path: "Restored", tags: ["mine"], ...own });
    expect(hidden(restored.id)).toMatchObject({ target_id: h.id });
    restoreSavedLinks(db, restored.id, saved);
    expect(hidden(restored.id)).toMatchObject(waits);

    const renamed = await legacy("Renamed", narrow);
    const renamedWides = await legacy("Renamed wides", wide);
    await legacy("Exported", narrow);
    // Words that end in a backslash of their own, before an escaped pipe, are no old reading.
    await store.createNote("# Slash\\\\", { path: "Titled", tags: ["theirs"], ...own });
    const slash = await store.createNote("[[Slash\\\\\\|x]]", { path: "Slashes", tags: ["mine"], ...narrow });
    expect(brief(slash.id)).toEqual([{ words: "Slash\\\\", state: "missing", target: null, scope: "key-a" }]);
    const dir = mkdtempSync(join(tmpdir(), "link-rewrites-"));
    try {
      await exportVaultToDir(store, { outDir: dir, exportedAt: "2026-12-10T00:00:00.000Z" });
      await store.updateNote(old.id, { path: "New", ...own });
      await store.updateNote(renamed, { append: " more", ...wide });
      expect(hidden(renamed)).toMatchObject(waits);
      // Whose link it was isn't known at the rename: no row in the wide key's view, and the narrow key's save makes its own.
      expect(hidden(renamedWides)).toBeUndefined();
      await store.updateNote(renamedWides, { append: " more", ...narrow });
      expect(hidden(renamedWides)).toMatchObject(waits);
      await importPortableVault(store, { inDir: dir, blowAway: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    expect(hidden((await store.getNoteByPath("Exported"))!.id)).toMatchObject(waits);
    expect(brief((await store.getNoteByPath("Slashes"))!.id)).toEqual([{ words: "Slash\\\\", state: "missing", target: null, scope: "key-a" }]);
  });

  test("two keys that each see another record of the name: a link that may be either's binds in neither's view", async () => {
    const seesTheirs = (id: string) => getNoteTags(db, id).some((t) => t === "theirs" || t === "shared");
    const seesMine = (id: string) => getNoteTags(db, id).some((t) => t === "mine" || t === "shared");
    setLinkScopeResolver(db, (s) => (s === "key-a" ? seesMine : s === "key-b" ? seesTheirs : null));
    const a = { linkVisible: seesMine, linkScope: "key-a", ...own };
    const b = { linkVisible: seesTheirs, linkScope: "key-b", ...own };
    const mine = await store.createNote("1", { path: "m/Hidden", tags: ["mine"], ...own });
    const theirs = await store.createNote("2", { path: "t/Hidden", tags: ["theirs"], ...own });
    const text = "[[Hidden\\]] [[Hidden\\|x]]";
    const hidden = (id: string) => links(id).find((r) => r.text_key === "hidden");
    const legacy = async (as: object) => {
      const n = await store.createNote(text, { tags: ["shared"], ...as });
      db.prepare("DELETE FROM links WHERE source_id = ? AND text_key = 'hidden'").run(n.id);
      return n.id;
    };
    // An edit by the other key, more than once.
    const edited = await legacy(a);
    for (let i = 0; i < 2; i++) {
      await store.updateNote(edited, { append: " more", ...b });
      expect(hidden(edited)).toBeUndefined();
    }
    // A restore by the other key.
    const saved = snapshotLinks(db, await legacy(a));
    const restored = await store.createNote(text, { tags: ["shared"], ...b });
    expect(hidden(restored.id)).toMatchObject({ target_id: theirs.id, scope: "key-b" });
    restoreSavedLinks(db, restored.id, saved, { visible: seesTheirs, scope: "key-b" });
    expect(hidden(restored.id)).toMatchObject({ state: "missing", target_id: null, scope: "unknown:two-keys" });
    // A plain [[Hidden]] is known to be key-a's.
    const plain = await store.createNote("[[Hidden]]", { tags: ["shared"], ...a });
    const back = await store.createNote("[[Hidden]]", { tags: ["shared"], ...b });
    restoreSavedLinks(db, back.id, snapshotLinks(db, plain.id), { visible: seesTheirs, scope: "key-b" });
    expect(hidden(back.id)).toMatchObject({ target_id: mine.id, scope: "key-a" });
    // Two keys' rows that come to the same words, by a rename, a save, an import or a restore, in either order: one row
    // that waits for good, whoever saves next.
    const frozen = [{ words: "Hidden", state: "missing", target: null, scope: "unknown:two-keys" }];
    const stays = async (id: string) => {
      expect(brief(id)).toEqual(frozen);
      for (const as of [b, a, own]) {
        await store.updateNote(id, { append: " more", ...as });
        expect(brief(id)).toEqual(frozen);
      }
    };
    const row = (id: string, words: string, scope: string) => db.prepare("INSERT INTO links (source_id, via, relationship, written, text_key, state, scope, metadata, created_at) VALUES (?, 'body', 'wikilink', ?, lower(?), 'missing', ?, '{}', '')").run(id, words, words, scope);
    for (const [one, two] of [["key-a", "key-b"], ["key-b", "key-a"]] as const) {
      const moved = await store.createNote("[[One]] [[Two]]", { ...own });
      db.prepare("DELETE FROM links WHERE source_id = ?").run(moved.id);
      row(moved.id, "One", one);
      row(moved.id, "Two", two);
      moveLinkRows(db, moved.id, "body", "wikilink", [["One", "Hidden"], ["Two", "Hidden"]]);
      expect(brief(moved.id)).toEqual(frozen);
      // A row that was there under the new words stays its writer's.
      const had = await store.createNote("[[One]] [[Two]] [[Hidden]]", { ...own });
      db.prepare("DELETE FROM links WHERE source_id = ?").run(had.id);
      for (const [words, scope] of [["One", one], ["Two", two], ["Hidden", one]] as const) row(had.id, words, scope);
      moveLinkRows(db, had.id, "body", "wikilink", [["One", "Hidden"], ["Two", "Hidden"]]);
      expect(brief(had.id)).toMatchObject([{ words: "Hidden", scope: one }]);
      const body = "[[Hidden \\|x]] [[Hidden\\|y]]";
      const spelled = await store.createNote(body, { ...own });
      db.prepare("DELETE FROM links WHERE source_id = ?").run(spelled.id);
      row(spelled.id, "Hidden \\", one);
      row(spelled.id, "Hidden\\", two);
      const both = snapshotLinks(db, spelled.id);
      await store.updateNote(spelled.id, { append: " more", ...own });
      await stays(spelled.id);
      const imported = await store.createNote(body, { ...own });
      restoreLinkScopes(db, imported.id, body, both.map((l) => ({ via: "body", relationship: l.relationship, words: l.written, scope: l.scope! })));
      await stays(imported.id);
      const again = await store.createNote(body, { ...own });
      restoreSavedLinks(db, again.id, both);
      await stays(again.id);
    }
  });

  test("a restore by another key gives each link back to the key that wrote it, unless the restorer sees less", async () => {
    const seesAll = (id: string) => getNoteTags(db, id).some((t) => t === "mine" || t === "theirs");
    setLinkScopeResolver(db, (s) => (s === "key-a" ? sees : s === "key-wide" ? seesAll : null));
    const wide = { linkVisible: seesAll, linkScope: "key-wide", ...own };
    await store.createNote("h", { path: "Hidden", tags: ["theirs"], ...own });
    const waits = { state: "missing", target_id: null, scope: "key-a" };
    const hidden = (id: string) => links(id).filter((r) => r.text_key.startsWith("hidden"));
    for (const [text, by, to] of [["[[Hidden\\]] [[Hidden\\|x]]", narrow, wide], ["[[Hidden]]", narrow, wide], ["[[Hidden]]", wide, narrow]] as const) {
      const n = await store.createNote(text, { tags: ["mine"], ...by });
      db.prepare("DELETE FROM links WHERE source_id = ? AND text_key = 'hidden' AND ? LIKE '%|%'").run(n.id, text);
      const saved = snapshotLinks(db, n.id);
      const back = await store.createNote(text, { tags: ["mine"], ...to });
      restoreSavedLinks(db, back.id, saved, { visible: to.linkVisible, scope: to.linkScope });
      expect(hidden(back.id).length).toBe(text.includes("|") ? 2 : 1);
      for (const r of hidden(back.id)) expect(r).toMatchObject(waits);
    }
    // A scope that can't be placed any more (its tag was renamed) doesn't freeze what the restorer's view binds.
    const gone = await store.createNote("[[Hidden]]", { tags: ["mine"], ...wide, linkScope: "key-gone" });
    const back = await store.createNote("[[Hidden]]", { tags: ["mine"], ...wide });
    restoreSavedLinks(db, back.id, snapshotLinks(db, gone.id), { visible: seesAll, scope: "key-wide" });
    expect(hidden(back.id)).toMatchObject([{ state: "bound", scope: "key-wide" }]);
    // One that waited, because that key couldn't see the record, still waits.
    const waited = await store.createNote("[[Hidden]]", { tags: ["mine"], ...narrow, linkScope: "key-gone" });
    const again = await store.createNote("[[Hidden]]", { tags: ["mine"], ...wide });
    restoreSavedLinks(db, again.id, snapshotLinks(db, waited.id), { visible: seesAll, scope: "key-wide" });
    expect(hidden(again.id)).toMatchObject([{ state: "missing", target_id: null, scope: "key-gone" }]);
  });

  test("the record itself is renamed: one old row for both links gives neither a wider view", async () => {
    const seesAll = (id: string) => getNoteTags(db, id).some((t) => t === "mine" || t === "theirs");
    setLinkScopeResolver(db, (s) => (s === "key-a" ? sees : s === "key-wide" ? seesAll : null));
    const target = await store.createNote("h", { path: "dir/Hidden", tags: ["theirs"], ...own });
    const made: string[] = [];
    for (const as of [{ linkVisible: seesAll, linkScope: "key-wide", ...own }, narrow]) {
      // The owner's own link to the record, so the rename reaches the note.
      const n = await store.createNote("[[Hidden\\]] [[Hidden\\|x]]", { tags: ["mine"], ...as });
      await store.updateNote(n.id, { append: " [[dir/Hidden]]", ...own });
      db.prepare("DELETE FROM links WHERE source_id = ? AND text_key = 'hidden'").run(n.id);
      made.push(n.id);
    }
    await store.updateNote(target.id, { path: "dir/New", ...own });
    const [wide, a] = made.map((id) => links(id).find((r) => r.text_key === "new"));
    expect(await body(made[0]!)).toContain("[[New\\|x]]");
    expect(wide).toBeUndefined();
    expect(a).toMatchObject({ state: "missing", scope: "key-a" });
  });

  test("a tag rename asks what a key sees with the tags as renamed", async () => {
    await store.upsertTagRecord("area", {});
    await store.upsertTagRecord("child", { parent_names: ["area"] });
    // key-wide is granted `zone`, the new name, and what is under it.
    const seesZone = (id: string) => {
      const zone = getTagDescendants(store.getTagHierarchy(), "zone");
      return getNoteTags(db, id).some((t) => t === "mine" || zone.has(t));
    };
    setLinkScopeResolver(db, (s) => (s === "key-a" ? sees : s === "key-wide" ? seesZone : null));
    const wide = { linkVisible: seesZone, linkScope: "key-wide", ...own };
    await store.createNote("h", { path: "_tags/area", tags: ["child"], ...own });
    const n = await store.createNote("[[_tags/area\\]] [[_tags/area\\|x]]", { tags: ["mine"], ...wide });
    db.prepare("DELETE FROM links WHERE source_id = ? AND text_key = '_tags/area'").run(n.id);
    await store.renameTag("area", "zone");
    expect(await body(n.id)).toContain("[[_tags/zone\\|x]]");
    expect(links(n.id).find((r) => r.text_key === "_tags/zone")).toBeUndefined();
  });

  test("a note's saved scopes go back without reading the note again for each", async () => {
    const N = 3000;
    const src = await store.createNote(Array.from({ length: N }, (_, i) => `[[X${i}\\|y]]`).join(" "), { path: "S", tags: ["mine"], ...narrow });
    db.prepare("UPDATE links SET written = written || '\\', text_key = text_key || '\\' WHERE source_id = ?").run(src.id);
    const saved = snapshotLinks(db, src.id);
    const back = await store.createNote(await body(src.id), { path: "B", tags: ["mine"], ...own });
    const entries = saved.map((s) => ({ via: "body" as const, relationship: s.relationship, words: s.written, scope: s.scope! }));
    let reads = 0;
    const query = db.prepare.bind(db);
    db.prepare = ((sql: string) => {
      if (/FROM links WHERE source_id = \?( AND via = \?)?$/.test(sql)) reads++;
      return query(sql);
    }) as typeof db.prepare;
    try {
      // The same entries many times over: a file can hold any number of them.
      restoreLinkScopes(db, back.id, await body(src.id), Array.from({ length: 5 }, () => entries).flat());
      restoreSavedLinks(db, back.id, saved);
    } finally {
      db.prepare = query;
    }
    expect(reads).toBeLessThan(5);
    expect(links(back.id).filter((r) => r.scope === "key-a").length).toBe(N);
  });

  test("an export of both readings comes back with the plain words' writer, a key or the owner", async () => {
    const seesTheirs = (id: string) => getNoteTags(db, id).includes("theirs");
    setLinkScopeResolver(db, (s) => (s === "key-a" ? sees : s === "key-wide" ? seesTheirs : null));
    const h = await store.createNote("h", { path: "Hidden", tags: ["theirs"], ...own });
    for (const [path, plain, old] of [["Key", narrow, "key-wide"], ["Owner", own, "key-a"], ["Part", narrow, "key-wide"]] as const) {
      const src = await store.createNote(`| [[Hidden\\|x]] | ${path === "Part" ? "[[Hidden#h\\|y]]" : "[[Hidden]]"}`, { path, tags: ["mine"], ...plain });
      db.prepare("INSERT INTO links (source_id, via, relationship, written, text_key, state, scope, metadata, created_at) VALUES (?, 'body', 'wikilink', 'Hidden\\', 'hidden\\', 'missing', ?, '{}', '')").run(src.id, old);
    }
    // A real `[[Hidden\\]]` beside the owner's `[[Hidden]]` is the key's.
    const real = await store.createNote("[[Hidden\\]]", { path: "Real", tags: ["mine"], ...narrow });
    await store.updateNote(real.id, { content: "[[Hidden\\]] [[Hidden]]", ...own });
    const dir = mkdtempSync(join(tmpdir(), "link-rewrites-"));
    try {
      await exportVaultToDir(store, { outDir: dir, exportedAt: "2026-12-10T00:00:00.000Z" });
      await importPortableVault(store, { inDir: dir, blowAway: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    const back = async (path: string) => brief((await store.getNoteByPath(path))!.id);
    expect(await back("Key")).toEqual([{ words: "Hidden", state: "missing", target: null, scope: "key-a" }]);
    expect(await back("Part")).toEqual([{ words: "Hidden", state: "missing", target: null, scope: "key-a" }]);
    expect(await back("Real")).toContainEqual({ words: "Hidden\\", state: "missing", target: null, scope: "key-a" });
    expect(await back("Owner")).toEqual([{ words: "Hidden", state: "bound", target: h.id, scope: null }]);
  });

  test("the owner's own [[New]], bound by title to another record, follows the renamed one", async () => {
    await store.createNote("# New", { path: "Y", tags: ["mine"], ...own });
    const target = await store.createNote("t", { path: "Old", tags: ["mine"], ...own });
    const src = await store.createNote("[[Old]]", { path: "Src", tags: ["mine"], ...narrow });
    await store.updateNote(src.id, { content: "[[Old]] [[New]]", ...own });
    await store.updateNote(target.id, { path: "New", ...own });
    expect(brief(src.id)).toEqual([{ words: "New", state: "bound", target: target.id, scope: null }]);
  });

  test("a rename that only changes the case keeps the row, under the words as written now", async () => {
    const target = await store.createNote("t", { path: "old", tags: ["mine"], ...own });
    const src = await store.createNote("[[old]]", { path: "Src", tags: ["mine"], ...narrow });
    await store.updateNote(target.id, { path: "Old", ...own });
    expect(brief(src.id)).toEqual([{ words: "Old", state: "bound", target: target.id, scope: "key-a" }]);
  });

  test("a narrow key's rename whose new path holds a link of its own writes that link in its view", async () => {
    await store.createNote("h", { path: "Hidden", tags: ["theirs"], ...own });
    const target = await store.createNote("t", { path: "Old", tags: ["mine"], ...own });
    const src = await store.createNote("[[Old]]", { path: "Src", ...own });
    await store.updateNote(target.id, { path: "x]] [[Hidden", ...narrow });
    expect(brief(src.id).filter((r) => r.words === "Hidden")).toEqual([{ words: "Hidden", state: "missing", target: null, scope: "key-a" }]);
  });

  test("the owner's link stays the owner's", async () => {
    const target = await store.createNote("t", { path: "Old", ...own });
    const src = await store.createNote("[[Old]]", { path: "Src", ...own });
    await store.updateNote(target.id, { path: "New", ...own });
    expect(brief(src.id)).toEqual([{ words: "New", state: "bound", target: target.id, scope: null }]);
  });

  test("the text already held the new words: one row, never a narrow key's made wider", async () => {
    const target = await store.createNote("t", { path: "Old", tags: ["mine"], ...own });
    // The narrow key wrote both words.
    const both = await store.createNote("[[Old]] [[New]]", { path: "Both", tags: ["mine"], ...narrow });
    // The owner added [[New]] beside the key's [[Old]]: the words are the owner's too.
    const mixed = await store.createNote("[[Old]]", { path: "Mixed", tags: ["mine"], ...narrow });
    await store.updateNote(mixed.id, { content: "[[Old]] [[New]]", ...own });
    await store.updateNote(target.id, { path: "New", ...own });
    expect(brief(both.id)).toEqual([{ words: "New", state: "bound", target: target.id, scope: "key-a" }]);
    expect(brief(mixed.id)).toEqual([{ words: "New", state: "bound", target: target.id, scope: null }]);
  });

  test("a reference field's repaired value moves its row, so the link keeps its writer when the field is next saved", async () => {
    await store.upsertTagRecord("task", { fields: { refs: { type: "reference", many: true } as any } });
    const target = await store.createNote("t", { path: "Old", tags: ["mine"], ...own });
    const src = await store.createNote("", { path: "Src", tags: ["mine", "task"], metadata: { refs: ["Old"] }, ...narrow });
    await store.updateNote(target.id, { path: "New", ...own });
    expect((await store.getNote(src.id))!.metadata).toEqual({ refs: ["New"] });
    const field = { words: "New", state: "bound", target: target.id, scope: "key-a" };
    expect(brief(src.id)).toEqual([field] as any);
    // The owner adds a value beside it.
    const other = await store.createNote("o", { path: "Other", ...own });
    await store.updateNote(src.id, { metadata: { refs: ["New", "Other"] }, ...own });
    expect(brief(src.id)).toEqual([field, { words: "Other", state: "bound", target: other.id, scope: null }] as any);
  });
});

describe("a tag rename keeps the links of the text it rewrites", () => {
  test("[[_tags/old]] becomes [[_tags/new]] in the text and in the rows, bound as before, each with its writer", async () => {
    const config = await store.createNote("about work", { path: "_tags/work", tags: ["mine"], ...own });
    await store.createNote("tagged", { path: "T", tags: ["work"], ...own });
    const theirs = await store.createNote("[[_tags/work]] #work", { path: "A", tags: ["mine"], ...narrow });
    const owners = await store.createNote("[[_tags/work|the tag]]", { path: "B", ...own });
    const r = await store.renameTag("work", "job");
    expect(r).toMatchObject({ notes_rewritten: 2, paths_renamed: 1 });
    expect(await body(theirs.id)).toBe("[[_tags/job]] #job");
    expect(brief(theirs.id)).toEqual([{ words: "_tags/job", state: "bound", target: config.id, scope: "key-a" }]);
    expect(brief(owners.id)).toEqual([{ words: "_tags/job", state: "bound", target: config.id, scope: null }]);
  });

  test("a link still written with the old words in another case keeps its row beside the renamed one", async () => {
    await store.createNote("tagged", { path: "T", tags: ["work"], ...own });
    const src = await store.createNote("[[_tags/work]] [[_tags/Work]]", { path: "A", tags: ["mine"], ...narrow });
    await store.renameTag("work", "job");
    expect(await body(src.id)).toBe("[[_tags/job]] [[_tags/Work]]");
    expect(links(src.id).map((r) => [r.text_key, r.scope])).toEqual([["_tags/job", "key-a"], ["_tags/work", "key-a"]]);
  });

  test("a link out whose fragment is the tag follows the text", async () => {
    await store.createNote("tagged", { path: "T", tags: ["work"], ...own });
    const src = await store.createNote("[x](https://example.com/?#work)", { path: "A", ...own });
    await store.renameTag("work", "job");
    expect(links(src.id).map((r) => r.written)).toEqual(["https://example.com/?#job"]);
  });
});

describe("links.point", () => {
  const point = { point: [{ words: "foo bar", target: "Things/Target" }] };
  let target: string;
  beforeEach(async () => { target = (await store.createNote("t", { path: "Things/Target", ...own })).id; });

  test("in a table cell the pipe is escaped, so the row keeps its cells, and the link binds", async () => {
    const src = await store.createNote("| a | b |\n|---|---|\n| [[foo bar]] | baz |\n\nthen [[foo bar]]", { path: "S", ...own });
    await edit(src.id, point);
    expect(await body(src.id)).toBe("| a | b |\n|---|---|\n| [[Things/Target\\|foo bar]] | baz |\n\nthen [[Things/Target|foo bar]]");
    expect(brief(src.id)).toEqual([{ words: "Things/Target", state: "bound", target, scope: null }]);
  });

  test.each([
    ["a table with no outer pipes", "a | b\n--- | ---\n[[foo bar]] | baz", true],
    ["its header", "[[foo bar]] | b\n:-- | --:\nx | y", true],
    ["a row after one that is only code", "a | b\n--- | ---\n`x`\n[[foo bar]] | c", true],
    ["the header of a table in a list", "- | [[foo bar]] | b |\n  |---|---|\n  | x | y |", true],
    ["a row of a table in a list", "- | a | b |\n  |---|---|\n  [[foo bar]] | y", true],
    ["the header of a table in a quote in a list", "- > [[foo bar]] | b\n  > --- | ---\n  > x | y", true],
    ["a row of a table in a quote in a list", "- > a | b\n  > --- | ---\n  > [[foo bar]] | y", true],
    ["the header of a table in a list in a quote", "> 1. [[foo bar]] | b\n>    --- | ---\n>    x | y", true],
    ["the header of a table in a list in a list", "- - [[foo bar]] | b\n    --- | ---", true],
    ["a header with a pipe in a code span, which is a cell's end too", "`a|b` | [[foo bar]]\n--- | --- | ---", true],
    ["a header that goes on with a quoted paragraph from outside the quote", "> a\n[[foo bar]] | b\n> --- | ---", true],
    ["a list in a quote over dashes outside the list", "> - [[foo bar]] a | b\n> --- | ---", false],
    ["a quote in a list over dashes outside the quote", "- > [[foo bar]] a | b\n  --- | ---", false],
    ["the next item after a table in a list", "- a | b\n  --- | ---\n- [[foo bar]] c", false],
    ["a list item over dashes outside it", "- [[foo bar]] a | b\n---|---", false],
    ["a lone row", "| [[foo bar]] | baz |", true],
    ["a table in a quote", "> | a | b |\n> |---|---|\n> | [[foo bar]] | baz |", true],
    ["plain text", "see [[foo bar]] here", false],
    ["text with a pipe and no table", "this | that, [[foo bar]]", false],
    ["a heading over a rule", "[[foo bar]]\n---\ntext", false],
    ["a paragraph over dashes with fewer cells", "a | b | [[foo bar]]\n---|---\nmore", false],
    ["a header still short of a cell, which a bare pipe would fill", "[[foo bar]] | b\n---|---|---\nx | y | z", true],
    ["a one-column table with no pipe", "[[foo bar]]\n:-:\nx", true],
    ["a row after one of only `===`", "a | b\n--- | ---\n===\n[[foo bar]] | c", true],
    ["a row after one of only `--`", "a | b\n--- | ---\n--\n[[foo bar]] | c", true],
    ["a line that leaves the quote its table is in", "> a | b\n> --- | ---\n[[foo bar]] c", false],
    ["a quote over a table line outside it", "> [[foo bar]] a\n|---|", false],
    ["a list right after a table", "| a |\n|---|\n| x |\n- [[foo bar]]", false],
    ["a quote right after a table", "| a |\n|---|\n| x |\n> [[foo bar]]", false],
    ["text after a table and a quoted fence", "| a |\n|---|\n| x |\n> ```\n[[foo bar]]", false],
    ["text after a table in a code fence", "```\n| a |\n|---|\n```\n[[foo bar]]", false],
  ])("%s", async (_name, text, inTable) => {
    const src = await store.createNote(text, { path: "S", ...own });
    await edit(src.id, point);
    expect(await body(src.id)).toBe(text.replace("[[foo bar]]", `[[Things/Target${inTable ? "\\" : ""}|foo bar]]`));
  });

  test.each(["x]] [[Hidden", "a|b", "C# notes", "a[1]", "tick`s"])("a record whose path %p can't be written in a link isn't pointed at", async (path) => {
    await store.createNote("t", { path, ...own });
    for (const text of ["see [[foo bar]]", "| [[foo bar]] | baz |"]) {
      const src = await store.createNote(text, { ...own });
      const plan = await edit(src.id, { point: [{ words: "foo bar", target: path }] });
      expect(await body(src.id)).toBe(text);
      expect(plan.unpointed).toEqual([{ words: "foo bar", target: path, reason: "target_not_writable" }]);
    }
  });

  test("the words are the parser's: spaces around them don't matter, a broken bracket or a label isn't them", async () => {
    const src = await store.createNote("[[ foo bar#part ]] [[foo bar#a [[Other]] [[foo bar#a\nb]]", { path: "S", ...own });
    await edit(src.id, point);
    expect(await body(src.id)).toBe("[[Things/Target#part|foo bar]] [[foo bar#a [[Other]] [[foo bar#a\nb]]");
    const labelled = await store.createNote("| [[foo|x]] | b |", { path: "S2", ...own });
    const plan = await edit(labelled.id, { point: [{ words: "foo|x", target: "Things/Target" }] });
    expect(plan.unpointed).toMatchObject([{ reason: "words_not_found" }]);
  });

  test("a code span inside a link's words or part is kept, and `[[#Heading]]` is no link", async () => {
    await store.createNote("t", { path: "Target", ...own });
    const src = await store.createNote("[[w#The `foo` one]] [[Use `foo`]] [[Use `bar`]] [[#Heading]]", { ...own });
    await edit(src.id, { point: [{ words: "w", target: "Target" }, { words: "Use `foo`", target: "Target" }, { words: "#Heading", target: "Target" }] });
    expect(await body(src.id)).toBe("[[Target#The `foo` one|w]] [[Target|Use `foo`]] [[Use `bar`]] [[#Heading]]");
    const gone = await store.createNote("[[Target#The `foo` one]] [[Target `foo`]]", { ...own });
    await edit(gone.id, { remove: [{ target: "Target" }] });
    expect(await body(gone.id)).toBe("Target#The `foo` one Target `foo`");
  });

  test("the link goes to the record given even where the body has those words for another, or a key that can't see it", async () => {
    await store.createNote("a", { path: "People/Ada", ...own });
    const src = await store.createNote("[[Ada]] [[Ada|her]]", { ...own });
    const ada = await store.createNote("b", { path: "Ada", ...own });
    await edit(src.id, { point: [{ words: "Ada", target: ada.id }] });
    expect(await body(src.id)).toBe("[[Ada.md|Ada]] [[Ada|her]]");
    expect(links(src.id).find((r) => r.written === "Ada.md")!.target_id).toBe(ada.id);
    const theirs = await store.createNote("[[Hidden]] [[w]]", { tags: ["mine"], ...narrow });
    const hidden = await store.createNote("h", { path: "Hidden", tags: ["theirs"], ...own });
    await edit(theirs.id, { point: [{ words: "w", target: hidden.id }] });
    expect(links(theirs.id).filter((r) => r.target_id === hidden.id).map((r) => [r.written, r.scope])).toEqual([["Hidden.md", null]]);
  });

  test("a pointed link never takes another writer's row: one being removed, one still waiting, one under the old reading", async () => {
    const asKey = async (id: string, text: string, edits: Parameters<typeof planLinkEdits>[2]) => {
      const plan = planLinkEdits(db, { id }, edits, text, sees, "key-a");
      await store.updateNote(id, { content: plan.content!, ...narrow });
      applyLinkRemovals(db, plan.rows);
      return links(id);
    };
    const t = await store.createNote("t", { path: "T", tags: ["mine"], ...own });
    const removed = await store.createNote("[[T]] and [[w]]", { ...own });
    const after = await asKey(removed.id, "[[T]] and [[w]]", { remove: [{ target: "T" }], point: [{ words: "w", target: "T" }] });
    expect(after.map((r) => [r.target_id, r.scope])).toEqual([[t.id, "key-a"]]);

    const e = await store.createNote("e", { path: "E", tags: ["mine"], ...own });
    await store.createNote("x", { path: "E", extension: "csv", tags: ["theirs"], ...own });
    const waiting = await store.createNote("[[E]] [[w]]", { ...own });
    expect((await asKey(waiting.id, "[[E]] [[w]]", { point: [{ words: "w", target: "E" }] })).filter((r) => r.target_id === e.id)).toMatchObject([{ written: "E.md", scope: "key-a" }]);

    // A row under the old reading doesn't matter where the plain words have a row: nothing carries over.
    const both = await store.createNote("[[T]] [[w]]", { ...own });
    db.prepare("INSERT INTO links (source_id, via, relationship, written, text_key, state, scope, metadata, created_at) VALUES (?, 'body', 'wikilink', 'T\\', 't\\', 'missing', 'key-a', '{}', '')").run(both.id);
    await edit(both.id, { point: [{ words: "w", target: "T" }] });
    expect(await body(both.id)).toBe("[[T]] [[T|w]]");

    const hidden = await store.createNote("h", { path: "Hidden", tags: ["theirs"], ...own });
    const legacy = await store.createNote("| [[Hidden\\|x]] | [[w]] |", { tags: ["mine"], ...narrow });
    db.prepare("UPDATE links SET written = 'Hidden\\', text_key = 'hidden\\' WHERE source_id = ? AND text_key = 'hidden'").run(legacy.id);
    await edit(legacy.id, { point: [{ words: "w", target: "Hidden" }] });
    expect(links(legacy.id).filter((r) => r.target_id === hidden.id)).toMatchObject([{ written: "Hidden.md", scope: null }]);
  });

  test("removing and pointing at one record in one write leaves the pointed link its row", async () => {
    const src = await store.createNote("[[Things/Target]] and [[w]]", { ...own });
    await edit(src.id, { remove: [{ target: "Things/Target" }], point: [{ words: "w", target: "Things/Target" }] });
    expect(await body(src.id)).toBe("Things/Target and [[Things/Target|w]]");
    expect(links(src.id).map((r) => r.target_id)).toEqual([target]);
  });

  test("the name written finds the record: its extension when two share a path, its title when it has no path", async () => {
    await store.createNote("d", { path: "D", ...own });
    const csv = await store.createNote("a,b", { path: "D", extension: "csv", ...own });
    const titled = await store.createNote("# My title\n", { ...own });
    const nameless = await store.createNote("no title", { ...own });
    for (const [to, text] of [[csv, "[[D.csv|w]]"], [titled, "[[My title|w]]"]] as const) {
      const src = await store.createNote("[[w]]", { ...own });
      await edit(src.id, { point: [{ words: "w", target: to.id }] });
      expect(await body(src.id)).toBe(text);
      expect(links(src.id).map((r) => r.target_id)).toEqual([to.id]);
    }
    const src = await store.createNote("[[w]]", { ...own });
    expect((await edit(src.id, { point: [{ words: "w", target: nameless.id }] })).unpointed).toMatchObject([{ reason: "target_not_writable" }]);
    expect(await body(src.id)).toBe("[[w]]");
    // A key that sees only one of the two is told nothing of the other: it writes the plain path.
    const mine = await store.createNote("m", { path: "E", tags: ["mine"], ...own });
    await store.createNote("x", { path: "E", extension: "csv", tags: ["theirs"], ...own });
    expect(planLinkEdits(db, src, { point: [{ words: "w", target: mine.id }] }, "[[w]]", sees).content).toBe("[[E|w]]");
  });

  test("a sample in code is left alone, and words only there are not found", async () => {
    const src = await store.createNote("`[[foo bar]]` [[foo bar]]", { path: "S", ...own });
    await edit(src.id, point);
    expect(await body(src.id)).toBe("`[[foo bar]]` [[Things/Target|foo bar]]");
    const code = await store.createNote("`[[foo bar]]`", { path: "S2", ...own });
    expect((await edit(code.id, point)).unpointed).toMatchObject([{ reason: "words_not_found" }]);
  });

  test("a pointed table link survives a rename of its target, and links.remove leaves its label", async () => {
    const src = await store.createNote("| a |\n|---|\n| [[foo bar]] |", { path: "S", ...own });
    await edit(src.id, point);
    await store.updateNote(target, { path: "Things/New", ...own });
    expect(await body(src.id)).toBe("| a |\n|---|\n| [[Things/New\\|foo bar]] |");
    await edit(src.id, { remove: [{ target: "Things/New" }] });
    expect(await body(src.id)).toBe("| a |\n|---|\n| foo bar |");
    expect(links(src.id)).toEqual([]);
  });
});

describe("links.remove leaves code alone", () => {
  test.each([
    ["an inline span", "`[[Target]]`"],
    ["a span of two backticks holding one", "`` a ` [[Target]] ``"],
    ["a backtick fence", "```md\n[[Target]]\n```"],
    ["a longer fence holding a shorter one", "````\n```\n[[Target]]\n```\n[[Target]]\n````"],
    ["a tilde fence", "~~~\n[[Target|x]]\n~~~"],
    ["a fence showing a quoted fence", "```\n> ```\n[[Target]]\n> ```\n```"],
    ["a fence showing an indented one", "```\n    ```\n[[Target]]\n```"],
    ["a fence with a close shown indented in it", "   ```\n      ```\n[[Target]]\n   ```"],
    ["an indented block", "text\n\n    [[Target]]\n\n\t[[Target]]"],
    ["an indented block after a heading", "# H\n    [[Target]]"],
    ["an indented block in a list", "- a\n\n      [[Target]]"],
    ["an indented block in a quote", ">     [[Target]]"],
    ["an indented block after a list", "- a\n\nb\n\n    [[Target]]"],
    ["an indented block after one in a quote", "1. a\n>     # h\n    [[Target]]"],
    ["an indented block after a rule in a quote in a list", "- > ---\n      [[Target]]"],
    ["an indented block after a table", "| a |\n|---|\n| x |\n    [[Target]]"],
    ["an indented block after a heading over two lines", "h\n-\n    [[Target]]"],
    ["an indented block after an empty item", "- \n\n    [[Target]]"],
    ["a fence in a list whose item ends", "- ```\n  [[Target]]\n\nb"],
    ["a fence in a list", "- a\n  ```\n  [[Target]]\n  ```"],
    ["a fence in a quote", "> ~~~\n> ![[Target]]\n> ~~~"],
  ])("%s", async (_name, code) => {
    await store.createNote("t", { path: "Target", ...own });
    const src = await store.createNote(`see [[Target]]\n\n${code}\n\nand [[Target#part|this]] end`, { path: "S", ...own });
    expect(links(src.id).length).toBe(1);
    await edit(src.id, { remove: [{ target: "Target" }] });
    expect(await body(src.id)).toBe(`see Target\n\n${code}\n\nand this end`);
    expect(links(src.id)).toEqual([]);
  });

  test("every way the parser reads a link to it goes, and no other link with it", async () => {
    await store.createNote("t", { path: "Target", ...own });
    await store.createNote("o", { path: "Other", ...own });
    for (const [text, after] of [
      ["[[ Target ]] [[Target | x]] [[Target|]] | [[Target \\|y]] |", "Target x Target | y |"],
      ["[[Target|a [[Other]] and [[Target]]", "[[Target|a [[Other]] and Target"],
      ["[[Target#a [[Other]] and [[Target]]", "[[Target#a [[Other]] and Target"],
    ] as const) {
      const src = await store.createNote(text, { ...own });
      await edit(src.id, { remove: [{ target: "Target" }] });
      expect(await body(src.id)).toBe(after);
      expect(links(src.id).map((r) => r.written)).toEqual(text.includes("Other") ? ["Other"] : []);
    }
  });

  test("backticks that aren't code hide no link", async () => {
    await store.createNote("t", { path: "Target", ...own });
    for (const [text, after] of [
      ["\\`[[Target]]\\`", "\\`Target\\`"],
      ["> ~~~\n> a\n\n[[Target]]\n\n> ~~~\n> b\n> ~~~", "> ~~~\n> a\n\nTarget\n\n> ~~~\n> b\n> ~~~"],
      ["> ```\n> [[Target]]\n", "> ```\n> Target\n"],
      // Indented, and still text: a paragraph going on, or the content of a list item.
      ["a\n    [[Target]]", "a\n    Target"],
      ["> a\n    [[Target]]", "> a\n    Target"],
      ["- a\n\n    [[Target]]", "- a\n\n    Target"],
      ["1. a\n2. b\n\n   - c\n\n      [[Target]]", "1. a\n2. b\n\n   - c\n\n      Target"],
      ["- a\n\t- b\n\n\t\t[[Target]]", "- a\n\t- b\n\n\t\tTarget"],
      ["- a\n    - [[Target]]", "- a\n    - Target"],
      ["- \n  a\n\n    [[Target]]", "- \n  a\n\n    Target"],
      ["> ```\n> [[Target]]\n\n", "> ```\n> Target\n\n"],
      ["one ` alone\n[[Target]] and ` again", "one ` alone\nTarget and ` again"],
      ["``` never closed\n[[Target]]", "``` never closed\nTarget"],
      ["`` a ` [[Target]] ` b", "`` a ` [[Target]] ` b"],
      ["[[Target|`shown`]]", "`shown`"],
    ] as const) {
      const src = await store.createNote(text, { ...own });
      await edit(src.id, { remove: [{ target: "Target" }] });
      expect(await body(src.id)).toBe(after);
    }
  });
});

test("the link parser, the external-link parser and the rename rewrite skip the same code", () => {
  const text = "~~~\n[[In]] <https://in.example/>\n~~~\n`` ` [[In]] `` [[Out]] <https://out.example/>";
  expect(parseWikilinks(text).map((l) => l.target)).toEqual(["Out"]);
  expect(parseExternalLinks(text).map((l) => l.uri)).toEqual(["https://out.example/"]);
  expect(rewriteWikilinkTargets(text, () => "New")).toBe(text.replace("[[Out]]", "[[New]]"));
});

test("long bodies are read in linear time: unclosed fences, many spans on one line, many matches", async () => {
  const src = await store.createNote("", { path: "Long", ...own });
  await store.createNote("t", { path: "Target", ...own });
  const t0 = performance.now();
  parseWikilinks("```a\n~~~~\n".repeat(20_000) + "` `` ``` [[X]]");
  parseWikilinks("`a` ".repeat(200_000));
  parseWikilinks("- ".repeat(100_000) + "x\n" + "> ".repeat(100_000) + "\n    a".repeat(50_000));
  parseWikilinks("> ```\n\n".repeat(50_000));
  parseWikilinks("\\``".repeat(30_000));
  planLinkEdits(db, src, { point: [{ words: "w", target: "Target" }] }, "- > [[w]] | b\n  > --- | ---\n".repeat(20_000));
  planLinkEdits(db, src, { point: [{ words: "w", target: "Target" }] }, "[[w]] | b\n".repeat(50_000));
  expect(performance.now() - t0).toBeLessThan(6_000);
});
