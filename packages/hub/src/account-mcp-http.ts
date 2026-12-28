/**
 * `/account/mcp` — the hub's account-level MCP door.
 *
 * Transport framing is transcribed from the cloud identity worker's
 * `account-mcp-http.ts` (itself transcribed from the vault door): Accept-both
 * 406 / Content-Type 415 / parse-error 400 / notifications-202 / GET-405 /
 * DELETE-200 / protocol-version. Keep them in lockstep; a divergence presents
 * as an opaque connector failure.
 *
 * Auth runs BEFORE any JSON-RPC:
 *   - `Authorization: Nostr <event>` → NIP-98 (hub#882). Any resolved hub
 *     user opens the door; coverage is assignment, not account:self:*.
 *   - `Authorization: Bearer <jwt>` → an account-vaults connection grant
 *     (`account:self:vaults` / composed forms, `aud=account`) or
 *     `parachute:host:admin` (operator bypass). REST `account:self:read`
 *     does not open this door.
 *
 * Cookie sessions never open this door. Wildcard CORS is correct: nothing
 * here is ambient-auth.
 */
import { internalRefusal, refusal, refusalResult, unknownToolRefusal } from "./mcp-refusal.ts";
import type { Database } from "bun:sqlite";
import { ACCOUNT_VAULTS_UNNARROWED } from "@openparachute/door-contract";
import pkg from "../package.json" with { type: "json" };
import type { AccountApiDeps } from "./account-api.ts";
import { callVaultModuleTool, FAN_OUT_TOOLS, listVaultModuleTools } from "./account-mcp-backend.ts";
import {
  type AccountMcpPrincipal,
  type AccountToolContext,
  AccountToolError,
  briefRows,
  buildAccountConnectionGrant,
  HUB_NATIVE_TOOL_NAMES,
  toolsForPrincipal,
} from "./account-mcp.ts";
import {
  AdminAuthError,
  adminAuthErrorResponse,
  extractBearerToken,
  nostrAutoProvisionEnabled,
} from "./admin-auth.ts";
import { HOST_ADMIN_SCOPE } from "./admin-vaults.ts";
import { SERVICES_MANIFEST_PATH } from "./config.ts";
import { validateAccessToken } from "./jwt-sign.ts";
import { KEY_NAME_RE, type KeyClaim } from "./keys.ts";
import { mcpToolErrorLine } from "./mcp-error-log.ts";
import { accountDocs, withRefusalDocs } from "./docs-links.ts";
import { accountBrief } from "./account-brief.ts";
import {
  NostrHttpAuthError,
  type NostrReplayCache,
  authenticateNostrRequest,
  isNostrAuthorization,
} from "./nostr-http-auth.ts";
import { isHubAdmin } from "./users.ts";

const LATEST_PROTOCOL_VERSION = "2025-11-25";
const SUPPORTED_PROTOCOL_VERSIONS = [
  LATEST_PROTOCOL_VERSION,
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
  "2024-10-07",
];

const PARSE_ERROR = -32700;
const METHOD_NOT_FOUND = -32601;
const INTERNAL_ERROR = -32603;

type JsonRpcId = string | number | null;
interface JsonRpcMessage {
  jsonrpc?: string;
  id?: JsonRpcId;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: unknown;
}

function result(id: JsonRpcId, value: unknown): JsonRpcMessage {
  return { jsonrpc: "2.0", id, result: value };
}
function rpcError(id: JsonRpcId, code: number, message: string, data?: unknown): JsonRpcMessage {
  return {
    jsonrpc: "2.0",
    id,
    error: data === undefined ? { code, message } : { code, message, data },
  };
}
function isJsonRpc(m: unknown): m is JsonRpcMessage {
  return !!m && typeof m === "object" && (m as JsonRpcMessage).jsonrpc === "2.0";
}
function isRequest(m: JsonRpcMessage): boolean {
  return typeof m.method === "string" && m.id !== undefined;
}

function withMcpCors(res: Response): Response {
  res.headers.set("access-control-allow-origin", "*");
  res.headers.set("access-control-expose-headers", "WWW-Authenticate");
  return res;
}

function preflight(): Response {
  return new Response(null, {
    status: 204,
    headers: {
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "POST, DELETE, OPTIONS",
      "access-control-allow-headers": "Authorization, Content-Type, Accept, Mcp-Protocol-Version",
      "access-control-max-age": "86400",
    },
  });
}

function jsonRpcHttpError(status: number, code: number, message: string): Response {
  return withMcpCors(
    new Response(JSON.stringify({ jsonrpc: "2.0", error: { code, message }, id: null }), {
      status,
      headers: { "Content-Type": "application/json" },
    }),
  );
}

