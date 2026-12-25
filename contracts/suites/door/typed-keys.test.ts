// 1.0 grants, first slice: a key for an AI that reaches some types of a vault (docs/SPEC-1.0-grants.md §7.3, a grant
// nobody signed: the door's word that the signed-in owner agreed). The owner makes a key named `claude` that may read
// and add `recipe` records, and nothing else. The vault keeps that grant and checks every request against it: the key
// adds and reads recipes, and of a `journal` record it gets nothing, by id, path, search, links, counts or history, at
// the REST door and the MCP door alike. The list of who reaches the vault names it, and ending it there fails its
// very next request.
//
// The wire (a proposal, spec §7.1 and §7.3; [lean]): `POST /account/keys` takes `types` beside `can`; the token
// carries only the grant's id (`permissions.grant`, open decision I) and the vault reads the rules from its own row;
// `GET /account/vaults/<v>/statements` lists every credential as a grant row; `DELETE …/statements/<id>` ends a door
// grant. A vault's own admin credential may do all three for that vault, which is how the app's Sharing screen does it.
//
// Written red first in suites/door-v1 (a box refused `types` with 400 and a vault admin credential with 403), and
// moved here by the change that made them pass.
import { describe, expect, test } from "bun:test";
import { declareType, ids, must, records, statements } from "../door-v1/_grants.ts";
import { createHash, randomBytes } from "node:crypto";
import { accountToken, door, enc, lacks, mcp, rest, runId, safeFetch, token, vaultUrl, type Reply } from "./_door.ts";
import { asDrawn, connect, discover, REDIRECT, register } from "./_connect.ts";

const owner = records("write");

async function reply(r: Response): Promise<Reply> {
  const text = await r.text();
  let body: any = text;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {}
  return { status: r.status, body, headers: r.headers, text };
}

