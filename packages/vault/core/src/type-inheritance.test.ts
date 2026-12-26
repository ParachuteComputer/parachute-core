/**
 * The dense corners of type inheritance (schema-defaults.ts, store.ts's unique rule). What a person or an AI sees over
 * REST and MCP is pinned in contracts/suites/compat/type-inheritance.test.ts.
 */
import { beforeEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportVaultToDir, importPortableVault } from "./portable-md.js";
import { SqliteStore } from "./store.js";
import { generateMcpTools } from "./mcp.js";
import { fieldsFromRecords } from "./type-declare.js";
import { loadSchemaConfig, resolveNoteSchemas } from "./schema-defaults.js";
import { writeTypeProblem } from "./type-write.js";

let store: SqliteStore;
beforeEach(() => { store = new SqliteStore(new Database(":memory:")); });

const str = (more: Record<string, unknown> = {}) => ({ type: "string", ...more }) as any;
const decider = (tags: string[], field: string) => resolveNoteSchemas(loadSchemaConfig(store.db), { tags }).mergedFields.get(field)?.sourceTag;
const make = (tags: string[], metadata: Record<string, unknown>) => store.createNote("x", { tags, metadata, skillAuthority: "caller-may" });

describe("whose field decides", () => {
  it("a subtype comes before every ancestor on the record, at any depth; unrelated types keep the order given", async () => {
    await store.upsertTagRecord("a", { fields: { f: str(), g: str() } });
    await store.upsertTagRecord("m", { parent_names: ["a"] });
    await store.upsertTagRecord("z", { parent_names: ["m"], fields: { f: str({ enum: ["x"] }) } });
    await store.upsertTagRecord("other", { fields: { g: str({ enum: ["y"] }) } });
    expect(decider(["a", "m", "z"], "f")).toBe("z");
    expect(decider(["a", "z"], "f")).toBe("z");
    expect(decider(["other", "a"], "g")).toBe("other");
    expect(decider(["a", "other"], "g")).toBe("a");
  });

  it("a second type on the record doesn't change which of a type's parents decides", async () => {
    await store.upsertTagRecord("p", { fields: { f: str({ enum: ["x"], strict: true }) } });
    await store.upsertTagRecord("q", { fields: { f: str() } });
    await store.upsertTagRecord("a", { parent_names: ["p", "q"] });
    await store.upsertTagRecord("b", { parent_names: ["p"] });
    for (const tags of [["a"], ["a", "b"], ["b", "a"]]) expect(decider(tags, "f")).toBe("p");
    // but a subtype of the parent both reach does, in any order
    await store.upsertTagRecord("c", { parent_names: ["p"], fields: { f: str({ enum: ["y"] }) } });
    for (const tags of [["b", "c"], ["c", "b"], ["b", "c", "p"]]) expect(decider(tags, "f")).toBe("c");
  });

  it("a dropped `unique` is named exactly where duplicates are let in", async () => {
    await store.upsertTagRecord("org", { fields: { email: str() } });
    await store.upsertTagRecord("person", { fields: { email: str({ unique: true }) } });
    await store.upsertTagRecord("both", { parent_names: ["org", "person"] });
    expect(resolveNoteSchemas(loadSchemaConfig(store.db), { tags: ["both"] }).conflicts).toEqual([]);
    await make(["both"], { email: "a@x" });
    await expect(make(["both"], { email: "a@x" })).rejects.toMatchObject({ error_type: "unique_conflict" });

    // a type between them drops it, in the words of the type that decides
    await store.upsertTagRecord("mid", { parent_names: ["person"], fields: { email: str() } });
    await store.upsertTagRecord("loose", { parent_names: ["org", "mid"] });
    expect(resolveNoteSchemas(loadSchemaConfig(store.db), { tags: ["loose"] }).conflicts).toMatchObject([{ schema: "org", loser_schema: "person" }]);
    await make(["loose"], { email: "a@x" });
    await make(["loose"], { email: "a@x" });
  });

  it("types that name each other as parents (rows written before cycles were refused) still resolve", async () => {
    await store.upsertTagRecord("a", { fields: { f: str() } });
    await store.upsertTagRecord("b", { parent_names: ["a"], fields: { f: str({ enum: ["x"] }) } });
    store.db.prepare("UPDATE types SET parents = ? WHERE name = ?").run(JSON.stringify(["b"]), "a");
    expect(["a", "b"]).toContain(decider(["a", "b"], "f")!);
  });

  // KNOWN GAP: two unrelated types that declare one field differently. A create follows the order the caller gave and
  // an edit the alphabet, since a record doesn't keep its types' order. Settling it changes which writes are refused
  // (core.test.ts pins the create's order), so it waits for a decision; remove `.failing` with the fix.
  it.failing("unrelated types: the type that decides a create also decides the next edit", async () => {
    await store.upsertTagRecord("ta", { fields: { st: str({ enum: ["open"] }) } });
    await store.upsertTagRecord("tb", { fields: { st: str({ enum: ["todo"], strict: true }) } });
    const tool = (name: string) => generateMcpTools(store).find((t) => t.name === name)!;
    await expect(tool("create-note").execute({ content: "x", tags: ["tb", "ta"], metadata: { st: "open" } })).rejects.toThrow(/schema_validation/);
    const n = await tool("create-note").execute({ content: "x", tags: ["tb", "ta"], metadata: { st: "todo" } }) as any;
    await expect(tool("update-note").execute({ id: n.id, metadata: { st: "open" }, force: true })).rejects.toThrow(/schema_validation/);
  });
});

