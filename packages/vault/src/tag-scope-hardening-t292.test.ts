/**
 * T-292 regression tests for tag-scope & private-tag access hardening.
 *
 * Covers the 5 still-open fixable gaps identified in the T-292 audit of G1–G6
 * and the 13 read-side leakage gaps, plus defense-in-depth parity checks:
 *   - G1 (residual): `/vault/:name/view/:idOrPath` requires `vault:<name>:read`
 *     (a valid JWT without a read verb cannot view unpublished notes).
 *   - G6 (residual): `boxTagHolders` includes live in-force `DoorGrant` rows
 *     from the vault's `grants` table so tag/type rename, merge, delete, and
 *     re-parent are guarded without `force` over REST and MCP.
 *   - R4: `order_by=link_count` sorts by visible-only link degree under tag
 *     scope (matching `include_link_count`) over REST and MCP.
 *   - R6: `GET /api/tags/:name/effective` and `GET /api/types/:name/effective`
 *     filter `indexed_fields` to in-scope declarers only.
 *   - R7: single-tag and single-type detail counts scrub `private_tags` across
 *     `GET /api/tags/:name`, `GET /api/tags?tag=:name`, `GET /api/types/:name`,
 *     `GET /api/types?tag=:name`, and MCP `list-tags` / `list-types`.
 *   - R8 (defense-in-depth): MCP `find-path` and `query-notes { path_between }`
 *     answer identically (`null`) for missing vs hidden notes.
 */
