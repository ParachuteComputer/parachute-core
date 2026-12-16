/**
 * T-679 Phase 1A: a device chooses a record's `id` (a ULID) and `created_at` when it saves offline, so a queued
 * create sent twice can never make two records. End to end through the real REST router (`route`), a hub JWT for
 * the caller, both doors (`/api/notes`, `/api/records`):
 * - a valid id and created_at are kept, on a single create, a batch, the record door and PATCH if_missing;
 * - a malformed one is a 400, never a 500;
 * - an id a record already has (or only its history, once deleted; or a sibling in the same batch) is a 409 that
 *   leaves the record untouched;
 * - a tag-scoped key that sends the id of a record it can't see gets the same 409 bytes, naming nothing of it.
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
import { generateUlid } from "../core/src/ulid.ts";
import { generateScopedMcpTools } from "./mcp-tools.ts";
import type { AuthResult } from "./auth.ts";

const V = "t679vault";
let privateKey: CryptoKey;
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

async function api(method: string, path: string, token: string, body?: unknown): Promise<{ status: number; body: any; text: string }> {
  const headers = new Headers({ Authorization: `Bearer ${token}` });
  if (body !== undefined) headers.set("Content-Type", "application/json");
  const full = `/vault/${V}${path}`;
  const res = await route(new Request(`http://localhost${full}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), full.split("?")[0]!);
  const text = await res.text();
  let parsed: any = text;
  try { parsed = JSON.parse(text); } catch {}
  return { status: res.status, body: parsed, text };
}

beforeAll(async () => {
  const kp = await generateKeyPair("RS256", { extractable: true });
  privateKey = kp.privateKey;
  const jwk = await exportJWK(kp.publicKey);
  const publicJwk = { kty: "RSA", n: jwk.n!, e: jwk.e!, kid: "k1", alg: "RS256", use: "sig" };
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
  tmpHome = join(tmpdir(), `vault-t679-${Date.now()}-${Math.random().toString(36).slice(2)}`);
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

const WHEN = "2026-11-30T08:15:00.000Z";

describe("T-679: a device-chosen id and created_at are kept", () => {
  test("single create on /api/notes, read back by id", async () => {
    const tok = await mintJwt(null);
    const id = generateUlid();
    const made = await api("POST", "/api/notes", tok, { id, created_at: WHEN, content: "saved offline", path: "Offline/one" });
    expect(made.status).toBe(201);
    expect(made.body.id).toBe(id);
    expect(made.body.createdAt).toBe(WHEN);
    const read = await api("GET", `/api/notes/${id}`, tok);
    expect(read.status).toBe(200);
    expect(read.body.id).toBe(id);
    expect(read.body.createdAt).toBe(WHEN);
    expect(read.body.content).toBe("saved offline");
  });

  test("batch create, and the record door's create, read back through the record door", async () => {
    const tok = await mintJwt(null);
    const [a, b, c] = [generateUlid(), generateUlid(), generateUlid()];
    const batch = await api("POST", "/api/notes", tok, { notes: [{ id: a, created_at: WHEN, content: "a" }, { id: b, createdAt: "2026-11-29T10:00:00+02:00", content: "b" }] });
    expect(batch.status).toBe(201);
    expect(batch.body.map((n: any) => n.id)).toEqual([a, b]);
    const rec = await api("POST", "/api/records", tok, { id: c, created_at: WHEN, body: "from the record door", path: "Offline/rec" });
    expect(rec.status).toBe(201);
    expect(rec.body.id).toBe(c);
    expect(rec.body.body).toBe("from the record door");
    for (const [id, when] of [[a, WHEN], [b, "2026-11-29T08:00:00.000Z"], [c, WHEN]] as const) {
      const r = await api("GET", `/api/records/${id}`, tok);
      expect(r.status).toBe(200);
      expect(r.body.id).toBe(id);
      expect(r.body.createdAt).toBe(when);
    }
  });

  test("no id: the vault still makes a ULID and stamps now", async () => {
    const tok = await mintJwt(null);
    const before = Date.now();
    const made = await api("POST", "/api/notes", tok, { content: "plain" });
    expect(made.status).toBe(201);
    expect(made.body.id).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(Date.parse(made.body.createdAt)).toBeGreaterThanOrEqual(before - 1000);
  });
});

describe("T-679: a malformed id or created_at is a 400, before anything is written", () => {
  const badIds: unknown[] = [
    "", "01JF3Q8Z9X", "01JF3Q8Z9X4K7M2N5P6R8T0V1WX", "01jf3q8z9x4k7m2n5p6r8t0v1w", "01JF3Q8Z9X4K7M2N5P6R8T0V1I",
    "01JF3Q8Z9X4K7M2N5P6R8T0V1U", "8ZZZZZZZZZZZZZZZZZZZZZZZZZ", "../../../../etc/passwdAAAAA", "01JF3Q8Z9X4K7M2N5P6R8T0V/W",
    "1' OR '1'='1--AAAAAAAAAAAA", "note-1", "2020-01-02-03-04-05", 12345, { id: "x" },
  ];
  test.each(badIds.map((v) => [JSON.stringify(v), v]))("id %s", async (_label, id) => {
    const tok = await mintJwt(null);
    for (const [path, body] of [
      ["/api/notes", { id, content: "x" }],
      ["/api/notes", { notes: [{ content: "ok" }, { id, content: "x" }] }],
      ["/api/records", { id, body: "x" }],
    ] as const) {
      const r = await api("POST", path, tok, body);
      expect(r.status, `${path} ${JSON.stringify(body)}`).toBe(400);
      expect(r.body.error_type).toBe("invalid_id");
      expect(r.body.field).toBe("id");
    }
    const all = await api("GET", "/api/notes", tok);
    expect(all.body).toEqual([]);
  });

  const badTimes: unknown[] = ["", "yesterday", "2026-13-01T00:00:00Z", "2026-02-30", "2026-11-30T25:00:00Z", "2026-11-30T08:15:00+25:00", "1733800000000", 1733800000000, "2026-11-30T08:15:00Z; DROP TABLE notes"];
  test.each(badTimes.map((v) => [JSON.stringify(v), v]))("created_at %s", async (_label, when) => {
    const tok = await mintJwt(null);
    for (const [path, body] of [
      ["/api/notes", { id: generateUlid(), created_at: when, content: "x" }],
      ["/api/notes", { createdAt: when, content: "x" }],
      ["/api/notes", { notes: [{ content: "ok" }, { created_at: when, content: "x" }] }],
      ["/api/records", { created_at: when, body: "x" }],
    ] as const) {
      const r = await api("POST", path, tok, body);
      expect(r.status, `${path} ${JSON.stringify(body)}`).toBe(400);
      expect(r.body.error_type).toBe("invalid_created_at");
    }
    const upsert = await api("PATCH", "/api/notes/Offline%2Fupsert", tok, { if_missing: "create", content: "x", created_at: when });
    expect(upsert.status).toBe(400);
    expect(upsert.body.error_type).toBe("invalid_created_at");
    expect((await api("GET", "/api/notes", tok)).body).toEqual([]);
  });

  test("ISO-8601 shapes are kept as the vault stamps its own times (UTC), so they sort as text", async () => {
    const tok = await mintJwt(null);
    for (const [when, kept] of [
      ["2026-11-30", "2026-11-30T00:00:00.000Z"],
      ["2026-11-30T08:15:00Z", "2026-11-30T08:15:00.000Z"],
      ["2026-11-30T08:15Z", "2026-11-30T08:15:00.000Z"],
      ["2026-11-30 08:15:00", "2026-11-30T08:15:00.000Z"],
      ["2026-11-30T08:15:00.123456+0530", "2026-11-30T02:45:00.123Z"],
    ]) {
      const r = await api("POST", "/api/notes", tok, { id: generateUlid(), created_at: when, content: when });
      expect(r.status, when).toBe(201);
      expect(r.body.createdAt).toBe(kept);
    }
    const upsert = await api("PATCH", "/api/notes/Offline%2Fupsert", tok, { if_missing: "create", content: "x", createdAt: "2026-11-30T10:15:00+02:00" });
    expect(upsert.status).toBe(200);
    expect(upsert.body.createdAt).toBe("2026-11-30T08:15:00.000Z");
  });

  test("null id and created_at mean none, as before", async () => {
    const tok = await mintJwt(null);
    const r = await api("POST", "/api/notes", tok, { id: null, created_at: null, createdAt: null, content: "x" });
    expect(r.status).toBe(201);
    expect(r.body.id).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(r.body.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  });
});

describe("T-679: an id a record already has is a 409, and the record is untouched", () => {
  test("a resent create, single and batch, on both doors", async () => {
    const tok = await mintJwt(null);
    const id = generateUlid();
    const first = await api("POST", "/api/notes", tok, { id, created_at: WHEN, content: "first", path: "Offline/first", tags: ["kept"] });
    expect(first.status).toBe(201);
    const before = (await api("GET", `/api/notes/${id}`, tok)).body;
    for (const [path, body] of [
      ["/api/notes", { id, created_at: WHEN, content: "first", path: "Offline/first", tags: ["kept"] }], // the exact resend
      ["/api/notes", { id, content: "second", path: "Offline/other" }],
      ["/api/notes", { notes: [{ content: "new one", path: "Offline/new" }, { id, content: "second" }] }],
      ["/api/records", { id, body: "second" }],
    ] as const) {
      const r = await api("POST", path, tok, body);
      expect(r.status, `${path} ${JSON.stringify(body)}`).toBe(409);
      expect(r.body.error_type).toBe("id_conflict");
      expect(r.body.id).toBe(id);
    }
    expect((await api("GET", `/api/notes/${id}`, tok)).body).toEqual(before);
    // The batch was all-or-nothing: its first item never landed.
    expect((await api("GET", "/api/notes/Offline%2Fnew", tok)).status).toBe(404);
  });

  test("the same id twice in one batch", async () => {
    const tok = await mintJwt(null);
    const id = generateUlid();
    const r = await api("POST", "/api/notes", tok, { notes: [{ id, content: "a" }, { id, content: "b" }] });
    expect(r.status).toBe(409);
    expect(r.body.error_type).toBe("id_conflict");
    expect((await api("GET", "/api/notes", tok)).body).toEqual([]);
  });

  test("the id of a deleted record: its history still holds it", async () => {
    const tok = await mintJwt(null);
    const id = generateUlid();
    expect((await api("POST", "/api/notes", tok, { id, content: "will go" })).status).toBe(201);
    expect((await api("DELETE", `/api/notes/${id}`, tok)).status).toBe(200);
    const r = await api("POST", "/api/notes", tok, { id, content: "again" });
    expect(r.status).toBe(409);
    expect(r.body.error_type).toBe("id_conflict");
    // PATCH if_missing: create takes the URL's id; a deleted record's id is used up there too.
    const upsert = await api("PATCH", `/api/notes/${id}`, tok, { if_missing: "create", content: "again" });
    expect(upsert.status).toBe(409);
    expect(upsert.body.error_type).toBe("id_conflict");
    // A slug id is a sync loop's key: it recreates its note after a delete, as before T-679.
    expect((await api("PATCH", "/api/notes/daily-2026-12-10", tok, { if_missing: "create", content: "one" })).status).toBe(200);
    expect((await api("DELETE", "/api/notes/daily-2026-12-10", tok)).status).toBe(200);
    const slug = await api("PATCH", "/api/notes/daily-2026-12-10", tok, { if_missing: "create", content: "two" });
    expect(slug.status).toBe(200);
    expect(slug.body.id).toBe("daily-2026-12-10");
  });

  test("if_exists: a resend with its own id and path is answered by its record; another record's path is a path conflict", async () => {
    const tok = await mintJwt(null);
    const id = generateUlid();
    const body = { id, content: "first", path: "Offline/upsert", if_exists: "ignore" };
    const first = await api("POST", "/api/notes", tok, body);
    expect(first.status).toBe(201);
    const again = await api("POST", "/api/notes", tok, body);
    expect(again.status).toBe(201);
    expect(again.body.id).toBe(id);
    expect(again.body.existed).toBe(true);
    const updated = await api("POST", "/api/notes", tok, { ...body, content: "second", if_exists: "update" });
    expect(updated.body.id).toBe(id);
    expect(updated.body.content).toBe("second");
    // A new id at a path another record holds: never that record handed back under the new id.
    const other = await api("POST", "/api/notes", tok, { ...body, id: generateUlid() });
    expect(other.status).toBe(409);
    expect(other.body.error_type).toBe("path_conflict");
    expect((await api("GET", "/api/notes", tok)).body.length).toBe(1);
  });
});

describe("T-679: a tag-scoped key can't learn about a hidden record through its id", () => {
  test("the 409 for a hidden record is byte-identical to the one for a visible record, and names nothing of it", async () => {
    const owner = await mintJwt(null);
    const scoped = await mintJwt(["mine"]);
    const hiddenId = generateUlid();
    const visibleId = generateUlid();
    expect((await api("POST", "/api/notes", owner, { id: hiddenId, content: "secret body", path: "Secret/Plans", tags: ["secret-tag"] })).status).toBe(201);
    expect((await api("POST", "/api/notes", owner, { id: visibleId, content: "mine body", path: "Mine/Note", tags: ["mine"] })).status).toBe(201);
    const hiddenBefore = (await api("GET", `/api/notes/${hiddenId}`, owner)).body;

    const shapeOf = (r: { status: number; body: any }) => ({ status: r.status, body: { ...r.body, id: "<id>", message: String(r.body.message).replace(/"[^"]+"/, '"<id>"') } });
    for (const [path, mk] of [
      ["/api/notes", (id: string) => ({ id, content: "probe", tags: ["mine"] })],
      ["/api/notes", (id: string) => ({ notes: [{ id, content: "probe", tags: ["mine"] }] })],
      ["/api/records", (id: string) => ({ id, body: "probe", tags: ["mine"] })],
    ] as const) {
      const hidden = await api("POST", path, scoped, mk(hiddenId));
      const visible = await api("POST", path, scoped, mk(visibleId));
      expect(hidden.status).toBe(409);
      expect(shapeOf(hidden)).toEqual(shapeOf(visible));
      for (const word of ["Secret", "Plans", "secret-tag", "secret body"]) expect(hidden.text).not.toContain(word);
    }
    // An upsert naming the hidden record's id with its real path answers as with any other path: no path test.
    const atItsPath = await api("POST", "/api/notes", scoped, { id: hiddenId, path: "Secret/Plans", content: "probe", tags: ["mine"], if_exists: "ignore" });
    const elsewhere = await api("POST", "/api/notes", scoped, { id: hiddenId, path: "Mine/Note", content: "probe", tags: ["mine"], if_exists: "ignore" });
    expect(atItsPath.status).toBe(409);
    expect(atItsPath.text).toBe(elsewhere.text);
    // PATCH if_missing: the hidden record is "missing" to this key, so this is a create: the same 409, not a 500.
    const upsert = await api("PATCH", `/api/notes/${hiddenId}`, scoped, { if_missing: "create", content: "probe", tags: ["mine"] });
    expect(upsert.status).toBe(409);
    expect(upsert.body.error_type).toBe("id_conflict");
    for (const word of ["Secret", "Plans", "secret-tag", "secret body"]) expect(upsert.text).not.toContain(word);

    // A deleted slug note the key never saw: recreating it would hand the key its history.
    expect((await api("PATCH", "/api/notes/daily-secret", owner, { if_missing: "create", content: "secret day", tags: ["secret-tag"] })).status).toBe(200);
    expect((await api("DELETE", "/api/notes/daily-secret", owner)).status).toBe(200);
    const recreate = await api("PATCH", "/api/notes/daily-secret", scoped, { if_missing: "create", content: "x", tags: ["mine"] });
    expect(recreate.status).toBe(409);
    expect(recreate.body.error_type).toBe("id_conflict");
    expect(recreate.text).not.toContain("secret day");

    expect((await api("GET", `/api/notes/${hiddenId}`, owner)).body).toEqual(hiddenBefore);
    expect((await api("GET", `/api/notes/${hiddenId}`, scoped)).status).toBe(404);
  });
});

describe("T-679: MCP update-note if_missing: create holds a deleted record's id as REST does", () => {
  const authFor = (scoped: string[] | null): AuthResult => ({
    permission: "full", scopes: [`vault:${V}:read`, `vault:${V}:write`], legacyDerived: false,
    scoped_tags: scoped, vault_name: null, caller_jti: null, actor: "writer", via: "mcp",
  } as AuthResult);
  const call = async (scoped: string[] | null, args: Record<string, unknown>): Promise<any> => {
    const tool = (await generateScopedMcpTools(V, authFor(scoped))).find((t) => t.name === "update-note")!;
    try { return await tool.execute(args); } catch (e) { return { thrown: e }; }
  };

  test("a scoped session doesn't recreate a deleted slug note; an unscoped one can; a ULID is held for both", async () => {
    const owner = await mintJwt(null);
    expect((await api("PATCH", "/api/notes/mcp-secret", owner, { if_missing: "create", content: "secret day", tags: ["secret-tag"] })).status).toBe(200);
    expect((await api("DELETE", "/api/notes/mcp-secret", owner)).status).toBe(200);
    // A tag-scoped session's update-note never creates (its scope wrapper answers not_found first): nothing made.
    const scoped = await call(["mine"], { id: "mcp-secret", if_missing: "create", content: "x", tags: ["mine"] });
    expect(scoped.thrown?.error_type ?? scoped.error_type).toBe("not_found");
    expect(JSON.stringify(scoped)).not.toContain("secret day");
    expect((await api("GET", "/api/notes/mcp-secret", owner)).status).toBe(404);
    const unscoped = await call(null, { id: "mcp-secret", if_missing: "create", content: "again" });
    expect(unscoped.thrown).toBeUndefined();
    expect(unscoped.id).toBe("mcp-secret");

    const id = generateUlid();
    expect((await api("POST", "/api/notes", owner, { id, content: "gone" })).status).toBe(201);
    expect((await api("DELETE", `/api/notes/${id}`, owner)).status).toBe(200);
    const ulid = await call(null, { id, if_missing: "create", content: "again" });
    expect(ulid.thrown?.error_type ?? ulid.error_type).toBe("id_conflict");
  });
});
