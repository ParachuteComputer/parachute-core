/**
 * Shared portable helpers for the vault REST handlers (T-700 Pass 2 K-1b).
 *
 * Pure Web APIs + engine imports only — zero Node/Bun built-ins or globals,
 * so both the self-hosted box (Bun) and Parachute Cloud (`workerd`) share
 * identical error mapping, note resolution, visibility predicates, and
 * strict-write gating.
 */

import type { Note, Store } from "../types.js";
import type { ValidationWarning } from "../schema-defaults.js";
import { BuiltinRecordError, BuiltinTypeLockedError } from "../builtin-types.js";
import { AmbiguousPathError, getNoteByTitle, getNoteTags } from "../notes.js";
import { enforceStrictWrite, resolveNoteExact, resolveVisibleNote } from "../mcp.js";
import { isSkillTags, skillTypeNames } from "../skills.js";
import { skillsHiddenForPin } from "../skills-rev.js";
import { json } from "./json.js";
import {
  buildNoteVisibility,
  noteVisibleWithSkillsPin,
  tagVisibleInScope,
  scopeFolders,
} from "./scope.js";
import type { NotGrantedError } from "../folders.js";
import {
  NO_TAG_SCOPE,
  type DoorHost,
  type TagScopeCtx,
  type WriteCtx,
} from "./host.js";

/** Underlying SQLite handle type derived from `Store` without importing `bun:sqlite`. */
export type RestDb = Store["db"];

export class NotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NotFoundError";
  }
}

export const vis = (db: RestDb, t: TagScopeCtx) => {
  const v = buildNoteVisibility(db, t.allowed, t.raw, t.skillsPin);
  return v ? { isVisible: v } : undefined;
};

export const skillsAreHidden = (db: RestDb, t: TagScopeCtx): boolean =>
  Boolean(t.skillsPin && skillsHiddenForPin(db, t.skillsPin));

export const noteIdIsSkill = (db: RestDb, noteId: string): boolean =>
  isSkillTags(getNoteTags(db, noteId), skillTypeNames(db));

export const invalidIfSkillsRevResponse = () =>
  json(
    {
      error: "if_skills_rev must be a non-empty string",
      error_type: "invalid_request",
      field: "if_skills_rev",
      hint: "pass the rev returned by GET /api/skills",
    },
    400,
  );

export const skillsWithheldResponse = () =>
  json(
    {
      error: "Forbidden",
      error_type: "skills_withheld",
      withheld: true,
      message: "This vault's working rules are withheld for this token until its skills_pin matches the current revision.",
    },
    403,
  );

/** Whether a tag-scoped pass may change `metadata.published`: only with the vault's published tag in scope. */
export function mayPublish(host: DoorHost, tagScope: TagScopeCtx): boolean {
  const publishedTag = host.publishedTag?.() ?? "publish";
  return tagVisibleInScope(publishedTag, tagScope.allowed, tagScope.raw);
}

/**
 * Run the shared strict-schema gate for a REST write (vault#299). Mirrors the
 * MCP path's `enforceStrict` closure: enforce unless the caller holds the
 * migration-bypass scope, and log every bypassed write through `host.logStrictBypass`
 * (the audit-log table, #300, is deferred). Throws `SchemaValidationError`
 * (caught by the route's catch → 422) when not bypassed.
 */
export function gateStrictWrite(
  store: Store,
  host: DoorHost,
  writeCtx: WriteCtx,
  shape: {
    path?: string | null;
    tags?: string[];
    metadata?: Record<string, unknown>;
    wasPublished?: boolean;
    wasTags?: string[];
    defaultTags?: string[];
  },
  tagScope: TagScopeCtx = NO_TAG_SCOPE,
): void {
  enforceStrictWrite(store, shape, {
    maySkills: writeCtx.maySkills === true,
    ...(tagScope.raw !== null ? { scoped: true, mayChangePublished: mayPublish(host, tagScope) } : {}),
    isVisible: buildNoteVisibility(store.db, tagScope.allowed, tagScope.raw, tagScope.skillsPin),
    bypass: writeCtx.bypassStrict === true,
    onBypass: (violations: ValidationWarning[]) => {
      host.logStrictBypass?.({
        actor: writeCtx.actor,
        via: writeCtx.via,
        path: shape.path ?? null,
        tags: shape.tags,
        violations,
      });
    },
  });
}

