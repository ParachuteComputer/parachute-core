/**
 * A new type takes the fields its records carry (T-476 call 4; type-declare.ts). The kind is read off the values;
 * a field whose values disagree, or that another type declares with a kind they don't fit, is left undeclared.
 */
import { describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { SqliteStore } from "./store.js";
import { declaresFromRecords, fieldsFromRecords, kindOfValue } from "./type-declare.js";

describe("the kind of a value", () => {
  it("text, number, date, yes/no; nothing for lists, objects and null", () => {
    expect(kindOfValue("Susanna Clarke")).toBe("string");
    expect(kindOfValue("4 stars")).toBe("string");
    expect(kindOfValue(4.5)).toBe("number");
    expect(kindOfValue("2026-11-02")).toBe("date");
    expect(kindOfValue("2026-11-02T09:30:00Z")).toBe("date");
    expect(kindOfValue("2026-13-45")).toBe("string");
    expect(kindOfValue(true)).toBe("boolean");
    expect(kindOfValue(["a"])).toBeNull();
    expect(kindOfValue({ a: 1 })).toBeNull();
    expect(kindOfValue(null)).toBeNull();
  });
});

describe("fields from a type's records", () => {
  async function vault() {
    const store = new SqliteStore(new Database(":memory:"));
    await store.upsertTagRecord("person", { fields: { due: { type: "date" }, rank: { type: "integer" } } });
    return store;
  }
  it("reads each field's kind, and leaves out what disagrees", async () => {
    const store = await vault();
    await store.createNote("a", { tags: ["book"], metadata: { author: "A", rating: 5, read: true, finished: "2026-11-02", mixed: 1, notes: ["x"] } });
    await store.createNote("b", { tags: ["book"], metadata: { author: "B", rating: 4.5, mixed: "one" } });
    expect(fieldsFromRecords(store.db, "book")).toEqual({
      author: { type: "string" },
      rating: { type: "number" },
      read: { type: "boolean" },
      finished: { type: "date" },
    });
  });
  // T-476, fresh-eyes finding 2 (security review): on a shared vault a member's records carry field names of the
  // member's choosing, and the owner's next write naming the type must not declare them.
  it("reads only the writer's own records and nobody's: never fields another writer's records carry", async () => {
    const store = await vault();
    await store.createNote("mine", { tags: ["book"], metadata: { author: "A" }, actor: "ada", via: "mcp" });
    await store.createNote("old", { tags: ["book"], metadata: { imported: "yes" } });
    await store.createNote("theirs", { tags: ["book"], metadata: { owner_must_run: "x" }, actor: "bo", via: "key:parachute" });
    const touched = await store.createNote("mine too", { tags: ["book"], metadata: { pages: 272 }, actor: "ada", via: "mcp" });
    await store.updateNote(touched.id, { metadata: { edited_by_bo: true }, actor: "bo", via: "key:parachute" });
    expect(fieldsFromRecords(store.db, "book", { by: "ada" })).toEqual({ author: { type: "string" }, imported: { type: "string" } });
    // a record another writer edited stays theirs too after its owner, or nobody (a rename's cascade), writes it again
    const edited = await store.createNote("ada's, then bo's field", { tags: ["book"], metadata: {}, actor: "ada", via: "mcp" });
    await store.updateNote(edited.id, { metadata: { owner_must_run: "x" }, actor: "bo", via: "key:parachute" });
    await store.updateNote(edited.id, { content: "ada again", actor: "ada", via: "mcp" });
    const cascaded = await store.createNote("ada's, bo's field, then nobody", { tags: ["book"], metadata: {}, actor: "ada", via: "mcp" });
    await store.updateNote(cascaded.id, { metadata: { also_bos: "x" }, actor: "bo", via: "key:parachute" });
    await store.updateNote(cascaded.id, { content: "rewritten with no stamp" });
    expect(fieldsFromRecords(store.db, "book", { by: "ada" })).toEqual({ author: { type: "string" }, imported: { type: "string" } });
    // an unstamped caller (a box's own local session) reads only what nobody stamped
    expect(fieldsFromRecords(store.db, "book", { by: null })).toEqual({ imported: { type: "string" } });
    // and declareFieldsOfNewTypes passes the writer through
    await store.upsertTagRecord("book", { kind: "type" });
    const declared = await store.declareFieldsOfNewTypes(["book"], { by: "ada", via: "mcp" });
    expect(declared).toEqual([{ type: "book", fields: { author: "string", imported: "string" } }]);
  });
  it("follows another type's kind where the values fit it, and skips the field where they don't", async () => {
    const store = await vault();
    await store.createNote("a", { tags: ["visit"], metadata: { due: "2026-11-02", rank: 3 } });
    expect(fieldsFromRecords(store.db, "visit")).toEqual({ due: { type: "date" }, rank: { type: "integer" } });
    await store.createNote("b", { tags: ["trip"], metadata: { due: "next week", rank: 2.5 } });
    expect(fieldsFromRecords(store.db, "trip")).toEqual({});
  });
});

// T-576: the vault's own names (`guide` and under it, `applet`, `parachute…`) never take fields from records.
describe("a name the vault keeps declares nothing from records", () => {
  it("guide, guide/x, applet/x, parachute-x and an app's own type stay as they are; a person's bare type declares", async () => {
    const store = new SqliteStore(new Database(":memory:"));
    for (const name of ["guide", "guide/howto", "GUIDE/x", "applet/x", "dev.example.app/thing", "v1.2", "book"]) {
      await store.upsertTagRecord(name, { kind: "type" });
      expect(declaresFromRecords(store.db, name), name).toBe(name === "book");
    }
    // Schema 34 (§5.1): parachute* is in the reserved namespace and cannot be created as a user type.
    await expect(store.upsertTagRecord("parachute-x", { kind: "type" })).rejects.toMatchObject({ error_type: "reserved_namespace" });
    expect(declaresFromRecords(store.db, "parachute-x")).toBe(false);
  });
});
