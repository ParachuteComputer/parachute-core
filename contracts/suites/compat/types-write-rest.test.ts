// compat/types-write-rest: write access may add a new type over REST too, on the record door's /api/types (T-476;
// packages/vault/docs/contracts/write-defines-types.md, "REST").
//
// The app holds the write access a person grants, and it talks REST. So that it can apply a pack of types with no AI
// (a newcomer's one tap), `PUT /api/types/:name` takes the rule MCP's manage-types already has: a write credential with
// no tag scope may make a type nobody has defined yet, and widen any type (11-30, Aaron): add a field (on a type it
// didn't make, not required, strict or indexed), add values to a field's list, give a type a description it lacks, make
// a plain tag the vault uses into a type with no fields. Changing or removing a field, a field's kind, parents,
// relationships, replacing the field map, delete, rename, merge and migrate stay admin, and say so.
// `PUT /api/tags/:name` is unchanged: admin only (Prism calls it; its compat suite pins a write pass's 403).
// Default chosen by Uni; Aaron or Benjamin may overrule (a change to what a contract means).
// Red before this change: every write PUT on /api/types answered 403.
import { describe, expect, test } from "bun:test";
import { enc, mcp, operator, pass, rest, runId, services } from "../lib.ts";

const field = () => runId("f").replace(/-/g, "_");
const writer = async () => rest(services().vaultViaHub, await pass({ level: "write" }));

