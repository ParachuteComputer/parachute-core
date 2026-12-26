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
  briefDescription,
  briefName,
  buildVaultProjection,
  connectionReach,
  OWNER_WORDS_LINE,
  type VaultProjection,
} from "../vault-projection.js";
import { SKILL_TYPE } from "../skills.js";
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
import { scopeFolders, scopedCountFilterWithSkillsPin } from "./scope.js";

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
    method: "POST",
    path: "/api/types/:name/conformance",
    scope: "read",
    summary: "Read-only check of how many existing records of a type violate a proposed `fields` spec (`{\"fields\": {...}}`).",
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
    summary: "Query, filter, search, aggregate, or paginate records (`?type=`, `?tag=`, `?search=`, `?fields[field]=`, `?fields[field][op]=`, `?limit=`, `?cursor=`).",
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
      "fields[field][op]",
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
      "near[depth]",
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
    vaultWide: true,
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
    path: "/api/storage/:dir/:file",
    scope: "read",
    summary: "Download an attachment's bytes, at the `path` its attachment entry names (`GET /api/storage/2026-12-16/1797…-a.png`).",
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
    summary: "Create one record (`{path?, body?, types?, tags?, fields?, links?, if_exists?}`) or a batch (`{records: [...]}`); `if_exists`: error, ignore, update or replace.",
  },
  {
    method: "PATCH",
    path: "/api/records/:id",
    scope: "write",
    mcp_tool: "update-record",
    summary: "Update a record (`body`, `append`/`prepend`, `body_edit`, `fields`, `types`/`tags` as `{add, remove}`, `links`; requires `if_updated_at` or `force: true`).",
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
    path: "/api/records/delete",
    scope: "write",
    mcp_tool: "delete-record",
    summary: "Delete up to 500 records (`{ids: [...]}`): all or, if one isn't found, none. `erase_history: true` also erases their versions for good (admin).",
  },
  {
    method: "POST",
    path: "/api/records/:id/restore",
    scope: "write",
    summary: "Restore an earlier version (`{version_ix, if_updated_at}`; `if_updated_at` is the record's current `updatedAt`, needed while the record exists).",
    vaultWide: true,
  },
  {
    method: "GET",
    path: "/api/history/deleted",
    scope: "write",
    summary: "Deleted records that still have history, newest deletion first (`?limit=`, `?offset=`); bring one back with `POST /api/records/:id/restore`.",
    vaultWide: true,
  },
  {
    method: "PUT",
    path: "/api/types/:name",
    scope: "write",
    mcp_tool: "manage-types",
    summary: "Define a new type or add fields (`{description?, fields?, parent_names?, relationships?, max_versions?}`; `max_versions`, admin only, caps each record's past versions; a field is `{type, enum?, required?, strict?, indexed?, default?, cardinality?, target_types?}`, see Write shapes). `?if_exists=error` only makes one: 409 when the name is taken. `?if_field_exists=error` only adds fields: 409 when the type has one of them.",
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
    summary: "Migrate a field's values across all records of a type (`{field, transform: {kind: \"to_string\"|\"to_int\"|\"to_number\"|\"to_boolean\"|\"rename\"|\"remap\"|\"set_default\", ...}, apply?}`, see Write shapes). A write key may make only lossless changes (as `manage-types`); the rest needs admin.",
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
    "`types` are schema-bearing kinds with declared `fields` (e.g. `types: [\"task\"]`); `tags` are sparse plain labels (e.g. `tags: [\"urgent\"]`). Pass types in `types` directly — user types sent in `tags` are auto-filed into `types` with a `type_in_tags` warning, while built-in `parachute/*` and reserved names in `tags` are refused.",
  strict_fields:
    "Fields declared `strict: true` enforce type, enum, required, and cardinality rules. Invalid writes are rejected atomically with `422 schema_validation` and `violations`.",
  unknown_parameters:
    "Unknown `GET` query parameters on the records, types, tags and vault routes are ignored with a warning in `X-Parachute-Warnings` (`Did you mean ...?`). Unknown JSON body keys on record, type and vault writes (`POST`/`PATCH /api/records`, `PUT /api/types/:name`, type merge/rename/migrate, `PATCH /api/vault`, restore, attachments) are refused with `400 unknown_parameter`.",
} as const;

/**
 * How to write and query over REST (T-797 H2): the shapes a cold HTTP caller otherwise learns from refusals. The same
 * words go in the markdown and, keyed, in the JSON brief (`shapes`).
 */
