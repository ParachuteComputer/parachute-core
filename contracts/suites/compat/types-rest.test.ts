// compat/types-rest: the record door over REST, and what it adds (SPEC §2.4, §5.1; ROADMAP 0.9.1 "/api/records").
//   - `/vault/<v>/api/records` answers as the MCP record tools do; Prism's probe (`GET /records?limit=1&include_body=false`)
//     is a 2xx JSON array (prism apps/server/src/vault-door.ts).
//   - The type additions land on /api/records only: `?type=` (a type and its subtypes; with ?tag, records carrying
//     both; a plain tag refused with the fix), `/api/types` (every type, as list-types; schema 34, T-643: types only and
//     no `kind` column, plain tags at `/api/tags`) and
//     `/api/types/<name>` (one in full, as list-types {name}; writing as manage-types: write may define a new type).
//   - The record door's `tags` hold plain labels: user types passed in `tags` auto-file into `types` with a soft
//     `type_in_tags` warning (on REST and MCP, single and batch), while reserved/built-in `parachute/*` names remain
//     hard-refused (422) and nothing is written. The note door keeps 0.8's behaviour.
//   - A body naming an old word beside its new one is refused (400), after auth, and nothing is written.
//   - Every /api/notes answer, success or error, carries `Deprecation` and a `Link` to its /api/records successor;
//     /api/records never does. /api/notes routes are still counted as deprecated, /api/records ones as adopted.
// Red on `next` before 0.9.1 (every /api/records and /api/types route is 404, and /api/notes has no header).
import { beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { enc, mcp, pass, rest, runId, safeFetch, services } from "../lib.ts";

const s = services();
const R = runId("types-rest");
const keysOf = (o: unknown) => Object.keys((o ?? {}) as object).sort();

let readApi: ReturnType<typeof rest>;
let writeApi: ReturnType<typeof rest>;
let adminApi: ReturnType<typeof rest>;
let adminToken = "";

beforeAll(async () => {
  readApi = rest(s.vaultViaHub, await pass({ level: "read" }));
  writeApi = rest(s.vaultViaHub, await pass({ level: "write" }));
  adminToken = await pass({ level: "admin" });
  adminApi = rest(s.vaultViaHub, adminToken);
});

describe("compat/types-rest: /api/records", () => {
  test("Prism's probe: GET /records?limit=1&include_body=false is a 2xx JSON array of records", async () => {
    await writeApi.post("/notes", { path: `${R}/probe`, content: "x" });
    const r = await readApi.get("/records?limit=1&include_body=false");
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type") ?? "").toContain("application/json");
    expect(Array.isArray(r.body)).toBe(true);
    expect(r.body.length).toBe(1);
    expect(r.body[0]).toHaveProperty("types");
    expect(r.body[0]).toHaveProperty("fields");
    expect(r.body[0]).not.toHaveProperty("metadata");
    expect(r.body[0]).not.toHaveProperty("content");
    expect(r.body[0]).not.toHaveProperty("body");
  });

  test("a body that names an old word beside its new one is refused after auth, and nothing is written", async () => {
    const path = `${R}/both`;
    const anon = await safeFetch(`${s.vaultViaHub}/api/records`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path, body: "x", content: "y" }) });
    expect(anon.status).toBe(401);
    const both = await writeApi.post("/records", { path, body: "x", content: "y" });
    expect(both.status).toBe(400);
    expect(both.body.error_type).toBe("invalid_query");
    expect(both.body.field).toBe("body");
    expect((await readApi.get(`/records/${enc(path)}`)).status).toBe(404);
    const made = await writeApi.post("/records", { path, body: "kept", fields: { n: 1 } });
    expect(made.status).toBe(201);
    const clash = await writeApi.patch(`/records/${enc(path)}`, { fields: { n: 2 }, metadata: { n: 3 }, force: true });
    expect(clash.status).toBe(400);
    expect(clash.body.field).toBe("fields");
    expect((await readApi.get(`/records/${enc(path)}`)).body.fields).toEqual({ n: 1 });
    // Version rows point at their record with `record_id` (Prism's vault-door.ts reads it); `content_len` keeps its name.
    expect((await writeApi.patch(`/records/${enc(path)}`, { body: "changed", force: true })).status).toBe(200);
    const v = await readApi.get(`/records/${enc(path)}/versions`);
    expect(v.status).toBe(200);
    expect(v.body.total).toBeGreaterThanOrEqual(1);
    const row = v.body.versions[0];
    expect(row.record_id).toBe(made.body.id);
    expect(row).not.toHaveProperty("note_id");
    expect(typeof row.content_len).toBe("number");
    expect((await readApi.get(`/records/${enc(path)}/versions/${row.version_ix}`)).body.body).toBe("kept");
  });
});

