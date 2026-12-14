// Live surface probes: ask the door itself what it serves, once per door before the contracts run.
//
// Every id a contract may pass to `lacks(id)` lives here. The harness runs `probeDoor(door)` once, writes the answers
// into the door file (`door.has`) and records `has/<id>` in the fingerprint for every probed id whether or not a
// contract asks. A surface a door gains turns its `has/<id>` from false to true on the next run, which switches off
// its `lacks` excuse in compare.ts and flags the entry in deliberate.json as stale.
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { safeFetch } from "../../harness/guard.ts";
import { nostrAuthorization } from "../../harness/doors/workers.ts";
import type { Door } from "./_door.ts";

const enc = encodeURIComponent;

/**
 * A probe answers false only when the door clearly refuses: no such route, or the credential isn't taken. Anything else
 * (a 5xx, a network error, a reply it can't read) throws, so a hiccup fails the run instead of skipping contracts.
 */
const REFUSED = new Set([400, 401, 403, 404, 405, 422, 501]);
function refusedOrThrow(what: string, status: number): void {
  if (!REFUSED.has(status)) throw new Error(`probe: ${what} gave ${status}`);
}
const PROBE_REDIRECT = "https://probe-app.example/oauth/callback";

export const PROBE_IDS = [
  "account-door-account-credential",
  "account-door-admin",
  "account-door-key",
  "account-manage-types",
  "add-attachment",
  "app-links-no-web-app",
  "applets-check",
  "applets-check-ceiling",
  "export-key",
  "oauth-approval",
  "share-a-vault",
  "share-by-email",
  "sign-in-keys-on-the-account-door",
  "writer-names",
] as const;

export type ProbeId = (typeof PROBE_IDS)[number];

export interface ProbeContext {
  door: Door;
  accountBearer: () => Promise<string>;
  vaultAdminToken: () => Promise<string | null>;
  multiVaultWriteTools: () => Promise<string[] | null>;
  /** The `oauth-approval` answer, asked once per run. */
  oauthApproval: () => Promise<boolean>;
}

/** Resolve file-backed remote credentials into a shallow copy without mutating the door object written to disk. */
function resolveCredentials(d: Door): Door {
  const copy: Door = { ...d, signIn: { ...d.signIn } };
  const files = copy as Door & { signIn: { cookieFile?: string; secretKeyFile?: string }; ownerKeyFile?: string };
  if (copy.signIn.how === "nostr" && !copy.signIn.secretKey && files.signIn.secretKeyFile) {
    copy.signIn.secretKey = readFileSync(files.signIn.secretKeyFile, "utf8").trim();
  }
  if (copy.signIn.how === "cookie" && !copy.signIn.cookie && files.signIn.cookieFile) {
    Object.assign(copy.signIn, JSON.parse(readFileSync(files.signIn.cookieFile, "utf8")));
  }
  if (!copy.ownerKey && files.ownerKeyFile) copy.ownerKey = readFileSync(files.ownerKeyFile, "utf8").trim();
  if (!copy.ownerKey && copy.signIn.how === "nostr") copy.ownerKey = copy.signIn.secretKey;
  return copy;
}

async function fetchAccountBearer(d: Door): Promise<string> {
  const url = `${d.issuer}/account/token`;
  const r =
    d.signIn.how === "nostr"
      ? await safeFetch(url, { method: "POST", headers: { authorization: await nostrAuthorization(d.signIn.secretKey, url, "POST") } })
      : await safeFetch(url, {
          method: "POST",
          headers: { "content-type": "application/json", origin: d.issuer, cookie: d.signIn.cookie, "x-csrf-token": d.signIn.csrf },
          body: JSON.stringify({ __csrf: d.signIn.csrf }),
        });
  const j: any = await r.json().catch(() => ({}));
  if (!r.ok || typeof j.token !== "string") throw new Error(`probe: POST /account/token gave ${r.status} ${JSON.stringify(j).slice(0, 200)}`);
  return j.token;
}

async function fetchVaultAdminToken(d: Door, accountBearer: string): Promise<string | null> {
  const r = await safeFetch(`${d.issuer}/account/vaults/${enc(d.vault)}/token`, {
    method: "POST",
    headers: { authorization: `Bearer ${accountBearer}`, "content-type": "application/json" },
    body: JSON.stringify({ scopes: [`vault:${d.vault}:read`, `vault:${d.vault}:write`, `vault:${d.vault}:admin`] }),
  });
  const j: any = await r.json().catch(() => ({}));
  if (r.ok && typeof j.vault_token === "string") return j.vault_token;
  refusedOrThrow(`POST /account/vaults/${d.vault}/token`, r.status);
  return null;
}

