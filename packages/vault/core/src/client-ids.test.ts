/**
 * T-679: the rules for a create's caller-chosen `id` and `created_at` (the REST doors call these), and the store's
 * own check that turns an id a record already has into `IdConflictError` rather than SQLite's UNIQUE error.
 */
import { describe, it, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { initSchema } from "./schema.js";
import { createNote, createNotes, getNote, IdConflictError, CreateFieldError, validateClientId, validateCreatedAt } from "./notes.js";
import { generateUlid } from "./ulid.js";

function db(): Database {
  const d = new Database(":memory:");
  initSchema(d);
  return d;
}

describe("validateClientId", () => {
  it("takes what generateUlid makes, and nothing at all", () => {
    for (let i = 0; i < 50; i++) expect(validateClientId(generateUlid())).toBeString();
    expect(validateClientId("7ZZZZZZZZZZZZZZZZZZZZZZZZZ")).toBe("7ZZZZZZZZZZZZZZZZZZZZZZZZZ");
    expect(validateClientId(undefined)).toBeUndefined();
  });
  it("refuses anything else as invalid_id", () => {
    for (const id of ["", "8ZZZZZZZZZZZZZZZZZZZZZZZZZ", "01jf3q8z9x4k7m2n5p6r8t0v1w", "01JF3Q8Z9X4K7M2N5P6R8T0V1O", "01JF3Q8Z9X4K7M2N5P6R8T0V1", "01JF3Q8Z9X4K7M2N5P6R8T0V1W\n", "../01JF3Q8Z9X4K7M2N5P6R8T0V", "note-1", 7, [], {}]) {
      let err: unknown;
      try { validateClientId(id); } catch (e) { err = e; }
      expect(err, JSON.stringify(id)).toBeInstanceOf(CreateFieldError);
      expect((err as CreateFieldError).error_type).toBe("invalid_id");
    }
  });
});

describe("validateCreatedAt", () => {
  it("takes ISO-8601 dates and date-times, and gives them back as the vault stamps its own (UTC, ms)", () => {
    for (const [v, iso] of [
      ["2026-12-10", "2026-12-10T00:00:00.000Z"],
      ["2026-12-10T09:30:00.000Z", "2026-12-10T09:30:00.000Z"],
      ["2026-12-10T09:30Z", "2026-12-10T09:30:00.000Z"],
      ["2026-12-10 09:30:00", "2026-12-10T09:30:00.000Z"],
      ["2024-02-29T23:59:59-07:00", "2024-03-01T06:59:59.000Z"],
      ["2026-12-10T09:30:00.123456789+0530", "2026-12-10T04:00:00.123Z"],
      ["2026-12-10T09:30:00.5z", "2026-12-10T09:30:00.500Z"],
      ["0050-01-01", "0050-01-01T00:00:00.000Z"],
    ]) {
      expect(validateCreatedAt(v)).toBe(iso);
    }
    expect(validateCreatedAt(undefined)).toBeUndefined();
    expect(validateCreatedAt(null)).toBeUndefined();
    expect(validateClientId(null)).toBeUndefined();
  });
  it("refuses an unreal date or time, or no ISO shape, as invalid_created_at", () => {
    for (const v of ["", "now", "2025-02-29", "2026-04-31T00:00:00Z", "2026-12-10T24:00:00Z", "2026-12-10T09:60:00Z", "2026-12-10T09:30:00+24:00", "2026-12-10T09:30:00+05:60", "12/10/2026", "2026-12-10T09:30:00Z x", "2026-12-10T09:30.5Z", "0000-01-01T00:00:00+01:00", 0]) {
      let err: unknown;
      try { validateCreatedAt(v); } catch (e) { err = e; }
      expect(err, JSON.stringify(v)).toBeInstanceOf(CreateFieldError);
      expect((err as CreateFieldError).error_type).toBe("invalid_created_at");
    }
  });
});

describe("createNote with an id a record already has", () => {
  it("throws IdConflictError naming only the id, and leaves the record as it was", () => {
    const d = db();
    const id = generateUlid();
    const first = createNote(d, "first", { id, path: "Zq-path", tags: ["t"] });
    let err: unknown;
    try { createNote(d, "second", { id, path: "Zq-path" }); } catch (e) { err = e; }
    // The id is checked before the insert, so a resend that also repeats the path is an id conflict, not a path one.
    expect(err).toBeInstanceOf(IdConflictError);
    expect((err as IdConflictError).id).toBe(id);
    expect((err as Error).message).not.toContain("Zq-path");
    expect(getNote(d, id)).toEqual(first);
  });
  it("rolls a bulk create back whole", () => {
    const d = db();
    const id = generateUlid();
    expect(() => createNotes(d, [{ content: "one", path: "One" }, { content: "a", id }, { content: "b", id }])).toThrow(IdConflictError);
    expect((d.prepare("SELECT COUNT(*) AS n FROM notes").get() as { n: number }).n).toBe(0);
  });
});
