/**
 * T-734: `parachute/bundle` became `parachute/setup` after schema 34 shipped. Beyond the doors (src/t734-setup-doors),
 * two ways the old name can still reach a vault: an export made before the rename, imported here; and a type row of
 * the old name that isn't the built-in's (left by a store-level write or an import on an engine without this step).
 */
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { initSchema } from "./schema.js";
import { SqliteStore } from "./store.js";
import { exportVaultToDir, importPortableVault } from "./portable-md.js";

const typesOf = (db: Database, id: string) =>
  (db.prepare("SELECT type_name FROM record_types WHERE note_id = ? ORDER BY type_name").all(id) as { type_name: string }[]).map((r) => r.type_name);
const rowsNamed = (db: Database) =>
  db.prepare("SELECT name, origin FROM types WHERE name IN ('parachute/bundle', 'parachute/setup') ORDER BY name").all();

function fresh(): { db: Database; store: SqliteStore } {
  const db = new Database(":memory:");
  initSchema(db);
  return { db, store: new SqliteStore(db) };
}

describe("T-734: the old name from outside the doors", () => {
  test("an export made before the rename imports as parachute/setup", async () => {
    const dir = mkdtempSync(join(tmpdir(), "t734-export-"));
    try {
      // A vault as a schema-35 engine before T-734 left it, exported in today's format.
      const before = fresh();
      const made = await before.store.createNote("My everyday setup.", {
        path: "Parachute/Bundles/daily",
        types: ["parachute/setup"],
        metadata: { contract: 1, slug: "daily", bar: [{ screen: "home" }] },
      });
      before.db.prepare("UPDATE types SET name = 'parachute/bundle' WHERE name = 'parachute/setup'").run();
      expect(typesOf(before.db, made.id)).toEqual(["parachute/bundle"]);
      await exportVaultToDir(before.store, { outDir: dir, vaultName: "old" });

      const after = fresh();
      await importPortableVault(after.store, { inDir: dir });
      const got = after.db.prepare("SELECT id FROM notes WHERE path = 'Parachute/Bundles/daily'").get() as { id: string };
      expect(typesOf(after.db, got.id)).toEqual(["parachute/setup"]);
      expect(rowsNamed(after.db)).toEqual([{ name: "parachute/setup", origin: "builtin" }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a plain type row named parachute/bundle is folded into the built-in on the next open", async () => {
    const { db, store } = fresh();
    // The store itself doesn't translate names (the doors do), so a direct write makes a plain type of the old name.
    const stray = await store.createNote("", { path: "Parachute/Bundles/stray", types: ["parachute/bundle"], metadata: { contract: 1, slug: "stray" } });
    expect(rowsNamed(db)).toEqual([{ name: "parachute/bundle", origin: "user" }, { name: "parachute/setup", origin: "builtin" }]);
    // a field indexed on the old type (its declarer list names it)
    db.prepare("INSERT INTO indexed_fields (field, sqlite_type, declarer_tags) VALUES ('rank', 'INTEGER', ?)").run(JSON.stringify(["book", "parachute/bundle"]));
    initSchema(db);
    expect(db.prepare("SELECT declarer_tags FROM indexed_fields WHERE field = 'rank'").get()).toEqual({ declarer_tags: JSON.stringify(["book", "parachute/setup"]) });
    expect(rowsNamed(db)).toEqual([{ name: "parachute/setup", origin: "builtin" }]);
    expect(typesOf(db, stray.id)).toEqual(["parachute/setup"]);
  });

  test("when both rows exist (a rollback wrote the old one again), fields a person added to either are kept, never one the engine declares", () => {
    const { db } = fresh();
    db.prepare("UPDATE types SET fields = ? WHERE name = 'parachute/setup'").run(JSON.stringify({ colour: { type: "string" } }));
    db.prepare("INSERT INTO types (name, fields, origin, hidden) VALUES ('parachute/bundle', ?, 'builtin', 1)").run(JSON.stringify({ rank: { type: "integer" }, colour: { type: "number" }, slug: { type: "integer" } }));
    initSchema(db);
    expect(rowsNamed(db)).toEqual([{ name: "parachute/setup", origin: "builtin" }]);
    expect(JSON.parse((db.prepare("SELECT fields FROM types WHERE name = 'parachute/setup'").get() as { fields: string }).fields)).toEqual({
      rank: { type: "integer" },
      colour: { type: "string" },
    });
  });

  test("a setup held as a parachute/bundle: putting it back is a write on a setup, as for any held record", async () => {
    const { store } = fresh();
    const shellOwner = { admin: false, scoped: false, member: false, shell: true, requireShellClaim: true, actor: "owner-1", via: "key:owner-shell" };
    // an AI's write key: no admin, no shell claim, not the record's creator; it may write setups
    const ai = { admin: false, scoped: false, member: false, shell: false, requireShellClaim: true, actor: "owner-1", via: "key:claude" };
    const rule = (was: string) => async () => {
      const held = await store.createNote("", {
        path: `Parachute/Bundles/${was.replace("/", "-")}`,
        types: ["parachute/held"],
        metadata: { was, why: "it didn't fit", contract: 1, slug: "draft" },
        skillAuthority: "caller-may-not",
        standing: shellOwner,
      });
      // the store's write-class rule (private): the swap the doctor's remedy asks for
      (store as any).assertBuiltinWriteRules({
        op: "update",
        noteId: held.id,
        existing: held,
        nextTypes: ["parachute/setup"],
        nextPlainTags: [],
        nextPath: held.path,
        nextExtension: held.extension,
        nextMetadata: { contract: 1, slug: "draft" },
        skillAuthority: "caller-may-not",
        standing: ai,
      });
    };
    await rule("parachute/setup")(); // the control: held under today's name
    await rule("parachute/bundle")(); // held before the rename
  });
});
