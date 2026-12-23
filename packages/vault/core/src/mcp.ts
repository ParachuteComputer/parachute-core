import { notificationCreatePlan, refuseNotificationSideChanges } from "./notifications.js";
import type { ResultDeprecation } from "./mcp-result.js";
import { getImportedVersion, parseHistorySelector, projectHistoryRow } from "./history-import.js";
import { Database } from "bun:sqlite";
import type { Store, Note, QueryOpts, Attachment } from "./types.js";
import { filterAttachmentsForDisplay, parseTranscriptionAttachOptions } from "./transcription/segments.js";
import { transactionAsync } from "./txn.js";
import * as noteOps from "./notes.js";
import { filterMetadata, MAX_BATCH_SIZE, validateExtension, ExtensionValidationError, validatePath } from "./notes.js";
import { normalizePath } from "./paths.js";
import { isNoteIdShape, ULID_REGEX } from "./ulid.js";
import { countNoteVersions } from "./history.js";
import { QueryError } from "./query-operators.js";
import { TAG_EXPAND_MODES, stripTagHash, suggestSimilarTag, type TagExpandMode } from "./tag-hierarchy.js";
import {
  collectUnknownTagWarnings,
  emptySearchWarning,
  ignoredParamWarning,
  truncatedResultsWarning,
  clampListLimit,
  offsetPagingRefusal,
  computeSearchDidYouMean,
  collectScanWarnings,
  assertNoAggregateScan,
  searchDidYouMeanWarning,
  searchAnyWordWarning,
  embeddingsPendingWarning,
  type QueryWarning,
} from "./query-warnings.js";
import { SEARCH_MODES, buildLiteralSearchQuery, isValidSearchMode, type SearchMode } from "./search-query.js";
import { anyTermsQuery, anyWordFallbackQuery, effectiveHybridAuto, HYBRID_TEXT, isQuestionShaped } from "./hybrid.js";
import * as linkOps from "./links.js";
import * as linkReads from "./link-reads.js";
import { planLinkEdits, fieldLinkProblem, unpointedWarning } from "./link-writes.js";
import type * as linkWrites from "./link-writes.js";
import {
  resolveStructuredLinkNote,
  getUnresolvedLinksForNote,
  getUnresolvedLinksForNotes,
  narrowByVisibleBrokenness,
  sqlHasBrokenLinks,
  getAmbiguousLinksForNote,
  getAmbiguousLinksForNotes,
  narrowByVisibleAmbiguity,
  sqlHasAmbiguousLinks,
  getContentWikilinkWarnings,
  ambiguousLinkWarning,
  unresolvedLinkWarning,
  isUriShaped,
} from "./wikilinks.js";
import * as tagSchemaOps from "./tag-schemas.js";
import type { TagFieldSchema } from "./tag-schemas.js";
import {
  loadSchemaConfig,
  resolveNoteSchemas,
  SchemaValidationError,
  strictViolations,
  type ValidationWarning,
} from "./schema-defaults.js";
import {
  BUILTIN_TYPES,
  BuiltinRecordError,
  flattenLegacyThemeWrite,
  isBuiltinTypeName,
  validateBuiltinRecord,
} from "./builtin-types.js";
import type { BuiltinWriteStanding } from "./store.js";
import { holdUpdated } from "./store.js";
import {
  expandContent,
  DEFAULT_EXPAND_DEPTH,
  MAX_EXPAND_DEPTH,
  type ExpandContext,
  type ExpandMode,
} from "./expand.js";
import {
  parseContentRange,
  applyContentRange,
  contentRangeRequiresContent,
  parseAttachmentContentRange,
  alignByteWindow,
} from "./content-range.js";
import { addedBlocks, applyEdits, asKept, bodyRevision, countLines, findInLines, IF_BODY_REV_HINT, isLineEdit, isValidIfBodyRev, parseLineRange, readLines, usesLineNumbers, type ChangedBlock } from "./line-edit.js";
import { MCP_TOOL_MANIFEST } from "./mcp-manifest.js";
import { findRetypeConflicts, retypeHint } from "./conformance.js";
import { MigrateRequestError, runMigrateRequest } from "./migrate-tag-field.js";
import {
  BLOCKED_ATTACHMENT_EXTENSIONS,
  BLOCKED_ATTACHMENT_MIME_EXTENSIONS,
  ATTACHMENT_MIME_TYPES,
  sanitizeAttachmentExtension,
  mimeForAttachmentExtension,
  contentTypeForAttachmentPath,
} from "./attachment/policy.js";
import {
  computeTicketTtlMs,
  generateTicketId,
  MAX_TICKET_UPLOAD_BYTES,
  type AttachmentTicket,
  type AttachmentTicketProvider,
} from "./attachment/tickets.js";
import {
  MAX_ATTACHMENT_IMAGE_BYTES,
  type AttachmentBytesProvider,
} from "./attachment/bytes-provider.js";
import { MAX_INLINE_ATTACHMENT_BYTES, readInlineFile } from "./attachment/inline.js";
import { attachShapeHints } from "./shape-hints.js";
import { attachDeclaredFields } from "./type-declare.js";
import { attachNameWarnings, attachNearTypeWarnings, foldTypeFilter, nearSchemaWarnings, nearTypeWarnings, prepareCallTypes, refreshTypes, tagKinds, translateTagNames, type LegacyNameWarning } from "./tag-kind.js";
import { allowsSkillWrite, AppletWriteError, hasAppletType, isSkillTags, refuseAppletWrite, refuseSkillWrite, skillAuthorityFromMay, skillRelabel, skillTypeNames, SkillWriteError, type SkillAuthority } from "./skills.js";
import { computeSkillsRev, isValidIfSkillsRev, SkillsConflictError, skillsHiddenForPin, withSerializedAsyncTxn } from "./skills-rev.js";
import { APPLET_ACCESS_HINT, APPLET_TAG, appletAccessShapeProblem, appletCodePath, appletIdOf, appletWarning, inferAppletCreateCode } from "./applet-record.js";
import { linksFor, openingApplets, type AppAddress, type OpeningApplet, type RecordLinks } from "./app-links.js";
import { AppletCheckInputError, appletSiblingFiles, checkAppletBody, checkAppletNote, parseAppletCheckRequest } from "./applet-check.js";

/** Most applet records read to find which open a written record (T-476): a vault with more names the first found. */
const MAX_APPLETS_READ = 50;

/**
 * A single MCP tool-result content block. Mirrors the subset of the MCP SDK's
 * `CallToolResult.content` shape this codebase actually emits — a plain text
 * block (the existing, universal shape) or a real image block (`read-attachment`'s
 * image branch, D3). Kept as a local, minimal type rather than importing the
 * SDK's own (broader — audio, resource links, ...) union, since core has no
 * dependency on `@modelcontextprotocol/sdk` today and this is the only shape
 * any tool here produces.
 */
export type McpContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

export interface McpToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  execute: (params: Record<string, unknown>) => unknown | Promise<unknown>;
  /**
   * Minimum scope verb the caller must hold for THIS vault to see + invoke
   * the tool. `read` for pure queries, `write` for mutations, `admin` for
   * operator-only surfaces (`prune-schema` in core; `manage-token` in the
   * server layer). The MCP HTTP layer filters
   * `tools/list` by this field and verb-gates `tools/call` against it; the
   * filter is the primary defense, the inner gate is defense-in-depth.
   *
   * Pre-v19 unstamped tools default to `write` at the dispatch layer so a
   * future addition that forgets to stamp this gets the safer treatment.
   */
  requiredVerb: "read" | "write" | "admin";
  /**
   * OPTIONAL override for how `execute()`'s return value becomes MCP
   * `content` blocks. Every tool WITHOUT this wraps its result as the single
   * `JSON.stringify` text block the HTTP layer has always produced
   * (`src/mcp-http.ts`) — unchanged default behavior. `read-attachment`'s
   * image branch is the only current user: it needs a REAL `{type:"image"}`
   * block alongside the row-JSON text block so the model actually SEES the
   * picture, not just its metadata (D3, attachments-for-agents design "the
   * one wrapper change").
   */
  resultContent?: (result: unknown) => McpContentBlock[];
  /** A deprecated note tool's refresh nudge, for `structuredContent` (mcp-result.ts, mcp-records.ts). */
  deprecation?: ResultDeprecation;
}

/**
 * The store-bound behavior half of a tool, keyed by tool `name`.
 * `generateMcpTools` builds one of these per tool, then zips it with the
 * matching {@link MCP_TOOL_MANIFEST} entry (which owns name/description/
 * inputSchema/requiredVerb) to produce the final {@link McpToolDef}. Splitting
 * behavior from metadata is what lets the pure-data manifest live in a
 * `bun:sqlite`-free module a front-of-house layer can import.
 */
interface McpToolExecutor {
  name: string;
  execute: (params: Record<string, unknown>) => unknown | Promise<unknown>;
  resultContent?: (result: unknown) => McpContentBlock[];
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Build a plain `Error` carrying a stable `error_type` (+ optional `field`/
 * `hint`) as duck-typed extra properties — the same pattern `QueryError`
 * uses for its optional structured fields. For validation leaves that don't
 * warrant a dedicated exported class (one caller-facing shape, not a reusable
 * domain error), this is what lets the door's refusal mapping
 * (`core/src/mcp-refusal.ts`) answer an `isError` refusal with its `error_type`
 * and fields instead of an `internal_error` (vault#554, T-476).
 */
function structuredError(
  message: string,
  fields: { error_type: string; field?: string; hint?: string } & Record<string, unknown>,
): Error {
  return Object.assign(new Error(message), fields);
}

const isPlainObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const isNameString = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";

/**
 * A wrongly shaped argument refused before anything is written (T-476). Each shape here used to reach string or
 * array code and throw a TypeError (`path.replace is not a function`), which a door counts as a server fault; a
 * single create had often already written its note by then, so the caller saw an error for a write that happened.
 * `index` names the batch item. Messages say `content` / `metadata` / `notes` so the record door words them.
 */
function shapeError(field: string, message: string, hint: string, index?: number): Error {
  const where = index === undefined ? "" : `In item ${index} of \`notes\`: `;
  return structuredError(where + message, { error_type: "invalid_query", field, hint, ...(index === undefined ? {} : { index }) });
}

/**
 * What a link's relationship should be (T-655 B12). It used to say "any word", which grew near-duplicate names
 * (`related`, `relates-to`, `related_to`) that a query by relationship then splits. Reusing the vault's own names
 * keeps one meaning per name.
 */
const RELATIONSHIP_HINT = '"relationship": "mentions". Reuse a name the vault already uses (a record\'s links and its types\' relationships show them); a new one is lowercase-kebab-case, e.g. "part-of"';

/**
 * Structured links (`links` on create, `links.add` / `links.remove` on update): each `{target, relationship}` with a
 * non-empty string target. Adding needs a relationship too, with no default: a link without one is refused (before
 * T-476 it crashed when the target existed and was lost when it didn't). On remove a relationship may be left out (#175).
 */
function checkLinkEntries(links: unknown, field: string, index?: number, needsRelationship = true): void {
  if (links === undefined || links === null) return;
  if (!Array.isArray(links)) {
    throw shapeError(field, `\`${field}\` must be an array of {target, relationship}.`, '[{"target": "People/Ada", "relationship": "mentions"}]', index);
  }
  links.forEach((link, i) => {
    if (!isPlainObject(link)) {
      throw shapeError(`${field}.${i}`, `\`${field}[${i}]\` must be an object {target, relationship}.`, '{"target": "People/Ada", "relationship": "mentions"}', index);
    }
    // T-655 Phase 2: a link out of the vault names `href` instead of `target`.
    if (!isNameString(link.target) && !(typeof link.href === "string" && link.href.trim() !== "")) {
      throw shapeError(`${field}.${i}.target`, `\`${field}[${i}].target\` must be a record's path, title or id (or \`href\`, a URI, for a link out).`, '"target": "People/Ada"', index);
    }
    const rel = link.relationship;
    if (needsRelationship ? !isNameString(rel) : rel !== undefined && rel !== null && typeof rel !== "string") {
      const what = needsRelationship ? "is required: what the link means." : "must be a string.";
      throw shapeError(`${field}.${i}.relationship`, `\`${field}[${i}].relationship\` ${what}`, RELATIONSHIP_HINT, index);
    }
    // T-655 B1, B5: an added link may not be a `wikilink` (that name is the body's), and its metadata is an object.
    // Removing a wikilink stays allowed: it takes the [[...]] out of the body too. A remove names an href by what is
    // stored, so it isn't held to the add's scheme rule: a file: link recorded before T-1527 can still be removed.
    if (needsRelationship) {
      const problem = linkOps.linkEntryProblem(link);
      if (problem) throw shapeError(`${field}.${i}.${problem.field}`, `\`${field}[${i}]\`: ${problem.message}`, problem.hint, index);
    } else if (link.href !== undefined && link.href !== null && (typeof link.href !== "string" || !isUriShaped(link.href.trim()))) {
      throw shapeError(`${field}.${i}.href`, `\`${field}[${i}].href\` must be a URI with a scheme (https://…, mailto:…, doi:…).`, '"href": "https://example.org/paper"', index);
    }
  });
}

/**
 * A record's fields (`metadata` here) are an object of field names to values (T-476, Agent Building Night). Some MCP
 * clients send an object argument as its JSON text: `"{\"status\":\"open\"}"`. Before, that text was stored as the
 * record's fields (a new type then declared none), crashed validation on a type that has fields, and an update
 * spread it into one field per character; the AI saw its fields come back as text and wrote them into the body
 * instead. JSON text that holds an object is read as that object; any other shape is refused before a write. The
 * same goes for query-notes' `metadata` filter, which a JSON-text filter used to turn into one key per character.
 */
function readFieldsArg(item: Record<string, unknown>, index?: number): void {
  const v = item.metadata;
  // null (or empty text) is how many clients send an optional they aren't using: nothing to set (an update used to
  // crash on null).
  if (v === null || (typeof v === "string" && v.trim() === "")) {
    delete item.metadata;
    return;
  }
  if (v === undefined || isPlainObject(v)) return;
  if (typeof v === "string") {
    try {
      const parsed: unknown = JSON.parse(v);
      if (isPlainObject(parsed)) {
        item.metadata = parsed;
        return;
      }
    } catch {
      // not JSON: refused below
    }
  }
  throw shapeError("metadata", "`metadata` must be an object of field names to values.", '{"status": "open", "due": "2026-12-05"}', index);
}

/** D4: `links.point` is `[{words, target}]`: which record a body link's words mean. */
function checkPointEntries(point: unknown, index?: number): void {
  if (point === undefined || point === null) return;
  const ok = Array.isArray(point) && point.every((p) => isPlainObject(p) && isNameString(p.words) && isNameString(p.target));
  if (!ok) throw shapeError("links.point", "`links.point` must be an array of {words, target}: the words of a [[link]] in the body, and the record they mean.", '[{"words": "Ada", "target": "People/Ada Lovelace"}]', index);
}

/** create-note's arguments, every item, before any write (T-476): what the tool would otherwise crash on. */
function checkCreateShapes(batch: unknown, items: unknown[]): void {
  if (batch !== undefined && batch !== null && !Array.isArray(batch)) {
    throw shapeError("notes", "`notes` must be an array of notes.", "an array of objects, each with `path`, `content` and the rest");
  }
  const batched = Array.isArray(batch);
  items.forEach((raw, n) => {
    const index = batched ? n : undefined;
    if (!isPlainObject(raw)) throw shapeError("notes", "This entry must be an object, not a list or a single value.", "an object with `path`, `content` and the rest", index);
    const item = raw;
    for (const key of ["path", "content", "created_at"] as const) {
      const v = item[key];
      if (v !== undefined && v !== null && typeof v !== "string") {
        throw shapeError(key, `\`${key}\` must be a string.`, key === "created_at" ? "an ISO-8601 timestamp" : key === "path" ? '"Notes/A"' : "the text, as one string", index);
      }
    }
    const tags = item.tags;
    if (tags !== undefined && tags !== null && (!Array.isArray(tags) || tags.some((t) => typeof t !== "string"))) {
      throw shapeError("tags", "`tags` must be an array of names.", '["garden", "idea"]', index);
    }
    checkLinkEntries(item.links, "links", index);
    readFieldsArg(item, index);
  });
}

/**
 * query-notes' `since`: what changed since then, so edits to older notes count.
 * It becomes a `date_filter` on `updated_at`, so every path through the tool
 * (plain, search, semantic, aggregate) reads it the same way. Combined with
 * another date filter it refuses: one would otherwise be dropped or fail with an
 * error naming a filter the caller didn't send.
 */
function withSinceFilter(params: Record<string, unknown>): Record<string, unknown> {
  // Null is how many clients send an optional they aren't using.
  if (params.since === undefined || params.since === null) return params;
  const others = ["date_from", "date_to", "date_filter"].filter((k) => params[k] !== undefined && params[k] !== null);
  if (others.length > 0) {
    throw new QueryError(
      `cannot combine since with ${others.join(", ")} — since is shorthand for date_filter on updated_at; pass one or the other`,
      "INVALID_QUERY",
    );
  }
  if (typeof params.since !== "string") {
    throw new QueryError(
      `invalid since: ${JSON.stringify(params.since)} — must be an ISO-8601 date/timestamp string (e.g. "2026-07-09" or "2026-07-09T00:00:00.000Z").`,
      "INVALID_QUERY",
    );
  }
  const { since, date_from: _from, date_to: _to, ...rest } = params;
  return { ...rest, date_filter: { field: "updated_at", from: since } };
}

function requireNoteReference(value: unknown): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw structuredError("`id` is required", {
      error_type: "missing_required_field",
      field: "id",
      hint: "pass the note's id or path (or its unique H1 title, or the unique last part of its path)",
    });
  }
  return value;
}

/**
 * Resolve a note identifier — tries ID first, then case-insensitive
 * path match, then (additive fallback) an H1-title match. Works
 * everywhere a note reference is accepted (query-notes `id`, update-note
 * `id`, delete-note `id`, find-path anchors).
 *
 * Path-with-extension form (vault#330 S1): a trailing `.<ext>` matching
 * the extension pattern (`/^[a-z0-9]{1,16}$/i`) is parsed as
 * `(path, extension)` to disambiguate notes that share a path
 * differing only by extension. Mirrors the wikilink ambiguity policy
 * from vault#328.
 *
 * On ambiguous path with no extension hint, `getNoteByPath` throws
 * `AmbiguousPathError` — `resolveNote` propagates it so MCP / REST
 * handlers can surface a clear 4xx rather than picking arbitrarily.
 *
 * Title fallback (additive): reached only when id AND path/extension
 * BOTH miss cleanly (no throw). Resolves via `noteOps.getNoteByTitle` —
 * the note whose first `# ` content line equals `idOrPath`, exactly one
 * match required. Same [[wikilink]] semantics as `resolveWikilink`; exact
 * id/path always wins first.
 *
 * Last-part fallback (T-476 gptsim): when no H1 title matched either, the one
 * record whose path ends in `/<idOrPath>` (no slash in it). On by default here,
 * since this is MCP's resolver; pass `{ lastPart: false }` where a miss must stay
 * a miss (an upsert makes the path it names). `resolveVisibleNote` and REST leave
 * it off unless asked.
 */
export function resolveNote(db: Database, idOrPath: string, visible?: (note: Note) => boolean, opts: { lastPart?: boolean } = {}): Note | null {
  const lastPart = opts.lastPart ?? true;
  if (visible) return resolveVisibleNote(db, idOrPath, visible, { lastPart });
  // Try ID match first (fast, indexed)
  const byId = noteOps.getNote(db, idOrPath);
  if (byId) return byId;
  // Path-with-extension form: `Tabular/budget.csv` → (path="Tabular/
  // budget", extension="csv"). Only kicks in when the suffix looks
  // like an extension AND a `(path, ext)` row exists. Fall through to
  // the no-extension lookup if not (so `Recipe.v2` where `v2` isn't a
  // real extension still finds Recipe.v2 by exact-path).
  const extMatch = idOrPath.match(/^(.*)\.([a-z0-9]{1,16})$/i);
  if (extMatch) {
    const explicit = noteOps.getNoteByPath(db, extMatch[1]!, extMatch[2]!);
    if (explicit) return explicit;
  }
  const byPath = noteOps.getNoteByPath(db, idOrPath);
  if (byPath) return byPath;
  const byTitle = noteOps.findNotesByTitle(db, idOrPath);
  if (byTitle.length) return byTitle.length === 1 ? noteOps.getNote(db, byTitle[0]!.id) : null;
  return lastPart ? byBasename(db, idOrPath, () => true) : null;
}

/**
 * The last fallback: a record named by the last part of its path (`Night Transfers` for `Sources/Night Transfers`),
 * when exactly one visible record ends that way. The vault's own brief says records live at `Folder/Title`, so that
 * last part is what an AI calls a record's title; before this, `id: "Night Transfers"` found nothing unless the body
 * opened with `# Night Transfers` (T-476 gptsim: GPT and Claude both asked by that name). Links already resolve
 * basenames this way ({@link noteOps.findNotesByBasename}); two or more matches stay not found, as titles do.
 */
function byBasename(db: Database, ref: string, visible: (note: Note) => boolean): Note | null {
  // the last part only: a ref with a slash names a path, and a path that isn't there is not found
  if (!ref.trim() || ref.includes("/")) return null;
  const hits = noteOps.findNotesByBasename(db, ref).map((m) => noteOps.getNote(db, m.id)).filter((n): n is Note => !!n && visible(n));
  return hits.length === 1 ? hits[0]! : null;
}

/**
 * The note a reference names exactly, for an act that can't be undone (erasing history, T-412): its id, or its path
 * compared case-sensitively, where a trailing `.<ext>` may also be read as the extension (as resolveNote reads it).
 * No case folding and no H1-title fallback, and more than one match is refused with AmbiguousPathError, so it never
 * picks a note the caller didn't name: `inbox/today` can't reach `Inbox/Today`. Notes `visible` rejects count as
 * absent.
 */
export function resolveNoteExact(db: Database, ref: string, visible?: (note: Note) => boolean): Note | null {
  const seen = (n: Note | null) => (n && (!visible || visible(n)) ? n : null);
  const byId = seen(noteOps.getNote(db, ref));
  if (byId) return byId;
  const ids = new Set<string>();
  for (const r of db.prepare("SELECT id FROM notes WHERE path = ?").all(ref) as { id: string }[]) ids.add(r.id);
  const extMatch = ref.match(/^(.*)\.([a-z0-9]{1,16})$/i);
  if (extMatch) {
    for (const r of db.prepare("SELECT id FROM notes WHERE path = ? AND extension = ?").all(extMatch[1]!, extMatch[2]!) as { id: string }[]) ids.add(r.id);
  }
  const hits = [...ids].map((id) => seen(noteOps.getNote(db, id))).filter((n): n is Note => n !== null);
  if (hits.length > 1) throw new noteOps.AmbiguousPathError(ref, hits.map((n) => ({ id: n.id, extension: n.extension ?? "md" })));
  return hits[0] ?? null;
}

/**
 * `resolveNote` for a caller who sees only the notes `visible` admits (a
 * tag-scoped pass, an anonymous /view). Each step treats a note it can't see
 * as absent and moves on, so a hidden note changes nothing about how a
 * reference resolves: not by an ambiguity error (its id, extension or the
 * count), not by shadowing a visible path or title, not by a 404 where a
 * visible note would have been found. Ambiguity is decided among visible
 * candidates only.
 */
export function resolveVisibleNote(db: Database, idOrPath: string, visible: (note: Note) => boolean, opts: { lastPart?: boolean } = {}): Note | null {
  const seen = (n: Note | null) => (n && visible(n) ? n : null);
  const byId = seen(noteOps.getNote(db, idOrPath));
  if (byId) return byId;
  const extMatch = idOrPath.match(/^(.*)\.([a-z0-9]{1,16})$/i);
  const visibleOf = (ids: string[]) => ids.map((id) => noteOps.getNote(db, id)).filter((n): n is Note => !!n && visible(n));
  if (extMatch) {
    // Paths compare case-insensitively, so `report.md` may match a hidden
    // `Report.md` row too: filter every candidate, never pick one first.
    const rows = db.prepare(
      "SELECT id FROM notes WHERE path = ? COLLATE NOCASE AND LOWER(extension) = ? ORDER BY rowid",
    ).all(extMatch[1]!, extMatch[2]!.toLowerCase()) as { id: string }[];
    const explicit = visibleOf(rows.map((r) => r.id))[0];
    if (explicit) return explicit;
  }
  const atPath = (db.prepare("SELECT id FROM notes WHERE path = ? COLLATE NOCASE").all(idOrPath) as { id: string }[]).map((r) => r.id);
  const byPath = visibleOf(atPath);
  if (byPath.length === 1) return byPath[0]!;
  if (byPath.length > 1) {
    throw new noteOps.AmbiguousPathError(idOrPath, byPath.map((n) => ({ id: n.id, extension: n.extension ?? "md" })));
  }
  const byTitle = visibleOf(noteOps.findNotesByTitle(db, idOrPath).map((m) => m.id));
  return byTitle.length === 1 ? byTitle[0]! : byTitle.length || !opts.lastPart ? null : byBasename(db, idOrPath, visible);
}

function requireNote(db: Database, idOrPath: string, visible?: (note: Note) => boolean): Note {
  const note = resolveNote(db, idOrPath, visible);
  if (!note) {
    throw structuredError(`Note not found: "${idOrPath}"`, { error_type: "not_found", field: "id" });
  }
  return note;
}

/**
 * Remove [[wikilink]] brackets from note content for a specific target.
 * Handles [[Target]], [[Target|alias]], [[Target#section]].
 */
function removeWikilinkBrackets(content: string, targetPath: string): string {
  // Match [[TargetPath...]] with optional alias/anchor, replace with display text
  const escaped = targetPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // [[Target|alias]] → alias
  content = content.replace(
    new RegExp(`\\[\\[${escaped}\\|([^\\]]+)\\]\\]`, "gi"),
    "$1",
  );
  // [[Target#section]] → Target#section (just remove brackets)
  content = content.replace(
    new RegExp(`\\[\\[${escaped}(#[^\\]]+)?\\]\\]`, "gi"),
    `${targetPath}$1`,
  );
  return content;
}

// ---------------------------------------------------------------------------
// read-attachment helpers (Wave 2 model lane — D2-D5)
// ---------------------------------------------------------------------------

/** Non-`text/*` mime types `read-attachment` still treats as text (D2's "text/* + TEXT_MIMES allowlist"). `text/csv` and `text/markdown` already match `text/*` via ATTACHMENT_MIME_TYPES, so they need no entry here. */
const TEXT_MIME_ALLOWLIST = new Set([
  "application/json",
  "application/ndjson",
  "application/x-ndjson",
  "application/yaml",
  "application/x-yaml",
]);

function baseMime(mimeType: string): string {
  return mimeType.split(";")[0]!.trim().toLowerCase();
}

function isTextMime(mimeType: string): boolean {
  const base = baseMime(mimeType);
  return base.startsWith("text/") || TEXT_MIME_ALLOWLIST.has(base);
}

function isImageMime(mimeType: string): boolean {
  return baseMime(mimeType).startsWith("image/");
}

function isAudioOrVideoMime(mimeType: string): boolean {
  const base = baseMime(mimeType);
  return base.startsWith("audio/") || base.startsWith("video/");
}

/**
 * Effective mime for `read-attachment` — same discipline the REST byte-serve
 * route uses (`src/routes.ts`'s `GET /storage/<path>`): the stored file's
 * EXTENSION wins over the row's `mime_type` column, since the row's mime is
 * caller-asserted at upload time and never verified against the bytes. Falls
 * back to the row's mime_type, then `application/octet-stream`.
 */
function effectiveAttachmentMime(attachment: Attachment): string {
  const ext = sanitizeAttachmentExtension(attachment.path);
  return ATTACHMENT_MIME_TYPES[ext] ?? attachment.mimeType ?? "application/octet-stream";
}

/** Stat the attachment's bytes, or throw the `attachment_binary_missing` refusal (D5's "row outlived bytes" case — e.g. an audio-retention eviction). */
async function statAttachmentOrMissing(
  attachment: Attachment,
  provider: AttachmentBytesProvider,
): Promise<{ size: number }> {
  const stat = await provider.stat(attachment);
  if (!stat) {
    throw structuredError(`Attachment binary missing: "${attachment.id}"`, {
      error_type: "attachment_binary_missing",
      how_to:
        "the attachment row exists but its bytes are gone (e.g. an audio-retention eviction after transcription) — this content can't be read",
    });
  }
  return stat;
}

/**
 * Text branch: byte-windowed read using the exact query-notes pagination
 * contract (`content`/`content_offset`/`content_total_length`/
 * `content_next_offset`). Does a BOUNDED positional read — never the whole
 * file — via `alignByteWindow` (see its doc comment for the exact window
 * the provider is asked to fetch).
 */
