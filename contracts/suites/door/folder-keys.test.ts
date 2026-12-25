// BYOP slice 2: a grant held to some types in some folders ("tasks in Todo/"), made with a key and asked for by an app at
// consent (docs/SPEC-1.0-grants.md §7.3, S15). What such a key can and can't reach is held by safety/folder-scope; here is
// the wire around it: how the folders are asked for, shown, listed, carried by a token and refused, and the two doors
// that outlive one request, the live socket and a file ticket.
//
// The wire (a proposal; [lean]): `POST /account/keys` takes `paths` beside `types`; an app sends `paths` beside `types`
// on the authorize request, folders separated by a space (each ends in "/", and no part of one starts or ends with a
// space, so a folder may have spaces inside); the grant row, the list of who reaches the vault and `GET /api/vault` say
// `paths`, and none of them says it for a grant with no folders; the token carries `needs: ["paths"]` beside its id.
//
// Red before the slice: `POST /account/keys` refused `paths` with 400, and the consent page ignored the ask.
import { describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { declareType, ids, must, records } from "../door-v1/_grants.ts";
import { accountToken, door, enc, lacks, mcp, rest, runId, safeFetch, token, vaultUrl, type Reply } from "./_door.ts";
import { asDrawn, connect, discover, REDIRECT, register } from "./_connect.ts";

const owner = records("write");
const ALL = ["read", "create", "update", "delete"];

async function reply(r: Response): Promise<Reply> {
  const text = await r.text();
  let body: any = text;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {}
  return { status: r.status, body, headers: r.headers, text };
}
const account = async (method: string, path: string, body?: unknown) =>
  reply(await safeFetch(`${door().issuer}${path}`, { method, headers: { authorization: `Bearer ${await accountToken()}`, ...(body === undefined ? {} : { "content-type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body) }));
const list = async () => (await account("GET", `/account/vaults/${enc(door().vault)}/statements`)).body.grants as any[];
const about = async (bearer: string) => reply(await safeFetch(`${vaultUrl()}/api/vault`, { headers: { authorization: `Bearer ${bearer}` } }));
const claims = (jwt: string) => JSON.parse(Buffer.from(jwt.split(".")[1]!, "base64url").toString());

async function folderKey(types: string[], paths: string[], can: "read" | "write" = "write"): Promise<{ name: string; token: string; body: any }> {
  const name = `folder-${runId("k")}`;
  const r = await account("POST", "/account/keys", { name, vault: door().vault, can, types, paths });
  must(r.status === 201, `no folder keys at this door: POST /account/keys answered ${r.status} ${r.text.slice(0, 160)}`);
  return { name, token: r.body.token, body: r.body };
}

interface World {
  T: string;
  /** The folder, with a space in its name. */
  F: string;
  inside: string;
  outside: string;
}
let world: Promise<World> | null = null;
const theWorld = (): Promise<World> =>
  (world ??= (async () => {
    const T = await declareType("task");
    const F = `${runId("My")} tasks/`;
    const made = async (path: string) => {
      const r = await owner.make({ types: [T], path, body: "made up" });
      must(r.status === 201, `setup: ${path} gave ${r.status} ${r.text.slice(0, 200)}`);
      return r.body.id as string;
    };
    return { T, F, inside: await made(`${F}in`), outside: await made(`${runId("else")}/out`) };
  })());

describe("a key for some types in some folders", () => {
  test("its own reply, the owner's keys, the vault's list and the vault itself all name the folders; the token names the grant and what it needs", async () => {
    const w = await theWorld();
    const key = await folderKey([w.T], [w.F]);
    expect(key.body.paths).toEqual([w.F]);
    expect((await account("GET", "/account/keys")).body.keys.find((k: any) => k.name === key.name).paths).toEqual([w.F]);
    expect((await list()).find((g) => g.id === key.name)).toMatchObject({ types: { [w.T]: ALL }, paths: [w.F] });
    expect((await rest("admin").get(`/grants/${enc(key.name)}`)).body).toMatchObject({ types: { [w.T]: ALL }, paths: [w.F] });
    expect((await about(key.token)).body.grant).toEqual({ id: key.name, types: { [w.T]: ALL }, paths: [w.F], deny: [], expires_at: expect.any(String) });
    expect(claims(key.token).permissions).toEqual({ grant: key.name, needs: ["paths"] });
    const ai = records({ bearer: key.token });
    expect((await ai.get(w.inside)).status).toBe(200);
    expect((await ai.get(w.outside)).status).toBe(404);
  });

  test("a key with types and no folders is as it was: no `paths` anywhere, and it reads the type wherever it is", async () => {
    const w = await theWorld();
    const name = `types-${runId("k")}`;
    const r = await account("POST", "/account/keys", { name, vault: door().vault, can: "read", types: [w.T] });
    expect(r.status).toBe(201);
    expect("paths" in r.body).toBe(false);
    expect("paths" in (await list()).find((g) => g.id === name)).toBe(false);
    expect("paths" in (await rest("admin").get(`/grants/${enc(name)}`)).body).toBe(false);
    expect("paths" in (await about(r.body.token)).body.grant).toBe(false);
    expect(claims(r.body.token).permissions).toEqual({ grant: name });
    expect((await records({ bearer: r.body.token }).get(w.outside)).status).toBe(200);
  });

  test("folders that can't be held are refused, at the door and at the vault, and nothing is made", async () => {
    const w = await theWorld();
    const many = Array.from({ length: 17 }, (_, i) => `f${i}/`);
    const bad: [string, unknown][] = [
      ["none", []], ["not a list", w.F], ["not text", [1]], ["too many", many], ["twice", ["a/", "a/"]], ["twice, in other letters", ["Ab/", "aB/"]], ["one inside another", ["a/", "a/b/"]], ["one inside another, in other letters, inner first", ["A/b/c/", "a/"]],
      ["no slash at the end", ["Todo"]], ["only a slash", ["/"]], ["from the root", ["/Todo/"]], ["an empty part", ["a//b/"]], ["up", ["../a/"]], ["up inside", ["a/../b/"]], ["here", ["./"]],
      ["a backslash", ["a\\b/"]], ["a percent", ["a%2Fb/"]], ["other letters", ["Tâches/"]], ["a line break", ["a\nb/"]], ["a space at a part's edge", ["a/ b/"]], ["too long", [`${"x".repeat(300)}/`]],
      ["hidden", [".git/"]], ["hidden inside", ["a/.b/"]], ["Parachute's", ["Parachute/"]], ["Parachute's, any case", ["parachute/Approvals/"]], ["settings", ["Parachute/Settings/x/"]], ["applets", ["Applets/"]], ["components", ["components/x/"]],
    ];
    for (const [what, paths] of bad) {
      const name = `bad-${runId("k")}`;
      const r = await account("POST", "/account/keys", { name, vault: door().vault, can: "read", types: [w.T], paths });
      expect(r.status, `${what}: ${r.text.slice(0, 120)}`).toBe(400);
      const v = await rest("admin").put(`/grants/${enc(name)}`, { grantee: `key:${name}`, types: { [w.T]: ["read"] }, paths, expires_at: new Date(Date.now() + 3_600_000).toISOString() });
      expect(v.status, `the vault, ${what}: ${JSON.stringify(v.body).slice(0, 120)}`).toBe(400);
      expect((await rest("admin").get(`/grants/${enc(name)}`)).status, what).toBe(404);
    }
    // a type a plain object would lose: read back with no types, the grant would hold its key to nothing it says
    const name = `bad-${runId("k")}`;
    const lost = { ["__proto__"]: ["read"] };
    expect((await account("POST", "/account/keys", { name, vault: door().vault, can: "read", types: ["__proto__"], paths: [w.F] })).status).toBe(400);
    expect((await rest("admin").put(`/grants/${enc(name)}`, { grantee: `key:${name}`, types: lost, paths: [w.F], expires_at: new Date(Date.now() + 3_600_000).toISOString() })).status).toBe(400);
    expect((await rest("admin").get(`/grants/${enc(name)}`)).status).toBe(404);
    for (const body of [{ can: "read", paths: [w.F] }, { can: "export", paths: [w.F] }]) {
      expect((await account("POST", "/account/keys", { name: `bad-${runId("k")}`, vault: door().vault, ...body })).status, "folders with no types").toBe(400);
    }
    expect((await account("POST", "/account/keys", { name: `bad-${runId("k")}`, vaults: { [door().vault]: "read" }, paths: [w.F] })).status).toBe(400);
  });

  test("the live socket: a task that leaves the folder is removed, one that enters appears, one outside is never mentioned", async () => {
    const w = await theWorld();
    const key = await folderKey([w.T], [w.F], "read");
    const frames: any[] = [];
    const ws = new WebSocket(`${vaultUrl().replace(/^http/, "ws")}/api/subscribe?tag=${enc(w.T)}`);
    const until = async (what: string, hit: () => boolean) => {
      for (let i = 0; i < 100 && !hit(); i++) await Bun.sleep(100);
      expect(hit(), `${what}: ${JSON.stringify(frames).slice(0, 400)}`).toBe(true);
    };
    try {
      await new Promise<void>((resolve, reject) => { ws.addEventListener("open", () => resolve()); ws.addEventListener("error", () => reject(new Error("socket error"))); });
      ws.addEventListener("message", (e) => frames.push(JSON.parse(String(e.data))));
      ws.send(JSON.stringify({ type: "auth", token: key.token }));
      await until("the snapshot", () => frames.some((f) => f.type === "snapshot" && f.done === true));
      expect(JSON.stringify(frames)).toContain(w.inside);
      expect(JSON.stringify(frames)).not.toContain(w.outside);

      const moving = (await owner.make({ types: [w.T], path: `${runId("else")}/moving`, body: "outside at first" })).body.id;
      const never = (await owner.make({ types: [w.T], path: `${runId("else")}/never`, body: "always outside" })).body.id;
      expect((await owner.edit(moving, { path: `${w.F}moving` })).status).toBe(200);
      await until("it appears", () => frames.some((f) => f.type === "upsert" && JSON.stringify(f).includes(moving)));
      const seen = frames.length;
      expect((await owner.edit(moving, { path: `${runId("else")}/moved-away` })).status).toBe(200);
      await until("it is removed", () => frames.slice(seen).some((f) => f.type === "remove" && JSON.stringify(f).includes(moving)));
      expect(JSON.stringify(frames.slice(seen))).not.toContain("moved-away");
      expect((await owner.edit(never, { body: "edited, still outside" })).status).toBe(200);
      expect((await owner.remove(never)).status).toBe(200);
      const last = (await owner.make({ types: [w.T], path: `${w.F}last`, body: "after them" })).body.id;
      await until("the next one inside", () => JSON.stringify(frames).includes(last));
      expect(JSON.stringify(frames)).not.toContain(never);
    } finally {
      ws.close();
    }
  });

  test("a file ticket is spent no more once its record left the folder", async () => {
    const w = await theWorld();
    const key = await folderKey([w.T], [w.F]);
    const id = (await owner.make({ types: [w.T], path: `${w.F}${runId("file")}`, body: "has a file" })).body.id;
    const c = await mcp("read", { bearer: key.token });
    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...randomBytes(64)]);
    const ticket = async () => {
      const t = await c.call<any>("request-attachment-upload", { note: id, filename: "a.png", mime_type: "image/png", size_bytes: bytes.length });
      const url = String(Object.values(t).find((v) => typeof v === "string" && /\/tickets\//.test(v)) ?? "");
      expect(url).toContain("/tickets/");
      return () => safeFetch(url, { method: t.method ?? "PUT", headers: { "content-type": "image/png" }, body: bytes });
    };
    try {
      expect((await (await ticket())()).status, "while it is in the folder").toBeLessThan(300);
      const spend = await ticket();
      expect((await owner.edit(id, { path: `${runId("else")}/gone` })).status).toBe(200);
      expect((await spend()).status).toBe(404);
      const refused = await c.call<any>("request-attachment-upload", { note: w.outside, filename: "a.png", mime_type: "image/png", size_bytes: bytes.length }).then((r) => (r?.error ? "refused" : "given"), () => "refused");
      expect(refused).toBe("refused");
    } finally {
      await c.close();
    }
  });
});

const form = (url: string, body: Record<string, string>) =>
  safeFetch(url, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(body) });

/** The consent page an app would be shown for this ask, and what posting it back takes. */
async function page(ask: { clientId: string; types?: string; paths?: string; scope?: string }) {
  const d = door();
  if (d.signIn.how !== "cookie") throw new Error("this door has no consent page");
  const cookie = d.signIn.cookie;
  const { as } = await discover();
  const params: Record<string, string> = {
    client_id: ask.clientId,
    redirect_uri: REDIRECT,
    response_type: "code",
    code_challenge: createHash("sha256").update(randomBytes(32).toString("base64url")).digest("base64url"),
    code_challenge_method: "S256",
    scope: ask.scope ?? `vault:${d.vault}:read vault:${d.vault}:write`,
    ...(ask.types === undefined ? {} : { types: ask.types }),
    ...(ask.paths === undefined ? {} : { paths: ask.paths }),
  };
  const r = await safeFetch(`${as.authorization_endpoint}?${new URLSearchParams(params)}`, { redirect: "manual", headers: { cookie } });
  const html = await r.text();
  /** Press Approve on the page as drawn, after `change` edited what it posts. */
  const press = async (change: (f: [string, string][]) => [string, string][]) => {
    const p = await safeFetch(as.authorization_endpoint, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", cookie, origin: d.issuer }, body: new URLSearchParams(change(asDrawn(html))) });
    return { status: p.status, location: p.headers.get("location") ?? "", html: await p.text() };
  };
  return { status: r.status, location: r.headers.get("location"), html, press };
}
const words = (html: string) => html.replace(/<style[\s\S]*?<\/style>/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

describe.skipIf(lacks("oauth-approval"))("an app that asks for some types in some folders at consent", () => {
  test("the page says the folder; Allow holds the app to it, before and after a refresh; ending it stops it", async () => {
    const w = await theWorld();
    const appName = `Task board ${runId("a")}`;
    const { as } = await discover();
    const clientId = await register(as.registration_endpoint, appName);
    const shown = await page({ clientId, types: w.T, paths: w.F });
    expect(shown.status).toBe(200);
    expect(words(shown.html)).toContain(`${w.T} in ${w.F}`);
    expect(words(shown.html)).not.toContain("anywhere in this vault");

    const app = await connect({ appName, clientId, types: [w.T], paths: [w.F], asDrawn: true });
    const check = async (bearer: string) => {
      const ai = records({ bearer });
      expect(claims(bearer).permissions).toEqual({ grant: expect.any(String), needs: ["paths"] });
      expect((await about(bearer)).body.grant).toMatchObject({ types: { [w.T]: ALL }, paths: [w.F] });
      expect((await ai.get(w.inside)).status).toBe(200);
      expect((await ai.get(w.outside)).status).toBe(404);
      expect(ids(await ai.list({ type: w.T }))).not.toContain(w.outside);
      const out = await ai.make({ types: [w.T], path: `${runId("else")}/x`, body: "outside" });
      expect([out.status, out.body.error_type]).toEqual([403, "not_granted"]);
      return claims(bearer).permissions.grant as string;
    };
    const id = await check(app.access);
    const next: any = await (await form(app.tokenEndpoint, { grant_type: "refresh_token", refresh_token: app.refresh!, client_id: app.clientId })).json();
    expect(await check(next.access_token)).toBe(id);
    expect((await list()).filter((g) => g.app === appName)).toMatchObject([{ id, state: "in_force", types: { [w.T]: ALL }, paths: [w.F] }]);
    expect((await account("DELETE", `/account/vaults/${enc(door().vault)}/statements/${enc(id)}`)).status).toBe(200);
    expect((await about(next.access_token)).status).toBe(401);
  });

  test("two folders: the person may untick one, never add one, and with none ticked nothing is granted", async () => {
    const w = await theWorld();
    const { as } = await discover();
    const clientId = await register(as.registration_endpoint, `Two folders ${runId("a")}`);
    const G = `${runId("Work")}/`;
    const before = (await list()).length;
    const p = await page({ clientId, types: w.T, paths: `${w.F} ${G}` });
    for (const f of [w.F, G]) expect(p.html).toMatch(new RegExp(`<input[^>]*name="granted_path"[^>]*value="${f}"[^>]*checked`));
    const none = await p.press((f) => f.filter(([k]) => k !== "granted_path"));
    expect(none.location).not.toContain("code=");
    expect(words(none.html)).toContain("nothing was granted");
    const added = await p.press((f) => [...f, ["granted_path", `${runId("sneaked")}/`]]);
    expect(added.location).not.toContain("code=");
    expect((await list()).length).toBe(before);

    const read = `vault:${door().vault}:read`;
    const app = await connect({ appName: "", clientId, types: [w.T], paths: [w.F, G], form: { granted_scope_present: "1", granted_scope: read, granted_type: w.T, granted_path: w.F } });
    expect((await about(app.access)).body.grant).toMatchObject({ types: { [w.T]: ["read"] }, paths: [w.F] });
  });

  test("a page is good for one answer: Allow twice gives the folders once, a denied page gives none, and an older page can't bring a wider one back", async () => {
    const w = await theWorld();
    const { as } = await discover();
    const appName = `One answer ${runId("a")}`;
    const clientId = await register(as.registration_endpoint, appName);
    const G = `${runId("Work")}/`;
    const ask = { clientId, types: w.T, paths: `${w.F} ${G}` };
    const inForce = async () => (await list()).filter((g) => g.app === appName && g.state === "in_force").map((g) => g.paths);
    // the app's code comes with the access; a grant with no key yet shows only at the vault
    const atVault = async () => ((await rest("admin").get("/grants")).body.grants as any[]).filter((g) => (g.paths ?? []).includes(w.F) && g.id.startsWith("one-answer") && g.state === "in_force").map((g) => g.paths);
    const same = (f: [string, string][]) => f;

    const no = await page(ask);
    expect((await no.press((f) => f.map(([k, v]) => [k, k === "approve" ? "no" : v]))).location).toContain("error=access_denied");
    expect((await no.press(same)).location).not.toContain("code=");
    expect(await atVault()).toEqual([]);

    const wide = await page(ask);
    const [one, two] = await Promise.all([wide.press(same), wide.press(same)]);
    expect(one.location).toContain("code=");
    expect(two.location).toBe(one.location);
    expect(await atVault()).toEqual([[w.F, G]]);
    const less = await (await page(ask)).press((f) => f.filter(([k, v]) => k !== "granted_path" || v === w.F));
    expect(less.location).toContain("code=");
    expect((await wide.press(same)).location).not.toContain("code=");
    for (let i = 0; i < 50 && (await atVault()).length > 1; i++) await Bun.sleep(100); // the wider one ends just after
    expect(await atVault()).toEqual([[w.F]]);
    expect(await inForce()).toEqual([]); // nobody came for the code
  });

  test("an app that asks for types and no folder is told apart: the page says anywhere in this vault", async () => {
    const w = await theWorld();
    const { as } = await discover();
    const clientId = await register(as.registration_endpoint, `No folder ${runId("a")}`);
    expect(words((await page({ clientId, types: w.T })).html)).toContain(`${w.T} anywhere in this vault`);
  });

  test("an ask that can't be held is refused, never widened to the whole type: no folder, a bad one, Parachute's own, twice, or folders with no types", async () => {
    const w = await theWorld();
    const { as } = await discover();
    const clientId = await register(as.registration_endpoint, `Bad folders ${runId("a")}`);
    for (const [what, ask] of [
      ["an empty ask", { types: w.T, paths: "" }],
      ["no slash", { types: w.T, paths: "Todo" }],
      ["one good, one bad", { types: w.T, paths: `${w.F} Todo` }],
      ["up", { types: w.T, paths: "../x/" }],
      ["Parachute's own", { types: w.T, paths: "Parachute/" }],
      ["the same twice", { types: w.T, paths: `${w.F} ${w.F}` }],
      ["one inside another", { types: w.T, paths: `${w.F} ${w.F}2026/` }],
      ["a type no grant can hold", { types: "__proto__", paths: w.F }],
      ["no types", { paths: w.F }],
    ] as const) {
      const r = await page({ clientId, ...ask });
      expect(r.location ?? "", `${what}: ${r.status} ${words(r.html).slice(0, 160)}`).toContain("error=invalid_request");
    }
  });

  test("asking again for one folder ends what the app held outside it; the same app with the same folder keeps its own", async () => {
    const w = await theWorld();
    const appName = `Narrower ${runId("a")}`;
    const wide = await connect({ appName, types: [w.T], asDrawn: true });
    expect((await records({ bearer: wide.access }).get(w.outside)).status).toBe(200);
    const one = await connect({ appName, clientId: wide.clientId, types: [w.T], paths: [w.F], asDrawn: true });
    expect((await about(wide.access)).status, "the grant with no folder ended").toBe(401);
    const two = await connect({ appName, clientId: wide.clientId, types: [w.T], paths: [w.F], asDrawn: true });
    for (const a of [one, two]) expect((await about(a.access)).body.grant.paths).toEqual([w.F]);
  });
});
