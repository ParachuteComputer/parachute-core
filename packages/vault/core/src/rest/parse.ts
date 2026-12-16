/**
 * Portable query-parameter parsing helpers for the REST layer
 * (moved from `packages/vault/src/routes.ts` in T-700 Pass 2 K-1a).
 *
 * Pure Web APIs + engine imports only — zero Node/Bun built-ins so both box
 * (Bun) and Parachute Cloud (`workerd`) run identical query parsing.
 */

import type { AggregateSpec, QueryOpts } from "../types.js";
import type { QueryWarning } from "../query-warnings.js";
import { clampListLimit } from "../query-warnings.js";
import { TAG_EXPAND_MODES, type TagExpandMode } from "../tag-hierarchy.js";
import { SEARCH_MODES, isValidSearchMode, type SearchMode } from "../search-query.js";
import { parseContentRange, contentRangeRequiresContent, type ContentRange } from "../content-range.js";
import { DEFAULT_EXPAND_DEPTH, MAX_EXPAND_DEPTH, type ExpandContext, type ExpandMode } from "../expand.js";
import { isLegacyParachuteName, typeOfLegacy } from "../builtin-types.js";
import * as linkOps from "../links.js";
import { parseIncludeLinks } from "../link-reads.js";
import { sqlHasBrokenLinks, sqlHasAmbiguousLinks } from "../wikilinks.js";
import { json } from "./json.js";
import { buildNoteVisibility, scopeQueryTags } from "./scope.js";
import { NO_TAG_SCOPE, type TagScopeCtx } from "./host.js";

/** `?include_links=` as given: `true`, or an object as JSON (D12). A bad one is a 400 naming the forms. */
export function includeLinksQuery(url: URL): ReturnType<typeof parseIncludeLinks> {
  return parseIncludeLinks(parseQuery(url, "include_links"));
}

export function includeLinksRefusal(form: ReturnType<typeof parseIncludeLinks>): Response | null {
  if (form.form !== "error") return null;
  return json({ error: form.message, error_type: "invalid_query", field: "include_links", hint: 'include_links=true, or include_links={"direction":"in","limit":20}' }, 400);
}

/**
 * REST-only `removed_param` warning (vault#550) — the flat `date_field` /
 * `date_from` / `date_to` query-string params were removed at 0.6.4
 * (vault#288) and have been silently ignored ever since (routes.ts:633-ish
 * comment). A request that passes any of them now gets a warning naming
 * the ignored param and the bracket-style replacement, instead of quietly
 * coming back unfiltered. One warning per param present (a caller passing
 * all three gets three entries — precise, not lossy-summarized).
 */
export function collectRemovedParamWarnings(url: URL): QueryWarning[] {
  const REMOVED_DATE_PARAMS = ["date_field", "date_from", "date_to"] as const;
  const warnings: QueryWarning[] = [];
  for (const param of REMOVED_DATE_PARAMS) {
    if (url.searchParams.has(param)) {
      warnings.push({
        code: "removed_param",
        message: `\`${param}\` was removed in 0.6.4 (vault#288) and is silently ignored — use bracket-style date filters instead: \`meta[created_at][gte]=…\` / \`meta[created_at][lt]=…\` (or \`meta[updated_at][...]\`).`,
        param,
      });
    }
  }
  return warnings;
}

export function parseBool(val: string | null, defaultVal: boolean): boolean {
  if (val === null) return defaultVal;
  return val === "true" || val === "1";
}

export function parseBoolOrUndef(val: string | null): boolean | undefined {
  if (val === null) return undefined;
  if (val === "true" || val === "1") return true;
  if (val === "false" || val === "0") return false;
  return undefined;
}

export function parseQuery(url: URL, key: string): string | null {
  return url.searchParams.get(key);
}

/**
 * Parse `link_count_direction` (vault feedback #4). Defaults to "both";
 * anything other than the three known values falls back to "both" so a
 * typo silently degrades to the documented default rather than erroring.
 *
 * Tag-scope note (symmetric with the MCP param description): `linkCount`
 * is a raw degree that MAY include edges to notes a tag-scoped token can't
 * see — the tag-scope filter runs post-query, over the result notes, not
 * their neighbors. Only the number leaks, not the neighbor.
 */
export function parseLinkCountDirection(url: URL): "both" | "outbound" | "inbound" {
  const v = url.searchParams.get("link_count_direction");
  if (v === "outbound" || v === "inbound") return v;
  return "both";
}

/**
 * Parse a repeatable, comma-list query param (`tag`, `exclude_tag`,
 * `exclude_path_prefix`). Two accepted shapes, and they compose:
 *   - `?tag=a,b` (comma-list)
 *   - `?tag=a&tag=b` (repeated param)
 * Both yield `["a", "b"]`. This used to be `searchParams.get()` + split,
 * which silently kept only the FIRST occurrence — a caller passing
 * `?tag=a&tag=b` got results filtered by `a` alone, with no signal that
 * `b` had been dropped (vault#659). Mirrors `parseExtensionFilter` below,
 * with two deliberate differences: this always returns an array (these
 * callers take `string[]`), and it does NOT trim — `exclude_path_prefix`
 * is a path fragment, where surrounding whitespace is data, not noise.
 * Returns undefined when absent so the queryNotes filter is skipped.
 */
export function parseQueryList(url: URL, key: string): string[] | undefined {
  const all = url.searchParams.getAll(key);
  if (all.length === 0) return undefined;
  // Flatten comma-lists inside each param.
  const flat = all.flatMap((v) => v.split(",")).filter((s) => s.length > 0);
  return flat.length > 0 ? flat : undefined;
}