/**
 * The `visible` predicate the vault#581 ambiguous-links surface consults for
 * a TAG-SCOPED reader — `undefined` (and therefore a complete no-op) for an
 * unscoped one. Identical shape and rule to the MCP door's `ambiguityVisible`
 * (`src/mcp-tools.ts`) and to `nearTraversable`: look a CANDIDATE note's tags
 * up by id and apply the same `noteWithinTagScope` test every other read path
 * uses, so the two doors cannot drift on who counts as a visible candidate.
 *
 * Needed because `candidate_count` is derived vault-wide: without it a
 * `work`-scoped reader learns from `candidate_count: 2` on its own `[[Dup]]`
 * that a second `Dup` exists in a scope it cannot see.
 *
 * vault#239 reuses the SAME predicate for the BROKEN-links surface — "which
 * of this target's candidates can the reader see" is one question, and the
 * ambiguous (>=2 visible) and broken (0 visible) answers are two faces of it.
 */
export function ambiguityVisibilityFor(
  db: RestDb,
  tagScope: TagScopeCtx,
): ((noteId: string) => boolean) | undefined {
  if (tagScope.raw === null && !tagScope.skillsPin) return undefined;
  return (noteId: string) =>
    noteVisibleWithSkillsPin(
      db,
      { id: noteId, tags: getNoteTags(db, noteId) } as Note,
      tagScope.allowed,
      tagScope.raw,
      tagScope.skillsPin,
    );
}

/**
 * Scope gap 1: the store-write option that keeps a tag-scoped writer's links
 * inside its scope. A structured link, `[[wikilink]]` or reference-field value
 * naming a note the writer can't see resolves as one to nothing: queued, with
 * the same `unresolved_link` warning, never a link into the hidden note.
 * Unscoped: no option, unchanged. The same predicate goes to
 * `resolveOrQueueLink`/`getContentWikilinkWarnings` on every write path.
 */
export function linkOptFor(
  db: RestDb,
  host: DoorHost,
  tagScope: TagScopeCtx,
): { linkVisible?: (noteId: string) => boolean; linkScope?: string | null; folders?: readonly string[] } {
  const linkVisible = ambiguityVisibilityFor(db, tagScope);
  // T-655 Phase 2 (D1): the rows this writer makes carry its view by name, so they heal only onto what it can see.
  // The writer's folders go the same way (S15): the store refuses a path outside them and places a record with none.
  const folders = scopeFolders(tagScope.allowed);
  return linkVisible
    ? { linkVisible, linkScope: host.linkScopeName?.(tagScope.raw, tagScope.skillsPin, folders) ?? null, ...(folders ? { folders } : {}) }
    : {};
}

/** A path outside the key's folders (core folders.ts): 403, in the same words whether or not the path is taken. */
export const notGrantedResponse = (e: NotGrantedError): Response =>
  json({ error: "Forbidden", error_type: e.error_type, field: e.field, path: e.path, folders: e.folders, message: e.message, hint: e.hint }, e.status);

