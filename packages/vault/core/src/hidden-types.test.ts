/**
 * Types the person hides (`hidden: true`): what a meaning search, the connect-time brief and the vectors do with them.
 * Made-up records only. The embedding provider is a stand-in (an outside service); everything else is the real engine.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { SqliteStore } from "./store.js";
import { generateMcpTools } from "./mcp.js";
import { buildVaultProjection, projectionToMarkdown, BRIEF_BUDGET_CHARS, type VaultProjection } from "./vault-projection.js";
import { getVaultMap } from "./notes.js";
import { countNotesPendingEmbedding, dropHiddenTypeVectors, getNotesPendingEmbedding, getNoteVectorRows } from "./embedding/vectors.js";
import type { EmbeddingProvider, EmbedInput, EmbedResult } from "./embedding/provider.js";
import { encodeVector, normalize } from "./embedding/vector-codec.js";

const MODEL = "mock-model";
const provider: EmbeddingProvider = {
  name: "mock",
  model: MODEL,
  dims: 4,
  embed: async (input: EmbedInput): Promise<EmbedResult> => ({ vectors: input.texts.map(() => new Float32Array([1, 0, 0, 0])), model: MODEL, dims: 4 }),
  available: async () => ({ ok: true }),
};

let db: Database;
let store: SqliteStore;

/** A vector as an embed (or an engine before this change) left it: written straight in, whatever the record's type. */
function insertVector(noteId: string, vector = [1, 0, 0, 0]): void {
  db.prepare(
    "INSERT OR REPLACE INTO note_vectors (note_id, chunk_ix, vector, dims, model, content_hash, embedded_at) VALUES (?, 0, ?, 4, ?, 'hash', ?)",
  ).run(noteId, encodeVector(normalize(new Float32Array(vector))), MODEL, new Date().toISOString());
}
const create = (content: string, path: string, types: string[], tags: string[] = []) => store.createNote(content, { path, types, tags });
const query = async (params: Record<string, unknown>) => {
  const raw = (await generateMcpTools(store).find((t) => t.name === "query-notes")!.execute(params)) as any;
  return { ids: ((Array.isArray(raw) ? raw : raw.notes) as { id: string }[]).map((n) => n.id), warnings: (Array.isArray(raw) ? [] : (raw.warnings ?? [])) as any[] };
};

beforeEach(() => {
  db = new Database(":memory:");
  store = new SqliteStore(db, { embeddingProvider: provider });
});

describe("meaning search over MCP", () => {
  test("leaves hidden types out unless they are asked for, and honours `type` and `exclude_type`", async () => {
    await store.upsertTagRecord("ai-chat", { kind: "type", hidden: true });
    const chat = await create("made-up talk about kilns", "Chats/Kilns", ["ai-chat"]);
    const note = await create("the kiln schedule", "Kiln", ["note"]);
    const task = await create("book the kiln", "Tasks/Kiln", ["task"]);
    for (const n of [chat, note, task]) insertVector(n.id);

    expect((await query({ semantic: true, near_text: "kiln" })).ids.sort()).toEqual([note.id, task.id].sort());
    expect((await query({ semantic: true, near_text: "kiln", type: "task" })).ids).toEqual([task.id]);
    expect((await query({ semantic: true, near_text: "kiln", exclude_type: "task" })).ids).toEqual([note.id]);
  });

  test("asked for a hidden type, it says the records have no vectors; the count is of what the caller can see", async () => {
    await store.upsertTagRecord("ai-chat", { kind: "type", hidden: true });
    await create("one", "Chats/1", ["ai-chat"]);
    await create("two", "Chats/2", ["ai-chat"]);
    const note = await create("three", "N", ["note"]);
    insertVector(note.id);

    const named = await query({ semantic: true, near_text: "x", type: "ai-chat" });
    expect(named.ids).toEqual([]);
    const w = named.warnings.find((x) => x.code === "hidden_type_no_vectors");
    expect(w).toMatchObject({ records: 2, types: ["ai-chat"] });
    expect(w.message).toContain("no vectors");
    expect(w.message).toContain('"ai-chat"');
    // The same when they come in by another door than the type's name: the visible hits, and the word on the rest.
    const all = await query({ semantic: true, near_text: "x", include_hidden: true });
    expect(all.ids).toEqual([note.id]);
    expect(all.warnings.find((x) => x.code === "hidden_type_no_vectors")).toMatchObject({ records: 2 });
    // A plain question leaves them out, as every other search does, and says nothing of them.
    expect((await query({ semantic: true, near_text: "x" })).warnings).toEqual([]);
    // They are not "pending": nothing is on its way.
    expect(named.warnings.some((x) => x.code === "embeddings_pending")).toBe(false);

    const seen = await store.semanticSearch("x", { types: ["ai-chat"], visible: () => false });
    expect(seen.hiddenWithoutVectors).toBe(0);
  });

  test("hybrid search that names a hidden type finds its words, and says meaning didn't take part", async () => {
    await store.upsertTagRecord("ai-chat", { kind: "type", hidden: true });
    const chat = await create("made-up talk about kilns", "Chats/Kilns", ["ai-chat"]);
    const r = await query({ search: "kilns", search_mode: "hybrid", type: "ai-chat" });
    expect(r.ids).toEqual([chat.id]);
    expect(r.warnings.some((x) => x.code === "hidden_type_no_vectors")).toBe(true);
  });
});