/**
 * Parse `?content_offset=` / `?content_length=` (content range — bounded
 * reads for large notes; unit is UTF-8 bytes, see core/src/content-range.ts
 * for the codepoint-boundary slicing rules). Returns `{ range: null }` when
 * neither param is present (response byte-identical to the no-pagination
 * shape), or `{ error }` (400 INVALID_QUERY) on invalid values or when the
 * response shape excludes content — range params on a content-less shape
 * error loudly rather than silently no-op, same policy as `?expand=`.
 */
export function parseContentRangeQuery(
  url: URL,
  includeContent: boolean,
): { range: ContentRange | null; error?: Response } {
  try {
    const range = parseContentRange(
      parseQuery(url, "content_offset") ?? undefined,
      parseQuery(url, "content_length") ?? undefined,
    );
    if (range && !includeContent) throw contentRangeRequiresContent();
    return { range };
  } catch (e: any) {
    // Duck-type on `name` — core is a separate module, so `instanceof`
    // is fragile across bundling boundaries (same note as the QueryError
    // handling in the structured-query path below).
    if (e && e.name === "QueryError") {
      return {
        range: null,
        error: json(
          { error: e.message, code: e.code ?? "INVALID_QUERY", error_type: e.error_type ?? "invalid_query" },
          400,
        ),
      };
    }
    throw e;
  }
}

/**
 * Parse the extension query parameter (vault#328). Two accepted shapes:
 *   - `?extension=csv` (single value → string)
 *   - `?extension=csv&extension=yaml` OR `?extension=csv,yaml`
 *     (repeated or comma-list → array)
 * Returns undefined when absent so the queryNotes filter is skipped.
 * Validation lives at the engine layer — bad strings result in zero
 * matches rather than 400, mirroring how `path` works.
 */
export function parseExtensionFilter(url: URL): string | string[] | undefined {
  const all = url.searchParams.getAll("extension");
  if (all.length === 0) return undefined;
  // Flatten comma-lists inside each param.
  const flat = all.flatMap((v) => v.split(",")).map((s) => s.trim()).filter((s) => s.length > 0);
  if (flat.length === 0) return undefined;
  if (flat.length === 1) return flat[0]!;
  return flat;
}

export function parseInt10(val: string | null): number | undefined {
  if (!val) return undefined;
  const n = parseInt(val, 10);
  return isNaN(n) ? undefined : n;
}

/**
 * Parse + validate `?limit=` / `?offset=` for the structured-query path
 * (vault#550). Before this, `parseInt10(...) ?? 50` silently swallowed a
 * non-numeric value into the default (a caller's typo `?limit=fifty` just
 * became `limit=50` with no signal), and any negative value that DID parse
 * flowed straight through to SQLite, whose `LIMIT -1` means "no limit" —
 * silently returning EVERYTHING instead of erroring. Returns `{value}`
 * (undefined when the param is absent — the caller applies its own
 * default) or `{error}` (400 `invalid_query`) when present-but-malformed.
 * `got` echoes the ORIGINAL raw string so the error is legible even though
 * the coerced value (e.g. `NaN`) wouldn't be.
 */
export function parseNonNegativeIntParam(
  url: URL,
  key: "limit" | "offset",
): { value?: number; error?: Response } {
  const raw = parseQuery(url, key);
  if (raw === null || raw === "") return {};
  const trimmed = raw.trim();
  if (!/^-?\d+$/.test(trimmed)) {
    return {
      error: json(
        {
          error: `\`${key}\` must be an integer, got ${JSON.stringify(raw)}`,
          error_type: "invalid_query",
          code: "INVALID_QUERY",
          field: key,
          got: raw,
          hint: `pass a non-negative integer (e.g. ?${key}=${key === "limit" ? "50" : "0"}), or omit for the default`,
        },
        400,
      ),
    };
  }
  const n = parseInt(trimmed, 10);
  if (n < 0) {
    return {
      error: json(
        {
          error: `\`${key}\` must be zero or greater, got ${n}${key === "limit" ? " — a negative limit used to silently mean \"unlimited\" (SQLite semantics leaking through)" : ""}`,
          error_type: "invalid_query",
          code: "INVALID_QUERY",
          field: key,
          got: raw,
          hint: "pass a non-negative integer, or omit for the default",
        },
        400,
      ),
    };
  }
  return { value: n };
}

/**
 * The value of `?meta[field]=value`. A query string carries no types, so a
 * value that is exactly how JSON writes a boolean or number reads as that, and
 * the engine's bare equality still finds the same text stored as a string.
 * Anything else stays a string: `01234`, `1.50` and `1e3` are not how JSON
 * writes a number, and a stored `"01234"` must keep matching.
 */
function shorthandValue(value: string): string | number | boolean {
  if (value === "true") return true;
  if (value === "false") return false;
  const n = Number(value);
  return Number.isFinite(n) && String(n) === value ? n : value;
}