export function conflictResponse(e: any): Response | null {
  if (e?.code === "NOT_GRANTED") return notGrantedResponse(e);
  if (e instanceof NotFoundError) return json({ error: e.message, error_type: "not_found" }, 404);
  // Duck-type on `code` rather than `instanceof ConflictError`: this
  // error originates in the core package and survives any future
  // bundling / module-boundary split more robustly than a prototype check.
  if (e && e.code === "CONFLICT") {
    return json(
      {
        // New structured shape — what agents should key on.
        error_type: "conflict",
        current_updated_at: e.current_updated_at ?? null,
        your_updated_at: e.expected_updated_at,
        path: e.note_path ?? null,
        note_id: e.note_id,
        message: e.message,
        hint: "re-read the note (GET) and re-apply your change against its current `updatedAt` (send it as `if_updated_at`), or pass `force: true` to overwrite",
        // Legacy fields — kept for the lens VaultConflictError shim and
        // any other pre-launch callers. Safe to drop post-launch.
        error: "conflict",
        expected_updated_at: e.expected_updated_at,
      },
      409,
    );
  }
  if (e && e.code === "BODY_CONFLICT") {
    return json(
      {
        error_type: "conflict",
        error: "conflict",
        current_body_rev: e.current_body_rev,
        your_body_rev: e.expected_body_rev,
        path: e.note_path ?? null,
        note_id: e.note_id,
        message: e.message,
        hint: "re-read the note's lines (GET) and retry with its current `body_rev`",
      },
      409,
    );
  }
  if (e && e.code === "SKILLS_CHANGED") {
    return json(
      {
        error: "Conflict",
        error_type: "skills_changed",
        message: e.message,
        ...(e.current_skills_rev !== undefined ? { current_skills_rev: e.current_skills_rev } : {}),
        ...(e.expected_skills_rev !== undefined ? { expected_skills_rev: e.expected_skills_rev } : {}),
        hint: e.hint,
      },
      409,
    );
  }
  // State-transition compare-and-set conflict (vault#299 Part B). A
  // DISTINCT error vocabulary from `conflict` (settled lead #3): the
  // field VALUE didn't match `from`, not the updated_at token. 409.
  if (e && e.code === "TRANSITION_CONFLICT") {
    return json(
      {
        error_type: "transition_conflict",
        error: "transition_conflict",
        note_id: e.note_id,
        path: e.note_path ?? null,
        field: e.field,
        expected_from: e.expected_from,
        to: e.to,
        current: e.current ?? null,
        message: e.message,
        hint: "re-read the note's current value for this field and retry the transition from its actual current state",
      },
      409,
    );
  }
  // Strict-schema rejection (vault#299 Part A). One error carrying ALL
  // per-field violations (settled lead #1). 422 Unprocessable Entity —
  // the note exists / request is well-formed but violates the contract.
  if (e && e.code === "PUBLISH_OUT_OF_SCOPE") {
    return json({ error: "Forbidden", error_type: "tag_scope_violation", message: e.message }, 403);
  }
  // T-476: a skill is instructions every connected AI may follow; only an admin key adds or changes one.
  if (e && e.code === "SKILL_NEEDS_ADMIN") {
    return json({ error: "Forbidden", error_type: "skill_needs_admin", message: e.message, hint: e.hint }, 403);
  }
  // T-685: an applet is executable code that runs inside the Parachute app; only an admin key adds, changes or removes one.
  if (e && e.code === "APPLET_NEEDS_ADMIN") {
    return json({ error: "Forbidden", error_type: "applet_needs_admin", message: e.message, hint: e.hint }, 403);
  }
  // A type change that would trim a record's history (history.ts): only admin makes one.
  if (e && e.code === "HISTORY_NEEDS_ADMIN") {
    return json({ error: "Forbidden", error_type: e.error_type, message: e.message, required_scope: e.required_scope, ...(e.field ? { field: e.field } : {}), hint: e.hint }, 403);
  }
  // Schema 34 (T-643 §5.4): built-in type definition lock.
  if (e instanceof BuiltinTypeLockedError || (e && (e.error_type === "builtin_type_locked" || e.code === "BUILTIN_TYPE_LOCKED"))) {
    return json({ error: "Forbidden", error_type: "builtin_type_locked", message: e.message }, 403);
  }
  // Schema 34 (T-643 §6.2): store-level built-in record class / shape refusal.
  if (
    e instanceof BuiltinRecordError ||
    (e && typeof e.status === "number" && ((typeof e.error_type === "string" && e.error_type) || typeof e.code === "string") && e.name === "BuiltinRecordError")
  ) {
    return json(
      {
        error:
          e.status === 400
            ? "Bad Request"
            : e.status === 403
              ? "Forbidden"
              : e.status === 409
                ? "Conflict"
                : e.status === 429
                  ? "Too Many Requests"
                  : "Unprocessable Entity",
        error_type: (typeof e.error_type === "string" && e.error_type) || e.code,
        message: e.message,
        ...(e.field ? { field: e.field } : {}),
        ...(e.hint ? { hint: e.hint } : {}),
      },
      e.status,
    );
  }
  if (e && e.code === "SCHEMA_VALIDATION") {
    return json(
      {
        error_type: "schema_validation",
        error: "schema_validation",
        violations: e.violations ?? [],
        message: e.message,
        hint: "fix every field listed in `violations` and retry — none of this write was applied",
      },
      422,
    );
  }
  // Path-rename collision — schema's UNIQUE(path) tripped. Issue #126.
  if (e && e.code === "PATH_CONFLICT") {
    return json(
      {
        error_type: "path_conflict",
        error: "path_conflict",
        path: e.path,
        message: e.message,
        hint: "pass a different `path`, or omit it to leave the existing path unchanged",
      },
      409,
    );
  }
  if (e && e.code === "INVALID_EXTENSION") {
    return json(
      { error_type: "invalid_extension", error: "invalid_extension", extension: e.extension, reason: e.reason, message: e.message },
      400,
    );
  }
  // Bad `path` value (vault#589 / FIX 2) — NUL byte or `..` segment.
  if (e && e.code === "INVALID_PATH") {
    return json(
      { error_type: "invalid_path", error: "invalid_path", path: e.path, reason: e.reason, message: e.message },
      400,
    );
  }
  if (e && e.code === "PRECONDITION_REQUIRED") {
    return json(
      {
        error_type: "precondition_required",
        note_id: e.note_id,
        message: e.message,
        hint: "re-read the note and pass its `updatedAt` as `if_updated_at`",
      },
      428,
    );
  }
  if (e && e.code === "HISTORY_NOT_FOUND") return json({ error: e.message, error_type: "not_found" }, 404);
  if (e && e.code === "HISTORY_OVERFLOW") return json({
    error_type: "history_overflow", note_id: e.note_id, byte_size: e.byte_size, limit: e.limit, message: e.message,
    hint: "this note exceeds the 2 MB version-history ceiling, so it cannot be updated while history is enabled; delete it, or shrink it out-of-band, or disable history for this vault",
  }, 413);
  if (e && e.code === "HISTORY_UNRECOVERABLE") return json({
    error_type: "history_unrecoverable", note_id: e.note_id, ...(e.origin === "git-import" ? { origin: e.origin, import_ix: e.import_ix } : { version_ix: e.version_ix }), message: e.message,
    hint: e.reason === "delta_orphan" ? "this version's stored delta cannot be rebuilt — its base blob is missing or corrupt; run GET /api/doctor for the `history_delta_orphan` finding" : "this version is an overflow tombstone — the note's size and deletion were recorded but its content never was",
  }, 409);
  return null;
}