import { describe, test, expect, beforeAll, beforeEach, afterEach, afterAll } from "bun:test";
import { existsSync, mkdirSync, rmSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { generateKeyPair, exportJWK, SignJWT } from "jose";
import { Database } from "bun:sqlite";
import { fileDoorGrant, endGrant } from "../core/src/grants.ts";

const testDir = join(
  tmpdir(),
  `vault-t292-hardening-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);
const prevEnv = {
  PARACHUTE_HOME: process.env.PARACHUTE_HOME,
  PARACHUTE_HUB_ORIGIN: process.env.PARACHUTE_HUB_ORIGIN,
  PARACHUTE_HUB_JWKS_ORIGIN: process.env.PARACHUTE_HUB_JWKS_ORIGIN,
};
process.env.PARACHUTE_HOME = testDir;

const { route } = await import("./routing.ts");
const { writeVaultConfig } = await import("./config.ts");
const { clearVaultStoreCache, getVaultStore } = await import("./vault-store.ts");
const { resetJwksCache, resetRevocationCache } = await import("./hub-jwt.ts");
const { liveGrantHolders } = await import("./tag-change-guard.ts");
const { generateScopedMcpTools } = await import("./mcp-tools.ts");
import type { AuthResult } from "./auth.ts";

let hubServer: ReturnType<typeof Bun.serve>;
let signingKey: CryptoKey;
let publicJwk: Record<string, unknown>;
const KID = "t292-k1";

async function mintJwt(opts: {
  vaultName: string;
  scopes: string[];
  scopedTags?: string[];
  grant?: string;
}): Promise<string> {
  const iat = Math.floor(Date.now() / 1000);
  const payload: Record<string, unknown> = {
    scope: opts.scopes.join(" "),
    client_id: "t292-test",
  };
  const perms: Record<string, unknown> = {};
  if (opts.scopedTags && opts.scopedTags.length > 0) perms.scoped_tags = opts.scopedTags;
  if (opts.grant) perms.grant = opts.grant;
  if (Object.keys(perms).length > 0) payload.permissions = perms;
  return await new SignJWT(payload)
    .setProtectedHeader({ alg: "RS256", kid: KID })
    .setIssuer(`http://127.0.0.1:${hubServer.port}`)
    .setSubject("t292-user")
    .setAudience(`vault.${opts.vaultName}`)
    .setIssuedAt(iat)
    .setExpirationTime(iat + 120)
    .setJti(`jti-${Math.random().toString(36).slice(2)}`)
    .sign(signingKey);
}

function makeAuth(vaultName: string, scopes: string[], scopedTags: string[] | null): AuthResult {
  return {
    permission: scopes.some((s) => s.endsWith(":admin") || s.endsWith(":write")) ? "full" : "read",
    scopes,
    legacyDerived: false,
    scoped_tags: scopedTags,
    vault_name: vaultName,
    caller_jti: null,
    actor: "t292-user",
    via: "api",
  } as AuthResult;
}

function createVault(name: string, extra?: { private_tags?: string[] }): void {
  writeVaultConfig({
    name,
    api_keys: [],
    created_at: new Date().toISOString(),
    ...(extra?.private_tags ? { private_tags: extra.private_tags } : {}),
  });
}

function reqFor(method: string, path: string, token?: string, body?: unknown): Request {
  const headers: Record<string, string> = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  return new Request(`http://localhost:1940${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function callRoute(method: string, path: string, token?: string, body?: unknown) {
  const req = reqFor(method, path, token, body);
  const res = await route(req, new URL(req.url).pathname);
  const text = await res.text();
  let parsed: any = text;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    // HTML / plain text
  }
  return { status: res.status, text, body: parsed };
}

beforeAll(async () => {
  const kp = await generateKeyPair("RS256");
  signingKey = kp.privateKey;
  publicJwk = { ...(await exportJWK(kp.publicKey)), kid: KID, alg: "RS256", use: "sig" };
  hubServer = Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/.well-known/jwks.json") {
        return Response.json({ keys: [publicJwk] });
      }
      if (url.pathname === "/.well-known/parachute-revocation.json") {
        return Response.json({ generated_at: new Date().toISOString(), jtis: [] });
      }
      return new Response("Not Found", { status: 404 });
    },
  });
  const origin = `http://127.0.0.1:${hubServer.port}`;
  process.env.PARACHUTE_HUB_ORIGIN = origin;
  process.env.PARACHUTE_HUB_JWKS_ORIGIN = origin;
  resetJwksCache();
  resetRevocationCache();
});

beforeEach(() => {
  clearVaultStoreCache();
  if (existsSync(testDir)) rmSync(testDir, { recursive: true, force: true });
  mkdirSync(join(testDir, "vault", "data"), { recursive: true });
});

afterEach(() => {
  clearVaultStoreCache();
});

afterAll(() => {
  hubServer?.stop(true);
  clearVaultStoreCache();
  resetJwksCache();
  resetRevocationCache();
  for (const [k, v] of Object.entries(prevEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  if (existsSync(testDir)) rmSync(testDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// G1 (residual): /view/ must require vault:<name>:read, not just any valid JWT
// ---------------------------------------------------------------------------
describe("G1 (residual): /view/ refuses credentials that lack vault read scope", () => {
  const V = "viewg1";

  test("valid JWT with scope=openid (no vault read verb) gets 404 on unpublished note", async () => {
    createVault(V);
    const store = getVaultStore(V);
    const secret = await store.createNote("top secret journal text", { path: "Private/Diary", tags: ["diary"] });
    const pub = await store.createNote("public hello world", { path: "Public/Hello", tags: ["publish"] });

    const openidOnly = await mintJwt({ vaultName: V, scopes: ["openid"] });
    const migrateOnly = await mintJwt({ vaultName: V, scopes: [`vault:${V}:migrate`] });
    const reader = await mintJwt({ vaultName: V, scopes: [`vault:${V}:read`] });

    for (const token of [openidOnly, migrateOnly]) {
      const rId = await callRoute("GET", `/vault/${V}/view/${secret.id}`, token);
      expect(rId.status).toBe(404);
      expect(rId.text).not.toContain("top secret journal text");

      const rPath = await callRoute("GET", `/vault/${V}/view/Private/Diary`, token);
      expect(rPath.status).toBe(404);
      expect(rPath.text).not.toContain("top secret journal text");

      // Published notes are still viewable (same as unauthenticated).
      const rPub = await callRoute("GET", `/vault/${V}/view/${pub.id}`, token);
      expect(rPub.status).toBe(200);
      expect(rPub.text).toContain("public hello world");
    }

    // Positive control: a credential with vault:<name>:read sees the unpublished note.
    const rRead = await callRoute("GET", `/vault/${V}/view/${secret.id}`, reader);
    expect(rRead.status).toBe(200);
    expect(rRead.text).toContain("top secret journal text");
  });
});

// ---------------------------------------------------------------------------
// G6 (residual): tag-change guard reads live DoorGrant rows in vault.db
// ---------------------------------------------------------------------------
describe("G6 (residual): tag/type change guard protects live DoorGrant rows", () => {
  const V = "grantsg6";

  test("a live grant whose types can't be read is said to be unreadable, not to hold nothing", () => {
    const db = new Database(":memory:");
    fileDoorGrant(db, "g1", { grantee: "key:ai", types: { recipe: ["read"] }, expires_at: new Date(Date.now() + 86_400_000).toISOString() });
    expect(liveGrantHolders(db)).toEqual([{ name: "ai", tags: ["recipe"] }]);
    for (const bad of ["null", "{", "{}"]) {
      db.prepare("UPDATE grants SET types = ?").run(bad);
      expect(liveGrantHolders(db), bad).toHaveProperty("unreadable");
    }
    endGrant(db, "g1");
    expect(liveGrantHolders(db)).toEqual([]);
  });

  test("REST & MCP refuse rename, merge, delete, and reparent of a granted type without force", async () => {
    createVault(V);
    const store = getVaultStore(V);
    await store.upsertTagRecord("recipe", { fields: { servings: { type: "number" } } });
    await store.upsertTagRecord("other", { fields: { note: { type: "string" } } });
    await store.upsertTagRecord("recipe/baking", { parent_names: ["recipe"] });
    await store.createNote("sourdough", { path: "Recipes/Bread", tags: ["recipe"] });
    await store.createNote("croissant", { path: "Recipes/Croissant", tags: ["recipe/baking"] });
    await store.createNote("misc", { path: "Other/Note", tags: ["other"] });

    const future = new Date(Date.now() + 7 * 86_400_000).toISOString();
    expect(
      fileDoorGrant(store.db, "g-recipe-1", {
        grantee: "key:ai-recipe",
        types: { recipe: ["read"] },
        expires_at: future,
      }),
    ).toBe("filed");

    const admin = await mintJwt({ vaultName: V, scopes: [`vault:${V}:admin`] });
    const writer = await mintJwt({ vaultName: V, scopes: [`vault:${V}:write`] });

    // REST /api/types: rename, merge (source & target), delete, reparent
    const rRename = await callRoute("POST", `/vault/${V}/api/types/recipe/rename`, admin, { new_name: "dish" });
    expect(rRename.status).toBe(409);
    expect(rRename.body.error_type).toBe("tag_in_use");
    expect(rRename.body.keys).toContain("ai-recipe");
    expect(rRename.body.keys).not.toContain("g-recipe-1");

    const rMergeSrc = await callRoute("POST", `/vault/${V}/api/types/merge`, admin, { sources: ["recipe"], target: "other" });
    expect(rMergeSrc.status).toBe(409);
    expect(rMergeSrc.body.keys).toContain("ai-recipe");

    const rMergeTgt = await callRoute("POST", `/vault/${V}/api/types/merge`, admin, { sources: ["other"], target: "recipe" });
    expect(rMergeTgt.status).toBe(409);
    expect(rMergeTgt.body.keys).toContain("ai-recipe");

    const rDel = await callRoute("DELETE", `/vault/${V}/api/types/recipe`, admin);
    expect(rDel.status).toBe(409);
    expect(rDel.body.keys).toContain("ai-recipe");

    const rReparent = await callRoute("PUT", `/vault/${V}/api/types/other`, admin, { parent_names: ["recipe"] });
    expect(rReparent.status).toBe(409);
    expect(rReparent.body.keys).toContain("ai-recipe");

    // Subtype under the granted type is also guarded.
    const rSubDel = await callRoute("DELETE", `/vault/${V}/api/types/${encodeURIComponent("recipe/baking")}`, admin);
    expect(rSubDel.status).toBe(409);
    expect(rSubDel.body.keys).toContain("ai-recipe");

    // Write-only caller cannot bypass with force=true (403 insufficient_scope).
    const rWriterForce = await callRoute("POST", `/vault/${V}/api/types/recipe/rename?force=true`, writer, { new_name: "dish" });
    expect(rWriterForce.status).toBe(403);
    expect(rWriterForce.body.error_type).toBe("insufficient_scope");

    // MCP admin rename without force is also refused naming ai-recipe (both rename-tag and manage-types).
    const mcpAdminTools = generateScopedMcpTools(V, makeAuth(V, [`vault:${V}:admin`], null));
    const renameTool = mcpAdminTools.find((t) => t.name === "rename-tag")!;
    await expect(renameTool.execute({ old_name: "recipe", new_name: "dish" })).rejects.toThrow(/ai-recipe/);
    const manageTypes = mcpAdminTools.find((t) => t.name === "manage-types")!;
    await expect(
      manageTypes.execute({ action: "rename", old_name: "recipe", new_name: "dish" }),
    ).rejects.toThrow(/ai-recipe/);

    // Ending the grant lifts the guard (revoked grant no longer blocks without force).
    endGrant(store.db, "g-recipe-1");
    const rAfterEnd = await callRoute("POST", `/vault/${V}/api/types/recipe/rename`, admin, { new_name: "dish" });
    expect(rAfterEnd.status).toBe(200);
  });
});

// ---------------------------------------------------------------------------
// R4: order_by=link_count must sort by visible-only link degree under scope
// ---------------------------------------------------------------------------
describe("R4: order_by=link_count sorts by visible link degree under tag scope", () => {
  const V = "linkorder";

  test("REST /api/notes, /api/records, and MCP query-notes sort by visible degree", async () => {
    createVault(V);
    const store = getVaultStore(V);

    // Visible notes: A has 0 visible links + 4 hidden links; B has 2 visible links; C has 1 visible link.
    const a = await store.createNote("note A", { path: "Mine/A", tags: ["mine"] });
    const b = await store.createNote("note B", { path: "Mine/B", tags: ["mine"] });
    const c = await store.createNote("note C", { path: "Mine/C", tags: ["mine"] });
    const d = await store.createNote("note D", { path: "Mine/D", tags: ["mine"] });

    const h1 = await store.createNote("hidden 1", { path: "Secret/H1", tags: ["secret"] });
    const h2 = await store.createNote("hidden 2", { path: "Secret/H2", tags: ["secret"] });
    const h3 = await store.createNote("hidden 3", { path: "Secret/H3", tags: ["secret"] });
    const h4 = await store.createNote("hidden 4", { path: "Secret/H4", tags: ["secret"] });

    // A links to 4 hidden notes (global degree 4, visible degree 0).
    await store.createLink(a.id, h1.id, "rel");
    await store.createLink(a.id, h2.id, "rel");
    await store.createLink(h3.id, a.id, "rel");
    await store.createLink(h4.id, a.id, "rel");

    // B links to C and D (visible degree 2); C and D each have visible degree 1.
    await store.createLink(b.id, c.id, "rel");
    await store.createLink(b.id, d.id, "rel");

    const scopedTok = await mintJwt({ vaultName: V, scopes: [`vault:${V}:read`], scopedTags: ["mine"] });
    const adminTok = await mintJwt({ vaultName: V, scopes: [`vault:${V}:admin`] });

    // Unscoped control: global degree puts A (4) before B (2).
    const unscoped = await callRoute(
      "GET",
      `/vault/${V}/api/notes?tag=mine&order_by=link_count&sort=desc&include_link_count=true`,
      adminTok,
    );
    expect(unscoped.status).toBe(200);
    expect(unscoped.body.map((n: any) => [n.path, n.linkCount])).toEqual([
      ["Mine/A", 4],
      ["Mine/B", 2],
      ["Mine/D", 1],
      ["Mine/C", 1],
    ]);

    // Scoped REST /api/notes desc: B (2) MUST come first, A (0) MUST come last!
    const scopedDesc = await callRoute(
      "GET",
      `/vault/${V}/api/notes?order_by=link_count&sort=desc&include_link_count=true`,
      scopedTok,
    );
    expect(scopedDesc.status).toBe(200);
    expect(scopedDesc.body.map((n: any) => [n.path, n.linkCount])).toEqual([
      ["Mine/B", 2],
      ["Mine/D", 1],
      ["Mine/C", 1],
      ["Mine/A", 0],
    ]);

    // Scoped REST /api/notes asc: A (0) first, B (2) last.
    const scopedAsc = await callRoute(
      "GET",
      `/vault/${V}/api/notes?order_by=link_count&sort=asc&include_link_count=true`,
      scopedTok,
    );
    expect(scopedAsc.status).toBe(200);
    expect(scopedAsc.body.map((n: any) => [n.path, n.linkCount])).toEqual([
      ["Mine/A", 0],
      ["Mine/C", 1],
      ["Mine/D", 1],
      ["Mine/B", 2],
    ]);

    // Limit + offset slice the visible-degree order properly.
    const paged = await callRoute(
      "GET",
      `/vault/${V}/api/notes?order_by=link_count&sort=desc&limit=1&offset=0&include_link_count=true`,
      scopedTok,
    );
    expect(paged.body.map((n: any) => n.path)).toEqual(["Mine/B"]);

    const paged2 = await callRoute(
      "GET",
      `/vault/${V}/api/notes?order_by=link_count&sort=desc&limit=1&offset=3&include_link_count=true`,
      scopedTok,
    );
    expect(paged2.body.map((n: any) => n.path)).toEqual(["Mine/A"]);

    // Scoped REST /api/records twin.
    const recordsDesc = await callRoute(
      "GET",
      `/vault/${V}/api/records?order_by=link_count&sort=desc&include_link_count=true`,
      scopedTok,
    );
    expect(recordsDesc.status).toBe(200);
    const recRows = Array.isArray(recordsDesc.body) ? recordsDesc.body : recordsDesc.body.records;
    expect(recRows[0].path).toBe("Mine/B");
    expect(recRows[recRows.length - 1].path).toBe("Mine/A");

    // Scoped MCP query-notes.
    const mcpTools = generateScopedMcpTools(V, makeAuth(V, [`vault:${V}:read`], ["mine"]));
    const queryTool = mcpTools.find((t) => t.name === "query-notes")!;
    const mcpDesc = (await queryTool.execute({
      order_by: "link_count",
      sort: "desc",
      include_link_count: true,
    })) as any[];
    expect(mcpDesc.map((n: any) => [n.path, n.linkCount])).toEqual([
      ["Mine/B", 2],
      ["Mine/D", 1],
      ["Mine/C", 1],
      ["Mine/A", 0],
    ]);

    // Visible self-loop counts degree 2 (matching include_link_count).
    await store.createLink(c.id, c.id, "self");
    const withSelfLoop = await callRoute(
      "GET",
      `/vault/${V}/api/notes?order_by=link_count&sort=desc&include_link_count=true`,
      scopedTok,
    );
    expect(withSelfLoop.body.map((n: any) => [n.path, n.linkCount])).toEqual([
      ["Mine/C", 3],
      ["Mine/B", 2],
      ["Mine/D", 1],
      ["Mine/A", 0],
    ]);
  });
});

// ---------------------------------------------------------------------------
// R6: /tags/:name/effective and /types/:name/effective filter indexed_fields
// ---------------------------------------------------------------------------
describe("R6: /effective filters indexed_fields to in-scope declarers", () => {
  const V = "effr6";

  test("scoped caller sees only in-scope indexed fields and in-scope declarer tag names", async () => {
    createVault(V);
    const store = getVaultStore(V);

    await store.upsertTagRecord("mine", {
      fields: {
        mine_rank: { type: "integer", indexed: true },
        status: { type: "string", indexed: true },
      },
    });
    await store.upsertTagRecord("secret", {
      fields: {
        secret_code: { type: "string", indexed: true },
        status: { type: "string", indexed: true },
      },
    });

    const scopedTok = await mintJwt({ vaultName: V, scopes: [`vault:${V}:read`], scopedTags: ["mine"] });
    const adminTok = await mintJwt({ vaultName: V, scopes: [`vault:${V}:admin`] });

    for (const space of ["tags", "types"]) {
      const rScoped = await callRoute("GET", `/vault/${V}/api/${space}/mine/effective`, scopedTok);
      expect(rScoped.status).toBe(200);
      const indexed = rScoped.body.indexed_fields as Array<{ name: string; tags: string[] }>;
      expect(indexed.map((f) => f.name).sort()).toEqual(["mine_rank", "status"]);
      expect(indexed.find((f) => f.name === "secret_code")).toBeUndefined();
      expect(indexed.find((f) => f.name === "status")?.tags).toEqual(["mine"]);
      expect(JSON.stringify(rScoped.body)).not.toContain("secret");

      // Unscoped control still sees all indexed fields and declarers.
      const rAdmin = await callRoute("GET", `/vault/${V}/api/${space}/mine/effective`, adminTok);
      expect(rAdmin.status).toBe(200);
      const adminIdx = rAdmin.body.indexed_fields as Array<{ name: string; tags: string[] }>;
      expect(adminIdx.map((f) => f.name).sort()).toEqual(["mine_rank", "secret_code", "status"]);
      expect(adminIdx.find((f) => f.name === "status")?.tags).toEqual(["mine", "secret"]);
    }
  });
});

// ---------------------------------------------------------------------------
// R7: single-tag and single-type counts scrub private_tags (REST + MCP)
// ---------------------------------------------------------------------------
describe("R7: single-tag and single-type counts scrub private_tags", () => {
  const V = "countr7";

  test("REST /tags/:name, /tags?tag=, /types/:name, /types?tag= and MCP list-tags/list-types scrub private_tags", async () => {
    createVault(V, { private_tags: ["capture"] });
    const store = getVaultStore(V);

    await store.upsertTagRecord("project", { fields: { phase: { type: "string" } } });
    await store.upsertTagRecord("project/sub", { parent_names: ["project"], fields: {} });

    // Plain tag `plain`: 1 visible, 1 hidden by private_tags (`capture`).
    await store.createNote("plain visible", { path: "Plain/Vis", tags: ["plain"] });
    await store.createNote("plain private", { path: "Plain/Priv", tags: ["plain", "capture"] });

    // Type `project` + subtype `project/sub`: 1 visible + 1 private each.
    await store.createNote("proj visible", { path: "Proj/Vis", tags: ["project"] });
    await store.createNote("proj private", { path: "Proj/Priv", tags: ["project", "capture"] });
    await store.createNote("sub visible", { path: "Proj/SubVis", tags: ["project/sub"] });
    await store.createNote("sub private", { path: "Proj/SubPriv", tags: ["project/sub", "capture"] });

    const scopedTok = await mintJwt({ vaultName: V, scopes: [`vault:${V}:read`], scopedTags: ["plain", "project"] });
    const adminTok = await mintJwt({ vaultName: V, scopes: [`vault:${V}:admin`] });

    // Positive control: unscoped admin sees all counts.
    expect((await callRoute("GET", `/vault/${V}/api/tags/plain`, adminTok)).body.count).toBe(2);
    expect((await callRoute("GET", `/vault/${V}/api/types/project`, adminTok)).body).toMatchObject({ count: 2, expanded_count: 4 });

    // REST single plain tag: /:name and ?tag=:name
    const rTagPath = await callRoute("GET", `/vault/${V}/api/tags/plain`, scopedTok);
    expect(rTagPath.status).toBe(200);
    expect(rTagPath.body.count).toBe(1);

    const rTagQuery = await callRoute("GET", `/vault/${V}/api/tags?tag=plain`, scopedTok);
    expect(rTagQuery.status).toBe(200);
    expect(rTagQuery.body.count).toBe(1);

    // REST single type: /:name and ?tag=:name
    const rTypePath = await callRoute("GET", `/vault/${V}/api/types/project`, scopedTok);
    expect(rTypePath.status).toBe(200);
    expect(rTypePath.body.count).toBe(1);
    expect(rTypePath.body.expanded_count).toBe(2);

    const rTypeQuery = await callRoute("GET", `/vault/${V}/api/types?tag=project`, scopedTok);
    expect(rTypeQuery.status).toBe(200);
    expect(rTypeQuery.body.count).toBe(1);
    expect(rTypeQuery.body.expanded_count).toBe(2);

    // MCP list-tags { tag } (plain tag and type) and list-types { name }
    const mcpTools = generateScopedMcpTools(V, makeAuth(V, [`vault:${V}:read`], ["plain", "project"]));
    const listTags = mcpTools.find((t) => t.name === "list-tags")!;
    const listTypes = mcpTools.find((t) => t.name === "list-types")!;

    const mPlain = (await listTags.execute({ tag: "plain" })) as any;
    expect(mPlain.count).toBe(1);

    const mProj = (await listTags.execute({ tag: "project" })) as any;
    expect(mProj.count).toBe(1);
    expect(mProj.expanded_count).toBe(2);

    const mType = (await listTypes.execute({ name: "project" })) as any;
    expect(mType.count).toBe(1);
    expect(mType.expanded_count).toBe(2);

    // Positive control: a scoped token that explicitly names the private tag sees full counts.
    const namedPrivTok = await mintJwt({
      vaultName: V,
      scopes: [`vault:${V}:read`],
      scopedTags: ["plain", "project", "capture"],
    });
    expect((await callRoute("GET", `/vault/${V}/api/tags/plain`, namedPrivTok)).body.count).toBe(2);
    expect((await callRoute("GET", `/vault/${V}/api/types/project`, namedPrivTok)).body).toMatchObject({
      count: 2,
      expanded_count: 4,
    });
  });
});

// ---------------------------------------------------------------------------
// R8 (defense-in-depth): MCP find-path & path_between missing vs hidden parity
// ---------------------------------------------------------------------------
describe("R8 (parity): MCP find-path and query-notes path_between treat missing and hidden identically", () => {
  const V = "pathr8";

  test("missing note and hidden note both return null", async () => {
    createVault(V);
    const store = getVaultStore(V);
    const vis = await store.createNote("visible", { path: "Mine/One", tags: ["mine"] });
    const hid = await store.createNote("hidden", { path: "Secret/Two", tags: ["secret"] });

    const mcpTools = generateScopedMcpTools(V, makeAuth(V, [`vault:${V}:read`], ["mine"]));
    const findPath = mcpTools.find((t) => t.name === "find-path")!;
    const queryNotes = mcpTools.find((t) => t.name === "query-notes")!;

    expect(await findPath.execute({ source: vis.id, target: hid.id })).toBeNull();
    expect(await findPath.execute({ source: vis.id, target: "01ZZZZZZZZZZZZZZZZZZZZZZZ9" })).toBeNull();
    expect(await findPath.execute({ source: vis.id, target: "Secret/Two" })).toBeNull();
    expect(await findPath.execute({ source: vis.id, target: "Secret/NeverExisted" })).toBeNull();

    expect(await queryNotes.execute({ path_between: { source: vis.id, target: hid.id } })).toBeNull();
    expect(await queryNotes.execute({ path_between: { source: vis.id, target: "01ZZZZZZZZZZZZZZZZZZZZZZZ9" } })).toBeNull();
  });
});