/** Connect over MCP with a bearer token and return the listed tool names, or null if the door refuses it. */
async function mcpListTools(url: string, bearer: string): Promise<string[] | null> {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
  const { UnauthorizedError } = await import("@modelcontextprotocol/sdk/client/auth.js");
  const client = new Client({ name: "parachute-door-probe", version: "0.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers: { authorization: `Bearer ${bearer}` } },
    fetch: safeFetch,
  });
  try {
    await client.connect(transport);
    const listed = await client.listTools();
    return listed.tools.map((t) => t.name);
  } catch (e) {
    // A refused credential (401 with no auth provider, or 403/404/405 on the POST) is "doesn't take it"; anything
    // else is not an answer.
    const code = (e as { code?: unknown }).code;
    if (e instanceof UnauthorizedError || (typeof code === "number" && REFUSED.has(code))) return null;
    throw new Error(`probe: MCP tools/list at ${url} failed: ${(e as Error).message}`);
  } finally {
    await client.close().catch(() => {});
  }
}

/** Connect over MCP with a bearer token and call one tool: its text, or null if the door refuses the credential. */
async function mcpCallTool(url: string, bearer: string, name: string, args: Record<string, unknown>): Promise<string | null> {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
  const { UnauthorizedError } = await import("@modelcontextprotocol/sdk/client/auth.js");
  const client = new Client({ name: "parachute-door-probe", version: "0.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers: { authorization: `Bearer ${bearer}` } },
    fetch: safeFetch,
  });
  try {
    await client.connect(transport);
    const r: any = await client.callTool({ name, arguments: args });
    return (r.content ?? []).map((c: any) => c.text ?? "").join("");
  } catch (e) {
    const code = (e as { code?: unknown }).code;
    if (e instanceof UnauthorizedError || (typeof code === "number" && REFUSED.has(code))) return null;
    throw new Error(`probe: MCP ${name} at ${url} failed: ${(e as Error).message}`);
  } finally {
    await client.close().catch(() => {});
  }
}

/** One NIP-98 signed `tools/list` on the account MCP door (box key-only tools like `invite-to-vault` require it). */
async function nip98ListTools(url: string, secretKey: string): Promise<string[] | null> {
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  const r = await safeFetch(url, {
    method: "POST",
    headers: {
      authorization: await nostrAuthorization(secretKey, url, "POST", body),
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body,
  });
  const text = await r.text();
  if (r.status !== 200) {
    refusedOrThrow(`NIP-98 tools/list at ${url}`, r.status);
    return null;
  }
  const raw = text.trimStart().startsWith("{") ? text : (text.split("\n").find((l) => l.startsWith("data:")) ?? "data:{}").slice(5);
  const json = JSON.parse(raw);
  // An internal error is no answer; any other JSON-RPC error (unknown method, refused request) is the door saying no.
  if (json?.error) {
    if (json.error.code === -32603) throw new Error(`probe: NIP-98 tools/list at ${url} gave an internal error: ${text.slice(0, 200)}`);
    return null;
  }
  if (!Array.isArray(json?.result?.tools)) throw new Error(`probe: NIP-98 tools/list at ${url} gave no tools: ${text.slice(0, 200)}`);
  return json.result.tools.map((t: { name: string }) => t.name);
}

/** Register a throwaway public client at the door's registration endpoint: its client_id, or null if refused. */
async function registerProbeClient(as: { registration_endpoint: string }): Promise<string | null> {
  const reg = await safeFetch(as.registration_endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: `Door probe ${randomBytes(3).toString("hex")}`,
      redirect_uris: [PROBE_REDIRECT],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }),
  });
  if (reg.status !== 200 && reg.status !== 201) {
    refusedOrThrow("POST to the registration endpoint", reg.status);
    return null;
  }
  const regBody: any = await reg.json();
  if (typeof regBody.client_id !== "string") throw new Error(`probe: registration gave no client_id: ${JSON.stringify(regBody).slice(0, 200)}`);
  return regBody.client_id;
}

