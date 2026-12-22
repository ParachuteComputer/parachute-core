// compat/type-history-limit: a type may say how many past versions its records keep (`max_versions`).
//
// The vault keeps 20 to 100 versions of every record, which suits a document and not a run log that a sync rewrites
// all day: on a large vault such records' old versions outweigh everything else. So an admin may cap a type:
// - its records keep that many versions, fewer than the vault's own floor too; version numbers never start again;
// - setting a cap deletes nothing in that call (the reply counts what is over it); each record's next write trims it,
//   and `POST /history/compact` trims the ones nobody writes any more, in steps, until `remaining_over_limit` is 0;
// - a record with several types is capped only when all of them are, by the most generous;
// - it drops history for good, so only admin sets it, like every other way to erase history;
// - for the same reason a write key may not change a record's types so that it keeps fewer versions than it did (Aaron,
//   2026-12-21, on pull request 333); it may write, retype and create records as before otherwise;
// - it is part of the type: a rename, an export and an import keep it.
// Decided by Aaron, 2026-12-21. Red before this change: `max_versions` was an unknown parameter.
import { beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cli, freePort, newHome } from "../candidate-lib.ts";
import { enc, mcp, must, operator, pass, rest, runId, services } from "../lib.ts";

const s = services();
const op = operator();

async function type(max_versions?: number, name = runId("kind")): Promise<string> {
  const r = await op.put(`/types/${enc(name)}`, { kind: "type", ...(max_versions === undefined ? {} : { max_versions }) });
  if (r.status !== 200) throw new Error(`setup: the type gave ${r.status}: ${JSON.stringify(r.body)}`);
  return name;
}
// Two keys take turns: the vault keeps one version of a burst of edits by the same key, and these must each keep one.
let other: ReturnType<typeof rest>;
beforeAll(async () => {
  other = rest(s.vaultViaHub, await pass({ level: "admin" }));
});
const edit = async (id: string, from: number, to: number) => {
  for (let i = from; i <= to; i++) {
    const r = await (i % 2 ? op : other).patch(`/records/${id}`, { body: `made up, edit ${i}`, force: true });
    if (r.status !== 200) throw new Error(`setup: edit ${i} gave ${r.status}: ${JSON.stringify(r.body)}`);
  }
};
/** A record of these types, written once and then edited `edits` times: that many versions, 0 to edits - 1. */
async function record(types: string[], edits: number): Promise<string> {
  const r = await op.post("/records", { path: runId("rec"), body: "made up, edit 0", types });
  if (r.status !== 201) throw new Error(`setup: the record gave ${r.status}: ${JSON.stringify(r.body)}`);
  await edit(r.body.id, 1, edits);
  return r.body.id;
}
/** The version numbers a record keeps, newest first. */
async function kept(id: string): Promise<number[]> {
  const r = await op.get(`/records/${id}/versions?limit=100`);
  expect(r.status).toBe(200);
  return (r.body.versions as { version_ix: number }[]).map((v) => v.version_ix);
}