describe("compat/types-write-rest: write access may add a new type over REST", () => {
  test("a write pass makes a new type with fields on /api/types; its records carry them", async () => {
    const w = await writer();
    const book = runId("book");
    const status = field();
    const put = await w.put(`/types/${enc(book)}`, { kind: "type", description: "A book", fields: { [status]: { type: "string", enum: ["to-read", "read"], default: "to-read" } } });
    expect(put.status).toBe(200);
    const t = await w.get(`/types/${enc(book)}`);
    expect(t.status).toBe(200); // schema 34: /api/types answers types only, so being there is being a type (no `kind`)
    expect(t.body).not.toHaveProperty("kind");
    expect(t.body.description).toBe("A book");
    expect(t.body.fields?.[status]?.type).toBe("string");
    const r = await w.post("/records", { path: runId("b"), body: "x", types: [book] });
    expect(r.status).toBe(201);
    expect(r.body.fields?.[status]).toBe("to-read");
  });

  test("the same pass adds fields to its own type, and the same definition again changes nothing", async () => {
    const w = await writer();
    const book = runId("book");
    const a = field();
    const b = field();
    expect((await w.put(`/types/${enc(book)}`, { fields: { [a]: { type: "string" } } })).status).toBe(200);
    expect((await w.put(`/types/${enc(book)}`, { fields: { [b]: { type: "date" } } })).status).toBe(200);
    expect((await w.put(`/types/${enc(book)}`, { fields: { [a]: { type: "string" } } })).status).toBe(200);
    const t = await w.get(`/types/${enc(book)}`);
    expect(Object.keys(t.body.fields ?? {}).sort()).toEqual([a, b].sort());
  });

  test("a type its records already named, with no definition, is a type nobody defined yet", async () => {
    const w = await writer();
    const book = runId("book");
    expect((await w.post("/records", { path: runId("b"), body: "x", types: [book] })).status).toBe(201);
    expect((await w.put(`/types/${enc(book)}`, { fields: { [field()]: { type: "string" } } })).status).toBe(200);
  });

  test("on its own type it may not change or remove a field, replace the map, set relationships, kind tag, or delete non-empty", async () => {
    const w = await writer();
    const book = runId("book");
    const a = field();
    expect((await w.put(`/types/${enc(book)}`, { fields: { [a]: { type: "string" } } })).status).toBe(200);
    // Seed a record so lossy retype string -> integer and non-empty DELETE stay admin.
    expect((await w.post("/records", { path: runId("b"), body: "x", types: [book], fields: { [a]: "not-an-int" } })).status).toBe(201);
    for (const body of [
      { fields: { [a]: { type: "integer" } } },
      { fields: { [a]: { type: "string", indexed: true } } },
      { fields: null },
      { fields: { [field()]: { type: "string" } }, replace_fields: true },
      { relationships: { cites: {} } },
      { kind: "tag" },
    ]) {
      const r = await w.put(`/types/${enc(book)}`, body);
      expect([JSON.stringify(body), r.status]).toEqual([JSON.stringify(body), 403]);
      expect(String(r.body?.message ?? "")).toMatch(/needs admin/);
    }
    const t = await w.get(`/types/${enc(book)}`);
    expect(Object.keys(t.body.fields ?? {})).toEqual([a]);
    expect(t.body.fields[a].type).toBe("string");
    // a refusal lands nothing: not the description either
    expect((await w.put(`/types/${enc(book)}`, { description: "changed", fields: { [a]: { type: "integer" } } })).status).toBe(403);
    expect((await w.get(`/types/${enc(book)}`)).body.description ?? null).toBeNull();
    // non-empty delete stays admin
    expect((await w.del(`/types/${enc(book)}`)).status).toBe(403);
  });

  test("owner write performs lossless schema evolution over REST /api/types/*: parent_names, migrate, rename, merge, empty delete (T-581)", async () => {
    const w = await writer();
    const base = runId("base");
    const item = runId("item");
    const empty = runId("empty");
    const qty = field();
    expect((await w.put(`/types/${enc(base)}`, { kind: "type" })).status).toBe(200);
    expect((await w.put(`/types/${enc(item)}`, { kind: "type", parent_names: [base], fields: { [qty]: { type: "string" } } })).status).toBe(200);
    expect((await w.put(`/types/${enc(empty)}`, { kind: "type" })).status).toBe(200);
    expect((await w.post("/records", { path: runId("r"), body: "x", types: [item], fields: { [qty]: "7" } })).status).toBe(201);
    // Migrate dry-run & apply, then lossless retype
    expect((await w.post(`/types/${enc(item)}/migrate`, { field: qty, transform: { kind: "to_int" } })).status).toBe(200);
    expect((await w.post(`/types/${enc(item)}/migrate`, { field: qty, transform: { kind: "to_int" }, apply: true })).status).toBe(200);
    expect((await w.put(`/types/${enc(item)}`, { fields: { [qty]: { type: "integer" } } })).status).toBe(200);
    // Empty delete succeeds
    expect((await w.del(`/types/${enc(empty)}`)).status).toBe(200);
    // Rename & merge succeed
    const renamed = runId("thing");
    expect((await w.post(`/types/${enc(item)}/rename`, { new_name: renamed })).status).toBe(200);
    const other = runId("other");
    expect((await w.put(`/types/${enc(other)}`, { kind: "type" })).status).toBe(200);
    expect((await w.post("/types/merge", { sources: [other], target: renamed })).status).toBe(200);
  });

  test("it may widen a type someone else made: a field, more values in a list, a description it lacks (11-30)", async () => {
    const w = await writer();
    const theirs = runId("theirs");
    const status = field();
    expect((await operator().put(`/types/${enc(theirs)}`, { fields: { [status]: { type: "string", enum: ["to-read", "read"] } } })).status).toBe(200);
    const pages = field();
    expect((await w.put(`/types/${enc(theirs)}`, { fields: { [pages]: { type: "number" } } })).status).toBe(200);
    expect((await w.put(`/types/${enc(theirs)}`, { fields: { [status]: { type: "string", enum: ["to-read", "read", "abandoned"] } } })).status).toBe(200);
    expect((await w.put(`/types/${enc(theirs)}`, { description: "A book" })).status).toBe(200);
    const t = (await w.get(`/types/${enc(theirs)}`)).body;
    expect(t.fields[pages].type).toBe("number");
    expect(t.fields[status].enum).toEqual(["to-read", "read", "abandoned"]);
    expect(t.description).toBe("A book");
  });

  test("narrowing a type stays admin: an in-use value dropped, a lossy kind changed (the refusal says how to migrate), a binding field", async () => {
    const w = await writer();
    const theirs = runId("theirs");
    const status = field();
    const rating = field();
    expect((await operator().put(`/types/${enc(theirs)}`, { description: "Theirs", fields: { [status]: { type: "string", enum: ["a", "b"] }, [rating]: { type: "string" } } })).status).toBe(200);
    // Seed a record holding status="b" and rating="4 stars" so dropping "b" and converting rating to number are lossy
    expect((await operator().post("/records", { path: runId("r"), body: "x", types: [theirs], fields: { [status]: "b", [rating]: "4 stars" } })).status).toBe(201);
    expect((await w.put(`/types/${enc(theirs)}`, { fields: { [status]: { type: "string", enum: ["a"] } } })).status).toBe(403);
    const kind = await w.put(`/types/${enc(theirs)}`, { fields: { [rating]: { type: "number" } } });
    expect(kind.status).toBe(403);
    expect(kind.body.message).toMatch(/4 stars/);
    expect(kind.body.message).toMatch(/migrate/);
    for (const extra of [{ required: true }, { strict: true }, { indexed: true }]) {
      expect((await w.put(`/types/${enc(theirs)}`, { fields: { [field()]: { type: "string", ...extra } } })).status).toBe(403);
    }
    // Cross-AI description edit is lossless and succeeds
    expect((await w.put(`/types/${enc(theirs)}`, { description: "Updated across AIs" })).status).toBe(200);
    const t = (await w.get(`/types/${enc(theirs)}`)).body;
    expect(Object.keys(t.fields).sort()).toEqual([rating, status].sort());
    expect(t.fields[status].enum).toEqual(["a", "b"]);
    expect(t.description).toBe("Updated across AIs");
  });

  test("it may promote a plain tag to a type (with or without non-binding fields)", async () => {
    const w = await writer();
    const label = runId("label");
    const f = field();
    expect((await w.post("/records", { path: runId("n"), body: "x", tags: [label] })).status).toBe(201);
    expect((await w.put(`/types/${enc(label)}`, { kind: "type", fields: { [f]: { type: "string" } } })).status).toBe(200);
    const got = (await w.get(`/types/${enc(label)}`)).body;
    expect(got).not.toHaveProperty("kind"); // schema 34: promoted means listed at /api/types, gone from /api/tags
    expect((await w.get("/types")).body.map((x: any) => x.name)).toContain(label);
    expect((await w.get("/tags")).body.map((x: any) => x.name)).not.toContain(label);
    expect(got.fields[f].type).toBe("string");
    // Promoting an unused plain tag also succeeds
    const unused = runId("unused");
    expect((await operator().put(`/tags/${enc(unused)}`, { kind: "tag" })).status).toBe(200);
    expect((await w.put(`/types/${enc(unused)}`, { kind: "type" })).status).toBe(200);
  });

  test("it may not touch _default, nor bind another type's parent", async () => {
    const w = await writer();
    const child = runId("child");
    const parent = runId("parent");
    expect((await operator().put(`/types/${enc(child)}`, { parent_names: [parent] })).status).toBe(200);
    // `#name` is the same name: `#_default` is `_default`
    for (const name of ["_default", "#_default"]) {
      const r = await w.put(`/types/${enc(name)}`, { kind: "type", fields: { [field()]: { type: "string" } } });
      expect([name, r.status]).toEqual([name, 403]);
    }
    expect((await w.put(`/types/${enc(parent)}`, { fields: { [field()]: { type: "string", required: true, strict: true } } })).status).toBe(403);
    expect((await w.put(`/types/${enc(parent)}`, { fields: { [field()]: { type: "string" } } })).status).toBe(200);
  });

  test("a named key has one stamp on both doors: a type it made over MCP takes its new fields over REST", async () => {
    const s = services();
    const token = await pass({ level: "write" });
    const c = await mcp(`${s.vaultViaHub}/mcp`, token);
    const book = runId("book");
    await c.call("manage-types", { tag: book, fields: { [field()]: { type: "string" } } });
    await c.close();
    expect((await rest(s.vaultViaHub, token).put(`/types/${enc(book)}`, { fields: { [field()]: { type: "string" } } })).status).toBe(200);
    expect(Object.keys((await operator().get(`/types/${enc(book)}`)).body.fields ?? {})).toHaveLength(2);
  });

  test("a malformed fields shape is refused as malformed, and nothing in the call lands", async () => {
    const w = await writer();
    const book = runId("book");
    const r = await w.put(`/types/${enc(book)}`, { description: "x", fields: [] });
    expect(r.status).toBe(400);
    expect(String(r.body?.message ?? r.body?.error ?? "")).not.toMatch(/admin/);
    expect((await w.get(`/types/${enc(book)}`)).status).toBe(404);
  });

  test("PUT /api/tags/:name stays admin for a write pass (Prism pins it); read and a tag-scoped write can't use /api/types", async () => {
    const s = services();
    expect((await (await writer()).put(`/tags/${enc(runId("mine"))}`, { fields: { [field()]: { type: "string" } } })).status).toBe(403);
    const reader = rest(s.vaultViaHub, await pass({ level: "read" }));
    expect((await reader.put(`/types/${enc(runId("mine"))}`, { fields: { [field()]: { type: "string" } } })).status).toBe(403);
    const scoped = rest(s.vaultViaHub, await pass({ level: "write", tags: [runId("scope")] }));
    expect((await scoped.put(`/types/${enc(runId("mine"))}`, { fields: { [field()]: { type: "string" } } })).status).toBe(403);
  });

  test("a name in the reserved parachute namespace that is no built-in is refused as the caller's to fix, never a 500 (T-668, App #376)", async () => {
    // Red before T-668: the reserved-namespace refusal fell through PUT /api/types/:name's handler to a 500.
    for (const level of ["write", "admin"] as const) {
      const c = rest(services().vaultViaHub, await pass({ level }));
      for (const name of ["parachute/nope", "parachute-nope", "Parachute/Nope"]) {
        const r = await c.put(`/types/${enc(name)}`, { description: "x" });
        expect(r.status, `${level} ${name}: ${JSON.stringify(r.body)}`).toBeGreaterThanOrEqual(400);
        expect(r.status, `${level} ${name}: ${JSON.stringify(r.body)}`).toBeLessThan(500);
        if (level === "admin") {
          expect(r.status).toBe(422);
          expect(r.body?.error_type).toBe("reserved_namespace");
        }
      }
    }
  });
});
