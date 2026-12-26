/**
 * Direct tests for the portable REST handlers moved to `core/src/rest/` in
 * T-700 Pass 2 K-1b (`notes.ts`, `tags.ts`, `find-path.ts`, `vault.ts`,
 * `records.ts`).
 *
 * Exercises every moved handler purely through `RestContext` + a synthetic
 * `DoorHost` (zero imports from `packages/vault/src/`), proving that Cloud
 * (`workerd`) can adopt these handlers directly over the `DoorHost` seam.
 */

import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { SqliteStore } from "../store.js";
import { BuiltinRecordError } from "../builtin-types.js";
import { listIndexedFields } from "../indexed-fields.js";
import { SCHEMA_VERSION } from "../schema.js";
import { recordsRoute } from "../rest-records.js";
import {
  conflictResponse,
  expandTokenTagScope,
  handleFindPath,
  handleNotes,
  handleRecordsRest,
  handleTags,
  handleVault,
  NO_TAG_SCOPE,
  NO_WRITE_CTX,
  TYPES_SPACE_REQUESTS,
  type DoorHost,
  type RestContext,
  type VaultInfoState,
} from "./index.js";

function makeMemoryHost(overrides: Partial<DoorHost> = {}): DoorHost {
  return {
    vaultName: "portable-test",
    privateTags: () => ({ state: "none" }),
    publishedTag: () => "publish",
    ...overrides,
  };
}

function makeCtx(
  store: SqliteStore,
  overrides: Partial<RestContext> = {},
  hostOverrides: Partial<DoorHost> = {},
): RestContext {
  return {
    store,
    host: overrides.host ?? makeMemoryHost(hostOverrides),
    tagScope: overrides.tagScope ?? NO_TAG_SCOPE,
    writeCtx: overrides.writeCtx ?? NO_WRITE_CTX,
    ...(overrides.auth ? { auth: overrides.auth } : {}),
  };
}

