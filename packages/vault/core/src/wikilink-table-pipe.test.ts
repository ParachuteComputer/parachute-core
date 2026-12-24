/**
 * A table cell can't hold a bare `|`, so a link with words in a table is written `[[Target\|Words]]` (GFM and
 * Obsidian). The `\` belongs to the pipe, never to the target, in a table or out of one: no path can hold a `\`
 * (paths.ts), so there is no record the other reading could name.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { SqliteStore } from "./store.js";
import { expandContent } from "./expand.js";
import { planLinkEdits } from "./link-writes.js";
import { getLinks } from "./links.js";
import {
  getContentWikilinkWarnings, getUnresolvedLinksForNote, parseWikilinks, restoreLinkScope, restoreSavedLinks, rewriteWikilinkTargets,
  setLinkScopeResolver, snapshotLinks, syncWikilinks,
} from "./wikilinks.js";

let store: SqliteStore;
let db: Database;

beforeEach(() => {
  db = new Database(":memory:");
  store = new SqliteStore(db);
});

const table = (cell: string) => `| Tool | Use |\n| --- | --- |\n| ${cell} | digging |\n`;
const create = (path: string, content: string) => store.createNote(content, { path, skillAuthority: "admin" } as never);
const contentOf = async (id: string) => (await store.getNote(id))!.content;

describe("parsing [[Target\\|Words]]", () => {
  test.each([
    ["in a table", table("[[Garden/Tools\\|Spade]]"), {}],
    ["with spaces round the pipe", table("[[Garden/Tools \\| Spade]]"), {}],
    ["outside a table", "See [[Garden/Tools\\|Spade]].", {}],
    ["unescaped, as before", "See [[Garden/Tools|Spade]].", {}],
    ["after a heading", table("[[Garden/Tools#Hand\\|Spade]]"), { anchor: "Hand" }],
    ["after a block", table("[[Garden/Tools#^b1\\|Spade]]"), { blockRef: "b1" }],
    ["as an embed", table("![[Garden/Tools\\|Spade]]"), { embed: true }],
  ])("%s", (_name, text, more) => {
    const links = parseWikilinks(text);
    expect(links).toHaveLength(1);
    expect(links[0]).toMatchObject({ target: "Garden/Tools", display: "Spade", embed: false, ...more });
  });

  test("in a code span or a fence it is no link", () => {
    expect(parseWikilinks(table("`[[A\\|B]]`"))).toEqual([]);
    expect(parseWikilinks("```\n" + table("[[A\\|B]]") + "```")).toEqual([]);
  });
});

describe("the vault's link records", () => {
  test("a table link binds to its record: a backlink, its words kept, nothing broken, no warning", async () => {
    const tools = await create("Garden/Tools", "tools");
    const text = table("[[Garden/Tools\\|Spade]]");
    const plan = await create("Plan", text);
    const back = getLinks(db, tools.id, { direction: "inbound" });
    expect(back).toHaveLength(1);
    expect(back[0]).toMatchObject({ sourceId: plan.id, targetId: tools.id, relationship: "wikilink", metadata: { display: "Spade" } });
    expect(getUnresolvedLinksForNote(db, plan.id)).toEqual([]);
    expect(getContentWikilinkWarnings(db, plan.id, text)).toEqual([]);
  });

  test("written before its record exists, it binds when the record is made", async () => {
    const plan = await create("Plan", table("[[Garden/Tools \\| Spade]]"));
    expect(getUnresolvedLinksForNote(db, plan.id)).toEqual([{ target: "Garden/Tools", relationship: "wikilink" }]);
    const tools = await create("Garden/Tools", "tools");
    expect(getLinks(db, tools.id, { direction: "inbound" }).map((l) => l.sourceId)).toEqual([plan.id]);
  });

  test("a rename rewrites the target and leaves the escaped pipe, and code, as they were", async () => {
    const old = await create("Garden/Old", "tools");
    const body = (name: string) =>
      table(`[[${name}\\|Label]]`) + `\n[[${name}#Hand\\|Hand]] [[${name}|Plain]] \`[[Garden/Old\\|Code]]\`\n`;
    const plan = await create("Plan", body("Garden/Old"));
    await store.updateNote(old.id, { path: "Shed/New", skillAuthority: "admin" } as never);
    expect(await contentOf(plan.id)).toBe(body("Shed/New"));
    expect(getLinks(db, old.id, { direction: "inbound" }).map((l) => l.sourceId)).toEqual([plan.id]);
  });

  test("the rewriter hands over the target the parser reports", () => {
    const seen: string[] = [];
    const text = "[[A\\|x]] [[B \\| x]] [[C#h\\|x]] [[D|x#y]]";
    rewriteWikilinkTargets(text, (t) => { seen.push(t); return null; });
    expect(seen).toEqual(parseWikilinks(text).map((l) => l.target));
  });
});

describe("links saved before the backslash was dropped", () => {
  test("a record deleted then and restored now has one link, bound", async () => {
    const tools = await create("Garden/Tools", "tools");
    const plan = await create("Plan", table("[[Garden/Tools \\| Spade]]"));
    // As the earlier version recorded it.
    db.prepare("UPDATE links SET written = ?, text_key = ?, state = 'missing', target_id = NULL, bound_at = NULL WHERE source_id = ?")
      .run("Garden/Tools \\", "garden/tools \\", plan.id);
    const saved = snapshotLinks(db, plan.id);
    syncWikilinks(db, plan.id, plan.content);
    restoreSavedLinks(db, plan.id, saved);
    expect(db.prepare("SELECT written, state, target_id FROM links WHERE source_id = ?").all(plan.id))
      .toEqual([{ written: "Garden/Tools", state: "bound", target_id: tools.id }]);
  });

  test("a saved link to the record itself stays no link", async () => {
    const plan = await create("Plan", table("[[Plan\\|here]]"));
    restoreSavedLinks(db, plan.id, [{ via: "body", relationship: "wikilink", written: "Plan\\", target: null, metadata: {}, scope: null }]);
    expect(db.prepare("SELECT written FROM links").all()).toEqual([]);
  });

  test("a later save by someone else keeps the link in the view of the key that wrote it", async () => {
    await create("Garden/Tools", "tools");
    const plan = await create("Plan", table("[[Garden/Tools\\|Spade]]"));
    setLinkScopeResolver(db, () => () => false);
    db.prepare("UPDATE links SET written = ?, text_key = ?, state = 'missing', target_id = NULL, bound_at = NULL, scope = 'narrow' WHERE source_id = ?")
      .run("Garden/Tools\\", "garden/tools\\", plan.id);
    syncWikilinks(db, plan.id, `${plan.content}\nmore`);
    expect(db.prepare("SELECT written, state, scope FROM links WHERE source_id = ?").all(plan.id))
      .toEqual([{ written: "Garden/Tools", state: "missing", scope: "narrow" }]);
  });

  test("a plain link beside it wins, and a target that does end in a backslash stays itself", async () => {
    const tools = await create("Garden/Tools", "tools");
    const plan = await create("Plan", "[[Garden/Tools]] " + table("[[Garden/Tools\\|Spade]]") + "[[Garden/Tools\\]]");
    const rows = () => db.prepare("SELECT written, state, target_id, scope FROM links WHERE source_id = ? ORDER BY written").all(plan.id);
    const want = [
      { written: "Garden/Tools", state: "bound", target_id: tools.id, scope: null },
      { written: "Garden/Tools\\", state: "missing", target_id: null, scope: null },
    ];
    expect(rows()).toEqual(want);
    restoreSavedLinks(db, plan.id, snapshotLinks(db, plan.id));
    expect(rows()).toEqual(want);

    // The two old rows of `[[Garden/Tools]]` and `[[Garden/Tools\\|Spade]]`, the second a narrow key's.
    const text = "[[Garden/Tools]] " + table("[[Garden/Tools\\|Spade]]");
    const saved = snapshotLinks(db, plan.id).map((l) => (l.written.endsWith("\\") ? { ...l, scope: "narrow" } : l));
    setLinkScopeResolver(db, () => () => false);
    syncWikilinks(db, plan.id, text);
    restoreSavedLinks(db, plan.id, saved);
    expect(rows()).toEqual([want[0]]);
  });

  test("an old export's scope lands on the link: it stays out of what its key can't see", async () => {
    await create("Garden/Tools", "tools");
    const plan = await create("Plan", table("[[Garden/Tools\\|Spade]]"));
    setLinkScopeResolver(db, () => () => false);
    restoreLinkScope(db, plan.id, "body", "wikilink", "Garden/Tools\\", "narrow");
    expect(db.prepare("SELECT state, scope FROM links WHERE source_id = ?").all(plan.id)).toEqual([{ state: "missing", scope: "narrow" }]);

    // With `[[Garden/Tools]]` beside it, the one link is that one's: the export would have named its scope if it had one.
    const both = await create("Both", "[[Garden/Tools]] " + table("[[Garden/Tools\\|Spade]]"));
    restoreLinkScope(db, both.id, "body", "wikilink", "Garden/Tools\\", "narrow");
    expect(db.prepare("SELECT state, scope FROM links WHERE source_id = ?").all(both.id)).toEqual([{ state: "bound", scope: null }]);
  });
});

describe("the other readers of the same brackets", () => {
  test("links.remove takes the brackets out and leaves the words", async () => {
    await create("Garden/Tools", "tools");
    for (const cell of ["[[Garden/Tools\\|Spade]]", "[[Garden/Tools \\|Spade]]"]) {
      const text = table(cell);
      const plan = await create(`Plan ${cell.length}`, text);
      const edits = planLinkEdits(db, plan, { remove: [{ target: "Garden/Tools" }] }, text);
      expect(edits.content).toBe(table("Spade"));
    }
  });

  test("renaming a tag follows into a table link to its page", async () => {
    await store.createNote("x", { path: "T", tags: ["task"], skillAuthority: "admin" } as never);
    const plan = await create("Plan", table("[[_tags/task\\|Tasks]] [[_tags/task \\| Tasks]] [[_tags/tasks\\|Other]]"));
    await store.renameTag("task", "todo");
    expect(await contentOf(plan.id)).toBe(table("[[_tags/todo\\|Tasks]] [[_tags/todo \\| Tasks]] [[_tags/tasks\\|Other]]"));
  });

  test("expand_links finds the record", async () => {
    await create("Garden/Tools", "a sharp spade");
    const out = expandContent("[[Garden/Tools\\|Spade]]", { db, mode: "full", expanded: new Set() }, 1);
    expect(out).toContain("a sharp spade");
  });
});