describe("a new subtype's fields from its records", () => {
  it("leaves out what any ancestor declares, `_default` included", async () => {
    await store.upsertTagRecord("_default", { fields: { lang: str({ enum: ["en"], strict: true }) } });
    await store.upsertTagRecord("person", { fields: { relation: str({ enum: ["friend"], strict: true }) } });
    await store.upsertTagRecord("contact", { parent_names: ["person"] });
    await store.upsertTagRecord("pal", { parent_names: ["contact"] });
    await make(["pal"], { relation: "friend", lang: "en", nick: "Bo" });
    expect(fieldsFromRecords(store.db, "pal")).toEqual({ nick: { type: "string" } });
  });

  it("nor a parent a field that a type under it has with its rules from another parent", async () => {
    await store.upsertTagRecord("person", { fields: { email: str({ strict: true, enum: ["a"] }) } });
    await store.upsertTagRecord("gap", { kind: "type" } as any);
    await store.upsertTagRecord("both", { parent_names: ["gap", "person"] });
    await store.upsertTagRecord("last", { kind: "type" } as any);
    await store.upsertTagRecord("both2", { parent_names: ["person", "last"] });
    for (const t of ["gap", "last"]) await make([t], { email: "x", nick: "y" });
    expect(Object.keys(fieldsFromRecords(store.db, "gap"))).toEqual(["nick"]);
    expect(Object.keys(fieldsFromRecords(store.db, "last")).sort()).toEqual(["email", "nick"]); // the one with the rules comes first
  });
});

describe("unique across subtypes", () => {
  beforeEach(async () => {
    await store.upsertTagRecord("person", { fields: { email: str({ unique: true }) } });
    await store.upsertTagRecord("contact", { parent_names: ["person"] });
  });

  it("reaches grandchildren, not a subtype that declares the field without it, nor what lies beneath that one", async () => {
    await store.upsertTagRecord("pal", { parent_names: ["contact"] });
    await store.upsertTagRecord("author", { parent_names: ["person"], fields: { email: str() } });
    await store.upsertTagRecord("poet", { parent_names: ["author"] });
    await make(["pal"], { email: "a@x" });
    await expect(make(["contact"], { email: "a@x" })).rejects.toMatchObject({ error_type: "unique_conflict" });
    await make(["poet"], { email: "a@x" });
    await make(["author"], { email: "a@x" });
    // the poets' shared value takes nothing from the others either
    await make(["poet"], { email: "b@x" });
    await make(["contact"], { email: "b@x" });
  });

  it("gaining the type is a new claim on the value; the refusal doesn't name a parent the record doesn't carry", async () => {
    await make(["person"], { email: "a@x" });
    const plain = await make([], { email: "a@x" });
    const refused = await store.tagNote(plain.id, ["contact"], { skillAuthority: "caller-may" }).catch((e) => e);
    expect(refused).toMatchObject({ error_type: "unique_conflict" });
    expect(refused.message).not.toContain("person");
  });
});