describe("core/src/rest portable handlers via DoorHost", () => {
  test("handleNotes CRUD, versions/restore, attachments, and host callbacks", async () => {
    const store = new SqliteStore(new Database(":memory:"));
    const enqueued: Array<{ noteId: string; attachmentId: string }> = [];
    const afterPromises: Promise<unknown>[] = [];
    const retryCalls: Array<{ noteId: string; options?: unknown }> = [];

    const host = makeMemoryHost({
      attachments: {
        confinePath: (p) => (p.includes("..") ? null : p.replace(/^\/+/, "")),
        mayAttachPath: async (p) => p.startsWith("2026-12-11/"),
        statFile: async () => ({ exists: true, size: 4242 }),
      },
      autoTranscribe: {
        shouldAutoTranscribe: (mime) => mime.startsWith("audio/"),
        enqueue: async (noteId, attachmentId) => {
          await Promise.resolve();
          enqueued.push({ noteId, attachmentId });
        },
      },
      afterResponse: (p) => {
        afterPromises.push(p);
      },
      retryTranscription: async (note, _skillAuthority, options) => {
        retryCalls.push({ noteId: note.id, options });
        return Response.json({ status: "queued", note_id: note.id }, { status: 202 });
      },
    });
    const ctx = makeCtx(store, { host });

    // Create
    const createRes = await handleNotes(
      new Request("http://localhost/api/notes", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content: "# Hello\nWorld", path: "Notes/Hello", tags: ["work"] }),
      }),
      "",
      ctx,
    );
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as any;
    expect(created.path).toBe("Notes/Hello");

    // Get + HEAD with validators
    const getRes = await handleNotes(new Request(`http://localhost/api/notes/${created.id}`), `/${created.id}`, ctx);
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get("etag")).toBeTruthy();

    const headRes = await handleNotes(
      new Request(`http://localhost/api/notes/${created.id}`, { method: "HEAD" }),
      `/${created.id}`,
      ctx,
    );
    expect(headRes.status).toBe(200);
    expect(await headRes.text()).toBe("");
    expect(headRes.headers.get("etag")).toBe(getRes.headers.get("etag"));

    // Patch + versions
    const patchRes = await handleNotes(
      new Request(`http://localhost/api/notes/${created.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content: "# Hello\nUpdated", if_updated_at: created.updatedAt }),
      }),
      `/${created.id}`,
      ctx,
    );
    expect(patchRes.status).toBe(200);

    const verRes = await handleNotes(
      new Request(`http://localhost/api/notes/${created.id}/versions`),
      `/${created.id}/versions`,
      ctx,
    );
    expect(verRes.status).toBe(200);
    const verBody = (await verRes.json()) as any;
    expect(verBody.total).toBeGreaterThanOrEqual(1);

    // Attachment path confinement rejects traversal
    const badAtt = await handleNotes(
      new Request(`http://localhost/api/notes/${created.id}/attachments`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ path: "../escape.mp3", mimeType: "audio/mpeg" }),
      }),
      `/${created.id}/attachments`,
      ctx,
    );
    expect(badAtt.status).toBe(400);

    // Attachment succeeds, populates statFile size, and triggers autoTranscribe.enqueue via afterResponse
    const attRes = await handleNotes(
      new Request(`http://localhost/api/notes/${created.id}/attachments`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ path: "/2026-12-11/clip.mp3", mimeType: "audio/mpeg" }),
      }),
      `/${created.id}/attachments`,
      ctx,
    );
    expect(attRes.status).toBe(201);
    const att = (await attRes.json()) as any;
    expect(att.path).toBe("2026-12-11/clip.mp3");
    expect(att.metadata?.size).toBe(4242);
    expect(att.metadata?.transcribe_status).toBe("pending");
    await Promise.all(afterPromises);
    expect(enqueued).toEqual([{ noteId: created.id, attachmentId: att.id }]);

    // Retry-transcription delegates through host (empty body, `{ attachment_id, diarize }`, and invalid body refusal)
    const retryRes = await handleNotes(
      new Request(`http://localhost/api/notes/${created.id}/retry-transcription`, { method: "POST" }),
      `/${created.id}/retry-transcription`,
      ctx,
    );
    expect(retryRes.status).toBe(202);
    const retrySpecificRes = await handleNotes(
      new Request(`http://localhost/api/notes/${created.id}/retry-transcription`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ attachment_id: att.id, diarize: true }),
      }),
      `/${created.id}/retry-transcription`,
      ctx,
    );
    expect(retrySpecificRes.status).toBe(202);
    const retryBadRes = await handleNotes(
      new Request(`http://localhost/api/notes/${created.id}/retry-transcription`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ attachment_id: "" }),
      }),
      `/${created.id}/retry-transcription`,
      ctx,
    );
    expect(retryBadRes.status).toBe(400);
    expect(((await retryBadRes.json()) as any).error_type).toBe("invalid_query");
    expect(retryCalls).toEqual([
      { noteId: created.id, options: undefined },
      { noteId: created.id, options: { attachmentId: att.id, diarize: true } },
    ]);

    // Delete
    const delRes = await handleNotes(
      new Request(`http://localhost/api/notes/${created.id}`, { method: "DELETE" }),
      `/${created.id}`,
      ctx,
    );
    expect(delRes.status).toBe(200);
  });

  test("handleTags uses async DoorHost.tagHolders and findTokensReferencingTag", async () => {
    const store = new SqliteStore(new Database(":memory:"));
    await store.createNote("hello", { tags: ["work"] });

    let holderReads = 0;
    const host = makeMemoryHost({
      tagHolders: async () => {
        holderReads++;
        return {
          keys: [{ name: "agent-key", tags: ["work"] }],
          privateTags: [],
          publishedTag: "publish",
        };
      },
      findTokensReferencingTag: async (tag) => (tag === "locked" ? [{ id: "t_123", label: "legacy" }] : []),
    });
    const ctx = makeCtx(store, { host });

    // Deleting a tag referenced by a live holder returns 409 tag_in_use
    const blocked = await handleTags(
      new Request("http://localhost/api/tags/work", { method: "DELETE" }),
      "/work",
      ctx,
    );
    expect(blocked.status).toBe(409);
    expect(((await blocked.json()) as any).error_type).toBe("tag_in_use");
    expect(holderReads).toBe(1);

    // Repeating with ?force=true succeeds without reading holders again
    const forced = await handleTags(
      new Request("http://localhost/api/tags/work?force=true", { method: "DELETE" }),
      "/work",
      ctx,
    );
    expect(forced.status).toBe(200);
    expect(holderReads).toBe(1);

    // Legacy token reference guard returns 409 tag_in_use_by_tokens
    const tokenBlocked = await handleTags(
      new Request("http://localhost/api/tags/locked", { method: "DELETE" }),
      "/locked",
      ctx,
    );
    expect(tokenBlocked.status).toBe(409);
    const tokenBody = (await tokenBlocked.json()) as any;
    expect(tokenBody.error_type).toBe("tag_in_use_by_tokens");
    expect(tokenBody.referenced_by).toEqual([{ id: "t_123", label: "legacy" }]);

    // Types-space PUT + GET
    const putReq = new Request("http://localhost/api/types/person", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ description: "People", fields: { role: { type: "string" } } }),
    });
    TYPES_SPACE_REQUESTS.add(putReq);
    const putRes = await handleTags(putReq, "/person", ctx);
    expect(putRes.status).toBe(200);

    const getReq = new Request("http://localhost/api/types/person");
    TYPES_SPACE_REQUESTS.add(getReq);
    const getRes = await handleTags(getReq, "/person", ctx);
    expect(getRes.status).toBe(200);
    expect(((await getRes.json()) as any).description).toBe("People");
  });

  test("handleFindPath finds visible path and blocks hops through out-of-scope notes", async () => {
    const store = new SqliteStore(new Database(":memory:"));
    const a = await store.createNote("A links to [[B]]", { path: "A", tags: ["work"] });
    const b = await store.createNote("B links to [[C]]", { path: "B", tags: ["personal"] });
    const c = await store.createNote("C", { path: "C", tags: ["work"] });
    await store.addLink(a.id, { target: b.id, relationship: "related" });
    await store.addLink(b.id, { target: c.id, relationship: "related" });

    // Unscoped sees A -> B -> C
    const open = await handleFindPath(
      new Request(`http://localhost/api/find-path?source=${a.id}&target=${c.id}`),
      makeCtx(store),
    );
    expect(open.status).toBe(200);
    expect(((await open.json()) as any).path).toEqual([a.id, b.id, c.id]);

    // Scoped to ["work"] cannot hop through "personal" note B
    const host = makeMemoryHost();
    const allowed = await expandTokenTagScope(store, ["work"], null, host);
    const scoped = await handleFindPath(
      new Request(`http://localhost/api/find-path?source=${a.id}&target=${c.id}`),
      makeCtx(store, { host, tagScope: { allowed, raw: ["work"] } }),
    );
    expect(scoped.status).toBe(200);
    expect(await scoped.json()).toBeNull();
  });

  test("handleVault GET/PATCH via DoorHost + RestAuth", async () => {
    const store = new SqliteStore(new Database(":memory:"));
    const state: VaultInfoState = {
      name: "cloud-vault",
      description: "Initial",
      audio_retention: "keep",
      auto_transcribe: { enabled: true },
    };
    let patchCalls = 0;
    const host = makeMemoryHost({
      vaultName: "cloud-vault",
      vaultInfo: () => ({ ...state }),
      patchVaultConfig: (patch) => {
        patchCalls++;
        if ("description" in patch) state.description = patch.description ?? null;
        if (patch.audio_retention !== undefined) state.audio_retention = patch.audio_retention;
        if (patch.auto_transcribe !== undefined) state.auto_transcribe = patch.auto_transcribe;
        if ("search" in patch) {
          if (patch.search === null) delete state.search;
          else if (patch.search !== undefined) state.search = patch.search;
        }
        return { ...state };
      },
      transcriptionCapability: async () => ({ enabled: true, provider: "cloud-whisper" }),
      embeddingCapability: async () => ({ enabled: true, state: "ready", provider: "workers-ai" }),
    });

    const adminCtx = makeCtx(store, {
      host,
      auth: { actor: "owner", via: "api", scopes: ["vault:admin"], scopedTags: null, admin: true, write: true },
    });
    const writeCtx = makeCtx(store, {
      host,
      auth: { actor: "bot", via: "api", scopes: ["vault:write"], scopedTags: null, admin: false, write: true },
    });

    const getAdmin = await handleVault(new Request("http://localhost/api/vault"), adminCtx);
    expect(getAdmin.status).toBe(200);
    const adminBody = (await getAdmin.json()) as any;
    expect(adminBody.schema_version).toBe(SCHEMA_VERSION);
    expect(adminBody.config.search.auto_hybrid).toBe(true);
    expect(adminBody.transcription).toEqual({ enabled: true, provider: "cloud-whisper" });

    // Write caller cannot see search.auto_hybrid or change description
    const getWrite = await handleVault(new Request("http://localhost/api/vault"), writeCtx);
    expect(((await getWrite.json()) as any).config.search).toBeUndefined();

    const denied = await handleVault(
      new Request("http://localhost/api/vault", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ description: "hijack" }),
      }),
      writeCtx,
    );
    expect(denied.status).toBe(403);
    expect(patchCalls).toBe(0);

    // Admin PATCH updates description + search.auto_hybrid in one patchVaultConfig call
    const patched = await handleVault(
      new Request("http://localhost/api/vault", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ description: "Updated", config: { search: { auto_hybrid: false } } }),
      }),
      adminCtx,
    );
    expect(patched.status).toBe(200);
    const patchedBody = (await patched.json()) as any;
    expect(patchedBody.description).toBe("Updated");
    expect(patchedBody.config.search.auto_hybrid).toBe(false);
    expect(patchCalls).toBe(1);

    // Empty PATCH is a no-op (does not invoke patchVaultConfig)
    const noop = await handleVault(
      new Request("http://localhost/api/vault", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      }),
      adminCtx,
    );
    expect(noop.status).toBe(200);
    expect(patchCalls).toBe(1);
  });

  test("handleRecordsRest translates /api/records and /api/types over portable handleNotes/handleTags", async () => {
    const store = new SqliteStore(new Database(":memory:"));
    const ctx = makeCtx(store);

    // Create a type via /api/types/task
    const typeRoute = recordsRoute("/types/task")!;
    const putType = await handleRecordsRest(
      new Request("http://localhost/vault/demo/api/types/task", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ description: "Action items", fields: { status: { type: "string" } } }),
      }),
      typeRoute,
      "/vault/demo/api",
      ctx,
      (twin) => handleTags(twin, "/task", ctx),
    );
    expect(putType.status).toBe(200);

    // Create a record via /api/records
    const recRoute = recordsRoute("/records")!;
    const createRec = await handleRecordsRest(
      new Request("http://localhost/vault/demo/api/records", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ body: "Ship K-1b", types: ["task"], fields: { status: "open" } }),
      }),
      recRoute,
      "/vault/demo/api",
      ctx,
      (twin) => handleNotes(twin, "", ctx),
    );
    expect(createRec.status).toBe(201);
    const rec = (await createRec.json()) as any;
    expect(rec.body).toBe("Ship K-1b");
    expect(rec.types).toEqual(["task"]);
    expect(rec.fields?.status).toBe("open");

    // GET + HEAD single record
    const oneRoute = recordsRoute(`/records/${rec.id}`)!;
    const getRec = await handleRecordsRest(
      new Request(`http://localhost/vault/demo/api/records/${rec.id}`),
      oneRoute,
      "/vault/demo/api",
      ctx,
      (twin) => handleNotes(twin, `/${rec.id}`, ctx),
    );
    expect(getRec.status).toBe(200);
    expect(getRec.headers.get("etag")).toBeTruthy();

    const headRec = await handleRecordsRest(
      new Request(`http://localhost/vault/demo/api/records/${rec.id}`, { method: "HEAD" }),
      oneRoute,
      "/vault/demo/api",
      ctx,
      (twin) => handleNotes(twin, `/${rec.id}`, ctx),
    );
    expect(headRec.status).toBe(200);
    expect(await headRec.text()).toBe("");
    expect(headRec.headers.get("etag")).toBe(getRec.headers.get("etag"));
  });

  test("POST /api/records answers 422 (not 500) for reserved_namespace and old_platform_name tags", async () => {
    const store = new SqliteStore(new Database(":memory:"));
    const ctx = makeCtx(store);
    const route = recordsRoute("/records")!;

    const reserved = await handleRecordsRest(
      new Request("http://localhost/vault/demo/api/records", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ path: "Notes/x", body: "hi", tags: ["parachute-custom"] }),
      }),
      route,
      "/vault/demo/api",
      ctx,
      (twin) => handleNotes(twin, "", ctx),
    );
    expect(reserved.status).toBe(422);
    expect(((await reserved.json()) as any).error_type).toBe("reserved_namespace");

    const oldName = await handleRecordsRest(
      new Request("http://localhost/vault/demo/api/records", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ path: "Notes/y", body: "hi", tags: ["applet"], fields: { applet: { contract: 2, id: "y", name: "Y" } } }),
      }),
      route,
      "/vault/demo/api",
      ctx,
      (twin) => handleNotes(twin, "", ctx),
    );
    expect(oldName.status).toBe(422);
    expect(((await oldName.json()) as any).error_type).toBe("old_platform_name");
  });
  // R4-P2-05/06: `fields` was cast and spread unchecked, so `"nope"` was stored as {"0":"n","1":"o",...} with a 200.
  test.each([["a string", "nope"], ["an array", [1, 2]], ["a number", 42], ["a boolean", true], ["a map with a string field", { a: "x" }], ["a map with a null field", { a: null }]])(
    "PUT /api/types/:name refuses %s as fields with 400 and stores nothing",
    async (_label, fields) => {
      const store = new SqliteStore(new Database(":memory:"));
      const ctx = makeCtx(store);
      const put = (body: unknown) => {
        const req = new Request("http://localhost/api/types/shape", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
        TYPES_SPACE_REQUESTS.add(req);
        return handleTags(req, "/shape", ctx);
      };
      for (const replace of [false, true]) {
        const r = await put({ fields, ...(replace ? { replace_fields: true } : {}) });
        expect(r.status).toBe(400);
        const body = (await r.json()) as any;
        expect(body.error_type).toBe("invalid_request");
        expect(body.field).toBe("fields");
      }
      const get = new Request("http://localhost/api/types/shape");
      TYPES_SPACE_REQUESTS.add(get);
      const after = await handleTags(get, "/shape", ctx);
      expect(after.status === 404 || ((await after.json()) as any).fields === null).toBe(true);
      // A field map, and null to clear, still work.
      expect((await put({ fields: { role: { type: "string" } } })).status).toBe(200);
      expect((await put({ fields: null })).status).toBe(200);
    },
  );
  // Found by the R4 door run: without a cursor, a scoped list read `limit` rows of the whole vault and then dropped
  // the ones the key can't see, so a key whose records sat past the first page of others got `[]`, no cursor, no
  // warning. The cursor path already read on until the page was full (scope gap 2); now this one does too.
  test("a scoped list without a cursor fills its page with what the key can see, past records it can't", async () => {
    const store = new SqliteStore(new Database(":memory:"));
    for (let i = 0; i < 230; i++) await store.createNote(`other ${i}`, { path: `Other/${i}`, tags: ["other"] });
    const mine = [];
    for (let i = 0; i < 3; i++) mine.push((await store.createNote(`recipe ${i}`, { path: `Recipes/${i}`, tags: ["recipe"] })).id);
    const host = makeMemoryHost();
    const allowed = await expandTokenTagScope(store, ["recipe"], null, host);
    const ctx = makeCtx(store, { host, tagScope: { allowed, raw: ["recipe"] } });
    const list = async (q: string) => {
      const r = await handleNotes(new Request(`http://localhost/api/notes?${q}`), "", ctx);
      expect(r.status).toBe(200);
      return ((await r.json()) as any[]).map((n) => n.id);
    };
    expect((await list("limit=100")).sort()).toEqual([...mine].sort());
    expect(await list("limit=2")).toHaveLength(2);
    expect((await list("limit=2&offset=2")).length).toBe(1);
    expect((await list("limit=100&sort=desc")).sort()).toEqual([...mine].sort());
  });

  test("POST & PATCH /api/records auto-file user types in tags with type_in_tags warning while hard-refusing reserved/built-in types and keeping scope + strict schema checks (T-685)", async () => {
    const store = new SqliteStore(new Database(":memory:"));
    await store.upsertTagRecord("journal", { fields: { mood: { type: "string" } } });
    await store.upsertTagRecord("meeting", { fields: { topic: { type: "string" } } });
    await store.upsertTagRecord("invoice", { fields: { amount: { type: "number", required: true, strict: true } } });
    const ctx = makeCtx(store);
    const recordsListRoute = recordsRoute("/records")!;
    const post = (body: unknown, c = ctx) =>
      handleRecordsRest(
        new Request("http://localhost/vault/demo/api/records", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
        recordsListRoute,
        "/vault/demo/api",
        c,
        (twin) => handleNotes(twin, "", c),
      );
    const patch = (id: string, body: unknown, c = ctx) =>
      handleRecordsRest(
        new Request(`http://localhost/vault/demo/api/records/${id}`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
        recordsRoute(`/records/${id}`)!,
        "/vault/demo/api",
        c,
        (twin) => handleNotes(twin, `/${id}`, c),
      );

    // 1. Single create: user type auto-filed, plain sibling tag intact, warning returned
    const createdRes = await post({ path: "Journal/1", body: "morning", tags: ["journal", "morning"] });
    expect(createdRes.status).toBe(201);
    const created = (await createdRes.json()) as any;
    expect(created.types).toEqual(["journal"]);
    expect(created.tags).toEqual(["morning"]);
    expect(created.warnings).toEqual([
      expect.objectContaining({ code: "type_in_tags", message: expect.stringContaining('types: ["journal"]') }),
    ]);

    // 2. Patch update: add & remove user types via tags without clobbering existing types
    const patchedRes = await patch(created.id, {
      tags: { add: ["meeting", "draft"], remove: ["journal", "morning"] },
      force: true,
    });
    expect(patchedRes.status).toBe(200);
    const patched = (await patchedRes.json()) as any;
    expect(patched.types).toEqual(["meeting"]);
    expect(patched.tags).toEqual(["draft"]);
    expect(patched.warnings.map((w: any) => w.code)).toEqual(["type_in_tags", "type_in_tags"]);
    expect(patched.warnings[0].message).toContain('types: {add: ["meeting"]}');
    expect(patched.warnings[1].message).toContain('types: {remove: ["journal"]}');

    // 3. Batch create (array and summary) with sibling-introduced type
    const batchRes = await post({
      records: [
        { path: "Batch/a", body: "a", types: ["fresh-kind"] },
        { path: "Batch/b", body: "b", tags: ["fresh-kind", "journal", "plain"] },
      ],
    });
    expect(batchRes.status).toBe(201);
    const batch = (await batchRes.json()) as any[];
    expect(batch[0].types).toEqual(["fresh-kind"]);
    expect(batch[0].warnings).toBeUndefined();
    expect(batch[1].types.sort()).toEqual(["fresh-kind", "journal"]);
    expect(batch[1].tags).toEqual(["plain"]);
    expect(batch[1].warnings.map((w: any) => w.code)).toEqual(["type_in_tags", "type_in_tags"]);

    const summaryRes = await post({
      summary: true,
      records: [{ path: "Batch/c", body: "c", tags: ["journal"] }],
    });
    expect(summaryRes.status).toBe(201);
    const summary = (await summaryRes.json()) as any;
    expect(summary.created).toBe(1);
    expect(summary.warnings).toEqual([expect.objectContaining({ code: "type_in_tags" })]);

    // 4. Built-in / legacy / reserved names in tags stay hard-refused (422)
    for (const [badTag, expectedType] of [
      ["parachute/applet", "tag_kind"],
      ["parachute/skill", "tag_kind"],
      ["parachute-theme", "tag_kind"],
      ["parachute-applet", "reserved_namespace"],
      ["parachute/foo", "reserved_namespace"],
    ] as const) {
      const r = await post({ path: `Bad/${badTag.replace("/", "-")}`, body: "x", tags: [badTag] });
      expect(r.status, badTag).toBe(422);
      expect(((await r.json()) as any).error_type, badTag).toBe(expectedType);
    }

    // 5. Strict schema validation still fires on an auto-filed user type
    const strictFail = await post({ path: "Inv/1", body: "missing amount", tags: ["invoice"] });
    expect(strictFail.status).toBe(422);
    expect(await store.getNote("Inv/1")).toBeNull();
    const strictOk = await post({ path: "Inv/1", body: "has amount", tags: ["invoice"], fields: { amount: 42 } });
    expect(strictOk.status).toBe(201);
    const strictBody = (await strictOk.json()) as any;
    expect(strictBody.types).toEqual(["invoice"]);
    expect(strictBody.warnings).toEqual([expect.objectContaining({ code: "type_in_tags" })]);

    // 6. Tag-scoped key: invisible user type stays blocked with zero leak; visible user type auto-files
    await store.upsertTagRecord("work/note", { fields: { project: { type: "string" } } });
    const host = makeMemoryHost();
    const allowed = await expandTokenTagScope(store, ["work"], null, host);
    const scopedCtx = makeCtx(store, { host, tagScope: { allowed, raw: ["work"] } });

    const scopedHiddenType = await post({ path: "Scoped/1", body: "x", tags: ["work", "journal"] }, scopedCtx);
    const scopedHiddenTag = await post({ path: "Scoped/2", body: "x", tags: ["work", "other-plain"] }, scopedCtx);
    expect(scopedHiddenType.status).toBe(403);
    expect(scopedHiddenTag.status).toBe(403);
    const hiddenTypeBody = (await scopedHiddenType.json()) as any;
    const hiddenTagBody = (await scopedHiddenTag.json()) as any;
    expect(hiddenTypeBody.error_type).toBe("tag_scope_violation");
    expect(hiddenTypeBody.warnings).toBeUndefined();
    expect(hiddenTypeBody.error_type).toBe(hiddenTagBody.error_type);

    const scopedVisible = await post({ path: "Scoped/3", body: "x", tags: ["work", "work/note"] }, scopedCtx);
    expect(scopedVisible.status).toBe(201);
    const scopedVisibleBody = (await scopedVisible.json()) as any;
    expect(scopedVisibleBody.types).toEqual(["work/note"]);
    expect(scopedVisibleBody.tags).toEqual(["work"]);
    expect(scopedVisibleBody.warnings).toEqual([expect.objectContaining({ code: "type_in_tags" })]);
  });

  test("conflictResponse serializes BuiltinRecordError with lowercase error_type (not uppercase code)", async () => {
    const cases: Array<{
      err: BuiltinRecordError;
      expectedStatus: number;
      expectedError: string;
      expectedErrorType: string;
    }> = [
      {
        err: new BuiltinRecordError("Tag-scoped key refused.", { error_type: "builtin_class_forbidden", status: 403 }),
        expectedStatus: 403,
        expectedError: "Forbidden",
        expectedErrorType: "builtin_class_forbidden",
      },
      {
        err: new BuiltinRecordError("At most one built-in type.", {
          error_type: "multiple_builtin_types",
          status: 400,
          field: "types",
        }),
        expectedStatus: 400,
        expectedError: "Bad Request",
        expectedErrorType: "multiple_builtin_types",
      },
      {
        err: new BuiltinRecordError("Shell claim required.", {
          error_type: "shell_claim_required",
          status: 403,
          hint: "sign in again from the Parachute app",
        }),
        expectedStatus: 403,
        expectedError: "Forbidden",
        expectedErrorType: "shell_claim_required",
      },
      {
        err: new BuiltinRecordError("Pinned path mismatch.", {
          error_type: "pinned_path_mismatch",
          status: 422,
          field: "path",
        }),
        expectedStatus: 422,
        expectedError: "Unprocessable Entity",
        expectedErrorType: "pinned_path_mismatch",
      },
      {
        err: new BuiltinRecordError("Trust shape.", {
          error_type: "trust_record_shape",
          status: 422,
          field: "tags",
        }),
        expectedStatus: 422,
        expectedError: "Unprocessable Entity",
        expectedErrorType: "trust_record_shape",
      },
      {
        err: new BuiltinRecordError("Only one settings record.", {
          error_type: "singleton_conflict",
          status: 409,
          field: "types",
        }),
        expectedStatus: 409,
        expectedError: "Conflict",
        expectedErrorType: "singleton_conflict",
      },
      {
        err: new BuiltinRecordError("Slug already used.", {
          error_type: "unique_conflict",
          status: 409,
          field: "slug",
        }),
        expectedStatus: 409,
        expectedError: "Conflict",
        expectedErrorType: "unique_conflict",
      },
      {
        err: new BuiltinRecordError("Notification budget exceeded.", {
          code: "notification_budget",
          error_type: "notification_budget",
          status: 429,
        }),
        expectedStatus: 429,
        expectedError: "Too Many Requests",
        expectedErrorType: "notification_budget",
      },
    ];

    for (const c of cases) {
      const res = conflictResponse(c.err);
      expect(res, c.expectedErrorType).not.toBeNull();
      expect(res!.status, c.expectedErrorType).toBe(c.expectedStatus);
      const body = (await res!.json()) as any;
      expect(body.error, c.expectedErrorType).toBe(c.expectedError);
      expect(body.error_type, c.expectedErrorType).toBe(c.expectedErrorType);
      expect(body.message, c.expectedErrorType).toBe(c.err.message);
      if (c.err.field) expect(body.field, c.expectedErrorType).toBe(c.err.field);
      if (c.err.hint) expect(body.hint, c.expectedErrorType).toBe(c.err.hint);
    }

    // Duck-typed cross-bundle BuiltinRecordError objects: prefer error_type, fall back to code.
    const duckWithErrorType = conflictResponse({
      name: "BuiltinRecordError",
      status: 403,
      code: "BUILTIN_CLASS_FORBIDDEN",
      error_type: "builtin_class_forbidden",
      message: "Refused.",
    });
    expect(duckWithErrorType?.status).toBe(403);
    expect(((await duckWithErrorType!.json()) as any).error_type).toBe("builtin_class_forbidden");

    const duckOnlyErrorType = conflictResponse({
      name: "BuiltinRecordError",
      status: 403,
      error_type: "builtin_class_forbidden",
      message: "Refused.",
    });
    expect(duckOnlyErrorType?.status).toBe(403);
    expect(((await duckOnlyErrorType!.json()) as any).error_type).toBe("builtin_class_forbidden");

    const duckLegacyCodeOnly = conflictResponse({
      name: "BuiltinRecordError",
      status: 403,
      code: "legacy_code",
      message: "Refused.",
    });
    expect(duckLegacyCodeOnly?.status).toBe(403);
    expect(((await duckLegacyCodeOnly!.json()) as any).error_type).toBe("legacy_code");

    const duckEmptyErrorType = conflictResponse({ name: "BuiltinRecordError", status: 403, code: "legacy_code", error_type: "", message: "Refused." });
    expect(((await duckEmptyErrorType!.json()) as any).error_type).toBe("legacy_code");

    // a BuiltinTypeLockedError from another bundle (not instanceof) carries the class's real code and error_type
    const duckTypeLocked = conflictResponse({ code: "BUILTIN_TYPE_LOCKED", error_type: "builtin_type_locked", status: 403, message: "Locked." });
    expect(duckTypeLocked?.status).toBe(403);
    expect(((await duckTypeLocked!.json()) as any).error_type).toBe("builtin_type_locked");
  });

  test("REST routes return lowercase error_type builtin_class_forbidden when tag-scoped key writes or attaches to an applet", async () => {
    const store = new SqliteStore(new Database(":memory:"));
    const host = makeMemoryHost({
      attachments: {
        confinePath: (p) => (p.includes("..") ? null : p.replace(/^\/+/, "")),
        mayAttachPath: async () => true,
        statFile: async () => ({ exists: true, size: 12 }),
      },
    });
    const applet = await store.createNote('import { Page } from "parachute";\nexport default () => <Page>Ok</Page>;\n', {
      path: "Applets/ScopedTarget",
      extension: "tsx",
      types: ["parachute/applet"],
      tags: ["work"],
      metadata: { contract: 2, slug: "scoped-target", name: "Scoped Target" },
      skillAuthority: "caller-may",
    });

    const allowed = await expandTokenTagScope(store, ["work"], null, host);
    const scopedCtx = makeCtx(store, {
      host,
      tagScope: { allowed, raw: ["work"] },
      writeCtx: {
        skillAuthority: "caller-may-not",
        standing: { admin: false, scoped: true, member: false, actor: "bot", via: "api" },
      },
    });

    // PATCH /api/notes/:id on a tag-visible applet -> 403 builtin_class_forbidden (lowercase, never leaks "applet")
    const patchRes = await handleNotes(
      new Request(`http://localhost/api/notes/${applet.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content: "hijacked", force: true }),
      }),
      `/${applet.id}`,
      scopedCtx,
    );
    expect(patchRes.status).toBe(403);
    const patchBody = (await patchRes.json()) as any;
    expect(patchBody.error).toBe("Forbidden");
    expect(patchBody.error_type).toBe("builtin_class_forbidden");
    expect(JSON.stringify(patchBody)).not.toContain("applet");

    // POST /api/notes/:id/attachments on a tag-visible applet -> 403 builtin_class_forbidden
    const attRes = await handleNotes(
      new Request(`http://localhost/api/notes/${applet.id}/attachments`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ path: "2026-12-18/a.txt", mimeType: "text/plain" }),
      }),
      `/${applet.id}/attachments`,
      scopedCtx,
    );
    expect(attRes.status).toBe(403);
    const attBody = (await attRes.json()) as any;
    expect(attBody.error).toBe("Forbidden");
    expect(attBody.error_type).toBe("builtin_class_forbidden");
    expect(JSON.stringify(attBody)).not.toContain("applet");
  });

  test("PUT /types/:name?if_exists=error only makes a type: one made while the write was being checked is kept too", async () => {
    const store = new SqliteStore(new Database(":memory:"));
    const put = async (name: string, query: string, body: unknown, host: Partial<DoorHost> = {}) => {
      const req = new Request(`http://localhost/api/types/${name}${query}`, { method: "PUT", body: JSON.stringify(body) });
      TYPES_SPACE_REQUESTS.add(req);
      const res = await handleTags(req, `/${name}`, makeCtx(store, {}, host));
      return { status: res.status, body: (await res.json()) as any };
    };
    const mine = { description: "Mine", fields: { nick: { type: "string" } } };
    const theirs = { description: "Theirs", parent_names: ["company"], fields: { nick: { type: "string", description: "theirs" } } } as const;
    const kept = async (name: string) => expect(await store.getTagRecord(name)).toMatchObject(theirs);
    expect((await put("person", "?if_exists=error", mine)).status).toBe(200);
    expect(await put("person", "?if_exists=error", { description: "x" })).toMatchObject({ status: 409, body: { error_type: "type_exists", type: "person" } });
    expect(await store.getTagRecord("person")).toMatchObject(mine);

    // Another client's write lands while this one waits for what the keys hold.
    const lands: Partial<DoorHost> = { tagHolders: async () => (await store.upsertTagRecord("contact", theirs as any), { keys: [], privateTags: [] }) };
    expect(await put("contact", "?if_exists=error", { ...mine, parent_names: ["person"] }, lands)).toMatchObject({ status: 409, body: { error_type: "type_exists" } });
    await kept("contact");

    // A plain tag's name is taken; a word it doesn't know is refused, not ignored; without it, as before.
    await store.createNote("x", { tags: ["label"] });
    expect(await put("label", "?if_exists=error", mine)).toMatchObject({ status: 409, body: { error_type: "type_exists" } });
    expect(await put("other", "?if_exists=ignore", mine)).toMatchObject({ status: 400, body: { error_type: "invalid_request", field: "if_exists" } });
    expect(await store.getTagRecord("other")).toBeNull();
    expect((await put("person", "?if_exists=update", { description: "New" })).status).toBe(200);
    expect(await store.getTagRecord("person")).toMatchObject({ ...mine, description: "New" });
  });

  test("PUT /types/:name?if_field_exists=error only adds fields to a type that is there: one it has, of its own or from a parent, stays as it is", async () => {
    const store = new SqliteStore(new Database(":memory:"));
    const put = async (name: string, query: string, body: unknown, writeCtx: RestContext["writeCtx"] = NO_WRITE_CTX) => {
      const req = new Request(`http://localhost/api/types/${name}${query}`, { method: "PUT", body: JSON.stringify(body) });
      TYPES_SPACE_REQUESTS.add(req);
      const res = await handleTags(req, `/${name}`, makeCtx(store, { writeCtx }));
      return { status: res.status, body: (await res.json()) as any };
    };
    const text = { type: "string" } as const;
    const only = "?if_field_exists=error";
    await store.upsertTagRecord("being", { kind: "type", fields: { born: { ...text, unique: true } } as any });
    await store.upsertTagRecord("person", { kind: "type", parent_names: ["being"], fields: { email: { ...text, default: "x" } } as any });
    const before = await store.getTagRecord("person");

    // A write key hears the same: not that changing the field needs admin.
    for (const ctx of [NO_WRITE_CTX, { ...NO_WRITE_CTX, typeWriteOnly: true }]) {
      expect(await put("person", only, { fields: { email: text, nick: text } }, ctx)).toMatchObject({ status: 409, body: { error_type: "field_exists", type: "person", fields: ["email"] } });
      expect(await put("person", only, { fields: { born: text } }, ctx)).toMatchObject({ status: 409, body: { error_type: "field_exists", fields: ["born"] } });
    }
    expect(await store.getTagRecord("person")).toEqual(before);
    // The way on that a refusal names shows the field in the way, a parent's too.
    const { hint } = (await put("person", only, { fields: { born: text } })).body;
    const sub = /GET \/api\/types\/person(\/\w+)?/.exec(hint)![1] ?? "";
    const look = new Request(`http://localhost/api/types/person${sub}`);
    TYPES_SPACE_REQUESTS.add(look);
    expect(JSON.stringify(await (await handleTags(look, `/person${sub}`, makeCtx(store))).json())).toContain("born");

    // The store looks again in the write's own transaction.
    await expect(store.upsertTagRecord("person", { fields: { email: text } }, { newFields: ["email"] })).rejects.toMatchObject({ error_type: "field_exists" });
    await expect(store.upsertTagRecord("gone", { fields: { email: text } }, { newFields: ["email"] })).rejects.toMatchObject({ error_type: "tag_not_found" });

    // Nor does it write back what it read before: a field someone else added since, index and all, stays.
    await store.upsertTagRecord("busy", { kind: "type", fields: { due: { type: "date", indexed: true } } as any });
    await store.upsertTagRecord("busy", { fields: { nick: text, rank: { type: "integer", indexed: true } } }, { newFields: ["nick", "rank"] });
    expect((await store.getTagRecord("busy"))!.fields).toEqual({ due: { type: "date", indexed: true }, nick: text, rank: { type: "integer", indexed: true } } as any);
    expect(listIndexedFields(store.db).filter((f) => f.declarerTags.includes("busy")).map((f) => f.field).sort()).toEqual(["due", "rank"]);

    // A type that is gone isn't made again; a word it doesn't know is refused; a new field goes in, and without the condition all is as before.
    expect(await put("gone", only, { fields: { email: text } })).toMatchObject({ status: 404, body: { error_type: "tag_not_found" } });
    expect(await store.getTagRecord("gone")).toBeNull();
    // A plain tag isn't a type yet: what the refusal suggests works with the write key that heard it.
    await store.createNote("x", { tags: ["my label"] });
    const write = { ...NO_WRITE_CTX, typeWriteOnly: true };
    const refused = await put("my%20label", only, { fields: { nick: text } }, write);
    const promote = new Request(`http://localhost${/POST (\/api\/types\/\S+\/promote)/.exec(refused.body.hint)?.[1]}`, { method: "POST" });
    TYPES_SPACE_REQUESTS.add(promote);
    expect((await handleTags(promote, new URL(promote.url).pathname.replace("/api/types", ""), makeCtx(store, { writeCtx: write }))).status).toBe(200);
    expect((await put("my%20label", only, { fields: { nick: text } }, write)).status).toBe(200);
    expect(await put("person", "?if_field_exists=skip", { fields: { nick: text } })).toMatchObject({ status: 400, body: { field: "if_field_exists" } });
    // It adds fields and nothing else: what would clear them, replace them or change the type otherwise is refused.
    for (const body of [{ fields: null }, {}, { fields: { nick: text }, replace_fields: true }, { kind: "tag" }, { fields: { nick: text }, description: "x" }, { fields: { nick: text }, parent_names: [] }])
      expect([body, await put("person", only, body)]).toMatchObject([body, { status: 400, body: { error_type: "invalid_request" } }]);
    expect(await store.getTagRecord("person")).toEqual(before);
    expect((await put("person", only, { fields: { nick: text } })).status).toBe(200);
    expect((await store.getTagRecord("person"))!.fields).toEqual({ ...before!.fields, nick: text } as any);
    expect((await put("person", "", { fields: { email: text } })).status).toBe(200);
    expect((await store.getTagRecord("person"))!.fields!.email).toEqual(text);
  });

  test("a path that isn't text is refused with invalid_path, on a create, a move and an upsert, and writes nothing", async () => {
    const store = new SqliteStore(new Database(":memory:"));
    const made = await store.createNote("a", { path: "A", skillAuthority: "owner" });
    const send = (method: string, sub: string, body: unknown) =>
      handleNotes(new Request(`http://localhost/api/notes${sub}`, { method, body: JSON.stringify(body) }), sub, makeCtx(store, { host: makeMemoryHost() }));
    for (const path of [5, ["B"], { a: 1 }, true]) {
      for (const res of [await send("POST", "", { content: "x", path }), await send("PATCH", `/${made.id}`, { path, force: true }),
        await send("PATCH", "/New%2FOne", { content: "x", path, if_missing: "create" })]) {
        expect(res.status).toBe(400);
        expect(await res.json()).toMatchObject({ error_type: "invalid_path" });
      }
    }
    expect((await store.queryNotes({})).map((n) => n.path)).toEqual(["A"]);
    // The same for a key held to folders: not "outside your folders", of a path it didn't send.
    const host = makeMemoryHost();
    const allowed = await expandTokenTagScope(store, ["task"], ["Todo/"], host);
    const res = await handleNotes(
      new Request("http://localhost/api/notes/Other%2FX", { method: "PATCH", body: JSON.stringify({ content: "x", path: 5, tags: ["task"], if_missing: "create" }) }),
      "/Other%2FX", makeCtx(store, { host, tagScope: { allowed, raw: ["task"] } }));
    expect([res.status, (await res.json() as any).error_type]).toEqual([400, "invalid_path"]);
  });

  test("a conformance check counts and shows a limited key only the records it can see: none of a subtype outside its scope, nor a private tag's", async () => {
    const store = new SqliteStore(new Database(":memory:"));
    await store.upsertTagRecord("recipe/soup", { kind: "type" });
    await store.upsertTagRecord("broth", { kind: "type", parent_names: ["recipe/soup"] });
    await store.createNote("a", { path: "Mine", tags: ["recipe/soup"] });
    await store.createNote("b", { path: "Hidden/broth", tags: ["broth"] });
    await store.createNote("c", { path: "Hidden/private", tags: ["recipe/soup", "secret"] });
    const host = makeMemoryHost({ privateTags: () => ({ state: "ok", tags: ["secret"] }) });
    const check = async (scoped: string[] | null, fields: unknown) => {
      const tagScope = scoped ? { allowed: await expandTokenTagScope(store, scoped, null, host), raw: scoped } : NO_TAG_SCOPE;
      const req = new Request("http://localhost/api/types/recipe%2Fsoup/conformance", { method: "POST", body: JSON.stringify({ fields }) });
      TYPES_SPACE_REQUESTS.add(req);
      return (await (await handleTags(req, "/recipe%2Fsoup/conformance", makeCtx(store, { host, tagScope }))).json()) as any;
    };
    const need = { serves: { type: "integer", required: true } };
    const seen = await check(["recipe"], need);
    expect(seen).toMatchObject({ total_notes: 1, violating_notes: 1, sample: [{ path: "Mine" }] });
    expect(JSON.stringify(seen)).not.toContain("Hidden");
    expect((await check(["recipe"], {})).total_notes).toBe(1);
    expect(await check(null, need)).toMatchObject({ total_notes: 3, violating_notes: 3 });
  });
});