/** Exchange a probe's code and revoke what it gave; a grant it can't take back fails the probe, loudly. */
async function revokeProbeGrant(as: { token_endpoint?: string; revocation_endpoint?: string }, clientId: string, code: string, verifier: string, resource: string): Promise<void> {
  const left = `probe: the door approved the whole account for probe client ${clientId}`;
  if (typeof as.token_endpoint !== "string") throw new Error(`${left} and names no token endpoint to take it back; revoke that app by hand`);
  const tok = await safeFetch(as.token_endpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, client_id: clientId, redirect_uri: PROBE_REDIRECT, code_verifier: verifier, resource }),
  });
  const j: any = await tok.json().catch(() => ({}));
  if (!tok.ok || (typeof j.access_token !== "string" && typeof j.refresh_token !== "string")) {
    throw new Error(`${left}, and exchanging its code gave ${tok.status}; revoke that app by hand`);
  }
  if (typeof as.revocation_endpoint !== "string") throw new Error(`${left} and names no revocation endpoint; revoke that app by hand`);
  // Try every token, then say what didn't go.
  const failed: string[] = [];
  for (const [token, hint] of [[j?.refresh_token, "refresh_token"], [j?.access_token, "access_token"]] as const) {
    if (typeof token !== "string") continue;
    try {
      const r = await safeFetch(as.revocation_endpoint, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token, token_type_hint: hint, client_id: clientId }),
      });
      await r.arrayBuffer().catch(() => {});
      if (!r.ok) failed.push(`${hint}: ${r.status}`);
    } catch (e) {
      // the harness's own guard, not the door: say so, and still say what is left to revoke
      if ((e as Error).message.startsWith("refused:")) throw new Error(`${left}; the harness refused its revocation endpoint (${(e as Error).message}); revoke that app by hand`);
      failed.push(`${hint}: ${(e as Error).message}`);
    }
  }
  if (failed.length) throw new Error(`${left}, and revoking it failed (${failed.join("; ")}); revoke that app by hand`);
}

async function revokeProbeKey(d: Door, accountBearer: string, name: string): Promise<void> {
  await safeFetch(`${d.issuer}/account/keys/${enc(name)}`, {
    method: "DELETE",
    headers: { authorization: `Bearer ${accountBearer}` },
  }).catch(() => {});
}

