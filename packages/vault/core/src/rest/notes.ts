/**
 * Portable REST handler for `/api/notes` (moved from `packages/vault/src/routes.ts`
 * in T-700 Pass 2 K-1b).
 *
 * Pure Web APIs + engine imports only — zero Node/Bun built-ins or globals.
 * Host-specific attachment storage, auto-transcription, retry-transcription,
 * link-scope naming, published-tag lookup, and strict-bypass audit logging
 * flow through `DoorHost`.
 */

import type { Note, Store } from "../types.js";
import { holdUpdated, restorableMembership } from "../store.js";
import { BuiltinRecordError, BuiltinTypeLockedError, flattenLegacyThemeWrite, reshape } from "../builtin-types.js";
import { applyContentRange } from "../content-range.js";
import { sanitizeOriginalName } from "../attachment/policy.js";
import { expandContent } from "../expand.js";
import { countNoteVersions, latestTombstone } from "../history.js";
import {
  getImportedVersion,
  ImportedHistoryUnrecoverableError,
  importStorageIndex,
  parseHistorySelector,
  projectHistoryRow,
} from "../history-import.js";
import { headOf, withValidators } from "../http-validators.js";
import { anyTermsQuery, anyWordFallbackQuery } from "../hybrid.js";
import {
  addedBlocks,
  applyEdits,
  asKept,
  bodyRevision,
  countLines,
  findInLines,
  IF_BODY_REV_HINT,
  isLineEdit,
  isValidIfBodyRev,
  parseLineRange,
  readLines,
  usesLineNumbers,
  type ChangedBlock,
  type LineRange,
} from "../line-edit.js";
import { groupedLinks, linksForRecord, listPageLinks, type LinkReadView } from "../link-reads.js";
import {
  fieldLinkProblem,
  planLinkEdits,
  unpointedWarning,
  type LinkEditPlan,
  type LinkPointItem,
  type LinkRemoveItem,
} from "../link-writes.js";
import { deleteNotesByRef, parseDeleteIds, parseEraseHistory } from "../delete-notes.js";
import * as linkOps from "../links.js";
import { applySchemaDefaults, attachValidationStatus } from "../mcp.js";
import { APPLET_TAG, appletWarning } from "../applet-record.js";
import {
  BodyConflictError,
  CreateFieldError,
  filterMetadata,
  getNote,
  getNoteByPath,
  getNotes,
  getNoteTags,
  groupsByTypeName,
  IdConflictError,
  IF_UPDATED_AT_HINT,
  isValidIfUpdatedAt,
  MAX_BATCH_SIZE,
  mergeMetadata,
  PathConflictError,
  toNoteIndex,
  validateClientId,
  validateCreatedAt,
  validateExtension,
  validatePath,
  walkNotesPaged,
} from "../notes.js";
import { notificationCreatePlan, refuseNotificationSideChanges } from "../notifications.js";
import { normalizePath } from "../paths.js";
import {
  assertNoAggregateScan,
  collectScanWarnings,
  collectUnknownTagWarnings,
  computeSearchDidYouMean,
  meaningWarnings,
  emptySearchWarning,
  ignoredParamWarning,
  offsetPagingRefusal,
  searchAnyWordWarning,
  searchDidYouMeanWarning,
  truncatedResultsWarning,
  type QueryWarning,
} from "../query-warnings.js";
import { loadSchemaConfig, resolveNoteSchemas, type SchemaField } from "../schema-defaults.js";
import { buildLiteralSearchQuery, type SearchMode } from "../search-query.js";
import { allowsSkillWrite, AppletWriteError, hasAppletType, isSkillTags, skillAuthorityFromMay, skillTypeNames, SkillWriteError, type SkillAuthority } from "../skills.js";
import {
  computeSkillsRev,
  isValidIfSkillsRev,
  queryAsksForSkills,
  SkillsConflictError,
  withSerializedAsyncTxn,
  withSkillsPrecondition,
} from "../skills-rev.js";
import { stripTagHash } from "../tag-hierarchy.js";
import {
  attachNameWarnings,
  attachNearTypeWarnings,
  mergeTypesIntoTags,
  nearTypeWarnings,
  prepareCallTypes,
  refreshTypes,
  translateTagNames,
  type LegacyNameWarning,
  type NearTypeWarning,
} from "../tag-kind.js";
import { transactionAsync } from "../txn.js";
import {
  filterAttachmentsForDisplay,
  isDerivedAttachment,
  isDiarizeHint,
  parseTranscriptionAttachOptions,
  validateTranscriptWritebackBody,
} from "../transcription/segments.js";
import { isNoteIdShape, ULID_REGEX } from "../ulid.js";
import {
  ambiguousLinkWarning,
  getAmbiguousLinksForNote,
  getAmbiguousLinksForNotes,
  getContentWikilinkWarnings,
  getUnresolvedLinksForNote,
  getUnresolvedLinksForNotes,
  narrowByVisibleAmbiguity,
  narrowByVisibleBrokenness,
  narrowLinkWarningsForVisibility,
  unresolvedLinkWarning,
  deletedMembership,
} from "../wikilinks.js";
import { appendWarningsHeader, json, jsonWithWarnings, parseJsonBody, parseOptionalJsonBody } from "./json.js";
import {
  ATTACH_NOTE_BODY_KEYS,
  ATTACHMENTS_QUERY_PARAMS,
  BODY_ALIASES_ATTACH,
  BODY_ALIASES_CREATE_NOTE,
  BODY_ALIASES_PATCH_NOTE,
  CHECKED_BODY_REQUESTS,
  CHECKED_QUERY_REQUESTS,
  collectUnknownQueryParamWarnings,
  CREATE_NOTE_ITEM_BODY_KEYS,
  CREATE_NOTE_TOP_BODY_KEYS,
  META_BRACKET_PARAM_RE,
  NOTE_SINGLE_QUERY_PARAMS,
  NOTES_COLLECTION_QUERY_PARAMS,
  PATCH_NOTE_BODY_KEYS,
  QUERY_ALIASES_NOTES,
  REMOVED_DATE_QUERY_PARAMS,
  RESTORE_NOTE_BODY_KEYS,
  DELETE_NOTES_BODY_KEYS,
  RETRY_TRANSCRIPTION_BODY_KEYS,
  unknownBodyKeysRefusal,
  VERSIONS_QUERY_PARAMS,
} from "./params.js";
import {
  collectRemovedParamWarnings,
  includeLinksQuery,
  includeLinksRefusal,
  parseAggregateParam,
  parseBool,
  parseBoolOrUndef,
  parseContentRangeQuery,
  parseExpandParams,
  parseIncludeMetadata,
  parseInt10,
  parseLinkCountDirection,
  parseNotesQueryOpts,
  parseQuery,
  parseSearchModeParam,
} from "./parse.js";
import {
  buildNoteVisibility,
  filterNotesByVisibility,
  noteVisibleWithSkillsPin,
  projectTagUpdate,
  scrubNotesTagsByScope,
  scrubNoteTagsByScope,
  scrubValidationStatusByScope,
  tagScopeForbidden,
  tagsWithinScope,
  tagVisibleInScope,
  scopeFolders,
} from "./scope.js";
import { NotGrantedError, assertMoveInFolders, assertNewPathInFolders } from "../folders.js";
import {
  ambiguityVisibilityFor,
  ambiguousPathResponse,
  conflictResponse,
  gateStrictWrite,
  invalidIfSkillsRevResponse,
  linkOptFor,
  notGrantedResponse,
  NotFoundError,
  resolveForErase,
  resolveNote,
  skillsAreHidden,
  slashedNameNotFound,
  vis,
  type RestDb,
} from "./helpers.js";
import type {
  AttachmentTranscriptionDecision,
  DoorHost,
  RestContext,
  TagScopeCtx,
} from "./host.js";

// ---------------------------------------------------------------------------
// Notes-local helpers
// ---------------------------------------------------------------------------

/**
 * A 422 for the first link entry the vault won't add (T-655 B1, B5: a `wikilink` relationship, or a `metadata` that
 * isn't an object), or null. The same check and words as MCP (core links.ts `linkEntryProblem`); run before any write.
 */
function linkEntriesRefusal(links: unknown, field: string, index?: number): Response | null {
  if (!Array.isArray(links)) return null;
  for (let i = 0; i < links.length; i++) {
    const link = links[i];
    if (link === null || typeof link !== "object" || Array.isArray(link)) continue;
    const problem = linkOps.linkEntryProblem(link as { relationship?: unknown; metadata?: unknown });
    if (problem) {
      return json(
        {
          error: `\`${field}[${i}]\`: ${problem.message}`,
          error_type: "invalid_link",
          field: `${field}.${i}.${problem.field}`,
          hint: problem.hint,
          ...(index === undefined ? {} : { index }),
        },
        422,
      );
    }
  }
  return null;
}

/**
 * D6 (T-655 Phase 2): a 422 for the first added link that names a field of the record (the link lives in the field;
 * the refusal gives the call that writes it), or null. Same check and words as MCP (core link-writes.ts).
 */
function fieldLinkRefusal(
  db: RestDb,
  noteId: string | null,
  tags: string[],
  links: unknown,
  field: string,
  tagScope: TagScopeCtx,
  index?: number,
): Response | null {
  if (!Array.isArray(links)) return null;
  const seen = tagScope.raw === null ? undefined : (t: string) => tagVisibleInScope(t, tagScope.allowed, tagScope.raw);
  const problem = fieldLinkProblem(db, noteId, tags.map(stripTagHash), links, field, seen);
  if (!problem) return null;
  return json(
    { error: problem.message, error_type: "link_is_field", field: problem.field, hint: problem.hint, ...(index === undefined ? {} : { index }) },
    422,
  );
}

/** T-655 D5/D11: the view a reply's links are read in: far ends the caller can see, and only types it can see. */
function linkViewFor(db: RestDb, tagScope: TagScopeCtx): LinkReadView {
  const visible = ambiguityVisibilityFor(db, tagScope);
  return {
    ...(visible ? { visible } : {}),
    ...(tagScope.raw !== null ? { typeSeen: (t: string) => tagVisibleInScope(t, tagScope.allowed, tagScope.raw) } : {}),
  };
}

/** D4: `links.point` is `[{words, target}]`. */
function linkPointRefusal(point: unknown): Response | null {
  if (point === undefined || point === null) return null;
  const ok =
    Array.isArray(point) &&
    point.every(
      (p) =>
        p &&
        typeof p === "object" &&
        typeof p.words === "string" &&
        p.words.trim() !== "" &&
        typeof p.target === "string" &&
        p.target.trim() !== "",
    );
  if (ok) return null;
  return json(
    {
      error: "`links.point` must be an array of {words, target}: the words of a [[link]] in the body, and the record they mean.",
      error_type: "invalid_link",
      field: "links.point",
      hint: '[{"words": "Ada", "target": "People/Ada Lovelace"}]',
    },
    422,
  );
}

/**
 * T-679: a create's caller-chosen `id` / `created_at` that the vault refuses (400), or an id a record already has
 * (409). The 409 names only the id the caller sent, the same bytes whether the record is one the caller can see or
 * not, so a tag-scoped key learns nothing about a hidden record beyond what it already knew.
 */
function createFieldResponse(e: any, index?: number): Response | null {
  if (e instanceof CreateFieldError || e?.code === "INVALID_CREATE_FIELD") {
    return json(
      { error: e.error_type, error_type: e.error_type, field: e.field, ...(index !== undefined ? { index } : {}), message: e.message, hint: e.hint },
      400,
    );
  }
  if (e instanceof IdConflictError || e?.code === "ID_CONFLICT") {
    return json(
      {
        error: "id_conflict",
        error_type: "id_conflict",
        id: e.id,
        message: e.message,
        hint: "a record already has this id. If this is a resend of your own create, GET the id: if it answers, the create is done; if it is 404 (deleted, or not yours to see), the id is used up, so create again with a new id or none",
      },
      409,
    );
  }
  return null;
}

/**
 * T-679: refuse a create's malformed `id` / `created_at` (or `createdAt`) before anything is written, and put the
 * item in the store's words: a null id or time is none (as before); `created_at` as the vault stamps its own (UTC).
 */
function createFieldsRefusal(item: Record<string, unknown>, index?: number): Response | null {
  try {
    validateClientId(item.id);
    const when = validateCreatedAt(item.createdAt ?? item.created_at);
    if (item.createdAt !== undefined && item.createdAt !== null) validateCreatedAt(item.created_at);
    if (item.id === null) delete item.id;
    delete item.createdAt;
    if (when === undefined) delete item.created_at;
    else item.created_at = when;
    return null;
  } catch (e) {
    return createFieldResponse(e, index);
  }
}

/**
 * T-684 0.3: the file facts a REST attach records in the attachment's metadata, the same keys an upload ticket
 * records: `original_name` (from `original_name`, or `name`; its last path segment, cleaned: sanitizeOriginalName), `size` (the file's own size when it is on disk/R2, else
 * the caller's), and for media `width`, `height` (whole numbers above 0) and `duration_ms` (a number from 0). A
 * value of the wrong kind is left out rather than refused, as `segment_index` is, so an attach never fails on it;
 * except `original_name`, which the caller names on purpose: one that isn't a string is refused before this (400).
 */
async function attachmentFileMeta(
  body: { path: string; original_name?: unknown; name?: unknown; size?: unknown; width?: unknown; height?: unknown; duration_ms?: unknown },
  host: DoorHost,
): Promise<Record<string, unknown>> {
  const meta: Record<string, unknown> = {};
  const raw = typeof body.original_name === "string" ? body.original_name : typeof body.name === "string" ? body.name : undefined;
  const name = raw === undefined ? undefined : sanitizeOriginalName(raw);
  if (name !== undefined) meta.original_name = name;
  let size: number | undefined;
  if (host.attachments?.statFile) {
    try {
      const info = await host.attachments.statFile(body.path);
      if (info.exists && typeof info.size === "number") size = info.size;
    } catch {}
  }
  if (size === undefined && Number.isSafeInteger(body.size) && (body.size as number) >= 0) size = body.size as number;
  if (size !== undefined) meta.size = size;
  for (const key of ["width", "height"] as const) {
    const v = body[key];
    if (Number.isSafeInteger(v) && (v as number) > 0) meta[key] = v;
  }
  const d = body.duration_ms;
  if (typeof d === "number" && Number.isFinite(d) && d >= 0) meta.duration_ms = d;
  return meta;
}

/**
 * Re-decide a WRITE response's `ambiguous_link` warnings against the caller's
 * own sub-vault. `create-note`/`update-note` echo per-note `warnings`, and an
 * `ambiguous_link` entry carries a `candidate_count` derived VAULT-WIDE — so
 * without this a `work`-scoped writer saving `[[Dup]]` learns from
 * `candidate_count: 2` that a second `Dup` exists in a scope it cannot see.
 * That is exactly the vault#707 read-side oracle, reachable through the write
 * door. Same predicate ({@link ambiguityVisibilityFor}) and same core decision
 * function as the read surfaces, so the doors cannot drift. Unscoped: the
 * predicate is `undefined` and the array is returned unchanged.
 */
function narrowWriteWarnings(
  db: RestDb,
  warnings: QueryWarning[],
  tagScope: TagScopeCtx,
): QueryWarning[] {
  const visible = ambiguityVisibilityFor(db, tagScope);
  return visible ? narrowLinkWarningsForVisibility(db, warnings, visible) : warnings;
}

/** vault#739: 400 for an `if_updated_at` that isn't an ISO timestamp (was a 500). */
function invalidIfUpdatedAtResponse(): Response {
  return json(
    {
      error: "if_updated_at must be an ISO-8601 timestamp string",
      error_type: "invalid_request",
      field: "if_updated_at",
      hint: IF_UPDATED_AT_HINT,
    },
    400,
  );
}

function invalidIfBodyRevResponse(): Response {
  return json(
    {
      error: "if_body_rev must be a non-empty string",
      error_type: "invalid_request",
      field: "if_body_rev",
      hint: IF_BODY_REV_HINT,
    },
    400,
  );
}

/**
 * The `applet_manifest` warning a REST write of `n` carries (T-721, applet-record.ts appletWarning), or null. It says the
 * record is a \`parachute/applet\`, so a tag-scoped key that can't see that type isn't told (MCP's rule, mcp-scope.ts).
 * (Today a tag-scoped key can't write a Parachute app record at all; this keeps the rule if that ever changes.)
 */
function restAppletWarning(n: Note, tagScope: TagScopeCtx): QueryWarning | null {
  if (tagScope.raw !== null && !tagVisibleInScope(APPLET_TAG, tagScope.allowed, tagScope.raw)) return null;
  return appletWarning(n);
}

/** Name warnings a REST write earned (old `parachute-…` names translated, §5.1), added to its reply. */
const NAME_WARNINGS = new WeakMap<Request, LegacyNameWarning[]>();

async function withNameWarnings(req: Request, res: Response): Promise<Response> {
  const warnings = NAME_WARNINGS.get(req);
  if (!warnings || res.status >= 300 || !(res.headers.get("content-type") ?? "").includes("application/json")) return res;
  const body = attachNameWarnings(await res.json(), warnings);
  const headers = new Headers(res.headers);
  headers.delete("content-length");
  return new Response(JSON.stringify(body), { status: res.status, headers });
}

/** Types a REST write named (T-318 §8a): its records are stored typed (`newTypes`, tag-kind.ts becomesType). */
const PENDING_TYPES = new WeakMap<Request, { names: string[]; near: NearTypeWarning[] }>();

/**
 * REST's half of "writes accept both" (T-318 §8a): fold a body's `types` (and
 * each batch item's) into its tags, or answer 422 with the fix.
 */
function foldRestTypes(
  db: RestDb,
  req: Request,
  body: unknown,
  mode: "create" | "update",
  visible: ((tag: string) => boolean) | null,
  named = false,
  /** The caller is a member (T-476): its records name only types the vault has (core tag-kind.ts validateTypes). */
  member = false,
): unknown | Response {
  if (!body || typeof body !== "object") return body;
  try {
    // Schema 34 (§5.1): old `parachute-…` names in tags are translated (warned in the reply), other reserved names
    // and absent old plain platform words refused with the fix.
    const nameWarnings: LegacyNameWarning[] = [];
    body = translateTagNames(db, body as Record<string, unknown>, mode, nameWarnings);
    if (nameWarnings.length) NAME_WARNINGS.set(req, nameWarnings);
    const merged = mergeTypesIntoTags(body as Record<string, unknown>, mode);
    const notes = Array.isArray(merged.notes) ? (merged.notes as Record<string, unknown>[]).map((i) => mergeTypesIntoTags(i, mode)) : null;
    // For a tag-scoped caller, a type outside its scope makes no record and reveals no kind: only the merge goes
    // on, and the scope checks below refuse it. Otherwise types are validated now and made as
    // their first record is stored, so a refused create or batch makes nothing.
    const added = [merged, ...(notes ?? [])].flatMap((i) => {
      const t = i.tags as string[] | { add?: string[] } | undefined;
      return Array.isArray(t) ? t : (t?.add ?? []);
    });
    if (visible && !added.every(visible)) return notes ? { ...merged, notes } : merged;
    const prepared = prepareCallTypes(db, body as Record<string, unknown>, mode, { named, member });
    if (prepared.types.length) {
      // 0.9.2: computed before the write (afterwards the new name exists); a scoped caller is named only types it may see.
      const near = nearTypeWarnings(db, prepared.types, visible ?? undefined);
      PENDING_TYPES.set(req, { names: prepared.types, near });
    }
    return prepared.params;
  } catch (err) {
    const et = (err as { error_type?: string })?.error_type;
    if (et !== "tag_kind" && et !== "old_platform_name" && et !== "reserved_namespace") throw err;
    return json(
      { error: (err as Error).message, error_type: et, field: (err as { field?: string }).field ?? "types", hint: (err as { hint?: string }).hint },
      422,
    );
  }
}

/**
 * R3-P2-10..13: the shape of a write's `tags`, `types` and `metadata` (`fields` on /api/records), checked before
 * anything reads them. `tags`/`types` are lists of names. On update they are `{add, remove}` of lists; a plain list of
 * `types` adds, and one of `tags` is taken only by an upsert (`if_missing: "create"`), which may be a create (T-1439:
 * elsewhere it was answered 200 and dropped, and it can't mean "these and no others" without taking types off).
 * `metadata` is a plain object. A wrong shape is a 400 naming the field, never a 500 and never stored. Batch items too.
 */
function writeShapeRefusal(body: unknown, mode: "create" | "update"): Response | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const refuse = (field: string, want: string) =>
    json({ error: `\`${field}\` must be ${want}`, error_type: "invalid_request", field, hint: `send \`${field}\` as ${want}` }, 400);
  const names = (v: unknown) => Array.isArray(v) && v.every((x) => typeof x === "string");
  const one = (item: Record<string, unknown>, at: string): Response | null => {
    for (const key of ["tags", "types"] as const) {
      const v = item[key];
      const opsOnly = mode === "update" && key === "tags" && item.if_missing !== "create";
      if (v === undefined || v === null || (names(v) && !opsOnly)) continue;
      const list = key === "tags" ? 'a list of names, e.g. ["work"]' : 'a list of type names, e.g. ["task"]';
      if (mode === "update" && typeof v === "object" && !Array.isArray(v)) {
        const ops = v as Record<string, unknown>;
        for (const op of ["add", "remove"] as const) {
          if (ops[op] !== undefined && ops[op] !== null && !names(ops[op])) return refuse(`${at}${key}.${op}`, list);
        }
        continue;
      }
      const ops = key === "tags" ? '{add: ["work"], remove: ["draft"]}' : `${list}, or {add: [...], remove: [...]}`;
      return refuse(`${at}${key}`, mode === "update" ? ops : list);
    }
    const m = item.metadata;
    if (m !== undefined && m !== null && (typeof m !== "object" || Array.isArray(m))) {
      return refuse(`${at}metadata`, 'an object of named fields, e.g. {"amount": 3} (`fields` on /api/records)');
    }
    return null;
  };
  const top = body as Record<string, unknown>;
  const refused = one(top, "");
  if (refused) return refused;
  if (mode === "create" && Array.isArray(top.notes)) {
    for (let i = 0; i < top.notes.length; i++) {
      const item = top.notes[i];
      if (item && typeof item === "object" && !Array.isArray(item)) {
        const r = one(item as Record<string, unknown>, `notes[${i}].`);
        if (r) return r;
      }
    }
  }
  return null;
}

