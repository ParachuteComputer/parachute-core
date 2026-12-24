// A type the person hides stays out of the way unless it is asked for by name.
//   - Search by meaning (needs embeddings) leaves its records out and keeps to `type` / `exclude_type`, on REST and MCP
//     alike. Over MCP it ignored all three.
//   - Such records have no vectors. A search by meaning that names the type says so, with how many it couldn't rank; an
//     empty page would read as "nothing like that here". Shown again, they are found by meaning.
//   - The connect-time brief names the type and its count in one line, and never holds its folders up as the way things
//     are kept here. A key held to some tags is told only of records it can see.
// Runs like search-marks.test.ts: with `--embeddings` and without; the brief in both.
import { beforeAll, describe, expect, test } from "bun:test";
import { door, mcp, rest, runId, safeFetch, token } from "../door/_door.ts";
import { must } from "../lib.ts";

const EMBEDDED = process.env.DOOR_EMBEDDINGS === "on";
const writer = rest("write");
const admin = rest("admin");
const r = runId("ht").replace(/[^a-z0-9]/gi, "");
const CHAT = `chat${r}`;
const LETTER = `letter${r}`;
const SEEN = `seen${r}`;
const FOLDER = `Imported${r}`;

type Answer = { ids: string[]; warnings: any[] };

/**
 * Search by meaning on both doors, and which of this file's records came back. Not narrowed to its folder: naming a
 * folder asks for what is in it, hidden or not. REST's warnings are in a header.
 */
async function byMeaning(question: string, params: Record<string, string | boolean> = {}): Promise<[string, Answer][]> {
  const all = { semantic: true, near_text: question, limit: "50", ...params };
  const qs = new URLSearchParams(Object.entries(all).map(([k, v]) => [k, String(v)]));
  const res = await rest("read").get(`/records?${qs}`);
  must(res.status === 200, `GET /api/records?${qs} answered ${res.status} ${res.text.slice(0, 300)}`);
  const m = await mcp("read");
  try {
    const raw: any = await m.call("query-records", { ...all, limit: 50 });
    const rows = (x: any) => (Array.isArray(x) ? x : (x.records ?? [])).map((n: any) => n.id as string).filter((id: string) => [...chats, letter, plain].includes(id)).sort();
    const header = res.headers.get("x-parachute-warnings");
    return [
      ["REST", { ids: rows(res.body), warnings: header ? JSON.parse(decodeURIComponent(header)) : [] }],
      ["MCP", { ids: rows(raw), warnings: raw.warnings ?? [] }],
    ];
  } finally {
    await m.close();
  }
}

const hide = async (hidden: boolean) => {
  const set = await admin.put(`/types/${CHAT}`, { hidden });
  must(set.status === 200, `setting hidden: ${hidden} gave ${set.status} ${set.text.slice(0, 300)}`);
};
const chats: string[] = [];
let letter: string;
let plain: string;

beforeAll(async () => {
  for (const name of [CHAT, LETTER]) {
    // An indexed field too: the brief lists those by the type that has them.
    const made = await admin.put(`/types/${name}`, { description: "Made up.", fields: { [`sent_${r}`]: { type: "string", indexed: true } } });
    must(made.status === 200 || made.status === 201, `setup: type ${name} gave ${made.status} ${made.text.slice(0, 300)}`);
  }
  const create = async (path: string, body: string, types: string[], tags: string[] = []) => {
    const made = await writer.post("/records", { path, body, types, tags });
    must(made.status === 201, `setup: ${path} gave ${made.status} ${made.text.slice(0, 300)}`);
    return made.body.id as string;
  };
  for (let i = 0; i < 6; i++) chats.push(await create(`${r}/${FOLDER}/${i}`, `Made up: glazing a teapot in celadon, part ${i}.`, [CHAT], i < 2 ? [SEEN] : []));
  letter = await create(`${r}/letter`, "Made up: a letter about glazing a teapot in celadon.", [LETTER]);
  plain = await create(`${r}/plain`, "Made up: notes on glazing a teapot in celadon.", [], [SEEN]);
  await hide(true);
}, 60_000);

describe("the connect-time brief", () => {
  const brief = async (bearer?: string) => {
    const m = await mcp("read", bearer ? { bearer } : {});
    try {
      return ((m.client as any).getInstructions?.() ?? "") as string;
    } finally {
      await m.close();
    }
  };
  const hiddenLine = (text: string) => text.split("\n").find((l) => l.startsWith("- Hidden:")) ?? "";

  test("a hidden type is one line with its count, and neither it nor its folder is an example", async () => {
    const text = await brief();
    expect(hiddenLine(text)).toContain(`${CHAT} (6)`);
    expect(text.split(hiddenLine(text)).join("")).not.toContain(CHAT);
    expect(text).not.toContain(FOLDER);
  });

  test("a key held to a tag is told of no type outside it", async () => {
    const d = door();
    const minted = await safeFetch(`${d.issuer}/api/auth/mint-token`, {
      method: "POST",
      headers: { authorization: `Bearer ${await token("admin")}`, "content-type": "application/json" },
      body: JSON.stringify({ scope: `vault:${d.vault}:read`, label: "hidden-types", permissions: { scoped_tags: [SEEN] } }),
    });
    const pass = ((await minted.json().catch(() => ({}))) as { token?: string }).token;
    must(minted.status === 200 && !!pass, `setup: minting a tag-scoped pass gave ${minted.status}`);
    const text = await brief(pass!);
    must(text.includes(SEEN), "the scoped brief names its own tag");
    expect(text).not.toContain(CHAT);
  });
});

describe.skipIf(!EMBEDDED)("search by meaning (real embeddings)", () => {
  /** Ask until the page is these records: embedding runs behind the writes. */
  const settled = async (want: string[], params: Record<string, string | boolean> = {}) => {
    const end = Date.now() + 100_000;
    for (;;) {
      const got = await byMeaning("glazing a teapot", params);
      if (got.every(([, a]) => JSON.stringify(a.ids) === JSON.stringify([...want].sort()))) return got;
      must(Date.now() < end, `the page never settled: ${JSON.stringify(got).slice(0, 600)}`);
      await Bun.sleep(1000);
    }
  };

  test("a plain question leaves hidden records out; `type` and `exclude_type` hold; both doors agree", async () => {
    for (const [on, got] of await settled([letter, plain])) {
      expect({ on, hidden: got.warnings.filter((w) => w.code === "hidden_type_no_vectors") }).toEqual({ on, hidden: [] });
    }
    await settled([letter], { type: LETTER });
    await settled([plain], { exclude_type: LETTER });
  }, 240_000);

  test("naming the hidden type says its records have no vectors, and showing it again finds them", async () => {
    for (const [on, got] of await byMeaning("glazing a teapot", { type: CHAT })) {
      expect({ on, ids: got.ids }).toEqual({ on, ids: [] });
      expect({ on, said: got.warnings.find((w) => w.code === "hidden_type_no_vectors") }).toMatchObject({ on, said: { records: 6, types: [CHAT] } });
    }
    await hide(false);
    try {
      for (const [on, got] of await settled(chats, { type: CHAT })) expect({ on, said: got.warnings.map((w) => w.code) }).toEqual({ on, said: [] });
    } finally {
      await hide(true);
    }
    for (const [on, got] of await byMeaning("glazing a teapot", { type: CHAT })) expect({ on, ids: got.ids }).toEqual({ on, ids: [] });
  }, 240_000);
});
