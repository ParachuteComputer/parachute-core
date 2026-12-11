/**
 * T-655 Phase 2, D11/D12: a record's links as a reply carries them, through the real MCP tools on a real store.
 * `include_links: true` groups them (capped counts, at most 12 groups each way, `also`, a 2,000-row read cap); on a
 * list page it gives 5 each way without counts; an object reads one paged slice, with `context`, and `limit: 0` gives
 * counts. `href` on a query finds the records linking out to a URI.
 */
import { describe, test, expect, beforeEach } from "bun:test";
import { Database } from "bun:sqlite";
import { SqliteStore } from "./store.js";
import { generateMcpTools } from "./mcp.js";
import { addDirectLink } from "./wikilinks.js";
import { transaction } from "./txn.js";

const own = { skillAuthority: "owner" as const };
let db: Database;
let store: SqliteStore;
let query: (args: Record<string, unknown>) => Promise<any>;

beforeEach(() => {
  db = new Database(":memory:");
  store = new SqliteStore(db);
  const q = generateMcpTools(store).find((t) => t.name === "query-notes")!;
  query = async (args) => q.execute(args);
});

/** `n` records, made fast, each with `make(i)`'s path. */
async function many(n: number, path: (i: number) => string, tags: string[] = []): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) ids.push((await store.createNote(`n${i}`, { path: path(i), tags, ...own })).id);
  return ids;
}

