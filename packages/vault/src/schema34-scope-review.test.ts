/**
 * Schema 34 (T-643) review fixes, end to end through the real REST router and the scoped MCP tools:
 * - `aggregate {group_by: "type"}` groups by type name, and a tag-scoped key never sees a type outside its scope there;
 * - a vault's own indexed field called `type` keeps its meaning under `group_by: "type"`;
 * - a `unique` refusal over REST, as over MCP, counts only records the key may read;
 * - an old plain word in a scope (`view`…) reaches Parachute's records only where the vault has no type of its own by it.
 */
import { describe, test, expect, beforeAll, afterAll, beforeEach, afterEach } from "bun:test";
import { mkdirSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { generateKeyPair, exportJWK, SignJWT } from "jose";
import { writeVaultConfig } from "./config.ts";
import { clearVaultStoreCache, getVaultStore } from "./vault-store.ts";
import { resetJwksCache, resetRevocationCache } from "./hub-jwt.ts";
import { route } from "./routing.ts";
import { generateScopedMcpTools } from "./mcp-tools.ts";
import type { AuthResult } from "./auth.ts";

const V = "s34vault";
let privateKey: CryptoKey;
let publicJwk: Record<string, string>;
let hubServer: ReturnType<typeof Bun.serve>;
let hubOrigin: string;
let tmpHome: string;
const saved: Record<string, string | undefined> = {};

async function mintJwt(scopedTags: string[] | null): Promise<string> {
  const payload: Record<string, unknown> = {
    scope: [`vault:${V}:read`, `vault:${V}:write`].join(" "),
    client_id: "test-client",
    jti: `jti-${Math.random().toString(36).slice(2)}`,
    vault_scope: [V],
  };
  if (scopedTags) payload.permissions = { scoped_tags: scopedTags };
  return await new SignJWT(payload)
    .setProtectedHeader({ alg: "RS256", kid: "k1" })
    .setIssuer(hubOrigin).setSubject("writer").setAudience(`vault.${V}`)
    .setIssuedAt().setExpirationTime("10m").sign(privateKey);
}

async function api(path: string, token: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("Authorization", `Bearer ${token}`);
  if (init.body) headers.set("Content-Type", "application/json");
  const full = `/vault/${V}${path}`;
  return await route(new Request(`http://localhost${full}`, { ...init, headers }), full.split("?")[0]!);
}

function auth(scopedTags: string[] | null): AuthResult {
  return {
    permission: "full", scopes: [`vault:${V}:read`, `vault:${V}:write`], legacyDerived: false,
    scoped_tags: scopedTags, vault_name: null, caller_jti: null, actor: "writer", via: "api",
  } as AuthResult;
}

beforeAll(async () => {
  const kp = await generateKeyPair("RS256", { extractable: true });
  privateKey = kp.privateKey;
  const jwk = await exportJWK(kp.publicKey);
  publicJwk = { kty: "RSA", n: jwk.n!, e: jwk.e!, kid: "k1", alg: "RS256", use: "sig" };
  hubServer = Bun.serve({
    port: 0,
    fetch(req) {
      const p = new URL(req.url).pathname;
      if (p === "/.well-known/jwks.json") return Response.json({ keys: [publicJwk] });
      if (p === "/.well-known/parachute-revocation.json") return Response.json({ generated_at: new Date().toISOString(), jtis: [] });
      return new Response("not found", { status: 404 });
    },
  });
  hubOrigin = `http://127.0.0.1:${hubServer.port}`;
});
afterAll(() => hubServer.stop(true));

beforeEach(() => {
  tmpHome = join(tmpdir(), `vault-s34-review-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(join(tmpHome, "vault", "data"), { recursive: true });
  for (const k of ["PARACHUTE_HOME", "PARACHUTE_HUB_ORIGIN", "PARACHUTE_HUB_JWKS_ORIGIN"]) saved[k] = process.env[k];
  process.env.PARACHUTE_HOME = tmpHome;
  process.env.PARACHUTE_HUB_ORIGIN = hubOrigin;
  process.env.PARACHUTE_HUB_JWKS_ORIGIN = hubOrigin;
  resetJwksCache();
  resetRevocationCache();
  clearVaultStoreCache();
  writeVaultConfig({ name: V, api_keys: [], created_at: new Date().toISOString() });
  getVaultStore(V);
});
afterEach(() => {
  clearVaultStoreCache();
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  if (existsSync(tmpHome)) rmSync(tmpHome, { recursive: true, force: true });
});

const groups = (rows: any) => Object.fromEntries((rows as any[]).map((r) => [String(r.group), r.value]));

describe("aggregate group_by type (schema 34)", () => {
  test("a tag-scoped key sees no type outside its scope as a group, on MCP or REST; an unscoped key sees them all", async () => {
    const store = getVaultStore(V);
    await store.upsertTagRecord("secretproject", { fields: { code: { type: "string" } } });
    await store.upsertTagRecord("chore", { fields: { due: { type: "string" } } });
    await store.createNote("x", { path: "A", tags: ["health", "secretproject"], skillAuthority: "caller-may" });
    await store.createNote("y", { path: "B", tags: ["health", "chore"], skillAuthority: "caller-may" });
    const agg = { aggregate: { group_by: "type", op: "count" } };

    const q = (tags: string[] | null) => generateScopedMcpTools(V, auth(tags)).find((t) => t.name === "query-notes")!;
    expect(groups(await q(null).execute(agg))).toEqual({ secretproject: 1, chore: 1 });
    const scoped = groups(await q(["health", "chore"]).execute(agg));
    expect(scoped).toEqual({ chore: 1 });

    const res = await api("/api/notes?aggregate[group_by]=type&aggregate[op]=count", await mintJwt(["health", "chore"]));
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).not.toContain("secretproject");
    expect(groups(JSON.parse(body)), body).toEqual({ chore: 1 });
  });

  test("T-592: a scoped aggregate's exclude_type scopes each listed name — an out-of-scope one excludes nothing, a comma list still excludes its in-scope names", async () => {
    const store = getVaultStore(V);
    await store.upsertTagRecord("secretproject", { fields: { code: { type: "string" } } });
    await store.upsertTagRecord("chore", { fields: { due: { type: "string" } } });
    await store.upsertTagRecord("errand", { fields: { due: { type: "string" } } });
    await store.createNote("x", { path: "A", tags: ["health", "chore", "secretproject"], skillAuthority: "caller-may" });
    await store.createNote("y", { path: "B", tags: ["health", "errand"], skillAuthority: "caller-may" });
    await store.createNote("z", { path: "C", tags: ["health"], skillAuthority: "caller-may" });
    const q = generateScopedMcpTools(V, auth(["health", "chore", "errand"])).find((t) => t.name === "query-notes")!;
    const count = async (exclude_type: unknown) =>
      (await q.execute({ tag: "health", exclude_type, aggregate: { op: "count" } }) as any[])[0]?.value;
    // Excluding an out-of-scope type must not reveal that record A carries it.
    expect(await count("secretproject")).toBe(3);
    // A comma list is scoped name by name, so the in-scope names still exclude.
    expect(await count("chore,errand")).toBe(1);
    expect(await count("chore,secretproject")).toBe(2);
  });

  test("a vault's own indexed field named `type` keeps its meaning: groups are its values", async () => {
    const store = getVaultStore(V);
    await store.upsertTagRecord("expense", { fields: { type: { type: "string", indexed: true } } });
    await store.createNote("a", { path: "E1", tags: ["expense"], metadata: { type: "food" }, skillAuthority: "caller-may" });
    await store.createNote("b", { path: "E2", tags: ["expense"], metadata: { type: "rent" }, skillAuthority: "caller-may" });
    const q = generateScopedMcpTools(V, auth(null)).find((t) => t.name === "query-notes")!;
    expect(groups(await q.execute({ aggregate: { group_by: "type", op: "count" } }))).toEqual({ food: 1, rent: 1 });
  });
});

describe("unique refusals count only what the key reads (REST = MCP)", () => {
  test("a value held by a private record the key can't read doesn't refuse its write", async () => {
    writeVaultConfig({ name: V, api_keys: [], created_at: new Date().toISOString(), private_tags: ["secret"] });
    clearVaultStoreCache();
    const store = getVaultStore(V);
    await store.upsertTagRecord("ticket", { fields: { ref: { type: "string", unique: true } } });
    await store.createNote("hidden", { path: "Secret/T1", tags: ["ticket", "secret"], metadata: { ref: "R-1" }, skillAuthority: "caller-may" });
    // The same key, unscoped, is refused: the value is taken.
    const owner = await api("/api/notes", await mintJwt(null), { method: "POST", body: JSON.stringify({ path: "Open/T0", content: "o", tags: ["ticket"], metadata: { ref: "R-1" } }) });
    expect(owner.status).toBe(409);
    const scopedTok = await mintJwt(["work", "ticket"]);
    const res = await api("/api/notes", scopedTok, { method: "POST", body: JSON.stringify({ path: "Work/T2", content: "w", tags: ["work", "ticket"], metadata: { ref: "R-1" } }) });
    const text = await res.text();
    expect(text).not.toContain("Secret/T1");
    expect(res.status, text).toBe(201);
  });
});

describe("old plain words in a scope (schema 34)", () => {
  test("`view` reaches parachute/view records only where the vault has no `view` type of its own", async () => {
    const store = getVaultStore(V);
    const pview = await store.createNote("{}", { path: "Views/Board", types: ["parachute/view"], metadata: { contract: 1, name: "Board", query: {} }, skillAuthority: "owner-below-door" });
    const read = async () => {
      const q = generateScopedMcpTools(V, auth(["view"])).find((t) => t.name === "query-notes")!;
      return JSON.stringify(await q.execute({ id: pview.id }).catch((e: any) => String(e)));
    };
    expect(await read()).toContain("Views/Board");
    await store.upsertTagRecord("view", { fields: { rating: { type: "string" } } });
    clearVaultStoreCache();
    expect(await read()).not.toContain("Views/Board");
  });
});