export const REST_SHAPES = {
  type_fields:
    "`PUT /api/types/:name` `{\"fields\": {\"<field>\": {...}}}`. A field takes `type` (string, number, integer, boolean, date, reference, array, object, json), `enum` (a list of strings), `required`, `strict` (refuse a write that breaks the field's rules, instead of warning), `indexed` (a fast filter), `default`, `cardinality` (`one` or `many`; `many: true` says the same), `target_types` (a reference's types; `target_tags` is its old name), `unique`, `description`, and on an object field `fields` (nested), `open` and `key`. Any other key is refused with `400 unknown_parameter` (`values` → `enum`, `target` → `target_types`, `multiple` → `cardinality`). Fields you leave out stay as they are.",
  create:
    "`POST /api/records` `{\"path\": \"Clients/Alex\", \"body\": \"...\", \"types\": [\"client\"], \"tags\": [\"urgent\"], \"fields\": {...}, \"links\": [{\"target\": \"<id or path>\", \"relationship\": \"assigned\"}]}`. When the path is taken, `if_exists` decides: `error` (the default, 409), `ignore` (keep the record), `update` (merge into it) or `replace` (overwrite it); a record that existed answers with `existed: true`.",
  update:
    "`PATCH /api/records/:id` `{\"if_updated_at\": \"<its updatedAt>\", ...}`. `fields` merges into the record's fields; `types` and `tags` take `{\"add\": [...], \"remove\": [...]}`; `body` replaces the body, `append`/`prepend` add to it, and `body_edit` `[{\"old_text\": \"...\", \"new_text\": \"...\"}]` changes passages in place.",
  migrate:
    "`POST /api/types/:name/migrate` `{\"field\": \"<field>\", \"transform\": {\"kind\": \"...\"}, \"apply\": true}` (dry-run when `apply` is omitted or false). Valid `transform.kind` values: `to_string`, `to_int`, `to_number`, `to_boolean`, `rename` (`{\"kind\": \"rename\", \"to\": \"<new_field>\"}`), `remap` (`{\"kind\": \"remap\", \"map\": {\"<old>\": \"<new>\"}, \"default\"?: ...}`), `set_default` (`{\"kind\": \"set_default\", \"value\": ..., \"onlyInvalid\"?: true}`).",
  sort:
    "`sort=asc` (oldest first, the default) or `sort=desc` (newest first); `order_by=<field>` orders by an indexed field.",
  paging:
    "A list without `cursor` is a bare array of at most `limit` records. Pass `?cursor=` (empty) on the first page to get `{records, next_cursor}`, then `?cursor=<next_cursor>` for each next page. Stop when a page comes back empty (a `limit` above 1000 is cut to 1000 with a `limit_clamped` warning, so don't stop on a short page). `next_cursor` is never null: it is a watermark you can keep and pass later to read what changed since.",
  slashes:
    "A type name or record path with a `/` goes in one path segment with the `/` sent as `%2F`: `GET /api/types/parachute%2Ftheme`, `GET /api/records/Clients%2FAlex-Rivera`. Or put it in the query: `GET /api/types?name=parachute/theme`, `GET /api/records?path=Clients/Alex-Rivera`.",
  warnings_header:
    "A call that ran but has something to say sends `X-Parachute-Warnings`: a JSON list of `{code, message, ...}`, percent-encoded (read it with `JSON.parse(decodeURIComponent(value))`).",
} as const;

/** Query recipes for the REST door: the REST form of the projection's `query_hints` (which name the MCP tool). */
export const REST_QUERY_HINTS: readonly string[] = [
  "GET /api/records?type=X — every record of type X (subtypes included)",
  "GET /api/records?type=X&fields[field][gte]=3 — operators eq, ne, gt, gte, lt, lte, exists, and in / not_in as fields[field][in][]=a&fields[field][in][]=b (`meta[...]` also works); an indexed field is faster",
  "GET /api/records?fields[field][exists]=false — records missing a field",
  "GET /api/records?search=... — full-text search",
  "GET /api/records?near[note_id]=<id>&near[depth]=2 — records within N link hops of one",
  "GET /api/records/<id, or path with / as %2F> — one record",
];

/** Most types, and fields per type, the REST brief lists before pointing at `GET /api/types?include_schema=true`. */
const BRIEF_TYPES = 25;
const BRIEF_FIELDS = 12;

/**
 * The vault section of the REST brief, from the same projection MCP's brief uses but in REST's words: counts, each
 * type with its fields, indexed fields, and skills. Names and the description are data any writer can set, so they are
 * cleaned as in MCP's brief (briefName, briefDescription), and the owner-words line comes first.
 */
