/**
 * Portable unknown-parameter guard for the REST API (T-797):
 *
 *   - GET query parameters: backwards-compatible warn-only via `X-Parachute-Warnings`
 *     (with `"Did you mean ...?"` suggestion via MCP's `closestParam`).
 *   - Write JSON bodies (`POST`/`PATCH`/`PUT`): refuse unknown top-level keys (and
 *     batch item keys) with HTTP 400 `unknown_parameter` + `field` + `hint` + `docs`.
 *
 * Pure Web APIs + engine imports only — workerd-safe (`boundary.test.ts`).
 */

import { closestParam, editDistance } from "../mcp-short.js";
import type { QueryWarning } from "../query-warnings.js";
import { json } from "./json.js";

/** Max unknown-query-parameter warnings emitted per request so hostile URLs can't bloat headers. */
export const MAX_UNKNOWN_QUERY_WARNINGS = 8;

/** Auth query param accepted on box across all GET routes; never flagged as unknown. */
const GLOBAL_QUERY_PARAMS: ReadonlySet<string> = new Set(["key"]);

/** Requests whose query parameters were already checked by `/api/records` or `/api/types` before twin dispatch. */
export const CHECKED_QUERY_REQUESTS = new WeakSet<Request>();

/** Requests whose JSON body was already checked by `/api/records` before twin dispatch. */
export const CHECKED_BODY_REQUESTS = new WeakSet<Request>();

/** Bracket-style metadata/date filter pattern (`meta[field]`, `meta[field][op]`, `meta[field][in][]`). */
export const META_BRACKET_PARAM_RE = /^meta\[[^\]]+\](?:\[[^\]]+\](?:\[\])?)?$/;

/** Bracket-style 0.9 field/date filter pattern (`fields[field]`, `fields[field][op]`, `fields[field][in][]`). */
export const FIELDS_BRACKET_PARAM_RE = /^fields\[[^\]]+\](?:\[[^\]]+\](?:\[\])?)?$/;

/** Flat date params removed in 0.6.4 — already reported via `collectRemovedParamWarnings` (`removed_param`). */
export const REMOVED_DATE_QUERY_PARAMS: ReadonlySet<string> = new Set([
  "date_field",
  "date_from",
  "date_to",
]);

export const NOTES_COLLECTION_QUERY_PARAMS: ReadonlySet<string> = new Set([
  "id",
  "tag",
  "type",
  "exclude_type",
  "include_hidden",
  "tag_match",
  "expand",
  "exclude_tag",
  "has_tags",
  "has_links",
  "has_broken_links",
  "has_ambiguous_links",
  "href",
  "path",
  "path_prefix",
  "exclude_path_prefix",
  "extension",
  "metadata",
  "created_by",
  "last_updated_by",
  "created_via",
  "last_updated_via",
  "sort",
  "order_by",
  "limit",
  "offset",
  "cursor",
  "search",
  "search_mode",
  "near_text",
  "semantic",
  "include_content",
  "include_metadata",
  "content_offset",
  "content_length",
  "include_links",
  "include_broken_links",
  "include_ambiguous_links",
  "include_attachments",
  "include_link_count",
  "link_count_direction",
  "expand_links",
  "expand_mode",
  "expand_depth",
  "format",
  "include",
  "near[note_id]",
  "near[depth]",
  "near[relationship]",
  "near[direction]",
  "near[then][relationship]",
  "near[then][direction]",
  "near[then][depth]",
  "aggregate[op]",
  "aggregate[group_by]",
  "aggregate[field]",
]);

export const RECORDS_COLLECTION_QUERY_PARAMS: ReadonlySet<string> = new Set([
  ...NOTES_COLLECTION_QUERY_PARAMS,
  "include_body",
  "include_fields",
  "body_offset",
  "body_length",
  "fields",
  "types",
  "pathPrefix",
]);

export const NOTE_SINGLE_QUERY_PARAMS: ReadonlySet<string> = new Set([
  "include_content",
  "include_metadata",
  "content_offset",
  "content_length",
  "lines",
  "find",
  "context",
  "expand_links",
  "expand_mode",
  "expand_depth",
  "include_links",
  "include_broken_links",
  "include_ambiguous_links",
  "include_attachments",
  "include_link_count",
  "link_count_direction",
  "include",
]);

export const RECORD_SINGLE_QUERY_PARAMS: ReadonlySet<string> = new Set([
  ...NOTE_SINGLE_QUERY_PARAMS,
  "include_body",
  "include_fields",
  "body_offset",
  "body_length",
]);

