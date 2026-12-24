/**
 * 0.9.2 doctor additions: a field holding two data types (any field that
 * isn't indexed), a field that names records but isn't declared a reference,
 * and names one letter apart. Each is checked on an unscoped run and on a
 * tag-scoped one, which must not count, name or reveal anything out of scope.
 */
import { beforeEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { SqliteStore } from "./store.js";

let store: SqliteStore;

beforeEach(() => {
  store = new SqliteStore(new Database(":memory:"));
});

const of = async (type: string, opts?: Parameters<SqliteStore["doctor"]>[0]) =>
  (await store.doctor(opts)).findings.filter((f) => f.type === type);

describe("mixed_type_field", () => {
  it("finds a field no type declares holding two data types, and names both", async () => {
    await store.createNote("a", { metadata: { qty: 5 } });
    await store.createNote("b", { metadata: { qty: "five" } });
    await store.createNote("c", { metadata: { qty: 2.5 } });
    const [f, ...rest] = await of("mixed_type_field");
    expect(rest).toEqual([]);
    expect(f?.subject).toBe("qty");
    expect(f?.detail).toContain("number (2 records)");
    expect(f?.detail).toContain("string (1 record)");
    expect(f?.detail).toContain("No type declares it");
  });

  it("finds a declared field that isn't indexed, and leaves indexed fields to their own finding", async () => {
    await store.upsertTagRecord("item", { fields: { qty: { type: "integer" }, n: { type: "integer", indexed: true } } });
    await store.createNote("a", { tags: ["item"], metadata: { qty: 5, n: 1 } });
    await store.createNote("b", { tags: ["item"], metadata: { qty: "a few", n: "x" } });
    expect((await of("mixed_type_field")).map((f) => f.subject)).toEqual(["qty"]);
    expect((await of("mixed_type_field"))[0]?.detail).toContain("Declared by item (integer)");
    expect((await of("mixed_type_indexed_field")).map((f) => f.subject)).toEqual(["n"]);
  });

  it("a field holding one data type, or null beside it, is fine", async () => {
    await store.createNote("a", { metadata: { qty: 5, note: null } });
    await store.createNote("b", { metadata: { qty: 7, note: "x" } });
    expect(await of("mixed_type_field")).toEqual([]);
  });

  it("a scoped run counts only records it may see", async () => {
    await store.upsertTagRecord("mine", {});
    await store.upsertTagRecord("theirs", {});
    await store.createNote("a", { tags: ["mine"], metadata: { qty: 5 } });
    await store.createNote("b", { tags: ["theirs"], metadata: { qty: "five" } });
    expect(await of("mixed_type_field", { allowedTags: new Set(["mine"]) })).toEqual([]);
    expect((await of("mixed_type_field")).length).toBe(1);
  });
});

describe("declared_reference_gap", () => {
  async function seed(values: string[], field = "project") {
    await store.createNote("", { path: "projects/alder" });
    const birch = await store.createNote("", { path: "projects/birch" });
    let i = 0;
    for (const v of values) {
      await store.createNote("", { path: `tasks/${i++}`, metadata: { [field]: v === "<birch id>" ? birch.id : v } });
    }
  }

  it("finds a field whose values name records by path, [[path]] or id, and says to declare a reference", async () => {
    await seed(["projects/alder", "[[projects/birch]]", "<birch id>", "Projects/Alder", "[[projects/alder|Alder]]", "[[projects/birch#notes]]", "not a record"]);
    const [f] = await of("declared_reference_gap");
    expect(f?.subject).toBe("project");
    expect(f?.detail).toContain("6 of 7 records");
    expect(f?.remedy).toContain('{type: "reference"}');
  });

  it("stays quiet when half or fewer name a record, or the field is declared a reference", async () => {
    await seed(["projects/alder", "x", "y", "z"]);
    expect(await of("declared_reference_gap")).toEqual([]);
    store = new SqliteStore(new Database(":memory:"));
    await store.upsertTagRecord("task", { fields: { project: { type: "reference" } } });
    await seed(["projects/alder", "projects/birch", "projects/alder"]);
    expect(await of("declared_reference_gap")).toEqual([]);
  });

  it("a scoped run doesn't count a path it can't see: it can't be used to test whether a hidden record exists", async () => {
    await store.upsertTagRecord("mine", {});
    await store.upsertTagRecord("secret", {});
    await store.createNote("", { path: "hidden/plan", tags: ["secret"] });
    await store.createNote("", { path: "hidden/budget", tags: ["secret"] });
    for (const [i, v] of ["hidden/plan", "hidden/budget", "hidden/plan"].entries()) {
      await store.createNote("", { path: `mine/${i}`, tags: ["mine"], metadata: { guess: v } });
    }
    expect((await of("declared_reference_gap")).map((f) => f.subject)).toEqual(["guess"]);
    expect(await of("declared_reference_gap", { allowedTags: new Set(["mine"]) })).toEqual([]);
  });

  it("catches plain-text display titles (path basename and H1 title, trimmed & case-insensitive) and includes target_types in remedy", async () => {
    await store.upsertTagRecord("client", { kind: "type" });
    await store.upsertTagRecord("bed", { kind: "type" });
    await store.upsertTagRecord("invoice", { kind: "type", fields: { client: { type: "string" } } });
    await store.upsertTagRecord("planting", { kind: "type", fields: { location: { type: "string" } } });
    await store.createNote("Notes about Elena", { path: "Clients/Elena Ruiz", tags: ["client"] });
    await store.createNote("Notes about Marco", { path: "Clients/Marco Silva", tags: ["client"] });
    await store.createNote("# North Bed\nRaised bed by the fence", { path: "Garden/b1", tags: ["bed"] });
    await store.createNote("# South Bed\nSunniest bed", { path: "Garden/b2", tags: ["bed"] });
    await store.createNote("", { path: "Invoices/1", tags: ["invoice"], metadata: { client: "Elena Ruiz" } });
    await store.createNote("", { path: "Invoices/2", tags: ["invoice"], metadata: { client: "  marco silva  " } });
    await store.createNote("", { path: "Plantings/1", tags: ["planting"], metadata: { location: "North Bed" } });
    await store.createNote("", { path: "Plantings/2", tags: ["planting"], metadata: { location: "north bed" } });

    const gaps = await of("declared_reference_gap");
    const byField = Object.fromEntries(gaps.map((g) => [g.subject, g]));
    expect(byField.client).toBeDefined();
    expect(byField.client?.detail).toContain("2 of 2 records");
    expect(byField.client?.remedy).toContain('manage-types {name: "invoice", fields: {"client": {type: "reference", target_types: ["client"]}}}');
    expect(byField.location).toBeDefined();
    expect(byField.location?.remedy).toContain('manage-types {name: "planting", fields: {"location": {type: "reference", target_types: ["bed"]}}}');
  });

  it("catches string array elements naming records by title and suggests cardinality: many", async () => {
    await store.upsertTagRecord("person", { kind: "type" });
    await store.upsertTagRecord("project", { kind: "type" });
    await store.createNote("", { path: "People/Elena Ruiz", tags: ["person"] });
    await store.createNote("", { path: "People/Marco Silva", tags: ["person"] });
    await store.createNote("", { path: "Projects/A", tags: ["project"], metadata: { team: ["Elena Ruiz", "Marco Silva"] } });
    await store.createNote("", { path: "Projects/B", tags: ["project"], metadata: { team: ["Elena Ruiz"] } });

    const [f] = await of("declared_reference_gap");
    expect(f?.subject).toBe("team");
    expect(f?.remedy).toContain('type: "reference"');
    expect(f?.remedy).toContain('target_types: ["person"]');
    expect(f?.remedy).toContain('cardinality: "many"');
  });

  it("guards against false positives: status enums, short strings, numbers/booleans, ambiguous titles, and self-matches", async () => {
    await store.upsertTagRecord("task", { kind: "type", fields: { status: { type: "string", enum: ["active", "done"] } } });
    // Notes whose titles could collide with status, short codes, numbers, booleans, or duplicated names
    await store.createNote("# Active", { path: "Notes/Active" });
    await store.createNote("# A", { path: "Notes/A" });
    await store.createNote("# 42", { path: "Notes/42" });
    await store.createNote("# true", { path: "Notes/true" });
    // Two different records sharing the title "Summary" -> ambiguous
    await store.createNote("# Summary", { path: "A/Summary" });
    await store.createNote("# Summary", { path: "B/Summary" });
    // Records carrying self-matching name field
    await store.createNote("", { path: "Clients/Elena Ruiz", metadata: { name: "Elena Ruiz" } });
    await store.createNote("", { path: "Clients/Marco Silva", metadata: { name: "Marco Silva" } });
    // Tasks with status, code, num_str, flag, ambiguous ref
    for (let i = 0; i < 3; i++) {
      await store.createNote("", {
        path: `Tasks/${i}`,
        tags: ["task"],
        metadata: { status: "active", code: "A", num_str: "42", flag: "true", section: "Summary" },
      });
    }
    expect(await of("declared_reference_gap")).toEqual([]);
  });

  it("a body's plain first line is not a title: a status value matching it is not a reference", async () => {
    await store.upsertTagRecord("task", { kind: "type", fields: { status: { type: "string" } } });
    await store.createNote("Done\nwhat finished this week", { path: "Weekly/w48" });
    for (let i = 0; i < 3; i++) {
      await store.createNote("", { path: `Tasks/${i}`, tags: ["task"], metadata: { status: "done" } });
    }
    expect(await of("declared_reference_gap")).toEqual([]);
  });
});

describe("declared_reference_gap's remedy on a scoped run", () => {
  it("never names a type the pass can't see, though an in-scope record carries it", async () => {
    await store.upsertTagRecord("mine", {});
    await store.upsertTagRecord("secretproj", { kind: "type" });
    await store.createNote("", { path: "projects/alder", tags: ["mine"] });
    for (let i = 0; i < 3; i++) {
      await store.createNote("", { path: `t/${i}`, tags: ["mine", "secretproj"], metadata: { project: "projects/alder" } });
    }
    const open = await of("declared_reference_gap");
    expect(open[0]?.remedy).toContain('name: "secretproj"');
    const scoped = await of("declared_reference_gap", { allowedTags: new Set(["mine"]) });
    expect(scoped.map((f) => f.subject)).toEqual(["project"]);
    expect(JSON.stringify(scoped)).not.toContain("secretproj");
  });
});

describe("near_names", () => {
  it("finds two type names and two field names one letter apart", async () => {
    await store.upsertTagRecord("ledger", { fields: { amount: { type: "integer" } } });
    await store.upsertTagRecord("ledgr", { fields: { amount: { type: "integer" } } });
    await store.createNote("a", { metadata: { due_on: "2026-11-10" } });
    await store.createNote("b", { metadata: { dueon: "2026-11-11" } });
    const subjects = (await of("near_names")).map((f) => f.subject).sort();
    expect(subjects).toEqual(["dueon, due_on", "ledgr, ledger"]);
  });

  it("leaves out a series (item1/item2, item/item2, phase-a/phase-b), short names and plain labels", async () => {
    await store.createNote("a", { metadata: { item: 0, item1: 1, item2: 2, "phase-a": 1, "phase-b": 2, x: 1, y: 2, id: 3, ix: 4 } });
    await store.upsertTagRecord("todo", {});
    await store.upsertTagRecord("toto", {});
    expect(await of("near_names")).toEqual([]);
  });

  it("a scoped run compares only the types and fields it may see", async () => {
    await store.upsertTagRecord("ledger", { fields: { amount: { type: "integer" } } });
    await store.upsertTagRecord("ledgr", { fields: { amount: { type: "integer" } } });
    expect(await of("near_names", { allowedTags: new Set(["ledger"]) })).toEqual([]);
  });

  it("a scoped run's counts leave out records a private co-tag hides", async () => {
    await store.upsertTagRecord("ledger", { fields: { amount: { type: "integer" } } });
    await store.upsertTagRecord("ledgr", { fields: { amount: { type: "integer" } } });
    await store.createNote("seen", { tags: ["ledger"] });
    for (let i = 0; i < 7; i++) await store.createNote(`hidden ${i}`, { tags: ["ledger", "secret"] });
    await store.createNote("other", { tags: ["ledgr"] });
    const scope = {
      allowedTags: new Set(["ledger", "ledgr", "secret"]),
      noteTagsInScope: (tags: string[]) => !tags.includes("secret"),
    };
    const [f] = await of("near_names", scope);
    expect(f?.detail).toContain('"ledger" (1 record)');
    expect(f?.detail).not.toContain("8 records");
  });
});

describe("dotted_type_name", () => {
  it("lists each type with a dot before its first slash, says which are well formed, and leaves plain tags alone", async () => {
    for (const name of ["dev.example.app/thing", "v1.2", "recipe/v1.2", "recipe"]) await store.upsertTagRecord(name, { kind: "type" });
    await store.createNote("a", { tags: ["node.js"] });
    const found = await of("dotted_type_name");
    expect(found.map((f) => [f.subject, f.severity, f.detail.includes("this isn't one")]).sort()).toEqual([
      ["dev.example.app/thing", "warning", false],
      ["v1.2", "warning", true],
    ]);
    expect((await of("dotted_type_name", { allowedTags: new Set(["v1.2"]) })).map((f) => f.subject)).toEqual(["v1.2"]);
  });
});

describe("doctor remedies use current MCP/record vocabulary (T-592)", () => {
  it("orphaned_indexed_field_declarer points to manage-types prune, mixed_type_indexed_field uses record/fields, history avoids vault.yaml", async () => {
    const { declareField } = await import("./indexed-fields.js");
    // 1. orphaned_indexed_field_declarer
    declareField(store.db, "ghost_field", "TEXT", "gone_type");
    // 2. mixed_type_indexed_field
    await store.upsertTagRecord("metric", { fields: { score: { type: "integer", indexed: true } } });
    await store.createNote("m", { tags: ["metric"], metadata: { score: "not-an-int" } });
    // 3. deleted_note_history & history_storage
    const n = await store.createNote("v1", { path: "Temp/DeleteMe" });
    await store.updateNote(n.id, { content: "v2" });
    await store.deleteNote(n.id);

    const report = await store.doctor();
    const byType = new Map(report.findings.map((f) => [f.type, f]));

    const orphan = byType.get("orphaned_indexed_field_declarer");
    expect(orphan?.remedy).toContain('manage-types {action: "prune"');
    expect(orphan?.remedy).not.toContain("prune-schema");

    const mixed = byType.get("mixed_type_indexed_field");
    expect(mixed?.detail).toContain("record(s)");
    expect(mixed?.detail).toContain('fields."score"');
    expect(mixed?.remedy).toContain("record");
    expect(mixed?.remedy).not.toContain("metadata.");

    const deleted = byType.get("deleted_note_history");
    expect(deleted?.remedy).toContain("delete-record");
    expect(deleted?.remedy).not.toContain("vault.yaml");
    expect(deleted?.remedy).not.toContain("/api/notes/");

    const storage = byType.get("history_storage");
    expect(storage?.remedy).not.toContain("vault.yaml");
  });
});

describe("which types a record is checked against (0.9.2)", () => {
  const warningsFor = async (tags: string[], metadata: Record<string, unknown>) => {
    const { validateNote, loadSchemaConfig } = await import("./schema-defaults.js");
    return (validateNote(loadSchemaConfig(store.db), { tags, metadata })?.warnings ?? [])
      .filter((w) => w.reason !== "schema_conflict")
      .map((w) => `${w.schema}:${w.reason}`);
  };

  it("a type overrides `_default` like an ancestor: _default's rules aren't checked", async () => {
    await store.upsertTagRecord("_default", { fields: { status: { type: "string", enum: ["draft", "done"] } } });
    await store.upsertTagRecord("task", { fields: { status: { type: "string", enum: ["open", "closed"] } } });
    expect(await warningsFor(["task"], { status: "open" })).toEqual([]);
  });

  it("an ancestor overridden by one of the record's other types isn't checked either", async () => {
    await store.upsertTagRecord("z", { fields: { st: { type: "string", enum: ["z1"] } } });
    await store.upsertTagRecord("y", { parent_names: ["z"], fields: { st: { type: "string", enum: ["y1", "a1"] } } });
    await store.upsertTagRecord("a", { fields: { st: { type: "string", enum: ["a1"] } } });
    // a decides; y is checked (a1 is in its enum: fine); z is y's ancestor, which y overrides.
    expect(await warningsFor(["a", "y"], { st: "a1" })).toEqual([]);
    // A value y refuses is warned by y alone.
    expect(await warningsFor(["a", "y"], { st: "zz" })).toEqual(["a:enum_mismatch", "y:enum_mismatch"]);
  });

  it("the conformance count counts only the proposal's own violations", async () => {
    await store.upsertTagRecord("ta", { fields: { st: { type: "string", enum: ["open", "done"] } } });
    await store.upsertTagRecord("tb", { fields: { st: { type: "string", enum: ["todo", "done"] } } });
    // tb comes first and refuses "open"; ta (the one proposed below) accepts it.
    await store.createNote("x", { tags: ["tb", "ta"], metadata: { st: "open" } });
    expect((await store.countTagConformance("ta", { st: { type: "string", enum: ["open", "done"] } })).violating_notes).toBe(0);
    // A proposal the record fails counts, even where ta isn't the type that decides.
    expect((await store.countTagConformance("ta", { st: { type: "string", enum: ["done"] } })).violating_notes).toBe(1);
  });
});

describe("migrate's set_default {onlyInvalid} (0.9.2)", () => {
  it("overwrites only values the deciding type refuses, not ones only another type dislikes", async () => {
    const { migrateTagField } = await import("./migrate-tag-field.js");
    await store.upsertTagRecord("task", { fields: { st: { type: "string", enum: ["open", "done"] } } });
    await store.upsertTagRecord("pub", { fields: { st: { type: "string", enum: ["draft"] } } });
    await store.upsertTagRecord("article", { parent_names: ["task", "pub"] }); // task decides st
    await store.createNote("", { path: "a/1", tags: ["article"], metadata: { st: "open" } });
    await store.createNote("", { path: "a/2", tags: ["article"], metadata: { st: "zzz" } });
    const plan = await migrateTagField(store, { tag: "article", field: "st", transform: { kind: "set_default", value: "done", onlyInvalid: true } });
    expect(plan.sample.map((c) => c.path)).toEqual(["a/2"]);
  });
});
