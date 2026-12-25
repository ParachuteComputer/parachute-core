// lifecycle/narrowed-app: an app held to types at consent (BYOP slice 1; docs/SPEC-1.0-grants.md §7.3's rollback rule),
// on a hub that goes back a release and on a store a later release wrote. A door grant's rules live in the vault, and the
// app's token carries only the grant's id. So what a hub remembers of such an app must never turn into a plain
// whole-vault token:
//   - what is stored beside its refresh token is copied into the next token as it stands, unread: a limit a later
//     release wrote there (`needs`) reaches the vault, which refuses what it doesn't know, rather than being dropped;
//   - a hub from before this (the real 0.9.1, pins.json rollback_core, `bun run build:rollback`) can neither refresh it,
//     nor redeem its code, nor skip the consent page for it, by its own consent record, by another app of the same name,
//     or by having been registered by the hub's owner; the same hub still refreshes an app that was never held;
//   - a key held to folders (slice 2) says so in its token (`needs`), which 0.9.1's vault doesn't know: it refuses the
//     key rather than reading the types and serving them everywhere. A key with types alone works on both;
//   - a consent page not shown never files a grant: asked again, the page is shown and the vault's grants stay as they were.
// Red before the slice (a hub that ignores `types` gives such an app the whole vault).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { candidate, freePort, until } from "../candidate-lib.ts";
import { must, safeFetch } from "../lib.ts";
import { dbHolders, newMachine, type Machine, type Proc } from "./_takeover-lib.ts";

const info = candidate();
const oldBin = join(info.rollbackCoreDir, "bin", "parachute");
const vault = `held${randomBytes(3).toString("hex")}`;
const REDIRECT = "https://consumer-app.example/oauth/callback";
const owner = { username: "owner", password: `pw-${randomBytes(12).toString("hex")}` };
let m: Machine;
let origin = "";
let serveEnv: Record<string, string> = {};
let session = "";
let csrf = "";
let box: Proc | null = null;

async function serve(bin: string, what: string): Promise<void> {
  const proc = m.spawn([bin, "serve"], { env: serveEnv });
  const up = await until(async () => proc.proc.exitCode !== null || (await safeFetch(`${origin}/vault/${vault}/mcp`)).status === 401, 60_000);
  must(up && proc.proc.exitCode === null, `${what} did not come up (exit ${proc.proc.exitCode}):\n${proc.log().slice(-2000)}`);
  box = proc;
}
async function stop(): Promise<void> {
  await box?.stop();
  box = null;
  must(await until(() => dbHolders(m.home).length === 0, 15_000, 100), "the data is still held after the stop");
}

const cookieOf = (r: Response, name: string) => r.headers.getSetCookie().find((c) => c.startsWith(`${name}=`))?.split(";")[0]!.slice(name.length + 1);
const csrfIn = (html: string) => /name="__csrf"\s+value="([^"]+)"/.exec(html)?.[1];
const post = (path: string, body: URLSearchParams, headers: Record<string, string> = {}) =>
  safeFetch(`${origin}${path}`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", ...headers }, body });
const cookies = () => ({ cookie: `parachute_hub_session=${session}; parachute_hub_csrf=${csrf}` });

/** Register an app: a stranger's (public registration), or one the signed-in owner registers from the hub's own page. */
async function register(name: string, own = false): Promise<string> {
  const r = await safeFetch(`${origin}/oauth/register`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(own ? { origin, ...cookies() } : {}) },
    body: JSON.stringify({ client_name: name, redirect_uris: [REDIRECT], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }),
  });
  const b: any = await r.json();
  must(r.status === 201 && b.same_hub === own, `register ${name} gave ${r.status} ${JSON.stringify(b).slice(0, 200)}`);
  return b.client_id;
}

