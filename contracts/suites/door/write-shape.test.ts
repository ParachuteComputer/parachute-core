// Refusals a door owes a caller who sent the wrong thing (pre-beta round 3): every door answers them the same.
//
//   R3-P2-10..13  a record's `tags`/`types` are lists of names and its `fields` (`metadata` on /api/notes) an object:
//                 "a,b", "amount=3" or [1,2] is a 400 naming the field, never a 500 and never stored.
//   R3-P2-04      the per-vault token mint makes whole-vault tokens: a body naming `scoped_tags` is a 400
//                 (`scoped_tags_unsupported`), never a token wider than was asked for.
//   R3-P2-09      a vault can't be named `notes` (Cloud reserves it; a box vault keeps its name when it moves).
//   R4-P2-05/06   a type's `fields` (PUT /api/types/:name) is a map of field declarations: a string, a list, a number
//                 or an entry that isn't a declaration is a 400 naming `fields`, and nothing is stored.
//
// Written red against 9edfd5a on the box (the wrong shapes were stored, scoped_tags minted an unscoped token, and
// `notes` was a fine name), green with the change that adds them.
import { describe, expect, test } from "bun:test";
import { accountToken, door, enc, rest, runId, safeFetch } from "./_door.ts";

const owner = rest("write");

describe("a wrong-shaped record write is a 400 naming the field", () => {
  const cases: Array<[string, string, Record<string, unknown>, string]> = [
    ["records: types as a string", "/records", { body: "x", types: "a,b" }, "types"],
    ["records: tags as a string", "/records", { body: "x", tags: "a,b" }, "tags"],
    ["records: fields as a string", "/records", { body: "x", fields: "amount=3" }, "fields"],
    ["records: fields as an array", "/records", { body: "x", fields: [1, 2] }, "fields"],
    ["notes: tags as a string", "/notes", { content: "x", tags: "a,b" }, "tags"],
    ["notes: metadata as a string", "/notes", { content: "x", metadata: "amount=3" }, "metadata"],
    ["notes: metadata as an array", "/notes", { content: "x", metadata: [1, 2] }, "metadata"],
  ];
  for (const [what, route, body, field] of cases) {
    test(what, async () => {
      const path = `${runId("shape")}/${runId("r")}`;
      const r = await owner.post(route, { ...body, path });
      expect(r.status, r.text.slice(0, 200)).toBe(400);
      // the field the caller sent is named, in its own words or the twin's
      expect(JSON.stringify(r.body)).toContain(field);
      expect((await owner.get(`/notes/${enc(path)}`)).status, "nothing was stored").toBe(404);
    });
  }

  test("a PATCH with tags.remove naming a number, or metadata as a string, is a 400 and changes nothing", async () => {
    const made = await owner.post("/notes", { content: "kept", tags: [`keep-${runId("t")}`], metadata: { amount: 1 } });
    expect(made.status).toBe(201);
    for (const change of [{ tags: { remove: [42] } }, { metadata: "amount=3" }, { tags: { add: "a,b" } }]) {
      const r = await owner.patch(`/notes/${enc(made.body.id)}`, { content: "never", force: true, ...change });
      expect(r.status, r.text.slice(0, 200)).toBe(400);
    }
    const after = await owner.get(`/notes/${enc(made.body.id)}`);
    expect(after.body.content).toBe("kept");
    expect(after.body.metadata).toEqual({ amount: 1 });
  });

  // T-1439: a plain list was answered 200 and dropped, and the 400 for a malformed one recommended it.
  test("a PATCH with tags as a plain list is a 400 that says {add, remove}, and changes nothing; an upsert takes one", async () => {
    const [keep, more] = [runId("keep"), runId("more")];
    const path = `${runId("shape")}/tags`;
    const upsert = { body: "kept", tags: [keep], if_missing: "create", force: true };
    const made = await owner.patch(`/records/${enc(path)}`, upsert);
    expect(made.status, made.text.slice(0, 200)).toBe(200);
    expect(made.body.tags).toEqual([keep]);
    for (const [route, words] of [["/records", { body: "never" }], ["/notes", { content: "never" }]] as const) {
      for (const tags of [[more], []]) {
        const r = await owner.patch(`${route}/${enc(made.body.id)}`, { ...words, tags, force: true });
        expect(r.status, r.text.slice(0, 200)).toBe(400);
        expect(r.body).toMatchObject({ error_type: "invalid_request", field: "tags" });
        expect(r.body.hint).toContain("{add: [");
        expect(r.body.hint).not.toContain("a list of names");
      }
    }
    expect((await owner.get(`/records/${enc(made.body.id)}`)).body).toMatchObject({ body: "kept", tags: [keep] });
    // The upsert's one body is for both cases: what is there already keeps its tags and gets the ones it lacks.
    const again = await owner.patch(`/records/${enc(path)}`, { ...upsert, body: "again", tags: [more] });
    expect(again.status, again.text.slice(0, 200)).toBe(200);
    expect(again.body).toMatchObject({ id: made.body.id, body: "again", tags: [keep, more].sort() });
    const changed = await owner.patch(`/records/${enc(path)}`, { tags: { add: [], remove: [keep] }, force: true });
    expect(changed.body.tags).toEqual([more]);
  });
});

// R4-P2-05/06: a type's `fields` is a map from field name to its declaration. A string or a list was spread into the
// type as {"0":"n","1":"o",...} with a 200; a map whose entry isn't a declaration was stored as given.
describe("a type's fields that aren't a map of declarations are a 400 naming fields", () => {
  const admin = rest("admin");
  for (const [what, fields] of [["a string", "nope"], ["an array", [1, 2]], ["a number", 42], ["an entry that isn't a declaration", { a: "x" }]] as const) {
    test(`PUT /api/types/:name with fields as ${what}`, async () => {
      const name = runId("shape").toLowerCase().replace(/[^a-z0-9]/g, "");
      const r = await admin.put(`/types/${name}`, { description: "made up", fields });
      expect(r.status, r.text.slice(0, 200)).toBe(400);
      expect(r.body).toMatchObject({ error_type: "invalid_request", field: "fields" });
      const got = await admin.get(`/types/${name}`);
      expect(got.status === 404 || got.body?.fields == null, `nothing was stored: ${got.text.slice(0, 200)}`).toBe(true);
    });
  }
});

test("the per-vault token mint refuses scoped_tags with 400 scoped_tags_unsupported", async () => {
  const r = await safeFetch(`${door().issuer}/account/vaults/${enc(door().vault)}/token`, {
    method: "POST",
    headers: { authorization: `Bearer ${await accountToken()}`, "content-type": "application/json" },
    body: JSON.stringify({ scopes: [`vault:${door().vault}:read`], scoped_tags: ["work"] }),
  });
  const body: any = await r.json().catch(() => ({}));
  expect(r.status, JSON.stringify(body).slice(0, 200)).toBe(400);
  expect(body.error).toBe("scoped_tags_unsupported");
  expect(body.vault_token).toBeUndefined();
});

test("a vault can't be named `notes`", async () => {
  const r = await safeFetch(`${door().issuer}/account/vaults`, {
    method: "POST",
    headers: { authorization: `Bearer ${await accountToken()}`, "content-type": "application/json" },
    body: JSON.stringify({ name: "notes" }),
  });
  expect(r.status, (await r.text()).slice(0, 200)).toBe(400);
});
