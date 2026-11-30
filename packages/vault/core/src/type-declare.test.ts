/**
 * A new type takes the fields its records carry (T-476 call 4; type-declare.ts). The kind is read off the values;
 * a field whose values disagree, or that another type declares with a kind they don't fit, is left undeclared.
 */
import { describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { SqliteStore } from "./store.js";
import { fieldsFromRecords, kindOfValue } from "./type-declare.js";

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
  it("follows another type's kind where the values fit it, and skips the field where they don't", async () => {
    const store = await vault();
    await store.createNote("a", { tags: ["visit"], metadata: { due: "2026-11-02", rank: 3 } });
    expect(fieldsFromRecords(store.db, "visit")).toEqual({ due: { type: "date" }, rank: { type: "integer" } });
    await store.createNote("b", { tags: ["trip"], metadata: { due: "next week", rank: 2.5 } });
    expect(fieldsFromRecords(store.db, "trip")).toEqual({});
  });
});
