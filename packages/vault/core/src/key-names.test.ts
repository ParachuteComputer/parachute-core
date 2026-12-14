/**
 * Who wrote, in words (T-476 picks; key-names.ts, write-stamp.ts parseKeyLabel). The parser is the point of the
 * first block: a name a token carries is shown to a person, so nothing in it may hide or turn text. The second: the
 * table follows the write it belongs to, and a vault without it still writes.
 */
import { describe, it, expect, beforeEach } from "bun:test";
import { Database } from "bun:sqlite";
import { SqliteStore } from "./store.js";
import { initSchema, unnumberedStepsDone } from "./schema.js";
import { parseKeyLabel, rememberKeyKind } from "./write-stamp.js";

describe("parseKeyLabel", () => {
  it("keeps a plain name", () => {
    expect(parseKeyLabel({ key_label: "Claude" })).toBe("Claude");
    expect(parseKeyLabel({ key_label: "  Parachute in Chrome  on   Android " })).toBe("Parachute in Chrome on Android");
  });
  it("drops what a person can't see or that turns text around", () => {
    expect(parseKeyLabel({ key_label: "Cla‮ude​\u0007" })).toBe("Claude");
    expect(parseKeyLabel({ key_label: "a b" })).toBe("ab");
  });
  it("is null when there is nothing to show, never a refusal", () => {
    for (const v of [undefined, null, 42, {}, "", "   ", "​‮"]) expect(parseKeyLabel({ key_label: v })).toBeNull();
    expect(parseKeyLabel(undefined)).toBeNull();
  });
  it("cuts at 64 characters, by character not byte", () => {
    const long = "é".repeat(100);
    expect(parseKeyLabel({ key_label: long })).toBe("é".repeat(64));
  });
});

describe("key_names", () => {
  let db: Database;
  let store: SqliteStore;
  beforeEach(() => {
    db = new Database(":memory:");
    store = new SqliteStore(db);
    store.rememberWriter({ name: "kn-app", kind: "app" }, "Claude");
  });

  it("a write by a named key keeps its name and kind; a channel write keeps nothing", async () => {
    await store.createNote("one", { path: "kn/one", actor: "u1", via: "key:kn-app" });
    await store.createNote("two", { path: "kn/two", actor: "u1", via: "mcp" });
    const names = await store.listKeyNames();
    expect(names.map(({ via, name, kind }) => ({ via, name, kind }))).toEqual([{ via: "key:kn-app", name: "Claude", kind: "app" }]);
  });

  it("an update and a delete name their writer too", async () => {
    store.rememberWriter({ name: "kn-other", kind: "agent" }, "Helper");
    store.rememberWriter({ name: "kn-third", kind: "app" }, null);
    const n = await store.createNote("x", { path: "kn/x", actor: "u1", via: "mcp" });
    await store.updateNote(n.id, { content: "y", actor: "u1", via: "key:kn-other" });
    await store.deleteNote(n.id, { actor: "u1", via: "key:kn-third" });
    const vias = (await store.listKeyNames()).map((k) => k.via).sort();
    expect(vias).toEqual(["key:kn-other", "key:kn-third"]);
  });

  it("a name is kept per vault: another vault's key of the same name never lends it its name", async () => {
    const other = new SqliteStore(new Database(":memory:"));
    other.rememberWriter({ name: "kn-app", kind: "app" }, "Someone else's app");
    await store.createNote("mine", { path: "kn/mine", actor: "u1", via: "key:kn-app" });
    await other.createNote("theirs", { path: "kn/theirs", actor: "u2", via: "key:kn-app" });
    expect((await store.listKeyNames()).map((k) => k.name)).toEqual(["Claude"]);
    expect((await other.listKeyNames()).map((k) => k.name)).toEqual(["Someone else's app"]);
  });

  it("a revision's kind is its own vault's key's, not another vault's key of the same name", async () => {
    // another account's key of the same name authenticated last, in the same process (the door's process-wide map)
    rememberKeyKind({ name: "kn-app", kind: "agent" });
    const n = await store.createNote("v1", { path: "kn/kind", actor: "u1", via: "key:kn-app" });
    await store.updateNote(n.id, { content: "v2", actor: "u1", via: "key:kn-app" });
    const v = db.prepare("SELECT via_kind FROM note_versions WHERE note_id = ?").all(n.id) as { via_kind: string | null }[];
    expect(v.map((r) => r.via_kind)).toEqual(["app"]);
  });

  it("a write that rolls back leaves no name behind", async () => {
    await store.createNote("taken", { path: "kn/taken", actor: "u1", via: "mcp" });
    await expect(store.createNote("again", { path: "kn/taken", actor: "u1", via: "key:kn-app" })).rejects.toThrow();
    expect(await store.listKeyNames()).toEqual([]);
  });

  it("a vault opened without the table still takes writes, and the next full open makes it", async () => {
    db.exec("DROP TABLE key_names");
    expect(unnumberedStepsDone(db)).toBe(false);
    await store.createNote("one", { path: "kn/no-table", actor: "u1", via: "key:kn-app" });
    expect(await store.listKeyNames()).toEqual([]);
    initSchema(db);
    expect(unnumberedStepsDone(db)).toBe(true);
    await store.createNote("two", { path: "kn/with-table", actor: "u1", via: "key:kn-app" });
    expect((await store.listKeyNames()).map((k) => k.name)).toEqual(["Claude"]);
  });
});