/**
 * Parse bracket-style metadata filters (vault#285 friction point 1.3).
 *
 * Maps `?meta[field][op]=value` (Stripe / JSON:API / Strapi convention) to
 * the engine `metadata` filter shape at `core/src/notes.ts:494-509`. Recognised
 * forms:
 *
 *   - `?meta[field]=value`                 — shorthand equality (JSON-scan;
 *                                            no indexed-field declaration
 *                                            required)
 *   - `?meta[field][op]=value`             — operator query (routes through
 *                                            the indexed generated column;
 *                                            engine raises FIELD_NOT_INDEXED
 *                                            if the field isn't declared)
 *   - `?meta[field][in][]=v1&[in][]=v2`    — array form for in/not_in
 *   - `?meta[field][in]=v1,v2`             — comma-separated form for in/not_in
 *
 * Supported operators mirror the engine: `eq`, `ne`, `gt`, `gte`, `lt`,
 * `lte`, `in`, `not_in`, `exists`. `exists` requires `"true"` or `"false"`;
 * other values reject with INVALID_OPERATOR_VALUE.
 *
 * Compound filters AND together: multiple `meta[a][gte]=1&meta[a][lt]=5`
 * on the same field merge into one operator object; filters on different
 * fields stack as independent AND clauses (engine semantics).
 *
 * **Bridge for the real `n.created_at` / `n.updated_at` columns** — these
 * route through `dateFilter` (the existing engine path that exempts them
 * from the indexed-field gate), not through the metadata-filter path. Only
 * `gte` (→ inclusive `from`) and `lt` (→ exclusive `to`) are accepted on
 * these fields, matching the dateFilter contract exactly. Other operators
 * reject with INVALID_QUERY so callers don't think `meta[created_at][eq]=…`
 * works.
 *
 * Returns `{ metadata?, dateFilter?, error? }`. When `error` is set the
 * caller should return it directly (already shaped as a 400 with
 * `error` + `code`).
 */
