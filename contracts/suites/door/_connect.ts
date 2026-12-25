// Connecting an app, step by step, as a consumer AI app does it: discovery from a cold 401, dynamic registration,
// PKCE, the person's approval, tokens. Every step is the same call at every door except the approval screen, which
// is the person's own sign-in and so belongs to the door (the one branch on `kind` in these contracts).
import { expect } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { door, mcpUrl, safeFetch } from "./_door.ts";

export const REDIRECT = "https://consumer-app.example/oauth/callback";

export interface Connected {
  clientId: string;
  access: string;
  refresh?: string;
  scope: string;
  tokenEndpoint: string;
  revocationEndpoint?: string;
  tokenReply: Record<string, unknown>;
}

export interface Discovery {
  prm: any;
  as: any;
  challenge: string;
}

/** What a cold MCP call leads an app to: the protected-resource document and the authorization server's. */
export async function discover(): Promise<Discovery> {
  const d = door();
  const cold = await safeFetch(mcpUrl(), {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  expect(cold.status).toBe(401);
  const challenge = cold.headers.get("www-authenticate") ?? "";
  const prmUrl = challenge.match(/resource_metadata="([^"]+)"/)?.[1];
  expect(prmUrl).toBeString();
  const prm = await (await safeFetch(prmUrl!)).json();
  expect(prm.resource).toBe(mcpUrl());
  expect(prm.authorization_servers[0]).toBe(d.issuer);
  const as = await (await safeFetch(`${d.issuer}/.well-known/oauth-authorization-server`)).json();
  expect(as.issuer).toBe(d.issuer);
  return { prm, as, challenge };
}

const csrfIn = (html: string) => html.match(/name="__csrf"\s+value="([^"]+)"/)?.[1];
const setCookie = (r: Response, name: string) => {
  for (const c of r.headers.getSetCookie()) if (c.startsWith(`${name}=`)) return c.split(";")[0]!.slice(name.length + 1);
};

/** A form's fields; one with several values (a set of checkboxes) is a list. */
export type Fields = Record<string, string | string[]>;
const fields = (f: Fields): [string, string][] => Object.entries(f).flatMap(([k, v]) => (Array.isArray(v) ? v : [v]).map((x): [string, string] => [k, x]));

/** The person approves the app on the door's own consent screen. Returns where the door sends the browser. */
export async function approve(authorizeEndpoint: string, params: Record<string, string>, form: Fields = {}): Promise<string> {
  const d = door();
  if (d.signIn.how !== "cookie") throw new Error("approve: this door's owner signs in with a key; the consent screen needs a browser session");
  const first = await safeFetch(`${authorizeEndpoint}?${new URLSearchParams(params)}`, { headers: { cookie: d.signIn.cookie } });
  if (first.status === 302) return first.headers.get("location")!;
  expect(first.status).toBe(200);
  const html = await first.text();
  if (d.kind === "box") {
    const csrf = setCookie(first, "parachute_hub_csrf") ?? d.signIn.csrf;
    const session = /parachute_hub_session=([^;]+)/.exec(d.signIn.cookie)![1]!;
    const consent = await safeFetch(authorizeEndpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie: `parachute_hub_session=${session}; parachute_hub_csrf=${csrf}` },
      body: new URLSearchParams(fields({ ...params, __action: "consent", __csrf: csrfIn(html) ?? csrf, approve: "yes", vault_pick: d.vault, ...form })),
    });
    expect(consent.status, `${consent.headers.get("location") ?? ""} ${(await consent.clone().text()).slice(0, 300)}`).toBe(302);
    return consent.headers.get("location")!;
  }
  // Cloud-style: the consent form posts back to the same origin, which answers with a bridge page (or a redirect).
  const consent = await safeFetch(authorizeEndpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", origin: d.issuer, cookie: d.signIn.cookie },
    body: new URLSearchParams(fields({ ...params, __action: "consent", __csrf: d.signIn.csrf, decision: "approve", ...form })),
  });
  const body = await consent.text();
  const bridged = body.match(/location\.replace\((.*)\);<\/script>/)?.[1];
  const loc = consent.headers.get("location") ?? (bridged ? (JSON.parse(bridged) as string) : "");
  expect(loc, `consent gave ${consent.status}: ${body.slice(0, 200)}`).toBeTruthy();
  return loc;
}

const attr = (tag: string, name: string) => new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1];
const unescapeHtml = (s: string) => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

/**
 * What a browser posts when the person presses the page's main button without changing anything (T-476): the consent
 * form's hidden inputs, the boxes and radios as drawn, each select's chosen option, and the primary button's own name
 * and value. Read from the door's own page, so it holds whatever the page ticks by default, on every door.
 */