describe("compat/types-rest: types", () => {
  const type = `${R}-visit`;
  const sub = `${type}/museum`;
  const label = `${R}-label`;

  test("/api/types lists every type (no plain tag, no kind), as list-types; /api/tags the plain tags; /api/types/<name> reads one, as list-types {name}", async () => {
    // a write pass may define a type nobody has defined yet (T-476, write-defines-types.md "REST"); compat/types-write-rest
    expect((await writeApi.put(`/types/${enc(type)}`, { fields: { city: { type: "string" } } })).status).toBe(200);
    expect((await adminApi.put(`/types/${enc(type)}`, { fields: { city: { type: "string" } } })).status).toBe(200);
    expect((await adminApi.put(`/types/${enc(sub)}`, { parent_names: [type] })).status).toBe(200);
    expect((await writeApi.post("/notes", { path: `${R}/labelled`, content: "x", tags: [label] })).status).toBe(201);

    const list = await readApi.get("/types");
    expect(list.status).toBe(200);
    expect(Array.isArray(list.body)).toBe(true);
    const row = (n: string) => list.body.find((t: any) => t.name === n);
    expect(row(type)).toBeTruthy();
    expect(row(sub)).toBeTruthy();
    expect(row(type)).not.toHaveProperty("kind");
    expect(row(label)).toBeUndefined();
    const tags = await readApi.get("/tags");
    expect(tags.status).toBe(200);
    const tagNames = tags.body.map((t: any) => t.name);
    expect(tagNames).toContain(label);
    expect(tagNames).not.toContain(type);

    const one = await readApi.get(`/types/${enc(type)}`);
    expect(one.status).toBe(200);
    expect(one.body).not.toHaveProperty("kind");
    expect(one.body.name).toBe(type);
    expect(one.body.fields?.city?.type).toBe("string");
    expect((await readApi.get(`/types?name=${enc(type)}`)).body).toEqual(one.body);

    const c = await mcp(`${s.vaultViaHub}/mcp`, adminToken);
    try {
      // schema 34: list-types answers {types, also: {tags, hidden}}; its rows are /api/types' rows
      const listed = await c.call("list-types", {});
      const rows = Array.isArray(listed) ? listed : listed.types;
      expect(Array.isArray(listed) ? null : Object.keys(listed.also ?? {}).sort()).toEqual(Array.isArray(listed) ? null : ["hidden", "tags"]);
      const mcpRow = rows.find((t: any) => t.name === type);
      expect(keysOf(row(type))).toEqual(keysOf(mcpRow));
      expect(row(type)).toEqual(mcpRow);
      const mcpOne = await c.call("list-types", { name: type });
      expect(keysOf(one.body)).toEqual(keysOf(mcpOne));
      expect({ ...one.body, created_at: null, updated_at: null }).toEqual({ ...mcpOne, created_at: null, updated_at: null });
    } finally {
      await c.close();
    }

    expect((await writeApi.del(`/types/${enc(label)}`)).status).toBe(403);
    expect((await readApi.get(`/types/${enc(`${R}-never`)}`)).status).toBe(404);
  });

  test("?type= finds a type and its subtypes; with ?tag, the records carrying both; a plain tag is refused with the fix", async () => {
    const a = await writeApi.post("/records", { path: `${R}/t/a`, body: "a", types: [type] });
    const b = await writeApi.post("/records", { path: `${R}/t/b`, body: "b", types: [sub] });
    const c = await writeApi.post("/records", { path: `${R}/t/c`, body: "c", types: [type], tags: ["pinned"] });
    const d = await writeApi.post("/records", { path: `${R}/t/d`, body: "d", tags: ["pinned"] });
    for (const r of [a, b, c, d]) expect(r.status, JSON.stringify(r.body).slice(0, 200)).toBe(201);
    expect(c.body.types).toEqual([type]);
    expect(c.body.tags).toEqual(["pinned"]);

    const paths = (r: { body: any }) => (Array.isArray(r.body) ? r.body : r.body.records).map((x: any) => x.path).sort();
    const byType = await readApi.get(`/records?type=${enc(type)}&path_prefix=${enc(`${R}/t`)}`);
    expect(byType.status).toBe(200);
    expect(paths(byType)).toEqual([`${R}/t/a`, `${R}/t/b`, `${R}/t/c`]);
    expect(paths(await readApi.get(`/records?type=${enc(type)}&tag=pinned&path_prefix=${enc(`${R}/t`)}`))).toEqual([`${R}/t/c`]);
    expect(paths(await readApi.get(`/records?type=&path_prefix=${enc(`${R}/t`)}`))).toEqual([`${R}/t/a`, `${R}/t/b`, `${R}/t/c`, `${R}/t/d`]);

    const plain = await readApi.get(`/records?type=pinned`);
    expect(plain.status).toBe(422);
    expect(plain.body.error_type).toBe("tag_kind");
    expect(plain.body.hint).toContain("tag");

    const m = await mcp(`${s.vaultViaHub}/mcp`, adminToken);
    try {
      const viaMcp = await m.call("query-records", { type, path_prefix: `${R}/t` });
      expect((Array.isArray(viaMcp) ? viaMcp : viaMcp.records).map((x: any) => x.path).sort()).toEqual(paths(byType));
    } finally {
      await m.close();
    }
  });

  test("user types in tags auto-file with a type_in_tags warning, while reserved/built-in names stay refused, on REST and MCP; the note door keeps 0.8's way", async () => {
    const path = `${R}/in-tags`;
    // 1. Single REST create: user type in tags auto-files into types, sibling plain tag stays in tags, warning attached.
    const made = await writeApi.post("/records", { path, body: "x", tags: [type, "pinned"] });
    expect(made.status, JSON.stringify(made.body).slice(0, 200)).toBe(201);
    expect(made.body.types).toEqual([type]);
    expect(made.body.tags).toEqual(["pinned"]);
    expect(made.body.warnings).toEqual([
      expect.objectContaining({ code: "type_in_tags", message: expect.stringContaining(`types: ["${type}"]`) }),
    ]);

    // 2. Batch REST create: item with user type in tags auto-files with per-item warning; sibling item unaffected.
    const batch = await writeApi.post("/records", {
      records: [
        { path: `${path}-1`, body: "x" },
        { path: `${path}-2`, body: "y", tags: [type, "pinned"] },
      ],
    });
    expect(batch.status, JSON.stringify(batch.body).slice(0, 200)).toBe(201);
    expect(Array.isArray(batch.body)).toBe(true);
    expect(batch.body[0].warnings).toBeUndefined();
    expect(batch.body[1].types).toEqual([type]);
    expect(batch.body[1].tags).toEqual(["pinned"]);
    expect(batch.body[1].warnings).toEqual([expect.objectContaining({ code: "type_in_tags" })]);

    // 3. A name another record of the same batch makes a type auto-files too, with a per-item warning.
    const fresh = `${R}-fresh-type`;
    const same = await writeApi.post("/records", {
      records: [
        { path: `${path}-3`, body: "x", types: [fresh] },
        { path: `${path}-4`, body: "y", tags: [fresh, "pinned"] },
      ],
    });
    expect(same.status, JSON.stringify(same.body).slice(0, 200)).toBe(201);
    expect(same.body[0].types).toEqual([fresh]);
    expect(same.body[0].warnings).toBeUndefined();
    expect(same.body[1].types).toEqual([fresh]);
    expect(same.body[1].tags).toEqual(["pinned"]);
    expect(same.body[1].warnings).toEqual([
      expect.objectContaining({ code: "type_in_tags", message: expect.stringContaining(`types: ["${fresh}"]`) }),
    ]);

    // A record that makes a new type in its own `types` and also lists it in `tags` isn't refused: it makes the type.
    const own = `${R}-own-type`;
    const both = await writeApi.post("/records", { path: `${path}-5`, body: "z", types: [own], tags: [own] });
    expect(both.status, JSON.stringify(both.body).slice(0, 200)).toBe(201);
    expect(both.body.types).toEqual([own]);

    // 4. REST PATCH update: add and remove user types via tags auto-file without clobbering existing types.
    const ok = await writeApi.post("/records", { path: `${path}-patch`, body: "x", tags: ["pinned"] });
    expect(ok.status).toBe(201);
    const patchedAdd = await writeApi.patch(`/records/${enc(`${path}-patch`)}`, { tags: { add: [type] }, force: true });
    expect(patchedAdd.status, JSON.stringify(patchedAdd.body).slice(0, 200)).toBe(200);
    expect(patchedAdd.body.types).toEqual([type]);
    expect(patchedAdd.body.tags).toEqual(["pinned"]);
    expect(patchedAdd.body.warnings).toEqual([
      expect.objectContaining({ code: "type_in_tags", message: expect.stringContaining(`types: {add: ["${type}"]}`) }),
    ]);
    const patchedRemove = await writeApi.patch(`/records/${enc(`${path}-patch`)}`, {
      types: { add: [sub] },
      tags: { remove: [type] },
      force: true,
    });
    expect(patchedRemove.status, JSON.stringify(patchedRemove.body).slice(0, 200)).toBe(200);
    expect(patchedRemove.body.types).toEqual([sub]);
    expect(patchedRemove.body.tags).toEqual(["pinned"]);
    expect(patchedRemove.body.warnings).toEqual([
      expect.objectContaining({ code: "type_in_tags", message: expect.stringContaining(`types: {remove: ["${type}"]}`) }),
    ]);

    // A flat tags list on PATCH: the type is filed under types.add and the plain names beside it are added as tags.
    const patchedFlat = await writeApi.patch(`/records/${enc(`${path}-patch`)}`, { tags: [type, "flat-plain"], force: true });
    expect(patchedFlat.status, JSON.stringify(patchedFlat.body).slice(0, 200)).toBe(200);
    expect([...patchedFlat.body.types].sort()).toEqual([sub, type].sort());
    expect([...patchedFlat.body.tags].sort()).toEqual(["flat-plain", "pinned"]);
    expect(patchedFlat.body.warnings).toEqual([
      expect.objectContaining({ code: "type_in_tags", message: expect.stringContaining(`types: {add: ["${type}"]}`) }),
    ]);

    // 5. Strict schema validation still fires on an auto-filed user type.
    const strictType = `${R}-strict`;
    expect((await adminApi.put(`/types/${enc(strictType)}`, { fields: { amount: { type: "number", required: true, strict: true } } })).status).toBe(200);
    const strictBad = await writeApi.post("/records", { path: `${path}-strict`, body: "x", tags: [strictType] });
    expect(strictBad.status).toBe(422);
    expect((await readApi.get(`/records/${enc(`${path}-strict`)}`)).status).toBe(404);
    const strictGood = await writeApi.post("/records", { path: `${path}-strict`, body: "x", tags: [strictType], fields: { amount: 7 } });
    expect(strictGood.status).toBe(201);
    expect(strictGood.body.types).toEqual([strictType]);
    expect(strictGood.body.warnings).toEqual([expect.objectContaining({ code: "type_in_tags" })]);

    // 6. Reserved and built-in platform names in tags remain hard-refused (422) and nothing is written.
    for (const [badTag, expectedType] of [
      ["parachute/applet", "tag_kind"],
      ["parachute/skill", "tag_kind"],
      ["parachute-theme", "tag_kind"],
      ["parachute-applet", "reserved_namespace"],
      ["parachute/foo", "reserved_namespace"],
      ["applet", "old_platform_name"],
    ] as const) {
      const badPath = `${path}-bad-${badTag.replace(/[^a-z0-9]/g, "-")}`;
      const refused = await adminApi.post("/records", { path: badPath, body: "x", tags: [badTag] });
      expect(refused.status, badTag).toBe(422);
      expect(refused.body.error_type, badTag).toBe(expectedType);
      expect((await readApi.get(`/records/${enc(badPath)}`)).status, badTag).toBe(404);
    }

    // 7. MCP create-record & update-record: user types auto-file with warning; built-in types remain refused.
    const c = await mcp(`${s.vaultViaHub}/mcp`, adminToken);
    try {
      const mcpMade = await c.call("create-record", { path: `${path}-mcp`, body: "x", tags: [type, "pinned"] });
      expect(mcpMade.types).toEqual([type]);
      expect(mcpMade.tags).toEqual(["pinned"]);
      expect(mcpMade.warnings).toEqual([
        expect.objectContaining({ code: "type_in_tags", message: expect.stringContaining(`types: ["${type}"]`) }),
      ]);
      const mcpUpdated = await c.call("update-record", { id: mcpMade.id, tags: { remove: [type] }, force: true });
      expect(mcpUpdated.types).toEqual([]);
      expect(mcpUpdated.warnings).toEqual([
        expect.objectContaining({ code: "type_in_tags", message: expect.stringContaining(`types: {remove: ["${type}"]}`) }),
      ]);
      expect((await c.refused("create-record", { path: `${path}-mcp-bad`, body: "x", tags: ["parachute/applet"] }))?.error_type).toBe("tag_kind");
      expect((await c.refused("query-records", { id: `${path}-mcp-bad` }))?.error_type).toBe("not_found");
    } finally {
      await c.close();
    }

    // 8. Legacy note door keeps 0.8's way (no type_in_tags warning).
    const old = await writeApi.post("/notes", { path: `${path}-note`, content: "x", tags: [type] });
    expect(old.status).toBe(201);
    expect(old.body.types).toEqual([type]);
    expect((old.body.warnings ?? []).some((w: any) => w.code === "type_in_tags")).toBe(false);
  });
});