async function readTextAttachment(
  attachment: Attachment,
  mimeType: string,
  params: Record<string, unknown>,
  provider: AttachmentBytesProvider,
): Promise<Record<string, unknown>> {
  const range = parseAttachmentContentRange(params.content_offset, params.content_length);
  const stat = await statAttachmentOrMissing(attachment, provider);
  const total = stat.size;

  if (range.offset >= total) {
    return {
      attachment_id: attachment.id,
      mime_type: mimeType,
      content: "",
      content_offset: total,
      content_total_length: total,
      content_next_offset: null,
    };
  }

  const rawStart = Math.max(0, range.offset - 3);
  // +1: alignByteWindow's end-boundary check reads the byte AT the window's
  // exclusive end — see its doc comment precondition.
  const rawEnd = Math.min(total, range.offset + range.length + 1);
  const raw = await provider.readRange(attachment, rawStart, rawEnd);
  const fields = alignByteWindow(raw, rawStart, range, total);

  return {
    attachment_id: attachment.id,
    mime_type: mimeType,
    ...fields,
  };
}

/**
 * Image branch: whole-file read, gated by {@link MAX_ATTACHMENT_IMAGE_BYTES}
 * (checked via `stat` BEFORE any bytes are read — an over-cap image never
 * touches `readRange` at all). The base64 payload rides in `_mcpImage`, a
 * field this tool's own `resultContent` consumes to build the real MCP image
 * block and then strips before the text block is serialized (see the tool
 * definition below) — no other caller should read `_mcpImage`.
 */
async function readImageAttachment(
  attachment: Attachment,
  mimeType: string,
  provider: AttachmentBytesProvider,
): Promise<Record<string, unknown>> {
  const stat = await statAttachmentOrMissing(attachment, provider);
  if (stat.size > MAX_ATTACHMENT_IMAGE_BYTES) {
    throw structuredError(
      `Image attachment (${stat.size} bytes) exceeds the ${MAX_ATTACHMENT_IMAGE_BYTES} byte (4 MiB) read cap`,
      {
        error_type: "image_too_large",
        size: stat.size,
        max_bytes: MAX_ATTACHMENT_IMAGE_BYTES,
        how_to: "mint a download ticket with request-attachment-download and process the image locally",
      },
    );
  }
  const raw = await provider.readRange(attachment, 0, stat.size);
  return {
    attachment_id: attachment.id,
    mime_type: mimeType,
    size_bytes: stat.size,
    _mcpImage: { data: Buffer.from(raw).toString("base64"), mimeType },
  };
}

/**
 * Audio/video branch: never bytes. A finished transcription (`transcribe_status: "done"`, the transcript the worker
 * records on the attachment row's `metadata.transcript`) comes back as `content`, windowed exactly as a text
 * attachment is (T-684 0.4), with the pointers beside it: `note_id` (the owning note) and the provider's OPTIONAL
 * sibling transcript note. Pending or failed: the status, its error, and `content: null`. No bytes are read or
 * stat'd.
 */
async function readAudioTranscript(
  attachment: Attachment,
  params: Record<string, unknown>,
  provider: AttachmentBytesProvider,
): Promise<Record<string, unknown>> {
  const meta = attachment.metadata as Record<string, unknown> | undefined;
  const transcribeStatus = typeof meta?.transcribe_status === "string" ? meta.transcribe_status : undefined;
  if (!transcribeStatus) {
    throw structuredError(`Audio/video attachment "${attachment.id}" has no transcript`, {
      error_type: "audio_bytes_not_supported",
      how_to:
        "re-attach with transcribe: true to get a transcript, or mint a download ticket with request-attachment-download to process the bytes locally",
    });
  }
  // Checked before anything is read, as for a text attachment: a bad window is refused whatever the status.
  const range = parseAttachmentContentRange(params.content_offset, params.content_length);
  const result: Record<string, unknown> = {
    attachment_id: attachment.id,
    transcribe_status: transcribeStatus,
    note_id: attachment.noteId,
  };
  if (provider.resolveTranscriptNote) {
    const transcriptNote = await provider.resolveTranscriptNote(attachment);
    if (transcriptNote) result.transcript_note = transcriptNote;
  }
  const transcript = typeof meta?.transcript === "string" ? meta.transcript : null;
  if (transcribeStatus !== "done" || transcript === null) {
    if (typeof meta?.transcribe_error === "string") result.transcribe_error = meta.transcribe_error;
    result.content = null;
    result.hint = transcribeStatus === "pending"
      ? "the transcript isn't ready yet; read this attachment again later"
      : transcribeStatus === "failed"
        ? "transcription failed (see transcribe_error); the audio itself can still be fetched with request-attachment-download"
        : result.transcript_note
          ? "no transcript text is recorded on this attachment row; read transcript_note, which holds it"
          : "no transcript text is recorded on this attachment";
    return result;
  }
  const bytes = new TextEncoder().encode(transcript);
  const total = bytes.length;
  const rawStart = Math.max(0, range.offset - 3);
  const rawEnd = Math.min(total, range.offset + range.length + 1);
  const raw = range.offset >= total ? new Uint8Array(0) : bytes.subarray(rawStart, rawEnd);
  return { ...result, ...alignByteWindow(raw, rawStart, range, total) };
}

// ---------------------------------------------------------------------------
// Tool generation
// ---------------------------------------------------------------------------

/**
 * Options for {@link generateMcpTools}.
 *
 * `expandVisibility` (vault security review) is an OPTIONAL per-note
 * visibility predicate threaded into the wikilink-expansion context for
 * `query-notes`. When provided, `expand_links` inlining leaves any wikilink
 * whose target fails the predicate UNRESOLVED — so a tag-scoped MCP session
 * can't inline out-of-scope note content during expansion (the filtering
 * happens DURING expansion, not after). Core stays scope-unaware: it
 * receives a plain `(note) => boolean` closure and never imports the
 * server's tag-scope module. Omitted (every internal / unscoped caller) →
 * expansion behaves exactly as before.
 */
export interface GenerateMcpToolsOpts {
  /**
   * Write-attribution context (vault#298) stamped onto every note written
   * through these tools. `actor` is the principal (JWT `sub` / operator
   * label); `via` is the interface the write arrived through (here, always an
   * MCP session — the server-side wrapper derives `mcp` or a more specific
   * `agent:<id>` / `surface:<name>` when the token's claims reveal it). The
   * core tools pass it straight into `store.createNote` / `store.updateNote`.
   * Omitted (internal / unattributed callers) → writes leave attribution NULL.
   */
  writeContext?: { actor?: string | null; via?: string | null };
  /**
   * T-476 call 4 (type-declare.ts): after a write names `types`, a type that declares no fields yet declares the
   * fields its records carry. Off unless the door says so: a door sets it for a session with no tag scope (types sit
   * above every tag scope, so a scoped writer's types stay the admin's to define).
   */
  declareTypeFields?: boolean;
  /**
   * The caller is a member of a vault someone else owns (T-476, write-stamp.ts `parseMemberClaim`): a record of
   * theirs may name only types the vault has, and declares no fields (type-write.ts). A door sets it from the token.
   */
  member?: boolean;
  /**
   * Strict-schema enforcement controls (vault#299 Part A). By default every
   * write through these tools enforces `strict:true` field constraints — a
   * violation throws `SchemaValidationError` and the note is NOT written.
   *
   *   `strictBypass: true` — the caller holds the migration-bypass scope
   *     (`vault:migrate`); skip enforcement so non-conforming notes can be
   *     migrated/backfilled. Every bypassed write that WOULD have been
   *     rejected calls `onStrictBypass` for logging (the audit-log table,
   *     #300, is deferred — we log to the daemon's structured log for now).
   *   `onStrictBypass` — invoked once per bypassed write with the would-be
   *     violations plus the actor/via from `writeContext`. Server-layer
   *     supplies a structured logger; core stays log-sink-agnostic.
   */
  strictBypass?: boolean;
  onStrictBypass?: (info: {
    actor: string | null;
    via: string | null;
    path?: string | null;
    tags?: string[];
    violations: ValidationWarning[];
  }) => void;
  expandVisibility?: (note: Note) => boolean;
  /**
   * `nearTraversable` (vault#439) is an OPTIONAL per-note predicate threaded
   * into the `near[]` graph BFS. When provided, the traversal refuses to walk
   * THROUGH any note that fails the predicate — making a tag-scoped `near[]`
   * query symmetric with `find-path` (scope is a wall, not a sieve). Core
   * stays scope-unaware: it receives a plain `(noteId) => boolean` closure.
   * Omitted (unscoped / internal callers) → the full graph is walked.
   */
  nearTraversable?: (noteId: string) => boolean;
  /**
   * `ifExistsVisible` (vault#555 auth-review must-fix) is an OPTIONAL per-note
   * predicate gating the `create-note` `if_exists` upsert. `if_exists` resolves
   * the target `path` VAULT-WIDE (`getNoteByPath`) and then returns (ignore) /
   * updates / replaces the found note — so without a scope gate a tag-scoped
   * caller could READ or OVERWRITE an out-of-scope note just by naming its
   * path. When provided, `applyExistingNote` calls this predicate on the
   * RESOLVED existing note and, if it returns false, throws `PathConflictError`
   * instead (the path is taken but invisible to this caller — no content
   * exposed, nothing mutated). It's applied INSIDE `applyExistingNote`, which
   * BOTH the proactive-check site AND the concurrent-INSERT race-backstop site
   * funnel through — so a TOCTOU race (both existence checks miss, the real
   * INSERT then loses to a concurrent writer's out-of-scope note) can't slip a
   * note past it. Core stays scope-unaware: it receives a plain
   * `(note) => boolean` closure and never imports the server's tag-scope
   * module. Omitted (unscoped / internal callers) → `if_exists` resolves
   * against the full vault exactly as before.
   */
  ifExistsVisible?: (note: Note) => boolean;
  /**
   * `aggregateVisibility` is an OPTIONAL per-note visibility predicate for
   * `query-notes`'s `aggregate` mode. When provided, the aggregate is
   * computed by first fetching every note the OTHER filters match
   * (unpaginated), narrowing to the notes the predicate accepts, and THEN
   * aggregating over just that visible id set — rather than the (faster)
   * direct SQL GROUP BY the unscoped path takes. This mirrors
   * `expandVisibility`/`nearTraversable`: core stays scope-unaware, it only
   * invokes a plain `(note) => boolean` closure the server injects. Omitted
   * (unscoped / internal callers) → the aggregate runs the fast direct-SQL
   * path with no extra fetch.
   */
  aggregateVisibility?: (note: Note) => boolean;
  /**
   * `resolveVisibility` is an OPTIONAL per-note predicate for resolving an
   * id/path/title reference (`resolveVisibleNote`): notes it rejects are
   * treated as absent. Omitted (unscoped) → plain `resolveNote`.
   */
  resolveVisibility?: (note: Note) => boolean;
  /**
   * `mayChangePublished` is an OPTIONAL check, read at each write: false means
   * this session may not change a note's `metadata.published` (a tag-scoped
   * session without the published tag). Omitted (unscoped) → no check.
   */
  mayChangePublished?: () => boolean;
  /**
   * T-476: may this session add, change or unmake a skill (a record of type `skill`, skills.ts)? Only an admin key or a
   * pack install may. Anything but `true` refuses (fail closed): a door that hasn't said is treated as a writer.
   */
  maySkills?: boolean;
  /**
   * `searchVisibility` is an OPTIONAL per-note predicate for `query-notes`'s
   * full-text `search`: matches are ranked and limited over only the notes it
   * accepts, so a scoped answer doesn't depend on notes the caller can't see
   * (fix 8, see `searchNotes`). Omitted (unscoped) → the plain FTS path.
   */
  searchVisibility?: (note: Note) => boolean;
  /**
   * The vault's own "auto" setting (`search.auto_hybrid`): true or false, or null/undefined to follow
   * `HYBRID_AUTO_DEFAULT` (core/src/hybrid.ts). A function is read at each search, so a change to the setting
   * applies to a session already open. Also the test seam.
   */
  hybridAuto?: boolean | null | (() => boolean | null | undefined);
  /**
   * `ambiguityVisible` (vault#581 auth review) is an OPTIONAL per-note
   * predicate gating everything the ambiguous-links surface discloses.
   * `candidate_count` is derived VAULT-WIDE, so a stored `2` on a `[[Dup]]`
   * split across scopes tells a tag-scoped reader that a note it cannot see
   * exists — and `has_ambiguous_links: true` would let it sweep its whole
   * in-scope corpus for such collisions. When provided, each persisted row
   * is re-resolved and its candidates narrowed to the visible ones: a row
   * is disclosed only when ≥2 remain, `candidate_count` is the visible
   * count, and `has_ambiguous_links` is answered against that same narrowed
   * view (see `narrowByVisibleAmbiguity` / `sqlHasAmbiguousLinks` in
   * core/src/wikilinks.ts). Same contract as `nearTraversable`: core stays
   * scope-unaware and only invokes the injected `(noteId) => boolean`
   * closure. Omitted (unscoped / internal callers) → the persisted counts
   * are returned as-is and the SQL filter answers directly, unchanged.
   */
  ambiguityVisible?: (noteId: string) => boolean;
  /**
   * T-655 Phase 2 (D1): the name a narrow session's link rows carry (`links.scope`), so they later heal only onto
   * records that key can see. Defaults to the write's `via` (`key:<name>`). Only used with `ambiguityVisible`.
   */
  linkScope?: string;
  /**
   * Where the person's Parachute app is (T-476, app-links.ts). Given, each write's reply carries `link`, the
   * record's (or applet's) ready address there, and `open_in` when an applet of the vault opens its kind. Omitted
   * or null (a door with no web app) → no link at all.
   */
  app?: AppAddress | null | (() => AppAddress | null);
  /**
   * A session limited to some tags: which tags it may see. The link is then made from the record as that session
   * sees it, so neither `link` (an applet's address) nor `open_in` (an applet opens this type) says a record
   * carries a tag outside the scope. Omitted → every tag counts.
   */
  linkTagVisible?: (tag: string) => boolean;
  /**
   * Who may pass `erase_history: true` to `delete-note` (T-412). Erasing history is irreversible and admin-only
   * (vault#524), and `delete-note` itself is a write tool, so the door says what this session may do. Omitted →
   * refused with `insufficient_scope` (fail closed). `"visible"`: notes this session can see (a tag-scoped admin).
   * `"all"`: also a note already deleted that left history (an unscoped admin; a deleted note has no tags left to
   * check a scope against).
   */
  eraseHistory?: "visible" | "all";
  /** T-685: `doctor {deep}` may list orphaned `assets/` files (their names carry upload names): an unscoped admin.
   *  Omitted → no asset scan. */
  doctorAssets?: boolean;
  /** T-641 K2: caller's `permissions.skills_pin` — prevents leaking live `skillsRev` when skills are withheld. */
  skillsPin?: string | null;
  /**
   * `AttachmentTicketProvider` seam (vault attachment-tickets design,
   * Wave 1 — D10 "tools omitted when unwired"). When provided,
   * `generateMcpTools` appends `request-attachment-upload` /
   * `request-attachment-download` to the returned tool list. Omitted (a
   * door that hasn't wired its ticket seam yet) → the two tools are
   * ABSENT from the list entirely — not merely erroring on call — so an
   * agent is never shown an affordance the runtime can't back.
   */
  attachmentTickets?: {
    provider: AttachmentTicketProvider;
    /** This vault's own name — stamped onto every minted ticket so the spend route can cheaply reject a cross-vault replay. */
    vaultName: string;
    /**
     * Absolute base URL for this vault's ticket spend path, no trailing
     * slash — e.g. `https://host/vault/<name>`. A minted ticket's URL is
     * `${urlBase}/tickets/<id>`. Resolved by the caller (server layer)
     * from the incoming request's `X-Forwarded-Host`/proto — core stays
     * request-unaware.
     */
    urlBase: string;
    /**
     * OPTIONAL per-note visibility predicate (tag-scope confidentiality —
     * same intent as `expandVisibility`/`ifExistsVisible` above, kept
     * separate because it needs to be awaitable). Both ticket tools run
     * fully async execute() paths (unlike `expandVisibility`/
     * `ifExistsVisible`, which feed core's SYNCHRONOUS wikilink/if_exists
     * code and so need the shared pre-resolved-allowlist-holder
     * machinery), so this can just be awaited inline. Omitted (unscoped /
     * internal callers) → every note/attachment is visible.
     */
    noteVisible?: (note: Note) => boolean | Promise<boolean>;
    /** The session's tag scope, stamped on each ticket so its spend re-checks it (scope gap 7). */
    scopedTags?: string[];
    /** The session's grant, stamped on each ticket so its spend re-checks that it is still in force. */
    grant?: string;
    /** T-641 K2: the session's `permissions.skills_pin`, stamped on each ticket so its spend re-checks it. */
    skillsPin?: string;
    /**
     * Store an upload's bytes exactly as this door's ticket spend does (the same writer, transcription decision and
     * attachment row). It checks nothing itself: `add-attachment` has already checked the record, its scope, the
     * file and the extension in this same call, and a door that meters storage gates it here. When provided,
     * `generateMcpTools` lists `add-attachment` (T-476); omitted, that tool is absent. Returns the new attachment row.
     */
    storeUpload?: (ticket: AttachmentTicket, bytes: Uint8Array) => Promise<Attachment>;
  };
  /**
   * `AttachmentBytesProvider` seam (Wave 2 model lane — D10, same "tools
   * omitted when unwired" posture as `attachmentTickets` above). When
   * provided, `generateMcpTools` appends `read-attachment` to the returned
   * tool list. Omitted (a door that hasn't wired byte access yet) →
   * `read-attachment` is ABSENT from the list entirely.
   */
  attachmentBytes?: {
    provider: AttachmentBytesProvider;
    /**
     * OPTIONAL per-note visibility predicate — identical contract to
     * `attachmentTickets.noteVisible` above (same tag-scope confidentiality
     * intent; kept as a separate field since a caller could in principle
     * wire one seam without the other, though the server layer always wires
     * both from the same underlying check). Omitted → every attachment is
     * visible.
     */
    noteVisible?: (note: Note) => boolean | Promise<boolean>;
  };
  /**
   * Schema 34 (T-643 §6.2): Caller's write standing for built-in record write-class enforcement in the store
   * (admin, scoped, member, shell, requireShellClaim, actor, via). When omitted, derived from `maySkills`,
   * `declareTypeFields`, `member`, and `writeContext`.
   */
  standing?: BuiltinWriteStanding;
}

/** The names a create-note/update-note call's `types` may make types, by its prepared params. */
const newTypesOf = new WeakMap<Record<string, unknown>, string[]>();

/**
 * Generate the consolidated MCP tools for a vault. Surface (13):
 * query-notes, list-tags, find-path, vault-info, doctor (read); create-note,
 * update-note, delete-note (write); update-tag, delete-tag, rename-tag,
 * merge-tags, prune-schema (admin). `manage-token` (admin) is appended by
 * the SERVER layer (src/mcp-tools.ts), not here — see that file's doc
 * comment.
 *
 * **Re-tier (this PR):** content-authorship (write) is now separate from
 * structure/taxonomy/schema-curation (admin). `update-tag`/`delete-tag`/
 * `rename-tag`/`merge-tags` moved write → admin — they define schemas and
 * restructure the tag graph across ALL notes, not just author content.
 * `doctor` moved admin → read — it's a read-only, tag-scope-restricted
 * diagnostic (see `applyTagScopeWrappers` in src/mcp-tools.ts), and
 * read-scoped monitoring/tending jobs need to be able to run it without an
 * admin credential. BREAKING: a `vault:write` token that used to
 * rename/merge/delete/update tags now gets `insufficient_scope`; a
 * `vault:read` token can now call `doctor`. See CHANGELOG.
 */