describe("vectors of a type the person hides", () => {
  test("hiding the type drops them, showing it again puts its records back in the queue, and other types keep theirs", async () => {
    await store.upsertTagRecord("ai-chat", { kind: "type" });
    const chat = await create("a", "Chats/A", ["ai-chat"]);
    const both = await create("b", "Chats/B", ["ai-chat", "note"]);
    const note = await create("c", "C", ["note"]);
    for (const n of [chat, both, note]) insertVector(n.id);

    await store.upsertTagRecord("ai-chat", { hidden: true });
    expect([chat, both, note].map((n) => getNoteVectorRows(db, n.id).length)).toEqual([0, 0, 1]);
    expect(getNotesPendingEmbedding(db, MODEL)).toEqual([]);
    expect(countNotesPendingEmbedding(db, MODEL)).toEqual({ total: 1, pending: 0 });

    await store.upsertTagRecord("ai-chat", { hidden: false });
    expect(getNotesPendingEmbedding(db, MODEL).map((r) => r.id).sort()).toEqual([chat.id, both.id].sort());
  });

  test("a type hidden before this version: its leftover vectors never rank and never hide what is pending; a sweep drops them", async () => {
    await store.upsertTagRecord("ai-chat", { kind: "type", hidden: true });
    const chat = await create("a", "Chats/A", ["ai-chat"]);
    insertVector(chat.id);
    await create("waiting", "W", ["note"]);
    expect((await query({ semantic: true, near_text: "x", type: "ai-chat" })).ids).toEqual([]);
    expect(countNotesPendingEmbedding(db, MODEL)).toEqual({ total: 1, pending: 1 });
    expect(dropHiddenTypeVectors(db)).toBe(1);
    expect(getNoteVectorRows(db, chat.id)).toEqual([]);
  });

  test("Parachute's own types, and the guide and template it hid itself, are embedded as before", async () => {
    await store.upsertTagRecord("guide", { kind: "type", hidden: true });
    const guide = await create("how we file things", "Guide", ["guide"]);
    const skill = await store.createNote("made-up skill", { path: "Skills/S", types: ["parachute/skill"], metadata: { name: "s", description: "d" }, skillAuthority: "caller-may" });
    expect(getNotesPendingEmbedding(db, MODEL).map((r) => r.id).sort()).toEqual([guide.id, skill.id].sort());
    insertVector(guide.id);
    expect(dropHiddenTypeVectors(db)).toBe(0);
  });
});

