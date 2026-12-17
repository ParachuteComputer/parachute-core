/**
 * T-685 Round 5b Core Security & Hardening regression suite:
 *   1. [P0] Tag-scoped keys fail closed (403 tag_scope_violation) on REST + MCP version history & restore
 *      (private_tag -> redact -> public_ok, untagged -> redact -> public_ok, hidden note -> 404).
 *   2. [P1] GET /api paging instruction, migrate transform discovery + 400 hints (never "undefined"),
 *      conformance endpoint discovery + Allow: POST on 405.
 *   3. [P1] doctor({ deep: true }) orphaned assets detection (with 1-hour grace window) and
 *      doctor schema enum/strict drift detection (scope-safe).
 *   4. [P2] POST /api/records/:id/attachments rejects NUL bytes and control characters with HTTP 400.
 */
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateKeyPair, exportJWK, SignJWT } from "jose";
import { route } from "./routing.ts";
import { resetJwksCache, resetRevocationCache } from "./hub-jwt.ts";
import { assetsDir, writeVaultConfig } from "./config.ts";
import { getVaultStore, clearVaultStoreCache } from "./vault-store.ts";
import { generateScopedMcpTools } from "./mcp-tools.ts";

const VAULT = "r5b";

let taskDir: string;
let savedHome: string | undefined;
let savedOrigin: string | undefined;
let savedJwks: string | undefined;
let origin: string;
let server: ReturnType<typeof Bun.serve>;
let privateKey: CryptoKey;
let store: ReturnType<typeof getVaultStore>;

beforeEach(async () => {
  savedHome = process.env.PARACHUTE_HOME;
  savedOrigin = process.env.PARACHUTE_HUB_ORIGIN;
  savedJwks = process.env.PARACHUTE_HUB_JWKS_ORIGIN;
  taskDir = mkdtempSync(join(tmpdir(), "vault-r5b-"));
  process.env.PARACHUTE_HOME = taskDir;
  writeVaultConfig({
    name: VAULT,
    api_keys: [],
    created_at: new Date().toISOString(),
  });
  store = getVaultStore(VAULT);

  const keys = await generateKeyPair("RS256", { extractable: true });
  privateKey = keys.privateKey;
  const jwk = await exportJWK(keys.publicKey);
  server = Bun.serve({
    port: 0,
    fetch(req) {
      if (new URL(req.url).pathname === "/.well-known/jwks.json") {
        return Response.json({ keys: [{ ...jwk, kid: "r5b-key", alg: "RS256", use: "sig" }] });
      }
      return Response.json({ generated_at: new Date().toISOString(), jtis: [] });
    },
  });
  origin = `http://127.0.0.1:${server.port}`;
  process.env.PARACHUTE_HUB_ORIGIN = origin;
  process.env.PARACHUTE_HUB_JWKS_ORIGIN = origin;
  resetJwksCache();
  resetRevocationCache();
});

