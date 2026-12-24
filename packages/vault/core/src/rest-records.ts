/**
 * `/api/records` and `/api/types`: the record door over REST (SPEC §5.1, ROADMAP 0.9.1).
 *
 * The REST twin of the MCP record tools. A `/api/records…` request runs as its `/api/notes…` twin (and
 * `/api/types…` as `/api/tags…`), with its words moved by the same translator the record tools use
 * (mcp-records.ts: `paramsIn` in, `resultOut` out). So a record has one shape on both doors: `body`, `fields`,
 * `records` for a batch, `record_id` for a pointer, `types` beside `tags` (plain labels only). Auth, scopes, caps
 * and write gates are the twin's: this is a rename at the edge of a request, never a second handler. One exception, in
 * routing.ts: `PUT /api/types/:name` lets write define a new type, or add fields to its own (write-defines-types.md),
 * where its twin `PUT /api/tags/:name` stays admin.
 *
 *   /api/records[/<id or path>[/<sub>]]   → /api/notes…   (list, get, create, patch, delete, batch, versions,
 *                                                          restore, attachments, everything under the prefix)
 *   ?include_body / ?include_fields       → ?include_content / ?include_metadata (and body_offset/body_length)
 *   ?type=<name>                          query-records `type`: the runtime folds it (tag-kind.ts foldTypeFilter)
 *   /api/types[/<name>]                   → /api/tags…    (rows say their `kind`, as list-types; writes need admin,
 *                                                          but PUT may define a new type with write: routing.ts)
 *
 * A body that names an old word beside its new one (`content` with `body`) is refused, nothing written; the
 * runtime answers the refusal after auth, as any other bad request. Every `/api/notes` answer says it is leaving
 * (`Deprecation`, and a `Link` to its `/api/records` successor); `/api/records` never does.
 *
 * Pure: no runtime imports, so the cloud door can run the same translation (parachute-cloud's rest/records.ts
 * is the copy this replaces).
 */
import { paramsIn, resultOut } from "./mcp-records.js";

/** Query parameters: record word → the note word the twin reads. */
export const RECORD_QUERY_RENAMES: Readonly<Record<string, string>> = {
  include_body: "include_content",
  include_fields: "include_metadata",
  body_offset: "content_offset",
  body_length: "content_length",
  fields: "metadata",
};

/** Spellings a 0.9 HTTP agent reaches for, read as the documented `type` / `path_prefix` (F-04). Not old names. */
const RECORD_QUERY_ALIASES: Readonly<Record<string, string>> = {
  types: "type",
  pathPrefix: "path_prefix",
};

/** Bracket-style 0.9 field filter (`fields[name]`, `fields[name][op]`, `fields[name][in][]`) → twin `meta[...]`. */
const FIELDS_BRACKET_RE = /^fields\[([^\]]+)\]((?:\[[^\]]+\](?:\[\])?)?)$/;
const META_BRACKET_RE = /^meta\[([^\]]+)\]((?:\[[^\]]+\](?:\[\])?)?)$/;
const DATE_FIELD_ALIASES: Readonly<Record<string, string>> = {
  createdAt: "created_at",
  updatedAt: "updated_at",
};

/** A bracket filter's operator for comparing `fields[...]` with `meta[...]`: `eq` when none, any case, `[]` dropped. */
const opKey = (op: string | undefined): string => (op ? op.replace(/\[\]$/, "").toLowerCase() : "[eq]");

/** `/api/types?name=` is list-types' `name`; the twin reads `tag`. */
const TYPE_QUERY_RENAMES: Readonly<Record<string, string>> = { name: "tag" };

export interface RecordsRoute {
  kind: "records" | "types";
  /** The path under the vault's `/api` that the twin runs as: `/notes…` or `/tags…`. */
  twin: string;
}

/** `/records…` or `/types…` (a path under a vault's `/api`): which door, and its twin. Anything else: null. */
export function recordsRoute(apiPath: string): RecordsRoute | null {
  const m = /^\/(records|types)(\/.*)?$/.exec(apiPath);
  if (!m) return null;
  const kind = m[1] as "records" | "types";
  return { kind, twin: `/${kind === "records" ? "notes" : "tags"}${m[2] ?? ""}` };
}

/** The record tool a REST request is the twin of (`twin` is its `/notes…` path): its parameter words and its answer words. */
export function recordTool(method: string, twin?: string): "create-record" | "update-record" | "delete-record" | "query-records" {
  const m = method.toUpperCase();
  if (m === "POST") return twin === "/notes/delete" ? "delete-record" : "create-record";
  if (m === "PATCH" || m === "PUT") return "update-record";
  if (m === "DELETE") return "delete-record";
  return "query-records";
}

/** A refusal the runtime answers as JSON (status, body). */
export interface RecordsRefusal {
  status: number;
  body: { error: string; error_type: string; field?: string; hint?: string };
}

function refusalOf(err: unknown): RecordsRefusal {
  const e = err as { message?: string; error_type?: string; field?: string; hint?: string };
  return {
    status: 400,
    body: {
      error: e?.message ?? "invalid parameters",
      error_type: e?.error_type ?? "invalid_query",
      ...(e?.field ? { field: e.field } : {}),
      ...(e?.hint ? { hint: e.hint } : {}),
    },
  };
}

