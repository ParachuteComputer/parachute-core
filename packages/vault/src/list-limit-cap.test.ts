/**
 * T-700 F11: a list call returns at most 1,000 notes. Before, REST `GET /notes?limit=1000000` and MCP `query-notes`
 * with `limit: 1000000` returned the whole vault in one response (50,000 notes, 75 MB). Now the limit is cut to
 * MAX_LIST_LIMIT with a `limit_clamped` warning, and the full page carries the usual `truncated` warning. A scoped
 * aggregate, which reads every match itself, still counts them all.
 *
 * With an explicit offset a limit over 1000 is refused (400 / invalid_query): a cut page would make offset paging skip
 * notes without a sign (`truncated` is not sent under offset).
 *
 * RED without the fix: make clampListLimit in core/src/query-warnings.ts return `{ limit: want, warnings: [] }` and
 * the REST, search, offset and MCP tests fail (1,005 notes come back, no warning, no refusal).
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { BunStore } from "./vault-store.ts";
import { handleNotes, type TagScopeCtx } from "./routes.ts";
import { generateMcpTools } from "../core/src/mcp.ts";
import { MAX_LIST_LIMIT } from "../core/src/query-warnings.ts";

const TOTAL = 1005;
let db: Database;
let store: BunStore;

beforeAll(async () => {
  db = new Database(":memory:");
  store = new BunStore(db);
  await store.upsertTagRecord("task", { fields: { status: { type: "string", indexed: true } } });
  await store.createNotes(
    Array.from({ length: TOTAL }, (_, i) => ({ content: `made up item ${i}`, path: `items/${i}`, tags: ["task", "work"], metadata: { status: i % 2 ? "open" : "done" } })),
  );
});
afterAll(() => db.close());

function get(qs: string, tagScope: TagScopeCtx = { allowed: null, raw: null }): Promise<Response> {
  return handleNotes(new Request(`http://localhost/api/notes?${qs}`, { method: "GET" }), store, "", undefined, tagScope);
}

function warnings(res: Response): any[] {
  const raw = res.headers.get("X-Parachute-Warnings");
  return raw ? JSON.parse(decodeURIComponent(raw)) : [];
}

describe("list limit is capped at 1000", () => {
  it("is 1000", () => expect(MAX_LIST_LIMIT).toBe(1000));

  it("REST: limit=1000000 returns 1000 notes, says it cut the limit, and says there may be more", async () => {
    const res = await get("limit=1000000");
    expect(res.status).toBe(200);
    const body: any[] = await res.json();
    expect(body.length).toBe(1000);
    const w = warnings(res);
    expect(w.find((x) => x.code === "limit_clamped")).toMatchObject({ requested: 1000000, limit: 1000 });
    expect(w.find((x) => x.code === "truncated")).toMatchObject({ limit: 1000 });
  });

  it("REST: limit=1000 is not cut and carries no limit_clamped warning", async () => {
    const res = await get("limit=1000");
    expect(((await res.json()) as any[]).length).toBe(1000);
    expect(warnings(res).some((x) => x.code === "limit_clamped")).toBe(false);
  });

  it("REST: offset paging with a limit over 1000 is refused, not cut (a cut page would skip notes)", async () => {
    const res = await get("limit=5000&offset=0");
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error_type: "invalid_query", field: "limit" });
    expect((await get("limit=1000&offset=1000")).status).toBe(200);
  });

  it("REST: where offset does nothing (search) or a cursor pages, a limit over 1000 is cut, not refused", async () => {
    const search = await get("search=made&offset=0&limit=5000");
    expect(search.status).toBe(200);
    expect(((await search.json()) as any[]).length).toBe(1000);
    const cursor = await get("limit=5000&offset=0&cursor=");
    expect(cursor.status).toBe(200);
    expect(((await cursor.json()) as any).notes.length).toBe(1000);
  });

  it("MCP: offset paging with a limit over 1000 is refused too", async () => {
    const query = generateMcpTools(store).find((t) => t.name === "query-notes")!;
    await expect(query.execute({ limit: 5000, offset: 0 })).rejects.toMatchObject({ error_type: "invalid_query", field: "limit" });
    const search = (await query.execute({ search: "made", offset: 0, limit: 5000 })) as any;
    expect((Array.isArray(search) ? search : search.notes).length).toBe(1000);
  });

  it("REST: a cursor walk with limit=1000000 pages 1000 at a time and reaches every note", async () => {
    let cursor = "";
    const seen = new Set<string>();
    for (let page = 0; page < 5; page++) {
      const res = await get(`limit=1000000&cursor=${encodeURIComponent(cursor)}`);
      const body: any = await res.json();
      expect(body.notes.length).toBeLessThanOrEqual(1000);
      for (const n of body.notes) seen.add(n.id);
      if (!body.next_cursor) break;
      cursor = body.next_cursor;
    }
    expect(seen.size).toBe(TOTAL);
  });

  it("REST full-text search is capped too", async () => {
    const res = await get("search=made&limit=5000");
    expect(res.status).toBe(200);
    const body: any[] = await res.json();
    expect(body.length).toBe(1000);
    expect(warnings(res).some((x) => x.code === "limit_clamped")).toBe(true);
  });

  it("MCP query-notes: limit 1000000 returns 1000 notes with the warning", async () => {
    const query = generateMcpTools(store).find((t) => t.name === "query-notes")!;
    const result = (await query.execute({ limit: 1000000 })) as any;
    const notes = Array.isArray(result) ? result : result.notes;
    expect(notes.length).toBe(1000);
    const clamped = result.warnings.find((w: any) => w.code === "limit_clamped");
    expect(clamped).toMatchObject({ requested: 1000000, limit: 1000 });
    expect(clamped.message).toContain('cursor: ""');
  });

  it("MCP query-notes search is capped too", async () => {
    const query = generateMcpTools(store).find((t) => t.name === "query-notes")!;
    const result = (await query.execute({ search: "made", limit: 5000 })) as any;
    const notes = Array.isArray(result) ? result : result.notes;
    expect(notes.length).toBe(1000);
    expect(result.warnings.find((w: any) => w.code === "limit_clamped")).toMatchObject({ requested: 5000, limit: 1000 });
  });

  it("MCP query-records: limit 1000000 returns 1000 records with the limit_clamped warning", async () => {
    const { addRecordTools } = await import("../core/src/mcp-records.ts");
    const queryRecords = addRecordTools(generateMcpTools(store)).find((t) => t.name === "query-records")!;
    const result = (await queryRecords.execute({ limit: 1000000 })) as any;
    expect(result.records.length).toBe(1000);
    const clamped = result.warnings.find((w: any) => w.code === "limit_clamped");
    expect(clamped).toMatchObject({ requested: 1000000, limit: 1000 });
    expect(clamped.message).toContain('cursor: ""');
  });

  it("a scoped aggregate still counts every match, past 1000", async () => {
    const scoped: TagScopeCtx = { allowed: new Set(["work"]), raw: ["work"] };
    const res = await get("aggregate[group_by]=status&aggregate[op]=count", scoped);
    expect(res.status).toBe(200);
    const byGroup = Object.fromEntries(((await res.json()) as any[]).map((r) => [r.group, r.value]));
    expect(byGroup).toEqual({ open: 502, done: 503 });
  });
});