export interface AccountMcpDeps extends AccountApiDeps {
  replay?: NostrReplayCache;
  fetchImpl?: AccountToolContext["fetchImpl"];
  signToken?: AccountToolContext["signToken"];
  forward?: AccountToolContext["forward"];
}

function accountMcpResource(issuer: string): string {
  return `${issuer.replace(/\/$/, "")}/account/mcp`;
}

/**
 * RFC 9728 §3.3: WWW-Authenticate `resource_metadata` must describe the
 * requested URL. handleAccountMcp answers both `/mcp` (root dispatch) and
 * `/account/mcp`. Do not advertise `account:vaults` on the root PRM —
 * catalog-copy + combine-refusal is a total `invalid_scope` bounce.
 */
export function challengePrmPath(req: Request): string {
  let pathname = "";
  try {
    pathname = new URL(req.url).pathname;
  } catch {
    pathname = "";
  }
  if (pathname === "/mcp" || pathname.startsWith("/mcp/")) {
    return "/.well-known/oauth-protected-resource/mcp";
  }
  return "/.well-known/oauth-protected-resource/account/mcp";
}

function accountMcpChallenge(issuer: string, req: Request): string {
  const origin = issuer.replace(/\/$/, "");
  return `Bearer resource_metadata="${origin}${challengePrmPath(req)}"`;
}

/** RFC 9728 PRM for `/account/mcp`. Public + wildcard CORS. */
export function accountMcpProtectedResource(issuer: string): Response {
  const origin = issuer.replace(/\/$/, "");
  return withMcpCors(
    new Response(
      JSON.stringify({
        resource: `${origin}/account/mcp`,
        authorization_servers: [origin],
        scopes_supported: [ACCOUNT_VAULTS_UNNARROWED],
        bearer_methods_supported: ["header"],
        resource_documentation: "https://parachute.computer",
      }),
      {
        status: 200,
        headers: {
          "content-type": "application/json",
          "cache-control": "no-store",
          "access-control-allow-origin": "*",
          "access-control-allow-methods": "GET, OPTIONS",
        },
      },
    ),
  );
}

function authFailure(
  status: 401 | 403,
  error: string,
  message: string,
  issuer: string,
  req: Request,
  scope?: string,
): Response {
  const challenge = [
    accountMcpChallenge(issuer, req),
    `error="${error}"`,
    `error_description="${message.replace(/"/g, "'")}"`,
  ];
  if (status === 403 && scope) challenge.push(`scope="${scope}"`);
  return withMcpCors(
    new Response(JSON.stringify({ error, error_description: message }), {
      status,
      headers: {
        "content-type": "application/json",
        "cache-control": "no-store",
        "WWW-Authenticate": challenge.join(", "),
      },
    }),
  );
}

const KEY_KINDS: ReadonlySet<string> = new Set(["person", "agent", "app", "service"]);

/**
 * The signed `key` claim of an account-door Bearer: `{name, kind}` with a key name and a known kind, or absent.
 * Present but malformed refuses the token (as the vault does, write-stamp.ts `parseKeyClaim`): a stamp the door
 * can't read must not silently become no stamp.
 */
function bearerKeyClaim(payload: Record<string, unknown>): KeyClaim | null {
  if (!("key" in payload) || payload.key === undefined) return null;
  const raw = payload.key as { name?: unknown; kind?: unknown } | null;
  if (
    !raw || typeof raw !== "object" || Array.isArray(raw) || Object.keys(raw).some((k) => k !== "name" && k !== "kind") ||
    typeof raw.name !== "string" || !KEY_NAME_RE.test(raw.name) || typeof raw.kind !== "string" || !KEY_KINDS.has(raw.kind)
  ) {
    throw new AdminAuthError(401, "invalid token: the key claim is not {name, kind}");
  }
  return { name: raw.name, kind: raw.kind as KeyClaim["kind"] };
}

