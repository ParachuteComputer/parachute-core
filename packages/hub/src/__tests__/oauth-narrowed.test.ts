/**
 * An app held to types at consent, and a vault made for it at Allow (oauth-narrowed.ts, oauth-handlers.ts): what the
 * hub does when something is refused or goes wrong, which the black-box suites can't bring about. The vault is a stub
 * here that keeps the grants it is given; contracts/suites/door/typed-keys.test.ts runs the same flow on the real one.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProvisionVaultResult } from "../admin-vaults.ts";
import { issueAuthCode } from "../auth-codes.ts";
import { deleteClient, getClient, registerClient } from "../clients.ts";
import { CSRF_COOKIE_NAME } from "../csrf.ts";
import { findGrant, recordGrant, revokeGrant } from "../grants.ts";
import { ensureNarrowedApps, hubDbPath, openHubDb } from "../hub-db.ts";
import { setSetting } from "../hub-settings.ts";
import { findRefreshToken, validateAccessToken } from "../jwt-sign.ts";
import { type OAuthDeps, handleAuthorizeGet, handleAuthorizePost, handleRevoke, handleToken } from "../oauth-handlers.ts";
import { typesAskProblem } from "../oauth-narrowed.ts";
import { CARD_ERRORS, type CardError } from "../oauth-ui.ts";
import { buildSessionCookie, createSession } from "../sessions.ts";
import { rotateSigningKey } from "../signing-keys.ts";
import { createUser, setUserVaults } from "../users.ts";
import { recordVaultMadeFor, recordVaultOwner, recordVaultsGiven, renameVaultOwner, vaultsMadeFor } from "../vault-owners.ts";

const ISSUER = "https://hub.example";
const HOME = "https://app.example/cb";
const verifier = randomBytes(32).toString("base64url");
const challenge = createHash("sha256").update(verifier).digest("base64url");

let dir: string;
let db: Database;
let userId: string;
let cookie: string;
let vaults: string[];
/** The stub vault: its grants by `<vault>/<id>`, and what it answers a PUT with. */
let grants: Map<string, { types: Record<string, string[]>; expires_at: string }>;
let putStatus: number;
/** The types each stub vault says it has; null answers 500. */
let vaultHas: string[] | null;
let created: string[];
let create: (name: string) => Promise<ProvisionVaultResult>;
let deps: OAuthDeps;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "phub-narrowed-"));
  db = openHubDb(hubDbPath(dir));
  rotateSigningKey(db);
  userId = (await createUser(db, "owner", "pw")).id;
  cookie = `${CSRF_COOKIE_NAME}=t; ${buildSessionCookie(createSession(db, { userId }).id, 86400)}`;
  vaults = ["default", "work"];
  grants = new Map();
  putStatus = 201;
  vaultHas = ["task", "diary", "project/note", "parachute"];
  created = [];
  create = async (name) => {
    if (vaults.includes(name)) return { ok: true, created: false, entry: {} as never, createJson: null };
    vaults.push(name);
    created.push(name);
    recordVaultOwner(db, name, userId);
    return { ok: true, created: true, entry: {} as never, createJson: null };
  };
  deps = {
    issuer: ISSUER,
    loadServicesManifest: () => ({
      services: [{ name: "parachute-vault", port: 1940, paths: vaults.map((v) => `/vault/${v}`), health: "/health", version: "0.9.0" }],
    }),
    forward: async (req) => {
      if (req.method === "GET" && new URL(req.url).pathname === "/vault/work/api/types") return vaultHas ? Response.json(vaultHas.map((name) => ({ name, count: 1 }))) : new Response(null, { status: 500 });
      const m = /^\/vault\/([^/]+)\/api\/grants\/([^/]+)$/.exec(new URL(req.url).pathname);
      if (!m) return undefined;
      const at = `${m[1]}/${m[2]}`;
      if (req.method === "DELETE") return new Response(null, { status: grants.delete(at) ? 200 : 404 });
      if (putStatus === 201) grants.set(at, (await req.json()) as never);
      return Response.json({}, { status: putStatus });
    },
    createVault: (name) => create(name),
  };
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const app = (name = "Reader") => registerClient(db, { redirectUris: [HOME], clientName: name }).client.clientId;
const asks = (clientId: string, over: Record<string, string> = {}) => ({
  client_id: clientId,
  redirect_uri: HOME,
  response_type: "code",
  scope: "vault:read vault:write",
  code_challenge: challenge,
  code_challenge_method: "S256",
  state: "s",
  ...over,
});
const get = (params: Record<string, string>) =>
  handleAuthorizeGet(db, new Request(`${ISSUER}/oauth/authorize?${new URLSearchParams(params)}`, { headers: { cookie } }), deps);
const allow = (params: Record<string, string>, form: [string, string][], approve = "yes") =>
  handleAuthorizePost(
    db,
    new Request(`${ISSUER}/oauth/authorize`, {
      method: "POST",
      body: new URLSearchParams([...Object.entries(params), ["__action", "consent"], ["__csrf", "t"], ["approve", approve], ...form]),
      headers: { "content-type": "application/x-www-form-urlencoded", cookie, origin: ISSUER },
    }),
    deps,
  );