export const VERSIONS_QUERY_PARAMS: ReadonlySet<string> = new Set(["limit", "offset"]);

export const ATTACHMENTS_QUERY_PARAMS: ReadonlySet<string> = new Set(["include"]);

export const TAGS_LIST_QUERY_PARAMS: ReadonlySet<string> = new Set([
  "tag",
  "include_schema",
  "include_hidden",
  "builtin",
  "hidden",
]);

export const TYPES_LIST_QUERY_PARAMS: ReadonlySet<string> = new Set([
  "name",
  "tag",
  "include_schema",
  "include_hidden",
  "builtin",
  "hidden",
]);

export const TAG_SINGLE_QUERY_PARAMS: ReadonlySet<string> = new Set([]);

export const VAULT_GET_QUERY_PARAMS: ReadonlySet<string> = new Set(["include_stats"]);

export const FIND_PATH_QUERY_PARAMS: ReadonlySet<string> = new Set(["source", "target", "max_depth"]);

export const API_BRIEF_QUERY_PARAMS: ReadonlySet<string> = new Set(["format"]);

export const QUERY_ALIASES_NOTES: Readonly<Record<string, string>> = {
  query: "search",
  q: "search",
  text: "search",
  tags: "tag",
  types: "type",
  typ: "type",
  exclude_tags: "exclude_tag",
  excludeTags: "exclude_tag",
  filter: "metadata",
  where: "metadata",
  page_size: "limit",
  order: "sort",
};

export const QUERY_ALIASES_RECORDS: Readonly<Record<string, string>> = {
  ...QUERY_ALIASES_NOTES,
  include_text: "include_body",
};

export const QUERY_ALIASES_TYPES: Readonly<Record<string, string>> = {
  type: "name",
  schema: "include_schema",
};

export const QUERY_ALIASES_TAGS: Readonly<Record<string, string>> = {
  name: "tag",
  schema: "include_schema",
};

export const QUERY_ALIASES_VAULT: Readonly<Record<string, string>> = {
  stats: "include_stats",
};

export const QUERY_ALIASES_FIND_PATH: Readonly<Record<string, string>> = {
  from: "source",
  to: "target",
  depth: "max_depth",
};

// ---------------------------------------------------------------------------
// Write JSON body accepted key sets
// ---------------------------------------------------------------------------

export const CREATE_NOTE_ITEM_BODY_KEYS: ReadonlySet<string> = new Set([
  "id",
  "content",
  "path",
  "extension",
  "tags",
  "types",
  "metadata",
  "links",
  "created_at",
  "createdAt",
  "if_exists",
  "if_skills_rev",
]);

export const CREATE_NOTE_TOP_BODY_KEYS: ReadonlySet<string> = new Set([
  ...CREATE_NOTE_ITEM_BODY_KEYS,
  "notes",
  "summary",
]);

export const CREATE_RECORD_ITEM_BODY_KEYS: ReadonlySet<string> = new Set([
  "body",
  "path",
  "extension",
  "types",
  "tags",
  "fields",
  "links",
  "id",
  "createdAt",
  "created_at",
  "if_exists",
  "if_skills_rev",
  ...CREATE_NOTE_ITEM_BODY_KEYS,
]);

export const CREATE_RECORD_TOP_BODY_KEYS: ReadonlySet<string> = new Set([
  ...CREATE_RECORD_ITEM_BODY_KEYS,
  "records",
  "summary",
  "notes",
]);

export const PATCH_NOTE_BODY_KEYS: ReadonlySet<string> = new Set([
  "content",
  "append",
  "prepend",
  "content_edit",
  "path",
  "extension",
  "metadata",
  "replace_fields",
  "tags",
  "types",
  "links",
  "created_at",
  "createdAt",
  "if_updated_at",
  "if_body_rev",
  "if_skills_rev",
  "force",
  "if_missing",
  "state_transition",
  "include_content",
]);

export const PATCH_RECORD_BODY_KEYS: ReadonlySet<string> = new Set([
  "body",
  "append",
  "prepend",
  "body_edit",
  "path",
  "extension",
  "fields",
  "replace_fields",
  "types",
  "tags",
  "links",
  "createdAt",
  "created_at",
  "if_updated_at",
  "if_body_rev",
  "if_skills_rev",
  "force",
  "if_missing",
  "state_transition",
  "include_body",
  ...PATCH_NOTE_BODY_KEYS,
]);

