// A live socket filtered by type (`/api/subscribe?type=…`) hears the write that makes the type.
//
// A type comes into being when a record first names it. An app that keeps `com.example/chart` records opens its socket
// before it has written one, so the first record it writes is the one that makes the type. Before the fix the vault
// stored that record's type as a plain tag, announced the record, and only then turned the tag into a type: the event
// said `types: []` with the name in `tags`, so a `?type=` socket stayed silent and every other socket got the wrong
// `types`. A filter may only ever narrow, so the same file holds what must stay silent: another type's records, and
// records outside a key's scope.
//
// Written red against fecc7910; green with the type made inside the write that names it.
import { describe, expect, test } from "bun:test";
import { declareType } from "../door-v1/_grants.ts";
import { accountToken, door, enc, mcp, rest, runId, safeFetch, token, vaultUrl } from "./_door.ts";

/** A record made the way an app names a type: in `types`. */
const make = (r: { types?: string[]; body: string }) => rest("write").post("/records", r);

async function socket(query: string, bearer: string): Promise<{ frames: any[]; close: () => void }> {
  const frames: any[] = [];
  const ws = new WebSocket(`${vaultUrl().replace(/^http/, "ws")}/api/subscribe?${query}`);
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve());
    ws.addEventListener("error", () => reject(new Error("socket error")));
  });
  ws.addEventListener("message", (e) => frames.push(JSON.parse(String(e.data))));
  ws.send(JSON.stringify({ type: "auth", token: bearer }));
  for (let i = 0; i < 50 && !frames.length; i++) await Bun.sleep(100);
  if (!frames.length) throw new Error(`setup: the socket on ?${query} never answered`);
  return { frames, close: () => ws.close() };
}

/** The upserts for `id`, once one arrives or time runs out. */
async function upserts(frames: any[], id: string): Promise<any[]> {
  const mine = () => frames.filter((f) => f.type === "upsert" && f.note.id === id);
  for (let i = 0; i < 30 && !mine().length; i++) await Bun.sleep(100);
  return mine();
}

/** A type name nothing in the vault has used yet. */
const unused = (label: string) => `test.example.${runId(label)}/chart`;

describe("a live socket on ?type= hears the write that makes the type", () => {
  test("REST create: the first record of a type arrives as an upsert that names its type; another type's does not", async () => {
    const [chart, other] = [unused("a"), unused("b")];
    const typed = await socket(`type=${enc(chart)}&snapshot=none`, await token("read"));
    const all = await socket("snapshot=none", await token("read"));
    const wrong = await make({ types: [other], body: "another type's record" });
    const first = await make({ types: [chart], body: "the first chart" });
    const second = await make({ types: [chart], body: "the second chart" });
    expect([wrong.status, first.status, second.status]).toEqual([201, 201, 201]);
    // the last write has arrived, so silence about the earlier ones is a verdict, not a wait cut short
    expect((await upserts(typed.frames, second.body.id)).length).toBeGreaterThan(0);
    const got = await upserts(typed.frames, first.body.id);
    const everywhere = [await upserts(all.frames, wrong.body.id), await upserts(all.frames, first.body.id)];
    typed.close();
    all.close();
    expect(got.map((f) => f.note.types), "the first chart, on the ?type= socket").toEqual([[chart]]);
    expect(JSON.stringify(typed.frames).includes(wrong.body.id), "another type's record on the ?type= socket").toBe(false);
    expect(everywhere.map((fs) => fs.map((f) => f.note.types)), "the types an unfiltered socket is told").toEqual([[[other]], [[chart]]]);
  });

  test("REST PATCH: a record given a new type arrives as an upsert that names it", async () => {
    const chart = unused("p");
    const made = await make({ body: "a plain record" });
    expect(made.status).toBe(201);
    const s = await socket(`type=${enc(chart)}&snapshot=none`, await token("read"));
    const r = await rest("write").patch(`/records/${enc(made.body.id)}`, { types: { add: [chart] }, force: true });
    expect(r.status, r.text.slice(0, 200)).toBe(200);
    const got = await upserts(s.frames, made.body.id);
    s.close();
    expect(got.map((f) => f.note.types)).toEqual([[chart]]);
  });

  test("MCP create-record and update-record: the same", async () => {
    const [made, given] = [unused("m"), unused("u")];
    const sockets = [await socket(`type=${enc(made)}&snapshot=none`, await token("read")), await socket(`type=${enc(given)}&snapshot=none`, await token("read"))];
    const { client, call } = await mcp("write");
    const record: any = await call("create-record", { types: [made], content: "written by an AI" });
    await call("update-record", { id: record.id, types: { add: [given] }, force: true });
    const got = [await upserts(sockets[0]!.frames, record.id), await upserts(sockets[1]!.frames, record.id)];
    for (const s of sockets) s.close();
    await client.close();
    expect(got[0]![0]?.note.types).toEqual([made]);
    expect(got[1]!.map((f) => f.note.types)).toEqual([[made, given].sort()]);
  });

  test("a key kept to one type hears nothing of another, new or not, whatever type it asks for", async () => {
    const [mine, hidden] = [await declareType("mine"), unused("h")];
    const minted = await safeFetch(`${door().issuer}/account/keys`, {
      method: "POST",
      headers: { authorization: `Bearer ${await accountToken()}`, "content-type": "application/json" },
      body: JSON.stringify({ name: `mine-${runId("k")}`, vault: door().vault, can: "read", types: [mine] }),
    });
    expect(minted.status).toBe(201);
    const key = (await minted.json()).token as string;
    const asks = [await socket(`type=${enc(hidden)}&snapshot=none`, key), await socket(`type=${enc(mine)}&snapshot=none`, key), await socket("snapshot=none", key)];
    const secret = `not this key's to read ${runId("w")}`;
    const outside = [await make({ types: [hidden], body: secret }), await make({ types: [hidden], body: secret })];
    const inside = await make({ types: [mine], body: "this key's own" });
    expect([...outside, inside].map((r) => r.status)).toEqual([201, 201, 201]);
    const heard = [await upserts(asks[1]!.frames, inside.body.id), await upserts(asks[2]!.frames, inside.body.id)];
    for (const s of asks) s.close();
    expect(heard.map((fs) => fs.map((f) => f.note.types))).toEqual([[[mine]], [[mine]]]);
    const frames = JSON.stringify(asks.map((s) => s.frames));
    for (const leak of [hidden, secret, ...outside.map((r) => r.body.id)]) expect(frames.includes(leak), leak).toBe(false);
    expect(asks[0]!.frames.filter((f) => f.type !== "snapshot"), "the socket asking for the other type").toEqual([]);
  });
});