describe("compat/type-history-limit: a type caps its records' past versions", () => {
  test("a cap of 5 and 12 edits leave the newest 5, numbered as before; restoring works, a dropped one is 404", async () => {
    const id = await record([await type(5)], 12);
    expect(await kept(id)).toEqual([11, 10, 9, 8, 7]);
    for (const gone of [0, 6]) {
      expect((await op.get(`/records/${id}/versions/${gone}`)).status).toBe(404);
    }
    expect((await op.get(`/records/${id}/versions/7`)).body.body).toBe("made up, edit 7");

    const live = (await op.get(`/records/${id}`)).body;
    const stamp = live.updated_at ?? live.updatedAt;
    expect((await op.post(`/records/${id}/restore`, { version_ix: 0, if_updated_at: stamp })).status).toBe(404);
    expect((await op.post(`/records/${id}/restore`, { version_ix: 8, if_updated_at: stamp })).status).toBe(200);
    const back = (await op.get(`/records/${id}`)).body;
    expect(back.body ?? back.content).toBe("made up, edit 8");
    expect(await kept(id)).toEqual([12, 11, 10, 9, 8]);
  });

  test("the body's revision still guards a write once its old versions are gone", async () => {
    const id = await record([await type(1)], 4);
    expect(await kept(id)).toEqual([3]);
    const rev = (await op.get(`/records/${id}?lines=1-1`)).body.body_rev;
    expect(typeof rev).toBe("string");
    expect((await op.patch(`/records/${id}`, { body: "made up, guarded", if_body_rev: rev })).status).toBe(200);
    expect((await op.patch(`/records/${id}`, { body: "made up, late", if_body_rev: rev })).status).toBe(409);
  });

  test("setting a cap deletes nothing and says what is over it; compacting trims the rest in steps", async () => {
    const t = await type();
    const ids = [await record([t], 9), await record([t], 7), await record([t], 3)];
    const set = await op.put(`/types/${enc(t)}`, { max_versions: 5 });
    expect(set.status).toBe(200);
    expect(set.body).toMatchObject({ max_versions: 5, over_limit: { records: 2, versions: 6 } });
    expect(await kept(ids[0]!)).toHaveLength(9);

    const first = await op.post("/history/compact", { max_notes: 1 });
    expect(first.status).toBe(200);
    expect(first.body.remaining_over_limit).toBeGreaterThan(0);
    let left = first.body.remaining_over_limit as number;
    for (let i = 0; i < 50 && left > 0; i++) {
      const next = (await op.post("/history/compact", { budget_ms: 500 })).body.remaining_over_limit;
      expect(next).toBeLessThan(left);
      left = next;
    }
    expect(left).toBe(0);
    expect(await kept(ids[0]!)).toEqual([8, 7, 6, 5, 4]);
    expect(await kept(ids[1]!)).toEqual([6, 5, 4, 3, 2]);
    expect(await kept(ids[2]!)).toEqual([2, 1, 0]);
  });

  test("trimming compacted versions takes all their stored text, the bases they were saved against too", async () => {
    const compact = async () => expect((await op.post("/history/compact", {})).body).toMatchObject({ remaining_over_limit: 0, remaining_candidates: 0 });
    const blobs = async () => {
      const f = ((await op.get("/doctor")).body.findings as { type: string; subject: string }[]).find((x) => x.type === "history_storage");
      return f ? Number.parseInt(f.subject, 10) : 0;
    };
    const t = await type();
    await compact();
    const before = await blobs();
    const long = "a line of made up text\n".repeat(200);
    const made = await op.post("/records", { path: runId("rec"), body: long, types: [t] });
    for (let i = 1; i <= 60; i++) {
      const r = await (i % 2 ? op : other).patch(`/records/${made.body.id}`, { body: `${long}edit ${i}`, force: true });
      if (r.status !== 200) throw new Error(`setup: edit ${i} gave ${r.status}`);
    }
    await compact(); // 60 versions, each saved against one of three whole ones
    expect(await blobs()).toBe(before + 60);
    expect((await op.put(`/types/${enc(t)}`, { max_versions: 5 })).body.over_limit).toEqual({ records: 1, versions: 55 });
    await compact();
    expect(await kept(made.body.id)).toHaveLength(5);
    expect(await blobs()).toBe(before + 5);
  });

  test("with several types, one without a cap means no cap, and else the largest wins", async () => {
    const five = await type(5);
    const ten = await type(10);
    const none = await type();
    const free = await record([five, none], 12);
    const both = await record([five, ten], 12);
    expect(await kept(free)).toHaveLength(12);
    expect(await kept(both)).toHaveLength(10);
    expect((await op.post("/history/compact", {})).status).toBe(200);
    expect(await kept(free)).toHaveLength(12);
    expect(await kept(both)).toHaveLength(10);
  });

  test("only admin sets or clears it, over REST and MCP; a bad number is 400", async () => {
    const t = await type(5);
    const token = await pass({ level: "write" });
    const w = rest(s.vaultViaHub, token);
    for (const max_versions of [1, null]) {
      const r = await w.put(`/types/${enc(t)}`, { max_versions });
      expect([max_versions, r.status, r.body.error_type]).toEqual([max_versions, 403, "insufficient_scope"]);
    }
    expect((await w.put(`/types/${enc(runId("new"))}`, { kind: "type", max_versions: 1 })).status).toBe(403);
    // Nor by putting another type's records under a capped one.
    const plain = await type();
    await record([plain], 1);
    expect((await w.put(`/types/${enc(plain)}`, { parent_names: [t] })).status).toBe(403);
    const asWriter = await mcp(`${s.vaultViaHub}/mcp`, token);
    const asAdmin = await mcp(`${s.vaultViaHub}/mcp`, s.operatorToken);
    try {
      expect((await asWriter.refused("manage-types", { action: "update", name: t, max_versions: 1 }))?.error_type).toBe("insufficient_scope");
      expect((await asWriter.refused("manage-types", { types: [{ name: t, max_versions: 1 }] }))?.error_type).toBe("insufficient_scope");
      expect((await asAdmin.refused("manage-types", { action: "update", name: t, max_versions: 0 }))?.error_type).toBe("invalid_request");
      expect((await op.get(`/types/${enc(t)}`)).body.max_versions).toBe(5);
      expect((await asAdmin.call("manage-types", { action: "update", name: t, max_versions: 6 })).max_versions).toBe(6);
      expect((await asAdmin.call("list-types", { name: t })).max_versions).toBe(6);
    } finally {
      await asWriter.close();
      await asAdmin.close();
    }
    for (const bad of [0, -1, 2.5, 10_001, "5"]) {
      const r = await op.put(`/types/${enc(t)}`, { max_versions: bad });
      expect([bad, r.status, r.body.error_type, r.body.field]).toEqual([bad, 400, "invalid_request", "max_versions"]);
    }
    const locked = await op.put(`/types/${enc("parachute/view")}`, { max_versions: 5 });
    expect([locked.status, locked.body.error_type]).toEqual([403, "builtin_type_locked"]);
    expect((await op.put(`/types/${enc(t)}`, { max_versions: null })).status).toBe(200);
    expect((await op.get(`/types/${enc(t)}`)).body).not.toHaveProperty("max_versions");
  });
});