export const ATTACH_NOTE_BODY_KEYS: ReadonlySet<string> = new Set([
  "path",
  "mimeType",
  "transcribe",
  "transcription",
  "segment_index",
  "original_name",
  "name",
  "size",
  "width",
  "height",
  "duration_ms",
  "if_skills_rev",
  // Sent by shipped Parachute Apps (their outbox, applet vault deps and the applet kit's web side) with what they know
  // of the file (`{ name, width, height, seconds }`); core keeps none of it, as before #303, but must not refuse it, or
  // every attach those Apps queued is parked as refused for good (T-592 S5-1). The records twin's `fields` arrives
  // here renamed to `metadata`.
  "metadata",
]);

export const RETRY_TRANSCRIPTION_BODY_KEYS: ReadonlySet<string> = new Set([
  "attachment_id",
  "diarize",
  "transcription",
]);

/** `POST /api/records/delete`. */
export const DELETE_NOTES_BODY_KEYS: ReadonlySet<string> = new Set(["ids", "erase_history", "if_skills_rev"]);

export const RESTORE_NOTE_BODY_KEYS: ReadonlySet<string> = new Set([
  "version_ix",
  "origin",
  "import_ix",
  "if_updated_at",
  "if_skills_rev",
  // Accepted and never a bypass: a restore over an existing record needs `if_updated_at`, `force` or not
  // (src/vault-history-routes.test.ts P5 pins the 428).
  "force",
]);

export const PUT_TYPE_BODY_KEYS: ReadonlySet<string> = new Set([
  "description",
  "fields",
  "relationships",
  "parent_names",
  "hidden",
  "max_versions",
  "replace_fields",
  "kind",
  // Kept for callers that send `force` in the body as MCP's manage-types takes it (the door contracts do,
  // suites/door/skills.test.ts). The REST fence reads `?force=true`; a body `force` changes nothing.
  "force",
]);

export const MERGE_TAGS_BODY_KEYS: ReadonlySet<string> = new Set([
  "sources",
  "target",
  "kind",
  "reverse",
]);

export const RENAME_TAG_BODY_KEYS: ReadonlySet<string> = new Set(["new_name"]);

export const MIGRATE_TAG_BODY_KEYS: ReadonlySet<string> = new Set([
  "field",
  "transform",
  "apply",
  "continue_on_error",
]);

export const CONFORMANCE_TAG_BODY_KEYS: ReadonlySet<string> = new Set(["fields"]);

export const PATCH_VAULT_BODY_KEYS: ReadonlySet<string> = new Set(["description", "config"]);

export const BODY_ALIASES_CREATE_RECORD: Readonly<Record<string, string>> = {
  text: "body",
  tag: "tags",
  type: "types",
  title: "path",
};

export const BODY_ALIASES_CREATE_NOTE: Readonly<Record<string, string>> = {
  body: "content",
  text: "content",
  tag: "tags",
  type: "types",
  title: "path",
  fields: "metadata",
};

export const BODY_ALIASES_PATCH_RECORD: Readonly<Record<string, string>> = {
  text: "body",
  tag: "tags",
  type: "types",
  add_tags: "tags",
  edit: "body_edit",
  body_rev: "if_body_rev",
  updated_at: "if_updated_at",
  updatedAt: "if_updated_at",
};

export const BODY_ALIASES_PATCH_NOTE: Readonly<Record<string, string>> = {
  body: "content",
  text: "content",
  tag: "tags",
  type: "types",
  fields: "metadata",
  add_tags: "tags",
  edit: "content_edit",
  body_rev: "if_body_rev",
  updated_at: "if_updated_at",
  updatedAt: "if_updated_at",
};

export const BODY_ALIASES_ATTACH: Readonly<Record<string, string>> = {
  mime_type: "mimeType",
  filename: "original_name",
};

export const BODY_ALIASES_PUT_TYPE: Readonly<Record<string, string>> = {
  parents: "parent_names",
  parent: "parent_names",
  schema: "fields",
};

export const BODY_ALIASES_MERGE_TAGS: Readonly<Record<string, string>> = {
  source: "sources",
  from: "sources",
  to: "target",
};

export const BODY_ALIASES_RENAME_TAG: Readonly<Record<string, string>> = {
  name: "new_name",
  to: "new_name",
  newName: "new_name",
};

/**
 * MCP's suggestion, kept only when the name is nearer than the key is long, so a one- or two-letter key isn't sent
 * to an unrelated short name (`x` is not `id`). An alias always stands.
 */
function suggest(key: string, accepted: ReadonlySet<string>, aliases?: Readonly<Record<string, string>>): string | undefined {
  const near = closestParam(key, accepted, aliases);
  if (!near || aliases?.[key] === near) return near;
  return editDistance(key, near) < key.length ? near : undefined;
}