type As = "owner" | "vault-admin";
const bearer = async (as: As, vault = door().vault) => `Bearer ${as === "owner" ? await accountToken() : await token("admin", vault)}`;
const account = async (method: string, path: string, body?: unknown, as: As = "owner", vault?: string) =>
  reply(await safeFetch(`${door().issuer}${path}`, { method, headers: { authorization: await bearer(as, vault), ...(body === undefined ? {} : { "content-type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body) }));

/** Make a key that reaches only `types`; throws in NO_TYPED_KEYS's words when the door won't. */
async function typedKey(types: string[], can: "read" | "write" = "write", as: As = "owner"): Promise<{ name: string; token: string; body: any }> {
  const name = `claude-${runId("k")}`;
  const r = await account("POST", "/account/keys", { name, vault: door().vault, can, types }, as);
  must(r.status === 201, `no typed keys at this door: POST /account/keys answered ${r.status} ${r.text.slice(0, 160)}`);
  return { name, token: r.body.token, body: r.body };
}

const list = (as: As = "owner", vault = door().vault) => account("GET", `/account/vaults/${enc(vault)}/statements`, undefined, as, vault);
const end = (id: string, as: As = "owner") => account("DELETE", `/account/vaults/${enc(door().vault)}/statements/${enc(id)}`, undefined, as);

interface World {
  R: string;
  J: string;
  word: string;
  r1: string;
  j1: string;
  j1Path: string;
}
let world: Promise<World> | null = null;
/** The owner's vault: a recipe that links to a journal entry, a journal entry that links back, and history on both. */
function theWorld(): Promise<World> {
  world ??= (async () => {
    const [R, J] = [await declareType("recipe"), await declareType("journal")];
    const word = `zq${runId("w")}`;
    const j1Path = `${runId("typed")}/${runId("diary")}`;
    const ok = (x: Reply, what: string) => {
      if (x.status !== 200 && x.status !== 201) throw new Error(`setup: ${what} gave ${x.status} ${x.text.slice(0, 200)}`);
      return x.body;
    };
    const j1 = ok(await owner.make({ types: [J], path: j1Path, body: `a private ${word} entry` }), "j1").id;
    ok(await owner.edit(j1, { body: `a private ${word} entry, edited` }), "j1 edited");
    const r1 = ok(await owner.make({ types: [R], body: `soup, as in [[${j1Path}]]` }), "r1").id;
    ok(await owner.edit(r1, { body: `soup, again, as in [[${j1Path}]]` }), "r1 edited");
    ok(await owner.call("PATCH", `/notes/${j1}`, { links: { add: [{ target: r1, relationship: "mentions" }] }, force: true }), "j1 → r1");
    return { R, J, word, r1, j1, j1Path };
  })();
  return world;
}

describe("setup holds today", () => {
  test("the owner reads the journal entry by id, path and search, its history, and the links between it and the recipe", async () => {
    const w = await theWorld();
    expect((await owner.get(w.j1)).status).toBe(200);
    expect((await owner.get(w.j1Path)).status).toBe(200);
    expect(ids(await owner.list({ search: w.word }))).toEqual([w.j1]);
    expect(JSON.stringify((await owner.call("GET", `/notes/${w.r1}?include_links=true`)).body.links)).toContain(w.j1);
    const versions = await owner.call("GET", `/notes/${w.j1}/versions?limit=50`);
    expect(versions.status).toBe(200);
    expect(versions.body.versions.length).toBeGreaterThan(0);
  });

  test("a key without types is still made, and reaches the whole vault", async () => {
    const name = `whole-${runId("k")}`;
    const r = await account("POST", "/account/keys", { name, vault: door().vault, can: "read" });
    expect(r.status).toBe(201);
    expect(r.body.types).toBeUndefined();
    const w = await theWorld();
    expect((await records({ bearer: r.body.token }).get(w.j1)).status).toBe(200);
  });
});

describe("a key for an AI that reads and adds recipes", () => {
  test("at the REST door it adds and reads recipes, and the journal is as if it didn't exist", async () => {
    const w = await theWorld();
    const key = await typedKey([w.R]);
    expect(key.body.types).toEqual([w.R]);
    const ai = records({ bearer: key.token });

    const made = await ai.make({ types: [w.R], body: "bread" });
    expect(made.status, made.text.slice(0, 200)).toBe(201);
    expect((await ai.get(made.body.id)).status).toBe(200);
    expect((await ai.get(w.r1)).status).toBe(200);
    expect(ids(await ai.list({ type: w.R }))).toEqual([w.r1, made.body.id].sort());

    // A journal record by id or path answers as a missing one does.
    const missing = await ai.get(`${w.j1}x`);
    expect(missing.status).toBe(404);
    expect((await ai.get(w.j1)).status).toBe(404);
    expect((await ai.get(w.j1Path)).status).toBe(404);
    expect((await ai.get(w.j1)).text.replaceAll(w.j1, "<id>")).toBe(missing.text.replaceAll(`${w.j1}x`, "<id>"));
    // Search, the full list, links both ways, counts and the type list.
    expect(ids(await ai.list({ search: w.word }))).toEqual([]);
    expect(ids(await ai.list())).toEqual([w.r1, made.body.id].sort());
    const r1 = await ai.call("GET", `/notes/${w.r1}?include_links=true&include_link_count=true`);
    expect(r1.status).toBe(200);
    expect(JSON.stringify(r1.body.links ?? [])).not.toContain(w.j1);
    expect(r1.body.linkCount).toBe(0);
    const types = await ai.types();
    expect(types.status).toBe(200);
    expect(JSON.stringify(types.body)).not.toContain(w.J);
    const stats = await ai.call("GET", "/vault?include_stats=true");
    expect(stats.status).toBe(200);
    expect(stats.body.stats.totalNotes).toBe(2);
    // History: the journal record's versions are a record that doesn't exist.
    expect((await ai.call("GET", `/notes/${w.j1}/versions?limit=50`)).status).toBe(404);
    expect((await ai.call("GET", `/notes/${w.r1}/versions?limit=50`)).status).toBe(200);
    // A record written as a journal entry and later moved into recipes: its journal-era versions stay hidden (§4.1,
    // history follows the types a version had then).
    const oldWord = `zq${runId("w")}`;
    const moved = (await owner.make({ types: [w.J], body: `a draft with the ${oldWord}` })).body.id;
    expect((await owner.edit(moved, { body: "a recipe now", add: [w.R], remove: [w.J] })).status).toBe(200);
    expect((await ai.get(moved)).status).toBe(200);
    const mv = await ai.call("GET", `/notes/${moved}/versions?limit=50`);
    expect(mv.status).toBe(200);
    // no version records its types yet, so a grant sees none (§4.1); the owner sees the journal-era one
    expect(mv.body).toEqual({ versions: [], total: 0 });
    const ownerVersions = (await owner.call("GET", `/notes/${moved}/versions?limit=50`)).body.versions as { version_ix: number }[];
    expect(ownerVersions.length).toBeGreaterThan(0);
    for (const v of ownerVersions) {
      const one = await ai.call("GET", `/notes/${moved}/versions/${v.version_ix}`);
      expect(one.status).toBe(404);
      expect(one.text).not.toContain(oldWord);
    }
    // It can't write a journal record, nor change or delete one it can't see.
    expect((await ai.make({ types: [w.J], body: "not mine to write" })).status).toBe(403);
    // A record of both types needs create on both (§4.2).
    expect((await ai.make({ types: [w.R, w.J], body: "half mine" })).status).toBe(403);
    expect((await ai.edit(w.j1, { body: "overwritten" })).status).toBe(404);
    expect((await ai.remove(w.j1)).status).toBe(404);
    // Nor slip a journal type onto a recipe.
    expect((await ai.edit(made.body.id, { add: [w.J] })).status).toBe(403);
    // And the owner's journal is as it was.
    expect((await owner.get(w.j1)).body.content).toContain(w.word);
  });

  test("at the MCP door the same: the journal isn't found by search, by id or in the type list", async () => {
    const w = await theWorld();
    const key = await typedKey([w.R]);
    const c = await mcp("read", { bearer: key.token });
    try {
      const found = await c.call<any>("query-notes", { search: w.word });
      expect(JSON.stringify(found)).not.toContain(w.j1);
      const byId = await c.call<any>("query-notes", { id: w.j1 }).catch((e: Error) => ({ error: e.message }));
      expect(JSON.stringify(byId)).not.toContain(w.word);
      // History: no version of a record it can see whose types weren't recorded (none record them yet).
      const hist = await c.call<any>("query-notes", { versions: { note_id: w.r1 } });
      expect(hist).toEqual({ versions: [], total: 0 });
      const hidden = await c.call<any>("query-notes", { versions: { note_id: w.j1 } }).catch((e: Error) => ({ error: e.message }));
      expect(JSON.stringify(hidden)).not.toContain(w.word);
      const tags = await c.call<any>("list-tags", {});
      expect(JSON.stringify(tags)).not.toContain(w.J);
      expect(JSON.stringify(tags)).toContain(w.R);
      const made = await c.call<any>("create-note", { content: "made over MCP", tags: [w.R], path: `${runId("typed")}/${runId("mcp")}` });
      expect(made.id ?? made.note?.id).toBeString();
      // Refused, as a tool error or as an answer that says so (the vault's MCP refuses a tag-limited write in-band).
      const journalPath = `${runId("typed")}/${runId("mcp")}`;
      const refused = await c.call<any>("create-note", { content: "a journal entry", tags: [w.J], path: journalPath }).then((r) => (r?.error ? String(r.error) : "made"), (e: Error) => e.message);
      expect(refused).not.toBe("made");
      expect((await owner.get(journalPath)).status).toBe(404);
    } finally {
      await c.close();
    }
  });

  test("a key that only reads recipes can't add one", async () => {
    const w = await theWorld();
    const key = await typedKey([w.R], "read");
    const ai = records({ bearer: key.token });
    expect((await ai.get(w.r1)).status).toBe(200);
    expect((await ai.make({ types: [w.R], body: "not allowed" })).status).toBe(403);
  });
});

// Found by the R4 door run: without a cursor, a narrow key's list read one page of the whole vault and dropped what
// the key can't see after, so a key whose records sat past others got a short page, or `[]`, and no sign of more.
describe("a typed key's list without a cursor", () => {
  test("finds every record it reaches, past 230 it can't see, oldest first and newest first", async () => {
    const T = await declareType("far");
    const made: string[] = [];
    const make = async () => {
      const r = await owner.make({ types: [T], body: "made up" });
      must(r.status === 201, `setup: a record gave ${r.status}`);
      made.push(r.body.id);
    };
    await make();
    await make();
    const hidden = await rest("write").post("/notes", { notes: Array.from({ length: 230 }, (_, i) => ({ path: `${runId("far")}/h${i}`, content: "hidden" })) });
    must(hidden.status === 201 || hidden.status === 200, `setup: the hidden records gave ${hidden.status} ${hidden.text.slice(0, 200)}`);
    await make();
    await make();
    const ai = records({ bearer: (await typedKey([T], "read")).token });
    for (const sort of ["asc", "desc"]) {
      const r = await ai.call("GET", `/notes?limit=100&sort=${sort}`);
      expect(r.status).toBe(200);
      expect(ids(r), sort).toEqual([...made].sort());
    }
  });
});

describe("who reaches the vault, and ending it", () => {
  test("the list names the key, what it may do, to which types, and when it ends", async () => {
    const w = await theWorld();
    const key = await typedKey([w.R]);
    const r = await list();
    expect(r.status, r.text.slice(0, 200)).toBe(200);
    const row = r.body.grants.find((x: any) => x.id === key.name);
    expect(row).toMatchObject({ id: key.name, origin: "door", state: "in_force", by: "signer", deny: [], event: null });
    expect(row.types).toEqual({ [w.R]: ["read", "create", "update", "delete"] });
    expect(Date.parse(row.expires_at)).toBeGreaterThan(Date.now());
    // A read-only key reads as read alone.
    const reader = await typedKey([w.R], "read");
    const again = await list();
    expect(again.body.grants.find((x: any) => x.id === reader.name).types).toEqual({ [w.R]: ["read"] });
  });

  // T-292 G6: the box's tag-change guard read only hub keys limited to tags, so a type a key reached through its
  // grant could be renamed or deleted under it with no warning. Fixed in packages/vault src/tag-change-guard.ts.
  test("renaming or deleting a type a key reaches is refused without force, naming the key, until the key ends", async () => {
    const T = await declareType("guarded");
    const key = await typedKey([T], "read");
    const admin = rest("admin");
    for (const [what, r] of [
      ["renaming", await admin.post(`/types/${enc(T)}/rename`, { new_name: `${T}x` })],
      ["deleting", await admin.del(`/types/${enc(T)}`)],
    ] as const) {
      expect(r.status, `${what} the key's type: ${r.text.slice(0, 200)}`).toBe(409);
      expect(r.body.error_type).toBe("tag_in_use");
      expect(r.text).toContain(key.name);
      must(!r.text.includes(key.token), `${what}: the refusal carries the key's secret`);
    }
    expect((await end(key.name)).status).toBe(200);
    const after = await admin.post(`/types/${enc(T)}/rename`, { new_name: `${T}x` });
    expect(after.status, after.text.slice(0, 200)).toBe(200);
  });

  test("ending it in the list fails its next request, at REST and at MCP, and the row says so", async () => {
    const w = await theWorld();
    const key = await typedKey([w.R]);
    const ai = records({ bearer: key.token });
    expect((await ai.get(w.r1)).status).toBe(200);
    const c = await mcp("read", { bearer: key.token });
    const ended = await end(key.name);
    expect(ended.status, ended.text.slice(0, 200)).toBe(200);
    expect((await ai.get(w.r1)).status).toBe(401);
    const after = await c.call<any>("query-notes", { id: w.r1 }).then(() => "answered", (e: Error) => e.message);
    expect(after).not.toBe("answered");
    await c.close().catch(() => {});
    const row = (await list()).body.grants.find((x: any) => x.id === key.name);
    expect(row.state).toBe("revoked");
    // the vault itself holds it ended, so a request that reaches the vault some other way is refused too
    const kept = await rest("admin").get(`/grants/${enc(key.name)}`);
    expect(kept.status).toBe(200);
    expect(kept.body.state).toBe("revoked");
  });

  test("the vault's own admin credential makes, lists and ends keys for that vault, and no other", async () => {
    const w = await theWorld();
    // An app reaches its hubs from its own origin: these bearer-only routes answer any origin, without credentials.
    for (const path of ["/account/keys", `/account/vaults/${enc(door().vault)}/statements`]) {
      const pre = await safeFetch(`${door().issuer}${path}`, { method: "OPTIONS", headers: { origin: "https://app.example", "access-control-request-method": "POST", "access-control-request-headers": "authorization, content-type" } });
      expect(pre.status).toBeLessThan(300);
      expect(pre.headers.get("access-control-allow-origin")).toBe("*");
      expect(pre.headers.get("access-control-allow-credentials")).not.toBe("true");
    }
    const key = await typedKey([w.R], "write", "vault-admin");
    const ai = records({ bearer: key.token });
    expect((await ai.get(w.r1)).status).toBe(200);
    const mine = await list("vault-admin");
    expect(mine.status).toBe(200);
    expect(mine.headers.get("access-control-allow-origin")).toBe("*");
    expect(mine.body.grants.some((x: any) => x.id === key.name)).toBe(true);
    // Another vault's list, a key for another vault, and the owner's whole key list stay the owner's.
    const other = door().otherVault;
    expect((await account("GET", `/account/vaults/${enc(other)}/statements`, undefined, "vault-admin")).status).toBe(403);
    expect((await account("POST", "/account/keys", { name: `x-${runId("k")}`, vault: other, can: "read", types: [w.R] }, "vault-admin")).status).toBe(403);
    expect((await account("GET", "/account/keys", undefined, "vault-admin")).status).toBe(403);
    // writing on behalf of others is the owner's to allow (§6.1)
    expect((await account("POST", "/account/keys", { name: `x-${runId("k")}`, vault: door().vault, can: "write", on_behalf_of: true }, "vault-admin")).status).toBe(403);
    // a key that reaches more than this vault is listed, and only the owner ends it
    const both = `both-${runId("k")}`;
    expect((await account("POST", "/account/keys", { name: both, vaults: { [door().vault]: "read", [other]: "read" } })).status).toBe(201);
    expect((await list("vault-admin")).body.grants.some((x: any) => x.id === both)).toBe(true);
    expect((await end(both, "vault-admin")).status).toBe(403);
    expect((await end(both)).status).toBe(200);
    expect((await end(key.name, "vault-admin")).status).toBe(200);
    expect((await ai.get(w.r1)).status).toBe(401);
  });

  test("a typed key is refused where it can't hold: an export key, no types, or a name that can't be a type", async () => {
    const w = await theWorld();
    await typedKey([w.R]);
    const mint = (body: Record<string, unknown>) => account("POST", "/account/keys", { name: `bad-${runId("k")}`, vault: door().vault, ...body });
    expect((await mint({ can: "export", types: [w.R] })).status).toBe(400);
    expect((await mint({ can: "write", types: [] })).status).toBe(400);
    expect((await mint({ can: "write", types: ["has space"] })).status).toBe(400);
    expect((await mint({ can: "write", types: [w.R], on_behalf_of: true })).status).toBe(400);
  });

  test("ending it closes its live socket, and a file ticket it was given is spent no more", async () => {
    const w = await theWorld();
    const key = await typedKey([w.R]);
    // the live socket, subscribed to recipes
    const frames: any[] = [];
    let closed = false;
    const ws = new WebSocket(`${vaultUrl().replace(/^http/, "ws")}/api/subscribe?tag=${enc(w.R)}`);
    const shut = new Promise<void>((resolve) => ws.addEventListener("close", () => { closed = true; resolve(); }));
    await new Promise<void>((resolve, reject) => { ws.addEventListener("open", () => resolve()); ws.addEventListener("error", () => reject(new Error("socket error"))); });
    ws.addEventListener("message", (e) => { try { frames.push(JSON.parse(String(e.data))); } catch { frames.push(e.data); } });
    ws.send(JSON.stringify({ type: "auth", token: key.token }));
    for (let i = 0; i < 50 && !frames.length; i++) await Bun.sleep(100);
    expect(frames.length, "the socket answered its subscription").toBeGreaterThan(0);
    expect(closed).toBe(false);
    // a ticket to upload a file to a recipe, minted over MCP
    const c = await mcp("read", { bearer: key.token });
    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...randomBytes(512)]);
    const ticket = await c.call<any>("request-attachment-upload", { note: w.r1, filename: "soup.png", mime_type: "image/png", size_bytes: bytes.length });
    await c.close();
    const url = String(Object.values(ticket).find((v) => typeof v === "string" && /\/tickets\//.test(v)) ?? "");
    expect(url, JSON.stringify(ticket).slice(0, 200)).toContain("/tickets/");

    expect((await end(key.name)).status).toBe(200);
    await Promise.race([shut, Bun.sleep(5000)]);
    expect(closed, "the socket closed when its grant ended").toBe(true);
    const before = frames.length;
    expect((await owner.make({ types: [w.R], body: "made after the end" })).status).toBe(201);
    await Bun.sleep(300);
    expect(frames.length).toBe(before);
    const spent = await safeFetch(url, { method: ticket.method ?? "PUT", headers: { "content-type": "image/png" }, body: bytes });
    expect(spent.status).toBe(404);

    // Ending a grant directly at the vault (DELETE /api/grants/:id, without hub jti revocation) closes its live socket too.
    const key2 = await typedKey([w.R]);
    const frames2: any[] = [];
    let closed2 = false;
    const ws2 = new WebSocket(`${vaultUrl().replace(/^http/, "ws")}/api/subscribe?tag=${enc(w.R)}`);
    try {
      const shut2 = new Promise<void>((resolve) => ws2.addEventListener("close", () => { closed2 = true; resolve(); }));
      await new Promise<void>((resolve, reject) => { ws2.addEventListener("open", () => resolve()); ws2.addEventListener("error", () => reject(new Error("socket error"))); });
      ws2.addEventListener("message", (e) => { try { frames2.push(JSON.parse(String(e.data))); } catch { frames2.push(e.data); } });
      ws2.send(JSON.stringify({ type: "auth", token: key2.token }));
      for (let i = 0; i < 50 && !frames2.length; i++) await Bun.sleep(100);
      expect(frames2.length, "the second socket answered its subscription").toBeGreaterThan(0);
      expect(closed2).toBe(false);
      expect((await rest("admin").del(`/grants/${enc(key2.name)}`)).status).toBe(200);
      await Promise.race([shut2, Bun.sleep(2500)]);
      expect(closed2, "the socket closed when its grant ended directly at the vault").toBe(true);
    } finally {
      ws2.close();
      await end(key2.name).catch(() => {});
    }
  });

  // A door with no consent screen (the personal door's owner signs in with a key: `oauth-approval` in deliberate.json)
  // connects no app by OAuth, so there is no such row to end there.
  test.skipIf(lacks("oauth-approval"))("an app connected by OAuth is a row by the name it registered, and End stops it: its token and its refresh", async () => {
    const appName = `Door OAuth app ${runId("a")}`;
    const app = await connect({ appName });
    const reach = (bearer: string) => safeFetch(`${vaultUrl()}/api/vault`, { headers: { authorization: `Bearer ${bearer}` } });
    expect((await reach(app.access)).status).toBe(200);
    // as a connected app does: its token refreshed once, so an older access token is still alive beside the new one
    const rotated = await safeFetch(app.tokenEndpoint, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: app.refresh!, client_id: app.clientId }) });
    expect(rotated.status).toBe(200);
    const next = await rotated.json();
    expect((await reach(next.access_token)).status).toBe(200);
    const row = (await list()).body.grants.find((x: any) => x.app === appName && x.state === "in_force");
    expect(row, "the app's row").toBeTruthy();
    expect(row.types).toEqual({ "*": ["read", "create", "update", "delete"] });
    expect((await end(row.id)).status).toBe(200);
    expect((await reach(next.access_token)).status).toBe(401);
    expect((await reach(app.access)).status, "the older access token, still in its time").toBe(401);
    const refreshed = await safeFetch(app.tokenEndpoint, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: next.refresh_token, client_id: app.clientId }) });
    expect(refreshed.status, "a refresh after End").toBeGreaterThanOrEqual(400);
  });

  test("every credential that reaches the vault is a row in the list: an app key shows as a grant the door vouches for", async () => {
    // Moved from door-v1/grant.test.ts, which held it red until this list existed.
    const name = `door-app-${runId("k")}`;
    const made = await account("POST", "/account/keys", { name, vault: door().vault, can: "write" });
    expect(made.status).toBe(201);
    const list = await statements();
    expect(list.status).toBe(200);
    const row = list.body.grants.find((x: any) => x.id === name);
    expect(row).toMatchObject({ origin: "door", state: "in_force" });
    expect(row.types).toEqual({ "*": ["read", "create", "update", "delete"] });
    // A door grant has no signed event: the row says `event: null` (§7.1).
    expect(row.event ?? null).toBeNull();
    // Signed statements are a later slice: filing one is still refused as before.
    expect((await account("POST", `/account/vaults/${enc(door().vault)}/statements`, { event: {} })).status).toBe(405);
  });

  test("a key made for an AI says so: kind agent in the list and in its writes; an app key stays an app", async () => {
    // One list (T-476): the app lists your AIs and agents first, then people, then apps, by the hub's `kind`.
    const ai = `door-ai-${runId("k")}`;
    const made = await account("POST", "/account/keys", { name: ai, vault: door().vault, can: "write", kind: "agent" });
    expect(made.status, made.text.slice(0, 200)).toBe(201);
    expect(made.body.kind).toBe("agent");
    const app = `door-app-${runId("k")}`;
    expect((await account("POST", "/account/keys", { name: app, vault: door().vault, can: "read" })).body.kind ?? "app").toBe("app");
    const rows = (await list()).body.grants as { id: string; kind: string }[];
    expect(rows.find((r) => r.id === ai)?.kind).toBe("agent");
    expect(rows.find((r) => r.id === app)?.kind).toBe("app");
    // its token's write stamp names its kind, so a vault's history can say an AI wrote it
    const claim = JSON.parse(Buffer.from(String(made.body.token).split(".")[1]!, "base64url").toString());
    expect(claim.key).toEqual({ name: ai, kind: "agent" });
    // a key for several vaults (the account door's) says so too
    const multi = `door-ai-multi-${runId("k")}`;
    const several = await account("POST", "/account/keys", { name: multi, vaults: { [door().vault]: "read", [door().otherVault]: "read" }, kind: "agent" });
    expect(several.status, several.text.slice(0, 200)).toBe(201);
    expect(several.body.kind).toBe("agent");
    expect(((await list()).body.grants as { id: string; kind: string }[]).find((r) => r.id === multi)?.kind).toBe("agent");
    // anything else is refused, never read as an app
    expect((await account("POST", "/account/keys", { name: `door-x-${runId("k")}`, vault: door().vault, can: "read", kind: "person" })).status).toBe(400);
  });
});