describe("compat/type-history-limit: only admin may change a record's types so that it keeps fewer versions", () => {
  let writer: ReturnType<typeof rest>;
  let token: string;
  let five: string, ten: string, twenty: string, two: string, none: string;
  beforeAll(async () => {
    token = await pass({ level: "write" });
    writer = rest(s.vaultViaHub, token);
    [five, ten, twenty, two, none] = [await type(5), await type(10), await type(20), await type(2), await type()];
  });
  const typesOf = async (id: string) => ((await op.get(`/records/${id}`)).body.types as string[]).slice().sort();
  const bodyOf = async (id: string) => {
    const r = (await op.get(`/records/${id}`)).body;
    return r.body ?? r.content;
  };
  /** The write is refused as other admin-only changes are, and the record is as it was: types, body and every version. */
  async function refused(id: string, write: () => Promise<{ status: number; body: any }>) {
    const was = [await typesOf(id), await bodyOf(id), await kept(id)];
    const r = await write();
    expect([r.status, r.body.error_type, r.body.required_scope]).toEqual([403, "insufficient_scope", "vault:admin"]);
    expect([await typesOf(id), await bodyOf(id), await kept(id)]).toEqual(was as any);
  }

  test("PATCH: a capped type on a record without one is refused, whole, and its history stays; admin may", async () => {
    for (const types of [[], [none]]) {
      const id = await record(types, 12);
      const change = { body: "made up, retyped", types: { add: [five], remove: types }, force: true };
      await refused(id, () => writer.patch(`/records/${id}`, change));
      // The next save trims nothing either.
      expect((await writer.patch(`/records/${id}`, { body: "made up, by the writer", force: true })).status).toBe(200);
      expect(await kept(id)).toHaveLength(13);
      expect((await op.patch(`/records/${id}`, change)).status).toBe(200);
      expect(await typesOf(id)).toEqual([five]);
      expect((await other.patch(`/records/${id}`, { body: "made up, once more", force: true })).status).toBe(200);
      expect(await kept(id)).toHaveLength(5);
    }
  });

  test("of several caps the largest counts: a smaller one beside it is fine, losing the largest is not", async () => {
    const id = await record([five, twenty], 12);
    // Adding 10 or even 2 leaves it at 20, and so does taking 5 off.
    for (const types of [{ add: [ten] }, { add: [two] }, { remove: [ten, five] }]) {
      expect((await writer.patch(`/records/${id}`, { types, force: true })).status).toBe(200);
    }
    expect(await typesOf(id)).toEqual([two, twenty].sort());
    await refused(id, () => writer.patch(`/records/${id}`, { types: { remove: [twenty] }, force: true }));
    await refused(id, () => writer.patch(`/records/${id}`, { types: { add: [ten], remove: [twenty] }, force: true }));
    // Nor a type without a cap, which is what kept everything.
    const free = await record([five, none], 12);
    await refused(free, () => writer.patch(`/records/${free}`, { types: { remove: [none] }, force: true }));
  });

  test("a write key still edits a capped record, raises or takes off its cap, and makes new capped records", async () => {
    const made = await writer.post("/records", { path: runId("rec"), body: "made up, edit 0", types: [five] });
    expect(made.status).toBe(201);
    const id = made.body.id as string;
    await edit(id, 1, 6);
    expect(await kept(id)).toHaveLength(5);
    const ok = async (change: object) => expect((await writer.patch(`/records/${id}`, { ...change, force: true })).status).toBe(200);
    await ok({ body: "made up, still capped", types: { add: [five] } });
    await ok({ types: { add: [ten], remove: [five] } });
    expect(await typesOf(id)).toEqual([ten]);
    // A type nobody has made yet sets no cap, also in the call that makes it.
    await ok({ types: { add: [runId("fresh")], remove: [ten] } });
    // Not for a moment either: a version saved before the call ends (a default filled in, a later item) trims nothing.
    const filled = await type(5);
    expect((await op.put(`/types/${enc(filled)}`, { fields: { stage: { type: "string", default: "new" } } })).status).toBe(200);
    const long = await record([], 12);
    expect((await writer.patch(`/records/${long}`, { types: { add: [runId("fresh"), filled] }, force: true })).status).toBe(200);
    expect((await op.get(`/records/${long}`)).body.fields.stage).toBe("new");
    expect((await kept(long)).length).toBeGreaterThanOrEqual(12);
    const bare = await record([five], 1);
    expect((await writer.patch(`/records/${bare}`, { types: { remove: [five] }, force: true })).status).toBe(200);
    expect(await typesOf(bare)).toEqual([]);
  });

  test("the other ways to retype a record: a create onto its path, a batch, making it again and restoring it", async () => {
    const path = runId("rec");
    const id = (await op.post("/records", { path, body: "made up, edit 0" })).body.id as string;
    await edit(id, 1, 12);
    for (const if_exists of ["update", "replace"]) {
      await refused(id, () => writer.post("/records", { path, body: "made up, over it", types: [five], if_exists }));
    }
    const beside = runId("rec");
    await refused(id, () => writer.post("/records", { records: [{ path: beside, body: "made up" }, { path, types: [five], if_exists: "update" }] }));
    expect((await op.get(`/records/${enc(beside)}`)).status).toBe(404);

    // Deleted, its history stays; a sync that makes its record again, by an id of its own, takes that history up.
    const key = runId("sync").toLowerCase();
    const again = (types: string[]) => ({ if_missing: "create", body: "made up, again", types: { add: types } });
    expect((await op.patch(`/records/${key}`, again([]))).body.id).toBe(key);
    await edit(key, 1, 12);
    expect((await op.del(`/records/${key}`)).status).toBe(200);
    const before = await kept(key);
    expect(before.length).toBeGreaterThan(12);
    const r = await writer.patch(`/records/${key}`, again([five]));
    expect([r.status, r.body.error_type]).toEqual([403, "insufficient_scope"]);
    expect([(await op.get(`/records/${key}`)).status, await kept(key)]).toEqual([404, before]);
    expect((await op.patch(`/records/${key}`, again([five]))).status).toBeLessThan(300);

    // A capped record comes back as it was, made again or restored: its history is not over the cap.
    expect((await op.del(`/records/${key}`)).status).toBe(200);
    const small = runId("sync").toLowerCase();
    expect((await writer.patch(`/records/${small}`, again([five]))).body.id).toBe(small);
    await edit(small, 1, 7);
    for (const back of [() => writer.patch(`/records/${small}`, again([five])), () => writer.post(`/records/${small}/restore`, { version_ix: 6 })]) {
      expect((await op.del(`/records/${small}`)).status).toBe(200);
      const res = await back();
      expect([res.status < 300, res.body.error_type]).toEqual([true, undefined]);
      expect(await typesOf(small)).toEqual([five]);
    }

    // Nor under a smaller cap than it had, while its history is still short: later saves would trim it.
    const short = runId("sync").toLowerCase();
    expect((await op.patch(`/records/${short}`, again([]))).body.id).toBe(short);
    await edit(short, 1, 2);
    expect((await op.del(`/records/${short}`)).status).toBe(200);
    expect((await writer.patch(`/records/${short}`, again([five]))).status).toBe(403);
    const gone = await type();
    const pair = await record([five, gone], 2);
    expect((await op.del(`/records/${pair}`)).status).toBe(200);
    expect((await writer.del(`/types/${enc(gone)}`)).status).toBe(200);
    expect((await writer.post(`/records/${pair}/restore`, { version_ix: 1 })).status).toBe(403);

    // One restored without the type that kept everything (its rules changed since, and the old fields break them).
    const strict = await type();
    const lost = await record([five, strict], 12);
    expect((await op.del(`/records/${lost}`)).status).toBe(200);
    expect((await op.put(`/types/${enc(strict)}`, { fields: { due: { type: "date", required: true, strict: true } } })).status).toBe(200);
    const restore = await writer.post(`/records/${lost}/restore`, { version_ix: 11 });
    expect([restore.status, restore.body.error_type]).toEqual([403, "insufficient_scope"]);
    expect((await op.get(`/records/${lost}`)).status).toBe(404);
    expect((await op.post(`/records/${lost}/restore`, { version_ix: 11 })).status).toBe(200);
    expect(await typesOf(lost)).toEqual([five]);
  });

  test("MCP: update-record, alone and in a batch, and create-record onto a taken path", async () => {
    const id = await record([], 12);
    const path = (await op.get(`/records/${id}`)).body.path as string;
    const sibling = await record([five], 1);
    const was = await kept(id);
    const asWriter = await mcp(`${s.vaultViaHub}/mcp`, token);
    try {
      for (const [tool, args] of [
        ["update-record", { id, body: "made up, retyped", types: { add: [five] }, force: true }],
        ["update-record", { records: [{ id: sibling, body: "made up, in a batch", force: true }, { id, types: { add: [five] }, force: true }] }],
        ["create-record", { path, body: "made up, over it", types: [five], if_exists: "update" }],
      ] as const) {
        expect((await asWriter.refused(tool, args as any))?.error_type).toBe("insufficient_scope");
      }
      expect([await typesOf(id), await bodyOf(id), await kept(id)]).toEqual([[], "made up, edit 12", was]);
      expect(await bodyOf(sibling)).toBe("made up, edit 1");
      await asWriter.call("update-record", { id: sibling, types: { add: [ten], remove: [five] }, force: true });
      expect(await typesOf(sibling)).toEqual([ten]);
    } finally {
      await asWriter.close();
    }
  });

  test("nor by its own type: a type a write key made can't take its records under a smaller cap", async () => {
    const mine = runId("mine");
    const made = await writer.post("/records", { path: runId("rec"), body: "made up", types: [mine] });
    expect(made.status).toBe(201);
    const under = await writer.put(`/types/${enc(mine)}`, { parent_names: [five] });
    expect([under.status, under.body.error_type]).toEqual([403, "insufficient_scope"]);
    const merged = await writer.post("/types/merge", { sources: [mine], target: five });
    expect([merged.status, merged.body.error_type]).toEqual([403, "insufficient_scope"]);
    expect(await typesOf(made.body.id)).toEqual([mine]);
    // One no record carries yet may start under a capped parent.
    expect((await writer.put(`/types/${enc(runId("mine"))}`, { kind: "type", parent_names: [five] })).status).toBe(200);
  });
});

