// @openparachute/connect/testing: a small fake door and vault speaking today's wire (hub oauth-handlers, vault
// rest/notes), for tests only. This package's unit tests drive the SDK's own logic with it. The real thing is driven end
// to end in contracts/suites/today/connect-*.test.ts.
import { connect, memoryCache, MemoryKV, type ConnectOptions } from "./index.ts";

export const DOOR = "https://door.test";
export const APP = "https://app.test/.well-known/parachute-app.json";
export const REDIRECT = "https://app.test/connected";

export interface FakeRec {
  id: string;
  path: string;
  content: string;
  metadata: Record<string, unknown>;
  tags: string[];
  types: string[];
  createdAt: string;
  updatedAt: string;
}

let clock = Date.parse("2026-12-19T10:00:00.000Z");
const tick = () => new Date((clock += 1000)).toISOString();

/** Tag names as the vault stores and answers them: no leading "#", each once, in order. */
const tagNames = (l: string[]) => [...new Set(l.map((t) => t.replace(/^[#\s]+/, "").trim()).filter(Boolean))].sort();

function jwt(claims: Record<string, unknown>): string {
  const b = (o: unknown) => btoa(JSON.stringify(o)).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
  return `${b({ alg: "none" })}.${b(claims)}.sig`;
}

/** `claims` go in the access token, and `scope` is what the door grants. */
export function fakeDoor(opts: { iss?: boolean; claims?: Record<string, unknown>; scope?: string } = {}) {
  const records = new Map<string, FakeRec>();
  const calls: string[] = [];
  let n = 0;
  const live = new Set<string>(); // valid access tokens
  const refreshes = new Map<string, string>(); // refresh → access
  let ended = false;
  let failNext = 0; // network errors to throw
  let failing = { status: 0, left: 0 }; // vault replies of `status` to give
  let afterList: (() => Promise<void>) | null = null;
  const codes = new Map<string, string>();
  let clientGone = false;
  /** Answer a request as the test says (a hidden record, a vault error), or undefined to let the fake answer. */
  const hooks: { intercept: ((method: string, url: URL) => Response | undefined) | null } = { intercept: null };
  let refresh500 = 0;

  let vaultUrl = `${DOOR}/vault/v`;
  const mint = () => {
    const access = jwt({ sub: "user-1", n: ++n, ...opts.claims });
    const refresh = `r${n}`;
    live.add(access);
    refreshes.set(refresh, access);
    return { access_token: access, refresh_token: refresh, token_type: "Bearer", expires_in: 900, scope: opts.scope ?? "vault:v:read vault:v:write", vault: "v", services: { vault: { url: vaultUrl } } };
  };
  const json = (status: number, body: unknown) => new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const out = (r: FakeRec) => ({ id: r.id, path: r.path, body: r.content, fields: r.metadata, tags: r.tags, types: r.types, createdAt: r.createdAt, updatedAt: r.updatedAt });

  const f = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(input.toString());
    const method = init.method ?? "GET";
    calls.push(`${method} ${url.pathname}`);
    if (failNext > 0) {
      failNext--;
      throw new TypeError("network down");
    }
    const p = url.pathname;
    const hooked = hooks.intercept?.(method, url);
    if (hooked) return hooked;
    if (failing.left > 0 && p.startsWith("/vault/")) {
      failing.left--;
      return json(failing.status, { error: "unavailable" });
    }
    if (p === "/.well-known/oauth-authorization-server")
      return json(200, {
        issuer: DOOR,
        authorization_endpoint: `${DOOR}/oauth/authorize`,
        token_endpoint: `${DOOR}/oauth/token`,
        registration_endpoint: `${DOOR}/oauth/register`,
        revocation_endpoint: `${DOOR}/oauth/revoke`,
        code_challenge_methods_supported: ["S256"],
        ...(opts.iss ? { authorization_response_iss_parameter_supported: true } : {}),
      });
    if (p === "/.well-known/parachute-account") return json(200, { door: "box" });
    if (p === "/oauth/register") return json(201, { client_id: "client-1", status: "pending" });
    if (p === "/oauth/token") {
      const form = new URLSearchParams(String(init.body));
      if (clientGone) return json(401, { error: "invalid_client" });
      if (form.get("grant_type") === "authorization_code") {
        if (!codes.has(form.get("code")!)) return json(400, { error: "invalid_grant" });
        return json(200, mint());
      }
      if (refresh500 > 0) {
        refresh500--;
        return json(500, { error: "server_error" });
      }
      const r = form.get("refresh_token")!;
      if (ended || !refreshes.has(r)) return json(400, { error: "invalid_grant" });
      live.delete(refreshes.get(r)!);
      refreshes.delete(r);
      return json(200, mint());
    }
    if (p === "/oauth/revoke") return json(200, undefined);
    // Any vault address the door hands out serves the one vault (as a moved vault would).
    if (!/^\/vault\/[^/]+\/api\//.test(p)) return json(404, { error: "not_found" });
    const token = new Headers(init.headers).get("authorization")?.replace(/^Bearer /, "") ?? "";
    if (ended) return json(401, { error: "grant_ended" });
    if (!live.has(token)) return json(401, { error: "Unauthorized", message: "Invalid API key" });
    const rest = p.replace(/^\/vault\/[^/]+\/api/, "");
    const body = init.body ? JSON.parse(String(init.body)) : {};
    if (rest === "/vault") return json(200, { name: "v" });
    if (rest === "/records" && method === "GET") {
      const type = url.searchParams.get("type")!;
      const since = url.searchParams.get("meta[updated_at][gte]");
      const limit = Number(url.searchParams.get("limit") ?? 50);
      const after = url.searchParams.get("cursor") || "";
      const all = [...records.values()]
        .filter((r) => r.types.includes(type) && (!since || r.updatedAt >= since))
        .sort((a, b) => (a.updatedAt + a.id < b.updatedAt + b.id ? -1 : 1))
        .filter((r) => r.updatedAt + r.id > after);
      const page = all.slice(0, limit).map(out);
      const last = page[page.length - 1];
      // The page is fixed; whatever happens now happened after the vault answered.
      if (afterList && url.searchParams.get("include_body") === "false") await afterList();
      return json(200, { records: page.map((r) => (url.searchParams.get("include_body") === "false" ? { id: r.id } : r)), next_cursor: last ? last.updatedAt + last.id : after });
    }
    if (rest === "/records" && method === "POST") {
      if (records.has(body.id)) return json(409, { error: "id_conflict", error_type: "id_conflict", id: body.id });
      const at = tick();
      const r: FakeRec = { id: body.id, path: body.path ?? body.id, content: body.body ?? "", metadata: body.fields ?? {}, tags: tagNames(body.tags ?? []), types: body.types ?? [], createdAt: at, updatedAt: at };
      records.set(r.id, r);
      return json(201, out(r));
    }
    const id = decodeURIComponent(rest.slice("/records/".length));
    const r = records.get(id);
    if (!r) return json(404, { error: "Not found", error_type: "not_found" });
    if (method === "GET") return json(200, out(r));
    if (method === "DELETE") {
      records.delete(id);
      return json(200, { deleted: true, id });
    }
    if (method === "PATCH") {
      if (!body.if_updated_at && !body.force) return json(428, { error_type: "precondition_required" });
      if (body.force) return json(400, { error: "the SDK must never force" });
      // The vault refuses a plain list of tags here; it takes {add, remove}.
      if (Array.isArray(body.tags)) return json(400, { error_type: "invalid_request", field: "tags" });
      if (body.if_updated_at !== r.updatedAt) return json(409, { error: "conflict", error_type: "conflict", current_updated_at: r.updatedAt });
      for (const [k, v] of Object.entries(body.fields ?? {})) v === null ? delete r.metadata[k] : (r.metadata[k] = v);
      if (body.body !== undefined) r.content = body.body;
      // As the vault does it: {add, remove}, the removals last, and one that names a type takes the type off.
      const { add = [], remove = [] } = body.tags ?? {};
      const off = tagNames(remove);
      r.tags = tagNames([...r.tags, ...add]).filter((t) => !off.includes(t));
      r.types = r.types.filter((t) => !off.includes(t));
      r.updatedAt = tick();
      return json(200, out(r));
    }
    return json(405, {});
  };

  return {
    fetch: f as typeof fetch,
    records,
    calls,
    hooks,
    live,
    codes,
    endGrant: () => void (ended = true),
    failNext: (k: number) => void (failNext = k),
    failWith: (status: number, k: number) => void (failing = { status, left: k }),
    /** Run `f` after the vault has made the page of an id listing, before it answers. */
    onIdList: (f: (() => Promise<void>) | null) => void (afterList = f),
    /** The door forgets the client: the next token exchange answers 401 invalid_client, as the hub does. */
    rejectClient: () => void (clientGone = true),
    /** The door's token endpoint answers 500 to the next `k` refreshes. */
    failRefresh: (k: number) => void (refresh500 = k),
    /** Where the token reply says the vault is (the next sign-in sees it). */
    set vaultUrl(u: string) {
      vaultUrl = u;
    },
    /** A change made by someone else, straight in the vault. */
    edit(id: string, ch: { fields?: Record<string, unknown>; content?: string; tags?: string[] }) {
      const r = records.get(id)!;
      Object.assign(r.metadata, ch.fields ?? {});
      if (ch.content !== undefined) r.content = ch.content;
      if (ch.tags) r.tags = tagNames(ch.tags);
      r.updatedAt = tick();
    },
    put(r: Partial<FakeRec> & { id: string; types: string[] }) {
      const at = tick();
      records.set(r.id, { path: r.id, content: "", metadata: {}, tags: [], createdAt: at, updatedAt: at, ...r });
    },
  };
}

let cacheN = 0;

/** A connector on the fake door, signed in. Returns the session and what it ran on. */
export async function signedIn(extra: Partial<ConnectOptions> = {}, door = fakeDoor()) {
  const storage = { session: new MemoryKV(), local: new MemoryKV() };
  const name = `t${++cacheN}`;
  const c = connect({
    app: APP,
    redirectUri: REDIRECT,
    fetch: door.fetch,
    storage,
    idb: (n) => memoryCache(`${name}:${n}`),
    locks: null,
    navigate: () => {},
    ...extra,
  });
  const url = new URL(await c.signIn({ door: DOOR }));
  const code = `code-${cacheN}`;
  door.codes.set(code, "ok");
  const session = (await c.resume(`${REDIRECT}?code=${code}&state=${url.searchParams.get("state")}`))!;
  return { c, session, door, storage };
}
