/**
 * What write access may do with types (T-476; widened T-581; type-write.ts): all lossless cross-AI schema evolution
 * for an unscoped owner write connection; destructive / lossy / security-fence changes stay admin, and a member of a
 * shared vault changes nothing. Pinned here case by case; the doors' contracts (contracts/suites/mcp/write-types.test.ts,
 * compat/types-write-rest, door/grow.test.ts) pin it end to end.
 */
import { describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { SqliteStore } from "./store.js";
import {
  writeTypeProblem,
  writeRenameProblem,
  writeMergeProblem,
  writeDeleteProblem,
  writeMigrateProblem,
  writeMaySetVaultDescription,
  stampTypeCreator,
  typeCreator,
} from "./type-write.js";
import { DEFAULT_VAULT_DESCRIPTION, IMPORTED_VAULT_DESCRIPTION } from "./seed-packs.js";

const me = { by: "u1", via: "mcp" };

function vault() {
  const db = new Database(":memory:");
  new SqliteStore(db);
  // `book`: someone else's type (e.g. created by another AI), with a status list and a description.
  db.prepare("INSERT INTO tags (name, description, fields, kind, created_by, created_via) VALUES ('book', 'A book', ?, 'type', 'u2', 'api')")
    .run(JSON.stringify({ status: { type: "string", enum: ["to-read", "reading", "read"] }, rating: { type: "string" } }));
  // `topic`: a plain tag one record carries; `idle`: a plain tag none does; `capture` & `guide`: reserved names.
  for (const t of ["topic", "idle", "capture", "guide"]) db.prepare("INSERT INTO tags (name, kind) VALUES (?, 'tag')").run(t);
  db.prepare("INSERT INTO notes (id, content, created_at) VALUES ('n1', 'x', '2026-11-30')").run();
  db.prepare("INSERT INTO note_tags (note_id, tag_name) VALUES ('n1', 'topic')").run();
  db.prepare("INSERT INTO note_tags (note_id, tag_name) VALUES ('n1', 'capture')").run();
  return db;
}
const may = (change: Record<string, unknown>, name = "book") => writeTypeProblem(vault(), name, change, me, false);

describe("owner write: lossless cross-AI schema evolution (T-581)", () => {
  it("add a field to any type", () => expect(may({ fields: { pages: { type: "number" } } })).toBeNull());
  it("add values to a list, keeping every value", () =>
    expect(may({ fields: { status: { type: "string", enum: ["to-read", "reading", "read", "abandoned"] } } })).toBeNull());
  it("edit a type's description across AIs (not limited to creator)", () => {
    expect(may({ description: "A book" })).toBeNull();
    expect(may({ description: "Books and monographs" })).toBeNull();
  });
  it("edit a field's description across AIs", () => {
    expect(may({ fields: { rating: { type: "string", description: "1 to 5 stars" } } })).toBeNull();
  });
  it("set/update parent_names across AIs (except protected parents)", () => {
    expect(may({ parent_names: ["media"] })).toBeNull();
    expect(may({ parent_names: null })).toBeNull();
    expect(may({ parent_names: ["_default"] })?.needsAdmin).toBe(true);
    expect(may({ parent_names: ["skill"] })?.needsAdmin).toBe(true);
  });
  it("promote a plain tag to a type (with or without non-binding fields), except reserved vault names", () => {
    expect(may({ kind: "type" }, "topic")).toBeNull();
    expect(may({ kind: "type", fields: {} }, "topic")).toBeNull();
    expect(may({ kind: "type", fields: { summary: { type: "string" } } }, "topic")).toBeNull();
    expect(may({ kind: "type" }, "idle")).toBeNull();
    expect(may({ kind: "type" }, "capture")?.needsAdmin).toBe(true);
    expect(may({ kind: "type" }, "guide")?.needsAdmin).toBe(true);
    expect(may({ fields: { a: { type: "string" } } }, "topic")?.needsAdmin).toBe(true);
  });
  it("drop an unused enum value (0 records carry it), but refuse dropping an in-use enum value", () => {
    const db = vault();
    db.prepare("INSERT INTO notes (id, path, content, metadata, created_at) VALUES ('b1', 'Books/A', 'x', ?, '2026-12-01')")
      .run(JSON.stringify({ status: "reading" }));
    db.prepare("INSERT INTO note_tags (note_id, tag_name) VALUES ('b1', 'book')").run();
    // "to-read" is unused -> allowed to drop
    expect(writeTypeProblem(db, "book", { fields: { status: { type: "string", enum: ["reading", "read"] } } }, me, false)).toBeNull();
    // "reading" is in use -> stays admin
    const used = writeTypeProblem(db, "book", { fields: { status: { type: "string", enum: ["to-read", "read"] } } }, me, false);
    expect(used?.needsAdmin).toBe(true);
    expect(used?.message).toContain('"reading"');
    expect(used?.message).toMatch(/migrate/);
  });
  it("lossless field type conversion succeeds when every existing non-null value matches or resolves", () => {
    const db = vault();
    db.prepare("INSERT INTO tags (name, kind) VALUES ('client', 'type')").run();
    db.prepare("INSERT INTO notes (id, path, content, created_at) VALUES ('c1', 'Clients/Elena Ruiz', '# Elena Ruiz', '2026-12-01')").run();
    db.prepare("INSERT INTO note_tags (note_id, tag_name) VALUES ('c1', 'client')").run();
    db.prepare("INSERT INTO tags (name, fields, kind) VALUES ('invoice', ?, 'type')")
      .run(JSON.stringify({ client: { type: "string" }, issued: { type: "string" }, score: { type: "number" } }));
    db.prepare("INSERT INTO notes (id, path, content, metadata, created_at) VALUES ('inv1', 'Invoices/1', 'x', ?, '2026-12-01')")
      .run(JSON.stringify({ client: "Elena Ruiz", issued: "2026-12-01", score: 5 }));
    db.prepare("INSERT INTO notes (id, path, content, metadata, created_at) VALUES ('inv2', 'Invoices/2', 'x', ?, '2026-12-01')")
      .run(JSON.stringify({ client: null, issued: "2026-12-02", score: 4 }));
    db.prepare("INSERT INTO note_tags (note_id, tag_name) VALUES ('inv1', 'invoice'), ('inv2', 'invoice')").run();
    // string -> reference (with target_tags) when every non-null value resolves to a client
    expect(writeTypeProblem(db, "invoice", { fields: { client: { type: "reference", target_tags: ["client"] } } }, me, false)).toBeNull();
    // string -> date when every non-null value is an ISO date
    expect(writeTypeProblem(db, "invoice", { fields: { issued: { type: "date" } } }, me, false)).toBeNull();
    // number -> integer when every non-null value is an integer
    expect(writeTypeProblem(db, "invoice", { fields: { score: { type: "integer" } } }, me, false)).toBeNull();
  });
  it("lossy field type conversion stays admin, naming non-matching values and pointing to migrate", () => {
    const db = vault();
    db.prepare("INSERT INTO notes (id, path, content, metadata, created_at) VALUES ('b1', 'Books/A', 'x', ?, '2026-12-01')")
      .run(JSON.stringify({ rating: "4 stars" }));
    db.prepare("INSERT INTO note_tags (note_id, tag_name) VALUES ('b1', 'book')").run();
    const r = writeTypeProblem(db, "book", { fields: { rating: { type: "number" } } }, me, false);
    expect(r?.needsAdmin).toBe(true);
    expect(r?.message).toMatch(/kind of the field "rating"/);
    expect(r?.message).toContain('"4 stars"');
    expect(r?.message).toMatch(/migrate/);
    // string -> reference with an unresolved value
    const refBad = writeTypeProblem(db, "book", { fields: { rating: { type: "reference" } } }, me, false);
    expect(refBad?.needsAdmin).toBe(true);
    expect(refBad?.message).toContain('"4 stars"');
    expect(refBad?.message).toMatch(/not found|resolve/);
  });
  it("rename, merge, migrate, and empty delete succeed for owner write; non-empty delete and protected targets stay admin", () => {
    const db = vault();
    expect(writeRenameProblem(db, "book", "volume", me, false)).toBeNull();
    expect(writeRenameProblem(db, "skill", "other", me, false)?.needsAdmin).toBe(true);
    expect(writeRenameProblem(db, "_default", "other", me, false)?.needsAdmin).toBe(true);
    expect(writeMergeProblem(db, ["topic"], "book", me, false)).toBeNull();
    expect(writeMergeProblem(db, ["topic"], "skill", me, false)?.needsAdmin).toBe(true);
    // Empty unused type/tag -> allowed
    expect(writeDeleteProblem(db, "idle", me, false)).toBeNull();
    // Non-empty type/tag -> stays admin, explaining record history
    const delUsed = writeDeleteProblem(db, "topic", me, false);
    expect(delUsed?.needsAdmin).toBe(true);
    expect(delUsed?.message).toMatch(/record history/);
    // Empty tag named as a parent -> stays admin
    db.prepare("INSERT INTO tags (name, parent_names, kind) VALUES ('child', '[\"idle\"]', 'type')").run();
    expect(writeDeleteProblem(db, "idle", me, false)?.needsAdmin).toBe(true);
    // Migrate lossless transform -> allowed; protected field or overwrite -> admin
    expect(writeMigrateProblem(db, "book", { field: "rating", transform: { kind: "to_int" } }, me, false)).toBeNull();
    expect(writeMigrateProblem(db, "book", { field: "published", transform: { kind: "to_boolean" } }, me, false)?.needsAdmin).toBe(true);
    expect(writeMigrateProblem(db, "book", { field: "rating", transform: { kind: "remap", map: { a: null } } }, me, false)?.needsAdmin).toBe(true);
    expect(writeMigrateProblem(db, "skill", { field: "priority", transform: { kind: "to_int" } }, me, false)?.needsAdmin).toBe(true);
  });
});

describe("narrowing and destructive operations stay admin", () => {
  it("partial field definition dropping type or changing strict/indexed/required/default/cardinality stays admin", () => {
    expect(may({ fields: { status: { enum: ["to-read", "reading", "read", "x"] } } })?.needsAdmin).toBe(true);
    expect(may({ fields: { rating: { type: "string", indexed: true } } })?.needsAdmin).toBe(true);
    expect(may({ fields: { rating: { type: "string", strict: true } } })?.needsAdmin).toBe(true);
  });
  it("add a field that binds records already there", () => {
    for (const extra of [{ required: true }, { strict: true }, { indexed: true }]) {
      expect(may({ fields: { pages: { type: "number", ...extra } } })?.needsAdmin).toBe(true);
    }
  });
  it("a tag-scoped writer gets none of it", () => {
    expect(writeTypeProblem(vault(), "book", { fields: { pages: { type: "number" } } }, me, true)?.needsAdmin).toBe(true);
    expect(writeRenameProblem(vault(), "book", "vol", me, true)?.needsAdmin).toBe(true);
    expect(writeMergeProblem(vault(), ["topic"], "book", me, true)?.needsAdmin).toBe(true);
    expect(writeDeleteProblem(vault(), "idle", me, true)?.needsAdmin).toBe(true);
    expect(writeMigrateProblem(vault(), "book", { field: "rating", transform: { kind: "to_string" } }, me, true)?.needsAdmin).toBe(true);
  });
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
  it("adding a first enum succeeds when all existing values conform (or on own non-strict field), and refuses when existing values fall outside", () => {
    const db = vault();
    db.prepare("INSERT INTO tags (name, fields, kind, created_by, created_via) VALUES ('film', ?, 'type', 'u1', 'mcp')").run(JSON.stringify({ status: { type: "string" } }));
    expect(writeTypeProblem(db, "film", { fields: { status: { type: "string", enum: ["want", "seen"] } } }, me, false)).toBeNull();
    // On another's type with no conflicting records: lossless -> allowed
    expect(writeTypeProblem(db, "book", { fields: { rating: { type: "string", enum: ["1", "2"] } } }, me, false)).toBeNull();
    // With a record holding "5" outside ["1", "2"]: stays admin
    db.prepare("INSERT INTO notes (id, path, content, metadata, created_at) VALUES ('b2', 'Books/B', 'x', ?, '2026-12-01')")
      .run(JSON.stringify({ rating: "5" }));
    db.prepare("INSERT INTO note_tags (note_id, tag_name) VALUES ('b2', 'book')").run();
    expect(writeTypeProblem(db, "book", { fields: { rating: { type: "string", enum: ["1", "2"] } } }, me, false)?.needsAdmin).toBe(true);
  });
  it("a field named like an Object property is a new field, and a #-name is the same name", () => {
    expect(may({ fields: { constructor: { type: "string" } } })).toBeNull();
    expect(may({ fields: { a: { type: "string" } } }, "#_default")?.needsAdmin).toBe(true);
  });
});

describe("T-581 review: a parent passes its binding fields down", () => {
  function withRecords() {
    const db = vault();
    // `task`: a type the person's records (made by another stamp) carry.
    db.prepare("INSERT INTO tags (name, kind, created_by, created_via) VALUES ('task', 'type', 'u2', 'api')").run();
    db.prepare("INSERT INTO notes (id, content, created_at, created_by, created_via) VALUES ('t1', 'x', '2026-12-01', 'u2', 'api')").run();
    db.prepare("INSERT INTO note_tags (note_id, tag_name) VALUES ('t1', 'task')").run();
    // `base`: a fresh type with a strict field, which write may define (nothing carries it); `plain`: no binding field.
    db.prepare("INSERT INTO tags (name, kind, fields) VALUES ('base', 'type', ?)").run(JSON.stringify({ status: { type: "string", strict: true } }));
    db.prepare("INSERT INTO tags (name, kind, fields, parent_names) VALUES ('mid', 'type', ?, ?)").run(JSON.stringify({ note: { type: "string" } }), JSON.stringify(["base"]));
    db.prepare("INSERT INTO tags (name, kind, fields) VALUES ('plain', 'type', ?)").run(JSON.stringify({ note: { type: "string" } }));
    return db;
  }
  it("naming a parent with a strict, required or default field on a type the person's records carry needs admin", () => {
    const db = withRecords();
    expect(writeTypeProblem(db, "task", { parent_names: ["base"] }, me, false)?.needsAdmin).toBe(true);
    expect(writeTypeProblem(db, "task", { parent_names: ["mid"] }, me, false)?.message).toMatch(/"base" as a parent/);
  });
  it("a parent whose fields bind nothing, or a type with no one else's records, may still take it", () => {
    const db = withRecords();
    expect(writeTypeProblem(db, "task", { parent_names: ["plain"] }, me, false)).toBeNull();
    expect(writeTypeProblem(db, "fresh", { parent_names: ["base"] }, me, false)).toBeNull();
  });
});

describe("T-581 review round 2: rename and merge can't bind the person's records either", () => {
  function withGhost() {
    const db = vault();
    db.prepare("INSERT INTO tags (name, kind, parent_names) VALUES ('task', 'type', ?)").run(JSON.stringify(["ghost"]));
    db.prepare("INSERT INTO notes (id, content, created_at, created_by, created_via) VALUES ('t1', 'x', '2026-12-01', 'u2', 'api')").run();
    db.prepare("INSERT INTO note_tags (note_id, tag_name) VALUES ('t1', 'task')").run();
    db.prepare("INSERT INTO tags (name, kind, fields) VALUES ('base2', 'type', ?)").run(JSON.stringify({ status: { type: "string", strict: true, default: "open" } }));
    db.prepare("INSERT INTO tags (name, kind, fields) VALUES ('soft', 'type', ?)").run(JSON.stringify({ note: { type: "string" } }));
    db.prepare("INSERT INTO tags (name, kind, parent_names) VALUES ('kid', 'type', ?)").run(JSON.stringify(["base2"]));
    return db;
  }
  it("renaming a binding type onto a name another type lists as its parent needs admin", () => {
    const db = withGhost();
    expect(writeRenameProblem(db, "base2", "ghost", me, false)?.needsAdmin).toBe(true);
    expect(writeRenameProblem(db, "kid", "ghost", me, false)?.needsAdmin).toBe(true); // binds through its own parent
    expect(writeRenameProblem(db, "soft", "ghost", me, false)).toBeNull();
    expect(writeRenameProblem(db, "base2", "free-name", me, false)).toBeNull();
  });
  it("merging the person's type into a type with a binding field (or one that inherits it) needs admin", () => {
    const db = withGhost();
    expect(writeMergeProblem(db, ["task"], "base2", me, false)?.needsAdmin).toBe(true);
    expect(writeMergeProblem(db, ["task"], "kid", me, false)?.needsAdmin).toBe(true);
    expect(writeMergeProblem(db, ["task"], "soft", me, false)).toBeNull();
    expect(writeMergeProblem(db, ["soft"], "base2", me, false)).toBeNull(); // no records, no children: nothing bound
  });
});

describe("T-581 review round 3: a rename moves sub-types, and a legacy #name is its own row", () => {
  function withShelf() {
    const db = vault();
    // The person's `book` names `shelf/x` (no row yet) as its parent, and carries the person's record.
    db.prepare("INSERT INTO tags (name, kind, parent_names) VALUES ('book2', 'type', ?)").run(JSON.stringify(["shelf/x"]));
    db.prepare("INSERT INTO notes (id, content, created_at, created_by, created_via) VALUES ('b1', 'x', '2026-12-01', 'u2', 'app')").run();
    db.prepare("INSERT INTO note_tags (note_id, tag_name) VALUES ('b1', 'book2')").run();
    // The writer's own `mine` and `mine/x`, the sub-type with binding fields.
    db.prepare("INSERT INTO tags (name, kind) VALUES ('mine', 'type')").run();
    db.prepare("INSERT INTO tags (name, kind, fields) VALUES ('mine/x', 'type', ?)").run(JSON.stringify({ g: { type: "string", required: true } }));
    db.prepare("INSERT INTO tags (name, kind) VALUES ('Mine/plain', 'type')").run();
    return db;
  }
  it("renaming a type whose sub-type binds, onto a name whose sub-type another type lists as its parent, needs admin", () => {
    const db = withShelf();
    expect(writeRenameProblem(db, "mine", "shelf", me, false)?.message).toMatch(/"mine\/x" to "shelf\/x"/);
    expect(writeRenameProblem(db, "mine", "rack", me, false)).toBeNull();
  });
  it("merging a legacy #name the person's records carry into a binding type needs admin", () => {
    const db = vault();
    db.prepare("INSERT INTO tags (name, kind, fields) VALUES ('mine2', 'type', ?)").run(JSON.stringify({ f: { type: "string", default: "x" } }));
    db.prepare("INSERT INTO tags (name, kind) VALUES ('#legacy', 'tag')").run();
    db.prepare("INSERT INTO notes (id, content, created_at, created_by, created_via) VALUES ('l1', 'x', '2026-12-01', 'u2', 'app')").run();
    db.prepare("INSERT INTO note_tags (note_id, tag_name) VALUES ('l1', '#legacy')").run();
    expect(writeMergeProblem(db, ["#legacy"], "mine2", me, false)?.needsAdmin).toBe(true);
  });
});

describe("T-581 review round 4: the vault's own types stay its own", () => {
  function withApplet() {
    const db = vault();
    db.prepare("INSERT INTO tags (name, kind, description, fields) VALUES ('applet', 'type', 'An applet', ?)").run(JSON.stringify({ applet: { type: "string" } }));
    db.prepare("INSERT INTO notes (id, content, created_at) VALUES ('a1', 'x', '2026-12-01')").run();
    db.prepare("INSERT INTO note_tags (note_id, tag_name) VALUES ('a1', 'applet')").run();
    db.prepare("INSERT INTO note_tags (note_id, tag_name) VALUES ('a1', 'topic')").run();
    return db;
  }
  // T-576 (P2-4): nobody having defined one yet (no row, or a bare row) is no opening, and write never binds one.
  it("write defines no reserved type nobody has defined, bare or absent, and binds none it has", () => {
    const names = ["applet", "view", "capture", "component", "publish", "parachute-theme", "parachute", "guide", "applet/x", "guide/x"];
    for (const name of names) {
      for (const change of [{ fields: { s: { type: "string", required: true, default: "x" } } }, { fields: { s: { type: "string" } } }, { description: "mine" }, {}]) {
        expect(writeTypeProblem(vault(), name, change, me, false)?.needsAdmin, `${name} ${JSON.stringify(change)}`).toBe(true);
        const bare = vault();
        bare.prepare("INSERT OR REPLACE INTO tags (name, kind) VALUES (?, 'type')").run(name);
        expect(writeTypeProblem(bare, name, change, me, false)?.needsAdmin, `bare ${name} ${JSON.stringify(change)}`).toBe(true);
      }
    }
    // a defined one the caller's own stamp made (before this rule) takes no binding field
    const db = vault();
    db.prepare("INSERT INTO tags (name, kind, fields, created_by, created_via) VALUES ('view', 'type', ?, ?, ?)").run(JSON.stringify({ a: { type: "string" } }), me.by, me.via);
    expect(writeTypeProblem(db, "view", { fields: { b: { type: "string", strict: true } } }, me, false)?.needsAdmin).toBe(true);
    expect(writeTypeProblem(db, "view", { fields: { b: { type: "string" } } }, me, false)).toBeNull();
    // `theme` is a person's own name (the look is the app's setting; the vault keeps `parachute…` names)
    expect(writeTypeProblem(vault(), "theme", { fields: { s: { type: "string", default: "dark" } } }, me, false)).toBeNull();
  });
  it("rename from, parent onto, describe, reshape or migrate a reserved type needs admin; adding a field doesn't", () => {
    const db = withApplet();
    expect(writeRenameProblem(db, "applet", "apps", me, false)?.needsAdmin).toBe(true);
    expect(writeRenameProblem(db, "guide/x", "notes", me, false)?.needsAdmin).toBe(true);
    expect(writeTypeProblem(db, "book", { parent_names: ["applet"] }, me, false)?.needsAdmin).toBe(true);
    expect(writeTypeProblem(db, "applet", { parent_names: ["book"] }, me, false)?.needsAdmin).toBe(true);
    expect(writeTypeProblem(db, "applet", { description: "hijacked" }, me, false)?.needsAdmin).toBe(true);
    expect(writeTypeProblem(db, "applet", { fields: { applet: { type: "number" } } }, me, false)?.needsAdmin).toBe(true);
    expect(writeTypeProblem(db, "applet", { fields: { note: { type: "string" } } }, me, false)).toBeNull();
    expect(writeMigrateProblem(db, "applet", { field: "applet", transform: { kind: "to_string" } }, me, false)?.needsAdmin).toBe(true);
    db.prepare("INSERT INTO tags (name, kind, fields) VALUES ('view', 'type', ?)").run(JSON.stringify({ a: { type: "string" } }));
    expect(writeDeleteProblem(db, "view", me, false)?.needsAdmin).toBe(true); // empty, but the vault's own
    expect(writeDeleteProblem(db, "guide", me, false)?.needsAdmin).toBe(true);
    // a type whose records include an applet: migrate would reach the applet's fields
    expect(writeMigrateProblem(db, "topic", { field: "applet", transform: { kind: "to_string" } }, me, false)?.needsAdmin).toBe(true);
  });
});

describe("T-581 review: rename and merge never land on a name the vault keeps", () => {
  it("rename to, or merge into or from, applet/publish/parachute*/guide needs admin", () => {
    const db = vault();
    expect(writeRenameProblem(db, "book", "applet", me, false)?.needsAdmin).toBe(true);
    expect(writeRenameProblem(db, "book", "parachute-x", me, false)?.needsAdmin).toBe(true);
    expect(writeRenameProblem(db, "book", "guide", me, false)?.needsAdmin).toBe(true);
    expect(writeMergeProblem(db, ["topic"], "publish", me, false)?.needsAdmin).toBe(true);
    expect(writeMergeProblem(db, ["capture"], "topic", me, false)?.needsAdmin).toBe(true);
    expect(writeRenameProblem(db, "book", "novel", me, false)).toBeNull();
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
  it("no new type, no field on a type, no description, no tag made a type, no rename/merge/delete/migrate: everything write may do is refused", () => {
    for (const [change, name] of [
      [{ fields: { x: { type: "string" } } }, "film"],
      [{}, "film"],
      [{ fields: { pages: { type: "number" } } }, "book"],
      [{ fields: { status: { type: "string", enum: ["to-read", "reading", "read", "abandoned"] } } }, "book"],
      [{ description: "A book" }, "book"],
      [{ parent_names: ["media"] }, "book"],
      [{ kind: "type" }, "topic"],
      [{ fields: { x: { type: "string", required: true, strict: true } } }, "applet"],
    ] as const) {
      const p = asBo(change, name);
      expect(p, `${name} ${JSON.stringify(change)}`).toMatchObject({ needsAdmin: true, member: true });
      expect(p!.message).toMatch(/shared with you/);
      // and the same change by the owner's own connection passes (so the refusal is the member's, not the change's)
      if (name !== "applet") expect(writeTypeProblem(vault(), name, change, me, false)).toBeNull();
    }
    expect(writeRenameProblem(vault(), "book", "vol", bo, false)).toMatchObject({ needsAdmin: true, member: true });
    expect(writeMergeProblem(vault(), ["topic"], "book", bo, false)).toMatchObject({ needsAdmin: true, member: true });
    expect(writeDeleteProblem(vault(), "idle", bo, false)).toMatchObject({ needsAdmin: true, member: true });
    expect(writeMigrateProblem(vault(), "book", { field: "rating", transform: { kind: "to_string" } }, bo, false)).toMatchObject({ needsAdmin: true, member: true });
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
