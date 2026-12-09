/**
 * Streamable HTTP MCP transport — stateless mode.
 *
 * Each request gets a fresh transport+server pair with no session ID
 * generator. The SDK skips session validation when sessionIdGenerator
 * is undefined, so clients can send `tools/call` or `tools/list`
 * directly without a prior `initialize` handshake.
 *
 * This means server restarts never break existing MCP clients — the
 * root cause of vault#56. The `initialize` method still works if a
 * client sends it (the Server class handles it natively).
 *
 * Every MCP session is scoped to one vault via `/vault/{name}/mcp`.
 * The vault's description is sent as the MCP server instruction, and
 * read-only keys see a filtered tool list.
 */

import { NOTE_TOOL_NAMES } from "../core/src/mcp-records.ts";
import { recordErrorData } from "../core/src/mcp-surface.ts";
import { toolAnnotations } from "../core/src/mcp-annotations.ts";
import { mcpCallResult } from "../core/src/mcp-result.ts";
import { internalRefusal, refusalOfError, refusalResult, unknownToolRefusal, type McpRefusal } from "../core/src/mcp-refusal.ts";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { ListToolsRequestSchema, CallToolRequestSchema, ListResourcesRequestSchema, ReadResourceRequestSchema, ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { APPLET_URI_PREFIX, MCP_APP_MIME, OPEN_PREFIX, appletUri, approvalKeys, approvedApplets, hubOrigins, openTool, resourceOf, viewHtml, type ApprovedApplet } from "./mcp-app.ts";
import { boxDocs, generateScopedMcpTools, getServerInstruction, scopedProjection } from "./mcp-tools.ts";
import { handleModernMcp, isLegacyRequest } from "./mcp-modern.ts";
import { vaultSkillSource } from "./mcp-skills.ts";
import { skillsHiddenForPin } from "../core/src/skills-rev.ts";
import { getVaultStore } from "./vault-store.ts";
import type { AuthResult } from "./auth.ts";
import type { McpToolDef } from "../core/src/mcp.ts";
import { mcpToolErrorLine } from "../core/src/mcp-error-log.ts";
import { withRefusalDocs, withWarningDocs, type DocsContext } from "../core/src/docs-tool.ts";
import { declaresFilesExtension, schemaForClient } from "../core/src/attachment/inline.ts";
import { hasScopeForVault } from "./scopes.ts";
import type { VaultVerb } from "./scopes.ts";
import { PARACHUTE_VERSION } from "../core/src/version.ts";

/**
 * Required verb for an MCP tool. Reads `tool.requiredVerb` from the tool
 * metadata — every core tool stamps this (vault#376) so the filter is data,
 * not a side-table that can drift. The discovery + dispatch paths below
 * call this with the tool object so a future tool that forgets to stamp
 * falls into the default-deny branch.
 *
 * Default-deny: unknown tools require `write`. Keeps accidental reads of
 * a not-yet-mapped mutation tool from slipping past. (`admin` would be
 * safer-still but would refuse vault-info-style read tools to write-scope
 * callers; `write` is the right middle ground.)
 */
function requiredVerbForTool(tool: { requiredVerb?: VaultVerb }): VaultVerb {
  return tool.requiredVerb ?? "write";
}

/** A record tool's refusal in record words: the hints this door adds, and `record_id` for `note_id` (T-407). The
 *  message is already in record words (the record tool's errorOut). */
function recordRefusal(r: McpRefusal): McpRefusal {
  const { error_type, message, ...rest } = r;
  return { error_type, message, ...recordErrorData(rest) };
}

/**
 * Handle scoped MCP at /vault/{name}/mcp (single vault).
 *
 * `callerBearer` is the RAW credential the session presented (from
 * `extractApiKey`). It's threaded into `generateScopedMcpTools` so the
 * manage-token tool can forward it to hub's mint-token attenuation proxy
 * (vault#403, MGT). NULL when the request carried no bearer (auth would have
 * already rejected) — the tool treats a missing/non-JWT bearer as
 * non-forwardable and returns a clear error on mint.
 */
export async function handleScopedMcp(
  req: Request,
  vaultName: string,
  auth: AuthResult,
  callerBearer?: string | null,
): Promise<Response> {
  // Auth flows through to getServerInstruction so the connect-time
  // markdown brief is filtered by `scoped_tags` — symmetric with the
  // JSON `vault-info` wrapper.
  const instruction = await getServerInstruction(vaultName, auth);
  const getTools = () => generateScopedMcpTools(vaultName, auth, callerBearer ?? null, req);
  const serverName = `parachute-vault/${vaultName}`;
  // T-476: a 2026-07-28 request (per-request `_meta` envelope) goes to the SDK v2 door, which adds skills.
  // Everything else is the 2025 door below, unchanged. The body is parsed once here and handed to both the check and
  // the door; given a parsed body the check applies no size cap of its own, so a large 2025 request stays 2025.
  const parsedBody = await jsonBody(req);
  if (!(await isLegacyRequest(req, parsedBody))) {
    const view = viewHtml();
    const tools = toolSurface(getTools, vaultName, auth, view ? { bearer: callerBearer ?? null } : undefined);
    const skills = vaultSkillSource({
      vaultName,
      projection: () => scopedProjection(vaultName, auth),
      queryRecords: tools.byName("query-records"),
      ...(auth.skills_pin ? { isWithheld: () => skillsHiddenForPin(getVaultStore(vaultName).db, auth.skills_pin) } : {}),
    });
    return handleModernMcp(req, { serverName, instruction, tools, skills, views: view ? appletViews(tools, view, vaultName) : undefined }, parsedBody);
  }
  return handleMcp(req, getTools, serverName, vaultName, auth, instruction, { bearer: callerBearer ?? null, parsedBody });
}

/** A POST's JSON body, read from a clone; undefined for anything else (the transports then answer it themselves). */
async function jsonBody(req: Request): Promise<unknown> {
  if (req.method !== "POST") return undefined;
  try {
    return await req.clone().json();
  } catch {
    return undefined;
  }
}

/** Exported for direct testing (vault#555 fix 6): a test injects a synthetic failing tool to exercise the refusal
 *  handling in `toolSurface` without needing a real domain error class to construct one naturally. */
export async function handleMcp(
  req: Request,
  getTools: () => McpToolDef[],
  serverName: string,
  vaultName: string,
  auth: AuthResult,
  instruction: string,
  opts: { bearer?: string | null; parsedBody?: unknown } = {},
): Promise<Response> {
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });

  // The vault's approved applets as an MCP App (mcp-app.ts): each its own tool and ui:// view. With a view to serve,
  // the door offers resources; the applets themselves are read only when a request needs them, once per request.
  const view = viewHtml();
  const server = new Server(
    { name: serverName, version: PARACHUTE_VERSION },
    {
      capabilities: view ? { tools: {}, resources: {} } : { tools: {} },
      instructions: instruction,
    },
  );

  const tools = toolSurface(getTools, vaultName, auth, view ? { bearer: opts.bearer ?? null } : undefined);
  server.setRequestHandler(ListToolsRequestSchema, async (request) => ({ tools: await tools.list(request.params?._meta) }));
  server.setRequestHandler(CallToolRequestSchema, (request) => tools.call(request));
  if (view) {
    const views = appletViews(tools, view, vaultName);
    server.setRequestHandler(ListResourcesRequestSchema, async () => ({ resources: await views.list() }));
    server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
      const r = await views.read(request.params.uri);
      if (!r) throw new McpError(ErrorCode.InvalidParams, `No resource ${request.params.uri}`);
      return r;
    });
  }

  await server.connect(transport);
  return transport.handleRequest(req, opts.parsedBody === undefined ? undefined : { parsedBody: opts.parsedBody });
}