describe("compat/type-history-limit: the cap is part of the type", () => {
  const before = runId("kind");
  const after = runId("job");
  beforeAll(async () => {
    await type(3, before);
    const r = await op.post(`/types/${enc(before)}/rename`, { new_name: after });
    if (r.status !== 200) throw new Error(`setup: the rename gave ${r.status}: ${JSON.stringify(r.body)}`);
  });

  test("a rename keeps it", async () => {
    expect((await op.get(`/types/${enc(after)}`)).body.max_versions).toBe(3);
    expect(await kept(await record([after], 6))).toHaveLength(3);
  });

  test("an export and an import keep it", async () => {
    const run = async (home: string, args: string[]) => {
      const r = await cli(home, args, { vault: true });
      must(r.code === 0, `parachute-vault ${args[0]} exited ${r.code}: ${r.stderr.slice(-400)}`);
      return r;
    };
    const dir = join(s.home, "..", `type-history-${runId("x")}`);
    await run(s.home, ["export", dir, "--vault", s.vaultName]);
    const home = newHome("type-history");
    mkdirSync(join(home, "vault"), { recursive: true });
    writeFileSync(join(home, "vault", "config.yaml"), `port: ${await freePort()}\n`);
    await run(home, ["create", "restored", "--no-mirror", "--json"]);
    await run(home, ["import", dir, "--vault", "restored", "--blow-away", "--yes"]);
    const again = join(s.home, "..", `type-history-${runId("y")}`);
    await run(home, ["export", again, "--vault", "restored"]);
    const file = join(".parachute", "types", `${after}.yaml`);
    for (const from of [dir, again]) expect(await Bun.file(join(from, file)).text()).toMatch(/^max_versions: 3$/m);
  });
});