export function parseMetaBrackets(url: URL): {
  metadata?: Record<string, unknown>;
  dateFilter?: { field: string; from?: string; to?: string };
  error?: Response;
} {
  // Real columns on `notes` — exempt from the indexed-field gate, routed
  // through `dateFilter` instead of `metadata`.
  const REAL_DATE_COLUMNS = new Set(["created_at", "updated_at"]);
  // Operators that take an array value. Used for parser-level rejection of
  // `[]`-array syntax on the wrong operator (e.g. `meta[field][eq][]=value`).
  const ARRAY_OPS = new Set(["in", "not_in"]);
  // `meta[FIELD]` or `meta[FIELD][OP]` or `meta[FIELD][OP][]`. Field names are
  // bounded by `FIELD_NAME_RE` at the engine layer; the parser is liberal here
  // and lets the engine raise the loud error on bad names.
  const META_RE = /^meta\[([^\]]+)\](?:\[([^\]]+)\](\[\])?)?$/;

  // `metadata[field]` is either a primitive (shorthand `eq` via json_extract)
  // or a sub-object of operator clauses. The two are *mutually exclusive per
  // field per request*: mixing them is a silent-data-loss footgun (op set,
  // then shorthand stomps; or shorthand set, then op stomps) so we reject
  // loudly. Track each field's chosen form here.
  const metadata: Record<string, unknown> = {};
  const shorthandFields = new Set<string>();
  const opBucketsByField = new Map<string, Map<string, string[]>>(); // field → op → values (array form)
  const opObjectByField = new Map<string, Record<string, unknown>>(); // field → built op object (single-value ops)

  // dateFilter accumulates `from` (gte) and `to` (lt) bounds on a single
  // column. Spanning both `created_at` AND `updated_at` in one request is
  // not expressible (the engine takes one `field`), so we reject early
  // rather than silently corrupting one bound. See vault#289 review F1.
  let dateField: "created_at" | "updated_at" | null = null;
  let dateFrom: string | undefined;
  let dateTo: string | undefined;

  function rejectMixedForms(field: string): Response {
    return json(
      {
        error: `bracket-meta filter: cannot mix shorthand and operator forms for the same field — \`meta[${field}]=…\` and \`meta[${field}][<op>]=…\` are mutually exclusive in one request. Pick one form.`,
        code: "INVALID_QUERY",
        error_type: "invalid_query",
        field,
        hint: `pick either \`meta[${field}]=value\` or \`meta[${field}][<op>]=value\`, not both`,
      },
      400,
    );
  }

  function getOpObject(field: string): Record<string, unknown> {
    let bucket = opObjectByField.get(field);
    if (!bucket) {
      bucket = {};
      opObjectByField.set(field, bucket);
    }
    return bucket;
  }

  for (const [key, value] of url.searchParams.entries()) {
    const m = META_RE.exec(key);
    if (!m) continue;
    const field = m[1]!;
    const op = m[2];
    const isArray = m[3] === "[]";

    // Bridge: real date columns route to dateFilter, not metadata.
    if (REAL_DATE_COLUMNS.has(field)) {
      if (!op) {
        return {
          error: json(
            {
              error: `bracket-date filter on \`${field}\` requires an operator: meta[${field}][gte]=… (lower bound) or meta[${field}][lt]=… (upper bound, exclusive).`,
              code: "INVALID_QUERY",
              error_type: "invalid_query",
              field,
              hint: `pass meta[${field}][gte]=… and/or meta[${field}][lt]=…`,
            },
            400,
          ),
        };
      }
      if (op !== "gte" && op !== "lt") {
        return {
          error: json(
            {
              error: `bracket-date filter on \`${field}\` supports only \`gte\` (inclusive lower bound) and \`lt\` (exclusive upper bound). Got: \`${op}\`. The dateFilter contract is half-open by design.`,
              code: "INVALID_QUERY",
              error_type: "invalid_query",
              field,
              got: op,
              hint: `use \`gte\` or \`lt\` — meta[${field}][gte]=… / meta[${field}][lt]=…`,
            },
            400,
          ),
        };
      }
      // F1: dateFilter takes a single column. Reject the cross-column
      // case before assigning — otherwise the second column's
      // assignment would silently override the first.
      if (dateField !== null && dateField !== field) {
        return {
          error: json(
            {
              error: `bracket-date filter cannot span both \`created_at\` and \`updated_at\` in one request — issue two queries or use one column per request.`,
              code: "INVALID_QUERY",
              error_type: "invalid_query",
              field,
              hint: "issue two queries, or filter one date column per request",
            },
            400,
          ),
        };
      }
      dateField = field as "created_at" | "updated_at";
      if (op === "gte") dateFrom = value;
      else dateTo = value;
      continue;
    }

    // Regular metadata field.
    if (!op) {
      // Shorthand: `?meta[field]=value` → primitive (engine routes through
      // json_extract; no indexed declaration required), typed where it can be.
      // F2: reject if any operator form already wrote a bucket for this
      // field — the two shapes don't compose and the silent stomp would
      // drop one form's intent. Mirror check for the reverse order below.
      if (opObjectByField.has(field) || opBucketsByField.has(field)) {
        return { error: rejectMixedForms(field) };
      }
      shorthandFields.add(field);
      metadata[field] = shorthandValue(value);
      continue;
    }
    // F2: reject if shorthand already wrote a primitive for this field.
    if (shorthandFields.has(field)) {
      return { error: rejectMixedForms(field) };
    }
    // F4: `[]`-array syntax only makes sense for `in` / `not_in`. Other ops
    // (eq, gt, exists, …) take a scalar; `meta[field][eq][]=v` is a
    // shape error — surface it at the parser layer with a clear message
    // instead of letting the engine raise a generic INVALID_OPERATOR_VALUE
    // downstream.
    if (isArray && !ARRAY_OPS.has(op)) {
      return {
        error: json(
          {
            error: `bracket-meta filter: array form \`meta[${field}][${op}][]=…\` is only valid for \`in\` and \`not_in\`. \`${op}\` takes a single value — use \`meta[${field}][${op}]=value\` instead.`,
            code: "INVALID_OPERATOR_VALUE",
            error_type: "invalid_query",
            field,
            got: op,
            hint: `use \`meta[${field}][${op}]=value\` (no \`[]\`) — array form is only for \`in\`/\`not_in\``,
          },
          400,
        ),
      };
    }
    if (isArray) {
      // `meta[field][in][]=v1&meta[field][in][]=v2`. Nested map keeps
      // field and op as separate dimensions — no string-concat ambiguity
      // for field names that contain (or might one day be allowed to
      // contain) the delimiter character. See vault#289 review F5.
      let fieldBucket = opBucketsByField.get(field);
      if (!fieldBucket) {
        fieldBucket = new Map<string, string[]>();
        opBucketsByField.set(field, fieldBucket);
      }
      let values = fieldBucket.get(op);
      if (!values) {
        values = [];
        fieldBucket.set(op, values);
      }
      values.push(value);
      continue;
    }
    if (op === "in" || op === "not_in") {
      // Comma form: `meta[field][in]=v1,v2`. Mutually exclusive with the
      // `[]` array form per field+op — last write wins if both are
      // supplied; we don't reject because the resulting array is well-
      // defined regardless of which form a caller picked.
      const arr = value.includes(",")
        ? value.split(",").map((s) => s.trim()).filter((s) => s.length > 0)
        : [value];
      getOpObject(field)[op] = arr;
    } else if (op === "exists") {
      const bool = value === "true" ? true : value === "false" ? false : null;
      if (bool === null) {
        return {
          error: json(
            {
              error: `bracket-meta filter: \`exists\` on \`${field}\` requires "true" or "false", got "${value}"`,
              code: "INVALID_OPERATOR_VALUE",
              error_type: "invalid_query",
              field,
              got: value,
              hint: `pass meta[${field}][exists]=true or meta[${field}][exists]=false`,
            },
            400,
          ),
        };
      }
      getOpObject(field)[op] = bool;
    } else {
      // eq / ne / gt / gte / lt / lte — all primitive, single value. Type
      // coercion is left to SQLite affinity rules: indexed columns are
      // declared TEXT or INTEGER, and SQLite will compare a string-shaped
      // numeric correctly against an INTEGER column. The engine raises
      // UNKNOWN_OPERATOR if `op` isn't in SUPPORTED_OPS.
      getOpObject(field)[op] = value;
    }
  }

  // Roll up `[]`-array buckets onto their op-objects. Done after the main
  // loop so `in`/`not_in` array-form and comma-form on the same field
  // collapse into one merged op-object cleanly.
  for (const [field, opMap] of opBucketsByField) {
    for (const [op, values] of opMap) {
      getOpObject(field)[op] = values;
    }
  }
  // Roll up op-objects onto the metadata payload.
  for (const [field, opObj] of opObjectByField) {
    metadata[field] = opObj;
  }

  const result: {
    metadata?: Record<string, unknown>;
    dateFilter?: { field: string; from?: string; to?: string };
  } = {};
  if (Object.keys(metadata).length > 0) result.metadata = metadata;
  if (dateField) {
    result.dateFilter = { field: dateField };
    if (dateFrom !== undefined) result.dateFilter.from = dateFrom;
    if (dateTo !== undefined) result.dateFilter.to = dateTo;
  }
  return result;
}

