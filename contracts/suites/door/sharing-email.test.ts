// Sharing a vault by email (T-476; parachute-cloud vault-members.ts, the app's Sharing on Parachute Cloud): the owner
// invites an address; the link's code shows the invite and opens nothing; Join mails the address a sign-in code; that
// code lets the person in, as a member (read and write, or read only; never admin); Parachute's own web app is then
// minted a token for the vault, and their writes are stamped as them; the owner ends it and their next request is
// refused; a member leaves by themself. HTTP only. Parachute Cloud has it; a box shares by link and key
// (sharing.test.ts); a personal door mails nothing and lets a person in another way (deliberate.json `share-by-email`).
//
// The door must echo its mail for a run (the dev headers a staging or local Cloud door sends: the invite's link, the
// sign-in code); on a door that doesn't, the first test fails with that said. What a run leaves on the vault (invites,
// members) is taken back and ended after it, so a reused door's limits aren't spent.
import { afterAll, describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { accountToken, door, enc, fp, lacks, safeFetch } from "./_door.ts";

const d = door();
const tag = () => randomBytes(3).toString("hex");

/** One browser: its cookies, and the requests it makes from the door's own page. */
function browser() {
  const jar = new Map<string, string>();
  return async (path: string, init: { method?: string; json?: unknown; auth?: string; form?: Record<string, string> } = {}) => {
    const headers: Record<string, string> = { origin: d.issuer };
    if (jar.size) headers.cookie = [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
    if (init.auth) headers.authorization = `Bearer ${init.auth}`;
    let body: string | undefined;
    if (init.json !== undefined) { headers["content-type"] = "application/json"; body = JSON.stringify(init.json); }
    if (init.form) { headers["content-type"] = "application/x-www-form-urlencoded"; body = new URLSearchParams(init.form).toString(); }
    const res = await safeFetch(path.startsWith("http") ? path : `${d.issuer}${path}`, { method: init.method ?? (body === undefined ? "GET" : "POST"), headers, body, redirect: "manual" });
    for (const c of res.headers.getSetCookie()) { const [kv] = c.split(";"); const i = kv!.indexOf("="); jar.set(kv!.slice(0, i), kv!.slice(i + 1)); }
    return res;
  };
}

/** Parachute's own web app (its only return is the door's own `/oauth/callback`) signing this browser in to `scope`. */
async function ownApp(go: ReturnType<typeof browser>, scope: string): Promise<string | null> {
  const back = `${d.issuer}/oauth/callback`;
  const registered = await safeFetch(`${d.issuer}/oauth/register`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Parachute", redirect_uris: [back], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }) });
  // a refusal below is the door's word on the scope, never a registration that didn't happen
  if (registered.status !== 201) throw new Error(`setup: registering the app gave ${registered.status}`);
  const reg = (await registered.json()) as { client_id: string };
  const verifier = randomBytes(32).toString("base64url");
  const q = new URLSearchParams({ client_id: reg.client_id, redirect_uri: back, response_type: "code", scope, state: "s", code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256" });
  const auth = await go(`/oauth/authorize?${q}`);
  let loc = auth.headers.get("location");
  if (!loc && auth.status === 200) { const m = /location\.replace\((.*)\);<\/script>/.exec(await auth.text()); loc = m ? (JSON.parse(m[1]!) as string) : null; }
  const code = loc ? new URL(loc, d.issuer).searchParams.get("code") : null;
  if (!code) return null;
  const tok = await safeFetch(`${d.issuer}/oauth/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, client_id: reg.client_id, redirect_uri: back, code_verifier: verifier }) });
  const j = (await tok.json().catch(() => ({}))) as { access_token?: string };
  return tok.ok && typeof j.access_token === "string" ? j.access_token : null;
}

const owner = async (method: string, path: string, json?: unknown) => {
  const res = await safeFetch(`${d.issuer}/account/vaults/${enc(d.vault)}${path}`, { method, headers: { authorization: `Bearer ${await accountToken()}`, ...(json === undefined ? {} : { "content-type": "application/json" }) }, body: json === undefined ? undefined : JSON.stringify(json) });
  return { status: res.status, json: (await res.json().catch(() => null)) as any, headers: res.headers };
};
const vault = (token: string, path: string, init: RequestInit = {}) =>
  safeFetch(`${d.vaultOrigin}/vault/${enc(d.vault)}${path}`, { ...init, headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...(init.headers ?? {}) } });

const leftOver = { invites: [] as string[] };
afterAll(async () => {
  if (d.release !== "0.9.1" || lacks("share-by-email")) return;
  for (const id of leftOver.invites) await owner("DELETE", `/invites/${enc(id)}`).catch(() => {});
  const people = await owner("GET", "/people").catch(() => null);
  for (const p of (people?.json?.people ?? []) as { id: string }[]) await owner("DELETE", `/people/${enc(p.id)}`).catch(() => {});
});

/** Invite `email`, then join and accept with the mailed code in a fresh browser: that browser, signed in. */
async function letIn(email: string, name: string, can: "write" | "read") {
  const made = await owner("POST", "/invites", { email, name, can, from: "Ada" });
  expect(made.status, JSON.stringify(made.json)).toBe(201);
  leftOver.invites.push(made.json.id);
  const code = (made.headers.get("x-parachute-dev-invite-link") ?? "").split("#")[1] ?? "";
  expect(code, "the door echoes the invite's link for a run (staging and local Cloud doors do)").not.toBe("");
  const go = browser();
  const look = await go("/account/invites/look", { json: { code } });
  expect(look.status).toBe(200);
  fp("share-by-email/look.keys", Object.keys((await look.json()) as object).sort());
  expect((await go("/account/invites/accept", { json: { code } })).status).toBe(401);
  const joined = await go("/account/invites/join", { json: { code } });
  const signin = joined.headers.get("x-parachute-dev-magic-code") ?? "";
  expect(signin).toMatch(/^\d{6}$/);
  // a wrong code opens nothing
  const wrong = await go("/account/invites/accept", { json: { code, signin_code: signin === "000000" ? "111111" : "000000" } });
  expect(wrong.status).toBe(401);
  fp("share-by-email/wrong-code", { status: wrong.status, error: ((await wrong.json()) as { error?: string }).error });
  const ok = await go("/account/invites/accept", { json: { code, signin_code: signin } });
  expect(ok.status).toBe(200);
  expect(await ok.json()).toMatchObject({ vault: d.vault, name, can, signed_in: true });
  return { go, code };
}

// 0.9.1 doors only: an older line (a 0.8 Cloud, a 0.9 box) has nothing here, and the entry names no difference there.
describe.skipIf(d.release !== "0.9.1" || lacks("share-by-email"))("sharing a vault by email", () => {
  test("invite an address; the link opens nothing; the mailed code lets them in, writing as themself; End refuses their next request", async () => {
    const email = `bo-${tag()}@example.com`;
    const { go, code } = await letIn(email, "Bo", "write");
    // used once
    expect((await go("/account/invites/look", { json: { code } })).status).toBe(404);
    const t = await ownApp(go, `vault:${d.vault}:read vault:${d.vault}:write`);
    expect(t, "Parachute's own web app is minted a token for the shared vault").toBeString();
    // never admin, and no other vault of the owner's
    expect(await ownApp(go, `vault:${d.vault}:admin`)).toBeNull();
    expect(await ownApp(go, `vault:${d.otherVault}:read`)).toBeNull();
    const made = await vault(t!, "/api/notes", { method: "POST", body: JSON.stringify({ content: "Dal (made up)", path: `share-by-email/${tag()}` }) });
    expect(made.status).toBe(201);
    const sub = JSON.parse(Buffer.from(t!.split(".")[1]!, "base64url").toString()).sub as string;
    const names = await safeFetch(`${d.issuer}/account/vaults/${enc(d.vault)}/names?by=${sub}`, { headers: { authorization: `Bearer ${t}` } });
    expect(((await names.json()) as any).names[sub]).toEqual({ name: "Bo", you: true });
    // the owner's list: Bo, by email; then End
    const people = await owner("GET", "/people");
    const bo = (people.json.people as any[]).find((p) => p.email === email);
    expect(bo).toMatchObject({ name: "Bo", can: "write", signs_in: "email" });
    // and the owner's other doors stay the owner's: a member makes no invite
    const refused = await go(`/account/vaults/${enc(d.vault)}/invites`, { auth: t!, json: { email: `cy-${tag()}@example.com`, name: "Cy" } });
    expect(refused.status).toBe(404);
    fp("share-by-email/member-invites", { status: refused.status, error: ((await refused.json()) as { error?: string }).error });
    // the vault is told at once: the next request is refused because of it, not because a token ran out
    expect((await owner("DELETE", `/people/${enc(bo.id)}`)).json).toMatchObject({ ended: true, cut_now: true });
    expect((await vault(t!, "/api/notes?limit=1")).status).toBe(401);
  });

  test("read only is read only; a member leaves by themself, and is refused after", async () => {
    const { go } = await letIn(`cy-${tag()}@example.com`, "Cy", "read");
    expect(await ownApp(go, `vault:${d.vault}:read vault:${d.vault}:write`)).toBeNull();
    const t = await ownApp(go, `vault:${d.vault}:read`);
    expect(t).toBeString();
    expect((await vault(t!, "/api/notes?limit=1")).status).toBe(200);
    expect((await vault(t!, "/api/notes", { method: "POST", body: JSON.stringify({ content: "x", path: `share-by-email/${tag()}` }) })).status).toBe(403);
    const left = await go(`/account/vaults/${enc(d.vault)}/membership`, { method: "DELETE", auth: t! });
    expect(left.status).toBe(200);
    expect((await vault(t!, "/api/notes?limit=1")).status).toBe(401);
  });
});