// BYOP slice 1: the same grant, asked for by an app at consent. The app names the types it needs in the authorize
// request (`types`, space-separated, beside `scope=vault:read vault:write`); the page shows them, the person may untick
// some or leave the app at read, and Allow files a door grant exactly as a typed key does. `GET /api/vault` tells the
// caller what it was given (`grant`, spec §7.1), so an app never has to guess.
const form = (url: string, body: Record<string, string>) =>
  safeFetch(url, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(body) });
const about = async (bearer: string) => reply(await safeFetch(`${vaultUrl()}/api/vault`, { headers: { authorization: `Bearer ${bearer}` } }));
const ALL = ["read", "create", "update", "delete"];

/** The consent page an app would be shown for this ask: its status and its words (or where it was sent instead). */
async function consentPage(ask: { clientId: string; types?: string; scope?: string; verifier?: string }): Promise<{ status: number; location: string | null; html: string; cache: string | null; params: Record<string, string>; authorize: string }> {
  const d = door();
  if (d.signIn.how !== "cookie") throw new Error("consentPage: this door has no consent page");
  const { as } = await discover();
  const params: Record<string, string> = {
    client_id: ask.clientId,
    redirect_uri: REDIRECT,
    response_type: "code",
    code_challenge: createHash("sha256").update(ask.verifier ?? randomBytes(32).toString("base64url")).digest("base64url"),
    code_challenge_method: "S256",
    scope: ask.scope ?? `vault:${d.vault}:read vault:${d.vault}:write`,
    ...(ask.types === undefined ? {} : { types: ask.types }),
  };
  const r = await safeFetch(`${as.authorization_endpoint}?${new URLSearchParams(params)}`, { redirect: "manual", headers: { cookie: d.signIn.cookie } });
  return { status: r.status, location: r.headers.get("location"), html: await r.text(), cache: r.headers.get("cache-control"), params, authorize: as.authorization_endpoint };
}

