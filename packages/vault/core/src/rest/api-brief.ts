/**
 * Portable REST handler for `GET /api` (and `GET /vault/<v>/api` via hub):
 * one self-describing HTTP API brief generated from the same vault projection,
 * MCP tool manifest, and refusal-docs map that MCP uses (T-797).
 *
 * Pure Web APIs + engine imports only — workerd-safe (`boundary.test.ts`).
 */

import { docsPageUrl, REFUSAL_DOCS, type DocsContext } from "../docs-tool.js";
import { MCP_TOOL_REFERENCE, type McpToolVerb } from "../mcp-manifest.js";
import { recordWords } from "../mcp-records.js";
import { filterProjectionByScope } from "../mcp-scope.js";
import {
  buildVaultProjection,
  connectionReach,
  projectionToMarkdown,
  type VaultProjection,
} from "../vault-projection.js";
import { PARACHUTE_VERSION } from "../version.js";
import type { RestContext } from "./host.js";
import { appendWarningsHeader, currentRestDocs, json } from "./json.js";
import {
  API_BRIEF_QUERY_PARAMS,
  collectUnknownQueryParamWarnings,
  FIND_PATH_QUERY_PARAMS,
  TAGS_LIST_QUERY_PARAMS,
  TYPES_LIST_QUERY_PARAMS,
  VAULT_GET_QUERY_PARAMS,
  VERSIONS_QUERY_PARAMS,
} from "./params.js";
import { scopedCountFilterWithSkillsPin } from "./scope.js";

export interface ApiEndpointEntry {
  method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  path: string;
  scope: McpToolVerb;
  mcp_tool?: string;
  summary: string;
  params?: string[];
  /** Acts on the whole vault: a key held to some tags is refused it, so its brief leaves it out. */
  vaultWide?: true;
  /**
   * Changes a type. Below admin, only the vault owner's write key with no tag scope may (lossless changes, as
   * `manage-types`; routing's `typeWriteOnly`): a member's or a tag-scoped write key is refused, so it isn't shown.
   */
  typeChange?: true;
}

/**
 * Canonical REST endpoints paired with their MCP counterpart and minimum scope verb.
 * Descriptions of MCP-backed routes stay anchored to `MCP_TOOL_REFERENCE` / `recordWords`
 * while documenting exact HTTP methods, paths, and parameters.
 */
