// T-700 Pass 2 K-5: list limit cap (1,000) and multi-page cursor walk at the door.
// Every door caps list queries at 1,000 rows (HTTP 200, never refused) with a
// `limit_clamped` warning naming `cursor`, and walks a 2,500-record vault cleanly
// across three cursor pages (1000 + 1000 + 500) with zero duplicates, zero
// missing records, and a stable end cursor.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { accountToken, door, enc, fp, mcp, mcpUrl, rest, runId, safeFetch, token } from "./_door.ts";

const d = door();
const is091 = d.release === "0.9.1";
const name = `lim${runId("v")}`.toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 30);
const TOTAL = 2500;
const BATCH_SIZE = 500;

const ownerHeaders = async () => ({
  authorization: `Bearer ${await accountToken()}`,
  "content-type": "application/json",
});

function parseWarningsHeader(headers: Headers): Array<{ code: string; message?: string; requested?: number; limit?: number }> {
  const raw = headers.get("x-parachute-warnings");
  if (!raw) return [];
  return JSON.parse(decodeURIComponent(raw));
}

describe.skipIf(!is091)("list limit cap and 2,500-record cursor walk (T-700 K-5)", () => {
  const expectedIds = new Set<string>();

  beforeAll(async () => {
    const made = await safeFetch(`${d.issuer}/account/vaults`, {
      method: "POST",
      headers: await ownerHeaders(),
      body: JSON.stringify({ name }),
    });
    expect(made.status, (await made.clone().text()).slice(0, 300)).toBe(201);

    const writer = rest("write", name);
    for (let start = 0; start < TOTAL; start += BATCH_SIZE) {
      const notes = Array.from({ length: BATCH_SIZE }, (_, j) => {
        const i = start + j;
        return { content: `k5 item ${i}`, path: `items/${String(i).padStart(4, "0")}`, tags: ["k5-item"] };
      });
      const res = await writer.post("/notes", { notes });
      expect(res.status, JSON.stringify(res.body).slice(0, 300)).toBe(201);
      const created: Array<{ id: string }> = Array.isArray(res.body) ? res.body : (res.body.notes ?? []);
      expect(created.length).toBe(BATCH_SIZE);
      for (const n of created) expectedIds.add(n.id);
    }
    expect(expectedIds.size).toBe(TOTAL);
  });

  afterAll(async () => {
    await safeFetch(`${d.issuer}/account/vaults/${name}`, {
      method: "DELETE",
      headers: await ownerHeaders(),
      body: JSON.stringify({ confirm: name }),
    });
  });

  test("GET /api/notes?limit=1000000 returns 200, at most 1000 rows, and carries limit_clamped naming cursor (REST + MCP)", async () => {
    const reader = rest("read", name);
    const res = await reader.get("/notes?limit=1000000");
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
    expect(res.body.length).toBe(1000);

    const warnings = parseWarningsHeader(res.headers);
    const clamped = warnings.find((w) => w.code === "limit_clamped");
    expect(clamped).toBeDefined();
    expect(clamped!.requested).toBe(1000000);
    expect(clamped!.limit).toBe(1000);
    expect(String(clamped!.message)).toMatch(/cursor/i);

    const truncated = warnings.find((w) => w.code === "truncated");
    expect(truncated).toBeDefined();
    expect(truncated!.limit).toBe(1000);

    fp("list-limit/rest.clamped", {
      status: res.status,
      count: res.body.length,
      warnings: warnings.map((w) => w.code).sort(),
      clamped: {
        requested: clamped!.requested,
        limit: clamped!.limit,
        mentionsCursor: /cursor/i.test(String(clamped!.message)),
      },
    });

    // Record door twin carries the same ceiling and warning.
    const recRes = await reader.get("/records?limit=1000000");
    expect(recRes.status).toBe(200);
    expect(Array.isArray(recRes.body)).toBe(true);
    expect(recRes.body.length).toBe(1000);
    const recClamped = parseWarningsHeader(recRes.headers).find((w) => w.code === "limit_clamped");
    expect(recClamped).toMatchObject({ code: "limit_clamped", requested: 1000000, limit: 1000 });
    expect(String(recClamped!.message)).toMatch(/cursor/i);

    // MCP query-records enforces the same 1,000 cap and surfaces limit_clamped naming cursor.
    const client = await mcp("read", { url: mcpUrl(name), bearer: await token("read", name) });
    try {
      const mcpRes = await client.call("query-records", { limit: 1000000 });
      expect(Array.isArray(mcpRes.records)).toBe(true);
      expect(mcpRes.records.length).toBe(1000);
      const mcpWarnings: Array<{ code: string; message?: string; requested?: number; limit?: number }> = mcpRes.warnings ?? [];
      const mcpClamped = mcpWarnings.find((w) => w.code === "limit_clamped");
      expect(mcpClamped).toBeDefined();
      expect(mcpClamped!.requested).toBe(1000000);
      expect(mcpClamped!.limit).toBe(1000);
      expect(String(mcpClamped!.message)).toMatch(/cursor/i);
      fp("list-limit/mcp.clamped", {
        count: mcpRes.records.length,
        warnings: mcpWarnings.map((w) => w.code).sort(),
        clamped: {
          requested: mcpClamped!.requested,
          limit: mcpClamped!.limit,
          mentionsCursor: /cursor/i.test(String(mcpClamped!.message)),
        },
      });
    } finally {
      await client.close();
    }
  });

  test("cursor walk over 2,500 records spans three pages (1000 + 1000 + 500) with zero duplicates, zero misses, and a clean end cursor", async () => {
    const reader = rest("read", name);

    // Clamped cursor bootstrap carries limit_clamped inline and in header.
    const clampedBoot = await reader.get("/notes?limit=1000000&cursor=");
    expect(clampedBoot.status).toBe(200);
    expect(clampedBoot.body.notes.length).toBe(1000);
    expect(typeof clampedBoot.body.next_cursor).toBe("string");
    expect(clampedBoot.body.next_cursor.length).toBeGreaterThan(0);
    expect((clampedBoot.body.warnings ?? []).some((w: any) => w.code === "limit_clamped")).toBe(true);
    expect(parseWarningsHeader(clampedBoot.headers).some((w) => w.code === "limit_clamped")).toBe(true);

    // Full three-page walk over all 2,500 records.
    const seen = new Set<string>();
    const pageSizes: number[] = [];
    let totalSeen = 0;
    let cursor = "";
    let lastCursor = "";

    for (let pageIdx = 0; pageIdx < 3; pageIdx++) {
      const res = await reader.get(`/notes?limit=1000&cursor=${enc(cursor)}`);
      expect(res.status, JSON.stringify(res.body).slice(0, 200)).toBe(200);
      const rows: Array<{ id: string }> = res.body.notes;
      expect(Array.isArray(rows)).toBe(true);
      pageSizes.push(rows.length);
      for (const row of rows) {
        expect(seen.has(row.id), `duplicate id ${row.id} on page ${pageIdx + 1}`).toBe(false);
        seen.add(row.id);
        totalSeen++;
      }
      expect(typeof res.body.next_cursor).toBe("string");
      expect(res.body.next_cursor.length).toBeGreaterThan(0);
      if (lastCursor) expect(res.body.next_cursor).not.toBe(lastCursor);
      lastCursor = res.body.next_cursor;
      cursor = res.body.next_cursor;
    }

    // Fourth call with the end cursor returns empty notes and holds the watermark steady.
    const endRes = await reader.get(`/notes?limit=1000&cursor=${enc(cursor)}`);
    expect(endRes.status).toBe(200);
    expect(endRes.body.notes).toEqual([]);
    expect(endRes.body.next_cursor).toBe(lastCursor);

    expect(pageSizes).toEqual([1000, 1000, 500]);
    expect(totalSeen).toBe(TOTAL);
    expect(seen.size).toBe(TOTAL);

    let missing = 0;
    for (const id of expectedIds) {
      if (!seen.has(id)) missing++;
    }
    expect(missing).toBe(0);

    fp("list-limit/rest.cursor-walk", {
      pageSizes,
      total: seen.size,
      duplicates: totalSeen - seen.size,
      missing,
      endEmpty: endRes.body.notes.length === 0,
      endCursorStable: endRes.body.next_cursor === lastCursor,
    });
  });
});
