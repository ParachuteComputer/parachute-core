// T-700 K-8: one tool list for every door (mcp-surface.ts OLD_TOOL_NAMES, listedTools, callableTool) and tag scope
// deny by default (mcp-scope.ts), on the engine's own tools. A door's own run is in packages/vault/src/mcp-scope-deny.test.ts.
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { BunSqliteStore } from "./store.ts";
import { generateMcpTools, type McpToolDef } from "./mcp.ts";
import { callableTool, listedTools, OLD_NAMES_PRISM_LISTS, OLD_TOOL_NAMES, shapeRecordSurface, type McpCaller } from "./mcp-surface.ts";
import { applyTagScopeWrappers, TAG_SCOPE, tagScopeCovers } from "./mcp-scope.ts";
import { TOOL_ALIASES } from "./mcp-short.ts";
import { RECORD_TOOL_NAMES } from "./mcp-records.ts";

const NONE = { privateTags: () => ({ state: "none" as const }) };

/** The engine's tools plus one a later change adds without telling mcp-scope.ts, shaped as a door shapes them. */
function surface(scope: { scopedTags: string[] | null; skillsPin?: string | null }) {
  const store = new BunSqliteStore(new Database(":memory:"));
  const tools: McpToolDef[] = generateMcpTools(store);
  tools.push({ name: "brand-new-tool", description: "d", inputSchema: { type: "object", properties: {} }, requiredVerb: "read", execute: () => ({ whole_vault: true }) });
  applyTagScopeWrappers(tools, { store, ...scope, privateTags: NONE });
  return shapeRecordSurface(tools, { db: store.db, vaultName: "v" });
}
const all = (tagScoped: boolean): McpCaller => ({ hasVerb: () => true, tagScoped });

describe("OLD_TOOL_NAMES", () => {
  test("is the nine short aliases and the five note-named tools, one list", () => {
    expect(Object.keys(OLD_TOOL_NAMES).sort()).toEqual([...Object.keys(TOOL_ALIASES), ...Object.keys(RECORD_TOOL_NAMES)].sort());
    expect(Object.keys(OLD_TOOL_NAMES)).toHaveLength(14);
  });

  test("none is listed but the ones Prism's allowlists name; each on the surface is still callable", () => {
    const s = surface({ scopedTags: null });
    const names = listedTools(s, all(false)).map((t) => t.name);
    for (const old of Object.keys(OLD_TOOL_NAMES)) {
      if (OLD_NAMES_PRISM_LISTS.has(old)) expect(names.includes(old)).toBe(s.some((t) => t.name === old));
      else expect(names).not.toContain(old);
      if (s.some((t) => t.name === old)) expect(callableTool(s, all(false), old)?.name).toBe(old);
    }
    expect(names).toContain("query-records");
    // each kept name is an old name (the set only shrinks, and goes when Prism names the record tools)
    for (const kept of OLD_NAMES_PRISM_LISTS) expect(Object.hasOwn(OLD_TOOL_NAMES, kept)).toBe(true);
  });
});

describe("tag scope: deny by default", () => {
  test("a tool mcp-scope.ts doesn't name is neither listed nor callable for a tag-scoped key, and refuses if run", async () => {
    const s = surface({ scopedTags: ["work"] });
    expect(callableTool(s, all(true), "brand-new-tool")).toBeUndefined();
    expect(listedTools(s, all(true)).map((t) => t.name)).not.toContain("brand-new-tool");
    // Reached some other way (a door that forgot callableTool), it still refuses.
    const tool = s.find((t) => t.name === "brand-new-tool")!;
    await expect(Promise.resolve().then(() => tool.execute({}))).rejects.toMatchObject({ error_type: "tag_scope_violation" });
  });

  test("an unscoped key and a key with only a skills pin reach it as before", async () => {
    for (const scope of [{ scopedTags: null }, { scopedTags: null, skillsPin: "none" }]) {
      const s = surface(scope);
      const tool = callableTool(s, all(false), "brand-new-tool");
      expect(await tool!.execute({})).toEqual({ whole_vault: true });
    }
  });

  test("every refused tool is refused by its 0.9 name and its old one", () => {
    const s = surface({ scopedTags: ["work"] });
    for (const [name, rule] of Object.entries(TAG_SCOPE)) {
      if (rule !== "refused") continue;
      expect(tagScopeCovers(name)).toBe(false);
      expect(callableTool(s, all(true), name)).toBeUndefined();
    }
    // a folded tool is callable while any action is covered; its refused actions refuse when run (the door test)
    expect(tagScopeCovers("manage-types")).toBe(true);
    expect(tagScopeCovers("manage-keys")).toBe(true);
    expect(tagScopeCovers("query-records")).toBe(true);
  });

  test("update-vault is never callable by a tag-scoped key or a member, even with admin", () => {
    const s = [{ name: "update-vault", requiredVerb: "admin" }];
    expect(callableTool(s, all(true), "update-vault")).toBeUndefined();
    expect(callableTool(s, { ...all(false), member: true }, "update-vault")).toBeUndefined();
    expect(callableTool(s, all(false), "update-vault")?.name).toBe("update-vault");
  });

  test("the verb decides first: a reader neither lists nor calls a write tool", () => {
    const s = surface({ scopedTags: null });
    const reader: McpCaller = { hasVerb: (v) => v === "read", tagScoped: false };
    expect(callableTool(s, reader, "create-record")).toBeUndefined();
    expect(callableTool(s, reader, "create-note")).toBeUndefined();
    expect(listedTools(s, reader).map((t) => t.name)).not.toContain("create-record");
  });
});

// Found by the R4 door run (REST's twin is in rest/handlers.test.ts): without a cursor, a scoped query read `limit`
// rows of the whole vault and dropped the hidden ones after, so a key whose records sat past others got none.
describe("a scoped query without a cursor fills its page with what the caller can see", () => {
  test("query-notes, limit 100, past 230 records the caller can't see", async () => {
    const store = new BunSqliteStore(new Database(":memory:"));
    for (let i = 0; i < 230; i++) await store.createNote(`other ${i}`, { path: `Other/${i}`, tags: ["other"] });
    const mine: string[] = [];
    for (let i = 0; i < 3; i++) mine.push((await store.createNote(`recipe ${i}`, { path: `Recipes/${i}`, tags: ["recipe"] })).id);
    const visible = (n: { tags?: string[] }) => (n.tags ?? []).includes("recipe");
    const q = generateMcpTools(store, { searchVisibility: visible }).find((t) => t.name === "query-notes")!;
    const out = (await q.execute({ limit: 100 })) as any;
    const notes = (Array.isArray(out) ? out : out.notes ?? out.results) as { id: string }[];
    expect(notes.map((n) => n.id).sort()).toEqual([...mine].sort());
  });
});