/**
 * The approved applets' views (`ui://parachute/applet/<id>`) for one request, as both eras serve them: the 2025 door
 * as its resources, the 2026-07-28 door beside the Skills extension's files (mcp-modern.ts). `read` is null for a view
 * this key may not open, so that answer is the same as for one that doesn't exist.
 */
export function appletViews(tools: ReturnType<typeof toolSurface>, view: string, vaultName: string): AppletViews {
  return {
    list: async () => (await tools.applets()).map((a) => ({ uri: appletUri(a.id), name: a.id, title: a.name, mimeType: MCP_APP_MIME })),
    read: async (uri) => {
      const a = uri.startsWith(APPLET_URI_PREFIX) ? (await tools.applets()).find((x) => appletUri(x.id) === uri) : undefined;
      return a ? resourceOf(view, a, vaultName) : null;
    },
  };
}

export interface AppletViews {
  list: () => Promise<Array<{ uri: string; name: string; title: string; mimeType: string }>>;
  read: (uri: string) => Promise<ReturnType<typeof resourceOf> | null>;
}

/**
 * The vault's tools for one request: what `tools/list` shows this key and how `tools/call` runs one. Both MCP eras
 * serve these same handlers (T-476): the 2025 path above and the 2026-07-28 path in mcp-modern.ts. With `app` (when
 * the door has a view to serve), the vault's approved applets are tools too, one `open-<id>` each (mcp-app.ts).
 */
