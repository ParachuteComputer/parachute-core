/**
 * Portable `/api/records…` and `/api/types…` REST handler (moved from
 * `packages/vault/src/records-rest.ts` in T-700 Pass 2 K-1b).
 *
 * The door's router has already authenticated the request and applied the scope
 * gate to its twin path (`/notes…`, `/tags…`: an admin route stays admin under
 * its new name, except `PUT /api/types/:name`, where write may define a type:
 * write-defines-types.md). Here the request's words are moved by the engine's
 * translator (`core/src/rest-records.ts`, the record tools' own
 * `paramsIn`/`resultOut`), the record door's own rules are applied (`?type=`, a
 * type's name refused in `tags`), and the twin handler answers.
 */

import {
  recordsAnswerOut,
  recordsBodyIn,
  recordsQueryIn,
  type RecordsRefusal,
  type RecordsRoute,
} from "../rest-records.js";
import { attachNameWarnings, foldTypeFilter, resolveTypesInTags, type LegacyNameWarning } from "../tag-kind.js";
import { headOf, withValidators } from "../http-validators.js";
import type { QueryWarning } from "../query-warnings.js";
import { appendWarningsHeader, json } from "./json.js";
import {
  ATTACHMENTS_QUERY_PARAMS,
  BODY_ALIASES_CREATE_RECORD,
  BODY_ALIASES_PATCH_RECORD,
  CHECKED_BODY_REQUESTS,
  CHECKED_QUERY_REQUESTS,
  collectUnknownQueryParamWarnings,
  CREATE_RECORD_ITEM_BODY_KEYS,
  CREATE_RECORD_TOP_BODY_KEYS,
  FIELDS_BRACKET_PARAM_RE,
  META_BRACKET_PARAM_RE,
  PATCH_RECORD_BODY_KEYS,
  QUERY_ALIASES_RECORDS,
  QUERY_ALIASES_TYPES,
  RECORD_SINGLE_QUERY_PARAMS,
  RECORDS_COLLECTION_QUERY_PARAMS,
  REMOVED_DATE_QUERY_PARAMS,
  TAG_SINGLE_QUERY_PARAMS,
  TYPES_LIST_QUERY_PARAMS,
  unknownBodyKeysRefusal,
  VERSIONS_QUERY_PARAMS,
} from "./params.js";
import { tagVisibleInScope } from "./scope.js";
import { TYPES_SPACE_REQUESTS } from "./tags.js";
import type { RestContext } from "./host.js";

const refusal = (r: RecordsRefusal) => json(r.body, r.status);

/** A teaching error from the engine (`tag_kind`, `reserved_namespace`, `old_platform_name`) as REST answers it: 422, as /api/notes does. */
function kindRefusal(err: unknown): Response | null {
  const e = err as { message?: string; error_type?: string; field?: string; hint?: string };
  if (e?.error_type !== "tag_kind" && e?.error_type !== "reserved_namespace" && e?.error_type !== "old_platform_name") return null;
  return json(
    {
      error: e.message,
      error_type: e.error_type,
      ...(e.field ? { field: e.field } : {}),
      ...(e.hint ? { hint: e.hint } : {}),
    },
    422,
  );
}

/**
 * Answer a `/api/records…` or `/api/types…` request through `run` (the twin's handler, given the twin request).
 * `apiBase` is `/vault/<v>/api` (or the door's `/api` base prefix).
 */
