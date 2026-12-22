/**
 * A hit found by meaning says how close it is (`similarity`, cosine), the same number from meaning search and from
 * hybrid, on both doors. Hybrid's own `score` is made from ranks, so it can't tell a weak best hit from a strong one.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { BunStore } from "./vault-store.ts";
import { handleNotes } from "./routes.ts";
import { generateMcpTools } from "../core/src/mcp.ts";
import type { EmbeddingProvider } from "../core/src/embedding/provider.ts";
import { encodeVector } from "../core/src/embedding/vector-codec.ts";

type Row = { path?: string; score?: number; similarity?: number; matched_by?: string[] };

const provider: EmbeddingProvider = {
  name: "fake",
  model: "fake",
  dims: 2,
  available: async () => ({ ok: true }),
  embed: async ({ texts }) => ({ vectors: texts.map(() => new Float32Array([1, 0])), model: "fake", dims: 2 }),
};

let store: BunStore;
const rows = (r: unknown) => (Array.isArray(r) ? r : (r as { notes: Row[] }).notes) as Row[];

/** The same question on both doors. */
async function ask(params: Record<string, string | boolean>): Promise<Row[][]> {
  const res = await handleNotes(new Request(`http://localhost/api/notes?${new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)]))}`), store, "");
  expect(res.status).toBe(200);
  const tool = generateMcpTools(store).find((t) => t.name === "query-notes")!;
  return [rows(await res.json()), rows(await tool.execute(params))];
}

beforeEach(async () => {
  store = new BunStore(new Database(":memory:"), { embeddingProvider: provider });
  const put = store.db.prepare("INSERT INTO note_vectors (note_id, chunk_ix, vector, dims, model, content_hash, embedded_at) VALUES (?, ?, ?, 2, 'fake', 'h', '2026-12-22T00:00:00.000Z')");
  const near = await store.createNote("garden plan", { path: "near" });
  put.run(near.id, 0, encodeVector(new Float32Array([0, 1])));
  put.run(near.id, 1, encodeVector(new Float32Array([0.8, 0.6]))); // the best section counts
  const far = await store.createNote("something else", { path: "far" });
  put.run(far.id, 0, encodeVector(new Float32Array([0.28, 0.96])));
  await store.createNote("a garden with no vector yet", { path: "words-only" });
});

describe("similarity on hits found by meaning", () => {
  test("meaning search and hybrid give each hit its cosine; hybrid's score stays rank-based", async () => {
    for (const params of [{ semantic: true, near_text: "garden" }, { search: "garden", search_mode: "hybrid" }, { search: "garden", search_mode: "hybrid", include_content: true }]) {
      for (const got of await ask(params)) {
        const at = (path: string) => got.find((r) => r.path === path);
        expect(at("near")!.similarity).toBeCloseTo(0.8, 5);
        expect(at("far")!.similarity).toBeCloseTo(0.28, 5);
        if ("search" in params) expect(at("near")!.score).toBeLessThan(0.05);
      }
    }
  });

  test("a hit found only by its words has none, and neither does a literal search", async () => {
    for (const got of await ask({ search: "garden", search_mode: "hybrid" })) {
      const hit = got.find((r) => r.path === "words-only")!;
      expect(hit.matched_by).toEqual(["keyword"]);
      expect(hit).not.toHaveProperty("similarity");
    }
    for (const got of await ask({ search: "garden", search_mode: "literal" })) {
      expect(got.length).toBe(2);
      for (const r of got) expect(r).not.toHaveProperty("similarity");
    }
  });
});
