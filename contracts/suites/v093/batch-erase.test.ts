// Taking a lot of records out again, over HTTP (an import undone):
//   - `POST /api/records/delete` with `{ids: [...]}` deletes up to 500 at once, as MCP `delete-record` does with `ids`:
//     every name is found first, and one that isn't there means nothing is deleted.
//   - `erase_history: true` erases every version too. It needs an admin key and exact names.
//   - `POST /api/vault/tidy` rewrites the vault's file, so erased text is out of the file as well. Admin, whole vault.
// What is left in the file's bytes is checked where the file is: packages/vault/src/batch-erase-tidy.test.ts.
import { describe, expect, test } from "bun:test";
import { door, rest, runId, safeFetch, token, vaultUrl } from "../door/_door.ts";
import { must } from "../lib.ts";

const admin = rest("admin");
const writer = rest("write");
const r = runId("be").replace(/[^a-z0-9]/gi, "");
const WORD = `osprey${r}`;

async function create(name: string, tags: string[] = []): Promise<string> {
  const made = await writer.post("/records", { path: `${r}/${name}`, body: `Made up ${WORD}, ${name}.`, tags });
  must(made.status === 201, `setup: ${name} gave ${made.status} ${made.text.slice(0, 300)}`);
  return made.body.id as string;
}
const versions = async (id: string) => (await admin.get(`/records/${id}/versions`)).status;
const found = async () => ((await writer.get(`/records?search=${WORD}&search_mode=literal&limit=50`)).body as { id: string }[]).map((n) => n.id).sort();

describe("POST /api/records/delete", () => {
  test("deletes a list and keeps its history; one missing name and nothing goes", async () => {
    const [a, b, c] = [await create("a"), await create("b"), await create("c")];
    const missing = await writer.post("/records/delete", { ids: [a, `${r}/nope`] });
    expect({ status: missing.status, type: missing.body.error_type, missing: missing.body.missing }).toEqual({ status: 404, type: "not_found", missing: [`${r}/nope`] });
    expect(await found()).toEqual([a!, b!, c!].sort());
    const gone = await writer.post("/records/delete", { ids: [a, `${r}/b`] });
    expect({ status: gone.status, deleted: gone.body.deleted }).toEqual({ status: 200, deleted: 2 });
    expect(await found()).toEqual([c!]);
    expect(await versions(a!)).toBe(200);
  });

  test("more than 500 is refused", async () => {
    const over = await writer.post("/records/delete", { ids: Array.from({ length: 501 }, (_, i) => `${r}/${i}`) });
    expect({ status: over.status, type: over.body.error_type, limit: over.body.limit }).toEqual({ status: 413, type: "batch_too_large", limit: 500 });
  });

  test("a write key deletes and can't erase; an admin's erase leaves no version", async () => {
    const id = await create("erased");
    const refused = await writer.post("/records/delete", { ids: [id], erase_history: true });
    expect({ status: refused.status, type: refused.body.error_type }).toEqual({ status: 403, type: "insufficient_scope" });
    expect((await writer.get(`/records/${id}`)).status).toBe(200);
    expect((await admin.post("/records/delete", { ids: [id], erase_history: true })).status).toBe(200);
    expect(await versions(id)).toBe(404);
  });

  test("a key held to a tag can't name a record outside it", async () => {
    const d = door();
    const mine = await create("mine", [`${r}in`]);
    const other = await create("other", [`${r}out`]);
    const minted = await safeFetch(`${d.issuer}/api/auth/mint-token`, {
      method: "POST",
      headers: { authorization: `Bearer ${await token("admin")}`, "content-type": "application/json" },
      body: JSON.stringify({ scope: `vault:${d.vault}:write`, label: "batch-erase", permissions: { scoped_tags: [`${r}in`] } }),
    });
    const pass = ((await minted.json().catch(() => ({}))) as { token?: string }).token;
    must(minted.status === 200 && !!pass, `setup: minting a tag-scoped pass gave ${minted.status}`);
    const send = (ids: string[]) =>
      safeFetch(`${vaultUrl()}/api/records/delete`, { method: "POST", headers: { authorization: `Bearer ${pass}`, "content-type": "application/json" }, body: JSON.stringify({ ids }) });
    expect((await send([mine, other])).status).toBe(404);
    expect((await writer.get(`/records/${mine}`)).status).toBe(200);
    expect((await send([mine])).status).toBe(200);
    expect((await writer.get(`/records/${other}`)).status).toBe(200);
  });
});

describe("POST /api/vault/tidy", () => {
  test("needs admin; afterwards the vault answers as before", async () => {
    expect((await writer.post("/vault/tidy", undefined)).status).toBe(403);
    const before = await found();
    must(before.length > 0, "setup: records are left to find");
    const t = await admin.post("/vault/tidy", undefined);
    expect({ status: t.status, ok: t.body.ok, sizes: [typeof t.body.bytes_before, typeof t.body.bytes_after] }).toEqual({ status: 200, ok: true, sizes: ["number", "number"] });
    expect(await found()).toEqual(before);
    const id = await create("after");
    expect(await found()).toEqual([...before, id].sort());
  });
});
