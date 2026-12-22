/**
 * A search row says which records replace it (`superseded_by`), on both doors, and the order stays as ranked: "what is
 * true now" and "how was it before" both need the older record findable (RSI Phase 2: moving it down lost every
 * "before" question).
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { BunStore } from "./vault-store.ts";
import { handleNotes } from "./routes.ts";
import { generateMcpTools } from "../core/src/mcp.ts";
import type { Note } from "../core/src/types.ts";
import type { EmbeddingProvider } from "../core/src/embedding/provider.ts";
import { encodeVector } from "../core/src/embedding/vector-codec.ts";

type Row = { id: string; path?: string; superseded_by?: { id: string; path?: string }[] };

const provider: EmbeddingProvider = {
  name: "fake",
  model: "fake",
  dims: 2,
  available: async () => ({ ok: true }),
  embed: async ({ texts }) => ({ vectors: texts.map(() => new Float32Array([1, 0])), model: "fake", dims: 2 }),
};

let store: BunStore;
let old: Note;
let current: Note;
let secret: Note;

const rows = (r: unknown) => (Array.isArray(r) ? r : (r as { notes: Row[] }).notes) as Row[];

async function rest(qs: string, scope?: string[]): Promise<Row[]> {
  const req = new Request(`http://localhost/api/notes?${qs}`);
  const res = await (scope ? handleNotes(req, store, "", undefined, { allowed: new Set(scope), raw: scope }) : handleNotes(req, store, ""));
  expect(res.status).toBe(200);
  return rows(await res.json());
}

async function mcp(params: Record<string, unknown>, visible?: (id: string) => boolean): Promise<Row[]> {
  const tools = generateMcpTools(store, visible ? { ambiguityVisible: visible } : {});
  return rows(await tools.find((t) => t.name === "query-notes")!.execute(params));
}

beforeEach(async () => {
  store = new BunStore(new Database(":memory:"), { embeddingProvider: provider });
  old = await store.createNote("kiln kiln kiln from Brannock", { path: "Decisions/Kiln", tags: ["work"] });
  current = await store.createNote("The kiln comes from Fenwick Heat instead, after two missed delivery dates.", { path: "Decisions/Kiln again", tags: ["work"] });
  secret = await store.createNote("private: neither", { path: "Private/Third", tags: ["private"] });
  await store.createLink(current.id, old.id, "supersedes");
  await store.createLink(secret.id, old.id, "supersedes");
  await store.createLink(old.id, old.id, "supersedes"); // a record can't replace itself
  await store.createLink(old.id, current.id, "relates");
  const put = store.db.prepare("INSERT INTO note_vectors (note_id, chunk_ix, vector, dims, model, content_hash, embedded_at) VALUES (?, 0, ?, 2, 'fake', 'h', '2026-12-22T00:00:00.000Z')");
  put.run(old.id, encodeVector(new Float32Array([1, 0])));
  put.run(current.id, encodeVector(new Float32Array([0.6, 0.8])));
});

describe("superseded_by on search rows", () => {
  const both = () => [{ id: secret.id, path: "Private/Third" }, { id: current.id, path: "Decisions/Kiln again" }].sort((a, b) => (a.id < b.id ? 1 : -1));
  const byId = (r: Row) => [...(r.superseded_by ?? [])].sort((a, b) => (a.id < b.id ? 1 : -1));

  for (const [name, qs, params] of [
    ["literal", "search=kiln", { search: "kiln" }],
    ["hybrid", "search=kiln&search_mode=hybrid", { search: "kiln", search_mode: "hybrid" }],
    ["meaning", "semantic=true&near_text=kiln", { semantic: true, near_text: "kiln" }],
    ["with content", "search=kiln&include_content=true", { search: "kiln", include_content: true }],
  ] as const) {
    test(`${name}: the replaced record is marked, still first, and its replacement is not marked (REST and MCP)`, async () => {
      for (const got of [await rest(qs), await mcp({ ...params })]) {
        expect(got.map((r) => r.id)).toEqual([old.id, current.id]);
        expect(byId(got[0]!)).toEqual(both());
        expect(got[1]!).not.toHaveProperty("superseded_by");
      }
    });
  }

  test("a tag-scoped caller is told only of replacements it can see", async () => {
    const seen = [{ id: current.id, path: "Decisions/Kiln again" }];
    expect((await rest("search=kiln", ["work"]))[0]!.superseded_by).toEqual(seen);
    expect((await mcp({ search: "kiln" }, (id) => id !== secret.id))[0]!.superseded_by).toEqual(seen);
    await store.deleteNote(current.id);
    expect((await rest("search=kiln", ["work"]))[0]!).not.toHaveProperty("superseded_by");
  });

  test("a record replaced many times names the 5 newest, newest first", async () => {
    for (let i = 0; i < 7; i++) {
      const n = await store.createNote(`version ${i}`, { path: `V/${i}`, created_at: `2027-01-0${i + 1}T00:00:00.000Z` });
      await store.createLink(n.id, old.id, "supersedes");
    }
    expect((await rest("search=kiln"))[0]!.superseded_by!.map((r) => r.path)).toEqual(["V/6", "V/5", "V/4", "V/3", "V/2"]);
  });

  test("a plain list (no search) is unchanged", async () => {
    for (const got of [await rest("tag=work"), await mcp({ tag: "work" })]) expect(JSON.stringify(got)).not.toContain("superseded_by");
  });
});
