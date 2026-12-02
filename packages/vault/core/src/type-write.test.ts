/**
 * What write access may do with types (T-476, 11-30; type-write.ts): widen, never narrow. A permission rule, so it is
 * pinned here case by case; the doors' contracts (contracts/suites/mcp/write-types.test.ts, compat/types-write-rest)
 * pin it end to end.
 */
import { describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { SqliteStore } from "./store.js";
import { writeTypeProblem, writeMaySetVaultDescription, stampTypeCreator, typeCreator } from "./type-write.js";
import { DEFAULT_VAULT_DESCRIPTION, IMPORTED_VAULT_DESCRIPTION } from "./seed-packs.js";

const me = { by: "u1", via: "mcp" };

function vault() {
  const db = new Database(":memory:");
  new SqliteStore(db);
  // `book`: someone else's type, with a status list and a description.
  db.prepare("INSERT INTO tags (name, description, fields, kind, created_by, created_via) VALUES ('book', 'A book', ?, 'type', 'u2', 'api')")
    .run(JSON.stringify({ status: { type: "string", enum: ["to-read", "reading", "read"] }, rating: { type: "string" } }));
  // `topic`: a plain tag one record carries; `idle`: a plain tag none does; `capture`: the app's own.
  for (const t of ["topic", "idle", "capture"]) db.prepare("INSERT INTO tags (name, kind) VALUES (?, 'tag')").run(t);
  db.prepare("INSERT INTO notes (id, content, created_at) VALUES ('n1', 'x', '2026-11-30')").run();
  db.prepare("INSERT INTO note_tags (note_id, tag_name) VALUES ('n1', 'topic')").run();
  db.prepare("INSERT INTO note_tags (note_id, tag_name) VALUES ('n1', 'capture')").run();
  return db;
}
const may = (change: Record<string, unknown>, name = "book") => writeTypeProblem(vault(), name, change, me, false);

describe("write may widen a type it didn't make", () => {
  it("add a field", () => expect(may({ fields: { pages: { type: "number" } } })).toBeNull());
  it("add values to a list, keeping every value", () =>
    expect(may({ fields: { status: { type: "string", enum: ["to-read", "reading", "read", "abandoned"] } } })).toBeNull());
  it("give a description only when there is none", () => {
    expect(may({ description: "A book" })).toBeNull();
    expect(may({ description: "Something else" })?.needsAdmin).toBe(true);
  });
  it("make a plain tag in use a type, with no fields", () => {
    expect(may({ kind: "type" }, "topic")).toBeNull();
    expect(may({ kind: "type", fields: {} }, "topic")).toBeNull();
  });
});

describe("narrowing stays admin", () => {
  it("drop a value from a list", () =>
    expect(may({ fields: { status: { type: "string", enum: ["to-read", "read", "abandoned"] } } })?.message).toMatch(/Removing a value/));
  it("change a field's kind, and the refusal says how to correct it", () => {
    const r = may({ fields: { rating: { type: "number" } } });
    expect(r?.needsAdmin).toBe(true);
    expect(r?.message).toMatch(/kind of the field "rating"/);
    expect(r?.message).toMatch(/connection with admin converts the values/);
  });
  it("change anything else about a field (a partial definition included)", () => {
    expect(may({ fields: { status: { enum: ["to-read", "reading", "read", "x"] } } })?.needsAdmin).toBe(true);
    expect(may({ fields: { rating: { type: "string", description: "stars" } } })?.needsAdmin).toBe(true);
  });
  it("add a field that binds records already there", () => {
    for (const extra of [{ required: true }, { strict: true }, { indexed: true }]) {
      expect(may({ fields: { pages: { type: "number", ...extra } } })?.needsAdmin).toBe(true);
    }
  });
  it("a plain tag: with fields, unused, or the app's own", () => {
    expect(may({ kind: "type", fields: { a: { type: "string" } } }, "topic")?.message).toMatch(/second call/);
    expect(may({ kind: "type" }, "idle")?.needsAdmin).toBe(true);
    expect(may({ kind: "type" }, "capture")?.needsAdmin).toBe(true);
    expect(may({ fields: { a: { type: "string" } } }, "topic")?.needsAdmin).toBe(true);
  });
  it("a tag-scoped writer gets none of it", () =>
    expect(writeTypeProblem(vault(), "book", { fields: { pages: { type: "number" } } }, me, true)?.needsAdmin).toBe(true));
});

describe("review round 1: nothing write adds may bind or expose the person's records", () => {
  it("promote a tag, then define it: the person's records carry it, so no strict, required, default or new index", () => {
    const db = vault();
    expect(writeTypeProblem(db, "topic", { kind: "type" }, me, false)).toBeNull();
    db.prepare("UPDATE tags SET kind = 'type' WHERE name = 'topic'").run(); // as the promotion leaves it
    for (const extra of [{ strict: true, enum: ["x"] }, { required: true }, { default: "x" }, { indexed: true }]) {
      expect(writeTypeProblem(db, "topic", { fields: { mood: { type: "string", ...extra } } }, me, false)?.needsAdmin).toBe(true);
    }
    expect(writeTypeProblem(db, "topic", { fields: { mood: { type: "string" } } }, me, false)).toBeNull();
  });
  it("a default on a type it didn't make, and the field published or a _ name anywhere, need admin", () => {
    expect(may({ fields: { pages: { type: "number", default: 1 } } })?.needsAdmin).toBe(true);
    expect(may({ fields: { published: { type: "boolean" } } })?.needsAdmin).toBe(true);
    expect(may({ fields: { published: { type: "boolean", default: true } } }, "brandnew")?.needsAdmin).toBe(true);
    expect(may({ fields: { _hidden: { type: "string" } } }, "brandnew")?.needsAdmin).toBe(true);
  });
  it("a brand-new type with no records may still be defined with binding fields", () =>
    expect(may({ fields: { status: { type: "string", enum: ["a"], strict: true, default: "a", indexed: true } } }, "brandnew")).toBeNull());
  it("a field another type already indexes may be added indexed (no new index room)", () => {
    const db = vault();
    db.prepare("INSERT INTO tags (name, fields, kind) VALUES ('task', ?, 'type')").run(JSON.stringify({ due: { type: "date", indexed: true } }));
    expect(writeTypeProblem(db, "book", { fields: { due: { type: "date", indexed: true } } }, me, false)).toBeNull();
    expect(writeTypeProblem(db, "book", { fields: { other: { type: "date", indexed: true } } }, me, false)?.needsAdmin).toBe(true);
  });
  it("its own type: it may give a text field a first list; on another's type it may not", () => {
    const db = vault();
    db.prepare("INSERT INTO tags (name, fields, kind, created_by, created_via) VALUES ('film', ?, 'type', 'u1', 'mcp')").run(JSON.stringify({ status: { type: "string" } }));
    expect(writeTypeProblem(db, "film", { fields: { status: { type: "string", enum: ["want", "seen"] } } }, me, false)).toBeNull();
    expect(may({ fields: { rating: { type: "string", enum: ["1", "2"] } } })?.needsAdmin).toBe(true);
  });
  it("a field named like an Object property is a new field, and a #-name is the same name", () => {
    expect(may({ fields: { constructor: { type: "string" } } })).toBeNull();
    expect(may({ fields: { a: { type: "string" } } }, "#_default")?.needsAdmin).toBe(true);
  });
});

describe("review round 2: a write key never becomes the maker of a type the person's records carry", () => {
  it("stamps only when every record carrying it is the writer's", () => {
    const db = vault();
    db.prepare("INSERT INTO tags (name, kind) VALUES ('diary', 'type')").run();
    db.prepare("INSERT INTO note_tags (note_id, tag_name) VALUES ('n1', 'diary')").run(); // n1: the person's
    stampTypeCreator(db, "diary", me, true);
    expect(typeCreator(db, "diary")).toBeNull();
    db.prepare("INSERT INTO tags (name, kind) VALUES ('fresh', 'type')").run();
    stampTypeCreator(db, "fresh", me, true);
    expect(typeCreator(db, "fresh")).toEqual(me);
  });
});

describe("the vault's description", () => {
  it("write may set one while there is none", () => {
    expect(writeMaySetVaultDescription(null, "A reading list and projects")).toBe(true);
    expect(writeMaySetVaultDescription("  ", "x")).toBe(true);
  });
  it("the starter text a new or imported vault is given counts as none", () => {
    expect(writeMaySetVaultDescription(DEFAULT_VAULT_DESCRIPTION, "A reading list")).toBe(true);
    expect(writeMaySetVaultDescription(IMPORTED_VAULT_DESCRIPTION, "A reading list")).toBe(true);
    // Earlier wordings (before T-476 docs-pointer and before write-may-replace), which existing vaults may still carry
    expect(
      writeMaySetVaultDescription(
        'This is a brand-new personal vault — just its starter guides so far; the person it belongs to is probably new to Parachute. Before helping them set it up, read the "Getting Started" note — it\'s your onboarding brief. Short version: start with a conversation, not a filing system; learn how they want to use this and where their notes live today; do one small real thing first. When the vault has real structure, replace this description (vault-info { description: "..." }; write access may replace this starter text, admin any later one) with a current picture of what lives here and how to work it — so every future session, yours or another AI\'s, starts oriented.',
        "x",
      ),
    ).toBe(true);
    expect(
      writeMaySetVaultDescription(
        'This is a brand-new personal vault — just its starter guides so far; the person it belongs to is probably new to Parachute. Before helping them set it up, read the "Getting Started" note — it\'s your onboarding brief. Short version: start with a conversation, not a filing system; learn how they want to use this and where their notes live today; do one small real thing first. When the vault has real structure, replace this description (vault-info { description: "..." } — an admin-scope action) with a current picture of what lives here and how to work it — so every future session, yours or another AI\'s, starts oriented.',
        "x",
      ),
    ).toBe(true);
  });
  it("a description that only starts like the starter text is the person's (review round 1)", () => {
    expect(writeMaySetVaultDescription("This is a brand-new personal vault for my family. Never share the Health folder.", "x")).toBe(false);
    expect(writeMaySetVaultDescription(DEFAULT_VAULT_DESCRIPTION + " And my own note.", "x")).toBe(false);
  });
  it("changing or clearing one stays admin", () => {
    expect(writeMaySetVaultDescription("Mine", "Yours")).toBe(false);
    expect(writeMaySetVaultDescription(null, null)).toBe(false);
    expect(writeMaySetVaultDescription(null, "  ")).toBe(false);
    expect(writeMaySetVaultDescription(null, 5)).toBe(false);
  });
});

// T-476, the fresh-eyes review's finding 2: a member (someone the owner let in to write) may not shape the vault. A
// permission rule, pinned case by case; the door contract (contracts/suites/door/guest-shape.test.ts) pins it end to end.
describe("a member changes nothing about the vault's shape", () => {
  const bo = { by: "u9", via: "key:parachute", member: true };
  const asBo = (change: Record<string, unknown>, name = "book") => writeTypeProblem(vault(), name, change, bo, false);
  it("no new type, no field on a type, no description, no tag made a type: everything write may do is refused", () => {
    for (const [change, name] of [
      [{ fields: { x: { type: "string" } } }, "film"],
      [{}, "film"],
      [{ fields: { pages: { type: "number" } } }, "book"],
      [{ fields: { status: { type: "string", enum: ["to-read", "reading", "read", "abandoned"] } } }, "book"],
      [{ description: "A book" }, "book"],
      [{ kind: "type" }, "topic"],
      [{ fields: { x: { type: "string", required: true, strict: true } } }, "applet"],
    ] as const) {
      const p = asBo(change, name);
      expect(p, `${name} ${JSON.stringify(change)}`).toMatchObject({ needsAdmin: true, member: true });
      expect(p!.message).toMatch(/shared with you/);
      // and the same change by the owner's own connection passes (so the refusal is the member's, not the change's)
      if (name !== "applet") expect(writeTypeProblem(vault(), name, change, me, false)).toBeNull();
    }
  });
  it("a type the member's own stamp made before this rule is no longer theirs to extend", () => {
    const db = vault();
    db.prepare("INSERT INTO tags (name, kind, created_by, created_via) VALUES ('mine', 'type', 'u9', 'key:parachute')").run();
    expect(writeTypeProblem(db, "mine", { fields: { y: { type: "string" } } }, bo, false)?.member).toBe(true);
  });
  it("a malformed call is still told it is malformed", () => {
    expect(asBo({}, "")).toMatchObject({ needsAdmin: false });
  });
});

describe("the vault's description on a shared vault", () => {
  it("a member never sets it: not a blank one, not the starter text, not a real one", () => {
    expect(writeMaySetVaultDescription(null, "x", { member: true })).toBe(false);
    expect(writeMaySetVaultDescription(DEFAULT_VAULT_DESCRIPTION, "x", { member: true })).toBe(false);
    expect(writeMaySetVaultDescription("Theirs", "x", { member: true })).toBe(false);
  });
  it("the owner's own write connection keeps the rule it had: a blank or starter one, never a real one", () => {
    expect(writeMaySetVaultDescription(null, "x", { member: false })).toBe(true);
    expect(writeMaySetVaultDescription("Set by who knows", "Mine again", { member: false })).toBe(false);
  });

});