/**
 * Parse the `?metadata=<json>` alias on GET /api/notes — the JSON-object form
 * of the metadata filter, symmetric with the nested `metadata` object MCP
 * forwards verbatim (`core/src/mcp.ts`). The value is a JSON object of the form
 * `{"field":{"op":value}}` (operator query) or `{"field":value}` (shorthand
 * equality via the engine's json_extract fallback).
 *
 * This exists because the bracket grammar (`?meta[field][op]=value`) couldn't
 * see a `metadata=` param at all — it was silently dropped, and the query
 * returned ALL tag-matching notes (a silent wrong result, not an error).
 *
 * We do NOT validate operators here — the parsed object lowers straight into
 * `queryNotes`, where `validateOperatorObject` raises a loud 400 on unknown
 * operators (caught by the QueryError handler in handleNotes). We only enforce
 * that the param parses and is a non-null, non-array plain object; anything
 * else is a malformed filter the engine can't consume.
 *
 * An empty object (`metadata={}`) carries no filter intent, so it's treated as
 * absent: it sets no metadata filter AND doesn't trip the both-forms guard, so
 * it composes harmlessly with bracket params.
 *
 * Returns `{ metadata?, error? }`. When `error` is set the caller returns it
 * directly (already shaped as a 400 with `error` + `code`).
 */
export function parseMetadataJsonAlias(url: URL): {
  metadata?: Record<string, unknown>;
  error?: Response;
} {
  const raw = parseQuery(url, "metadata");
  if (raw === null) return {};

  const malformed = (detail: string): Response =>
    json(
      {
        error: `metadata query param must be a JSON object of the form {"field":{"op":value}} — ${detail}`,
        code: "INVALID_QUERY",
        error_type: "invalid_query",
        field: "metadata",
        hint: 'pass a JSON object, e.g. ?metadata={"status":{"eq":"active"}}',
      },
      400,
    );

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    return { error: malformed(`failed to parse: ${e instanceof Error ? e.message : String(e)}`) };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    const got = Array.isArray(parsed) ? "array" : parsed === null ? "null" : typeof parsed;
    return { error: malformed(`got ${got}`) };
  }
  // Empty object → no filter intent. Return absent so it neither sets a
  // metadata filter nor trips the both-forms guard in the handler.
  if (Object.keys(parsed).length === 0) return {};
  return { metadata: parsed as Record<string, unknown> };
}

/**
 * Parse + validate the `?expand=` tag-expansion axis (vault tag `expand` axis).
 * Shared by `parseNotesQueryOpts` (structured, subscribe, and search) so the
 * enum lives in exactly one place and `GET /notes?search=...&expand=bogus` is
 * validated identically to the structured path.
 *
 * Returns `{ expand }` (undefined when absent/empty → store defaults to
 * "subtypes") or `{ error }` (a 400 Response) on an unknown value.
 */
export function parseExpandParam(url: URL): { expand?: TagExpandMode; error?: Response } {
  const expandParam = parseQuery(url, "expand");
  if (expandParam === null || expandParam === "") return {};
  if (!(TAG_EXPAND_MODES as readonly string[]).includes(expandParam)) {
    return {
      error: json(
        {
          error: `invalid \`expand\` value "${expandParam}" — must be one of ${TAG_EXPAND_MODES.map((m) => `"${m}"`).join(", ")}. Omit for the default ("subtypes": parent_names descendants).`,
          code: "INVALID_QUERY",
          error_type: "invalid_query",
          field: "expand",
          got: expandParam,
          hint: `pass one of ${TAG_EXPAND_MODES.map((m) => `"${m}"`).join(", ")}, or omit for the default`,
        },
        400,
      ),
    };
  }
  return { expand: expandParam as TagExpandMode };
}

/**
 * Parse + validate `?search_mode=` (vault#551) — how `search` text is
 * turned into an FTS5 query. "literal" (default, omit or pass explicitly):
 * escape + phrase-quote so punctuation is literal content, not FTS5
 * syntax. "advanced": raw FTS5 passthrough (pre-#551 behavior) for
 * boolean/phrase/prefix operators. "hybrid" (T-461): keyword and meaning
 * together, fused by rank; the same answer as MCP's. Same validation shape as
 * `parseExpandParam` — loud 400 on an unknown value rather than a silent
 * fallback to the default.
 *
 * Returns `{ mode }` (undefined when absent/empty → search branch defaults
 * to "literal") or `{ error }` (a 400 Response) on an unknown value.
 */
export function parseSearchModeParam(url: URL): { mode?: SearchMode; error?: Response } {
  const raw = parseQuery(url, "search_mode");
  if (raw === null || raw === "") return {};
  if (!isValidSearchMode(raw)) {
    return {
      error: json(
        {
          error: `invalid \`search_mode\` value "${raw}" — must be one of ${SEARCH_MODES.map((m) => `"${m}"`).join(", ")}. Omit for the default ("literal").`,
          code: "INVALID_QUERY",
          error_type: "invalid_query",
          field: "search_mode",
          got: raw,
          hint: 'pass "literal", "advanced" or "hybrid", or omit for the default ("literal": REST answers 4+ word searches literally too)',
        },
        400,
      ),
    };
  }
  return { mode: raw };
}