/**
 * Convert a thrown `AmbiguousPathError` (vault#330 S1) into a structured
 * 409 JSON response. Shared by every handler that calls `resolveNote`
 * with a user-supplied path — handleNotes, handleFindPath,
 * handleViewNote. Returns null when the error isn't an
 * AmbiguousPathError so the caller can re-throw / fall through.
 */
export function ambiguousPathResponse(e: any): Response | null {
  if (!e || e.code !== "AMBIGUOUS_PATH") return null;
  return json(
    {
      error_type: "ambiguous_path",
      error: "ambiguous_path",
      path: e.path,
      candidates: e.candidates,
      message: e.message,
    },
    409,
  );
}

/**
 * Resolve a note by ID or path. Tries ID first, then case-insensitive
 * path. A trailing `.<ext>` matching the extension pattern is parsed
 * as `(path, extension)` to disambiguate notes sharing a path
 * differing only by extension (vault#330 S1). When the path is
 * ambiguous and no extension hint is supplied, `getNoteByPath` throws
 * `AmbiguousPathError` — REST handlers catch it and return 409.
 *
 * Title fallback (additive): when id AND path/extension both miss
 * cleanly (no throw), tries an H1-title match via `getNoteByTitle` — the
 * note whose first `# ` content line equals `idOrPath`, only when
 * exactly one note has that title. Mirrors the MCP-layer `resolveNote`
 * in core/src/mcp.ts (except its last-part fallback, which REST doesn't take) and `[[wikilink]]` resolution (core/src/wikilinks.ts);
 * exact id/path always wins first. Skipped (falls through to "not found")
 * when `store.db` isn't available — the `Store` interface documents `db`
 * as always present on the concrete class, but a handful of tests pass a
 * minimal duck-typed stub (e.g. `handleViewNote`'s coverage in
 * published.test.ts) that only implements `getNote`/`getNoteByPath`; this
 * fallback must never turn that into a crash.
 */
export async function resolveNote(
  store: Store,
  idOrPath: string,
  visible?: (note: Note) => boolean,
): Promise<Note | null> {
  // A caller who sees only some notes resolves among those alone: a hidden
  // note never shadows, blocks or names itself in a visible lookup.
  if (visible && store.db) return resolveVisibleNote(store.db, idOrPath, visible);
  const byId = await store.getNote(idOrPath);
  if (byId) return byId;
  const extMatch = idOrPath.match(/^(.*)\.([a-z0-9]{1,16})$/i);
  if (extMatch) {
    const explicit = await store.getNoteByPath(extMatch[1]!, extMatch[2]!);
    if (explicit) return explicit;
  }
  const byPath = await store.getNoteByPath(idOrPath);
  if (byPath) return byPath;
  return store.db ? getNoteByTitle(store.db, idOrPath) : null;
}

