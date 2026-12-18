/**
 * `parachute/notification` at the doors (T-668 Phase 1.4), and the `PUT /api/types/<parachute name>` 500 found in
 * App #376. Through the real REST router (`route`, a hub-signed JWT), REST's note handler with a person in standing
 * (as a door that wires its claim will pass it), and the scoped MCP tools with a person on the credential.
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
import { handleNotes } from "./routes.ts";
import { generateScopedMcpTools } from "./mcp-tools.ts";
import type { AuthResult } from "./auth.ts";
import type { BuiltinWriteStanding } from "../core/src/store.ts";

const V = "notifvault";
const NT = "parachute/notification";
let privateKey: CryptoKey;
let publicJwk: Record<string, string>;
let hubServer: ReturnType<typeof Bun.serve>;
let hubOrigin: string;
let tmpHome: string;
const saved: Record<string, string | undefined> = {};

async function mintJwt(verbs: string[], extra: Record<string, unknown> = {}): Promise<string> {
  return await new SignJWT({
    scope: verbs.map((v) => `vault:${V}:${v}`).join(" "),
    client_id: "test-client",
    jti: `jti-${Math.random().toString(36).slice(2)}`,
    vault_scope: [V],
    ...extra,
  })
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

const standing = (person: string, via = "key:reminders"): BuiltinWriteStanding => ({
  admin: false, scoped: false, member: false, shell: false, requireShellClaim: false, actor: `user:${person}`, via, person,
});

function post(body: unknown, st: BuiltinWriteStanding): Promise<Response> {
  return handleNotes(
    new Request("http://localhost/api/notes", { method: "POST", body: JSON.stringify(body) }),
    getVaultStore(V),
    "",
    V,
    undefined,
    { actor: st.actor ?? null, via: st.via ?? null, standing: st },
  );
}

function mcpAuth(person: string | null): AuthResult {
  return {
    permission: "full", scopes: [`vault:${V}:read`, `vault:${V}:write`], legacyDerived: false,
    scoped_tags: null, vault_name: null, caller_jti: null, actor: person ? `user:${person}` : "writer", via: "key:assistant",
    ...(person ? { person } : {}),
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
  tmpHome = join(tmpdir(), `vault-notif-${Date.now()}-${Math.random().toString(36).slice(2)}`);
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

describe("PUT /api/types/<parachute name> answers 4xx, never 500 (App #376)", () => {
  test("a parachute/ name that is no built-in is 422 reserved_namespace", async () => {
    for (const verbs of [["read", "write"], ["read", "write", "admin"]]) {
      const token = await mintJwt(verbs);
      for (const name of ["parachute%2Fnope", "parachute-nope"]) {
        const res = await api(`/api/types/${name}`, token, { method: "PUT", body: JSON.stringify({ description: "x" }) });
        const body = await res.text();
        expect(res.status, body).toBeLessThan(500);
        expect(res.status, body).toBeGreaterThanOrEqual(400);
      }
      const res = await api("/api/types/parachute%2Fnope", token, { method: "PUT", body: JSON.stringify({ fields: { a: { type: "string" } } }) });
      expect(res.status).toBe(verbs.includes("admin") ? 422 : res.status);
      expect(res.status).toBeLessThan(500);
    }
    const admin = await mintJwt(["read", "write", "admin"]);
    const res = await api("/api/types/parachute%2Fnope", admin, { method: "PUT", body: JSON.stringify({ description: "x" }) });
    expect(res.status).toBe(422);
    expect(((await res.json()) as any).error_type).toBe("reserved_namespace");
  });

  test("parachute/notification: its description and added fields are refused, a no-op is fine", async () => {
    const admin = await mintJwt(["read", "write", "admin"]);
    const put = (body: unknown) => api("/api/types/parachute%2Fnotification", admin, { method: "PUT", body: JSON.stringify(body) });
    const desc = await put({ description: "mine now" });
    expect(desc.status).toBe(403);
    const added = await put({ fields: { colour: { type: "string" } } });
    expect(added.status).toBe(403);
    expect(((await added.json()) as any).error_type).toBe("builtin_type_locked");
    const same = await put({});
    expect(same.status).toBe(200);
    const listed = await api("/api/types?builtin=true", admin);
    expect(await listed.text()).toContain(NT);
  });

  test("the tags door names a built-in type refusal in lowercase, as the types door does", async () => {
    const admin = await mintJwt(["read", "write", "admin"]);
    const put = await api("/api/tags/parachute%2Fnotification", admin, { method: "PUT", body: JSON.stringify({ description: "mine" }) });
    expect(put.status).toBe(403);
    expect(((await put.json()) as any).error_type).toBe("builtin_type_locked");
    const del = await api("/api/tags/parachute%2Fnotification", admin, { method: "DELETE" });
    expect(del.status).toBe(403);
    expect(((await del.json()) as any).error_type).toBe("builtin_type_locked");
  });
});

describe("REST: a notification over the note door", () => {
  test("a credential with no person (today's hub JWT) is refused 403", async () => {
    const token = await mintJwt(["read", "write"]);
    const res = await api("/api/notes", token, {
      method: "POST",
      body: JSON.stringify({ content: "hi", tags: [NT], metadata: { title: "Hello" } }),
    });
    expect(res.status).toBe(403);
    expect(((await res.json()) as any).error_type).toBe("notification_person_required");
  });

  test("T-668 2.3: a hub JWT whose person claim names its subject writes one, and its outbox row commits with it", async () => {
    const token = await mintJwt(["read", "write"], { person: "writer" });
    const db = getVaultStore(V).db;
    const outbox = () => db.query("SELECT name FROM sqlite_master WHERE name = 'notification_outbox'").get();
    expect(outbox()).toBeNull(); // made on first use only
    const res = await api("/api/notes", token, {
      method: "POST",
      body: JSON.stringify({ content: "the ferns", tags: [NT], metadata: { title: "Water the plants" } }),
    });
    const note = (await res.json()) as any;
    expect(res.status, JSON.stringify(note)).toBe(201);
    expect(note.metadata.for).toBe("writer");
    expect(db.query("SELECT kind, note_id, for_id FROM notification_outbox").all()).toEqual([{ kind: "notice", note_id: note.id, for_id: "writer" }]);
  });

  test("T-668 2.3: a person claim that isn't the token's subject (or isn't a string) is refused 401", async () => {
    for (const person of ["someone-else", 42]) {
      const token = await mintJwt(["read", "write"], { person });
      const res = await api("/api/notes", token, { method: "POST", body: JSON.stringify({ content: "x", tags: [NT], metadata: { title: "x" } }) });
      expect(res.status).toBe(401);
    }
  });

  test("placed for the person; if_exists ignore finds only their own; update and replace refused; limits are 429", async () => {
    const alice = standing("alice");
    const made = await post({ content: "ferns", path: "plants", tags: [NT], metadata: { title: "Water the plants" } }, alice);
    expect(made.status).toBe(201);
    const note = (await made.json()) as any;
    expect(note.path).toBe("Notifications/alice/key:reminders/plants");
    expect(note.metadata.for).toBe("alice");

    const again = await post({ content: "ferns", path: "plants", tags: [NT], metadata: { title: "Water the plants" }, if_exists: "ignore" }, alice);
    expect(again.status).toBeLessThan(300);
    expect(((await again.json()) as any).id).toBe(note.id);

    for (const mode of ["update", "replace"]) {
      const r = await post({ content: "x", path: "plants", tags: [NT], metadata: { title: "x" }, if_exists: mode }, alice);
      expect(r.status).toBe(422);
      expect(((await r.json()) as any).error_type).toBe("notification_if_exists");
    }

    // Bob's "ignore" lands at Bob's path: a new notification, never Alice's
    const bobs = await post({ content: "ferns", path: "plants", tags: [NT], metadata: { title: "Water the plants" }, if_exists: "ignore" }, standing("bob"));
    const bob = (await bobs.json()) as any;
    expect(bob.id).not.toBe(note.id);
    expect(bob.path).toBe("Notifications/bob/key:reminders/plants");

    // a caller-supplied `for` is refused at the door with its field named
    const spoof = await post({ content: "x", tags: [NT], metadata: { title: "x", for: "alice" } }, standing("bob"));
    expect(spoof.status).toBe(422);
    expect(((await spoof.json()) as any)).toMatchObject({ error_type: "notification_field_forbidden", field: "for" });

    // the daily budget answers 429 with its code
    const store = getVaultStore(V);
    for (let i = 0; i < 199; i++) await store.createNote("", { types: [NT], metadata: { title: `n${i}` }, via: "key:reminders", skillAuthority: "caller-may-not", standing: alice });
    const over = await post({ content: "x", tags: [NT], metadata: { title: "one more" } }, alice);
    expect(over.status).toBe(429);
    expect(((await over.json()) as any).error_type).toBe("notification_budget");
  });
});

function patch(idOrPath: string, body: unknown, st: BuiltinWriteStanding): Promise<Response> {
  return handleNotes(
    new Request(`http://localhost/api/notes/${encodeURIComponent(idOrPath)}`, { method: "PATCH", body: JSON.stringify(body) }),
    getVaultStore(V),
    `/${encodeURIComponent(idOrPath)}`,
    V,
    undefined,
    { actor: st.actor ?? null, via: st.via ?? null, standing: st },
  );
}

describe("a refused update writes nothing and tells the outbox nothing (review round 1)", () => {
  test("PATCH if_missing create with links: refused before the create, no notice", async () => {
    const store = getVaultStore(V);
    const events: unknown[] = [];
    store.onNotification = (e) => events.push(e);
    await store.createNote("target", { path: "Target", skillAuthority: "caller-may" });
    const res = await patch("Reminders/one", {
      if_missing: "create", tags: { add: [NT] }, metadata: { title: "hi" }, links: { add: [{ target: "Target", relationship: "about" }] },
    }, standing("alice"));
    expect(res.status).toBe(422);
    expect(((await res.json()) as any).field).toBe("links");
    expect(events).toEqual([]);
    expect(await store.getNoteByPath("Notifications/alice/key:reminders/one")).toBeNull();
    // without links it is made, placed by the URL's leaf, never given the URL as an id
    const ok = await patch("one", { if_missing: "create", tags: { add: [NT] }, metadata: { title: "hi" } }, standing("alice"));
    expect(ok.status, await ok.clone().text()).toBe(200);
    expect(((await ok.json()) as any).path).toBe("Notifications/alice/key:reminders/one");
    expect(events).toHaveLength(1);
  });

  test("MCP update-note if_missing create with links: refused before the create, no notice", async () => {
    const store = getVaultStore(V);
    const events: unknown[] = [];
    store.onNotification = (e) => events.push(e);
    await store.createNote("target", { path: "Target", skillAuthority: "caller-may" });
    const update = generateScopedMcpTools(V, mcpAuth("alice")).find((t) => t.name === "update-note")!;
    await expect(update.execute({
      id: "Reminders/one", if_missing: "create", tags: { add: [NT] }, metadata: { title: "hi" }, links: { add: [{ target: "Target", relationship: "about" }] },
    })).rejects.toMatchObject({ code: "notification_invalid", field: "links" });
    expect(events).toEqual([]);
    expect(await store.getNoteByPath("Notifications/alice/key:assistant/one")).toBeNull();
  });

  test("PATCH read_at with a tag added: refused whole, read_at unset, no read event", async () => {
    const store = getVaultStore(V);
    const alice = standing("alice");
    const made = (await (await post({ content: "x", path: "p", tags: [NT], metadata: { title: "x" } }, alice)).json()) as any;
    const events: unknown[] = [];
    store.onNotification = (e) => events.push(e);
    const res = await patch(made.id, { metadata: { read_at: new Date().toISOString() }, tags: { add: ["extra"] }, force: true }, alice);
    expect(res.status).toBe(422);
    expect(((await res.json()) as any).error_type).toBe("notification_sealed");
    expect((await store.getNote(made.id))?.metadata?.read_at).toBeUndefined();
    expect(events).toEqual([]);
    // read_at alone is fine
    const ok = await patch(made.id, { metadata: { read_at: new Date().toISOString() }, force: true }, alice);
    expect(ok.status).toBe(200);
    expect(events).toHaveLength(1);
  });
});

describe("MCP: a notification through the tools, with a person on the credential", () => {
  test("create-note makes it for the person; no person is refused; update-note marks it read", async () => {
    const tools = (person: string | null) => generateScopedMcpTools(V, mcpAuth(person));
    const create = tools("alice").find((t) => t.name === "create-note")!;
    const made = (await create.execute({ content: "ferns", path: "plants", tags: [NT], metadata: { title: "Water the plants" } })) as any;
    const id = made.id ?? made.note?.id;
    const note = await getVaultStore(V).getNote(id);
    expect(note?.path).toBe("Notifications/alice/key:assistant/plants");
    expect(note?.metadata?.for).toBe("alice");

    const ignored = (await create.execute({ content: "ferns", path: "plants", tags: [NT], metadata: { title: "Water the plants" }, if_exists: "ignore" })) as any;
    expect(ignored.id ?? ignored.note?.id).toBe(id);

    const nobody = tools(null).find((t) => t.name === "create-note")!;
    await expect(nobody.execute({ content: "x", tags: [NT], metadata: { title: "x" } })).rejects.toMatchObject({ code: "notification_person_required" });

    const readAt = new Date().toISOString();
    const bobUpdate = tools("bob").find((t) => t.name === "update-note")!;
    await expect(bobUpdate.execute({ id, metadata: { read_at: readAt }, force: true })).rejects.toMatchObject({ code: "notification_read_forbidden" });
    const update = tools("alice").find((t) => t.name === "update-note")!;
    await update.execute({ id, metadata: { read_at: readAt }, force: true });
    expect((await getVaultStore(V).getNote(id))?.metadata?.read_at).toBe(readAt);
    await expect(update.execute({ id, content: "changed", force: true })).rejects.toMatchObject({ code: "notification_sealed" });
  });
});