/**
 * Parse the shared notes-query parameters (tags / excludeTags / path /
 * pathPrefix / extension / metadata filters / date filters / sort / paging /
 * cursor) into a `QueryOpts`, plus flags for the query shapes that the live
 * subscription endpoint must reject (`search`, `near`, `cursor`).
 *
 * Factored out of `handleNotesInner`'s structured-query branch so the
 * `/subscribe` route evaluates the SAME predicate the snapshot query does —
 * predicate parity by construction, not copy-paste. `handleNotesInner` keeps
 * its own inline parsing for the single-note (`id`) branch; the full-text
 * (`search`) branch now reuses this helper for every structured filter
 * (vault#647) so `exclude_tag` / date / path / metadata compose with
 * `?search=` instead of being silently dropped.
 *
 * Returns `{ error }` (a 400 Response) on a malformed metadata filter, exactly
 * as the inline code did. `hasSearch` is surfaced from the raw `search` param
 * (this helper does not itself build a search query — the caller routes that).
 *
 * `tagScope` (vault#675): out-of-scope `tag=` / `exclude_tag=` inputs are
 * rewritten so they match nothing, exactly as a nonexistent tag would — see
 * `scopeQueryTags`. Applied here so every branch that lowers a query string
 * (structured, `search`, `semantic`, `aggregate`, `near`, cursor) is covered
 * by one call, the same way this helper already gives subscribe/search
 * predicate parity. Default `NO_TAG_SCOPE` → no-op, so the WS route's
 * upgrade-time parse (which runs before the socket authenticates) is
 * unchanged; `ws-server.ts` applies the scoping once auth is known.
 */
export function parseNotesQueryOpts(url: URL, tagScope: TagScopeCtx = NO_TAG_SCOPE): {
  queryOpts?: QueryOpts;
  hasSearch: boolean;
  hasNear: boolean;
  hasCursor: boolean;
  error?: Response;
  /** `limit_clamped` when `?limit=` was over MAX_LIST_LIMIT (T-700 F11); each list branch adds it to its warnings. */
  limitWarnings?: QueryWarning[];
} {
  const hasSearch = parseQuery(url, "search") !== null && parseQuery(url, "search") !== "";
  const hasNear = parseQuery(url, "near[note_id]") !== null;
  const cursorParam = parseQuery(url, "cursor");
  const hasCursor = cursorParam !== null && cursorParam !== "";

  const rawTags = parseQueryList(url, "tag");
  const tags = rawTags?.map((t) => (isLegacyParachuteName(t) ? typeOfLegacy(t)! : t));
  const rawTypes = parseQueryList(url, "type");
  const types = rawTypes?.map((t) => (isLegacyParachuteName(t) ? typeOfLegacy(t)! : t));
  const rawExcludeTypes = parseQueryList(url, "exclude_type");
  const excludeTypes = rawExcludeTypes?.map((t) => (isLegacyParachuteName(t) ? typeOfLegacy(t)! : t));
  const includeHidden = parseBool(parseQuery(url, "include_hidden"), false);
  const bracket = parseMetaBrackets(url);
  if (bracket.error) return { hasSearch, hasNear, hasCursor, error: bracket.error };
  const metadataAlias = parseMetadataJsonAlias(url);
  if (metadataAlias.error) return { hasSearch, hasNear, hasCursor, error: metadataAlias.error };
  if (metadataAlias.metadata && bracket.metadata) {
    return {
      hasSearch,
      hasNear,
      hasCursor,
      error: json(
        {
          error: "pass metadata filters as either the JSON `metadata=` param or bracket `meta[field][op]=` form, not both.",
          code: "INVALID_QUERY",
          error_type: "invalid_query",
          hint: "pick one metadata-filter form: `metadata=` or `meta[field][op]=`, not both",
        },
        400,
      ),
    };
  }

  // Tag-expansion axis (vault tag `expand` axis). Optional; absent →
  // "subtypes" (resolved at the store, kept undefined here so it stays
  // byte-identical to pre-axis behavior). Unknown value → 400 via the shared
  // helper (same shape the search branch uses).
  const expandParsed = parseExpandParam(url);
  if (expandParsed.error) return { hasSearch, hasNear, hasCursor, error: expandParsed.error };
  const expand = expandParsed.expand;

  // limit/offset validation (vault#550) — see parseNonNegativeIntParam.
  const limitParsed = parseNonNegativeIntParam(url, "limit");
  if (limitParsed.error) return { hasSearch, hasNear, hasCursor, error: limitParsed.error };
  const offsetParsed = parseNonNegativeIntParam(url, "offset");
  if (offsetParsed.error) return { hasSearch, hasNear, hasCursor, error: offsetParsed.error };
  const pageLimit = clampListLimit(limitParsed.value);
  const sortParsed = parseSortParam(url);

  const hasVisibilityFilter = tagScope.raw !== null || Boolean(tagScope.skillsPin);
  const pathVal = parseQuery(url, "path") ?? undefined;
  const pathPrefixVal = parseQuery(url, "path_prefix") ?? undefined;
  const isUnnamed = !includeHidden && !types?.length && !tags?.length && !pathVal && !pathPrefixVal && !hasNear;
  const queryOpts: QueryOpts = {
    tags,
    types,
    excludeTypes,
    excludeHiddenTypes: isUnnamed,
    tagMatch: (parseQuery(url, "tag_match") as "all" | "any") ?? (tags && tags.length > 1 ? "any" : undefined),
    expand,
    excludeTags: parseQueryList(url, "exclude_tag"),
    hasTags: parseBoolOrUndef(parseQuery(url, "has_tags")),
    hasLinks: linkOps.sqlHasLinks(parseBoolOrUndef(parseQuery(url, "has_links")), hasVisibilityFilter),
    // Presence filter on dangling outbound wikilinks/structured links
    // (vault#555) — see core/src/types.ts QueryOpts.hasBrokenLinks.
    // vault#239: for a TAG-SCOPED reader NEITHER polarity is safe to push
    // into SQL — a note can be broken in that reader's sub-vault while
    // carrying no `missing` link row at all (its target's only
    // candidates are invisible, so the row is `ambiguous` instead). Both are lifted here and re-decided per note by
    // `narrowByVisibleBrokenness`. Identity for an unscoped reader.
    hasBrokenLinks: sqlHasBrokenLinks(
      parseBoolOrUndef(parseQuery(url, "has_broken_links")),
      hasVisibilityFilter,
    ),
    // Presence filter on AMBIGUOUS outbound links — a target that matched ≥2
    // notes (vault#581) — see core/src/types.ts QueryOpts.hasAmbiguousLinks.
    // vault#581 auth review: for a TAG-SCOPED reader only the `true` polarity
    // is safe to push into SQL (it's a superset of the right answer);
    // `false` is lifted here and both are re-decided per note by
    // `narrowByVisibleAmbiguity` on the reader's own visible sub-vault.
    hasAmbiguousLinks: sqlHasAmbiguousLinks(
      parseBoolOrUndef(parseQuery(url, "has_ambiguous_links")),
      hasVisibilityFilter,
    ),
    // T-655 Phase 2: notes linking out to this URI (exact, as written).
    ...(parseQuery(url, "href") !== null ? { linksOutTo: parseQuery(url, "href")! } : {}),
    path: parseQuery(url, "path") ?? undefined,
    pathPrefix: parseQuery(url, "path_prefix") ?? undefined,
    excludePathPrefix: parseQueryList(url, "exclude_path_prefix"),
    extension: parseExtensionFilter(url),
    metadata: bracket.metadata ?? metadataAlias.metadata,
    // Write-attribution filters (vault#298) — symmetric with the MCP
    // query-notes tool so a REST caller can ask "what did Mathilda write" /
    // "what came in via the meeting-ingest surface" the same way.
    createdBy: parseQuery(url, "created_by") ?? undefined,
    lastUpdatedBy: parseQuery(url, "last_updated_by") ?? undefined,
    createdVia: parseQuery(url, "created_via") ?? undefined,
    lastUpdatedVia: parseQuery(url, "last_updated_via") ?? undefined,
    // Date-range filtering on the query string is bracket-style only:
    // `?meta[created_at][gte]=…&meta[created_at][lt]=…` (see
    // `parseMetaBrackets`). The flat `date_field` / `date_from` / `date_to`
    // params were removed in 0.6.4 (vault#288, breaking) — they are now
    // ignored. The MCP `date_from` / `date_to` shorthand is a separate,
    // supported convenience and is unaffected.
    ...(bracket.dateFilter ? { dateFilter: bracket.dateFilter } : {}),
    sort: sortParsed.sort,
    orderBy: parseQuery(url, "order_by") ?? undefined,
    limit: pageLimit.limit,
    offset: offsetParsed.value,
    cursor: cursorParam ?? undefined,
  };

  return {
    queryOpts: scopeQueryTags(queryOpts, tagScope.allowed, tagScope.raw),
    hasSearch,
    hasNear,
    hasCursor,
    limitWarnings: [...(pageLimit.warnings ?? []), ...(sortParsed.warning ? [sortParsed.warning] : [])],
  };
}

