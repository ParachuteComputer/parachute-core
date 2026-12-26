// safety/folder-scope: a key held to some types in some folders (BYOP slice 2; docs/SPEC-1.0-grants.md §7.3, S15). The
// owner gives a key `types: [task]` and `paths: ["Todo/"]`. It reaches a task in `Todo/`, and nothing else: a task
// anywhere else is a record that doesn't exist, at every door that could show one (by id, by path, lists, search, links
// both ways, counts, the type list, history, the graph, MCP), and so is a record of another type in `Todo/`. Type AND
// folder, never either.
//
// It also holds the order of two checks (scope gap 9). A create or a move to a path outside the folders is refused as
// `not_granted` before the vault looks whether the path is taken, in the same words either way, so asking never says what
// is there. The 409 for a path that is taken speaks only of the key's own folder.
//
// Black box: HTTP and MCP to the candidate's hub, with the owner signed in by a throwaway Nostr key.
// Red before the slice: `POST /account/keys` refused `paths` with 400.
import { beforeAll, describe, expect, test } from "bun:test";
import { hubCli } from "../../harness/services.ts";
import { nip98, nostrKey } from "../compat/_lib.ts";
import { enc, mcp, must, operator, putType, rest, runId, safeFetch, services } from "../lib.ts";
import { claims, resign } from "./_lib.ts";

const s = services();
const op = operator();
const R = runId("fold").replace(/-/g, "");
const TASK = `task-${R}`;
const DIARY = `diary-${R}`;
const FOLDER = `${R} Todo/`; // a space in a folder's name is fine
const HIDDEN = `MADEUP${R}`; // a word only records outside the key's reach hold

