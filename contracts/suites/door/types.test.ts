// Surface B: types (tags with fields). An app declares a type; the vault holds every note to it, at every door.
// Schema 34 (T-643): a type lives at /api/types; /api/tags holds plain labels and refuses `fields` (refusal below).
import { describe, expect, test } from "bun:test";
import { enc, fp, paths, refusal, rest, runId, shape } from "./_door.ts";

const api = rest("admin");
const writer = rest("write");

describe("types", () => {
  test("an app declares a type with fields, and reads the declaration back", async () => {
    const tag = runId("task");
    const put = await api.put(`/types/${enc(tag)}`, {
      description: "A thing to do",
      // `door_rank` is indexed and declared nowhere else: the vault-wide list of indexed fields that a type's
      // effective schema carries then always has an item, whatever other contracts have run before this one.
      fields: { status: { type: "string", enum: ["open", "done"], strict: true }, due: { type: "date" }, estimate: { type: "number" }, door_rank: { type: "integer", indexed: true } },
    });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    fp("types/declare.shape", shape(put.body));
    const got = await api.get(`/types/${enc(tag)}`);
    expect(got.status).toBe(200);
    expect(got.body.description).toBe("A thing to do");
    expect(Object.keys(got.body.fields ?? {}).sort()).toEqual(["door_rank", "due", "estimate", "status"]);
    fp("types/get.shape", shape(got.body));
    const listed = await api.get(`/types?include_schema=true`);
    const mine = listed.body.find((t: any) => t.name === tag);
    expect(mine).toBeTruthy();
    fp("types/list.item.shape", shape(mine));
    const eff = await api.get(`/types/${enc(tag)}/effective`);
    fp("types/effective", { status: eff.status, shape: eff.status === 200 ? shape(eff.body) : null });
  });

  test("declaring a type needs an admin credential", async () => {
    const r = await writer.put(`/tags/${enc(runId("task"))}`, { fields: { a: { type: "string" } } });
    expect(r.status).toBe(403);
    fp("types/refusal.declare-without-admin", refusal(r));
  });

  test("a type's fields go to /api/types: /api/tags refuses them with the fix and writes nothing, and won't read a type", async () => {
    const tag = runId("task");
    const r = await api.put(`/tags/${enc(tag)}`, { fields: { a: { type: "string" } } });
    expect(r.status).toBe(422);
    expect(r.body.error_type).toBe("use_types_endpoint");
    expect(r.body.hint).toBe(`use PUT /api/types/${tag}`);
    fp("types/refusal.fields-on-tags", { ...refusal(r), hint: "use PUT /api/types/<name>" }); // the hint names the run's type
    expect((await api.get(`/types/${enc(tag)}`)).status).toBe(404);
    expect((await api.put(`/types/${enc(tag)}`, { fields: { a: { type: "string" } } })).status).toBe(200);
    const asTag = await api.get(`/tags/${enc(tag)}`);
    expect(asTag.status).toBe(422);
    expect(asTag.body.error_type).toBe("use_types_endpoint");
    expect(asTag.body.hint).toBe(`use GET /api/types/${tag}`);
    expect((await api.get("/tags")).body.map((t: any) => t.name)).not.toContain(tag);
    expect((await api.get("/types")).body.map((t: any) => t.name)).toContain(tag);
  });

  test("a strict field refuses a wrong value; the note is not written", async () => {
    const tag = runId("task");
    await api.put(`/types/${enc(tag)}`, { fields: { status: { type: "string", enum: ["open", "done"], strict: true } } });
    const path = `${runId("types")}/bad`;
    const bad = await writer.post("/notes", { content: "x", path, tags: [tag], metadata: { status: "maybe" } });
    expect(bad.status).toBe(422);
    expect(JSON.stringify(bad.body)).toContain("status");
    fp("types/refusal.strict", refusal(bad));
    expect((await writer.get(`/notes/${enc(path)}`)).status).toBe(404);
    expect((await writer.post("/notes", { content: "x", path, tags: [tag], metadata: { status: "done" } })).status).toBe(201);
  });

  test("a strict field also guards updates, including adding the type later", async () => {
    const tag = runId("task");
    await api.put(`/types/${enc(tag)}`, { fields: { status: { type: "string", enum: ["open", "done"], strict: true } } });
    const made = await writer.post("/notes", { content: "x", path: `${runId("types")}/later`, metadata: { status: "maybe" } });
    expect(made.status).toBe(201);
    const tagIt = await writer.patch(`/notes/${made.body.id}`, { tags: { add: [tag] }, if_updated_at: made.body.updatedAt });
    expect(tagIt.status).toBe(422);
  });

  test("a loose field accepts a wrong value but says so", async () => {
    const tag = runId("task");
    await api.put(`/types/${enc(tag)}`, { fields: { estimate: { type: "number" } } });
    const made = await writer.post("/notes", { content: "x", path: `${runId("types")}/loose`, tags: [tag], metadata: { estimate: "a lot" } });
    expect(made.status).toBe(201);
    expect(JSON.stringify(made.body.validation_status ?? made.body.warnings ?? {})).toContain("estimate");
    fp("types/loose.warning.shape", shape(made.body.warnings ?? made.body.validation_status ?? null));
  });

  test("a field a note never set stays absent, an enum isn't filled with its first value, and the note can still be edited", async () => {
    // HTTP_API.md and the tag contract (vault#553): only a declared `default` backfills; without one the field is
    // absent, so `exists:false` means "never set". An indexed date filled with "" made every later edit fail 422.
    const tag = runId("task");
    const [kind, owner, note, count, done, due] = ["kind", "owner", "note", "count", "done", "due"].map((f) => `${f}_${runId("f")}`);
    const put = await api.put(`/types/${enc(tag)}`, {
      fields: {
        [kind]: { type: "string", enum: ["letter", "session"], default: "session" },
        [owner]: { type: "string", enum: ["ag", "lena"] },
        [note]: { type: "string" },
        [count]: { type: "integer" },
        [done]: { type: "boolean" },
        [due]: { type: "date", indexed: true },
      },
    });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    const unset = [owner, note, count, done, due];
    const r = runId("types");
    const made = await writer.post("/notes", { content: "x", path: `${r}/unset`, tags: [tag] });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const edit = await writer.patch(`/notes/${made.body.id}`, { content: "edited", if_updated_at: made.body.updatedAt });
    expect(edit.status, JSON.stringify(edit.body)).toBe(200);
    const after = await writer.get(`/notes/${made.body.id}`);
    expect(after.body.content).toBe("edited");
    expect(after.body.metadata?.[kind]).toBe("session");
    for (const f of unset) expect(Object.keys(after.body.metadata ?? {}), f).not.toContain(f);
    // The same when the type is added to a note that already exists.
    const plain = await writer.post("/notes", { content: "y", path: `${r}/later` });
    const tagIt = await writer.patch(`/notes/${plain.body.id}`, { tags: { add: [tag] }, if_updated_at: plain.body.updatedAt });
    expect(tagIt.status, JSON.stringify(tagIt.body)).toBe(200);
    const tagged = await writer.get(`/notes/${plain.body.id}`);
    expect(tagged.body.metadata?.[kind]).toBe("session");
    for (const f of unset) expect(Object.keys(tagged.body.metadata ?? {}), f).not.toContain(f);
    expect(paths((await writer.get(`/notes?tag=${tag}&meta[${due}][exists]=false`)).body)).toEqual([`${r}/later`, `${r}/unset`]);
  });

  test("notes can be listed by tag, and by all or any of several tags", async () => {
    const r = runId("types");
    const [a, b] = [`${r}-a`, `${r}-b`];
    await writer.post("/notes", { content: "1", path: `${r}/1`, tags: [a] });
    await writer.post("/notes", { content: "2", path: `${r}/2`, tags: [a, b] });
    await writer.post("/notes", { content: "3", path: `${r}/3`, tags: [b] });
    await writer.post("/notes", { content: "4", path: `${r}/4` });
    expect(paths((await writer.get(`/notes?tag=${a}`)).body)).toEqual([`${r}/1`, `${r}/2`]);
    expect(paths((await writer.get(`/notes?tag=${a},${b}&tag_match=all`)).body)).toEqual([`${r}/2`]);
    expect(paths((await writer.get(`/notes?tag=${a},${b}&tag_match=any`)).body)).toEqual([`${r}/1`, `${r}/2`, `${r}/3`]);
  });

  test("notes can be found by a typed field, with the same operators", async () => {
    const tag = runId("task");
    const field = `stage_${runId("f")}`;
    const num = `points_${runId("f")}`;
    const put = await api.put(`/types/${enc(tag)}`, { fields: { [field]: { type: "string", indexed: true }, [num]: { type: "integer", indexed: true } } });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    const r = runId("types");
    await writer.post("/notes", { content: "o", path: `${r}/open`, tags: [tag], metadata: { [field]: "open", [num]: 3 } });
    await writer.post("/notes", { content: "d", path: `${r}/done`, tags: [tag], metadata: { [field]: "done", [num]: 8 } });
    expect(paths((await writer.get(`/notes?tag=${tag}&meta[${field}][eq]=open`)).body)).toEqual([`${r}/open`]);
    expect(paths((await writer.get(`/notes?tag=${tag}&meta[${field}]=done`)).body)).toEqual([`${r}/done`]);
    expect(paths((await writer.get(`/notes?tag=${tag}&meta[${num}][gte]=5`)).body)).toEqual([`${r}/done`]);
    expect(paths((await writer.get(`/notes?tag=${tag}&meta[${field}][in]=open,done`)).body)).toEqual([`${r}/done`, `${r}/open`]);
    const badOp = await writer.get(`/notes?tag=${tag}&meta[${field}][nope]=x`);
    fp("types/refusal.unknown-operator", refusal(badOp));
    const badType = await api.put(`/types/${enc(runId("task"))}`, { fields: { [`n_${runId("f")}`]: { type: "number", indexed: true } } });
    expect(badType.status).toBe(400);
    fp("types/refusal.unindexable-type", refusal(badType));
  });

  test("two types that disagree about a shared field's type are refused, not silently merged", async () => {
    const field = `when_${runId("f")}`;
    expect((await api.put(`/types/${enc(runId("a"))}`, { fields: { [field]: { type: "date", indexed: true } } })).status).toBe(200);
    const second = await api.put(`/types/${enc(runId("b"))}`, { fields: { [field]: { type: "integer", indexed: true } } });
    expect(second.status).toBeGreaterThanOrEqual(400);
    expect(second.status).toBeLessThan(500);
    fp("types/refusal.field-type-clash", refusal(second));
  });

  test("a type can be renamed and deleted, and its notes follow", async () => {
    const [from, to] = [runId("old"), runId("new")];
    expect((await api.put(`/types/${enc(from)}`, { fields: { a: { type: "string" } } })).status).toBe(200);
    const r = runId("types");
    await writer.post("/notes", { content: "x", path: `${r}/x`, tags: [from] });
    const ren = await api.post(`/types/${enc(from)}/rename`, { new_name: to });
    expect(ren.status, JSON.stringify(ren.body)).toBe(200);
    fp("types/rename.shape", shape(ren.body));
    expect((await writer.get(`/notes/${enc(`${r}/x`)}`)).body.tags).toEqual([to]);
    const del = await api.del(`/types/${enc(to)}`);
    expect(del.status).toBe(200);
    fp("types/delete.shape", shape(del.body));
    expect((await writer.get(`/notes/${enc(`${r}/x`)}`)).body.tags).toEqual([]);
  });
});