/**
 * `?sort=`: `asc` (oldest first, the default) or `desc` (newest first), in any case. Anything else used to sort
 * oldest-first in silence (T-797 M1: `sort=newest` gave the oldest); now it still sorts by the default and says so in
 * a `invalid_value` warning naming the two values and the nearer one.
 */
export function parseSortParam(url: URL): { sort: "asc" | "desc" | undefined; warning?: QueryWarning } {
  const raw = parseQuery(url, "sort");
  if (raw === null || raw === "") return { sort: undefined };
  const v = raw.trim().toLowerCase();
  if (v === "asc" || v === "desc") return { sort: v };
  // Whole words: `newest_first` is newest; `newest_last`, `least_recent` and `newest_reverse` are oldest; `-updated_at`
  // is descending; `desc_last_modified` is descending (a `last` that isn't the final word is a field's); `updated_at`
  // is neither (a field: the message points at order_by). `nulls_first` / `nulls_last` order nulls, not time: they are
  // taken out before the words are read. A leading `-` belongs to the word it is on (`-nulls_last` reverses nulls).
  const lead = v.startsWith("-");
  const body = lead ? v.slice(1) : v;
  const NULLS = /(?:^|[^a-z])nulls[^a-z]*(?:first|last)(?![a-z])/g;
  const words = body.replace(NULLS, " ").split(/[^a-z]+/).filter(Boolean);
  const leadIsNulls = lead && /^nulls[^a-z]*(?:first|last)(?![a-z])/.test(body);
  const DIRECTION: Record<string, "asc" | "desc"> = {
    newest: "desc", new: "desc", newer: "desc", latest: "desc", recent: "desc", desc: "desc", descending: "desc", down: "desc",
    oldest: "asc", old: "asc", older: "asc", earliest: "asc", asc: "asc", ascending: "asc", chronological: "asc", up: "asc",
  };
  const flip = (d: "asc" | "desc") => (d === "asc" ? "desc" : "asc");
  const at = words.findIndex((w) => Object.hasOwn(DIRECTION, w));
  const reversed = (lead && !leadIsNulls) || words.includes("reverse") || words.includes("reversed");
  let near: "asc" | "desc" | undefined;
  if (at >= 0) {
    near = DIRECTION[words[at]!]!;
    if (words[at - 1] === "least") near = flip(near);
    if (at < words.length - 1 && words[words.length - 1] === "last") near = flip(near);
    if (reversed) near = flip(near);
  } else if (reversed || (words.length === 1 && words[0] === "last")) near = "desc";
  else if (words.length === 1 && words[0] === "first") near = "asc";
  return {
    sort: undefined,
    warning: {
      code: "invalid_value",
      param: "sort",
      got: raw,
      valid: ["asc", "desc"],
      ...(near ? { did_you_mean: near } : {}),
      message:
        `\`sort=${raw}\` was ignored: sort takes \`asc\` (oldest first, the default) or \`desc\` (newest first).` +
        (near ? ` Did you mean \`sort=${near}\`?` : "") +
        " To order by a field, pass order_by=<field>.",
    },
  };
}