/**
 * The note an erase names (T-412): exact only (resolveNoteExact: id, or case-sensitive path), since erasing can't be
 * undone. A name that fits two notes is a 409 that says how to name one; `{note: null}` is not found. Never the
 * loose lookup: with no db handle it refuses.
 */
export function resolveForErase(
  store: Store,
  idOrPath: string,
  visible?: (note: Note) => boolean,
): { note: Note | null } | Response {
  if (!store.db) return json({ error: "erasing history needs the vault's database", error_type: "internal_error" }, 500);
  try {
    return { note: resolveNoteExact(store.db, idOrPath, visible) };
  } catch (e) {
    if (e instanceof AmbiguousPathError) {
      return json(
        {
          error: "ambiguous_path",
          error_type: "ambiguous_path",
          message: `"${idOrPath}" names more than one note; name the one to erase by its id, or add its .extension`,
          path: idOrPath,
          candidates: e.candidates,
        },
        409,
      );
    }
    throw e;
  }
}

/**
 * The sub-routes after a record (`/records/<id>/versions/3`) and after a type (`/types/<name>/effective`), by their
 * whole shape and by the method each serves: a folder that happens to be called `imports` is part of a path, and a
 * hint never points a GET at a POST-only route.
 */
const SUB_ROUTES: Record<"record" | "type", Record<string, RegExp>> = {
  record: {
    GET: /^(?:versions(?:\/\d+)?|imports\/\d+|attachments)$/,
    POST: /^(?:restore|attachments|retry-transcription)$/,
    DELETE: /^(?:versions|attachments\/[^/]+)$/,
    PUT: /^attachments\/[^/]+\/transcript$/,
  },
  type: {
    GET: /^effective$/,
    POST: /^(?:conformance|rename|migrate|promote)$/,
  },
};
const subRouteServes = (space: "record" | "type", method: string | null, tail: string): boolean =>
  Object.entries(SUB_ROUTES[space]).some(([m, re]) => (method === null || m === method) && re.test(tail));

/**
 * The 404 for a path under `/records/`, `/notes/`, `/types/` or `/tags/` that matched no route because the name in it
 * holds a `/` (T-797 H3): `GET /api/records/Clients/Alex-Rivera`, `GET /api/types/parachute/theme/effective`. The name
 * goes in one path segment with `/` sent as `%2F` (a sub-route after it stays as it is), or in the query. Built from
 * the request alone: it says nothing about whether such a record or type exists. `null`: no slashed name here (a
 * one-segment id and a sub-route), so a plain 404.
 */
export function slashedNameNotFound(
  what: "record" | "type" | "tag",
  rest: string,
  queryParam: "path" | "name" | "tag",
  method: string,
): Record<string, unknown> | null {
  let raw = rest;
  try {
    raw = decodeURIComponent(rest);
  } catch {
    // left as sent
  }
  const space = what === "record" ? "record" : "type";
  const m = method === "HEAD" ? "GET" : method;
  const parts = raw.split("/").filter((p) => p !== "");
  // `/records/<id>/restore/` (a trailing slash, any method) is a one-segment id and its sub-route, not a slashed name.
  if (parts.length < 2 || subRouteServes(space, null, parts.slice(1).join("/"))) return null;
  // `Clients/Alex/versions/3`: the name is what comes before the first tail, past its first two segments, that is a
  // whole sub-route this method serves.
  const at = parts.findIndex((_, i) => i >= 2 && subRouteServes(space, m, parts.slice(i).join("/")));
  const nameParts = at >= 0 ? parts.slice(0, at) : parts;
  const tail = at >= 0 ? `/${parts.slice(at).map(encodeURIComponent).join("/")}` : "";
  const name = nameParts.join("/");
  const encoded = nameParts.map(encodeURIComponent).join("%2F");
  const base = what === "record" ? "records" : what === "type" ? "types" : "tags";
  return {
    error: "Not found",
    error_type: "not_found",
    message: `No route matches /${base}/${rest}. If "${name}" is a ${what === "record" ? "record's path" : `${what} name`}, send it as one path segment with each \`/\` as %2F${tail ? "" : ", or in the query"}.`,
    hint: tail ? `use /api/${base}/${encoded}${tail}` : `use /api/${base}/${encoded}, or /api/${base}?${queryParam}=${encodeURIComponent(name)}`,
    did_you_mean: `/api/${base}/${encoded}${tail}`,
  };
}