/** The id the hub put on the page it drew: what tells a second press of one page from another page. */
const pageId = (html: string): [string, string] => ["page_id", /name="page_id" value="([^"]+)"/.exec(html)?.[1] ?? ""];
const token = (fields: Record<string, string>) => handleToken(db, new Request(`${ISSUER}/oauth/token`, { method: "POST", body: new URLSearchParams(fields) }), deps);
const redeem = async (clientId: string, res: Response) => {
  const code = new URL(res.headers.get("location") ?? "").searchParams.get("code") ?? "";
  const got = await token({ grant_type: "authorization_code", code, client_id: clientId, redirect_uri: HOME, code_verifier: verifier });
  return { status: got.status, body: (await got.json()) as { access_token: string; refresh_token: string; scope: string } };
};
const back = (res: Response) => new URL(res.headers.get("location") ?? "", ISSUER);
/** The page came back in answer to the Allow, saying this. */
const saysAgain = async (res: Response, why: CardError): Promise<string> => {
  expect(res.status).toBe(400);
  const html = await res.text();
  expect(html).toContain(`role="alert">${CARD_ERRORS[why]}`);
  return html;
};
const box = (html: string, name: string, value: string) => new RegExp(`name="${name}" value="${value}"( checked)?`).exec(html)?.[1] === " checked";
/** The page as a person reads it. */
const seen = (html: string) => html.replace(/<style[\s\S]*?<\/style>/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").replace(/ \./g, ".");
/** Nothing granted: no code, no token, no remembered consent. */
const nothingKept = (clientId: string) => {
  expect(db.prepare("SELECT count(*) AS n FROM auth_codes").get()).toEqual({ n: 0 });
  expect(db.prepare("SELECT count(*) AS n FROM tokens WHERE client_id = ?").get(clientId)).toEqual({ n: 0 });
  expect(findGrant(db, userId, clientId)).toBeNull();
};
const until = async (is: () => boolean) => {
  for (let i = 0; i < 200 && !is(); i++) await Bun.sleep(25);
  expect(is()).toBe(true);
};
const WORK: [string, string][] = [["vault_pick", "work"], ["granted_type", "task"]];
const NEW = (name: string): [string, string][] => [["vault_pick", ":new:"], ["new_vault", name], ["granted_type", "task"]];

describe("what an app may ask to be held to", () => {
  const RW = ["vault:read", "vault:write"];
  test("type names on one vault's read and write", () => {
    expect(typesAskProblem("task project/note", RW)).toBeNull();
    expect(typesAskProblem("task", ["vault:work:read"])).toBeNull();
  });
  test.each([
    ["nothing named", "  ", RW],
    ["the same twice", "task task", RW],
    ["every type", "task *", RW],
    ["a name that isn't printable", "ta\u0007sk", RW],
    ["admin beside them", "task", ["vault:read", "vault:admin"]],
    ["the whole account beside them", "task", ["vault:read", "account:vaults:read"]],
    ["two vaults", "task", ["vault:work:read", "vault:default:read"]],
    ["no vault at all", "task", ["profile"]],
    ["too many", Array.from({ length: 65 }, (_, i) => `t${i}`).join(" "), RW],
  ])("%s is refused, never widened", (_why, types, scopes) => {
    expect(typesAskProblem(types, scopes)).toBeString();
  });
});

describe("Allow, for an app held to types", () => {
  test("files the types left ticked at the vault, for the picked level, and the token carries only the grant's id", async () => {
    const id = app();
    const got = await redeem(id, await allow(asks(id, { types: "task project", scope: "vault:read" }), WORK));
    expect(got.status).toBe(200);
    const at = [...grants.keys()][0] as string;
    expect(grants.get(at)?.types).toEqual({ task: ["read"] });
    const { payload } = await validateAccessToken(db, got.body.access_token, ISSUER);
    expect(`work/${(payload.permissions as { grant: string }).grant}`).toBe(at);
    expect(payload.scope).toBe("vault:work:read");
    // a 0.9 hub looks for the bare hash; the row isn't under it
    const row = db.prepare("SELECT refresh_token_hash AS h FROM tokens WHERE client_id = ?").get(id) as { h: string };
    expect(row.h).not.toBe(createHash("sha256").update(got.body.refresh_token).digest("hex"));
  });

  test.each([401, 404, 500])("a vault that answers %i to the grant leaves nothing granted, and the page says so", async (status) => {
    const id = app();
    putStatus = status;
    const res = await allow(asks(id, { types: "task" }), WORK);
    await saysAgain(res, "grant_failed");
    nothingKept(id);
  });

  test("a vault name still reserved after a rename brings the page back too", async () => {
    const id = app();
    setSetting(db, "vault_rename_reserved:work" as never, new Date(Date.now() + 60_000).toISOString());
    await saysAgain(await allow(asks(id, { types: "task" }), WORK), "grant_failed");
    nothingKept(id);
  });

  test("an app unapproved while its Allow was running isn't approved again by the page", async () => {
    const id = app();
    const forward = deps.forward;
    deps.forward = async (req) => {
      if (req.method === "PUT") db.prepare("UPDATE clients SET status = 'pending' WHERE client_id = ?").run(id);
      return forward?.(req);
    };
    expect((await allow(asks(id, { types: "task" }), WORK)).status).toBe(403);
    expect(getClient(db, id)?.status).toBe("pending");
    await until(() => grants.size === 0);
    nothingKept(id);
  });

  test("a type the vault itself won't grant comes back as that", async () => {
    putStatus = 400;
    await saysAgain(await allow(asks(app(), { types: "task" }), WORK), "types_refused");
  });

  test("a type the app didn't ask for is refused; none ticked asks again", async () => {
    const id = app();
    expect((await allow(asks(id, { types: "task" }), [["vault_pick", "work"], ["granted_type", "diary"]])).status).toBe(400);
    await saysAgain(await allow(asks(id, { types: "task" }), [["vault_pick", "work"]]), "types_none");
    expect(grants.size).toBe(0);
    nothingKept(id);
  });

  test("access asked beside the types can't ride in on the form", async () => {
    const id = app();
    const res = await allow(asks(id, { types: "task" }), [...WORK, ["extra_scope", "vault:admin"]]);
    expect(res.status).toBe(400);
    expect(grants.size).toBe(0);
  });

  test("the whole vault it held before ends: tokens, remembered consent, and the like-named app's consent", async () => {
    const id = app();
    const twin = app();
    const whole = await redeem(id, await allow(asks(id), [["vault_pick", "work"]]));
    recordGrant(db, userId, twin, ["vault:work:read"]);
    expect(findGrant(db, userId, id)).not.toBeNull();

    await redeem(id, await allow(asks(id, { types: "task" }), WORK));
    expect((await token({ grant_type: "refresh_token", refresh_token: whole.body.refresh_token, client_id: id })).status).toBe(400);
    expect(findGrant(db, userId, id)).toBeNull();
    expect(findGrant(db, userId, twin)).toBeNull();
  });

  test("its refresh keeps what is stored beside it to the letter; text that isn't a claim mints nothing", async () => {
    const id = app();
    const first = await redeem(id, await allow(asks(id, { types: "task" }), WORK));
    const grant = [...grants.keys()][0]?.split("/")[1];
    const later = `{"grant":"${grant}", "paths":["/a"]}`;
    db.prepare("UPDATE tokens SET permissions = ? WHERE client_id = ? AND refresh_token_hash IS NOT NULL").run(later, id);
    const res = await token({ grant_type: "refresh_token", refresh_token: first.body.refresh_token, client_id: id });
    const next = (await res.json()) as { access_token: string; refresh_token: string };
    expect((await validateAccessToken(db, next.access_token, ISSUER)).payload.permissions).toEqual({ grant, paths: ["/a"] });
    expect(findRefreshToken(db, next.refresh_token)?.permissions).toBe(later);

    db.prepare("UPDATE tokens SET permissions = '[]' WHERE client_id = ? AND refresh_token_hash IS NOT NULL").run(id);
    expect((await token({ grant_type: "refresh_token", refresh_token: next.refresh_token, client_id: id })).status).toBe(400);
  });

  test("giving the token back ends the grant at the vault", async () => {
    const id = app();
    const got = await redeem(id, await allow(asks(id, { types: "task" }), WORK));
    expect(grants.size).toBe(1);
    await handleRevoke(db, new Request(`${ISSUER}/oauth/revoke`, { method: "POST", body: new URLSearchParams({ token: got.body.refresh_token, client_id: id }) }), deps);
    expect(grants.size).toBe(0);
  });

  test("a code nobody redeemed: its grant is taken away at the next Allow, and a redeemed one's stays", async () => {
    const id = app();
    await allow(asks(id, { types: "task" }), WORK);
    const left = [...grants.keys()][0] as string;
    const other = app("Other");
    await redeem(other, await allow(asks(other, { types: "task" }), WORK));
    const kept = [...grants.keys()][1] as string;
    db.prepare("UPDATE auth_codes SET expires_at = '2020-01-01T00:00:00.000Z'").run();
    await allow(asks(app("Third"), { types: "task" }), WORK);
    await until(() => !grants.has(left));
    expect(grants.has(kept)).toBe(true);
  });

  test("a code redeemed in its minute, still signing when the minute passed, keeps its grant and its row", async () => {
    const id = app();
    await allow(asks(id, { types: "task" }), WORK);
    const left = [...grants.keys()][0] as string;
    // As redeemAuthCode leaves it just before the minute ends; the key is written only when the token is signed.
    const at = new Date(Date.now() - 1000).toISOString();
    db.prepare("UPDATE auth_codes SET used_at = ?, expires_at = ?").run(at, at);
    await allow(asks(app("Other"), { types: "task" }), WORK);
    expect(grants.has(left)).toBe(true);
    expect(db.prepare("SELECT count(*) AS n FROM auth_codes WHERE client_id = ?").get(id)).toEqual({ n: 1 });
  });

  test("a member can hold an app to types on a vault they have, and not past their role", async () => {
    const bob = (await createUser(db, "bob", "pw", { allowMulti: true })).id;
    setUserVaults(db, bob, ["work"]);
    cookie = `${CSRF_COOKIE_NAME}=t; ${buildSessionCookie(createSession(db, { userId: bob }).id, 86400)}`;
    const id = app();
    expect((await allow(asks(id, { types: "task" }), [["vault_pick", "default"], ["granted_type", "task"]])).headers.get("location") ?? "").not.toContain("code=");
    expect(grants.size).toBe(0);
    expect((await redeem(id, await allow(asks(id, { types: "task" }), WORK))).status).toBe(200);
    // making a vault is the owner's
    expect((await allow(asks(id), [["vault_pick", ":new:"], ["new_vault", "bobs"]])).status).toBe(403);
    expect(created).toEqual([]);
  });
});

describe("an app that names no types (Claude, ChatGPT), held to some by the person", () => {
  /** The ask as Claude's: the connector's own vault, admin beside read and write. */
  const claude = (id: string) => asks(id, { scope: "vault:work:read vault:work:write vault:work:admin" });
  const ONLY: [string, string][] = [["only_types", "1"], ["granted_scope_present", "1"], ["granted_scope", "vault:work:read"], ["granted_scope", "vault:work:write"]];
  const hidden = (html: string, name: string) => new RegExp(`type="hidden" name="${name}" value="([^"]*)"`).exec(html)?.[1] ?? "";
  /** Ticks "Only some types"; the page that comes back, and the ask as its form posts it. */
  const pick = async (id: string, form = ONLY, ask = claude(id)) => {
    const res = await allow(ask, form);
    const html = await res.text();
    return { status: res.status, html, next: { ...ask, scope: hidden(html, "scope"), types: hidden(html, "types") } };
  };

  test("the page offers it, unticked; left so, the app gets the whole vault as before", async () => {
    const id = app("Claude");
    const html = await get(claude(id)).text();
    expect(html).toContain('name="only_types"');
    expect(box(html, "only_types", "1")).toBe(false);
    const got = await redeem(id, await allow(claude(id), ONLY.slice(1)));
    expect((await validateAccessToken(db, got.body.access_token, ISSUER)).payload.permissions).toBeUndefined();
    expect(got.body.scope).toBe("vault:work:read vault:work:write");
    expect(grants.size).toBe(0);
  });

  test("ticked, the vault's own types come back to pick from, none ticked and nothing granted; the picked ones are what it gets", async () => {
    const id = app("Claude");
    const page = await pick(id, [...ONLY, ["granted_scope", "vault:work:admin"], ["extra_scope", "account:self:admin"]]);
    expect(page.status).toBe(200);
    nothingKept(id);
    for (const t of ["task", "diary", "project/note"]) expect([t, box(page.html, "granted_type", t)]).toEqual([t, false]);
    expect(page.html).not.toContain('name="granted_type" value="parachute"'); // no grant may name it
    expect(page.next.scope).toBe("vault:work:read vault:work:write"); // nothing beside read and write rides along
    expect(page.html).not.toContain('name="only_types"');

    const got = await redeem(id, await allow(page.next, [...ONLY.slice(1), ["granted_type", "task"]]));
    expect(got.status).toBe(200);
    expect([...grants.values()].map((g) => g.types)).toEqual([{ task: ["read", "create", "update", "delete"] }]);
    const { payload } = await validateAccessToken(db, got.body.access_token, ISSUER);
    expect(`work/${(payload.permissions as { grant: string }).grant}`).toBe([...grants.keys()][0] as string);
    expect(findGrant(db, userId, id)).toBeNull();
  });

  test("asked again, by it or another registration of it, the page starts from what it was held to; never from a stranger's of its name", async () => {
    const id = app("Claude");
    await redeem(id, await allow((await pick(id)).next, [...ONLY.slice(1), ["granted_type", "task"]]));
    for (const again of [id, app("Claude")]) {
      expect(box(await get(claude(again)).text(), "only_types", "1")).toBe(true);
      const page = await pick(again);
      expect([box(page.html, "granted_type", "task"), box(page.html, "granted_type", "diary")]).toEqual([true, false]);
    }
    const stranger = registerClient(db, { redirectUris: ["https://elsewhere.example/cb"], clientName: "Claude" }).client.clientId;
    expect(box(await get({ ...claude(stranger), redirect_uri: "https://elsewhere.example/cb" }).text(), "only_types", "1")).toBe(false);
    // given the whole vault since, it starts there
    await redeem(id, await allow(claude(id), ONLY.slice(1)));
    db.prepare("DELETE FROM grants").run();
    expect(box(await get(claude(id)).text(), "only_types", "1")).toBe(false);
  });

  test("held to types in a folder, then asked for no types: the page offers the same folder with them, and Approve keeps it", async () => {
    const id = app("Task board");
    await redeem(id, await allow({ ...claude(id), types: "task", paths: "Todo/" }, [...ONLY.slice(1), ["granted_type", "task"], ["granted_path", "Todo/"]]));
    const page = await pick(id);
    expect(page.html).not.toContain("anywhere in this vault");
    expect(page.html).toContain('name="granted_path" value="Todo/"');
    await redeem(id, await allow({ ...page.next, paths: hidden(page.html, "paths") }, [...ONLY.slice(1), ["granted_type", "task"], ["granted_path", "Todo/"]]));
    expect([...grants.values()].at(-1)).toMatchObject({ types: { task: expect.any(Array) }, paths: ["Todo/"] });
    // signed out while picking: the sign-in goes back to the first page, not to an ask of folders with no types
    const signedIn = cookie;
    cookie = cookie.split("; ").filter((c) => c.includes("csrf")).join("; ");
    const login = await allow({ ...page.next, paths: hidden(page.html, "paths") }, [["types_of", "work"], ["granted_type", "task"]]);
    cookie = signedIn;
    expect(login.status).toBe(401);
    const form = await login.text();
    expect([hidden(form, "types"), hidden(form, "paths"), hidden(form, "only_types")]).toEqual(["", "", "1"]);
  });

  test("the page to pick from names the folder it keeps, also when it comes back; the person may let the types be anywhere instead", async () => {
    const id = app("Task board");
    const folders = async (paths: string) => redeem(id, await allow({ ...claude(id), types: "task", paths }, [...ONLY.slice(1), ["granted_type", "task"], ...paths.split(/(?<=\/) /).map((f): [string, string] => ["granted_path", f])]));
    await folders("Todo/");
    const page = await pick(id);
    const ask = { ...page.next, paths: hidden(page.html, "paths") };
    const here: [string, string][] = [...ONLY.slice(1), ["types_of", "work"], ["granted_path", "Todo/"]];
    expect(seen(page.html)).toContain("Only in Todo/ and the folders inside, as last time.");
    const back = await saysAgain(await allow(ask, here), "types_none");
    expect(seen(back)).toContain("Only in Todo/ and the folders inside, as last time.");
    expect(box(back, "any_folder", "1")).toBe(false);
    expect(box(await saysAgain(await allow(ask, [...here, ["any_folder", "1"]]), "types_none"), "any_folder", "1")).toBe(true);
    await redeem(id, await allow(ask, [...here, ["granted_type", "task"], ["any_folder", "1"]]));
    expect("paths" in [...grants.values()].at(-1)!).toBe(false);
    // two folders are there to untick
    await folders("Todo/ Work/");
    expect(seen((await pick(id)).html)).toContain("Only in these folders and the folders inside, as last time.");
    // the app's own ask for a folder is not the person's to widen by a field the page never drew
    const own = await get({ ...claude(id), types: "task", paths: "Todo/" }).text();
    expect(own).not.toContain('name="any_folder"');
    await redeem(id, await allow({ ...claude(id), types: "task", paths: "Todo/" }, [...ONLY.slice(1), ["granted_type", "task"], ["granted_path", "Todo/"], ["any_folder", "1"]]));
    expect([...grants.values()].at(-1)).toMatchObject({ paths: ["Todo/"] });
  });

  test("held to some types in one vault and given all of another since: an ask that names no vault still starts ticked", async () => {
    const id = app("ChatGPT");
    const ask = asks(id);
    const first = await pick(id, [["only_types", "1"], ["vault_pick", "work"]], ask);
    await redeem(id, await allow(first.next, [["granted_type", "task"]]));
    await redeem(id, await allow(ask, [["vault_pick", "default"]]));
    expect(box(await get(ask).text(), "only_types", "1")).toBe(true);
  });

  test("a vault with more types than one app may have lists them all; too many ticked asks again", async () => {
    vaultHas = Array.from({ length: 70 }, (_, i) => `t${i}`);
    const id = app("Claude");
    const page = await pick(id);
    expect(page.html.match(/name="granted_type"/g)).toHaveLength(70);
    const all = vaultHas.map((t): [string, string] => ["granted_type", t]);
    await saysAgain(await allow(page.next, [...ONLY.slice(1), ...all]), "types_many");
    nothingKept(id);
    expect((await redeem(id, await allow(page.next, [...ONLY.slice(1), ...all.slice(0, 64)]))).status).toBe(200);
  });

  test.each([
    ["every vault picked", { scope: "vault:read vault:write" }, [["vault_pick", ":account:"]], "types_pick_vault"],
    ["a new vault picked", { scope: "vault:read vault:write" }, [["vault_pick", ":new:"], ["new_vault", "fresh"]], "types_new_vault"],
    ["only admin ticked", {}, [["granted_scope_present", "1"], ["granted_scope", "vault:work:admin"]], "types_level"],
  ] as [string, Record<string, string>, [string, string][], CardError][])("%s: it says so, keeps the choice and grants nothing", async (_what, over, form, card) => {
    const id = app("Claude");
    const html = await saysAgain(await allow({ ...claude(id), ...over }, [["only_types", "1"], ...form]), card);
    expect(box(html, "only_types", "1")).toBe(true);
    expect(created).toEqual([]);
    expect(grants.size).toBe(0);
    nothingKept(id);
  });

  test("a vault with no types, or one that doesn't answer: nothing is granted, never the whole vault instead", async () => {
    const id = app("Claude");
    vaultHas = [];
    await saysAgain(await allow(claude(id), ONLY), "types_empty");
    vaultHas = null;
    await saysAgain(await allow(claude(id), ONLY), "types_unknown");
    vaultHas = ["meeting note", "réunion"];
    await saysAgain(await allow(claude(id), ONLY), "types_unnamable");
    nothingKept(id);
  });

  test("a type whose name a grant can't hold is left out and said to be, never split into two others", async () => {
    vaultHas = ["meeting", "meeting note", "réunion"];
    const id = app("Claude");
    const page = await pick(id);
    expect(page.status).toBe(200);
    expect(page.next.types).toBe("meeting");
    expect(page.html).toContain("2 more types can't be picked");
    // said again with the page after a slip
    const again = await saysAgain(await allow({ ...page.next, types_of: "work", types_unnamable: "2" }, ONLY.slice(1)), "types_none");
    expect(again).toContain("2 more types can't be picked");
  });

  test("signed out while picking: after the sign-in it starts over with the box ticked, never with every type ticked", async () => {
    const id = app("Claude");
    const page = await pick(id);
    expect(hidden(page.html, "types_of")).toBe("work");
    const signedIn = cookie;
    cookie = `${CSRF_COOKIE_NAME}=t`;
    const login = await allow({ ...page.next, types_of: "work" }, [...ONLY.slice(1), ["granted_type", "task"]]);
    expect(login.status).toBe(401);
    const html = await login.text();
    expect(html).not.toContain('name="types"');
    const back = await handleAuthorizePost(
      db,
      new Request(`${ISSUER}/oauth/authorize`, {
        method: "POST",
        body: new URLSearchParams([...[...html.matchAll(/type="hidden" name="([^"]+)" value="([^"]*)"/g)].map((m): [string, string] => [m[1]!, m[2]!]), ["__csrf", "t"], ["username", "owner"], ["password", "pw"]]),
        headers: { "content-type": "application/x-www-form-urlencoded", cookie, origin: ISSUER },
      }),
      deps,
    );
    expect(back.status).toBe(302);
    cookie = signedIn;
    const first = await get(Object.fromEntries(new URL(back.headers.get("location") as string, ISSUER).searchParams)).text();
    expect(box(first, "only_types", "1")).toBe(true);
    expect(first).not.toContain('name="granted_type"');
    nothingKept(id);
  });

  test("a person who doesn't reach the vault is shown none of its types", async () => {
    const bob = (await createUser(db, "bob", "pw", { allowMulti: true })).id;
    setUserVaults(db, bob, ["default"]);
    cookie = `${CSRF_COOKIE_NAME}=t; ${buildSessionCookie(createSession(db, { userId: bob }).id, 86400)}`;
    const page = await pick(app("Claude"));
    expect(page.status).toBe(400);
    expect(page.html).not.toContain("diary");
  });

  test("not offered where it can't hold: Parachute's own app, the whole account, or two vaults", async () => {
    const own = registerClient(db, { redirectUris: ["http://127.0.0.1/cb"], clientName: "Parachute" }).client.clientId;
    const offered = async (p: Record<string, string>) => (await get(p).text()).includes('name="only_types"');
    expect(await offered({ ...claude(own), redirect_uri: "http://127.0.0.1/cb" })).toBe(false);
    expect(await offered(asks(app(), { scope: "account:vaults" }))).toBe(false);
    expect(await offered(asks(app(), { scope: "vault:work:read vault:default:read" }))).toBe(false);
    expect((await allow({ ...claude(own), redirect_uri: "http://127.0.0.1/cb" }, ONLY)).status).toBe(400);
  });
});

describe("a vault of the app's own, made at Allow", () => {

  test.each([
    ["an existing vault's name", "work", "vault_taken"],
    ["a name with a slash", "a/../b", "vault_name"],
    ["capitals", "Work", "vault_name"],
    ["no name", " ", "vault_name"],
  ] as [string, string, CardError][])("%s: nothing is made or granted, and the page keeps what was typed", async (_why, name, card) => {
    const id = app();
    const res = await allow(asks(id, { types: "task" }), NEW(name));
    expect(await saysAgain(res, card)).toContain(`name="new_vault" value="${name}"`);
    expect(created).toEqual([]);
    expect(grants.size).toBe(0);
    nothingKept(id);
  });

  test.each([
    ["refuses", async (): Promise<ProvisionVaultResult> => ({ ok: false, status: 500, message: "disk full" })],
    ["throws", async (): Promise<ProvisionVaultResult> => Promise.reject(new Error("no vault running"))],
  ])("a making that %s grants nothing, with or without types", async (_how, broken) => {
    create = broken;
    const id = app();
    for (const over of [{ types: "task" }, {}] as Record<string, string>[]) {
      await saysAgain(await allow(asks(id, over), NEW("fresh")), "vault_failed");
    }
    expect(grants.size).toBe(0);
    nothingKept(id);
  });

  test("an app unapproved while its vault was being made gets no code", async () => {
    const id = app();
    const made = create;
    create = (name) => (db.prepare("UPDATE clients SET status = 'pending' WHERE client_id = ?").run(id), made(name));
    const res = await allow(asks(id), NEW("fresh"));
    expect(res.status).toBe(403);
    expect(await res.text()).toMatch(/fresh[^<]* was made for this app, and nothing was granted/);
    nothingKept(id);
  });

  test("an app deleted while its vault was being made: the page says which vault was left", async () => {
    const id = app();
    const made = create;
    create = async (name) => {
      const r = await made(name);
      deleteClient(db, id);
      return r;
    };
    const res = await allow(asks(id, { types: "task" }), NEW("fresh"));
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("The vault <code>fresh</code> was made for this app, and nothing was granted.");
    expect(grants.size).toBe(0);
    nothingKept(id);
  });

  test("made again under the name of a vault the app had and the owner deleted: it is still said to be left", async () => {
    const id = app();
    expect((await redeem(id, await allow(asks(id, { types: "task" }), NEW("fresh")))).status).toBe(200);
    vaults = ["default", "work"];
    db.prepare("DELETE FROM vault_owners WHERE vault_name = 'fresh'").run();
    await Bun.sleep(2);
    putStatus = 503;
    const html = await saysAgain(await allow(asks(id, { types: "task" }), NEW("fresh")), "grant_failed");
    expect(created).toEqual(["fresh", "fresh"]);
    expect(html).toContain("The vault <code>fresh</code> was made for this app");
    expect(box(html, "vault_pick", "fresh")).toBe(true);
    // another app given the whole account doesn't make it less so
    issueAuthCode(db, { clientId: app("Other"), userId, redirectUri: HOME, scopes: ["account:self:vaults"], codeChallenge: "x", codeChallengeMethod: "S256" });
    expect(await saysAgain(await allow(asks(id, { types: "task" }), [["vault_pick", "fresh"], ["granted_type", "task"]]), "grant_failed")).toContain("was made for this app");
    // given with the whole account since: it is the app's, not left behind
    issueAuthCode(db, { clientId: id, userId, redirectUri: HOME, scopes: ["account:self:vaults"], codeChallenge: "x", codeChallengeMethod: "S256" });
    expect(await saysAgain(await allow(asks(id, { types: "task" }), [["vault_pick", "fresh"], ["granted_type", "task"]]), "grant_failed")).not.toContain("was made for this app");
  });

  test("a new vault named like one this app has: refused right after too, and the one it has isn't picked for the person", async () => {
    const id = app();
    expect((await redeem(id, await allow(asks(id, { types: "task" }), NEW("fresh")))).status).toBe(200);
    // the app asks again: another request, so not a second press of the first
    const next = () => asks(id, { types: "task", code_challenge: randomBytes(32).toString("base64url") });
    for (const [form, why] of [[NEW("fresh"), "vault_taken"], [NEW("fresh").slice(0, 2), "types_none"]] as [[string, string][], CardError][]) {
      const html = await saysAgain(await allow(next(), form), why);
      expect([box(html, "vault_pick", "fresh"), box(html, "vault_pick", ":new:")], why).toEqual([false, true]);
      expect(html).not.toContain("was made for this app");
      expect(html).toContain('name="new_vault" value="fresh"');
    }
    expect(grants.size).toBe(1);
    // picked by name it is the app's own, not one left behind
    putStatus = 503;
    expect(await saysAgain(await allow(next(), [["vault_pick", "fresh"], ["granted_type", "task"]]), "grant_failed")).not.toContain("was made for this app");
    putStatus = 201;
    // nor is the app's first request sent again, word for word, with no page id or one the app made up
    for (const extra of [[], [["page_id", ""]], [["page_id", "x"]]] as [string, string][][])
      await saysAgain(await allow(asks(id, { types: "task" }), [...NEW("fresh"), ...extra]), "vault_taken");
  });

  test("only one page's Allow pressed again gets the vault it made: not the same address opened again, nor more ticked", async () => {
    const id = app();
    const ask = asks(id, { types: "task diary" });
    const first = pageId(await get(ask).text());
    const press = (page: [string, string], ...more: [string, string][]) => allow(ask, [...NEW("fresh"), ...more, page]);
    expect((await press(first)).status).toBe(302);
    expect((await press(first)).status).toBe(302);
    const drawn = get(ask);
    expect(drawn.headers.get("cache-control")).toBe("no-store"); // or the browser could show the first page for it
    const second = pageId(await drawn.text());
    expect(second[1]).not.toBe(first[1]);
    await saysAgain(await press(second), "vault_taken");
    await saysAgain(await press(first, ["granted_type", "diary"]), "vault_taken");
    // the page an error brings back is another page too
    expect(pageId(await saysAgain(await press(second), "vault_taken"))[1]).not.toBe(second[1]);
  });

  test("an Allow that made its vault and failed, pressed again: the same answer, naming the vault, and nothing is tried", async () => {
    const id = app();
    const ask = asks(id, { types: "task" });
    const form = [...NEW("fresh"), pageId(await get(ask).text())];
    putStatus = 503;
    await saysAgain(await allow(ask, form), "grant_failed");
    putStatus = 201;
    const html = await saysAgain(await allow(ask, form), "grant_failed");
    expect(html).toContain("The vault <code>fresh</code> was made for this app");
    expect(box(html, "vault_pick", "fresh")).toBe(true);
    nothingKept(id);
    expect(grants.size).toBe(0);
    // much later the page is no longer known, and the name is just in use
    deps.now = () => new Date(Date.now() + 16 * 60_000);
    await saysAgain(await allow(ask, form), "vault_taken");
    expect(created).toEqual(["fresh"]);
  });

  test("a failed page can't reach the vault once another app has it, nor after the hub went back a release and came forward", async () => {
    const failed = async (name: string) => {
      const id = app();
      const ask = asks(id, { types: "task" });
      const form = [...NEW(name), pageId(await get(ask).text())];
      putStatus = 503;
      await saysAgain(await allow(ask, form), "grant_failed");
      putStatus = 201;
      return { id, again: () => allow(ask, form) };
    };
    const a = await failed("theirs");
    expect((await allow(asks(app("Other")), [["vault_pick", "theirs"]])).status).toBe(302);
    const spent = await saysAgain(await a.again(), "page_used");
    expect(spent).not.toContain("was made for this app");
    expect(box(spent, "vault_pick", "theirs")).toBe(false);
    expect(findGrant(db, userId, a.id)).toBeNull();
    expect(grants.size).toBe(0);
    // an older hub gives the app the vault and takes it back, and knows nothing of `given_at`
    const b = await failed("older");
    db.close();
    db = openHubDb(hubDbPath(dir));
    recordGrant(db, userId, b.id, ["vault:older:read"], new Date());
    revokeGrant(db, userId, b.id);
    await saysAgain(await b.again(), "vault_taken");
    expect(grants.size).toBe(0);
  });

  test("two Allows of one app in the same instant: each page is answered with its own code, and never the other's", async () => {
    const id = app();
    const at = new Date();
    deps.now = () => at;
    const press = async (name: string) => {
      const ask = asks(id);
      const form = [...NEW(name), pageId(await get(ask).text())];
      return { again: () => allow(ask, form), first: await allow(ask, form) };
    };
    const [a, b] = [await press("one"), await press("two")];
    for (const p of [a, b]) expect((await p.again()).headers.get("location")).toBe(p.first.headers.get("location"));
    expect((await redeem(id, a.first)).status).toBe(200);
    await saysAgain(await a.again(), "page_used");
    expect((await b.again()).headers.get("location")).toBe(b.first.headers.get("location"));
  });

  test("an app whose own address carries `code` and `error` is answered twice alike too", async () => {
    const at = "https://app.example/cb?code=theirs&error=0";
    const id = registerClient(db, { redirectUris: [at], clientName: "Odd" }).client.clientId;
    const ask = asks(id, { redirect_uri: at });
    const form = [...NEW("fresh"), pageId(await get(ask).text())];
    const first = await allow(ask, form);
    expect(first.status).toBe(302);
    expect((await allow(ask, form)).headers.get("location")).toBe(first.headers.get("location"));
  });

  test("a vault that never answers doesn't hold the app's next Allow up for good", async () => {
    const id = app();
    const forward = deps.forward!;
    let asked = 0;
    deps.vaultAnswersMs = 1000;
    // as the hub's own way to a vault: nothing comes back until the call is given up, then 499
    let ending: Request | undefined;
    deps.forward = (req) => {
      asked++;
      if (req.method === "DELETE") ending = req;
      return new Promise((done) => req.signal.addEventListener("abort", () => done(new Response(null, { status: 499 }))));
    };
    const stuck = allow(asks(id, { types: "task" }), WORK);
    while (asked === 0) await Bun.sleep(5);
    const next = allow(asks(id), [["vault_pick", "work"]]);
    await saysAgain(await stuck, "grant_failed");
    expect((await next).status).toBe(302);
    // the grant it may have kept is still being ended: waiting stopped, not the call
    await until(() => ending !== undefined);
    expect(ending!.signal.aborted).toBe(false);
    // nor one that starts its answer and stops
    deps.forward = async (req) =>
      new Response(new ReadableStream({ start: (c) => (c.enqueue(new TextEncoder().encode("[")), req.signal.addEventListener("abort", () => c.error(req.signal.reason))) }));
    await saysAgain(await allow(asks(id, { only_types: "1" }), [["vault_pick", "work"]]), "types_unknown");
    deps.forward = forward;
  }, 60_000);

  test("a second press makes nothing: it is answered without asking for the vault again, and not at all once the app is unapproved", async () => {
    const id = app();
    const form = [...NEW("fresh"), pageId(await get(asks(id)).text())];
    const first = await allow(asks(id), form);
    create = () => Promise.reject(new Error("asked again"));
    expect((await allow(asks(id), form)).headers.get("location")).toBe(first.headers.get("location"));
    db.prepare("UPDATE clients SET status = 'pending' WHERE client_id = ?").run(id);
    expect((await allow(asks(id), form)).status).toBe(403);
  });

  test("less given on another page while the vault is being made: that later answer stands", async () => {
    const id = app();
    const made = create;
    let less: Promise<Response> | undefined;
    create = async (name) => {
      const res = await made(name);
      less = allow(asks(id, { types: "task" }), [["vault_pick", name], ["granted_type", "task"]]);
      await Bun.sleep(100); // it could be answered meanwhile
      return res;
    };
    const whole = await allow(asks(id), [...NEW("fresh"), pageId(await get(asks(id)).text())]);
    expect((await redeem(id, await less!)).status).toBe(200);
    expect((await redeem(id, whole)).status).toBe(400);
    expect(findGrant(db, userId, id)).toBeNull();
  });

  test("a vault the app was given and never came back for isn't said to be left, once its code is cleaned up", async () => {
    const id = app();
    expect((await allow(asks(id, { types: "task" }), NEW("fresh"))).status).toBe(302);
    db.prepare("UPDATE auth_codes SET expires_at = ?").run(new Date(Date.now() - 1000).toISOString());
    putStatus = 503;
    const onIt: [string, string][] = [["vault_pick", "fresh"], ["granted_type", "task"]];
    const html = await saysAgain(await allow(asks(id, { types: "task" }), onIt), "grant_failed");
    expect(db.prepare("SELECT count(*) AS n FROM auth_codes").get()).toEqual({ n: 0 });
    expect(html).not.toContain("was made for this app");
  });

  test("what counts as given: access that reaches that vault, another app's by its name, kept through a rename; and any vault from before this was kept", async () => {
    const id = app();
    const given = (name: string) => vaultsMadeFor(db, userId, id).find((v) => v.name === name)?.given;
    const other = (await createUser(db, "other", "pw", { allowMulti: true })).id;
    const give = (scope: string, clientId = id, user = userId) => recordVaultsGiven(db, { clientId, userId: user, scopes: [scope], at: new Date().toISOString() });
    const make = (name: string) => (recordVaultOwner(db, name, userId), recordVaultMadeFor(db, name, id));
    for (const [scope, reaches] of [
      ["vault:one:read", true],
      ["account:self:vaults:one:write", true],
      ["account:self:vaults", true],
      ["account:vaults", true],
      ["account:self:vaults:*:read", true],
      ["account:self:admin", true], // mints for any vault
      ["account:self:vaults:one", true], // the older form, a vault's name and no level
      ["account:self:read", false], // names and settings, nothing in a vault
      ["account:self:vaults:create", false],
      ["vault:read", false],
      ["account:self:vaults:read", false],
      ["vault:one-more:write", false],
      ["account:self:vaults:other:write", false],
      ["profile", false],
    ] as [string, boolean][]) {
      make("one"); // made again: starts over
      expect(given("one")).toBe(false);
      give(scope, app("Other")); // another app: only the vault by its name
      expect(given("one"), `${scope}, another app`).toBe(reaches && scope.includes(":one"));
      make("one");
      give(scope);
      expect(given("one"), scope).toBe(reaches);
    }
    // "every vault" is every vault of the person who said so
    make("one");
    give("account:self:vaults", id, other);
    expect(given("one")).toBe(false);
    give("vault:one:read", id, other);
    expect(given("one")).toBe(true);
    renameVaultOwner(db, "one", "two");
    expect(given("two")).toBe(true);

    make("older");
    db.exec("ALTER TABLE vault_owners DROP COLUMN given_at");
    ensureNarrowedApps(db);
    expect(given("older")).toBe(true);
    make("newer");
    ensureNarrowedApps(db); // at the next start: nothing to add, nothing marked
    expect(given("newer")).toBe(false);
  });

  test("pressed twice, one vault is made and both answers are for it", async () => {
    const id = app();
    const form = [...NEW("fresh"), pageId(await get(asks(id, { types: "task" })).text())];
    const both = await Promise.all([allow(asks(id, { types: "task" }), form), allow(asks(id, { types: "task" }), form)]);
    expect(both.map((r) => r.status)).toEqual([302, 302]);
    expect(created).toEqual(["fresh"]);
    // one answer, given twice: one code, one grant at the vault
    expect(both[0]!.headers.get("location")).toBe(both[1]!.headers.get("location"));
    expect(grants.size).toBe(1);
    expect((await redeem(id, both[1]!)).body.scope).toBe("vault:fresh:read vault:fresh:write");
  });

  test("pressed again after the app used its answer, or after the owner took the access back or gave less: nothing is given", async () => {
    const pressed = async (id: string, name: string, more: Record<string, string> = {}, ticked: [string, string][] = []) => {
      const ask = asks(id, more);
      const form = [...NEW(name), ...ticked, pageId(await get(ask).text())];
      return { again: () => allow(ask, form), first: await allow(ask, form) };
    };
    const count = () => (db.prepare("SELECT count(*) AS n FROM auth_codes WHERE used_at IS NULL").get() as { n: number }).n;
    for (const more of [{}, { types: "task" }] as Record<string, string>[]) {
      const id = app();
      const p = await pressed(id, `used-${more.types ?? "all"}`, more);
      const got = await redeem(id, p.first);
      expect(got.status).toBe(200);
      await saysAgain(await p.again(), "page_used");
      await handleRevoke(db, new Request(`${ISSUER}/oauth/revoke`, { method: "POST", body: new URLSearchParams({ token: got.body.refresh_token, client_id: id }) }), deps);
      await saysAgain(await p.again(), "page_used");
    }
    // consent taken back while the code is still out
    const id = app();
    const back = await pressed(id, "back");
    expect(revokeGrant(db, userId, id)).toBe(true);
    await saysAgain(await back.again(), "page_used");
    // nor does saying yes again, on a later page, bring the first page back
    expect((await allow(asks(id), [["vault_pick", "back"]])).status).toBe(302);
    await saysAgain(await back.again(), "page_used");
    // less given on a later page, with no types; of another vault, it leaves the page as it was
    const both = await pressed(id, "both");
    expect((await allow(asks(id, { scope: "vault:read" }), [["vault_pick", "work"], ["extra_scope", "account:self:read"]])).status).toBe(302);
    expect((await both.again()).status).toBe(302);
    expect((await allow(asks(id, { scope: "vault:read" }), [["vault_pick", "both"]])).status).toBe(302);
    await saysAgain(await both.again(), "page_used");
    // fewer types given on a later page: the first code is dead too
    const less = await pressed(id, "less", { types: "task diary" }, [["granted_type", "diary"]]);
    expect((await allow(asks(id, { types: "task" }), [["vault_pick", "less"], ["granted_type", "task"]])).status).toBe(302);
    const out = count();
    await saysAgain(await less.again(), "page_used");
    expect(count()).toBe(out);
    expect((await redeem(id, less.first)).status).toBe(400);
  });

  test("a page id the hub didn't give this session for this ask is no page, on the first press too", async () => {
    const id = app();
    const ask = asks(id, { types: "task" });
    const theirs = pageId(await get(asks(app("Other"), { types: "task" })).text());
    const own = cookie;
    cookie = `${CSRF_COOKIE_NAME}=t; ${buildSessionCookie(createSession(db, { userId }).id, 86400)}`;
    const elsewhere = pageId(await get(ask).text());
    cookie = own;
    for (const [i, page] of ([["page_id", "x"], ["page_id", "x.y"], theirs, elsewhere] as [string, string][]).entries()) {
      const form = [...NEW(`made-up-${i}`), page];
      expect((await allow(ask, form)).status).toBe(302);
      await saysAgain(await allow(ask, form), "vault_taken");
    }
  });

  test("made, but the vault didn't take the grant: Allow again uses the vault just made", async () => {
    const id = app();
    putStatus = 503;
    const form = [...NEW("fresh"), pageId(await get(asks(id, { types: "task" })).text())];
    const res = await allow(asks(id, { types: "task" }), form);
    const html = await saysAgain(res, "grant_failed");
    nothingKept(id);
    // the page says the vault is there now, and starts on it, so nobody finds an empty vault they can't place
    const says = "The vault <code>fresh</code> was made for this app";
    expect(html).toContain(says);
    expect([box(html, "vault_pick", "fresh"), box(html, "vault_pick", ":new:")]).toEqual([true, false]);
    // and again when the next try, on that vault, fails too; not of a vault that was there before
    const onIt: [string, string][] = [["vault_pick", "fresh"], ["granted_type", "task"]];
    expect(await saysAgain(await allow(asks(id, { types: "task" }), onIt), "grant_failed")).toContain(says);
    expect(await saysAgain(await allow(asks(id, { types: "task" }), [["vault_pick", "fresh"]]), "types_none")).toContain(says);
    vaults = ["default", "work"]; // removed outside the hub: not said to be there to pick
    expect(await saysAgain(await allow(asks(id, { types: "task" }), [["vault_pick", "fresh"]]), "types_none")).not.toContain("was made for this app");
    vaults.push("fresh");
    expect(await saysAgain(await allow(asks(id, { types: "task" }), WORK), "grant_failed")).not.toContain("was made for this app");
    putStatus = 201;
    expect((await redeem(id, await allow(asks(id, { types: "task" }), onIt))).status).toBe(200);
    // the page that failed can't go on with it now: the vault was given on another
    await saysAgain(await allow(asks(id, { types: "task" }), form), "page_used");
    expect(created).toEqual(["fresh"]);
    // another app can't take it by naming it
    await saysAgain(await allow(asks(app("Other"), { types: "task" }), NEW("fresh")), "vault_taken");
  });
});

describe("Allow, while something else happens", () => {
  const TYPED = { types: "task diary" };
  /** One page, drawn by the hub, and the ways to answer it. */
  const page = async (id: string, more: Record<string, string>, form: [string, string][]) => {
    const ask = asks(id, more);
    const all = [...form, pageId(await get(ask).text())];
    return { allow: () => allow(ask, all), deny: () => allow(ask, all, "no") };
  };
  /** The vault stops at the next `method` until `go`, and then does it. */
  const hold = (method: string, vault = "") => {
    const forward = deps.forward!;
    let go = () => {};
    let at = () => {};
    const reached = new Promise<void>((r) => (at = r));
    const held = new Promise<void>((r) => (go = r));
    deps.forward = async (req) => {
      if (req.method !== method || !req.url.includes(`/vault/${vault}`)) return forward(req);
      at();
      await held;
      return forward(req);
    };
    return { reached, go: () => (deps.forward = forward, go()) };
  };
  const denied = (res: Response) => expect(back(res).searchParams.get("error")).toBe("access_denied");
  const later = (ms = 0) => Bun.sleep(ms);

  test("Deny on the same page stops an Allow that is still at the vault, or waiting its turn, and the page is spent", async () => {
    const id = app();
    const p = await page(id, TYPED, WORK);
    const q = await page(id, {}, [["vault_pick", "work"]]);
    const vault = hold("PUT");
    const first = p.allow();
    await vault.reached;
    const waiting = q.allow();
    await later(10); // in the queue
    denied(await p.deny()); // at once: it doesn't wait for the vault
    denied(await q.deny());
    vault.go();
    await saysAgain(await first, "page_used");
    await saysAgain(await waiting, "page_used");
    nothingKept(id);
    await until(() => grants.size === 0);
    await saysAgain(await p.allow(), "page_used");
    nothingKept(id);
  });

  test("the same for an app that asks for folders: a stopped Allow gives none of them, one pressed twice gives them once, and an older page can't bring the wider ones back", async () => {
    const id = app();
    const ASK = { types: "task", paths: "Todo/ Work/" };
    const ticked = (...folders: string[]): [string, string][] => [...WORK, ...folders.map((f): [string, string] => ["granted_path", f])];
    const held = () => [...grants.values()].map((g) => (g as { paths?: string[] }).paths);
    const p = await page(id, ASK, ticked("Todo/", "Work/"));
    const vault = hold("PUT");
    const first = p.allow();
    await vault.reached;
    denied(await p.deny());
    vault.go();
    await saysAgain(await first, "page_used");
    nothingKept(id);
    await until(() => grants.size === 0);

    const wide = await page(id, ASK, ticked("Todo/", "Work/"));
    const [a, b] = await Promise.all([wide.allow(), wide.allow()]);
    expect(b.headers.get("location")).toBe(a.headers.get("location"));
    expect(held()).toEqual([["Todo/", "Work/"]]);
    const less = await (await page(id, ASK, ticked("Todo/"))).allow();
    await until(() => grants.size === 1);
    expect(held()).toEqual([["Todo/"]]);
    await saysAgain(await wide.allow(), "page_used");
    expect(held()).toEqual([["Todo/"]]);
    const got = await redeem(id, less);
    expect((await validateAccessToken(db, got.body.access_token, ISSUER)).payload.permissions).toEqual({ grant: expect.any(String), needs: ["paths"] });

    // a wider Allow under way when the owner takes the app's access back
    const again = hold("PUT");
    const under = (await page(id, ASK, ticked("Todo/", "Work/"))).allow();
    await again.reached;
    await handleRevoke(db, new Request(`${ISSUER}/oauth/revoke`, { method: "POST", body: new URLSearchParams({ token: got.body.refresh_token, client_id: id }) }), deps);
    again.go();
    await saysAgain(await under, "grant_failed");
    await until(() => grants.size === 0);
  });

  test("an Allow is answered without waiting for what the app had before to end at the vault, which goes on", async () => {
    const id = app();
    await redeem(id, await allow(asks(id, TYPED), [["vault_pick", "work"], ["granted_type", "diary"]]));
    const vault = hold("DELETE");
    const res = await allow(asks(id, TYPED), WORK);
    expect(res.status).toBe(302);
    expect(grants.size).toBe(2);
    vault.go();
    await until(() => grants.size === 1);
    expect((await redeem(id, res)).status).toBe(200);
  });

  test("nor for what other apps left behind, and a read is cut off as soon as nobody waits for it", async () => {
    const id = app();
    await allow(asks(app("Other"), TYPED), WORK);
    db.prepare("UPDATE auth_codes SET expires_at = '2020-01-01T00:00:00.000Z'").run();
    const vault = hold("DELETE");
    expect((await allow(asks(id, TYPED), WORK)).status).toBe(302);
    expect(grants.size).toBe(2);
    vault.go();
    await until(() => grants.size === 1);

    deps.vaultAnswersMs = 100;
    let read: Request | undefined;
    deps.forward = (req) => ((read = req), new Promise(() => {}));
    await saysAgain(await allow(asks(id, { only_types: "1" }), [["vault_pick", "work"]]), "types_unknown");
    await later(50);
    expect(read!.signal.aborted).toBe(true);
  });

  test("a vault made in time and left behind isn't picked for the person when they ask for a new one of that name", async () => {
    const id = app();
    putStatus = 503;
    await saysAgain(await (await page(id, TYPED, NEW("fresh"))).allow(), "grant_failed");
    const html = await saysAgain(await (await page(id, TYPED, NEW("fresh"))).allow(), "vault_taken");
    expect([box(html, "vault_pick", "fresh"), box(html, "vault_pick", ":new:")]).toEqual([false, true]);
  });

  test("a new vault isn't made for an Allow that was stopped while it waited, for its turn or for the name", async () => {
    const id = app();
    await redeem(id, await allow(asks(id), [["vault_pick", "work"]]));
    const vault = hold("PUT");
    const first = allow(asks(id, TYPED), [["vault_pick", "default"], ["granted_type", "task"]]);
    await vault.reached;
    const next = allow(asks(id), NEW("fresh"));
    await later(10); // in the queue
    revokeGrant(db, userId, id);
    vault.go();
    await saysAgain(await first, "grant_failed");
    await saysAgain(await next, "grant_failed");

    // another app is making a vault of that name, and that fails
    let fail = () => {};
    const made = create;
    let making = false;
    create = () => new Promise((_, no) => ((making = true), (fail = () => no(new Error("no")))));
    const other = allow(asks(app("Other")), NEW("fresh"));
    await until(() => making);
    create = made;
    const p = await page(app(), {}, NEW("fresh"));
    const waiting = p.allow();
    await later(50);
    const unapproved = app("Third");
    const third = allow(asks(unapproved), NEW("fresh"));
    await later(50);
    denied(await p.deny());
    db.prepare("UPDATE clients SET status = 'pending' WHERE client_id = ?").run(unapproved);
    fail();
    expect((await third).status).toBe(403);
    await saysAgain(await other, "vault_failed");
    await saysAgain(await waiting, "page_used");
    expect(created).toEqual([]);
  });

  test("Deny while the new vault is being made: nothing is granted, and the page names the vault", async () => {
    const id = app();
    const p = await page(id, TYPED, NEW("fresh"));
    const made = create;
    create = async (name) => (denied(await p.deny()), made(name));
    expect(await saysAgain(await p.allow(), "page_used")).toContain("The vault <code>fresh</code> was made for this app");
    nothingKept(id);
    expect(grants.size).toBe(0);
  });

  test("Deny answers its own page: an Allow of another page goes on, and one already answered isn't taken back", async () => {
    const id = app();
    const p = await page(id, TYPED, WORK);
    const vault = hold("PUT");
    const first = p.allow();
    await vault.reached;
    denied(await (await page(id, TYPED, WORK)).deny());
    denied(await allow(asks(id, TYPED), [...WORK, ["page_id", "x"]], "no"));
    vault.go();
    const res = await first;
    expect(res.status).toBe(302);
    denied(await p.deny());
    expect((await redeem(id, res)).status).toBe(200);
  });

  test("access the owner takes back while the vault is asked, or while an Allow waits its turn, isn't given again by it", async () => {
    // a remembered consent, and a sign-in, each ended while the grant is on its way
    const ends: ((id: string, refresh: string) => unknown)[] = [
      (id) => revokeGrant(db, userId, id),
      (id, refresh) => handleRevoke(db, new Request(`${ISSUER}/oauth/revoke`, { method: "POST", body: new URLSearchParams({ token: refresh, client_id: id }) }), deps),
      (_id, refresh) => db.prepare("UPDATE tokens SET revoked_at = ? WHERE jti = ?").run(new Date().toISOString(), findRefreshToken(db, refresh)!.jti),
    ];
    for (const end of ends) {
      const id = app();
      const had = await redeem(id, await allow(asks(id), [["vault_pick", "work"]]));
      const vault = hold("PUT");
      const typed = allow(asks(id, TYPED), [["vault_pick", "default"], ["granted_type", "task"]]);
      await vault.reached;
      const whole = allow(asks(id), [["vault_pick", "work"]]);
      await later(10); // in the queue
      await end(id, had.body.refresh_token);
      vault.go();
      await saysAgain(await typed, "grant_failed");
      await saysAgain(await whole, "grant_failed");
      await until(() => grants.size === 0);
      expect(db.prepare("SELECT count(*) AS n FROM auth_codes WHERE used_at IS NULL").get()).toEqual({ n: 0 });
      // asked anew, it can be given
      expect((await allow(asks(id), [["vault_pick", "work"]])).status).toBe(302);
      db.exec("DELETE FROM auth_codes");
    }
  });

  test("a sign-in that starts and is ended while an Allow is at the vault stops it too", async () => {
    const id = app();
    const code = await allow(asks(id, TYPED), WORK);
    const vault = hold("PUT");
    const wider = allow(asks(id, TYPED), [...WORK, ["granted_type", "diary"]]);
    await vault.reached;
    const got = await redeem(id, code);
    await handleRevoke(db, new Request(`${ISSUER}/oauth/revoke`, { method: "POST", body: new URLSearchParams({ token: got.body.refresh_token, client_id: id }) }), deps);
    vault.go();
    await saysAgain(await wider, "grant_failed");
    await until(() => grants.size === 0);
  });

  test("holding one registration of an app to types doesn't stop an Allow of another that is waiting", async () => {
    const [a, b] = [app("Claude"), app("Claude")];
    await redeem(b, await allow(asks(b), [["vault_pick", "work"]]));
    const vault = hold("PUT", "default");
    const waiting = allow(asks(b, TYPED), [["vault_pick", "default"], ["granted_type", "task"]]);
    await vault.reached;
    expect((await allow(asks(a, TYPED), WORK)).status).toBe(302); // ends b's remembered consent on that vault too
    expect(findGrant(db, userId, b)).toBeNull();
    vault.go();
    expect((await waiting).status).toBe(302);
  });

  test("access taken back while a new vault is being made isn't given again", async () => {
    const id = app();
    await redeem(id, await allow(asks(id), [["vault_pick", "work"]]));
    const made = create;
    create = async (name) => (revokeGrant(db, userId, id), made(name));
    await saysAgain(await allow(asks(id), NEW("fresh")), "grant_failed");
    expect(findGrant(db, userId, id)).toBeNull();
  });

  test("the app's own refresh, and what an Allow before it ended, stop nothing", async () => {
    const id = app();
    const had = await redeem(id, await allow(asks(id), [["vault_pick", "work"]]));
    const vault = hold("PUT");
    const typed = allow(asks(id, TYPED), WORK); // ends the whole-vault consent and sign-in
    await vault.reached;
    const next = allow(asks(id), [["vault_pick", "default"]]);
    await later(10); // in the queue
    expect((await token({ grant_type: "refresh_token", refresh_token: had.body.refresh_token, client_id: id })).status).toBe(200);
    vault.go();
    expect([(await typed).status, (await next).status]).toEqual([302, 302]);
  });

  test("an Allow on a vault that is there, pressed twice: one code and one grant, and the app can use it", async () => {
    for (const [more, form] of [[{}, [["vault_pick", "work"]]], [TYPED, WORK]] as [Record<string, string>, [string, string][]][]) {
      const id = app();
      const p = await page(id, more, form);
      const [a, b] = await Promise.all([p.allow(), p.allow()]);
      expect(a.status).toBe(302);
      expect(b.headers.get("location")).toBe(a.headers.get("location"));
      expect(grants.size).toBe(form.length - 1);
      expect((await redeem(id, a)).status).toBe(200);
      await saysAgain(await p.allow(), "page_used");
      expect(grants.size).toBe(form.length - 1);
    }
  });

  test("a page answered before less was given on another can't bring the wider access back, whether it went through or failed", async () => {
    for (const fails of [false, true]) {
      const id = app();
      const wide = await page(id, TYPED, [...WORK, ["granted_type", "diary"]]);
      putStatus = fails ? 503 : 201;
      expect((await wide.allow()).status).toBe(fails ? 400 : 302);
      putStatus = 201;
      expect((await allow(asks(id, TYPED), WORK)).status).toBe(302);
      await saysAgain(await wide.allow(), "page_used");
      await until(() => grants.size === 1); // the wider one ends just after
      expect([...grants.values()].map((g) => Object.keys(g.types))).toEqual([["task"]]);
      grants.clear();
    }
    // one that failed, with nothing given since, may be sent again: nothing was made or given
    const id = app();
    const p = await page(id, TYPED, WORK);
    putStatus = 503;
    await saysAgain(await p.allow(), "grant_failed");
    putStatus = 201;
    expect((await p.allow()).status).toBe(302);
  });

  test("a vault, or the making of one, that never answers and can't be stopped: the Allow is given up all the same", async () => {
    const forward = deps.forward!;
    deps.vaultAnswersMs = 500;
    deps.vaultMadeMs = 500;
    const id = app();
    let answers = async () => {};
    // never, and deaf to being given up
    deps.forward = (req) => (req.method === "PUT" ? new Promise((r) => (answers = async () => {
      const res = await forward(req);
      expect(grants.size).toBe(1);
      r(res);
    })) : forward(req));
    await saysAgain(await allow(asks(id, TYPED), WORK), "grant_failed");
    // it took the grant after all: ended again, for nobody holds it
    await answers();
    await until(() => grants.size === 0);
    // it took the grant and never finished saying so
    deps.forward = async (req) => {
      const res = await forward(req);
      return req.method === "PUT" ? new Response(new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode("{")) }), { status: 201 }) : res;
    };
    await saysAgain(await allow(asks(id, TYPED), WORK), "grant_failed");
    await until(() => grants.size === 0);
    deps.forward = forward;

    const made = create;
    let finish = () => {};
    create = (name) => new Promise((r) => (finish = () => r(made(name))));
    const late = await page(id, {}, NEW("fresh"));
    await saysAgain(await late.allow(), "vault_failed");
    // one waiting for that name isn't made once its own Allow was given up
    let asked = 0;
    const slow = create;
    create = (name) => (asked++, slow(name));
    await saysAgain(await allow(asks(id), NEW("fresh")), "vault_failed");
    finish();
    await until(() => vaultsMadeFor(db, userId, id).length === 1);
    await later(50);
    expect(asked).toBe(0);
    nothingKept(id);
    create = made;
    // on another page, too: that name is in use, by the vault made for it
    expect(await saysAgain(await allow(asks(id), NEW("fresh")), "vault_taken")).toContain("The vault <code>fresh</code> was made for this app");
    // made after all: its page names it now, and the app's next one starts on it
    expect(await saysAgain(await late.allow(), "grant_failed")).toContain("The vault <code>fresh</code> was made for this app");
    expect(created).toEqual(["fresh"]);
    expect(vaultsMadeFor(db, userId, id)).toEqual([{ name: "fresh", given: false }]);
    expect((await allow(asks(id), [["vault_pick", "work"]])).status).toBe(302);
  }, 20_000);

  test("a grant's end is given up too, much later than the Allow that asked for it", async () => {
    deps.vaultAnswersMs = 250;
    const id = app();
    const got = await redeem(id, await allow(asks(id, TYPED), WORK));
    let ending: Request | undefined;
    deps.forward = (req) => ((ending = req), new Promise(() => {}));
    await handleRevoke(db, new Request(`${ISSUER}/oauth/revoke`, { method: "POST", body: new URLSearchParams({ token: got.body.refresh_token, client_id: id }) }), deps);
    expect(ending!.signal.aborted).toBe(false);
    await later(2200);
    expect(ending!.signal.aborted).toBe(true);
  });

  test("a vault made while its app was unapproved: pressed again once approved, the page says the same thing twice over", async () => {
    const id = app();
    const p = await page(id, {}, NEW("fresh"));
    const made = create;
    create = async (name) => (db.prepare("UPDATE clients SET status = 'pending' WHERE client_id = ?").run(id), made(name));
    expect((await p.allow()).status).toBe(403);
    db.prepare("UPDATE clients SET status = 'approved' WHERE client_id = ?").run(id);
    expect(await saysAgain(await p.allow(), "grant_failed")).toContain("The vault <code>fresh</code> was made for this app");
  });
});