/**
 * Parse the `?aggregate[group_by]=…&aggregate[op]=…&aggregate[field]=…`
 * aggregation params (bracket-style, consistent with `meta[field][op]=`
 * above) into an `AggregateSpec`. Absent entirely (none of the three keys
 * present) → `{}` — no aggregate intent, the caller falls through to a
 * normal query. `op` is required when ANY of the three is present.
 * `group_by` is required for `sum` and optional for `count` (vault#626 —
 * `?aggregate[op]=count` alone is the filtered total). `field` is optional
 * at the parser level (its requiredness depends on `op`, enforced by
 * `aggregateNotes` itself). Value validity beyond shape (indexed field,
 * numeric type, sum-requires-field) is ALSO enforced by `aggregateNotes` —
 * same FIELD_NOT_INDEXED / INVALID_QUERY contract every other query
 * surface uses.
 *
 * Returns `{ aggregate? }` or `{ error }` (a 400 Response) on a malformed
 * shape (missing `op`, `sum` without `group_by`, or an unrecognized `op`).
 */
export function parseAggregateParam(url: URL): { aggregate?: AggregateSpec; error?: Response } {
  const groupByRaw = parseQuery(url, "aggregate[group_by]");
  const op = parseQuery(url, "aggregate[op]");
  const field = parseQuery(url, "aggregate[field]");
  // Empty `aggregate[group_by]=` is omitted, not an empty grouping key.
  const groupBy = groupByRaw === "" ? null : groupByRaw;
  if (groupBy === null && op === null && field === null) return {};
  if (op === null) {
    return {
      error: json(
        {
          error: `aggregate requires aggregate[op] ("count" or "sum"). group_by is optional for count (filtered total) and required for sum.`,
          code: "INVALID_QUERY",
          error_type: "invalid_query",
          field: "aggregate",
          hint: `pass ?aggregate[op]=count or ?aggregate[group_by]=<field|tag>&aggregate[op]=<count|sum>[&aggregate[field]=<numeric field>]`,
        },
        400,
      ),
    };
  }
  if (op !== "count" && op !== "sum") {
    return {
      error: json(
        {
          error: `invalid aggregate[op]: "${op}" — must be "count" or "sum"`,
          code: "INVALID_QUERY",
          error_type: "invalid_query",
          field: "aggregate.op",
          got: op,
          hint: `pass "count" or "sum"`,
        },
        400,
      ),
    };
  }
  if (op === "sum" && groupBy === null) {
    return {
      error: json(
        {
          error: `aggregate[group_by] is required when aggregate[op] is "sum"`,
          code: "INVALID_QUERY",
          error_type: "invalid_query",
          field: "aggregate.group_by",
          hint: `pass ?aggregate[group_by]=<field|tag>&aggregate[op]=sum&aggregate[field]=<numeric field>`,
        },
        400,
      ),
    };
  }
  return {
    aggregate: {
      ...(groupBy !== null ? { group_by: groupBy } : {}),
      op,
      field: field ?? undefined,
    },
  };
}

/**
 * Parse include_metadata query param.
 * - absent/null → undefined (all metadata, default)
 * - "true"/"1" → true (all metadata)
 * - "false"/"0" → false (no metadata)
 * - "summary,status" → ["summary", "status"] (field filter)
 */
export function parseIncludeMetadata(url: URL): boolean | string[] | undefined {
  const val = url.searchParams.get("include_metadata");
  if (val === null) return undefined;
  if (val === "true" || val === "1") return true;
  if (val === "false" || val === "0") return false;
  const fields = val.split(",").map((s) => s.trim()).filter(Boolean);
  if (fields.length === 0) return undefined; // empty string → treat as default (all)
  return fields;
}

/**
 * Parse expand_links/expand_depth/expand_mode from query params, returning
 * an (ExpandContext, depth) pair if expansion is requested, else null.
 *
 * `tagScope` (security review): when the caller is tag-scoped, an `isVisible`
 * predicate is built from the SAME tag-scope allowlist the rest of the
 * handler uses and injected into the expand context. The expander then
 * leaves any `[[wikilink]]` whose target is out of scope UNRESOLVED — so
 * `expand_links=true` can never inline out-of-scope note content (and the
 * out-of-scope case is byte-indistinguishable from a missing target). For
 * an unscoped token the predicate is `undefined` and expansion behaves
 * exactly as before.
 */
export function parseExpandParams(
  url: URL,
  db: any,
  tagScope: TagScopeCtx = NO_TAG_SCOPE,
): { ctx: ExpandContext; depth: number } | null {
  if (!parseBool(parseQuery(url, "expand_links"), false)) return null;
  const modeRaw = parseQuery(url, "expand_mode");
  const mode: ExpandMode = modeRaw === "summary" ? "summary" : "full";
  const depth = Math.max(
    0,
    Math.min(
      parseInt10(parseQuery(url, "expand_depth")) ?? DEFAULT_EXPAND_DEPTH,
      MAX_EXPAND_DEPTH,
    ),
  );
  const isVisible = buildNoteVisibility(db, tagScope.allowed, tagScope.raw, tagScope.skillsPin);
  return { ctx: { db, mode, expanded: new Set(), ...(isVisible ? { isVisible } : {}) }, depth };
}