const API_ENDPOINTS: readonly ApiEndpointEntry[] = [
  {
    method: "GET",
    path: "/api",
    scope: "read",
    summary: "This self-describing HTTP API brief (markdown by default; JSON with `Accept: application/json` or `?format=json`).",
    params: [...API_BRIEF_QUERY_PARAMS],
  },
  {
    method: "GET",
    path: "/api/vault",
    scope: "read",
    mcp_tool: "vault-info",
    summary: "Vault description, structural map (types, tags, folders), capabilities, and optional counts (`?include_stats=true`).",
    params: [...VAULT_GET_QUERY_PARAMS],
  },
  {
    method: "GET",
    path: "/api/types",
    scope: "read",
    mcp_tool: "list-types",
    summary: "List types with record counts (`?include_schema=true` includes full field declarations; `?name=<type>` returns one).",
    params: [...TYPES_LIST_QUERY_PARAMS],
  },
  {
    method: "GET",
    path: "/api/types/:name",
    scope: "read",
    mcp_tool: "list-types",
    summary: "Read one type's full declaration (description, fields, parents, relationships) and counts.",
  },
  {
    method: "GET",
    path: "/api/tags",
    scope: "read",
    summary: "List plain tags (sparse labels, distinct from schema-bearing types).",
    params: [...TAGS_LIST_QUERY_PARAMS],
  },
  {
    method: "GET",
    path: "/api/records",
    scope: "read",
    mcp_tool: "query-records",
    summary: "Query, filter, search, aggregate, or paginate records (`?type=`, `?tag=`, `?search=`, `?meta[field][op]=`, `?limit=`, `?cursor=`).",
    params: [
      "type",
      "exclude_type",
      "tag",
      "exclude_tag",
      "tag_match",
      "search",
      "search_mode",
      "path",
      "path_prefix",
      "meta[field][op]",
      "sort",
      "order_by",
      "limit",
      "offset",
      "cursor",
      "include_body",
      "include_fields",
      "include_links",
      "include_attachments",
      "aggregate[op]",
      "near[note_id]",
    ],
  },
  {
    method: "GET",
    path: "/api/records/:id",
    scope: "read",
    mcp_tool: "query-records",
    summary: "Read one record by ID, path, or unique title (`?lines=1-50`, `?find=text`, `?include_links=true`, `?include_attachments=true`).",
    params: ["lines", "find", "context", "include_body", "include_fields", "include_links", "include_attachments"],
  },
  {
    method: "GET",
    path: "/api/records/:id/versions",
    scope: "read",
    mcp_tool: "query-records",
    summary: "List earlier saved versions of a record (`?limit=`, `?offset=`).",
    params: [...VERSIONS_QUERY_PARAMS],
  },
  {
    method: "GET",
    path: "/api/records/:id/attachments",
    scope: "read",
    mcp_tool: "read-attachment",
    summary: "List attachments on a record (download bytes from `GET /api/storage/:dir/:file`).",
  },
  {
    method: "GET",
    path: "/api/find-path",
    scope: "read",
    mcp_tool: "find-path",
    summary: "Shortest link path between two records (`?source=&target=&max_depth=`).",
    params: [...FIND_PATH_QUERY_PARAMS],
  },
  {
    method: "GET",
    path: "/api/doctor",
    scope: "read",
    mcp_tool: "doctor",
    summary: "Read-only integrity check of types, tags, and fields.",
  },
  {
    method: "POST",
    path: "/api/applets/check",
    scope: "read",
    mcp_tool: "check-applet",
    summary: "Check an applet's code and manifest without writing (`{id}` or `{body, extension, fields}`).",
  },
  {
    method: "POST",
    path: "/api/records",
    scope: "write",
    mcp_tool: "create-record",
    summary: "Create one record (`{path?, body?, types?, tags?, fields?, links?, if_exists?}`) or a batch (`{records: [...]}`).",
  },
  {
    method: "PATCH",
    path: "/api/records/:id",
    scope: "write",
    mcp_tool: "update-record",
    summary: "Update a record (`body`, `append`/`prepend`, `body_edit`, `fields`, `types`, `tags`, `links`; requires `if_updated_at` or `force: true`).",
  },
  {
    method: "DELETE",
    path: "/api/records/:id",
    scope: "write",
    mcp_tool: "delete-record",
    summary: "Delete a record by ID, path, or unique title.",
  },
  {
    method: "POST",
    path: "/api/records/:id/restore",
    scope: "write",
    summary: "Restore an earlier version (`{version_ix, if_updated_at}`; `if_updated_at` is the record's current `updatedAt`, needed while the record exists).",
  },
  {
    method: "PUT",
    path: "/api/types/:name",
    scope: "write",
    mcp_tool: "manage-types",
    summary: "Define a new type or add fields (`{description?, fields?, parent_names?, relationships?}`).",
    typeChange: true,
  },
  {
    method: "POST",
    path: "/api/storage/upload",
    scope: "write",
    mcp_tool: "add-attachment",
    summary: "Upload file bytes (`multipart/form-data` `file`), then attach via `POST /api/records/:id/attachments`.",
  },
  {
    method: "POST",
    path: "/api/records/:id/attachments",
    scope: "write",
    mcp_tool: "add-attachment",
    summary: "Attach an uploaded storage path to a record (`{path, mimeType, original_name?}`).",
  },
  {
    method: "PATCH",
    path: "/api/vault",
    scope: "write",
    mcp_tool: "update-vault",
    summary: "Update vault settings (`{config: {...}}`; changing `description` or `config.search` requires `admin`).",
    vaultWide: true,
  },
  {
    method: "POST",
    path: "/api/types/:name/rename",
    scope: "write",
    mcp_tool: "manage-types",
    summary: "Rename a type vault-wide across all records (`{new_name}`). A write key may make only lossless changes (as `manage-types`); the rest needs admin.",
    typeChange: true,
  },
  {
    method: "POST",
    path: "/api/types/merge",
    scope: "write",
    mcp_tool: "manage-types",
    summary: "Merge types (`{sources, target}`) or link relationships (`{kind: \"relationship\", sources, target}`; that form needs an admin key with no tag scope or skills pin). A write key may make only lossless changes (as `manage-types`); the rest needs admin.",
    typeChange: true,
  },
  {
    method: "POST",
    path: "/api/types/:name/migrate",
    scope: "write",
    mcp_tool: "manage-types",
    summary: "Migrate a field's values across all records of a type (`{field, transform, apply?}`). A write key may make only lossless changes (as `manage-types`); the rest needs admin.",
    vaultWide: true,
    typeChange: true,
  },
  {
    method: "POST",
    path: "/api/types/:name/promote",
    scope: "write",
    mcp_tool: "manage-types",
    summary: "Promote a plain tag to a schema-bearing type. A write key may make only lossless changes (as `manage-types`); the rest needs admin.",
    vaultWide: true,
    typeChange: true,
  },
  {
    method: "DELETE",
    path: "/api/types/:name",
    scope: "write",
    mcp_tool: "manage-types",
    summary: "Delete a type (`?detach=true` if another type lists it as a parent). A write key may delete only a type no record uses; the rest needs admin.",
    typeChange: true,
  },
];