interface Ask {
  client: string;
  verifier: string;
  params: Record<string, string>;
}
const newAsk = (client: string, types?: string, paths?: string): Ask => {
  const verifier = randomBytes(32).toString("base64url");
  return {
    client,
    verifier,
    params: {
      client_id: client,
      redirect_uri: REDIRECT,
      response_type: "code",
      scope: `vault:${vault}:read vault:${vault}:write`,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
      ...(types ? { types } : {}),
      ...(paths ? { paths } : {}),
    },
  };
};
const authorize = (a: Ask) => safeFetch(`${origin}/oauth/authorize?${new URLSearchParams(a.params)}`, { redirect: "manual", headers: cookies() });
/** `page` when the person is shown the consent page, `skipped` when the hub sends the app a code without it. */
async function shown(a: Ask): Promise<string> {
  const r = await authorize(a);
  if (r.status === 200 && (await r.text()).includes('value="consent"')) return "page";
  return new URL(r.headers.get("location") ?? "about:blank").searchParams.has("code") ? "skipped" : `status ${r.status}`;
}
/** The person allows the app on the page as drawn; the code. */
async function allow(a: Ask): Promise<string> {
  const page = await authorize(a);
  const html = await page.text();
  must(page.status === 200, `no consent page: ${page.status} ${html.slice(0, 200)}`);
  const body = new URLSearchParams({ ...a.params, __action: "consent", __csrf: csrfIn(html)!, approve: "yes" });
  for (const t of a.params.types?.split(" ") ?? []) body.append("granted_type", t);
  if (a.params.paths) body.append("granted_path", a.params.paths);
  const r = await post("/oauth/authorize", body, cookies());
  const code = new URL(r.headers.get("location") ?? "about:blank").searchParams.get("code");
  must(code, `Allow gave ${r.status} ${r.headers.get("location")} ${(await r.text()).slice(0, 300)}`);
  return code!;
}
const redeem = (a: Ask, code: string) => post("/oauth/token", new URLSearchParams({ grant_type: "authorization_code", code, client_id: a.client, redirect_uri: REDIRECT, code_verifier: a.verifier }));
const refresh = (client: string, token: string) => post("/oauth/token", new URLSearchParams({ grant_type: "refresh_token", refresh_token: token, client_id: client }));
interface Tokens {
  access_token: string;
  refresh_token: string;
}
async function tokens(r: Response, what: string): Promise<Tokens> {
  const b: any = await r.json();
  must(r.status === 200, `${what} gave ${r.status} ${JSON.stringify(b).slice(0, 200)}`);
  return b;
}
const claims = (jwt: string) => JSON.parse(Buffer.from(jwt.split(".")[1]!, "base64url").toString());
const api = (path: string, bearer: string, init: { method?: string; body?: unknown } = {}) =>
  safeFetch(`${origin}/vault/${vault}/api${path}`, {
    method: init.method ?? "GET",
    headers: { authorization: `Bearer ${bearer}`, ...(init.body ? { "content-type": "application/json" } : {}) },
    ...(init.body ? { body: JSON.stringify(init.body) } : {}),
  });

let admin = "";
const grants = async () => ((await (await api("/grants", admin)).json()) as any).grants.map((g: any) => `${g.id} ${g.state} ${JSON.stringify(g.types)}`).sort();

const names = { plain: `Whole ${vault}`, held: `Held ${vault}`, own: `Own ${vault}` };
const app: Record<"plain" | "held" | "own" | "twin", string> = { plain: "", held: "", own: "", twin: "" };
let plain: Tokens;
let held: Tokens;
/** Year-long keys the owner made: one for recipes, one for recipes in one folder. And an app held to that folder. */
const keys: Record<"types" | "folder", string> = { types: "", folder: "" };
let board: { client: string; tokens: Tokens };