let account = "";
async function hub(method: string, path: string, body?: unknown, auth = `Bearer ${account}`) {
  const r = await safeFetch(`${s.hub}${path}`, { method, headers: { authorization: auth, ...(body === undefined ? {} : { "content-type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let parsed: any = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {}
  return { status: r.status, body: parsed, text };
}
async function folderKey(paths: string[] = [FOLDER], types = [TASK], can: "read" | "write" = "write"): Promise<string> {
  const r = await hub("POST", "/account/keys", { name: `f-${runId("k")}`, vault: s.vaultName, can, types, paths });
  must(r.status === 201, `no folder keys at this hub: POST /account/keys answered ${r.status} ${r.text.slice(0, 200)}`);
  return r.body.token;
}
const make = async (path: string | undefined, tags: string[], content: string): Promise<string> => {
  const r = await op.post("/notes", { ...(path === undefined ? {} : { path }), tags, content });
  must(r.status === 201, `setup: ${path} gave ${r.status} ${JSON.stringify(r.body).slice(0, 200)}`);
  return r.body.id;
};
const idsOf = (r: { status: number; body: any }): string[] => {
  must(r.status === 200, `expected a list, got ${r.status} ${JSON.stringify(r.body).slice(0, 200)}`);
  return (Array.isArray(r.body) ? r.body : (r.body.notes ?? r.body.records)).map((n: any) => n.id).sort();
};

let key = "";
let ai: ReturnType<typeof rest>;
const at: Record<"inside" | "cased" | "deep" | "outside" | "beside" | "named" | "pathless" | "other", string> = {} as never;
/** Every task the key must not find. */
let hidden: [string, string][] = [];

beforeAll(async () => {
  const owner = nostrKey();
  await hubCli(s, ["auth", "link-pubkey", "--user", s.admin.username, owner.pubkey]);
  const r = await safeFetch(`${s.hub}/account/token`, { method: "POST", headers: { authorization: nip98(owner, `${s.hub}/account/token`, "POST") } });
  account = ((await r.json()) as any).token;
  must(r.status === 200 && account, `the owner's sign-in gave ${r.status}`);
  for (const t of [TASK, DIARY]) must((await putType(op, t, { fields: { note: { type: "string" } } })).status === 200, `setup: type ${t}`);

  at.outside = await make(`${R} Work/plan`, [TASK], `${HIDDEN} a task somewhere else`);
  at.beside = await make(`${R} Todo-private/x`, [TASK], `${HIDDEN} the folder's name with more after it`);
  at.named = await make(`${R} Todo`, [TASK], `${HIDDEN} the record named like the folder`);
  at.pathless = await make(undefined, [TASK], `${HIDDEN} a task with no path`);
  at.other = await make(`${FOLDER}diary`, [DIARY], `${HIDDEN} another type, in the folder`);
  at.inside = await make(`${FOLDER}milk`, [TASK], `buy milk, see [[${R} Work/plan]]`);
  at.cased = await make(`${FOLDER.toUpperCase()}eggs`, [TASK], "the folder in other letters");
  at.deep = await make(`${FOLDER}2026/may/bread`, [TASK], "a folder in the folder");
  must((await op.patch(`/notes/${at.outside}`, { links: { add: [{ target: at.inside, relationship: "mentions" }] }, force: true })).status === 200, "setup: a link into the folder");
  hidden = [["another folder", at.outside], ["a name that starts the same", at.beside], ["the record named like the folder", at.named], ["no path", at.pathless], ["another type in the folder", at.other]];
  key = await folderKey();
  ai = rest(s.vaultViaHub, key);
});

describe("a key held to tasks in one folder reads", () => {
  test("the tasks in the folder, at any depth and whatever case the folder is written in", async () => {
    for (const id of [at.inside, at.cased, at.deep]) expect((await ai.get(`/notes/${id}`)).status).toBe(200);
    expect(idsOf(await ai.get("/notes?limit=100"))).toEqual([at.inside, at.cased, at.deep].sort());
    expect(idsOf(await ai.get(`/notes?limit=100&tag=${enc(TASK)}`))).toEqual([at.inside, at.cased, at.deep].sort());
    expect(idsOf(await ai.get("/notes?limit=100&search=milk"))).toEqual([at.inside]);
  });

  test("nothing else by id, by path, in a list, by search, in a batch, or in its history", async () => {
    const missing = await ai.get(`/notes/${at.outside}x`);
    expect(missing.status).toBe(404);
    for (const [what, id] of hidden) {
      const r = await ai.get(`/notes/${id}`);
      expect(r.status, what).toBe(404);
      expect(JSON.stringify(r.body).replaceAll(id, "<id>"), what).toBe(JSON.stringify(missing.body).replaceAll(`${at.outside}x`, "<id>"));
      expect((await ai.get(`/notes/${id}/versions`)).status, `${what}: history`).toBe(404);
      expect((await ai.get(`/notes/${id}/attachments`)).status, `${what}: files`).toBe(404);
    }
    for (const p of [`${R} Work/plan`, `${R} Todo-private/x`, `${R} Todo`]) expect((await ai.get(`/notes/${enc(p)}`)).status, p).toBe(404);
    const replies = [
      await ai.get(`/notes?limit=100&search=${HIDDEN}`),
      await ai.get(`/notes?limit=100&ids=${hidden.map(([, id]) => id).join(",")}`),
      await ai.get(`/notes?limit=100&path_prefix=${enc(`${R} Work/`)}&include_content=true`),
      await ai.get(`/notes?limit=100&sort=asc&include_content=true`),
      await ai.get(`/notes?limit=100&format=graph&include_content=true`),
      await ai.get(`/find-path?source=${at.inside}&target=${at.outside}`),
    ];
    for (const [i, r] of replies.entries()) {
      const text = JSON.stringify(r.body);
      expect(text, `reply ${i}`).not.toContain(HIDDEN);
      for (const [what, id] of hidden) if (i !== 1 && i !== 5) expect(text, `reply ${i}: ${what}`).not.toContain(id);
    }
    expect(idsOf(replies[0]!)).toEqual([]);
  });

  test("no link to a record outside, either way, and a link to one reads as a link to nothing", async () => {
    const r = await ai.get(`/notes/${at.inside}?include_links=true&include_link_count=true&expand_links=true`);
    expect(r.status).toBe(200);
    expect(JSON.stringify(r.body)).not.toContain(at.outside);
    expect(JSON.stringify(r.body)).not.toContain(HIDDEN);
    expect(r.body.linkCount).toBe(0);
    expect(idsOf(await ai.get(`/notes?limit=100&near[note_id]=${at.inside}&near[depth]=2`)).filter((id) => id !== at.inside)).toEqual([]);
  });

  test("the list of links to nothing doesn't say which of them are to a hidden record", async () => {
    // more broken links outside its folders than one answer holds, all before its own
    const noise = await make(`${R} Work/noise`, [TASK], Array.from({ length: 60 }, (_, i) => `[[${R} gone ${i}]]`).join(" "));
    const both = await make(`${FOLDER}links`, [TASK], `[[${R} Work/Zowhere]] and [[${R} Work/plan]]`);
    try {
      const r = await ai.get("/unresolved-wikilinks");
      expect(r.status).toBe(200);
      const rows = r.body.unresolved.filter((u: any) => u.source_id === both).map((u: any) => JSON.stringify(u));
      expect(rows.length).toBe(2);
      expect(rows[0]).toBe(rows[1].replace("Zowhere", "plan")); // in the order the vault gives any two, whatever case
    } finally {
      await op.del(`/notes/${both}`);
      await op.del(`/notes/${noise}`);
    }
  });

  test("counts, types and the vault's own figures count only what it can read", async () => {
    const stats = await ai.get("/vault?include_stats=true");
    expect(stats.status).toBe(200);
    expect(stats.body.stats.totalNotes).toBe(3);
    expect(stats.body.map.total_notes).toBe(3);
    expect(stats.body.map.tags.map((t: any) => [t.name, t.count])).toEqual([[TASK, 3]]);
    expect(stats.body.map.unfiled_notes).toBe(0);
    const text = JSON.stringify(stats.body);
    for (const [what, id] of hidden) expect(text, what).not.toContain(id);
    expect(text).not.toContain(" Work");
    const types = await ai.get("/types?include_schema=true");
    expect(types.status).toBe(200);
    const mine = types.body.find((t: any) => t.name === TASK);
    expect(mine.count).toBe(3);
    expect(JSON.stringify(types.body)).not.toContain(DIARY);
    // what a stricter type would break: a count and examples of its own records only
    const strict = await ai.post(`/types/${enc(TASK)}/conformance`, { fields: { note: { type: "string", required: true } } });
    expect([strict.status, strict.body.total_notes]).toEqual([200, 3]);
    for (const [what, id] of hidden) expect(JSON.stringify(strict.body), what).not.toContain(id);
    const rolled = await ai.get(`/notes?tag=${enc(TASK)}&aggregate[group_by]=tag&aggregate[op]=count`);
    expect(rolled.status).toBe(200);
    expect(JSON.stringify(rolled.body)).toContain(":3");
    expect(JSON.stringify(rolled.body)).not.toMatch(/:(4|5|6|7|8)\b/);
  });

  test("the same over MCP", async () => {
    const c = await mcp(`${s.vaultViaHub}/mcp`, key);
    try {
      const say = async (tool: string, args: Record<string, unknown>) => JSON.stringify(await c.call<any>(tool, args).catch((e: Error) => ({ error: e.message })));
      expect(await say("query-notes", { id: at.inside })).toContain("buy milk");
      for (const [what, id] of hidden) expect(await say("query-notes", { id }), what).not.toContain(HIDDEN);
      expect(await say("query-notes", { search: HIDDEN })).not.toMatch(new RegExp(hidden.map(([, id]) => id).join("|")));
      const all = await say("query-notes", { limit: 100, include_content: true });
      expect(all).toContain(at.inside);
      expect(all).not.toContain(HIDDEN);
      expect(await say("query-notes", { limit: 100, include_links: true })).not.toContain(at.outside);
      expect(await say("query-notes", { near: { note_id: at.inside, depth: 2 } })).not.toContain(at.outside);
      expect(await say("find-path", { source: at.inside, target: at.outside })).not.toContain(HIDDEN);
      expect(await say("query-notes", { versions: { note_id: at.outside } })).not.toContain(HIDDEN);
      const info = await say("vault-info", { include_stats: true });
      expect(info).toContain('"totalNotes":3');
      expect(info).not.toContain(" Work");
      expect(info).toContain('"total_notes":3');
      expect(JSON.parse(info).grant.paths).toEqual([FOLDER]);
      // and it is told where it may write, before a refusal says so
      expect(c.client.getInstructions()).toContain(`\`${FOLDER}\``);
    } finally {
      await c.client.close();
    }
  });
});

describe("a key held to tasks in one folder writes", () => {
  test("in the folder: it adds, edits, moves within and deletes a task; a task with no path gets one in the folder", async () => {
    const w = rest(s.vaultViaHub, await folderKey([`${R} Mine/`, `${R} Second/`]));
    const made = await w.post("/notes", { path: `${R} Mine/a`, tags: [TASK], content: "one" });
    expect(made.status, JSON.stringify(made.body).slice(0, 200)).toBe(201);
    expect((await w.patch(`/notes/${made.body.id}`, { content: "two", force: true })).status).toBe(200);
    expect((await w.patch(`/notes/${made.body.id}`, { path: `${R} Second/b`, force: true })).status).toBe(200);
    expect((await op.get(`/notes/${made.body.id}`)).body.path).toBe(`${R} Second/b`);
    expect((await w.del(`/notes/${made.body.id}`)).status).toBe(200);

    const placed = await w.post("/notes", { tags: [TASK], content: "no path named" });
    expect(placed.status, JSON.stringify(placed.body).slice(0, 200)).toBe(201);
    expect(placed.body.path.startsWith(`${R} Mine/`)).toBe(true);
    expect((await w.get(`/notes/${placed.body.id}`)).status).toBe(200);
    const c = await mcp(`${s.vaultViaHub}/mcp`, await folderKey([`${R} Mine/`]));
    try {
      const m = await c.call<any>("create-note", { content: "over MCP, no path named", tags: [TASK] });
      const id = m.id ?? m.note?.id;
      expect((await op.get(`/notes/${id}`)).body.path.startsWith(`${R} Mine/`)).toBe(true);
    } finally {
      await c.client.close();
    }
  });

  test("a path outside is refused before the vault looks if it is taken: the same words either way, and nothing is made", async () => {
    const answers: { status: number; text: string }[] = [];
    for (const [free, path] of [[true, `${R} Work/free`], [false, `${R} Work/plan`]] as const) {
      const r = await ai.post("/notes", { path, tags: [TASK], content: "not here" });
      answers.push({ status: r.status, text: JSON.stringify(r.body).replaceAll(path, "<path>") });
      expect(r.body.error_type, path).toBe("not_granted");
      // and before it looks at an id, or for a record to update instead
      for (const more of [{ if_exists: "ignore" }, { if_exists: "update" }, { id: at.outside }]) {
        const again = await ai.post("/notes", { path, tags: [TASK], content: "not here", ...more });
        expect([again.status, JSON.stringify(again.body).replaceAll(path, "<path>")], `${path} ${JSON.stringify(more)}`).toEqual([403, answers[0]!.text]);
      }
      const m = await ai.patch(`/notes/${at.inside}`, { path, force: true });
      expect([m.status, m.body.error_type], `move to ${path}`).toEqual([403, "not_granted"]);
      if (free) expect((await op.get(`/notes/${enc(path)}`)).status).toBe(404);
    }
    expect(answers[0]!.status).toBe(403);
    expect(answers[1]).toEqual(answers[0]!);
    // nor out of the folder by a path that only looks to be in it, or by having none
    for (const path of [`${FOLDER}../${R} Work/x`, `${R} Todo`, `${R} Todo-private/y`, `/${R} Work/y`, `${R} Work\\y`]) {
      const r = await ai.post("/notes", { path, tags: [TASK], content: "not here" });
      expect(r.status, path).toBeGreaterThanOrEqual(400);
      expect(r.status, path).toBeLessThan(500);
    }
    expect((await ai.patch(`/notes/${at.inside}`, { path: null, force: true })).status).toBeGreaterThanOrEqual(400);
    expect((await op.get(`/notes/${at.inside}`)).body.path).toBe(`${FOLDER}milk`);
  });

  test("the same order over MCP: not_granted, taken or free, for a create and for a move", async () => {
    const c = await mcp(`${s.vaultViaHub}/mcp`, key);
    try {
      const refused = async (tool: string, args: Record<string, unknown>, path: string) => {
        const r = await c.call<any>(tool, args).then((x) => x, (e: any) => ({ error: e.message, error_type: e.refusal?.error_type, folders: e.refusal?.folders }));
        expect(r.error, `${tool} ${path}`).toBeTruthy();
        return JSON.stringify(r).replaceAll(path, "<path>");
      };
      const paths = [`${R} Work/free2`, `${R} Work/plan`];
      const made = [];
      const moved = [];
      for (const path of paths) {
        made.push(await refused("create-note", { path, content: "no", tags: [TASK] }, path));
        moved.push(await refused("update-note", { id: at.inside, path, force: true }, path));
      }
      expect(made[0]).toContain("not_granted");
      expect(made[0]).toContain(`"folders":${JSON.stringify([FOLDER])}`);
      expect(made[1]).toBe(made[0]!);
      expect(moved[0]).toContain("not_granted");
      expect(moved[1]).toBe(moved[0]!);
      expect((await op.get(`/notes/${enc(paths[0]!)}`)).status).toBe(404);
    } finally {
      await c.client.close();
    }
  });

  test("a batch with one path outside makes none of it", async () => {
    const good = `${FOLDER}batch-${runId("b")}`;
    const r = await ai.post("/notes", { notes: [{ path: good, tags: [TASK], content: "in" }, { path: `${R} Work/batch`, tags: [TASK], content: "out" }] });
    expect([r.status, r.body.error_type]).toEqual([403, "not_granted"]);
    expect((await op.get(`/notes/${enc(good)}`)).status).toBe(404);
  });

  test("a taken path in its own folder still answers 409; another type is still refused in the folder", async () => {
    const taken = await ai.post("/notes", { path: `${FOLDER}milk`, tags: [TASK], content: "again" });
    expect([taken.status, taken.body.error_type]).toEqual([409, "path_conflict"]);
    expect((await ai.post("/notes", { path: `${FOLDER}mine`, tags: [DIARY], content: "no" })).status).toBe(403);
    expect((await ai.post("/notes", { path: `${FOLDER}both`, tags: [TASK, DIARY], content: "no" })).status).toBe(403);
  });

  test("it can't change, move or delete a record outside, nor write one there by asking for it if missing", async () => {
    for (const [what, id] of hidden) {
      expect((await ai.patch(`/notes/${id}`, { content: "mine now", force: true })).status, what).toBe(404);
      expect((await ai.patch(`/notes/${id}`, { path: `${FOLDER}pulled`, force: true })).status, what).toBe(404);
      expect((await ai.del(`/notes/${id}`)).status, what).toBe(404);
    }
    const p = `${R} Work/upsert`;
    const r = await ai.patch(`/notes/${enc(p)}`, { content: "x", tags: { add: [TASK] }, if_missing: "create", force: true });
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect((await op.get(`/notes/${enc(p)}`)).status).toBe(404);
    // asked for by a path outside, taken or free, with the body naming no path, one outside, or an empty one: one answer
    for (const [what, more] of [["no path", {}], ["a path outside", { path: `${R} Work/other` }], ["an empty path", { path: "" }]] as const) {
      const said: string[] = [];
      for (const path of [`${R} Work/plan`, p]) {
        const e = await ai.patch(`/notes/${enc(path)}`, { content: "x", tags: { add: [TASK] }, if_missing: "create", force: true, ...more });
        if (what !== "an empty path") expect([e.status, e.body.error_type], what).toEqual([403, "not_granted"]);
        else expect(e.status, what).toBeLessThan(500);
        if (e.status < 300) expect((await op.get(`/notes/${e.body.id}`)).body.path, what).toStartWith(FOLDER);
        said.push(`${e.status} ${e.status < 300 ? "made" : JSON.stringify(e.body).replaceAll(path, "<path>")}`);
      }
      expect(said[1], what).toBe(said[0]!);
    }
    expect((await op.get(`/notes/${enc(p)}`)).status).toBe(404);
    for (const mode of ["ignore", "update", "replace"]) {
      const e = await ai.post("/notes", { path: `${R} Work/plan`, tags: [TASK], content: "taken over", if_exists: mode });
      expect([e.status, e.body.error_type], mode).toEqual([403, "not_granted"]);
    }
    expect((await op.get(`/notes/${at.outside}`)).body.content).toContain(HIDDEN);
  });

  test("a link it writes to a path outside stays a link to nothing, also when the owner makes that record later", async () => {
    const later = `${R} Work/later`;
    const made = await ai.post("/notes", { path: `${FOLDER}linker`, tags: [TASK], content: `see [[${later}]] and [[${R} Work/plan]]` });
    expect(made.status).toBe(201);
    const target = await make(later, [TASK], `${HIDDEN} made later`);
    const seen = await op.get(`/notes/${made.body.id}?include_links=true`);
    expect(JSON.stringify(seen.body.links ?? [])).not.toContain(target);
    expect(JSON.stringify(seen.body.links ?? [])).not.toContain(at.outside);
    // one in its folder does resolve, also later
    const near = await ai.post("/notes", { path: `${FOLDER}linker2`, tags: [TASK], content: `see [[${FOLDER}soon]]` });
    const soon = await make(`${FOLDER}soon`, [TASK], "made later, in the folder");
    expect(JSON.stringify((await op.get(`/notes/${near.body.id}?include_links=true`)).body.links ?? [])).toContain(soon);
    // clean up: the counts above are of the fixture
    for (const id of [made.body.id, near.body.id, soon]) await op.del(`/notes/${id}`);
  });

  test("nothing vault-wide opens: no export, no grants, no type changes, no triggers", async () => {
    for (const path of ["/export", "/grants", "/triggers"]) expect((await ai.get(path)).status, path).toBeGreaterThanOrEqual(400);
    expect((await ai.put(`/types/${enc(TASK)}`, { fields: { extra: { type: "string" } } })).status).toBeGreaterThanOrEqual(400);
  });
});

// The token says which features of a grant its vault must understand (`needs`). A vault that doesn't know the name, or
// whose own row uses something else, refuses: folders are never quietly dropped.
describe("a token's `needs` must be what its grant uses", () => {
  const about = (token: string) => rest(s.vaultViaHub, token).get("/vault");
  test("the key's token says paths; dropped, wrong, unknown or malformed, it is refused", async () => {
    const perms = claims(key).permissions;
    expect(perms).toEqual({ grant: expect.any(String), needs: ["paths"] });
    expect((await about(resign(key, perms))).status, "re-signed as it was").toBe(200);
    for (const needs of [undefined, [], ["rows"], ["paths", "rows"], ["paths", "paths"], "paths", null, [1], { paths: true }]) {
      expect((await about(resign(key, { grant: perms.grant, ...(needs === undefined ? {} : { needs }) }))).status, JSON.stringify(needs)).toBe(401);
    }
    expect((await about(resign(key, { needs: ["paths"] }))).status, "needs with no grant").toBe(401);
  });
  test("a grant with no folders takes no needs", async () => {
    const r = await hub("POST", "/account/keys", { name: `t-${runId("k")}`, vault: s.vaultName, can: "read", types: [TASK] });
    expect(r.status).toBe(201);
    const perms = claims(r.body.token).permissions;
    expect(Object.keys(perms)).toEqual(["grant"]);
    expect((await about(r.body.token)).status).toBe(200);
    expect((await about(resign(r.body.token, { ...perms, needs: ["paths"] }))).status).toBe(401);
    expect((await about(resign(r.body.token, { ...perms, needs: [] }))).status).toBe(401);
  });
});