export function toolSurface(
  getTools: () => McpToolDef[],
  vaultName: string,
  auth: AuthResult,
  app?: { bearer: string | null },
  /** Where a refusal's fix page is (T-476). Omitted: this box's own (`boxDocs`). */
  docs: DocsContext = boxDocs(),
): {
  list: (meta?: unknown) => Promise<Array<{ name: string; description: string; inputSchema: Record<string, unknown>; annotations: unknown; title?: string; _meta?: Record<string, unknown> }>>;
  call: (request: { params: { name: string; arguments?: Record<string, unknown> } }) => Promise<any>;
  /** The applets this key may open (none without `app`), read once per request. */
  applets: () => Promise<ApprovedApplet[]>;
  /** The tools this key can see, by name (mcp-skills.ts reads skill records through query-records). */
  byName: (name: string) => McpToolDef | undefined;
} {
  const mcpTools = getTools();

  // Filter the advertised tool list to what the caller's scopes actually
  // permit for THIS vault. Callers without write don't see mutation tools at
  // all — matches the prior behavior of the read/full permission model but
  // now driven by per-vault scope inheritance. With manage-token (vault#376)
  // requiring `admin`, callers without admin don't see it at all — the AI
  // never knows it could mint child tokens, eliminating that escalation
  // vector by listing.
  const tagScoped = auth.scoped_tags != null;
  const isMember = auth.member === true;
  const visibleTools = mcpTools.filter((t) => {
    if (!hasScopeForVault(auth.scopes, vaultName, requiredVerbForTool(t))) return false;
    // T-573: update-vault is unscoped, non-member admin only (never listed for read, write, tag-scoped, or members).
    if (t.name === "update-vault" && (tagScoped || isMember)) return false;
    return true;
  });

  // The caller's level here: `attachment-url` uploads for a writer and only downloads for a reader (mcp-annotations.ts BY_LEVEL).
  const level = hasScopeForVault(auth.scopes, vaultName, "admin") && !tagScoped ? "admin" : hasScopeForVault(auth.scopes, vaultName, "write") ? "write" : "read";
  // The level that decides what is listed (a tag-scoped admin sees manage-keys): what an unknown tool's refusal says
  // the caller has (T-476), so it never tells an admin to ask for admin.
  const listed = hasScopeForVault(auth.scopes, vaultName, "admin") ? "admin" : hasScopeForVault(auth.scopes, vaultName, "write") ? "write" : "read";
  // A reader's door: the applets are read through its own query-records, so they are what the caller may read.
  let applets: Promise<ApprovedApplet[]> | null = null;
  const approved = () => (applets ??= app && hasScopeForVault(auth.scopes, vaultName, "read")
    ? approvalKeys(app.bearer).then((keys) => approvedApplets(visibleTools, vaultName, keys, hubOrigins())).catch((err) => {
      // a lookup that fails costs the applets, never the vault's own tools: one server-log line, and no tiles this time
      console.error(mcpToolErrorLine(`${OPEN_PREFIX}*`, err, PARACHUTE_VERSION));
      return [] as ApprovedApplet[];
    })
    : Promise.resolve([]));
  return {
    // `meta`: the request's `_meta` (T-476: a file argument is marked `x-mcp-file` only for a client that declared the
    // file-transfer extension).
    list: async (meta?: unknown) => [
      ...visibleTools.map((t) => {
        const annotations = toolAnnotations(t.name, level); // T-456: a client can tell a read from a change (mcp-annotations.ts)
        return {
          name: t.name,
          title: annotations.title,
          description: t.description,
          inputSchema: schemaForClient(t.inputSchema, declaresFilesExtension(meta)),
          annotations,
        };
      }),
      ...(await approved()).map((a) => {
        const t = openTool(a, vaultName);
        return { name: t.name, title: t.title, description: t.description, inputSchema: t.inputSchema, annotations: t.annotations, _meta: t._meta };
      }),
    ],
    // One way to refuse (core/src/mcp-refusal.ts): every refusal is an `isError` result with `structuredContent
    // {error_type, message, ...}`, never a JSON-RPC error, on both eras' doors. A record tool's is said in its own
    // words (T-407).
    // T-476: every refusal carries `docs`, the page with its fix for this version (docs-tool.ts).
    call: async (request) => withRefusalDocs(await callTool(request), docs),
    applets: approved,
    byName: (name) => visibleTools.find((t) => t.name === name),
  };

  async function callTool(request: { params: { name: string; arguments?: Record<string, unknown> } }): Promise<any> {
    const { name, arguments: args } = request.params;
    // Dispatch against the FILTERED tool list: a tool the caller can't see in `tools/list` can't be called either
    // (vault#376), and the refusal is the same as for a tool that doesn't exist, so nothing leaks.
    const tool = visibleTools.find((t) => t.name === name)
      ?? (name.startsWith(OPEN_PREFIX) ? (await approved()).map((a) => openTool(a, vaultName)).find((t) => t.name === name) : undefined);
    if (!tool) return refusalResult(unknownToolRefusal(name, listed));
    try {
      // `resultContent`, when a tool defines it, decides the content blocks (read-attachment's image, the note
      // aliases' nudge); mcpCallResult adds `structuredContent` where a client needs it (T-456), and answers a
      // refusal a tool said as data (`{error, error_type}`) as a refusal.
      return mcpCallResult(tool, withWarningDocs(await tool.execute((args ?? {}) as Record<string, unknown>), docs));
    } catch (err) {
      const r = refusalOfError(err);
      if (r) return refusalResult(NOTE_TOOL_NAMES[name] ? recordRefusal(r) : r);
      // Nobody tagged this error, so it is a crash, not a refusal (audit L6-02): one server-log line, no arguments.
      console.error(mcpToolErrorLine(name, err, PARACHUTE_VERSION));
      return refusalResult(internalRefusal(err));
    }
  }
}
