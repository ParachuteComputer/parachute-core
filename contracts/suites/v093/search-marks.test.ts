// What a search row says about its record, beyond the rank (RSI Phase 2, RAG-ABLATION "Ship in core next"):
//   - `superseded_by`: the records that link to it with `supersedes`. A mark: the order of the page is the same with and
//     without the link, because "how was it before" needs the older record as much as "what is true now" the newer.
//   - `similarity` (needs embeddings): how close a hit found by meaning is, the same number from meaning search and
//     hybrid, whose own score is made from ranks.
//   - the record's name is embedded with its body (needs embeddings): a code that is only in the name is found by
//     meaning.
// Runs like hybrid.test.ts: with `--embeddings` (the bundled model, nothing faked) and without; the first part in both.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { door, mcp, rest, runId, safeFetch, token, vaultUrl } from "../door/_door.ts";
import { must } from "../lib.ts";

const EMBEDDED = process.env.DOOR_EMBEDDINGS === "on";
const writer = rest("write");
const r = runId("sm");
const T = `${r}t`;
const HIDDEN = `${r}hidden`;
const WORD = `kiln${runId("k").replace(/[^a-z0-9]/gi, "")}`;

type Row = { id: string; path?: string; superseded_by?: { id: string; path?: string }[]; similarity?: number; matched_by?: string[] };
const rows = (raw: any) => (Array.isArray(raw) ? raw : (raw.notes ?? raw.records ?? [])) as Row[];

let reader: Awaited<ReturnType<typeof mcp>>;
beforeAll(async () => {
  reader = await mcp("read");
});
afterAll(async () => {
  await reader?.close();
});

async function create(path: string, content: string, tags: string[]): Promise<string> {
  const made = await writer.post("/notes", { content, path: `${r}/${path}`, tags });
  must(made.status === 201, `setup: creating ${path} gave ${made.status} ${JSON.stringify(made.body).slice(0, 300)}`);
  return made.body.id as string;
}

/** The same search on both doors, over REST and MCP, as the named reader. */
async function both(params: Record<string, string | boolean>, bearer?: string, m = reader): Promise<[string, Row[]][]> {
  const qs = new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)]));
  const res = await safeFetch(`${vaultUrl()}/api/records?${qs}`, { headers: { authorization: `Bearer ${bearer ?? (await token("read"))}` } });
  must(res.status === 200, `GET /api/records?${qs} answered ${res.status}`);
  return [["REST", rows(await res.json())], ["MCP", rows(await m.call("query-records", params))]];
}

describe("superseded_by", () => {
  test("a replaced record names its replacement, on both doors, and the page keeps its order; a scoped pass is told only of what it can see", async () => {
    const old = await create("Kiln", `${WORD} ${WORD} ${WORD} from Brannock`, [T]);
    const current = await create("Kiln again", `The ${WORD} comes from Fenwick Heat instead, after two missed dates.`, [T]);
    const hidden = await create("Third", "Made up: neither of them.", [HIDDEN]);
    const search = { search: WORD, search_mode: "literal", tag: T };
    const before = await both(search);
    for (const [on, got] of before) {
      expect({ on, ids: got.map((n) => n.id).sort() }).toEqual({ on, ids: [old, current].sort() });
      expect(JSON.stringify(got)).not.toContain("superseded_by");
    }
    for (const id of [current, hidden]) {
      const linked = await writer.patch(`/notes/${id}`, { links: { add: [{ target: old, relationship: "supersedes" }] }, force: true });
      must(linked.status === 200, `linking gave ${linked.status} ${JSON.stringify(linked.body).slice(0, 300)}`);
    }
    const after = await both(search);
    for (const [i, [on, got]] of after.entries()) {
      expect({ on, ids: got.map((n) => n.id) }).toEqual({ on, ids: before[i]![1].map((n) => n.id) });
      const named = got.find((n) => n.id === old)!.superseded_by ?? [];
      expect({ on, by: named.map((n) => `${n.id} ${n.path}`).sort() }).toEqual({ on, by: [`${current} ${r}/Kiln again`, `${hidden} ${r}/Third`].sort() });
      expect(got.find((n) => n.id === current)!).not.toHaveProperty("superseded_by");
    }

    const d = door();
    const minted = await safeFetch(`${d.issuer}/api/auth/mint-token`, {
      method: "POST",
      headers: { authorization: `Bearer ${await token("admin")}`, "content-type": "application/json" },
      body: JSON.stringify({ scope: `vault:${d.vault}:read`, label: "search-marks", permissions: { scoped_tags: [T] } }),
    });
    const pass = ((await minted.json().catch(() => ({}))) as { token?: string }).token;
    must(minted.status === 200 && !!pass, `setup: minting a tag-scoped pass gave ${minted.status}`);
    const scopedMcp = await mcp("read", { bearer: pass! });
    try {
      for (const [on, got] of await both(search, pass, scopedMcp)) {
        expect({ on, by: got.find((n) => n.id === old)?.superseded_by }).toEqual({ on, by: [{ id: current, path: `${r}/Kiln again` }] });
        for (const leak of [hidden, `${r}/Third`]) expect(JSON.stringify(got)).not.toContain(leak);
      }
    } finally {
      await scopedMcp.close();
    }
  }, 60_000);
});

describe.skipIf(!EMBEDDED)("similarity, and names found by meaning (real embeddings)", () => {
  const M = `${r}m`;
  let invoice: string;

  beforeAll(async () => {
    // Four bodies that could be any of them: only the name tells which is 0417.
    for (const n of ["0398", "0455", "0502"]) await create(`Billing/INV-2025-${n}`, "Made up: two boxes of stoneware clay, paid by card.", [M]);
    invoice = await create("Billing/INV-2025-0417", "Made up: two boxes of stoneware clay, paid by card.", [M]);
    await create("Garden", "Made up: compost needs turning every two weeks.", [M]);
    const end = Date.now() + 100_000;
    for (;;) {
      const raw: any = await reader.call("query-records", { near_text: "anything", semantic: true, tag: M, limit: 50 }).catch(() => ({}));
      if (rows(raw).length === 5 && !(raw.warnings ?? []).some((w: any) => w.code === "embeddings_pending")) break;
      must(Date.now() < end, "setup: the records were not embedded within 100 s");
      await Bun.sleep(1000);
    }
  }, 120_000);

  test("an invoice number that is only in the record's name is found by meaning alone", async () => {
    for (const [on, got] of await both({ semantic: true, near_text: "INV-2025-0417", tag: M })) expect({ on, first: got[0]?.id }).toEqual({ on, first: invoice });
  });

  test("meaning search and hybrid say the same similarity for the same hit, and a far hit's is lower", async () => {
    const question = "INV-2025-0417";
    const [, meaning] = (await both({ semantic: true, near_text: question, tag: M }))[0]!;
    const near = meaning.find((n) => n.id === invoice)!.similarity!;
    const far = meaning.find((n) => n.path === `${r}/Garden`)!.similarity!;
    must(near > far && near <= 1.0001 && far >= -1.0001, `similarities: invoice ${near}, garden ${far}`);
    for (const [on, got] of await both({ search: question, search_mode: "hybrid", tag: M })) {
      const hit = got.find((n) => n.id === invoice)!;
      expect({ on, found: hit.matched_by!.includes("meaning") }).toEqual({ on, found: true });
      expect(hit.similarity!).toBeCloseTo(near, 5);
    }
  });
});
