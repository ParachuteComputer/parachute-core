/**
 * A type an AI made over MCP before its door named the key (T-476 picks; type-write.ts madeBeforeKeysWereNamed):
 * Parachute Cloud stamped every OAuth app's writes `mcp`, and the same AI now writes as `key:<id>`. It may still add
 * fields to that type that bind its records (required, strict, indexed); nobody else gains that. Since 11-30 any
 * write caller may add a plain field to any type (type-write.test.ts).
 */
import { describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { SqliteStore } from "./store.js";
import { writeTypeProblem } from "./type-write.js";

function vaultWith(createdBy: string, createdVia: string) {
  const db = new Database(":memory:");
  new SqliteStore(db);
  db.prepare("INSERT INTO types (name, fields, origin, hidden, created_by, created_via) VALUES ('session', '{\"date\":{\"type\":\"string\"}}', 'user', 0, ?, ?)").run(createdBy, createdVia);
  return db;
}
const addField = { fields: { done: { type: "boolean", required: true } } };

describe("a type made over MCP before keys were named", () => {
  it("the same person's key may add a field", () => {
    expect(writeTypeProblem(vaultWith("u1", "mcp"), "session", addField, { by: "u1", via: "key:3f2a" }, false)).toBeNull();
  });
  it("another person's key may not", () => {
    expect(writeTypeProblem(vaultWith("u1", "mcp"), "session", addField, { by: "u2", via: "key:3f2a" }, false)?.needsAdmin).toBe(true);
  });
  it("a type made through REST, or by another key, stays its writer's", () => {
    expect(writeTypeProblem(vaultWith("u1", "api"), "session", addField, { by: "u1", via: "key:3f2a" }, false)?.needsAdmin).toBe(true);
    expect(writeTypeProblem(vaultWith("u1", "key:other"), "session", addField, { by: "u1", via: "key:3f2a" }, false)?.needsAdmin).toBe(true);
  });
  it("a channel writer gains nothing from it", () => {
    expect(writeTypeProblem(vaultWith("u1", "key:3f2a"), "session", addField, { by: "u1", via: "mcp" }, false)?.needsAdmin).toBe(true);
  });
});