describe("compat/types-rest: a tag-scoped pass", () => {
  test("learns nothing about a hidden name's kind: ?type= and a name in tags answer alike for a hidden type and a hidden tag", async () => {
    const work = `${R}-work`;
    const hiddenType = `${R}-secret-type`;
    const hiddenTag = `${R}-secret-tag`;
    expect((await adminApi.put(`/types/${enc(hiddenType)}`, { fields: { x: { type: "string" } } })).status).toBe(200);
    expect((await writeApi.post("/notes", { path: `${R}/hidden`, content: "x", tags: [hiddenTag] })).status).toBe(201);
    const scoped = rest(s.vaultViaHub, await pass({ level: "write", tags: [work] }));
    const answer = async (p: Promise<{ status: number; body: any }>) => {
      const r = await p;
      return { status: r.status, type: r.body?.error_type ?? null, n: Array.isArray(r.body) ? r.body.length : null };
    };
    const byType = await answer(scoped.get(`/records?type=${enc(hiddenType)}`));
    expect(byType.type).not.toBe("tag_kind");
    expect(await answer(scoped.get(`/records?type=${enc(hiddenTag)}`))).toEqual(byType);
    const inTags = await answer(scoped.post("/records", { path: `${R}/scoped-a`, body: "x", tags: [work, hiddenType] }));
    expect(inTags.type).not.toBe("tag_kind");
    expect(await answer(scoped.post("/records", { path: `${R}/scoped-b`, body: "x", tags: [work, hiddenTag] }))).toEqual(inTags);
    // An out-of-scope built-in type in tags also hits tag-scope enforcement rather than leaking tag_kind before scope.
    expect(await answer(scoped.post("/records", { path: `${R}/scoped-builtin`, body: "x", tags: [work, "parachute/applet"] }))).toEqual(inTags);
    const m = await mcp(`${s.vaultViaHub}/mcp`, await pass({ level: "write", tags: [work] }));
    try {
      const viaMcp = async (name: string) => {
        const r: any = await m.client.callTool({ name: "create-record", arguments: { path: `${R}/scoped-mcp-${name.replace("/", "-")}`, body: "x", tags: [work, name] } });
        return r?.structuredContent?.error_type ?? (r?.isError ? "isError" : "ok");
      };
      const mcpType = await viaMcp(hiddenType);
      expect(mcpType).not.toBe("tag_kind");
      expect(await viaMcp(hiddenTag)).toBe(mcpType);
      expect(await viaMcp("parachute/applet")).toBe(mcpType);
    } finally {
      await m.close();
    }
    // A user type it can see auto-files into types with a type_in_tags warning.
    const visibleType = `${work}/kind`;
    expect((await adminApi.put(`/types/${enc(visibleType)}`, { fields: { y: { type: "string" } } })).status).toBe(200);
    const vis = await scoped.post("/records", { path: `${R}/scoped-c`, body: "x", tags: [work, visibleType] });
    expect(vis.status).toBe(201);
    expect(vis.body.types).toEqual([visibleType]);
    expect(vis.body.tags).toEqual([work]);
    expect(vis.body.warnings).toEqual([expect.objectContaining({ code: "type_in_tags" })]);
  });
});

