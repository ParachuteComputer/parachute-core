// A live socket and a PATCH that takes a record out of what the socket watches (R3-P1-01, R3-P1-02).
//
// One PATCH may change a record's body and, in the same call, drop the tag a subscriber watches or retype the record
// out of a typed key's types. The socket must then hear `remove` for that record, and never an `upsert` that carries
// the new body: the record has left its scope, so its new words are not the subscriber's to read. Before the fix the
// vault applied the update, then the tag changes, as separate writes and announced the record after the first, so a
// subscriber got the new body with the half-applied tags and never a `remove`.
//
// Written red against 9edfd5a (box and cloud alike: the engine is shared), green with the PATCH in one transaction.
import { describe, expect, test } from "bun:test";
import { declareType, records } from "../door-v1/_grants.ts";
import { accountToken, door, enc, runId, safeFetch, token, vaultUrl } from "./_door.ts";

const owner = records("write");

/** Open a live socket on the vault, authenticated with `bearer`, and collect its frames. */
async function socket(query: string, bearer: string): Promise<{ frames: any[]; close: () => void }> {
  const frames: any[] = [];
  const ws = new WebSocket(`${vaultUrl().replace(/^http/, "ws")}/api/subscribe?${query}`);
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve());
    ws.addEventListener("error", () => reject(new Error("socket error")));
  });
  ws.addEventListener("message", (e) => {
    try {
      frames.push(JSON.parse(String(e.data)));
    } catch {
      frames.push(e.data);
    }
  });
  ws.send(JSON.stringify({ type: "auth", token: bearer }));
  for (let i = 0; i < 50 && !frames.length; i++) await Bun.sleep(100);
  if (!frames.length) throw new Error(`setup: the socket on ?${query} never answered`);
  return { frames, close: () => ws.close() };
}

const kind = (f: any) => f?.type ?? f?.event;
const data = (f: any) => f?.data ?? f;
/** Wait until a `remove` for `id` arrives (or time runs out); return every frame about `id` seen by then. */
async function about(frames: any[], id: string, from: number): Promise<any[]> {
  const mine = () => frames.slice(from).filter((f) => data(f)?.id === id || data(f)?.note?.id === id);
  for (let i = 0; i < 50 && !mine().some((f) => kind(f) === "remove"); i++) await Bun.sleep(100);
  await Bun.sleep(300); // a late upsert after the remove would be just as wrong
  return mine();
}

describe("a PATCH that takes a record out of a live socket's scope", () => {
  test("dropping the watched tag with a new body sends remove, and no upsert carries the new body", async () => {
    const [alpha, beta] = [`alpha-${runId("t")}`, `beta-${runId("t")}`];
    const made = await owner.make({ tags: [alpha, beta], body: "the old words" });
    expect(made.status).toBe(201);
    const id = made.body.id;
    const s = await socket(`tag=${enc(alpha)}`, await token("read"));
    const from = s.frames.length;
    const secret = `the new words ${runId("w")}`;
    const r = await owner.edit(id, { body: secret, remove: [alpha] });
    expect(r.status, r.text.slice(0, 200)).toBe(200);
    const seen = await about(s.frames, id, from);
    s.close();
    expect(seen.map(kind), JSON.stringify(seen).slice(0, 400)).toContain("remove");
    expect(seen.filter((f) => kind(f) === "upsert" && JSON.stringify(f).includes(secret)), "an upsert with the new body").toEqual([]);
    expect(seen.filter((f) => kind(f) === "upsert" && (data(f)?.note?.tags ?? []).includes(beta)), "an upsert with half-applied tags").toEqual([]);
  });

  test("retyping a record out of a typed key's types with a new body sends that key remove, and never the new body", async () => {
    const [memo, ledger] = [await declareType("memo"), await declareType("ledger")];
    const minted = await safeFetch(`${door().issuer}/account/keys`, {
      method: "POST",
      headers: { authorization: `Bearer ${await accountToken()}`, "content-type": "application/json" },
      body: JSON.stringify({ name: `memo-${runId("k")}`, vault: door().vault, can: "read", types: [memo] }),
    });
    expect(minted.status).toBe(201);
    const key = (await minted.json()).token as string;
    const made = await owner.make({ types: [memo], body: "the old memo" });
    expect(made.status).toBe(201);
    const id = made.body.id;
    const s = await socket("snapshot=none", key);
    const from = s.frames.length;
    const secret = `the ledger's words ${runId("w")}`;
    const r = await owner.call("PATCH", `/notes/${enc(id)}`, { content: secret, types: { add: [ledger], remove: [memo] }, force: true });
    expect(r.status, r.text.slice(0, 200)).toBe(200);
    const seen = await about(s.frames, id, from);
    s.close();
    expect(seen.map(kind), JSON.stringify(seen).slice(0, 400)).toContain("remove");
    expect(seen.filter((f) => JSON.stringify(f).includes(secret)), "a frame with the new body").toEqual([]);
  });
});
