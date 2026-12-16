/**
 * T-700 Pass 2 K-5: bounded internal paged walks (`walkNotesPaged`) and
 * unclamped `store.queryNotes` verification.
 *
 * Verifies that:
 * - `walkNotesPaged` walks >1,000 notes across multiple cursor pages with zero
 *   duplicates and zero misses, including exact multiples of page size and
 *   with a visibility filter.
 * - `walkNotesPaged` strips `orderBy`, `sort`, and `offset` so callers passing
 *   arbitrary `QueryOpts` never trip cursor mutual-exclusion errors.
 * - Scoped REST aggregate (`core/src/rest/notes.ts`), scoped MCP aggregate
 *   (`core/src/mcp.ts`), `migrateTagField`, and `exportVaultToDir` (`_unpathed/`)
 *   all page via `queryNotesPaged` with every page `<= MAX_LIST_LIMIT` and
 *   never issue a single million-row `queryNotes` read.
 * - `store.queryNotes` itself stays unclamped so internal callers that pass an
 *   explicit limit > 1,000 still receive all requested rows.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStore } from "./store.js";
import { walkNotesPaged } from "./notes.js";
import { MAX_LIST_LIMIT } from "./query-warnings.js";
import { generateMcpTools } from "./mcp.js";
import { migrateTagField } from "./migrate-tag-field.js";
import { exportVaultToDir } from "./portable-md.js";
import { handleNotes, NO_WRITE_CTX, type DoorHost, type RestContext } from "./rest/index.js";

const TOTAL = 1050;
let db: Database;
let store: SqliteStore;

function spyQueryLimits(target: SqliteStore) {
  const queryNotesLimits: Array<number | undefined> = [];
  const pagedLimits: Array<number | undefined> = [];
  const origQueryNotes = target.queryNotes.bind(target);
  const origQueryNotesPaged = target.queryNotesPaged.bind(target);
  target.queryNotes = async (opts) => {
    queryNotesLimits.push(opts.limit);
    return origQueryNotes(opts);
  };
  target.queryNotesPaged = async (opts, visible) => {
    pagedLimits.push(opts.limit);
    return origQueryNotesPaged(opts, visible);
  };
  return {
    queryNotesLimits,
    pagedLimits,
    restore() {
      target.queryNotes = origQueryNotes;
      target.queryNotesPaged = origQueryNotesPaged;
    },
  };
}

const MEMORY_HOST: DoorHost = {
  vaultName: "k5-walk-test",
  privateTags: () => ({ state: "none" }),
  publishedTag: () => "publish",
};

beforeAll(async () => {
  db = new Database(":memory:");
  store = new SqliteStore(db);
  await store.upsertTagRecord("task", { fields: { status: { type: "string", indexed: true } } });
  // Create 1,050 notes in batches of 500: 700 tagged "work" + "task", 350 tagged "private" + "task"
  for (let start = 0; start < TOTAL; start += 500) {
    const count = Math.min(500, TOTAL - start);
    await store.createNotes(
      Array.from({ length: count }, (_, j) => {
        const i = start + j;
        const scopeTag = i < 700 ? "work" : "private";
        return {
          content: `made up body ${i}`,
          path: i < 5 ? `_unpathed/item-${i}` : `items/${i}`,
          tags: ["task", scopeTag],
          metadata: { status: i % 2 === 0 ? "done" : "open" },
        };
      }),
    );
  }
});

afterAll(() => db.close());

describe("walkNotesPaged and internal paged walks (T-700 K-5)", () => {
  it("store.queryNotes itself stays unclamped", async () => {
    const rows = await store.queryNotes({ limit: TOTAL });
    expect(rows.length).toBe(TOTAL);
  });

  it("walks every note across multiple cursor pages with zero duplicates and zero misses", async () => {
    const pageSizes: number[] = [];
    const seen = new Set<string>();
    let totalCount = 0;
    for await (const page of walkNotesPaged(store, {}, undefined, 400)) {
      pageSizes.push(page.length);
      for (const n of page) {
        expect(seen.has(n.id)).toBe(false);
        seen.add(n.id);
        totalCount++;
      }
    }
    expect(pageSizes).toEqual([400, 400, 250]);
    expect(totalCount).toBe(TOTAL);
    expect(seen.size).toBe(TOTAL);
  });

  it("terminates cleanly on an exact multiple of pageSize", async () => {
    const pageSizes: number[] = [];
    const seen = new Set<string>();
    for await (const page of walkNotesPaged(store, { tags: ["work"] }, undefined, 350)) {
      pageSizes.push(page.length);
      for (const n of page) seen.add(n.id);
    }
    expect(pageSizes).toEqual([350, 350]);
    expect(seen.size).toBe(700);
  });

  it("yields a note rewritten mid-walk only once", async () => {
    const seen: string[] = [];
    let rewrote = false;
    for await (const page of walkNotesPaged(store, { tags: ["work"] }, undefined, 300)) {
      for (const n of page) seen.push(n.id);
      if (!rewrote) {
        // Bump the first note past the watermark: the next pages meet it again.
        await store.updateNote(page[0]!.id, { content: "made up body, rewritten" });
        rewrote = true;
      }
    }
    expect(seen.length).toBe(700);
    expect(new Set(seen).size).toBe(700);
  });

  it("walks with a visibility predicate and strips orderBy/sort/offset without error", async () => {
    const seen = new Set<string>();
    for await (const page of walkNotesPaged(
      store,
      { orderBy: "status", sort: "desc", offset: 10 },
      (n) => n.tags.includes("work"),
      300,
    )) {
      expect(page.length).toBeLessThanOrEqual(300);
      for (const n of page) {
        expect(n.tags).toContain("work");
        seen.add(n.id);
      }
    }
    expect(seen.size).toBe(700);
  });

  it("REST scoped aggregate pages through queryNotesPaged with limit <= 1000 and counts all visible rows", async () => {
    const spy = spyQueryLimits(store);
    try {
      const ctx: RestContext = {
        store,
        host: MEMORY_HOST,
        tagScope: { allowed: new Set(["work"]), raw: ["work"] },
        writeCtx: NO_WRITE_CTX,
      };
      const res = await handleNotes(
        new Request("http://localhost/api/notes?aggregate[group_by]=status&aggregate[op]=count&sort=desc", { method: "GET" }),
        "",
        ctx,
      );
      expect(res.status).toBe(200);
      const rows = (await res.json()) as { group: string; value: number }[];
      const byGroup = Object.fromEntries(rows.map((r) => [r.group, r.value]));
      expect(byGroup).toEqual({ done: 350, open: 350 });
      expect(spy.pagedLimits.length).toBeGreaterThanOrEqual(1);
      for (const lim of spy.pagedLimits) expect(lim).toBeLessThanOrEqual(MAX_LIST_LIMIT);
      for (const lim of spy.queryNotesLimits) expect(lim ?? 0).toBeLessThanOrEqual(MAX_LIST_LIMIT);
    } finally {
      spy.restore();
    }
  });

  it("MCP scoped aggregate pages through queryNotesPaged with limit <= 1000 and counts all visible rows", async () => {
    const spy = spyQueryLimits(store);
    try {
      const tools = generateMcpTools(store, {
        aggregateVisibility: (n) => n.tags.includes("work"),
      });
      const query = tools.find((t) => t.name === "query-notes")!;
      const rows = (await query.execute({
        aggregate: { group_by: "status", op: "count" },
      })) as { group: string; value: number }[];
      const byGroup = Object.fromEntries(rows.map((r) => [r.group, r.value]));
      expect(byGroup).toEqual({ done: 350, open: 350 });
      expect(spy.pagedLimits.length).toBeGreaterThanOrEqual(1);
      for (const lim of spy.pagedLimits) expect(lim).toBeLessThanOrEqual(MAX_LIST_LIMIT);
      for (const lim of spy.queryNotesLimits) expect(lim ?? 0).toBeLessThanOrEqual(MAX_LIST_LIMIT);
    } finally {
      spy.restore();
    }
  });

  it("migrateTagField scans >1000 notes via queryNotesPaged without any million-row queryNotes call", async () => {
    const spy = spyQueryLimits(store);
    try {
      const plan = await migrateTagField(store, {
        tag: "task",
        field: "status",
        transform: { kind: "remap", map: { open: "active" } },
        apply: false,
      });
      expect(plan.scanned).toBe(TOTAL);
      expect(plan.changed).toBe(525);
      expect(plan.unchanged).toBe(525);
      expect(spy.pagedLimits.length).toBeGreaterThanOrEqual(2);
      for (const lim of spy.pagedLimits) expect(lim).toBeLessThanOrEqual(MAX_LIST_LIMIT);
      for (const lim of spy.queryNotesLimits) expect(lim ?? 0).toBeLessThanOrEqual(MAX_LIST_LIMIT);
    } finally {
      spy.restore();
    }
  });

  it("exportVaultToDir scans _unpathed/ via queryNotesPaged without any million-row queryNotes call", async () => {
    const outDir = mkdtempSync(join(tmpdir(), "k5-export-"));
    const spy = spyQueryLimits(store);
    try {
      const stats = await exportVaultToDir(store, { outDir, vaultName: "k5" });
      expect(stats.notes).toBe(TOTAL);
      expect(spy.pagedLimits.length).toBeGreaterThanOrEqual(1);
      for (const lim of spy.pagedLimits) expect(lim).toBeLessThanOrEqual(MAX_LIST_LIMIT);
      for (const lim of spy.queryNotesLimits) expect(lim ?? 0).toBeLessThanOrEqual(MAX_LIST_LIMIT);
    } finally {
      spy.restore();
      rmSync(outDir, { recursive: true, force: true });
    }
  });
});