async function authenticateBearer(
  db: Database,
  req: Request,
  expectedIssuer: string | readonly string[],
): Promise<AccountMcpPrincipal> {
  const token = extractBearerToken(req);
  let validated: Awaited<ReturnType<typeof validateAccessToken>>;
  try {
    validated = await validateAccessToken(db, token, expectedIssuer);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new AdminAuthError(401, `invalid token: ${msg}`);
  }
  const sub = typeof validated.payload.sub === "string" ? validated.payload.sub : null;
  if (!sub) throw new AdminAuthError(401, "token missing required `sub` claim");
  // T-700 K-8 (fail closed): the account door keeps no tag scope, skills pin or grant. Its hop to a vault is minted
  // without one (account-mcp-backend.ts), so a narrowed key would come out wider than it went in. No key the hub
  // mints for this door carries one; a key that does is refused here, never widened. As on the vault (src/auth.ts,
  // core skills-rev.ts): a null scoped_tags is unscoped; a skills_pin or grant key that is present is never ignored,
  // and a null one is malformed.
  const permissions = (validated.payload as { permissions?: unknown }).permissions;
  if (permissions && typeof permissions === "object") {
    const p = permissions as Record<string, unknown>;
    const malformed = ["skills_pin", "grant"].find((k) => k in p && p[k] === null);
    if (malformed) throw new AdminAuthError(403, `malformed key: permissions.${malformed} is present but null`);
    if (p.scoped_tags != null || "skills_pin" in p || "grant" in p) {
      throw new AdminAuthError(403, "a key narrowed to tags, a skills pin or a grant can't use the account door: connect it to its vault");
    }
  }
  const scopeClaim = (validated.payload as { scope?: unknown }).scope;
  const scopes =
    typeof scopeClaim === "string" ? scopeClaim.split(/\s+/).filter((s) => s.length > 0) : [];
  const grant = buildAccountConnectionGrant(scopes);
  if (grant === null) {
    throw new AdminAuthError(
      403,
      "the account MCP requires an account-vaults connection scope (account:vaults) or parachute:host:admin",
      ACCOUNT_VAULTS_UNNARROWED,
    );
  }
  const hostAdmin = scopes.includes(HOST_ADMIN_SCOPE);
  if (!hostAdmin) {
    const aud = typeof validated.payload.aud === "string" ? validated.payload.aud : undefined;
    if (aud !== "account") {
      throw new AdminAuthError(401, "token audience must be `account`");
    }
  }
  const clientIdRaw = (validated.payload as { client_id?: unknown }).client_id;
  const clientId = typeof clientIdRaw === "string" ? clientIdRaw : undefined;
  const key = bearerKeyClaim(validated.payload as Record<string, unknown>);
  const jti = (validated.payload as { jti?: unknown }).jti;
  return {
    userId: sub,
    scopes,
    authKind: "bearer",
    clientId,
    ...(key ? { key } : {}),
    ...(typeof jti === "string" ? { tokenId: jti } : {}),
    isHubAdmin: isHubAdmin(db, sub) || hostAdmin,
    grant,
  };
}

async function authenticate(
  db: Database,
  req: Request,
  deps: AccountMcpDeps,
  body: Uint8Array,
): Promise<AccountMcpPrincipal> {
  if (isNostrAuthorization(req)) {
    const principal = await authenticateNostrRequest(db, req, {
      autoProvision: nostrAutoProvisionEnabled(),
      now: deps.now,
      replay: deps.replay,
      body,
    });
    return {
      userId: principal.userId,
      scopes: principal.scopes,
      authKind: "nostr",
      clientId: `nostr:${principal.pubkey}`,
      // hub#937: the signer, carried structurally so the vault hop mint can
      // stamp it as an attribution claim without re-parsing `clientId`.
      pubkey: principal.pubkey,
      isHubAdmin: principal.isHubAdmin,
      grant: null,
    };
  }
  return authenticateBearer(db, req, deps.knownIssuers ?? [deps.issuer]);
}

function isMcpToolResult(value: unknown): value is { content: unknown[] } {
  return (
    !!value && typeof value === "object" && Array.isArray((value as { content?: unknown }).content)
  );
}

/** A tools/call, every refusal with `docs` on it (T-476): a vault's carries its own; the door's own gets it here. */
async function handleToolCall(
  id: JsonRpcId,
  params: Record<string, unknown> | undefined,
  ctx: AccountToolContext,
): Promise<JsonRpcMessage> {
  const msg = await callTool(id, params, ctx);
  const r = (msg as { result?: unknown }).result;
  return r && typeof r === "object" && (r as { isError?: unknown }).isError === true ? { ...msg, result: withRefusalDocs(r as never, accountDocs()) } as JsonRpcMessage : msg;
}

