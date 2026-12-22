// Types and tags (T-318 §8a): the v33 migration's rule, both ways, and the kind rules on writes and queries.
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { SqliteStore } from "./store.js";
import { initSchema, SCHEMA_VERSION } from "./schema.js";
import { generateMcpTools } from "./mcp.js";
import { attachNameWarnings, resolveTypesInTags, tagKinds, typeKindReport } from "./tag-kind.js";

function fresh() {
  const db = new Database(":memory:");
  initSchema(db);
  return { db, store: new SqliteStore(db), tools: generateMcpTools(new SqliteStore(db)) };
}
const tool = (tools: ReturnType<typeof generateMcpTools>, name: string) => tools.find((t) => t.name === name)!;

// Schema 34 (T-643 §8.6) retired the `tags.kind` column and its read-time rule; how a 0.9.x vault's kinds become
// `types` rows is pinned on a real schema-32 vault in schema34-migrate.test.ts.
describe("the type report", () => {
  test("the dry-run report lists plain tags used like types, by count", async () => {
    const { db, store } = fresh();
    await store.upsertTagRecord("task", { fields: { state: { type: "string" } } });
    for (let i = 0; i < 3; i++) await store.createNote(`n${i}`, { tags: ["reading", "task", ...(i ? [] : ["once"])] });
    expect(typeKindReport(db, 2)).toEqual({ types: 1, tags: 2, look_like_types: [{ name: "reading", notes: 3 }], slash_tags: 0 });
    db.close();
  });
});