describe("compat/types-rest: /api/notes is leaving", () => {
  test("every /api/notes answer, success or error, carries Deprecation and a Link to its /api/records successor; /api/records none", async () => {
    const base = `/vault/${s.vaultName}/api`;
    const made = await writeApi.post("/notes", { path: `${R}/leaving`, content: "x" });
    const answers = [
      ["list", await readApi.get("/notes?limit=1"), `${base}/records`],
      ["create", made, `${base}/records`],
      ["get", await readApi.get(`/notes/${enc(made.body.id)}`), `${base}/records/${enc(made.body.id)}`],
      ["versions", await readApi.get(`/notes/${enc(made.body.id)}/versions`), `${base}/records/${enc(made.body.id)}/versions`],
      ["not found", await readApi.get(`/notes/${enc(`${R}/missing`)}`), `${base}/records/${enc(`${R}/missing`)}`],
      ["forbidden", await readApi.patch(`/notes/${enc(made.body.id)}`, { content: "y", force: true }), `${base}/records/${enc(made.body.id)}`],
      ["no token", await safeFetch(`${s.vaultViaHub}/api/notes?limit=1`), `${base}/records`],
    ] as const;
    for (const [what, r, successor] of answers) {
      expect([what, r.headers.get("deprecation")]).toEqual([what, "true"]);
      expect([what, r.headers.get("link")]).toEqual([what, `<${successor}>; rel="successor-version"`]);
    }
    expect(answers.map(([, r]) => r.status)).toEqual([200, 201, 200, 200, 404, 403, 401]);
    for (const r of [await readApi.get("/records?limit=1"), await readApi.get(`/records/${enc(`${R}/missing`)}`), await safeFetch(`${s.vaultViaHub}/api/records`)]) {
      expect(r.headers.get("deprecation")).toBeNull();
    }
  });

  test("/api/notes routes are still counted as deprecated, and /api/records routes as adopted, never as deprecated", async () => {
    await readApi.get(`/notes/${enc(`${R}/probe`)}`);
    await readApi.get(`/records/${enc(`${R}/probe`)}`);
    await readApi.get("/records?limit=1");
    const file = join(s.home, "run", "deprecations.json");
    let log: any = {};
    const want = (l: any) => l?.names?.["rest GET /api/notes/:id"] && l?.adopted?.["rest GET /api/records/:id"] && l?.adopted?.["rest GET /api/records"];
    for (let i = 0; i < 40 && !want(log); i++) {
      await Bun.sleep(250); // the vault batches its writes (name-usage.ts FLUSH_MS)
      if (existsSync(file)) log = JSON.parse(readFileSync(file, "utf8"));
    }
    expect(log.names["rest GET /api/notes/:id"].count).toBeGreaterThanOrEqual(1);
    expect(log.adopted["rest GET /api/records/:id"].count).toBeGreaterThanOrEqual(1);
    expect(log.adopted["rest GET /api/records"].count).toBeGreaterThanOrEqual(1);
    expect(Object.keys(log.names).filter((k) => k.includes("/api/records") || k.includes("/api/types"))).toEqual([]);
  });
});
