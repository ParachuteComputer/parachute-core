// The tag-attenuation rule for the mint endpoint (fix 13) and the key allowlist (fix 14): a security check whose
// edge cases are the point. The endpoint-level behaviour is covered black-box by parachute-core's
// contracts/suites/safety (mint-attenuation, permissions-fail-closed).
import { describe, expect, test } from "bun:test";
import { bearerPermissionsProblem, scopedAdminProblem, scopedTagsWiderThanMinter, skillsPinProblem, skillsPinWiderThanMinter, unknownPermissionKeys } from "../permissions-claim.ts";

describe("unknownPermissionKeys", () => {
  test("scoped_tags, principal_pubkey and skills_pin are known", () => {
    expect(unknownPermissionKeys({ scoped_tags: ["a"], principal_pubkey: "x", skills_pin: "none" })).toEqual([]);
    expect(unknownPermissionKeys({ vault: {}, write_tags: [], scoped_tags: ["a"] })).toEqual(["vault", "write_tags"]);
  });
});

describe("bearerPermissionsProblem", () => {
  test("a minting pass with unknown or malformed permissions can't mint", () => {
    expect(bearerPermissionsProblem(undefined)).toBeNull();
    expect(bearerPermissionsProblem({ scoped_tags: ["a"], principal_pubkey: "x" })).toBeNull();
    expect(bearerPermissionsProblem({ write_tags: ["a"] })).toContain("write_tags");
    expect(bearerPermissionsProblem("scoped")).toContain("malformed");
    expect(bearerPermissionsProblem([])).toContain("malformed");
  });
});

describe("scopedTagsWiderThanMinter", () => {
  test("an unscoped minter may ask for any tags, or none", () => {
    expect(scopedTagsWiderThanMinter(undefined, undefined)).toBeNull();
    expect(scopedTagsWiderThanMinter({}, { scoped_tags: ["x"] })).toBeNull();
    expect(scopedTagsWiderThanMinter({ scoped_tags: null }, undefined)).toBeNull();
    expect(scopedTagsWiderThanMinter({ principal_pubkey: "ab" }, undefined)).toBeNull();
  });

  test("a scoped minter may ask for its own tags or tags under them", () => {
    expect(scopedTagsWiderThanMinter({ scoped_tags: ["health"] }, { scoped_tags: ["health"] })).toBeNull();
    expect(scopedTagsWiderThanMinter({ scoped_tags: ["health", "work"] }, { scoped_tags: ["health/food", "work"] })).toBeNull();
  });

  test("a scoped minter may not ask for no tags, other tags, or a name that only starts the same", () => {
    const minter = { scoped_tags: ["health"] };
    expect(scopedTagsWiderThanMinter(minter, undefined)).toContain("only mint passes limited to those tags");
    expect(scopedTagsWiderThanMinter(minter, { scoped_tags: [] })).not.toBeNull();
    expect(scopedTagsWiderThanMinter(minter, { scoped_tags: null })).not.toBeNull();
    expect(scopedTagsWiderThanMinter(minter, { scoped_tags: ["work"] })).toContain('"work"');
    expect(scopedTagsWiderThanMinter(minter, { scoped_tags: ["health", "work"] })).toContain('"work"');
    expect(scopedTagsWiderThanMinter(minter, { scoped_tags: ["healthy"] })).toContain('"healthy"');
    expect(scopedTagsWiderThanMinter(minter, { scoped_tags: [5] })).not.toBeNull();
  });

  test("a minter whose own tags are malformed may mint nothing tag-limited or not", () => {
    for (const bad of ["health", [], [""], [5], {}]) {
      expect(scopedTagsWiderThanMinter({ scoped_tags: bad }, { scoped_tags: ["health"] })).toContain("malformed");
    }
  });
});

describe("scopedAdminProblem (scope gap 4)", () => {
  test("a tag limit with vault admin is refused, named or broad; read, write and an empty limit are not", () => {
    const tags = { scoped_tags: ["health"] };
    expect(scopedAdminProblem(["vault:default:read", "vault:default:write", "vault:default:admin"], tags)).toContain("vault:default:admin");
    expect(scopedAdminProblem(["vault:admin"], tags)).toContain("vault:admin");
    expect(scopedAdminProblem(["vault:default:read", "vault:default:write"], tags)).toBeNull();
    expect(scopedAdminProblem(["vault:default:admin"], undefined)).toBeNull();
    expect(scopedAdminProblem(["vault:default:admin"], { scoped_tags: [] })).toBeNull();
    expect(scopedAdminProblem(["parachute:host:admin"], tags)).toBeNull();
  });
});

describe("skills_pin validation and attenuation (T-641 K2)", () => {
  const hashA = "a".repeat(64);
  const hashB = "b".repeat(64);

  test("skillsPinProblem accepts absent, none, and 64 lowercase hex; rejects malformed values", () => {
    expect(skillsPinProblem(undefined)).toBeNull();
    expect(skillsPinProblem({})).toBeNull();
    const one = ["vault:shared:read", "vault:shared:write"];
    expect(skillsPinProblem({ skills_pin: "none" }, one)).toBeNull();
    expect(skillsPinProblem({ skills_pin: hashA }, one)).toBeNull();
    // A pin is one vault's revision: a pass that reaches more than one vault, or every vault, can't carry it.
    expect(skillsPinProblem({ skills_pin: hashA }, ["vault:shared:read", "vault:mine:read"])).toContain("exactly one vault");
    expect(skillsPinProblem({ skills_pin: hashA }, ["vault:read"])).toContain("exactly one vault");
    expect(skillsPinProblem({ skills_pin: "none" }, [])).toContain("exactly one vault");
    for (const bad of [null, "", "NONE", "A".repeat(64), "a".repeat(63), "z".repeat(64), 42, [], {}]) {
      expect(skillsPinProblem({ skills_pin: bad })).not.toBeNull();
    }
  });

  test("skillsPinWiderThanMinter prevents widening a pinned pass", () => {
    expect(skillsPinWiderThanMinter(undefined, undefined)).toBeNull();
    expect(skillsPinWiderThanMinter(undefined, { skills_pin: "none" })).toBeNull();
    expect(skillsPinWiderThanMinter(undefined, { skills_pin: hashA })).toBeNull();

    expect(skillsPinWiderThanMinter({ skills_pin: hashA }, { skills_pin: hashA })).toBeNull();
    expect(skillsPinWiderThanMinter({ skills_pin: hashA }, { skills_pin: "none" })).toBeNull();
    expect(skillsPinWiderThanMinter({ skills_pin: hashA }, undefined)).not.toBeNull();
    expect(skillsPinWiderThanMinter({ skills_pin: hashA }, { skills_pin: hashB })).not.toBeNull();

    expect(skillsPinWiderThanMinter({ skills_pin: "none" }, { skills_pin: "none" })).toBeNull();
    expect(skillsPinWiderThanMinter({ skills_pin: "none" }, undefined)).not.toBeNull();
    expect(skillsPinWiderThanMinter({ skills_pin: "none" }, { skills_pin: hashA })).not.toBeNull();

    expect(skillsPinWiderThanMinter({ skills_pin: "bad" }, { skills_pin: "none" })).toContain("malformed");
  });
});