describe("GET /api/vault says what the caller was given", () => {
  test("a typed key reads its own grant: its id, its types, no denies, its end; nothing of anyone else's", async () => {
    const w = await theWorld();
    const mine = await typedKey([w.R], "read");
    const theirs = await typedKey([w.J]);
    const r = await about(mine.token);
    expect(r.status).toBe(200);
    expect(r.body.grant).toEqual({ id: mine.name, types: { [w.R]: ["read"] }, deny: [], expires_at: expect.any(String) });
    expect(Date.parse(r.body.grant.expires_at)).toBeGreaterThan(Date.now());
    expect(r.text).not.toContain(theirs.name);
    expect(r.text).not.toContain(w.J);
  });

  test("a whole-vault credential has no `grant`: the owner's, and a key made without types", async () => {
    const admin = await rest("admin").get("/vault");
    expect(admin.status).toBe(200);
    expect("grant" in admin.body).toBe(false);
    const whole = await account("POST", "/account/keys", { name: `whole-${runId("k")}`, vault: door().vault, can: "write" });
    expect("grant" in (await about(whole.body.token)).body).toBe(false);
  });
});

describe.skipIf(lacks("oauth-approval"))("an app that asks for some types at consent", () => {
  test("reaches those types and nothing else, before and after a refresh; the list names it; ending it stops it", async () => {
    const w = await theWorld();
    const appName = `Recipe box ${runId("a")}`;
    const app = await connect({ appName, types: [w.R], asDrawn: true });
    expect(app.scope.split(" ").sort()).toEqual([`vault:${door().vault}:read`, `vault:${door().vault}:write`]);
    const check = async (bearer: string) => {
      const ai = records({ bearer });
      expect((await ai.get(w.r1)).status).toBe(200);
      expect((await ai.make({ types: [w.R], body: "from the app" })).status).toBe(201);
      expect((await ai.get(w.j1)).status).toBe(404);
      expect(ids(await ai.list({ search: w.word }))).toEqual([]);
      expect((await ai.make({ types: [w.J], body: "not mine to write" })).status).toBeGreaterThanOrEqual(400);
      const v = await about(bearer);
      expect(v.body.grant.types).toEqual({ [w.R]: ALL });
      return v.body.grant.id as string;
    };
    const id = await check(app.access);
    const next = await form(app.tokenEndpoint, { grant_type: "refresh_token", refresh_token: app.refresh!, client_id: app.clientId });
    expect(next.status).toBe(200);
    const rotated: any = await next.json();
    // the same grant, never a second one
    expect(await check(rotated.access_token)).toBe(id);
    const rows = (await list()).body.grants.filter((x: any) => x.app === appName);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id, origin: "door", state: "in_force", types: { [w.R]: ALL } });
    expect((await rest("admin").get("/grants")).body.grants.filter((g: any) => g.id === id)).toHaveLength(1);

    expect((await end(id)).status).toBe(200);
    expect((await about(rotated.access_token)).status).toBe(401);
    expect((await rest("admin").get(`/grants/${enc(id)}`)).body.state).toBe("revoked");
    const after = await form(app.tokenEndpoint, { grant_type: "refresh_token", refresh_token: rotated.refresh_token, client_id: app.clientId });
    expect(after.status).toBe(400);
    expect((await after.json()).error).toBe("invalid_grant");
  });

  test("the page shows the types; the person may untick one and leave the app at read, and never give more than was asked", async () => {
    const w = await theWorld();
    const d = door();
    const read = `vault:${d.vault}:read`;
    const { as } = await discover();
    const clientId = await register(as.registration_endpoint, `Two types ${runId("a")}`);
    const page = await consentPage({ clientId, types: `${w.R} ${w.J}` });
    expect(page.status).toBe(200);
    for (const t of [w.R, w.J]) expect(page.html).toMatch(new RegExp(`<input[^>]*name="granted_type"[^>]*value="${t}"[^>]*checked`));

    const app = await connect({ appName: "", clientId, types: [w.R, w.J], form: { granted_scope_present: "1", granted_scope: read, granted_type: w.R } });
    expect(app.scope).toBe(read);
    const given = await about(app.access);
    expect(given.body.grant.types).toEqual({ [w.R]: ["read"] });
    const ai = records({ bearer: app.access });
    expect((await ai.get(w.r1)).status).toBe(200);
    expect((await ai.make({ types: [w.R], body: "read only" })).status).toBe(403);
    expect((await ai.get(w.j1)).status).toBe(404);

    // Nothing ticked, or a type it never asked for: the page comes back, and nothing new reaches the vault.
    const before = (await list()).body.grants.length;
    const refused = async (types: string[]) => {
      if (d.signIn.how !== "cookie") throw new Error("no session");
      const again = await consentPage({ clientId, types: w.R });
      const csrf = again.html.match(/name="__csrf"\s+value="([^"]+)"/)![1]!;
      const body = new URLSearchParams({ ...again.params, __action: "consent", __csrf: csrf, approve: "yes", granted_scope_present: "1", granted_scope: read });
      for (const t of types) body.append("granted_type", t);
      return safeFetch(again.authorize, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", cookie: d.signIn.cookie }, body });
    };
    for (const types of [[], [w.R, w.J]]) {
      const r = await refused(types);
      expect(r.headers.get("location") ?? "", `granted_type=${types.join(",")}`).not.toContain("code=");
    }
    expect((await list()).body.grants.length).toBe(before);
  });

  test("a held app is asked again every time it asks: no page skipped, no grant filed unseen, and a wider ask is a new Allow", async () => {
    const w = await theWorld();
    const appName = `Asks again ${runId("a")}`;
    const app = await connect({ appName, types: [w.R], asDrawn: true });
    const grants = async () => (await rest("admin").get("/grants")).body.grants.map((g: any) => `${g.id} ${g.state}`).sort();
    const before = await grants();
    for (const types of [w.R, undefined, `${w.R} ${w.J}`]) {
      const page = await consentPage({ clientId: app.clientId, ...(types === undefined ? {} : { types }) });
      expect(page.status, `asking ${types ?? "for the whole vault"}`).toBe(200);
      expect(page.html).toContain('value="consent"');
    }
    expect(await grants()).toEqual(before);
    expect((await about(app.access)).status).toBe(200);
  });

  test("narrowing an app that had the whole vault ends what it had: its old token and its remembered consent", async () => {
    const w = await theWorld();
    const appName = `Was whole ${runId("a")}`;
    const whole = await connect({ appName });
    expect((await records({ bearer: whole.access }).get(w.j1)).status).toBe(200);
    expect("grant" in (await about(whole.access)).body, "an app that asks for no types is whole-vault, as before").toBe(false);
    const held = await connect({ appName, clientId: whole.clientId, types: [w.R], asDrawn: true });
    expect((await about(whole.access)).status).toBe(401);
    const old = await form(whole.tokenEndpoint, { grant_type: "refresh_token", refresh_token: whole.refresh!, client_id: whole.clientId });
    expect(old.status).toBe(400);
    expect((await consentPage({ clientId: whole.clientId })).status, "the whole vault again is a page, not a skip").toBe(200);
    expect((await about(held.access)).status).toBe(200);
  });

  test("an ask the door can't hold is refused, never widened: no types, a bad name, admin, or the whole account", async () => {
    const w = await theWorld();
    const { as } = await discover();
    const clientId = await register(as.registration_endpoint, `Bad asks ${runId("a")}`);
    const v = door().vault;
    for (const [what, ask] of [
      ["an empty list", { types: "" }],
      ["*", { types: "*" }],
      ["a type twice", { types: `${w.R} ${w.R}` }],
      ["the root of the built-in types", { types: "parachute" }],
      ["with admin", { types: w.R, scope: `vault:${v}:read vault:${v}:admin` }],
      ["with the account", { types: w.R, scope: "account:vaults" }],
      ["with no vault access", { types: w.R, scope: "" }],
    ] as const) {
      const r = await consentPage({ clientId, ...ask });
      expect(r.status, what).toBe(302);
      const back = new URL(r.location!);
      expect(`${back.origin}${back.pathname}`, what).toBe(REDIRECT);
      expect(back.searchParams.get("error"), what).toMatch(/^invalid_(request|scope)$/);
    }
  });
});