async function callTool(
  id: JsonRpcId,
  params: Record<string, unknown> | undefined,
  ctx: AccountToolContext,
): Promise<JsonRpcMessage> {
  const name = typeof params?.name === "string" ? params.name : "";
  const args = (params?.arguments ?? {}) as Record<string, unknown>;
  const hub = toolsForPrincipal(ctx).find((t) => t.name === name);
  // One way to refuse (./mcp-refusal.ts): every refusal is an isError result with structuredContent
  // {error_type, message, ...}, never a JSON-RPC error; a vault's own refusal comes back as the vault said it.
  if (hub) {
    try {
      const out = await hub.execute(args, ctx);
      return result(id, { content: [{ type: "text", text: JSON.stringify(out, null, 2) }] });
    } catch (err) {
      if (err instanceof AccountToolError) return result(id, refusalResult(refusal(err.errorType, err.message, err.extra)));
      return toolCrash(id, name, err);
    }
  }
  const vaultTools = await listVaultModuleTools(ctx);
  // A name the list leaves out (an old name 1.0 removes, add-attachment) is still the vault's to decide: a call that
  // names a vault goes there, and the vault runs it or refuses it at the key's level (vault core mcp-surface.ts
  // callableTool), so the hub keeps no list of its own. A call naming no vault isn't a vault tool here.
  // A hub tool this key isn't given (grant-access for a reader) is never sent on.
  const forVault = vaultTools.some((t) => t.name === name)
    || (vaultTools.length > 0 && !HUB_NATIVE_TOOL_NAMES.has(name)
      && (FAN_OUT_TOOLS.has(name) || (typeof args.vault === "string" && args.vault.length > 0)));
  if (!forVault) return result(id, refusalResult(unknownToolRefusal(name)));
  try {
    const out = await callVaultModuleTool(name, args, ctx);
    if (FAN_OUT_TOOLS.has(name)) {
      return result(id, { content: [{ type: "text", text: JSON.stringify(out, null, 2) }] });
    }
    if (isMcpToolResult(out)) return result(id, out);
    return result(id, { content: [{ type: "text", text: JSON.stringify(out, null, 2) }] });
  } catch (err) {
    if (err instanceof AccountToolError) return result(id, refusalResult(refusal(err.errorType, err.message, err.extra)));
    // The hub's own failure on the way to the vault (unreachable, an unreadable answer). A tool that crashes inside
    // the vault comes back as an isError result, not a throw, and the vault logs that one itself.
    return toolCrash(id, name, err);
  }
}

/**
 * A tool call that threw something other than a refusal (`AccountToolError`): log one line server-side, the same
 * shape the vault logs, never the arguments (audit L6-02), and answer `internal_error` as an isError result.
 */
function toolCrash(id: JsonRpcId, name: string, err: unknown): JsonRpcMessage {
  console.error(mcpToolErrorLine(name, err, pkg.version));
  return result(id, refusalResult(internalRefusal(err)));
}

async function listedTools(
  ctx: AccountToolContext,
): Promise<Array<{ name: string; title?: string; description: string; inputSchema: Record<string, unknown>; annotations?: Record<string, unknown> }>> {
  const hub = toolsForPrincipal(ctx).map((t) => ({
    name: t.name,
    title: t.annotations.title,
    description: t.description,
    inputSchema: t.inputSchema,
    annotations: { ...t.annotations },
  }));
  const vault = await listVaultModuleTools(ctx);
  return [...hub, ...vault];
}

/**
 * The connect brief (T-476 several vaults): which vaults this connection reaches, which is the person's main one,
 * which other people read, and where a thing goes when nobody said (account-brief.ts). It replaces a paragraph about
 * tool plumbing, which is in each tool's own description. Built from the same rows as `list-vaults`.
 */
function instructions(ctx: AccountToolContext): string {
  return accountBrief(briefRows(ctx));
}

async function handleOne(m: JsonRpcMessage, ctx: AccountToolContext): Promise<JsonRpcMessage> {
  const { id = null, method, params } = m;
  try {
    switch (method) {
      case "initialize": {
        const requested = typeof params?.protocolVersion === "string" ? params.protocolVersion : "";
        const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
          ? requested
          : LATEST_PROTOCOL_VERSION;
        return result(id, {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: "parachute-account", version: pkg.version },
          instructions: instructions(ctx),
        });
      }
      case "tools/list":
        return result(id, { tools: await listedTools(ctx) });
      case "tools/call":
        return await handleToolCall(id, params, ctx);
      case "ping":
        return result(id, {});
      default:
        return rpcError(id, METHOD_NOT_FOUND, `Method not found: ${method}`);
    }
  } catch (err) {
    return rpcError(id, INTERNAL_ERROR, err instanceof Error ? err.message : "Internal error");
  }
}