const VERB_RANK: Record<McpToolVerb, number> = { read: 0, write: 1, admin: 2 };

/** Who is asking, as far as the endpoint list cares. */
export interface BriefCaller {
  level: McpToolVerb;
  /** Held to some tags (`scoped_tags`). */
  tagScoped?: boolean;
  /** A member's key on someone else's vault. */
  member?: boolean;
}

/**
 * The endpoints a key may call: `read` omits write and admin, `write` omits admin, a key held to some tags omits the
 * routes that act on the whole vault, and below admin only the owner's unscoped write key is shown type changes.
 */
export function endpointsFor(c: BriefCaller): ApiEndpointEntry[] {
  const rank = VERB_RANK[c.level];
  return API_ENDPOINTS.filter(
    (ep) =>
      VERB_RANK[ep.scope] <= rank &&
      !(c.tagScoped && ep.vaultWide) &&
      !(ep.typeChange && c.level !== "admin" && (c.member || c.tagScoped)),
  );
}

/** Determine whether the caller explicitly asked for JSON (`?format=json` or `Accept: application/json`). */
export function wantsJsonBrief(req: Request, url: URL): boolean {
  const format = url.searchParams.get("format")?.trim().toLowerCase();
  if (format === "json") return true;
  if (format === "markdown" || format === "md" || format === "text") return false;
  const accept = req.headers.get("accept");
  if (!accept) return false;
  // Parse Accept media ranges with q-values so `Accept: application/json` (or `application/json, */*`)
  // wins, while browser defaults (`text/html,application/xhtml+xml,*/*;q=0.8`) and `curl` (`*/*`) get markdown.
  let jsonQ = -1;
  let mdQ = -1;
  for (const part of accept.split(",")) {
    const [rawType, ...params] = part.trim().split(";");
    const media = (rawType ?? "").trim().toLowerCase();
    let q = 1;
    for (const p of params) {
      const m = /^q=([0-9.]+)$/i.exec(p.trim());
      if (m) {
        const parsed = Number(m[1]);
        if (Number.isFinite(parsed)) q = parsed;
      }
    }
    if (media === "application/json" || media === "application/*+json") {
      jsonQ = Math.max(jsonQ, q);
    } else if (media === "text/markdown" || media === "text/plain") {
      mdQ = Math.max(mdQ, q);
    }
  }
  return jsonQ > 0 && jsonQ >= mdQ;
}

/** Derive the clean public API base URL (e.g. `https://my.parachute.computer/vault/trial/api`) from the request. */
export function deriveApiBaseUrl(req: Request, vaultName: string, originOverride?: string): { origin: string; apiBase: string; mcpUrl: string } {
  const url = new URL(req.url);
  const forwardedHost = req.headers.get("x-forwarded-host");
  const forwardedProto = req.headers.get("x-forwarded-proto");
  const origin = (
    originOverride ??
    (forwardedHost ? `${forwardedProto || "https"}://${forwardedHost}` : url.origin)
  ).replace(/\/+$/, "");
  const cleanPath = url.pathname.replace(/\/+$/, "");
  const apiBase = cleanPath.endsWith("/api")
    ? `${origin}${cleanPath}`
    : `${origin}/vault/${encodeURIComponent(vaultName)}/api`;
  const mcpUrl = apiBase.replace(/\/api$/, "/mcp");
  return { origin, apiBase, mcpUrl };
}

export interface HandleApiBriefOpts {
  /** Override public origin (e.g. from `getBaseUrl(req)`). */
  origin?: string;
  /** Docs context (`origin: null` disables docs links, matching MCP). Defaults to parachute.computer + PARACHUTE_VERSION. */
  docs?: DocsContext | null;
  /** Optional precomputed scope-filtered projection (avoids recomputing when the caller already built it). */
  projection?: VaultProjection;
  /** Vault description override (when not available from `host.vaultInfo()`). */
  description?: string | null;
}

