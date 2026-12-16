/**
 * T-700 K-8: a tag-scoped key on a box's vault door reaches only the tools core/src/mcp-scope.ts narrows (deny by
 * default), and no whole-vault tool, by its 0.9 name or its old one. Driven through the door itself
 * (handleScopedMcp: tools/list and tools/call as a client sends them), with the box's real wrappers.
 */
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdirSync, rmSync, existsSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { writeVaultConfig, readVaultConfig } from "./config.ts";
import { getVaultStore, clearVaultStoreCache, closeAllStores } from "./vault-store.ts";
import { handleScopedMcp } from "./mcp-http.ts";
import type { AuthResult } from "./auth.ts";

let tmpHome: string;
let prevHome: string | undefined;
const V = "scoped";

beforeEach(async () => {
  tmpHome = join(tmpdir(), `vault-scope-deny-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(join(tmpHome, "vault", "data"), { recursive: true });
  prevHome = process.env.PARACHUTE_HOME;
  process.env.PARACHUTE_HOME = tmpHome;
  clearVaultStoreCache();
  writeVaultConfig({ name: V, api_keys: [], created_at: new Date().toISOString(), description: "the owner's words" });
  const store = getVaultStore(V);
  await store.createNote("in scope", { path: "w", tags: ["work"] });
  await store.createNote("out of scope", { path: "h", tags: ["health"] });
});

afterEach(() => {
  closeAllStores();
  clearVaultStoreCache();
  if (prevHome === undefined) delete process.env.PARACHUTE_HOME;
  else process.env.PARACHUTE_HOME = prevHome;
  if (existsSync(tmpHome)) rmSync(tmpHome, { recursive: true, force: true });
});

/** An admin key narrowed to `work`: the widest a tag-scoped key gets. */
function scopedAdmin(scoped_tags: string[] | null = ["work"]): AuthResult {
  return {
    permission: "full",
    scopes: [`vault:${V}:read`, `vault:${V}:write`, `vault:${V}:admin`],
    legacyDerived: false,
    scoped_tags,
    vault_name: null,
    caller_jti: null,
    actor: "test",
    via: "api",
  } as AuthResult;
}

async function rpc(auth: AuthResult, method: string, params: Record<string, unknown>): Promise<any> {
  const req = new Request(`http://localhost:1940/vault/${V}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return (await (await handleScopedMcp(req, V, auth)).json()) as any;
}
const listed = async (auth: AuthResult) => ((await rpc(auth, "tools/list", {})).result.tools as { name: string }[]).map((t) => t.name);
const call = async (auth: AuthResult, name: string, args: Record<string, unknown>) =>
  (await rpc(auth, "tools/call", { name, arguments: args })).result as { isError?: boolean; structuredContent?: any };

describe("a tag-scoped key: deny by default (T-700 K-8)", () => {
  test("tools/list shows only the tools mcp-scope.ts narrows, and only the old names Prism lists", async () => {
    expect(await listed(scopedAdmin())).toEqual([
      "query-records", "create-record", "update-record", "delete-record", "list-types", "check-applet", "vault-info", "docs", "doctor",
      "read-attachment", "add-attachment", "attachment-url", "manage-types", "manage-keys",
      "query-notes", "create-note", "update-note", "delete-note", "list-tags", "find-path", "request-attachment-download",
    ]);
  });

  // Each whole-vault tool, by its 0.9 name and its old one: never runs for a tag-scoped key.
  const WHOLE_VAULT: Array<[string, Record<string, unknown>]> = [
    ["update-vault", { description: "a scoped key's words" }],
    ["prune-schema", { apply: true }],
    ["manage-types", { action: "prune", apply: true }],
    ["manage-types", { action: "promote", name: "work" }],
    ["manage-types", { action: "migrate", tag: "work", field: "f", transform: { kind: "to_string" }, apply: true }],
    ["manage-types", { action: "merge", kind: "relationship", sources: ["cites"], target: "refs" }],
  ];
  for (const [name, args] of WHOLE_VAULT) {
    test(`${name} ${JSON.stringify(args)} is refused`, async () => {
      const r = await call(scopedAdmin(), name, args);
      expect(r.isError).toBe(true);
      expect(["tag_scope_violation", "insufficient_scope"]).toContain(r.structuredContent.error_type); // a scope reason by either name, never a bare "unknown"
      // The same call from an unscoped admin isn't refused for its scope (the control: the refusal is the scope's).
      const control = await call(scopedAdmin(null), name, args);
      expect(["unknown_tool", "tag_scope_violation"]).not.toContain(control.structuredContent?.error_type);
    });
  }

  test("a refused call changed nothing: the description and the tag are as they were", async () => {
    await call(scopedAdmin(), "update-vault", { description: "a scoped key's words" });
    await call(scopedAdmin(), "manage-types", { action: "promote", name: "work" });
    expect(readVaultConfig(V)?.description).toBe("the owner's words");
    expect((await getVaultStore(V).getTagRecord("work"))?.kind).toBe("tag"); // a promoted tag reads back as a type, with no kind "tag"
  });

  // A tag outside the key's scope, by the 0.9 name and the old one.
  const OUTSIDE: Array<[string, Record<string, unknown>]> = [
    ["manage-types", { action: "delete", tag: "health" }],
    ["delete-tag", { tag: "health" }],
    ["manage-types", { action: "rename", old_name: "health", new_name: "work2" }],
    ["rename-tag", { old_name: "health", new_name: "work2" }],
    ["manage-types", { action: "merge", sources: ["health"], target: "work" }],
    ["merge-tags", { sources: ["health"], target: "work" }],
    ["manage-types", { action: "update", tag: "health", description: "x" }],
    ["update-tag", { tag: "health", description: "x" }],
  ];
  for (const [name, args] of OUTSIDE) {
    test(`${name} on a tag outside the scope is refused`, async () => {
      const r = await call(scopedAdmin(), name, args);
      expect(r.isError).toBe(true);
      expect(r.structuredContent.error_type).toBe("tag_scope_violation");
    });
  }

  test("an old name is unlisted but still callable, with its deprecation and only what the key may see", async () => {
    const r = await call(scopedAdmin(), "query-notes", {});
    expect(r.isError).toBeFalsy();
    const text = JSON.stringify(r);
    expect(text).toContain("in scope");
    expect(text).not.toContain("out of scope");
    const path = await call(scopedAdmin(), "find-path", { source: "w", target: "h" });
    expect(path.structuredContent?.deprecation?.tool ?? null).toBe(null); // null: no path to a note it can't see
    const doctor = await call(scopedAdmin(), "doctor", { deep: true });
    expect(doctor.isError).toBe(true);
  });

  test("promote-tag and migrate-field are never names of their own (manage-types folds them), scoped or not", async () => {
    for (const auth of [scopedAdmin(), scopedAdmin(null)]) {
      for (const name of ["promote-tag", "migrate-field"]) {
        expect((await call(auth, name, { tag: "work" })).structuredContent.error_type).toBe("unknown_tool");
      }
    }
  });

  test("an unlisted old name is still callable, and says what replaces it", async () => {
    const admin = scopedAdmin(null);
    expect(await listed(admin)).not.toContain("prune-schema");
    const r = await call(admin, "prune-schema", {});
    expect(r.isError).toBeFalsy();
    expect(JSON.parse((r as any).content[0].text).deprecation).toEqual({ tool: "prune-schema", use: 'manage-types {action: "prune"}', removed_in: "1.0" });
  });

  test("a skills pin alone is not held to the tag-scoped set", async () => {
    const pinned = { ...scopedAdmin(null), skills_pin: "none" } as AuthResult;
    expect(await listed(pinned)).toContain("update-vault");
  });
});