describe("kind rules", () => {
  test("a parent's own record is never written: not by naming it, not by editing it; kind tag on a parent is refused", async () => {
    const { db, store } = fresh();
    await store.upsertTagRecord("child", { parent_names: ["parent"] });
    await store.createNote("p", { tags: ["parent"] });
    await store.upsertTagRecord("parent", { description: "edited" });
    // Schema 34: a parent is a type, stored in `types`; its records are its members there, never in `tags`.
    expect(db.prepare("SELECT 1 FROM tags WHERE name = 'parent'").get()).toBeNull();
    expect(tagKinds(db).get("parent")).toBe("type");
    expect((await store.getNote((await store.queryNotes({ tags: ["parent"] }))[0]!.id))?.types).toEqual(["parent"]);
    await expect(store.upsertTagRecord("parent", { kind: "tag" })).rejects.toThrow(/another type's parent/);
    // Drop the child's parent: the parent stays the type it became (schema 34: a kind no longer flips on a read).
    await store.upsertTagRecord("child", { parent_names: [] });
    expect(tagKinds(db).get("parent")).toBe("type");
    db.close();
  });

  test("a batch that fails leaves no type behind, and a write that succeeds marks its types", async () => {
    const { db, store, tools } = fresh();
    await store.createNote("a", { path: "A" });
    const upd = tool(tools, "update-note");
    await expect(Promise.resolve().then(() => upd.execute({ notes: [{ id: "A", types: { add: ["newtype"] }, force: true }, { id: "missing", content: "x", force: true }] }))).rejects.toThrow();
    expect(tagKinds(db).has("newtype")).toBe(false);
    await expect(Promise.resolve().then(() => tool(tools, "create-note").execute({ notes: [{ path: "B", content: "b", types: ["newtype2"] }, { path: "A", content: "dup" }] }))).rejects.toThrow();
    expect(tagKinds(db).has("newtype2")).toBe(false);
    const ok: any = await upd.execute({ id: "A", types: { add: ["newtype"] }, force: true });
    expect(ok.types ?? (await store.getNote(ok.id))?.types).toEqual(["newtype"]);
    expect(tagKinds(db).get("newtype")).toBe("type");
    db.close();
  });

  test("an ignored create marks nothing; two writes making the same new type at once both succeed", async () => {
    const { db, store, tools } = fresh();
    await store.createNote("a", { path: "A" });
    const create = tool(tools, "create-note");
    const kept: any = await create.execute({ path: "A", content: "x", if_exists: "ignore", types: ["ghost"] });
    expect(kept.existed).toBe(true);
    expect(tagKinds(db).get("ghost")).not.toBe("type");
    const both = await Promise.allSettled([
      create.execute({ path: "P1", content: "1", types: ["newtask"] }),
      create.execute({ path: "P2", content: "2", types: ["newtask"] }),
    ]);
    expect(both.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
    expect(tagKinds(db).get("newtask")).toBe("type");
    db.close();
  });

  test("types beside a batch is refused before anything is made", async () => {
    const { db, tools } = fresh();
    await expect(tool(tools, "create-note").execute({ notes: [{ path: "A", content: "a" }], types: ["secret"] })).rejects.toThrow(/inside each note of a batch/);
    await expect(tool(tools, "update-note").execute({ notes: [], types: ["secret"] })).rejects.toThrow(/inside each note of a batch/);
    expect(tagKinds(db).has("secret")).toBe(false);
    // An update that names no note (missing, empty or null id) makes no type either.
    for (const id of [undefined, "", null]) {
      await expect(Promise.resolve().then(() => tool(tools, "update-note").execute({ ...(id === undefined ? {} : { id }), types: { add: ["secret"] }, force: true }))).rejects.toThrow();
    }
    expect(tagKinds(db).has("secret")).toBe(false);
    db.close();
  });

  test("types with the wrong shape, and type with tags that can't be said exactly, are refused with the fix", async () => {
    const { db, store, tools } = fresh();
    await store.upsertTagRecord("person", { fields: { email: { type: "string" } } });
    await store.upsertTagRecord("org", { fields: { site: { type: "string" } } });
    await expect(tool(tools, "create-note").execute({ path: "X", content: "x", types: { add: ["person"] } })).rejects.toThrow(/types takes a list of names/);
    expect(tagKinds(db).has("[object Object]")).toBe(false);
    const q = tool(tools, "query-notes");
    // Schema 34: types are their own filter, so type and tag combine plainly: several types match any of them
    // (`?type=a,b`), and the record must also meet the tag filter.
    await store.createNote("p", { path: "P", tags: ["person", "a"] });
    await store.createNote("o", { path: "O", tags: ["org", "a"] });
    await store.createNote("p2", { path: "P2", tags: ["person", "b"] });
    await store.createNote("o2", { path: "O2", tags: ["org"] });
    const paths = (r: any) => (Array.isArray(r) ? r : r.notes).map((n: any) => n.path).sort();
    expect(paths(await q.execute({ type: ["person", "org"], tag: "a" }))).toEqual(["O", "P"]);
    expect(paths(await q.execute({ type: "person", tag: ["a", "b"] }))).toEqual(["P", "P2"]);
    expect(paths(await q.execute({ type: "person", tag: ["a", "b"], tag_match: "all" }))).toEqual([]);
    db.close();
  });

  test("naming a plain tag as a parent makes it a type, keeping its description and records", async () => {
    const { db, store } = fresh();
    await store.upsertTagRecord("secret", { kind: "tag", description: "kept" });
    const n = await store.createNote("s", { tags: ["secret"] });
    await store.upsertTagRecord("work", { parent_names: ["secret"] });
    expect(db.prepare("SELECT 1 FROM tags WHERE name = 'secret'").get()).toBeNull();
    expect(tagKinds(db).get("secret")).toBe("type");
    expect((await store.getTagRecord("secret"))?.description).toBe("kept");
    expect((await store.getNote(n.id))?.types).toEqual(["secret"]);
    db.close();
  });

  test("fields make a type; an explicit plain tag can't carry fields; a rename keeps the kind", async () => {
    const { db, store, tools } = fresh();
    await store.upsertTagRecord("label", { kind: "type" });
    expect(tagKinds(db).get("label")).toBe("type");
    await expect(store.upsertTagRecord("flat", { kind: "tag", fields: { a: { type: "string" } } })).rejects.toThrow(/can't be a plain tag/);
    await tool(tools, "rename-tag").execute({ old_name: "label", new_name: "label2" });
    expect(tagKinds(db).get("label2")).toBe("type");
    db.close();
  });

  test("writes accept types; a plain tag named as a type is refused with the fix; notes show types and keep tags", async () => {
    const { db, store, tools } = fresh();
    await store.upsertTagRecord("task", { fields: { state: { type: "string" } } });
    await store.createNote("plain", { tags: ["pinned"] });
    const made = (await tool(tools, "create-note").execute({ path: "A", content: "a", types: ["task"], tags: ["pinned"] })) as any;
    expect(made.tags.sort()).toEqual(["pinned", "task"]);
    expect(made.types).toEqual(["task"]);
    await expect(tool(tools, "create-note").execute({ path: "B", content: "b", types: ["pinned"] })).rejects.toThrow(/plain tag, not a type.*manage-types/);
    // An old client's tags: ["task"] lands as the type it is.
    const old = (await tool(tools, "create-note").execute({ path: "C", content: "c", tags: ["task"] })) as any;
    expect(old.types).toEqual(["task"]);
    db.close();
  });

  test("query type includes subtypes; tag on a type keeps today's expansion; type on a plain tag teaches", async () => {
    const { db, store, tools } = fresh();
    await store.upsertTagRecord("event/meeting", { parent_names: ["event"] });
    await store.createNote("e", { path: "E", tags: ["event"] });
    await store.createNote("m", { path: "M", tags: ["event/meeting"] });
    await store.createNote("p", { path: "P", tags: ["pinned"] });
    const q = tool(tools, "query-notes");
    const paths = (r: any) => (Array.isArray(r) ? r : r.notes).map((n: any) => n.path).sort();
    expect(paths(await q.execute({ type: "event" }))).toEqual(["E", "M"]);
    expect(paths(await q.execute({ tag: "event" }))).toEqual(["E", "M"]);
    expect(paths(await q.execute({ type: "event", tag: "event/meeting" }))).toEqual(["M"]);
    await expect(q.execute({ type: "pinned" })).rejects.toThrow(/plain tag, not a type: filter with tag/);
    db.close();
  });
});

describe("types are read DO-safe: no statement binds more than 100 params (Durable Object SQLite's cap)", () => {
  // Cloud found it (cloud test tag-hierarchy-param-cap, 0.9 on workerd): a note on 101+ tags read its types with one
  // `IN (?×names)` of up to 500 names, and DO SQLite refused it ("too many SQL variables"), so creating the note 500'd.
  test("creating and reading a note on 150 tags", async () => {
    const { db, store } = fresh();
    const tags = Array.from({ length: 150 }, (_, i) => `t${i}`);
    for (const t of tags.slice(0, 5)) await store.upsertTagRecord(t, { fields: { x: { type: "string" } } });
    let max = 0;
    const orig = db.prepare.bind(db);
    (db as unknown as { prepare: (sql: string) => unknown }).prepare = (sql: string) => {
      const stmt = orig(sql) as unknown as Record<string, unknown>;
      for (const m of ["all", "get", "run", "values", "iterate"]) {
        const f = stmt[m];
        if (typeof f === "function") stmt[m] = (...args: unknown[]) => ((max = Math.max(max, args.length)), (f as Function).apply(stmt, args));
      }
      return stmt;
    };
    try {
      const n = await store.createNote("on many tags", { tags });
      const got = await store.getNote(n.id);
      expect(got?.types?.sort()).toEqual(["t0", "t1", "t2", "t3", "t4"]);
    } finally {
      (db as unknown as { prepare: unknown }).prepare = orig;
    }
    expect(max).toBeLessThanOrEqual(100);
  });
});

describe("resolveTypesInTags (T-685)", () => {
  test("auto-files user types on create, preserves plain tags & existing types, and emits deduplicated type_in_tags warnings", async () => {
    const { db, store } = fresh();
    await store.upsertTagRecord("journal", { fields: { mood: { type: "string" } } });
    await store.upsertTagRecord("task", { fields: { done: { type: "boolean" } } });

    const r1 = resolveTypesInTags(db, { path: "A", content: "hi", tags: ["#journal", "journal", "morning"] }, "create");
    expect(r1.params.tags).toEqual(["morning"]);
    expect(r1.params.types).toEqual(["journal"]);
    expect(r1.warnings).toHaveLength(1);
    expect(r1.warnings[0]).toMatchObject({
      code: "type_in_tags",
      name: "journal",
      message: expect.stringContaining('types: ["journal"]'),
    });

    // Merges into existing types without duplicates
    const r2 = resolveTypesInTags(
      db,
      { path: "B", content: "hi", types: ["task"], tags: ["task", "journal", "morning"] },
      "create",
    );
    expect(r2.params.tags).toEqual(["morning"]);
    expect(r2.params.types).toEqual(["task", "journal"]);
    expect(r2.warnings.map((w) => w.name)).toEqual(["task", "journal"]);

    // Plain tags alone pass through unchanged with zero warnings
    const r3 = resolveTypesInTags(db, { path: "C", content: "hi", tags: ["morning", "draft"] }, "create");
    expect(r3.params.tags).toEqual(["morning", "draft"]);
    expect(r3.params.types).toBeUndefined();
    expect(r3.warnings).toEqual([]);
    db.close();
  });

  test("auto-files user types on update ({add, remove} and flat tags) without clobbering existing types", async () => {
    const { db, store } = fresh();
    await store.upsertTagRecord("journal", { fields: { mood: { type: "string" } } });
    await store.upsertTagRecord("meeting", { fields: { topic: { type: "string" } } });
    await store.upsertTagRecord("task", { fields: { done: { type: "boolean" } } });

    const r1 = resolveTypesInTags(
      db,
      {
        id: "n1",
        types: { add: ["task"], remove: ["old-existing"] },
        tags: { add: ["journal", "morning"], remove: ["meeting", "draft"] },
      },
      "update",
    );
    expect(r1.params.tags).toEqual({ add: ["morning"], remove: ["draft"] });
    expect(r1.params.types).toEqual({ add: ["task", "journal"], remove: ["old-existing", "meeting"] });
    expect(r1.warnings).toHaveLength(2);
    expect(r1.warnings[0]!.message).toContain('types: {add: ["journal"]}');
    expect(r1.warnings[1]!.message).toContain('types: {remove: ["meeting"]}');

    // Flat tags array on update
    // Flat tags on update: the plain names left behind go to tags.add (the note door refuses types beside a tags list).
    const r2 = resolveTypesInTags(db, { id: "n1", tags: ["journal", "morning"] }, "update");
    expect(r2.params.tags).toEqual({ add: ["morning"] });
    expect(r2.params.types).toEqual({ add: ["journal"] });
    expect(r2.warnings[0]!.message).toContain('types: {add: ["journal"]}');
    const r2b = resolveTypesInTags(db, { id: "n1", tags: ["journal"] }, "update");
    expect("tags" in r2b.params).toBe(false);
    expect(r2b.params.types).toEqual({ add: ["journal"] });

    // Flat types array on update + tags.remove of a type converts cleanly to {add, remove}
    const r3 = resolveTypesInTags(
      db,
      { id: "n1", types: ["task"], tags: { add: ["journal"], remove: ["meeting"] } },
      "update",
    );
    expect(r3.params.types).toEqual({ add: ["task", "journal"], remove: ["meeting"] });
    expect(r3.params.tags).toEqual({ add: [], remove: [] });
    db.close();
  });

  test("handles batch writes including sibling-introduced types in either order, tracking per-item index", async () => {
    const { db, store } = fresh();
    await store.upsertTagRecord("journal", { fields: { mood: { type: "string" } } });
    await store.createNote("plain", { tags: ["plain-label"] });

    const r = resolveTypesInTags(
      db,
      {
        notes: [
          { path: "A", content: "a", tags: ["fresh", "plain-label"] },
          { path: "B", content: "b", types: ["fresh"] },
          { path: "C", content: "c", tags: ["journal", "fresh", "extra"] },
        ],
      },
      "create",
    );
    const notes = r.params.notes as Record<string, unknown>[];
    expect(notes[0]).toMatchObject({ tags: ["plain-label"], types: ["fresh"] });
    expect(notes[1]).toMatchObject({ types: ["fresh"] });
    expect(notes[2]).toMatchObject({ tags: ["extra"], types: ["journal", "fresh"] });
    expect(r.warnings.map((w) => [w.index, w.name])).toEqual([
      [0, "fresh"],
      [2, "journal"],
      [2, "fresh"],
    ]);

    // attachNameWarnings maps per-item warnings to batch arrays and deduplicates onto summary envelopes
    const arr = attachNameWarnings(
      [
        { id: "1", types: ["fresh"], tags: ["plain-label"] },
        { id: "2", types: ["fresh"], tags: [] },
        { id: "3", types: ["journal", "fresh"], tags: ["extra"] },
      ],
      r.warnings,
    ) as { warnings?: { code: string; message: string }[] }[];
    expect(arr[0]!.warnings?.map((w) => w.code)).toEqual(["type_in_tags"]);
    expect(arr[1]!.warnings).toBeUndefined();
    expect(arr[2]!.warnings?.map((w) => w.code)).toEqual(["type_in_tags", "type_in_tags"]);

    const summary = attachNameWarnings({ created: 3, ids: ["1", "2", "3"], failed: [] }, r.warnings) as {
      warnings?: { code: string; message: string }[];
    };
    expect(summary.warnings).toHaveLength(2); // "fresh" deduplicated + "journal"
    db.close();
  });

  test("a type in tags beside a batch's notes is refused (no record to file it under)", async () => {
    const { db, store } = fresh();
    await store.upsertTagRecord("journal", { fields: { mood: { type: "string" } } });
    expect(() => resolveTypesInTags(db, { tags: ["journal"], notes: [{ path: "A", content: "a" }] }, "create")).toThrow(
      /belongs to no record/,
    );
    db.close();
  });

  test("a built-in in create's object-shaped tags is still refused with the fix", () => {
    const { db } = fresh();
    expect(() => resolveTypesInTags(db, { path: "A", content: "a", tags: { add: ["parachute/skill"] } }, "create")).toThrow(
      /built-in type/,
    );
    db.close();
  });

  test("hard-refuses built-in, legacy, reserved parachute*, and absent old plain platform names in tags", async () => {
    const { db, store } = fresh();
    for (const [name, expectedType] of [
      ["parachute/applet", "tag_kind"],
      ["parachute/skill", "tag_kind"],
      ["parachute/settings", "tag_kind"],
      ["parachute-theme", "tag_kind"],
      ["parachute-bundle", "tag_kind"],
      ["parachute-applet", "reserved_namespace"],
      ["parachute/custom", "reserved_namespace"],
      ["parachute-custom", "reserved_namespace"],
      ["applet", "old_platform_name"],
      ["skill", "old_platform_name"],
    ] as const) {
      let err: any = null;
      try {
        resolveTypesInTags(db, { path: "X", content: "x", tags: [name] }, "create");
      } catch (e) {
        err = e;
      }
      expect(err, name).toBeTruthy();
      expect(err.error_type, name).toBe(expectedType);
      expect(err.field, name).toBe("tags");
    }

    // Vault's own user type named "applet" is auto-filed instead of refused as old_platform_name
    await store.upsertTagRecord("applet", { kind: "type", fields: { label: { type: "string" } } });
    const own = resolveTypesInTags(db, { path: "Y", content: "y", tags: ["applet", "plain"] }, "create");
    expect(own.params.types).toEqual(["applet"]);
    expect(own.params.tags).toEqual(["plain"]);
    expect(own.warnings[0]?.code).toBe("type_in_tags");
    db.close();
  });

  test("respects visible guard: invisible user types and invisible built-ins are untouched (no leak, no warning)", async () => {
    const { db, store } = fresh();
    await store.upsertTagRecord("secret-type", { fields: { x: { type: "string" } } });
    await store.upsertTagRecord("work/kind", { fields: { y: { type: "string" } } });
    const visible = (name: string) => name === "work" || name.startsWith("work/");

    const hiddenUser = resolveTypesInTags(db, { path: "A", tags: ["work", "secret-type"] }, "create", visible);
    expect(hiddenUser.params.tags).toEqual(["work", "secret-type"]);
    expect(hiddenUser.params.types).toBeUndefined();
    expect(hiddenUser.warnings).toEqual([]);

    const hiddenBuiltin = resolveTypesInTags(db, { path: "B", tags: ["work", "parachute/applet"] }, "create", visible);
    expect(hiddenBuiltin.params.tags).toEqual(["work", "parachute/applet"]);
    expect(hiddenBuiltin.params.types).toBeUndefined();
    expect(hiddenBuiltin.warnings).toEqual([]);

    const visibleUser = resolveTypesInTags(db, { path: "C", tags: ["work", "work/kind"] }, "create", visible);
    expect(visibleUser.params.tags).toEqual(["work"]);
    expect(visibleUser.params.types).toEqual(["work/kind"]);
    expect(visibleUser.warnings).toHaveLength(1);
    db.close();
  });

  test("leaves non-array tags untouched for shape validation", async () => {
    const { db, store } = fresh();
    await store.upsertTagRecord("journal", { fields: { mood: { type: "string" } } });
    const r = resolveTypesInTags(db, { path: "A", tags: "journal" }, "create");
    expect(r.params.tags).toBe("journal");
    expect(r.params.types).toBeUndefined();
    expect(r.warnings).toEqual([]);
    db.close();
  });
});

describe("a new type and a plain tag of the same name, made since the write was checked", () => {
  // The door checks a write's `types` before the write takes the lock (tag-kind.ts prepareCallTypes); `newTypes` is
  // what that check let through. A plain tag of the name made in between is refused, not taken over.
  test("is refused, and the tag keeps its description, its maker and its records", async () => {
    const { db, store } = fresh();
    const theirs = await store.createNote("theirs", { tags: ["x"] });
    await store.upsertTagRecord("x", { description: "their label" });
    const row = () => db.prepare("SELECT name, description, created_at FROM tags WHERE name = 'x'").get();
    const before = row();
    const mine = await store.createNote("mine");
    await expect(store.tagNote(mine.id, ["x"], { newTypes: ["x"], skillAuthority: "owner" })).rejects.toMatchObject({ error_type: "tag_kind", field: "types" });
    await expect(store.createNote("new", { tags: ["x"], newTypes: ["x"], skillAuthority: "owner" })).rejects.toMatchObject({ error_type: "tag_kind" });
    expect(row()).toEqual(before);
    expect(db.prepare("SELECT 1 FROM types WHERE name = 'x'").get()).toBeNull();
    expect((await store.getNote(theirs.id))!.tags).toContain("x");
    expect((await store.getNote(mine.id))!.tags ?? []).not.toContain("x");
    db.close();
  });
});