describe("duplicates from before the rule", () => {
  it("come back with their types: restored after a delete, and imported from an export", async () => {
    await store.upsertTagRecord("person", { fields: { email: str() } });
    await store.upsertTagRecord("friend", { parent_names: ["person"] });
    await store.upsertTagRecord("colleague", { parent_names: ["person"] });
    const f = await make(["friend"], { email: "a@x" });
    const c = await make(["colleague"], { email: "a@x" });
    await store.upsertTagRecord("person", { fields: { email: str({ unique: true }) } });
    await Bun.sleep(5); // the delete is later than the friend's last change, to the millisecond
    await store.deleteNote(c.id, { skillAuthority: "caller-may" });
    await store.restoreNoteVersion(c.id, 0, { skillAuthority: "caller-may" });
    expect((await store.getNote(c.id))!.types).toEqual(["colleague"]);

    // imported dates keep the offset they were written with: an hour ago is before the delete in any of them
    const hourAgo = Date.now() - 3600_000;
    store.db.prepare("UPDATE notes SET updated_at = ?, updated_at_ms = ? WHERE id = ?")
      .run(new Date(hourAgo + 10 * 3600_000).toISOString().replace("Z", "+10:00"), hourAgo, f.id);
    await store.deleteNote(c.id, { skillAuthority: "caller-may" });
    await store.restoreNoteVersion(c.id, 0, { skillAuthority: "caller-may" });
    expect((await store.getNote(c.id))!.types).toEqual(["colleague"]);

    const dir = mkdtempSync(join(tmpdir(), "type-inheritance-"));
    try {
      await exportVaultToDir(store, { outDir: dir });
      const other = new SqliteStore(new Database(":memory:"));
      await importPortableVault(other, { inDir: dir });
      expect((await other.getNote(c.id))!.types).toEqual(["colleague"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("defaults", () => {
  it("nearest ancestor first; none from `_default`, which every record would take", async () => {
    await store.upsertTagRecord("_default", { fields: { lang: str({ default: "en" }) } });
    await store.upsertTagRecord("person", { fields: { status: str({ default: "active" }), kind: str({ default: "human" }), code: str({ unique: true, default: "none" }) } });
    await store.upsertTagRecord("contact", { parent_names: ["person"], fields: { status: str({ default: "near" }) } });
    await store.upsertTagRecord("pal", { parent_names: ["contact"] });
    const create = generateMcpTools(store).find((t) => t.name === "create-note")!;
    const n = await create.execute({ content: "x", tags: ["pal"] }) as any;
    expect(n.metadata).toEqual({ status: "near", kind: "human" });
  });

  it("one a strict rule of the record's types refuses is left out, on create and when a type is added", async () => {
    await store.upsertTagRecord("person", { fields: { status: str({ enum: ["active"], default: "active" }) } });
    await store.upsertTagRecord("contact", { parent_names: ["person"] });
    await store.upsertTagRecord("quiet", { parent_names: ["person"], fields: { status: str({ enum: ["x"], strict: true }) } });
    await store.upsertTagRecord("atask", { fields: { status: str({ enum: ["x"], strict: true }) } });
    const tool = (name: string) => generateMcpTools(store).find((t) => t.name === name)!;
    const both = await tool("create-note").execute({ content: "x", tags: ["person", "quiet"] }) as any;
    const task = await tool("create-note").execute({ content: "x", tags: ["atask"] }) as any;
    await tool("update-note").execute({ id: task.id, tags: { add: ["contact"] }, force: true });
    for (const { id } of [both, task]) {
      const n = await tool("update-note").execute({ id, append: "more", force: true }) as any;
      expect(n.metadata ?? {}).not.toHaveProperty("status");
    }
    // the subtype the record already has decides the field, with a default of its own
    await store.upsertTagRecord("near", { parent_names: ["person"] });
    const near = await tool("create-note").execute({ content: "x", tags: ["near"], metadata: { status: "active" } }) as any;
    await store.upsertTagRecord("near", { fields: { status: str({ default: "near" }) } });
    await store.updateNote(near.id, { metadata: {}, skillAuthority: "caller-may" });
    const added = await tool("update-note").execute({ id: near.id, tags: { add: ["person"] }, force: true }) as any;
    expect(added.metadata ?? {}).not.toHaveProperty("status");
    // a type leaving in the same update has no say
    const swap = await tool("create-note").execute({ content: "x", tags: ["atask"] }) as any;
    const swapped = await tool("update-note").execute({ id: swap.id, tags: { add: ["contact"], remove: ["atask"] }, force: true }) as any;
    expect(swapped.metadata.status).toBe("active");
  });

  it("types added in any order fill the same default; none where another type holds the field unique", async () => {
    await store.upsertTagRecord("alpha", { fields: { status: str({ default: "a" }) } });
    await store.upsertTagRecord("zeta", { fields: { status: str({ default: "z" }), code: str({ default: "none" }) } });
    await store.upsertTagRecord("person", { fields: { code: str({ unique: true }) } });
    await store.upsertTagRecord("friend", { parent_names: ["person"] });
    const tool = (name: string) => generateMcpTools(store).find((t) => t.name === name)!;
    for (const add of [["zeta", "alpha"], ["alpha", "zeta"]]) {
      const n = await tool("create-note").execute({ content: "x", tags: ["friend"] }) as any;
      const after = await tool("update-note").execute({ id: n.id, tags: { add }, force: true }) as any;
      expect(after.metadata.status).toBe("a");
    }
    for (let i = 0; i < 2; i++) {
      const n = await tool("create-note").execute({ content: "x", tags: ["friend", "zeta"] }) as any;
      expect(n.metadata).toEqual({ status: "z" });
    }
    // nor where one type declares both
    await store.upsertTagRecord("ticket", { fields: { ref: str({ unique: true, default: "none" }) } });
    for (let i = 0; i < 2; i++) expect((await tool("create-note").execute({ content: "x", tags: ["ticket"] }) as any).metadata ?? {}).toEqual({});
  });

  it("a built-in type's own default (a view's layout) isn't written into its record", async () => {
    const create = generateMcpTools(store, { maySkills: true }).find((t) => t.name === "create-note")!;
    const n = await create.execute({ content: "{}", path: "Views/Board", types: ["parachute/view"], metadata: { contract: 1, name: "Board", query: {} } }) as any;
    expect(n.types ?? n.tags).toEqual(["parachute/view"]);
    expect(n.metadata).not.toHaveProperty("layout");
  });
});

describe("what a write key may do to the rules a type with others' records inherits", () => {
  const me = { by: "me", via: "key:w" } as any;
  const refused = (change: Record<string, unknown>) => writeTypeProblem(store.db, "contact", change as any, me, false)?.needsAdmin === true;
  const contact = async (parent_names: string[]) => {
    await store.upsertTagRecord("contact", { parent_names });
    const n = await make(["contact"], {});
    store.db.prepare("UPDATE notes SET created_by = 'owner', last_updated_by = 'owner' WHERE id = ?").run(n.id);
  };

  it("the default that is filled counts, whichever parent gives it", async () => {
    await store.upsertTagRecord("a", { fields: { status: str() } });
    await store.upsertTagRecord("person", { fields: { status: str({ default: "active" }) } });
    await contact(["a", "person"]);
    expect(refused({ fields: { status: { type: "string" } } })).toBe(true);
    expect(refused({ parent_names: ["person", "a"] })).toBe(false); // still filled
  });

  it("re-ordering two strict parents may not change what is enforced", async () => {
    await store.upsertTagRecord("p", { fields: { status: str({ strict: true, enum: ["a"] }) } });
    await store.upsertTagRecord("q", { fields: { status: str({ strict: true, enum: ["a", "b"] }) } });
    await store.upsertTagRecord("same", { fields: { status: str({ strict: true, enum: ["a"], description: "in other words" }) } });
    await store.upsertTagRecord("p", { fields: { status: str({ strict: true, enum: ["a"] }), who: { type: "reference", strict: true, target_types: ["p", "q"] } as any } });
    await store.upsertTagRecord("same", { fields: { status: str({ strict: true, enum: ["a"], description: "in other words" }), who: { type: "reference", strict: true, cardinality: "one", target_types: ["q", "p"] } as any } });
    await contact(["p", "q", "same"]);
    expect(refused({ parent_names: ["q", "p", "same"] })).toBe(true);
    expect(refused({ parent_names: ["same", "p", "q"] })).toBe(false);
  });

  it("taking a parent off is admin's, whether or not another parent has the field, and whoever made the type", async () => {
    await store.upsertTagRecord("person", { fields: { email: str({ strict: true }) } });
    await store.upsertTagRecord("loose", { fields: { email: str() } });
    await store.upsertTagRecord("contact", { fields: { note: str() } });
    await contact(["person", "loose"]);
    for (const parent_names of [["loose"], ["person"], [], null]) expect([parent_names, refused({ parent_names })]).toEqual([parent_names, true]);
    expect(refused({ parent_names: ["person", "loose"], fields: { note: { type: "string" } } })).toBe(false); // whole, sent again
    expect(refused({ parent_names: ["#person", "loose", "new"] })).toBe(false); // one added
    expect(refused({ parent_names: ["loose", "person"] })).toBe(true);
    expect(refused({ parent_names: ["loose"], fields: { email: { type: "string" } } })).toBe(true);
  });
});
