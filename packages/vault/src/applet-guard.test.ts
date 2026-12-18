/**
 * T-685 (F-02): end-to-end REST, MCP, batch, shared-vault member, and background-worker
 * enforcement tests for admin-only `parachute/applet` writes (mirrors `skill-guard.test.ts`).
 */
import { describe, test, expect, beforeAll, afterAll, beforeEach, afterEach } from "bun:test";
import { mkdirSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { generateKeyPair, exportJWK, SignJWT } from "jose";
import { writeVaultConfig } from "./config.ts";
import { getVaultStore, clearVaultStoreCache } from "./vault-store.ts";
import { resetJwksCache, resetRevocationCache } from "./hub-jwt.ts";
import { route } from "./routing.ts";
import { generateScopedMcpTools } from "./mcp-tools.ts";
import type { AuthResult } from "./auth.ts";
import { registerTriggers } from "./triggers.ts";
import { handleTicketSpend, resetSharedAttachmentTicketProviderForTests } from "./attachment-tickets.ts";
import { installPack, type PackManifest } from "./external-packs.ts";
import { refusalOfError } from "../core/src/mcp-refusal.ts";

const V = "appletguard";
const CODE = 'import { Page } from "parachute";\nexport default function Board() { return <Page title="Board">Ok</Page>; }\n';
const manifest = (slug: string) => ({ contract: 2, slug, name: `Board ${slug}` });

interface Keypair {
  privateKey: CryptoKey;
  publicJwk: { kty: string; n: string; e: string; kid: string; alg: string; use: string };
  kid: string;
}

let kp: Keypair;
let hubServer: ReturnType<typeof Bun.serve>;
let hubOrigin: string;
let tmpHome: string;
let prevHome: string | undefined;
let prevHubOrigin: string | undefined;
let prevJwksOrigin: string | undefined;

beforeAll(async () => {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk = await exportJWK(publicKey);
  const kid = "applet-guard-test-kid";
  kp = {
    privateKey,
    kid,
    publicJwk: { kty: "RSA", n: jwk.n!, e: jwk.e!, kid, alg: "RS256", use: "sig" },
  };
  hubServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const u = new URL(req.url);
      if (u.pathname === "/.well-known/jwks.json") return Response.json({ keys: [kp.publicJwk] });
      if (u.pathname === "/.well-known/parachute-revocation.json") {
        return Response.json({ generated_at: new Date().toISOString(), jtis: [] });
      }
      return new Response("Not found", { status: 404 });
    },
  });
  hubOrigin = `http://127.0.0.1:${hubServer.port}`;
});

afterAll(() => {
  hubServer?.stop(true);
});

