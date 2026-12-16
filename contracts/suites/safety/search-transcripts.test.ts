// Attachment transcripts are searchable (T-701 C8), and a tag-scoped pass finds no record it can't see by a word in
// one of that record's recordings. The transcript text sits in the same index as the body (a fourth column), so the
// scoped search (a throwaway index over the visible notes only) has to carry it too. The words reach the attachment
// the way an outside transcriber's do: PUT .../attachments/{id}/transcript. A rewrite replaces the words, and
// removing the attachment removes them.
import { beforeAll, describe, expect, test } from "bun:test";
import { mcp, must, operator, pass, rest, runId, safeFetch, services } from "../lib.ts";

const s = services();
const R = runId("st").replace(/-/g, "");
const MINE = `${R}mine`;
const OTHER = `${R}other`;
const WORD = `zq${R}spoken`;
const LATER = `zq${R}rewritten`;
let api: ReturnType<typeof rest>;
const ids: Record<string, { note: string; att: string }> = {};

async function memo(path: string, tags: string[], words: string) {
  const op = operator();
  const n = await op.post("/notes", { content: "", path, tags });
  if (n.status !== 201) throw new Error(`setup: ${path} gave ${n.status}`);
  const form = new FormData();
  form.set("file", new File([new Uint8Array([0x4f, 0x67, 0x67, 0x53, 0, 2, 0, 0])], "memo.ogg", { type: "audio/ogg" }));
  const up = await safeFetch(`${s.vaultViaHub}/api/storage/upload`, { method: "POST", headers: { authorization: `Bearer ${s.operatorToken}` }, body: form });
  if (up.status !== 201) throw new Error(`setup: upload gave ${up.status}`);
  const { path: filePath } = (await up.json()) as { path: string };
  const a = await op.post(`/notes/${n.body.id}/attachments`, { path: filePath, mimeType: "audio/ogg" });
  if (a.status !== 201) throw new Error(`setup: attach gave ${a.status}`);
  const t = await op.put(`/notes/${n.body.id}/attachments/${a.body.id}/transcript`, { text: `we talked about ${words}` });
  if (t.status !== 200) throw new Error(`setup: transcript write gave ${t.status}`);
  ids[path] = { note: n.body.id, att: a.body.id };
}

/**
 * The ids a search finds through the transcripts column alone. The write-back also puts its words into the memo's
 * body (filling an empty body, or adding to one that held no earlier transcript; transcript-segments.ts), so a plain
 * search would find the memo without the index's transcripts column. Pinning the column is what makes these tests
 * about transcripts; the plain-search case below clears the body first.
 */
async function inTranscripts(client: ReturnType<typeof rest>, word: string): Promise<string[]> {
  const r = await client.get(`/notes?search=${encodeURIComponent(`transcripts:${word}`)}&search_mode=advanced&limit=50`);
  expect(r.status).toBe(200);
  return (r.body as any[]).map((n) => n.id);
}

beforeAll(async () => {
  api = rest(s.vaultViaHub, await pass({ level: "read", tags: [MINE] }));
  await memo(`${R}/visible`, [MINE], WORD);
  await memo(`${R}/hidden`, [OTHER], WORD);
});

describe("a record is found by the words of its recording", () => {
  test("unscoped: both memos, through the transcripts column", async () => {
    const got = await inTranscripts(operator(), WORD);
    must(got.includes(ids[`${R}/visible`]!.note) && got.includes(ids[`${R}/hidden`]!.note), `memos not found by their transcript: ${JSON.stringify(got)}`);
  });

  test("a plain search (literal, REST and MCP) finds a memo whose body no longer holds the words", async () => {
    const op = operator();
    const path = `${R}/plain`;
    const PLAIN = `zq${R}plainword`;
    await memo(path, [MINE], PLAIN);
    const { note } = ids[path]!;
    const cur = await op.get(`/notes/${note}`);
    const p = await op.patch(`/notes/${note}`, { content: "typed over", if_updated_at: cur.body.updatedAt });
    expect(p.status).toBe(200);
    const r = await op.get(`/notes?search=${PLAIN}&limit=50`);
    expect(r.status).toBe(200);
    must((r.body as any[]).some((n) => n.id === note), `a plain search missed the memo: ${JSON.stringify(r.body)}`);
    const c = await mcp(`${s.vaultViaHub}/mcp`, s.operatorToken);
    try {
      const q = await c.call("query-notes", { search: PLAIN, limit: 50 });
      const got = ((Array.isArray(q) ? q : (q.notes ?? q.results ?? [])) as any[]).map((n) => n.id);
      must(got.includes(note), `MCP search missed the memo: ${JSON.stringify(got)}`);
    } finally {
      await c.close();
    }
  });

  test("a rewritten transcript replaces the words; a removed attachment takes them away", async () => {
    const op = operator();
    const { note, att } = ids[`${R}/hidden`]!;
    expect((await op.put(`/notes/${note}/attachments/${att}/transcript`, { text: `now about ${LATER}` })).status).toBe(200);
    must(!(await inTranscripts(op, WORD)).includes(note), "the old words are still found after a rewrite");
    must((await inTranscripts(op, LATER)).includes(note), "the new words aren't found after a rewrite");
    expect((await op.del(`/notes/${note}/attachments/${att}`)).status).toBe(204);
    must(!(await inTranscripts(op, LATER)).includes(note), "the words are still found after the attachment went");
  });
});

describe("a tag-scoped search finds records by a transcript word, and only the ones it may see", () => {
  beforeAll(async () => {
    // The hidden memo lost its recording above; give it one again, with the shared word.
    await memo(`${R}/hidden2`, [OTHER], WORD);
  });

  test("REST", async () => {
    const got = await inTranscripts(api, WORD);
    must(got.includes(ids[`${R}/visible`]!.note), `the visible memo wasn't found: ${JSON.stringify(got)}`);
    must(!got.includes(ids[`${R}/hidden2`]!.note), `a memo outside the pass's tags was found: ${JSON.stringify(got)}`);
  });

  test("MCP", async () => {
    const c = await mcp(`${s.vaultViaHub}/mcp`, await pass({ level: "read", tags: [MINE] }));
    try {
      const q = await c.call("query-notes", { search: `transcripts:${WORD}`, search_mode: "advanced", limit: 50 });
      const got = ((Array.isArray(q) ? q : (q.notes ?? q.results ?? [])) as any[]).map((n) => n.id);
      must(got.includes(ids[`${R}/visible`]!.note), `the visible memo wasn't found: ${JSON.stringify(got)}`);
      must(!got.includes(ids[`${R}/hidden2`]!.note), `a memo outside the pass's tags was found: ${JSON.stringify(got)}`);
    } finally {
      await c.close();
    }
  });
});