export const PROBES: Record<ProbeId, (ctx: ProbeContext) => Promise<boolean> | boolean> = {
  /** `POST /api/applets/check` (T-721) answers a dry run: the REST twin of the MCP tool `check-applet`. */
  "applets-check": async (ctx) => {
    const adminToken = await ctx.vaultAdminToken();
    if (!adminToken) return false;
    const r = await safeFetch(`${ctx.door.vaultOrigin}/vault/${enc(ctx.door.vault)}/api/applets/check`, {
      method: "POST",
      headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
      body: JSON.stringify({ body: "export default function A() { return null; }\n", extension: "tsx" }),
    });
    const j: any = await r.json().catch(() => null);
    if (r.status === 200 && j && typeof j.ok === "boolean" && Array.isArray(j.errors)) return true;
    refusedOrThrow("POST /api/applets/check", r.status);
    return false;
  },

  /** query-records names a record's writers (`createdViaName`, T-709): its reference (`vault-info {help}`) says so. */
  "writer-names": async (ctx) => {
    const adminToken = await ctx.vaultAdminToken();
    if (!adminToken) return false;
    const help = await mcpCallTool(`${ctx.door.vaultOrigin}/vault/${enc(ctx.door.vault)}/mcp`, adminToken, "vault-info", { help: "query-records" });
    return help !== null && help.includes("createdViaName");
  },

  /** `POST /api/applets/check` refuses to compile code past its ceiling (400,000 characters): "too large to check". */
  "applets-check-ceiling": async (ctx) => {
    const adminToken = await ctx.vaultAdminToken();
    if (!adminToken) return false;
    const head = "export default function A() { return null; }\n// ";
    const r = await safeFetch(`${ctx.door.vaultOrigin}/vault/${enc(ctx.door.vault)}/api/applets/check`, {
      method: "POST",
      headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
      body: JSON.stringify({ body: head + "x".repeat(400_001 - head.length), extension: "tsx" }),
    });
    const j: any = await r.json().catch(() => null);
    if (r.status === 200 && j && Array.isArray(j.errors)) return j.errors.some((e: unknown) => /too large to check/.test(String(e)));
    refusedOrThrow("POST /api/applets/check (ceiling)", r.status);
    return false;
  },

  /** An admin's `tools/list` at the vault names `add-attachment`. */
  "add-attachment": async (ctx) => {
    const adminToken = await ctx.vaultAdminToken();
    if (!adminToken) return false;
    const tools = await mcpListTools(`${ctx.door.vaultOrigin}/vault/${enc(ctx.door.vault)}/mcp`, adminToken);
    return !!tools?.includes("add-attachment");
  },

  /** `POST /account/keys` with a `vaults` map answers 201, and that key opens `door.accountMcp`. */
  "account-door-key": async (ctx) => (await ctx.multiVaultWriteTools()) !== null,

  /** The plain account credential (`POST /account/token`) opens `door.accountMcp`. */
  "account-door-account-credential": async (ctx) => {
    const tools = await mcpListTools(ctx.door.accountMcp, await ctx.accountBearer());
    return tools !== null;
  },

  /** A write session's `tools/list` at the account door names `manage-types`. */
  "account-manage-types": async (ctx) => {
    const tools = await ctx.multiVaultWriteTools();
    return !!tools?.includes("manage-types");
  },

  /** A key with only the export scope can be minted and `GET /api/export` takes it (with `?since=` so no stamp moves). */
  "export-key": async (ctx) => {
    const bearer = await ctx.accountBearer();
    const name = `probe-exp-${randomBytes(4).toString("hex")}`;
    const made = await safeFetch(`${ctx.door.issuer}/account/keys`, {
      method: "POST",
      headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
      body: JSON.stringify({ name, vault: ctx.door.vault, can: "export" }),
    });
    const j: any = await made.json().catch(() => ({}));
    if (made.status !== 201 || typeof j.token !== "string") {
      refusedOrThrow("POST /account/keys {can: export}", made.status);
      return false;
    }
    try {
      // A door that takes `can: "export"` but mints something broader doesn't have the export-only key.
      if (j.can !== "export") return false;
      const r = await safeFetch(`${ctx.door.vaultOrigin}/vault/${enc(ctx.door.vault)}/api/export?since=2999-01-01T00:00:00Z`, {
        headers: { authorization: `Bearer ${j.token}` },
      });
      await r.arrayBuffer().catch(() => {});
      if (r.status === 200) return true;
      refusedOrThrow("GET /api/export with an export key", r.status);
      return false;
    } finally {
      await revokeProbeKey(ctx.door, bearer, name);
    }
  },

  /** The account door lists `invite-to-vault` to the owner. */
  "share-a-vault": async (ctx) => {
    if (!ctx.door.ownerKey) return false;
    const tools = await nip98ListTools(ctx.door.accountMcp, ctx.door.ownerKey);
    return !!tools?.includes("invite-to-vault");
  },

  /**
   * `POST /account/vaults/<v>/invites` is a route (not 404), and `POST /account/invites/join` mails the invited address
   * its code: asked with a made-up invite code, it answers that there is no such invite, not `409 no_mail`. A door that
   * sends no mail (a personal door) serves the invite route too, to pass an invite on as a link and a code, but
   * shares nothing by email.
   */
  "share-by-email": async (ctx) => {
    const r = await safeFetch(`${ctx.door.issuer}/account/vaults/${enc(ctx.door.vault)}/invites`, {
      method: "POST",
      headers: { authorization: `Bearer ${await ctx.accountBearer()}`, "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    await r.arrayBuffer().catch(() => {});
    // Served: it takes the request, or refuses the empty body as invalid. A 401/403 is a door refusing the route
    // (a personal door before its gate), a 404/405/501 a door without it.
    if (!(r.ok || r.status === 400 || r.status === 422)) {
      refusedOrThrow(`POST /account/vaults/${ctx.door.vault}/invites`, r.status);
      return false;
    }
    const j = await safeFetch(`${ctx.door.issuer}/account/invites/join`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: `probe-${randomBytes(16).toString("hex")}` }),
    });
    const body: any = await j.json().catch(() => ({}));
    if (j.status === 409 && body?.error === "no_mail") return false;
    // The route is there and would mail a real invite's address: it refuses the made-up code as no invite.
    if (j.status === 404 && body?.error === "no_invite") return true;
    // No join route at all (a 404/405/501 that says nothing of invites): invites are not mailed here. One that names an
    // invite some other way is an answer this probe can't read, and fails the run below.
    if ((j.status === 404 || j.status === 405 || j.status === 501) && !/invite/i.test(String(body?.error ?? ""))) return false;
    // Any other answer says neither: no clear answer fails the run.
    throw new Error(`probe: POST /account/invites/join with a made-up code gave ${j.status} ${JSON.stringify(body).slice(0, 200)}`);
  },

  /** `GET /account/pubkeys` with the account credential is a route. */
  "sign-in-keys-on-the-account-door": async (ctx) => {
    const r = await safeFetch(`${ctx.door.issuer}/account/pubkeys`, {
      headers: { authorization: `Bearer ${await ctx.accountBearer()}` },
    });
    await r.arrayBuffer().catch(() => {});
    if (r.ok) return true;
    refusedOrThrow("GET /account/pubkeys", r.status);
    return false;
  },

  /**
   * The owner can hold an admin session on the account door, by the way `accountSession({levels: {<v>: "admin"}})`
   * opens one: on a cloud-style door with OAuth approval, the consent screen approves the level-less `account:vaults`
   * grant (the whole account) and sends the app back with a code; elsewhere, the plain account credential opens
   * `door.accountMcp` and lists `create-vault`. A cloud-style door refuses that grant (400) so no third-party app gains
   * account-wide admin over OAuth; a key-only door has no consent screen and its account credential doesn't open the
   * account door. A box is asked by its account credential (its consent form isn't posted here); its admin contracts
   * still run over OAuth, so a box that stops approving the whole account fails them.
   */
  "account-door-admin": async (ctx) => {
    const d = ctx.door;
    if (d.kind === "box" || !(await ctx.oauthApproval())) {
      const tools = await mcpListTools(d.accountMcp, await ctx.accountBearer());
      return !!tools?.includes("create-vault");
    }
    if (d.signIn.how !== "cookie") return false;
    const disc = await safeFetch(`${d.issuer}/.well-known/oauth-authorization-server`);
    if (!disc.ok) {
      refusedOrThrow("GET /.well-known/oauth-authorization-server", disc.status);
      return false;
    }
    const as: any = await disc.json();
    // The door has OAuth approval (asked above): from here, anything but a clear refusal or a code is no answer.
    if (typeof as.authorization_endpoint !== "string" || typeof as.registration_endpoint !== "string") {
      throw new Error("probe: the door approves apps but its discovery names no authorization or registration endpoint");
    }
    const clientId = await registerProbeClient(as);
    if (!clientId) throw new Error("probe: the door approves apps but refused to register one");
    const verifier = randomBytes(32).toString("base64url");
    const params = {
      client_id: clientId,
      redirect_uri: PROBE_REDIRECT,
      response_type: "code",
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
      scope: "account:vaults",
      state: randomBytes(6).toString("hex"),
      resource: d.accountMcp,
    };
    // As _connect.ts approve() does it on a cloud-style door: the consent page first, then the form with no per-vault
    // levels, so the whole account.
    const first = await safeFetch(`${as.authorization_endpoint}?${new URLSearchParams(params)}`, { headers: { cookie: d.signIn.cookie } });
    let loc = first.status >= 300 && first.status < 400 ? (first.headers.get("location") ?? "") : "";
    await first.arrayBuffer().catch(() => {});
    if (!loc) {
      if (first.status !== 200) {
        refusedOrThrow("GET the account door's consent page", first.status);
        return false;
      }
      const consent = await safeFetch(as.authorization_endpoint, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", origin: d.issuer, cookie: d.signIn.cookie },
        body: new URLSearchParams({ ...params, __action: "consent", __csrf: d.signIn.csrf, decision: "approve" }),
      });
      const body = await consent.text();
      const bridged = body.match(/location\.replace\((.*)\);<\/script>/)?.[1];
      loc = consent.headers.get("location") ?? (bridged ? (JSON.parse(bridged) as string) : "");
      if (!loc) {
        // Cloud refuses the whole-account grant with 400.
        refusedOrThrow("POST the account door's consent for the whole account", consent.status);
        return false;
      }
    }
    const back = new URL(loc, as.authorization_endpoint);
    if (`${back.origin}${back.pathname}` !== PROBE_REDIRECT) throw new Error(`probe: the account door's consent went to ${back.origin}${back.pathname}, not back to the app`);
    const error = back.searchParams.get("error");
    if (error === "access_denied" || error === "invalid_scope") return false;
    if (error) throw new Error(`probe: the account door's consent sent the app back with error=${error}`);
    const code = back.searchParams.get("code");
    if (!code) throw new Error("probe: the account door's consent sent the app back with neither a code nor an error");
    // Approved: take the grant back, so a probe leaves no app holding the whole account.
    await revokeProbeGrant(as, clientId, code, verifier, d.accountMcp);
    return true;
  },

  /** Discovery names an authorization endpoint and the consent page renders for a signed-in browser session. */
  "oauth-approval": async (ctx) => {
    const d = ctx.door;
    if (d.signIn.how !== "cookie") return false;
    const disc = await safeFetch(`${d.issuer}/.well-known/oauth-authorization-server`);
    if (!disc.ok) {
      refusedOrThrow("GET /.well-known/oauth-authorization-server", disc.status);
      return false;
    }
    const as: any = await disc.json();
    if (typeof as.authorization_endpoint !== "string" || typeof as.registration_endpoint !== "string") return false;
    const clientId = await registerProbeClient(as);
    if (!clientId) return false;
    const verifier = randomBytes(32).toString("base64url");
    const params = new URLSearchParams({
      client_id: clientId,
      redirect_uri: PROBE_REDIRECT,
      response_type: "code",
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
      scope: `vault:${d.vault}:read`,
      state: randomBytes(6).toString("hex"),
      resource: `${d.vaultOrigin}/vault/${enc(d.vault)}/mcp`,
    });
    const auth = await safeFetch(`${as.authorization_endpoint}?${params}`, { headers: { cookie: d.signIn.cookie } });
    if (auth.status >= 300 && auth.status < 400) {
      // Straight back to the app with a code: already approved. `access_denied` is a refusal; any other error is no
      // answer. A redirect anywhere else (a sign-in page) shows this session no consent screen.
      const back = new URL(auth.headers.get("location") ?? "", as.authorization_endpoint);
      if (`${back.origin}${back.pathname}` !== PROBE_REDIRECT) return false;
      const error = back.searchParams.get("error");
      if (error === "access_denied") return false;
      if (error) throw new Error(`probe: the authorization endpoint sent the app back with error=${error}`);
      return back.searchParams.has("code");
    }
    if (auth.status !== 200) {
      refusedOrThrow("GET the authorization endpoint", auth.status);
      return false;
    }
    const html = await auth.text();
    return /name="__action"\s+value="consent"/.test(html);
  },

  /** The door file's `app` is not null. */
  "app-links-no-web-app": (ctx) => ctx.door.app !== null,
};

