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
import { newVaultIdentity, storedVaultId, vaultId } from "./vault-id.ts";
import { planLinkEdits, applyLinkRemovals, type LinkPointItem, type LinkRemoveItem } from "./link-writes.ts";
import { parseExternalLinks, parseWikilinks, restoreLinkScope, restoreSavedLinks, rewriteWikilinkTargets, setLinkScopeResolver, sharedScope, snapshotLinks, type LinkRow } from "./wikilinks.ts";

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

/** The scope of a row two keys share. */
const both = (...keys: string[]) => sharedScope(keys[0]!, keys[1]!);
const UNKNOWN = "unknown:two-keys";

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

  // The new path is the renamer's text. Where it doesn't read as the renamed record, it is the renamer's link too.
  for (const [how, taken, path] of [
    ["ends the link early", { path: "Hidden" }, "Hidden]] [[Other"],
    ["reads as a part of another record", { path: "Hidden" }, "Hidden#x"],
    ["reads as another record under a label", { path: "Hidden" }, "Hidden|x"],
    ["reads as another record's path and extension", { path: "Hidden", extension: "csv" }, "Hidden.csv"],
  ] as const) {
    test(`a narrow key's rename can't turn the owner's link to a record it can't see: a path that ${how}`, async () => {
      const hidden = await store.createNote("secret", { ...taken, tags: ["theirs"], ...own });
      const target = await store.createNote("t", { path: "Old", tags: ["mine"], ...own });
      const src = await store.createNote("[[Old]]", { path: "Src", tags: ["mine"], ...own });
      await store.updateNote(target.id, { path, ...narrow });
      expect(await body(src.id)).toContain("[[Hidden");
      expect(links(src.id).map((r) => r.target_id)).not.toContain(hidden.id);
      // Nor later, when the record it can't see comes back to the name.
      await store.updateNote(hidden.id, { path: "Away", ...own });
      await store.updateNote(hidden.id, { path: "Hidden", ...own });
      await store.updateNote(src.id, { content: `${await body(src.id)} more`, ...narrow });
      expect(links(src.id).map((r) => r.target_id)).not.toContain(hidden.id);
    });
  }

  test("nor a link in a field: a path that is another record's id", async () => {
    await store.upsertTagRecord("mine", { fields: { about: { type: "reference" } } } as never);
    const hidden = await store.createNote("secret", { id: "hidden-one", tags: ["theirs"], ...own });
    const target = await store.createNote("t", { path: "Old", tags: ["mine"], ...own });
    const src = await store.createNote("s", { path: "Src", tags: ["mine"], metadata: { about: "Old" }, ...own });
    expect(links(src.id).map((r) => r.target_id)).toEqual([target.id]);
    await store.updateNote(target.id, { path: hidden.id, ...narrow });
    expect((await store.getNote(src.id))!.metadata).toMatchObject({ about: hidden.id });
    await store.updateNote(src.id, { metadata: { about: hidden.id, n: 1 }, ...own });
    expect(brief(src.id)).toEqual([{ words: hidden.id, state: "missing", target: null, scope: "renamed:key-a" }]);
  });

  test("nor by a name a hidden record shares, once the renamed record is gone", async () => {
    const hidden = await store.createNote("secret", { path: "a/Secret", tags: ["theirs"], ...own });
    const target = await store.createNote("t", { path: "Old", tags: ["mine"], ...own });
    const src = await store.createNote("[[Old]]", { path: "Src", tags: ["mine"], ...own });
    await store.updateNote(target.id, { path: "Secret", ...narrow });
    expect(brief(src.id)).toEqual([{ words: "Secret", state: "bound", target: target.id, scope: "renamed:key-a" }]);
    await store.deleteNote(target.id, own);
    await store.updateNote(src.id, { content: "[[Secret]] .", ...narrow });
    expect(links(src.id).map((r) => r.target_id)).not.toContain(hidden.id);
  });

  test("nor a record's link to itself, which had no row: the words a narrow rename puts there are that key's", async () => {
    const hidden = await store.createNote("secret", { path: "Hidden", tags: ["theirs"], ...own });
    for (const path of ["Hidden#x", "Hidden|x", "Hidden]] [[x"]) {
      const self = await store.createNote("me [[Old]]", { path: "Old", tags: ["mine"], ...own });
      await store.updateNote(self.id, { path, ...narrow });
      await store.updateNote(self.id, { content: `${await body(self.id)} .`, ...own });
      expect(brief(self.id).find((r) => r.words === "Hidden")).toEqual({ words: "Hidden", state: "missing", target: null, scope: "key-a" });
      expect(links(self.id).map((r) => r.target_id)).not.toContain(hidden.id);
      await store.deleteNote(self.id, own);
    }
  });

  test("a narrow renamer the door gives no name: every link its rename wrote waits for good, and none is the owner's", async () => {
    await store.createNote("secret", { path: "Hidden", tags: ["theirs"], ...own });
    const self = await store.createNote("me [[Old]]", { path: "Old", tags: ["mine"], ...own });
    const src = await store.createNote("[[Old]]", { path: "Src", tags: ["mine"], ...own });
    await store.updateNote(self.id, { path: "Hidden]] [[Hidden/too", ...own, linkVisible: sees, linkScope: null });
    expect([...new Set(links(self.id).map((r) => r.scope))]).toEqual([UNKNOWN]);
    // The link it renamed, and the one its path put beside it.
    expect(links(src.id).map((r) => r.scope).sort()).toEqual([`renamed:${UNKNOWN}`, UNKNOWN]);
  });

  test("an owner's rename leaves each link its writer's", async () => {
    const target = await store.createNote("t", { path: "Old", tags: ["mine"], ...own });
    const src = await store.createNote("[[Old]]", { path: "Src", tags: ["mine"], ...own });
    const theirs = await store.createNote("[[Old]]", { path: "Src2", tags: ["mine"], ...narrow });
    await store.updateNote(target.id, { path: "New", ...own });
    expect([src, theirs].map((n) => brief(n.id)[0]!.scope)).toEqual([null, "key-a"]);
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

  test("words two keys come to share bind only where both can see; the owner adds nothing to a key's", async () => {
    const seesTheirs = (id: string) => getNoteTags(db, id).some((t) => t === "mine" || t === "theirs");
    setLinkScopeResolver(db, (s) => (s === "key-a" ? sees : s === "key-wide" ? seesTheirs : null));
    const wide = { linkVisible: seesTheirs, linkScope: "key-wide", ...own };
    const target = await store.createNote("t", { path: "Old", tags: ["theirs"], ...own });
    for (const [i, other] of [wide, own].entries()) {
      const src = await store.createNote("[[New]]", { path: `S${i}`, tags: ["mine"], ...narrow });
      await store.updateNote(src.id, { content: "[[New]] [[Old]]", ...other });
    }
    const seen = await store.createNote("s", { path: "Seen", tags: ["mine"], ...own });
    const now = await store.createNote("[[Now]]", { path: "Both", tags: ["mine"], ...wide });
    await store.updateNote(now.id, { content: "[[Now]] [[Seen]]", ...narrow });

    await store.updateNote(target.id, { path: "New", ...own });
    await store.updateNote(seen.id, { path: "Now", ...own });

    // key-a wrote `[[New]]` and can't see the record: it doesn't bind there in the other writer's view.
    for (const [path, scope] of [["S0", both("key-a", "key-wide")], ["S1", "key-a"]] as const) {
      expect(brief((await store.getNoteByPath(path))!.id)).toEqual([{ words: "New", state: "missing", target: null, scope }]);
    }
    expect(brief(now.id)).toEqual([{ words: "Now", state: "bound", target: seen.id, scope: both("key-a", "key-wide") }]);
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

  test("two keys' links that come to share words: it waits for a record both can see", async () => {
    const seesAll = (id: string) => getNoteTags(db, id).some((t) => t === "mine" || t === "theirs");
    setLinkScopeResolver(db, (s) => (s === "key-a" ? sees : s === "key-wide" ? seesAll : null));
    await store.createNote("h", { path: "Hidden", tags: ["theirs"], ...own });
    const insert = db.prepare("INSERT INTO links (source_id, via, relationship, written, text_key, state, scope, metadata, created_at) VALUES (?, 'body', 'wikilink', ?, lower(?), 'missing', ?, '{}', '')");
    const waits = [{ words: "Hidden", state: "missing", target: null, scope: both("key-a", "key-wide") }];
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
    const again = await store.createNote("[[Hidden]]", { path: "Rewritten", tags: ["mine"], linkVisible: seesAll, linkScope: "key-wide", ...own });
    const dir = mkdtempSync(join(tmpdir(), "link-rewrites-"));
    try {
      await exportVaultToDir(store, { outDir: dir, exportedAt: "2026-12-10T00:00:00.000Z" });
      // Merged into a vault where the words are another key's by now: the export's key has them back.
      db.prepare("UPDATE links SET scope = 'key-a', state = 'missing', target_id = NULL, bound_at = NULL WHERE source_id = ?").run(again.id);
      await importPortableVault(store, { inDir: dir });
      expect(brief(again.id)).toMatchObject([{ state: "bound", scope: "key-wide" }]);
      await importPortableVault(store, { inDir: dir, blowAway: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    for (const key of ["key-a", "key-wide"]) expect(brief((await store.getNoteByPath(`By ${key}`))!.id)).toEqual(waits);
  });

  test("a narrow key's one old row for `[[Hidden\\]]` and `[[Hidden\\|x]]` goes to neither link in a wider view, whoever writes, restores or imports next", async () => {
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
    const waits = { state: "missing", target_id: null, scope: UNKNOWN };

    const appended = await legacy("Appended", narrow);
    await store.updateNote(appended, { append: " more", ...wide });
    expect(hidden(appended)).toMatchObject(waits);
    expect(links(appended).find((r) => r.text_key === "hidden\\")).toMatchObject({ ...waits, scope: "key-a" });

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
      expect(hidden(renamedWides)).toMatchObject(waits);
      await store.updateNote(renamedWides, { append: " more", ...narrow });
      expect(hidden(renamedWides)).toMatchObject(waits);
      await importPortableVault(store, { inDir: dir, blowAway: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    expect(hidden((await store.getNoteByPath("Exported"))!.id)).toMatchObject({ ...waits, scope: UNKNOWN });
    expect(brief((await store.getNoteByPath("Slashes"))!.id)).toEqual([{ words: "Slash\\\\", state: "missing", target: null, scope: "key-a" }]);
  });

  test("two keys that each see another record of the name: a link that may be either's binds in neither's view", async () => {
    const seesTheirs = (id: string) => getNoteTags(db, id).some((t) => t === "theirs" || t === "shared");
    const seesMine = (id: string) => getNoteTags(db, id).some((t) => t === "mine" || t === "shared");
    setLinkScopeResolver(db, (s) => (s === "key-a" ? seesMine : s === "key-b" ? seesTheirs : null));
    const a = { linkVisible: seesMine, linkScope: "key-a", ...own };
    const b = { linkVisible: seesTheirs, linkScope: "key-b", ...own };
    await store.createNote("1", { path: "m/Hidden", tags: ["mine"], ...own });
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
      expect(hidden(edited)).toMatchObject({ state: "missing", target_id: null, scope: UNKNOWN });
    }
    // A restore by the other key.
    const saved = snapshotLinks(db, await legacy(a));
    const restored = await store.createNote(text, { tags: ["shared"], ...b });
    expect(hidden(restored.id)).toMatchObject({ target_id: theirs.id, scope: "key-b" });
    restoreSavedLinks(db, restored.id, saved, { visible: seesTheirs, scope: "key-b" });
    expect(hidden(restored.id)).toMatchObject({ state: "missing", target_id: null, scope: UNKNOWN });
    // Two keys' rows that come to the same words, by a rename, a save, an import or a restore, in either order: one row
    // that waits, whoever saves next.
    const waits = [{ words: "Hidden", state: "missing", target: null, scope: both("key-a", "key-b") }];
    const stays = async (id: string) => {
      expect(brief(id)).toEqual(waits);
      for (const as of [b, a, own]) {
        await store.updateNote(id, { append: " more", ...as });
        expect(brief(id)).toEqual(waits);
      }
    };
    const row = (id: string, words: string, scope: string) => db.prepare("INSERT INTO links (source_id, via, relationship, written, text_key, state, scope, metadata, created_at) VALUES (?, 'body', 'wikilink', ?, lower(?), 'missing', ?, '{}', '')").run(id, words, words, scope);
    for (const [one, two] of [["key-a", "key-b"], ["key-b", "key-a"]] as const) {
      const moved = await store.createNote("[[One]] [[Two]]", { ...own });
      db.prepare("DELETE FROM links WHERE source_id = ?").run(moved.id);
      row(moved.id, "One", one);
      row(moved.id, "Two", two);
      moveLinkRows(db, moved.id, "body", "wikilink", [["One", "Hidden"], ["Two", "Hidden"]]);
      expect(brief(moved.id)).toEqual(waits);
      // The same with a row that was there under the new words.
      const had = await store.createNote("[[One]] [[Two]] [[Hidden]]", { ...own });
      db.prepare("DELETE FROM links WHERE source_id = ?").run(had.id);
      for (const [words, scope] of [["One", one], ["Two", two], ["Hidden", one]] as const) row(had.id, words, scope);
      moveLinkRows(db, had.id, "body", "wikilink", [["One", "Hidden"], ["Two", "Hidden"]]);
      expect(brief(had.id)).toEqual(waits);
      const body = "[[Hidden \\|x]] [[Hidden\\|y]]";
      const spelled = await store.createNote(body, { ...own });
      db.prepare("DELETE FROM links WHERE source_id = ?").run(spelled.id);
      row(spelled.id, "Hidden \\", one);
      row(spelled.id, "Hidden\\", two);
      const saved = snapshotLinks(db, spelled.id);
      await store.updateNote(spelled.id, { append: " more", ...own });
      await stays(spelled.id);
      const imported = await store.createNote(body, { ...own });
      restoreLinkScopes(db, imported.id, body, saved.map((l) => ({ via: "body", relationship: l.relationship, words: l.written, scope: l.scope! })));
      await stays(imported.id);
      const again = await store.createNote(body, { ...own });
      restoreSavedLinks(db, again.id, saved);
      await stays(again.id);
    }
  });

  test("a restore by another key keeps the writer's view beside its own", async () => {
    const seesAll = (id: string) => getNoteTags(db, id).some((t) => t === "mine" || t === "theirs");
    setLinkScopeResolver(db, (s) => (s === "key-a" ? sees : s === "key-wide" ? seesAll : null));
    const wide = { linkVisible: seesAll, linkScope: "key-wide", ...own };
    await store.createNote("h", { path: "Hidden", tags: ["theirs"], ...own });
    const waits = { state: "missing", target_id: null };
    const hidden = (id: string) => links(id).filter((r) => r.text_key.startsWith("hidden"));
    for (const [text, by, to] of [["[[Hidden\\]] [[Hidden\\|x]]", narrow, wide], ["[[Hidden]]", narrow, wide], ["[[Hidden]]", wide, narrow]] as const) {
      const n = await store.createNote(text, { tags: ["mine"], ...by });
      db.prepare("DELETE FROM links WHERE source_id = ? AND text_key = 'hidden' AND ? LIKE '%|%'").run(n.id, text);
      const saved = snapshotLinks(db, n.id);
      const back = await store.createNote(text, { tags: ["mine"], ...to });
      restoreSavedLinks(db, back.id, saved, { visible: to.linkVisible, scope: to.linkScope });
      expect(hidden(back.id).length).toBe(text.includes("|") ? 2 : 1);
      expect(hidden(back.id).at(-1)).toMatchObject({ ...waits, scope: both("key-a", "key-wide") });
      if (text.includes("|")) expect(hidden(back.id).map((r) => [r.text_key, r.state, r.scope])).toContainEqual(["hidden", "missing", UNKNOWN]);
    }
    // One whose key can't be placed any more, and that waited, still waits.
    const waited = await store.createNote("[[Hidden]]", { tags: ["mine"], ...narrow, linkScope: "key-gone" });
    const again = await store.createNote("[[Hidden]]", { tags: ["mine"], ...wide });
    restoreSavedLinks(db, again.id, snapshotLinks(db, waited.id), { visible: seesAll, scope: "key-wide" });
    expect(hidden(again.id)).toMatchObject([{ state: "missing", target_id: null, scope: both("key-gone", "key-wide") }]);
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
    expect(await body(made[0]!)).toContain("[[New\\|x]]");
    for (const id of made) expect(links(id).find((r) => r.text_key === "new")).toMatchObject({ state: "missing", scope: UNKNOWN });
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
    const n = await store.createNote("[[_tags/area]]", { tags: ["mine"], ...wide });
    expect(brief(n.id)).toMatchObject([{ state: "missing" }]);
    await store.renameTag("area", "zone");
    expect(links(n.id).find((r) => r.text_key === "_tags/zone")).toMatchObject({ state: "bound" });
  });

  describe("a row two keys share binds only onto what both can see, then and later", () => {
    const has = (...tags: string[]) => (id: string) => getNoteTags(db, id).some((t) => tags.includes(t));
    const views: Record<string, (id: string) => boolean> = { "key-a": has("mine", "shared"), "key-b": has("theirs", "shared") };
    const as = (k: string) => ({ linkVisible: views[k]!, linkScope: k, ...own });
    const writer = (k: string) => ({ visible: views[k]!, scope: k });
    const hidden = (id: string) => links(id).find((r) => r.text_key === "hidden");
    const put = (id: string, words: string, scope: string | null, target: string | null = null) =>
      db.prepare("INSERT INTO links (source_id, via, relationship, written, text_key, state, target_id, bound_at, scope, metadata, created_at) VALUES (?, 'body', 'wikilink', ?, lower(?), ?, ?, ?, ?, '{}', '')")
        .run(id, words, words, target ? "bound" : "missing", target, target && "2026-01-01T00:00:00.000Z", scope);
    const bare = async (text: string) => {
      const n = await store.createNote(text, { ...own });
      db.prepare("DELETE FROM links WHERE source_id = ?").run(n.id);
      return n.id;
    };
    /** Private records of either key come and go under the name; then one both see. */
    const onlyShared = async (id: string) => {
      for (const tag of ["mine", "theirs"]) {
        const decoy = await store.createNote("x", { path: "Hidden", tags: [tag], ...own });
        await store.updateNote(id, { append: " more", ...own });
        expect(hidden(id)).toMatchObject({ state: "missing", target_id: null });
        await store.deleteNote(decoy.id, own);
      }
      const shared = await store.createNote("x", { path: "Hidden", tags: ["shared"], ...own });
      expect(hidden(id)).toMatchObject({ state: "bound", target_id: shared.id });
      await store.deleteNote(shared.id, own);
      const decoy = await store.createNote("x", { path: "Hidden", tags: ["mine"], ...own });
      expect(hidden(id)).toMatchObject({ target_id: null });
      await store.deleteNote(decoy.id, own);
      db.prepare("DELETE FROM notes WHERE id = ?").run(id);
    };
    beforeEach(() => setLinkScopeResolver(db, (s) => views[s] ?? null));

    for (const [one, two] of [["key-a", "key-b"], ["key-b", "key-a"]] as const) {
      test(`merged while no such record exists (${one} first)`, async () => {
        const moved = await bare("[[Hidden]] [[Hidden]]");
        put(moved, "One", one);
        put(moved, "Two", two);
        moveLinkRows(db, moved, "body", "wikilink", [["One", "Hidden"], ["Two", "Hidden"]]);
        await onlyShared(moved);
        const text = "[[Hidden \\|x]] [[Hidden\\|y]]";
        const old = async () => {
          const id = await bare(text);
          put(id, "Hidden \\", one);
          put(id, "Hidden\\", two);
          return id;
        };
        const edited = await old();
        await store.updateNote(edited, { append: " more", ...own });
        await onlyShared(edited);
        const saved = snapshotLinks(db, await old());
        const restored = await store.createNote(text, { ...own });
        restoreSavedLinks(db, restored.id, saved);
        await onlyShared(restored.id);
        const imported = await store.createNote(text, { ...own });
        restoreLinkScopes(db, imported.id, text, saved.map((l) => ({ via: "body", relationship: l.relationship, words: l.written, scope: l.scope! })));
        await onlyShared(imported.id);
      });

      test(`${two} restores a note ${one} wrote`, async () => {
        const n = await store.createNote("[[Hidden]]", as(one));
        const back = await store.createNote("[[Hidden]]", as(two));
        restoreSavedLinks(db, back.id, snapshotLinks(db, n.id), writer(two));
        await onlyShared(back.id);
      });
    }

    test("each sees a record of its own at the restore: the link waits", async () => {
      const mine = await store.createNote("1", { path: "m/Hidden", tags: ["mine"], ...own });
      await store.createNote("2", { path: "t/Hidden", tags: ["theirs"], ...own });
      const n = await store.createNote("[[Hidden]]", as("key-a"));
      expect(hidden(n.id)).toMatchObject({ target_id: mine.id });
      const back = await store.createNote("[[Hidden]]", as("key-b"));
      restoreSavedLinks(db, back.id, snapshotLinks(db, n.id), writer("key-b"));
      expect(hidden(back.id)).toMatchObject({ state: "missing", target_id: null });
    });

    test("a row the owner wrote and one a key wrote come to the same words: the key's view, bound or not, in either order", async () => {
      const t = await store.createNote("t", { path: "Hidden", tags: ["shared"], ...own });
      for (const order of [[0, 1], [1, 0]]) {
        const id = await bare("[[Hidden]] [[Hidden]]");
        put(id, "One", null);
        put(id, "Two", "key-a", t.id);
        moveLinkRows(db, id, "body", "wikilink", order.map((i) => [["One", "Hidden"], ["Two", "Hidden"]][i] as [string, string]));
        expect(brief(id)).toEqual([{ words: "Hidden", state: "bound", target: t.id, scope: "key-a" }]);
      }
    });

    test("a gone key's bound link stays bound whoever restores it, but never heals onto another record", async () => {
      for (const by of ["key-b", null]) {
        const t = await store.createNote("t", { path: "Hidden", tags: ["shared"], ...own });
        const n = await store.createNote("[[Hidden]]", { linkVisible: views["key-a"]!, linkScope: "key-gone", ...own });
        db.prepare("INSERT INTO links (source_id, via, relationship, written, text_key, state, target_id, bound_at, scope, metadata, created_at) SELECT source_id, 'direct', 'about', written, text_key, state, target_id, bound_at, scope, '{}', '' FROM links WHERE source_id = ?").run(n.id);
        const back = await store.createNote("[[Hidden]]", by ? as(by) : own);
        restoreSavedLinks(db, back.id, snapshotLinks(db, n.id), by ? writer(by) : undefined);
        expect(links(back.id).map((r) => r.target_id)).toEqual([t.id, t.id]);
        await store.deleteNote(t.id, own);
        const decoy = await store.createNote("d", { path: "Hidden", tags: ["theirs"], ...own });
        await store.updateNote(back.id, { append: " more", ...own });
        expect(links(back.id).map((r) => r.target_id)).toEqual([null, null]);
        await store.deleteNote(decoy.id, own);
      }
    });

    test("one key gone, the other's view still counts at a restore, for text links and direct ones", async () => {
      const t = await store.createNote("t", { path: "Hidden", tags: ["shared"], ...own });
      const waiting = { state: "missing", target_id: null };
      for (const scope of ["key-a", both("key-a", "key-gone")]) {
        const n = await bare("[[Hidden]]");
        put(n, "Hidden", scope, t.id);
        const text = snapshotLinks(db, n);
        const saved = [...text, ...text.map((l) => ({ ...l, via: "direct" as const, relationship: "about" }))];
        const back = await store.createNote("[[Hidden]]", own);
        restoreSavedLinks(db, back.id, saved);
        expect(links(back.id)).toMatchObject([{ target_id: t.id }, { target_id: t.id }]);
        db.prepare("DELETE FROM note_tags WHERE note_id = ?").run(t.id);
        const later = await store.createNote("[[Hidden]]", own);
        restoreSavedLinks(db, later.id, saved);
        expect(links(later.id)).toMatchObject([waiting, waiting]);
        db.prepare("INSERT INTO note_tags (note_id, tag_name) VALUES (?, 'shared')").run(t.id);
      }
    });

    test("a direct link a key restores waits for a record both can see", async () => {
      const n = await store.createNote("n", own);
      const saved = [{ via: "direct" as const, relationship: "about", written: "Hidden", scope: "key-a", target: null, metadata: {} }];
      restoreSavedLinks(db, n.id, saved as never, writer("key-b"));
      await store.createNote("1", { path: "Hidden", tags: ["mine"], ...own });
      expect(links(n.id)).toMatchObject([{ state: "missing", scope: both("key-a", "key-b") }]);
    });

    test("a shared scope that can't be read binds nothing", async () => {
      for (const list of ["", "[]", "{}", "[1]", '["both:[]"]']) {
        const id = await bare("[[Hidden]]");
        put(id, "Hidden", `both:${list}`);
      }
      await store.createNote("1", { path: "Hidden", tags: ["shared"], ...own });
      expect(db.prepare("SELECT DISTINCT state FROM links").all()).toEqual([{ state: "missing" }]);
    });

    test("a key's new [[X\\]] doesn't take the old row of [[X\\|label]], someone else's", async () => {
      await store.createNote("# Hidden\\", { path: "h", tags: ["mine"], ...own });
      for (const theirs of ["key-a", null]) {
        for (const content of ["[[Hidden\\]]", "[[Hidden\\|x]] [[Hidden\\]]"]) {
          const id = await bare("[[Hidden\\|x]]");
          put(id, "Hidden\\", theirs);
          await store.updateNote(id, { content, ...as("key-b") });
          expect(links(id).find((l) => l.text_key === "hidden\\")).toMatchObject({ state: "missing", scope: "key-b" });
        }
      }
    });

    test("a link out whose address ends as an old reading does keeps its row", async () => {
      const n = await store.createNote("[[https://ex.com/b\\|x]] <https://ex.com/b\\>", own);
      const out = () => links(n.id).find((l) => l.state === "external");
      expect(out()).toMatchObject({ written: "https://ex.com/b\\" });
      db.prepare("UPDATE links SET created_at = '2020' WHERE state = 'external'").run();
      await store.updateNote(n.id, { append: " more", ...own });
      expect(out()).toMatchObject({ created_at: "2020" });
    });

    test("two old rows for the same words, one of them for both spellings: the link waits for good", async () => {
      await store.createNote("t", { path: "Hidden", tags: ["theirs"], ...own });
      const id = await bare("[[Hidden\\]] [[Hidden\\|x]] [[Hidden \\| y]]");
      put(id, "Hidden\\", "key-a");
      put(id, "Hidden \\", "key-b");
      await store.updateNote(id, { append: " more", ...own });
      expect(hidden(id)).toMatchObject({ state: "missing", scope: UNKNOWN });
    });

    test("a bound link stays bound when an old row of the same key's comes to its words, whatever became of the key", async () => {
      const t = await store.createNote("t", { path: "Hidden", tags: ["mine"], ...own });
      for (const [text, words] of [["[[Hidden]] [[Hidden\\|x]]", "Hidden"], ["[[Hidden\\|x]] [[Hidden \\|y]]", "Hidden \\"]] as const) {
        const id = await bare(text);
        put(id, words, "key-gone", t.id);
        put(id, "Hidden\\", "key-gone");
        await store.updateNote(id, { append: " more", ...own });
        expect(brief(id)).toEqual([{ words: "Hidden", state: "bound", target: t.id, scope: "key-gone" }]);
      }
    });

    test("a gone key's link that lost its record waits on, when the record and then the note come back", async () => {
      const t = await store.createNote("t", { path: "Hidden", tags: ["shared"], ...own });
      const id = await bare("[[Hidden]]");
      put(id, "Hidden", "key-gone", t.id);
      const text = snapshotLinks(db, id)[0]!;
      restoreSavedLinks(db, id, [{ ...text, via: "direct", relationship: "about" }]);
      db.prepare("UPDATE links SET state = 'orphaned', was_id = target_id, target_id = NULL, bound_at = NULL").run();
      const now = snapshotLinks(db, id);
      // An older version's saved links don't say which were bound.
      for (const saved of [now, now.map(({ bound: _, ...l }) => l)]) {
        const back = await store.createNote("[[Hidden]]", own);
        restoreSavedLinks(db, back.id, saved);
        expect(links(back.id).map((l) => [l.via, l.state])).toEqual([["body", "missing"], ["direct", "missing"]]);
      }
    });

    test("a key removes by its words a link it shares, though it can't see the record any more", async () => {
      const t = await store.createNote("t", { path: "Hidden", tags: ["theirs"], ...own });
      for (const [scope, mine] of [["key-a", true], [both("key-a", "key-b"), true], ["key-b", false], [UNKNOWN, false]] as const) {
        const id = await bare("no text link");
        put(id, "Hidden", scope, t.id);
        db.prepare("UPDATE links SET via = 'direct', relationship = 'about' WHERE source_id = ?").run(id);
        const plan = planLinkEdits(db, { id }, { remove: [{ target: "Hidden" }] }, "no text link", views["key-a"], "key-a");
        expect(plan.rows.length).toBe(mine ? 1 : 0);
      }
    });

    test("links.point writes no words that an old row is about to take from the writer, and the plain ones otherwise", async () => {
      const t = await store.createNote("t", { path: "Hidden", tags: ["mine"], ...own });
      for (const [text, rows, name] of [
        ["[[Hidden\\]] [[Hidden\\|x]]", { "Hidden\\": "key-a" }, "Hidden.md"],
        ["[[Hidden\\|x]]", { "Hidden\\": "key-a" }, "Hidden"],
        ["[[Hidden]] [[Hidden\\|x]]", { Hidden: "key-a", "Hidden\\": "key-b" }, "Hidden.md"],
        ["[[Hidden]] [[Hidden\\|x]]", { Hidden: "key-a", "Hidden\\": "key-a" }, "Hidden"],
        ["[[Hidden]] [[Hidden\\|x]]", { Hidden: both("key-a", "key-b"), "Hidden\\": "key-a" }, "Hidden"],
      ] as [string, Record<string, string>, string][]) {
        const id = await bare(`${text} [[that page]]`);
        for (const [words, scope] of Object.entries(rows)) put(id, words, scope, words === "Hidden" ? t.id : null);
        const plan = planLinkEdits(db, { id }, { point: [{ words: "that page", target: "Hidden" }] }, `${text} [[that page]]`, views["key-a"], "key-a");
        expect(plan.content).toBe(`${text} [[${name}|that page]]`);
        await store.updateNote(id, { content: plan.content!, ...as("key-a") });
        expect(links(id).filter((l) => l.state === "bound")).toMatchObject([{ written: name, target_id: t.id, scope: rows[name] ?? "key-a" }]);
      }
    });

    test("an old row for both spellings of the record's own name makes no link", async () => {
      const id = await bare("# Hidden\n[[Hidden\\]] [[Hidden\\|x]]");
      put(id, "Hidden\\", "key-a");
      await store.updateNote(id, { append: " more", ...own });
      expect(hidden(id)).toBeUndefined();
    });

    test("one old row for both links: who wrote the second isn't recorded, so it waits for good, whoever saves", async () => {
      const text = "[[Hidden\\]] [[Hidden\\|x]]";
      const waits = { state: "missing", target_id: null, scope: UNKNOWN };
      await store.createNote("1", { path: "m/Hidden", tags: ["mine"], ...own });
      await store.createNote("2", { path: "t/Hidden", tags: ["theirs"], ...own });
      for (const first of [own, as("key-a"), as("key-b")]) {
        const id = await bare(text);
        put(id, "Hidden\\", "key-a");
        await store.updateNote(id, { append: " more", ...first });
        for (const next of [own, as("key-a"), as("key-b")]) {
          await store.updateNote(id, { append: " more", ...next });
          expect(hidden(id)).toMatchObject(waits);
        }
        const back = await store.createNote(text, as("key-b"));
        restoreSavedLinks(db, back.id, snapshotLinks(db, id), writer("key-b"));
        expect(hidden(back.id)).toMatchObject(waits);
        // The other spelling goes: the link is still the disputed one.
        await store.updateNote(id, { content: "[[Hidden\\|x]]", ...as("key-b") });
        expect(links(id)).toMatchObject([waits]);
      }
      // Gone in the same save.
      const id = await bare(text);
      put(id, "Hidden\\", "key-a");
      await store.updateNote(id, { content: "[[Hidden\\|x]]", ...as("key-b") });
      expect(links(id)).toMatchObject([waits]);
      expect((await store.doctor()).findings.some((f) => f.type === "frozen_links")).toBe(true);
    });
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

  test("an export of both readings comes back as both keys', or the owner's where the plain words were", async () => {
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
    for (const path of ["Key", "Part"]) expect(await back(path)).toEqual([{ words: "Hidden", state: "missing", target: null, scope: both("key-a", "key-wide") }]);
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

// A scoped key's rename leaves its mark on the owner's link, but the link is still the owner's: it goes back to the record it
// was bound to whatever that key sees by then. Only words that are resolved again go by the key's view too.
describe("the owner's link after a scoped key's rename comes back", () => {
  let target: string;
  let src: string;
  const bound = () => [{ words: "New", state: "bound", target, scope: "renamed:key-a" }];
  async function exported() {
    const dir = mkdtempSync(join(tmpdir(), "renamed-"));
    try {
      await exportVaultToDir(store, { outDir: dir, exportedAt: "2026-12-10T00:00:00.000Z" });
      await importPortableVault(store, { inDir: dir, blowAway: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const gone = () => setLinkScopeResolver(db, () => null);
  const retag = () => store.untagNote(target, ["mine"], own);

  beforeEach(async () => {
    target = (await store.createNote("t", { path: "Old", tags: ["mine", "theirs"], ...own })).id;
    src = (await store.createNote("[[Old]]", { path: "S", tags: ["theirs"], ...own })).id;
    await store.updateNote(target, { path: "New", ...narrow });
    expect(brief(src)).toEqual(bound());
  });

  for (const [how, change] of [["the key no longer sees the record", retag], ["the key is gone", gone]] as const) {
    test(`${how}: its own record is deleted and restored`, async () => {
      await change();
      await store.deleteNote(src, own);
      await store.restoreNoteVersion(src, (await store.listNoteVersions(src))[0]!.version_ix, own);
      expect(brief(src)).toEqual(bound());
    });

    test(`${how}: the record it points at is deleted and restored`, async () => {
      await change();
      await store.deleteNote(target, own);
      expect(links(src)[0]!.state).toBe("orphaned");
      await store.restoreNoteVersion(target, (await store.listNoteVersions(target))[0]!.version_ix, own);
      expect(brief(src)).toEqual(bound());
    });

    test(`${how}: both records are deleted and restored, in any order`, async () => {
      await change();
      const back = async (id: string) => store.restoreNoteVersion(id, (await store.listNoteVersions(id))[0]!.version_ix, own);
      for (const gone of [[src, target], [target, src]]) for (const order of [[src, target], [target, src]]) {
        for (const id of gone) await store.deleteNote(id, own);
        for (const id of order) await back(id);
        expect([gone, order, brief(src)]).toEqual([gone, order, bound()]);
      }
      // or two others share the name meanwhile
      await store.deleteNote(target, own);
      await store.deleteNote(src, own);
      const others = [];
      for (const dir of ["a", "b"]) others.push(await store.createNote("o", { path: `${dir}/New`, tags: ["mine"], ...own }));
      await back(src);
      expect(links(src).map((r) => [r.state, r.was_id])).toEqual([["orphaned", target]]);
      for (const o of others) await store.deleteNote(o.id, own);
      await back(target);
      expect(brief(src)).toEqual(bound());
      // or an import comes between
      await store.deleteNote(target, own);
      await exported();
      expect(links(src).map((r) => [r.state, r.was_id])).toEqual([["orphaned", target]]);
      await back(target);
      expect(brief(src)).toEqual(bound());
    });

    test(`${how}: an export and an import`, async () => {
      await change();
      await exported();
      expect(brief(src)).toEqual(bound());
    });
  }

  test("but one that lost its record waits, through an import too, when a record the key can't see has taken the name", async () => {
    await store.deleteNote(target, own);
    const hidden = await store.createNote("hidden", { path: "New", tags: ["theirs"], ...own });
    expect(links(src).map((r) => r.target_id)).toEqual([null]);
    await store.updateNote(src, { content: "[[New]] .", ...own });
    expect(links(src).map((r) => r.target_id)).not.toContain(hidden.id);
    await exported();
    expect(brief(src)).toEqual([{ words: "New", state: "orphaned", target: null, scope: "renamed:key-a" }]);
    await store.deleteNote(hidden.id, own);
    const seen = await store.createNote("seen", { path: "New", tags: ["mine"], ...own });
    expect(brief(src)).toEqual([{ words: "New", state: "bound", target: seen.id, scope: "renamed:key-a" }]);
  });

  test("a link the key wrote itself doesn't go back to a record it can't see, or once the key is gone", async () => {
    const back = async (id: string) => store.restoreNoteVersion(id, (await store.listNoteVersions(id))[0]!.version_ix, own);
    for (const change of [retag, gone]) {
      setLinkScopeResolver(db, (s) => (s === "key-a" ? sees : null));
      await store.tagNote(target, ["mine"], own);
      const n = await store.createNote("[[New]]", { tags: ["mine"], ...narrow });
      expect(brief(n.id)).toMatchObject([{ state: "bound", target }]);
      await change();
      await store.deleteNote(target, own);
      await back(target);
      expect(brief(n.id)).toEqual([{ words: "New", state: "orphaned", target: null, scope: "key-a" }]);
      expect(brief(src)).toEqual(bound());
    }
  });

  test("and a link another key wrote still comes back only where that key sees", async () => {
    const seesB = (id: string) => getNoteTags(db, id).includes("theirs");
    setLinkScopeResolver(db, (s) => (s === "key-a" ? sees : s === "key-b" ? seesB : null));
    const b = await store.createNote("[[New]]", { path: "B", tags: ["theirs"], linkVisible: seesB, linkScope: "key-b", ...own });
    await store.updateNote(target, { path: "Newer", ...narrow });
    const scope = both("key-b", "renamed:key-a");
    expect(brief(b.id)).toEqual([{ words: "Newer", state: "bound", target, scope }]);
    await store.untagNote(target, ["mine"], own);
    await exported();
    expect(brief(b.id)).toEqual([{ words: "Newer", state: "bound", target, scope }]);
    await store.untagNote(target, ["theirs"], own);
    await exported();
    expect(brief(b.id)).toEqual([{ words: "Newer", state: "missing", target: null, scope }]);
  });
});

test("a key that writes a link and then renames its record is just its writer", () => {
  expect(sharedScope("key-a", "renamed:key-a")).toBe("key-a");
  expect(sharedScope("renamed:key-a", null)).toBe("renamed:key-a");
  expect(both("key-b", "renamed:key-a")).toBe('both:["key-b","renamed:key-a"]');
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

  test("a title that is the record's own id isn't its name when another record's path is that id", async () => {
    const titled = await store.createNote("# same-name\n", { id: "same-name", ...own });
    const src = await store.createNote("[[foo bar]]", { path: "S", ...own });
    const at = { point: [{ words: "foo bar", target: titled.id }] };
    // Alone, the title does name it.
    expect(planLinkEdits(db, src, at, src.content).content).toBe("[[same-name|foo bar]]");
    await store.createNote("other", { path: "same-name", ...own });
    expect((await edit(src.id, at)).unpointed).toMatchObject([{ reason: "target_not_writable" }]);
    expect(await body(src.id)).toBe("[[foo bar]]");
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

test("a copy made a vault of its own: a new id, every link the owner's, a deleted record's saved links too", async () => {
  const hidden = await store.createNote("made up", { path: "Hidden/Plan", ...own });
  await store.createNote("see [[Hidden/Plan]] and [[Not/There]]", { id: "a", path: "A", tags: ["mine"], ...narrow });
  await store.createNote("see [[Hidden/Plan]]", { id: "gone", path: "Gone", tags: ["mine"], ...narrow });
  await store.deleteNote("gone", own);
  expect(brief("a").map((l) => [l.state, l.scope])).toEqual([["missing", "key-a"], ["missing", "key-a"]]);
  const was = vaultId(db);

  newVaultIdentity(db);

  expect(storedVaultId(db)).toMatch(/^[0-9a-f-]{36}$/);
  expect(storedVaultId(db)).not.toBe(was);
  expect(brief("a")).toEqual([
    { words: "Hidden/Plan", state: "bound", target: hidden.id, scope: null },
    { words: "Not/There", state: "missing", target: null, scope: null },
  ]);
  const last = db.prepare("SELECT MAX(version_ix) AS ix FROM note_versions WHERE note_id = 'gone'").get() as { ix: number };
  await store.restoreNoteVersion("gone", last.ix, own);
  expect(brief("gone")).toEqual([{ words: "Hidden/Plan", state: "bound", target: hidden.id, scope: null }]);
});
