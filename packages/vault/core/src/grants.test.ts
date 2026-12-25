// The grant rules a vault holds itself (docs/SPEC-1.0-grants.md, first slice). The door contracts
// (contracts/suites/door/typed-keys.test.ts) hold what a key can reach; these hold what the door can't show from
// outside, because the hub refuses a revoked token before the vault sees it: an ended grant stays ended, a date ends
// it, an id is never reused, and a grant the vault can't hold is refused rather than read around.
import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, it } from "bun:test";
import { checkDoorGrant, endGrant, fileDoorGrant, getGrant, grantNeeds, grantReach, grantState, grantView, listGrants, showGrant } from "./grants.ts";

const now = new Date("2026-11-21T12:00:00Z");
const later = (days: number) => new Date(now.getTime() + days * 86_400_000).toISOString();
let db: Database;
beforeEach(() => {
  db = new Database(":memory:");
});

const recipes = { grantee: "key:claude", types: { recipe: ["read", "create", "update", "delete"] }, expires_at: later(30) };

describe("a door grant", () => {
  it("with folders this version can't read is never served, and can still be listed and ended", () => {
    fileDoorGrant(db, "claude", { ...recipes, paths: ["Todo/"] }, now);
    fileDoorGrant(db, "other", recipes, now);
    db.prepare("UPDATE grants SET paths = '{\"later\":true}' WHERE id = 'claude'").run();
    expect(() => getGrant(db, "claude")).toThrow("can't be read");
    expect(listGrants(db).map((g) => [g.id, g.paths])).toEqual([["claude", []], ["other", null]]);
    expect(showGrant(db, "claude")?.paths).toEqual([]);
    expect(fileDoorGrant(db, "claude", recipes, now)).toBe("taken");
    expect(endGrant(db, "claude", now)?.revoked_at).toBe(now.toISOString());
    expect(listGrants(db)[0]!.revoked_at).toBe(now.toISOString());
  });

  it("with no types is never served: an empty list of types reads as no limit further on", () => {
    fileDoorGrant(db, "claude", { ...recipes, paths: ["Todo/"] }, now);
    for (const bad of ["{}", "[]", "null", '"recipe"']) {
      db.prepare("UPDATE grants SET types = ? WHERE id = 'claude'").run(bad);
      expect(() => getGrant(db, "claude"), bad).toThrow("can't be read");
      expect(listGrants(db).map((g) => [g.id, g.types]), bad).toEqual([["claude", {}]]);
    }
    expect(endGrant(db, "claude", now)?.revoked_at).toBe(now.toISOString());
  });

  it("keeps every type it was given, whatever a plain object makes of the name", () => {
    const types = { ["__proto__"]: ["read"], constructor: ["read"], toString: ["read"] } as Record<string, string[]>;
    fileDoorGrant(db, "claude", { ...recipes, types }, now);
    expect(grantReach(getGrant(db, "claude")!).types.sort()).toEqual(["__proto__", "constructor", "toString"]);
  });

  it("is in force when filed, ends by revoke for good, and by its date", () => {
    expect(fileDoorGrant(db, "claude", recipes, now)).toBe("filed");
    expect(grantState(getGrant(db, "claude")!, now)).toBe("in_force");
    expect(grantState(getGrant(db, "claude")!, new Date(Date.parse(later(31))))).toBe("expired");
    expect(endGrant(db, "claude", now)?.revoked_at).toBe(now.toISOString());
    expect(grantState(getGrant(db, "claude")!, now)).toBe("revoked");
    // Filed again, the ended id doesn't come back.
    expect(fileDoorGrant(db, "claude", recipes, now)).toBe("taken");
    expect(grantState(getGrant(db, "claude")!, now)).toBe("revoked");
    // Nothing is deleted.
    expect(listGrants(db).map((g) => g.id)).toEqual(["claude"]);
  });

  it("is one grant per id: the same content again is a no-op, other content is refused", () => {
    expect(fileDoorGrant(db, "claude", recipes, now)).toBe("filed");
    expect(fileDoorGrant(db, "claude", recipes, now)).toBe("same");
    expect(fileDoorGrant(db, "claude", { ...recipes, types: { recipe: ["read"], journal: ["read"] } }, now)).toBe("taken");
    expect(getGrant(db, "claude")!.types).toEqual({ recipe: ["read", "create", "update", "delete"] });
  });

  it("reaches its types, and writes only when it can", () => {
    fileDoorGrant(db, "reader", { ...recipes, grantee: "key:reader", types: { recipe: ["read"] } }, now);
    expect(grantReach(getGrant(db, "reader")!)).toEqual({ types: ["recipe"], paths: null, write: false });
    fileDoorGrant(db, "claude", recipes, now);
    expect(grantReach(getGrant(db, "claude")!)).toEqual({ types: ["recipe"], paths: null, write: true });
  });

  it("keeps its folders in their order, says it needs them, and is another grant with others or none", () => {
    const g = { ...recipes, paths: ["Todo/", "Archive/"] };
    expect(fileDoorGrant(db, "claude", g, now)).toBe("filed");
    expect(fileDoorGrant(db, "claude", g, now)).toBe("same");
    for (const other of [recipes, { ...g, paths: ["Todo/"] }, { ...g, paths: ["Archive/", "Todo/"] }]) expect(fileDoorGrant(db, "claude", other, now)).toBe("taken");
    const held = getGrant(db, "claude")!;
    expect(grantReach(held).paths).toEqual(["Todo/", "Archive/"]);
    expect(grantNeeds(held)).toEqual(["paths"]);
    expect(grantView(held).paths).toEqual(["Todo/", "Archive/"]);
    fileDoorGrant(db, "whole", { ...recipes, grantee: "key:whole" }, now);
    expect(grantNeeds(getGrant(db, "whole")!)).toEqual([]);
    expect("paths" in grantView(getGrant(db, "whole")!)).toBe(false);
  });

  it("files into a table made before folders, and never reads folders it can't make out as none", () => {
    db.exec("CREATE TABLE grants (id TEXT PRIMARY KEY, origin TEXT NOT NULL, grantee TEXT NOT NULL, by_kind TEXT NOT NULL, types TEXT NOT NULL, deny TEXT NOT NULL DEFAULT '[]', expires_at TEXT NOT NULL, revoked_at TEXT, created_at TEXT NOT NULL)");
    db.prepare("INSERT INTO grants VALUES ('old', 'door', 'key:old', 'signer', '{\"recipe\":[\"read\"]}', '[]', ?, NULL, ?)").run(later(9), later(-1));
    expect(getGrant(db, "old")!.paths).toBeNull();
    expect(fileDoorGrant(db, "claude", { ...recipes, paths: ["Todo/"] }, now)).toBe("filed");
    expect(getGrant(db, "old")!.paths).toBeNull();
    for (const bad of ["[]", '"Todo/"', '["Todo"]', "{", '["Parachute/"]']) {
      db.prepare("UPDATE grants SET paths = ? WHERE id = 'claude'").run(bad);
      expect(() => getGrant(db, "claude"), bad).toThrow();
    }
  });

  it("is unknown on a vault that never filed one", () => {
    expect(getGrant(db, "claude")).toBeNull();
    expect(endGrant(db, "claude", now)).toBeNull();
  });
});