const KEY_RULES = {
  concurrency:
    "Updates (`PATCH /api/records/:id`) require `if_updated_at` (the record's `updatedAt` value) or `force: true`, except append/prepend-only edits. Stale writes return `409 conflict`; missing preconditions return `428 precondition_required`.",
  types_vs_tags:
    "`types` are schema-bearing kinds with declared `fields` (e.g. `types: [\"task\"]`); `tags` are sparse plain labels (e.g. `tags: [\"urgent\"]`). Never put a type name in `tags`.",
  strict_fields:
    "Fields declared `strict: true` enforce type, enum, required, and cardinality rules. Invalid writes are rejected atomically with `422 schema_validation` and `violations`.",
  unknown_parameters:
    "Unknown `GET` query parameters on the records, types, tags and vault routes are ignored with a warning in `X-Parachute-Warnings` (`Did you mean ...?`). Unknown JSON body keys on record, type and vault writes (`POST`/`PATCH /api/records`, `PUT /api/types/:name`, type merge/rename/migrate, `PATCH /api/vault`, restore, attachments) are refused with `400 unknown_parameter`.",
} as const;

export async function handleApiBrief(
  req: Request,
  ctx: RestContext,
  opts?: HandleApiBriefOpts,
): Promise<Response> {
  if (req.method !== "GET" && req.method !== "HEAD") {
    const res = json(
      {
        error: "Method not allowed",
        error_type: "method_not_allowed",
        hint: "use GET to read the HTTP API brief",
      },
      405,
    );
    res.headers.set("Allow", "GET, HEAD");
    return res;
  }

  const { store, host, tagScope, auth } = ctx;
  const url = new URL(req.url);
  const vaultName = host.vaultName;
  const level: McpToolVerb = auth?.admin ? "admin" : auth?.write ? "write" : "read";
  const canWrite = level === "write" || level === "admin";
  const docsCtx: DocsContext = (opts?.docs !== undefined ? opts.docs : currentRestDocs()) ?? { origin: null, version: PARACHUTE_VERSION };

  const { origin, apiBase, mcpUrl } = deriveApiBaseUrl(req, vaultName, opts?.origin);
  const info = host.vaultInfo ? await host.vaultInfo() : { name: vaultName, description: null };
  const description = opts?.description !== undefined ? opts.description : (info.description ?? null);

  let projection = opts?.projection;
  if (!projection) {
    const countScope = scopedCountFilterWithSkillsPin(store, tagScope.allowed, tagScope.skillsPin);
    projection = buildVaultProjection(store.db, {
      includeStats: true,
      ...(countScope ? { countScope, statsScope: countScope } : {}),
      docsOrigin: docsCtx.origin,
    });
    if (tagScope.allowed) {
      projection = filterProjectionByScope(projection, tagScope.allowed);
    }
  }

  const reach = connectionReach(level, tagScope.raw);
  const mcpBrief = projectionToMarkdown({
    vaultName,
    description,
    projection,
    coordinates: { hubOrigin: origin, hubOriginKnown: true },
    attachments: { ticketsEnabled: false, readEnabled: false, addEnabled: canWrite },
    writes: canWrite,
    words: recordWords,
    reach,
    docs: docsCtx.origin ? { origin: docsCtx.origin, version: docsCtx.version } : null,
  });

  const endpoints = endpointsFor({ level, tagScoped: tagScope.allowed !== null, member: auth?.member === true });
  const docsOrigin = docsCtx.origin ? docsCtx.origin.replace(/\/+$/, "") : null;
  const scriptsDocsUrl = docsOrigin ? `${docsOrigin}/docs/build/scripts/` : null;
  const llmsTxtUrl = docsOrigin ? `${docsOrigin}/llms.txt` : null;

  const errorDocs: Record<string, string> = {};
  if (docsOrigin) {
    for (const [errorType, topic] of Object.entries(REFUSAL_DOCS)) {
      errorDocs[errorType] = docsPageUrl({ origin: docsOrigin, version: docsCtx.version }, topic);
    }
  }

  // Verify every referenced MCP tool name in `endpoints` stays aligned with the core manifest.
  const manifestTools = new Set(MCP_TOOL_REFERENCE.map((t) => recordWords(t.name)));
  const unknownWarnings = collectUnknownQueryParamWarnings(url, API_BRIEF_QUERY_PARAMS, {
    aliases: { output: "format", type: "format" },
  });

  const rules = canWrite
    ? KEY_RULES
    : {
        types_vs_tags: KEY_RULES.types_vs_tags,
        unknown_parameters:
          "Unknown `GET` query parameters on the records, types, tags and vault routes are ignored with a warning in `X-Parachute-Warnings` (`Did you mean ...?`).",
      };

  if (wantsJsonBrief(req, url)) {
    const payload = {
      vault: vaultName,
      description,
      version: docsCtx.version,
      base_url: apiBase,
      mcp_url: mcpUrl,
      auth: {
        header: "Authorization: Bearer <key>",
        alt_header: "X-API-Key: <key>",
        level,
        scoped_tags: tagScope.raw,
        reach,
      },
      ...(docsOrigin
        ? {
            docs: {
              origin: docsOrigin,
              scripts: scriptsDocsUrl,
              llms_txt: llmsTxtUrl,
            },
          }
        : {}),
      endpoints: endpoints.map((ep) => ({
        method: ep.method,
        path: ep.path,
        url: `${apiBase}${ep.path.replace(/^\/api/, "")}`,
        scope: ep.scope,
        ...(ep.mcp_tool && manifestTools.has(ep.mcp_tool) ? { mcp_tool: ep.mcp_tool } : {}),
        summary: ep.summary,
        ...(ep.params ? { params: ep.params } : {}),
      })),
      rules,
      errors: errorDocs,
      projection,
      brief: mcpBrief,
    };
    const res = json(payload, 200);
    res.headers.set("Vary", "Accept");
    const withWarn = appendWarningsHeader(res, unknownWarnings);
    return req.method === "HEAD" ? new Response(null, { status: withWarn.status, headers: withWarn.headers }) : withWarn;
  }

  // Markdown rendering (default)
  const md: string[] = [];
  md.push(`# Parachute Vault HTTP API — ${vaultName}`);
  md.push("");
  md.push(`- **Vault:** \`${vaultName}\``);
  md.push(`- **Base URL:** \`${apiBase}\``);
  md.push(`- **MCP URL:** \`${mcpUrl}\``);
  md.push(`- **Auth:** \`Authorization: Bearer <key>\` (or \`X-API-Key: <key>\`)`);
  md.push(`- **Access:** ${reach}`);
  if (scriptsDocsUrl) {
    md.push(`- **REST & Scripts Guide:** ${scriptsDocsUrl}`);
    md.push(`- **Docs Index (llms.txt):** ${llmsTxtUrl}`);
  }
  md.push(`- **Machine-readable JSON:** send \`Accept: application/json\` or \`?format=json\``);
  md.push("");

  md.push("## Endpoints");
  md.push("");
  if (level === "read") {
    md.push("_This key is read-only; write and admin endpoints are omitted._");
    md.push("");
  }
  for (const ep of endpoints) {
    md.push(`- \`${ep.method} ${ep.path}\` — ${ep.summary}`);
  }
  md.push("");

  md.push("## Key Rules");
  md.push("");
  if (canWrite) md.push(`- **Concurrency (\`if_updated_at\`):** ${KEY_RULES.concurrency}`);
  md.push(`- **\`types\` vs \`tags\`:** ${KEY_RULES.types_vs_tags}`);
  if (canWrite) md.push(`- **Strict fields:** ${KEY_RULES.strict_fields}`);
  md.push(`- **Unknown parameters:** ${rules.unknown_parameters}`);
  md.push("");

  if (docsOrigin) {
    md.push("## Error Types & Fix Docs");
    md.push("");
    md.push("A REST error carries `error_type`, a `hint` when there is a fix to name, and on the record, type and vault routes `docs`, the page with its fix:");
    md.push("");
    for (const key of [
      "conflict",
      "precondition_required",
      "schema_validation",
      "unknown_parameter",
      "insufficient_scope",
      "not_found",
      "tag_not_found",
      "path_conflict",
    ]) {
      if (errorDocs[key]) md.push(`- \`${key}\` → ${errorDocs[key]}`);
    }
    md.push("");
  }

  md.push("## Vault Brief");
  md.push("");
  md.push(mcpBrief);
  md.push("");

  const headers = new Headers({
    "Content-Type": "text/markdown; charset=utf-8",
    Vary: "Accept",
  });
  const body = req.method === "HEAD" ? null : md.join("\n");
  return appendWarningsHeader(new Response(body, { status: 200, headers }), unknownWarnings);
}