export function asDrawn(html: string): [string, string][] {
  const marker = html.search(/name="__action"\s+value="consent"/);
  expect(marker, "the consent page has a consent form").toBeGreaterThan(-1);
  const form = html.slice(html.lastIndexOf("<form", marker), html.indexOf("</form>", marker));
  const out: [string, string][] = [];
  for (const [tag] of form.matchAll(/<input\b[^>]*>/g)) {
    const name = attr(tag, "name");
    if (!name || /\sdisabled\b/.test(tag)) continue;
    const type = attr(tag, "type") ?? "text";
    const value = unescapeHtml(attr(tag, "value") ?? "on");
    if (type === "hidden" || ((type === "checkbox" || type === "radio") && /\schecked\b/.test(tag))) out.push([name, value]);
  }
  for (const [, attrs, body] of form.matchAll(/<select\b([^>]*)>([\s\S]*?)<\/select>/g)) {
    const name = attr(attrs ?? "", "name");
    const chosen = /<option\b[^>]*\sselected\b[^>]*>/.exec(body ?? "")?.[0] ?? /<option\b[^>]*>/.exec(body ?? "")?.[0];
    if (name && chosen) out.push([name, unescapeHtml(attr(chosen, "value") ?? "")]);
  }
  const button = [...form.matchAll(/<button\b[^>]*>/g)].map(([t]) => t).find((t) => /class="[^"]*primary/.test(t) && attr(t, "name"));
  expect(button, "the consent form has a primary button").toBeString();
  out.push([attr(button!, "name")!, unescapeHtml(attr(button!, "value") ?? "")]);
  return out;
}

/** The person opens the consent page and presses Approve (Allow) as it is drawn. */
async function approveAsDrawn(authorizeEndpoint: string, params: Record<string, string>): Promise<string> {
  const d = door();
  if (d.signIn.how !== "cookie") throw new Error("approve: this door's owner signs in with a key; the consent screen needs a browser session");
  const first = await safeFetch(`${authorizeEndpoint}?${new URLSearchParams(params)}`, { headers: { cookie: d.signIn.cookie } });
  if (first.status === 302) return first.headers.get("location")!;
  expect(first.status).toBe(200);
  const body = new URLSearchParams(asDrawn(await first.text()));
  let cookie = d.signIn.cookie;
  if (d.kind === "box") {
    const csrf = setCookie(first, "parachute_hub_csrf") ?? d.signIn.csrf;
    cookie = `parachute_hub_session=${/parachute_hub_session=([^;]+)/.exec(d.signIn.cookie)![1]!}; parachute_hub_csrf=${csrf}`;
  }
  const consent = await safeFetch(authorizeEndpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", origin: d.issuer, cookie },
    body,
  });
  const text = await consent.text();
  const bridged = text.match(/location\.replace\((.*)\);<\/script>/)?.[1];
  const loc = consent.headers.get("location") ?? (bridged ? (JSON.parse(bridged) as string) : "");
  expect(loc, `consent gave ${consent.status}: ${text.slice(0, 200)}`).toBeTruthy();
  return loc;
}

/** Register an app dynamically (RFC 7591), as a public client; its client id. */
export async function register(registrationEndpoint: string, appName: string): Promise<string> {
  const reg = await safeFetch(registrationEndpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: appName, redirect_uris: [REDIRECT], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }),
  });
  expect([200, 201]).toContain(reg.status);
  const clientId = (await reg.json()).client_id;
  expect(clientId).toBeString();
  return clientId;
}

/**
 * Everything a consumer app does to connect, given only the MCP URL and the person's approval. `asDrawn`: the person
 * presses Approve on the page as the door draws it, rather than the contract naming the approval's fields. `types`: the
 * types the app asks to be held to, and `paths` the folders beside them; `form`: what the person changes on the page before approving. `clientId`: an app
 * that registered before, asking again.
 */