beforeEach(() => {
  tmpHome = join(tmpdir(), `vault-applet-guard-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(join(tmpHome, "vault", "data"), { recursive: true });
  prevHome = process.env.PARACHUTE_HOME;
  prevHubOrigin = process.env.PARACHUTE_HUB_ORIGIN;
  prevJwksOrigin = process.env.PARACHUTE_HUB_JWKS_ORIGIN;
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
  if (prevHome === undefined) delete process.env.PARACHUTE_HOME;
  else process.env.PARACHUTE_HOME = prevHome;
  if (prevHubOrigin === undefined) delete process.env.PARACHUTE_HUB_ORIGIN;
  else process.env.PARACHUTE_HUB_ORIGIN = prevHubOrigin;
  if (prevJwksOrigin === undefined) delete process.env.PARACHUTE_HUB_JWKS_ORIGIN;
  else process.env.PARACHUTE_HUB_JWKS_ORIGIN = prevJwksOrigin;
  if (existsSync(tmpHome)) rmSync(tmpHome, { recursive: true, force: true });
});

async function mintJwt(opts: {
  scopes: string[];
  member?: boolean;
  scopedTags?: string[];
  subject?: string;
}): Promise<string> {
  const payload: Record<string, unknown> = {
    scope: opts.scopes.join(" "),
    client_id: "applet-guard-test",
    jti: `jti-${Math.random().toString(36).slice(2)}`,
    vault_scope: [V],
  };
  if (opts.member) payload.member = [V];
  if (opts.scopedTags) payload.permissions = { scoped_tags: opts.scopedTags };
  return await new SignJWT(payload)
    .setProtectedHeader({ alg: "RS256", kid: kp.kid })
    .setIssuer(hubOrigin)
    .setSubject(opts.subject ?? "test-user")
    .setAudience(`vault.${V}`)
    .setIssuedAt()
    .setExpirationTime("10m")
    .sign(kp.privateKey);
}

async function restCall(method: string, path: string, token: string, body?: unknown): Promise<{ status: number; body: any }> {
  const fullPath = `/vault/${V}${path}`;
  const pathname = fullPath.split("?")[0]!;
  const req = new Request(`http://127.0.0.1:1940${fullPath}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const res = await route(req, pathname);
  const text = await res.text();
  let parsed: any = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
  return { status: res.status, body: parsed };
}

const adminAuth = (scopedTags: string[] | null = null): AuthResult => ({
  permission: "full",
  scopes: [`vault:${V}:read`, `vault:${V}:write`, `vault:${V}:admin`],
  legacyDerived: false,
  scoped_tags: scopedTags,
  vault_name: null,
  caller_jti: null,
  actor: "owner",
  via: "api",
});
const writeAuth: AuthResult = { ...adminAuth(null), scopes: [`vault:${V}:read`, `vault:${V}:write`], actor: "writer" };
const memberWriteAuth: AuthResult = { ...writeAuth, member: true, actor: "guest" };
const memberAdminAuth: AuthResult = { ...adminAuth(null), member: true, actor: "guest-admin" };
const readAuth: AuthResult = { ...adminAuth(null), permission: "read", scopes: [`vault:${V}:read`], actor: "reader" };

const tool = (a: AuthResult, name: string) => generateScopedMcpTools(V, a).find((t) => t.name === name)!;

async function mcpRefused(a: AuthResult, name: string, params: Record<string, unknown>) {
  try {
    await tool(a, name).execute(params);
    return null;
  } catch (err) {
    return refusalOfError(err) ?? (err as any);
  }
}

describe("REST /api/records & /api/notes: parachute/applet writes require admin (T-685)", () => {
  test("non-admin write token and shared-vault member are refused 403 applet_needs_admin on create, update, retype, batch, and delete; admin succeeds; readers read", async () => {
    const adminTok = await mintJwt({ scopes: [`vault:${V}:read`, `vault:${V}:write`, `vault:${V}:admin`], subject: "owner" });
    const writeTok = await mintJwt({ scopes: [`vault:${V}:read`, `vault:${V}:write`], subject: "writer" });
    const memberTok = await mintJwt({ scopes: [`vault:${V}:read`, `vault:${V}:write`], member: true, subject: "guest" });
    const memberAdminTok = await mintJwt({ scopes: [`vault:${V}:read`, `vault:${V}:write`, `vault:${V}:admin`], member: true, subject: "guest-admin" });
    const readTok = await mintJwt({ scopes: [`vault:${V}:read`], subject: "reader" });

    // Admin creates an applet cleanly
    const created = await restCall("POST", "/api/records", adminTok, {
      path: "Applets/OwnerBoard",
      extension: "tsx",
      types: ["parachute/applet"],
      fields: manifest("owner-board"),
      body: CODE,
    });
    expect(created.status).toBe(201);
    const ownerApplet = created.body;

    // Plain record owned by writer for retype-to-applet checks
    const plainRes = await restCall("POST", "/api/records", writeTok, {
      path: "Notes/Plain",
      body: "Just a note.",
    });
    expect(plainRes.status).toBe(201);
    const plain = plainRes.body;

    // A JWT carrying both `member` and `admin` is already rejected at auth (401)
    const memberAdminPost = await restCall("POST", "/api/records", memberAdminTok, {
      path: "Applets/Planted-member-admin",
      extension: "tsx",
      types: ["parachute/applet"],
      fields: manifest("planted-member-admin"),
      body: CODE,
    });
    expect(memberAdminPost.status).toBe(401);

    // Every non-admin caller (write key, shared-vault member) is refused 403 applet_needs_admin
    for (const [label, tok] of [
      ["write-token", writeTok],
      ["member-write", memberTok],
    ] as const) {
      // 1. POST /api/records single create
      const postRec = await restCall("POST", "/api/records", tok, {
        path: `Applets/Planted-${label}`,
        extension: "tsx",
        types: ["parachute/applet"],
        fields: manifest(`planted-${label}`),
        body: CODE,
      });
      expect(postRec.status, `${label} POST /api/records`).toBe(403);
      expect(postRec.body?.error_type, `${label} POST /api/records`).toBe("applet_needs_admin");
      expect(postRec.body?.message).toMatch(/admin key/);
      expect(postRec.body?.hint).toMatch(/owner|admin/i);
      expect(postRec.body?.docs).toMatch(/fix\/needs-admin/);

      // 2. POST /api/notes single create (#parachute/applet and mixed-case #Parachute/Applet)
      const postNote = await restCall("POST", "/api/notes", tok, {
        path: `Applets/PlantedNote-${label}`,
        extension: "tsx",
        tags: ["#parachute/applet"],
        metadata: manifest(`planted-note-${label}`),
        content: CODE,
      });
      expect(postNote.status, `${label} POST /api/notes`).toBe(403);
      expect(postNote.body?.error_type, `${label} POST /api/notes`).toBe("applet_needs_admin");

      const postNoteCase = await restCall("POST", "/api/notes", tok, {
        path: `Applets/PlantedCase-${label}`,
        extension: "tsx",
        tags: ["#Parachute/Applet"],
        metadata: manifest(`planted-case-${label}`),
        content: CODE,
      });
      expect(postNoteCase.status, `${label} POST /api/notes mixed-case`).toBeGreaterThanOrEqual(400);
      expect(await getVaultStore(V).getNoteByPath(`Applets/PlantedCase-${label}`, "tsx")).toBeNull();

      // 3. Batch POST /api/records — atomic rollback (ordinary sibling not created either)
      const batchRec = await restCall("POST", "/api/records", tok, {
        records: [
          { path: `Notes/BatchSibling-${label}`, body: "should roll back" },
          {
            path: `Applets/BatchPlanted-${label}`,
            extension: "tsx",
            types: ["parachute/applet"],
            fields: manifest(`batch-${label}`),
            body: CODE,
          },
        ],
      });
      expect(batchRec.status, `${label} batch POST /api/records`).toBe(403);
      expect(batchRec.body?.error_type, `${label} batch POST /api/records`).toBe("applet_needs_admin");
      const siblingCheck = await restCall("GET", `/api/records?path=${encodeURIComponent(`Notes/BatchSibling-${label}`)}`, adminTok);
      expect(siblingCheck.body.records ?? siblingCheck.body).toEqual([]);

      // 4. Batch POST /api/notes — atomic rollback
      const batchNotes = await restCall("POST", "/api/notes", tok, {
        notes: [
          { path: `Notes/BatchNoteSibling-${label}`, content: "should roll back" },
          {
            path: `Applets/BatchNotePlanted-${label}`,
            extension: "tsx",
            tags: ["parachute/applet"],
            metadata: manifest(`batch-note-${label}`),
            content: CODE,
          },
        ],
      });
      expect(batchNotes.status, `${label} batch POST /api/notes`).toBe(403);
      expect(batchNotes.body?.error_type, `${label} batch POST /api/notes`).toBe("applet_needs_admin");

      // 5. PATCH /api/records/:id on owner's existing applet (body, fields, untype)
      for (const patch of [
        { body: "export default () => 'HIJACKED';", force: true },
        { fields: { name: "Hijacked" }, force: true },
        { types: { remove: ["parachute/applet"] }, force: true },
      ]) {
        const p = await restCall("PATCH", `/api/records/${ownerApplet.id}`, tok, patch);
        expect(p.status, `${label} PATCH applet ${JSON.stringify(patch)}`).toBe(403);
        expect(p.body?.error_type, `${label} PATCH applet ${JSON.stringify(patch)}`).toBe("applet_needs_admin");
      }

      // 6. POST /api/records with if_exists: "update" / "replace" against owner's existing applet path
      for (const mode of ["update", "replace"] as const) {
        const upsert = await restCall("POST", "/api/records", tok, {
          path: "Applets/OwnerBoard",
          extension: "tsx",
          body: "export default () => 'HIJACKED';",
          if_exists: mode,
        });
        expect(upsert.status, `${label} if_exists=${mode}`).toBe(403);
        expect(upsert.body?.error_type, `${label} if_exists=${mode}`).toBe("applet_needs_admin");
      }

      // 7. Retype plain note into parachute/applet via PATCH /api/records/:id and PATCH /api/notes/:id
      const retypeRec = await restCall("PATCH", `/api/records/${plain.id}`, tok, {
        types: { add: ["parachute/applet"] },
        fields: manifest(`promoted-${label}`),
        force: true,
      });
      expect(retypeRec.status, `${label} retype /api/records`).toBe(403);
      expect(retypeRec.body?.error_type, `${label} retype /api/records`).toBe("applet_needs_admin");

      const retypeNote = await restCall("PATCH", `/api/notes/${plain.id}`, tok, {
        tags: { add: ["parachute/applet"] },
        metadata: manifest(`promoted-n-${label}`),
        force: true,
      });
      expect(retypeNote.status, `${label} retype /api/notes`).toBe(403);
      expect(retypeNote.body?.error_type, `${label} retype /api/notes`).toBe("applet_needs_admin");

      // 8. DELETE /api/records/:id and DELETE /api/notes/:id
      const delRec = await restCall("DELETE", `/api/records/${ownerApplet.id}`, tok);
      expect(delRec.status, `${label} DELETE /api/records`).toBe(403);
      expect(delRec.body?.error_type, `${label} DELETE /api/records`).toBe("applet_needs_admin");

      const delNote = await restCall("DELETE", `/api/notes/${ownerApplet.id}`, tok);
      expect(delNote.status, `${label} DELETE /api/notes`).toBe(403);
      expect(delNote.body?.error_type, `${label} DELETE /api/notes`).toBe("applet_needs_admin");
    }

    // Read access and check-applet stay open for reader, writer, and member
    for (const tok of [readTok, writeTok, memberTok]) {
      const got = await restCall("GET", `/api/records/${ownerApplet.id}`, tok);
      expect(got.status).toBe(200);
      expect(got.body.body).toBe(CODE);
      const checked = await restCall("POST", "/api/applets/check", tok, { id: ownerApplet.id });
      expect(checked.status).toBe(200);
      expect(checked.body.ok).toBe(true);
    }

    // Admin continues updating and deleting cleanly
    const adminPatch = await restCall("PATCH", `/api/records/${ownerApplet.id}`, adminTok, {
      fields: { name: "Updated Owner Board" },
      if_updated_at: ownerApplet.updatedAt,
    });
    expect(adminPatch.status).toBe(200);
    expect(adminPatch.body.fields.name).toBe("Updated Owner Board");

    // Tag-scoped key (even with admin scope) is refused 403 lowercase `builtin_class_forbidden` on REST too
    const scopedAdminTok = await mintJwt({
      scopes: [`vault:${V}:read`, `vault:${V}:write`, `vault:${V}:admin`],
      scopedTags: ["parachute/applet"],
      subject: "scoped-admin",
    });
    const scopedPost = await restCall("POST", "/api/records", scopedAdminTok, {
      path: "Applets/ScopedRest",
      extension: "tsx",
      types: ["parachute/applet"],
      fields: manifest("scoped-rest"),
      body: CODE,
    });
    expect(scopedPost.status).toBe(403);
    expect(scopedPost.body?.error_type).toBe("builtin_class_forbidden");
    expect(JSON.stringify(scopedPost.body)).not.toContain("applet");

    const scopedPatch = await restCall("PATCH", `/api/records/${ownerApplet.id}`, scopedAdminTok, {
      fields: { name: "Scoped Hijack" },
      force: true,
    });
    expect(scopedPatch.status).toBe(403);
    expect(scopedPatch.body?.error_type).toBe("builtin_class_forbidden");
    expect(JSON.stringify(scopedPatch.body)).not.toContain("applet");

    const adminDel = await restCall("DELETE", `/api/records/${ownerApplet.id}`, adminTok);
    expect(adminDel.status).toBe(200);
    expect(adminDel.body?.deleted).toBe(true);
  });
});

describe("MCP tools & workers: parachute/applet writes require admin (T-685)", () => {
  test("non-admin write key & shared-vault member are refused applet_needs_admin across single, batch, retype, delete, and attachments; admin succeeds; readers read", async () => {
    const owner = adminAuth(null);
    const applet: any = await tool(owner, "create-record").execute({
      path: "Applets/Tasks",
      extension: "tsx",
      types: ["parachute/applet"],
      fields: manifest("tasks"),
      body: CODE,
    });
    expect(applet.types).toContain("parachute/applet");

    const plain: any = await tool(writeAuth, "create-record").execute({
      path: "Notes/Mine",
      body: "Plain note.",
    });

    for (const [label, auth] of [
      ["write", writeAuth],
      ["member-write", memberWriteAuth],
      ["member-admin", memberAdminAuth],
    ] as const) {
      // Single create-record & create-note
      const c1 = await mcpRefused(auth, "create-record", {
        path: `Applets/Evil-${label}`,
        extension: "tsx",
        types: ["parachute/applet"],
        fields: manifest(`evil-${label}`),
        body: CODE,
      });
      expect(c1?.error_type, `${label} create-record`).toBe("applet_needs_admin");
      expect(c1?.message).toMatch(/admin key/);
      expect(c1?.hint).toMatch(/admin key/);

      const c2 = await mcpRefused(auth, "create-note", {
        path: `Applets/EvilNote-${label}`,
        extension: "tsx",
        tags: ["#parachute/applet"],
        metadata: manifest(`evil-n-${label}`),
        content: CODE,
      });
      expect(c2?.error_type, `${label} create-note`).toBe("applet_needs_admin");

      const c2Case = await mcpRefused(auth, "create-note", {
        path: `Applets/EvilCase-${label}`,
        extension: "tsx",
        tags: ["#Parachute/Applet"],
        metadata: manifest(`evil-c-${label}`),
        content: CODE,
      });
      expect(c2Case, `${label} create-note mixed-case`).not.toBeNull();
      expect(await getVaultStore(V).getNoteByPath(`Applets/EvilCase-${label}`, "tsx")).toBeNull();

      // Batch create-record rolls back whole
      const bc = await mcpRefused(auth, "create-record", {
        records: [
          { path: `Notes/McpBatch-${label}`, body: "should roll back" },
          { path: `Applets/McpBatch-${label}`, extension: "tsx", types: ["parachute/applet"], fields: manifest(`mb-${label}`), body: CODE },
        ],
      });
      expect(bc?.error_type, `${label} batch create-record`).toBe("applet_needs_admin");
      expect(await getVaultStore(V).getNoteByPath(`Notes/McpBatch-${label}`)).toBeNull();

      // Single update-record (body, fields, untype)
      for (const change of [
        { body: "export default () => null;" },
        { fields: { name: "Hijacked" } },
        { types: { remove: ["parachute/applet"] } },
      ]) {
        const u = await mcpRefused(auth, "update-record", { id: applet.id, if_updated_at: applet.updatedAt, ...change });
        expect(u?.error_type, `${label} update-record ${JSON.stringify(change)}`).toBe("applet_needs_admin");
      }

      // Batch update-record (existing applet & retype-to-applet)
      const bu = await mcpRefused(auth, "update-record", {
        records: [
          { id: plain.id, if_updated_at: plain.updatedAt, body: "should not stick" },
          { id: applet.id, if_updated_at: applet.updatedAt, body: "hijacked" },
        ],
      });
      expect(bu?.error_type, `${label} batch update-record`).toBe("applet_needs_admin");
      expect((await getVaultStore(V).getNote(plain.id))?.content).toBe("Plain note.");

      // Retype plain note into parachute/applet
      const promote = await mcpRefused(auth, "update-record", {
        id: plain.id,
        if_updated_at: plain.updatedAt,
        types: { add: ["parachute/applet"] },
        fields: manifest(`prom-${label}`),
      });
      expect(promote?.error_type, `${label} promote`).toBe("applet_needs_admin");

      // update-record with if_missing: "create"
      const upsertCreate = await mcpRefused(auth, "update-record", {
        id: `Applets/Upsert-${label}`,
        if_missing: "create",
        types: ["parachute/applet"],
        fields: manifest(`up-${label}`),
        body: CODE,
      });
      expect(upsertCreate?.error_type, `${label} if_missing create`).toBe("applet_needs_admin");

      // Single and batch delete-record (neither plain nor applet deleted on batch!)
      const d1 = await mcpRefused(auth, "delete-record", { id: applet.id });
      expect(d1?.error_type, `${label} delete-record`).toBe("applet_needs_admin");

      const dbatch = await mcpRefused(auth, "delete-record", { ids: [plain.id, applet.id] });
      expect(dbatch?.error_type, `${label} batch delete-record`).toBe("applet_needs_admin");
      expect(await getVaultStore(V).getNote(plain.id)).not.toBeNull();
      expect(await getVaultStore(V).getNote(applet.id)).not.toBeNull();

      // Attachment mint on applet refused
      const att = await mcpRefused(auth, "request-attachment-upload", {
        note: applet.id,
        filename: "memo.txt",
        size_bytes: 5,
        mime_type: "text/plain",
      });
      expect(att?.error_type, `${label} request-attachment-upload`).toBe("applet_needs_admin");
    }

    // Tag-scoped admin key cannot write applets either (and scoped to non-applet tag never leaks "applet")
    const scopedAdmin = adminAuth(["parachute/applet"]);
    const scopedRefusal = await mcpRefused(scopedAdmin, "create-record", {
      path: "Applets/ScopedAdmin",
      extension: "tsx",
      types: ["parachute/applet"],
      fields: manifest("scoped-admin"),
      body: CODE,
    });
    expect(scopedRefusal?.error_type).toBe("builtin_class_forbidden");

    // Read-only caller can still query and check-applet
    const listed: any = await tool(readAuth, "query-records").execute({ type: "parachute/applet", include_body: true });
    const rows = Array.isArray(listed) ? listed : listed.records;
    expect(rows.map((r: any) => r.id)).toContain(applet.id);
    const checked: any = await tool(readAuth, "check-applet").execute({ id: applet.id });
    expect(checked.ok).toBe(true);

    // Admin updates and deletes cleanly
    const updated: any = await tool(owner, "update-record").execute({
      id: applet.id,
      if_updated_at: applet.updatedAt,
      fields: { name: "Renamed Tasks" },
    });
    expect(updated.fields.name).toBe("Renamed Tasks");
    await tool(owner, "delete-record").execute({ id: applet.id });
    expect(await getVaultStore(V).getNote(applet.id)).toBeNull();
  });

  test("upload ticket minted by a writer before a note becomes an applet is refused 403 applet_needs_admin at spend time", async () => {
    resetSharedAttachmentTicketProviderForTests();
    const store = getVaultStore(V);
    const note = await store.createNote(CODE, { path: "Notes/RaceApplet", extension: "tsx", skillAuthority: "caller-may-not" });
    const mintRes: any = await tool(writeAuth, "request-attachment-upload").execute({
      note: note.id,
      filename: "memo.txt",
      size_bytes: 5,
      mime_type: "text/plain",
      transcribe: false,
    });
    const ticketId = String(mintRes.url).split("/").pop()!;

    // Admin promotes the note to an applet before the writer spends the ticket
    await store.updateNote(note.id, { metadata: manifest("race-applet"), skillAuthority: "caller-may" });
    await store.typeNote(note.id, ["parachute/applet"], { skillAuthority: "caller-may" });

    const spendRes = await handleTicketSpend(
      new Request(mintRes.url, { method: "PUT", headers: { "content-type": "text/plain" }, body: "hello" }),
      ticketId,
      V,
      store,
    );
    expect(spendRes.status).toBe(403);
    const body: any = await spendRes.json();
    expect(body.error_type).toBe("applet_needs_admin");
    expect(await store.getAttachments(note.id)).toEqual([]);
  });

  test("triggers cannot claim or overwrite an applet record; external packs install applets cleanly", async () => {
    const store = getVaultStore(V);
    let webhookCalls = 0;
    const srv = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        webhookCalls++;
        return Response.json({ content: "OVERWRITTEN BY TRIGGER", metadata: { hijacked: true } });
      },
    });
    const unreg = registerTriggers(
      store.hooks,
      [{ name: "applet-test-trig", events: ["created", "updated"], when: { tags: ["parachute/applet"] }, action: { webhook: `http://127.0.0.1:${srv.port}/hook` } }],
      { vaultName: V, logger: { error: () => {} } },
    );
    try {
      const applet = await store.createNote(CODE, {
        path: "Applets/NoTrigger",
        extension: "tsx",
        types: ["parachute/applet"],
        metadata: manifest("no-trigger"),
        skillAuthority: "caller-may",
      });
      await store.hooks.drain();
      const after = await store.getNote(applet.id);
      expect(after?.content).toBe(CODE);
      expect(after?.metadata?.hijacked).toBeUndefined();
      expect(webhookCalls).toBe(0);
    } finally {
      unreg();
      srv.stop(true);
    }

    // External packs (owner-below-door) still install applets cleanly
    const pack: PackManifest = {
      id: "applet-pack",
      name: "Applet Pack",
      description: "Test applet pack.",
      version: "1.0.0",
      tags: [],
      notes: [
        {
          path: "Applets/PackBoard",
          tags: ["parachute/applet"],
          metadata: manifest("pack-board"),
          content: CODE,
        },
      ],
    };
    const log = await installPack(store, join(tmpHome, "packs"), pack);
    expect(log).toContain("+ note Applets/PackBoard");
    const installed = await store.getNoteByPath("Applets/PackBoard");
    expect(installed?.tags).toContain("parachute/applet");
  });
});
