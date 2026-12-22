/**
 * R3-P2-10..13: a write's `tags`, `types` and `metadata` (`fields` on /api/records) have a shape, checked at the
 * shared REST engine (Box and Cloud alike). A wrong shape is the caller's mistake: 400 naming the field, never a
 * 500, and never stored (a string or an array kept as a record's fields).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { SqliteStore } from "../store.js";
import { handleNotes, NO_TAG_SCOPE, NO_WRITE_CTX, type RestContext } from "./index.js";

let db: Database;
let store: SqliteStore;
let ctx: RestContext;

beforeEach(() => {
  db = new Database(":memory:");
  store = new SqliteStore(db);
  ctx = {
    store,
    host: { vaultName: "v", privateTags: () => ({ state: "none" }), publishedTag: () => "publish" },
    tagScope: NO_TAG_SCOPE,
    writeCtx: NO_WRITE_CTX,
  };
});
afterEach(() => db.close());

const send = (method: string, sub: string, body: unknown) =>
  handleNotes(new Request(`http://localhost/api/notes${sub}`, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), sub, ctx);

async function refused(res: Response, field: string): Promise<void> {
  const text = await res.text();
  expect(res.status, text).toBe(400);
  const body = JSON.parse(text);
  expect(body.error_type).toBe("invalid_request");
  expect(body.field).toBe(field);
  expect(typeof body.hint).toBe("string");
}

describe("create refuses a wrong shape with 400", () => {
  const bad: Array<[string, Record<string, unknown>, string]> = [
    ["tags as a string", { tags: "a,b" }, "tags"],
    ["tags with a number", { tags: ["a", 3] }, "tags"],
    ["types as a string", { types: "a,b" }, "types"],
    ["types with an object", { types: [{ name: "a" }] }, "types"],
    ["metadata as a string", { metadata: "amount=3" }, "metadata"],
    ["metadata as an array", { metadata: [1, 2] }, "metadata"],
    ["metadata as a number", { metadata: 3 }, "metadata"],
  ];
  for (const [what, extra, field] of bad) {
    test(what, async () => {
      await refused(await send("POST", "", { content: "x", ...extra }), field);
      expect(await store.queryNotes({})).toHaveLength(0);
    });
    test(`${what}, in a batch item`, async () => {
      await refused(await send("POST", "", { notes: [{ content: "ok" }, { content: "x", ...extra }] }), `notes[1].${field}`);
      expect(await store.queryNotes({})).toHaveLength(0);
    });
  }

  test("the right shapes still write", async () => {
    const res = await send("POST", "", { content: "x", tags: ["a"], types: ["memo"], metadata: { amount: 3 } });
    expect(res.status).toBe(201);
  });
});

describe("update refuses a wrong shape with 400 and leaves the record", () => {
  const bad: Array<[string, Record<string, unknown>, string]> = [
    ["tags as a string", { tags: "a,b" }, "tags"],
    ["tags as a plain list", { tags: ["a"] }, "tags"],
    ["tags as an empty list", { tags: [] }, "tags"],
    ["tags as a plain list beside types", { tags: ["a"], types: { add: ["memo"] } }, "tags"],
    ["tags.add as a string", { tags: { add: "a,b" } }, "tags.add"],
    ["tags.remove with a number", { tags: { remove: [42] } }, "tags.remove"],
    ["types as a string", { types: "a,b" }, "types"],
    ["types.remove as a string", { types: { remove: "a" } }, "types.remove"],
    ["metadata as a string", { metadata: "amount=3" }, "metadata"],
    ["metadata as an array", { metadata: [1, 2] }, "metadata"],
  ];
  for (const [what, extra, field] of bad) {
    test(what, async () => {
      const note = await store.createNote("kept", { tags: ["keep"], metadata: { amount: 1 }, skillAuthority: "caller-may" });
      await refused(await send("PATCH", `/${note.id}`, { content: "never", force: true, ...extra }), field);
      const after = (await store.getNote(note.id))!;
      expect(after.content).toBe("kept");
      expect(after.metadata).toEqual({ amount: 1 });
      expect(after.tags).toEqual(["keep"]);
    });
  }

  // The hint used to recommend the plain list that a PATCH then ignored.
  test("the hint for wrong tags is a change that works when it is sent", async () => {
    const note = await store.createNote("kept", { tags: ["keep"], skillAuthority: "caller-may" });
    const { hint } = (await (await send("PATCH", `/${note.id}`, { tags: ["work"], force: true })).json()) as { hint: string };
    expect(hint).toBe('send `tags` as {add: ["work"], remove: ["draft"]}');
    expect((await send("PATCH", `/${note.id}`, { tags: { add: ["work"], remove: ["draft"] }, force: true })).status).toBe(200);
    expect((await store.getNote(note.id))!.tags!.sort()).toEqual(["keep", "work"]);
  });

  // `if_missing: "create"` sends one body for both cases, so its list is the tags to make the note with.
  test("an upsert takes a plain list: the note is made with it, and one that is there gets the ones it lacks", async () => {
    const body = { content: "one", tags: ["#a", "b"], if_missing: "create", force: true };
    const made = (await (await send("PATCH", "/up", body)).json()) as any;
    expect([made.created, made.tags.sort()]).toEqual([true, ["a", "b"]]);
    await store.untagNote(made.id, ["b"], { skillAuthority: "caller-may" });
    await store.tagNote(made.id, ["mine"], { skillAuthority: "caller-may" });
    const again = (await (await send("PATCH", "/up", { ...body, content: "two" })).json()) as any;
    expect([again.created, again.content, again.tags.sort()]).toEqual([false, "two", ["a", "b", "mine"]]);
  });

  test("an upsert's plain list is held to the caller's tags, and doesn't tell it whether the note has a hidden one", async () => {
    await store.createNote("kept", { path: "up", tags: ["mine", "hidden"], skillAuthority: "caller-may" });
    ctx.tagScope = { allowed: new Set(["mine"]), raw: ["mine"] };
    const upsert = (tags: string[], content: string) => send("PATCH", "/up", { content, tags, if_missing: "create", force: true });
    const [has, hasNot] = [await upsert(["mine", "hidden"], "never"), await upsert(["mine", "other"], "never")];
    expect([has.status, hasNot.status]).toEqual([403, 403]);
    expect(await has.text()).toBe(await hasNot.text());
    const after = (await store.getNoteByPath("up"))!;
    expect([after.content, after.tags!.sort()]).toEqual(["kept", ["hidden", "mine"]]);
    expect((await upsert(["mine"], "new")).status).toBe(200);
  });

  test("the right shapes still write", async () => {
    const note = await store.createNote("kept", { tags: ["keep"], skillAuthority: "caller-may" });
    const res = await send("PATCH", `/${note.id}`, { content: "new", tags: { add: ["b"], remove: ["keep"] }, metadata: { amount: 2 }, force: true });
    expect(res.status).toBe(200);
    // A plain list of types adds them.
    const typed = (await (await send("PATCH", `/${note.id}`, { types: ["memo"], force: true })).json()) as any;
    expect(typed.types).toEqual(["memo"]);
  });
});