beforeAll(async () => {
  must(existsSync(oldBin), `no build of the 0.9 to go back to at ${info.rollbackCoreDir}: run \`bun run build:rollback\``);
  m = await newMachine("narrowed", { oldInstall: false });
  const port = await freePort();
  origin = `http://127.0.0.1:${port}`;
  const base = { PORT: String(port), PARACHUTE_HUB_ORIGIN: origin };
  serveEnv = { ...base, PARACHUTE_BIND_HOST: "127.0.0.1", PARACHUTE_INITIAL_ADMIN_USERNAME: owner.username, PARACHUTE_INITIAL_ADMIN_PASSWORD: owner.password };
  const made = await m.run([info.vaultBin, "create", vault, "--no-mirror", "--json"], { env: { ...base, EMBEDDINGS_ENABLED: "false" } });
  must(made.code === 0, `setup: create exited ${made.code}: ${made.stderr.slice(-600)}`);
  await m.expose(port);
  await serve(info.bin, "the candidate");
  const rot = await m.run([info.bin, "auth", "rotate-operator"], { env: base });
  must(rot.code === 0, `setup: rotate-operator exited ${rot.code}: ${rot.stderr.slice(-400)}`);
  const mint = await m.run([info.bin, "auth", "mint-token", "--scope", `vault:${vault}:read vault:${vault}:write vault:${vault}:admin`, "--label", "narrowed-admin"], { env: base });
  admin = mint.stdout.trim().split("\n").pop()!.trim();
  must(mint.code === 0 && admin.split(".").length === 3, `setup: mint-token exited ${mint.code}: ${mint.stderr.slice(-400)}`);

  const page = await safeFetch(`${origin}/login`, { redirect: "manual" });
  csrf = cookieOf(page, "parachute_hub_csrf")!;
  const login = await post("/login", new URLSearchParams({ __csrf: csrfIn(await page.text())!, ...owner }), { cookie: `parachute_hub_csrf=${csrf}` });
  session = cookieOf(login, "parachute_hub_session")!;
  must(session, `setup: the owner's sign-in gave ${login.status}`);

  // An app with the whole vault, as every app before this slice.
  app.plain = await register(names.plain);
  const p = newAsk(app.plain);
  plain = await tokens(await redeem(p, await allow(p)), "the whole-vault app's code");
  // One that had the whole vault (a consent is remembered), on two installs of the same name; then one is held to recipes.
  app.held = await register(names.held);
  app.twin = await register(names.held);
  for (const c of [app.held, app.twin]) {
    const a = newAsk(c);
    if (c === app.held) await tokens(await redeem(a, await allow(a)), "the app's first code");
    else must((await shown(a)) === "skipped", "setup: an app of a remembered name is let in without the page");
  }
  const h = newAsk(app.held, "recipe");
  held = await tokens(await redeem(h, await allow(h)), "the held app's code");
  // One the owner registered from the hub's own page, which a hub lets in with no page at all; held too.
  app.own = await register(names.own, true);
  const o = newAsk(app.own, "recipe");
  await tokens(await redeem(o, await allow(o)), "the owner's own app's code");
  // The slice-2 half: the same, in one folder.
  const who = await safeFetch(`${origin}/account/token`, { method: "POST", headers: { "content-type": "application/json", origin, "x-csrf-token": csrf, ...cookies() }, body: JSON.stringify({ __csrf: csrf }) });
  const account = ((await who.json()) as any).token;
  must(who.status === 200 && account, `setup: /account/token gave ${who.status}`);
  for (const [name, more] of [["types", {}], ["folder", { paths: ["Kitchen/"] }]] as const) {
    const r = await safeFetch(`${origin}/account/keys`, { method: "POST", headers: { authorization: `Bearer ${account}`, "content-type": "application/json" }, body: JSON.stringify({ name: `key-${name}`, vault, can: "write", types: ["recipe"], ...more }) });
    const b: any = await r.json();
    must(r.status === 201, `a key with ${name} gave ${r.status} ${JSON.stringify(b).slice(0, 200)}`);
    keys[name] = b.token;
  }
  const client = await register(`Board ${vault}`);
  const b = newAsk(client, "recipe", "Kitchen/");
  board = { client, tokens: await tokens(await redeem(b, await allow(b)), "the folder app's code") };
}, 180_000);

afterAll(async () => {
  await box?.stop();
  await m?.dispose();
});

describe("an app held to recipes, on this release", () => {
  test("its token names the grant and the vault holds it to recipes", async () => {
    expect((await api("/notes", held.access_token, { method: "POST", body: { content: "soup", tags: ["recipe"] } })).status).toBe(201);
    expect((await api("/notes", held.access_token, { method: "POST", body: { content: "a made-up diary", tags: ["journal"] } })).status).toBeGreaterThanOrEqual(400);
    const about: any = await (await api("/vault", held.access_token)).json();
    expect(claims(held.access_token).permissions).toEqual({ grant: about.grant.id });
  });

  test("asked again, the page is shown and never skipped, and showing it files nothing", async () => {
    const before = await grants();
    expect(before.length).toBeGreaterThan(0);
    for (const c of [app.held, app.own, app.twin]) for (const types of [undefined, "recipe", "recipe journal"]) expect(await shown(newAsk(c, types)), `${c} ${types}`).toBe("page");
    expect(await grants()).toEqual(before);
    // the app that was never held is remembered, as before
    expect(await shown(newAsk(app.plain))).toBe("skipped");
  });
});

describe("held to recipes in one folder, on this release", () => {
  test("the key and the app reach the folder and nothing outside it; their tokens say what the vault must understand", async () => {
    for (const bearer of [keys.folder, board.tokens.access_token]) {
      expect(claims(bearer).permissions).toEqual({ grant: expect.any(String), needs: ["paths"] });
      expect((await api("/notes", bearer, { method: "POST", body: { content: "in", tags: ["recipe"], path: `Kitchen/${randomBytes(4).toString("hex")}` } })).status).toBe(201);
      expect((await api("/notes", bearer, { method: "POST", body: { content: "out", tags: ["recipe"], path: `Elsewhere/${randomBytes(4).toString("hex")}` } })).status).toBe(403);
    }
  });
});