// ---------------------------------------------------------------------------
// Checkers
// ---------------------------------------------------------------------------

/** Bracket filters people write for `meta[field][op]` (T-797 M4: a 0.9 record has `fields`, so `fields[status]=`). */
const META_BRACKET_ALIAS_RE = /^(?:fields?|metadata|filters?|where)\[([^\]]+)\](.*)$/;

/**
 * On a route that filters by fields (it takes `metadata`), `filter[status]=active` or `where[n][gte]=3` (and
 * `fields[status]=active` on `/api/notes`) is the bracket filter `fields[status][eq]` (on `/api/records`) or
 * `meta[status][eq]` (on `/api/notes`): the suggestion keeps the field and the operator (`eq` when none).
 */
function metaBracketSuggestion(param: string, accepted: ReadonlySet<string>): string | undefined {
  if (!accepted.has("metadata")) return undefined;
  const m = META_BRACKET_ALIAS_RE.exec(param);
  if (!m) return undefined;
  const prefix = accepted.has("fields") ? "fields" : "meta";
  return `${prefix}[${m[1]}]${m[2] && /^\[[^\]]+\]/.test(m[2]) ? m[2] : "[eq]"}`;
}

/**
 * Collect warnings for any query parameter names not in `accepted` (or `patterns`).
 * Always allows `key` (box auth query param) and `_`-prefixed params.
 * Skips any param in `ignore` (e.g. `date_from` which has its own `removed_param` warning).
 */
export function collectUnknownQueryParamWarnings(
  url: URL,
  accepted: ReadonlySet<string>,
  opts?: {
    patterns?: readonly RegExp[];
    aliases?: Readonly<Record<string, string>>;
    ignore?: ReadonlySet<string>;
  },
): QueryWarning[] {
  const warnings: QueryWarning[] = [];
  const seen = new Set<string>();
  let suppressed = 0;

  for (const param of url.searchParams.keys()) {
    if (seen.has(param)) continue;
    seen.add(param);
    if (
      GLOBAL_QUERY_PARAMS.has(param) ||
      param.startsWith("_") ||
      accepted.has(param) ||
      opts?.ignore?.has(param) ||
      opts?.patterns?.some((re) => re.test(param))
    ) {
      continue;
    }
    if (warnings.length >= MAX_UNKNOWN_QUERY_WARNINGS) {
      suppressed++;
      continue;
    }
    const suggestion = metaBracketSuggestion(param, accepted) ?? suggest(param, accepted, opts?.aliases);
    warnings.push({
      code: "unknown_parameter",
      param,
      message: `Unknown query parameter \`${param}\` was ignored.${suggestion ? ` Did you mean \`${suggestion}\`?` : ""}`,
      ...(suggestion ? { did_you_mean: suggestion } : {}),
    });
  }

  if (suppressed > 0) {
    warnings.push({
      code: "warnings_truncated",
      message: `${suppressed} additional unknown_parameter warning(s) suppressed — at most ${MAX_UNKNOWN_QUERY_WARNINGS} are reported per request.`,
      suppressed,
      limit: MAX_UNKNOWN_QUERY_WARNINGS,
    });
  }
  return warnings;
}

/**
 * Refuse unknown top-level JSON body keys on a write endpoint with HTTP 400 `unknown_parameter`
 * (including `field`, `"Did you mean ...?"`, `hint`, and canonical `docs` via `json(..., 400)`).
 * Returns `null` when every key is accepted (or `_`-prefixed).
 */
export function unknownBodyKeysRefusal(
  body: Record<string, unknown>,
  accepted: ReadonlySet<string>,
  opts: {
    route: string;
    aliases?: Readonly<Record<string, string>>;
    fieldPrefix?: string;
    /** Optional subset of `accepted` to prefer when listing accepted keys in error messages. */
    displayAccepted?: readonly string[];
  },
): Response | null {
  const prefix = opts.fieldPrefix ?? "";
  for (const key of Object.keys(body)) {
    if (accepted.has(key) || key.startsWith("_")) continue;
    const near = suggest(key, accepted, opts.aliases);
    const acceptedList = (opts.displayAccepted ?? [...accepted]).join(", ");
    const fix = near ? ` Did you mean \`${near}\`?` : "";
    return json(
      {
        error: "unknown_parameter",
        error_type: "unknown_parameter",
        field: `${prefix}${key}`,
        message: `${opts.route} has no parameter \`${prefix}${key}\`.${fix} Accepted parameters: ${acceptedList}.`,
        hint: near ? `use ${near}` : `accepted: ${acceptedList}`,
      },
      400,
    );
  }
  return null;
}