export async function connect(opts: { scope?: (vault: string) => string; appName: string; asDrawn?: boolean; types?: readonly string[]; paths?: readonly string[]; form?: Fields; clientId?: string }): Promise<Connected & Discovery> {
  const d = door();
  const disc = await discover();
  const { as } = disc;
  const clientId = opts.clientId ?? (await register(as.registration_endpoint, opts.appName));

  const verifier = randomBytes(32).toString("base64url");
  const state = randomBytes(8).toString("hex");
  const scope = opts.scope?.(d.vault) ?? `vault:${d.vault}:read vault:${d.vault}:write`;
  const params = {
    client_id: clientId,
    redirect_uri: REDIRECT,
    response_type: "code",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    scope,
    state,
    resource: mcpUrl(),
    ...(opts.types ? { types: opts.types.join(" ") } : {}),
    ...(opts.paths ? { paths: opts.paths.join(" ") } : {}),
  };
  const back = new URL(await (opts.asDrawn ? approveAsDrawn(as.authorization_endpoint, params) : approve(as.authorization_endpoint, params, opts.form)));
  expect(`${back.origin}${back.pathname}`).toBe(REDIRECT);
  expect(back.searchParams.get("state")).toBe(state);
  const code = back.searchParams.get("code");
  expect(code).toBeString();

  const tok = await safeFetch(as.token_endpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code: code!, client_id: clientId, redirect_uri: REDIRECT, code_verifier: verifier, resource: mcpUrl() }),
  });
  expect(tok.status).toBe(200);
  const body = await tok.json();
  expect(body.token_type?.toLowerCase()).toBe("bearer");
  return { ...disc, clientId, access: body.access_token, refresh: body.refresh_token, scope: body.scope, tokenEndpoint: as.token_endpoint, revocationEndpoint: as.revocation_endpoint, tokenReply: body };
}

/** Cold request to the account door (`door().accountMcp`): 401 -> PRM -> authorization server metadata. */
export async function discoverAccount(): Promise<Discovery & { prmUrl: string }> {
  const d = door();
  const resource = d.accountMcp;
  const cold = await safeFetch(resource, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  expect(cold.status).toBe(401);
  const challenge = cold.headers.get("www-authenticate") ?? "";
  const prmUrl = challenge.match(/resource_metadata="([^"]+)"/)?.[1];
  expect(prmUrl).toBeString();
  const prmRes = await safeFetch(prmUrl!);
  expect(prmRes.status).toBe(200);
  const prm = await prmRes.json();
  expect(prm.resource).toBe(resource);
  expect(prm.authorization_servers?.[0]).toBe(d.issuer);
  expect(prm.scopes_supported).toContain("account:vaults");
  const asOrigin = String(prm.authorization_servers[0]).replace(/\/$/, "");
  const asRes = await safeFetch(`${asOrigin}/.well-known/oauth-authorization-server`);
  expect(asRes.status).toBe(200);
  const as = await asRes.json();
  expect(as.issuer).toBe(d.issuer);
  return { prm, as, challenge, prmUrl: prmUrl! };
}

/**
 * The account door's consent (0.9.1 "one multi-vault door"): an app asks for the account door (`account:vaults`, as
 * its protected-resource document says). When `levels` is given, the form posts `account_vault_levels=1` and one
 * `vault_level:<vault>` = `none|read|write` per vault; a vault not posted is none. When `levels` is omitted, the
 * person approves the level-less `account:vaults` grant (the owner's full account-door session).
 */
export async function connectAccount(opts: { appName: string; levels?: Record<string, string>; scope?: string }): Promise<
  | { ok: true; access: string; scope: string; refresh?: string; clientId: string; tokenReply: Record<string, unknown>; prm: any; as: any; challenge: string; prmUrl: string }
  | { ok: false; refusal: string }
> {
  const d = door();
  const resource = d.accountMcp;
  const { prm, as, challenge, prmUrl } = await discoverAccount();
  const reg = await safeFetch(as.registration_endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: opts.appName, redirect_uris: [REDIRECT], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }),
  });
  expect([200, 201]).toContain(reg.status);
  const clientId = (await reg.json()).client_id;
  expect(clientId).toBeString();
  const verifier = randomBytes(32).toString("base64url");
  const state = randomBytes(8).toString("hex");
  const params = {
    client_id: clientId,
    redirect_uri: REDIRECT,
    response_type: "code",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    scope: opts.scope ?? "account:vaults",
    state,
    resource,
  };
  const form: Record<string, string> = {};
  if (opts.levels) {
    form.account_vault_levels = "1";
    for (const [v, level] of Object.entries(opts.levels)) form[`vault_level:${v}`] = level;
  }
  let location: string;
  try {
    location = await approve(as.authorization_endpoint, params, form);
  } catch (e) {
    return { ok: false, refusal: (e as Error).message };
  }
  const back = new URL(location);
  const code = back.searchParams.get("code");
  if (!code) return { ok: false, refusal: back.searchParams.get("error") ?? location };
  const tok = await safeFetch(as.token_endpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, client_id: clientId, redirect_uri: REDIRECT, code_verifier: verifier, resource }),
  });
  expect(tok.status, (await tok.clone().text()).slice(0, 300)).toBe(200);
  const body = await tok.json();
  return { ok: true, access: body.access_token, scope: body.scope, refresh: body.refresh_token, clientId, tokenReply: body, prm, as, challenge, prmUrl };
}
