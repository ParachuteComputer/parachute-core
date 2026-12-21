// compat/type-history-limit: a type may say how many past versions its records keep (`max_versions`).
//
// The vault keeps 20 to 100 versions of every record, which suits a document and not a run log that a sync rewrites
// all day: on a large vault such records' old versions outweigh everything else. So an admin may cap a type:
// - its records keep that many versions, fewer than the vault's own floor too; version numbers never start again;
// - setting a cap deletes nothing in that call (the reply counts what is over it); each record's next write trims it,
//   and `POST /history/compact` trims the ones nobody writes any more, in steps, until `remaining_over_limit` is 0;
// - a record with several types is capped only when all of them are, by the most generous;
// - it drops history for good, so only admin sets it, like every other way to erase history;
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