// The other half of §7.3's "the consent screen offers types": Claude and ChatGPT ask for the vault and never name a type,
// so the person does. "Only some types" on the page brings it back with the vault's types to pick from, and Allow files
// the same door grant as above. Left alone, the app gets the whole vault, as before.
describe.skipIf(door().kind !== "box" || lacks("oauth-approval"))("an app that names no types, as Claude and ChatGPT don't, held to some by the person", () => {
  /** What a browser posts for this page, with `change` made to it, and where that leads. */
  const press = async (html: string, authorize: string, change: (f: URLSearchParams) => void) => {
    const d = door();
    if (d.signIn.how !== "cookie") throw new Error("no session");
    const body = new URLSearchParams(asDrawn(html));
    change(body);
    const r = await safeFetch(authorize, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", origin: d.issuer, cookie: `${d.signIn.cookie}; parachute_hub_csrf=${body.get("__csrf")}` }, body });
    return { status: r.status, html: await r.text(), location: r.headers.get("location") ?? "" };
  };
  /** Connect as Claude does (no `types`); the person ticks "Only some types", then `pick`. */
  const connectHeld = async (pick: string[], level?: "read") => {
    const d = door();
    const { as } = await discover();
    const appName = `Claude ${runId("a")}`;
    const clientId = await register(as.registration_endpoint, appName);
    const verifier = randomBytes(32).toString("base64url");
    const params = { client_id: clientId, redirect_uri: REDIRECT, response_type: "code", code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256", scope: `vault:${d.vault}:read vault:${d.vault}:write`, resource: `${vaultUrl()}/mcp` };
    if (d.signIn.how !== "cookie") throw new Error("no session");
    const page = await safeFetch(`${as.authorization_endpoint}?${new URLSearchParams(params)}`, { redirect: "manual", headers: { cookie: d.signIn.cookie } });
    const first = await page.text();
    expect(first).toContain('name="only_types"');
    const second = await press(first, as.authorization_endpoint, (f) => {
      f.set("only_types", "1");
      if (level === "read") (f.delete("granted_scope"), f.append("granted_scope", `vault:${d.vault}:read`));
    });
    expect(second.location, "nothing is granted before the types are picked").toBe("");
    const done = await press(second.html, as.authorization_endpoint, (f) => pick.forEach((t) => f.append("granted_type", t)));
    const code = new URL(done.location).searchParams.get("code")!;
    const got = await form(as.token_endpoint, { grant_type: "authorization_code", code, client_id: clientId, redirect_uri: REDIRECT, code_verifier: verifier });
    expect(got.status).toBe(200);
    return { appName, clientId, picker: second.html, tokenEndpoint: as.token_endpoint as string, ...((await got.json()) as { access_token: string; refresh_token: string; scope: string }) };
  };

  test("it reads and writes the picked type over MCP and REST, and the rest isn't there to read, change, make or list; ending it stops it", async () => {
    const w = await theWorld();
    const app = await connectHeld([w.R]);
    for (const t of [w.R, w.J]) expect(app.picker).toMatch(new RegExp(`<input[^>]*name="granted_type"[^>]*value="${t}" />`)); // offered, unticked
    const check = async (bearer: string) => {
      const c = await mcp("read", { bearer });
      try {
        expect(JSON.stringify(await c.call("query-records", { id: w.r1 }))).toContain(w.r1);
        const said = async (tool: string, args: Record<string, unknown>) => JSON.stringify(await c.call<any>(tool, args).catch((e: Error) => ({ error: e.message })));
        for (const args of [{ id: w.j1 }, { search: w.word }, { type: w.J }]) expect(await said("query-records", args), JSON.stringify(args)).not.toContain(w.word === (args as any).search ? w.j1 : `a private`);
        expect(await said("list-types", {})).not.toContain(w.J);
        expect(await said("create-record", { types: [w.R], body: "from Claude" })).toContain('"id"');
        const at = `${runId("typed")}/${runId("claude")}`;
        await said("create-record", { types: [w.J], path: at, body: "not mine to write" });
        expect((await owner.get(at)).status).toBe(404);
        await said("update-record", { id: w.j1, body: "overwritten", force: true });
        await said("delete-record", { id: w.j1 });
        expect((await owner.get(w.j1)).body.body ?? (await owner.get(w.j1)).body.content).toContain(w.word);
      } finally {
        await c.close();
      }
      const ai = records({ bearer });
      expect((await ai.get(w.r1)).status).toBe(200);
      expect((await ai.get(w.j1)).status).toBe(404);
      expect((await ai.make({ types: [w.J], body: "not mine to write" })).status).toBeGreaterThanOrEqual(400);
    };
    await check(app.access_token);
    const next = await form(app.tokenEndpoint, { grant_type: "refresh_token", refresh_token: app.refresh_token, client_id: app.clientId });
    expect(next.status).toBe(200);
    const rotated: any = await next.json();
    await check(rotated.access_token);

    const [row] = (await list()).body.grants.filter((x: any) => x.app === app.appName);
    expect(row).toMatchObject({ state: "in_force", types: { [w.R]: ALL } });
    expect((await end(row.id)).status).toBe(200);
    expect((await about(rotated.access_token)).status).toBe(401);
    expect((await form(app.tokenEndpoint, { grant_type: "refresh_token", refresh_token: rotated.refresh_token, client_id: app.clientId })).status).toBe(400);
  });

  test("left at read, its tool list has no tool that writes, and it can't", async () => {
    const w = await theWorld();
    const app = await connectHeld([w.R], "read");
    expect(app.scope).toBe(`vault:${door().vault}:read`);
    const c = await mcp("read", { bearer: app.access_token });
    try {
      const names = (await c.tools()).map((t) => t.name);
      expect(names).toContain("query-records");
      for (const t of ["create-record", "update-record", "delete-record"]) expect(names).not.toContain(t);
    } finally {
      await c.close();
    }
    expect((await records({ bearer: app.access_token }).make({ types: [w.R], body: "read only" })).status).toBe(403);
  });
});

describe.skipIf(lacks("oauth-approval"))("a vault of its own, made at Allow", () => {
  const post = async (page: Awaited<ReturnType<typeof consentPage>>, fields: Record<string, string>) => {
    const d = door();
    if (d.signIn.how !== "cookie") throw new Error("no session");
    const csrf = page.html.match(/name="__csrf"\s+value="([^"]+)"/)![1]!;
    return safeFetch(page.authorize, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie: d.signIn.cookie },
      body: new URLSearchParams({ ...page.params, __action: "consent", __csrf: csrf, approve: "yes", vault_pick: ":new:", ...fields }),
    });
  };
  const vaults = async () => ((await account("GET", "/account/vaults")).body.vaults as { name: string }[]).map((v) => v.name).sort();

  test("the page offers it; Allow makes an empty vault and gives the app that one; a name in use or not a name makes nothing", async () => {
    const { as } = await discover();
    const appName = `Garden ${runId("a")}`;
    const clientId = await register(as.registration_endpoint, appName);
    const name = `own-${runId("v")}`;
    const verifier = randomBytes(32).toString("base64url");
    const ask = async () => {
      const page = await consentPage({ clientId, scope: "vault:read vault:write" });
      page.params.code_challenge = createHash("sha256").update(verifier).digest("base64url");
      return page;
    };
    const page = await ask();
    expect(page.status).toBe(200);
    expect(page.html).toMatch(/<input[^>]*name="vault_pick"[^>]*value=":new:"/);

    const before = await vaults();
    for (const bad of [door().vault, "Not A Name", "admin", ""]) {
      const r = await post(await ask(), { new_vault: bad, granted_scope_present: "1", granted_scope: "vault:read" });
      expect(r.headers.get("location"), `new_vault=${bad}`).toBeNull();
      // the page itself, with why, and as the person left it
      expect(r.status).toBe(400);
      const again = await r.text();
      expect(again).toContain('role="alert"');
      expect(again).toMatch(new RegExp(`<input[^>]*name="new_vault"[^>]*value="${bad}"`));
      expect(again).toMatch(/<input[^>]*name="granted_scope"[^>]*value="vault:read"[^>]*checked/);
      expect(again).not.toMatch(/<input[^>]*name="granted_scope"[^>]*value="vault:write"[^>]*checked/);
    }
    expect(await vaults()).toEqual(before);

    try {
      const r = await post(await ask(), { new_vault: name });
      expect(r.status, (await r.clone().text()).slice(0, 300)).toBe(302);
      const back = new URL(r.headers.get("location")!);
      const tok = await form(as.token_endpoint, { grant_type: "authorization_code", code: back.searchParams.get("code")!, client_id: clientId, redirect_uri: REDIRECT, code_verifier: verifier });
      expect(tok.status).toBe(200);
      const body: any = await tok.json();
      expect(body.vault).toBe(name);
      expect(body.scope.split(" ").sort()).toEqual([`vault:${name}:read`, `vault:${name}:write`]);
      expect(await vaults()).toEqual([...before, name].sort());
      const first = await safeFetch(`${vaultUrl(name)}/api/notes`, { method: "POST", headers: { authorization: `Bearer ${body.access_token}`, "content-type": "application/json" }, body: JSON.stringify({ content: "the first one" }) });
      expect(first.status).toBe(201);
      expect((await about(body.access_token)).status, "and no other vault").toBeGreaterThanOrEqual(401);
      // a second app can't take that vault by naming it
      const other = await register(as.registration_endpoint, `Other ${runId("a")}`);
      const theirs = await post(await consentPage({ clientId: other, scope: "vault:read vault:write" }), { new_vault: name });
      expect(theirs.headers.get("location") ?? "").not.toContain("code=");
    } finally {
      await account("DELETE", `/account/vaults/${enc(name)}`, { confirm: name });
    }
  });

  test("an app that asks for types gets a grant in the vault made for it, and pressing Allow twice is the same vault; asked anew, its name is taken", async () => {
    const { as } = await discover();
    const clientId = await register(as.registration_endpoint, `Held garden ${runId("a")}`);
    const name = `own-${runId("v")}`;
    const before = await vaults();
    const verifier = randomBytes(32).toString("base64url");
    const d = door();
    if (d.signIn.how !== "cookie") throw new Error("no session");
    const cookie = d.signIn.cookie;
    const ask = { clientId, scope: "vault:read vault:write", types: "plant recipe", verifier };
    /** What a browser sends when the person names a new vault on this page and presses Allow, `types` left ticked. */
    const filled = (html: string, types: string[]) => {
      const body = new URLSearchParams(asDrawn(html));
      body.set("vault_pick", ":new:");
      body.set("new_vault", name);
      body.delete("granted_type");
      for (const t of types) body.append("granted_type", t);
      return body;
    };
    const press = async (to: string, body: URLSearchParams) =>
      safeFetch(to, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", origin: d.issuer, cookie: `${cookie}; parachute_hub_csrf=${body.get("__csrf")}` }, body });
    try {
      const page = await consentPage(ask);
      expect(page.status).toBe(200);
      const body = filled(page.html, ["plant"]);
      // the very same page, pressed twice: one answer, given twice
      const [one, two] = [await press(page.authorize, body), await press(page.authorize, body)];
      expect([one.status, two.status]).toEqual([302, 302]);
      expect(two.headers.get("location")).toBe(one.headers.get("location"));
      // the same page with more ticked is another Allow; and so is a page drawn for the very same address, which the app writes
      const more = await press(page.authorize, filled(page.html, ["plant", "recipe"]));
      expect(more.status, "more ticked").toBe(400);
      const replayed = await consentPage(ask);
      expect(replayed.params).toEqual(page.params);
      const r = await press(replayed.authorize, filled(replayed.html, ["plant"]));
      expect(r.status, `the same address again: ${r.headers.get("location")}`).toBe(400);
      // no browser may keep a page and show it for another ask
      for (const drawn of [page.cache, replayed.cache, more.headers.get("cache-control")]) expect(drawn).toBe("no-store");
      const code = new URL(one.headers.get("location")!).searchParams.get("code")!;
      const tok = await form(as.token_endpoint, { grant_type: "authorization_code", code, client_id: clientId, redirect_uri: REDIRECT, code_verifier: verifier });
      expect(tok.status).toBe(200);
      const got: any = await tok.json();
      const v = await reply(await safeFetch(`${vaultUrl(name)}/api/vault`, { headers: { authorization: `Bearer ${got.access_token}` } }));
      expect(v.status).toBe(200);
      expect(v.body.grant.types).toEqual({ plant: ALL });
      // once the app has used it, that page gives nothing more
      const spent = await press(page.authorize, body);
      expect(spent.status, `used already: ${spent.headers.get("location")}`).toBe(400);
      expect(await vaults()).toEqual([...before, name].sort());
      // the app asks again: that vault isn't new any more, so naming it for a new one opens nothing
      const anew = await post(await consentPage({ clientId, scope: "vault:read vault:write", types: "plant" }), { new_vault: name, granted_type: "plant" });
      expect(anew.status, `${anew.headers.get("location")}`).toBe(400);
      // an ask for a new vault that fails never turns into the vault of that name the app has already
      const failed = await post(await consentPage({ clientId, scope: "vault:read vault:write", types: "plant" }), { new_vault: name });
      expect(failed.status).toBe(400);
      const again = await failed.text();
      expect(again).toMatch(/<input[^>]*name="vault_pick"[^>]*value=":new:"[^>]*checked/);
      expect(again).not.toMatch(new RegExp(`<input[^>]*name="vault_pick"[^>]*value="${name}"[^>]*checked`));
    } finally {
      await account("DELETE", `/account/vaults/${enc(name)}`, { confirm: name });
    }
  });

  test("on a vault that is there, too, a page is good for one answer: Allow twice gives one, and a page denied gives none", async () => {
    const { as } = await discover();
    const clientId = await register(as.registration_endpoint, `Twice garden ${runId("a")}`);
    const vault = door().vault;
    const reaching = async () => ((await account("GET", `/account/vaults/${enc(vault)}/statements`)).body.grants as { client?: string | null }[]).filter((g) => g.client === clientId);
    const verifier = randomBytes(32).toString("base64url");
    const ask = { clientId, scope: "vault:read vault:write", types: "plant", verifier };
    const drawn = (html: string) => ({ ...Object.fromEntries(asDrawn(html)), vault_pick: vault, granted_type: "plant" });

    const denied = await consentPage(ask);
    const no = await post(denied, { ...drawn(denied.html), approve: "no" });
    expect(new URL(no.headers.get("location")!).searchParams.get("error")).toBe("access_denied");
    const after = await post(denied, { ...drawn(denied.html), approve: "yes" });
    expect(after.status, `${after.headers.get("location")}`).toBe(400);
    expect(await reaching()).toEqual([]);

    const page = await consentPage(ask);
    const [one, two] = await Promise.all([post(page, drawn(page.html)), post(page, drawn(page.html))]);
    expect([one.status, two.status]).toEqual([302, 302]);
    expect(two.headers.get("location")).toBe(one.headers.get("location"));
    const code = new URL(one.headers.get("location")!).searchParams.get("code")!;
    const redeem = { grant_type: "authorization_code", code, client_id: clientId, redirect_uri: REDIRECT, code_verifier: verifier };
    const got: any = await (await form(as.token_endpoint, redeem)).json();
    try {
      expect((await about(got.access_token)).body.grant.types).toEqual({ plant: ALL });
      expect((await post(page, drawn(page.html))).status).toBe(400);
      // the app goes on with what it has
      expect((await about(got.access_token)).status).toBe(200);
      expect((await reaching()).length).toBe(1);
    } finally {
      await form(as.revocation_endpoint, { token: got.refresh_token, client_id: clientId });
    }
  });

  test("less given on a later page: the first page, pressed again, doesn't send its wider answer", async () => {
    const { as } = await discover();
    const clientId = await register(as.registration_endpoint, `Whole garden ${runId("a")}`);
    const name = `own-${runId("v")}`;
    const drawn = (html: string) => Object.fromEntries(asDrawn(html));
    try {
      const page = await consentPage({ clientId, scope: "vault:write" });
      const first = { ...drawn(page.html), vault_pick: ":new:", new_vault: name };
      for (const press of [1, 2]) expect((await post(page, first)).status, `press ${press}`).toBe(302);
      const later = await consentPage({ clientId, scope: "vault:read" });
      expect((await post(later, { ...drawn(later.html), vault_pick: name })).status).toBe(302);
      const r = await post(page, first);
      expect(r.status, `${r.headers.get("location")}`).toBe(400);
    } finally {
      await account("DELETE", `/account/vaults/${enc(name)}`, { confirm: name });
    }
  });

  test("made, but it can't hold the app to a type it asked for: nothing is granted, and the page names the vault it left and starts on it", async () => {
    const { as } = await discover();
    const clientId = await register(as.registration_endpoint, `Odd garden ${runId("a")}`);
    const name = `own-${runId("v")}`;
    const before = await vaults();
    try {
      // a name in Parachute's own namespace that is no type of Parachute's: only the vault knows, once it is there
      const page = await consentPage({ clientId, scope: "vault:read vault:write", types: "parachute/no-such-type" });
      expect(page.status).toBe(200);
      const fields = { ...Object.fromEntries(asDrawn(page.html)), new_vault: name, granted_type: "parachute/no-such-type", vault_pick: ":new:" };
      // pressed twice, the page says the same twice
      for (const press of [1, 2]) {
        const r = await post(page, fields);
        expect(r.status, `press ${press}`).toBe(400);
        expect(r.headers.get("location")).toBeNull();
        const again = await r.text();
        expect(await vaults()).toEqual([...before, name].sort());
        expect(/<p[^>]*role="alert">(.*?)<\/p>/s.exec(again)?.[1], `press ${press}`).toContain(name);
        expect(again).toMatch(new RegExp(`<input[^>]*name="vault_pick"[^>]*value="${name}"[^>]*checked`));
      }
      const left = await account("GET", `/account/vaults/${enc(name)}/statements`);
      expect(left.status).toBe(200);
      // nobody reaches it: no row for this app, held to types or not
      expect(left.body.grants).toEqual([]);
    } finally {
      await account("DELETE", `/account/vaults/${enc(name)}`, { confirm: name });
    }
  });
});