describe("the page", () => {
  test("drawn again, it keeps what the person unticked and picked", async () => {
    const id = app();
    const left: [string, string][] = [["granted_scope_present", "1"], ["granted_scope", "vault:read"], ["granted_type", "task"]];
    const html = await saysAgain(await allow(asks(id, { types: "task diary" }), [["vault_pick", ":new:"], ["new_vault", "work"], ...left]), "vault_taken");
    expect([box(html, "granted_type", "task"), box(html, "granted_type", "diary")]).toEqual([true, false]);
    expect([box(html, "granted_scope", "vault:read"), box(html, "granted_scope", "vault:write")]).toEqual([true, false]);
    // none ticked comes back none ticked, as the message says
    const none = await saysAgain(await allow(asks(id, { types: "task" }), [["vault_pick", "work"]]), "types_none");
    expect(box(none, "granted_type", "task")).toBe(false);
    // access added beyond the ask stays ticked
    const added: [string, string][] = [["vault_pick", ":new:"], ["new_vault", "work"], ["granted_scope_present", "1"], ["granted_scope", "vault:write"], ["extra_scope", "account:self:admin"]];
    const more = await saysAgain(await allow(asks(id), added), "vault_taken");
    expect(box(more, "extra_scope", "account:self:admin")).toBe(true);
    expect(box(more, "granted_scope", "vault:read")).toBe(false);
    // so does a scope the hub has no words for, left off
    const odd = await saysAgain(await allow(asks(id, { scope: "vault:read odd:thing" }), [["vault_pick", ":new:"], ["new_vault", "work"], ["granted_scope_present", "1"], ["granted_scope", "vault:read"]]), "vault_taken");
    expect(box(odd, "granted_scope", "odd:thing")).toBe(false);
    putStatus = 500;
    const again = await saysAgain(await allow(asks(id, { types: "task diary" }), [["vault_pick", "work"], ...left]), "grant_failed");
    expect([box(again, "vault_pick", "work"), box(again, "vault_pick", "default")]).toEqual([true, false]);
  });

  test("an app can't pick the vault or show an error through its link", async () => {
    const html = await get(asks(app(), { types: "task", picked: "work", new_vault: "mine", card: "grant_failed" })).text();
    expect(html).not.toContain('role="alert"');
    expect(html).not.toContain('value="mine"');
    expect(box(html, "vault_pick", "work")).toBe(false);
  });

  test("Parachute's own app isn't held to types, so a link can't take its standing away; another app called Notes may be", () => {
    const notes = (sameHub: boolean) => registerClient(db, { redirectUris: [HOME], clientName: "Notes", sameHub }).client.clientId;
    expect(back(get(asks(notes(true), { types: "task" }))).searchParams.get("error")).toBe("invalid_request");
    expect(get(asks(notes(false), { types: "task" })).status).toBe(200);
    const own = registerClient(db, { redirectUris: ["http://127.0.0.1/cb"], clientName: "Parachute", sameHub: true }).client.clientId;
    expect(back(get({ ...asks(own, { types: "task" }), redirect_uri: "http://127.0.0.1/cb" })).searchParams.get("error")).toBe("invalid_request");
  });

  test("shows the types, escaped, even where the app would be let in without asking", async () => {
    const id = app();
    await redeem(id, await allow(asks(id), [["vault_pick", "work"]]));
    const named = asks(id, { scope: "vault:work:read" });
    expect(get(named).status).toBe(302); // no types: let in, as before
    db.prepare("UPDATE clients SET same_hub = 1 WHERE client_id = ?").run(id);
    const res = get({ ...named, types: `task <img/src=x>` });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('name="granted_type" value="task"');
    expect(html).not.toContain("<img/src=x>");
    expect(html).not.toContain("whole vault");
  });

  test("an ask it can't hold goes back to the app as an error, before the app is approved", () => {
    const id = registerClient(db, { redirectUris: [HOME], clientName: "Wide", status: "pending" }).client.clientId;
    const res = get(asks(id, { types: "task", scope: "vault:read vault:admin" }));
    expect(back(res).searchParams.get("error")).toBe("invalid_request");
    expect(getClient(db, id)?.status).toBe("pending");
  });
});