describe("what is stored beside the app's token is copied, not read", () => {
  test("a limit a later release wrote there is in the next token as it stands, and this vault refuses it", async () => {
    const id = claims(held.access_token).permissions.grant;
    // as a later release would leave it; its own spelling and key order kept
    const later = `{"needs": ["paths"],  "grant": "${id}"}`;
    const db = () => new Database(join(m.home, "hub.db"));
    const rowsWith = (d: Database, text: string) => d.query("SELECT jti, permissions FROM tokens WHERE client_id = ? AND revoked_at IS NULL AND permissions = ?").all(app.held, text) as { jti: string }[];
    await stop();
    let d = db();
    const [row] = d.query("SELECT jti, permissions FROM tokens WHERE client_id = ? AND revoked_at IS NULL AND refresh_token_hash IS NOT NULL").all(app.held) as { jti: string; permissions: string }[];
    must(row, "the held app has no live refresh row");
    d.query("UPDATE tokens SET permissions = ? WHERE jti = ?").run(later, row!.jti);
    d.close();
    await serve(info.bin, "the candidate");
    const next = await tokens(await refresh(app.held, held.refresh_token), "the refresh");
    expect(claims(next.access_token).permissions).toEqual({ grant: id, needs: ["paths"] });
    expect((await api("/vault", next.access_token)).status).toBe(401);
    await stop();
    d = db();
    expect(rowsWith(d, later), "the stored text, byte for byte, on the new row").toHaveLength(1);
    // back to what this release writes, for the rollback below
    d.query("UPDATE tokens SET permissions = ? WHERE client_id = ? AND permissions = ?").run(row!.permissions, app.held, later);
    d.close();
    await serve(info.bin, "the candidate");
    held = await tokens(await refresh(app.held, next.refresh_token), "the refresh after");
    expect((await api("/vault", held.access_token)).status).toBe(200);
  }, 120_000);
});

describe("the hub goes back to 0.9.1", () => {
  test("it can't refresh the app, redeem its code or skip its page; an app never held still refreshes; forward again, the app is as it was", async () => {
    const pending = newAsk(app.own, "recipe");
    const code = await allow(pending);
    const at = Date.now();
    await stop();
    await serve(oldBin, "0.9.1");

    const spent = await redeem(pending, code);
    const spentBody: any = await spent.json();
    expect(Date.now() - at, "inside the code's minute, so the refusal isn't its age").toBeLessThan(55_000);
    expect(spent.status).toBe(400);
    expect(spentBody.error).toBe("invalid_grant");
    expect(spentBody.error_description).not.toContain("expired");

    const r = await refresh(app.held, held.refresh_token);
    expect(r.status).toBe(400);
    expect(((await r.json()) as any).error).toBe("invalid_grant");

    // the folder: the key's own token still holds (nobody mints it anew), and this vault can't read what it needs
    expect((await api("/vault", keys.types)).status, "a key for types alone works here").toBe(200);
    for (const path of ["/vault", "/notes?limit=5", "/notes?tag=recipe"]) expect((await api(path, keys.folder)).status, `the folder key: ${path}`).toBe(401);
    expect((await refresh(board.client, board.tokens.refresh_token)).status).toBe(400);
    expect((await api("/vault", board.tokens.access_token)).status).toBe(401);

    const again = await register(names.held);
    for (const [what, c] of Object.entries({ held: app.held, "the same app elsewhere": app.twin, "the same app, registered again": again, "the owner's own app": app.own }))
      expect(await shown(newAsk(c)), what).toBe("page");

    // 0.9.1 works on this home: an app that was never held refreshes and is remembered.
    plain = await tokens(await refresh(app.plain, plain.refresh_token), "0.9.1's refresh of the whole-vault app");
    expect((await api("/vault", plain.access_token)).status).toBe(200);
    expect(await shown(newAsk(app.plain))).toBe("skipped");

    await stop();
    await serve(info.bin, "the candidate");
    held = await tokens(await refresh(app.held, held.refresh_token), "the refresh on this release");
    const about: any = await (await api("/vault", held.access_token)).json();
    expect(Object.keys(about.grant.types)).toEqual(["recipe"]);
    expect((await api("/vault", keys.folder)).status).toBe(200);
    const next = await tokens(await refresh(board.client, board.tokens.refresh_token), "the folder app's refresh on this release");
    expect(((await (await api("/vault", next.access_token)).json()) as any).grant.paths).toEqual(["Kitchen/"]);
  }, 180_000);
});