function translateAuthError(err: unknown, issuer: string, req: Request): Response {
  if (err instanceof NostrHttpAuthError) {
    return authFailure(err.status === 403 ? 403 : 401, "invalid_token", err.message, issuer, req);
  }
  if (err instanceof AdminAuthError) {
    const res = adminAuthErrorResponse(err);
    const challenge = res.headers.get("www-authenticate") ?? accountMcpChallenge(issuer, req);
    const withMeta = challenge.includes("resource_metadata=")
      ? challenge
      : `${accountMcpChallenge(issuer, req)}, ${challenge}`;
    const headers = new Headers(res.headers);
    headers.set("www-authenticate", withMeta);
    headers.set("access-control-allow-origin", "*");
    headers.set("access-control-expose-headers", "WWW-Authenticate");
    return new Response(res.body, { status: res.status, headers });
  }
  const message = err instanceof Error ? err.message : "unauthorized";
  return authFailure(401, "invalid_token", message, issuer, req);
}

/**
 * Handle a request at `/account/mcp`. Auth first, then Streamable-HTTP
 * JSON-response mode. `app.all` equivalent: every method is owned so the
 * path never falls through to the `/account/` HTML home.
 */
export async function handleAccountMcp(req: Request, deps: AccountMcpDeps): Promise<Response> {
  if (req.method === "OPTIONS") return preflight();

  let body = new Uint8Array();
  if (req.method !== "GET" && req.method !== "HEAD" && req.method !== "DELETE") {
    body = new Uint8Array(await req.arrayBuffer());
  }

  let principal: AccountMcpPrincipal;
  try {
    principal = await authenticate(deps.db, req, deps, body);
  } catch (err) {
    return translateAuthError(err, deps.issuer, req);
  }

  if (req.method === "DELETE") return withMcpCors(new Response(null, { status: 200 }));
  if (req.method !== "POST") {
    return withMcpCors(
      new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          error: { code: -32000, message: "Method not allowed." },
          id: null,
        }),
        {
          status: 405,
          headers: { Allow: "POST, DELETE, OPTIONS", "Content-Type": "application/json" },
        },
      ),
    );
  }

  const accept = req.headers.get("accept") ?? "";
  if (!accept.includes("application/json") || !accept.includes("text/event-stream")) {
    return jsonRpcHttpError(
      406,
      -32000,
      "Not Acceptable: Client must accept both application/json and text/event-stream",
    );
  }
  const ct = req.headers.get("content-type") ?? "";
  if (!ct.includes("application/json")) {
    return jsonRpcHttpError(
      415,
      -32000,
      "Unsupported Media Type: Content-Type must be application/json",
    );
  }

  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder().decode(body));
  } catch {
    return jsonRpcHttpError(400, PARSE_ERROR, "Parse error: Invalid JSON");
  }

  const rawMessages = Array.isArray(raw) ? raw : [raw];
  const messages: JsonRpcMessage[] = [];
  for (const m of rawMessages) {
    if (!isJsonRpc(m))
      return jsonRpcHttpError(400, PARSE_ERROR, "Parse error: Invalid JSON-RPC message");
    messages.push(m);
  }

  const isInit = messages.some((m) => m.method === "initialize");
  if (!isInit) {
    const pv = req.headers.get("mcp-protocol-version");
    if (pv !== null && !SUPPORTED_PROTOCOL_VERSIONS.includes(pv)) {
      return jsonRpcHttpError(
        400,
        -32000,
        `Bad Request: Unsupported protocol version: ${pv} (supported versions: ${SUPPORTED_PROTOCOL_VERSIONS.join(", ")})`,
      );
    }
  }

  const requests = messages.filter(isRequest);
  if (requests.length === 0) {
    return withMcpCors(new Response(null, { status: 202 }));
  }

  const ctx: AccountToolContext = {
    db: deps.db,
    issuer: deps.issuer,
    manifestPath: deps.manifestPath ?? SERVICES_MANIFEST_PATH,
    principal,
    ...(deps.now !== undefined ? { now: deps.now } : {}),
    ...(deps.runCommand !== undefined ? { runCommand: deps.runCommand } : {}),
    ...(deps.fetchImpl !== undefined ? { fetchImpl: deps.fetchImpl } : {}),
    ...(deps.signToken !== undefined ? { signToken: deps.signToken } : {}),
    ...(deps.forward !== undefined ? { forward: deps.forward } : {}),
  };
  const responses: JsonRpcMessage[] = [];
  for (const m of requests) responses.push(await handleOne(m, ctx));

  const payload = responses.length === 1 ? responses[0] : responses;
  return withMcpCors(
    new Response(JSON.stringify(payload), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }),
  );
}

export { accountMcpResource };