afterEach(() => {
  server.stop(true);
  clearVaultStoreCache();
  rmSync(taskDir, { recursive: true, force: true });
  for (const [k, v] of [
    ["PARACHUTE_HOME", savedHome],
    ["PARACHUTE_HUB_ORIGIN", savedOrigin],
    ["PARACHUTE_HUB_JWKS_ORIGIN", savedJwks],
  ] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  resetJwksCache();
  resetRevocationCache();
});

async function mintToken(opts: { verb?: "read" | "write" | "admin"; scopedTags?: string[] | null } = {}): Promise<string> {
  const verb = opts.verb ?? "write";
  const scopes =
    verb === "admin"
      ? `vault:${VAULT}:read vault:${VAULT}:write vault:${VAULT}:admin`
      : verb === "write"
        ? `vault:${VAULT}:read vault:${VAULT}:write`
        : `vault:${VAULT}:read`;
  return new SignJWT({
    scope: scopes,
    client_id: "r5b-test",
    ...(opts.scopedTags ? { permissions: { scoped_tags: opts.scopedTags } } : {}),
  })
    .setProtectedHeader({ alg: "RS256", kid: "r5b-key" })
    .setIssuer(origin)
    .setSubject("tester")
    .setAudience(`vault.${VAULT}`)
    .setIssuedAt()
    .setExpirationTime("5m")
    .setJti(crypto.randomUUID())
    .sign(privateKey);
}

async function api(
  subpath: string,
  opts: {
    method?: string;
    body?: unknown;
    verb?: "read" | "write" | "admin";
    scopedTags?: string[] | null;
    headers?: Record<string, string>;
  } = {},
): Promise<{ status: number; headers: Headers; text: string; body: any }> {
  const token = await mintToken({ verb: opts.verb, scopedTags: opts.scopedTags });
  const full = `/vault/${VAULT}/api${subpath}`;
  const req = new Request(`http://localhost${full}`, {
    method: opts.method ?? "GET",
    headers: {
      Authorization: `Bearer ${token}`,
      ...(opts.body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(opts.headers ?? {}),
    },
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  });
  const res = await route(req, new URL(req.url).pathname);
  const text = await res.text();
  let body: any = text;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {}
  return { status: res.status, headers: res.headers, text, body };
}

function mcpTool(toolName: string, scopedTags: string[] | null, verb: "read" | "write" | "admin" = "write") {
  const scopes =
    verb === "admin"
      ? [`vault:${VAULT}:read`, `vault:${VAULT}:write`, `vault:${VAULT}:admin`]
      : verb === "write"
        ? [`vault:${VAULT}:read`, `vault:${VAULT}:write`]
        : [`vault:${VAULT}:read`];
  const tool = generateScopedMcpTools(VAULT, {
    permission: verb === "read" ? "read" : "full",
    scopes,
    legacyDerived: false,
    scoped_tags: scopedTags,
    vault_name: null,
    caller_jti: null,
    actor: "tester",
    via: "api",
  }).find((t) => t.name === toolName);
  if (!tool) throw new Error(`MCP tool ${toolName} not found`);
  return tool.execute;
}

describe("T-685 P0 — tag-scoped keys cannot read or restore pre-scope version history", () => {
  for (const scenario of [
    { name: "private_tag -> redact -> public_ok", initialTags: ["private_tag"], canary: "CANARY_PRIVATE_SECRET_7731" },
    { name: "untagged -> redact -> public_ok", initialTags: [], canary: "CANARY_UNTAGGED_SECRET_8842" },
  ]) {
    test(`${scenario.name}: REST /versions, /versions/:ix, /restore and MCP versions refuse 403 with zero canary leak`, async () => {
      // 1. Owner creates a secret record outside `public_ok`, then redacts & retags it into `public_ok` via REST.
      const rec = await store.createNote(scenario.canary, {
        path: `Records/${scenario.name.replace(/\W+/g, "-")}`,
        tags: scenario.initialTags,
      });
      const patchRes = await api(`/records/${rec.id}`, {
        method: "PATCH",
        body: {
          body: "Redacted public summary",
          tags: { add: ["public_ok"], ...(scenario.initialTags.length > 0 ? { remove: scenario.initialTags } : {}) },
          if_updated_at: rec.updatedAt,
        },
        verb: "write",
      });
      expect(patchRes.status).toBe(200);
      const updated = patchRes.body;
      expect(updated.body).toBe("Redacted public summary");

      // 2. Scoped key (`scoped_tags: ["public_ok"]`) CAN read the live redacted record, with no canary.
      const live = await api(`/records/${rec.id}`, { verb: "read", scopedTags: ["public_ok"] });
      expect(live.status).toBe(200);
      expect(live.text).toContain("Redacted public summary");
      expect(live.text).not.toContain(scenario.canary);

      // 3. Every REST history read and restore endpoint refuses 403 tag_scope_violation with zero canary leak.
      for (const path of [
        `/records/${rec.id}/versions`,
        `/records/${rec.id}/versions/0`,
        `/notes/${rec.id}/versions`,
        `/notes/${rec.id}/versions/0`,
      ]) {
        const res = await api(path, { verb: "read", scopedTags: ["public_ok"] });
        expect(res.status, `GET ${path}`).toBe(403);
        expect(res.body.error_type).toBe("tag_scope_violation");
        expect(res.text).not.toContain(scenario.canary);
      }

      for (const path of [`/records/${rec.id}/restore`, `/notes/${rec.id}/restore`]) {
        const res = await api(path, {
          method: "POST",
          body: { version_ix: 0, if_updated_at: updated!.updatedAt },
          verb: "write",
          scopedTags: ["public_ok"],
        });
        expect(res.status, `POST ${path}`).toBe(403);
        expect(res.body.error_type).toBe("tag_scope_violation");
        expect(res.text).not.toContain(scenario.canary);
      }

      // Live record was NOT resurrected by the refused restore attempts.
      expect((await store.getNote(rec.id))!.content).toBe("Redacted public summary");

      // 4. MCP query-records & query-notes versions refuse with tag_scope_violation and zero canary leak.
      const qRecords = mcpTool("query-records", ["public_ok"], "read");
      const qNotes = mcpTool("query-notes", ["public_ok"], "read");
      for (const [label, reply] of [
        ["query-records list", await qRecords({ versions: { id: rec.id } })],
        ["query-records v0", await qRecords({ versions: { id: rec.id, version_ix: 0 } })],
        ["query-notes list", await qNotes({ versions: { note_id: rec.id } })],
        ["query-notes v0", await qNotes({ versions: { note_id: rec.id, version_ix: 0 } })],
      ] as const) {
        expect((reply as any).error_type, label).toBe("tag_scope_violation");
        expect(JSON.stringify(reply), label).not.toContain(scenario.canary);
      }

      // 5. Unscoped owner key STILL reads history and version 0 normally.
      const ownerList = await api(`/records/${rec.id}/versions`, { verb: "read" });
      expect(ownerList.status).toBe(200);
      expect(ownerList.body.total).toBeGreaterThanOrEqual(1);
      const ownerV0 = await api(`/records/${rec.id}/versions/0`, { verb: "read" });
      expect(ownerV0.status).toBe(200);
      expect(ownerV0.text).toContain(scenario.canary);
    });
  }

  test("still-private out-of-scope record returns 404 (no existence oracle) on /versions", async () => {
    const hidden = await store.createNote("TOP_SECRET_9911", { tags: ["private_tag"] });
    await store.updateNote(hidden.id, { content: "TOP_SECRET_9911_v2" });
    const res = await api(`/records/${hidden.id}/versions`, { verb: "read", scopedTags: ["public_ok"] });
    expect(res.status).toBe(404);
    expect(res.text).not.toContain("TOP_SECRET_9911");
  });
});

describe("T-685 P1 — GET /api paging, migrate hints, and conformance discovery + 405 Allow", () => {
  test("GET /api fixes shapes.paging, documents transform kinds and POST /api/types/:name/conformance", async () => {
    const jsonBrief = await api("?format=json", { verb: "write" });
    expect(jsonBrief.status).toBe(200);
    expect(jsonBrief.body.shapes.paging).not.toMatch(/next_cursor`? is null/);
    expect(jsonBrief.body.shapes.paging).toContain("Stop when a page comes back empty");
    expect(jsonBrief.body.shapes.paging).toMatch(/watermark/i);

    const validKinds = ["to_string", "to_int", "to_number", "to_boolean", "rename", "remap", "set_default"];
    for (const kind of validKinds) {
      expect(jsonBrief.body.shapes.migrate).toContain(kind);
    }
    expect(
      jsonBrief.body.endpoints.some((e: any) => e.method === "POST" && e.path === "/api/types/:name/conformance"),
    ).toBe(true);

    // Read-only key also sees POST /api/types/:name/conformance.
    const readBrief = await api("?format=json", { verb: "read" });
    expect(readBrief.status).toBe(200);
    expect(
      readBrief.body.endpoints.some((e: any) => e.method === "POST" && e.path === "/api/types/:name/conformance"),
    ).toBe(true);

    // Markdown form also carries the fixed paging rule and migrate kinds.
    const mdBrief = await api("", { verb: "write" });
    expect(mdBrief.status).toBe(200);
    expect(mdBrief.text).not.toMatch(/next_cursor`? is null/);
    expect(mdBrief.text).toContain("Stop when a page comes back empty");
    expect(mdBrief.text).toContain("POST /api/types/:name/conformance");
    for (const kind of validKinds) {
      expect(mdBrief.text).toContain(kind);
    }
  });

  test("POST /api/types/:name/migrate 400 never prints 'undefined' and returns hint listing valid kinds", async () => {
    await store.upsertTagRecord("task", { kind: "type", fields: { priority: { type: "string" } } });

    const missingKind = await api("/types/task/migrate", {
      method: "POST",
      body: { field: "priority", transform: {} },
      verb: "admin",
    });
    expect(missingKind.status).toBe(400);
    expect(missingKind.body.error).not.toContain("undefined");
    expect(typeof missingKind.body.hint).toBe("string");
    for (const kind of ["to_string", "to_int", "to_number", "to_boolean", "rename", "remap", "set_default"]) {
      expect(missingKind.body.hint).toContain(kind);
    }

    const badKind = await api("/types/task/migrate", {
      method: "POST",
      body: { field: "priority", transform: { kind: "bogus_op" } },
      verb: "admin",
    });
    expect(badKind.status).toBe(400);
    expect(badKind.body.error).toContain("bogus_op");
    expect(badKind.body.hint).toContain("to_int");
  });

  test("GET /api/types/:name/conformance returns 405 with Allow: POST header", async () => {
    await store.upsertTagRecord("task", { kind: "type", fields: { status: { type: "string" } } });
    const res = await api("/types/task/conformance", { method: "GET", verb: "read" });
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("POST");
    expect(res.body.error_type).toBe("method_not_allowed");
  });
});

describe("T-685 P1 — doctor orphan assets (deep) and schema enum/strict drift", () => {
  test("GET /api/doctor?deep=true flags unreferenced assets older than grace window and ignores fresh & attached files", async () => {
    const assetsRoot = assetsDir(VAULT);
    mkdirSync(join(assetsRoot, "2026-01-01"), { recursive: true });
    mkdirSync(join(assetsRoot, "2026-12-16"), { recursive: true });

    const stalePath = join(assetsRoot, "2026-01-01", "stale-orphan.bin");
    writeFileSync(stalePath, Buffer.from("stale-bytes-left-by-sigkill"));
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    utimesSync(stalePath, twoHoursAgo, twoHoursAgo);

    const freshPath = join(assetsRoot, "2026-12-16", "fresh-upload.bin");
    writeFileSync(freshPath, Buffer.from("fresh-upload-in-progress"));

    const attachedRel = "2026-01-01/attached.bin";
    const attachedPath = join(assetsRoot, attachedRel);
    writeFileSync(attachedPath, Buffer.from("attached-bytes"));
    utimesSync(attachedPath, twoHoursAgo, twoHoursAgo);
    const note = await store.createNote("has file", { tags: ["doc"] });
    await store.addAttachment(note.id, attachedRel, "application/octet-stream", undefined, { skillAuthority: "caller-may" });
    // An older or imported row may spell its file differently (`./` inside, other case): still the same file.
    const spelledPath = join(assetsRoot, "2026-01-01", "spelled.bin");
    writeFileSync(spelledPath, Buffer.from("spelled-bytes"));
    utimesSync(spelledPath, twoHoursAgo, twoHoursAgo);
    await store.addAttachment(note.id, "/2026-01-01/./Spelled.bin", "application/octet-stream", undefined, { skillAuthority: "caller-may" });

    // A file an older client uploaded and linked from a record's body, with no attachment row, is in use.
    const linkedPath = join(assetsRoot, "2026-01-01", "body-linked.bin");
    writeFileSync(linkedPath, Buffer.from("linked-bytes"));
    utimesSync(linkedPath, twoHoursAgo, twoHoursAgo);
    await store.createNote("![](/api/storage/2026-01-01/body-linked.bin)", { tags: ["doc"] });

    // Shallow doctor does NOT flag orphaned assets.
    const shallow = await api("/doctor", { verb: "admin" });
    expect(shallow.status).toBe(200);
    expect(shallow.body.findings.some((f: any) => f.type === "orphaned_asset")).toBe(false);

    // Deep doctor flags stale orphan, ignores fresh upload and attached file.
    const deep = await api("/doctor?deep=true", { verb: "admin" });
    expect(deep.status).toBe(200);
    const orphanFinding = deep.body.findings.find((f: any) => f.type === "orphaned_asset");
    expect(orphanFinding).toBeDefined();
    expect(orphanFinding.severity).toBe("info");
    expect(orphanFinding.detail).toContain("2026-01-01/stale-orphan.bin");
    expect(orphanFinding.detail).not.toContain("fresh-upload.bin");
    expect(orphanFinding.detail).not.toContain("attached.bin");
    expect(orphanFinding.detail).not.toContain("spelled.bin");
    expect(orphanFinding.detail).not.toContain("body-linked.bin");
    // MCP doctor: an unscoped admin gets the list, a read key never does.
    const mcpAdmin: any = await mcpTool("doctor", null, "admin")({ deep: true });
    expect(JSON.stringify(mcpAdmin)).toContain("stale-orphan.bin");
    const mcpRead: any = await mcpTool("doctor", null, "read")({ deep: true });
    expect(JSON.stringify(mcpRead)).not.toContain("stale-orphan.bin");
    // A read key's deep doctor never lists file names.
    const reader = await api("/doctor?deep=true", { verb: "read" });
    expect(reader.status).toBe(200);
    expect(reader.body.findings.some((f: any) => f.type === "orphaned_asset")).toBe(false);

    // With ASSETS_DIR every vault shares one folder, so this vault's rows can't tell orphans: no scan.
    clearVaultStoreCache();
    process.env.ASSETS_DIR = assetsRoot;
    try {
      store = getVaultStore(VAULT);
      const shared = await api("/doctor?deep=true", { verb: "admin" });
      expect(shared.status).toBe(200);
      expect(shared.body.findings.some((f: any) => f.type === "orphaned_asset")).toBe(false);
    } finally {
      delete process.env.ASSETS_DIR;
      clearVaultStoreCache();
      store = getVaultStore(VAULT);
    }
  });

  test("GET /api/doctor surfaces schema enum and strict drift and respects tag scope", async () => {
    // Write records first, then tighten schema (simulating pre-existing drift).
    const badEnum = await store.createNote("bad status", {
      path: "Tasks/BadStatus",
      tags: ["task"],
      metadata: { status: "limbo", priority: 1 },
    });
    await store.createNote("missing priority", {
      path: "Tasks/MissingPriority",
      tags: ["task"],
      metadata: { status: "open" },
    });
    await store.createNote("valid task", {
      path: "Tasks/Valid",
      tags: ["task"],
      metadata: { status: "done", priority: 2 },
    });
    await store.upsertTagRecord("task", {
      kind: "type",
      fields: {
        status: { type: "string", enum: ["open", "done"] },
        priority: { type: "integer", required: true, strict: true },
      },
    });
    await store.upsertTagRecord("other", { kind: "type" });
    await store.createNote("other record", { path: "Other/A", tags: ["other"] });
    await store.createNote("client", { path: "Clients/A", tags: ["client"], metadata: { address: { country: "XX" } } });
    await store.upsertTagRecord("client", {
      kind: "type",
      fields: { address: { type: "object", fields: { country: { type: "string", enum: ["US", "CA"] } } } },
    });
    // An indexed, non-strict field's type mismatch belongs to mixed_type_indexed_field, never to schema_drift,
    // even on a type that also has an enum field.
    await store.createNote("metric", { path: "Metrics/A", tags: ["metric"], metadata: { n: "high", unit: "kg" } });
    await store.upsertTagRecord("metric", {
      kind: "type",
      fields: { n: { type: "integer", indexed: true }, unit: { type: "string", enum: ["kg", "g"] } },
    });

    // Unscoped doctor surfaces both enum drift (task.status) and strict drift (task.priority).
    const unscoped = await api("/doctor", { verb: "read" });
    expect(unscoped.status).toBe(200);
    const drifts = unscoped.body.findings.filter((f: any) => f.type === "schema_drift");
    const statusDrift = drifts.find((f: any) => f.subject === "task.status");
    const priorityDrift = drifts.find((f: any) => f.subject === "task.priority");
    expect(statusDrift).toBeDefined();
    expect(statusDrift.detail).toContain("enum_mismatch");
    expect(statusDrift.detail).toContain("Tasks/BadStatus");
    expect(statusDrift.remedy).toContain("/api/types/task/conformance");
    expect(priorityDrift).toBeDefined();
    expect(priorityDrift.detail).toContain("missing_required");
    expect(priorityDrift.detail).toContain("the field is strict");
    expect(priorityDrift.detail).toContain("Tasks/MissingPriority");
    expect(priorityDrift.detail).not.toContain("Tasks/Valid");
    expect(drifts.some((f: any) => f.subject.startsWith("metric."))).toBe(false);
    // An enum inside an object field is drift too.
    expect(drifts.some((f: any) => f.subject === "client.address.country")).toBe(true);

    // Tag-scoped doctor for `other` sees ZERO `task` drift findings.
    const scoped = await api("/doctor", { verb: "read", scopedTags: ["other"] });
    expect(scoped.status).toBe(200);
    expect(scoped.body.findings.some((f: any) => f.type === "schema_drift")).toBe(false);
    expect(scoped.text).not.toContain(badEnum.id);
    expect(scoped.text).not.toContain("Tasks/BadStatus");
  });
});

describe("T-685 P2 — POST /api/records/:id/attachments rejects NUL bytes and control characters", () => {
  test("rejects NUL byte and control chars in path with HTTP 400 invalid_path", async () => {
    const rec = await store.createNote("attach target", { path: "Docs/Target", tags: ["doc"] });

    const nul = await api(`/records/${rec.id}/attachments`, {
      method: "POST",
      body: { path: "2026-12-16/evil\u0000.png", mimeType: "image/png" },
      verb: "write",
    });
    expect(nul.status).toBe(400);
    expect(nul.body.error_type).toBe("invalid_path");

    const ctrl = await api(`/records/${rec.id}/attachments`, {
      method: "POST",
      body: { path: "2026-12-16/bell\x07.png", mimeType: "image/png" },
      verb: "write",
    });
    expect(ctrl.status).toBe(400);
    expect(ctrl.body.error_type).toBe("invalid_path");

    // Valid path still succeeds.
    const ok = await api(`/records/${rec.id}/attachments`, {
      method: "POST",
      body: { path: "2026-12-16/good.png", mimeType: "image/png" },
      verb: "write",
    });
    expect(ok.status).toBe(201);
  });
});
