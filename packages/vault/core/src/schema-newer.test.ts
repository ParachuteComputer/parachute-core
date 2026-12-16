// An older vault never migrates or re-stamps a vault.db a newer vault wrote (PLAN §3, fix 4). The command refuses
// such a home before it opens anything (packages/cli, exit 6); this is the check inside, for any other way in.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { NewerSchemaError, READABLE_SCHEMA_VERSION, SCHEMA_VERSION, initSchema } from "./schema.ts";

test("initSchema refuses a vault.db stamped newer than READABLE_SCHEMA_VERSION, and writes nothing", () => {
  const db = new Database(":memory:");
  initSchema(db);
  db.run("INSERT INTO schema_version (version, applied_at) VALUES (?, ?)", [READABLE_SCHEMA_VERSION + 1, new Date().toISOString()]);
  const rows = () => db.query("SELECT version, applied_at FROM schema_version ORDER BY version").all();
  const before = rows();
  expect(() => initSchema(db)).toThrow(NewerSchemaError);
  expect(rows()).toEqual(before);
  db.close();
});

test("initSchema still opens a vault.db at this SCHEMA_VERSION", () => {
  const db = new Database(":memory:");
  initSchema(db);
  expect(() => initSchema(db)).not.toThrow();
  db.close();
});

// T-460 made 33 the schema of the engine that writes compressed version bodies, readable one step ahead. Schema 34
// (T-643) reads those bodies and includes 33's change, so READABLE_SCHEMA_VERSION is SCHEMA_VERSION again and no
// version is "readable but newer" today. A vault stamped 33 is now older: it migrates on and gets 34's stamp beside its own.
test("a vault.db stamped 33 opens, migrates to SCHEMA_VERSION, keeps its 33 stamp, and a second open writes nothing", () => {
  expect(READABLE_SCHEMA_VERSION).toBe(SCHEMA_VERSION);
  const db = new Database(":memory:");
  initSchema(db);
  db.run("DELETE FROM schema_version WHERE version >= 33");
  db.run("INSERT INTO schema_version (version, applied_at) VALUES (?, ?)", [33, "2026-01-01T00:00:00.000Z"]);
  const rows = () => db.query("SELECT version, applied_at FROM schema_version ORDER BY version").all() as { version: number }[];
  expect(() => initSchema(db)).not.toThrow();
  const after = rows();
  expect(after.map((r) => r.version)).toContain(33);
  expect(Math.max(...after.map((r) => r.version))).toBe(SCHEMA_VERSION);
  expect(() => initSchema(db)).not.toThrow();
  expect(rows()).toEqual(after);
  db.close();
});