/**
 * The twin's query string. Record words become note words; an old word beside its new one is refused, as in a
 * body. `type` is left in place (only the records list takes it; the runtime folds it with the vault's types).
 */
export function recordsQueryIn(kind: "records" | "types", search: URLSearchParams, list = kind === "records"): URLSearchParams | RecordsRefusal {
  const renames = kind === "records" ? RECORD_QUERY_RENAMES : TYPE_QUERY_RENAMES;
  const out = new URLSearchParams();
  for (const [fresh, old] of Object.entries(renames)) {
    if (search.has(fresh) && search.has(old)) {
      return refusalOf({
        message: `pass \`${fresh}\` or \`${old}\`, not both (\`${old}\` is its old name).`,
        error_type: "invalid_query",
        field: fresh,
        hint: `use ${fresh}`,
      });
    }
  }
  if (kind === "records") {
    for (const [alias, name] of Object.entries(RECORD_QUERY_ALIASES)) {
      if (search.has(alias) && search.has(name)) {
        return refusalOf({
          message: `pass \`${name}\` or \`${alias}\`, not both (they are one filter).`,
          error_type: "invalid_query",
          field: alias,
          hint: `use ${name}`,
        });
      }
    }
    // `fields=` is the JSON form of the field filter; another value (a projection list, say) is refused in record words.
    const fieldsJson = search.get("fields");
    if (list && fieldsJson !== null && !fieldsJson.trim().startsWith("{")) {
      return refusalOf({
        message: '`fields=` is a JSON object filter, e.g. fields={"status":{"eq":"active"}}; or use fields[status]=active.',
        error_type: "invalid_query",
        field: "fields",
        hint: "to choose what each record carries, use include_fields / include_body",
      });
    }
    // The same field and operator as both `fields[...]` and `meta[...]` (its old name) is refused; different operators compose.
    const metaKeys = new Set<string>();
    for (const k of search.keys()) {
      const mm = META_BRACKET_RE.exec(k);
      if (mm) metaKeys.add(`${DATE_FIELD_ALIASES[mm[1]!] ?? mm[1]!}${opKey(mm[2])}`);
    }
    for (const k of search.keys()) {
      const fm = FIELDS_BRACKET_RE.exec(k);
      const f = fm ? DATE_FIELD_ALIASES[fm[1]!] ?? fm[1]! : null;
      if (fm && f && metaKeys.has(`${f}${opKey(fm[2])}`)) {
        return refusalOf({
          message: `pass \`fields[${fm[1]}]${fm[2] ?? ""}\` or \`meta[${fm[1]}]${fm[2] ?? ""}\`, not both (\`meta[...]\` is its old name).`,
          error_type: "invalid_query",
          field: `fields[${fm[1]}]`,
          hint: `use fields[${fm[1]}]`,
        });
      }
    }
  }
  for (const [k, v] of search) {
    if (kind === "records") {
      // `fields=` filters only the list; on one record it passes on as it came (the twin warns about it).
      if (k === "fields" && !list) {
        out.append(k, v);
        continue;
      }
      const alias = RECORD_QUERY_ALIASES[k];
      if (alias) {
        out.append(alias, v);
        continue;
      }
      const fm = FIELDS_BRACKET_RE.exec(k);
      if (fm) {
        const mappedField = DATE_FIELD_ALIASES[fm[1]!] ?? fm[1]!;
        out.append(`meta[${mappedField}]${fm[2] ?? ""}`, v);
        continue;
      }
    }
    out.append(renames[k] ?? k, v);
  }
  return out;
}

/**
 * The twin's JSON body: record words → note words (paramsIn, the record tools' own). A record's `fields` are
 * never walked. Not an object (an array, a string): passed on as it came, for the twin to answer.
 */
export function recordsBodyIn(method: string, body: unknown, twin?: string): { body: unknown } | RecordsRefusal {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { body };
  try {
    return { body: paramsIn(recordTool(method, twin), body as Record<string, unknown>) };
  } catch (err) {
    return refusalOf(err);
  }
}

/** A `/api/records` JSON answer (success or error) in record words: the record tools' own `resultOut`. */
export function recordsAnswerOut(method: string, answer: unknown, twin?: string): unknown {
  return resultOut(recordTool(method, twin), answer);
}

/**
 * The headers every `/api/notes…` answer carries from 0.9.1 (SPEC §5.1): `Deprecation: true`, and a `Link` to the
 * same route under `/api/records`. `pathname` is the request's (`/vault/<v>/api/notes…`); null for anything else.
 */
export function notesDeprecationHeaders(pathname: string): { Deprecation: string; Link: string } | null {
  const m = /^(\/vault\/[^/]+\/api)\/notes(\/.*)?$/.exec(pathname);
  if (!m) return null;
  return { Deprecation: "true", Link: `<${m[1]}/records${m[2] ?? ""}>; rel="successor-version"` };
}