/** Run every live probe once against `door` and return `{ [id]: true | false }`. */
export async function probeDoor(door: Door): Promise<Record<ProbeId, boolean>> {
  const d = resolveCredentials(door);
  let accountPromise: Promise<string> | null = null;
  let adminPromise: Promise<string | null> | null = null;
  let mvToolsPromise: Promise<string[] | null> | null = null;
  let oauthPromise: Promise<boolean> | null = null;

  const ctx: ProbeContext = {
    door: d,
    accountBearer: () => (accountPromise ??= fetchAccountBearer(d)),
    vaultAdminToken: () => (adminPromise ??= ctx.accountBearer().then((b) => fetchVaultAdminToken(d, b))),
    oauthApproval: () => (oauthPromise ??= Promise.resolve(PROBES["oauth-approval"](ctx))),
    multiVaultWriteTools: () =>
      (mvToolsPromise ??= (async () => {
        const bearer = await ctx.accountBearer();
        const name = `probe-mv-${randomBytes(4).toString("hex")}`;
        const made = await safeFetch(`${d.issuer}/account/keys`, {
          method: "POST",
          headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
          body: JSON.stringify({ name, vaults: { [d.vault]: "write" } }),
        });
        const j: any = await made.json().catch(() => ({}));
        if (made.status !== 201 || typeof j.token !== "string") {
          refusedOrThrow("POST /account/keys {vaults}", made.status);
          return null;
        }
        try {
          return await mcpListTools(d.accountMcp, j.token);
        } finally {
          await revokeProbeKey(d, bearer, name);
        }
      })()),
  };

  const out = {} as Record<ProbeId, boolean>;
  for (const id of PROBE_IDS) {
    out[id] = id === "oauth-approval" ? await ctx.oauthApproval() : await PROBES[id](ctx);
  }
  return out;
}
