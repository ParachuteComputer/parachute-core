/**
 * Tests for T-797:
 *   1. `GET /api` self-describing HTTP API brief (markdown default, JSON on Accept/?format=json, scope-aware).
 *   2. REST errors (`400`, `403`, `404`, `409`, `422`, `428`) carry canonical `docs` links & `hint`.
 *   3. Unknown `GET` query params warn via `X-Parachute-Warnings` (`Did you mean ...?`) without breaking reads.
 *   4. Unknown write JSON body keys fail with HTTP 400 `unknown_parameter`, suggestion, `hint`, and `docs`,
 *      while documented aliases (`content`, `metadata`, `notes`) still succeed.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { SqliteStore } from "../store.js";
import { handleApiBrief } from "./api-brief.js";
import { handleFindPath } from "./find-path.js";
import { NO_TAG_SCOPE, NO_WRITE_CTX, type DoorHost, type RestAuth, type RestContext } from "./host.js";
import { handleNotes } from "./notes.js";
import { handleRecordsRest } from "./records.js";
import { handleTags } from "./tags.js";
import { handleVault } from "./vault.js";
import { recordsRoute } from "../rest-records.js";
import { DOCS_ORIGIN } from "../docs-tool.js";
import { PARACHUTE_VERSION } from "../version.js";
import { currentRestDocs, setRestDocs } from "./json.js";

// REST error docs come from the door's registered docs setting; another test file in this process (the box's
// routing) may have registered its own. These tests pin the unregistered default and put back what was there.
let registered: ReturnType<typeof currentRestDocs> = null;
beforeAll(() => {
  registered = currentRestDocs();
  setRestDocs(() => ({ origin: DOCS_ORIGIN, version: PARACHUTE_VERSION }));
});
afterAll(() => setRestDocs(() => registered));

function makeCtx(opts?: {
  vaultName?: string;
  description?: string | null;
  level?: "read" | "write" | "admin";
  scopedTags?: string[] | null;
  member?: boolean;
}): { ctx: RestContext; cleanup: () => void } {
  const db = new Database(":memory:");
  const store = new SqliteStore(db);
  const vaultName = opts?.vaultName ?? "trial";
  const level = opts?.level ?? "write";
  const host: DoorHost = {
    vaultName,
    privateTags: () => ({ state: "none" }),
    vaultInfo: () => ({ name: vaultName, description: opts?.description ?? "Trial vault for HTTP discovery." }),
  };
  const auth: RestAuth = {
    actor: "tester",
    via: "key:t797",
    scopes:
      level === "admin"
        ? [`vault:${vaultName}:read`, `vault:${vaultName}:write`, `vault:${vaultName}:admin`]
        : level === "write"
          ? [`vault:${vaultName}:read`, `vault:${vaultName}:write`]
          : [`vault:${vaultName}:read`],
    scopedTags: opts?.scopedTags ?? null,
    admin: level === "admin",
    write: level === "write" || level === "admin",
    ...(opts?.member ? { member: true } : {}),
  };
  const tagScope = opts?.scopedTags
    ? { allowed: new Set(opts.scopedTags), raw: opts.scopedTags }
    : NO_TAG_SCOPE;
  const writeCtx = {
    ...NO_WRITE_CTX,
    actor: "tester",
    via: "key:t797",
    typeWriteOnly: level === "write",
  };
  return {
    ctx: { store, host, tagScope, writeCtx, auth },
    cleanup: () => db.close(),
  };
}

function decodeWarnings(res: Response): Array<Record<string, unknown>> {
  const raw = res.headers.get("X-Parachute-Warnings");
  if (!raw) return [];
  return JSON.parse(decodeURIComponent(raw));
}

async function callRecords(ctx: RestContext, method: string, apiSubpath: string, body?: unknown): Promise<Response> {
  const pathname = apiSubpath.split("?")[0]!;
  const route = recordsRoute(pathname)!;
  const url = `https://my.parachute.computer/vault/${ctx.host.vaultName}/api${apiSubpath}`;
  const req = new Request(url, {
    method,
    headers: body !== undefined ? { "content-type": "application/json" } : {},
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return handleRecordsRest(req, route, `/vault/${ctx.host.vaultName}/api`, ctx, (twin) => {
    const twinSub = route.twin.startsWith("/notes") ? route.twin.slice("/notes".length) : route.twin.slice("/tags".length);
    return route.kind === "records" ? handleNotes(twin, twinSub, ctx) : handleTags(twin, twinSub, ctx);
  });
}

describe("GET /api — self-describing HTTP API brief (T-797)", () => {
  test("returns markdown by default for a write key with coordinates, auth, endpoints, rules, and vault brief", async () => {
    const { ctx, cleanup } = makeCtx({ level: "write" });
    try {
      await ctx.store.upsertTagRecord("task", {
        description: "Action items",
        kind: "type",
        fields: { status: { type: "string", enum: ["open", "done"], strict: true } },
      });

      const req = new Request("http://127.0.0.1:1940/vault/trial/api", {
        headers: {
          "x-forwarded-host": "my.parachute.computer",
          "x-forwarded-proto": "https",
        },
      });
      const res = await handleApiBrief(req, ctx);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
      expect(res.headers.get("vary")).toBe("Accept");

      const md = await res.text();
      expect(md).toContain("trial");
      expect(md).toContain("https://my.parachute.computer/vault/trial/api");
      expect(md).toContain("Authorization: Bearer <key>");
      expect(md).toContain("GET /api/vault");
      expect(md).toContain("GET /api/types");
      expect(md).toContain("GET /api/records");
      expect(md).toContain("POST /api/records");
      expect(md).toContain("PATCH /api/records/:id");
      expect(md).toContain("DELETE /api/records/:id");
      expect(md).toContain("PUT /api/types/:name");
      // An unscoped write key may evolve types losslessly on /api/types (routing's typeWriteOnly), so it sees them.
      expect(md).toContain("POST /api/types/:name/rename");
      expect(md).toContain("DELETE /api/types/:name");
      expect(md).toContain("PATCH /api/vault");
      expect(md).toContain("if_updated_at");
      expect(md).toContain("https://parachute.computer/docs/build/scripts/");
      expect(md).toContain("task");
      expect(md).toContain("Strict fields");
    } finally {
      cleanup();
    }
  });

  test("returns structured JSON on Accept: application/json and ?format=json", async () => {
    const { ctx, cleanup } = makeCtx({ level: "admin" });
    try {
      const byAccept = await handleApiBrief(
        new Request("https://my.parachute.computer/vault/trial/api", {
          headers: { accept: "application/json" },
        }),
        ctx,
      );
      expect(byAccept.status).toBe(200);
      expect(byAccept.headers.get("content-type")).toContain("application/json");
      const body = (await byAccept.json()) as any;
      expect(body.vault).toBe("trial");
      expect(body.base_url).toBe("https://my.parachute.computer/vault/trial/api");
      expect(body.auth.header).toBe("Authorization: Bearer <key>");
      expect(body.auth.level).toBe("admin");
      expect(body.docs.scripts).toBe("https://parachute.computer/docs/build/scripts/");
      expect(body.endpoints.some((e: any) => e.method === "POST" && e.path === "/api/records")).toBe(true);
      expect(body.endpoints.some((e: any) => e.method === "DELETE" && e.path === "/api/types/:name")).toBe(true);
      expect(body.errors.conflict).toMatch(/\/docs\/v\/\d+\.\d+\/fix\/conflict\/#conflict$/);
      expect(body.errors.unknown_parameter).toMatch(/\/docs\/v\/\d+\.\d+\/fix\/refusals\/#a-call-thats-not-right$/);

      const byQuery = await handleApiBrief(
        new Request("https://my.parachute.computer/vault/trial/api?format=json"),
        ctx,
      );
      expect(byQuery.status).toBe(200);
      expect(byQuery.headers.get("content-type")).toContain("application/json");
      expect(((await byQuery.json()) as any).vault).toBe("trial");
    } finally {
      cleanup();
    }
  });

  test("read-only key omits all write and admin endpoints in both markdown and JSON", async () => {
    const { ctx, cleanup } = makeCtx({ level: "read" });
    try {
      const mdRes = await handleApiBrief(new Request("https://my.parachute.computer/vault/trial/api"), ctx);
      expect(mdRes.status).toBe(200);
      const md = await mdRes.text();
      expect(md).toContain("read-only");
      expect(md).toContain("GET /api/records");
      expect(md).not.toContain("POST /api/records");
      expect(md).not.toContain("PATCH /api/records/:id");
      expect(md).not.toContain("DELETE /api/records/:id");
      expect(md).not.toContain("PUT /api/types/:name");

      const jsonRes = await handleApiBrief(
        new Request("https://my.parachute.computer/vault/trial/api?format=json"),
        ctx,
      );
      const body = (await jsonRes.json()) as any;
      expect(body.auth.level).toBe("read");
      expect(body.endpoints.every((e: any) => e.scope === "read")).toBe(true);
      expect(body.endpoints.some((e: any) => e.path === "/api/records" && e.method === "POST")).toBe(false);
    } finally {
      cleanup();
    }
  });

  test("each key is shown the routes it may call: tag scope, member, admin", async () => {
    const routesFor = async (opts: Parameters<typeof makeCtx>[0]) => {
      const { ctx, cleanup } = makeCtx(opts);
      try {
        const res = await handleApiBrief(new Request("https://my.parachute.computer/vault/trial/api?format=json"), ctx);
        return ((await res.json()) as any).endpoints.map((e: any) => `${e.method} ${e.path}`) as string[];
      } finally {
        cleanup();
      }
    };
    const typeChanges = ["PUT /api/types/:name", "POST /api/types/:name/rename", "POST /api/types/merge", "DELETE /api/types/:name"];
    const vaultWide = ["PATCH /api/vault", "POST /api/types/:name/migrate", "POST /api/types/:name/promote"];

    // A write key held to some tags: records yes; no type change (writeTypeProblem refuses a scoped key), nothing vault-wide.
    const scopedWrite = await routesFor({ level: "write", scopedTags: ["work"] });
    expect(scopedWrite).toContain("POST /api/records");
    expect(scopedWrite).toContain("PATCH /api/records/:id");
    for (const r of [...typeChanges, ...vaultWide]) expect(scopedWrite).not.toContain(r);

    // An admin key held to some tags may change types inside its tags, but not act on the whole vault.
    const scopedAdmin = await routesFor({ level: "admin", scopedTags: ["work"] });
    for (const r of typeChanges) expect(scopedAdmin).toContain(r);
    for (const r of vaultWide) expect(scopedAdmin).not.toContain(r);

    // A member's write key on someone else's vault: no type changes (type-write.ts allows them to the owner only).
    const member = await routesFor({ level: "write", member: true });
    expect(member).toContain("POST /api/records");
    for (const r of [...typeChanges, "POST /api/types/:name/migrate", "POST /api/types/:name/promote"]) expect(member).not.toContain(r);

    // The owner's unscoped write key: all of it.
    const owner = await routesFor({ level: "write" });
    for (const r of [...typeChanges, ...vaultWide]) expect(owner).toContain(r);
  });

  test("tag-scoped key never sees out-of-scope types in GET /api brief", async () => {
    const { ctx, cleanup } = makeCtx({ level: "read", scopedTags: ["work"] });
    try {
      await ctx.store.upsertTagRecord("work", { description: "Work notes", kind: "type", fields: { client: { type: "string" } } });
      await ctx.store.upsertTagRecord("secret", { description: "Secret notes", kind: "type", fields: { code: { type: "string" } } });
      const res = await handleApiBrief(new Request("https://my.parachute.computer/vault/trial/api?format=json"), ctx);
      const body = (await res.json()) as any;
      expect(body.projection.tags.map((t: any) => t.name)).toEqual(["work"]);
      expect(body.brief).toContain("work");
      expect(body.brief).not.toContain("secret");
    } finally {
      cleanup();
    }
  });

  test("unknown query param on GET /api warns in X-Parachute-Warnings", async () => {
    const { ctx, cleanup } = makeCtx({ level: "read" });
    try {
      const res = await handleApiBrief(new Request("https://my.parachute.computer/vault/trial/api?fmt=json"), ctx);
      expect(res.status).toBe(200);
      const warnings = decodeWarnings(res);
      expect(warnings.some((w) => w.code === "unknown_parameter" && w.param === "fmt")).toBe(true);
    } finally {
      cleanup();
    }
  });
});

describe("REST error responses carry canonical docs + hint (T-797)", () => {
  test("409 conflict, 428 precondition_required, 422 schema_validation, 400 invalid_query, 403 insufficient_scope, and 404 not_found include docs", async () => {
    const { ctx, cleanup } = makeCtx({ level: "write" });
    try {
      await ctx.store.upsertTagRecord("task", {
        kind: "type",
        fields: { status: { type: "string", enum: ["open", "done"], strict: true } },
      });
      const created = await callRecords(ctx, "POST", "/records", {
        path: "Tasks/A",
        types: ["task"],
        fields: { status: "open" },
        body: "v1",
      });
      expect(created.status).toBe(201);
      const rec = (await created.json()) as any;

      // 428 precondition_required
      const blind = await callRecords(ctx, "PATCH", `/records/${rec.id}`, { body: "v2" });
      expect(blind.status).toBe(428);
      const blindBody = (await blind.json()) as any;
      expect(blindBody.error_type).toBe("precondition_required");
      expect(typeof blindBody.hint).toBe("string");
      expect(blindBody.docs).toMatch(/^https:\/\/parachute\.computer\/docs\/v\/\d+\.\d+\/fix\/conflict\/#precondition_required$/);

      // 409 conflict
      const okUpdate = await callRecords(ctx, "PATCH", `/records/${rec.id}`, {
        body: "v2",
        if_updated_at: rec.updatedAt,
      });
      expect(okUpdate.status).toBe(200);
      const stale = await callRecords(ctx, "PATCH", `/records/${rec.id}`, {
        body: "v3",
        if_updated_at: rec.updatedAt,
      });
      expect(stale.status).toBe(409);
      const staleBody = (await stale.json()) as any;
      expect(staleBody.error_type).toBe("conflict");
      expect(typeof staleBody.hint).toBe("string");
      expect(staleBody.docs).toMatch(/^https:\/\/parachute\.computer\/docs\/v\/\d+\.\d+\/fix\/conflict\/#conflict$/);

      // 422 schema_validation
      const invalidSchema = await callRecords(ctx, "POST", "/records", {
        path: "Tasks/Bad",
        types: ["task"],
        fields: { status: "maybe" },
      });
      expect(invalidSchema.status).toBe(422);
      const invalidBody = (await invalidSchema.json()) as any;
      expect(invalidBody.error_type).toBe("schema_validation");
      expect(Array.isArray(invalidBody.violations)).toBe(true);
      expect(typeof invalidBody.hint).toBe("string");
      expect(invalidBody.docs).toMatch(/^https:\/\/parachute\.computer\/docs\/v\/\d+\.\d+\/fix\/unknown-type\/#a-field-doesnt-fit$/);

      // 400 invalid_query
      const badQuery = await callRecords(ctx, "GET", "/records?limit=abc");
      expect(badQuery.status).toBe(400);
      const badQueryBody = (await badQuery.json()) as any;
      expect(badQueryBody.error_type).toBe("invalid_query");
      expect(typeof badQueryBody.hint).toBe("string");
      expect(badQueryBody.docs).toMatch(/^https:\/\/parachute\.computer\/docs\/v\/\d+\.\d+\/fix\/refusals\/#a-call-thats-not-right$/);

      // 403 insufficient_scope (description requires admin)
      const noAdmin = await handleVault(
        new Request("https://my.parachute.computer/vault/trial/api/vault", {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ description: "nope" }),
        }),
        ctx,
      );
      expect(noAdmin.status).toBe(403);
      const noAdminBody = (await noAdmin.json()) as any;
      expect(noAdminBody.error_type).toBe("insufficient_scope");
      // T-797 M6: a hint in a script's terms; the MCP person-steps (reconnect your AI app) are not for a key holder.
      expect(noAdminBody.hint).toContain("admin key");
      expect(noAdminBody.hint).not.toMatch(/reconnect/i);
      expect(noAdminBody.docs).toMatch(/^https:\/\/parachute\.computer\/docs\/v\/\d+\.\d+\/fix\/needs-admin\/#what-the-refusal-says$/);

      // 404 not_found
      const missing = await callRecords(ctx, "GET", "/records/nonexistent-id");
      expect(missing.status).toBe(404);
      const missingBody = (await missing.json()) as any;
      expect(missingBody.error_type).toBe("not_found");
      expect(missingBody.docs).toMatch(/^https:\/\/parachute\.computer\/docs\/v\/\d+\.\d+\/fix\/not-found\/#not_found$/);
    } finally {
      cleanup();
    }
  });
});

describe("Unknown REST GET query parameters warn via X-Parachute-Warnings (T-797)", () => {
  test("a one-letter unknown parameter is named without a far-fetched suggestion (`x` is not `id`)", async () => {
    const { ctx, cleanup } = makeCtx({ level: "write" });
    try {
      const res = await callRecords(ctx, "GET", "/records?x=1");
      expect(res.status).toBe(200);
      const [w] = decodeWarnings(res);
      expect(w).toMatchObject({ code: "unknown_parameter", param: "x" });
      expect(w!.did_you_mean).toBeUndefined();
    } finally {
      cleanup();
    }
  });

  test("GET /api/records?typ=task succeeds 200 and suggests `type` in X-Parachute-Warnings", async () => {
    const { ctx, cleanup } = makeCtx({ level: "write" });
    try {
      await ctx.store.createNote("hello", { path: "A" });
      const res = await callRecords(ctx, "GET", "/records?typ=task");
      expect(res.status).toBe(200);
      const rows = (await res.json()) as any[];
      expect(rows).toHaveLength(1);

      const warnings = decodeWarnings(res);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toMatchObject({
        code: "unknown_parameter",
        param: "typ",
        did_you_mean: "type",
      });
      expect(String(warnings[0]!.message)).toContain("Did you mean `type`?");
    } finally {
      cleanup();
    }
  });

  test("valid params (including meta[...], key, _debug) emit zero unknown_parameter warnings", async () => {
    const { ctx, cleanup } = makeCtx({ level: "write" });
    try {
      const res = await callRecords(ctx, "GET", "/records?limit=10&meta[status]=open&key=ignored&_debug=1");
      expect(res.status).toBe(200);
      expect(decodeWarnings(res)).toEqual([]);
    } finally {
      cleanup();
    }
  });

  test("combines removed_param (date_from) and unknown_parameter (typ) cleanly without clobbering or duplicating", async () => {
    const { ctx, cleanup } = makeCtx({ level: "write" });
    try {
      const res = await callRecords(ctx, "GET", "/records?date_from=2026-01-01&typ=task");
      expect(res.status).toBe(200);
      const warnings = decodeWarnings(res);
      const codes = warnings.map((w) => `${w.code}:${w.param}`);
      expect(codes).toContain("removed_param:date_from");
      expect(codes).toContain("unknown_parameter:typ");
      expect(codes).not.toContain("unknown_parameter:date_from");
    } finally {
      cleanup();
    }
  });

  test("warns on unknown query params for /api/notes, /api/types, /api/tags, /api/vault, and /api/find-path", async () => {
    const { ctx, cleanup } = makeCtx({ level: "write" });
    try {
      const notesRes = await handleNotes(new Request("https://my.parachute.computer/vault/trial/api/notes?q=hello"), "", ctx);
      expect(notesRes.status).toBe(200);
      expect(decodeWarnings(notesRes)).toContainEqual(expect.objectContaining({ code: "unknown_parameter", param: "q", did_you_mean: "search" }));

      const typesRes = await callRecords(ctx, "GET", "/types?schema=true");
      expect(typesRes.status).toBe(200);
      expect(decodeWarnings(typesRes)).toContainEqual(expect.objectContaining({ code: "unknown_parameter", param: "schema", did_you_mean: "include_schema" }));

      const tagsRes = await handleTags(new Request("https://my.parachute.computer/vault/trial/api/tags?nam=foo"), "", ctx);
      expect(tagsRes.status).toBe(200);
      expect(decodeWarnings(tagsRes)).toContainEqual(expect.objectContaining({ code: "unknown_parameter", param: "nam" }));

      const vaultRes = await handleVault(new Request("https://my.parachute.computer/vault/trial/api/vault?stats=true"), ctx);
      expect(vaultRes.status).toBe(200);
      expect(decodeWarnings(vaultRes)).toContainEqual(expect.objectContaining({ code: "unknown_parameter", param: "stats", did_you_mean: "include_stats" }));

      const a = await ctx.store.createNote("a", { path: "A" });
      const b = await ctx.store.createNote("b", { path: "B" });
      const fpRes = await handleFindPath(new Request(`https://my.parachute.computer/vault/trial/api/find-path?source=${a.id}&target=${b.id}&depth=3`), ctx);
      expect(fpRes.status).toBe(200);
      expect(decodeWarnings(fpRes)).toContainEqual(expect.objectContaining({ code: "unknown_parameter", param: "depth", did_you_mean: "max_depth" }));
    } finally {
      cleanup();
    }
  });
});

describe("Unknown write JSON body keys return HTTP 400 unknown_parameter with docs (T-797)", () => {
  test("POST /api/records refuses unknown key `tag` suggesting `tags` and `feilds` suggesting `fields`", async () => {
    const { ctx, cleanup } = makeCtx({ level: "write" });
    try {
      const badTag = await callRecords(ctx, "POST", "/records", { path: "Test", tag: ["a"] });
      expect(badTag.status).toBe(400);
      const tagBody = (await badTag.json()) as any;
      expect(tagBody.error_type).toBe("unknown_parameter");
      expect(tagBody.field).toBe("tag");
      expect(tagBody.message).toContain("Did you mean `tags`?");
      expect(tagBody.hint).toBe("use tags");
      expect(tagBody.docs).toMatch(/^https:\/\/parachute\.computer\/docs\/v\/\d+\.\d+\/fix\/refusals\/#a-call-thats-not-right$/);

      const badFields = await callRecords(ctx, "POST", "/records", { path: "Test2", feilds: { status: "open" } });
      expect(badFields.status).toBe(400);
      const fieldsBody = (await badFields.json()) as any;
      expect(fieldsBody.error_type).toBe("unknown_parameter");
      expect(fieldsBody.field).toBe("feilds");
      expect(fieldsBody.message).toContain("Did you mean `fields`?");
      expect(fieldsBody.docs).toMatch(/\/fix\/refusals\/#a-call-thats-not-right$/);

      // Nothing was created
      expect(await ctx.store.queryNotes({})).toHaveLength(0);
    } finally {
      cleanup();
    }
  });

  test("POST /api/records accepts documented legacy aliases (`content`, `metadata`, `notes`)", async () => {
    const { ctx, cleanup } = makeCtx({ level: "write" });
    try {
      const res = await callRecords(ctx, "POST", "/records", {
        path: "LegacyAlias",
        content: "hello from alias",
        metadata: { source: "script" },
      });
      expect(res.status).toBe(201);
      const rec = (await res.json()) as any;
      expect(rec.body).toBe("hello from alias");
      expect(rec.fields).toEqual({ source: "script" });
    } finally {
      cleanup();
    }
  });

  test("POST /api/records batch item with unknown key fails 400 naming records[0].tag", async () => {
    const { ctx, cleanup } = makeCtx({ level: "write" });
    try {
      const res = await callRecords(ctx, "POST", "/records", {
        records: [{ path: "BatchItem", tag: ["a"] }],
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as any;
      expect(body.error_type).toBe("unknown_parameter");
      expect(body.field).toBe("records[0].tag");
      expect(body.message).toContain("Did you mean `tags`?");
      expect(body.docs).toMatch(/\/fix\/refusals\/#a-call-thats-not-right$/);
    } finally {
      cleanup();
    }
  });

  test("PATCH /api/records/:id, PUT /api/types/:name, and PATCH /api/vault refuse unknown keys with 400 + suggestion + docs", async () => {
    const { ctx, cleanup } = makeCtx({ level: "admin" });
    try {
      const made = await callRecords(ctx, "POST", "/records", { path: "Upd", body: "v1" });
      const rec = (await made.json()) as any;

      const badPatch = await callRecords(ctx, "PATCH", `/records/${rec.id}`, {
        if_updated_at: rec.updatedAt,
        updated_at: rec.updatedAt,
      });
      expect(badPatch.status).toBe(400);
      const patchBody = (await badPatch.json()) as any;
      expect(patchBody.error_type).toBe("unknown_parameter");
      expect(patchBody.field).toBe("updated_at");
      expect(patchBody.message).toContain("Did you mean `if_updated_at`?");
      expect(patchBody.docs).toMatch(/\/fix\/refusals\/#a-call-thats-not-right$/);

      const badType = await callRecords(ctx, "PUT", "/types/task", { schema: { status: { type: "string" } } });
      expect(badType.status).toBe(400);
      const typeBody = (await badType.json()) as any;
      expect(typeBody.error_type).toBe("unknown_parameter");
      expect(typeBody.field).toBe("schema");
      expect(typeBody.message).toContain("Did you mean `fields`?");
      expect(typeBody.docs).toMatch(/\/fix\/refusals\/#a-call-thats-not-right$/);

      const badVault = await handleVault(
        new Request("https://my.parachute.computer/vault/trial/api/vault", {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ descripton: "typo" }),
        }),
        ctx,
      );
      expect(badVault.status).toBe(400);
      const vaultBody = (await badVault.json()) as any;
      expect(vaultBody.error_type).toBe("unknown_parameter");
      expect(vaultBody.field).toBe("descripton");
      expect(vaultBody.message).toContain("Did you mean `description`?");
      expect(vaultBody.docs).toMatch(/\/fix\/refusals\/#a-call-thats-not-right$/);
    } finally {
      cleanup();
    }
  });
});

describe("F-04: GET /api/records first-class 0.9 query params (fields[...], types, pathPrefix) on list and aggregate", () => {
  test("fields[...], fields[...][op], fields=<json>, types, and pathPrefix filter lists and aggregates cleanly", async () => {
    const { ctx, cleanup } = makeCtx({ level: "write" });
    try {
      await ctx.store.upsertTagRecord("task", {
        kind: "type",
        fields: {
          status: { type: "string", enum: ["active", "done"], indexed: true },
          priority: { type: "integer", indexed: true },
          note_extra: { type: "string" },
        },
      });
      await ctx.store.upsertTagRecord("project", { kind: "type" });

      await callRecords(ctx, "POST", "/records", { path: "Work/T1", types: ["task"], fields: { status: "active", priority: 1, note_extra: "x" } });
      await callRecords(ctx, "POST", "/records", { path: "Work/T2", types: ["task"], fields: { status: "active", priority: 5, note_extra: "y" } });
      await callRecords(ctx, "POST", "/records", { path: "Work/T3", types: ["task"], fields: { status: "done", priority: 5 } });
      await callRecords(ctx, "POST", "/records", { path: "Home/P1", types: ["project"], fields: { status: "active" } });

      // Shorthand fields[status]=active
      const activeList = await callRecords(ctx, "GET", "/records?fields[status]=active");
      expect(activeList.status).toBe(200);
      expect(decodeWarnings(activeList).filter((w) => w.code === "unknown_parameter")).toEqual([]);
      expect(((await activeList.json()) as any[]).map((r) => r.path).sort()).toEqual(["Home/P1", "Work/T1", "Work/T2"]);

      // Operator fields[priority][gte]=5
      const highPri = await callRecords(ctx, "GET", "/records?fields[priority][gte]=5&types=task");
      expect(highPri.status).toBe(200);
      expect(decodeWarnings(highPri).filter((w) => w.code === "unknown_parameter")).toEqual([]);
      expect(((await highPri.json()) as any[]).map((r) => r.path).sort()).toEqual(["Work/T2", "Work/T3"]);

      // pathPrefix + fields[status]
      const workActive = await callRecords(ctx, "GET", "/records?pathPrefix=Work/&fields[status]=active");
      expect(workActive.status).toBe(200);
      expect(decodeWarnings(workActive).filter((w) => w.code === "unknown_parameter")).toEqual([]);
      expect(((await workActive.json()) as any[]).map((r) => r.path).sort()).toEqual(["Work/T1", "Work/T2"]);

      // JSON fields={"status":{"eq":"done"}}
      const jsonFields = await callRecords(ctx, "GET", `/records?fields=${encodeURIComponent(JSON.stringify({ status: { eq: "done" } }))}`);
      expect(jsonFields.status).toBe(200);
      expect(decodeWarnings(jsonFields).filter((w) => w.code === "unknown_parameter")).toEqual([]);
      expect(((await jsonFields.json()) as any[]).map((r) => r.path)).toEqual(["Work/T3"]);

      // Aggregate with fields[status]=active + types=task + pathPrefix=Work/
      const agg = await callRecords(
        ctx,
        "GET",
        "/records?types=task&pathPrefix=Work/&fields[status]=active&aggregate[op]=count",
      );
      expect(agg.status).toBe(200);
      expect(decodeWarnings(agg).filter((w) => w.code === "unknown_parameter")).toEqual([]);
      expect(await agg.json()).toEqual([{ group: null, value: 2 }]);

      // Aggregate with fields[priority][gte]=5 + fields[status]=active
      const agg2 = await callRecords(
        ctx,
        "GET",
        "/records?types=task&fields[status]=active&fields[priority][gte]=5&aggregate[op]=count",
      );
      expect(agg2.status).toBe(200);
      expect(await agg2.json()).toEqual([{ group: null, value: 1 }]);

      // Aggregate with shorthand fields[note_extra]=x filters via json_extract (accurate count = 1, never unfiltered 3)
      const shorthandAgg = await callRecords(
        ctx,
        "GET",
        "/records?types=task&fields[note_extra]=x&aggregate[op]=count",
      );
      expect(shorthandAgg.status).toBe(200);
      expect(await shorthandAgg.json()).toEqual([{ group: null, value: 1 }]);

      // Aggregate with operator fields[note_extra][eq]=x on unindexed field fails closed with 400 field_not_indexed
      const unindexedAgg = await callRecords(
        ctx,
        "GET",
        "/records?types=task&fields[note_extra][eq]=x&aggregate[op]=count",
      );
      expect(unindexedAgg.status).toBe(400);
      expect(((await unindexedAgg.json()) as any).error_type).toBe("field_not_indexed");

      // A non-JSON `fields=` (a projection list) is refused in record words, not silently ignored
      const projection = await callRecords(ctx, "GET", "/records?fields=path,title");
      expect(projection.status).toBe(400);
      const projectionBody = (await projection.json()) as any;
      expect(projectionBody.field).toBe("fields");
      expect(projectionBody.hint).toMatch(/include_fields/);

      // ...but on one record it is still only a warning, as before
      const one = await callRecords(ctx, "GET", "/records/Work%2FT1?fields=path,title");
      expect(one.status).toBe(200);

      // `types` beside `type` is one filter named twice, not an old name
      const both = await callRecords(ctx, "GET", "/records?type=task&types=project");
      expect(both.status).toBe(400);
      expect(JSON.stringify(await both.json())).toMatch(/one filter/);

      // fields[...] and meta[...] with different operators on one field compose
      const range = await callRecords(ctx, "GET", "/records?fields[priority][gte]=2&meta[priority][lte]=5&types=task");
      expect(range.status).toBe(200);
      expect(((await range.json()) as any[]).map((r) => r.path).sort()).toEqual(["Work/T2", "Work/T3"]);
      // ...the same operator twice is refused
      const dup = await callRecords(ctx, "GET", "/records?fields[priority][gte]=2&meta[priority][gte]=5");
      expect(dup.status).toBe(400);

      // Legacy meta[status]=done keeps working identically
      const legacy = await callRecords(ctx, "GET", "/records?meta[status]=done");
      expect(legacy.status).toBe(200);
      expect(((await legacy.json()) as any[]).map((r) => r.path)).toEqual(["Work/T3"]);

      // Mixing new + old alias for the same parameter refuses cleanly with 400
      expect((await callRecords(ctx, "GET", "/records?fields[status]=active&meta[status]=done")).status).toBe(400);
      expect((await callRecords(ctx, "GET", "/records?types=task&type=project")).status).toBe(400);
      expect((await callRecords(ctx, "GET", "/records?pathPrefix=Work/&path_prefix=Home/")).status).toBe(400);
    } finally {
      cleanup();
    }
  });
});

describe("F-08: consistent 0.9 field naming on REST errors", () => {
  test("PATCH /api/records/:id body_edit error cites body_edit[0].old_text (not content_edit) and unknown_parameter lists 0.9 names first", async () => {
    const { ctx, cleanup } = makeCtx({ level: "write" });
    try {
      const made = await callRecords(ctx, "POST", "/records", { path: "Doc/A", body: "hello world" });
      const rec = (await made.json()) as any;

      const miss = await callRecords(ctx, "PATCH", `/records/${rec.id}`, {
        if_updated_at: rec.updatedAt,
        body_edit: [{ old_text: "not here", new_text: "x" }],
      });
      expect(miss.status).toBe(422);
      const missBody = (await miss.json()) as any;
      expect(missBody.error_type).toBe("content_edit_not_found");
      expect(missBody.field).toBe("body_edit[0].old_text");
      expect(missBody.message).toContain("body_edit[0]");
      expect(missBody.message).not.toContain("content_edit");

      const badKey = await callRecords(ctx, "PATCH", `/records/${rec.id}`, {
        if_updated_at: rec.updatedAt,
        bogus_param: 1,
      });
      expect(badKey.status).toBe(400);
      const badBody = (await badKey.json()) as any;
      expect(badBody.error_type).toBe("unknown_parameter");
      const acceptedPart = String(badBody.message).split("Accepted parameters:")[1] ?? "";
      expect(acceptedPart.indexOf("body")).toBeGreaterThan(-1);
      expect(acceptedPart.indexOf("body_edit")).toBeGreaterThan(-1);
      expect(acceptedPart.indexOf("fields")).toBeGreaterThan(-1);
      expect(acceptedPart.indexOf("body")).toBeLessThan(acceptedPart.indexOf("content"));
      expect(acceptedPart.indexOf("body_edit")).toBeLessThan(acceptedPart.indexOf("content_edit"));
      expect(acceptedPart.indexOf("fields")).toBeLessThan(acceptedPart.indexOf("metadata"));
    } finally {
      cleanup();
    }
  });
});