describe("what a vault refuses to file", () => {
  const problem = (id: string, body: unknown) => {
    const r = checkDoorGrant(id, body, now);
    return "problem" in r ? r.problem : null;
  };
  it("takes a grant it can hold", () => {
    expect(problem("claude", recipes)).toBeNull();
    expect(problem("claude", { ...recipes, types: { recipe: ["read"], cook_log: ["read"] } })).toBeNull();
  });
  it("refuses folders that can't be held", () => {
    expect(problem("claude", { ...recipes, paths: ["Todo/"] })).toBeNull();
    for (const paths of [[], null, "Todo/", ["Todo"], ["Applets/"]]) expect(problem("claude", { ...recipes, paths })).toStartWith("paths: ");
  });
  it("refuses an unknown field, never reading around it", () => {
    expect(problem("claude", { ...recipes, deny: ["private"] })).toContain("unknown field");
  });
  it("refuses verbs it doesn't hold yet, mixed verbs, every record, and no types", () => {
    expect(problem("claude", { ...recipes, types: { recipe: ["create"] } })).toContain("read");
    expect(problem("claude", { ...recipes, types: { recipe: ["read", "admin"] } })).toContain("verbs");
    expect(problem("claude", { ...recipes, types: { recipe: ["read"], journal: ["read", "create", "update", "delete"] } })).toContain("same verbs");
    expect(problem("claude", { ...recipes, types: { "*": ["read"] } })).toContain("can't be granted");
    expect(problem("claude", { ...recipes, types: {} })).toContain("types");
    expect(problem("claude", { ...recipes, types: { ["__proto__"]: ["read"] }, paths: ["Todo/"] })).toContain("can't be granted");
  });
  it("refuses a date past, or more than 366 days out, and a bad id", () => {
    expect(problem("claude", { ...recipes, expires_at: later(-1) })).toContain("future");
    expect(problem("claude", { ...recipes, expires_at: later(367) })).toContain("366");
    expect(problem("has space", recipes)).toContain("id");
  });
});