describe("the brief and hidden types", () => {
  const brief = (projection: VaultProjection) => projectionToMarkdown({ vaultName: "home", projection, writes: true });
  const line = (md: string, start: string) => md.split("\n").find((l) => l.startsWith(start));

  test("a hidden type, its folder and its tags are never the example; one line says it is there", async () => {
    await store.upsertTagRecord("ai-chat", { kind: "type", hidden: true });
    for (let i = 0; i < 8; i++) await create(`talk ${i}`, `AI Chats/${i}`, ["ai-chat"], ["imported"]);
    for (let i = 0; i < 3; i++) await create(`note ${i}`, `Notes/${i}`, ["note"]);
    const md = brief(buildVaultProjection(db, { brief: true }));
    expect(line(md, "- Kept here:")).toStartWith("- Kept here: types note (3); folders Notes/ (3). Before you add");
    expect(line(md, "- Hidden:")).toBe("- Hidden: ai-chat (8), ask by type.");
    // Nor is it named as a field's owner; a field another type has too is still that type's.
    await store.upsertTagRecord("ai-chat", { fields: { sent: { type: "string", indexed: true }, topic: { type: "string", indexed: true } } });
    await store.upsertTagRecord("note", { fields: { topic: { type: "string", indexed: true } } });
    const fields = buildVaultProjection(db, { brief: true });
    expect(fields.indexed_fields).toEqual([{ name: "topic", type: "string", tags: ["note"] }]);
    expect(brief(fields).split("- Hidden:")[0]).not.toContain("ai-chat");
    expect(buildVaultProjection(db).indexed_fields.map((f) => f.name)).toEqual(["sent", "topic"]);
    // The map itself (vault-info) still counts everything.
    expect(getVaultMap(db).path_buckets[0]).toEqual({ name: "AI Chats", count: 8 });
  });

  test("a vault with nothing hidden says nothing of it; one with only hidden records has the line and no example", async () => {
    await store.upsertTagRecord("ai-chat", { kind: "type", hidden: true });
    await create("n", "Notes/1", ["note"]);
    expect(brief(buildVaultProjection(db, { brief: true }))).not.toContain("Hidden:");
    await create("t", "AI Chats/1", ["ai-chat"]);
    db.prepare("DELETE FROM notes WHERE path = 'Notes/1'").run();
    const md = brief(buildVaultProjection(db, { brief: true }));
    expect(line(md, "- Kept here:")).toBeUndefined();
    expect(line(md, "- Hidden:")).toBe("- Hidden: ai-chat (1), ask by type.");
  });

  test("it says there are no indexed fields only when there are none, hidden types' own included", async () => {
    const none = "- No indexed metadata fields.";
    await store.upsertTagRecord("ai-chat", { kind: "type", hidden: true });
    await create("t", "AI Chats/1", ["ai-chat"]);
    expect(brief(buildVaultProjection(db, { brief: true }))).toContain(none);
    await store.upsertTagRecord("diary", { kind: "type", hidden: true, fields: { felt: { type: "string", indexed: true } } });
    const scoped = (tag: string) => brief(buildVaultProjection(db, { brief: true, countScope: { tagFilter: [tag] } }));
    expect(brief(buildVaultProjection(db, { brief: true }))).not.toContain(none);
    expect(scoped("diary")).not.toContain(none);
    expect(scoped("ai-chat")).toContain(none);
  });

  test("a scoped connection's count is of the records it can see, and a hidden type outside its tags isn't named", async () => {
    await store.upsertTagRecord("ai-chat", { kind: "type", hidden: true });
    await store.upsertTagRecord("diary", { kind: "type", hidden: true });
    await create("a", "AI Chats/1", ["ai-chat"]);
    await create("b", "AI Chats/2", ["ai-chat"], ["private"]);
    await create("c", "Work/1", ["diary"], ["work"]);
    await create("d", "Work/2", [], ["work"]);
    const scoped = (tagFilter: string[], excludeTags: string[] = []) => brief(buildVaultProjection(db, { brief: true, countScope: { tagFilter, excludeTags } }));
    expect(line(scoped(["ai-chat"], ["private"]), "- Hidden:")).toBe("- Hidden: ai-chat (1), ask by type.");
    const work = scoped(["work"]);
    expect(work).not.toContain("Hidden:");
    expect(work).not.toContain("diary");
    expect(line(work, "- Kept here:")).toStartWith("- Kept here: tags work (1).");
    expect(scoped([])).not.toContain("Hidden:");
  });

  test("short of room, the hidden line is the first to go: every other line stays as it was without it", () => {
    const names = Array.from({ length: 12 }, (_, i) => `kind-${i}`);
    const projection = {
      tags: names.map((name) => ({ name, description: "x", parents: [], effective_parents: [], fields: null, effective_fields: {}, relationships: null })),
      indexed_fields: [],
      query_hints: [],
      map: { total_notes: 9, tags: names.map((name) => ({ name, count: 9, kind: "type" as const })), path_buckets: [], unfiled_notes: 0 },
    } as VaultProjection;
    const hidden = { tags: [{ name: "ai-chat", count: 8, kind: "type" as const }] };
    // Grow the vault's address until the brief without the line is just within its budget.
    const at = (pad: number, h?: typeof hidden) =>
      projectionToMarkdown({ vaultName: "home", projection: h ? { ...projection, brief: { hidden: h.tags, map: projection.map } } : projection, writes: true, coordinates: { hubOrigin: `https://${"v".repeat(pad)}.example`, hubOriginKnown: true } });
    let pad = 1;
    const plain = (p: number) => at(p).includes("12 types with fields: kind-0"); // the first rendering, nothing cut
    must(plain(1));
    while (plain(pad + 1)) pad++;
    const without = at(pad);
    expect(without.length).toBeLessThanOrEqual(BRIEF_BUDGET_CHARS);
    expect(at(pad, hidden)).toBe(without);
    // With room again it is there, and it is all that differs.
    const roomy = at(pad - 20, hidden);
    expect(roomy.replace("- Hidden: ai-chat (8), ask by type.\n", "")).toBe(at(pad - 20));
    expect(roomy).toContain("- Hidden: ai-chat (8), ask by type.");
  });
});

function must(ok: boolean): void {
  if (!ok) throw new Error("setup: the made-up vault doesn't fit its first rendering");
}