describe("include_links: true on one record (D11)", () => {
  test("groups by relationship and via, counts up to 100, shows 5, at most 12 groups each way, the rest in `also`", async () => {
    const hub = (await store.createNote("hub", { path: "Hub", ...own })).id;
    const fans = await many(120, (i) => `Fans/F${i}`);
    transaction(db, () => {
      for (const f of fans) addDirectLink(db, f, { target: hub, relationship: "mentions" });
      for (let r = 0; r < 14; r++) addDirectLink(db, hub, { target: fans[r]!, relationship: `rel-${String(r).padStart(2, "0")}`, metadata: { r } });
    });
    const got = await query({ id: hub, include_links: true });
    const links = got.links;
    expect(links.in).toHaveLength(1);
    expect(links.in[0]).toMatchObject({ relationship: "mentions", via: "direct", count: 100, more: true });
    expect(links.in[0].items).toHaveLength(5);
    expect(links.in[0].items[0]).toEqual({ id: expect.any(String), path: expect.stringMatching(/^Fans\//) });
    expect(links.out).toHaveLength(12);
    expect(links.out[0]).toMatchObject({ relationship: "rel-00", count: 1, items: [{ path: "Fans/F0", metadata: { r: 0 } }] });
    expect(links.also).toEqual({ out: { groups: 2, links: 2 } });
    expect(links.more).toBeUndefined();
    // Nothing of the row's own bookkeeping reaches a reply (D5).
    for (const k of ["scope", "state", "was_id", "bound_at", "text_key", "written"]) expect(JSON.stringify(links)).not.toContain(`"${k}"`);
  });

  test("the read stops at 2,000 index rows and says `more`", async () => {
    const hub = (await store.createNote("hub", { path: "Hub", ...own })).id;
    const fans = await many(2005, (i) => `F/${i}`);
    transaction(db, () => {
      for (const f of fans) addDirectLink(db, f, { target: hub, relationship: "cites" });
    });
    const got = await query({ id: hub, include_links: true });
    expect(got.links.more).toBe(true);
    expect(got.links.in[0]).toMatchObject({ relationship: "cites", count: 100, more: true });
  });

  test("a body link, a field link and a link out each say where they live; a link out carries href and label", async () => {
    await store.upsertTagSchema("project", { fields: { lead: { type: "reference" } } });
    const ada = await store.createNote("ada", { path: "People/Ada", ...own });
    const doc = await store.createNote("See [[People/Ada]] and [the paper](https://example.org/p).", {
      path: "Doc", tags: ["project"], metadata: { lead: "People/Ada" }, ...own,
    });
    addDirectLink(db, doc.id, { href: "https://example.org/data", relationship: "cites", label: "Data", metadata: { year: 2024 } });
    const out = (await query({ id: doc.id, include_links: true })).links.out;
    const by = (rel: string, via: string) => out.find((g: any) => g.relationship === rel && g.via === via);
    expect(by("wikilink", "body").items).toHaveLength(2);
    expect(by("wikilink", "body").items).toEqual(expect.arrayContaining([{ id: ada.id, path: "People/Ada" }, { href: "https://example.org/p", label: "the paper" }]));
    expect(by("lead", "field").items).toEqual([{ id: ada.id, path: "People/Ada" }]);
    expect(by("cites", "direct").items).toEqual([{ href: "https://example.org/data", label: "Data", metadata: { year: 2024 } }]);
  });
});

describe("include_links on a list page (D12)", () => {
  test("each record gets up to 5 links each way, with relationship and via, without counts", async () => {
    const hub = (await store.createNote("hub", { path: "Hub", tags: ["t"], ...own })).id;
    const fans = await many(8, (i) => `F/${i}`);
    transaction(db, () => {
      for (const f of fans) addDirectLink(db, hub, { target: f, relationship: "knows" });
    });
    const page = await query({ tag: "t", include_links: true });
    const rec = (Array.isArray(page) ? page : page.notes).find((n: any) => n.id === hub);
    expect(rec.links.out).toHaveLength(5);
    expect(rec.links.out[0]).toMatchObject({ relationship: "knows", via: "direct", id: expect.any(String), path: expect.stringMatching(/^F\//) });
    expect(rec.links.in).toEqual([]);
    expect(JSON.stringify(rec.links)).not.toContain("count");
  });
});

describe("include_links as an object: one slice (D12)", () => {
  test("pages with offset and next_offset; context gives a body link's line; limit 0 gives the counts", async () => {
    const hub = (await store.createNote("hub", { path: "Hub", ...own })).id;
    for (let i = 0; i < 5; i++) await store.createNote(`intro\nline ${i} about [[Hub]] here\nend`, { path: `S/${i}`, ...own });
    addDirectLink(db, (await store.createNote("x", { path: "X", ...own })).id, { target: hub, relationship: "part-of" });

    const p1 = (await query({ id: hub, include_links: { direction: "in", relationship: "wikilink", limit: 2, context: true } })).links;
    expect(p1.items).toHaveLength(2);
    expect(p1.next_offset).toBe(2);
    expect(p1.items[0]).toMatchObject({ relationship: "wikilink", via: "body", path: expect.stringMatching(/^S\//), context: expect.stringMatching(/^line \d about \[\[Hub\]\] here$/) });
    const p3 = (await query({ id: hub, include_links: { direction: "in", relationship: "wikilink", limit: 2, offset: 4 } })).links;
    expect(p3.items).toHaveLength(1);
    expect(p3.next_offset).toBeUndefined();

    const counts = (await query({ id: hub, include_links: { limit: 0 } })).links;
    expect(counts.in).toEqual([{ relationship: "wikilink", via: "body", count: 5 }, { relationship: "part-of", via: "direct", count: 1 }]);
  });

  test("two words for one record count once and don't end the paging early, on a slice or a list page", async () => {
    await store.createNote("# Aaa\nbody", { path: "Ab/Aaa", ...own });
    await many(6, (i) => `O${i}`);
    // [[Aaa]] (its title) and [[Ab/Aaa]] are two rows for one link, first in the index; the walk must look past them.
    const src = (await store.createNote("[[Aaa]] [[Ab/Aaa]] [[O0]] [[O1]] [[O2]] [[O3]] [[O4]] [[O5]]", { path: "Src", ...own })).id;
    const paths: string[] = [];
    let offset: number | undefined = 0;
    for (let pages = 0; offset !== undefined && pages < 10; pages++) {
      const page: any = (await query({ id: src, include_links: { direction: "out", limit: 2, offset } })).links;
      expect(page.items.length === 2 || page.next_offset === undefined).toBe(true);
      paths.push(...page.items.map((i: any) => i.path));
      offset = page.next_offset;
    }
    expect(paths.sort()).toEqual(["Ab/Aaa", "O0", "O1", "O2", "O3", "O4", "O5"]);
    const listed = await query({ path_prefix: "Src", include_links: true });
    const row = (Array.isArray(listed) ? listed : listed.notes).find((n: any) => n.id === src);
    expect(row.links.out).toHaveLength(5);
  });

  test("an object it can't read is refused, naming what it takes", async () => {
    const hub = (await store.createNote("hub", { path: "Hub", ...own })).id;
    await expect(query({ id: hub, include_links: { direction: "sideways" } })).rejects.toMatchObject({ error_type: "invalid_query", field: "include_links" });
    await expect(query({ id: hub, include_links: { summary: true } })).rejects.toMatchObject({ error_type: "invalid_query" });
  });
});

describe("href: which records link out to a URI", () => {
  test("finds a link out written in the body, in a field, or added directly, exactly as written", async () => {
    const a = await store.createNote("Read [it](https://example.org/x).", { path: "A", ...own });
    const b = await store.createNote("b", { path: "B", metadata: { site: "https://example.org/x" }, ...own });
    const c = await store.createNote("c", { path: "C", ...own });
    addDirectLink(db, c.id, { href: "https://example.org/x", relationship: "cites" });
    await store.createNote("Read [it](https://example.org/X).", { path: "D", ...own });
    const got = await query({ href: "https://example.org/x" });
    expect((got as any[]).map((n) => n.path).sort()).toEqual(["A", "B", "C"]);
    expect((got as any[]).map((n) => n.id).sort()).toEqual([a.id, b.id, c.id].sort());
  });
});
