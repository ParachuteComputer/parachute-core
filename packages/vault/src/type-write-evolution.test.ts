/**
 * T-581 end-to-end coverage on the vault server layer (MCP `generateScopedMcpTools` + REST `handleTags`):
 * - Owner `write` lossless cross-AI schema evolution across update, rename, merge, migrate, empty delete,
 *   lossless field type conversions, unused enum drop, `name` alias, and batch `types: [...]`.
 * - Destructive / lossy / security-fence actions stay admin, and `force: true` NEVER bypasses
 *   scoped-key / `private_tags` / `published` fences for non-admin (returns `insufficient_scope`).
 * - Shared-vault `member` and tag-scoped keys remain strictly blocked from all schema changes.
 */
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdirSync, rmSync, existsSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { CONFIG_DIR, writeVaultConfig } from "./config.ts";
import { getVaultStore, clearVaultStoreCache } from "./vault-store.ts";
import { generateScopedMcpTools } from "./mcp-tools.ts";
import { handleTags, TYPES_SPACE_REQUESTS, type TagScopeCtx } from "./routes.ts";
import type { AuthResult } from "./auth.ts";

let tmpHome: string;
let prevHome: string | undefined;

beforeEach(() => {
  tmpHome = join(tmpdir(), `vault-t581-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(join(tmpHome, "vault", "data"), { recursive: true });
  prevHome = process.env.PARACHUTE_HOME;
  process.env.PARACHUTE_HOME = tmpHome;
  clearVaultStoreCache();
});

afterEach(() => {
  clearVaultStoreCache();
  if (prevHome === undefined) delete process.env.PARACHUTE_HOME;
  else process.env.PARACHUTE_HOME = prevHome;
  if (existsSync(tmpHome)) rmSync(tmpHome, { recursive: true, force: true });
});

function seedVault(name: string, extra: Record<string, unknown> = {}): void {
  writeVaultConfig({ name, api_keys: [], created_at: new Date().toISOString(), ...extra } as any);
  getVaultStore(name);
}

function authFor(
  vaultName: string,
  opts: { verb?: "read" | "write" | "admin"; scopedTags?: string[] | null; member?: boolean; actor?: string; via?: string } = {},
): AuthResult {
  const verb = opts.verb ?? "write";
  const verbs = verb === "admin" ? ["read", "write", "admin"] : verb === "write" ? ["read", "write"] : ["read"];
  return {
    permission: "full",
    scopes: verbs.map((v) => `vault:${vaultName}:${v}`),
    legacyDerived: false,
    scoped_tags: opts.scopedTags ?? null,
    vault_name: null,
    caller_jti: null,
    actor: opts.actor ?? "owner-1",
    via: opts.via ?? "mcp",
    ...(opts.member ? { member: true } : {}),
  };
}

async function mcpCall(
  vaultName: string,
  auth: AuthResult,
  toolName: string,
  args: Record<string, unknown>,
): Promise<any> {
  const tools = await generateScopedMcpTools(vaultName, auth);
  const tool = tools.find((t) => t.name === toolName);
  if (!tool) throw new Error(`Tool not listed: ${toolName}`);
  return tool.execute(args);
}

describe("T-581 MCP manage-types: owner write evolution & security fences", () => {
  test("owner write performs rename, merge, migrate, lossless retype, unused enum drop, empty delete, name alias, and batch update", async () => {
    seedVault("v1");
    const store = getVaultStore("v1");
    const writer = authFor("v1", { verb: "write", actor: "owner-1", via: "key:claude" });

    // Seed a type created by a different AI / admin
    await store.upsertTagRecord("client", { kind: "type", description: "Old desc", fields: {} });
    await store.createNote("# Elena Ruiz", { path: "Clients/Elena Ruiz", tags: ["client"] });

    // Batch update via `types: [...]` using `name` alias
    const batch = await mcpCall("v1", writer, "manage-types", {
      types: [
        { name: "client", description: "People and companies we work with" },
        {
          name: "invoice",
          description: "Client invoices",
          fields: {
            client: { type: "string" },
            status: { type: "string", enum: ["draft", "sent", "paid", "void"] },
            amount: { type: "string" },
          },
        },
        { name: "unused_draft", description: "Temporary" },
      ],
    });
    expect(batch.updated).toBe(3);
    expect((await store.getTagRecord("client"))?.description).toBe("People and companies we work with");

    // Seed an invoice record
    await store.createNote("Invoice 1", {
      path: "Invoices/INV-1",
      tags: ["invoice"],
      metadata: { client: "Elena Ruiz", status: "sent", amount: "420" },
    });

    // Lossless retype string -> reference (with target_tags: ["client"])
    await mcpCall("v1", writer, "manage-types", {
      name: "invoice",
      fields: { client: { type: "reference", target_tags: ["client"] } },
    });
    expect((await store.getTagRecord("invoice"))?.fields?.client?.type).toBe("reference");

    // Drop unused enum value ("void" has 0 records)
    await mcpCall("v1", writer, "manage-types", {
      name: "invoice",
      fields: { status: { type: "string", enum: ["draft", "sent", "paid"] } },
    });
    expect((await store.getTagRecord("invoice"))?.fields?.status?.enum).toEqual(["draft", "sent", "paid"]);

    // Dropping in-use enum value ("sent") stays admin
    const usedEnum = await mcpCall("v1", writer, "manage-types", {
      name: "invoice",
      fields: { status: { type: "string", enum: ["draft", "paid"] } },
    }).catch((e) => e);
    expect(usedEnum.error_type).toBe("insufficient_scope");
    expect(usedEnum.message).toContain('"sent"');

    // Lossy retype string -> integer fails before migrate, then migrate -> retype succeeds!
    const lossy = await mcpCall("v1", writer, "manage-types", {
      name: "invoice",
      fields: { amount: { type: "integer" } },
    }).catch((e) => e);
    expect(lossy.error_type).toBe("insufficient_scope");
    expect(lossy.message).toContain('"420"');
    expect(lossy.message).toContain("migrate");

    const dry = await mcpCall("v1", writer, "manage-types", {
      action: "migrate",
      name: "invoice",
      field: "amount",
      transform: { kind: "to_int" },
    });
    expect(dry.applied).toBe(false);
    expect(dry.would_change).toBe(1);

    const applied = await mcpCall("v1", writer, "manage-types", {
      action: "migrate",
      name: "invoice",
      field: "amount",
      transform: { kind: "to_int" },
      apply: true,
    });
    expect(applied.applied).toBe(true);
    expect(applied.changed).toBe(1);

    await mcpCall("v1", writer, "manage-types", {
      name: "invoice",
      fields: { amount: { type: "integer" } },
    });
    expect((await store.getTagRecord("invoice"))?.fields?.amount?.type).toBe("integer");

    // Empty delete succeeds; non-empty delete stays admin
    const delEmpty = await mcpCall("v1", writer, "manage-types", { action: "delete", name: "unused_draft" });
    expect(delEmpty.deleted).toBe(true);
    const delNonEmpty = await mcpCall("v1", writer, "manage-types", { action: "delete", name: "invoice" }).catch((e) => e);
    expect(delNonEmpty.error_type).toBe("insufficient_scope");
    expect(delNonEmpty.message).toContain("record history");

    // Rename & merge succeed
    const ren = await mcpCall("v1", writer, "manage-types", { action: "rename", old_name: "invoice", new_name: "bill" });
    expect(ren.to ?? ren.new_name ?? ren.renamed).toBeTruthy();
    expect(await store.getTagRecord("bill")).not.toBeNull();
    await mcpCall("v1", writer, "manage-types", { name: "receipt", description: "Receipts" });
    const mrg = await mcpCall("v1", writer, "manage-types", { action: "merge", sources: ["receipt"], target: "bill" });
    expect(mrg.target ?? mrg.merged).toBeTruthy();
    expect(await store.getTagRecord("receipt")).toBeNull();

    // Prune stays admin
    const pr = await mcpCall("v1", writer, "manage-types", { action: "prune" }).catch((e) => e);
    expect(pr.error_type).toBe("insufficient_scope");
  });

  test("security fence: non-admin force: true NEVER bypasses private_tags, published, or scoped-key fences", async () => {
    seedVault("fenced", { private_tags: ["secret"] });
    // Seed a live scoped key in hub.db referencing "scoped_tag" (the exact source tag-change-guard reads).
    const { Database } = await import("bun:sqlite");
    const hubDbPath = join(CONFIG_DIR, "hub.db");
    const hadHubDb = existsSync(hubDbPath);
    const hubDb = new Database(hubDbPath);
    try {
      hubDb.exec(`
        CREATE TABLE IF NOT EXISTS keys (jti TEXT PRIMARY KEY, name TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS tokens (jti TEXT PRIMARY KEY, scopes TEXT, permissions TEXT, revoked_at TEXT, rotated_to TEXT, expires_at TEXT);
      `);
      hubDb.prepare("INSERT OR REPLACE INTO keys (jti, name) VALUES ('t581-j1', 'scoped-reader')").run();
      hubDb
        .prepare("INSERT OR REPLACE INTO tokens (jti, scopes, permissions, revoked_at, rotated_to, expires_at) VALUES ('t581-j1', 'vault:fenced:read', ?, NULL, NULL, '2099-01-01T00:00:00Z')")
        .run(JSON.stringify({ scoped_tags: ["scoped_tag"] }));
      hubDb.close();
      const store = getVaultStore("fenced");
      await store.upsertTagRecord("secret", { kind: "type" });
      await store.upsertTagRecord("scoped_tag", { kind: "type" });
      await store.upsertTagRecord("publish", { kind: "type" });
      await store.upsertTagRecord("other", { kind: "type" });

      const writer = authFor("fenced", { verb: "write" });
      const admin = authFor("fenced", { verb: "admin" });

      // Even with force: true, non-admin rename / merge / delete hitting a fence is refused with insufficient_scope
      for (const args of [
        { action: "rename", old_name: "secret", new_name: "public_thing", force: true },
        { action: "rename", old_name: "scoped_tag", new_name: "renamed_scoped", force: true },
        { action: "merge", sources: ["secret"], target: "other", force: true },
        { action: "delete", tag: "secret", force: true },
        { action: "delete", tag: "scoped_tag", force: true },
        { action: "rename", old_name: "publish", new_name: "pub2", force: true },
        { action: "update", tag: "other", parent_names: ["publish"], force: true },
      ]) {
        const err = await mcpCall("fenced", writer, "manage-types", args).catch((e) => e);
        expect(err.error_type, JSON.stringify(args)).toBe("insufficient_scope");
        expect(err.message, JSON.stringify(args)).toMatch(/admin/i);
      }

      // Confirm nothing was renamed/deleted
      expect(await store.getTagRecord("secret")).not.toBeNull();
      expect(await store.getTagRecord("scoped_tag")).not.toBeNull();

      // Admin with force: true CAN still cross the fence
      await mcpCall("fenced", admin, "manage-types", {
        action: "rename",
        old_name: "scoped_tag",
        new_name: "renamed_scoped",
        force: true,
      });
      expect(await store.getTagRecord("renamed_scoped")).not.toBeNull();
    } finally {
      if (!hadHubDb && existsSync(hubDbPath)) rmSync(hubDbPath, { force: true });
    }
  });

  test("a batch can't define a binding parent and hang the person's type under it in one call (T-581 review)", async () => {
    seedVault("batchparent");
    const store = getVaultStore("batchparent");
    await store.upsertTagRecord("task", { kind: "type" });
    await store.createNote("x", { path: "Tasks/1", tags: ["task"] }); // the person's record, not this writer's
    const writer = authFor("batchparent", { verb: "write" });
    const err = await mcpCall("batchparent", writer, "manage-types", {
      types: [
        { tag: "base", fields: { status: { type: "string", strict: true, default: "open" } } },
        { tag: "task", parent_names: ["base"] },
      ],
    }).catch((e) => e);
    expect(err.error_type).toBe("insufficient_scope");
    expect(err.index).toBe(1);
    expect(err.message).toMatch(/"base" as a parent of "task"/);
    expect((await store.getTagRecord("task"))?.parent_names ?? []).toEqual([]);
  });

  test("rename onto a parent's name, or a merge into a binding type, can't bind the person's records (T-581 review round 2)", async () => {
    seedVault("bindroutes");
    const store = getVaultStore("bindroutes");
    await store.upsertTagRecord("task", { kind: "type" });
    await store.createNote("x", { path: "Tasks/1", tags: ["task"] }); // the person's record, not this writer's
    const writer = authFor("bindroutes", { verb: "write" });
    await mcpCall("bindroutes", writer, "manage-types", { tag: "task", parent_names: ["ghost"] });
    await mcpCall("bindroutes", writer, "manage-types", { tag: "base2", fields: { status: { type: "string", strict: true, default: "open" } } });
    for (const args of [
      { action: "rename", old_name: "base2", new_name: "ghost" },
      { action: "merge", sources: ["task"], target: "base2" },
    ]) {
      const err = await mcpCall("bindroutes", writer, "manage-types", args).catch((e) => e);
      expect(err.error_type, JSON.stringify(args)).toBe("insufficient_scope");
    }
    // Schema 34: a parent a type names becomes a type itself (ensureParentType), so "ghost" exists, empty. The fence is
    // that it stays empty: base2's binding field didn't reach it, base2 is still there, and the person's record is
    // untouched.
    const ghost = await store.getTagRecord("ghost");
    expect(ghost?.fields ?? {}).toEqual({});
    expect(Object.keys((await store.getTagRecord("base2"))?.fields ?? {})).toEqual(["status"]);
    // and the empty parent can't be given a binding field directly either
    const direct = await mcpCall("bindroutes", writer, "manage-types", { tag: "ghost", fields: { status: { type: "string", strict: true, default: "open" } } }).catch((e) => e);
    expect(direct.error_type).toBe("insufficient_scope");
    expect((await store.getTagRecord("ghost"))?.fields ?? {}).toEqual({});
    expect((await store.getNoteByPath("Tasks/1"))?.tags).toEqual(["task"]);
  });

  test("a rename can't carry a binding sub-type under a name the person's type lists as its parent (T-581 review round 3)", async () => {
    seedVault("subrename");
    const store = getVaultStore("subrename");
    await store.upsertTagRecord("book", { kind: "type" });
    await store.createNote("x", { path: "Books/1", tags: ["book"] }); // the person's record, not this writer's
    const writer = authFor("subrename", { verb: "write", via: "key:claude" });
    await mcpCall("subrename", writer, "manage-types", { tag: "book", parent_names: ["shelf/x"] });
    await mcpCall("subrename", writer, "manage-types", { tag: "mine", description: "mine" });
    await mcpCall("subrename", writer, "manage-types", { tag: "mine/x", fields: { g: { type: "string", required: true } } });
    const err = await mcpCall("subrename", writer, "manage-types", { action: "rename", old_name: "mine", new_name: "shelf" }).catch((e) => e);
    expect(err.error_type).toBe("insufficient_scope");
    // Schema 34: "shelf/x", named as book's parent, is a type itself (ensureParentType), empty. The fence is that the
    // rename didn't carry mine/x's required field onto it: it stays empty and mine/x keeps its field.
    expect((await store.getTagRecord("shelf/x"))?.fields ?? {}).toEqual({});
    expect(Object.keys((await store.getTagRecord("mine/x"))?.fields ?? {})).toEqual(["g"]);
  });

  test("a write caller's migrate keeps the person's strict rules, over MCP and REST (T-581 review round 4)", async () => {
    seedVault("strictmig");
    const store = getVaultStore("strictmig");
    await store.upsertTagRecord("book", { kind: "type", fields: { status: { type: "string", enum: ["a", "b"], strict: true }, pages: { type: "integer", strict: true } } });
    await store.createNote("x", { path: "Books/1", tags: ["book"], metadata: { status: "a", pages: 3 } });
    const writer = authFor("strictmig", { verb: "write" });
    for (const args of [
      { action: "migrate", tag: "book", field: "status", transform: { kind: "remap", map: { a: "zzz" } }, apply: true },
      { action: "migrate", tag: "book", field: "pages", transform: { kind: "to_string" }, apply: true },
    ]) {
      const err = await mcpCall("strictmig", writer, "manage-types", args).catch((e) => e);
      expect(err instanceof Error, JSON.stringify(args)).toBe(true);
    }
    // a value the strict rule takes still migrates
    const ok = await mcpCall("strictmig", writer, "manage-types", { action: "migrate", tag: "book", field: "status", transform: { kind: "remap", map: { a: "b" } }, apply: true });
    expect(ok.applied).toBe(true);
    expect((await store.getNoteByPath("Books/1"))?.metadata).toEqual({ status: "b", pages: 3 });
  });

  test("member and tag-scoped write credentials remain blocked from all schema mutations", async () => {
    seedVault("shared");
    const store = getVaultStore("shared");
    await store.upsertTagRecord("book", { kind: "type", fields: { status: { type: "string" } } });

    const member = authFor("shared", { verb: "write", member: true, actor: "guest-1" });
    for (const args of [
      { tag: "book", description: "hijack" },
      { action: "rename", old_name: "book", new_name: "tome" },
      { action: "merge", sources: ["book"], target: "other" },
      { action: "delete", tag: "book" },
      { action: "migrate", tag: "book", field: "status", transform: { kind: "to_string" } },
    ]) {
      const err = await mcpCall("shared", member, "manage-types", args).catch((e) => e);
      expect(err.error_type, JSON.stringify(args)).toBe("insufficient_scope");
    }

    const scoped = authFor("shared", { verb: "write", scopedTags: ["book"] });
    for (const args of [
      { tag: "book", description: "scoped" },
      { action: "rename", old_name: "book", new_name: "tome" },
      { action: "delete", tag: "book" },
    ]) {
      const err = await mcpCall("shared", scoped, "manage-types", args).catch((e) => e);
      expect(err instanceof Error, JSON.stringify(args)).toBe(true);
    }
  });
});

describe("T-581 REST /api/types/*: owner write evolution & security fences", () => {
  const BASE = "http://localhost/api";

  function req(
    store: ReturnType<typeof getVaultStore>,
    method: string,
    sub: string,
    body?: unknown,
    opts: { typeWriteOnly?: boolean; vaultName?: string; member?: boolean; scoped?: string[] } = {},
  ) {
    const scope: TagScopeCtx = {
      allowed: opts.scoped ? new Set(opts.scoped) : null,
      raw: opts.scoped ?? null,
    };
    const [pathOnly] = sub.split("?");
    // Schema 34 (T-643): a request built for `/api/types…` is in the types space, as records-rest.ts marks it.
    const request = new Request(`${BASE}/types${sub}`, { method, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    TYPES_SPACE_REQUESTS.add(request);
    return handleTags(
      request,
      store,
      pathOnly!,
      scope,
      {
        actor: "owner-1",
        via: "api",
        member: opts.member === true,
        recordsDoor: true,
        typeWriteOnly: opts.typeWriteOnly ?? true,
      },
    );
  }

  test("an empty type the vault keeps for itself is not write's to delete (T-581 review round 5)", async () => {
    seedVault("resdel");
    const store = getVaultStore("resdel");
    await store.upsertTagRecord("applet", { kind: "type", fields: { a: { type: "string" } } });
    const res = await req(store, "DELETE", "/applet");
    expect(res.status).toBe(403);
    expect(await store.getTagRecord("applet")).not.toBeNull();
  });

  test("a write caller's REST migrate keeps the person's strict rules (T-581 review round 4)", async () => {
    seedVault("strictrest");
    const store = getVaultStore("strictrest");
    await store.upsertTagRecord("book", { kind: "type", fields: { pages: { type: "integer", strict: true } } });
    await store.createNote("x", { path: "Books/1", tags: ["book"], metadata: { pages: 3 } });
    const refused = await req(store, "POST", "/book/migrate", { field: "pages", transform: { kind: "to_string" }, apply: true }).catch((e) => e);
    expect(refused.status).toBe(422);
    expect((await refused.json()).error_type).toBe("schema_validation");
    expect((await store.getNoteByPath("Books/1"))?.metadata).toEqual({ pages: 3 });
    // an admin's migrate is unchanged: it writes through the strict field (and logs the bypass)
    const admin = await req(store, "POST", "/book/migrate", { field: "pages", transform: { kind: "to_string" }, apply: true }, { typeWriteOnly: false });
    expect(admin.status).toBe(200);
    expect((await store.getNoteByPath("Books/1"))?.metadata).toEqual({ pages: "3" });
  });

  test("owner write evolves types over REST /api/types/* and refuses fences even with ?force=true", async () => {
    seedVault("vrest", { private_tags: ["priv"] });
    const store = getVaultStore("vrest");
    await store.upsertTagRecord("priv", { kind: "type" });
    await store.upsertTagRecord("draft", { kind: "type", fields: { qty: { type: "string" } } });
    await store.createNote("x", { path: "Drafts/1", tags: ["draft"], metadata: { qty: "7" } });

    // Migrate dry-run + apply over REST
    const dry = await req(store, "POST", "/draft/migrate", { field: "qty", transform: { kind: "to_int" } });
    expect(dry.status).toBe(200);
    expect(((await dry.json()) as any).would_change).toBe(1);

    const app = await req(store, "POST", "/draft/migrate", { field: "qty", transform: { kind: "to_int" }, apply: true });
    expect(app.status).toBe(200);
    expect(((await app.json()) as any).changed).toBe(1);

    // Lossless retype after migrate
    expect((await req(store, "PUT", "/draft", { fields: { qty: { type: "integer" } } })).status).toBe(200);

    // Rename succeeds
    expect((await req(store, "POST", "/draft/rename", { new_name: "item" })).status).toBe(200);

    // Delete non-empty stays 403 insufficient_scope; empty delete succeeds
    const delFull = await req(store, "DELETE", "/item");
    expect(delFull.status).toBe(403);
    expect(((await delFull.json()) as any).error_type).toBe("insufficient_scope");

    expect((await req(store, "PUT", "/empty_type", { kind: "type" })).status).toBe(200);
    expect((await req(store, "DELETE", "/empty_type")).status).toBe(200);

    // Fence with ?force=true returns 403 insufficient_scope for non-admin
    const fencedRename = await req(store, "POST", "/priv/rename?force=true", { new_name: "pub" });
    expect(fencedRename.status).toBe(403);
    expect(((await fencedRename.json()) as any).error_type).toBe("insufficient_scope");

    const fencedDelete = await req(store, "DELETE", "/priv?force=true");
    expect(fencedDelete.status).toBe(403);
    expect(((await fencedDelete.json()) as any).error_type).toBe("insufficient_scope");

    // Member is 403 on every mutation
    expect((await req(store, "POST", "/item/rename", { new_name: "bad" }, { member: true })).status).toBe(403);
    expect((await req(store, "DELETE", "/item", undefined, { member: true })).status).toBe(403);
  });
});