export function generateMcpTools(store: Store, opts?: GenerateMcpToolsOpts): McpToolDef[] {
  const db: Database = store.db;
  const expandVisibility = opts?.expandVisibility;
  const nearTraversable = opts?.nearTraversable;
  const ifExistsVisible = opts?.ifExistsVisible;
  const aggregateVisibility = opts?.aggregateVisibility;
  const searchVisibility = opts?.searchVisibility;
  const resolveVisibility = opts?.resolveVisibility;
  const ambiguityVisible = opts?.ambiguityVisible;
  // Scope gap 1: the same per-note predicate decides which notes a scoped
  // writer may link to. A link or [[wikilink]] to a note outside it resolves
  // as one to nothing (queued, `unresolved_link`), never a link into it.
  const linkVisible = ambiguityVisible;
  // T-476: a write's reply carries the record's address in the person's app. The door's app address is asked for at
  // the first write, not when the tools are made (a box asks its hub). The vault's applets are read once per call
  // (a batch shares them), only when a record that isn't an applet was written and this session may see applets,
  // and only those it may see are named.
  const appOf = opts?.app;
  const tagSeen = opts?.linkTagVisible;
  const linker = (): ((n: Note) => Partial<RecordLinks>) => {
    const app = typeof appOf === "function" ? appOf() : (appOf ?? null);
    if (!app) return () => ({});
    let applets: OpeningApplet[] | null = null;
    return (n) => {
      if (!n.id) return {};
      const seen = tagSeen ? { ...n, tags: (n.tags ?? []).filter(tagSeen) } : n;
      if (!applets && !(seen.tags ?? []).includes(APPLET_TAG)) {
        applets = tagSeen && !tagSeen(APPLET_TAG)
          ? []
          : openingApplets(noteOps.queryNotes(db, { tags: [APPLET_TAG], expand: "exact", limit: MAX_APPLETS_READ }).filter((a) => !ambiguityVisible || ambiguityVisible(a.id)));
      }
      return linksFor(app, seen, applets ?? []);
    };
  };
  const linkScope = linkVisible ? (opts?.linkScope ?? opts?.writeContext?.via ?? "narrow") : null;
  /** D6: a link that lives in a field is refused, with the call that writes it there (core link-writes.ts). */
  const refuseFieldLinks = (noteId: string | null, tags: string[], links: unknown[], field: string, index?: number): void => {
    const problem = fieldLinkProblem(db, noteId, tags, links, field, tagSeen);
    if (problem) throw structuredError(problem.message, { error_type: "link_is_field", field: problem.field, hint: problem.hint, ...(index !== undefined ? { index } : {}) });
  };
  const linkOpt = linkVisible ? { linkVisible, linkScope } : {};
  /** The view a reply's links are read in (D5, D11): far ends this session can see, and only types it can see. */
  const linkView: linkReads.LinkReadView = { ...(ambiguityVisible ? { visible: ambiguityVisible } : {}), ...(tagSeen ? { typeSeen: tagSeen } : {}) };
  const includeLinksForm = (raw: unknown) => {
    const form = linkReads.parseIncludeLinks(raw);
    if (form.form === "error") throw structuredError(form.message, { error_type: "invalid_query", field: "include_links", hint: 'include_links: true, or {direction: "in", relationship: "mentors", limit: 20}' });
    return form;
  };
  /** A markdown record that is a copy of the applet being written: a `parachute/applet`, or one with the same `slug`. */
  const isAppletCopy = (copy: Note, metadata: unknown): boolean => {
    if ((copy.tags ?? []).some((t) => stripTagHash(t) === APPLET_TAG)) return true;
    const id = (m: unknown) => (isPlainObject(m) ? m.slug : undefined);
    return id(copy.metadata) !== undefined && id(copy.metadata) === id(metadata);
  };
  /**
   * A new applet whose manifest `id` another applet record of the vault already has is refused, naming that record
   * (T-476, 12-04). ChatGPT's Retry wrote a second applet with the same `id` at a slightly different path, the person's
   * link went to the broken copy, and the app had two applets with one id. Refused rather than turned into an update:
   * the caller asked for a new record at its own path, and changing another record instead would skip its
   * `if_updated_at` check. Only applets this session may see count, so a refusal never names a record it can't read.
   */
  const refuseTakenAppletId = (tags: unknown, metadata: unknown, path: unknown, extension: unknown, index?: number, self?: string): void => {
    const appletId = appletIdOf(tags, metadata);
    if (!appletId) return;
    const rows = db
      .prepare(
        `SELECT n.id, n.path, n.extension FROM notes n JOIN record_types t ON t.note_id = n.id AND t.type_name = 'parachute/applet'
         WHERE CASE WHEN json_valid(n.metadata) THEN json_extract(n.metadata, '$.slug') END = ?
           AND LOWER(n.extension) IN ('tsx', 'jsx', 'html') ORDER BY n.rowid`,
      )
      .all(appletId) as { id: string; path: string | null; extension: string | null }[];
    // The record at this very path is the path's to refuse (path_conflict), or if_exists's to change. Exact, as the
    // store's uniqueness is: `applets/BOARD` beside `Applets/board` is a new record, so a second applet. Only an applet
    // that can run holds its id: a markdown copy an earlier write left (`Applets/x.tsx`, extension md) never opens, and
    // must not block the corrected write.
    const here = typeof path === "string" ? normalizePath(path) : null;
    const ext = typeof extension === "string" ? extension : "md";
    const holder = rows.find((r) => r.id !== self && !(here && r.path === here && (r.extension ?? "md") === ext) && (!ambiguityVisible || ambiguityVisible(r.id)));
    if (!holder) return;
    const where = holder.path ? `${holder.path}${holder.extension && holder.extension !== "md" ? `.${holder.extension}` : ""}` : holder.id;
    throw structuredError(
      `An applet with id "${appletId}" is already in this vault: "${where}" (id "${holder.id}"). To change that applet, update-note {note_id: "${holder.id}"}; a second applet needs its own \`slug\` in \`fields\`.`,
      { error_type: "applet_id_taken", field: "metadata.slug", applet_id: appletId, existing_id: holder.id, existing_path: where, ...(index !== undefined ? { index } : {}) },
    );
  };
  /**
   * Refuse an applet write whose `metadata.access` the app can't read at all (T-476, 12-04): not a list, or an
   * entry that isn't `{vault, allow}` (applet-record.ts appletAccessShapeProblem). Before any write, so a batch rolls back.
   */
  const refuseInvalidAppletAccess = (tags: unknown, metadata: unknown, index?: number): void => {
    const problem = appletAccessShapeProblem(tags, metadata);
    if (!problem) return;
    const where = index === undefined ? "" : `In item ${index} of \`notes\`: `;
    throw structuredError(
      `${where}\`fields.access\` can't be read: ${problem}, as in ${APPLET_ACCESS_HINT}.`,
      { error_type: "invalid_applet_access", field: "metadata.access", hint: APPLET_ACCESS_HINT, ...(index !== undefined ? { index } : {}) },
    );
  };
  // Write-attribution (vault#298) — captured once at tool-generation time
  // (a fresh tool set is generated per MCP request, so this is request-scoped)
  // and folded into every create/update the tools perform.
  const writeActor = opts?.writeContext?.actor ?? null;
  const writeVia = opts?.writeContext?.via ?? null;
  // A uniqueness refusal names the record holding the value, so only records this session may see count
  // (as refuseTakenAppletId keeps them).
  const visibleNote = ambiguityVisible ? (n: Note) => ambiguityVisible(n.id) : undefined;
  const baseStanding: BuiltinWriteStanding = opts?.standing ?? {
    admin: opts?.maySkills === true,
    scoped: opts?.declareTypeFields === false,
    member: opts?.member === true,
    shell: false,
    requireShellClaim: false,
    actor: writeActor,
    via: writeVia,
  };
  const writeStanding: BuiltinWriteStanding =
    visibleNote && !baseStanding.isVisible ? { ...baseStanding, isVisible: visibleNote } : baseStanding;
  const strictBypass = opts?.strictBypass === true;
  const onStrictBypass = opts?.onStrictBypass;

  /**
   * Pre-write strict-schema gate (vault#299 Part A). Validate the PROSPECTIVE
   * note shape (final tags + merged metadata) against the resolved schemas.
   * - No strict violations → no-op (the write proceeds; advisory warnings
   *   still surface later via `attachValidationStatus`).
   * - Strict violations + no bypass → throw `SchemaValidationError` (single
   *   error, all per-field violations) so nothing is written.
   * - Strict violations + bypass → log via `onStrictBypass` and proceed.
   * Called immediately before `store.createNote` / `store.updateNote` so a
   * rejection leaves the note untouched.
   */
  const callerSkillAuthority: SkillAuthority = skillAuthorityFromMay(opts?.maySkills);

  const enforceAppletStanding = (tags?: readonly unknown[] | null, wasTags?: readonly unknown[] | null): void => {
    if (opts?.maySkills === true) return;
    if (!hasAppletType(tags ?? []) && !hasAppletType(wasTags)) return;
    if (writeStanding.scoped) {
      throw new BuiltinRecordError(
        "A tag-scoped key cannot write this record: it is a Parachute app record, and those need an unscoped key.",
        { error_type: "builtin_class_forbidden", status: 403 },
      );
    }
    refuseAppletWrite({ tags, wasTags }, opts?.maySkills);
  };

  const enforceStrict = (shape: {
    path?: string | null;
    tags?: string[];
    metadata?: Record<string, unknown>;
    wasPublished?: boolean;
    wasTags?: string[];
    defaultTags?: string[];
  }): void => {
    enforceStrictWrite(store, shape, {
      isVisible: expandVisibility,
      maySkills: opts?.maySkills === true,
      ...(writeStanding.scoped ? { scoped: true } : {}),
      ...(opts?.mayChangePublished ? { mayChangePublished: opts.mayChangePublished() } : {}),
      bypass: strictBypass,
      onBypass: onStrictBypass
        ? (violations) =>
            onStrictBypass({
              actor: writeActor,
              via: writeVia,
              path: shape.path ?? null,
              tags: shape.tags,
              violations,
            })
        : undefined,
    });
  };

  // Store-bound behavior, keyed by tool name. Metadata (name/description/
  // inputSchema/requiredVerb + inclusion condition) lives in MCP_TOOL_MANIFEST;
  // the return step below zips the two together. Order here is irrelevant —
  // the emitted tool order comes from the manifest.
  const executorDefs: McpToolExecutor[] = [

    // =====================================================================
    // 1. query-notes — the universal read tool
    // =====================================================================
    {
      name: "query-notes",
      execute: async (params) => {
        params = { ...params };
        readFieldsArg(params);
        params = withSinceFilter(foldTypeFilter(db, params));
        // --- Ambiguous-links scope split (vault#581 auth review) ---
        // `requestedHasAmbiguous` is what the caller asked for;
        // `sqlHasAmbiguous` is what is safe to push into SQL for a reader
        // that will be narrowed by `narrowByVisibleAmbiguity` afterwards
        // (`true` is a superset and stays; `false` is lifted). Identical for
        // an unscoped reader, where no predicate is injected and the SQL
        // filter alone is the whole answer.
        const requestedHasAmbiguous = params.has_ambiguous_links as boolean | undefined;
        const sqlHasAmbiguous = sqlHasAmbiguousLinks(requestedHasAmbiguous, Boolean(ambiguityVisible));

        // --- Broken-links scope split (vault#239) ---
        // Same shape as the ambiguity split above, one polarity stricter:
        // NEITHER `true` nor `false` is safe to push into SQL for a scoped
        // reader, because a note can be broken in that reader's sub-vault
        // while carrying no `missing` link row at all (its target's
        // only candidates are invisible, so the row is `ambiguous`). `sqlHasBrokenLinks` lifts both and
        // `narrowByVisibleBrokenness` re-decides per note. Identical for an
        // unscoped reader, where the SQL filter alone is the whole answer.
        const requestedHasBroken = params.has_broken_links as boolean | undefined;
        const sqlHasBroken = sqlHasBrokenLinks(requestedHasBroken, Boolean(ambiguityVisible));

        // vault#714: degree and presence use the same visible-edge count.
        const requestedHasLinks = params.has_links as boolean | undefined;
        const sqlLinks = linkOps.sqlHasLinks(requestedHasLinks, Boolean(ambiguityVisible));

        // --- Link expansion config (shared across single + list paths) ---
        const expandLinks = params.expand_links === true;
        const expandMode = (params.expand_mode as ExpandMode) ?? "full";
        const expandDepth = Math.max(
          0,
          Math.min(
            (params.expand_depth as number | undefined) ?? DEFAULT_EXPAND_DEPTH,
            MAX_EXPAND_DEPTH,
          ),
        );
        const expandCtx: ExpandContext | null = expandLinks
          ? {
              db,
              mode: expandMode,
              expanded: new Set(),
              // Tag-scope confidentiality (security review): when a visibility
              // predicate was injected, wikilinks to out-of-scope notes are
              // left unresolved DURING inlining — never embedded. Unscoped
              // callers pass no predicate and inlining is unchanged.
              ...(expandVisibility ? { isVisible: expandVisibility } : {}),
            }
          : null;

        // --- Content range (bounded reads for large notes) ---
        // Validates loudly: bad values throw QueryError here, before any
        // query work. Null when neither param is present — response shape
        // stays byte-identical to the no-pagination behavior.
        const contentRange = parseContentRange(params.content_offset, params.content_length);
        // --- Lines and find (T-476): one note's text by line, as a file is read ---
        const lineRange = parseLineRange(params.lines);
        const wantsFind = params.find !== undefined && params.find !== null;
        if (lineRange || wantsFind || (params.context !== undefined && params.context !== null)) {
          const field = lineRange ? "lines" : wantsFind ? "find" : "context";
          if (!wantsFind && !lineRange) {
            throw new QueryError("`context` goes with `find`.", "INVALID_QUERY", { error_type: "invalid_query", field, hint: "pass `find` too" });
          }
          if (!params.id) {
            throw new QueryError(`\`${field}\` reads inside one note: pass its \`id\` too (to search across notes, use \`search\`).`, "INVALID_QUERY", {
              error_type: "invalid_query", field, hint: "pass `id` (id, path or title)",
            });
          }
          if (contentRange || params.include_content === false) {
            throw new QueryError(`\`${field}\` can't be combined with ${contentRange ? "content_offset/content_length" : "include_content: false"}.`, "INVALID_QUERY", {
              error_type: "invalid_query", field, hint: `pass \`${field}\` alone`,
            });
          }
          // Line numbers are the stored text's. With other notes inlined they would be the expanded text's, and an
          // edit by those numbers (the note's own updatedAt unchanged) would land on the wrong lines.
          if (expandCtx) {
            throw new QueryError(`\`${field}\` reads the note's own text: drop expand_links (its line numbers would not be the note's).`, "INVALID_QUERY", {
              error_type: "invalid_query", field, hint: "drop `expand_links`",
            });
          }
        }

        if (params.versions) {
          for (const key of ["search", "near", "cursor", "aggregate", "semantic", "id"] as const) {
            if (params[key] !== undefined) throw new QueryError(`versions is incompatible with ${key}`, "INVALID_QUERY", {
              error_type: "invalid_query", field: "versions", hint: `drop ${key} when using versions`,
            });
          }
          const v = params.versions as { note_id: string; version_ix?: number; origin?: unknown; import_ix?: unknown; limit?: number; offset?: number };
          const selector = parseHistorySelector(v);
          const note = requireNote(db, requireNoteReference(v.note_id), resolveVisibility);
          if (selector && "import_ix" in selector) {
            const version = getImportedVersion(db, note.id, selector.import_ix);
            if (!version) return { error: "Imported version not found", error_type: "not_found", id: v.note_id, ...selector };
            return projectHistoryRow(version);
          }
          if (selector && "version_ix" in selector) {
            const version = await store.getNoteVersion(note.id, selector.version_ix);
            if (!version) return { error: `Version not found: "${v.note_id}"@${v.version_ix}`, error_type: "not_found", id: v.note_id, version_ix: v.version_ix };
            return version;
          }
          const versions = await store.listNoteVersions(note.id, { limit: Math.max(0, Math.min(v.limit ?? 50, 200)), offset: v.offset ?? 0 });
          const total = await store.countNoteVersions(note.id);
          return { versions: versions.map(projectHistoryRow), total };
        }

        // --- Single note by ID/path ---
        // vault#738: `id` returns early below, so `{id, aggregate}` used to
        // answer the single note while the scoped wrapper treated the result
        // as a rollup and skipped its scope filter. Refuse the combination
        // loudly, the same way `versions` refuses `id`.
        if (params.id && params.aggregate !== undefined) {
          throw new QueryError(`aggregate is incompatible with id — a rollup has no single note.`, "INVALID_QUERY", {
            error_type: "invalid_query", field: "aggregate", hint: "drop `id` when using `aggregate`",
          });
        }
        if (params.id) {
          const note = resolveNote(db, params.id as string, resolveVisibility);
          if (!note) return { error: "Note not found", error_type: "not_found", id: params.id };
          const includeContent = params.include_content !== false; // default true for single
          // Range params are meaningless on a content-less shape — error
          // rather than silently ignore (same loud-validation policy as
          // `expand`).
          if (contentRange && !includeContent) throw contentRangeRequiresContent();
          let result: any = includeContent ? { ...note } : noteOps.toNoteIndex(note);
          // --- Attach validation_status (vault#555 fix 3) ---
          // Mirrors create/update-note's `attachValidationStatus` — additive,
          // present only when at least one tag on the note declares
          // `fields`. Before this, `validation_status` (including an
          // `enum_mismatch` on a non-strict indexed field) was surfaced ONLY
          // on the one-time create/update WRITE response; a caller reading
          // the note back via `query-notes` (the natural way to re-check a
          // value after write) saw nothing at all — contradicting the
          // documented "advisory violations surface as warnings" for every
          // read after the initial write.
          {
            const status = store.validateNoteAgainstSchemas({
              path: note.path,
              tags: note.tags,
              metadata: note.metadata as Record<string, unknown> | undefined,
            }, expandVisibility ? { isVisible: expandVisibility } : undefined);
            if (status) result.validation_status = status;
          }
          if (expandCtx && includeContent && typeof result.content === "string") {
            // Mark the top-level note as already expanded so it can't recursively inline itself.
            expandCtx.expanded.add(note.id);
            result.content = expandContent(result.content, expandCtx, expandDepth);
          }
          // Range applies to the FINAL returned content — after wikilink
          // expansion — so the window the client pages through is the same
          // document it would have received unpaged.
          if (contentRange && includeContent) applyContentRange(result, contentRange);
          // Lines or find: the text goes out as numbered lines (`lines.text` / `found.text`), never beside the whole.
          // Core #200: carry `body_rev` beside `updatedAt` so line edits catch every body change, including skipUpdatedAt writes.
          if ((lineRange || wantsFind) && typeof result.content === "string") {
            const text = result.content as string;
            delete result.content;
            result.body_rev = bodyRevision(text);
            if (wantsFind) result.found = findInLines(text, params.find, params.context, lineRange);
            else result.lines = readLines(text, lineRange!);
          }
          result = filterMetadata(result, params.include_metadata as boolean | string[] | undefined);
          if (params.include_links) {
            // T-655 D11/D12: grouped (`true`), or one slice (an object; `limit: 0` gives counts), in this session's view.
            result.links = linkReads.linksForRecord(db, note.id, includeLinksForm(params.include_links), linkView);
          }
          if (params.include_broken_links) {
            result.broken_links = getUnresolvedLinksForNote(db, note.id, ambiguityVisible);
          }
          if (params.include_ambiguous_links) {
            result.ambiguous_links = getAmbiguousLinksForNote(db, note.id, ambiguityVisible);
          }
          if (params.include_attachments) {
            result.attachments = filterAttachmentsForDisplay(await store.getAttachments(note.id));
          }
          // linkCount injected after filterMetadata on purpose — same as
          // links/attachments above; filterMetadata only touches `metadata`.
          if (params.include_link_count) {
            const dir = normalizeLinkCountDirection(params.link_count_direction);
            result.linkCount = linkOps.getLinkCounts(db, [note.id], dir, ambiguityVisible).get(note.id) ?? 0;
          }
          return result;
        }

        // --- Build near-scope (graph-filtered set of allowed IDs) ---
        //
        // Tag-scope policy for `near[]` (vault#439 — hop-guard, symmetric with
        // find-path): when the session is tag-scoped the server injects a
        // `nearTraversable` predicate (mcp-tools.ts), and the BFS refuses to
        // walk THROUGH out-of-scope notes — scope is a wall, not a sieve. So a
        // token scoped to ["work"] can't reach an in-scope note at depth 2 via
        // a #personal intermediary at depth 1. Core stays scope-unaware: it
        // only invokes the injected closure. Unscoped sessions pass no
        // predicate → the FULL graph is walked exactly as before. The
        // `applyTagScopeWrappers` result-filter still runs afterward (defense
        // in depth), but the wall makes it redundant for `near[]`.
        let nearScope: Set<string> | null = null;
        if (params.near) {
          const near = params.near as { note_id: string } & linkOps.NearSpec;
          const nearErr = linkOps.validateNearSpec(near);
          if (nearErr) return { error: nearErr, error_type: "invalid_query" };
          const anchor = resolveNote(db, near.note_id, resolveVisibility);
          if (!anchor) return { error: "Anchor note not found", error_type: "not_found", note_id: near.note_id };
          nearScope = linkOps.resolveNearScope(db, anchor.id, near, nearTraversable);
        }

        // --- Cursor mode (vault#313) ---
        // When the caller passes `cursor`, the response shape switches to
        // `{notes, next_cursor}` and `queryNotesPaged` handles the keyset
        // pagination. Cursor mode is incompatible with full-text search
        // (FTS owns its own ordering — relevance, not updated_at) and
        // graph-neighborhood scoping (`near` would have to rebuild the
        // neighborhood every call to be cursor-stable; we punt for now).
        // Both surface as INVALID_QUERY rather than silently returning
        // wrong rows.
        // Presence, not truthiness (vault#550 bootstrap fix) — `cursor: ""`
        // is the bootstrap call ("I want to paginate, no watermark yet") and
        // must still engage cursor mode. Before this fix `"".length > 0` was
        // false, so the very first call could never obtain a `next_cursor`.
        const cursorMode = typeof params.cursor === "string";
        if (cursorMode && params.search) {
          throw new QueryError(
            `cursor is incompatible with full-text search — FTS has its own ordering. Use date_filter on updated_at for since-last-checked search.`,
            "INVALID_QUERY",
          );
        }
        if (cursorMode && params.near) {
          throw new QueryError(
            `cursor is incompatible with near (graph neighborhood). Resolve the neighborhood first, then iterate with cursor + ids.`,
            "INVALID_QUERY",
          );
        }
        if (cursorMode && params.semantic) {
          throw new QueryError(
            `cursor is incompatible with semantic search — ranking is by similarity, not a stable row order to page through.`,
            "INVALID_QUERY",
          );
        }
        // Tag-expansion axis (vault tag `expand` axis). Validate loudly so a
        // typo'd value doesn't silently fall back to the default.
        let expand: TagExpandMode | undefined;
        if (params.expand !== undefined && params.expand !== null) {
          if (typeof params.expand !== "string" || !(TAG_EXPAND_MODES as readonly string[]).includes(params.expand)) {
            throw new QueryError(
              `invalid \`expand\` value ${JSON.stringify(params.expand)} — must be one of ${TAG_EXPAND_MODES.map((m) => `"${m}"`).join(", ")}. Omit for the default ("subtypes").`,
              "INVALID_QUERY",
            );
          }
          expand = params.expand as TagExpandMode;
        }

        // --- Aggregation / rollup mode (top new-feature ask from a UX round) ---
        // Mutually exclusive with `search`/`cursor`/`semantic` (it composes with `near`) — a rollup returns
        // one row per group, not a paginated / graph-scoped / ranked note
        // list — so reject those combos loudly before touching the DB.
        if (params.aggregate) {
          if (params.search) {
            throw new QueryError(
              `aggregate is incompatible with full-text search — pick one.`,
              "INVALID_QUERY",
              { error_type: "invalid_query", field: "aggregate", hint: "drop `search` when using `aggregate`" },
            );
          }
          if (typeof params.cursor === "string") {
            throw new QueryError(
              `aggregate is incompatible with cursor pagination — a rollup has no watermark to page through.`,
              "INVALID_QUERY",
              { error_type: "invalid_query", field: "aggregate", hint: "drop `cursor` when using `aggregate`" },
            );
          }
          if (params.semantic) {
            throw new QueryError(
              `aggregate is incompatible with semantic search — a rollup returns groups, not ranked notes.`,
              "INVALID_QUERY",
              { error_type: "invalid_query", field: "aggregate", hint: "drop `semantic`/`near_text` when using `aggregate`" },
            );
          }
          const aggRaw = params.aggregate as Record<string, unknown>;
          if (typeof aggRaw !== "object" || aggRaw === null || Array.isArray(aggRaw)) {
            throw new QueryError(
              `aggregate must be an object: {op, group_by?, field?}`,
              "INVALID_QUERY",
              { error_type: "invalid_query", field: "aggregate", got: aggRaw },
            );
          }
          // Shape coercion only — `group_by`/`op`/`field` validity (indexed
          // field, numeric type, sum requires field, ...) is enforced by
          // `aggregateNotes` itself, reusing the exact FIELD_NOT_INDEXED /
          // INVALID_QUERY contract every other query surface uses.
          const aggregateSpec = {
            ...(typeof aggRaw.group_by === "string" ? { group_by: aggRaw.group_by } : {}),
            op: aggRaw.op as "count" | "sum",
            field: aggRaw.field as string | undefined,
          };
          const aggTags = normalizeTags(params.tag);
          const aggTypes = Array.isArray(params._types) ? (params._types as string[]) : undefined;
          const aggExcludeTypes = Array.isArray(params._excludeTypes) ? (params._excludeTypes as string[]) : undefined;
          const aggIncludeHidden = params.include_hidden === true;
          const aggExcludeTagsRaw = params.exclude_tags ?? params.excludeTags ?? params.exclude_tag;
          const aggExcludeTags = normalizeTags(aggExcludeTagsRaw);
          const isUnnamedAgg = !aggIncludeHidden && !aggTypes?.length && !aggTags?.length && !params.path && !params.path_prefix && !nearScope;
          const aggFilterOpts: QueryOpts = {
            // near (+ optional `then`) → id set, pushed into SQL before every
            // other filter; the rollup spans the whole set (no LIMIT).
            ids: nearScope ? [...nearScope] : undefined,
            tags: aggTags,
            types: aggTypes,
            excludeTypes: aggExcludeTypes,
            excludeHiddenTypes: isUnnamedAgg,
            tagMatch: (params.tag_match as "all" | "any") ?? (aggTags && aggTags.length > 1 ? "any" : undefined),
            expand,
            excludeTags: aggExcludeTags,
            hasTags: params.has_tags as boolean | undefined,
            hasLinks: sqlLinks,
            hasBrokenLinks: sqlHasBroken,
            hasAmbiguousLinks: sqlHasAmbiguous,
            ...(typeof params.href === "string" ? { linksOutTo: params.href } : {}),
            path: params.path as string | undefined,
            pathPrefix: params.path_prefix as string | undefined,
            excludePathPrefix: normalizeTags(params.exclude_path_prefix ?? params.excludePathPrefix),
            extension: params.extension as string | string[] | undefined,
            metadata: params.metadata as Record<string, unknown> | undefined,
            createdBy: params.created_by as string | undefined,
            lastUpdatedBy: params.last_updated_by as string | undefined,
            createdVia: params.created_via as string | undefined,
            lastUpdatedVia: params.last_updated_via as string | undefined,
            dateFrom: params.date_from as string | undefined,
            dateTo: params.date_to as string | undefined,
            dateFilter: params.date_filter as
              | { field?: string; from?: string; to?: string }
              | undefined,
          };
          // Before the scoped branch, which lists the matches (a scan) and then aggregates their ids.
          assertNoAggregateScan(db, aggFilterOpts);
          if (!aggregateVisibility) {
            return await store.aggregateNotes({ ...aggFilterOpts, aggregate: aggregateSpec });
          }
          // Tag-scoped: page through matching visible notes in bounded batches
          // (T-700 K-5 — no million-row read in memory), narrow each page on
          // the reader's view of link predicates, and keep only surviving ids
          // for the rollup (reusing the `ids` semijoin `near` pushes into SQL).
          // Core stays scope-unaware — it only invokes the plain closure.
          // vault#581 / vault#239: rollups over `has_ambiguous_links` /
          // `has_broken_links` are the same oracle as the note-level filter, so
          // narrow each batch on the reader's sub-vault before collecting ids.
          const aggVisibleIds: string[] = [];
          for await (const batch of noteOps.walkNotesPaged(store, aggFilterOpts, aggregateVisibility)) {
            const narrowed = linkOps.narrowByVisibleLinks(
              db,
              narrowByVisibleBrokenness(
                db,
                narrowByVisibleAmbiguity(
                  db,
                  batch,
                  requestedHasAmbiguous,
                  ambiguityVisible,
                ),
                requestedHasBroken,
                ambiguityVisible,
              ),
              requestedHasLinks,
              ambiguityVisible,
            );
            for (const n of narrowed) aggVisibleIds.push(n.id);
          }
          // Always run the rollup, even on an empty visible set: ungrouped
          // count (vault#626) must return `[{group:null,value:0}]`, not `[]`.
          return await store.aggregateNotes({ ids: aggVisibleIds, aggregate: aggregateSpec });
        }

        // `search_mode` (vault#551) — validate loudly (same policy as
        // `expand` above) so a typo'd value doesn't silently fall back to
        // the default. Resolved here (before the search/structured branch)
        // because BOTH branches need to know whether it was passed: the
        // search branch to select escaping behavior, the structured branch
        // to warn that it's being ignored.
        let searchMode: SearchMode | undefined;
        if (params.search_mode !== undefined && params.search_mode !== null) {
          if (typeof params.search_mode !== "string" || !isValidSearchMode(params.search_mode)) {
            throw new QueryError(
              `invalid \`search_mode\` value ${JSON.stringify(params.search_mode)} — must be one of ${SEARCH_MODES.map((m) => `"${m}"`).join(", ")}.`,
              "INVALID_QUERY",
              {
                error_type: "invalid_query",
                field: "search_mode",
                got: params.search_mode,
                hint: HYBRID_TEXT.hint,
              },
            );
          }
          searchMode = params.search_mode;
        }

        // --- Full-text search ---
        let results: Note[];
        let nextCursor: string | null = null;
        // Warnings channel (vault#550). `search=` warnings (`empty_search`,
        // `ignored_param` for a stray `search_mode`) joined the channel at
        // #551 — the rest (`unknown_tag`) stays structured-query only.
        // Scope-unaware by design (see `core/src/query-warnings.ts` doc
        // comment) — a tag-scoped MCP session gets these stripped by the
        // `applyTagScopeWrappers` query-notes wrapper in `src/mcp-tools.ts`
        // before the result reaches the caller, so an out-of-scope tag name
        // never leaks via `did_you_mean`.
        // T-700 F11: one call returns at most MAX_LIST_LIMIT notes, on every branch below.
        const pageLimit = clampListLimit(params.limit as number | undefined, "mcp");
        let queryWarnings: QueryWarning[] = [...pageLimit.warnings];
        // `near_text` only does anything alongside `semantic: true` (mirrors
        // the `search_mode`-without-`search` ignored_param case above).
        if (params.near_text !== undefined && !params.semantic) {
          queryWarnings.push(
            ignoredParamWarning(
              "near_text",
              "`semantic: true` is required to activate near_text — pass both together",
            ),
          );
        }
        // --- Semantic search (EXPERIMENTAL — semantic search MVP) ---
        if (params.semantic) {
          if (params.search) {
            throw new QueryError(
              `semantic is incompatible with full-text search — pick one (semantic ranks by meaning via near_text; search ranks by keyword).`,
              "INVALID_QUERY",
              {
                error_type: "invalid_query",
                field: "semantic",
                hint: "drop `search` when using `semantic`, or drop `semantic`/`near_text` to use keyword search",
              },
            );
          }
          if (typeof params.near_text !== "string" || params.near_text.trim() === "") {
            throw new QueryError(
              `semantic: true requires \`near_text\` — the free text to rank notes by meaning.`,
              "INVALID_QUERY",
              {
                error_type: "invalid_query",
                field: "near_text",
                hint: `pass near_text: "..." alongside semantic: true`,
              },
            );
          }
          // `search_mode` only shapes `search` text parsing — a stray value
          // alongside `semantic` is almost certainly a leftover from a
          // keyword query, so flag it (same policy as the structured-query
          // branch below).
          if (searchMode !== undefined) {
            queryWarnings.push(
              ignoredParamWarning(
                "search_mode",
                "no `search` was provided — search_mode only affects full-text search query parsing",
              ),
            );
          }
          const tags = normalizeTags(params.tag);
          const excludeTagsRaw = params.exclude_tags ?? params.excludeTags ?? params.exclude_tag;
          const excludeTags = normalizeTags(excludeTagsRaw);
          const semanticOpts: QueryOpts & { visible?: (note: Note) => boolean } = {
            tags,
            tagMatch: (params.tag_match as "all" | "any") ?? (tags && tags.length > 1 ? "any" : undefined),
            expand,
            excludeTags,
            hasTags: params.has_tags as boolean | undefined,
            hasLinks: sqlLinks,
            hasBrokenLinks: sqlHasBroken,
            hasAmbiguousLinks: sqlHasAmbiguous,
            ...(typeof params.href === "string" ? { linksOutTo: params.href } : {}),
            path: params.path as string | undefined,
            pathPrefix: params.path_prefix as string | undefined,
            excludePathPrefix: normalizeTags(params.exclude_path_prefix ?? params.excludePathPrefix),
            extension: params.extension as string | string[] | undefined,
            // Same `near[]` neighborhood push-down `search`/structured-query
            // use — a semantic query can be scoped to a graph neighborhood too.
            ids: nearScope ? [...nearScope] : undefined,
            metadata: params.metadata as Record<string, unknown> | undefined,
            createdBy: params.created_by as string | undefined,
            lastUpdatedBy: params.last_updated_by as string | undefined,
            createdVia: params.created_via as string | undefined,
            lastUpdatedVia: params.last_updated_via as string | undefined,
            dateFrom: params.date_from as string | undefined,
            dateTo: params.date_to as string | undefined,
            dateFilter: params.date_filter as
              | { field?: string; from?: string; to?: string }
              | undefined,
            limit: pageLimit.limit,
            // A tag-scoped session ranks over the notes it can see, so its page is full (0.9.3: this used to be
            // filtered after the limit, by the wrapper in src/mcp-tools.ts).
            ...(searchVisibility ? { visible: searchVisibility } : {}),
          };
          // Uncaught on purpose: `semantic_unavailable` (no/not-ready
          // provider) propagates to src/mcp-http.ts's QueryError → JSON-RPC
          // error mapping, same as `invalid_search_syntax` above — never a
          // silent fallback to keyword search.
          const semanticResult = await store.semanticSearch(params.near_text, semanticOpts);
          results = semanticResult.notes;
          queryWarnings.push(...collectScanWarnings(db, semanticOpts));
          if (semanticResult.pendingCount > 0) {
            queryWarnings.push(
              embeddingsPendingWarning(semanticResult.pendingCount, semanticResult.totalCandidates),
            );
          }
        } else if (params.search) {
          // `offset` under full-text search (vault contracts-brief V1.2):
          // `searchNotes` has no offset parameter at all — FTS5 ranks by
          // relevance, not a stable row order, so paging by offset over it
          // is unsound. Rather than silently return page 1 with no signal,
          // flag it. Presence check (`!== undefined`) so `offset: 0` — a
          // caller being explicit about "start" — still warns. The
          // structured-query branch (below) has real offset support and is
          // unaffected.
          if (params.offset !== undefined) {
            queryWarnings.push(
              ignoredParamWarning(
                "offset",
                "full-text search has no stable row order to offset into — results are always page 1, ranked by relevance",
              ),
            );
          }
          // Normalize tag param
          const tags = normalizeTags(params.tag);
          const excludeTagsRaw = params.exclude_tags ?? params.excludeTags ?? params.exclude_tag;
          const excludeTags = normalizeTags(excludeTagsRaw);
          const mode: SearchMode = searchMode ?? "literal";
          // "Only whitespace/quotes" (vault#551 edge case): short-circuit
          // BEFORE ever calling FTS5 — an empty/all-punctuation phrase can
          // be a syntax error (or a meaningless always-empty query)
          // depending on exactly how it degenerates, so this is checked
          // here rather than left to the DB layer to (maybe) reject.
          if (
            (mode === "literal" && buildLiteralSearchQuery(params.search as string).isEmpty) ||
            (mode === "hybrid" && anyTermsQuery(params.search as string) === "") // blank or stopwords only: nothing to rank on
          ) {
            results = [];
            queryWarnings.push(emptySearchWarning());
          } else {
            // Route through `store.searchNotes` (not `noteOps.searchNotes`) so
            // tag-hierarchy expansion fires for MCP callers the same as for
            // HTTP REST callers — `tag: "manual"` matches descendants declared
            // via `_tags/*` config notes. Mirrors the structured-query fix
            // from #214; same class of bypass bug (tracked as #227). A
            // malformed advanced-mode query throws here (structured
            // `invalid_search_syntax`, vault#551) — uncaught on purpose, it
            // propagates to `src/mcp-http.ts`, which maps it to a JSON-RPC
            // error the same way it maps `invalid_query`.
            // vault#647: forward the same QueryOpts the structured /
            // semantic branches already pass. Pre-fix only tags/limit/
            // expand/mode/sort reached searchNotes, so exclude_tags and
            // date_from were silently dropped (a well-formed result set
            // answering a different question).
            const reqTypes = Array.isArray(params._types) ? (params._types as string[]) : undefined;
            const reqExcludeTypes = Array.isArray(params._excludeTypes) ? (params._excludeTypes as string[]) : undefined;
            const reqIncludeHidden = params.include_hidden === true;
            const isUnnamedSearch = !reqIncludeHidden && !reqTypes?.length && !tags?.length && !params.path && !params.path_prefix && !nearScope;
            const searchOpts = {
              tags,
              types: reqTypes,
              excludeTypes: reqExcludeTypes,
              excludeHiddenTypes: isUnnamedSearch,
              tagMatch: (params.tag_match as "all" | "any") ?? (tags && tags.length > 1 ? "any" : undefined),
              expand,
              excludeTags,
              hasTags: params.has_tags as boolean | undefined,
              hasLinks: sqlLinks,
              hasBrokenLinks: sqlHasBroken,
              hasAmbiguousLinks: sqlHasAmbiguous,
            ...(typeof params.href === "string" ? { linksOutTo: params.href } : {}),
              path: params.path as string | undefined,
              pathPrefix: params.path_prefix as string | undefined,
              excludePathPrefix: normalizeTags(params.exclude_path_prefix ?? params.excludePathPrefix),
              extension: params.extension as string | string[] | undefined,
              ids: nearScope ? [...nearScope] : undefined,
              metadata: params.metadata as Record<string, unknown> | undefined,
              createdBy: params.created_by as string | undefined,
              lastUpdatedBy: params.last_updated_by as string | undefined,
              createdVia: params.created_via as string | undefined,
              lastUpdatedVia: params.last_updated_via as string | undefined,
              dateFrom: params.date_from as string | undefined,
              dateTo: params.date_to as string | undefined,
              dateFilter: params.date_filter as
                | { field?: string; from?: string; to?: string }
                | undefined,
              limit: pageLimit.limit,
              mode,
              sort: params.sort as "asc" | "desc" | undefined,
              ...(searchVisibility ? { visible: searchVisibility } : {}),
            };
            // T-461: keyword + meaning, fused by rank (core/src/hybrid.ts). Same filters and default limit as
            // `search`; sort and mode don't apply to the fused page. `visible` (a tag-scoped session) does: both arms
            // run under it before they rank and limit.
            const runHybrid = () => {
              const { mode: _m, sort: _s, ...hybridOpts } = searchOpts;
              return store.hybridSearch!(params.search as string, hybridOpts);
            };
            if (mode === "hybrid") {
              if (!store.hybridSearch) {
                throw new QueryError('search_mode "hybrid" isn\'t supported by this vault\'s store; use "literal".', "INVALID_QUERY", {
                  error_type: "invalid_query",
                  field: "search_mode",
                  hint: 'pass search_mode: "literal"',
                });
              }
              if (params.sort !== undefined) {
                queryWarnings.push(ignoredParamWarning("sort", 'search_mode "hybrid" ranks by relevance; pass search_mode "literal" to sort by date'));
              }
              const h = await runHybrid();
              results = h.notes;
              if (h.meaning === "unavailable") {
                queryWarnings.push({
                  code: "semantic_unavailable",
                  message: `hybrid search ranked by keyword only: ${h.meaningReason ?? "no embedding provider"}`,
                });
              } else if (h.pendingCount > 0) {
                queryWarnings.push(embeddingsPendingWarning(h.pendingCount, h.totalCandidates));
              }
            } else {
              // T-461 (0.9.3 default, "auto"): a search that reads as a question in plain words (4+ words, 2+ content
              // words), on a vault with meaning search, is answered by hybrid, and says so (`search_auto`), but only while
              // the vault's auto setting is on (the default). Measured on
              // a real 10k-note vault: +0.23 nDCG@10 over literal on 40 recall questions, 27 wins, 2 losses. Shorter
              // searches (ids, URLs, codes, titles, names) stay literal, so exact lookups and existence checks are
              // unchanged; `search_mode: "literal"` keeps today's answer for any search. If the meaning arm can't
              // answer (provider not ready), the literal answer is used. Not with `sort`. A tag-scoped session gets it too: both arms run under its `visible`.
              // The vault's setting is checked last: it reads vault.yaml, which short, literal and no-embedding searches skip.
              const auto =
                searchMode === undefined &&
                store.hybridSearch &&
                params.sort === undefined &&
                isQuestionShaped(params.search as string) &&
                store.hasMeaningSearch?.() &&
                effectiveHybridAuto(typeof opts?.hybridAuto === "function" ? opts.hybridAuto() : opts?.hybridAuto)
                  ? await runHybrid()
                  : undefined;
              if (auto?.meaning === "ok") {
                results = auto.notes;
                queryWarnings.push({
                  code: "search_auto",
                  message:
                    'This search reads as a question, so it is ranked by keyword and meaning together (search_mode "hybrid"; see matched_by). Pass search_mode: "literal" for notes holding every word.',
                });
                if (auto.pendingCount > 0) queryWarnings.push(embeddingsPendingWarning(auto.pendingCount, auto.totalCandidates));
              } else {
                results = await store.searchNotes(params.search as string, searchOpts);
                // T-476 gptsim: a plain search of 2+ words that no record holds all of is answered with the records
                // holding any of them, best matches first, and says so (`search_any_word`). Same filters and
                // `visible`, so it never reaches past the call's scope. One word, or "advanced", is unchanged.
                const anyWord = mode === "literal" && results.length === 0 ? anyWordFallbackQuery(params.search as string) : "";
                if (anyWord) {
                  const partial = await store.searchNotes(anyWord, { ...searchOpts, mode: "advanced" });
                  if (partial.length > 0) {
                    results = partial;
                    queryWarnings.push(searchAnyWordWarning(params.search as string, params.sort !== undefined));
                  }
                }
              }
            }
            queryWarnings.push(
              ...collectScanWarnings(db, {
                metadata: params.metadata as Record<string, unknown> | undefined,
                dateFilter: params.date_filter as { field?: string } | undefined,
              }),
            );
            // Zero-result `did_you_mean` (vault#551 WS2B) — cheap (a bounded
            // FTS5-vocabulary scan) and ONLY computed on the already-rare
            // empty-result path, mirroring `unknown_tag`'s did_you_mean.
            // Scope-unaware by construction (same as `collectUnknownTagWarnings`
            // above) — safe here because `applyTagScopeWrappers`'s
            // `query-notes` wrapper (`src/mcp-tools.ts`) strips the ENTIRE
            // `warnings` array for a tag-scoped session before it reaches the
            // caller, so this never leaks out-of-scope vocabulary to one.
            if (results.length === 0) {
              const suggestion = computeSearchDidYouMean(db, params.search as string);
              if (suggestion) {
                queryWarnings.push(searchDidYouMeanWarning(params.search as string, suggestion));
              }
            }
          }
        } else {
          // --- Structured query ---
          // `search_mode` only shapes how `search` text becomes an FTS5
          // query — passing it without `search` is almost always a mistake
          // (meant to pass `search` too), so flag it rather than silently
          // doing nothing with it.
          if (searchMode !== undefined) {
            queryWarnings.push(
              ignoredParamWarning(
                "search_mode",
                "no `search` was provided — search_mode only affects full-text search query parsing",
              ),
            );
          }
          const tags = normalizeTags(params.tag);
          const reqTypes = Array.isArray(params._types) ? (params._types as string[]) : undefined;
          const reqExcludeTypes = Array.isArray(params._excludeTypes) ? (params._excludeTypes as string[]) : undefined;
          const reqIncludeHidden = params.include_hidden === true;
          const excludeTagsRaw = params.exclude_tags ?? params.excludeTags ?? params.exclude_tag;
          const excludeTags = normalizeTags(excludeTagsRaw);
          const isUnnamedQuery = !reqIncludeHidden && !reqTypes?.length && !tags?.length && !params.path && !params.path_prefix && !nearScope;
          const queryOpts = {
            tags,
            types: reqTypes,
            excludeTypes: reqExcludeTypes,
            excludeHiddenTypes: isUnnamedQuery,
            tagMatch: (params.tag_match as "all" | "any") ?? (tags && tags.length > 1 ? "any" : undefined),
            expand,
            excludeTags,
            hasTags: params.has_tags as boolean | undefined,
            hasLinks: sqlLinks,
            hasBrokenLinks: sqlHasBroken,
            hasAmbiguousLinks: sqlHasAmbiguous,
            ...(typeof params.href === "string" ? { linksOutTo: params.href } : {}),
            path: params.path as string | undefined,
            pathPrefix: params.path_prefix as string | undefined,
            excludePathPrefix: normalizeTags(params.exclude_path_prefix ?? params.excludePathPrefix),
            extension: params.extension as string | string[] | undefined,
            // Push the near-scope into the SQL WHERE so that LIMIT and ORDER
            // BY apply to the neighborhood. Without this, queryNotes would
            // fetch the first `limit` notes by created_at and then post-
            // filter to the few in-scope ones — which silently empties the
            // result whenever the neighborhood lies outside that prefix.
            ids: nearScope ? [...nearScope] : undefined,
            metadata: params.metadata as Record<string, unknown> | undefined,
            // Write-attribution filters (vault#298): "who wrote / via what."
            createdBy: params.created_by as string | undefined,
            lastUpdatedBy: params.last_updated_by as string | undefined,
            createdVia: params.created_via as string | undefined,
            lastUpdatedVia: params.last_updated_via as string | undefined,
            dateFrom: params.date_from as string | undefined,
            dateTo: params.date_to as string | undefined,
            dateFilter: params.date_filter as
              | { field?: string; from?: string; to?: string }
              | undefined,
            sort: params.sort as "asc" | "desc" | undefined,
            orderBy: params.order_by as string | undefined,
            limit: pageLimit.limit,
            offset: params.offset as number | undefined,
            cursor: cursorMode ? (params.cursor as string) : undefined,
          };
          // T-700 F11: offset paging with a cut limit would skip notes; refuse it (cursor paging is fine).
          const offsetRefused = !cursorMode && queryOpts.offset !== undefined ? offsetPagingRefusal(pageLimit.warnings, "mcp") : null;
          if (offsetRefused) {
            throw structuredError(offsetRefused, { error_type: "invalid_query", field: "limit", hint: 'pass limit: 1000 or less with offset, or drop offset and page with cursor: ""' });
          }
          // Concatenate (not overwrite) — `queryWarnings` may already carry
          // the `ignored_param` warning for a stray `search_mode` pushed
          // above (vault#551).
          if (Array.isArray(params._legacyWarnings) && params._legacyWarnings.length > 0) {
            queryWarnings = queryWarnings.concat(params._legacyWarnings as QueryWarning[]);
          }
          queryWarnings = queryWarnings.concat(
            // Schema 34: a `type` filter is a name too; "no query on a type's name is ever silently empty".
            collectUnknownTagWarnings(db, [...(queryOpts.tags ?? []), ...(queryOpts.types ?? [])], queryOpts.expand, store.getTagHierarchy()),
            collectScanWarnings(db, queryOpts),
          );
          if (isUnnamedQuery) {
            const hiddenCount = noteOps.countHiddenExcluded(db, queryOpts);
            if (hiddenCount > 0) (params as Record<string, unknown>)._hiddenExcluded = hiddenCount;
          }
          if (cursorMode) {
            const page = await store.queryNotesPaged(queryOpts, searchVisibility);
            results = page.notes;
            nextCursor = page.next_cursor;
          } else {
            // A scoped page holds the first `limit` notes the caller may see (not a page of all notes, filtered after).
            results = await store.queryNotes(queryOpts, searchVisibility);
            // Truncation-honesty (vault contracts-brief V1.3): no cursor was
            // requested, so `next_cursor` never surfaces as an honest
            // "more may follow" signal — this is that signal. Mirrors the
            // REST structured-query path in src/routes.ts.
            if (queryOpts.offset === undefined && results.length === queryOpts.limit) {
              queryWarnings.push(truncatedResultsWarning(queryOpts.limit, "mcp"));
            }
          }
        }

        // For full-text search the post-filter is still the right shape — FTS
        // owns its own ranked LIMIT and we just narrow to the neighborhood
        // afterwards. Structured queries already pushed `ids` into SQL above.
        if (nearScope && params.search) {
          results = results.filter((n) => nearScope!.has(n.id));
        }

        // vault#581 auth review — the `has_ambiguous_links` filter must
        // answer on the reader's OWN sub-vault, not the whole vault. No-op
        // unscoped (no predicate injected) and when the filter wasn't asked
        // for. See `narrowByVisibleAmbiguity` for the superset contract and
        // the page-shortening effect.
        results = narrowByVisibleAmbiguity(db, results, requestedHasAmbiguous, ambiguityVisible);
        // vault#239 — same rule for `has_broken_links`: the SQL filter was
        // lifted for a scoped reader, so the real predicate is applied here
        // on that reader's own sub-vault. No-op unscoped.
        results = narrowByVisibleBrokenness(db, results, requestedHasBroken, ambiguityVisible);
        results = linkOps.narrowByVisibleLinks(db, results, requestedHasLinks, ambiguityVisible);

        // --- Format output ---
        const includeContent = params.include_content === true; // default false for list
        // Range params require content in the response — on lists that
        // means an explicit include_content=true (the lean default carries
        // no content to slice). Error rather than silently ignore.
        if (contentRange && !includeContent) throw contentRangeRequiresContent();
        const includeMetadata = params.include_metadata as boolean | string[] | undefined;
        let output: any[] = includeContent ? results.map((n) => ({ ...n })) : results.map(noteOps.toNoteIndex);

        // --- Expand wikilinks inline (only meaningful when content is present) ---
        if (expandCtx && includeContent) {
          // Mark all top-level notes as already expanded so they can't inline each other.
          for (const n of output) expandCtx.expanded.add(n.id);
          for (const n of output) {
            if (typeof n.content === "string") {
              n.content = expandContent(n.content, expandCtx, expandDepth);
            }
          }
        }

        // --- Content range (per-note, post-expansion) ---
        // The same byte window applies to EACH note's content independently
        // — the primary use is a single large note, but list mode keeps the
        // simple per-note semantic (every note reports its own
        // content_total_length / content_next_offset).
        if (contentRange && includeContent) {
          for (const n of output) applyContentRange(n, contentRange);
        }

        // --- Attach validation_status (vault#555 fix 3) ---
        // Same reasoning as the single-note path above — additive, present
        // only when at least one tag on the note declares `fields`. Runs
        // BEFORE metadata filtering so it sees the note's full metadata
        // regardless of `include_metadata`; the `validation_status` key
        // itself survives `filterMetadata` (which only touches `metadata`).
        {
          const statusById = new Map(
            results.map((n) => [
              n.id,
              store.validateNoteAgainstSchemas({
                path: n.path,
                tags: n.tags,
                metadata: n.metadata as Record<string, unknown> | undefined,
              }, expandVisibility ? { isVisible: expandVisibility } : undefined),
            ]),
          );
          for (const n of output as any[]) {
            const status = statusById.get(n.id);
            if (status) n.validation_status = status;
          }
        }

        // --- Apply metadata filtering ---
        if (includeMetadata !== undefined && includeMetadata !== true) {
          output = output.map((n: any) => filterMetadata(n, includeMetadata));
        }

        // --- Opt-in link degree (vault feedback #4) ---
        // ONE batch count over all result ids (NOT per-note), so the field
        // stays O(2 index scans) per request regardless of page size.
        // Injected on the same objects the enrichment loop copies below.
        // Ordering: runs AFTER the filterMetadata pass above on purpose —
        // filterMetadata only touches the `metadata` key, so linkCount
        // survives. Don't casually swap the order.
        if (params.include_link_count) {
          const dir = normalizeLinkCountDirection(params.link_count_direction);
          const counts = linkOps.getLinkCounts(db, output.map((n: any) => n.id), dir, ambiguityVisible);
          for (const n of output) n.linkCount = counts.get(n.id) ?? 0;
        }

        // A search row says which records replace it (`supersedes` links); the ranking is untouched.
        if (params.search || params.semantic) linkOps.markSuperseded(db, output, ambiguityVisible);

        // --- Hydrate links/attachments/broken-links per note if requested ---
        if (params.include_links || params.include_attachments || params.include_broken_links || params.include_ambiguous_links) {
          // Links hydrate for the WHOLE page in a constant number of
          // queries (see getLinksHydratedForNotes) — the per-note variant
          // cost (1 link query + 1 summary query + N tag queries) × page
          // size. 2026-06-10 perf measurements.
          // T-655 D12: on a list page, `true` gives each record up to 5 links each way, without counts; an object
          // gives each record its slice.
          const pageLinkForm = params.include_links ? includeLinksForm(params.include_links) : null;
          const pageIds = (output as any[]).map((n: any) => n.id as string);
          const linksByNote: Map<string, unknown> | null = !pageLinkForm
            ? null
            : pageLinkForm.form === "grouped"
              ? linkReads.listPageLinks(db, pageIds, linkView)
              : new Map(pageIds.map((id) => [id, linkReads.linksForRecord(db, id, pageLinkForm, linkView)]));
          // Same one-batched-query-for-the-page shape as links (vault#555).
          const brokenLinksByNote = params.include_broken_links
            ? getUnresolvedLinksForNotes(db, (output as any[]).map((n: any) => n.id), ambiguityVisible)
            : null;
          // Same one-batched-query-for-the-page shape for the ambiguity twin (vault#581).
          const ambiguousLinksByNote = params.include_ambiguous_links
            ? getAmbiguousLinksForNotes(db, (output as any[]).map((n: any) => n.id), ambiguityVisible)
            : null;
          const enrichedOut: any[] = [];
          for (const n of output as any[]) {
            const enriched: any = { ...n };
            if (linksByNote) enriched.links = linksByNote.get(n.id) ?? { out: [], in: [] };
            if (brokenLinksByNote) enriched.broken_links = brokenLinksByNote.get(n.id) ?? [];
            if (ambiguousLinksByNote) enriched.ambiguous_links = ambiguousLinksByNote.get(n.id) ?? [];
            if (params.include_attachments) {
              enriched.attachments = filterAttachmentsForDisplay(await store.getAttachments(n.id));
            }
            enrichedOut.push(enriched);
          }
          // Cursor mode wraps the list in `{notes, next_cursor}` so callers can
          // chain calls without tracking a watermark client-side. Legacy
          // callers (no `cursor` param, no warnings) still get the flat
          // array (vault#550 — warnings channel is additive, never forces
          // the envelope on its own outside cursor mode... except when
          // there ARE warnings, in which case the envelope is the only way
          // to attach them).
          const leftOut = typeof (params as Record<string, unknown>)._hiddenExcluded === "number" && ((params as Record<string, unknown>)._hiddenExcluded as number) > 0
            ? { left_out: { hidden: (params as Record<string, unknown>)._hiddenExcluded as number } }
            : {};
          if (cursorMode) {
            return {
              notes: enrichedOut,
              next_cursor: nextCursor,
              ...leftOut,
              ...(queryWarnings.length > 0 ? { warnings: queryWarnings } : {}),
            };
          }
          return queryWarnings.length > 0 || "left_out" in leftOut
            ? { notes: enrichedOut, ...leftOut, ...(queryWarnings.length > 0 ? { warnings: queryWarnings } : {}) }
            : enrichedOut;
        }

        const leftOut = typeof (params as Record<string, unknown>)._hiddenExcluded === "number" && ((params as Record<string, unknown>)._hiddenExcluded as number) > 0
          ? { left_out: { hidden: (params as Record<string, unknown>)._hiddenExcluded as number } }
          : {};
        if (cursorMode) {
          return {
            notes: output,
            next_cursor: nextCursor,
            ...leftOut,
            ...(queryWarnings.length > 0 ? { warnings: queryWarnings } : {}),
          };
        }
        return queryWarnings.length > 0 || "left_out" in leftOut
          ? { notes: output, ...leftOut, ...(queryWarnings.length > 0 ? { warnings: queryWarnings } : {}) }
          : output;
      },
    },

    // =====================================================================
    // 2. create-note — single or batch
    // =====================================================================
    {
      name: "create-note",
      execute: async (params) => {
        const batch = params.notes as any[] | undefined;
        const given = batch ?? [params];
        const ifSkillsRev = params.if_skills_rev;
        if (ifSkillsRev !== undefined && !isValidIfSkillsRev(ifSkillsRev)) {
          throw new QueryError("if_skills_rev must be a non-empty string", "INVALID_REQUEST", {
            error_type: "invalid_request",
            field: "if_skills_rev",
            got: ifSkillsRev,
            hint: "pass the rev returned by GET /api/skills",
          });
        }
        const hideSkills = Boolean(opts?.skillsPin && skillsHiddenForPin(db, opts.skillsPin));
        if (ifSkillsRev !== undefined && hideSkills) {
          throw new SkillsConflictError(ifSkillsRev);
        }

        if (given.length > MAX_BATCH_SIZE) {
          throw new BatchTooLargeError(given.length);
        }
        checkCreateShapes(batch, given);
        given.forEach((item, n) => {
          if (Array.isArray(item.links)) {
            const tags = [...((item.tags as string[] | undefined) ?? []), ...((item.types as string[] | undefined) ?? [])].map(stripTagHash);
            refuseFieldLinks(null, tags, item.links, "links", Array.isArray(batch) ? n : undefined);
          }
        });
        // An applet (type `parachute/applet`) at `Applets/x.tsx`, or with a body, and no `extension` is code (T-476, 12-04).
        const inferred = new Set<unknown>();
        const items = given.map((item) => {
          const code = inferAppletCreateCode(item.path, item.tags, item.extension, item.metadata, item.content);
          if (!code) return item;
          const out = { ...item, ...code };
          inferred.add(out);
          return out;
        });

        const created: Note[] = [];
        // Structured `links` are resolved in a SECOND pass, after every
        // note in this batch has been created (vault#555) — resolving
        // inline (the old behavior) meant a link from item 0 to item 1's
        // path silently dropped, since item 1 didn't exist yet at the
        // moment item 0's links were processed. Deferring makes
        // within-batch forward-refs resolve exactly like a same-content
        // [[wikilink]] already does. `pendingLinks` carries the SOURCE
        // note id (known immediately — createNote assigns it synchronously,
        // and so does the `if_exists` existing-note branch below) alongside
        // each item's raw `links` array.
        const pendingLinks: { sourceId: string; links: { target?: string; href?: string; label?: string; relationship: string; metadata?: Record<string, unknown> }[] }[] = [];
        // Per-note `unresolved_link` warnings (vault#555 — "never silent").
        // Populated in the second pass; folded into each note's response
        // below, same pattern as `validation_status`.
        const linkWarningsByNote = new Map<string, QueryWarning[]>();
        const pushLinkWarning = (noteId: string, warning: QueryWarning): void => {
          const list = linkWarningsByNote.get(noteId) ?? [];
          list.push(warning);
          linkWarningsByNote.set(noteId, list);
        };
        // Content wikilinks whose note+content pair needs an `unresolved_link`/
        // `ambiguous_link` warning check (vault#570). Deferred to the same
        // second pass as `pendingLinks` — a content `[[wikilink]]` to a
        // sibling created LATER in this batch resolves via the same
        // forward-ref backfill structured `links` use, so the classification
        // must run only after every item in the batch exists.
        const contentWikilinkNotes: { noteId: string; content: string }[] = [];
        // `if_exists` bookkeeping (vault#555). `existedMap` is set ONLY for
        // items whose `if_exists` engaged (ignore/update/replace) — absent
        // means the default "error" path ran, so a plain create-note call
        // sees zero response-shape change. `true` = the path already named
        // a note and that branch fired; `false` = if_exists was set but no
        // conflict occurred (a normal fresh insert). `noMutateIds` marks
        // "ignore" hits so the schema-defaults pass below skips them
        // entirely — "ignore" promises NO mutation, including backfill.
        const existedMap = new Map<string, boolean>();
        const noMutateIds = new Set<string>();
        /** Record an `if_exists` collision outcome — shared by both call sites below. */
        const recordExistedBranch = (resultNote: Note, noMutate: boolean): void => {
          existedMap.set(resultNote.id, true);
          if (noMutate) noMutateIds.add(resultNote.id);
          created.push(resultNote);
        };

        /**
         * Handle an `if_exists` collision against an already-resolved
         * `existingNote` — shared by the proactive pre-check (the common,
         * non-racing path) and the insert-time PathConflictError catch
         * (the race-closing backstop: a concurrent writer's INSERT
         * committed between our check and ours). Returns the note to put
         * in the response and whether it must be excluded from the
         * schema-defaults mutation pass ("ignore" — genuinely untouched).
         */
        const applyExistingNote = async (
          item: any,
          existingNote: Note,
          mode: "ignore" | "update" | "replace",
          index?: number,
          repairExtension?: string,
        ): Promise<{ note: Note; noMutate: boolean }> => {
          // CRITICAL scope guard (vault#555 auth-review must-fix). `existingNote`
          // was resolved VAULT-WIDE by path (getNoteByPath) at whichever call
          // site reached here — the proactive check OR the concurrent-INSERT
          // race backstop. A tag-scoped MCP session injects `ifExistsVisible`
          // (see GenerateMcpToolsOpts); when the resolved note fails it, the
          // caller must not read (ignore) / update / replace an out-of-scope
          // note it named only by path — throw PathConflictError (path taken,
          // invisible to this caller) BEFORE any read or mutation, so no
          // content leaks and nothing is written. Placing it HERE — not only in
          // the server-layer wrapper's pre-check — is what closes the
          // race-backstop TOCTOU: the pre-check + core's proactive check can
          // BOTH miss a note a concurrent writer then INSERTs, and the backstop
          // re-resolves it into this exact call. Core stays scope-unaware: it
          // only invokes the injected closure. Unscoped/internal callers pass no
          // predicate → unchanged behavior.
          if (ifExistsVisible && !ifExistsVisible(existingNote)) {
            throw new noteOps.PathConflictError(existingNote.path ?? "");
          }
          if (mode === "ignore") {
            // No error, no mutation of any kind — not even schema-default
            // backfill. Return the existing note exactly as stored.
            return { note: existingNote, noMutate: true };
          }

          // "update" / "replace" both apply tags/links additively (union) —
          // they differ only in how content/metadata combine with the
          // existing values. See the tool description for the full contract.
          const incomingTags = (item.tags as string[] | undefined) ?? [];
          const projectedTags = new Set<string>([...(existingNote.tags ?? []), ...incomingTags]);
          const updates: { content?: string; metadata?: Record<string, unknown>; extension?: string } = {};
          if (mode === "update") {
            // null is an optional the caller isn't using (T-476: it crashed here).
            if (item.content != null) updates.content = item.content as string;
            if (item.metadata != null) {
              const incomingMeta = flattenLegacyThemeWrite(
                [...projectedTags],
                item.metadata as Record<string, unknown>,
                { forMerge: true },
              )!;
              updates.metadata = noteOps.mergeMetadata(
                existingNote.metadata as Record<string, unknown> | null | undefined,
                incomingMeta,
              );
            }
          } else {
            // "replace" — PUT semantics: content/metadata become exactly
            // this payload (empty default when omitted), never merged.
            updates.content = (item.content as string | undefined) ?? "";
            updates.metadata =
              flattenLegacyThemeWrite(
                [...projectedTags],
                (item.metadata as Record<string, unknown> | undefined) ?? {},
                { forMerge: false },
              ) ?? {};
          }

          const projectedMetadata =
            updates.metadata ?? ((existingNote.metadata as Record<string, unknown>) ?? {});
          // T-685: refuse non-admin applet writes before applet shape/id checks so callers never hit shape/id errors first.
          enforceAppletStanding([...projectedTags], existingNote.tags);
          // An `access` already stored isn't this write's to refuse; one it writes (or a tag that makes it an applet) is.
          if ((isPlainObject(item.metadata) && "access" in item.metadata) || mode === "replace" || incomingTags.some((t) => stripTagHash(t) === APPLET_TAG)) {
            refuseInvalidAppletAccess([...projectedTags], projectedMetadata, index);
          }
          // The markdown copy an earlier write left at this path, now the applet's code (T-476, 12-04): it starts to
          // hold its manifest id, so the id must be free.
          if (repairExtension) {
            refuseTakenAppletId([...projectedTags], projectedMetadata, existingNote.path, repairExtension, index, existingNote.id);
            updates.extension = repairExtension;
          }
          // Strict-schema gate (vault#299) against the PROJECTED final shape
          // (existing ∪ incoming), not the raw incoming item — a caller
          // updating one field of an already-conforming note shouldn't have
          // to re-supply every `required` field just to pass validation.
          enforceStrict({ path: existingNote.path, tags: [...projectedTags], metadata: projectedMetadata, defaultTags: incomingTags, wasPublished: (existingNote.metadata as Record<string, unknown> | undefined)?.published === true, wasTags: existingNote.tags });

          // vault#555 fix 2 (W8 fix-2 bug class, generalist must-fix): a
          // tags-only or links-only "update" leaves `updates` empty, so
          // gating store.updateNote on `updates` ALONE would skip it — and
          // then a genuine tag/link mutation (store.tagNote below) would never
          // bump `updated_at`, breaking cursor polling (`ORDER BY updated_at`)
          // and any since-last-check sync. Gate on the tag/link mutation too,
          // mirroring the update-note/PATCH path's hasTagMutation||hasLinkMutation.
          // store.updateNote with empty core fields still issues a real UPDATE
          // that bumps updated_at (+ last_updated_by/via). "replace" always
          // sets content+metadata, so it was never affected.
          const hasLinkMutation = item.links !== undefined;
          let result: Note = existingNote;
          store.assertTypeChangeKeepsHistory(existingNote.id, { add: incomingTags, newTypes: newTypesOf.get(params) }, { skillAuthority: callerSkillAuthority, standing: writeStanding });
          if (Object.keys(updates).length > 0 || incomingTags.length > 0 || hasLinkMutation) {
            result = await store.updateNote(existingNote.id, {
              ...updates,
              ...linkOpt,
              actor: writeActor,
              via: writeVia,
              tagsForSchemaResolution: [...projectedTags],
              skillAuthority: callerSkillAuthority,
              standing: writeStanding,
            });
          }

          if (updates.content !== undefined) {
            contentWikilinkNotes.push({ noteId: result.id, content: updates.content });
          }

          if (incomingTags.length > 0) {
            await store.tagNote(result.id, incomingTags, { newTypes: newTypesOf.get(params), skillAuthority: callerSkillAuthority, standing: writeStanding });
            // Note: applySchemaDefaults also runs in the outer batch loop for
            // this note (it's not in `noMutateIds` — only "ignore" hits are),
            // so this inline call is redundant. Harmless (idempotent — fills
            // only still-missing fields), kept so the update/replace branch is
            // self-contained; left un-gated to avoid coupling to the outer loop.
            await applySchemaDefaults(store, db, [result.id], incomingTags, callerSkillAuthority);
          }

          if (item.links) {
            pendingLinks.push({ sourceId: result.id, links: item.links as { target: string; relationship: string }[] });
          }

          return { note: noteOps.getNote(db, result.id) ?? result, noMutate: false };
        };

        // Wrap multi-item batches in a SQLite transaction so a mid-batch
        // failure rolls back every prior insert — see #236. This guards
        // anything thrown from store.createNote / createLink (path
        // conflict, etc.). Single-item calls skip the wrap to avoid
        // colliding with concurrent callers on the shared bun:sqlite
        // connection. Catching a PathConflictError INSIDE this callback
        // (the if_exists race backstop below) does NOT roll back the
        // transaction — only a throw that escapes `runBatch` does (see
        // core/src/txn.ts) — so the fallback-to-existing-note path commits
        // normally alongside every other item in the batch.
        const batched = items.length > 1;
        const runBatch = async (): Promise<void> => {
          for (const item of items) {
            // Validate extension up front (vault#328). Throwing here while
            // inside the batch transaction rolls it back — the same behavior
            // as a path conflict mid-batch.
            const extension = item.extension !== undefined
              ? validateExtension(item.extension)
              : undefined;
            // Reject NUL / `..` paths at the write surface (vault#589 / FIX 2).
            // Throws inside the batch transaction — rolls it back, same as a
            // path conflict; mcp-http's generic error_type mapping → clean 400.
            validatePath(item.path);
            const effectiveExtension = extension ?? "md";
            const ifExists = (item.if_exists as string | undefined) ?? "error";
            const upsertMode = ifExists === "ignore" || ifExists === "update" || ifExists === "replace";
            // T-668: a notification is placed by the engine (Notifications/<for>/<source>/<name>), so its `if_exists`
            // looks there; only "ignore" applies, and only to the same person's notification.
            const notice = notificationCreatePlan(item, ifExists, writeStanding);
            if (notice) item.path = notice.path;
            const sameNotice = (n: Note): Note => {
              if (notice && !notice.matches(n)) throw new noteOps.PathConflictError(n.path ?? "");
              return n;
            };

            // Proactive existence check (vault#555) — only possible when a
            // path is set (a pathless create can never conflict). Handles
            // the common, non-racing case cleanly: skip the raw-item strict
            // gate entirely (it would validate the wrong shape — see
            // `applyExistingNote`) and go straight to the ignore/update/
            // replace branch. The insert-time catch below is the backstop
            // for the rare true race.
            let existingNote: Note | null = null;
            let repairExtension: string | undefined;
            if (upsertMode && item.path) {
              const normalized = normalizePath(item.path as string);
              existingNote = normalized ? noteOps.getNoteByPath(db, normalized, effectiveExtension) : null;
            }
            // An applet whose extension was read from the write (T-476, 12-04), at a path a markdown record holds: the
            // path is taken, as it was before the extension was read, so never a second record beside it. When that
            // record is the markdown copy of this applet an earlier write left, `if_exists` update or replace makes it
            // the code, and ignore returns it.
            if (!existingNote && inferred.has(item) && item.path) {
              const normalized = normalizePath(item.path as string);
              const copy = normalized ? noteOps.getNoteByPath(db, normalized, "md") : null;
              if (copy && (!ifExistsVisible || ifExistsVisible(copy))) {
                if (!upsertMode || !isAppletCopy(copy, item.metadata)) throw new noteOps.PathConflictError(normalized!);
                existingNote = copy;
                if (ifExists !== "ignore") repairExtension = effectiveExtension;
              }
            }
            const itemIndex = batch ? items.indexOf(item) : undefined;
            if (existingNote) {
              sameNotice(existingNote);
              const { note: resultNote, noMutate } = await applyExistingNote(item, existingNote, ifExists as "ignore" | "update" | "replace", itemIndex, repairExtension);
              recordExistedBranch(resultNote, noMutate);
              continue;
            }

            const createMeta = flattenLegacyThemeWrite(
              item.tags as string[] | undefined,
              item.metadata as Record<string, unknown> | undefined,
              { forMerge: false },
            );
            enforceAppletStanding(item.tags as string[] | undefined);
            refuseInvalidAppletAccess(item.tags, createMeta, itemIndex);
            refuseTakenAppletId(item.tags, createMeta, item.path, item.extension, itemIndex);
            // Strict-schema gate (vault#299) — reject before any write so a
            // mid-batch violation rolls back the batch transaction.
            enforceStrict({
              path: item.path as string | undefined,
              tags: item.tags as string[] | undefined,
              metadata: createMeta,
              defaultTags: item.tags as string[] | undefined,
            });
            let note: Note;
            try {
              note = await store.createNote(item.content as string ?? "", {
                path: item.path as string | undefined,
                tags: item.tags as string[] | undefined,
                newTypes: newTypesOf.get(params),
                metadata: createMeta,
                created_at: item.created_at as string | undefined,
                ...(extension !== undefined ? { extension } : {}),
                actor: writeActor,
                via: writeVia,
                ...linkOpt,
                skillAuthority: callerSkillAuthority,
                standing: writeStanding,
              });
            } catch (err) {
              // Race backstop (vault#555): a concurrent writer's INSERT
              // committed between our proactive check (skipped or missed
              // above) and this one. Re-resolve the now-existing row and
              // fall through to the SAME branch a proactive hit would have
              // taken — closes the create-race gap even under true
              // concurrency, not just the sequential common case.
              if (upsertMode && err instanceof noteOps.PathConflictError) {
                const winner = noteOps.getNoteByPath(db, err.path, effectiveExtension);
                if (winner) {
                  sameNotice(winner);
                  const { note: resultNote, noMutate } = await applyExistingNote(item, winner, ifExists as "ignore" | "update" | "replace", itemIndex);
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

            // Content-wikilink warnings (vault#570) — `store.createNote`
            // above already ran `syncWikilinks` (gated on `content` truthy,
            // same condition here) — queue for the shared second-pass
            // classification below.
            if (item.content) {
              contentWikilinkNotes.push({ noteId: note.id, content: item.content as string });
            }

            created.push(noteOps.getNote(db, note.id) ?? note);
          }

          // --- Resolve structured links (vault#555) ---
          // Same semantics as [[wikilinks]]: ID or path/title match, tried
          // now that every sibling note in this batch exists. A target that
          // STILL doesn't resolve (typo, or a note that arrives in a later
          // call) is queued for lazy resolution — it backfills automatically
          // the moment a matching note is created — and surfaces an
          // `unresolved_link` warning naming the target. A target that
          // matched ≥2 notes (vault#570) is neither linked nor queued —
          // surfaces a distinct `ambiguous_link` warning instead. Never silent.
          for (const { sourceId, links } of pendingLinks) {
            for (const link of links) {
              const outcome = await store.addLink(sourceId, link, { ...linkOpt, skillAuthority: callerSkillAuthority });
              if (outcome.status === "resolved" || outcome.status === "external") {
                // bound now, or a link out of the vault: nothing to warn about
              } else if (outcome.status === "ambiguous") {
                pushLinkWarning(sourceId, ambiguousLinkWarning(link.target!, link.relationship, outcome.candidates.length));
              } else {
                pushLinkWarning(sourceId, unresolvedLinkWarning(link.target!, link.relationship));
              }
            }
          }

          // --- Content-wikilink warnings (vault#570) ---
          // Same forward-ref-aware timing as the structured-links pass above
          // — every sibling in this batch exists by now, so a content
          // `[[wikilink]]` to a later batch item already resolved via the
          // pending-wikilink backfill (`resolveUnresolvedWikilinks`, run
          // inside each `store.createNote`/`updateNote` call above).
          for (const { noteId, content } of contentWikilinkNotes) {
            for (const warning of getContentWikilinkWarnings(db, noteId, content, linkVisible)) {
              pushLinkWarning(noteId, warning);
            }
          }
        };
        // Apply tag schema effects, then re-read the notes whose metadata was
        // actually default-filled so the response reflects the final on-disk
        // state (the `created` entries were read before `applySchemaDefaults`
        // ran, so default-filled metadata isn't on them yet). This mirrors the
        // update-note path, which already re-reads post-defaults. The re-read
        // is batched (`getNotes` = one `WHERE id IN (...)`) and skipped
        // entirely when no defaults were applied, so the common no-defaults
        // path adds zero extra reads. `noMutateIds` ("ignore" hits) are
        // skipped entirely — "ignore" promises zero mutation, including
        // backfill of a since-added default the existing note predates.
        // T-641 K2: a create that may make a skill (or carries if_skills_rev) runs all of this in one serialized
        // transaction that checks the precondition and computes skills_rev_after before it commits.
        const skillTypesBefore = skillTypeNames(db);
        // An upsert onto an existing skill's path changes that skill even when the item names no skill type.
        const overwritesSkill = (it: any): boolean => {
          if ((it?.if_exists !== "update" && it?.if_exists !== "replace") || typeof it?.path !== "string") return false;
          const normalized = normalizePath(it.path);
          const existing = normalized ? noteOps.getNoteByPath(db, normalized, (it.extension as string | undefined) ?? "md") : null;
          return existing !== null && isSkillTags(existing.tags, skillTypesBefore);
        };
        const mayTouchSkill =
          ifSkillsRev !== undefined || items.some((it) => isSkillTags(it?.tags, skillTypesBefore) || overwritesSkill(it));
        let skillsRevBefore: string | null = null;
        let skillsRevAfter: string | null = null;
        const runCreateAll = async () => {
          if (ifSkillsRev !== undefined) {
            const cur = computeSkillsRev(db);
            skillsRevBefore = cur;
            if (cur !== ifSkillsRev) throw new SkillsConflictError(ifSkillsRev, cur);
          } else if (mayTouchSkill && !hideSkills) {
            skillsRevBefore = computeSkillsRev(db);
          }
          await runBatch();
          const mutatedIds = new Set<string>();
          for (const note of created) {
            if (noMutateIds.has(note.id)) continue;
            // A scoped session (ifExistsVisible set) updating an existing note
            // applied the defaults of the tags it brought, checked; it never
            // backfills defaults of the note's other tags, hidden ones included.
            if (ifExistsVisible && existedMap.get(note.id) === true) continue;
            if (note.tags && note.tags.length > 0) {
              for (const id of await applySchemaDefaults(store, db, [note.id], note.tags, callerSkillAuthority)) {
                mutatedIds.add(id);
              }
            }
          }
          if (ifSkillsRev !== undefined || (mayTouchSkill && !hideSkills)) {
            skillsRevAfter = computeSkillsRev(db);
          }
          return mutatedIds;
        };
        const mutatedIds = await (mayTouchSkill ? withSerializedAsyncTxn(db, runCreateAll) : batched ? transactionAsync(db, runCreateAll) : runCreateAll());
        const refreshed =
          mutatedIds.size === 0
            ? created
            : (() => {
                const byId = new Map(
                  noteOps.getNotes(db, [...mutatedIds]).map((n) => [n.id, n]),
                );
                return created.map((n) => byId.get(n.id) ?? n);
              })();

        // Attach `validation_status` from any tag's `fields` declaration that
        // applies to this note, against the post-defaults state. Fold in any
        // `unresolved_link` warnings collected above (vault#555) — additive,
        // present only when this note's `links` had a target that didn't
        // resolve. `existed` (vault#555) is attached ONLY for items whose
        // `if_exists` actually engaged — the default "error" path's response
        // shape is untouched.
        // a batch that asks only for a summary carries no records, so no links are made for it
        const links = batch && params.summary === true ? () => ({}) : linker();
        const final = refreshed.map((n) => {
          const validated = attachValidationStatus(store, db, n, expandVisibility);
          // An applet record the app can't run says so here (T-476, applet-record.ts): never a silent write.
          // Not for a record `if_exists: "ignore"` left as it was: this call wrote nothing.
          const applet = noMutateIds.has(n.id) ? null : appletWarning(n);
          const warnings = applet ? [...(linkWarningsByNote.get(n.id) ?? []), applet] : linkWarningsByNote.get(n.id);
          const existed = existedMap.get(n.id);
          let out: Note & { warnings?: QueryWarning[]; existed?: boolean } = validated;
          if (warnings && warnings.length > 0) out = { ...out, warnings };
          if (existed !== undefined) out = { ...out, existed };
          return { ...out, ...links(n) };
        });

        const includeSkillsRevAfter =
          !hideSkills &&
          skillsRevAfter !== null &&
          (ifSkillsRev !== undefined ||
            skillsRevAfter !== skillsRevBefore ||
            refreshed.some((n) => isSkillTags(n.tags, skillTypeNames(db))));

        // Batch summary (vault#555) — compact shape instead of N full note
        // objects. Batch-only (a `notes` array); `summary` is ignored on a
        // single-note call, matching `if_exists`'s per-item batch scoping.
        if (batch && params.summary === true) {
          return {
            created: final.filter((n: any) => n.existed !== true).length,
            ids: final.map((n) => n.id),
            // Reserved for future partial-batch-failure reporting — a batch
            // create is all-or-nothing today (see the tool description), so
            // this is always empty.
            failed: [] as unknown[],
            ...(includeSkillsRevAfter ? { skills_rev_after: skillsRevAfter } : {}),
          };
        }

        if (batch) return final;
        const single = final[0];
        return includeSkillsRevAfter && single ? { ...single, skills_rev_after: skillsRevAfter } : single;
      },
    },

    // =====================================================================
    // 3. update-note — single or batch, absorbs tag/untag + link add/remove
    // =====================================================================
    {
      name: "update-note",
      execute: async (params) => {
        const batch = params.notes as any[] | undefined;
        // vault#554: top-level `force` / `if_updated_at` apply as per-item
        // DEFAULTS in a batch call — item-level values win when both are
        // present. Before this fix `items = batch ?? [params]` never merged
        // the top-level fields into batch items at all, so a caller passing
        // `{force: true, notes: [...]}` had it silently ignored: every item
        // without its OWN `force`/`if_updated_at` still threw
        // `PreconditionRequiredError` (a gardener-reported round-trip cost).
        // The single-item form (`items = [params]`) already behaved this
        // way implicitly (params IS the item), so only the batch branch
        // needs the merge.
        const items = batch
          ? batch.map((item: any) => ({
              ...(params.force !== undefined ? { force: params.force } : {}),
              ...(params.if_updated_at !== undefined ? { if_updated_at: params.if_updated_at } : {}),
              ...(params.if_body_rev !== undefined ? { if_body_rev: params.if_body_rev } : {}),
              ...item,
            }))
          : [params];

        // vault#739: a non-ISO `if_updated_at` used to throw a RangeError
        // deep in updateNote (generic 500). Reject it up front, before any
        // item is written.
        for (const item of items) {
          if (item && item.if_updated_at !== undefined && !noteOps.isValidIfUpdatedAt(item.if_updated_at)) {
            throw new QueryError("if_updated_at must be an ISO-8601 timestamp string", "INVALID_REQUEST", {
              error_type: "invalid_request",
              field: "if_updated_at",
              got: item.if_updated_at,
              hint: noteOps.IF_UPDATED_AT_HINT,
            });
          }
          if (item && item.if_body_rev !== undefined && !isValidIfBodyRev(item.if_body_rev)) {
            throw new QueryError("if_body_rev must be a non-empty string", "INVALID_REQUEST", {
              error_type: "invalid_request",
              field: "if_body_rev",
              got: item.if_body_rev,
              hint: IF_BODY_REV_HINT,
            });
          }
        }
        // T-476: a `links.add` entry without a relationship, or a string where a link object goes, crashed mid-write.
        items.forEach((item: any, n: number) => {
          if (isPlainObject(item)) readFieldsArg(item, batch ? n : undefined);
          if (!isPlainObject(item?.links)) return;
          checkLinkEntries(item.links.add, "links.add", batch ? n : undefined);
          checkLinkEntries(item.links.remove, "links.remove", batch ? n : undefined, false);
          checkPointEntries(item.links.point, batch ? n : undefined);
          // D6: a link that lives in a field is written in the field.
          const existing = typeof item.id === "string" ? resolveNote(db, item.id, resolveVisibility) : null;
          if (Array.isArray(item.links.add) && (existing || item.if_missing === "create")) {
            // The tags it will carry (as REST counts them): its own plus `tags.add` less `tags.remove` on an update; on
            // the if_missing create branch, the tags it is made with (a list or `add`).
            const tags = new Set<string>(existing?.tags ?? []);
            const named = (v: unknown): string[] => (Array.isArray(v) && !existing ? v : Array.isArray((v as any)?.add) ? (v as any).add : []).filter((t: unknown): t is string => typeof t === "string");
            for (const t of named(item.tags)) tags.add(stripTagHash(t));
            for (const t of (item.tags?.remove as string[] | undefined) ?? []) tags.delete(stripTagHash(t));
            refuseFieldLinks(existing?.id ?? null, [...tags], item.links.add, "links.add", batch ? n : undefined);
          }
        });

        if (items.length > MAX_BATCH_SIZE) {
          throw new BatchTooLargeError(items.length);
        }
        const ifSkillsRev = params.if_skills_rev;
        if (ifSkillsRev !== undefined && !isValidIfSkillsRev(ifSkillsRev)) {
          throw new QueryError("if_skills_rev must be a non-empty string", "INVALID_REQUEST", {
            error_type: "invalid_request",
            field: "if_skills_rev",
            got: ifSkillsRev,
            hint: "pass the rev returned by GET /api/skills",
          });
        }
        const hideSkills = Boolean(opts?.skillsPin && skillsHiddenForPin(db, opts.skillsPin));
        if (ifSkillsRev !== undefined && hideSkills) {
          throw new SkillsConflictError(ifSkillsRev);
        }

        const updated: Note[] = [];
        // Track which note IDs were freshly created via `if_missing: "create"`
        // so the response can carry `created: true|false` per-note. The
        // sync-loop caller (Gitcoin Brain et al) reads this to know which
        // path fired without doing a separate query. vault#309.
        const createdIds = new Set<string>();
        // Track which note IDs should echo hydrated links on the response.
        // A note qualifies when this request mutated its links
        // (`links.add`/`links.remove`) OR the caller set `include_links`.
        // vault feedback #8 — previously the update response omitted links
        // entirely, forcing a re-query just to confirm a link the caller had
        // just added/removed. Per-item on batch. Note IDs (not item indices)
        // key this so the create-on-missing branch, which assigns the id
        // late, can register correctly.
        const echoLinkIds = new Set<string>();
        // The lines each note's edit, append or prepend left (T-476): the reply's `changed`.
        const changedByNote = new Map<string, { changed: ChangedBlock[]; total_lines: number; body_rev: string; replaced?: number; changed_more?: true; lines_shifted?: number }>();
        // Structured `links.add` entries, deferred to a second pass AFTER
        // every item in this batch has been created/updated (vault#555) —
        // resolving inline would silently drop a link from item 0 to a note
        // item 1 (later in the same batch) creates via `if_missing:
        // "create"`. Same fix as create-note's `pendingLinks`.
        const pendingLinks: { sourceId: string; links: { target?: string; href?: string; label?: string; relationship: string; metadata?: Record<string, unknown> }[] }[] = [];
        // Per-note `unresolved_link` warnings (vault#555 — "never silent").
        const linkWarningsByNote = new Map<string, QueryWarning[]>();
        const pushLinkWarning = (noteId: string, warning: QueryWarning): void => {
          const list = linkWarningsByNote.get(noteId) ?? [];
          list.push(warning);
          linkWarningsByNote.set(noteId, list);
        };
        // Content wikilinks whose note+content pair needs an `unresolved_link`/
        // `ambiguous_link` warning check (vault#570) — deferred to the same
        // second pass as `pendingLinks` for the same forward-ref-within-batch
        // reason.
        const contentWikilinkNotes: { noteId: string; content: string }[] = [];
        // Wrap multi-item batches in a SQLite transaction so any mid-batch
        // failure (precondition error, content_edit miss, ConflictError, …)
        // rolls back every prior mutation in the batch — see #236.
        // Single-item calls skip the wrap so concurrent callers don't
        // collide on the shared bun:sqlite connection.
        const batched = items.length > 1;
        const runBatch = async (): Promise<void> => {
          for (const item of items) {
            // Try ID-then-path resolve. If not found AND
            // `if_missing: "create"` is set, fall through to the create
            // branch using this same item's payload. Otherwise mirror the
            // existing `requireNote` behavior (throw "Note not found").
            // vault#309.
            const idOrPath = requireNoteReference(item.id);
            // An upsert names the path to create: never another record that merely ends the same way.
            const resolved = resolveNote(db, idOrPath, resolveVisibility, { lastPart: item.if_missing !== "create" });
            if (!resolved) {
              if (item.if_missing === "create") {
                // Treat the update payload as a create payload. Minimum:
                // content OR a path/id (something the createNote-empty-row
                // invariant accepts). createNote enforces its own
                // not-both-empty check — we leave that to the Store and
                // surface any error to the caller verbatim.
                //
                // Field mapping (mirrors the create-note tool surface):
                //   - `item.id` → both the note's `id` AND a fallback
                //     `path` when `item.path` isn't set. Treating `id` as
                //     the path-or-id lookup key matches Gitcoin's nightly
                //     sync shape where the canonical key is a path string
                //     like "Inbox/2026-05-13-meeting". If the caller
                //     supplied an opaque ULID as `id` and no `path`, we
                //     still create with that as `id` (path stays null).
                //   - `item.content` / `item.path` / `item.tags` /
                //     `item.metadata` / `item.created_at` → forwarded.
                //   - `if_updated_at` / `force` / `content_edit` /
                //     `append` / `prepend` are update-only — silently
                //     ignored on the create branch. (Content-edit on a
                //     non-existent note is a nonsense combination; the
                //     caller's intent on missing-note is "create the
                //     row", not "patch in this section".)
                //   - `links.remove` is also ignored on create (nothing
                //     to remove on a fresh note).
                //   - `links.add` IS applied below — the drift sync can
                //     declare typed links at upsert time and have them
                //     materialize alongside the create. See vault#320
                //     reviewer F1 — the prior comment claimed all
                //     `links` were ignored, but `links.add` was already
                //     processed and used by Gitcoin's sync; the
                //     misleading wording is fixed here so a future
                //     reader doesn't trust it and break the workflow.
                // Heuristic: if `path` isn't set AND the `id` looks like a
                // path (contains "/" or doesn't match a typical opaque-id
                // shape), use it as the path too. Otherwise treat it as a
                // pure id. The shared `id` field for update is ID-or-path
                // already (see `resolveNote`), so this preserves the
                // caller's intent.
                const idLooksLikePath = idOrPath.includes("/") || !/^[A-Za-z0-9_-]+$/.test(idOrPath);
                const explicitPath = typeof item.path === "string" ? item.path as string : undefined;
                // Validate extension before reaching the Store — same
                // contract as the create-note tool.
                const createExt = item.extension !== undefined
                  ? validateExtension(item.extension)
                  : undefined;
                // Reject NUL / `..` paths at the write surface (vault#589 / FIX 2).
                validatePath(explicitPath ?? (idLooksLikePath ? idOrPath : undefined));
                const createTags = item.tags && Array.isArray((item.tags as any).add)
                  ? (item.tags as any).add as string[]
                  : Array.isArray(item.tags) ? item.tags as string[] : undefined;
                const createPath = idLooksLikePath ? explicitPath ?? idOrPath : explicitPath;
                // An applet (type `parachute/applet`) at `Applets/x.tsx`, or with a body, and no `extension` is code (as create-note).
                const code = inferAppletCreateCode(createPath, createTags, item.extension, item.metadata, item.content);
                const upsertMeta = flattenLegacyThemeWrite(
                  createTags,
                  item.metadata as Record<string, unknown> | undefined,
                  { forMerge: false },
                );
                const createOpts: Parameters<Store["createNote"]>[1] = {
                  ...(idLooksLikePath ? { path: code?.path ?? createPath } : { id: idOrPath, ...(createPath !== undefined ? { path: code?.path ?? createPath } : {}) }),
                  ...(createTags ? { tags: createTags } : {}),
                  ...(upsertMeta !== undefined ? { metadata: upsertMeta } : {}),
                  ...(item.created_at !== undefined ? { created_at: item.created_at as string } : {}),
                  ...(createExt !== undefined ? { extension: createExt } : code ? { extension: code.extension } : {}),
                  // Write-attribution (vault#298) — the if_missing:"create" upsert
                  // branch is still a CREATE, so it must stamp the same actor/via
                  // as the create-note tool + the REST upsert-create path. Without
                  // this an MCP-driven upsert-create wrote NULL attribution.
                  actor: writeActor,
                  via: writeVia,
                  skillAuthority: callerSkillAuthority,
                };
                // T-668: a notification made here is refused what it never takes (links) before anything is written,
                // and the item names it (its place's leaf), never its id.
                const notice = notificationCreatePlan(
                  { types: item.types, tags: createTags, path: createOpts.path ?? idOrPath, links: (item.links as any)?.add },
                  undefined,
                  writeStanding,
                );
                if (notice) {
                  delete createOpts.id;
                  createOpts.path = notice.path;
                }
                const content = (item.content as string | undefined) ?? "";
                // Strict-schema gate (vault#299) — the if_missing:"create"
                // branch is still a create, so it enforces too. Tags come from
                // createOpts (already normalized from the {add} dict / array).
                const itemIndex = batch ? items.indexOf(item) : undefined;
                enforceAppletStanding(createOpts.tags);
                refuseInvalidAppletAccess(createOpts.tags, createOpts.metadata, itemIndex);
                refuseTakenAppletId(createOpts.tags, createOpts.metadata, createOpts.path, createOpts.extension, itemIndex);
                enforceStrict({
                  path: createOpts.path ?? undefined,
                  tags: createOpts.tags,
                  metadata: createOpts.metadata,
                  defaultTags: createOpts.tags,
                });
                // T-679: a deleted record's id stays with its history; a new record under it would inherit that. As on
                // REST: refused for a ULID, and for any id when the session is scoped or pinned (resolveVisibility).
                if (createOpts.id !== undefined && (resolveVisibility !== undefined || ULID_REGEX.test(createOpts.id)) && countNoteVersions(db, createOpts.id) > 0) {
                  throw new noteOps.IdConflictError(createOpts.id);
                }
                const created = await store.createNote(content, { ...createOpts, newTypes: newTypesOf.get(params), ...linkOpt, skillAuthority: callerSkillAuthority, standing: writeStanding });
                await applySchemaDefaults(store, db, [created.id], created.tags ?? [], callerSkillAuthority);
                // Defer links.add resolution to the second pass (vault#555)
                // — same reasoning as create-note.
                const linksAdd = (item.links as any)?.add as { target: string; relationship: string; metadata?: Record<string, unknown> }[] | undefined;
                if (linksAdd) {
                  pendingLinks.push({ sourceId: created.id, links: linksAdd });
                }
                // Content-wikilink warnings (vault#570) — same deferral as
                // create-note's fresh-create branch.
                if (content) {
                  contentWikilinkNotes.push({ noteId: created.id, content });
                }
                const fresh = noteOps.getNote(db, created.id) ?? created;
                updated.push(fresh);
                createdIds.add(fresh.id);
                // Echo links if this create-on-missing declared `links.add`
                // (the only link op honored on create) or asked explicitly.
                if (linksAdd !== undefined || item.include_links === true) {
                  echoLinkIds.add(fresh.id);
                }
                continue;
              }
              // Fallthrough: not-found + no if_missing → existing error
              // contract. Match `requireNote`'s message shape so existing
              // callers see no behavior change.
              throw structuredError(`Note not found: "${item.id}"`, { error_type: "not_found", field: "id" });
            }
            const note = resolved;

            // --- Validate mutual exclusion of content modes ---
            const hasContent = item.content !== undefined;
            const hasAppendPrepend = item.append !== undefined || item.prepend !== undefined;
            const hasContentEdit = item.content_edit !== undefined;
            const contentModes = (hasContent ? 1 : 0) + (hasAppendPrepend ? 1 : 0) + (hasContentEdit ? 1 : 0);
            if (contentModes > 1) {
              throw structuredError(
                `update-note: \`content\`, \`append\`/\`prepend\`, and \`content_edit\` are mutually exclusive — pick one mode of content update for note "${note.id}".`,
                { error_type: "mutually_exclusive", hint: "pass exactly one of `content`, `append`/`prepend`, or `content_edit`" },
              );
            }

            // --- Safety-by-default: refuse mutations without a precondition ---
            // The caller must either echo the note's last-seen `updated_at`
            // (`if_updated_at`) so the conditional UPDATE can catch lost
            // writes, or explicitly opt out with `force: true`. This runs
            // *before* any DB writes so a rejection leaves the note untouched.
            //
            // Append/prepend-only updates are exempt: they're SQL-atomic
            // concatenations that can't lose data on a stale read, so the
            // precondition would be ceremony for no benefit. Tag and link
            // mutations are *not* exempt — they're idempotent set-ops at
            // the SQL layer but still represent a non-content change the
            // caller should have observed before re-asserting (#201).
            const isAppendOnly = hasAppendPrepend
              && !hasContent
              && !hasContentEdit
              && item.path === undefined
              && item.metadata === undefined
              && item.created_at === undefined
              && item.tags === undefined
              && item.links === undefined;
            // A state_transition is itself a compare-and-set precondition
            // (vault#299 Part B) — a transition-only update doesn't need
            // `if_updated_at`/`force`, the CAS guards the lost-write window.
            const isTransitionOnly = item.state_transition !== undefined
              && !hasContent
              && !hasAppendPrepend
              && !hasContentEdit
              && item.path === undefined
              && item.metadata === undefined
              && item.created_at === undefined
              && item.tags === undefined
              && item.links === undefined;
            // A list sent as a JSON string (small models do this) is the list it spells.
            if (typeof item.content_edit === "string") {
              try {
                const parsed = JSON.parse(item.content_edit);
                if (parsed && typeof parsed === "object") item.content_edit = parsed;
              } catch {}
            }
            // An edit by line number (T-476, core #200) needs the read's own `if_body_rev`: a line number is only as
            // good as the body it came from, so neither `force` nor `if_updated_at` alone (which skipUpdatedAt machine
            // writes leave untouched) can stand in for it. Checked before the general rule, which would offer `force`.
            if (hasContentEdit && isLineEdit(item.content_edit) && usesLineNumbers(item.content_edit) && item.if_body_rev === undefined) {
              throw structuredError(
                `update-note content_edit: an edit by line number needs \`if_body_rev\` (the \`body_rev\` that came with the lines you read), so a body change — even one that didn't move \`updatedAt\` — never lands your edit on moved lines. \`force\` and \`if_updated_at\` alone don't cover it.`,
                { error_type: "precondition_required", field: "if_body_rev", hint: "read lines and pass body_rev as if_body_rev, or edit by old_text/new_text" },
              );
            }
            const isBodyOnlyWithRev = item.if_body_rev !== undefined
              && (hasContent || hasContentEdit || hasAppendPrepend)
              && item.path === undefined
              && item.extension === undefined
              && item.metadata === undefined
              && item.created_at === undefined
              && item.tags === undefined
              && item.links === undefined
              && item.state_transition === undefined;
            if (!isAppendOnly && !isTransitionOnly && !isBodyOnlyWithRev && item.if_updated_at === undefined && item.force !== true) {
              throw new PreconditionRequiredError(note.id, note.path ?? null);
            }
            // Core #200: check `if_body_rev` before applyEdits so a stale body always conflicts (409) instead of
            // failing with a confusing "lines past the end" or "old_text not found" when the body moved.
            if (item.if_body_rev !== undefined) {
              const currentRev = bodyRevision(note.content);
              if (currentRev !== item.if_body_rev) {
                throw new noteOps.BodyConflictError(note.id, note.path ?? null, currentRev, item.if_body_rev as string);
              }
            }

            // --- Resolve content_edit into a full content string ---
            // We do the find-and-replace at the JS level (read note.content,
            // validate occurrence count, replace). The race window between
            // this read and the UPDATE is closed by `if_updated_at` for
            // strict callers; without it, content_edit is fail-closed —
            // a stale read where someone else removed `old_text` produces
            // a "not found" error instead of silently overwriting.
            let contentOverride = item.content as string | undefined;
            // The lines an edit, append or prepend left, for the reply (T-476, line-edit.ts).
            let changedLines: ChangedBlock[] | undefined;
            let editCount: { replaced: number; changed_more?: true; lines_shifted?: number } | undefined;
            if (hasContentEdit && isLineEdit(item.content_edit)) {
              // A list of edits, a line range, or replace_all (T-476): found in the text as stored, all or none.
              const { content: edited, changed, total_lines: _n, ...counts } = applyEdits(note.content, item.content_edit);
              contentOverride = edited;
              changedLines = changed;
              editCount = counts;
            } else if (hasContentEdit) {
              const ce = item.content_edit as { old_text: string; new_text: string };
              if (typeof ce?.old_text !== "string" || typeof ce?.new_text !== "string") {
                throw structuredError(
                  "update-note: `content_edit` requires { old_text: string, new_text: string }.",
                  { error_type: "invalid_content_edit", field: "content_edit", hint: "pass { old_text: string, new_text: string }" },
                );
              }
              // A record kept with "\r\n" is shown without the "\r": words copied from its lines still find it.
              Object.assign(ce, asKept(note.content, ce.old_text, ce.new_text));
              const idx = note.content.indexOf(ce.old_text);
              if (idx < 0) {
                throw structuredError(
                  `update-note content_edit: \`old_text\` not found in note "${note.id}". The note may have been edited — re-read and retry.`,
                  { error_type: "content_edit_not_found", field: "content_edit.old_text", hint: "re-read the note's current content and retry with an old_text that occurs exactly once" },
                );
              }
              const second = note.content.indexOf(ce.old_text, idx + 1);
              if (second >= 0) {
                throw structuredError(
                  `update-note content_edit: \`old_text\` matches multiple times in note "${note.id}" — must match exactly once. Add surrounding context to disambiguate, or pass replace_all: true to change every one.`,
                  { error_type: "content_edit_ambiguous", field: "content_edit.old_text", hint: "add surrounding context to old_text so it matches exactly once, or pass replace_all: true" },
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
            // T-655 Phase 2: a removed link goes from wherever it lives (its body brackets, its field value, or its
            // direct row), and `links.point` (D4) rewrites `[[words]]` as `[[path|words]]`. Planned against the body
            // this write leaves, so the core UPDATE below (with if_updated_at) lands first; a conflict changes nothing.
            const linksRemove = (item.links as any)?.remove as linkWrites.LinkRemoveItem[] | undefined;
            const linksPoint = (item.links as any)?.point as linkWrites.LinkPointItem[] | undefined;
            let linkPlan: linkWrites.LinkEditPlan | null = null;
            if (linksRemove?.length || linksPoint?.length) {
              const currentContent = contentOverride
                ?? (hasAppendPrepend
                  ? (item.prepend as string ?? "") + note.content + (item.append as string ?? "")
                  : note.content);
              linkPlan = planLinkEdits(db, note, { remove: linksRemove, point: linksPoint }, currentContent, linkVisible, linkScope);
              if (linkPlan.content !== undefined) contentOverride = linkPlan.content;
              for (const u of linkPlan.unpointed) pushLinkWarning(note.id, unpointedWarning(u));
            }

            // --- Core update (content, path, metadata, created_at + concurrency check) ---
            const updates: any = {};
            if (contentOverride !== undefined) {
              updates.content = contentOverride;
            } else if (hasAppendPrepend) {
              // No content_edit and no wikilink-removal pre-materialization —
              // route the append/prepend down to the SQL-atomic path.
              if (item.append !== undefined) updates.append = item.append;
              if (item.prepend !== undefined) updates.prepend = item.prepend;
            }
            if (item.path !== undefined) {
              // Reject NUL / `..` paths at the write surface (vault#589 / FIX 2).
              validatePath(item.path);
              updates.path = item.path;
            }
            if (item.extension !== undefined) {
              updates.extension = validateExtension(item.extension);
            }
            if (item.metadata !== undefined) {
              // Schema 34 (T-643 §2.6): RFC 7386 JSON Merge Patch + replace_fields + list {add, remove}.
              const replaceFields = Array.isArray(item.replace_fields)
                ? (item.replace_fields as unknown[]).filter((f): f is string => typeof f === "string")
                : undefined;
              const projectedForMerge = new Set<string>(note.tags ?? []);
              for (const t of ((item.tags as any)?.add as string[] | undefined) ?? []) projectedForMerge.add(stripTagHash(t));
              for (const t of ((item.tags as any)?.remove as string[] | undefined) ?? []) projectedForMerge.delete(stripTagHash(t));
              const resolvedSchemas = loadSchemaConfig(db);
              const mergedSchemaMap = resolveNoteSchemas(resolvedSchemas, { tags: [...projectedForMerge] }).mergedFields;
              const schemaFields = new Map<string, import("./schema-defaults.js").SchemaField>();
              for (const [k, { spec }] of mergedSchemaMap) schemaFields.set(k, spec);
              const incomingMeta = flattenLegacyThemeWrite(
                [...projectedForMerge],
                item.metadata as Record<string, unknown>,
                { forMerge: true },
              )!;
              updates.metadata = noteOps.mergeMetadata(
                note.metadata as Record<string, unknown> | null | undefined,
                incomingMeta,
                { replaceFields, schemaFields },
              );
            }
            if (linkPlan) {
              const edited = linkPlan.editMetadata((updates.metadata ?? note.metadata) as Record<string, unknown> | null | undefined);
              if (edited) updates.metadata = edited;
            }
            if (item.created_at !== undefined) updates.created_at = item.created_at;
            if (item.if_updated_at !== undefined) updates.if_updated_at = item.if_updated_at as string;
            if (item.if_body_rev !== undefined) updates.if_body_rev = item.if_body_rev as string;
            // Compare-and-set state transition (vault#299 Part B). Combinable
            // with other field updates — it folds into the same atomic UPDATE.
            const stItem = item.state_transition as { field?: unknown; from?: unknown; to?: unknown } | undefined;
            if (stItem !== undefined) {
              if (typeof stItem.field !== "string" || stItem.field.length === 0) {
                throw structuredError(
                  `update-note: \`state_transition.field\` must be a non-empty string (note "${note.id}").`,
                  { error_type: "invalid_state_transition", field: "state_transition.field", hint: "pass a non-empty string naming the metadata field to transition" },
                );
              }
              updates.state_transition = { field: stItem.field, from: stItem.from, to: stItem.to };
            }

            // --- Strict-schema gate (vault#299 Part A) ---
            // Validate the PROSPECTIVE shape (final tags + merged metadata,
            // including a state_transition's `to`) before the write so a
            // rejection leaves the note untouched. `projectedTags` is hoisted
            // out of this block (not just used here) — the `store.updateNote`
            // call below also needs it, as `tagsForSchemaResolution`, so that
            // `date`-field normalization sees a tag ADDED in this SAME call
            // (vault#date-field-type review round 2 — the actual `store.tagNote`
            // mutation happens AFTER the core UPDATE, so without this the
            // schema resolution inside `store.updateNote` would still be
            // looking at the note's stale pre-write tag set).
            let projectedTags: Set<string>;
            {
              for (const k of ["add", "remove"] as const) {
                const list: unknown = (item.tags as any)?.[k];
                if (list != null && (!Array.isArray(list) || list.some((t) => typeof t !== "string"))) {
                  throw structuredError(`\`tags.${k}\` is a list of tag names, e.g. ["garden"].`, { error_type: "invalid_query", field: `tags.${k}` });
                }
              }
              const removeSet = new Set<string>((((item.tags as any)?.remove as string[] | undefined) ?? []).map(stripTagHash));
              projectedTags = new Set<string>((note.tags ?? []).filter((t) => !removeSet.has(stripTagHash(t))));
              const addedTags = ((item.tags as any)?.add as string[] | undefined) ?? [];
              for (const t of addedTags) projectedTags.add(t);
              const baseMeta = updates.metadata ?? ((note.metadata as Record<string, unknown>) ?? {});
              const projectedMeta = stItem !== undefined
                ? { ...baseMeta, [stItem.field as string]: stItem.to }
                : baseMeta;
              enforceAppletStanding([...projectedTags], note.tags);
              // T-476 (12-04): renaming an existing applet's path to `.tsx`/`.jsx`/`.html` with no explicit `extension`
              // strips the suffix and updates `extension` so a rename repairs a `.md` applet.
              if (item.path !== undefined && item.extension === undefined) {
                const code = appletCodePath(item.path, [...projectedTags], item.extension);
                if (code) {
                  // now runnable, it holds its manifest id: the id must be free (as on create)
                  refuseTakenAppletId([...projectedTags], projectedMeta, code.path, code.extension, batch ? items.indexOf(item) : undefined, note.id);
                  updates.path = code.path;
                  updates.extension = code.extension;
                }
              }
              const touchesApplet = (isPlainObject(item.metadata) && "access" in item.metadata)
                || updates.extension !== undefined
                || addedTags.some((t) => stripTagHash(t) === APPLET_TAG)
                || stItem?.field === "access";
              if (touchesApplet) {
                refuseInvalidAppletAccess([...projectedTags], projectedMeta, batch ? items.indexOf(item) : undefined);
              }
              enforceStrict({ path: note.path, tags: [...projectedTags], metadata: projectedMeta, defaultTags: addedTags, wasPublished: (note.metadata as Record<string, unknown> | undefined)?.published === true, wasTags: note.tags });
            }

            // vault#555 fix 2 — tag and link mutations must bump `updated_at`
            // too, not just core-field (content/path/metadata) changes. Before
            // this, a tags-only or links-only call with `force: true` (no
            // `if_updated_at`) left `updates` completely empty — the branch
            // below skipped `store.updateNote` ENTIRELY, so `updated_at` never
            // moved even though tags/note_tags or links genuinely changed.
            // (A tags-only call that happened to pass `if_updated_at` already
            // worked by accident — it populated `updates.if_updated_at` — which
            // is why this was easy to miss in ad hoc testing.) This breaks
            // cursor polling (`ORDER BY updated_at`) and any `updated_at`-based
            // sync filter: the mutation is real but invisible to a
            // since-last-check loop.
            const hasTagMutation = ((item.tags as any)?.add?.length ?? 0) > 0
              || ((item.tags as any)?.remove?.length ?? 0) > 0;
            const hasLinkMutation = (item.links as any)?.add !== undefined
              || (item.links as any)?.remove !== undefined
              || (item.links as any)?.point !== undefined;

            // Content-wikilink warnings (vault#570) gate on the SAME
            // condition `store.updateNote`/`syncWikilinks` use to decide
            // whether to re-sync content wikilinks at all — a tags/links-only
            // update must not spuriously re-warn about pre-existing broken
            // links this call never touched.
            const contentChanged = updates.content !== undefined
              || updates.append !== undefined
              || updates.prepend !== undefined;

            let result: Note;
            refuseNotificationSideChanges(note, { tags: item.tags as { add?: string[]; remove?: string[] } | undefined, links: item.links as { add?: unknown; remove?: unknown } | undefined });
            store.assertTypeChangeKeepsHistory(note.id, { ...(item.tags as { add?: string[]; remove?: string[] } | undefined), newTypes: newTypesOf.get(params) }, { skillAuthority: callerSkillAuthority, standing: writeStanding });
            if (Object.keys(updates).length > 0 || hasTagMutation || hasLinkMutation) {
              // Write-attribution (vault#298): stamp the most-recent-write
              // columns on the same UPDATE that bumps `updated_at`. Only set when
              // there's a real change to write (the empty-updates branch below
              // leaves attribution untouched, symmetric with not bumping
              // updated_at on a no-op).
              updates.actor = writeActor;
              updates.via = writeVia;
              // `tagsForSchemaResolution` (vault#date-field-type review round
              // 2) — the PROJECTED final tag set, so `date`-field
              // normalization inside store.updateNote sees a tag ADDED in
              // this same call, not just the note's pre-write tags. See the
              // comment on `projectedTags`'s declaration above.
              updates.tagsForSchemaResolution = [...projectedTags];
              // store.updateNote routes through noteOps.updateNote, which runs
              // the UPDATE (with optional `AND updated_at IS ?`) atomically and
              // throws ConflictError on mismatch. No mutations have happened
              // yet, so a throw here leaves the note untouched. `updates` may
              // carry no core fields at all (a pure tag/link mutation) — that's
              // fine: `noteOps.updateNote` unconditionally SETs
              // `updated_at`/`last_updated_by`/`last_updated_via` whenever
              // `skipUpdatedAt` isn't set, so this still issues a real UPDATE
              // (not the true no-op/precondition-only branch, which only fires
              // when the caller passes ZERO fields AND no mutation is pending).
              result = await store.updateNote(note.id, { ...updates, ...linkOpt, skillAuthority: callerSkillAuthority, standing: writeStanding });
            } else {
              result = note;
            }

            // --- Remove links (after core UPDATE so a conflict leaves them intact) ---
            if (linkPlan) await store.removeLinkRows(note.id, linkPlan.rows, { skillAuthority: callerSkillAuthority });

            // --- Tags ---
            const tagsOp = item.tags as { add?: string[]; remove?: string[] } | undefined;
            if (tagsOp?.add?.length) {
              await store.tagNote(note.id, tagsOp.add, { newTypes: newTypesOf.get(params), skillAuthority: callerSkillAuthority, standing: writeStanding });
              await applySchemaDefaults(store, db, [note.id], tagsOp.add, callerSkillAuthority);
            }
            if (tagsOp?.remove?.length) {
              await store.untagNote(note.id, tagsOp.remove, { skillAuthority: callerSkillAuthority, standing: writeStanding });
            }

            // --- Add links (deferred to the second pass — vault#555) ---
            const linksAdd = (item.links as any)?.add as { target: string; relationship: string; metadata?: Record<string, unknown> }[] | undefined;
            if (linksAdd) {
              pendingLinks.push({ sourceId: note.id, links: linksAdd });
            }

            // Echo links if this update mutated them (`links.add`/`links.remove`)
            // or the caller asked explicitly. vault feedback #8.
            const linkMutated = (item.links as any)?.add !== undefined || (item.links as any)?.remove !== undefined;
            if (linkMutated || item.include_links === true) {
              echoLinkIds.add(note.id);
            }

            // Re-read for final state
            const finalNote = noteOps.getNote(db, note.id) ?? result;
            if (contentChanged) {
              contentWikilinkNotes.push({ noteId: note.id, content: finalNote.content });
            }
            if (changedLines === undefined && (updates.append !== undefined || updates.prepend !== undefined)) {
              changedLines = addedBlocks(finalNote.content, updates.prepend as string | undefined, updates.append as string | undefined);
            }
            if (changedLines !== undefined) changedByNote.set(note.id, { changed: changedLines, total_lines: countLines(finalNote.content), body_rev: bodyRevision(finalNote.content), ...editCount });
            updated.push(finalNote);
          }

          // --- Resolve structured `links.add` (vault#555) ---
          // Deferred until every item in this batch has been created/
          // updated — same [[wikilink]] semantics (ID or path/title match),
          // now tried against the FULL post-batch note set so a forward-ref
          // to a sibling item resolves. A target that still doesn't resolve
          // is queued for lazy resolution (backfills when a matching note
          // is created later) and surfaces an `unresolved_link` warning —
          // never silently dropped.
          for (const { sourceId, links } of pendingLinks) {
            for (const link of links) {
              const outcome = await store.addLink(sourceId, link, { ...linkOpt, skillAuthority: callerSkillAuthority });
              if (outcome.status === "resolved" || outcome.status === "external") {
                // bound now, or a link out of the vault: nothing to warn about
              } else if (outcome.status === "ambiguous") {
                pushLinkWarning(sourceId, ambiguousLinkWarning(link.target!, link.relationship, outcome.candidates.length));
              } else {
                pushLinkWarning(sourceId, unresolvedLinkWarning(link.target!, link.relationship));
              }
            }
          }

          // --- Content-wikilink warnings (vault#570) ---
          // Same forward-ref-aware timing as the structured-links pass above.
          for (const { noteId, content } of contentWikilinkNotes) {
            for (const warning of getContentWikilinkWarnings(db, noteId, content, linkVisible)) {
              pushLinkWarning(noteId, warning);
            }
          }
        };
        // T-641 K2: a write that touches a skill (or carries if_skills_rev) runs in one serialized transaction that
        // checks the precondition and computes skills_rev_after before it commits. Decided before the write runs.
        const skillTypesBeforeUpdate = skillTypeNames(db);
        let touchedSkill = ifSkillsRev !== undefined;
        const heldIds: string[] = [];
        for (const item of items) {
          const ref = item?.id as string | undefined;
          if (typeof ref === "string") {
            try {
              const existing = resolveNote(db, ref, resolveVisibility);
              if (existing) heldIds.push(existing.id);
              if (existing && isSkillTags(existing.tags, skillTypesBeforeUpdate)) touchedSkill = true;
            } catch { /* runBatch reports an ambiguous or missing reference */ }
          }
          if (isSkillTags(item?.tags?.add, skillTypesBeforeUpdate) || isSkillTags(item?.tags?.remove, skillTypesBeforeUpdate) || isSkillTags(item?.tags, skillTypesBeforeUpdate)) {
            touchedSkill = true;
          }
        }
        let skillsRevAfter: string | null = null;
        const runUpdateAll = async () => {
          if (ifSkillsRev !== undefined) {
            const cur = computeSkillsRev(db);
            if (cur !== ifSkillsRev) throw new SkillsConflictError(ifSkillsRev, cur);
          }
          await runBatch();
          if (touchedSkill && !hideSkills) skillsRevAfter = computeSkillsRev(db);
        };
        // An item that changes tags/types or links is several store writes (update, then tag, untag, links): its
        // `updated` event waits for the last and fires once with the final note (R3-P1-01/02, store.holdUpdated).
        await holdUpdated(store, heldIds, () => (touchedSkill ? withSerializedAsyncTxn(db, runUpdateAll) : batched ? transactionAsync(db, runUpdateAll) : runUpdateAll()));

        // Response shape: full Note (back-compat default) or lean NoteIndex
        // (#285 friction point 2.response — opt-out for callers making
        // frequent small edits to large notes). `validation_status` from
        // `tags.fields` is preserved across either shape. `created: true|false`
        // (vault#309) is attached to every response so callers using
        // `if_missing: "create"` can tell which branch fired without a
        // separate query. `false` for the (overwhelmingly common) update
        // path; `true` only when this call took the create-on-missing
        // branch.
        const includeContent = params.include_content !== false;
        const links = linker();
        const final = updated.map((n) => {
          const validated = attachValidationStatus(store, db, n, expandVisibility);
          const created = createdIds.has(n.id);
          // Echo hydrated links when this note was flagged for it (mutated
          // its links or `include_links` was set). Additive key, present only
          // when triggered — mirrors the GET / query-notes shape exactly via
          // the shared `linkOps.getLinksHydrated` call. vault feedback #8.
          const echoLinks = echoLinkIds.has(n.id);
          // The lines this note's edit, append or prepend left (T-476, line-edit.ts).
          const edited = changedByNote.get(n.id);
          // `unresolved_link` warnings (vault#555) — additive, present only
          // when this note's `links.add` had a target that didn't resolve.
          // An applet record the app can't run says so here too (T-476, applet-record.ts).
          const applet = appletWarning(n);
          const warnings = applet ? [...(linkWarningsByNote.get(n.id) ?? []), applet] : linkWarningsByNote.get(n.id);
          if (includeContent) {
            const full: any = { ...validated, created };
            if (echoLinks) full.links = linkReads.groupedLinks(db, n.id, linkView);
            if (warnings && warnings.length > 0) full.warnings = warnings;
            if (edited) Object.assign(full, edited);
            Object.assign(full, links(n));
            return full as Note & { created: boolean };
          }
          const lean: any = noteOps.toNoteIndex(validated);
          const vs = (validated as any).validation_status;
          if (vs !== undefined) lean.validation_status = vs;
          lean.created = created;
          // Carry the link echo across the lean conversion — `toNoteIndex`
          // drops unknown fields.
          if (echoLinks) lean.links = linkReads.groupedLinks(db, n.id, linkView);
          if (warnings && warnings.length > 0) lean.warnings = warnings;
          if (edited) Object.assign(lean, edited);
          Object.assign(lean, links(n));
          return lean;
        });
        if (batch) return final;
        const single = final[0];
        return skillsRevAfter !== null && single ? { ...single, skills_rev_after: skillsRevAfter } : single;
      },
    },

    // =====================================================================
    // 4. delete-note
    // =====================================================================
    {
      name: "delete-note",
      execute: async (params) => {
        // T-412: `ids` deletes a list, `erase_history` also erases every version (no tombstone). Every reference is
        // resolved before anything is deleted, so a list naming a missing note deletes nothing.
        const erase = params.erase_history === true;
        if (params.erase_history !== undefined && params.erase_history !== null && typeof params.erase_history !== "boolean") {
          throw structuredError("`erase_history` must be a boolean", { error_type: "invalid_request", field: "erase_history" });
        }
        const hasList = params.ids !== undefined && params.ids !== null;
        const hasOne = params.id !== undefined && params.id !== null;
        if (hasList === hasOne) {
          throw structuredError(hasList ? "pass `id` or `ids`, not both" : "`id` is required", {
            error_type: hasList ? "invalid_request" : "missing_required_field",
            field: "id",
            hint: "pass the note's id or path (or its unique H1 title, or the unique last part of its path), or `ids` (a list) for several",
          });
        }
        if (erase && !opts?.eraseHistory) {
          throw structuredError("erase_history needs the vault's admin scope: erasing history is irreversible", {
            error_type: "insufficient_scope",
            field: "erase_history",
            required_scope: "vault:admin",
          });
        }
        let refs: string[];
        if (hasList) {
          if (!Array.isArray(params.ids) || params.ids.length === 0) {
            throw structuredError("`ids` must be a non-empty list of note ids or paths", { error_type: "invalid_request", field: "ids" });
          }
          if (params.ids.length > MAX_BATCH_SIZE) throw new BatchTooLargeError(params.ids.length);
          refs = params.ids.map((v: unknown, i: number) => {
            if (typeof v !== "string" || v.trim() === "") {
              throw structuredError(`\`ids[${i}]\` must be a note id or path`, { error_type: "invalid_request", field: "ids" });
            }
            return v;
          });
        } else {
          refs = [requireNoteReference(params.id)];
        }
        // An id whose note is gone but whose history is left: only an unscoped admin erasing history may name it.
        const leftover = (ref: string) =>
          erase && opts?.eraseHistory === "all" && isNoteIdShape(ref) && countNoteVersions(db, ref) > 0;
        const targets: string[] = [];
        const missing: string[] = [];
        for (const ref of refs) {
          // Erasing can't be undone, so it takes only an exact id or path (resolveNoteExact): never a case-folded
          // path or an H1 title that might name another note.
          let note: Note | null;
          try {
            note = erase ? resolveNoteExact(db, ref, resolveVisibility) : resolveNote(db, ref, resolveVisibility);
          } catch (err) {
            // delete-note has no `extension` parameter, so AmbiguousPathError's own hint would point nowhere.
            if (erase && err instanceof noteOps.AmbiguousPathError) {
              throw structuredError(`"${ref}" names more than one note; name the one to erase by its id`, {
                error_type: "ambiguous_path",
                field: hasList ? "ids" : "id",
                candidates: err.candidates,
              });
            }
            throw err;
          }
          const id = note ? note.id : leftover(ref) ? ref : null;
          if (id === null) missing.push(ref);
          else if (!targets.includes(id)) targets.push(id);
        }
        if (missing.length > 0) {
          throw structuredError(`Note not found: ${missing.map((m) => `"${m}"`).join(", ")}`, {
            error_type: "not_found",
            field: hasList ? "ids" : "id",
            missing,
          });
        }
        if (!allowsSkillWrite(callerSkillAuthority)) {
          const skillTypes = skillTypeNames(db);
          for (const id of targets) {
            const targetTags = noteOps.getNoteTags(db, id);
            if (isSkillTags(targetTags, skillTypes)) {
              throw new SkillWriteError("remove a skill");
            }
            if (hasAppletType(targetTags)) {
              if (writeStanding.scoped) {
                throw new BuiltinRecordError(
                  "A tag-scoped key cannot delete or untype this record: it is a Parachute app record, and those need an unscoped key.",
                  { error_type: "builtin_class_forbidden", status: 403 },
                );
              }
              throw new AppletWriteError("remove an applet");
            }
          }
        }
        const ifSkillsRev = params.if_skills_rev;
        if (ifSkillsRev !== undefined && !isValidIfSkillsRev(ifSkillsRev)) {
          throw new QueryError("if_skills_rev must be a non-empty string", "INVALID_REQUEST", {
            error_type: "invalid_request",
            field: "if_skills_rev",
            got: ifSkillsRev,
            hint: "pass the rev returned by GET /api/skills",
          });
        }
        const hideSkills = Boolean(opts?.skillsPin && skillsHiddenForPin(db, opts.skillsPin));
        if (ifSkillsRev !== undefined && hideSkills) {
          throw new SkillsConflictError(ifSkillsRev);
        }
        const skillTypesBeforeDel = skillTypeNames(db);
        const anyTargetIsSkill = targets.some((id) => isSkillTags(noteOps.getNoteTags(db, id), skillTypesBeforeDel));
        // One transaction when a skill is involved: then a failure part way undoes every delete, so it is reported as
        // the failure it is. Otherwise each note is its own transaction, and a failure says which were already done.
        const deleteInOneTxn = ifSkillsRev !== undefined || anyTargetIsSkill;
        const runDeleteAll = async () => {
          if (ifSkillsRev !== undefined) {
            const cur = computeSkillsRev(db);
            if (cur !== ifSkillsRev) throw new SkillsConflictError(ifSkillsRev, cur);
          }
          const results: Record<string, unknown>[] = [];
          for (const id of targets) {
            try {
              if (erase) {
                const r = await store.forgetNote(id, { actor: writeActor, via: writeVia, skillAuthority: callerSkillAuthority, standing: writeStanding });
                results.push({ deleted: r.deleted, id, history_erased: { versions_deleted: r.versionsDeleted, blobs_deleted: r.blobsDeleted } });
              } else {
                await store.deleteNote(id, { actor: writeActor, via: writeVia, skillAuthority: callerSkillAuthority, standing: writeStanding });
                results.push({ deleted: true, id });
              }
            } catch (err) {
              // Each note is its own transaction: say which were already done, so a retry can name the rest.
              // In one transaction (a skill among them) the failure undid them all, so it is reported as it came.
              if (results.length === 0 || deleteInOneTxn) throw err;
              throw structuredError(`delete-note stopped at "${id}": ${err instanceof Error ? err.message : String(err)}`, {
                error_type: "partial_failure",
                field: "ids",
                done: results.map((r) => r.id),
                failed: id,
              });
            }
          }
          const skillsRevAfter = !hideSkills && (ifSkillsRev !== undefined || anyTargetIsSkill) ? computeSkillsRev(db) : null;
          return { results, skillsRevAfter };
        };
        const { results, skillsRevAfter } = await (deleteInOneTxn ? withSerializedAsyncTxn(db, runDeleteAll) : runDeleteAll());
        const withRev = skillsRevAfter !== null ? { skills_rev_after: skillsRevAfter } : {};
        if (!hasList) return { ...results[0]!, ...withRev };
        return { deleted: results.filter((r) => r.deleted).length, results, ...withRev };
      },
    },

    // =====================================================================
    // 5. list-tags — with optional single-tag detail + schema
    // =====================================================================
    {
      name: "list-tags",
      execute: (params) => {
        const singleTag = params.tag as string | undefined;
        const asListTypes = params._list_types === true || params.builtin === true || params.hidden === true;

        if (singleTag) {
          const allTags = noteOps.listTags(db);
          const found = allTags.find((t) => t.name === singleTag);
          const record = tagSchemaOps.getTagRecord(db, singleTag);
          if (!found && !record) {
            const suggestion = suggestSimilarTag(allTags.map((t) => t.name), singleTag);
            return {
              error: "Tag not found",
              error_type: "tag_not_found",
              tag: singleTag,
              ...(suggestion ? { did_you_mean: suggestion } : {}),
            };
          }
          if (asListTypes) {
            return {
              name: singleTag,
              origin: record?.origin ?? (isBuiltinTypeName(singleTag) ? "builtin" : "user"),
              hidden: record?.hidden ?? isBuiltinTypeName(singleTag),
              count: found?.count ?? 0,
              expanded_count: found?.expanded_count ?? 0,
              description: record?.description ?? null,
              fields: record?.fields ?? null,
              relationships: record?.relationships ?? null,
              parent_names: record?.parent_names ?? null,
              ...(record?.max_versions !== undefined ? { max_versions: record.max_versions } : {}),
              created_at: record?.created_at ?? null,
              updated_at: record?.updated_at ?? null,
            };
          }
          return {
            name: singleTag,
            kind: record ? "type" : "tag",
            count: found?.count ?? 0,
            expanded_count: found?.expanded_count ?? 0,
            description: record?.description ?? null,
            fields: record?.fields ?? null,
            relationships: record?.relationships ?? null,
            parent_names: record?.parent_names ?? null,
            created_at: record?.created_at ?? null,
            updated_at: record?.updated_at ?? null,
          };
        }

        if (asListTypes) {
          const allTypes = noteOps.listTypes(db, { includeHidden: true });
          const plainTags = noteOps.listPlainTags(db);
          const records = params.include_schema
            ? new Map(tagSchemaOps.listTagRecords(db).map((r) => [r.tag, r] as const))
            : null;
          const hiddenCount = allTypes.filter((t) => t.hidden).length;
          let selected = allTypes;
          if (params.builtin === true) {
            selected = allTypes.filter((t) => {
              const def = BUILTIN_TYPES[t.name];
              return t.origin === "builtin" && def?.audience === "builder";
            });
          } else if (params.hidden === true) {
            selected = allTypes.filter((t) => t.origin === "user" && t.hidden);
          } else {
            selected = allTypes.filter((t) => !t.hidden);
          }
          const rows = selected.map((t) => {
            const r = records?.get(t.name);
            return {
              name: t.name,
              count: t.count,
              expanded_count: t.expanded_count,
              ...(t.origin === "builtin" ? { origin: "builtin" as const } : {}),
              ...(t.hidden ? { hidden: true } : {}),
              ...(r
                ? {
                    description: r.description ?? null,
                    fields: r.fields ?? null,
                    relationships: r.relationships ?? null,
                    parent_names: r.parent_names ?? null,
                    ...(r.max_versions !== undefined ? { max_versions: r.max_versions } : {}),
                    created_at: r.created_at ?? null,
                    updated_at: r.updated_at ?? null,
                  }
                : {}),
            };
          });
          return {
            types: rows,
            also: {
              tags: plainTags.length,
              hidden: hiddenCount,
            },
          };
        }

        const kinds = tagKinds(db);
        const tags = noteOps.listTags(db).map((t) => ({ ...t, kind: kinds.get(t.name) ?? "tag" }));
        if (params.include_schema) {
          const records = new Map(
            tagSchemaOps.listTagRecords(db).map((r) => [r.tag, r] as const),
          );
          const plains = new Map(
            tagSchemaOps.listPlainTags(db).map((p) => [p.name, p] as const),
          );
          return tags.map((t) => {
            const r = records.get(t.name);
            const p = plains.get(t.name);
            return {
              ...t,
              description: r?.description ?? p?.description ?? null,
              fields: r?.fields ?? null,
              relationships: r?.relationships ?? null,
              parent_names: r?.parent_names ?? null,
              created_at: r?.created_at ?? p?.created_at ?? null,
              updated_at: r?.updated_at ?? p?.updated_at ?? null,
            };
          });
        }
        return tags;
      },
    },

    // =====================================================================
    // 6. update-tag — create/update tag description + schema fields
    // =====================================================================
    {
      name: "update-tag",
      execute: async (params) => {
        // Canonical-bare-tag guard (PR #516): normalize the tag NAME up front
        // so the existing-record lookup (and the field/cross-tag merge that
        // depends on it) reads the bare `foo` row, not a phantom `#foo` miss.
        // store.upsertTagRecord normalizes again (idempotent) for non-MCP
        // callers; doing it here keeps the merge correct.
        const tag = stripTagHash(params.tag as string);
        const existing = tagSchemaOps.getTagRecord(db, tag);
        // R4-P2-05/06: `fields` is a map of field declarations or null; a string or list was spread in as
        // {"0":"n",...}. Same refusal as REST's PUT /api/types/:name. A map sent as JSON text (many MCP clients send
        // object arguments that way) is read as the map, as `metadata` is (readFieldsArg).
        if (typeof params.fields === "string") {
          try {
            const parsed: unknown = JSON.parse(params.fields);
            if (isPlainObject(parsed)) params.fields = parsed;
          } catch {
            // not JSON: refused below
          }
        }
        if (params.fields !== undefined && params.fields !== null) {
          const bad = isPlainObject(params.fields) ? Object.keys(params.fields).find((k) => !isPlainObject((params.fields as Record<string, unknown>)[k])) : undefined;
          if (!isPlainObject(params.fields) || bad !== undefined) {
            throw structuredError(
              bad !== undefined
                ? `fields.${bad} must be an object declaring the field (e.g. {"type": "string"})`
                : "fields must be an object mapping each field name to its declaration, or null to clear",
              { error_type: "invalid_request", field: "fields", hint: 'pass e.g. {"fields": {"status": {"type": "string"}}}' },
            );
          }
          // T-797 H1: the same refusal as REST's PUT /api/types/:name for a key no field takes.
          const unknownKey = tagSchemaOps.findUnknownFieldSpecKey(
            params.fields as Record<string, unknown>,
            (existing?.fields ?? null) as Record<string, unknown> | null,
          );
          if (unknownKey) {
            const words = tagSchemaOps.unknownFieldSpecKeyMessage(unknownKey);
            throw structuredError(words.message, {
              error_type: "unknown_parameter",
              field: `fields.${unknownKey.field}.${unknownKey.key}`,
              hint: words.hint,
              ...(unknownKey.did_you_mean ? { did_you_mean: unknownKey.did_you_mean } : {}),
            });
          }
        }

        // ---- fields: three-way semantics, distinguishing `null` from
        // `undefined` (do NOT collapse with `?? {}` — that silently turns an
        // explicit clear-all into a no-op, the gitcoin orphaned-fields bug).
        //   - undefined  → no change. Preserve every existing field; declare
        //                  nothing new. mergedFields === existing.fields.
        //   - null       → clear ALL of this tag's field schemas.
        //                  mergedFields = {} so the diff below releases every
        //                  indexed field this tag exclusively declares.
        //   - object     → shallow-merge into existing (preserves prior keys).
        const incomingFields =
          params.fields === null || params.fields === undefined
            ? {}
            : (params.fields as Record<string, TagFieldSchema>);
        const mergedFields: Record<string, TagFieldSchema> =
          params.fields === null
            ? {}
            : { ...(existing?.fields ?? {}), ...incomingFields };

        // Validate cross-tag consistency on fields being (re)declared in this
        // call. `type` and `indexed` are global — all declarers must agree.
        // vault#553/#554: collects EVERY violation instead of throwing on the
        // first — a caller declaring two bad fields sees both in one
        // response, and the thrown error states explicitly that no changes
        // were applied (nothing is persisted before this check runs).
        const fieldViolations = isBuiltinTypeName(tag)
          ? tagSchemaOps.collectOwnFieldDefaultAndTypeViolations(incomingFields)
          : tagSchemaOps.collectTagFieldViolations(db, tag, incomingFields);
        if (fieldViolations.length > 0) {
          throw new tagSchemaOps.TagFieldConflictError(tag, fieldViolations);
        }

        const badCap = tagSchemaOps.maxVersionsProblem(tag, params.max_versions);
        if (badCap) throw structuredError(badCap.message, badCap);

        // ---- relationships: replace wholesale when provided. `relationships`
        // is an opaque vocabulary map (relationship-name → arbitrary JSON the
        // app interprets). Validate only that it's a JSON object (a map), then
        // persist verbatim — no inner-shape enforcement.
        let relationshipsPatch: tagSchemaOps.TagRelationshipMap | null | undefined;
        if (params.relationships === null) {
          relationshipsPatch = null;
        } else if (params.relationships !== undefined) {
          relationshipsPatch = tagSchemaOps.validateRelationships(params.relationships);
        }

        // ---- parent_names: replace wholesale when provided. Empty array
        // collapses to null (clear) — a tag with `parent_names = []` and
        // a tag with `parent_names = null` are indistinguishable at the
        // hierarchy layer.
        let parentNamesPatch: string[] | null | undefined;
        if (params.parent_names === null) {
          parentNamesPatch = null;
        } else if (params.parent_names !== undefined) {
          if (!Array.isArray(params.parent_names)) {
            throw structuredError("parent_names must be an array of tag names", {
              error_type: "invalid_parent_names",
              field: "parent_names",
              hint: "pass an array of tag name strings, or null to clear",
            });
          }
          const cleaned = (params.parent_names as unknown[])
            .filter((p): p is string => typeof p === "string" && p.length > 0);
          parentNamesPatch = cleaned.length > 0 ? cleaned : null;
        }

        // ---- Persist via the store wrapper so the hierarchy cache is
        // invalidated when parent_names is touched.
        const fieldsPatch = Object.keys(mergedFields).length > 0
          ? mergedFields
          : (params.fields !== undefined ? null : undefined);
        const descriptionPatch =
          params.description === undefined ? undefined : (params.description as string);
        // The indexed-field lifecycle (declareField for added indexed fields,
        // releaseField for removed ones, with the co-declaration guard) is
        // reconciled inside store.upsertTagRecord — the single chokepoint all
        // callers (MCP, REST PUT /tags/:name, import) share — so it can't be
        // bypassed. The cross-tag validation above stays here to surface a
        // clean error before persisting. See the gitcoin orphaned-fields bug.
        // 0.9.2 safe schema change: refuse a retype that would strand records
        // (same check, words and shape as REST's 409; conformance.ts).
        if (fieldsPatch !== undefined) {
          const conflicts = findRetypeConflicts(db, tag, fieldsPatch);
          if (conflicts.length > 0) {
            const first = conflicts[0]!;
            throw structuredError(
              `Not changed: retyping "${first.field}" on "${tag}" from ${first.from} to ${first.to} would strand ${first.count} record${first.count === 1 ? "" : "s"}.`,
              {
                error_type: "retype_conflict",
                field: first.field,
                tag,
                count: first.count,
                conflicts: conflicts.map((c) => ({ field: c.field, from: c.from, to: c.to, count: c.count })),
                hint: retypeHint(tag, first),
              },
            );
          }
        }
        // 0.9.2: a new type or field one letter from an existing one is made as written, with a warning.
        // T-476: a parent that is a skill type would turn this type's records into skills (skills.ts).
        if (parentNamesPatch !== undefined) skillRelabel.parents(db, tag, parentNamesPatch);
        const near = nearSchemaWarnings(db, tag, incomingFields);
        const result = await store.upsertTagRecord(tag, {
          ...(descriptionPatch !== undefined ? { description: descriptionPatch } : {}),
          ...(fieldsPatch !== undefined ? { fields: fieldsPatch } : {}),
          ...(relationshipsPatch !== undefined ? { relationships: relationshipsPatch } : {}),
          ...(parentNamesPatch !== undefined ? { parent_names: parentNamesPatch } : {}),
          ...(params.kind !== undefined ? { kind: params.kind as "type" | "tag" } : {}),
          ...(typeof params.hidden === "boolean" ? { hidden: params.hidden } : {}),
          ...(params.max_versions !== undefined ? { max_versions: params.max_versions as number | null } : {}),
        });

        return near.length > 0 && result && typeof result === "object" ? { ...result, warnings: near } : result;
      },
    },

    // =====================================================================
    // 6b. promote-tag — manage-types {action: "promote", name} (Schema 34 §2.2)
    // =====================================================================
    {
      name: "promote-tag",
      execute: async (params) => {
        const tag = typeof params.tag === "string" ? stripTagHash(params.tag) : "";
        if (!tag) {
          throw structuredError("promote needs `name` (or `tag`): the plain tag to promote to a type.", {
            error_type: "invalid_query",
            field: "name",
          });
        }
        return await store.promoteTagToType(tag, { actor: writeActor, via: writeVia });
      },
    },

    // =====================================================================
    // 7. delete-tag — delete tag + schema from all notes
    // =====================================================================
    {
      name: "delete-tag",
      execute: async (params) => {
        const tag = params.tag as string;
        // Drop the row outright — description/fields/relationships/parents
        // travel with it. (No more sidecar table to clear separately.)
        // Indexed-field release is handled inside store.deleteTag →
        // noteOps.deleteTag so every entry point (MCP, REST, import sweep)
        // releases consistently with the co-declaration guard. See the
        // gitcoin orphaned-fields bug report. The referential-integrity
        // guard (vault#552) is ALSO inside store.deleteTag, so it returns
        // (not throws) `{error: "tag_referenced_as_parent", ...}` when
        // refused — same in-band shape delete-tag has always used for its
        // token-reference guard (applyTagDependencyGuards, src/mcp-tools.ts).
        const out = await store.deleteTag(tag, {
          cascade: params.cascade === true,
          detach: params.detach === true,
        });
        // The refusal in words (T-476: the door answers it as an isError refusal, whose `message` a person reads), as
        // REST's 409 says it.
        if (out && typeof out === "object" && (out as { error?: unknown }).error === "tag_referenced_as_parent") {
          // no count in the words: a tag-scoped caller's copy has the names it can't see taken out (mcp-tools.ts)
          return {
            ...out,
            error_type: "tag_referenced_as_parent",
            tag,
            message: `Tag "${tag}" is named in other tags' parent_names; pass cascade: true or detach: true to also remove the reference, or update the referencing tag(s) first.`,
          };
        }
        return out;
      },
    },

    // =====================================================================
    // 7a. rename-tag — atomic cascading rename (vault#552 MCP parity)
    // =====================================================================
    {
      name: "rename-tag",
      execute: async (params) => {
        const oldName = (params.old_name ?? params.from ?? params.tag) as string | undefined;
        const newName = (params.new_name ?? params.to) as string | undefined;
        if (typeof oldName !== "string" || oldName.length === 0) {
          throw structuredError("rename-tag: old_name (or from/tag) is required", {
            error_type: "invalid_request",
            field: "old_name",
          });
        }
        if (typeof newName !== "string" || newName.length === 0) {
          throw structuredError("rename-tag: new_name (or to) is required", {
            error_type: "invalid_request",
            field: "new_name",
          });
        }
        skillRelabel.rename(db, oldName, newName); // T-476: never a type's records into skills (skills.ts)
        const result = await store.renameTag(oldName, newName, { actor: writeActor ?? undefined, via: writeVia ?? undefined });
        if ("error" in result) {
          if (result.error === "not_found") {
            throw structuredError(`rename-tag: tag "${oldName}" not found`, {
              error_type: "tag_not_found",
              field: "old_name",
            });
          }
          throw Object.assign(
            new Error(
              `rename-tag: target "${newName}" (or one of its sub-tags) already exists — use merge-tags to combine them instead`,
            ),
            {
              error_type: "target_exists" as const,
              target: newName,
              conflicting: result.conflicting,
              hint: "use merge-tags to combine the tags instead",
            },
          );
        }
        return result;
      },
    },

    // =====================================================================
    // 7b. merge-tags — same machinery, N sources → one target
    // =====================================================================
    {
      name: "merge-tags",
      execute: async (params) => {
        const sources = params.sources;
        const target = params.target;
        if (!Array.isArray(sources) || sources.length === 0 || !sources.every((s) => typeof s === "string" && s.length > 0)) {
          throw structuredError("merge-tags: sources must be a non-empty array of strings", {
            error_type: "invalid_request",
            field: "sources",
          });
        }
        if (typeof target !== "string" || target.length === 0) {
          throw structuredError("merge-tags: target must be a non-empty string", {
            error_type: "invalid_request",
            field: "target",
          });
        }
        skillRelabel.merge(db, sources as string[], target); // T-476: never a type's records into skills (skills.ts)
        return await store.mergeTags(sources as string[], target);
      },
    },

    // =====================================================================
    // 8. find-path — BFS between two notes
    // =====================================================================
    {
      name: "find-path",
      execute: (params) => {
        const source = requireNote(db, params.source as string, resolveVisibility);
        const target = requireNote(db, params.target as string, resolveVisibility);
        // T-655 B9: the same wall as near[] (nearTraversable), inside the search, so a scoped session gets the
        // shortest path it may see rather than null when a hidden note offers a shorter one.
        return linkOps.findPath(db, source.id, target.id, {
          max_depth: Math.min((params.max_depth as number) ?? 5, 10),
          ...(nearTraversable ? { isTraversable: nearTraversable } : {}),
        });
      },
    },

    // =====================================================================
    // 8b. check-applet — an applet checked as the app would run it (T-721)
    // =====================================================================
    {
      name: "check-applet",
      execute: (params) => {
        let req;
        try {
          req = parseAppletCheckRequest(params);
        } catch (e) {
          if (e instanceof AppletCheckInputError) throw structuredError(e.message, { error_type: e.error_type, field: e.field, hint: e.hint });
          throw e;
        }
        if (req.kind === "body") return checkAppletBody(req);
        // A record the session can't see doesn't resolve (resolveVisibility), nor do its files.
        const note = resolveNote(db, req.ref, resolveVisibility);
        if (!note) throw structuredError(`Record not found: "${req.ref}"`, { error_type: "not_found", field: "id" });
        // The type is judged from the tags this session may see (tagSeen), so a check never tells one out of scope.
        return checkAppletNote(note, appletSiblingFiles(db, note, resolveVisibility), tagSeen);
      },
    },

    // =====================================================================
    // 9. vault-info — read-only vault projection + stats
    // =====================================================================
    {
      name: "vault-info",
      execute: () => {
        // This is a placeholder — vault-info needs access to vault config,
        // which is only available in the server layer (mcp-tools.ts).
        return { error: "vault-info must be configured by the server layer", error_type: "not_configured" };
      },
    },

    // =====================================================================
    // 9b. update-vault — set or clear vault description (admin-only, T-573)
    // =====================================================================
    {
      name: "update-vault",
      execute: () => {
        // This is a placeholder — update-vault needs access to vault config,
        // which is only available in the server layer (mcp-tools.ts).
        return { error: "update-vault must be configured by the server layer", error_type: "not_configured" };
      },
    },

    // =====================================================================
    // 10. prune-schema — drop orphaned indexed-field columns
    // =====================================================================
    {
      name: "prune-schema",
      execute: async (params) => {
        const apply = params.apply === true;
        const plan = await store.pruneIndexedFields({ dryRun: !apply });
        const dropped = plan.filter((p) => p.dropped);
        const trimmed = plan.filter((p) => !p.dropped);
        return {
          dry_run: !apply,
          fields_dropped: dropped.map((p) => ({ field: p.field, dead_declarers: p.deadDeclarers })),
          fields_trimmed: trimmed.map((p) => ({ field: p.field, dead_declarers: p.deadDeclarers })),
          summary: apply
            ? `pruned ${dropped.length} orphaned field(s); trimmed dead declarers on ${trimmed.length} co-declared field(s)`
            : `would prune ${dropped.length} orphaned field(s); would trim dead declarers on ${trimmed.length} co-declared field(s) — pass apply:true to execute`,
        };
      },
    },

    // =====================================================================
    // 10b. migrate-field — manage-types {action: "migrate"} (0.9.2): the
    // CLI's `schema migrate-field` engine, a dry run unless apply: true.
    // =====================================================================
    {
      name: "migrate-field",
      execute: async (params) => {
        const tag = params.tag;
        if (typeof tag !== "string" || tag.length === 0) {
          throw structuredError("migrate needs `tag`: the type whose records carry the field", { error_type: "invalid_request", field: "tag" });
        }
        try {
          return await runMigrateRequest(store, tag, params, {
            actor: writeActor,
            via: writeVia,
            ...(onStrictBypass ? { onStrictBypass } : {}),
          });
        } catch (e) {
          if (e instanceof MigrateRequestError) throw structuredError(e.message, { error_type: "invalid_request", field: e.field, ...(e.hint ? { hint: e.hint } : {}) });
          throw e;
        }
      },
    },

    // =====================================================================
    // 11. doctor — read-only taxonomy/metadata integrity scan (vault#552)
    // =====================================================================
    {
      name: "doctor",
      execute: async (params) => {
        if (params.deep !== undefined && typeof params.deep !== "boolean") throw new Error("deep must be boolean");
        if (params.history_after !== undefined && typeof params.history_after !== "string") throw new Error("history_after must be a string");
        if (params.history_max_blobs !== undefined && typeof params.history_max_blobs !== "number") throw new Error("history_max_blobs must be a number");
        if (params.history_budget_ms !== undefined && typeof params.history_budget_ms !== "number") throw new Error("history_budget_ms must be a number");
        // Orphaned asset names only for an unscoped admin (doctorAssets, T-685).
        return await store.doctor({ deep: params.deep, assets: opts?.doctorAssets === true, history_after: params.history_after, history_max_blobs: params.history_max_blobs, history_budget_ms: params.history_budget_ms });
      },
    },

  ];

  // =====================================================================
  // 12/13. request-attachment-upload / request-attachment-download —
  // runtime-lane attachment tickets (Wave 1). Present ONLY when the
  // server layer wires an AttachmentTicketProvider — see
  // `GenerateMcpToolsOpts.attachmentTickets`'s doc comment (D10, "tools
  // omitted when unwired"). Bytes never pass through either tool: the
  // model gets back a URL + a literal curl_example; a runtime with a
  // shell spends it directly, outside this MCP session entirely.
  // =====================================================================
  const ticketSeam = opts?.attachmentTickets;
  if (ticketSeam) {
    executorDefs.push(
      {
        name: "request-attachment-upload",
        execute: async (params) => {
          const noteRef = params.note;
          if (typeof noteRef !== "string" || noteRef.trim() === "") {
            throw structuredError("`note` is required", {
              error_type: "missing_required_field",
              field: "note",
              how_to: "pass the target note's id or path",
            });
          }
          const filename = params.filename;
          if (typeof filename !== "string" || filename.trim() === "") {
            throw structuredError("`filename` is required", {
              error_type: "missing_required_field",
              field: "filename",
              how_to: "pass the original filename you're about to upload",
            });
          }
          // T-684 0.4: `size_bytes` is optional. Declared, it is the upload's cap; left out, the REST ceiling is.
          const sizeBytes = params.size_bytes === undefined || params.size_bytes === null ? undefined : params.size_bytes;
          if (sizeBytes !== undefined && (typeof sizeBytes !== "number" || !Number.isFinite(sizeBytes) || sizeBytes <= 0)) {
            throw structuredError("`size_bytes` must be a positive number", {
              error_type: "invalid_query",
              field: "size_bytes",
              how_to: "pass the byte length of the file you're about to upload, or leave size_bytes out",
            });
          }
          if (sizeBytes !== undefined && sizeBytes > MAX_TICKET_UPLOAD_BYTES) {
            throw structuredError(
              `size_bytes (${sizeBytes}) exceeds the ${MAX_TICKET_UPLOAD_BYTES} byte (100 MiB) upload cap`,
              {
                error_type: "file_too_large",
                field: "size_bytes",
                limit: MAX_TICKET_UPLOAD_BYTES,
                got: sizeBytes,
                how_to: "REST /storage/upload shares this same 100 MiB ceiling — split the file or upload it out-of-band",
              },
            );
          }

          const note = requireNote(db, noteRef, resolveVisibility);
          if (ticketSeam.noteVisible && !(await ticketSeam.noteVisible(note))) {
            // Uniform not_found — a tag-scoped caller learns nothing about
            // an out-of-scope note's existence (same posture as every other
            // scope-gated tool in this file).
            throw structuredError(`Note not found: "${noteRef}"`, { error_type: "not_found", field: "note" });
          }
          if (!allowsSkillWrite(callerSkillAuthority)) {
            if (isSkillTags(note.tags, skillTypeNames(db))) {
              throw new SkillWriteError("add an attachment to a skill");
            }
            if (hasAppletType(note.tags)) {
              if (writeStanding.scoped) {
                throw new BuiltinRecordError(
                  "A tag-scoped key cannot write this record: it is a Parachute app record, and those need an unscoped key.",
                  { error_type: "builtin_class_forbidden", status: 403 },
                );
              }
              throw new AppletWriteError("add an attachment to an applet");
            }
          }

          const ext = sanitizeAttachmentExtension(filename);
          if (BLOCKED_ATTACHMENT_EXTENSIONS.has(ext)) {
            throw structuredError(`File type ${ext} not allowed (active/executable content)`, {
              error_type: "blocked_upload_extension",
              field: "filename",
              extension: ext,
              how_to: "rename with a non-executable extension, or store the content as note text instead",
            });
          }

          const mimeType =
            typeof params.mime_type === "string" && params.mime_type.trim() !== ""
              ? params.mime_type
              : mimeForAttachmentExtension(ext);

          // Per-segment slots (voice W2), ticket-mint parity with the REST
          // path's own validation (`src/routes.ts` POST /notes/:id/attachments):
          // an integer >= 0, else silently dropped — a malformed value falls
          // back to the un-segmented bare markers rather than erroring the mint.
          const segIdx = params.segment_index;
          const validSegment = typeof segIdx === "number" && Number.isInteger(segIdx) && segIdx >= 0;
          const parsedTxOpts = parseTranscriptionAttachOptions(params.transcription);
          if (!parsedTxOpts.ok) {
            throw structuredError(parsedTxOpts.message, {
              error_type: "invalid_query",
              field: parsedTxOpts.field,
            });
          }

          const now = Date.now();
          const expiresAt = now + computeTicketTtlMs(sizeBytes ?? MAX_TICKET_UPLOAD_BYTES);
          const id = generateTicketId();
          const ticket: AttachmentTicket = {
            id,
            kind: "upload",
            vaultName: ticketSeam.vaultName,
            createdAt: now,
            expiresAt,
            noteId: note.id,
            filename,
            mimeType,
            sizeBytes: sizeBytes ?? MAX_TICKET_UPLOAD_BYTES,
            ...(sizeBytes === undefined ? { sizeUndeclared: true } : {}),
            transcribe: params.transcribe === true,
            ...(parsedTxOpts.diarize !== undefined ? { diarize: parsedTxOpts.diarize } : {}),
            ...(validSegment ? { segmentIndex: segIdx } : {}),
            ...(ticketSeam.scopedTags ? { scopedTags: [...ticketSeam.scopedTags] } : {}),
            ...(ticketSeam.grant ? { grant: ticketSeam.grant } : {}),
            ...(ticketSeam.skillsPin ? { skillsPin: ticketSeam.skillsPin } : {}),
            skillAuthority: callerSkillAuthority,
          };
          await ticketSeam.provider.put(ticket);

          const url = `${ticketSeam.urlBase}/tickets/${id}`;
          return {
            method: "PUT",
            url,
            headers: { "content-type": mimeType },
            expires_at: new Date(expiresAt).toISOString(),
            max_bytes: sizeBytes ?? MAX_TICKET_UPLOAD_BYTES,
            curl_example: `curl -X PUT -H 'content-type: ${mimeType}' --data-binary @${filename} '${url}'`,
          };
        },
      },
      {
        name: "request-attachment-download",
        execute: async (params) => {
          const attachmentId = params.attachment_id;
          if (typeof attachmentId !== "string" || attachmentId.trim() === "") {
            throw structuredError("`attachment_id` is required", {
              error_type: "missing_required_field",
              field: "attachment_id",
              how_to: "pass the attachment id from a note's attachment rows",
            });
          }

          const attachment = await store.getAttachment(attachmentId);
          if (!attachment) {
            throw structuredError(`Attachment not found: "${attachmentId}"`, {
              error_type: "not_found",
              field: "attachment_id",
            });
          }

          if (ticketSeam.noteVisible) {
            const owningNote = await store.getNote(attachment.noteId);
            // A missing owning note (shouldn't happen — ON DELETE CASCADE —
            // but never trust it) collapses to the same not_found as an
            // out-of-scope note: no oracle either way.
            if (!owningNote || !(await ticketSeam.noteVisible(owningNote))) {
              throw structuredError(`Attachment not found: "${attachmentId}"`, {
                error_type: "not_found",
                field: "attachment_id",
              });
            }
          }

          const metaSize = attachment.metadata?.size;
          const declaredSize = typeof metaSize === "number" ? metaSize : undefined;
          const now = Date.now();
          const expiresAt = now + computeTicketTtlMs(declaredSize);
          const id = generateTicketId();
          const downloadMime = contentTypeForAttachmentPath(attachment.path);
          const ticket: AttachmentTicket = {
            id,
            kind: "download",
            vaultName: ticketSeam.vaultName,
            createdAt: now,
            expiresAt,
            attachmentId: attachment.id,
            mimeType: downloadMime,
            sizeBytes: declaredSize,
            ...(ticketSeam.scopedTags ? { scopedTags: [...ticketSeam.scopedTags] } : {}),
            ...(ticketSeam.grant ? { grant: ticketSeam.grant } : {}),
            ...(ticketSeam.skillsPin ? { skillsPin: ticketSeam.skillsPin } : {}),
          };
          await ticketSeam.provider.put(ticket);

          const url = `${ticketSeam.urlBase}/tickets/${id}`;
          return {
            method: "GET",
            url,
            mime_type: downloadMime,
            ...(declaredSize !== undefined ? { size_bytes: declaredSize } : {}),
            expires_at: new Date(expiresAt).toISOString(),
            curl_example: `curl -o downloaded${sanitizeAttachmentExtension(attachment.path) || ""} '${url}'`,
          };
        },
      },
    );
  }

  // add-attachment (T-476): the bytes ride in the call as an MCP file-transfer FileInput, for an agent whose runtime
  // can't reach the ticket URL. Checked (size, SHA-256, the cap) before anything is stored; then the same policy as
  // an upload ticket's mint (write verb, the note in scope, the extension blocklist) and the same writer as its spend.
  const storeUpload = ticketSeam?.storeUpload;
  if (ticketSeam && storeUpload) {
    executorDefs.push({
      name: "add-attachment",
      execute: async (params) => {
        const noteRef = params.record;
        if (typeof noteRef !== "string" || noteRef.trim() === "") {
          throw structuredError("`record` is required", {
            error_type: "missing_required_field",
            field: "record",
            how_to: "pass the record's id or path",
          });
        }
        const file = await readInlineFile(params.file, MAX_INLINE_ATTACHMENT_BYTES);
        const note = resolveNote(db, noteRef, resolveVisibility);
        if (!note) throw structuredError(`Note not found: "${noteRef}"`, { error_type: "not_found", field: "record" });
        if (ticketSeam.noteVisible && !(await ticketSeam.noteVisible(note))) {
          throw structuredError(`Note not found: "${noteRef}"`, { error_type: "not_found", field: "record" });
        }
        if (!allowsSkillWrite(callerSkillAuthority)) {
          if (isSkillTags(note.tags, skillTypeNames(db))) {
            throw new SkillWriteError("add an attachment to a skill");
          }
          if (hasAppletType(note.tags)) {
            if (writeStanding.scoped) {
              throw new BuiltinRecordError(
                "A tag-scoped key cannot write this record: it is a Parachute app record, and those need an unscoped key.",
                { error_type: "builtin_class_forbidden", status: 403 },
              );
            }
            throw new AppletWriteError("add an attachment to an applet");
          }
        }
        const typed = file.mimeType.split(";")[0]!.trim().toLowerCase();
        // Active content is refused by its type as well as by its name: `text/html` named `a.txt` too.
        const blockedType = BLOCKED_ATTACHMENT_MIME_EXTENSIONS[typed];
        if (blockedType) {
          throw structuredError(`File type ${typed} not allowed (active/executable content)`, {
            error_type: "blocked_upload_extension",
            field: "file.mimeType",
            extension: blockedType,
            how_to: "send it as text/plain or another passive type, or store the content as record text instead",
          });
        }
        // The stored name is the file's own, or with none a fixed stem and the extension of its media type, so the
        // stored file is served as what it is. Never `file.id`: a label like "x.html" would put a blocked extension on
        // disk. The blocklist runs on the name that is actually stored.
        const typeExt = Object.entries(ATTACHMENT_MIME_TYPES).find(([, m]) => m.split(";")[0]!.trim() === typed)?.[0] ?? "";
        const filename = file.name ?? `file${typeExt}`;
        const ext = sanitizeAttachmentExtension(filename);
        if (BLOCKED_ATTACHMENT_EXTENSIONS.has(ext)) {
          throw structuredError(`File type ${ext} not allowed (active/executable content)`, {
            error_type: "blocked_upload_extension",
            field: "file.name",
            extension: ext,
            how_to: "rename with a non-executable extension, or store the content as record text instead",
          });
        }
        const parsedTxOpts = parseTranscriptionAttachOptions(params.transcription);
        if (!parsedTxOpts.ok) {
          throw structuredError(parsedTxOpts.message, {
            error_type: "invalid_query",
            field: parsedTxOpts.field,
          });
        }
        // A curated extension's own type wins (as at the REST upload); otherwise the type the caller gave.
        const mimeType = ATTACHMENT_MIME_TYPES[ext] ?? (typed === "" ? mimeForAttachmentExtension(ext) : file.mimeType);
        const now = Date.now();
        const ticket: AttachmentTicket = {
          id: generateTicketId(),
          kind: "upload",
          vaultName: ticketSeam.vaultName,
          createdAt: now,
          expiresAt: now + computeTicketTtlMs(file.bytes.length),
          noteId: note.id,
          filename,
          mimeType,
          sizeBytes: file.bytes.length,
          transcribe: params.transcribe === true,
          ...(parsedTxOpts.diarize !== undefined ? { diarize: parsedTxOpts.diarize } : {}),
          ...(ticketSeam.scopedTags ? { scopedTags: [...ticketSeam.scopedTags] } : {}),
          ...(ticketSeam.grant ? { grant: ticketSeam.grant } : {}),
          skillAuthority: callerSkillAuthority,
        };
        const attachment = await storeUpload(ticket, file.bytes);
        return {
          attachment: { id: attachment.id, path: attachment.path, mime_type: attachment.mimeType, size: file.bytes.length },
          record: note.id,
        };
      },
    });
  }

  // =====================================================================
  // 14. read-attachment — model-lane byte reads (Wave 2). Present ONLY
  // when the server layer wires an AttachmentBytesProvider — see
  // `GenerateMcpToolsOpts.attachmentBytes`'s doc comment (D10). Dispatches
  // by mime family: text ranges come back as `content`/`content_offset`/
  // `content_total_length`/`content_next_offset` (the exact query-notes
  // pagination contract); images come back as a real MCP image block (see
  // this tool's `resultContent`); audio/video never send bytes — a
  // transcript as windowed text instead (T-684); PDF/other binary refuse with a
  // download-ticket pointer. Unlike the ticket tools, bytes (or a base64
  // encoding of them) DO pass through this tool — that's the whole point
  // of the model lane.
  // =====================================================================
  const bytesSeam = opts?.attachmentBytes;
  if (bytesSeam) {
    executorDefs.push({
      name: "read-attachment",
      execute: async (params) => {
        const attachmentId = params.attachment_id;
        if (typeof attachmentId !== "string" || attachmentId.trim() === "") {
          throw structuredError("`attachment_id` is required", {
            error_type: "missing_required_field",
            field: "attachment_id",
            how_to: "pass the attachment id from a note's attachment rows",
          });
        }

        const attachment = await store.getAttachment(attachmentId);
        if (!attachment) {
          throw structuredError(`Attachment not found: "${attachmentId}"`, {
            error_type: "not_found",
            field: "attachment_id",
          });
        }

        if (bytesSeam.noteVisible) {
          const owningNote = await store.getNote(attachment.noteId);
          // Same uniform not_found posture as the ticket tools — a
          // tag-scoped caller learns nothing about an out-of-scope note's
          // existence via a differential error.
          if (!owningNote || !(await bytesSeam.noteVisible(owningNote))) {
            throw structuredError(`Attachment not found: "${attachmentId}"`, {
              error_type: "not_found",
              field: "attachment_id",
            });
          }
        }

        const mimeType = effectiveAttachmentMime(attachment);

        const verifyAfterRead = async () => {
          if (!bytesSeam.noteVisible) return;
          const afterNote = await store.getNote(attachment.noteId);
          if (!afterNote || !(await bytesSeam.noteVisible(afterNote))) {
            throw structuredError(`Attachment not found: "${attachmentId}"`, {
              error_type: "not_found",
              field: "attachment_id",
            });
          }
        };

        if (isImageMime(mimeType)) {
          if (params.content_offset !== undefined || params.content_length !== undefined) {
            throw structuredError("content_offset/content_length don't apply to image attachments", {
              error_type: "invalid_query",
              field: "content_offset",
              hint: "omit content_offset/content_length for an image read — the whole image (up to the 4 MiB cap) comes back in one call",
            });
          }
          const out = await readImageAttachment(attachment, mimeType, bytesSeam.provider);
          await verifyAfterRead();
          return out;
        }
        if (isTextMime(mimeType)) {
          const out = await readTextAttachment(attachment, mimeType, params, bytesSeam.provider);
          await verifyAfterRead();
          return out;
        }
        if (isAudioOrVideoMime(mimeType)) {
          const out = await readAudioTranscript(attachment, params, bytesSeam.provider);
          await verifyAfterRead();
          return out;
        }

        // Other binary (PDF, zip, docx, ...) — refuse honestly rather than
        // returning garbage or truncated bytes; extraction is a v2 concern
        // (D5). Still stats first so a row whose bytes are ALSO gone gets
        // the more accurate attachment_binary_missing instead.
        const stat = await statAttachmentOrMissing(attachment, bytesSeam.provider);
        throw structuredError(`Attachment type "${mimeType}" isn't directly readable by this tool`, {
          error_type: "unsupported_attachment_type",
          mime_type: mimeType,
          size: stat.size,
          how_to: "mint a download ticket with request-attachment-download and process the file locally",
        });
      },
      resultContent: (result) => {
        const r = result as ({ _mcpImage?: { data: string; mimeType: string } } & Record<string, unknown>) | null;
        if (r && r._mcpImage) {
          const { _mcpImage, ...rest } = r;
          return [
            { type: "text", text: JSON.stringify(rest, null, 2) },
            { type: "image", data: _mcpImage.data, mimeType: _mcpImage.mimeType },
          ];
        }
        return [{ type: "text", text: JSON.stringify(result, null, 2) }];
      },
    });
  }

  // Zip each manifest entry (the single source of name/description/
  // inputSchema/requiredVerb + inclusion condition) with its store-bound
  // executor, in manifest order. A conditional tool whose seam wasn't wired is
  // skipped BEFORE its executor is looked up — matching the pre-manifest
  // "omitted when unwired" posture exactly. The emitted set is byte-identical
  // to the pre-refactor tool literals (pinned by mcp-manifest.test.ts).
  const executorsByName = new Map(executorDefs.map((e) => [e.name, e]));
  const tools: McpToolDef[] = [];
  for (const entry of MCP_TOOL_MANIFEST) {
    if (entry.condition === "attachment-tickets" && !ticketSeam) continue;
    if (entry.condition === "attachment-bytes" && !bytesSeam) continue;
    if (entry.condition === "attachment-store" && !storeUpload) continue;
    const impl = executorsByName.get(entry.name);
    if (!impl) {
      // A core (or wired-seam) tool with no executor is a manifest/impl drift
      // bug — fail loudly rather than silently drop a tool.
      throw new Error(`generateMcpTools: no executor registered for MCP tool "${entry.name}"`);
    }
    tools.push({
      name: entry.name,
      description: entry.description,
      inputSchema: entry.inputSchema,
      requiredVerb: entry.requiredVerb,
      execute: impl.execute,
      ...(impl.resultContent ? { resultContent: impl.resultContent } : {}),
    });
  }
  // T-318 §8a: `types` on create-note / update-note. Validated and merged into the tags before the write; made
  // types as their first record is stored (`newTypes`, tag-kind.ts becomesType), so a refused create or batch leaves
  // no type record.
  for (const [name, mode] of [["create-note", "create"], ["update-note", "update"]] as const) {
    const tool = tools.find((t) => t.name === name);
    if (!tool) continue;
    const execute = tool.execute;
    tool.execute = async (params) => {
      const batchTypes = Array.isArray(params.notes) && (params.notes as Record<string, unknown>[]).some((n) => n?.types !== undefined);
      // T-476 structsims: a record made without a path is told so, with the call that names it (shape-hints.ts).
      const hint = <T,>(out: T): T => (mode === "create" ? attachShapeHints(out) : out);
      // Schema 34 (§5.1): old `parachute-…` names in tags are translated, other reserved and absent old plain names refused.
      const nameWarnings: LegacyNameWarning[] = [];
      params = translateTagNames(db, params, mode, nameWarnings);
      if (params.types === undefined && !batchTypes) return attachNameWarnings(hint(await execute(params)), nameWarnings);
      const prepared = prepareCallTypes(db, params, mode, { member: opts?.member === true, warnings: nameWarnings });
      // 0.9.2: a new type one letter from an existing one is kept, with a warning naming it.
      const near = nearTypeWarnings(db, prepared.types);
      newTypesOf.set(prepared.params, prepared.types);
      const out = await execute(prepared.params);
      if (!prepared.types.length) return attachNameWarnings(hint(out), nameWarnings);
      const declared = opts?.declareTypeFields === true && opts?.member !== true ? await store.declareFieldsOfNewTypes(prepared.types, { by: opts?.writeContext?.actor ?? null, via: opts?.writeContext?.via ?? null }) : [];
      return attachNameWarnings(hint(attachDeclaredFields(attachNearTypeWarnings(refreshTypes(db, out), near), declared)), nameWarnings);
    };
  }
  // T-318 §4: `query-notes {path_between}` is find-path under its 0.9 name. Dispatched here so every runtime that
  // advertises it (core's manifest) answers it; the bun server wraps it again around its tag-scoped find-path.
  const query = tools.find((t) => t.name === "query-notes");
  const findPath = tools.find((t) => t.name === "find-path");
  if (query && findPath) {
    const execute = query.execute;
    query.execute = (params) => {
      if (params.path_between === undefined) return execute(params);
      const pb = params.path_between;
      if (!pb || typeof pb !== "object" || Array.isArray(pb)) {
        throw Object.assign(new Error("path_between takes {source, target, max_depth?}."), { error_type: "invalid_query", field: "path_between" });
      }
      return findPath.execute(pb as Record<string, unknown>);
    };
  }
  return tools;
}

// ---------------------------------------------------------------------------
// Tag schema effects — auto-populate defaults when tags are applied
// ---------------------------------------------------------------------------

/**
 * Fill schema-declared default values into the metadata of the given notes
 * for any field they omitted. Returns the IDs of the notes whose metadata was
 * actually written — callers use this to re-read ONLY the mutated notes (and
 * to skip the re-read entirely when nothing changed). The common no-schema /
 * no-declared-defaults path returns an empty array.
 *
 * vault#553 Decision B: backfill is EXPLICIT-`default`-only. A field with no
 * declared `default` is skipped entirely here — it stays genuinely absent on
 * the note, not silently filled with the first enum value or a type
 * zero-value (the pre-0.7.0 behavior, which made "never set" and
 * "explicitly set to the default" indistinguishable and broke `exists:false`).
 * Exported so `src/routes.ts` (REST create/PATCH) shares this ONE
 * implementation instead of carrying its own copy — the two had drifted into
 * a byte-identical duplicate pre-#553; centralizing here means the cloud
 * runtime (which imports core directly, not `src/routes.ts`) automatically
 * inherits this behavior with zero handler-side work.
 *
 * vault#299: this runs AFTER the create write (so AFTER the strict gate) and
 * intentionally does NOT re-run `enforceStrict`. Defaults are always
 * conforming by construction — `store.upsertTagRecord` validates a field's
 * `default` against its own `type`/`enum` BEFORE the schema can be persisted
 * (`InvalidFieldDefaultError` / `TagFieldConflictError` reason
 * `invalid_default`), so a default can never violate type/enum at read time
 * here. And a `required` strict field is already caught at the pre-write
 * gate, so a note that would need a default to satisfy `required` never
 * reaches this filler (the create was rejected first) — declaring a
 * `default` does NOT satisfy `required`; the caller must still set the field
 * explicitly. Don't add a defaults path that could inject a violating value
 * without re-gating.
 */
/** The defaults `applySchemaDefaults` would offer for these tags (first tag declaring a field wins). */
export function schemaDefaultsFor(db: Database, tags: string[]): Record<string, unknown> {
  const schemas = tagSchemaOps.getTagSchemaMap(db);
  const defaults: Record<string, unknown> = {};
  for (const tag of tags) {
    const fields = schemas[tag]?.fields;
    if (!fields) continue;
    for (const [field, fieldSchema] of Object.entries(fields)) {
      if (field in defaults) continue;
      const value = defaultForField(fieldSchema);
      if (value !== undefined) defaults[field] = value;
    }
  }
  return defaults;
}

export async function applySchemaDefaults(
  store: Store,
  db: Database,
  noteIds: string[],
  tags: string[],
  skillAuthority: SkillAuthority,
): Promise<string[]> {
  const schemas = tagSchemaOps.getTagSchemaMap(db);
  if (Object.keys(schemas).length === 0) return [];

  const defaults: Record<string, unknown> = {};
  for (const tag of tags) {
    const schema = schemas[tag];
    if (!schema?.fields) continue;
    for (const [field, fieldSchema] of Object.entries(schema.fields)) {
      if (field in defaults) continue; // first tag that declares a REAL default wins
      const value = defaultForField(fieldSchema);
      if (value === undefined) continue; // no `default` declared — leave the slot open for a later tag
      defaults[field] = value;
    }
  }
  if (Object.keys(defaults).length === 0) return [];

  const mutated: string[] = [];
  for (const noteId of noteIds) {
    const note = noteOps.getNote(db, noteId);
    if (!note) continue;
    const existing = (note.metadata as Record<string, unknown>) ?? {};
    const missing: Record<string, unknown> = {};
    for (const [field, value] of Object.entries(defaults)) {
      if (!(field in existing)) {
        missing[field] = value;
      }
    }
    if (Object.keys(missing).length === 0) continue;
    await store.updateNote(noteId, {
      metadata: { ...existing, ...missing },
      skipUpdatedAt: true,
      skillAuthority,
    });
    mutated.push(noteId);
  }
  return mutated;
}

/**
 * Resolve a field's backfill value — its declared `default` (vault#553
 * Decision B), or `undefined` when none was declared (the field stays
 * absent). Exported alongside `applySchemaDefaults` for `src/routes.ts`.
 */
export function defaultForField(field: { default?: unknown }): unknown {
  return field.default;
}

// ---------------------------------------------------------------------------
// `tags.fields` validation — surface validation_status on create/update
// ---------------------------------------------------------------------------

/**
 * Attach a `validation_status` field to the response when at least one tag
 * on the note declares `fields` on its `tags` row. Validation is advisory
 * only — writes are never blocked. The agent receives warnings (type
 * mismatch, enum mismatch) so it can self-correct on the next turn.
 *
 * Returns the note unchanged when no tag declares fields, so callers
 * without any tag schemas see no behavior change.
 *
 * Exported so both transports (MCP `update-note` here, HTTP `PATCH
 * /api/notes/:id` in `src/routes.ts`) attach the same status field by
 * the same recipe — see vault#287 for the asymmetry that motivated
 * exposing it.
 */
/**
 * Pre-write strict-schema gate (vault#299 Part A). Shared by both write
 * transports (MCP tools here, REST PATCH/POST in `src/routes.ts`) so the
 * enforcement contract can't drift between them — the same recipe the
 * `validation_status` attachment shares via `attachValidationStatus`.
 *
 * Validates the PROSPECTIVE note shape (final tags + merged metadata) against
 * the resolved schemas and:
 *   - no strict violations → no-op, the write proceeds.
 *   - violations + `bypass:false` → throw `SchemaValidationError` (one error,
 *     all per-field violations — settled lead #1). Caller writes nothing.
 *   - violations + `bypass:true` → invoke `onBypass(violations)` (migration
 *     scope) and return; the caller proceeds with the non-conforming write.
 *
 * Returns the would-be violations (empty when none) so a caller can inspect
 * them; the throw / bypass decision is already made internally.
 */
/**
 * A tag-scoped write tried to change whether a note is published through
 * `metadata.published` (which `/view` honours like the published tag) without
 * the published tag in its scope (G2: a scoped writer can't make a note public,
 * or take it down, without authority over publishing).
 */
export class PublishScopeError extends Error {
  code = "PUBLISH_OUT_OF_SCOPE" as const;
  error_type = "tag_scope_violation" as const;
  constructor() {
    super("tag_scope_violation: this token can't change metadata.published (whether the note is public) without the published tag in its scope");
    this.name = "PublishScopeError";
  }
}

export function enforceStrictWrite(
  store: Store,
  shape: {
    path?: string | null;
    tags?: string[];
    metadata?: Record<string, unknown>;
    /** Whether the note was published (metadata.published) before this write. */
    wasPublished?: boolean;
    /** The note's tags before this write: was it a skill (skills.ts)? */
    wasTags?: string[];
    /** The tags whose schema defaults the write applies afterwards (all on a create, the added ones on an update). */
    defaultTags?: string[];
  },
  opts?: {
    bypass?: boolean;
    onBypass?: (violations: ValidationWarning[]) => void;
    isVisible?: (note: Note) => boolean;
    /** false: the write may not change `metadata.published` (a scoped pass without the published tag). */
    mayChangePublished?: boolean;
    /** true: the caller may add, change or unmake a skill or applet (an admin key, a pack install). Anything else refuses. */
    maySkills?: boolean;
    /** true: the caller is tag-scoped; applet refusals stay generic `builtin_class_forbidden` so hidden types are never disclosed. */
    scoped?: boolean;
  },
): ValidationWarning[] {
  // T-476 / T-685: before any other check, so a refused skill/applet write says why in its own words.
  if (opts?.maySkills !== true) {
    refuseSkillWrite(shape, opts?.maySkills, skillTypeNames(store.db));
    if (opts?.scoped) {
      if (hasAppletType(shape.tags ?? []) || hasAppletType(shape.wasTags)) {
        throw new BuiltinRecordError(
          "A tag-scoped key cannot write this record: it is a Parachute app record, and those need an unscoped key.",
          { error_type: "builtin_class_forbidden", status: 403 },
        );
      }
    } else {
      refuseAppletWrite(shape, opts?.maySkills);
    }
  }
  if (opts?.mayChangePublished === false) {
    // As it will be after the write: schema defaults fill fields the note
    // lacks (applySchemaDefaults, for `defaultTags`), so a default
    // `published: true` publishes too.
    const meta = shape.metadata ?? {};
    let published = meta.published;
    if (!("published" in meta) && shape.defaultTags?.length) {
      const defaults = schemaDefaultsFor(store.db, shape.defaultTags.map(stripTagHash));
      if ("published" in defaults) published = defaults.published;
    }
    if ((published === true) !== (shape.wasPublished === true)) throw new PublishScopeError();
  }
  const status = store.validateNoteAgainstSchemas(shape, opts?.isVisible ? { isVisible: opts.isVisible } : undefined);
  // Schema 34 (T-643 §2.5, §4.3): built-in `parachute/*` types are always strict — validate declared fields,
  // nested objects, `since`/`gate` needs floor, and trust closed-fields rule via `validateBuiltinRecord`.
  // `loadSchemaConfig` also merges built-in registry fields into `types` (for defaults, reference sync, and
  // read-time `validation_status`), so omit registry-field violations from `status` for built-in types we are
  // about to validate below (preserving user-added fields on built-ins and reference `target_tag_mismatch`).
  const builtinNames = [...new Set((shape.tags ?? []).map(stripTagHash).filter((t) => isBuiltinTypeName(t)))];
  const builtinSet = new Set<string>(builtinNames);
  const violations = strictViolations(status).filter((v) => {
    if (!builtinSet.has(v.schema)) return true;
    const def = BUILTIN_TYPES[v.schema];
    if (!def) return true;
    if (v.reason === "target_tag_mismatch") return true;
    return !Object.hasOwn(def.fields, v.field);
  });
  for (const bName of builtinNames) {
    const def = BUILTIN_TYPES[bName];
    if (!def) continue;
    const res = validateBuiltinRecord(def, shape.metadata ?? {});
    for (const err of res.violations) {
      violations.push({
        field: err.path || bName,
        schema: bName,
        reason:
          err.reason === "missing_required"
            ? "missing_required"
            : err.reason === "enum_mismatch"
              ? "enum_mismatch"
              : "type_mismatch",
        message: err.message,
        strict: true,
      });
    }
  }
  if (violations.length === 0) return [];
  if (opts?.bypass !== true) throw new SchemaValidationError(violations);
  opts.onBypass?.(violations);
  return violations;
}

export function attachValidationStatus(store: Store, _db: Database, note: Note, isVisible?: (note: Note) => boolean): Note {
  // Short-circuit cheaply: when no tag declares fields, the resolver
  // returns null without us paying a re-read of the note.
  const status = store.validateNoteAgainstSchemas({
    path: note.path,
    tags: note.tags,
    metadata: note.metadata as Record<string, unknown> | undefined,
  }, isVisible ? { isVisible } : undefined);
  if (!status) return note;
  return { ...note, validation_status: status } as Note & { validation_status: typeof status };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function normalizeTags(tag: unknown): string[] | undefined {
  if (!tag) return undefined;
  // Defensive copy: callers downstream sometimes mutate the array (sort,
  // splice, push for hierarchy expansion). Returning a fresh array keeps
  // the original `params` object untouched.
  if (Array.isArray(tag)) return [...tag];
  return [tag as string];
}

/**
 * Coerce the `link_count_direction` MCP param to a known value, defaulting
 * to "both" (matches the REST `parseLinkCountDirection` fallback). A typo
 * silently degrades to the documented default rather than erroring.
 */
function normalizeLinkCountDirection(v: unknown): "both" | "outbound" | "inbound" {
  if (v === "outbound" || v === "inbound") return v;
  return "both";
}

// Re-exported for backward compat; defined in notes.ts alongside the
// conditional-UPDATE implementation that raises it. AmbiguousPathError
// joins the set (vault#331 N2) so external callers can `instanceof`
// it without crossing module boundaries.
export { ConflictError, PathConflictError, AmbiguousPathError, TransitionConflictError, MAX_BATCH_SIZE } from "./notes.js";
// vault#299: strict-schema enforcement error, re-exported alongside the other
// write-path domain errors so external callers can `instanceof` it without
// crossing module boundaries.
export { SchemaValidationError } from "./schema-defaults.js";

/**
 * Thrown by the `update-note` MCP tool (and the REST PATCH handler) when a
 * caller tries to mutate a note without either an `if_updated_at` token or
 * an explicit `force: true` opt-out. The `if_updated_at` requirement is the
 * safety-by-default posture — we'd rather refuse an ambiguous write than
 * silently overwrite someone else's edit.
 */
export class PreconditionRequiredError extends Error {
  code = "PRECONDITION_REQUIRED" as const;
  note_id: string;
  note_path: string | null;

  constructor(noteId: string, notePath: string | null) {
    super(
      `precondition required: update-note rejects an item without \`if_updated_at\` (the note's \`updatedAt\` as you read it) or \`force: true\` (explicit override). Only a lone append/prepend goes without; with links, metadata, tags, types or a path beside it, pass one of them too. note="${noteId}"`,
    );
    this.name = "PreconditionRequiredError";
    this.note_id = noteId;
    this.note_path = notePath;
  }
}

/**
 * Thrown by `create-note` / `update-note` when a batch exceeds
 * `MAX_BATCH_SIZE` (re-exported from `./notes.js` — single source of truth).
 * Bounds the blast radius of a runaway client — see #213, where one MCP
 * burst created 7,453 empty notes in minutes. Surfaces as 413 at the HTTP
 * layer.
 */
export class BatchTooLargeError extends Error {
  code = "BATCH_TOO_LARGE" as const;
  // Stable error_type (vault#554) — additive; matches the string REST has
  // hardcoded in its json response since #213.
  error_type = "batch_too_large" as const;
  limit: number;
  got: number;

  constructor(got: number) {
    super(`batch_too_large: max ${MAX_BATCH_SIZE} notes per call, got ${got}`);
    this.name = "BatchTooLargeError";
    this.limit = MAX_BATCH_SIZE;
    this.got = got;
  }
}