export function restVaultBrief(projection: VaultProjection, description: string | null): string {
  const lines: string[] = [OWNER_WORDS_LINE];
  const described = typeof description === "string" ? briefDescription(description).replace("`vault-info`", "`GET /api/vault`") : "";
  if (described) lines.push("", described);
  lines.push("");
  const stats = projection.stats;
  if (stats) lines.push(`- ${stats.totalNotes} record${stats.totalNotes === 1 ? "" : "s"}, ${stats.tagCount} tag${stats.tagCount === 1 ? "" : "s"} in use`);
  if (projection.tags.length === 0) {
    lines.push("- No types with fields yet: every record is freeform.");
  } else {
    lines.push(`- Types with fields (\`GET /api/types/:name\` reads one whole):`);
    for (const t of projection.tags.slice(0, BRIEF_TYPES)) {
      const name = briefName(t.name, 64);
      if (!name) continue;
      const fields = Object.entries(t.effective_fields ?? {});
      const shown = fields.slice(0, BRIEF_FIELDS).map(([f, spec]) => {
        const sp = spec as { type?: string; enum?: unknown[]; strict?: boolean; required?: boolean; cardinality?: string };
        const marks = [
          sp.type ? briefName(String(sp.type)) : "",
          Array.isArray(sp.enum) && sp.enum.length > 0 ? `one of ${sp.enum.slice(0, 8).map((v) => briefName(String(v))).join("/")}${sp.enum.length > 8 ? "/…" : ""}` : "",
          sp.cardinality === "many" ? "many" : "",
          sp.required ? "required" : "",
          sp.strict ? "strict" : "",
        ].filter(Boolean);
        return `${briefName(f, 64)}${marks.length ? ` (${marks.join(", ")})` : ""}`;
      });
      const more = fields.length - shown.length;
      lines.push(`  - ${name}: ${shown.join("; ") || "no fields"}${more > 0 ? `; and ${more} more` : ""}`);
    }
    if (projection.tags.length > BRIEF_TYPES) {
      lines.push(`  - and ${projection.tags.length - BRIEF_TYPES} more (\`GET /api/types?include_schema=true\` lists them all)`);
    }
  }
  if (projection.indexed_fields.length > 0) {
    lines.push(`- Indexed fields (fastest filters): ${projection.indexed_fields.slice(0, 20).map((f) => briefName(f.name, 64)).join(", ")}${projection.indexed_fields.length > 20 ? ", …" : ""}`);
  }
  if ((projection.map?.tags ?? []).some((t) => t.name === SKILL_TYPE && t.count > 0)) {
    lines.push(`- Skills: before a task, list them with \`GET /api/records?type=${encodeURIComponent(SKILL_TYPE)}\`; when one's description matches the task, read it in full and follow it.`);
  }
  return lines.join("\n");
}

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

  const folders = scopeFolders(tagScope.allowed);
  const reach = connectionReach(level, tagScope.raw, folders);
  // T-797 H2: the vault in REST's words. MCP's connect-time brief (projectionToMarkdown) names tools an HTTP caller
  // can't call (`query-records`, `docs {search}`, `add-attachment`), so it isn't sent here.
  const vaultBrief = restVaultBrief(projection, description);
  const restProjection: VaultProjection = { ...projection, query_hints: [...REST_QUERY_HINTS] };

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
        ...(folders ? { scoped_paths: folders } : {}),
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
      shapes: canWrite
        ? REST_SHAPES
        : { sort: REST_SHAPES.sort, paging: REST_SHAPES.paging, slashes: REST_SHAPES.slashes, warnings_header: REST_SHAPES.warnings_header },
      errors: errorDocs,
      projection: restProjection,
      brief: vaultBrief,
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

  if (canWrite) {
    md.push("## Write shapes");
    md.push("");
    md.push(`- **Type fields:** ${REST_SHAPES.type_fields}`);
    md.push(`- **Create:** ${REST_SHAPES.create}`);
    md.push(`- **Update:** ${REST_SHAPES.update}`);
    md.push(`- **Migrate field:** ${REST_SHAPES.migrate}`);
    md.push("");
  }
  md.push("## Query shapes");
  md.push("");
  for (const h of REST_QUERY_HINTS) md.push(`- \`${h.replace(" — ", "\` — ")}`);
  md.push(`- **Sort:** ${REST_SHAPES.sort}`);
  md.push(`- **Paging:** ${REST_SHAPES.paging}`);
  md.push(`- **Names with a \`/\`:** ${REST_SHAPES.slashes}`);
  md.push(`- **Warnings:** ${REST_SHAPES.warnings_header}`);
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

  md.push("## This vault");
  md.push("");
  md.push(vaultBrief);
  md.push("");

  const headers = new Headers({
    "Content-Type": "text/markdown; charset=utf-8",
    Vary: "Accept",
  });
  const body = req.method === "HEAD" ? null : md.join("\n");
  return appendWarningsHeader(new Response(body, { status: 200, headers }), unknownWarnings);
}