// T-709: over MCP an agent saw only `key:<id>` and guessed who wrote from a record's text. query-records names the
// writers of what it returns, through the surface a door builds (tag scope first), and only those.
describe("query-records names the writers on its answer", () => {
  const { generateMcpTools } = require("./mcp.js") as typeof import("./mcp.js");
  const { applyTagScopeWrappers } = require("./mcp-scope.js") as typeof import("./mcp-scope.js");
  const { shapeRecordSurface } = require("./mcp-surface.js") as typeof import("./mcp-surface.js");
  const NONE = { privateTags: () => ({ state: "none" as const }) };
  const parse = (r: unknown) => r as any;

  async function vault() {
    const store = new SqliteStore(new Database(":memory:"));
    store.rememberWriter({ name: "kn-claude", kind: "app" }, "Claude");
    store.rememberWriter({ name: "kn-script", kind: "app" }, "Study script");
    store.rememberWriter({ name: "kn-quiet", kind: "app" }, null);
    const a = await store.createNote("seen", { path: "w/seen", tags: ["open"], actor: "u1", via: "key:kn-claude" });
    await store.updateNote(a.id, { content: "seen, edited", actor: "u1", via: "key:kn-script" });
    await store.createNote("hidden", { path: "w/hidden", tags: ["secret"], actor: "u1", via: "key:kn-quiet" });
    store.rememberWriter({ name: "kn-quiet", kind: "app" }, "Hidden writer");
    await store.createNote("hidden two", { path: "w/hidden-two", tags: ["secret"], actor: "u1", via: "key:kn-quiet" });
    return { store, a };
  }
  function query(store: SqliteStore, scopedTags: string[] | null) {
    const tools = generateMcpTools(store);
    if (scopedTags) applyTagScopeWrappers(tools, { store, scopedTags, privateTags: NONE });
    const shaped = shapeRecordSurface(tools, { db: store.db, vaultName: "v" });
    const tool = shaped.find((t) => t.name === "query-records")!;
    return async (params: Record<string, unknown>) => parse(await tool.execute(params));
  }

  it("one record, a list and its versions carry the names beside the stamps, which stay as they were", async () => {
    const { store, a } = await vault();
    const q = query(store, null);
    const one = await q({ id: a.id });
    expect(one.createdVia).toBe("key:kn-claude");
    expect(one.createdViaName).toBe("Claude");
    expect(one.lastUpdatedVia).toBe("key:kn-script");
    expect(one.lastUpdatedViaName).toBe("Study script");
    const list = await q({ path_prefix: "w/", include_body: false });
    const rows = Array.isArray(list) ? list : list.records;
    expect(rows.find((r: any) => r.id === a.id).createdViaName).toBe("Claude");
    expect(rows.filter((r: any) => r.createdViaName === "Hidden writer")).toHaveLength(2);
    const hist = await q({ versions: { id: a.id } });
    // a version's `via` is the key whose write replaced it
    expect(hist.versions.map((v: any) => [v.via, v.via_name])).toEqual([["key:kn-script", "Study script"]]);
    const v0 = await q({ versions: { id: a.id, version_ix: 0 } });
    expect(v0.via_name).toBe("Study script");
  });

  it("a key with no name adds nothing", async () => {
    const store = new SqliteStore(new Database(":memory:"));
    store.rememberWriter({ name: "kn-anon", kind: "app" }, null);
    const n = await store.createNote("x", { path: "w/anon", actor: "u1", via: "key:kn-anon" });
    const one = await query(store, null)({ id: n.id });
    expect(one.createdVia).toBe("key:kn-anon");
    expect("createdViaName" in one).toBe(false);
  });

  it("a tag-scoped key learns the names of its own records' writers, never another record's", async () => {
    const { store, a } = await vault();
    const q = query(store, ["open"]);
    const list = await q({ include_body: false });
    const rows = Array.isArray(list) ? list : list.records;
    expect(rows.map((r: any) => r.id)).toEqual([a.id]);
    expect(rows[0].createdViaName).toBe("Claude");
    expect(JSON.stringify(list)).not.toContain("Hidden writer");
    // its versions carry no `via` (history-visibility.ts), so no name either
    const hist = await q({ versions: { id: a.id } });
    expect(JSON.stringify(hist)).not.toContain("via_name");
  });
});

// T-476: who is a member, as the door signed it. A security check: anything it can't read counts as a member.
describe("parseMemberClaim", () => {
  const { parseMemberClaim } = require("./write-stamp.js") as typeof import("./write-stamp.js");
  it("absent, null or false: the vault's own person", () => {
    for (const p of [undefined, {}, { member: null }, { member: false }]) expect(parseMemberClaim(p as never, "v")).toBe(false);
  });
  it("true: a member of the token's one vault", () => expect(parseMemberClaim({ member: true }, "v")).toBe(true));
  it("a list names the vaults: a member there, not elsewhere", () => {
    expect(parseMemberClaim({ member: ["v", "w"] }, "v")).toBe(true);
    expect(parseMemberClaim({ member: ["w"] }, "v")).toBe(false);
    expect(parseMemberClaim({ member: [] }, "v")).toBe(false);
  });
  it("anything else is read as a member, never as the owner", () => {
    for (const m of ["true", "false", 1, 0, {}, ["v", 5], [null]]) expect(parseMemberClaim({ member: m }, "x")).toBe(true);
    expect(parseMemberClaim({ member: ["v"] }, undefined)).toBe(true);
  });
});
