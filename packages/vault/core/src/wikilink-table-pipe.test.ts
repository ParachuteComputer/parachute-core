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
import * as noteOps from "./notes.js";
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

describe("whose link an old row was (Codex rounds 1 and 2)", () => {
  // `narrow` sees everything but Secret; `other` sees everything.
  let secret: { id: string };
  const narrow = (id: string) => id !== secret.id;
  const escaped = "[[Secret\\|Label]]";
  beforeEach(async () => {
    secret = await create("Secret", "hidden");
    setLinkScopeResolver(db, (scope) => (scope === "narrow" ? narrow : scope === "other" ? () => true : null));
  });
  /** A note whose one body row is `Secret\`, as the earlier version recorded `text`. */
  const old = async (path: string, text: string, scope: string | null, metadata: object) => {
    const n = await create(path, "x");
    noteOps.updateNote(db, n.id, { content: text });
    db.prepare(`INSERT INTO links (source_id, via, relationship, written, text_key, state, scope, metadata, created_at)
      VALUES (?, 'body', 'wikilink', 'Secret\\', 'secret\\', 'missing', ?, ?, '2026-01-01')`).run(n.id, scope, JSON.stringify(metadata));
    return n;
  };
  const rowsOf = (id: string) =>
    db.prepare("SELECT written, state, target_id, scope FROM links WHERE source_id = ? ORDER BY written").all(id);
  const row = (written: string, target: { id: string } | null, scope: string | null) =>
    ({ written, state: target ? "bound" : "missing", target_id: target?.id ?? null, scope });

  test.each(["[[Secret]]", escaped, "[[Secret\\\\|Label]]"])("a narrow writer turning [[Secret\\]] into %s links as itself", async (text) => {
    const n = await old("N", "[[Secret\\]]", null, {});
    syncWikilinks(db, n.id, text, narrow, "narrow");
    expect(rowsOf(n.id)).toEqual([row("Secret", null, "narrow")]);
  });

  test.each(["[[Secret\\\\|Label]]", "[[Secret\\ |Label]]"])("%s never records a target ending in a backslash", async (text) => {
    expect(parseWikilinks(text)[0]).toMatchObject({ target: "Secret", display: "Label" });
  });

  test("the owner's own old table link stays the owner's when a narrow writer saves the note", async () => {
    const n = await old("N", escaped, null, { display: "Label" });
    syncWikilinks(db, n.id, `${escaped} more`, narrow, "narrow");
    expect(rowsOf(n.id)).toEqual([row("Secret", secret, null)]);
  });

  test("one old row for [[Secret\\]] and [[Secret\\|Label]]: both keep the narrow view on a save, a restore and an import", async () => {
    const text = `[[Secret\\]] ${escaped}`;
    const want = [row("Secret", null, "narrow"), row("Secret\\", null, "narrow")];
    const n = await old("N", text, "narrow", {});
    const saved = snapshotLinks(db, n.id);
    syncWikilinks(db, n.id, text);
    expect(rowsOf(n.id)).toEqual(want);

    db.prepare("DELETE FROM links").run();
    syncWikilinks(db, n.id, text);
    restoreSavedLinks(db, n.id, saved);
    expect(rowsOf(n.id)).toEqual(want);

    db.prepare("DELETE FROM links").run();
    syncWikilinks(db, n.id, text);
    restoreLinkScope(db, n.id, "body", "wikilink", "Secret\\", "narrow");
    expect(rowsOf(n.id)).toEqual(want);
  });

  test("a new-version delete and restore keeps the two links' own scopes", async () => {
    const text = `[[Secret\\]] ${escaped}`;
    const n = await create("N", text);
    db.prepare("UPDATE links SET scope = 'narrow' WHERE written = ?").run("Secret\\");
    const before = rowsOf(n.id);
    const saved = snapshotLinks(db, n.id);
    db.prepare("DELETE FROM links").run();
    syncWikilinks(db, n.id, text);
    restoreSavedLinks(db, n.id, saved);
    expect(rowsOf(n.id)).toEqual(before);
    expect(before).toEqual([row("Secret", secret, null), row("Secret\\", null, "narrow")]);
  });

  test("a second narrow key's save binds only what both keys see", async () => {
    const text = `[[Secret\\]] ${escaped}`;
    const a = await old("A", text, "narrow", {});
    syncWikilinks(db, a.id, text, () => true, "other");
    expect(rowsOf(a.id)[0]).toEqual(row("Secret", null, "narrow"));
    const b = await old("B", text, "other", {});
    syncWikilinks(db, b.id, text, narrow, "narrow");
    expect(rowsOf(b.id)[0]).toEqual(row("Secret", null, "narrow"));
  });

  test("the owner writing a plain [[Secret]] makes the owner's link", async () => {
    for (const [i, text] of ["[[Secret]]", `[[Secret]] ${escaped}`].entries()) {
      const n = await old(`N${i}`, escaped, "narrow", { display: "Label" });
      syncWikilinks(db, n.id, text);
      expect(rowsOf(n.id)).toEqual([row("Secret", secret, null)]);
    }
  });

  test("a narrow writer adding a plain [[Secret]] beside the owner's old table link leaves it the owner's", async () => {
    const n = await old("N", escaped, null, { display: "Label" });
    syncWikilinks(db, n.id, `[[Secret]] ${escaped}`, narrow, "narrow");
    expect(rowsOf(n.id)).toEqual([row("Secret", secret, null)]);
    const m = await old("M", escaped, null, { display: "Label" });
    syncWikilinks(db, m.id, "[[Secret]]", narrow, "narrow");
    expect(rowsOf(m.id)).toEqual([row("Secret", null, "narrow")]);
  });

  test("two old rows for one record, the owner's and a narrow key's: the owner's wins on a save and a restore", async () => {
    const text = `${escaped} [[Secret \\|Other]]`;
    const n = await old("N", text, null, { display: "Label" });
    db.prepare(`INSERT INTO links (source_id, via, relationship, written, text_key, state, scope, metadata, created_at)
      VALUES (?, 'body', 'wikilink', 'Secret \\', 'secret \\', 'missing', 'narrow', '{"display":"Other"}', '2026-01-01')`).run(n.id);
    const saved = snapshotLinks(db, n.id);
    syncWikilinks(db, n.id, text);
    expect(rowsOf(n.id)).toEqual([row("Secret", secret, null)]);
    restoreSavedLinks(db, n.id, saved);
    expect(rowsOf(n.id)).toEqual([row("Secret", secret, null)]);
  });

  test("an old export's scope passes by a table link with a part: that one was always recorded by its target", async () => {
    const text = `${escaped} [[Secret#h\\|M]]`;
    const n = await create("N", text);
    restoreLinkScope(db, n.id, "body", "wikilink", "Secret\\", "narrow");
    expect(rowsOf(n.id)).toEqual([row("Secret", secret, null)]);
  });

  test("an old link bound through a title ending in a backslash points at what its words name now", async () => {
    const titled = await create("Drive", "# Secret\\\n");
    const n = await old("N", escaped, null, { display: "Label" });
    db.prepare("UPDATE links SET state = 'bound', bound_at = created_at, target_id = ? WHERE source_id = ?").run(titled.id, n.id);
    syncWikilinks(db, n.id, escaped);
    expect(rowsOf(n.id)).toEqual([row("Secret", secret, null)]);
    expect(getLinks(db, titled.id, { direction: "inbound" })).toEqual([]);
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

  test("links.remove of [[Tools\\]] leaves the table link to Tools; an old row's table link still goes", async () => {
    await create("Tools", "x");
    const text = "[[Tools\\]] [[Tools\\|Spade]]";
    const plan = await create("Plan", text);
    const remove = () => planLinkEdits(db, plan, { remove: [{ target: "Tools\\" }] }, text).content;
    expect(remove()).toBe("Tools\\ [[Tools\\|Spade]]");
    db.prepare("DELETE FROM links WHERE written = 'Tools'").run(); // as before: one row for both
    expect(remove()).toBe("Tools\\ Spade");

    // `[[Tools\#h|x]]` is a link to `Tools\` whatever else is there.
    const part = "[[Tools]] [[Tools\\#h|Spade]]";
    const b = await create("B", part);
    expect(planLinkEdits(db, b, { remove: [{ target: "Tools\\" }] }, part).content).toBe("[[Tools]] Spade");
    // An old row with words is the table link's own, though `[[Tools]]` has a row too.
    const both = "[[Tools]] [[Tools\\|Spade]]";
    const c = await create("C", both);
    db.prepare(`INSERT INTO links (source_id, via, relationship, written, text_key, state, metadata, created_at)
      VALUES (?, 'body', 'wikilink', 'Tools\\', 'tools\\', 'missing', '{"display":"Spade"}', '2026-01-01')`).run(c.id);
    expect(planLinkEdits(db, c, { remove: [{ target: "Tools\\" }] }, both).content).toBe("[[Tools]] Spade");
  });

  test("links.remove stays quick on a long run of backslashes after a part", async () => {
    await create("Secret", "x");
    const text = "[[Secret]] " + "[[Secret#".repeat(1000) + "\\".repeat(9000);
    const plan = await create("Plan", text);
    const t0 = performance.now();
    planLinkEdits(db, plan, { remove: [{ target: "Secret" }] }, text);
    expect(performance.now() - t0).toBeLessThan(5000); // 60 s when the part and the escape could share the run
    const cells = "[[Secret#h\\|a]] [[Secret#h \\|b]] [[Secret \\|c]] [[Secret|d]]";
    expect(planLinkEdits(db, plan, { remove: [{ target: "Secret" }] }, cells).content).toBe("a b c d");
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