export async function handleRecordsRest(
  req: Request,
  route: RecordsRoute,
  apiBase: string,
  ctx: Pick<RestContext, "store" | "tagScope">,
  run: (twin: Request) => Promise<Response>,
): Promise<Response> {
  const { store, tagScope } = ctx;
  // HEAD on one record: the GET answer (words and all) without its body.
  if (req.method === "HEAD" && route.kind === "records" && /^\/notes\/[^/]+$/.test(route.twin)) {
    return headOf(
      await handleRecordsRest(
        new Request(req.url, { method: "GET", headers: req.headers }),
        route,
        apiBase,
        ctx,
        run,
      ),
    );
  }
  const url = new URL(req.url);
  const visible =
    tagScope.raw === null ? undefined : (t: string) => tagVisibleInScope(t, tagScope.allowed, tagScope.raw);
  const twinUrl = new URL(url);
  twinUrl.pathname = `${apiBase}${route.twin}`;
  let unknownQueryWarnings: QueryWarning[] = [];
  let checkedQuery = false;
  if (req.method === "GET") {
    if (route.kind === "records" && route.twin === "/notes") {
      unknownQueryWarnings = collectUnknownQueryParamWarnings(url, RECORDS_COLLECTION_QUERY_PARAMS, {
        patterns: [META_BRACKET_PARAM_RE, FIELDS_BRACKET_PARAM_RE],
        aliases: QUERY_ALIASES_RECORDS,
        ignore: REMOVED_DATE_QUERY_PARAMS,
      });
      checkedQuery = true;
    } else if (route.kind === "records" && /^\/notes\/[^/]+$/.test(route.twin)) {
      unknownQueryWarnings = collectUnknownQueryParamWarnings(url, RECORD_SINGLE_QUERY_PARAMS, {
        aliases: QUERY_ALIASES_RECORDS,
      });
      checkedQuery = true;
    } else if (route.kind === "records" && /^\/notes\/[^/]+\/versions$/.test(route.twin)) {
      unknownQueryWarnings = collectUnknownQueryParamWarnings(url, VERSIONS_QUERY_PARAMS);
      checkedQuery = true;
    } else if (route.kind === "records" && /^\/notes\/[^/]+\/attachments$/.test(route.twin)) {
      unknownQueryWarnings = collectUnknownQueryParamWarnings(url, ATTACHMENTS_QUERY_PARAMS);
      checkedQuery = true;
    } else if (route.kind === "types" && route.twin === "/tags") {
      unknownQueryWarnings = collectUnknownQueryParamWarnings(url, TYPES_LIST_QUERY_PARAMS, {
        aliases: QUERY_ALIASES_TYPES,
      });
      checkedQuery = true;
    } else if (route.kind === "types" && /^\/tags\/[^/]+$/.test(route.twin)) {
      unknownQueryWarnings = collectUnknownQueryParamWarnings(url, TAG_SINGLE_QUERY_PARAMS, {
        aliases: QUERY_ALIASES_TYPES,
      });
      checkedQuery = true;
    }
  }
  const query = recordsQueryIn(route.kind, url.searchParams, route.kind === "records" && route.twin === "/notes");
  if (!(query instanceof URLSearchParams)) return refusal(query);

  // ?type= / ?exclude_type= on the list: validated via foldTypeFilter (matching ANY listed type, refusing plain tags
  // and absent old plain names, translating legacy `parachute-*` with warning) and forwarded directly to `QueryOpts.types`.
  let legacyTypeWarnings: QueryWarning[] = [];
  if (route.kind === "records" && req.method === "GET" && route.twin === "/notes") {
    const types = query
      .getAll("type")
      .flatMap((v) => v.split(","))
      .map((t) => t.trim())
      .filter(Boolean);
    const excludeTypes = query
      .getAll("exclude_type")
      .flatMap((v) => v.split(","))
      .map((t) => t.trim())
      .filter(Boolean);
    query.delete("type");
    query.delete("exclude_type");
    if (types.length || excludeTypes.length) {
      const params: Record<string, unknown> = {};
      if (types.length) params.type = types;
      if (excludeTypes.length) params.exclude_type = excludeTypes;
      if (query.has("expand")) params.expand = query.get("expand");
      let folded: Record<string, unknown>;
      try {
        folded = foldTypeFilter(store.db, params, visible);
      } catch (err) {
        const r = kindRefusal(err);
        if (r) return r;
        throw err;
      }
      if (Array.isArray(folded._types) && (folded._types as string[]).length > 0) {
        query.set("type", (folded._types as string[]).join(","));
      }
      if (Array.isArray(folded._excludeTypes) && (folded._excludeTypes as string[]).length > 0) {
        query.set("exclude_type", (folded._excludeTypes as string[]).join(","));
      }
      if (Array.isArray(folded._legacyWarnings) && folded._legacyWarnings.length > 0) {
        legacyTypeWarnings = folded._legacyWarnings as QueryWarning[];
      }
    }
  }
  twinUrl.search = query.toString();

  const headers = new Headers(req.headers);
  let body: string | ArrayBuffer | null = null;
  let checkedBody = false;
  let typeInTagsWarnings: LegacyNameWarning[] = [];
  if (req.method !== "GET" && req.method !== "HEAD") {
    const ct = (req.headers.get("content-type") ?? "").toLowerCase();
    // Read as JSON whatever the content-type says, as the /api/notes handler does (curl -d sends a form type);
    // multipart and raw bytes go on untouched.
    if (route.kind === "records" && !/^(multipart\/|application\/octet-stream|audio\/|video\/|image\/)/.test(ct)) {
      const text = await req.text();
      body = text;
      let parsed: unknown;
      let isJson = text.trim() !== "";
      try {
        if (isJson) parsed = JSON.parse(text);
      } catch {
        isJson = false; // the twin answers bad JSON as it always has
      }
      if (isJson && parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const obj = parsed as Record<string, unknown>;
        const mode =
          req.method === "POST" && route.twin === "/notes"
            ? "create"
            : req.method === "PATCH" && /^\/notes\/[^/]+$/.test(route.twin)
              ? "update"
              : null;
        if (mode === "create") {
          const topRefusal = unknownBodyKeysRefusal(obj, CREATE_RECORD_TOP_BODY_KEYS, {
            route: "POST /api/records",
            aliases: BODY_ALIASES_CREATE_RECORD,
          });
          if (topRefusal) return topRefusal;
          const batchKey = Array.isArray(obj.records) ? "records" : Array.isArray(obj.notes) ? "notes" : null;
          if (batchKey) {
            const items = obj[batchKey] as unknown[];
            for (let i = 0; i < items.length; i++) {
              const item = items[i];
              if (item && typeof item === "object" && !Array.isArray(item)) {
                const itemRefusal = unknownBodyKeysRefusal(item as Record<string, unknown>, CREATE_RECORD_ITEM_BODY_KEYS, {
                  route: "POST /api/records",
                  aliases: BODY_ALIASES_CREATE_RECORD,
                  fieldPrefix: `${batchKey}[${i}].`,
                });
                if (itemRefusal) return itemRefusal;
              }
            }
          }
          checkedBody = true;
        } else if (mode === "update") {
          const patchRefusal = unknownBodyKeysRefusal(obj, PATCH_RECORD_BODY_KEYS, {
            route: "PATCH /api/records/:id",
            aliases: BODY_ALIASES_PATCH_RECORD,
          });
          if (patchRefusal) return patchRefusal;
          checkedBody = true;
        }
        const moved = recordsBodyIn(req.method, parsed, route.twin);
        if ("status" in moved) return refusal(moved);
        let movedBody = moved.body;
        // The record door's tags hold plain labels: reserved/built-in names are refused (422), while user types
        // are auto-filed into `types` with a soft `type_in_tags` warning (T-685).
        if (mode && movedBody && typeof movedBody === "object" && !Array.isArray(movedBody)) {
          try {
            const resolved = resolveTypesInTags(store.db, movedBody as Record<string, unknown>, mode, visible);
            movedBody = resolved.params;
            typeInTagsWarnings = resolved.warnings;
          } catch (err) {
            const r = kindRefusal(err);
            if (r) return r;
            throw err;
          }
        }
        body = JSON.stringify(movedBody);
        headers.set("content-type", "application/json");
      }
      headers.delete("content-length");
    } else {
      body = await req.arrayBuffer();
    }
  }

  const twin = new Request(twinUrl.toString(), { method: req.method, headers, body });
  // Schema 34: `/api/types` answers types only. Marked on the request object, not in the query, so a client
  // calling `/api/tags?…` can't switch spaces.
  if (route.kind === "types") TYPES_SPACE_REQUESTS.add(twin);
  if (checkedQuery) CHECKED_QUERY_REQUESTS.add(twin);
  if (checkedBody) CHECKED_BODY_REQUESTS.add(twin);
  const res = await run(twin);
  const extraWarnings = res.status < 400 ? [...legacyTypeWarnings, ...unknownQueryWarnings] : legacyTypeWarnings;
  if (!(res.headers.get("content-type") ?? "").includes("application/json")) {
    return appendWarningsHeader(res, extraWarnings);
  }
  const answer = await res.json();
  // Schema 34: `/api/types` returns types without the retired `kind` column.
  const out0 = route.kind === "records" ? recordsAnswerOut(req.method, answer, route.twin) : answer;
  const out = res.status < 300 && typeInTagsWarnings.length > 0 ? attachNameWarnings(out0, typeInTagsWarnings) : out0;
  const h = new Headers(res.headers);
  h.delete("content-length");
  h.delete("etag"); // the twin's validators describe its note-worded bytes; this answer is in record words
  h.delete("last-modified");
  const answer2 = appendWarningsHeader(
    new Response(JSON.stringify(out), { status: res.status, statusText: res.statusText, headers: h }),
    extraWarnings,
  );
  return route.kind === "records" && req.method === "GET" && /^\/notes\/[^/]+$/.test(route.twin)
    ? withValidators(answer2)
    : answer2;
}