function parseIncludeDerived(url: URL): boolean {
  for (const raw of url.searchParams.getAll("include")) {
    for (const part of raw.split(",")) {
      if (part.trim().toLowerCase() === "derived") return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// Notes — GET/POST/PATCH/DELETE /api/notes[/:idOrPath]
// ---------------------------------------------------------------------------

/** `if_exists` on a create (vault#555): what to do when the path is taken. */
const IF_EXISTS_VALUES: readonly string[] = ["error", "ignore", "update", "replace"];
/** Words for those values that people and models reach for. */
const IF_EXISTS_ALIASES: Readonly<Record<string, string>> = {
  skip: "ignore",
  keep: "ignore",
  return: "ignore",
  existing: "ignore",
  merge: "update",
  upsert: "update",
  patch: "update",
  overwrite: "replace",
  force: "replace",
  fail: "error",
  reject: "error",
};

export async function handleNotes(
  req: Request,
  subpath: string,
  ctx: RestContext,
): Promise<Response> {
  const res = await handleNotesBase(req, subpath, ctx);
  return req.method === "GET" && /^\/[^/]+$/.test(subpath) ? withValidators(res) : res;
}

async function handleNotesBase(
  req: Request,
  subpath: string,
  ctx: RestContext,
): Promise<Response> {
  const { store, tagScope, writeCtx } = ctx;
  // HEAD on one note is GET's answer without the body (0.9.3): same lookup, same tag scope, same headers.
  if (req.method === "HEAD" && /^\/[^/]+$/.test(subpath)) {
    return headOf(await handleNotes(new Request(req.url, { method: "GET", headers: req.headers }), subpath, ctx));
  }
  try {
    const res0 = await handleNotesInner(req, subpath, ctx);
    let res = await withNameWarnings(req, res0);
    if (req.method === "GET" && res.status < 400 && !CHECKED_QUERY_REQUESTS.has(req)) {
      const reqUrl = new URL(req.url);
      let unknownWarnings: QueryWarning[] = [];
      if (subpath === "") {
        unknownWarnings = collectUnknownQueryParamWarnings(reqUrl, NOTES_COLLECTION_QUERY_PARAMS, {
          patterns: [META_BRACKET_PARAM_RE],
          aliases: QUERY_ALIASES_NOTES,
          ignore: REMOVED_DATE_QUERY_PARAMS,
        });
      } else if (/^\/[^/]+$/.test(subpath)) {
        unknownWarnings = collectUnknownQueryParamWarnings(reqUrl, NOTE_SINGLE_QUERY_PARAMS, {
          aliases: QUERY_ALIASES_NOTES,
        });
      } else if (/^\/[^/]+\/versions$/.test(subpath)) {
        unknownWarnings = collectUnknownQueryParamWarnings(reqUrl, VERSIONS_QUERY_PARAMS);
      } else if (/^\/[^/]+\/attachments$/.test(subpath)) {
        unknownWarnings = collectUnknownQueryParamWarnings(reqUrl, ATTACHMENTS_QUERY_PARAMS);
      }
      if (unknownWarnings.length > 0) res = appendWarningsHeader(res, unknownWarnings);
    }
    const pending = PENDING_TYPES.get(req);
    if (!pending) return res;
    if (res.status >= 300) return res;
    // T-476 call 4: a new type takes the fields its records carry (core type-declare.ts); not for a tag-scoped caller.
    // Nor for a member (type-write.ts): the fields a type declares are its owner's.
    if (tagScope.raw === null && writeCtx.member !== true) {
      await store.declareFieldsOfNewTypes(pending.names, { by: writeCtx.actor, via: writeCtx.via });
    }
    // The reply says each note's types as they stand now.
    if (!(res.headers.get("content-type") ?? "").includes("application/json")) return res;
    const body = attachNearTypeWarnings(refreshTypes(store.db, await res.json()), pending.near);
    const headers = new Headers(res.headers);
    headers.delete("content-length");
    return new Response(JSON.stringify(body), { status: res.status, headers });
  } catch (e: any) {
    const ambig = ambiguousPathResponse(e);
    if (ambig) return ambig;
    // T-679: a malformed `created_at`, or an id a record already has, on any create (PATCH `if_missing: "create"`).
    const createRefused = createFieldResponse(e);
    if (createRefused) return createRefused;
    if (
      e &&
      (e.code === "SKILL_NEEDS_ADMIN" ||
        e.code === "APPLET_NEEDS_ADMIN" ||
        e.code === "HISTORY_NEEDS_ADMIN" ||
        e.code === "SKILLS_CHANGED" ||
        e instanceof BuiltinTypeLockedError ||
        e instanceof BuiltinRecordError)
    ) {
      return conflictResponse(e)!;
    }
    throw e;
  }
}

/**
 * `POST /notes/delete` (`POST /api/records/delete`): `{ids, erase_history?, if_skills_rev?}`, at most 500, all found
 * before any is deleted: the MCP delete tool's list, through the same code (delete-notes.ts). The door's router asks for
 * write, as for one delete. It can't see the body, so what erasing needs (admin) is asked here.
 */
async function deleteBatch(req: Request, url: URL, ctx: RestContext, visible: ((note: Note) => boolean) | undefined): Promise<Response> {
  const { store, tagScope, writeCtx } = ctx;
  if (url.search !== "") {
    // Passed over, `?erase_history=true` would leave the history the caller meant to erase.
    return json({ error: "this request takes its options in the body, not in the query", error_type: "invalid_request", hint: 'send {"ids": [...], "erase_history": true}' }, 400);
  }
  const parsed = await parseJsonBody(req);
  if (!parsed.ok) return parsed.response;
  const unknown = unknownBodyKeysRefusal(parsed.body, DELETE_NOTES_BODY_KEYS, { route: "POST /api/records/delete", aliases: { erase: "erase_history" } });
  if (unknown) return unknown;
  const wholeVault = tagScope.raw === null && tagScope.allowed === null && !tagScope.skillsPin && !tagScope.noHistory;
  try {
    const { results, ...rev } = await deleteNotesByRef(
      store,
      store.db,
      {
        refs: parseDeleteIds(parsed.body.ids),
        erase: parseEraseHistory(parsed.body.erase_history),
        ifSkillsRev: parsed.body.if_skills_rev,
        field: "ids",
      },
      {
        visible,
        ...(writeCtx.standing?.admin === true ? { eraseHistory: wholeVault ? "all" : "visible" } : {}),
        hideSkills: skillsAreHidden(store.db, tagScope),
        actor: writeCtx.actor,
        via: writeCtx.via,
        skillAuthority: skillAuthorityFromMay(writeCtx.maySkills),
        standing: writeCtx.standing,
      },
    );
    return Response.json(
      { deleted: results.filter((r) => r.deleted).length, results, ...rev },
      { headers: rev.skills_rev_after !== undefined ? { "X-Parachute-Skills-Rev-After": rev.skills_rev_after } : undefined },
    );
  } catch (e: any) {
    const said = DELETE_REFUSAL_STATUS[e?.error_type];
    if (said === undefined) throw e;
    const { error_type, field, missing, candidates, required_scope, done, failed, limit } = e;
    // Stopped part way: the status is the failure's own, and the body says which records are already gone.
    const status = error_type === "partial_failure" ? (conflictResponse(e.cause)?.status ?? 500) : said;
    return json({ error: e.message, error_type, field, missing, candidates, required_scope, done, failed, limit }, status);
  }
}

const DELETE_REFUSAL_STATUS: Record<string, number> = {
  invalid_request: 400,
  insufficient_scope: 403,
  not_found: 404,
  ambiguous_path: 409,
  batch_too_large: 413,
  partial_failure: 500,
};

async function handleNotesInner(
  req: Request,
  subpath: string,
  ctx: RestContext,
): Promise<Response> {
  const { store, host, tagScope, writeCtx } = ctx;
  // Path resolution sees only what the pass can read (an ambiguous path never names a hidden note).
  const db = store.db;
  const scopeVisible = buildNoteVisibility(db, tagScope.allowed, tagScope.raw, tagScope.skillsPin);
  const url = new URL(req.url);
  const method = req.method;
  const callerSkillAuthority: SkillAuthority = skillAuthorityFromMay(writeCtx.maySkills);
  const mayNameType = (t: string) => tagScope.raw === null || tagVisibleInScope(t, tagScope.allowed, tagScope.raw);

  if (subpath === "/delete" && method === "POST") return deleteBatch(req, url, ctx, scopeVisible);

  // ---- Collection routes (no ID in path) ----
  if (subpath === "") {
    // GET /notes — query (all filters as query params)
    if (method === "GET") {
      const id = parseQuery(url, "id");
      const search = parseQuery(url, "search");

      // Single note by id/path
      if (id) {
        const note = await resolveNote(store, id, scopeVisible);
        if (!note) return json({ error: "Note not found", error_type: "not_found", id }, 404);
        // Tag-scope: a token can't see what its allowlist excludes. Surface
        // as 404 (not 403) — the existence of the note is itself information
        // we shouldn't leak across the scope boundary.
        if (!noteVisibleWithSkillsPin(db, note, tagScope.allowed, tagScope.raw, tagScope.skillsPin)) {
          return json({ error: "Note not found", error_type: "not_found", id }, 404);
        }
        const includeContent = parseBool(parseQuery(url, "include_content"), true);
        const contentRange = parseContentRangeQuery(url, includeContent);
        if (contentRange.error) return contentRange.error;
        let result: any = includeContent ? { ...note } : toNoteIndex(note);
        // Tag-scope (vault#568): the note is visible via at least one
        // in-scope tag, but its `.tags` array would otherwise name every
        // out-of-scope co-tag it carries. No-op unscoped.
        result = scrubNoteTagsByScope(result, tagScope.allowed, tagScope.raw);
        const expand = parseExpandParams(url, db, tagScope);
        if (expand && includeContent && typeof result.content === "string") {
          expand.ctx.expanded.add(note.id);
          result.content = expandContent(result.content, expand.ctx, expand.depth);
        }
        // Content range applies to the FINAL returned content (post-
        // expansion) — the window the client pages through is the same
        // document it would have received unpaged.
        if (contentRange.range && includeContent) applyContentRange(result, contentRange.range);
        result = filterMetadata(result, parseIncludeMetadata(url));
        {
          // T-655 D11/D12: grouped, or one slice, read in the caller's view (a far end it can't see isn't there).
          const form = includeLinksQuery(url);
          const refused = includeLinksRefusal(form);
          if (refused) return refused;
          if (form.form !== "none") result.links = linksForRecord(db, note.id, form, linkViewFor(db, tagScope));
        }
        if (parseBool(parseQuery(url, "include_broken_links"), false)) {
          // No tag-scope filtering needed (unlike include_links above): a
          // broken-link `target` never resolved to a note, so there's no
          // neighbor identity/content to leak — just the string this note's
          // own [[wikilink]]/structured link already named. The predicate is
          // not a filter but an ADDITION (vault#239): it makes a reference
          // whose only candidates are invisible read as broken here, instead
          // of only once the last of them is deleted.
          result.broken_links = getUnresolvedLinksForNote(db, note.id, ambiguityVisibilityFor(db, tagScope));
        }
        if (parseBool(parseQuery(url, "include_ambiguous_links"), false)) {
          // Same no-tag-scope-needed reasoning as broken_links above: an
          // ambiguous `target` never became a link, so no neighbor identity
          // is exposed — only the string this note's own reference named.
          result.ambiguous_links = getAmbiguousLinksForNote(db, note.id, ambiguityVisibilityFor(db, tagScope));
        }
        if (parseBool(parseQuery(url, "include_attachments"), false)) {
          result.attachments = filterAttachmentsForDisplay(await store.getAttachments(note.id), {
            includeDerived: parseIncludeDerived(url),
          });
        }
        // linkCount injected after filterMetadata on purpose — same as
        // links/attachments above; filterMetadata only touches `metadata`.
        if (parseBool(parseQuery(url, "include_link_count"), false)) {
          result.linkCount = linkOps.getLinkCounts(db, [note.id], parseLinkCountDirection(url), ambiguityVisibilityFor(db, tagScope)).get(note.id) ?? 0;
        }
        return json(result);
      }

      // Semantic search (EXPERIMENTAL — semantic search MVP). Mirrors the
      // MCP `query-notes` tool's `near_text`/`semantic` params — see
      // `core/src/mcp.ts`'s `query-notes` handler for the identical
      // validation/shape this branch reproduces over REST. Checked BEFORE
      // the search/cursor exclusivity check below so `semantic=true`
      // combined with `search=` or `cursor=` gets its OWN error naming
      // `semantic`, not silently routed into the search branch.
      const nearText = parseQuery(url, "near_text");
      const semantic = parseBool(parseQuery(url, "semantic"), false);
      if (semantic) {
        if (search) {
          return json(
            {
              error: "semantic is incompatible with full-text search — pick one (semantic ranks by meaning via near_text; search ranks by keyword).",
              code: "INVALID_QUERY",
              error_type: "invalid_query",
              field: "semantic",
              hint: "drop `search` when using `semantic`, or drop `semantic`/`near_text` to use keyword search",
            },
            400,
          );
        }
        const semanticAggregate = parseAggregateParam(url);
        if (semanticAggregate.error) return semanticAggregate.error;
        if (semanticAggregate.aggregate) {
          return json(
            {
              error: "aggregate is incompatible with semantic search — a rollup returns groups, not ranked notes.",
              code: "INVALID_QUERY",
              error_type: "invalid_query",
              field: "aggregate",
              hint: "drop `semantic`/`near_text` when using `aggregate`",
            },
            400,
          );
        }
        if (parseQuery(url, "cursor") !== null) {
          return json(
            {
              error: "cursor is incompatible with semantic search — ranking is by similarity, not a stable row order to page through.",
              code: "INVALID_QUERY",
              error_type: "invalid_query",
              field: "semantic",
              hint: "drop `cursor` when using `semantic`",
            },
            400,
          );
        }
        if (!nearText || !nearText.trim()) {
          return json(
            {
              error: "semantic=true requires `near_text` — the free text to rank notes by meaning.",
              code: "INVALID_QUERY",
              error_type: "invalid_query",
              field: "near_text",
              hint: "pass ?near_text=...&semantic=true",
            },
            400,
          );
        }
        const parsed = parseNotesQueryOpts(url, tagScope);
        if (parsed.error) return parsed.error;
        try {
          // A scoped pass ranks over the notes it can see, so its page is full (0.9.3; it used to be cut after the limit).
          const semanticResult = await store.semanticSearch(nearText, {
            ...parsed.queryOpts,
            cursor: undefined,
            visible: buildNoteVisibility(db, tagScope.allowed, tagScope.raw, tagScope.skillsPin),
          });
          // `scan` (0.9.2): a metadata operator or date_filter on a field that isn't indexed.
          const semanticWarnings: QueryWarning[] = [...(parsed.limitWarnings ?? []), ...collectScanWarnings(db, { metadata: parsed.queryOpts?.metadata, dateFilter: parsed.queryOpts?.dateFilter }), ...meaningWarnings(db, semanticResult, parsed.queryOpts ?? {}, mayNameType)];
          let filtered = filterNotesByVisibility(db, semanticResult.notes, tagScope.allowed, tagScope.raw, tagScope.skillsPin);
          // Apply the same scoped presence filters as the structured list.
          filtered = narrowByVisibleAmbiguity(
            db,
            filtered,
            parseBoolOrUndef(parseQuery(url, "has_ambiguous_links")),
            ambiguityVisibilityFor(db, tagScope),
          );
          filtered = narrowByVisibleBrokenness(
            db,
            filtered,
            parseBoolOrUndef(parseQuery(url, "has_broken_links")),
            ambiguityVisibilityFor(db, tagScope),
          );
          filtered = linkOps.narrowByVisibleLinks(
            db,
            filtered,
            parseBoolOrUndef(parseQuery(url, "has_links")),
            ambiguityVisibilityFor(db, tagScope),
          );
          const includeContent = parseBool(parseQuery(url, "include_content"), false);
          const contentRange = parseContentRangeQuery(url, includeContent);
          if (contentRange.error) return contentRange.error;
          const inclMeta = parseIncludeMetadata(url);
          let output: any[] = includeContent ? filtered.map((n) => ({ ...n })) : filtered.map(toNoteIndex);
          // Tag-scope (vault#568): filter each surviving note's own `.tags`
          // to the in-scope subset — being visible via one tag must not
          // disclose the NAMES of its out-of-scope co-tags. No-op unscoped.
          output = scrubNotesTagsByScope(output, tagScope.allowed, tagScope.raw);
          const expand = parseExpandParams(url, db, tagScope);
          if (expand && includeContent) {
            for (const n of output) expand.ctx.expanded.add(n.id);
            for (const n of output) {
              if (typeof n.content === "string") {
                n.content = expandContent(n.content, expand.ctx, expand.depth);
              }
            }
          }
          if (contentRange.range && includeContent) {
            for (const n of output) applyContentRange(n, contentRange.range);
          }
          if (inclMeta !== undefined && inclMeta !== true) {
            output = output.map((n: any) => filterMetadata(n, inclMeta));
          }
          if (parseBool(parseQuery(url, "include_link_count"), false)) {
            const counts = linkOps.getLinkCounts(db, output.map((n: any) => n.id), parseLinkCountDirection(url), ambiguityVisibilityFor(db, tagScope));
            for (const n of output) n.linkCount = counts.get(n.id) ?? 0;
          }
          linkOps.markSuperseded(db, output, ambiguityVisibilityFor(db, tagScope));
          return jsonWithWarnings(output, semanticWarnings);
        } catch (e: any) {
          if (e && e.name === "QueryError") {
            // `semantic_unavailable` (no/not-ready provider) is a capability
            // gap, not a malformed request — 503, distinct from every other
            // QueryError's 400. Never a silent fallback to keyword search.
            const status = e.error_type === "semantic_unavailable" ? 503 : 400;
            return json(
              {
                error: e.message,
                code: e.code ?? "INVALID_QUERY",
                error_type: e.error_type ?? "invalid_query",
                ...(e.field !== undefined ? { field: e.field } : {}),
                ...(e.got !== undefined ? { got: e.got } : {}),
                ...(e.hint !== undefined ? { hint: e.hint } : {}),
              },
              status,
            );
          }
          throw e;
        }
      }
      // `near_text` without `semantic: true` is inert — same ignored_param
      // convention as `search_mode` without `search` (below). Rather than a
      // whole extra branch, this warning rides whichever normal path (search
      // or structured query) actually runs — appended just before each
      // branch's own `jsonWithWarnings` call would otherwise return.
      const nearTextIgnored: QueryWarning[] = nearText !== null
        ? [ignoredParamWarning("near_text", "`semantic=true` is required to activate near_text — pass both together")]
        : [];

      // Cursor + full-text search is mutually exclusive (vault#313 reviewer).
      // FTS owns its own ordering (relevance, not updated_at), so a cursor
      // would skip rows. MCP rejects this combo at `core/src/mcp.ts`; REST
      // would otherwise route into the `if (search)` branch below and
      // silently drop the cursor. Reject here for surface parity. Presence
      // check (`!== null`), not truthiness (vault#550) — a bootstrap
      // `?cursor=` attempt against a search query is still cursor intent
      // and must still be rejected, not silently treated as "no cursor."
      if (search && parseQuery(url, "cursor") !== null) {
        return json(
          {
            error: "cursor is incompatible with full-text search — FTS has its own ordering. Use date_filter on updated_at for since-last-checked search.",
            code: "INVALID_QUERY",
            error_type: "invalid_query",
            field: "cursor",
            hint: "drop `cursor` when using `search`, or drop `search` and use `meta[updated_at][gte]=…` for since-last-checked polling",
          },
          400,
        );
      }

      // vault#626 — `search=` used to silently ignore `aggregate[...]` and
      // return note rows. MCP already rejects the combo; REST must too.
      if (search) {
        const searchAggregate = parseAggregateParam(url);
        if (searchAggregate.error) return searchAggregate.error;
        if (searchAggregate.aggregate) {
          return json(
            {
              error: "aggregate is incompatible with full-text search — pick one.",
              code: "INVALID_QUERY",
              error_type: "invalid_query",
              field: "aggregate",
              hint: "drop `search` when using `aggregate`",
            },
            400,
          );
        }
      }

      // Full-text search
      if (search) {
        // vault#647: parse the structured filter grammar here too. Pre-fix
        // this branch bypassed `parseNotesQueryOpts` and only forwarded
        // tag/limit/expand/mode/sort, so `exclude_tag` and date/path/metadata
        // were silently dropped — a well-formed result set answering a
        // different question. `search_mode` is still parsed here because it
        // is search-specific (the helper does not know about it).
        const parsed = parseNotesQueryOpts(url, tagScope);
        if (parsed.error) return parsed.error;
        const searchModeParsed = parseSearchModeParam(url);
        if (searchModeParsed.error) return searchModeParsed.error;
        const mode: SearchMode = searchModeParsed.mode ?? "literal";

        const searchWarnings: QueryWarning[] = [
          ...nearTextIgnored,
          ...(parsed.limitWarnings ?? []),
          // `scan` (0.9.2): a metadata operator or date_filter on a field that isn't indexed.
          ...collectScanWarnings(db, { metadata: parsed.queryOpts?.metadata, dateFilter: parsed.queryOpts?.dateFilter }),
        ];
        // `offset` under full-text search (vault contracts-brief V1.2):
        // `searchNotes` has no offset parameter at all — FTS5 ranks by
        // relevance, not a stable row order, so paging by offset over it
        // is unsound. Rather than silently return page 1 with no signal
        // (the pre-existing behavior — `?search=x&offset=50` == `?search=x`),
        // flag it. Presence check (not truthiness) so `offset=0` — a caller
        // being explicit about "start" — still warns; it's equally
        // meaningless here. The structured-query path (below) has real
        // offset support and is unaffected.
        if (parseQuery(url, "offset") !== null) {
          searchWarnings.push(
            ignoredParamWarning(
              "offset",
              "full-text search has no stable row order to offset into — results are always page 1, ranked by relevance",
            ),
          );
        }
        let rawResults: Note[];
        // "Only whitespace/quotes" (vault#551 edge case) — short-circuit
        // BEFORE ever calling FTS5 rather than risk a syntax error (or a
        // meaningless always-empty query) on a degenerate escaped phrase.
        if ((mode === "literal" && buildLiteralSearchQuery(search).isEmpty) || (mode === "hybrid" && anyTermsQuery(search) === "")) {
          rawResults = [];
          searchWarnings.push(emptySearchWarning());
        } else {
          try {
            // A malformed `search_mode: "advanced"` query throws here
            // (structured `invalid_search_syntax`, vault#551) instead of
            // the pre-#551 silent `[]` — caught below and formatted the
            // same way the structured-query path formats a `QueryError`.
            const searchOpts = {
              ...parsed.queryOpts,
              mode,
              // Search has no offset/cursor/orderBy contract (offset is
              // warned above; cursor is rejected before this branch).
              offset: undefined,
              cursor: undefined,
              orderBy: undefined,
              // Fix 8: a scoped pass's answer is ranked over what it can see.
              visible: buildNoteVisibility(db, tagScope.allowed, tagScope.raw, tagScope.skillsPin),
            };
            if (mode === "hybrid") {
              // T-461: keyword + meaning, fused by rank: the same call MCP makes (core/src/store.ts hybridSearch), so
              // the two doors answer the same ids. Both arms run under `visible`; sort doesn't apply (ranked by relevance).
              if (!store.hybridSearch) {
                return json(
                  { error: 'search_mode "hybrid" isn\'t supported by this vault\'s store; use "literal".', code: "INVALID_QUERY", error_type: "invalid_query", field: "search_mode", hint: 'pass search_mode=literal' },
                  400,
                );
              }
              if (parseQuery(url, "sort") !== null) {
                searchWarnings.push(ignoredParamWarning("sort", 'search_mode "hybrid" ranks by relevance; pass search_mode=literal to sort by date'));
              }
              const { mode: _m, sort: _s, ...hybridOpts } = searchOpts;
              const h = await store.hybridSearch(search, hybridOpts);
              rawResults = h.notes;
              if (h.meaning === "unavailable") {
                searchWarnings.push({ code: "semantic_unavailable", message: `hybrid search ranked by keyword only: ${h.meaningReason ?? "no embedding provider"}` });
              } else {
                searchWarnings.push(...meaningWarnings(db, h, searchOpts, mayNameType));
              }
            } else {
              rawResults = await store.searchNotes(search, searchOpts);
              // T-476 gptsim: the same any-word fallback as MCP query-notes (core/src/mcp.ts), under the same filters
              // and `visible`; the scope filter below still runs on what it returns.
              const anyWord = mode === "literal" && rawResults.length === 0 ? anyWordFallbackQuery(search) : "";
              if (anyWord) {
                const partial = await store.searchNotes(anyWord, { ...searchOpts, mode: "advanced" });
                if (partial.length > 0) {
                  rawResults = partial;
                  searchWarnings.push(searchAnyWordWarning(search, parseQuery(url, "sort") !== null));
                }
              }
            }
          } catch (e: any) {
            if (e && e.name === "QueryError") {
              return json(
                {
                  error: e.message,
                  code: e.code ?? "INVALID_QUERY",
                  // vault#554: default error_type to "invalid_query" for the
                  // long-standing QueryError call sites that predate the
                  // vault#550/#551 convention (FIELD_NOT_INDEXED,
                  // UNKNOWN_OPERATOR, ...) — every QueryError now carries a
                  // stable error_type, not just the newer ones that set it.
                  error_type: e.error_type ?? "invalid_query",
                  ...(e.field !== undefined ? { field: e.field } : {}),
                  ...(e.got !== undefined ? { got: e.got } : {}),
                  ...(e.hint !== undefined ? { hint: e.hint } : {}),
                },
                400,
              );
            }
            throw e;
          }
          // Zero-result `did_you_mean` (vault#551 WS2B) — cheap (a bounded
          // FTS5-vocabulary scan) and ONLY computed on the already-rare
          // empty-result path, mirroring `unknown_tag`'s did_you_mean.
          // Gated on `tagScope.allowed === null` (unscoped) — same stance
          // as `collectUnknownTagWarnings` below: the FTS5 vocabulary spans
          // the whole vault regardless of scope, so surfacing a suggestion
          // to a scoped token would leak out-of-scope content's existence
          // across the scope boundary. Unlike the MCP path, REST enforces
          // tag-scope inline (no post-hoc wrapper to strip it for us), so
          // the gate has to live here explicitly.
          if (rawResults.length === 0 && tagScope.allowed === null && !skillsAreHidden(db, tagScope)) {
            const suggestion = computeSearchDidYouMean(db, search);
            if (suggestion) {
              searchWarnings.push(searchDidYouMeanWarning(search, suggestion));
            }
          }
        }
        // Tag-scope: drop any result the token isn't permitted to see. Filter
        // happens after the store query so an empty post-filter list still
        // returns 200 [] (consistent with "no matches"), not 403.
        let results = filterNotesByVisibility(db, rawResults, tagScope.allowed, tagScope.raw, tagScope.skillsPin);
        // Apply the same scoped presence filters as the structured list.
        results = narrowByVisibleAmbiguity(
          db,
          results,
          parseBoolOrUndef(parseQuery(url, "has_ambiguous_links")),
          ambiguityVisibilityFor(db, tagScope),
        );
        results = narrowByVisibleBrokenness(
          db,
          results,
          parseBoolOrUndef(parseQuery(url, "has_broken_links")),
          ambiguityVisibilityFor(db, tagScope),
        );
        results = linkOps.narrowByVisibleLinks(
          db,
          results,
          parseBoolOrUndef(parseQuery(url, "has_links")),
          ambiguityVisibilityFor(db, tagScope),
        );
        const includeContent = parseBool(parseQuery(url, "include_content"), false);
        const contentRange = parseContentRangeQuery(url, includeContent);
        if (contentRange.error) return contentRange.error;
        const inclMeta = parseIncludeMetadata(url);
        let output: any[] = includeContent ? results.map((n) => ({ ...n })) : results.map(toNoteIndex);
        // Tag-scope (vault#568): filter each surviving note's own `.tags` to
        // the in-scope subset — see the structured-query branch below.
        output = scrubNotesTagsByScope(output, tagScope.allowed, tagScope.raw);
        const expand = parseExpandParams(url, db, tagScope);
        if (expand && includeContent) {
          for (const n of output) expand.ctx.expanded.add(n.id);
          for (const n of output) {
            if (typeof n.content === "string") {
              n.content = expandContent(n.content, expand.ctx, expand.depth);
            }
          }
        }
        // Content range — per-note, post-expansion (see core/src/content-range.ts).
        if (contentRange.range && includeContent) {
          for (const n of output) applyContentRange(n, contentRange.range);
        }
        if (inclMeta !== undefined && inclMeta !== true) {
          output = output.map((n: any) => filterMetadata(n, inclMeta));
        }
        // Opt-in link degree (vault feedback #4) — one batch count, same as
        // the structured-query path. Runs AFTER filterMetadata on purpose
        // (filterMetadata only touches `metadata`, so linkCount survives —
        // don't casually swap the order).
        if (parseBool(parseQuery(url, "include_link_count"), false)) {
          const counts = linkOps.getLinkCounts(
            db,
            output.map((n: any) => n.id),
            parseLinkCountDirection(url),
            ambiguityVisibilityFor(db, tagScope),
          );
          for (const n of output) n.linkCount = counts.get(n.id) ?? 0;
        }
        linkOps.markSuperseded(db, output, ambiguityVisibilityFor(db, tagScope));
        return jsonWithWarnings(output, searchWarnings);
      }

      // Structured query
      //
      // Date-range filtering on the query string uses one syntax:
      //
      //   - **Bracket-style** (canonical, vault#285 friction point 1.3):
      //     `?meta[field][op]=value` / `?meta[created_at][gte]=…`. Exposes
      //     the full engine `metadata` filter (eq/ne/gt/gte/lt/lte/in/
      //     not_in/exists) and the dateFilter bridge through one consistent
      //     shape. See `parseMetaBrackets` for the grammar.
      //
      // The flat date params (`?date_field=created_at&date_from=…&date_to=…`
      // and the legacy bare `?date_from=…&date_to=…`) were REMOVED in 0.6.4
      // (vault#288, breaking change). They are now silently ignored — a
      // request that passes only flat date params comes back unfiltered.
      // Bracket-style is functionally complete (full operator set), so no
      // capability was lost. Migrate `date_field=created_at&date_from=X` to
      // `meta[created_at][gte]=X` (and `date_to=Y` to `meta[created_at][lt]=Y`).
      //
      // Surface asymmetry: REST flattens to a query string; MCP takes a
      // nested `date_filter: { field, from, to }` object directly (plus a
      // top-level `date_from` / `date_to` shorthand, which is unaffected by
      // this removal). Both lower to the same store-level `dateFilter` shape.
      // Structured-query parsing is shared with the live `/subscribe` route
      // (see `parseNotesQueryOpts`) so both endpoints lower an identical query
      // string to the same `QueryOpts` — predicate parity by construction.
      const parsed = parseNotesQueryOpts(url, tagScope);
      if (parsed.error) return parsed.error;
      const queryOpts = parsed.queryOpts!;
      const cursorParam = parseQuery(url, "cursor");
      // Cursor mode is keyed on PRESENCE (`!== null`), not truthiness
      // (vault#550 bootstrap fix). `?cursor=` (present, empty) is the
      // bootstrap call — "I want to paginate, no watermark yet" — and must
      // still engage the `{notes, next_cursor}` envelope. Before this fix
      // `if (cursorParam)` treated an empty string exactly like an absent
      // param, so the FIRST call could never obtain a cursor even though
      // `core/src/mcp.ts` documented that flow — the cursor bootstrap gap
      // this wave closes. Omitting `cursor` entirely (`cursorParam ===
      // null`) is the only way to opt OUT — that keeps today's bare-array
      // compat shape.
      const cursorMode = cursorParam !== null;
      // Opaque cursor for "since last checked" agent loops (vault#313) is
      // mutually exclusive with the `near` graph-neighborhood scope (rebuilding
      // the neighborhood per page isn't stable).
      const nearNoteIdEarly = parseQuery(url, "near[note_id]");
      if (cursorMode && nearNoteIdEarly) {
        return json(
          {
            error: "cursor is incompatible with near (graph neighborhood). Resolve the neighborhood first, then iterate with cursor over the resulting note set.",
            code: "INVALID_QUERY",
            error_type: "invalid_query",
            field: "cursor",
            hint: "resolve the `near` neighborhood first, then paginate the resulting note set with `cursor`",
          },
          400,
        );
      }

      // Resolve the neighborhood before ordering and pagination.
      const nearNoteId = parseQuery(url, "near[note_id]");
      if (!nearNoteId) {
        const orphan = ["near[then][relationship]", "near[then][direction]", "near[then][depth]"].find((k) => parseQuery(url, k) !== null);
        if (orphan) {
          return json({
            error: `${orphan} requires near[note_id] — the second hop needs a first-hop anchor.`,
            code: "INVALID_QUERY",
            error_type: "invalid_query",
            field: "near",
            hint: "pass near[note_id]=<anchor> or drop near[then][...]",
          }, 400);
        }
      }
      if (nearNoteId) {
        const anchor = await resolveNote(store, nearNoteId, scopeVisible);
        if (!anchor) return json({ error: "Anchor note not found", error_type: "not_found", note_id: nearNoteId }, 404);
        // Tag-scope: anchor must itself be visible to this token.
        if (!noteVisibleWithSkillsPin(db, anchor, tagScope.allowed, tagScope.raw, tagScope.skillsPin)) {
          return json({ error: "Anchor note not found", error_type: "not_found", note_id: nearNoteId }, 404);
        }
        const nearSpec: linkOps.NearSpec = {
          depth: parseInt10(parseQuery(url, "near[depth]")) ?? undefined,
          relationship: parseQuery(url, "near[relationship]") ?? undefined,
          direction: (parseQuery(url, "near[direction]") ?? "both") as linkOps.NearSpec["direction"],
        };
        const thenRel = parseQuery(url, "near[then][relationship]");
        const thenDir = parseQuery(url, "near[then][direction]");
        const thenDepth = parseInt10(parseQuery(url, "near[then][depth]"));
        if (thenRel !== null || thenDir !== null || thenDepth != null) {
          nearSpec.then = {
            relationship: thenRel ?? undefined,
            direction: (thenDir ?? "both") as linkOps.NearSpec["direction"],
            depth: thenDepth ?? undefined,
          };
        }
        const nearErr = linkOps.validateNearSpec(nearSpec);
        if (nearErr) return json({ error: nearErr, code: "INVALID_QUERY", error_type: "invalid_query", field: "near" }, 400);
        // Tag-scope policy for `near[]` (vault#439 — hop-guard, symmetric with
        // find-path): for a tag-scoped token the BFS refuses to traverse
        // THROUGH out-of-scope notes — scope is a wall, not a sieve. So a token
        // scoped to ["work"] can't reach an in-scope note at depth 2 via a
        // #personal intermediary at depth 1; that note is simply unreachable.
        // The `filterNotesByTagScope` pass below still runs (defense in depth),
        // but the wall makes it redundant for the `near[]` result set.
        // Unscoped tokens (`tagScope.raw === null`) install no predicate → the
        // FULL graph is walked exactly as before, behavior unchanged.
        const isTraversable = tagScope.raw !== null || Boolean(tagScope.skillsPin)
          ? (id: string) =>
              noteVisibleWithSkillsPin(
                db,
                { id, tags: getNoteTags(db, id) } as Note,
                tagScope.allowed,
                tagScope.raw,
                tagScope.skillsPin,
              )
          : undefined;
        queryOpts.ids = [...linkOps.resolveNearScope(db, anchor.id, nearSpec, isTraversable)];
      }

      // Aggregation / rollup mode (top new-feature ask from a UX round).
      // Mutually exclusive with cursor/search/semantic — a rollup returns one
      // row per group, not a paginated note list — so reject those
      // combos loudly before touching the DB. It composes with `near`: the
      // neighborhood id set scopes the rollup (vault#779). After the rollup we
      // short-circuit: none of the normal-query output machinery below
      // (expand, include_links, metadata filtering, ...) applies to rollup rows.
      const aggregateParsed = parseAggregateParam(url);
      if (aggregateParsed.error) return aggregateParsed.error;
      if (aggregateParsed.aggregate) {
        if (cursorMode) {
          return json(
            {
              error: "aggregate is incompatible with cursor pagination — a rollup has no watermark to page through.",
              code: "INVALID_QUERY",
              error_type: "invalid_query",
              field: "aggregate",
              hint: "drop `cursor` when using `aggregate`",
            },
            400,
          );
        }
        try {
          let rows;
          // Before the scoped branch, which lists the matches (a scan) and then aggregates their ids.
          assertNoAggregateScan(db, queryOpts);
          // A pin that matches hides nothing, so it keeps the one-query path.
          if (tagScope.raw === null && !skillsAreHidden(db, tagScope)) {
            rows = await store.aggregateNotes({ ...queryOpts, aggregate: aggregateParsed.aggregate });
          } else {
            // Tag-scoped or skills-pinned: page through matching visible notes
            // in bounded batches (T-700 K-5 — no million-row read in memory),
            // narrow each page via the reader's view of link predicates, and
            // keep only surviving ids for the rollup (reusing the `ids` filter
            // `near` already pushes into SQL).
            // vault#581 / vault#239: rollups over `has_ambiguous_links` /
            // `has_broken_links` are the same oracle as the note-level filter,
            // so re-decide each batch on the visible sub-vault first.
            const visibleIds: string[] = [];
            const hasAmbiguousLinks = parseBoolOrUndef(parseQuery(url, "has_ambiguous_links"));
            const hasBrokenLinks = parseBoolOrUndef(parseQuery(url, "has_broken_links"));
            const hasLinks = parseBoolOrUndef(parseQuery(url, "has_links"));
            const ambVisible = ambiguityVisibilityFor(db, tagScope);
            for await (const batch of walkNotesPaged(store, queryOpts, scopeVisible)) {
              let visible = narrowByVisibleAmbiguity(db, batch, hasAmbiguousLinks, ambVisible);
              visible = narrowByVisibleBrokenness(db, visible, hasBrokenLinks, ambVisible);
              visible = linkOps.narrowByVisibleLinks(db, visible, hasLinks, ambVisible);
              for (const n of visible) visibleIds.push(n.id);
            }
            // Always run the rollup, even on an empty visible set: ungrouped
            // count (vault#626) must return `[{group:null,value:0}]`, not `[]`.
            // (the prefix again: under a folder, group_by "folder" groups one step below it)
            rows = await store.aggregateNotes({ ids: visibleIds, pathPrefix: queryOpts.pathPrefix, aggregate: aggregateParsed.aggregate });
            // That note-level narrowing isn't sufficient on its own under
            // `group_by: "tag"`: a note can be in scope via one tag while
            // ALSO carrying an out-of-scope co-tag, and a tag rollup's
            // `group` values ARE tag names — the co-tag would otherwise
            // surface directly as a group. Scrub group NAMES too, mirroring
            // the MCP wrapper's identical fix (src/mcp-tools.ts).
            if (aggregateParsed.aggregate.group_by === "tag" || groupsByTypeName(store.db, aggregateParsed.aggregate.group_by)) {
              rows = rows.filter(
                (r: any) => typeof r?.group === "string" && tagVisibleInScope(r.group, tagScope.allowed, tagScope.raw),
              );
            }
          }
          return json(rows);
        } catch (e: any) {
          if (e && e.name === "QueryError") {
            return json(
              {
                error: e.message,
                code: e.code ?? "INVALID_QUERY",
                error_type: e.error_type ?? "invalid_query",
                ...(e.field !== undefined ? { field: e.field } : {}),
                ...(e.got !== undefined ? { got: e.got } : {}),
                ...(e.hint !== undefined ? { hint: e.hint } : {}),
              },
              400,
            );
          }
          throw e;
        }
      }

      // Warnings channel (vault#550). `unknown_tag` stays structured-query
      // only (skipped entirely for a tag-scoped session:
      // `collectUnknownTagWarnings` resolves `did_you_mean` against the
      // FULL vault-wide tag catalog, which would leak an out-of-scope tag's
      // existence/name across the scope boundary — the same "no leak"
      // stance this codebase takes everywhere else
      // (docs/contracts/tag-scoped-tokens.md)). `removed_param` warnings
      // carry no tag information and fire regardless of scope. `search_mode`
      // without `search` (vault#551) also carries no tag information — this
      // IS the structured-query path precisely because `search` was absent
      // or empty, so a `search_mode` param here is always a no-op.
      // T-700 F11: offset paging with a cut limit would skip notes; refuse it (cursor paging is fine).
      const offsetRefused = !cursorMode && queryOpts.offset !== undefined ? offsetPagingRefusal(parsed.limitWarnings) : null;
      if (offsetRefused) {
        return json({ error: offsetRefused, error_type: "invalid_query", code: "INVALID_QUERY", field: "limit", got: parseQuery(url, "limit"), hint: "pass limit=1000 or less with offset, or drop offset and page with ?cursor=" }, 400);
      }
      const queryWarnings: QueryWarning[] = [
        ...nearTextIgnored,
        ...(parsed.limitWarnings ?? []),
        ...collectRemovedParamWarnings(url),
        ...(parseQuery(url, "search_mode")
          ? [
              ignoredParamWarning(
                "search_mode",
                "no `search` was provided — search_mode only affects full-text search query parsing",
              ),
            ]
          : []),
        ...(tagScope.allowed === null
          ? collectUnknownTagWarnings(db, [...(queryOpts.tags ?? []), ...(queryOpts.types ?? [])], queryOpts.expand, store.getTagHierarchy())
          : []),
        // `scan` names only the caller's own fields: safe on a scoped session.
        ...collectScanWarnings(db, queryOpts),
      ];
      let results: Note[];
      let nextCursor: string | null = null;
      try {
        if (cursorMode) {
          // Scope gap 2: a scoped page and its cursor follow only notes the caller may see.
          const page = await store.queryNotesPaged(
            queryOpts,
            buildNoteVisibility(db, tagScope.allowed, tagScope.raw, tagScope.skillsPin),
          );
          results = page.notes;
          nextCursor = page.next_cursor;
        } else {
          // A scoped page holds the first `limit` notes the caller may see (not a page of all notes, filtered after).
          results = await store.queryNotes(queryOpts, buildNoteVisibility(db, tagScope.allowed, tagScope.raw, tagScope.skillsPin));
        }
      } catch (e: any) {
        // QueryError (non-indexed order_by, unknown operator, ...) surfaces
        // here. Duck-type on `name` + `code` — core is a separate module, so
        // `instanceof` is fragile across bundling boundaries. The newer
        // vault#550 call sites (limit/offset/date validation in
        // core/src/notes.ts) additionally set `field`/`got`/`hint` — merged
        // in when present. vault#554: every QueryError now carries a stable
        // `error_type` (defaults to "invalid_query" for the long-standing
        // call sites that predate that convention), not just the newer ones.
        if (e && e.name === "QueryError") {
          return json(
            {
              error: e.message,
              code: e.code ?? "INVALID_QUERY",
              error_type: e.error_type ?? "invalid_query",
              ...(e.field !== undefined ? { field: e.field } : {}),
              ...(e.got !== undefined ? { got: e.got } : {}),
              ...(e.hint !== undefined ? { hint: e.hint } : {}),
            },
            400,
          );
        }
        // CursorError carries a structured code (cursor_invalid /
        // cursor_query_mismatch) so the agent loop can distinguish a
        // malformed cursor from a hash-mismatch and react appropriately
        // (the latter typically means the agent changed its filter and
        // should drop the cursor + restart from scratch). vault#554: `code`
        // IS the `error_type` vocabulary here — surfaced explicitly so a
        // caller can branch on `error_type` alone like every other error.
        if (e && e.name === "CursorError") {
          return json({ error: e.message, code: e.code ?? "cursor_invalid", error_type: e.code ?? "cursor_invalid" }, 400);
        }
        throw e;
      }
      // Tag-scope: drop any result outside the allowlist before shaping
      // output. Same semantics as the search path — empty result is 200 [],
      // not 403.
      results = filterNotesByVisibility(db, results, tagScope.allowed, tagScope.raw, tagScope.skillsPin);
      // vault#581 auth review — `has_ambiguous_links` must answer on the
      // reader's OWN sub-vault: the SQL filter counts a persisted row even
      // when the notes that collided are invisible, which would let a scoped
      // token sweep its corpus for cross-scope naming collisions. No-op
      // unscoped and when the filter wasn't asked for. Mirrors the MCP door.
      results = narrowByVisibleAmbiguity(
        db,
        results,
        parseBoolOrUndef(parseQuery(url, "has_ambiguous_links")),
        ambiguityVisibilityFor(db, tagScope),
      );
      // vault#239 — same rule for `has_broken_links`: the SQL filter was
      // lifted for a scoped reader, so the real predicate is applied here on
      // that reader's own sub-vault. No-op unscoped. Mirrors the MCP door.
      results = narrowByVisibleBrokenness(
        db,
        results,
        parseBoolOrUndef(parseQuery(url, "has_broken_links")),
        ambiguityVisibilityFor(db, tagScope),
      );
      results = linkOps.narrowByVisibleLinks(
        db,
        results,
        parseBoolOrUndef(parseQuery(url, "has_links")),
        ambiguityVisibilityFor(db, tagScope),
      );

      // Truncation-honesty (vault contracts-brief V1.3): the page the caller
      // gets back is full, so there may be more rows. Decided AFTER the
      // tag-scope narrowing above (T-419, audit L3-10 #2): decided before it,
      // a scoped reader's empty page still carried the warning whenever
      // hidden notes matched, a yes/no oracle on any filter. Unscoped, the
      // narrowing is a no-op, so nothing changes there. Cursor mode is exempt
      // — it already carries `next_cursor` as the honest "more may follow"
      // signal. Explicit offset is also exempt (vault#601): the caller is
      // already paging, not hitting an accidental full default page.
      if (!cursorMode && queryOpts.offset === undefined && results.length === queryOpts.limit) {
        queryWarnings.push(truncatedResultsWarning(queryOpts.limit));
      }

      const includeContent = parseBool(parseQuery(url, "include_content"), false);
      const contentRange = parseContentRangeQuery(url, includeContent);
      if (contentRange.error) return contentRange.error;
      const includeLinksForm = includeLinksQuery(url);
      const includeLinksRefused = includeLinksRefusal(includeLinksForm);
      if (includeLinksRefused) return includeLinksRefused;
      const includeLinks = includeLinksForm.form !== "none";
      const includeBrokenLinks = parseBool(parseQuery(url, "include_broken_links"), false);
      const includeAmbiguousLinks = parseBool(parseQuery(url, "include_ambiguous_links"), false);
      const includeAttachments = parseBool(parseQuery(url, "include_attachments"), false);
      const includeLinkCount = parseBool(parseQuery(url, "include_link_count"), false);
      const inclMeta = parseIncludeMetadata(url);
      let output: any[] = includeContent ? results.map((n) => ({ ...n })) : results.map(toNoteIndex);
      // Tag-scope (vault#568): filter each surviving note's own `.tags` to
      // the in-scope subset. Deliberately applied to `output`, NOT `results`:
      // `results` still feeds `store.validateNoteAgainstSchemas` below (which
      // needs the FULL tag set to compute the status that then gets its own
      // scope scrub) and the graph-edge walk. Because `nodes` (graph format),
      // `enrichedOut`, and the cursor/plain envelopes are all derived from
      // `output`, this one call covers every shape this branch can return.
      // No-op unscoped.
      output = scrubNotesTagsByScope(output, tagScope.allowed, tagScope.raw);
      const expand = parseExpandParams(url, db, tagScope);
      if (expand && includeContent) {
        for (const n of output) expand.ctx.expanded.add(n.id);
        for (const n of output) {
          if (typeof n.content === "string") {
            n.content = expandContent(n.content, expand.ctx, expand.depth);
          }
        }
      }
      // Content range — per-note, post-expansion (see core/src/content-range.ts).
      if (contentRange.range && includeContent) {
        for (const n of output) applyContentRange(n, contentRange.range);
      }
      // vault#555 fix 3 — attach validation_status on reads too (mirrors
      // MCP query-notes). Additive, present only when a tag declares
      // `fields`. Runs BEFORE metadata filtering so it sees full metadata
      // regardless of `include_metadata`. Scrubbed for a tag-scoped caller
      // (vault#555 auth review) so an out-of-scope co-tag's schema shape
      // doesn't leak — `results` here is already scope-filtered, but a
      // surviving note may carry an out-of-scope co-tag whose schema would
      // otherwise appear in its validation_status. No-op when unscoped.
      {
        const statusById = new Map(
          results.map((n) => [
            n.id,
            scrubValidationStatusByScope(
              store.validateNoteAgainstSchemas({
                path: n.path,
                tags: n.tags,
                metadata: n.metadata as Record<string, unknown> | undefined,
              }, vis(db, tagScope)),
              tagScope.allowed,
              tagScope.raw,
            ),
          ]),
        );
        for (const n of output as any[]) {
          const status = statusById.get(n.id);
          if (status) n.validation_status = status;
        }
      }
      if (inclMeta !== undefined && inclMeta !== true) {
        output = output.map((n: any) => filterMetadata(n, inclMeta));
      }
      // Opt-in link degree (vault feedback #4). ONE batch count over all
      // result ids — NOT a per-note query — so the field stays O(2 index
      // scans) per request regardless of page size. Mutates `output` in
      // place; injected on the same objects the enrichment loop below
      // touches, the same way `links`/`attachments` are surfaced.
      // Ordering: this runs AFTER the filterMetadata pass above on purpose —
      // filterMetadata only touches the `metadata` key, so a linkCount
      // injected here survives. Don't casually swap the order; injecting
      // before filterMetadata would still survive today but couples the two
      // to filterMetadata's current narrow behavior.
      if (includeLinkCount) {
        const counts = linkOps.getLinkCounts(
          db,
          output.map((n: any) => n.id),
          parseLinkCountDirection(url),
          ambiguityVisibilityFor(db, tagScope),
        );
        for (const n of output) n.linkCount = counts.get(n.id) ?? 0;
      }

      // Graph format — reshape into { nodes, edges }
      if (parseQuery(url, "format") === "graph") {
        const resultIds = new Set(results.map((n) => n.id));
        const nodes = output.map((n: any) => ({ id: n.id, path: n.path ?? null, tags: n.tags ?? [] }));
        const edges: { source: string; target: string; relationship: string }[] = [];
        if (includeLinks) {
          const linksByNote = linkOps.getLinksHydratedForNotes(db, results.map((n) => n.id));
          for (const n of results) {
            for (const link of linksByNote.get(n.id) ?? []) {
              // Only include edges where source is this note and target is in the result set
              if (link.sourceId === n.id && resultIds.has(link.targetId)) {
                edges.push({ source: link.sourceId, target: link.targetId, relationship: link.relationship });
              }
            }
          }
        }
        // Envelope shape → warnings inline (same policy as the cursor
        // envelope below), plus the header via jsonWithWarnings.
        return jsonWithWarnings(
          { nodes, edges, ...(queryWarnings.length > 0 ? { warnings: queryWarnings } : {}) },
          queryWarnings,
        );
      }

      const withheldHeader = skillsAreHidden(db, tagScope) && queryAsksForSkills(db, queryOpts.tags);
      const maybeWithheld = (res: Response): Response => {
        if (!withheldHeader) return res;
        const h = new Headers(res.headers);
        h.set("X-Parachute-Skills-Withheld", "true");
        return new Response(res.body, { status: res.status, headers: h });
      };
      if (includeLinks || includeBrokenLinks || includeAmbiguousLinks || includeAttachments) {
        // Whole-page link hydration in a constant number of queries — the
        // per-note variant cost (1 link query + 1 summary query + N tag
        // queries) × page size. 2026-06-10 perf measurements.
        // T-655 D12: on a list page, `true` gives each record up to 5 links each way, without counts.
        const pageIds = output.map((n: any) => n.id as string);
        const pageView = linkViewFor(db, tagScope);
        const linksByNote: Map<string, unknown> | null = !includeLinks
          ? null
          : includeLinksForm.form === "grouped"
            ? listPageLinks(db, pageIds, pageView)
            : new Map(pageIds.map((id: string) => [id, linksForRecord(db, id, includeLinksForm, pageView)]));
        // Same batched-per-page shape as links (vault#555). No tag-scope
        // filtering needed — a broken-link `target` never resolved to a
        // note, so there's no neighbor identity to leak.
        const brokenLinksByNote = includeBrokenLinks
          ? getUnresolvedLinksForNotes(db, output.map((n: any) => n.id), ambiguityVisibilityFor(db, tagScope))
          : null;
        // Same again for the ambiguity twin (vault#581), same non-leak logic.
        const ambiguousLinksByNote = includeAmbiguousLinks
          ? getAmbiguousLinksForNotes(db, output.map((n: any) => n.id), ambiguityVisibilityFor(db, tagScope))
          : null;
        const includeDerived = parseIncludeDerived(url);
        const enrichedOut: any[] = [];
        for (const n of output) {
          const enriched: any = { ...n };
          if (linksByNote) enriched.links = linksByNote.get(n.id) ?? { out: [], in: [] };
          if (brokenLinksByNote) enriched.broken_links = brokenLinksByNote.get(n.id) ?? [];
          if (ambiguousLinksByNote) enriched.ambiguous_links = ambiguousLinksByNote.get(n.id) ?? [];
          if (includeAttachments) {
            enriched.attachments = filterAttachmentsForDisplay(await store.getAttachments(n.id), {
              includeDerived,
            });
          }
          enrichedOut.push(enriched);
        }
        // Cursor mode wraps the list in {notes, next_cursor} so an agent
        // loop can chain calls without tracking a watermark client-side.
        // Legacy callers (no `cursor` param) still get the flat array.
        // Warnings (vault#550): inline on the envelope, header either way
        // (see jsonWithWarnings).
        if (cursorMode) {
          return maybeWithheld(jsonWithWarnings(
            { notes: enrichedOut, next_cursor: nextCursor, ...(queryWarnings.length > 0 ? { warnings: queryWarnings } : {}) },
            queryWarnings,
          ));
        }
        return maybeWithheld(jsonWithWarnings(enrichedOut, queryWarnings));
      }

      if (cursorMode) {
        return maybeWithheld(jsonWithWarnings(
          { notes: output, next_cursor: nextCursor, ...(queryWarnings.length > 0 ? { warnings: queryWarnings } : {}) },
          queryWarnings,
        ));
      }
      return maybeWithheld(jsonWithWarnings(output, queryWarnings));
    }

    // POST /notes — create (single or batch)
    if (method === "POST") {
      const parsedBody = await parseJsonBody(req);
      if (!parsedBody.ok) return parsedBody.response;
      if (!CHECKED_BODY_REQUESTS.has(req)) {
        const obj = parsedBody.body as Record<string, unknown>;
        const unknownTop = unknownBodyKeysRefusal(obj, CREATE_NOTE_TOP_BODY_KEYS, {
          route: "POST /api/notes",
          aliases: BODY_ALIASES_CREATE_NOTE,
        });
        if (unknownTop) return unknownTop;
        if (Array.isArray(obj.notes)) {
          for (let i = 0; i < obj.notes.length; i++) {
            const item = obj.notes[i];
            if (item && typeof item === "object" && !Array.isArray(item)) {
              const unknownItem = unknownBodyKeysRefusal(item as Record<string, unknown>, CREATE_NOTE_ITEM_BODY_KEYS, {
                route: "POST /api/notes",
                aliases: BODY_ALIASES_CREATE_NOTE,
                fieldPrefix: `notes[${i}].`,
              });
              if (unknownItem) return unknownItem;
            }
          }
        }
      }
      const badShape = writeShapeRefusal(parsedBody.body, "create");
      if (badShape) return badShape;
      // T-318 §8a: `types` land in the one membership store with the tags.
      const folded = foldRestTypes(store.db, req, parsedBody.body, "create", tagScope.raw === null ? null : (t) => tagVisibleInScope(t, tagScope.allowed, tagScope.raw), false, writeCtx.member === true);
      if (folded instanceof Response) return folded;
      const body = folded as any;
      // `notes` (when present) must actually be an array — otherwise
      // `items` below iterates whatever `body.notes` happens to be (e.g. a
      // STRING iterates as one-character items), silently creating a batch
      // of blank notes (LB7b).
      if (body.notes !== undefined && !Array.isArray(body.notes)) {
        return json(
          {
            error: "notes must be an array",
            error_type: "invalid_request",
            field: "notes",
            hint: 'pass { "notes": [...] } for a batch, or a single note object with no `notes` key',
          },
          400,
        );
      }
      const items: any[] = body.notes ?? [body];
      // Every batch item must itself be a plain object — a primitive/array
      // entry would otherwise read as an all-`undefined` note (LB7b).
      for (const item of items) {
        if (item === null || typeof item !== "object" || Array.isArray(item)) {
          return json(
            {
              error: "each note must be a JSON object",
              error_type: "invalid_request",
              hint: 'each entry in "notes" (or the top-level body, for a single-note POST) must be an object, e.g. {"content": "..."}',
            },
            400,
          );
        }
      }

      // T-797 M2: an `if_exists` the vault doesn't know (`skip`, `overwrite`) used to fall back to `error` in silence.
      for (let i = 0; i < items.length; i++) {
        const ie = items[i].if_exists;
        if (ie !== undefined && ie !== null && !IF_EXISTS_VALUES.includes(ie)) {
          const near = typeof ie === "string" ? IF_EXISTS_ALIASES[ie.toLowerCase()] : undefined;
          return json(
            {
              error: `if_exists takes ${IF_EXISTS_VALUES.join(", ")}; got ${JSON.stringify(ie)}.${near ? ` Did you mean \`${near}\`?` : ""} Nothing was written.`,
              error_type: "invalid_request",
              field: "if_exists",
              ...(body.notes === undefined ? {} : { index: i }),
              got: ie,
              valid: IF_EXISTS_VALUES,
              ...(near ? { did_you_mean: near } : {}),
              hint: "if_exists: error (the default: 409 when the path is taken), ignore (keep the record as it is), update (merge into it) or replace (overwrite it)",
            },
            400,
          );
        }
      }

      // T-655 B1, B5: refuse a link the vault won't add before anything is written.
      for (let i = 0; i < items.length; i++) {
        const refused = linkEntriesRefusal(items[i].links, "links", body.notes === undefined ? undefined : i)
          ?? fieldLinkRefusal(db, null, [...(items[i].tags ?? []), ...(items[i].types ?? [])].filter((t: unknown): t is string => typeof t === "string"), items[i].links, "links", tagScope, body.notes === undefined ? undefined : i);
        if (refused) return refused;
      }

      // Batch cap (#213): refuse oversized batches before doing any work. 500
      // is the cap (Benjamin's number) — tighter blast radius than 1000 for
      // the runaway-client case that flooded a deployment with 7,453 notes.
      if (items.length > MAX_BATCH_SIZE) {
        return json(
          {
            error_type: "batch_too_large",
            error: "BatchTooLarge",
            message: `max ${MAX_BATCH_SIZE} notes per request, got ${items.length}`,
            limit: MAX_BATCH_SIZE,
          },
          413,
        );
      }

      // Tag-scope pre-validation: every new note in the batch must carry at
      // least one tag inside the token's allowlist. Reject the whole request
      // before any DB write so a tag-scoped token can't accidentally land a
      // partial batch with an in-scope prefix.
      if (tagScope.allowed) {
        for (let i = 0; i < items.length; i++) {
          if (!tagsWithinScope(items[i]?.tags, tagScope.allowed, tagScope.raw)) {
            return tagScopeForbidden(tagScope.raw ?? []);
          }
        }
      }
      // Then the folders (S15), before any id or path is looked up.
      const folders = scopeFolders(tagScope.allowed);
      try {
        for (const item of items) assertNewPathInFolders(folders, item.path);
      } catch (e) {
        if (e instanceof NotGrantedError) return notGrantedResponse(e);
        throw e;
      }

      // T-679: a device may choose a record's `id` (a ULID) and `created_at`, so a queued create sent twice can
      // never make two records. Malformed ones are refused (400); an id a record (or the history of a deleted one)
      // already has, or one repeated within this batch, is a 409 before anything is written. A race past this check
      // meets the same 409 from the store's own check.
      {
        const seenIds = new Set<string>();
        for (let i = 0; i < items.length; i++) {
          const refused = createFieldsRefusal(items[i], body.notes === undefined ? undefined : i);
          if (refused) return refused;
          const item = items[i];
          const id = item.id as string | undefined;
          if (id === undefined) continue;
          if (seenIds.has(id)) return createFieldResponse(new IdConflictError(id))!;
          seenIds.add(id);
          // An upsert resent with its own id and path finds its record by path (`if_exists` answers it, below).
          const upsert = item.if_exists === "ignore" || item.if_exists === "update" || item.if_exists === "replace";
          // Only for a record this caller sees: for a hidden one the answer stays id_conflict wherever it is, so a
          // scoped key can't test paths against an id it holds.
          const atPath = upsert && typeof item.path === "string" ? normalizePath(item.path) : null;
          const holder = getNote(db, id);
          // The same lookup the if_exists branch makes below (COLLATE NOCASE, the extension).
          const holdsPath = holder !== null && atPath !== null && getNoteByPath(db, atPath, String(item.extension ?? "md"))?.id === id;
          if (holder && holdsPath && noteVisibleWithSkillsPin(db, holder, tagScope.allowed, tagScope.raw, tagScope.skillsPin)) continue;
          if (holder || countNoteVersions(db, id) > 0) return createFieldResponse(new IdConflictError(id))!;
        }
      }

      const created: Note[] = [];
      // Structured `links` are resolved in a second pass, after every note
      // in this batch has been created (vault#555) — resolving inline (the
      // old behavior) meant a link from item 0 to item 1's path silently
      // dropped, since item 1 didn't exist yet at the moment item 0's links
      // were processed. Mirrors the MCP create-note fix exactly (both
      // layers share `resolveOrQueueLink` from core/wikilinks.ts).
      const pendingLinks: { sourceId: string; links: { target: string; relationship: string; metadata?: Record<string, unknown> }[] }[] = [];
      const linkWarningsByNote = new Map<string, QueryWarning[]>();
      const pushLinkWarning = (noteId: string, warning: QueryWarning): void => {
        const list = linkWarningsByNote.get(noteId) ?? [];
        list.push(warning);
        linkWarningsByNote.set(noteId, list);
      };
      // Content wikilinks whose note+content pair needs an `unresolved_link`/
      // `ambiguous_link` warning check (vault#570) — deferred to the same
      // second pass as `pendingLinks` for the same forward-ref-within-batch
      // reason (a content `[[wikilink]]` to a batch sibling created later
      // resolves via the pending-wikilink backfill by the time this runs).
      const contentWikilinkNotes: { noteId: string; content: string }[] = [];
      // `if_exists` bookkeeping (vault#555) — mirrors core/src/mcp.ts's
      // create-note tool exactly (same contract, independent REST-layer
      // reimplementation sharing the same core primitives). See that file's
      // doc comments for the full rationale.
      const existedMap = new Map<string, boolean>();
      const noMutateIds = new Set<string>();
      const recordExistedBranch = (resultNote: Note, noMutate: boolean): void => {
        existedMap.set(resultNote.id, true);
        if (noMutate) noMutateIds.add(resultNote.id);
        created.push(resultNote);
      };
      const applyExistingNote = async (
        item: any,
        existingNote: Note,
        mode: "ignore" | "update" | "replace",
      ): Promise<{ note: Note; noMutate: boolean }> => {
        // CRITICAL scope guard (vault#555 auth-review must-fix): `existingNote`
        // was resolved VAULT-WIDE by path (store.getNoteByPath) at BOTH call
        // sites below (proactive + race-backstop). The batch's incoming-tag
        // pre-validation guards only each item's OWN tags — NOT this resolved
        // note — so without this a token scoped to `public` could READ (ignore)
        // or OVERWRITE (update/replace) a note carrying only an out-of-scope
        // tag `secret` just by naming its path. When the note is outside the
        // caller's tag scope, treat it as a path conflict — the path is taken,
        // but invisible to this caller — throwing BEFORE any read/mutation so
        // we never expose content or write. `noteWithinTagScope` is a no-op for
        // unscoped tokens (tagScope.raw === null → always true). The throw
        // propagates to runBatch's PATH_CONFLICT catch → 409 path_conflict,
        // byte-identical to a genuine conflict (leaks nothing about WHY).
        if (!noteVisibleWithSkillsPin(db, existingNote, tagScope.allowed, tagScope.raw, tagScope.skillsPin)) {
          throw new PathConflictError(existingNote.path ?? "");
        }
        // T-679: a create that chose its id answers only for that record. The path held by another record is a path
        // conflict, never that record handed back under an id the caller will go on to name.
        if (item.id !== undefined && existingNote.id !== item.id) throw new PathConflictError(existingNote.path ?? "");
        if (mode === "ignore") {
          return { note: existingNote, noMutate: true };
        }
        const incomingTags: string[] = item.tags ?? [];
        const projectedTags = new Set<string>([...(existingNote.tags ?? []), ...incomingTags]);
        const updates: { content?: string; metadata?: Record<string, unknown> } = {};
        if (mode === "update") {
          if (item.content !== undefined) updates.content = item.content;
          if (item.metadata !== undefined) {
            const incomingMeta = flattenLegacyThemeWrite([...projectedTags], item.metadata, { forMerge: true })!;
            updates.metadata = mergeMetadata(
              existingNote.metadata as Record<string, unknown> | null | undefined,
              incomingMeta,
            );
          }
        } else {
          // "replace" — PUT semantics: content/metadata become exactly this
          // payload (empty default when omitted), never merged.
          updates.content = item.content ?? "";
          updates.metadata = flattenLegacyThemeWrite([...projectedTags], item.metadata ?? {}, { forMerge: false }) ?? {};
        }

        const projectedMetadata = updates.metadata ?? ((existingNote.metadata as Record<string, unknown>) ?? {});
        gateStrictWrite(store, host, writeCtx, { path: existingNote.path, tags: [...projectedTags], metadata: projectedMetadata, defaultTags: incomingTags, wasPublished: (existingNote.metadata as Record<string, unknown> | undefined)?.published === true, wasTags: existingNote.tags }, tagScope);

        // vault#555 fix 2 (W8 fix-2 bug class, generalist must-fix): gate the
        // core UPDATE on the tag/link mutation too, not just `updates` — a
        // tags-only/links-only "update" leaves `updates` empty, and skipping
        // store.updateNote would freeze `updated_at` even though store.tagNote
        // genuinely mutates the note (breaking cursor polling + updated_at
        // sync). Mirrors the update-note/PATCH hasTagMutation||hasLinkMutation
        // gate. "replace" always sets content+metadata, so it was unaffected.
        const hasLinkMutation = item.links !== undefined;
        let result: Note = existingNote;
        store.assertTypeChangeKeepsHistory(existingNote.id, { add: incomingTags, newTypes: PENDING_TYPES.get(req)?.names }, { skillAuthority: callerSkillAuthority, standing: writeCtx.standing });
        if (Object.keys(updates).length > 0 || incomingTags.length > 0 || hasLinkMutation) {
          result = await store.updateNote(existingNote.id, {
            ...updates,
            ...linkOptFor(db, host, tagScope),
            actor: writeCtx.actor,
            via: writeCtx.via,
            skillAuthority: callerSkillAuthority,
            standing: writeCtx.standing,
          });
        }

        // Content-wikilink warnings (vault#570) — this branch's content
        // update (if any) already ran `syncWikilinks` inside
        // `store.updateNote` above; queue for the shared second-pass
        // classification below.
        if (updates.content !== undefined) {
          contentWikilinkNotes.push({ noteId: result.id, content: updates.content });
        }

        if (incomingTags.length > 0) {
          await store.tagNote(result.id, incomingTags, { newTypes: PENDING_TYPES.get(req)?.names, skillAuthority: callerSkillAuthority, standing: writeCtx.standing });
          // Redundant with the outer batch loop's applySchemaDefaults (this
          // note isn't in `noMutateIds` — only "ignore" hits are), but harmless
          // (idempotent) — kept so the update/replace branch is self-contained.
          await applySchemaDefaults(store, db, [result.id], incomingTags, callerSkillAuthority);
        }

        if (item.links) {
          pendingLinks.push({ sourceId: result.id, links: item.links as { target: string; relationship: string }[] });
        }

        return { note: (await store.getNote(result.id)) ?? result, noMutate: false };
      };

      // Wrap multi-item batches in a SQLite transaction so a mid-batch
      // failure (path conflict, etc.) rolls back every prior insert. Without
      // this, callers got half-applied batches where the prefix landed and
      // the offending entry surfaced the 409 — see #236. Single-item posts
      // are already atomic at the store layer and skip the wrap so they
      // don't collide with concurrent single-item callers on the shared
      // bun:sqlite connection. A caught PATH_CONFLICT (the if_exists race
      // backstop below) does NOT roll back the transaction — only a throw
      // that escapes `runBatch` does (see core/src/txn.ts).
      const batched = items.length > 1;
      const runBatch = async (): Promise<void> => {
        for (const item of items) {
          // Validate extension before reaching the Store (vault#328).
          // Thrown inside the batch transaction — rolls the batch back,
          // same shape as the path-conflict path.
          const extension = item.extension !== undefined
            ? validateExtension(item.extension)
            : undefined;
          // Reject NUL / `..` paths at the write surface (vault#589 / FIX 2).
          // Same batch-transaction throw semantics as extension validation.
          validatePath(item.path);
          const effectiveExtension = extension ?? "md";
          const ifExists: string = item.if_exists ?? "error";
          const upsertMode = ifExists === "ignore" || ifExists === "update" || ifExists === "replace";
          // T-668: a notification is placed by the engine (Notifications/<for>/<source>/<name>), so its `if_exists`
          // looks there; only "ignore" applies, and only to the same person's notification.
          const notice = notificationCreatePlan(item, ifExists, writeCtx?.standing);
          if (notice) {
            item.path = notice.path;
            assertNewPathInFolders(folders, item.path);
          }
          const sameNotice = (n: Note): Note => {
            if (notice && !notice.matches(n)) throw new PathConflictError(n.path ?? "");
            return n;
          };

          // Proactive existence check (vault#555) — only possible with a
          // path. Handles the common, non-racing case cleanly: skips the
          // raw-item strict gate below (it would validate the wrong shape —
          // see `applyExistingNote`) and goes straight to the collision
          // branch. The catch below is the backstop for a true race.
          let existingNote: Note | null = null;
          if (upsertMode && item.path) {
            const normalized = normalizePath(item.path);
            existingNote = normalized ? await store.getNoteByPath(normalized, effectiveExtension) : null;
          }
          if (existingNote) {
            sameNotice(existingNote);
            const { note: resultNote, noMutate } = await applyExistingNote(item, existingNote, ifExists as "ignore" | "update" | "replace");
            recordExistedBranch(resultNote, noMutate);
            continue;
          }

          const createMeta = flattenLegacyThemeWrite(item.tags, item.metadata, { forMerge: false });
          // Strict-schema gate (vault#299) — reject before any write so a
          // mid-batch violation rolls back the batch transaction.
          gateStrictWrite(store, host, writeCtx, {
            path: item.path,
            tags: item.tags,
            metadata: createMeta,
            defaultTags: item.tags,
          }, tagScope);
          let note: Note;
          try {
            note = await store.createNote(item.content ?? "", {
              ...linkOptFor(db, host, tagScope),
              id: item.id,
              path: item.path,
              tags: item.tags,
              newTypes: PENDING_TYPES.get(req)?.names,
              metadata: createMeta,
              created_at: item.created_at,
              ...(extension !== undefined ? { extension } : {}),
              // Write-attribution (vault#298) — REST batch create.
              actor: writeCtx.actor,
              via: writeCtx.via,
              skillAuthority: callerSkillAuthority,
              standing: writeCtx.standing,
            });
          } catch (err: any) {
            // Race backstop (vault#555): a concurrent writer's INSERT
            // committed between our proactive check and this one.
            // Re-resolve the now-existing row and fall through to the SAME
            // branch a proactive hit would have taken.
            if (upsertMode && err?.code === "PATH_CONFLICT") {
              const winner = await store.getNoteByPath(err.path, effectiveExtension);
              if (winner) {
                sameNotice(winner);
                const { note: resultNote, noMutate } = await applyExistingNote(item, winner, ifExists as "ignore" | "update" | "replace");
                recordExistedBranch(resultNote, noMutate);
                continue;
              }
            }
            throw err;
          }

          if (upsertMode) existedMap.set(note.id, false);

          if (item.links) {
            pendingLinks.push({ sourceId: note.id, links: item.links as { target: string; relationship: string }[] });
          }

          // Content-wikilink warnings (vault#570) — `store.createNote` above
          // already ran `syncWikilinks` (gated on `content` truthy, same
          // condition here); queue for the shared second-pass classification.
          if (item.content) {
            contentWikilinkNotes.push({ noteId: note.id, content: item.content });
          }

          created.push((await store.getNote(note.id)) ?? note);
        }

        // --- Resolve structured links (vault#555) ---
        // Same semantics as [[wikilinks]]: ID or path/title match, tried now
        // that every sibling note in this batch exists. A target that still
        // doesn't resolve is queued for lazy resolution (backfills
        // automatically when a matching note is created later) and surfaces
        // an `unresolved_link` warning naming the target. A target that
        // matched ≥2 notes (vault#570) is neither linked nor queued —
        // surfaces a distinct `ambiguous_link` warning instead. Never silent.
        for (const { sourceId, links } of pendingLinks) {
          for (const link of links) {
            const outcome = await store.addLink(sourceId, link, linkOptFor(db, host, tagScope));
            if (outcome.status === "ambiguous") {
              pushLinkWarning(sourceId, ambiguousLinkWarning(link.target!, link.relationship, outcome.candidates.length));
            } else if (outcome.status === "queued") {
              pushLinkWarning(sourceId, unresolvedLinkWarning(link.target!, link.relationship));
            }
          }
        }

        // --- Content-wikilink warnings (vault#570) ---
        // Same forward-ref-aware timing as the structured-links pass above.
        for (const { noteId, content } of contentWikilinkNotes) {
          for (const warning of getContentWikilinkWarnings(db, noteId, content, linkOptFor(db, host, tagScope).linkVisible)) {
            pushLinkWarning(noteId, warning);
          }
        }
      };
      const rawIfSkillsRev = body.if_skills_rev ?? url.searchParams.get("if_skills_rev") ?? undefined;
      if (rawIfSkillsRev !== undefined && !isValidIfSkillsRev(rawIfSkillsRev)) return invalidIfSkillsRevResponse();
      const ifSkillsRev = rawIfSkillsRev as string | undefined;
      const hideSkills = skillsAreHidden(db, tagScope);
      if (ifSkillsRev !== undefined && hideSkills) {
        return conflictResponse(new SkillsConflictError(ifSkillsRev))!;
      }
      const skillTypesBeforeCreate = skillTypeNames(db);
      // An upsert onto an existing skill's path changes that skill even when the item names no skill type.
      const overwritesSkill = (it: any): boolean => {
        if ((it?.if_exists !== "update" && it?.if_exists !== "replace") || typeof it?.path !== "string") return false;
        const normalized = normalizePath(it.path);
        const existing = normalized ? getNoteByPath(db, normalized, (it.extension as string | undefined) ?? "md") : null;
        return existing !== null && isSkillTags(existing.tags, skillTypesBeforeCreate);
      };
      const mayTouchSkillCreate =
        ifSkillsRev !== undefined || items.some((it: any) => isSkillTags(it?.tags, skillTypesBeforeCreate) || overwritesSkill(it));
      let skillsRevBeforeCreate: string | null = null;
      let skillsRevAfterCreate: string | null = null;
      let mutatedIds = new Set<string>();
      const runCreateAll = async () => {
        if (ifSkillsRev !== undefined) {
          const cur = computeSkillsRev(db);
          skillsRevBeforeCreate = cur;
          if (cur !== ifSkillsRev) throw new SkillsConflictError(ifSkillsRev, cur);
        } else if (mayTouchSkillCreate && !hideSkills) {
          skillsRevBeforeCreate = computeSkillsRev(db);
        }
        await runBatch();
        // Apply tag schema defaults, then re-read the notes whose metadata was
        // actually default-filled so the response reflects the final on-disk
        // state (the `created` entries were read before `applySchemaDefaults`
        // ran). Mirrors the MCP create-note path (vault#316). Batched re-read
        // (`getNotes` = one `WHERE id IN (...)`), skipped when no defaults
        // applied so the common no-defaults path adds zero extra reads.
        mutatedIds = new Set<string>();
        for (const note of created) {
          // "ignore" hits (vault#555) promise ZERO mutation, including
          // schema-default backfill of a since-added default the existing
          // note predates — skip them entirely.
          if (noMutateIds.has(note.id)) continue;
          // A scoped session's update of an existing note applied the defaults of
          // the tags it brought (checked, in the existing-note branch); it never
          // backfills defaults of the note's other tags, hidden ones included.
          if (tagScope.raw !== null && existedMap.get(note.id) === true) continue;
          if (note.tags?.length) {
            for (const id of await applySchemaDefaults(store, db, [note.id], note.tags, callerSkillAuthority)) {
              mutatedIds.add(id);
            }
          }
        }
        if (ifSkillsRev !== undefined || (mayTouchSkillCreate && !hideSkills)) {
          skillsRevAfterCreate = computeSkillsRev(db);
        }
      };
      try {
        await (mayTouchSkillCreate ? withSerializedAsyncTxn(db, runCreateAll) : batched ? transactionAsync(db, runCreateAll) : runCreateAll());
      } catch (e: any) {
        if (e && (e.code === "SKILLS_CHANGED" || e.code === "NOT_GRANTED")) return conflictResponse(e)!;
        const idRefusal = createFieldResponse(e);
        if (idRefusal) return idRefusal;
        // T-476 / T-685: a write key making a skill or applet (core skills.ts) — the same 403 as an update's (conflictResponse).
        if (e && e.code === "SKILL_NEEDS_ADMIN") {
          return json({ error: "Forbidden", error_type: "skill_needs_admin", message: e.message, hint: e.hint }, 403);
        }
        if (e && e.code === "APPLET_NEEDS_ADMIN") {
          return json({ error: "Forbidden", error_type: "applet_needs_admin", message: e.message, hint: e.hint }, 403);
        }
        // Duck-type for module-boundary robustness (matches the PATCH branch).
        if (e && e.code === "PATH_CONFLICT") {
          return json(
            {
              error_type: "path_conflict",
              error: "path_conflict",
              path: e.path,
              message: e.message,
              // T-797 M2: the upsert is the usual fix, so the hint names it.
              hint: "pass a different `path`, omit it to let the vault assign one, or pass `if_exists`: ignore (keep the record), update (merge into it) or replace (overwrite it)",
            },
            409,
          );
        }
        // Strict-schema rejection (vault#299 Part A) on create — 422.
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
        throw e;
      }

      const refreshed =
        mutatedIds.size === 0
          ? created
          : (() => {
              const byId = new Map(getNotes(db, [...mutatedIds]).map((n) => [n.id, n]));
              return created.map((n) => byId.get(n.id) ?? n);
            })();

      // Attach `validation_status` so HTTP create-note matches the MCP
      // surface (vault#287). `attachValidationStatus` returns the note
      // unchanged when no tag declares fields, so vaults without any tag
      // schemas see no behavior change. Fold in any `unresolved_link`
      // warnings (vault#555) — additive, present only when this note's
      // `links` had a target that didn't resolve. `existed` (vault#555) is
      // attached ONLY for items whose `if_exists` actually engaged — the
      // default "error" path's response shape is untouched.
      const final = refreshed.map((n) => {
        const validated = attachValidationStatus(store, db, n, buildNoteVisibility(db, tagScope.allowed, tagScope.raw, tagScope.skillsPin));
        // An applet the app can't run (or runs wrong) says so, as on MCP (T-721, applet-record.ts appletWarning): a
        // warning, never a refusal. Not for a record `if_exists: "ignore"` left as it was: this call wrote nothing.
        const applet = noMutateIds.has(n.id) ? null : restAppletWarning(n, tagScope);
        const warnings = [...narrowWriteWarnings(db, linkWarningsByNote.get(n.id) ?? [], tagScope), ...(applet ? [applet] : [])];
        const existed = existedMap.get(n.id);
        let out: any = validated;
        if (warnings.length > 0) out = { ...out, warnings };
        if (existed !== undefined) out = { ...out, existed };
        // Tag-scope (vault#568): a create response echoes the STORED note,
        // and under `if_exists: ignore|update|replace` that's a note that
        // already existed with tags this token never supplied. Without the
        // scrub a scoped caller could recover any co-tagged note's full tag
        // set through the write door. Same treatment on the validation_status
        // this response carries — the #555 scrub was only wired to the read
        // paths, so the write door still named out-of-scope schemas.
        out = scrubNoteTagsByScope(out, tagScope.allowed, tagScope.raw);
        if (out.validation_status) {
          const vs = scrubValidationStatusByScope(out.validation_status, tagScope.allowed, tagScope.raw);
          if (vs === undefined) { const { validation_status: _d, ...rest } = out; out = rest; }
          else out = { ...out, validation_status: vs };
        }
        return out;
      });

      const includeSkillsRevAfter =
        !hideSkills &&
        skillsRevAfterCreate !== null &&
        (ifSkillsRev !== undefined ||
          skillsRevAfterCreate !== skillsRevBeforeCreate ||
          refreshed.some((n) => isSkillTags(n.tags, skillTypeNames(db))));
      const skillsHeaders = includeSkillsRevAfter ? { "X-Parachute-Skills-Rev-After": skillsRevAfterCreate! } : undefined;

      // Batch summary (vault#555) — compact shape instead of N full note
      // objects. Batch-only (a `notes` array); `summary` is ignored on a
      // single-note POST. Mirrors the MCP create-note tool exactly.
      if (body.notes && body.summary === true) {
        return Response.json(
          {
            created: final.filter((n: any) => n.existed !== true).length,
            ids: final.map((n: any) => n.id),
            // Reserved for future partial-batch-failure reporting — a batch
            // create is all-or-nothing today, so this is always empty.
            failed: [] as unknown[],
            ...(includeSkillsRevAfter ? { skills_rev_after: skillsRevAfterCreate } : {}),
          },
          { status: 201, headers: skillsHeaders },
        );
      }

      const payload = body.notes
        ? final
        : includeSkillsRevAfter && final[0]
          ? { ...final[0], skills_rev_after: skillsRevAfterCreate }
          : final[0];
      return Response.json(payload, { status: 201, headers: skillsHeaders });
    }

    return json({ error: "Method not allowed", error_type: "method_not_allowed" }, 405);
  }

  // ---- Note-level routes (/notes/:idOrPath[/attachments]) ----
  const idMatch = subpath.match(/^\/([^/]+)(\/.*)?$/);
  if (!idMatch) return json({ error: "Not found", error_type: "not_found" }, 404);

  const idOrPath = decodeURIComponent(idMatch[1]!);
  const sub = idMatch[2] ?? "";

  // Attachments sub-routes (keep as-is — Daily needs them)
  if (sub === "/attachments") {
    if (method === "POST") {
      const note = await resolveNote(store, idOrPath, scopeVisible);
      if (!note) return json({ error: "Not found", error_type: "not_found" }, 404);
      if (!noteVisibleWithSkillsPin(db, note, tagScope.allowed, tagScope.raw, tagScope.skillsPin)) {
        return json({ error: "Not found", error_type: "not_found" }, 404);
      }
      const parsedBody = await parseJsonBody(req);
      if (!parsedBody.ok) return parsedBody.response;
      const unknownAttachKey = unknownBodyKeysRefusal(parsedBody.body as Record<string, unknown>, ATTACH_NOTE_BODY_KEYS, {
        route: "POST /api/notes/:id/attachments",
        aliases: BODY_ALIASES_ATTACH,
      });
      if (unknownAttachKey) return unknownAttachKey;
      const body = parsedBody.body as {
        path: string;
        mimeType: string;
        transcribe?: boolean;
        transcription?: unknown;
        segment_index?: unknown;
        original_name?: unknown;
        name?: unknown;
        size?: unknown;
        width?: unknown;
        height?: unknown;
        duration_ms?: unknown;
      };
      if (!body.path || !body.mimeType) {
        return json(
          { error: "path and mimeType are required", error_type: "missing_required_field", hint: "pass both `path` and `mimeType`" },
          400,
        );
      }
      if (typeof body.path !== "string") {
        return json({ error: "path must be a string", error_type: "invalid_request", field: "path" }, 400);
      }
      // T-685 P2: reject NUL bytes and C0/DEL control characters in attachment `path` (matching POST /api/records).
      if (/[\u0000-\u001f\u007f]/.test(body.path)) {
        const reason = body.path.includes("\0") ? "contains a NUL byte" : "contains a control character";
        return json(
          {
            error: `Invalid path: ${reason}`,
            error_type: "invalid_path",
            field: "path",
            reason,
          },
          400,
        );
      }
      if (body.original_name !== undefined && body.original_name !== null && typeof body.original_name !== "string") {
        return json(
          { error: "original_name must be a string", error_type: "invalid_request", field: "original_name", hint: "the file's name as uploaded, e.g. \"budget.pdf\"" },
          400,
        );
      }
      const parsedTxOpts = parseTranscriptionAttachOptions(body.transcription);
      if (!parsedTxOpts.ok) {
        return json(
          { error: parsedTxOpts.message, error_type: "invalid_request", field: parsedTxOpts.field },
          400,
        );
      }
      const diarizeHint = parsedTxOpts.diarize;
      // T-684 0.5: a path that would leave the assets folder is never stored, and one inside it is stored in its one
      // spelling (`/a/./b.png` as `a/b.png`), since which rows still hold a file is decided by comparing paths.
      if (host.attachments?.confinePath) {
        const canonical = host.attachments.confinePath(body.path);
        if (!canonical) return json({ error: "Invalid path", error_type: "invalid_path", field: "path" }, 400);
        body.path = canonical;
      }
      // T-684 0.1: an attachment row makes its file readable to whoever sees the record, so a key held to a tag scope
      // or a skills pin may attach only a file it could already read (one on a record it sees) or one just uploaded
      // (the upload path shape, at most an hour old, on disk). Anything else answers as a missing note does, so the
      // refusal says nothing about files it can't see. An unscoped key reads every file already (GET /api/storage),
      // so it keeps attaching any path, as old clients that attach long after uploading do.
      const attachRestricted = tagScope.raw !== null || Boolean(tagScope.skillsPin);
      // A skill or applet the caller may not change answers 403, whatever the path (T-641 K0 / T-685), and here, so
      // the path check below is never skipped on the strength of a refusal that comes later.
      if (attachRestricted && !allowsSkillWrite(callerSkillAuthority)) {
        if (isSkillTags(note.tags, skillTypeNames(db))) {
          throw new SkillWriteError("add an attachment to a skill");
        }
        if (hasAppletType(note.tags)) {
          if (tagScope.raw !== null) {
            throw new BuiltinRecordError(
              "A tag-scoped key cannot write this record: it is a Parachute app record, and those need an unscoped key.",
              { error_type: "builtin_class_forbidden", status: 403 },
            );
          }
          throw new AppletWriteError("add an attachment to an applet");
        }
      }
      if (attachRestricted) {
        const allowed = host.attachments?.mayAttachPath
          ? await host.attachments.mayAttachPath(body.path, (owner) =>
              noteVisibleWithSkillsPin(db, owner, tagScope.allowed, tagScope.raw, tagScope.skillsPin),
            )
          : false;
        if (!allowed) {
          return json({
            error: "Not found",
            error_type: "not_found",
            field: "path",
            hint: "attach the `path` POST /api/storage/upload returned, within an hour of the upload",
          }, 404);
        }
      }
      // T-684 0.3: what the file is, as the ticket path records it: the name it came with, its size (the file's own
      // when it is on disk) and, for media, its dimensions and length. A malformed value is left out, as
      // segment_index is: the attachment still links.
      const fileMeta = await attachmentFileMeta(body, host);

      // Decide whether to enqueue this attachment for transcription. Two paths:
      //
      // - **Explicit caller opt-in (legacy path, Lens flow):** `transcribe: true`
      //   on the POST. The note already has a `_Transcript pending._` stub the
      //   worker replaces on success — `transcribe_origin: "legacy"` preserves
      //   the stub-patching behavior.
      // - **Auto-transcribe (vault#353):** mime-type is `audio/*` AND the
      //   operator has flipped `auto_transcribe.enabled = true` AND scribe is
      //   reachable. The caller didn't opt in explicitly; we infer from the
      //   audio mime-type. `transcribe_origin: "auto"` tells the worker to
      //   materialize a `<attachment-path>.transcript.md` note on completion.
      //
      // Explicit `transcribe: true` wins — if the caller asked, we honor that
      // regardless of the auto-transcribe toggle (back-compat).
      const explicitOptIn = body.transcribe === true;
      // Explicit opt-OUT. `transcribe: false` is a caller saying no, and it is
      // NOT the same as saying nothing. The app's `voice-capture-plan.ts` sets
      // it from the capture's transcribe toggle ("every link sends
      // `transcribe: false`"), so a "no" arrives as a "no" and auto-transcribe
      // is never consulted. Absent still means absent: old app builds and any
      // caller with genuinely no opinion are unchanged.
      const explicitOptOut = body.transcribe === false;
      // T-701 Slice C1 (B12): apply the same three-answer readiness gate
      // (`ready` / `starting` / `unavailable` | `engine_broken`) to BOTH
      // explicit `transcribe: true` (Capture / Lens) AND auto-transcribe.
      // Explicit `transcribe: true` still overrides the auto-transcribe policy
      // toggle, while explicit `transcribe: false` skips transcription silently.
      // The host's `autoTranscribe.decide` makes that call; the box's reads THIS
      // vault's `auto_transcribe.enabled` (vault.yaml) first, then the global
      // toggle (per-vault → global → true).
      const transcribeArg = explicitOptIn ? true : explicitOptOut ? false : undefined;
      const decision: AttachmentTranscriptionDecision = host.autoTranscribe?.decide
        ? host.autoTranscribe.decide({ mimeType: body.mimeType, transcribe: transcribeArg })
        : explicitOptOut
          ? { action: "skip" }
          : explicitOptIn
            ? { action: "enqueue", origin: "legacy" }
            : host.autoTranscribe?.shouldAutoTranscribe?.(body.mimeType)
              ? { action: "enqueue", origin: "auto" }
              : { action: "skip" };
      // Per-segment slots (voice W2, cloud twin: workers/vault/src/rest/notes.ts
      // ~791-800): an optional `segment_index` (integer >= 0) lets one recording
      // split across several attachments on ONE note, each resolving into its
      // own `(part N)` marker (N = segment_index + 1, see transcription-worker.ts
      // markersFor). A malformed value is silently ignored — the attachment
      // still links, it just falls back to the bare, un-segmented markers.
      const segIdx = body.segment_index;
      const validSegment = typeof segIdx === "number" && Number.isInteger(segIdx) && segIdx >= 0;
      const diarizeMeta =
        diarizeHint === true
          ? { transcribe_diarize: "wanted" as const }
          : diarizeHint === false
            ? { transcribe_diarize: "off" as const }
            : diarizeHint === "auto"
              ? { transcribe_diarize: "auto" as const }
            : {};
      const transcribeMeta = decision.action === "enqueue"
        ? {
            transcribe_status: "pending" as const,
            transcribe_requested_at: new Date().toISOString(),
            transcribe_origin: decision.origin,
            ...diarizeMeta,
            ...(callerSkillAuthority === "caller-may" ? { transcribe_skill_authority: "caller-may" as const } : {}),
            ...(validSegment ? { segment_index: segIdx } : {}),
          }
        : decision.action === "fail"
          ? {
              transcribe_status: "failed" as const,
              transcribe_error_code: decision.code,
              transcribe_error: decision.reason,
              transcribe_requested_at: new Date().toISOString(),
              transcribe_origin: decision.origin,
              ...diarizeMeta,
              ...(validSegment ? { segment_index: segIdx } : {}),
            }
          : undefined;
      if (decision.action === "fail") host.autoTranscribe?.onRefused?.(decision.reason);
      const attMeta = transcribeMeta || Object.keys(fileMeta).length > 0 ? { ...fileMeta, ...transcribeMeta } : undefined;

      const rawAttIfSkillsRev = (body as any).if_skills_rev ?? url.searchParams.get("if_skills_rev") ?? undefined;
      if (rawAttIfSkillsRev !== undefined && !isValidIfSkillsRev(rawAttIfSkillsRev)) return invalidIfSkillsRevResponse();
      const attIfSkillsRev = rawAttIfSkillsRev as string | undefined;
      const attHideSkills = skillsAreHidden(db, tagScope);
      if (attIfSkillsRev !== undefined && attHideSkills) return conflictResponse(new SkillsConflictError(attIfSkillsRev))!;
      const noteIsSkill = isSkillTags(note.tags, skillTypeNames(db));
      const { result: attachment, skills_rev_after: attRevAfter } = await withSkillsPrecondition(db, attIfSkillsRev, noteIsSkill, async () => {
        const att = await store.addAttachment(note.id, body.path, body.mimeType, attMeta, { skillAuthority: callerSkillAuthority, standing: writeCtx.standing });
        if (decision.action === "enqueue" && decision.origin === "legacy") {
          const noteMeta = (note.metadata as Record<string, unknown> | undefined) ?? {};
          if (noteMeta.transcribe_stub !== true) {
            await store.updateNote(note.id, {
              metadata: { ...noteMeta, transcribe_stub: true },
              skipUpdatedAt: true,
              skillAuthority: callerSkillAuthority,
            });
          }
        } else if (decision.action === "fail" && decision.origin === "legacy" && !noteIsSkill) {
          // Do not leave a voice-memo stub stuck reading "_Transcript pending._"
          // forever when transcription is unavailable or engine_broken.
          await host.autoTranscribe?.onLegacyRefused?.(note, validSegment ? segIdx : undefined);
        }
        return att;
      });
      if (decision.action === "fail") {
        store.hooks?.dispatchAttachmentTranscribed(
          {
            vault: host.vaultName,
            note_id: note.id,
            note_path: note.path ?? null,
            attachment_id: attachment.id,
            path: attachment.path,
            mime_type: attachment.mimeType,
            status: "failed",
            transcribe_diarize:
              typeof attachment.metadata?.transcribe_diarize === "string"
                ? attachment.metadata.transcribe_diarize
                : null,
            audio_seconds: null,
            source: "attach",
          },
          store,
        );
      }
      if (decision.action === "enqueue" && host.autoTranscribe?.enqueue) {
        const enq = host.autoTranscribe.enqueue(note.id, attachment.id);
        if (enq && typeof (enq as Promise<unknown>).then === "function") {
          if (host.afterResponse) {
            host.afterResponse(
              Promise.resolve(enq).catch((err) => {
                console.warn(`[transcribe] enqueue failed for ${attachment.id}:`, err);
              }),
            );
          } else {
            await enq;
          }
        }
      }
      const includeAttRev = attRevAfter !== undefined && !attHideSkills && (attIfSkillsRev !== undefined || noteIsSkill);
      return Response.json(
        includeAttRev ? { ...attachment, skills_rev_after: attRevAfter } : attachment,
        { status: 201, headers: includeAttRev ? { "X-Parachute-Skills-Rev-After": attRevAfter } : undefined },
      );
    }
    if (method === "GET") {
      const note = await resolveNote(store, idOrPath, scopeVisible);
      if (!note) return json({ error: "Not found", error_type: "not_found" }, 404);
      if (!noteVisibleWithSkillsPin(db, note, tagScope.allowed, tagScope.raw, tagScope.skillsPin)) {
        return json({ error: "Not found", error_type: "not_found" }, 404);
      }
      const atts = filterAttachmentsForDisplay(await store.getAttachments(note.id), {
        includeDerived: parseIncludeDerived(url),
      });
      if (!noteVisibleWithSkillsPin(db, note, tagScope.allowed, tagScope.raw, tagScope.skillsPin)) {
        return json({ error: "Not found", error_type: "not_found" }, 404);
      }
      return json(atts);
    }
    return json({ error: "Method not allowed", error_type: "method_not_allowed" }, 405);
  }

  const attMatch = sub.match(/^\/attachments\/([^/]+)$/);
  if (attMatch) {
    const attId = decodeURIComponent(attMatch[1]!);
    if (method === "DELETE") {
      const note = await resolveNote(store, idOrPath, scopeVisible);
      if (!note) return json({ error: "Not found", error_type: "not_found" }, 404);
      if (!noteVisibleWithSkillsPin(db, note, tagScope.allowed, tagScope.raw, tagScope.skillsPin)) {
        return json({ error: "Not found", error_type: "not_found" }, 404);
      }
      const rawDelAttIfSkillsRev = url.searchParams.get("if_skills_rev") ?? undefined;
      if (rawDelAttIfSkillsRev !== undefined && !isValidIfSkillsRev(rawDelAttIfSkillsRev)) return invalidIfSkillsRevResponse();
      const delAttIfSkillsRev = rawDelAttIfSkillsRev as string | undefined;
      const delAttHideSkills = skillsAreHidden(db, tagScope);
      if (delAttIfSkillsRev !== undefined && delAttHideSkills) return conflictResponse(new SkillsConflictError(delAttIfSkillsRev))!;
      const delAttIsSkill = isSkillTags(note.tags, skillTypeNames(db));
      const { result, skills_rev_after: delAttRevAfter } = await withSkillsPrecondition(db, delAttIfSkillsRev, delAttIsSkill, async () =>
        store.deleteAttachment(note.id, attId, { skillAuthority: callerSkillAuthority, standing: writeCtx.standing }),
      );
      if (!result.deleted) return json({ error: "Not found", error_type: "not_found" }, 404);
      // The file goes with its last row: the store hands it to the vault's releaseAttachmentFile (T-684 0.2).
      const includeDelAttRev = delAttRevAfter !== undefined && !delAttHideSkills && (delAttIfSkillsRev !== undefined || delAttIsSkill);
      return new Response(null, {
        status: 204,
        headers: includeDelAttRev ? { "X-Parachute-Skills-Rev-After": delAttRevAfter } : undefined,
      });
    }
    return json({ error: "Method not allowed", error_type: "method_not_allowed" }, 405);
  }

  const attTranscriptMatch = sub.match(/^\/attachments\/([^/]+)\/transcript$/);
  if (attTranscriptMatch) {
    if (method !== "PUT") return json({ error: "Method not allowed", error_type: "method_not_allowed" }, 405);
    if (!host.writeTranscript) return json({ error: "Vault context required", error_type: "invalid_request" }, 400);
    const attId = decodeURIComponent(attTranscriptMatch[1]!);
    const note = await resolveNote(store, idOrPath, scopeVisible);
    if (!note) return json({ error: "Not found", error_type: "not_found" }, 404);
    if (!noteVisibleWithSkillsPin(db, note, tagScope.allowed, tagScope.raw, tagScope.skillsPin)) {
      return json({ error: "Not found", error_type: "not_found" }, 404);
    }
    if (!allowsSkillWrite(callerSkillAuthority)) {
      if (isSkillTags(note.tags, skillTypeNames(db))) {
        throw new SkillWriteError("update a transcript on a skill");
      }
      if (hasAppletType(note.tags)) {
        if (tagScope.raw !== null) {
          throw new BuiltinRecordError(
            "A tag-scoped key cannot write this record: it is a Parachute app record, and those need an unscoped key.",
            { error_type: "builtin_class_forbidden", status: 403 },
          );
        }
        throw new AppletWriteError("update a transcript on an applet");
      }
    }
    const parsedBody = await parseJsonBody(req);
    if (!parsedBody.ok) return parsedBody.response;
    const validated = validateTranscriptWritebackBody(parsedBody.body);
    if (!validated.ok) {
      return json(
        { error: validated.message, error_type: "invalid_request", field: validated.field },
        400,
      );
    }
    const attachment = await store.getAttachment(attId);
    if (!attachment || attachment.noteId !== note.id) {
      return json({ error: "Not found", error_type: "not_found" }, 404);
    }
    if (isDerivedAttachment(attachment)) {
      return json(
        {
          error: "cannot write transcript onto a derived attachment",
          error_type: "invalid_request",
          field: "attachmentId",
        },
        400,
      );
    }
    // Only a recording has a transcript: audio/video, or a row already in the transcription flow.
    const isRecording = /^(audio|video)\//i.test(attachment.mimeType) || attachment.metadata?.transcribe_status !== undefined;
    if (!isRecording) {
      return json(
        {
          error: "only an audio or video attachment takes a transcript",
          error_type: "invalid_request",
          field: "attachmentId",
        },
        400,
      );
    }
    // A pending row is still the box's to transcribe: its run (in flight or after backoff)
    // would overwrite this write-back, so the caller writes once it is done or failed.
    if (attachment.metadata?.transcribe_status === "pending") {
      return json(
        {
          error: "this attachment is still being transcribed; write the transcript once it is done or failed",
          error_type: "transcription_pending",
          field: "attachmentId",
        },
        409,
      );
    }
    // The sibling transcript note (auto-origin audio) carries its own tags, so the write
    // checks it against this token's scope too; `null` asks about creating a new one.
    const inScope = (n: Note | null): boolean =>
      n === null
        ? tagScope.allowed === null
        : noteVisibleWithSkillsPin(db, n, tagScope.allowed, tagScope.raw, tagScope.skillsPin);
    return host.writeTranscript(note, attachment, validated.value, callerSkillAuthority, inScope);
  }

  // POST /notes/:idOrPath/retry-transcription — vault#353 design Q5 + finding F + T-701 C7 (B21).
  //
  // The handler is the host's (`DoorHost.retryTranscription`; on the box,
  // routes.ts until Phase 3). Accepts an optional JSON body:
  //   - `{ attachment_id, diarize?, transcription?: { diarize? } }`: queue a
  //     specific audio/video attachment on this note (failed, never transcribed,
  //     or re-requested). Refuses missing/wrong-note (404), non-string or
  //     non-transcribable (400 invalid_query), in-flight (409), audio_missing
  //     (404), or broken/unavailable engine (409).
  //   - No `attachment_id`: auto-flow sidecar note (`transcript_status`
  //     frontmatter) retries its single linked attachment; otherwise re-queues
  //     every failed transcribable attachment on the note.
  if (sub === "/retry-transcription") {
    if (method !== "POST") return json({ error: "Method not allowed", error_type: "method_not_allowed" }, 405);
    if (!host.retryTranscription) return json({ error: "Vault context required", error_type: "invalid_request" }, 400);
    const note = await resolveNote(store, idOrPath, scopeVisible);
    if (!note) return json({ error: "Not found", error_type: "not_found" }, 404);
    if (!noteVisibleWithSkillsPin(db, note, tagScope.allowed, tagScope.raw, tagScope.skillsPin)) {
      return json({ error: "Not found", error_type: "not_found" }, 404);
    }
    const parsedBody = await parseOptionalJsonBody(req);
    if (!parsedBody.ok) return parsedBody.response;
    const unknownRetryKey = unknownBodyKeysRefusal(parsedBody.body as Record<string, unknown>, RETRY_TRANSCRIPTION_BODY_KEYS, {
      route: "POST /api/notes/:id/retry-transcription",
    });
    if (unknownRetryKey) return unknownRetryKey;
    const body = parsedBody.body as Record<string, unknown>;
    let attachmentId: string | undefined;
    if (body.attachment_id !== undefined) {
      if (typeof body.attachment_id !== "string" || body.attachment_id.trim().length === 0) {
        return json(
          {
            error: "attachment_id must be a non-empty string",
            error_type: "invalid_query",
            field: "attachment_id",
          },
          400,
        );
      }
      attachmentId = body.attachment_id;
    }
    const parsedTxOpts = parseTranscriptionAttachOptions(body.transcription);
    if (!parsedTxOpts.ok) {
      return json(
        { error: parsedTxOpts.message, error_type: "invalid_query", field: parsedTxOpts.field },
        400,
      );
    }
    if (body.diarize !== undefined && !isDiarizeHint(body.diarize)) {
      return json(
        {
          error: '`diarize` must be true, false, or "auto"',
          error_type: "invalid_query",
          field: "diarize",
        },
        400,
      );
    }
    if (
      body.diarize !== undefined &&
      parsedTxOpts.diarize !== undefined &&
      body.diarize !== parsedTxOpts.diarize
    ) {
      return json(
        {
          error: "pass either `diarize` or `transcription.diarize`, not conflicting values",
          error_type: "invalid_query",
          field: "diarize",
        },
        400,
      );
    }
    const diarize = parsedTxOpts.diarize ?? (body.diarize as boolean | "auto" | undefined);
    const options =
      attachmentId !== undefined || diarize !== undefined
        ? {
            ...(attachmentId !== undefined ? { attachmentId } : {}),
            ...(diarize !== undefined ? { diarize } : {}),
          }
        : undefined;
    return host.retryTranscription(note, callerSkillAuthority, options);
  }

  const verMatch = sub.match(/^\/versions\/([^/]+)$/);
  const importMatch = sub.match(/^\/imports\/([^/]+)$/);
  if (sub === "/versions" || verMatch || importMatch || sub === "/restore") {
    // Erasing a live note's history takes only an exact id or path (T-412); reading and restoring keep the usual lookup.
    let note: Note | null;
    if (sub === "/versions" && method === "DELETE") {
      const found = resolveForErase(store, idOrPath, scopeVisible);
      if (found instanceof Response) return found;
      note = found.note;
    } else {
      note = await resolveNote(store, idOrPath, scopeVisible);
    }
    if (note && !noteVisibleWithSkillsPin(db, note, tagScope.allowed, tagScope.raw, tagScope.skillsPin)) {
      return json({ error: "Not found", error_type: "not_found" }, 404);
    }
    // Fail closed for a deleted note under a skills pin: with no live tags, nothing shows it wasn't a skill.
    if (!note && (tagScope.raw !== null || tagScope.allowed !== null || Boolean(tagScope.skillsPin) || !isNoteIdShape(idOrPath) ||
      !(await store.listNoteVersions(idOrPath, { limit: 1 })).length)) {
      return json({ error: "Not found", error_type: "not_found" }, 404);
    }
    const id = note?.id ?? idOrPath;
    if (tagScope.noHistory) {
      if (sub === "/versions" && method === "GET") return json({ versions: [], total: 0 });
      if (method === "GET" || (sub === "/restore" && method === "POST")) return json({ error: "Not found", error_type: "not_found" }, 404);
    }
    // T-685 P0: a tag-scoped key (a grant or a pin answered above) reads and restores no history. Versions don't record
    // the tags they had then, so one saved before the record entered the key's scope (private, or untagged) would leak.
    if (tagScope.allowed !== null && (method === "GET" || (sub === "/restore" && method === "POST"))) {
      return json({
        error: "Forbidden",
        error_type: "tag_scope_violation",
        message: "A tag-scoped key can't read or restore earlier versions: versions don't record the tags they had then.",
        hint: "use a key without scoped_tags to read or restore history",
        ...(tagScope.raw ? { scoped_tags: tagScope.raw } : {}),
      }, 403);
    }
    if (sub === "/versions") {
      if (method === "GET") {
        const parsedLimit = Number.parseInt(url.searchParams.get("limit") ?? "50", 10);
        const limit = Number.isNaN(parsedLimit) ? 50 : Math.min(200, Math.max(0, parsedLimit));
        const offset = Math.max(0, Number.parseInt(url.searchParams.get("offset") ?? "0", 10) || 0);
        const versions = await store.listNoteVersions(id, { limit, offset });
        const total = await store.countNoteVersions(id);
        return json({ versions: versions.map(row => projectHistoryRow(row)), total });
      }
      if (method === "DELETE") {
        const result = await store.eraseNoteHistory(id, { skillAuthority: callerSkillAuthority, standing: writeCtx.standing });
        return json({ erased: true, id, versions_deleted: result.versionsDeleted, blobs_deleted: result.blobsDeleted });
      }
    } else if (importMatch && method === "GET") {
      const index = Number(importMatch[1]);
      if (!/^\d+$/.test(importMatch[1]!) || !Number.isSafeInteger(index) || index < 0) return json({ error: "Invalid import_ix", error_type: "invalid_request" }, 400);
      try {
        const version = getImportedVersion(db, id, index);
        return version ? json(projectHistoryRow(version)) : json({ error: "Not found", error_type: "not_found", origin: "git-import", import_ix: index }, 404);
      } catch (e) {
        const response = conflictResponse(e);
        if (response) return response;
        throw e;
      }
    } else if (verMatch && method === "GET") {
      const ix = Number(verMatch[1]);
      if (!/^\d+$/.test(verMatch[1]!) || !Number.isInteger(ix) || ix < 0) return json({ error: "Invalid version_ix", error_type: "invalid_request" }, 400);
      try {
        const version = await store.getNoteVersion(id, ix);
        return version ? json(version) : json({ error: "Not found", error_type: "not_found" }, 404);
      } catch (e) {
        const response = conflictResponse(e);
        if (response) return response;
        throw e;
      }
    } else if (sub === "/restore" && method === "POST") {
      const parsed = await parseJsonBody(req);
      if (!parsed.ok) return parsed.response;
      const unknownRestoreKey = unknownBodyKeysRefusal(parsed.body as Record<string, unknown>, RESTORE_NOTE_BODY_KEYS, {
        route: "POST /api/notes/:id/restore",
      });
      if (unknownRestoreKey) return unknownRestoreKey;
      const body = parsed.body;
      if (body.if_updated_at !== undefined && !isValidIfUpdatedAt(body.if_updated_at)) return invalidIfUpdatedAtResponse();
      const rawRestoreIfSkillsRev = (body as any).if_skills_rev ?? url.searchParams.get("if_skills_rev") ?? undefined;
      if (rawRestoreIfSkillsRev !== undefined && !isValidIfSkillsRev(rawRestoreIfSkillsRev)) return invalidIfSkillsRevResponse();
      const restoreIfSkillsRev = rawRestoreIfSkillsRev as string | undefined;
      const restoreHideSkills = skillsAreHidden(db, tagScope);
      if (restoreIfSkillsRev !== undefined && restoreHideSkills) return conflictResponse(new SkillsConflictError(restoreIfSkillsRev))!;
      let selector: ReturnType<typeof parseHistorySelector>;
      try { selector = parseHistorySelector(body); } catch {
        return json({ error: "Invalid history selector", error_type: "invalid_request" }, 400);
      }
      if (!selector) return json({ error: "History selector is required", error_type: "missing_required_field" }, 400);
      const imported = "import_ix" in selector;
      const storageIndex = "import_ix" in selector ? importStorageIndex(selector.import_ix) : selector.version_ix;
      try {
        const version = "import_ix" in selector ? getImportedVersion(db, id, selector.import_ix) : await store.getNoteVersion(id, storageIndex);
        if (!version) return json({ error: "Not found", error_type: "not_found", ...(imported ? selector : {}) }, 404);
        // Schema 34 (T-643 §8.2): reshape a pre-v34 restored version before validating against current schemas.
        const restorePath = note ? note.path : latestTombstone(db, id)?.path;
        // T-797 M3: a deleted record comes back with the types and plain tags its delete kept (store.ts), less what
        // can't come back: a skill type the key may not write (it returns a plain record, as before), and a type whose
        // rules today the old fields break (it returns without that type, as before, rather than not at all).
        const keptMembership = note ? null : restorableMembership(db, deletedMembership(db, id));
        let restoreTypes = note?.types ?? keptMembership?.types ?? [];
        const restorePlain = note?.tags ?? keptMembership?.tags ?? [];
        if (keptMembership && writeCtx.maySkills !== true) {
          const skillTypes = skillTypeNames(db);
          restoreTypes = restoreTypes.filter((t) => !isSkillTags([t], skillTypes) && !hasAppletType([t]));
        }
        const shapeFor = (types: string[]) => reshape({
          path: restorePath ?? null,
          extension: note?.extension ?? "md",
          types,
          tags: restorePlain,
          fields: (version.metadata ?? {}) as Record<string, unknown>,
        });
        const gateRestore = (shape: ReturnType<typeof shapeFor>) => gateStrictWrite(store, host, writeCtx, {
          path: restorePath,
          tags: [...new Set([...shape.types, ...shape.tags])],
          metadata: shape.fields,
          wasPublished: (note?.metadata as Record<string, unknown> | undefined)?.published === true,
          wasTags: note?.tags,
        }, tagScope);
        const schemaRefusal = (types: string[]): any => {
          try {
            gateRestore(shapeFor(types));
            return null;
          } catch (e: any) {
            if (!keptMembership || types.length === 0 || e?.code !== "SCHEMA_VALIDATION") throw e;
            return e;
          }
        };
        let refusal = schemaRefusal(restoreTypes);
        while (refusal) {
          // Leave off the types the violations name. When they name none of them (a field a parent type sets), keep
          // the types that pass alone, and if those still fail together, come back with none.
          const named = new Set(((refusal.violations ?? []) as { schema?: string }[]).map((v) => v.schema));
          let keep = restoreTypes.filter((t) => !named.has(t));
          if (keep.length === restoreTypes.length) {
            keep = restoreTypes.filter((t) => schemaRefusal([t]) === null);
            if (keep.length === restoreTypes.length || schemaRefusal(keep) !== null) keep = [];
          }
          restoreTypes = keep;
          refusal = schemaRefusal(restoreTypes);
        }
        const restoreWasSkill = note ? isSkillTags(note.tags, skillTypeNames(db)) : false;
        const { result: restored, skills_rev_after: restoreRevAfter } = await withSkillsPrecondition(db, restoreIfSkillsRev, restoreWasSkill, async () =>
          store.restoreNoteVersion(id, storageIndex, {
            actor: writeCtx.actor, via: writeCtx.via,
            ...(body.if_updated_at !== undefined ? { if_updated_at: body.if_updated_at as string } : {}),
            skillAuthority: callerSkillAuthority,
            standing: writeCtx.standing,
            ...linkOptFor(db, host, tagScope),
            ...(keptMembership ? { membership: { types: restoreTypes, tags: restorePlain } } : {}),
          }),
        );
        let validated: any = attachValidationStatus(store, db, restored, buildNoteVisibility(db, tagScope.allowed, tagScope.raw, tagScope.skillsPin));
        validated = scrubNoteTagsByScope(validated, tagScope.allowed, tagScope.raw);
        if (validated.validation_status) {
          const vs = scrubValidationStatusByScope(validated.validation_status, tagScope.allowed, tagScope.raw);
          if (vs === undefined) { const { validation_status: _d, ...rest } = validated; validated = rest; }
          else validated = { ...validated, validation_status: vs };
        }
        const includeRestoreRev = restoreRevAfter !== undefined && !restoreHideSkills && (restoreIfSkillsRev !== undefined || restoreWasSkill || isSkillTags(restored.tags, skillTypeNames(db)));
        const restoredTypes = new Set(restored.types ?? []);
        // A kept type is back when it is on the record, or a name only it adds to the reshaped record is (a pre-v34
        // version may rename it; a built-in type the old tags or fields reshape to by themselves proves no kept type back).
        const shapedWithout = new Set(keptMembership ? shapeFor([]).types : []);
        const addedBy = (t: string) => shapeFor([t]).types.filter((n) => !shapedWithout.has(n));
        const isBack = (t: string) => restoredTypes.has(t) || addedBy(t).some((n) => restoredTypes.has(n));
        const leftOff = keptMembership ? [...new Set([...keptMembership.left, ...keptMembership.types.filter((t) => !isBack(t))])] : [];
        const restoreWarnings = keptMembership && !keptMembership.kept
          ? [{
              code: "restored_without_types",
              message: "This record was deleted before a delete kept its types and tags, so any it had are not back. Add them with PATCH /api/records/:id {\"types\": {\"add\": [...]}, \"tags\": {\"add\": [...]}}.",
            }]
          : leftOff.length > 0
            ? [{
                code: "types_left_off",
                // Only names the restoring key could see: a scoped key can't restore a deleted record (above).
                types: leftOff,
                message: `It came back without these types: ${leftOff.join(", ")}. A type left off is one that is no longer a type, one whose rules today its old fields break (or whose unique value another record has taken), or a skill this key may not make; add it back with PATCH once the fields fit.`,
              }]
            : [];
        return Response.json(
          {
            ...validated,
            ...(restoreWarnings.length > 0 ? { warnings: [...((validated as { warnings?: unknown[] }).warnings ?? []), ...restoreWarnings] } : {}),
            restored_from: "import_ix" in selector ? selector : selector.version_ix,
            recreated: !note,
            ...(includeRestoreRev ? { skills_rev_after: restoreRevAfter } : {}),
          },
          { status: 200, headers: includeRestoreRev ? { "X-Parachute-Skills-Rev-After": restoreRevAfter } : undefined },
        );
      } catch (e: any) {
        if ("import_ix" in selector && e?.code === "HISTORY_UNRECOVERABLE" && e.origin !== "git-import") e = new ImportedHistoryUnrecoverableError(id, selector.import_ix, e.reason);
        const r = conflictResponse(e);
        if (r) return r;
        throw e;
      }
    }
    return json({ error: "Method not allowed", error_type: "method_not_allowed" }, 405);
  }

  // T-797 H3: `/notes/Clients/Alex-Rivera` splits at the first `/`, and `/Alex-Rivera` is no route. A path with a `/`
  // goes in one segment, `/` sent as %2F; the hint says so. Nothing is looked up, so it names no record.
  if (sub !== "") return json(slashedNameNotFound("record", `${idMatch[1]}${sub}`, "path", method) ?? { error: "Not found", error_type: "not_found" }, 404);

  // GET /notes/:idOrPath — single note
  if (method === "GET") {
    const note = await resolveNote(store, idOrPath, scopeVisible);
    if (!note) return json({ error: "Not found", error_type: "not_found" }, 404);
    if (!noteVisibleWithSkillsPin(db, note, tagScope.allowed, tagScope.raw, tagScope.skillsPin)) {
      return json({ error: "Not found", error_type: "not_found" }, 404);
    }
    const includeContent = parseBool(parseQuery(url, "include_content"), true);
    const contentRange = parseContentRangeQuery(url, includeContent);
    if (contentRange.error) return contentRange.error;
    // T-476: `?lines=120-160` reads those lines numbered; `?find=text` (with `&context=1`) the lines holding it.
    // The twin of query-notes {id, lines | find} (core/src/line-edit.ts).
    const findQ = parseQuery(url, "find");
    let lineRange: LineRange | null;
    try {
      lineRange = parseLineRange(parseQuery(url, "lines") ?? undefined);
    } catch (e: any) {
      return json({ error: "bad_request", error_type: e.error_type, field: e.field, message: e.message, hint: e.hint }, 400);
    }
    if ((lineRange || findQ !== null) && (contentRange.range || !includeContent || parseBool(parseQuery(url, "expand_links"), false))) {
      // expand_links too: its line numbers would be the expanded text's, not the note's, and an edit by them would
      // land on the wrong lines.
      const field = lineRange ? "lines" : "find";
      return json({ error: "bad_request", error_type: "invalid_query", field, message: `\`${field}\` reads the note's own text: it can't be combined with content_offset/content_length, include_content=false or expand_links.`, hint: `pass \`${field}\` alone` }, 400);
    }
    let result: any = includeContent ? { ...note } : toNoteIndex(note);
    // Tag-scope (vault#568): filter `.tags` to the in-scope subset. Placed
    // before the validation_status block on purpose — that block reads
    // `note.tags` (the full set) to COMPUTE the status and then scrubs the
    // status itself, so the two scrubs are independent.
    result = scrubNoteTagsByScope(result, tagScope.allowed, tagScope.raw);
    // vault#555 fix 3 — mirror the MCP query-notes fix: attach
    // validation_status on reads too, not just on the one-time create/update
    // write response. See core/src/mcp.ts's query-notes handler for the
    // full rationale. Scrubbed for a tag-scoped caller (vault#555 auth
    // review) so an out-of-scope co-tag's schema shape doesn't leak — no-op
    // for unscoped callers (tagScope.raw === null).
    {
      const status = scrubValidationStatusByScope(
        store.validateNoteAgainstSchemas({
          path: note.path,
          tags: note.tags,
          metadata: note.metadata as Record<string, unknown> | undefined,
        }, vis(db, tagScope)),
        tagScope.allowed,
        tagScope.raw,
      );
      if (status) result.validation_status = status;
    }
    const expand = parseExpandParams(url, db, tagScope);
    if (expand && includeContent && typeof result.content === "string") {
      expand.ctx.expanded.add(note.id);
      result.content = expandContent(result.content, expand.ctx, expand.depth);
    }
    // Content range applies to the FINAL returned content (post-expansion).
    if (contentRange.range && includeContent) applyContentRange(result, contentRange.range);
    if ((lineRange || findQ !== null) && typeof result.content === "string") {
      const text = result.content as string;
      delete result.content;
      result.body_rev = bodyRevision(text);
      try {
        if (findQ !== null) result.found = findInLines(text, findQ, parseQuery(url, "context") ?? undefined, lineRange);
        else result.lines = readLines(text, lineRange!);
      } catch (e: any) {
        return json({ error: "bad_request", error_type: e.error_type, field: e.field, message: e.message, hint: e.hint }, 400);
      }
    }
    result = filterMetadata(result, parseIncludeMetadata(url));
    {
      // T-655 D11/D12: grouped, or one slice, read in the caller's view.
      const form = includeLinksQuery(url);
      const refused = includeLinksRefusal(form);
      if (refused) return refused;
      if (form.form !== "none") result.links = linksForRecord(db, note.id, form, linkViewFor(db, tagScope));
    }
    if (parseBool(parseQuery(url, "include_attachments"), false)) {
      result.attachments = filterAttachmentsForDisplay(await store.getAttachments(note.id), {
        includeDerived: parseIncludeDerived(url),
      });
    }
    if (parseBool(parseQuery(url, "include_link_count"), false)) {
      result.linkCount = linkOps.getLinkCounts(db, [note.id], parseLinkCountDirection(url), ambiguityVisibilityFor(db, tagScope)).get(note.id) ?? 0;
    }
    return json(result);
  }

  // PATCH /notes/:idOrPath — update (content, path, metadata, tags, links)
  if (method === "PATCH") {
    try {
      // Body is parsed up front so the `if_missing: "create"` branch
      // (vault#309) can fire when the note doesn't exist. Pre-#309
      // shape parsed the body only after the not-found check.
      const parsedBody = await parseJsonBody(req);
      if (!parsedBody.ok) return parsedBody.response;
      if (!CHECKED_BODY_REQUESTS.has(req)) {
        const unknownPatchKey = unknownBodyKeysRefusal(parsedBody.body as Record<string, unknown>, PATCH_NOTE_BODY_KEYS, {
          route: "PATCH /api/notes/:id",
          aliases: BODY_ALIASES_PATCH_NOTE,
        });
        if (unknownPatchKey) return unknownPatchKey;
      }
      const badPatchShape = writeShapeRefusal(parsedBody.body, "update");
      if (badPatchShape) return badPatchShape;
      // Only an upsert gets here with a tags array. Beside types it is refused, on both of its branches: types go with
      // tags: {add, remove}, or alone.
      if ((parsedBody.body as any)?.types !== undefined && Array.isArray((parsedBody.body as any)?.tags)) {
        return json({ error: "send types with tags: {add, remove}, or alone", error_type: "tag_kind", field: "types", hint: "tags: {add: [...]}, types: {add: [...]}" }, 400);
      }
      // The URL names the note.
      const folded = foldRestTypes(store.db, req, parsedBody.body, "update", tagScope.raw === null ? null : (t) => tagVisibleInScope(t, tagScope.allowed, tagScope.raw), true, writeCtx.member === true);
      if (folded instanceof Response) return folded;
      const body = folded as any;
      if (body.if_updated_at !== undefined && !isValidIfUpdatedAt(body.if_updated_at)) return invalidIfUpdatedAtResponse();
      const rawPatchIfSkillsRev = (body as any).if_skills_rev ?? url.searchParams.get("if_skills_rev") ?? undefined;
      if (rawPatchIfSkillsRev !== undefined && !isValidIfSkillsRev(rawPatchIfSkillsRev)) return invalidIfSkillsRevResponse();
      const patchIfSkillsRev = rawPatchIfSkillsRev as string | undefined;
      const patchHideSkills = skillsAreHidden(db, tagScope);
      if (patchIfSkillsRev !== undefined && patchHideSkills) return conflictResponse(new SkillsConflictError(patchIfSkillsRev))!;
      if (body.if_body_rev !== undefined && !isValidIfBodyRev(body.if_body_rev)) return invalidIfBodyRevResponse();
      // T-655 B1, B5: refuse a link the vault won't add before anything is written (update and if_missing create).
      const linksRefused = linkEntriesRefusal(body.links?.add, "links.add") ?? linkPointRefusal(body.links?.point);
      if (linksRefused) return linksRefused;
      // D11/D12: the echo's `include_links` takes the forms a read does.
      const echoLinksForm = includeLinksQuery(url);
      const echoLinksRefused = includeLinksRefusal(echoLinksForm);
      if (echoLinksRefused) return echoLinksRefused;
      const note = await resolveNote(store, idOrPath, scopeVisible);
      // An upsert's plain list, on a note that is there: added, as POST's `if_exists: "update"` adds it. All of it: the
      // scope check below refuses a tag outside the caller's scope whether or not the note has it.
      if (note && Array.isArray(body.tags)) body.tags = { add: body.tags };
      if (Array.isArray(body.links?.add) && (note || body.if_missing === "create")) {
        // D6 on the update and on the if_missing create branch alike (POST checks its creates the same way).
        // The tags it will carry: its own plus `tags.add` less `tags.remove` on an update; on the create branch, the
        // tags it is made with (a list or `add`). `types` aren't counted: this door doesn't apply them (the record door
        // turns them into tags before here).
        const tags = new Set<string>(note ? note.tags ?? [] : []);
        const named = (v: unknown): string[] => (Array.isArray(v) && !note ? v : Array.isArray((v as any)?.add) ? (v as any).add : []).filter((t: unknown): t is string => typeof t === "string");
        for (const t of named(body.tags)) tags.add(stripTagHash(t));
        for (const t of (body.tags?.remove as string[] | undefined) ?? []) tags.delete(stripTagHash(t));
        const refused = fieldLinkRefusal(db, note ? note.id : null, [...tags], body.links.add, "links.add", tagScope);
        if (refused) return refused;
      }
      if (!note) {
        // vault#309 — `if_missing: "create"` turns this PATCH into a
        // create using the same payload. POST /notes is the canonical
        // create surface, but supporting it inline on PATCH lets sync
        // loops use one endpoint for both branches. Returns the
        // created note with `created: true` and HTTP 200 (not 201 —
        // the response shape is "the note as it now exists," same
        // contract as the update path; `created: true` carries the
        // signal).
        if (body.if_missing === "create") {
          const idOrPathStr = idOrPath;
          // Tag-scope check on the create branch: the prospective
          // tag set must still satisfy scope. Compute from body.tags
          // (create-shape: an array, not the {add,remove} dict).
          const tagsArr = Array.isArray(body.tags)
            ? body.tags as string[]
            : Array.isArray(body.tags?.add) ? body.tags.add as string[] : [];
          if (tagScope.allowed && !tagsWithinScope(tagsArr, tagScope.allowed, tagScope.raw)) {
            return tagScopeForbidden(tagScope.raw ?? []);
          }
          const idLooksLikePath = idOrPathStr.includes("/") || !/^[A-Za-z0-9_-]+$/.test(idOrPathStr);
          const explicitPath = typeof body.path === "string" ? body.path as string : undefined;
          assertNewPathInFolders(scopeFolders(tagScope.allowed), explicitPath ?? (idLooksLikePath ? idOrPathStr : undefined));
          // Validate extension before reaching the Store (vault#328).
          const createExt = body.extension !== undefined
            ? validateExtension(body.extension)
            : undefined;
          // Reject NUL / `..` paths at the write surface (vault#589 / FIX 2).
          // Covers both the explicit `path` and the idOrPath-as-path shape.
          validatePath(explicitPath ?? (idLooksLikePath ? idOrPathStr : undefined));
          // T-679: `created_at` is checked as POST checks it. The id here is the URL's (any note-id shape, as
          // before); one a record already has, hidden from this caller or not, is the same 409 as POST's.
          const upsertCreatedAt = validateCreatedAt(body.createdAt ?? body.created_at);
          if (body.createdAt !== undefined && body.createdAt !== null) validateCreatedAt(body.created_at);
          const upsertMeta = flattenLegacyThemeWrite(
            tagsArr,
            body.metadata as Record<string, unknown> | undefined,
            { forMerge: false },
          );
          const createOpts: Parameters<Store["createNote"]>[1] = {
            ...(idLooksLikePath ? { path: explicitPath ?? idOrPathStr } : { id: idOrPathStr, ...(explicitPath !== undefined ? { path: explicitPath } : {}) }),
            ...(tagsArr.length > 0 ? { tags: tagsArr } : {}),
            ...(upsertMeta !== undefined ? { metadata: upsertMeta } : {}),
            ...(upsertCreatedAt !== undefined ? { created_at: upsertCreatedAt } : {}),
            ...(createExt !== undefined ? { extension: createExt } : {}),
            // Write-attribution (vault#298) — REST upsert-create branch.
            actor: writeCtx.actor,
            via: writeCtx.via,
            skillAuthority: callerSkillAuthority,
          };
          // T-668: a notification made here is refused what it never takes (links) before anything is written, and
          // the URL names it (its place's leaf), never its id.
          const notice = notificationCreatePlan({ tags: tagsArr, path: createOpts.path ?? idOrPathStr, links: (body.links as any)?.add }, undefined, writeCtx.standing);
          if (notice) {
            delete createOpts.id;
            createOpts.path = notice.path;
          }
          // T-679: a device-chosen (ULID) id of a deleted record stays with its history, as on POST. A legacy or slug id
          // here is a sync loop's key and recreates its note after a delete, as before.
          // A scoped or pinned key never recreates one: the deleted record may have been hidden from it, and its history
          // would come with the new one.
          const narrowed = tagScope.raw !== null || Boolean(tagScope.skillsPin);
          if (createOpts.id !== undefined && (narrowed || ULID_REGEX.test(createOpts.id)) && countNoteVersions(db, createOpts.id) > 0) throw new IdConflictError(createOpts.id);
          const content = (body.content as string | undefined) ?? "";
          // Strict-schema gate (vault#299) — if_missing:"create" is a create.
          gateStrictWrite(store, host, writeCtx, {
            path: createOpts.path ?? undefined,
            tags: createOpts.tags,
            metadata: createOpts.metadata,
            defaultTags: createOpts.tags,
          }, tagScope);
          const createWasSkill = isSkillTags(tagsArr, skillTypeNames(db));
          const { result: created, skills_rev_after: upsertRevAfter } = await withSkillsPrecondition(db, patchIfSkillsRev, createWasSkill, async () => {
            const c = await store.createNote(content, { ...createOpts, newTypes: PENDING_TYPES.get(req)?.names, ...linkOptFor(db, host, tagScope), skillAuthority: callerSkillAuthority, standing: writeCtx.standing });
            if (tagsArr.length > 0) {
              await applySchemaDefaults(store, db, [c.id], tagsArr, callerSkillAuthority);
            }
            return c;
          });
          // vault#321 F2 — apply `links.add` on the create branch.
          // MCP's create-on-missing branch already did this
          // (`core/src/mcp.ts` if_missing=create block); the REST side
          // was missing it, producing a cross-surface inconsistency
          // operators (Gitcoin's drift sync) would trip on. Mirror the
          // MCP recipe exactly:
          //   - `links.add` IS applied — drift sync can declare typed
          //     links at upsert time and have them materialize.
          //   - `links.remove` is ignored (nothing to remove on a
          //     fresh note).
          //   - Missing target notes skip silently (mirrors MCP).
          const linksAdd = (body.links as any)?.add as { target: string; relationship: string; metadata?: Record<string, unknown> }[] | undefined;
          // `unresolved_link` / `ambiguous_link` warnings (vault#555, vault#570)
          // — a target that doesn't resolve is queued for lazy resolution
          // (backfills automatically when a matching note is created later),
          // and a target matching ≥2 notes is neither linked nor queued.
          // Never silently dropped.
          const createWarnings: QueryWarning[] = [];
          if (linksAdd) {
            for (const link of linksAdd) {
              const outcome = await store.addLink(created.id, link, linkOptFor(db, host, tagScope));
              if (outcome.status === "ambiguous") {
                createWarnings.push(ambiguousLinkWarning(link.target!, link.relationship, outcome.candidates.length));
              } else if (outcome.status === "queued") {
                createWarnings.push(unresolvedLinkWarning(link.target!, link.relationship));
              }
            }
          }
          // Content-wikilink warnings (vault#570) — `store.createNote` above
          // already ran `syncWikilinks`; this is the single-note (non-batch)
          // create path, so there's no batch-sibling forward-ref to wait for
          // — compute right away against the committed content.
          if (content) {
            createWarnings.push(...getContentWikilinkWarnings(db, created.id, content, linkOptFor(db, host, tagScope).linkVisible));
          }
          const final = await store.getNote(created.id);
          if (!final) return json({ error: "Note disappeared", error_type: "internal_error" }, 500);
          // An applet the app can't run says so (T-721, applet-record.ts appletWarning).
          const createdApplet = restAppletWarning(final, tagScope);
          const scopedCreateWarnings = [...narrowWriteWarnings(db, createWarnings, tagScope), ...(createdApplet ? [createdApplet] : [])];
          let validated: any = attachValidationStatus(store, db, final, buildNoteVisibility(db, tagScope.allowed, tagScope.raw, tagScope.skillsPin));
          if (scopedCreateWarnings.length > 0) validated.warnings = scopedCreateWarnings;
          // Tag-scope (vault#568): scrub the echoed note so create-then-read
          // returns the SAME shape. Since G2 a scoped token can't add an
          // out-of-scope tag here (`tagsWithinScope`), but schema defaults
          // and the read-path scrub must agree: leaving the echo unscrubbed
          // would make the write door the one place the full tag set is
          // observable. Same for validation_status.
          validated = scrubNoteTagsByScope(validated, tagScope.allowed, tagScope.raw);
          if (validated.validation_status) {
            const vs = scrubValidationStatusByScope(validated.validation_status, tagScope.allowed, tagScope.raw);
            if (vs === undefined) { const { validation_status: _d, ...rest } = validated; validated = rest; }
            else validated = { ...validated, validation_status: vs };
          }
          // The links the caller asked for (D11/D12), read in its view, as the update branch answers.
          if (echoLinksForm.form === "slice") validated.links = linksForRecord(db, created.id, echoLinksForm, linkViewFor(db, tagScope));
          else if (echoLinksForm.form === "grouped" || Array.isArray(body.links?.add)) validated.links = groupedLinks(db, created.id, linkViewFor(db, tagScope));
          const includeUpsertRev = upsertRevAfter !== undefined && !patchHideSkills && (patchIfSkillsRev !== undefined || createWasSkill);
          const upsertHeaders = includeUpsertRev ? { "X-Parachute-Skills-Rev-After": upsertRevAfter } : undefined;
          const includeContentResp = body.include_content !== false;
          if (includeContentResp) return Response.json({ ...validated, created: true, ...(includeUpsertRev ? { skills_rev_after: upsertRevAfter } : {}) }, { status: 200, headers: upsertHeaders });
          const lean: any = toNoteIndex(validated);
          const vs = (validated as any).validation_status;
          if (vs !== undefined) lean.validation_status = vs;
          if (scopedCreateWarnings.length > 0) lean.warnings = scopedCreateWarnings;
          lean.created = true;
          if (validated.links !== undefined) lean.links = validated.links;
          if (includeUpsertRev) lean.skills_rev_after = upsertRevAfter;
          return Response.json(lean, { status: 200, headers: upsertHeaders });
        }
        throw new NotFoundError(`Note not found: "${idOrPath}"`);
      }
      // Tag-scope: existing note must be in scope. Mirror the read-side
      // 404-not-403 stance — a token can't see (and therefore can't
      // discover-then-modify) notes outside its allowlist.
      if (!noteVisibleWithSkillsPin(db, note, tagScope.allowed, tagScope.raw, tagScope.skillsPin)) {
        throw new NotFoundError(`Note not found: "${idOrPath}"`);
      }
      // Tag-scope: post-update tag set must still satisfy scope. Compute
      // the prospective tag set (existing − removed + added) and reject
      // before any write if it would drift outside the allowlist. This
      // covers the bot-untags-its-only-allowlisted-tag escape route.
      if (tagScope.allowed) {
        const { projected, added, removed } = projectTagUpdate(note.tags, body.tags?.add, body.tags?.remove);
        if (!tagsWithinScope(projected, tagScope.allowed, tagScope.raw, added, removed)) {
          return tagScopeForbidden(tagScope.raw ?? []);
        }
      }

      // --- Validate mutual exclusion of content modes ---
      const hasContent = body.content !== undefined;
      const hasAppendPrepend = body.append !== undefined || body.prepend !== undefined;
      const hasContentEdit = body.content_edit !== undefined;
      const contentModes = (hasContent ? 1 : 0) + (hasAppendPrepend ? 1 : 0) + (hasContentEdit ? 1 : 0);
      if (contentModes > 1) {
        return json(
          {
            error: "mutually_exclusive",
            error_type: "mutually_exclusive",
            message: "`content`, `append`/`prepend`, and `content_edit` are mutually exclusive — pick one mode of content update.",
            hint: "pass exactly one of `content`, `append`/`prepend`, or `content_edit`",
          },
          400,
        );
      }

      // --- Safety-by-default: refuse mutations without a precondition ---
      // Mirror the MCP tool: require `if_updated_at` unless the caller
      // explicitly sets `force: true`. 428 Precondition Required is the
      // RFC 6585 status for exactly this case.
      //
      // Append/prepend-only updates are exempt — SQL-atomic concatenation
      // is no-conflict-by-design. Tag/link mutations are *not* exempt
      // (#201): they're idempotent set-ops, but still represent a
      // non-content change the caller should observe before re-asserting.
      const isAppendOnly = hasAppendPrepend
        && !hasContent
        && !hasContentEdit
        && body.path === undefined
        && body.metadata === undefined
        && body.created_at === undefined
        && body.createdAt === undefined
        && body.tags === undefined
        && body.links === undefined;
      // A state_transition is itself a compare-and-set precondition (vault#299
      // Part B) — a transition-only PATCH needs no if_updated_at/force.
      // An edit by line number (T-476, core #200) needs the read's own `if_body_rev`: neither `force` nor
      // `if_updated_at` alone (which skipUpdatedAt machine writes leave untouched) can stand in for a line number.
      // Checked before the general rule, which would offer `force` and then see it refused.
      if (hasContentEdit && isLineEdit(body.content_edit) && usesLineNumbers(body.content_edit) && body.if_body_rev === undefined) {
        return json(
          {
            error: "precondition_required",
            error_type: "precondition_required",
            field: "if_body_rev",
            message: "content_edit: an edit by line number needs `if_body_rev` (the `body_rev` that came with the lines you read), so a body change — even one that didn't move `updatedAt` — never lands your edit on moved lines. `force` and `if_updated_at` alone don't cover it.",
            hint: "read lines and pass body_rev as if_body_rev, or edit by old_text/new_text",
          },
          428,
        );
      }
      const isTransitionOnly = body.state_transition !== undefined
        && !hasContent
        && !hasAppendPrepend
        && !hasContentEdit
        && body.path === undefined
        && body.metadata === undefined
        && body.created_at === undefined
        && body.createdAt === undefined
        && body.tags === undefined
        && body.links === undefined;
      const isBodyOnlyWithRev = body.if_body_rev !== undefined
        && (hasContent || hasContentEdit || hasAppendPrepend)
        && body.path === undefined
        && body.extension === undefined
        && body.metadata === undefined
        && body.created_at === undefined
        && body.createdAt === undefined
        && body.tags === undefined
        && body.links === undefined
        && body.state_transition === undefined;
      if (!isAppendOnly && !isTransitionOnly && !isBodyOnlyWithRev && body.if_updated_at === undefined && body.force !== true) {
        return json(
          {
            error_type: "precondition_required",
            error: "precondition_required",
            message:
              "update requires `if_updated_at` (the note's `updatedAt` as you read it) or `force: true`.",
            note_id: note.id,
            path: note.path ?? null,
            hint: "re-read the note and pass its `updatedAt` as `if_updated_at`, or pass `force: true` to skip the check",
          },
          428,
        );
      }
      if (body.if_body_rev !== undefined) {
        const currentRev = bodyRevision(note.content);
        if (currentRev !== body.if_body_rev) {
          throw new BodyConflictError(note.id, note.path ?? null, currentRev, body.if_body_rev as string);
        }
      }

      // --- Resolve content_edit into a full content string ---
      let contentOverride = body.content as string | undefined;
      // The lines an edit, append or prepend left, for the reply's `changed` (T-476, core/src/line-edit.ts).
      let changedLines: ChangedBlock[] | undefined;
      let editCount: { replaced: number; changed_more?: true; lines_shifted?: number } | undefined;
      if (hasContentEdit && isLineEdit(body.content_edit)) {
        // A list of edits, a line range or replace_all: the twin of update-note's. All or none.
        try {
          const { content: editedContent, changed, total_lines: _n, ...counts } = applyEdits(note.content, body.content_edit);
          contentOverride = editedContent;
          changedLines = changed;
          editCount = counts;
        } catch (e: any) {
          if (typeof e?.error_type !== "string") throw e;
          const status = e.error_type === "invalid_content_edit" ? 400 : e.error_type === "content_edit_not_found" ? 422 : 409;
          const word = status === 400 ? "bad_request" : status === 422 ? "unprocessable_content" : e.error_type === "content_edit_overlap" ? "overlap" : "ambiguous";
          return json({ error: word, error_type: e.error_type, field: e.field, message: e.message, hint: e.hint }, status);
        }
      } else if (hasContentEdit) {
        const ce = body.content_edit as { old_text?: unknown; new_text?: unknown };
        if (typeof ce?.old_text !== "string" || typeof ce?.new_text !== "string") {
          return json(
            {
              error: "bad_request",
              error_type: "invalid_content_edit",
              field: "content_edit",
              message: "`content_edit` requires { old_text: string, new_text: string }.",
              hint: "pass { old_text: string, new_text: string }",
            },
            400,
          );
        }
        // A note kept with "\r\n" is shown without the "\r": words copied from its lines still find it.
        Object.assign(ce, asKept(note.content, ce.old_text, ce.new_text));
        const idx = note.content.indexOf(ce.old_text as string);
        if (idx < 0) {
          // 422 Unprocessable Entity, not 404: the note exists, the request is
          // syntactically valid, but the search string can't be applied to the
          // current content. Returning 404 implied "note doesn't exist" and
          // confused operators chasing a missing record (#202).
          return json(
            {
              error: "unprocessable_content",
              error_type: "content_edit_not_found",
              field: "content_edit.old_text",
              message: `content_edit: \`old_text\` not found in note "${note.id}". Re-read and retry.`,
              hint: "re-read the note's current content and retry with an old_text that occurs exactly once",
            },
            422,
          );
        }
        const second = note.content.indexOf(ce.old_text, idx + 1);
        if (second >= 0) {
          return json(
            {
              error: "ambiguous",
              error_type: "content_edit_ambiguous",
              field: "content_edit.old_text",
              message: `content_edit: \`old_text\` matches multiple times in note "${note.id}" — must match exactly once. Add surrounding context, or pass replace_all: true to change every one.`,
              hint: "add surrounding context to old_text so it matches exactly once, or pass replace_all: true",
            },
            409,
          );
        }
        contentOverride = note.content.slice(0, idx) + ce.new_text + note.content.slice(idx + ce.old_text.length);
        if (ce.old_text.length > 0) {
          const { content: _c, changed, total_lines: _n, ...counts } = applyEdits(note.content, ce);
          changedLines = changed;
          editCount = counts;
        }
      }

      // --- Plan link removals and pointing (no DB writes yet) ---
      // T-655 Phase 2: a removed link goes from wherever it lives (body brackets, field value, direct row), and
      // `links.point` (D4) rewrites `[[words]]` as `[[path|words]]`. The rows go only after the core UPDATE succeeds,
      // so a conflict leaves the note untouched. Same plan as MCP (core link-writes.ts).
      const linksRemove = body.links?.remove as LinkRemoveItem[] | undefined;
      const linksPoint = body.links?.point as LinkPointItem[] | undefined;
      let linkPlan: LinkEditPlan | null = null;
      if (linksRemove?.length || linksPoint?.length) {
        const current = contentOverride
          ?? (hasAppendPrepend
            ? (body.prepend as string ?? "") + note.content + (body.append as string ?? "")
            : note.content);
        const lo = linkOptFor(db, host, tagScope);
        linkPlan = planLinkEdits(db, note, { remove: linksRemove, point: linksPoint }, current, lo.linkVisible, lo.linkScope);
        if (linkPlan.content !== undefined) contentOverride = linkPlan.content;
      }

      // --- Core update (runs the if_updated_at check atomically) ---
      const updates: any = {};
      if (contentOverride !== undefined) {
        updates.content = contentOverride;
      } else if (hasAppendPrepend) {
        if (body.append !== undefined) updates.append = body.append;
        if (body.prepend !== undefined) updates.prepend = body.prepend;
      }
      if (body.path !== undefined) {
        // Reject NUL / `..` paths at the write surface (vault#589 / FIX 2).
        // Throws PathValidationError → 400 in the outer catch.
        validatePath(body.path);
        assertMoveInFolders(scopeFolders(tagScope.allowed), body.path);
        updates.path = body.path;
      }
      if (body.extension !== undefined) {
        // Validate up front (vault#328). Throws ExtensionValidationError
        // which the outer catch converts to a 400.
        updates.extension = validateExtension(body.extension);
      }
      if (body.metadata !== undefined) {
        // Schema 34 (T-643 §2.6): RFC 7386 JSON Merge Patch + replace_fields + list {add, remove}.
        const replaceFields = Array.isArray(body.replace_fields)
          ? (body.replace_fields as unknown[]).filter((f): f is string => typeof f === "string")
          : undefined;
        const projectedForMerge = new Set<string>(note.tags ?? []);
        for (const t of (body.tags?.add as string[] | undefined) ?? []) projectedForMerge.add(stripTagHash(t));
        for (const t of (body.tags?.remove as string[] | undefined) ?? []) projectedForMerge.delete(stripTagHash(t));
        const resolvedSchemas = loadSchemaConfig(db);
        const mergedSchemaMap = resolveNoteSchemas(resolvedSchemas, { tags: [...projectedForMerge] }).mergedFields;
        const schemaFields = new Map<string, SchemaField>();
        for (const [k, { spec }] of mergedSchemaMap) schemaFields.set(k, spec);
        const incomingMeta = flattenLegacyThemeWrite(
          [...projectedForMerge],
          body.metadata as Record<string, unknown>,
          { forMerge: true },
        )!;
        updates.metadata = mergeMetadata(
          note.metadata as Record<string, unknown> | null | undefined,
          incomingMeta,
          { replaceFields, schemaFields },
        );
      }
      if (linkPlan) {
        const edited = linkPlan.editMetadata((updates.metadata ?? note.metadata) as Record<string, unknown> | null | undefined);
        if (edited) updates.metadata = edited;
      }
      if (body.created_at !== undefined || body.createdAt !== undefined) {
        updates.created_at = body.created_at ?? body.createdAt;
      }
      if (body.if_updated_at !== undefined) {
        updates.if_updated_at = body.if_updated_at;
      }
      if (body.if_body_rev !== undefined) {
        updates.if_body_rev = body.if_body_rev;
      }
      // Compare-and-set state transition (vault#299 Part B). Combinable with
      // other field updates; folds into the same atomic UPDATE.
      const stBody = body.state_transition as { field?: unknown; from?: unknown; to?: unknown } | undefined;
      if (stBody !== undefined) {
        if (typeof stBody.field !== "string" || stBody.field.length === 0) {
          return json(
            {
              error: "bad_request",
              error_type: "invalid_state_transition",
              field: "state_transition.field",
              message: "`state_transition.field` must be a non-empty string.",
              hint: "pass a non-empty string naming the metadata field to transition",
            },
            400,
          );
        }
        updates.state_transition = { field: stBody.field, from: stBody.from, to: stBody.to };
      }

      // --- Strict-schema gate (vault#299 Part A) ---
      // Validate the PROSPECTIVE shape (final tags + merged metadata, incl. a
      // state_transition's `to`) before the write so a rejection leaves the
      // note untouched. Throws SchemaValidationError → 422 in the catch.
      {
        const removeSet = new Set<string>((body.tags?.remove as string[] | undefined) ?? []);
        const projectedTags = new Set<string>((note.tags ?? []).filter((t) => !removeSet.has(t)));
        for (const t of (body.tags?.add as string[] | undefined) ?? []) projectedTags.add(t);
        const baseMeta = updates.metadata ?? ((note.metadata as Record<string, unknown>) ?? {});
        const projectedMeta = stBody !== undefined
          ? { ...baseMeta, [stBody.field as string]: stBody.to }
          : baseMeta;
        gateStrictWrite(store, host, writeCtx, { path: note.path, tags: [...projectedTags], metadata: projectedMeta, defaultTags: (body.tags?.add as string[] | undefined) ?? [], wasPublished: (note.metadata as Record<string, unknown> | undefined)?.published === true, wasTags: note.tags }, tagScope);
      }

      // vault#555 fix 2 — tag and link mutations must bump `updated_at` too,
      // not just core-field (content/path/metadata) changes. Mirrors the MCP
      // `update-note` fix exactly: a tags-only or links-only PATCH with
      // `force: true` (no `if_updated_at`) left `updates` empty, so
      // `store.updateNote` was never even called and `updated_at` never
      // moved despite a real tags/note_tags or links change.
      const hasTagMutation = (body.tags?.add?.length ?? 0) > 0 || (body.tags?.remove?.length ?? 0) > 0;
      const hasLinkMutation = body.links?.add !== undefined || body.links?.remove !== undefined || body.links?.point !== undefined;
      // Content-wikilink warnings (vault#570) gate on the SAME condition
      // `store.updateNote`/`syncWikilinks` use to decide whether to re-sync
      // content wikilinks at all — a tags/links-only PATCH must not
      // spuriously re-warn about pre-existing broken links this call never
      // touched.
      const contentChanged = updates.content !== undefined
        || updates.append !== undefined
        || updates.prepend !== undefined;
      const skillTypesBeforePatch = skillTypeNames(db);
      const patchTouchedSkill =
        patchIfSkillsRev !== undefined ||
        isSkillTags(note.tags, skillTypesBeforePatch) ||
        isSkillTags(body.tags?.add, skillTypesBeforePatch) ||
        isSkillTags(body.tags?.remove, skillTypesBeforePatch);
      refuseNotificationSideChanges(note, { tags: body.tags, links: body.links });
      store.assertTypeChangeKeepsHistory(note.id, { ...body.tags, newTypes: PENDING_TYPES.get(req)?.names }, { skillAuthority: callerSkillAuthority, standing: writeCtx.standing });
      // R3-P1-01/02: the update, its tag/type changes and its links are several store writes; the `updated` event
      // waits for the last of them and fires once, carrying the note as it then stands (store.holdUpdated). Without
      // this a subscriber heard the new body with the old tags and, when a watched tag or type was removed, never
      // a `remove`.
      const { result: linkWarnings, skills_rev_after: patchRevAfter } = await holdUpdated(store, [note.id], () => withSkillsPrecondition(db, patchIfSkillsRev, patchTouchedSkill, async () => {
        if (Object.keys(updates).length > 0 || hasTagMutation || hasLinkMutation) {
          // Write-attribution (vault#298) — REST update. Stamp the most-recent-
          // write columns on the same UPDATE that bumps updated_at. `updates`
          // may carry no core fields at all (a pure tag/link mutation) — that's
          // fine: `noteOps.updateNote` unconditionally SETs
          // `updated_at`/`last_updated_by`/`last_updated_via` whenever
          // `skipUpdatedAt` isn't set, so this still issues a real UPDATE.
          updates.actor = writeCtx.actor;
          updates.via = writeCtx.via;
          await store.updateNote(note.id, { ...updates, ...linkOptFor(db, host, tagScope), skillAuthority: callerSkillAuthority, standing: writeCtx.standing });
        }

        // --- Remove links (after core UPDATE; conflict would have thrown already) ---
        if (linkPlan) await store.removeLinkRows(note.id, linkPlan.rows, { skillAuthority: callerSkillAuthority });

        // Tags
        if (body.tags?.add?.length) {
          await store.tagNote(note.id, body.tags.add, { newTypes: PENDING_TYPES.get(req)?.names, skillAuthority: callerSkillAuthority, standing: writeCtx.standing });
          await applySchemaDefaults(store, db, [note.id], body.tags.add, callerSkillAuthority, body.tags.remove);
        }
        if (body.tags?.remove?.length) {
          await store.untagNote(note.id, body.tags.remove, { skillAuthority: callerSkillAuthority, standing: writeCtx.standing });
        }

        // Add links. `unresolved_link` / `ambiguous_link` warnings (vault#555,
        // vault#570) — a target that doesn't resolve is queued for lazy
        // resolution (backfills automatically when a matching note is created
        // later); a target matching ≥2 notes is neither linked nor queued.
        // Never silently dropped.
        const warnings: QueryWarning[] = (linkPlan?.unpointed ?? []).map(unpointedWarning);
        if (body.links?.add) {
          for (const link of body.links.add as { target?: string; href?: string; label?: string; relationship: string; metadata?: Record<string, unknown> }[]) {
            const outcome = await store.addLink(note.id, link, linkOptFor(db, host, tagScope));
            if (outcome.status === "ambiguous") {
              warnings.push(ambiguousLinkWarning(link.target!, link.relationship, outcome.candidates.length));
            } else if (outcome.status === "queued") {
              warnings.push(unresolvedLinkWarning(link.target!, link.relationship));
            }
          }
        }
        return warnings;
      }));

      // Response shape: full Note (back-compat default) or lean NoteIndex
      // (vault#285 friction point 2.response — opt-out for callers making
      // frequent small edits to large notes). Mirror the MCP `update-note`
      // `include_content` knob exactly, *and* `validation_status` attachment
      // (vault#287) so HTTP and MCP consumers see the same schema-validation
      // signal. Recipe matches `core/src/mcp.ts:751` — attach to the full
      // Note first, then carry the field across the lean conversion (since
      // `toNoteIndex` drops unknown fields).
      const updatedNote = await store.getNote(note.id);
      if (updatedNote === null) return json({ error: "Note disappeared", error_type: "not_found" }, 404);
      // Content-wikilink warnings (vault#570) — `store.updateNote` above
      // already ran `syncWikilinks` when `contentChanged`; this PATCH
      // handles a single note (no batch-sibling forward-ref to wait for),
      // so compute right away against the committed content.
      if (contentChanged) {
        linkWarnings.push(...getContentWikilinkWarnings(db, note.id, updatedNote.content, linkOptFor(db, host, tagScope).linkVisible));
      }
      let validated: any = attachValidationStatus(store, db, updatedNote, buildNoteVisibility(db, tagScope.allowed, tagScope.raw, tagScope.skillsPin));
      // Tag-scope (vault#568): the update response echoes the STORED note, so
      // without this a scoped caller could recover a co-tagged note's full tag
      // set with a no-op PATCH — the read-path scrub would be trivially
      // bypassable. The validation_status scrub rides along for the same
      // reason (#555 only wired it to the read paths).
      validated = scrubNoteTagsByScope(validated, tagScope.allowed, tagScope.raw);
      if (validated.validation_status) {
        const vs = scrubValidationStatusByScope(validated.validation_status, tagScope.allowed, tagScope.raw);
        if (vs === undefined) { const { validation_status: _d, ...rest } = validated; validated = rest; }
        else validated = { ...validated, validation_status: vs };
      }
      // Echo hydrated links when a link mutation was part of this request,
      // OR the caller explicitly asked for them via `?include_links=true`
      // (vault feedback #8). Previously the update response omitted links
      // entirely (`getNote` populates tags but not links), forcing callers
      // to re-GET with `?include_links=true` just to confirm a link they
      // had just added/removed. Additive field, scoped to UPDATE: present
      // only when mutated or requested. Mirrors the GET / query-notes
      // hydration call form exactly (`linkOps.getLinksHydrated`).
      const linkMutated = body.links?.add !== undefined || body.links?.remove !== undefined || body.links?.point !== undefined;
      if (echoLinksForm.form === "slice") {
        validated.links = linksForRecord(db, updatedNote.id, echoLinksForm, linkViewFor(db, tagScope));
      } else if (linkMutated || echoLinksForm.form === "grouped") {
        // T-655 D11: the record's links, grouped, read in the writer's view: a write token tag-scoped to #work
        // mustn't learn about a #personal note it happened to link to.
        validated.links = groupedLinks(db, updatedNote.id, linkViewFor(db, tagScope));
      }
      // An applet the app can't run says so (T-721, applet-record.ts appletWarning).
      const updatedApplet = restAppletWarning(updatedNote, tagScope);
      const scopedLinkWarnings = [...narrowWriteWarnings(db, linkWarnings, tagScope), ...(updatedApplet ? [updatedApplet] : [])];
      if (scopedLinkWarnings.length > 0) validated.warnings = scopedLinkWarnings;
      const includeContentResp = body.include_content !== false;
      // T-476: an edit, append or prepend answers with the lines it left, so the caller needn't read again.
      if (changedLines === undefined && contentOverride === undefined && hasAppendPrepend) {
        changedLines = addedBlocks(updatedNote.content, typeof body.prepend === "string" ? body.prepend : undefined, typeof body.append === "string" ? body.append : undefined);
      }
      const edited = changedLines !== undefined ? { changed: changedLines, total_lines: countLines(updatedNote.content), body_rev: bodyRevision(updatedNote.content), ...editCount } : {};
      // `created: false` is appended to every update-path response so
      // sync-loop callers using `if_missing: "create"` can distinguish
      // the two branches without a separate query (vault#309). The
      // create-branch response above carries `created: true`.
      const includePatchRev = patchRevAfter !== undefined && !patchHideSkills && (patchTouchedSkill || isSkillTags(updatedNote.tags, skillTypeNames(db)));
      const patchHeaders = includePatchRev ? { "X-Parachute-Skills-Rev-After": patchRevAfter } : undefined;
      if (includeContentResp) return Response.json({ ...validated, created: false, ...edited, ...(includePatchRev ? { skills_rev_after: patchRevAfter } : {}) }, { status: 200, headers: patchHeaders });
      const lean: any = toNoteIndex(validated);
      const vs = (validated as any).validation_status;
      if (vs !== undefined) lean.validation_status = vs;
      // Carry the link echo across the lean conversion — `toNoteIndex`
      // drops unknown fields, same as the `validation_status` recipe above.
      if (validated.links !== undefined) lean.links = validated.links;
      if (scopedLinkWarnings.length > 0) lean.warnings = scopedLinkWarnings;
      lean.created = false;
      Object.assign(lean, edited);
      if (includePatchRev) lean.skills_rev_after = patchRevAfter;
      return Response.json(lean, { status: 200, headers: patchHeaders });
    } catch (e: any) {
      const r = conflictResponse(e);
      if (r) return r;
      throw e;
    }
  }

  // DELETE /notes/:idOrPath — vault:write (no admin gate; consistent with verbForMethod)
  if (method === "DELETE") {
    // T-412: `?erase_history=true` also erases every version (no tombstone). routing.ts has already required admin
    // for any value but false. Erasing can't be undone, so it takes only an exact id or path (resolveNoteExact).
    const erase = url.searchParams.get("erase_history");
    if (erase !== null && erase !== "true" && erase !== "false") {
      return json({ error: "erase_history must be true or false", error_type: "invalid_request", field: "erase_history" }, 400);
    }
    let note: Note | null;
    if (erase === "true") {
      const found = resolveForErase(store, idOrPath, scopeVisible);
      if (found instanceof Response) return found;
      note = found.note;
    } else {
      note = await resolveNote(store, idOrPath, scopeVisible);
    }
    if (!note) return json({ error: "Not found", error_type: "not_found" }, 404);
    // Tag-scope: can't delete what you can't read. 404 (not 403) for the
    // same no-leak reason as the read paths.
    if (!noteVisibleWithSkillsPin(db, note, tagScope.allowed, tagScope.raw, tagScope.skillsPin)) {
      return json({ error: "Not found", error_type: "not_found" }, 404);
    }
    const rawDelIfSkillsRev = url.searchParams.get("if_skills_rev") ?? undefined;
    if (rawDelIfSkillsRev !== undefined && !isValidIfSkillsRev(rawDelIfSkillsRev)) return invalidIfSkillsRevResponse();
    const delIfSkillsRev = rawDelIfSkillsRev as string | undefined;
    const delHideSkills = skillsAreHidden(db, tagScope);
    if (delIfSkillsRev !== undefined && delHideSkills) return conflictResponse(new SkillsConflictError(delIfSkillsRev))!;
    const delIsSkill = isSkillTags(note.tags, skillTypeNames(db));
    const { result: delPayload, skills_rev_after: delRevAfter } = await withSkillsPrecondition(db, delIfSkillsRev, delIsSkill, async () => {
      if (erase === "true") {
        const r = await store.forgetNote(note.id, { actor: writeCtx.actor, via: writeCtx.via, skillAuthority: callerSkillAuthority, standing: writeCtx.standing });
        return { deleted: true, id: note.id, history_erased: { versions_deleted: r.versionsDeleted, blobs_deleted: r.blobsDeleted } };
      }
      await store.deleteNote(note.id, { actor: writeCtx.actor, via: writeCtx.via, skillAuthority: callerSkillAuthority, standing: writeCtx.standing });
      return { deleted: true, id: note.id };
    });
    const includeDelRev = delRevAfter !== undefined && !delHideSkills && (delIfSkillsRev !== undefined || delIsSkill);
    return Response.json(
      includeDelRev ? { ...delPayload, skills_rev_after: delRevAfter } : delPayload,
      { status: 200, headers: includeDelRev ? { "X-Parachute-Skills-Rev-After": delRevAfter } : undefined },
    );
  }

  return json({ error: "Method not allowed", error_type: "method_not_allowed" }, 405);
}
