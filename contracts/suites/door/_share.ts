// What the sharing-by-email contracts share (sharing-email.test.ts, guest-shape.test.ts): a browser with its cookies,
// Parachute's own web app signing it in, the owner's account routes for one vault, and letting an address in.
import { expect } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { accountToken, door, enc, fp, safeFetch } from "./_door.ts";

const d = door();
export const tag = () => randomBytes(3).toString("hex");

/** One browser: its cookies, and the requests it makes from the door's own page. */
export function browser() {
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
export async function ownApp(go: ReturnType<typeof browser>, scope: string): Promise<string | null> {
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

export const ownerOf = (name: string) => async (method: string, path: string, json?: unknown) => {
  const res = await safeFetch(`${d.issuer}/account/vaults/${enc(name)}${path}`, { method, headers: { authorization: `Bearer ${await accountToken()}`, ...(json === undefined ? {} : { "content-type": "application/json" }) }, body: json === undefined ? undefined : JSON.stringify(json) });
  return { status: res.status, json: (await res.json().catch(() => null)) as any, headers: res.headers };
};
export const vaultOf = (name: string) => (token: string, path: string, init: RequestInit = {}) =>
  safeFetch(`${d.vaultOrigin}/vault/${enc(name)}${path}`, { ...init, headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...(init.headers ?? {}) } });

/** The invites a run made, for its afterAll to take back. */
export const leftOver = { invites: [] as { vault: string; id: string }[] };

/** Take back what a run left on `name`: its open invites, and everyone let in. */
export async function tidy(name: string): Promise<void> {
  const owner = ownerOf(name);
  for (const i of leftOver.invites.filter((i) => i.vault === name)) await owner("DELETE", `/invites/${enc(i.id)}`).catch(() => {});
  const people = await owner("GET", "/people").catch(() => null);
  for (const p of (people?.json?.people ?? []) as { id: string }[]) await owner("DELETE", `/people/${enc(p.id)}`).catch(() => {});
}

/** Invite `email`, then join and accept with the mailed code in a fresh browser: that browser, signed in. */
export async function letIn(email: string, name: string, can: "write" | "read", vaultName = d.vault) {
  const made = await ownerOf(vaultName)("POST", "/invites", { email, name, can, from: "Ada" });
  expect(made.status, JSON.stringify(made.json)).toBe(201);
  leftOver.invites.push({ vault: vaultName, id: made.json.id });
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
  expect(await ok.json()).toMatchObject({ vault: vaultName, name, can, signed_in: true });
  return { go, code };
}
