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
import { foldTypeFilter, refuseTypesInTags } from "../tag-kind.js";
import { headOf, withValidators } from "../http-validators.js";
import { tagVisibleInScope } from "./scope.js";
import { TYPES_SPACE_REQUESTS } from "./tags.js";
import type { RestContext } from "./host.js";

const refusal = (r: RecordsRefusal) => Response.json(r.body, { status: r.status });

/** A teaching error from the engine (`tag_kind`, `reserved_namespace`, `old_platform_name`) as REST answers it: 422, as /api/notes does. */
function kindRefusal(err: unknown): Response | null {
  const e = err as { message?: string; error_type?: string; field?: string; hint?: string };
  if (e?.error_type !== "tag_kind" && e?.error_type !== "reserved_namespace" && e?.error_type !== "old_platform_name") return null;
  return Response.json(
    {
      error: e.message,
      error_type: e.error_type,
      ...(e.field ? { field: e.field } : {}),
      ...(e.hint ? { hint: e.hint } : {}),
    },
    { status: 422 },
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
  const query = recordsQueryIn(route.kind, url.searchParams);
  if (!(query instanceof URLSearchParams)) return refusal(query);

  // ?type= / ?exclude_type= on the list: validated via foldTypeFilter (matching ANY listed type, refusing plain tags
  // and absent old plain names, translating legacy `parachute-*` with warning) and forwarded directly to `QueryOpts.types`.
  let legacyTypeWarnings: unknown[] = [];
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
        legacyTypeWarnings = folded._legacyWarnings;
      }
    }
  }
  twinUrl.search = query.toString();

  const headers = new Headers(req.headers);
  let body: string | ArrayBuffer | null = null;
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
        const moved = recordsBodyIn(req.method, parsed);
        if ("status" in moved) return refusal(moved);
        // The record door's tags hold plain labels: a type's name there is refused with the fix (SPEC §2.4).
        const mode =
          req.method === "POST" && route.twin === "/notes"
            ? "create"
            : req.method === "PATCH" && /^\/notes\/[^/]+$/.test(route.twin)
              ? "update"
              : null;
        if (mode && moved.body && typeof moved.body === "object" && !Array.isArray(moved.body)) {
          try {
            refuseTypesInTags(store.db, moved.body as Record<string, unknown>, mode, visible);
          } catch (err) {
            const r = kindRefusal(err);
            if (r) return r;
            throw err;
          }
        }
        body = JSON.stringify(moved.body);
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
  const res = await run(twin);
  if (!(res.headers.get("content-type") ?? "").includes("application/json")) return res;
  const answer = await res.json();
  // Schema 34: `/api/types` returns types without the retired `kind` column.
  const out = route.kind === "records" ? recordsAnswerOut(req.method, answer) : answer;
  const h = new Headers(res.headers);
  if (legacyTypeWarnings.length > 0 && !h.has("X-Parachute-Warnings")) {
    h.set("X-Parachute-Warnings", encodeURIComponent(JSON.stringify(legacyTypeWarnings)));
  }
  h.delete("content-length");
  h.delete("etag"); // the twin's validators describe its note-worded bytes; this answer is in record words
  h.delete("last-modified");
  const answer2 = new Response(JSON.stringify(out), { status: res.status, statusText: res.statusText, headers: h });
  return route.kind === "records" && req.method === "GET" && /^\/notes\/[^/]+$/.test(route.twin)
    ? withValidators(answer2)
    : answer2;
}
