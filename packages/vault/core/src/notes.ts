import { Database, type SQLQueryBindings } from "bun:sqlite";
import type { Note, NoteIndex, QueryOpts, QueryNotesPage, Store, VaultStats, VaultMap, VaultMapEntry, AggregateSpec, AggregateRow, SemanticSearchResult } from "./types.js";
import { decodeVector, dot } from "./embedding/vector-codec.js";
import { embeddableClause, hiddenFromMeaningClause, nonBlankContentClause } from "./embedding/vectors.js";
import { normalizePath } from "./paths.js";
import { foldersParam, inFoldersSql } from "./folders.js";
import { bodyRevision } from "./line-edit.js";
import { computeDisplayTitle, skipLeadingFrontmatter } from "./display-title.js";
import { transaction } from "./txn.js";
import {
  buildOperatorClause,
  buildPlainEqualityClause,
  isOperatorObject,
  QueryError,
  buildScanClause,
  requireIndexedField,
  scanAffinityFor,
  scanOrderSql,
  scanValueSql,
} from "./query-operators.js";
import {
  CURSOR_VERSION,
  CursorError,
  computeQueryHash,
  decodeCursor,
  encodeCursor,
  timestampToMs,
  type CursorPayload,
  type QueryHashInputs,
} from "./cursor.js";
import { getIndexedField, releaseField } from "./indexed-fields.js";
import { assertNoAggregateScan, MAX_LIST_LIMIT } from "./query-warnings.js";
import { computeExpandedTagCounts, loadTagHierarchy, stripTagHash } from "./tag-hierarchy.js";
import { chunkForInClause, IN_VIA_JSON_EACH, jsonEachParam } from "./sql-in.js";
import { getLinkCounts } from "./links.js";
import { resyncRewrittenBody } from "./link-rewrites.js";
import {
  buildLiteralSearchQuery,
  extractLiteralBoostTerms,
  SEARCH_BM25_WEIGHTS,
  type SearchMode,
} from "./search-query.js";
import { generateUlid, ULID_REGEX } from "./ulid.js";
import { captureVersion, historyPolicyFor, readPriorNoteRow, DEFAULT_HISTORY_POLICY, type HistoryPolicy } from "./history.js";
import { refreshCompactState } from "./history-compact-state.js";
import { becomesType, PERSON_HIDDEN_TYPES_SQL, personHiddenTypeNames, tagKinds, typeNamesAmong } from "./tag-kind.js";
import { noteKeyName } from "./key-names.js";
import { BuiltinTypeLockedError, builtinOf, isBuiltinType, isReservedParachuteName, sameJsonValue } from "./builtin-types.js";
import { loadSchemaConfig, type SchemaField } from "./schema-defaults.js";

/**
 * Write-attribution context (vault#298) — the two axes of provenance threaded
 * from the authenticated request down into every note write.
 *
 *   actor — WHO: the principal the write is attributed to (a JWT `sub`, or an
 *           operator / `token:<id>` label for non-JWT auth). Lands in
 *           `created_by` on the first write and `last_updated_by` on every
 *           write.
 *   via   — VIA WHAT: the interface/channel the write arrived through
 *           (`mcp`, `surface:<name>`, `agent:<id>`, `nostr:<pubkey>`,
 *           `operator`/`cli`, `api`). `nostr:<pubkey>` (vault#698) is the
 *           Nostr key that SIGNED the request — more specific than the
 *           channel, and the only axis distinguishing two agents that share
 *           one hub user. Lands in `created_via` / `last_updated_via`
 *           symmetrically.
 *
 * Both are independently optional — an internal/import write may carry
 * neither, and a non-JWT operator write carries an `actor`/`via` pair without
 * a `sub`. `undefined` (or a missing context) means "don't write this column,"
 * so legacy callers and importers leave attribution NULL rather than
 * fabricating it.
 */
export interface WriteContext {
  actor?: string | null;
  via?: string | null;
}

/** Normalize an attribution value: empty/whitespace → null (never store ""). */
function attrValue(v: string | null | undefined): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t.length === 0 ? null : t;
}

/**
 * Generate a new note/attachment ID.
 *
 * As of vault#ulid-ids this returns a ULID (see `ulid.ts`) — monotonic,
 * lexicographically time-sortable, Crockford base32, opaque, and
 * collision-resistant. Previously this returned a timestamp-format ID
 * (`YYYY-MM-DD-HH-MM-SS-ffffff`).
 *
 * IMPORTANT: existing notes are NOT migrated. Old timestamp-format IDs
 * stay exactly as they are — only newly-generated IDs use the ULID
 * format, so a vault's `id` column is (and must remain) a mix of both
 * shapes indefinitely. Nothing may assume a uniform id format, and
 * nothing may parse a note's ID to recover its creation time — that's
 * what the `created_at` column is for. The cursor-pagination tiebreaker
 * (`cursor.ts`) treats `id` as an opaque, stable string for ordering
 * ties only, which holds for any id format.
 */
export function generateId(): string {
  return generateUlid();
}

export function createNote(
  db: Database,
  content: string,
  opts?: { id?: string; path?: string; tags?: string[]; types?: string[]; /** Of `tags`, the names this write makes types (tag-kind.ts becomesType). */ newTypes?: readonly string[]; metadata?: Record<string, unknown>; created_at?: string; extension?: string; actor?: string | null; via?: string | null },
): Note {
  const id = opts?.id ?? generateId();
  const createdAt = opts?.created_at ?? new Date().toISOString();
  const metadata = opts?.metadata ? JSON.stringify(opts.metadata) : "{}";
  const path = normalizePath(opts?.path);
  // `extension` defaults to "md" so existing callers see no change.
  // Validation happens at the API surface (MCP/REST) — the Store accepts
  // whatever the caller passed; importer paths trust the export's shape.
  const extension = opts?.extension ?? "md";

  // Write-attribution (vault#298). On CREATE both axes land in the
  // `created_*` columns AND mirror into `last_updated_*` — the first write IS
  // the most-recent write, so a never-updated note reports the same author on
  // both. NULL when the caller passed no attribution (internal/import writes),
  // never an empty string.
  const actor = attrValue(opts?.actor);
  const via = attrValue(opts?.via);

  // Empty content is a valid state (vault#323): skeleton notes, drafts
  // saved before content, organizing-only notes, capture-then-fill flows.
  // The earlier #213 guard rejected `content + path both absent`; we no
  // longer enforce it because real vaults legitimately carry such rows
  // and the round-trip import has to accept them.

  // `updated_at` is set to `created_at` on insert so a client whose optimistic
  // concurrency check falls back to `createdAt` on a never-updated note
  // (the common shape: `note.updatedAt ?? note.createdAt`) matches the stored
  // value. Hook-style writes with `skipUpdatedAt` preserve this; real user
  // edits bump it strictly upward, so `updated_at > created_at` still means
  // "user-touched since creation."
  //
  // `updated_at_ms` (vault#586) is the integer keyset-ordering mirror of
  // `updated_at`. Derived from the SAME `createdAt` value with the UTC-correct
  // `timestampToMs`; a `null` (unparseable caller-supplied `created_at`, e.g.
  // via `createNoteRaw` during import) falls back to wall-clock now so a fresh
  // row never lands with a NULL keyset key. Import's `restoreNoteTimestamps`
  // overwrites both columns from the exported bytes immediately after.
  const updatedAtMs = timestampToMs(createdAt) ?? Date.now();
  // A caller-chosen id a record already has (T-679): a clean conflict, checked before the insert so it wins over a
  // path conflict on the same resend, never SQLite's raw UNIQUE error.
  if (opts?.id !== undefined && db.prepare("SELECT 1 FROM notes WHERE id = ?").get(id)) throw new IdConflictError(id);
  try {
    db.prepare(
      `INSERT INTO notes (id, content, path, metadata, created_at, updated_at, updated_at_ms, extension, created_by, created_via, last_updated_by, last_updated_via) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, content, path, metadata, createdAt, createdAt, updatedAtMs, extension, actor, via, actor, via);
    noteKeyName(db, via);
  } catch (err) {
    if (path !== null && isPathUniqueError(err)) {
      throw new PathConflictError(path);
    }
    throw err;
  }

  if (opts?.types && opts.types.length > 0) {
    typeNote(db, id, opts.types);
  }
  if (opts?.tags && opts.tags.length > 0) {
    tagNote(db, id, opts.tags, opts.newTypes);
  }

  return getNote(db, id)!;
}

export function getNote(db: Database, id: string): Note | null {
  const row = db.prepare("SELECT * FROM notes WHERE id = ?").get(id) as NoteRow | null;
  if (!row) return null;

  const note = rowToNote(row);
  withTagsAndTypes(db, note);
  return note;
}

/** Attach a note's `types` (from `record_types`) and `tags` (union of `record_names` for 0.8/0.9 compat; record door strips `types` out of `tags`). */
function withTagsAndTypes(db: Database, note: Note): void {
  note.types = getNoteTypes(db, note.id);
  note.tags = getNoteTags(db, note.id);
}

/**
 * Look up a note by `path`. When `extension` is provided, the lookup
 * matches the `(path, extension)` tuple — exactly one row, since v18's
 * composite uniqueness index makes that combo unique. When `extension`
 * is omitted:
 *
 *   - 0 matches → return null (back-compat).
 *   - 1 match → return it (back-compat).
 *   - >1 match → throw `AmbiguousPathError` (vault#330 S1). Caller
 *     must pass `extension` explicitly to disambiguate. Mirrors the
 *     wikilink ambiguity policy from vault#328 edge case 3 —
 *     path-as-key lookup is "(path, extension) tuple" everywhere.
 *
 * Path match is case-insensitive (`COLLATE NOCASE`) — matches the v5
 * uniqueness contract and how wikilinks resolve.
 */
export function getNoteByPath(db: Database, path: string, extension?: string): Note | null {
  if (extension !== undefined) {
    const row = db.prepare(
      "SELECT * FROM notes WHERE path = ? COLLATE NOCASE AND LOWER(extension) = ?",
    ).get(path, extension.toLowerCase()) as NoteRow | null;
    if (!row) return null;
    const note = rowToNote(row);
    withTagsAndTypes(db, note);
    return note;
  }

  // No extension given. The composite-unique index lets two rows share
  // a path differing only by extension, so we have to look at all matches
  // before returning.
  const rows = db.prepare(
    "SELECT * FROM notes WHERE path = ? COLLATE NOCASE",
  ).all(path) as NoteRow[];
  if (rows.length === 0) return null;
  if (rows.length === 1) {
    const note = rowToNote(rows[0]!);
    withTagsAndTypes(db, note);
    return note;
  }
  throw new AmbiguousPathError(
    path,
    rows.map((r) => ({ id: r.id, extension: r.extension ?? "md" })),
  );
}

/**
 * Extract a note's "H1 title" — the first line in `content` that starts
 * with a literal `"# "` (a level-1 Markdown heading; `"## "`+ don't match
 * because `^#[ \t]` fails at that line's start once a second `#` follows
 * the first). Returns null when no such line exists, or the text after
 * the marker is blank once trimmed.
 */
export function extractH1Title(content: string): string | null {
  const match = content.match(/^#[ \t]+(.+)$/m);
  if (!match) return null;
  const title = match[1]!.trim();
  return title.length > 0 ? title : null;
}

/**
 * Find every note whose H1 title (see {@link extractH1Title}) equals
 * `title`, case-insensitively (matches the COLLATE NOCASE policy every
 * other path/basename lookup in this file uses). Used as the title-fallback
 * step for wikilink/id/path resolution — a target that misses on
 * id/path/basename gets one more chance against notes whose displayed
 * title differs from their path.
 *
 * No index holds "first heading line", but the search index (`notes_fts`) holds every word of every body: a note
 * whose H1 is `title` contains `title`'s words in a row, so the phrase query on the `content` column finds a
 * superset of the answer, and each candidate is checked in JS. Before T-700 F10 this read the body of every note in
 * the vault, and it runs for each `[[link]]` to a page not written yet on every save (260-760 ms per link at
 * 50,000 notes). A title with no letter or digit gives the index no word to look up; only then is every body read.
 */
export function findNotesByTitle(db: Database, title: string): { id: string; path: string | null }[] {
  const needle = title.trim().toLowerCase();
  if (!needle) return [];
  const index = resolutionIndexes.get(db);
  if (index) return index.titles.get(needle) ?? [];
  const rows = (ftsCandidates(db, "content", needle, "n.id AS id, n.path AS path, n.content AS content") ??
    db.prepare("SELECT id, path, content FROM notes").all()) as {
    id: string;
    path: string | null;
    content: string;
  }[];
  const matches: { id: string; path: string | null }[] = [];
  for (const row of rows) {
    const h1 = extractH1Title(row.content);
    if (h1 && h1.toLowerCase() === needle) {
      matches.push({ id: row.id, path: row.path });
    }
  }
  return matches;
}

/**
 * Notes the search index (`notes_fts`) finds for `text` as a phrase in one column, or null when it can't answer: the
 * text has no letter or digit (unicode61 makes no token of it, so a phrase can't narrow), or the index is missing.
 * The tokenizer folds case and stems the same way on both sides, so any note whose `column` holds `text` (in any
 * ASCII case) is among the rows; callers check each row exactly. Rows come in table order.
 */
function ftsCandidates(db: Database, column: "path" | "content", text: string, select: string): unknown[] | null {
  if (!/[\p{L}\p{N}]/u.test(text)) return null;
  const phrase = `${column} : "${text.replace(/"/g, '""')}"`;
  try {
    return db.prepare(
      `SELECT ${select} FROM notes_fts JOIN notes n ON n.rowid = notes_fts.rowid WHERE notes_fts MATCH ? ORDER BY n.rowid`,
    ).all(phrase);
  } catch {
    return null;
  }
}

/** A basename candidate, with what the SQL orders it by. */
interface PathHit {
  id: string;
  path: string;
  extension: string | null;
}

/** One note as the index reads it. */
export interface IndexedNoteRow {
  id: string;
  path: string | null;
  extension: string | null;
  content: string;
}

/** BINARY collation: UTF-8 byte order, which is code point order (not JS's UTF-16 order). */
function compareBinary(a: string | null, b: string | null): number {
  if (a === b) return 0;
  if (a === null) return -1;
  if (b === null) return 1;
  const ai = a[Symbol.iterator]();
  const bi = b[Symbol.iterator]();
  for (;;) {
    const x = ai.next();
    const y = bi.next();
    if (x.done || y.done) return x.done ? (y.done ? 0 : -1) : 1;
    const d = x.value.codePointAt(0)! - y.value.codePointAt(0)!;
    if (d !== 0) return d;
  }
}

/** Lookup indexes active for a database while {@link withTitleIndex} runs. */
interface ResolutionIndex {
  /** Every note, in table order: bulk passes iterate these instead of loading the notes again. */
  rows: IndexedNoteRow[];
  /** Lowercased H1 title -> notes carrying it (findNotesByTitle). */
  titles: Map<string, { id: string; path: string | null }[]>;
  /** ASCII-lowercased path -> notes (the `path = ? COLLATE NOCASE` arm of the basename lookup). */
  paths: Map<string, PathHit[]>;
  /** ASCII-lowercased "/suffix" at every "/" in a path -> notes (the `lower(substr(path, -n))` arm). */
  suffixes: Map<string, PathHit[]>;
}
const resolutionIndexes = new WeakMap<Database, ResolutionIndex>();

/** SQLite's NOCASE and lower() fold ASCII only; so must the index. */
export function asciiLower(s: string): string {
  return s.replace(/[A-Z]+/g, (m) => m.toLowerCase());
}

function pushTo<V>(map: Map<string, V[]>, key: string, v: V): void {
  const list = map.get(key);
  if (list) list.push(v);
  else map.set(key, [v]);
}

function buildResolutionIndex(db: Database): ResolutionIndex {
  const rows = db.prepare("SELECT id, path, extension, content FROM notes").all() as IndexedNoteRow[];
  const index: ResolutionIndex = { rows, titles: new Map(), paths: new Map(), suffixes: new Map() };
  for (const row of rows) {
    const h1 = extractH1Title(row.content);
    if (h1) pushTo(index.titles, h1.toLowerCase(), { id: row.id, path: row.path });
    if (row.path !== null) {
      const hit = { id: row.id, path: row.path, extension: row.extension };
      const lower = asciiLower(row.path);
      pushTo(index.paths, lower, hit);
      for (let i = lower.indexOf("/"); i !== -1; i = lower.indexOf("/", i + 1)) {
        pushTo(index.suffixes, lower.slice(i), hit);
      }
    }
  }
  return index;
}

/**
 * Run `fn` with wikilink resolution's two full-table lookups — the H1-title
 * fallback ({@link findNotesByTitle}) and the basename match
 * ({@link findNotesByBasename}) — answered from indexes built in one pass up
 * front, instead of a scan per call. For bulk passes that resolve many
 * wikilinks while no note is created, edited or deleted: `syncAllWikilinks`,
 * which only writes link rows. A large import used to read every note's
 * content once per wikilink that missed on id and path: quadratic in the
 * vault, past the Durable Object's limits for a 2,700-note vault (T-318).
 * The indexes apply the same matching rules as the SQL they replace, so the
 * answers are identical, in the same order. `fn` gets the rows the index read
 * (every note, table order). Nested calls reuse the outer index.
 */
export function withTitleIndex<T>(db: Database, fn: (rows: IndexedNoteRow[]) => T): T {
  const outer = resolutionIndexes.get(db);
  if (outer) return fn(outer.rows);
  const index = buildResolutionIndex(db);
  resolutionIndexes.set(db, index);
  try {
    return fn(index.rows);
  } finally {
    resolutionIndexes.delete(db);
  }
}

/**
 * {@link withTitleIndex} for a pass that awaits (an import checkpoint). The
 * index stays active across those awaits, so the caller must make sure no
 * note is created, edited or deleted on this database until it settles: on
 * cloud the vault refuses other requests while an import runs.
 */
export async function withTitleIndexAsync<T>(db: Database, fn: (rows: IndexedNoteRow[]) => Promise<T>): Promise<T> {
  const outer = resolutionIndexes.get(db);
  if (outer) return fn(outer.rows);
  const index = buildResolutionIndex(db);
  resolutionIndexes.set(db, index);
  try {
    return await fn(index.rows);
  } finally {
    resolutionIndexes.delete(db);
  }
}

/**
 * Basename match for wikilink resolution: notes whose path equals `target`
 * (NOCASE) or ends with `/target` (ASCII case-insensitive). One row per note.
 * SQLite answers from the `(path, extension)` unique index, so rows come in
 * that order; the indexed form inside {@link withTitleIndex} sorts the same
 * way. (Only ambiguous candidate lists show the order; stored rows keep only
 * the count.)
 */
export function findNotesByBasename(db: Database, target: string): { id: string; path: string }[] {
  const index = resolutionIndexes.get(db);
  if (!index) {
    // The words of `target` sit in a row in any path that equals it or ends with `/target`, so the search index's
    // `path` column narrows to a few notes; each is checked as the SQL below would (ASCII case, whole suffix). The
    // SQL form reads every path, so it is kept only for a target with no letter or digit.
    const hits = ftsCandidates(db, "path", target, "n.id AS id, n.path AS path, n.extension AS extension") as PathHit[] | null;
    if (hits) {
      const key = asciiLower(target);
      const suffix = `/${key}`;
      return hits
        .filter((h) => h.path !== null && (asciiLower(h.path) === key || asciiLower(h.path).endsWith(suffix)))
        .sort((a, b) => compareBinary(a.path, b.path) || compareBinary(a.extension, b.extension))
        .map(({ id, path }) => ({ id, path }));
    }
    return db.prepare(`
      SELECT id, path FROM notes
      WHERE path IS NOT NULL
        AND (
          path = ? COLLATE NOCASE
          OR lower(substr(path, -length(?))) = lower(?)
        )
    `).all(target, `/${target}`, `/${target}`) as { id: string; path: string }[];
  }
  const key = asciiLower(target);
  const byId = new Map<string, PathHit>();
  for (const hit of [...(index.paths.get(key) ?? []), ...(index.suffixes.get(`/${key}`) ?? [])]) {
    if (!byId.has(hit.id)) byId.set(hit.id, hit);
  }
  return [...byId.values()]
    .sort((a, b) => compareBinary(a.path, b.path) || compareBinary(a.extension, b.extension))
    .map(({ id, path }) => ({ id, path }));
}

/**
 * Title-fallback lookup: resolve `title` to a note ONLY when exactly one
 * note in the vault carries that H1 title (see {@link findNotesByTitle}).
 * Zero matches or 2+ matches (ambiguous) both return null — "don't guess"
 * mirrors the existing basename-ambiguity policy (vault#328). Callers use
 * this as the LAST resort after id and path/basename resolution have
 * already missed; exact id/path matches always win first.
 */
export function getNoteByTitle(db: Database, title: string): Note | null {
  const matches = findNotesByTitle(db, title);
  if (matches.length !== 1) return null;
  return getNote(db, matches[0]!.id);
}

export function getNotes(db: Database, ids: string[]): Note[] {
  if (ids.length === 0) return [];
  // Dedupe before chunking: a duplicate id straddling two chunk boundaries
  // would otherwise be fetched (and returned) twice, unlike the old single
  // IN-list which returned each matching row once regardless of duplicate
  // params. Matches getNoteTagsForNotes / getNoteSummaries.
  const uniqueIds = [...new Set(ids)];
  // Chunk under the DO 100-bound-param cap (see sql-in.ts). Each chunk is its
  // own IN-list query; results are merged and re-sorted by created_at (with id
  // as a deterministic tiebreak) to preserve the single-statement ORDER BY.
  const rows: NoteRow[] = [];
  for (const chunk of chunkForInClause(uniqueIds)) {
    const placeholders = chunk.map(() => "?").join(", ");
    rows.push(...db.prepare(
      `SELECT * FROM notes WHERE id IN (${placeholders})`,
    ).all(...chunk) as NoteRow[]);
  }
  rows.sort((a, b) =>
    a.created_at < b.created_at ? -1
    : a.created_at > b.created_at ? 1
    : a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
  );
  return notesWithTags(db, rows);
}

/**
 * vault#739: `if_updated_at` must be a string that parses to a real date.
 * Anything else (`{}`, an array, `"zzz"`) used to reach `updateNote`'s
 * `new Date(v).toISOString()` and throw a RangeError/TypeError, which the
 * doors surfaced as a generic 500. Doors call this first and answer 400.
 */
export function isValidIfUpdatedAt(value: unknown): value is string {
  return typeof value === "string"
    && /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))?$/.test(value)
    && !Number.isNaN(new Date(value).getTime());
}

export const IF_UPDATED_AT_HINT =
  "pass the note's updatedAt exactly as you read it (an ISO-8601 timestamp, e.g. 2026-07-09T00:00:00.000Z)";

/**
 * Thrown by `updateNote` when an `if_updated_at` precondition does not match
 * the note's current `updated_at`. The SELECT+check+UPDATE happens as one
 * atomic conditional UPDATE so two concurrent callers cannot both pass the
 * check and both commit.
 */
export class ConflictError extends Error {
  code = "CONFLICT" as const;
  note_id: string;
  note_path: string | null;
  current_updated_at: string | null;
  expected_updated_at: string;

  constructor(noteId: string, notePath: string | null, current: string | null, expected: string) {
    super(
      `conflict: note "${noteId}" has been modified (current updated_at=${current ?? "null"}, expected=${expected})`,
    );
    this.name = "ConflictError";
    this.note_id = noteId;
    this.note_path = notePath;
    this.current_updated_at = current;
    this.expected_updated_at = expected;
  }
}

/**
 * Thrown by `updateNote` (and line-edit prechecks) when an `if_body_rev`
 * precondition does not match the note's current body revision (core #200).
 * Catches every body change, including `skipUpdatedAt: true` machine writes
 * (transcripts, triggers, Cloud's patchNoteBody) that leave `updated_at` alone.
 */
export class BodyConflictError extends Error {
  code = "BODY_CONFLICT" as const;
  error_type = "conflict" as const;
  note_id: string;
  note_path: string | null;
  current_body_rev: string;
  expected_body_rev: string;

  constructor(noteId: string, notePath: string | null, current: string, expected: string) {
    super(
      `conflict: note "${noteId}" body changed since you read it (current body_rev=${current}, expected=${expected}). Re-read the lines and retry.`,
    );
    this.name = "BodyConflictError";
    this.note_id = noteId;
    this.note_path = notePath;
    this.current_body_rev = current;
    this.expected_body_rev = expected;
  }
}

/**
 * Thrown by `updateNote` when a `state_transition` precondition fails: the
 * named metadata field's current value does not equal `from` (a missing field
 * counts as a mismatch). Distinct from `ConflictError` (vault#299 settled lead
 * #3) — a state-transition conflict is about a VALUE not matching, not a
 * stale `updated_at` token, so it carries its own `transition_conflict` code
 * and the from/to/current triple rather than the if_updated_at vocabulary.
 *
 * The check + set is one atomic conditional UPDATE (`... WHERE
 * json_extract(metadata,'$.field') IS ?`), so two racing transitioners can't
 * both observe `from` and both commit — exactly one wins, the other gets this.
 */
export class TransitionConflictError extends Error {
  code = "TRANSITION_CONFLICT" as const;
  note_id: string;
  note_path: string | null;
  field: string;
  expected_from: unknown;
  to: unknown;
  current: unknown;

  constructor(
    noteId: string,
    notePath: string | null,
    field: string,
    from: unknown,
    to: unknown,
    current: unknown,
  ) {
    super(
      `transition_conflict: note "${noteId}" field "${field}" is ${JSON.stringify(
        current ?? null,
      )}, expected ${JSON.stringify(from)} to transition to ${JSON.stringify(to)}`,
    );
    this.name = "TransitionConflictError";
    this.note_id = noteId;
    this.note_path = notePath;
    this.field = field;
    this.expected_from = from;
    this.to = to;
    this.current = current;
  }
}

/**
 * Thrown by `createNote` when the caller chose an `id` that a record already has (T-679: a device picks the id of
 * a record it saved offline, so a resent create must never make a second one). 409 at the HTTP layer. It carries
 * only the id the caller sent: never the existing record's path, title or tags, which a tag-scoped caller may not
 * see. The REST doors also raise it for an id that only the history still holds (a deleted record).
 */
export class IdConflictError extends Error {
  code = "ID_CONFLICT" as const;
  error_type = "id_conflict" as const;
  id: string;

  constructor(id: string) {
    super(`id_conflict: a record with id "${id}" already exists`);
    this.name = "IdConflictError";
    this.id = id;
  }
}

/** Thrown by `validateClientId` / `validateCreatedAt` (T-679): a create's caller-chosen `id` or `created_at` is not
 *  one the vault takes. 400 at the HTTP layer. */
export class CreateFieldError extends Error {
  code = "INVALID_CREATE_FIELD" as const;
  error_type: "invalid_id" | "invalid_created_at";
  field: "id" | "created_at";
  hint: string;

  constructor(field: "id" | "created_at", message: string, hint: string) {
    super(message);
    this.name = "CreateFieldError";
    this.field = field;
    this.error_type = field === "id" ? "invalid_id" : "invalid_created_at";
    this.hint = hint;
  }
}

/**
 * A create's caller-chosen `id` (T-679): a ULID as `generateId` makes them, 26 upper-case Crockford base32
 * characters whose first is 0–7 (a ULID's 48-bit time fits). Anything else is refused, so a device can't choose
 * a path-like, legacy or look-alike id. `undefined` or `null` (no id) passes: the vault makes one, as before.
 */
export function validateClientId(id: unknown): string | undefined {
  if (id === undefined || id === null) return undefined;
  const hint = "omit `id` to let the vault make one, or send a ULID: 26 upper-case Crockford base32 characters (0-9, A-Z without I, L, O, U), e.g. 01JF3Q8Z9X4K7M2N5P6R8T0V1W";
  if (typeof id !== "string") throw new CreateFieldError("id", "invalid_id: `id` must be a string", hint);
  if (!ULID_REGEX.test(id) || id.charCodeAt(0) > 0x37) {
    throw new CreateFieldError("id", `invalid_id: ${JSON.stringify(id.slice(0, 64))} is not a ULID`, hint);
  }
  return id;
}

const CREATED_AT_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|z|[+-]\d{2}:?\d{2})?)?$/;

/**
 * A create's caller-chosen `created_at` (T-679): an ISO-8601 date or date-time (`T` or a space between, an optional
 * zone `Z` or `±HH:MM`; no zone reads as UTC, as `timestampToMs` reads it), with a real calendar date and time.
 * Returned as the vault stamps its own times (`toISOString`, UTC with milliseconds), because records are ordered by
 * `created_at` as text and a `+05:30` or a space would sort wrong among them. `undefined` or `null` passes: the vault
 * stamps now, as before.
 */
export function validateCreatedAt(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  const hint = "omit `created_at` to stamp now, or send an ISO-8601 time, e.g. 2026-12-10T09:30:00.000Z";
  const bad = () => new CreateFieldError("created_at", `invalid_created_at: ${typeof value === "string" ? JSON.stringify(value.slice(0, 64)) : "a non-string"} is not an ISO-8601 time`, hint);
  if (typeof value !== "string") throw bad();
  const m = CREATED_AT_RE.exec(value);
  if (!m) throw bad();
  const [y, mo, d, h, mi, s] = [m[1], m[2], m[3], m[4] ?? "0", m[5] ?? "0", m[6] ?? "0"].map(Number) as number[];
  const ms = m[7] !== undefined ? Number((m[7] + "00").slice(0, 3)) : 0;
  const date = new Date(0);
  date.setUTCFullYear(y!, mo! - 1, d!); // not Date.UTC, which reads years 0–99 as 1900–1999
  const zone = m[8];
  const zoneOk = !zone || zone.length === 1 || (Number(zone.slice(1, 3)) <= 23 && Number(zone.replace(":", "").slice(3, 5)) <= 59);
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== mo! - 1 || date.getUTCDate() !== d || h! > 23 || mi! > 59 || s! > 59 || !zoneOk) throw bad();
  date.setUTCHours(h!, mi!, s!, ms);
  if (zone && zone.length > 1) {
    const sign = zone[0] === "-" ? -1 : 1;
    const digits = zone.slice(1).replace(":", "");
    date.setTime(date.getTime() - sign * (Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2, 4))) * 60_000);
  }
  const iso = date.toISOString();
  // A time before year 0 or after 9999 has no four-digit year to sort by.
  if (!/^\d{4}-/.test(iso)) throw bad();
  return iso;
}

/**
 * Thrown by `createNote` / `updateNote` when the requested path is already
 * taken by another note. Surfaces as 409 at the HTTP layer so clients can
 * distinguish "path taken — pick another" from a generic 500.
 *
 * Detected by catching SQLite's UNIQUE-constraint error on the
 * `idx_notes_path_unique` partial index (schema v5+). Matches the tag
 * "UNIQUE constraint failed: notes.path" rather than a numeric code so
 * we keep working if bun:sqlite changes its error class hierarchy.
 */
export class PathConflictError extends Error {
  code = "PATH_CONFLICT" as const;
  // Stable error_type (vault#554) — additive; mirrors the `error_type` REST
  // has hardcoded in its json response since #126. Lets the generic MCP
  // domain-error mapping (src/mcp-http.ts) pick this class up without a
  // bespoke branch, the same way REST's catch already does explicitly.
  error_type = "path_conflict" as const;
  path: string;

  constructor(path: string) {
    super(`path_conflict: another note already uses path "${path}"`);
    this.name = "PathConflictError";
    this.path = path;
  }
}

/**
 * Thrown by `getNoteByPath` when the caller looked up a path that has
 * multiple notes (post-vault#328: same path, different extensions),
 * without specifying which extension to disambiguate. Aligns the
 * path-as-key lookup contract with the wikilink ambiguity policy
 * (vault#328 edge case 3): refuse-and-require-explicit-extension.
 *
 * Surfaces structured fields so callers (MCP `resolveNote`, REST
 * path-as-id handlers) can convert to a clear 409 / 4xx with the list
 * of candidate extensions. See vault#330 S1.
 */
export class AmbiguousPathError extends Error {
  code = "AMBIGUOUS_PATH" as const;
  // Stable error_type (vault#554) — see PathConflictError's comment.
  error_type = "ambiguous_path" as const;
  path: string;
  candidates: { id: string; extension: string }[];

  constructor(path: string, candidates: { id: string; extension: string }[]) {
    const list = candidates.map((c) => c.extension).join(", ");
    super(`ambiguous_path: "${path}" matches ${candidates.length} notes (extensions: ${list}); pass \`extension\` to disambiguate`);
    this.name = "AmbiguousPathError";
    this.path = path;
    this.candidates = candidates;
  }
}

/**
 * Per-call item cap on `createNote`/`updateNote` batch entry points
 * (MCP `create-note` / `update-note` and HTTP `POST /api/notes`).
 * Single source of truth — both transports import from here so the cap
 * can never silently drift between them. See #213 for the runaway-client
 * incident that motivated the cap (7,453 empty notes in one MCP burst).
 */
export const MAX_BATCH_SIZE = 500;

/**
 * Validate a caller-supplied file extension (vault#328). Rules:
 *   1. Non-empty, lowercase alphanumeric only.
 *   2. Length 1–16 — long enough for "markdown" etc., short enough to
 *      bound on-disk filename length.
 *   3. No dot/slash/uppercase — those would create path-encoding
 *      ambiguity or collide with filesystem separators.
 *   4. Reserved: anything matching /^parachute/i is refused because the
 *      `.parachute/` sidecar dir convention owns that namespace; a note
 *      with extension `parachute` would write to `<path>.parachute`
 *      which is ambiguous with a directory entry.
 *
 * Throws `ExtensionValidationError` on failure. Both MCP and REST
 * surfaces import this so the contract can never drift between them.
 */
export const EXTENSION_PATTERN = /^[a-z0-9]{1,16}$/;

export class ExtensionValidationError extends Error {
  code = "INVALID_EXTENSION" as const;
  // Stable error_type (vault#554) — see PathConflictError's comment.
  error_type = "invalid_extension" as const;
  extension: string;
  reason: string;

  constructor(extension: string, reason: string) {
    super(`invalid extension "${extension}": ${reason}`);
    this.name = "ExtensionValidationError";
    this.extension = extension;
    this.reason = reason;
  }
}

export function validateExtension(extension: unknown): string {
  if (typeof extension !== "string") {
    throw new ExtensionValidationError(
      String(extension),
      `must be a string (got ${typeof extension})`,
    );
  }
  if (extension.length === 0) {
    throw new ExtensionValidationError(
      extension,
      "must be non-empty; omit the field entirely to default to 'md'",
    );
  }
  if (!EXTENSION_PATTERN.test(extension)) {
    throw new ExtensionValidationError(
      extension,
      `must match ${EXTENSION_PATTERN.source} (lowercase alphanumeric, 1–16 chars; no '.', '/', or uppercase)`,
    );
  }
  // Reserved namespace: anything that starts with "parachute" collides
  // with the .parachute/ sidecar directory convention. The pattern check
  // above already enforces lowercase, so a literal prefix match is exact.
  if (extension.startsWith("parachute")) {
    throw new ExtensionValidationError(
      extension,
      "the 'parachute' prefix is reserved for the .parachute/ sidecar dir",
    );
  }
  return extension;
}

/**
 * Thrown by {@link validatePath} when a caller-supplied note `path` can never
 * round-trip safely (vault#589 / FIX 2). Carries a stable `error_type`
 * (`invalid_path`) so REST's catch and the generic MCP domain-error mapping
 * (`src/mcp-http.ts`) both surface a clean 400 — same shape rule as
 * `ExtensionValidationError`.
 */
export class PathValidationError extends Error {
  code = "INVALID_PATH" as const;
  error_type = "invalid_path" as const;
  path: string;
  reason: string;

  constructor(path: string, reason: string) {
    super(`invalid_path: "${path}" ${reason}`);
    this.name = "PathValidationError";
    this.path = path;
    this.reason = reason;
  }
}

/**
 * Reject a caller-supplied note path that can never round-trip safely
 * (vault#589 / FIX 2), or isn't text. Two rules more, both enforced at the WRITE surface only
 * (REST + MCP create/update, exactly where `validateExtension` sits):
 *
 *   1. **No NUL byte** — never valid in a filename. A NUL-in-path note keeps
 *      its resolved target inside the export root (so it slips the traversal
 *      guard), then uncaught-throws `writeFileSync`, aborting the ENTIRE vault
 *      export for everyone. Rejecting NUL at write is the primary fix; the
 *      export sink's per-file try/catch (portable-md.ts) is the belt for rows
 *      that predate this guard.
 *   2. **No `..` path segment** — traversal-shaped. Export guard-skips such a
 *      note (silently un-round-trippable) and it has no legitimate use as a
 *      vault note path.
 *
 * A `null`/empty-after-normalize path is fine — notes need no path. Reads /
 * queries never call this, so a lookup by a `..`/NUL path degrades to
 * not-found rather than throwing. The Store itself still trusts internal /
 * importer writes (mirrors the `validateExtension` split). Throws
 * `PathValidationError`.
 */
export function validatePath(path: unknown): void {
  if (path === null || path === undefined) return;
  if (typeof path !== "string") throw new PathValidationError(JSON.stringify(path) ?? String(path), "isn't text");
  // NUL check on the RAW value — `normalizePath` strips NUL, so this must run
  // before normalization to actually reject rather than silently clean.
  if (path.includes("\0")) {
    throw new PathValidationError(path, "contains a NUL byte");
  }
  const normalized = normalizePath(path);
  if (normalized === null) return;
  if (normalized.split("/").some((seg) => seg === "..")) {
    throw new PathValidationError(path, "contains a '..' path segment (path traversal)");
  }
}

/**
 * Match bun:sqlite's UNIQUE-constraint error on the notes path index.
 * Post-vault#328 the unique index is composite `(path, extension)`, so
 * the message text is "UNIQUE constraint failed: notes.path,
 * notes.extension". Pre-v18 (legacy `(path)` index) emitted just
 * "notes.path". Match on the common prefix to cover both.
 */
function isPathUniqueError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return err.message.includes("UNIQUE constraint failed: notes.path");
}

export function updateNote(
  db: Database,
  id: string,
  updates: {
    content?: string;
    /**
     * Atomic content append. Computed via SQL string concatenation
     * (`content = content || ?`), so two concurrent appends never
     * overwrite each other — the second simply lands after the first.
     * Mutually exclusive with `content`.
     */
    append?: string;
    /**
     * Atomic content prepend. Same SQL-level guarantee as `append`.
     * Mutually exclusive with `content`. May be combined with `append`
     * in a single call (both contributions land).
     */
    prepend?: string;
    path?: string;
    extension?: string;
    metadata?: Record<string, unknown>;
    created_at?: string;
    skipUpdatedAt?: boolean;
    /**
     * Write-attribution (vault#298). When set, the most-recent-write columns
     * `last_updated_by` / `last_updated_via` are bumped to this principal /
     * channel as part of the same UPDATE. Gated on the same condition as
     * `updated_at` — a `skipUpdatedAt` machine write doesn't claim authorship,
     * symmetric with not bumping the timestamp. `created_*` is never touched by
     * an update (it's set-once at create). Omitted → attribution left as-is.
     */
    actor?: string | null;
    via?: string | null;
    /**
     * Optimistic concurrency token. When provided, the UPDATE runs with an
     * additional `AND updated_at IS ?` clause; if no row is affected and the
     * note still exists, a `ConflictError` is thrown.
     */
    if_updated_at?: string;
    /**
     * Body-revision optimistic concurrency token (core #200). When provided,
     * checks `bodyRevision(content) === if_body_rev` and binds `AND content IS ?`
     * on the atomic UPDATE; throws `BodyConflictError` on mismatch, catching
     * machine body writes that used `skipUpdatedAt: true`.
     */
    if_body_rev?: string;
    /**
     * Compare-and-set state transition (vault#299 Part B). Atomically: if the
     * named metadata field currently equals `from`, set it to `to` and commit;
     * otherwise throw `TransitionConflictError` (a missing field is a
     * conflict). The check rides the same conditional UPDATE — an additional
     * `AND json_extract(metadata,'$.<field>') IS ?` clause — so two racing
     * transitioners can't both pass. Combinable with `metadata` (other field
     * updates merge alongside the transition) and `if_updated_at` (both
     * preconditions must hold). `from`/`to` are JSON scalars (string / number /
     * boolean / null).
     */
    state_transition?: { field: string; from: unknown; to: unknown };
  },
): Note {
  if (updates.content !== undefined && (updates.append !== undefined || updates.prepend !== undefined)) {
    throw new Error(
      "update-note: `content` is mutually exclusive with `append`/`prepend`. Pick full-replace or additive — not both in the same call.",
    );
  }

  // Empty content is a valid state (vault#323) — see createNote. The
  // matching guard that used to reject updates clearing both content
  // and path has been removed.

  const sets: string[] = [];
  // `updated_at_ms` binds as a number (INTEGER column), so the value list
  // carries numbers alongside strings/nulls (vault#586).
  const values: (string | number | null)[] = [];

  // Core #200: when `if_body_rev` is supplied, read the current body now and
  // guard the UPDATE with `AND content IS ?` so concurrent body writes (even
  // those using `skipUpdatedAt: true`) cannot slip past between read and write.
  let expectedBodyContent: string | null | undefined;
  let priorUpdatedAt: string | null = null;
  if (updates.if_body_rev !== undefined) {
    const row = db.prepare("SELECT content, updated_at, path FROM notes WHERE id = ?").get(id) as
      | { content: string | null; updated_at: string | null; path: string | null }
      | null;
    if (!row) throw new Error(`Note not found: "${id}"`);
    const currentRev = bodyRevision(row.content ?? "");
    if (currentRev !== updates.if_body_rev) {
      throw new BodyConflictError(id, row.path, currentRev, updates.if_body_rev);
    }
    expectedBodyContent = row.content;
    priorUpdatedAt = row.updated_at;
  }

  // Hooks and other machine-level writers pass `skipUpdatedAt: true` so
  // their metadata markers don't look like user activity. See issue #44.
  if (!updates.skipUpdatedAt) {
    let now = new Date().toISOString();
    // OC contract: the new updated_at must be strictly greater than the
    // caller's if_updated_at so a subsequent OC reader can distinguish
    // pre- from post-update state. Without this, two writes landing in the
    // same wall-clock millisecond would produce identical timestamps and
    // let a second OC writer see the first writer's work as "unchanged."
    // Comparison is lexicographic on ISO 8601 strings — valid because
    // `.toISOString()` always emits fixed-width UTC (`...Z`).
    const floorTs = updates.if_updated_at ?? priorUpdatedAt ?? undefined;
    if (floorTs !== undefined && now <= floorTs) {
      now = new Date(new Date(floorTs).getTime() + 1).toISOString();
    }
    sets.push("updated_at = ?");
    values.push(now);
    // `updated_at_ms` (vault#586) rides the SAME gate as `updated_at` — the
    // integer keyset-ordering mirror must move in lockstep with the string.
    // `now` is canonical `.toISOString()`, so `timestampToMs` never returns
    // null here; the fallback is belt-and-suspenders.
    sets.push("updated_at_ms = ?");
    values.push(timestampToMs(now) ?? Date.now());

    // Write-attribution (vault#298): the most-recent-write columns ride the
    // SAME gate as `updated_at`. A `skipUpdatedAt` machine write doesn't bump
    // the timestamp, so it doesn't claim authorship either. Set unconditionally
    // within this branch (even to NULL) so a write that arrives without
    // attribution honestly records "unknown author for the latest edit" rather
    // than leaving a stale prior principal — the latest writer wasn't them.
    sets.push("last_updated_by = ?");
    values.push(attrValue(updates.actor));
    sets.push("last_updated_via = ?");
    values.push(attrValue(updates.via));
    noteKeyName(db, attrValue(updates.via));
  }

  if (updates.content !== undefined) {
    sets.push("content = ?");
    values.push(updates.content);
  }
  if (updates.append !== undefined || updates.prepend !== undefined) {
    // Atomic concat at the SQL layer. SQLite's `||` operator on the
    // existing `content` column means a concurrent reader-then-writer
    // race window is impossible: each `UPDATE` evaluates `content`
    // under the write lock, so two simultaneous appends both land
    // (in some order) instead of one clobbering the other.
    //
    // Frontmatter-aware prepend (#203): if the note opens with a YAML
    // frontmatter block (`---\n...\n---\n`), the prepend is injected
    // *after* the closing `---\n` so parsers that expect frontmatter
    // at byte 0 still find it. Detection uses `instr(content, '\n---\n')`
    // — the closing fence is whatever `\n---\n` appears after the
    // opening one. If no frontmatter is detected, prepend goes at
    // byte 0 as before. Atomicity is preserved: the entire transform
    // is one UPDATE expression evaluated under the write lock.
    sets.push(
      "content = CASE "
        + "WHEN substr(content, 1, 4) = '---' || char(10) "
        + "AND instr(content, char(10) || '---' || char(10)) > 0 "
        + "THEN substr(content, 1, instr(content, char(10) || '---' || char(10)) + 4) || ? "
        + "|| substr(content, instr(content, char(10) || '---' || char(10)) + 5) || ? "
        + "ELSE ? || content || ? "
        + "END",
    );
    const prependVal = updates.prepend ?? "";
    const appendVal = updates.append ?? "";
    values.push(prependVal, appendVal, prependVal, appendVal);
  }
  if (updates.path !== undefined) {
    sets.push("path = ?");
    values.push(normalizePath(updates.path));
  }
  if (updates.extension !== undefined) {
    // Allowed but documented as caller-owned (vault#328 edge case 1):
    // the Store accepts whatever the API surface validated, including
    // changing extension on a non-empty note. The caller is responsible
    // for content validity post-change.
    sets.push("extension = ?");
    values.push(updates.extension);
  }
  // State-transition (vault#299 Part B). The `to` value must land in the
  // metadata field. Two sub-cases keep the metadata write consistent:
  //   - caller ALSO passed `metadata` (the MCP/REST layer merges before
  //     calling): fold `to` into that object so the single `metadata = ?`
  //     SET carries it. The transition value wins over a merged value for
  //     the same field — the transition is the authoritative state write.
  //   - caller passed NO `metadata`: use SQL `json_set` so the field is
  //     updated in place without a read-merge-write (keeps it atomic).
  // The atomic GUARD (current value == from) is appended to the WHERE below.
  const st = updates.state_transition;
  if (st !== undefined && updates.metadata !== undefined) {
    (updates.metadata as Record<string, unknown>)[st.field] = st.to;
  }
  if (updates.metadata !== undefined) {
    sets.push("metadata = ?");
    values.push(JSON.stringify(updates.metadata));
  } else if (st !== undefined) {
    // No metadata payload — set the single field via json_set. The path is
    // bound as a parameter (mirrors the json_extract pattern elsewhere); the
    // value is bound as a JSON-typed argument via `json(?)` so booleans /
    // numbers / null land as their JSON types, not stringified text.
    sets.push(`metadata = json_set(COALESCE(metadata, '{}'), ?, json(?))`);
    values.push(`$.${jsonPathKey(st.field)}`, JSON.stringify(st.to));
  }
  if (updates.created_at !== undefined) {
    sets.push("created_at = ?");
    values.push(updates.created_at);
  }

  // No-op: no SET fields. If a caller still passed `if_updated_at` (and no
  // state_transition — that always pushes a metadata SET above), we
  // need to validate the precondition; a conditional UPDATE that sets
  // updated_at to itself does exactly that atomically — even a no-net-
  // change UPDATE takes the write lock in WAL mode, so it still serializes
  // with other writers. `RETURNING id` reports the row only when WHERE
  // matched — `.changes` is unreliable inside multi-statement transactions
  // (vault#261).
  if (sets.length === 0) {
    if (updates.if_updated_at !== undefined || updates.if_body_rev !== undefined) {
      let probeSql = "UPDATE notes SET updated_at = updated_at WHERE id = ?";
      const probeVals: (string | null)[] = [id];
      if (updates.if_updated_at !== undefined) {
        probeSql += " AND updated_at IS ?";
        probeVals.push(updates.if_updated_at);
      }
      if (updates.if_body_rev !== undefined) {
        probeSql += " AND content IS ?";
        probeVals.push(expectedBodyContent ?? null);
      }
      const probe = db.prepare(`${probeSql} RETURNING id`).get(...probeVals) as { id: string } | null;
      if (probe === null) {
        const row = db.prepare("SELECT content, updated_at, path FROM notes WHERE id = ?").get(id) as
          | { content: string | null; updated_at: string | null; path: string | null }
          | null;
        if (!row) throw new Error(`Note not found: "${id}"`);
        if (updates.if_updated_at !== undefined && row.updated_at !== updates.if_updated_at) {
          throw new ConflictError(id, row.path, row.updated_at, updates.if_updated_at);
        }
        if (updates.if_body_rev !== undefined) {
          const cur = bodyRevision(row.content ?? "");
          if (cur !== updates.if_body_rev) throw new BodyConflictError(id, row.path, cur, updates.if_body_rev);
        }
        if (updates.if_updated_at !== undefined) throwConflictOrMissing(db, id, updates.if_updated_at);
      }
    }
    return getNote(db, id)!;
  }

  values.push(id);
  let sql = `UPDATE notes SET ${sets.join(", ")} WHERE id = ?`;
  if (updates.if_updated_at !== undefined) {
    sql += " AND updated_at IS ?";
    values.push(updates.if_updated_at);
  }
  if (updates.if_body_rev !== undefined) {
    sql += " AND content IS ?";
    values.push(expectedBodyContent ?? null);
  }
  // State-transition guard (vault#299 Part B): the atomic compare. The UPDATE
  // only fires when the stored field currently equals `from`; otherwise zero
  // rows match and we raise TransitionConflictError below. `IS` (not `=`) so
  // a `from: null` correctly matches a stored JSON null / missing field, and
  // a non-null `from` never matches a NULL/missing field (= conflict).
  if (st !== undefined) {
    sql += ` AND json_extract(metadata, ?) IS json_extract(json(?), '$')`;
    values.push(`$.${jsonPathKey(st.field)}`, JSON.stringify(st.from));
  }

  // A value-conditional WHERE (if_updated_at OR if_body_rev OR state_transition)
  // needs RETURNING to distinguish "matched + updated" from "no match" —
  // `.changes` is unreliable inside transactions (vault#261).
  const conditional = updates.if_updated_at !== undefined || updates.if_body_rev !== undefined || st !== undefined;
  let matched: { id: string } | null = null;
  try {
    if (conditional) {
      matched = db.prepare(`${sql} RETURNING id`).get(...values) as
        | { id: string }
        | null;
    } else {
      db.prepare(sql).run(...values);
    }
  } catch (err) {
    // Post-vault#328 the unique index is composite (path, extension), so
    // an extension-only update can also trip UNIQUE — widen the catch to
    // surface those as structured PATH_CONFLICT instead of a raw 500.
    if (isPathUniqueError(err)) {
      const conflictPath = updates.path !== undefined
        ? (normalizePath(updates.path) ?? updates.path)
        : ((db.prepare("SELECT path FROM notes WHERE id = ?").get(id) as { path: string | null } | null)?.path ?? "<unknown>");
      throw new PathConflictError(conflictPath);
    }
    throw err;
  }

  if (conditional && matched === null) {
    // No row matched. Disambiguate the cause, checking if_updated_at, then
    // if_body_rev, then state_transition, then not-found.
    const row = db.prepare("SELECT content, updated_at, path, metadata FROM notes WHERE id = ?").get(id) as
      | { content: string | null; updated_at: string | null; path: string | null; metadata: string | null }
      | null;
    if (!row) throw new Error(`Note not found: "${id}"`);
    if (updates.if_updated_at !== undefined && row.updated_at !== updates.if_updated_at) {
      throw new ConflictError(id, row.path, row.updated_at, updates.if_updated_at);
    }
    if (updates.if_body_rev !== undefined) {
      const cur = bodyRevision(row.content ?? "");
      if (cur !== updates.if_body_rev) {
        throw new BodyConflictError(id, row.path, cur, updates.if_body_rev);
      }
    }
    if (st !== undefined) {
      // if_updated_at / if_body_rev (if any) matched, so the mismatch is the transition.
      let current: unknown;
      try {
        const meta = row.metadata ? JSON.parse(row.metadata) : {};
        current = (meta as Record<string, unknown>)[st.field];
      } catch {
        current = undefined;
      }
      throw new TransitionConflictError(id, row.path, st.field, st.from, st.to, current);
    }
    // if_updated_at-only path that fell through (timestamp matched but row
    // vanished mid-flight): preserve the prior contract.
    if (updates.if_updated_at !== undefined) throwConflictOrMissing(db, id, updates.if_updated_at);
    throw new Error(`Note not found: "${id}"`);
  }

  return getNote(db, id)!;
}

/**
 * Build the dotted JSON-path key fragment for a metadata field name. Field
 * names that contain characters JSON-path treats specially (`.`, `[`, `"`,
 * etc.) are double-quoted; simple identifiers pass through bare. Mirrors the
 * SQLite JSON1 path grammar.
 */
function jsonPathKey(field: string): string {
  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(field)) return field;
  return `"${field.replace(/"/g, '\\"')}"`;
}

function throwConflictOrMissing(db: Database, id: string, expected: string): never {
  const row = db.prepare("SELECT updated_at, path FROM notes WHERE id = ?").get(id) as
    | { updated_at: string | null; path: string | null }
    | null;
  if (!row) {
    throw new Error(`Note not found: "${id}"`);
  }
  throw new ConflictError(id, row.path, row.updated_at, expected);
}

export function deleteNote(db: Database, id: string): void {
  db.prepare("DELETE FROM notes WHERE id = ?").run(id);
}

/**
 * Validate `limit`/`offset` before any query work (vault#550). A negative
 * `limit` used to leak SQLite's "negative LIMIT means unlimited" semantics
 * straight through to the caller — silently returning EVERYTHING when the
 * caller almost certainly meant "no limit I typed by mistake." A
 * non-numeric value (a bad MCP param type, or a REST caller that slipped
 * past `parseNotesQueryOpts`'s own stricter check) used to silently fall
 * back to the default via `typeof opts.limit === "number" ? opts.limit :
 * 100` below — also silent-wrong. This is the single choke point BOTH
 * transports funnel through (`store.queryNotes` / `store.queryNotesPaged`
 * call this via `queryNotes`), so REST and MCP get identical validation
 * for free.
 */
function validateLimitOffset(opts: QueryOpts): void {
  if (opts.limit !== undefined) {
    if (typeof opts.limit !== "number" || !Number.isFinite(opts.limit) || !Number.isInteger(opts.limit) || opts.limit < 0) {
      throw new QueryError(
        `invalid limit: ${JSON.stringify(opts.limit)} — must be a non-negative integer (a negative LIMIT silently means "unlimited" in SQLite semantics, which is almost never what was intended). Omit for the default of 50.`,
        "INVALID_QUERY",
        {
          error_type: "invalid_query",
          field: "limit",
          got: opts.limit,
          hint: "pass a non-negative integer, or omit for the default",
        },
      );
    }
  }
  if (opts.offset !== undefined) {
    if (typeof opts.offset !== "number" || !Number.isFinite(opts.offset) || !Number.isInteger(opts.offset) || opts.offset < 0) {
      throw new QueryError(
        `invalid offset: ${JSON.stringify(opts.offset)} — must be a non-negative integer.`,
        "INVALID_QUERY",
        {
          error_type: "invalid_query",
          field: "offset",
          got: opts.offset,
          hint: "pass a non-negative integer, or omit for the default of 0",
        },
      );
    }
  }
}

/**
 * Validate an ISO-8601 date-filter value before it's bound into a SQL
 * comparison (vault#550). `n.created_at` / `n.updated_at` are TEXT columns
 * compared lexicographically; an unparseable value used to bind straight
 * through and silently match "nothing" or "everything" depending on how it
 * happened to sort against real ISO strings, rather than erroring. Applies
 * uniformly to BOTH `dateFilter` (bracket-style REST / MCP `date_filter`)
 * and the legacy `dateFrom`/`dateTo` shorthand (MCP `date_from`/`date_to`,
 * still supported) — both flow through this same function, so both get the
 * same loud validation from one place.
 */
function validateIsoDateValue(field: string, value: string): void {
  if (Number.isNaN(Date.parse(value))) {
    throw new QueryError(
      `invalid date value for "${field}": ${JSON.stringify(value)} — must be an ISO-8601 date/timestamp (e.g. "2026-07-09" or "2026-07-09T00:00:00.000Z").`,
      "INVALID_QUERY",
      {
        error_type: "invalid_query",
        field,
        got: value,
        hint: "pass an ISO-8601 date or timestamp",
      },
    );
  }
}

/**
 * Resolve a `date_filter` bound on the `updated_at` field to a millisecond
 * epoch, for comparison against the integer `n.updated_at_ms` mirror column
 * instead of the TEXT `n.updated_at` (vault#585 — the same TEXT-vs-ms class
 * of bug vault#586 closed for the cursor keyset: a non-canonical stored
 * timestamp — space-form, offset, no-`Z` — sorts/compares WRONG
 * lexicographically).
 *
 * Runs `validateIsoDateValue` first — same loud `INVALID_QUERY` contract a
 * caller already gets for a malformed bound — then converts with
 * `timestampToMs` (the UTC-correct parse `updated_at_ms` itself was
 * backfilled with). `timestampToMs` returning `null` here would mean the
 * bound matched `Date.parse`'s more permissive grammar (e.g. a non-ISO
 * locale string) but not `timestampToMs`'s stricter one — a defensive
 * fallback, not an expected path for any bound `validateIsoDateValue`'s own
 * error message advertises as valid ("2026-07-09" / full ISO timestamps).
 * Surfaces the SAME `INVALID_QUERY` shape rather than binding `NaN`.
 *
 * One deliberate tightening for `updated_at` only: an ISO *shorthand* bound
 * like `"2024"` or `"2024-06"` passes `Date.parse` (so `validateIsoDateValue`
 * accepted it, and on a canonical vault it compared correctly via lexicographic
 * prefix) but fails `timestampToMs`'s stricter `TIMESTAMP_RE`, so it now
 * returns `INVALID_QUERY` here — loud, not silent. `date_filter` on
 * `created_at` (no ms mirror) still accepts the shorthand; the asymmetry is
 * intentional (ambiguous precision on a range bound).
 */
function resolveUpdatedAtBoundMs(field: string, value: string): number {
  validateIsoDateValue(field, value);
  const ms = timestampToMs(value);
  if (ms === null) {
    throw new QueryError(
      `invalid date value for "${field}": ${JSON.stringify(value)} — must be an ISO-8601 date/timestamp (e.g. "2026-07-09" or "2026-07-09T00:00:00.000Z").`,
      "INVALID_QUERY",
      {
        error_type: "invalid_query",
        field,
        got: value,
        hint: "pass an ISO-8601 date or timestamp",
      },
    );
  }
  return ms;
}

/**
 * Build the shared WHERE-clause conditions + bound params for the filter
 * surface both `queryNotes` and `aggregateNotes` apply: tag membership
 * (include/exclude/presence), link/broken-link presence, id-set scoping,
 * exact path / path-prefix / extension, write-attribution, metadata
 * (operator + plain-equality), and date range. Does NOT include the
 * cursor-keyset predicate, ORDER BY, or LIMIT/OFFSET — those are
 * query-shape concerns specific to `queryNotes`'s paginated-list contract
 * and don't apply to an aggregate rollup (which spans every matching row,
 * not a page of them). Extracted so aggregation reuses the EXACT filter
 * semantics a normal query applies, rather than risking the two drifting
 * apart.
 */
export function buildFilterConditions(db: Database, opts: QueryOpts): { conditions: string[]; params: SQLQueryBindings[] } {
  const conditions: string[] = [];
  const params: SQLQueryBindings[] = [];

  // Include tags — "all" (default): must have ALL tags; "any": must have ANY tag.
  // The `_tagsExpanded` internal field carries per-input-tag descendant sets
  // when the tag-hierarchy resolver (see core/src/tag-hierarchy.ts) has
  // expanded the input — `tags: ["manual"]` becomes the set
  // `{manual, voice, text, ...}` per declared `_tags/*` config notes. Falls
  // back to `[opts.tags[i]]` (single-element set) when no expansion is set,
  // preserving the original semantics.
  //
  // Membership is expressed as a SEMIJOIN (`n.id IN (SELECT note_id ...)`),
  // not a `JOIN note_tags`. A JOIN multiplies rows when a note carries
  // several matching tags, which forced `SELECT DISTINCT n.*` — and that
  // DISTINCT materialized every candidate's FULL row (content included)
  // into a temp B-tree before LIMIT could apply, making large-tag queries
  // cost O(candidates × row size) regardless of limit. The IN-subquery
  // rides idx_note_tags_tag, produces each note id at most once, and lets
  // the whole query drop DISTINCT. See the 2026-06-10 perf measurements.
  // Positions in `conditions` of the tag-membership clauses, so they can be re-shaped once we know whether an
  // indexed metadata equality will drive the query (see the end of the metadata block).
  const tagClauses: number[] = [];
  const typeClauses: number[] = [];

  // Schema 34 (T-643): `types` filter matches ANY of the listed types (expanding subtypes & `a/...` prefixes) against `record_types`.
  if (opts.types && opts.types.length > 0) {
    const typeSets: string[][] = (opts as QueryOpts & { _typesExpanded?: string[][] })._typesExpanded
      ?? expandTypeQuerySets(db, opts.types);
    const flat = Array.from(new Set(typeSets.flat()));
    if (flat.length > 0) {
      typeClauses.push(conditions.length);
      conditions.push(`n.id IN (SELECT note_id FROM record_types WHERE type_name IN ${IN_VIA_JSON_EACH})`);
      params.push(jsonEachParam(flat));
    }
  }

  // Schema 34 (T-643): `excludeTypes` excludes records carrying any listed type or `a/...` prefix (e.g. `parachute` excludes all built-ins).
  if (opts.excludeTypes && opts.excludeTypes.length > 0) {
    const excluded = expandTypePrefixNames(db, opts.excludeTypes);
    if (excluded.length > 0) {
      conditions.push(`NOT EXISTS (SELECT 1 FROM record_types ex WHERE ex.note_id = n.id AND ex.type_name IN ${IN_VIA_JSON_EACH})`);
      params.push(jsonEachParam(excluded));
    }
  }

  // Schema 34 (§5.2): unnamed queries leave out records carrying hidden types (`types.hidden = 1`).
  if (opts.excludeHiddenTypes === true) {
    conditions.push(`NOT EXISTS (SELECT 1 FROM record_types ht JOIN types ty ON ty.name = ht.type_name WHERE ht.note_id = n.id AND ty.hidden = 1)`);
  }

  const tagSourceTable = opts.plainTagsOnly ? "note_tags" : "record_names";
  const tagSourceCol = opts.plainTagsOnly ? "tag_name" : "name";

  if (opts.tags && opts.tags.length > 0) {
    const tagSets: string[][] = (opts as QueryOpts & { _tagsExpanded?: string[][] })._tagsExpanded
      ?? opts.tags.map((t) => [stripTagHash(t)]);
    const match = opts.tagMatch ?? "all";
    if (match === "any") {
      const flat = Array.from(new Set(tagSets.flat()));
      if (flat.length > 0) {
        tagClauses.push(conditions.length);
        conditions.push(`n.id IN (SELECT note_id FROM ${tagSourceTable} WHERE ${tagSourceCol} IN ${IN_VIA_JSON_EACH})`);
        params.push(jsonEachParam(flat));
      }
    } else {
      for (const set of tagSets) {
        if (!set || set.length === 0) continue;
        tagClauses.push(conditions.length);
        conditions.push(`n.id IN (SELECT note_id FROM ${tagSourceTable} WHERE ${tagSourceCol} IN ${IN_VIA_JSON_EACH})`);
        params.push(jsonEachParam(set));
      }
    }
  }

  // Exclude tags — checks `record_names` (so excluding a tag or type works on both doors; `parachute` covers `parachute/*`).
  if (opts.excludeTags && opts.excludeTags.length > 0) {
    for (const rawTag of opts.excludeTags) {
      const tag = stripTagHash(rawTag);
      if (tag === "") continue;
      if (tag === "parachute") {
        const allBuiltins = expandTypePrefixNames(db, ["parachute"]);
        conditions.push(`NOT EXISTS (SELECT 1 FROM record_types ex WHERE ex.note_id = n.id AND ex.type_name IN ${IN_VIA_JSON_EACH})`);
        params.push(jsonEachParam(allBuiltins));
      } else {
        conditions.push(`NOT EXISTS (SELECT 1 FROM record_names ex WHERE ex.note_id = n.id AND ex.name = ?)`);
        params.push(tag);
      }
    }
  }

  // Presence: has_tags. When specific tags were already supplied, skip.
  const filterByTags = Boolean(opts.tags && opts.tags.length > 0);
  if (opts.hasTags !== undefined && !filterByTags) {
    conditions.push(
      opts.hasTags
        ? `EXISTS (SELECT 1 FROM ${tagSourceTable} ht WHERE ht.note_id = n.id)`
        : `NOT EXISTS (SELECT 1 FROM ${tagSourceTable} ht WHERE ht.note_id = n.id)`,
    );
  }

  // Presence: has_links (either direction counts). A link between records is a bound row (schema 35).
  if (opts.hasLinks !== undefined) {
    const has = `(EXISTS (SELECT 1 FROM links hl WHERE hl.source_id = n.id AND hl.target_id IS NOT NULL)
      OR EXISTS (SELECT 1 FROM links hl WHERE hl.target_id = n.id))`;
    conditions.push(opts.hasLinks ? has : `NOT ${has}`);
  }

  // Presence: has_broken_links (vault#555) — an outbound link whose words match no record (missing) or whose record
  // was deleted (orphaned). Schema 35 keeps both as rows of `links`.
  if (opts.hasBrokenLinks !== undefined) {
    const has = `EXISTS (SELECT 1 FROM links ubl WHERE ubl.source_id = n.id AND ubl.state IN ('missing', 'orphaned'))`;
    conditions.push(opts.hasBrokenLinks ? has : `NOT ${has}`);
  }

  // T-655 Phase 2: reverse lookup of a link out, by its URI as written (the `links_ext` index).
  if (opts.linksOutTo !== undefined) {
    conditions.push(`n.id IN (SELECT lx.source_id FROM links lx WHERE lx.state = 'external' AND lx.text_key = ?)`);
    params.push(opts.linksOutTo.trim());
  }

  // Presence: has_ambiguous_links (vault#581) — an outbound link whose words match two or more records.
  if (opts.hasAmbiguousLinks !== undefined) {
    const has = `EXISTS (SELECT 1 FROM links ual WHERE ual.source_id = n.id AND ual.state = 'ambiguous')`;
    conditions.push(opts.hasAmbiguousLinks ? has : `NOT ${has}`);
  }

  // ID set filter — used by `near` to push neighborhood scoping into SQL so
  // that LIMIT applies to the neighborhood, not the whole notes table.
  if (opts.ids !== undefined) {
    if (opts.ids.length === 0) {
      // Caller asked for "in this empty set" — no rows match. Short-circuit
      // with an always-false condition; building `IN ()` would be a SQL error.
      conditions.push("0 = 1");
    } else {
      // Bind the id-set as ONE json_each param, not one `?` per id: this IN is
      // embedded in a paginated statement (shared ORDER BY / LIMIT / OFFSET),
      // so it can't be chunked, and `near` neighborhoods routinely exceed the
      // DO 100-bound-param cap. json_each keeps the whole set at a single
      // bound param. See sql-in.ts.
      conditions.push(`n.id IN ${IN_VIA_JSON_EACH}`);
      params.push(jsonEachParam(opts.ids));
    }
  }

  // Exact path match (case-insensitive)
  if (opts.path) {
    conditions.push("n.path = ? COLLATE NOCASE");
    params.push(opts.path);
  }

  // Path prefix: a literal, ASCII-case-insensitive prefix match (what
  // `LIKE escaped(prefix) || '%'` used to do; `%`/`_` in the prefix are
  // literal, vault#659). Not LIKE: Durable Object SQLite refuses a LIKE
  // pattern over 50 bytes, so a long folder filter returned 500 on cloud.
  // `instr(..) = 1` binds the prefix once (DO also caps a statement at 100
  // bound params, and `exclude_path_prefix` is repeatable).
  if (opts.pathPrefix) {
    conditions.push("instr(lower(n.path), lower(?)) = 1");
    params.push(opts.pathPrefix);
  }

  // Path-prefix exclusion (vault#628). Mirrors `pathPrefix` matching. NULL
  // paths are kept — they are not under the prefix. Repeatable: a note
  // matching ANY listed prefix is dropped.
  if (opts.excludePathPrefix && opts.excludePathPrefix.length > 0) {
    for (const prefix of opts.excludePathPrefix) {
      if (typeof prefix !== "string" || prefix.length === 0) continue;
      conditions.push("(n.path IS NULL OR instr(lower(n.path), lower(?)) != 1)");
      params.push(prefix);
    }
  }

  // Extension filter (vault#328). Single string → exact match; array → IN
  // clause. Compared lower-case so a caller passing "CSV" still hits rows
  // stored as "csv". An empty array is a no-op (no filter applied) rather
  // than a "no rows match" short-circuit — matches the spirit of the
  // existing `tags: []` behavior.
  if (opts.extension !== undefined) {
    const exts = Array.isArray(opts.extension) ? opts.extension : [opts.extension];
    const cleaned = exts
      .filter((e): e is string => typeof e === "string" && e.length > 0)
      .map((e) => e.toLowerCase());
    if (cleaned.length === 1) {
      conditions.push("LOWER(n.extension) = ?");
      params.push(cleaned[0]!);
    } else if (cleaned.length > 1) {
      const placeholders = cleaned.map(() => "?").join(", ");
      conditions.push(`LOWER(n.extension) IN (${placeholders})`);
      params.push(...cleaned);
    }
  }

  // Write-attribution filters (vault#298). Exact match on the indexed
  // attribution columns. Each rides its own B-tree (idx_notes_<col>), so
  // "everything Mathilda wrote" / "everything via the meeting-ingest surface"
  // is a seek, not a scan. NULL columns never match a non-null filter value
  // (SQL `=` is unknown against NULL), so legacy/unattributed rows are
  // correctly excluded from an attribution query.
  if (opts.createdBy !== undefined) {
    conditions.push("n.created_by = ?");
    params.push(opts.createdBy);
  }
  if (opts.lastUpdatedBy !== undefined) {
    conditions.push("n.last_updated_by = ?");
    params.push(opts.lastUpdatedBy);
  }
  if (opts.createdVia !== undefined) {
    conditions.push("n.created_via = ?");
    params.push(opts.createdVia);
  }
  if (opts.lastUpdatedVia !== undefined) {
    conditions.push("n.last_updated_via = ?");
    params.push(opts.lastUpdatedVia);
  }

  // Metadata filters — operator objects route through the indexed generated
  // column (fast, loud errors on non-indexed fields); primitives are an exact
  // match on the JSON, bound by type (buildPlainEqualityClause).
  //
  // Plain-equality fast path (2026-06-10 perf measurements): when the field
  // happens to be indexed, a plain `{field: value}` equality used to pay the
  // same full-table json_extract scan as a non-indexed field — 280× slower
  // than the operator form `{field: {eq: value}}` ON THE SAME column. We now
  // prepend an indexed-prefilter conjunct (`"meta_<field>" IN (...)`) so the
  // B-tree narrows the candidates, while KEEPING the original json_extract
  // clause as a residual predicate. The conjunction is result-identical to
  // the scan by construction: any row the scan matches also satisfies the
  // prefilter (the generated column is the same json_extract under the
  // column's type affinity), and rows where the affinity-converted column
  // matches but the raw extraction doesn't (e.g. JSON number 5 vs query
  // string "5") are excluded by the residual — exactly as the scan excluded
  // them. Pinned by query-plain-eq-routing.test.ts.
  // Set when an indexed column is matched by equality (`eq`, `in`, or the plain-equality prefilter below):
  // SQLite then drives the query from that column's B-tree.
  let indexedEqualityDriver = false;
  if (opts.metadata) {
    for (const [key, value] of Object.entries(opts.metadata)) {
      if (isOperatorObject(value)) {
        const indexedField = getIndexedField(db, key);
        const ops = value as Record<string, unknown>;
        if (!indexedField) {
          // 0.9.2: a field that isn't indexed is scanned, not refused; the
          // caller learns it scanned from `collectScanWarnings`.
          const { sql, params: opParams } = buildScanClause(key, ops, scanAffinityFor(db, key));
          conditions.push(sql);
          params.push(...opParams);
          continue;
        }
        if (ops.eq !== undefined && ops.eq !== null) indexedEqualityDriver = true;
        if (Array.isArray(ops.in) && ops.in.length > 0) indexedEqualityDriver = true;
        const { sql, params: opParams } = buildOperatorClause(
          key,
          ops,
          indexedField.sqliteType,
        );
        conditions.push(sql);
        params.push(...opParams);
      } else {
        const eq = buildPlainEqualityClause(key, value);
        // `getIndexedField` returning a row proves `key` was validated by
        // FIELD_NAME_RE at declaration time, so interpolating the column
        // name is safe — same justification as buildOperatorClause.
        if (eq.indexProbes && getIndexedField(db, key)) {
          indexedEqualityDriver = true;
          const slots = eq.indexProbes.map(() => "?").join(", ");
          conditions.push(`("meta_${key}" IN (${slots}) AND ${eq.sql})`);
          params.push(...eq.indexProbes, ...eq.params);
        } else {
          conditions.push(eq.sql);
          params.push(...eq.params);
        }
      }
    }
  }

  // Tag membership beside an indexed equality (T-412). `n.id IN (SELECT note_id ...)` is the right shape when the
  // tag drives the query: SQLite walks the tag's ids. But when an indexed equality drives it, SQLite keeps the IN
  // as a membership test and first lists every note under the tag, so "reactions of player X" read every reaction
  // (4,200 rows on the Taste Arcade test, against 44 by field and path prefix). A correlated EXISTS is one probe of
  // idx_note_tags_note per candidate instead. Same notes either way: both say "has a tag in this set".
  if (indexedEqualityDriver) {
    for (const i of tagClauses) {
      conditions[i] = `EXISTS (SELECT 1 FROM ${tagSourceTable} tg WHERE tg.note_id = n.id AND tg.${tagSourceCol} IN ${IN_VIA_JSON_EACH})`;
    }
    for (const i of typeClauses) {
      conditions[i] = `EXISTS (SELECT 1 FROM record_types rt WHERE rt.note_id = n.id AND rt.type_name IN ${IN_VIA_JSON_EACH})`;
    }
  }

  // Date range. Two accepted shapes:
  //   - Legacy `dateFrom` / `dateTo` — always filters on `n.created_at`
  //     (vault ingestion time).
  //   - Generalized `dateFilter: { field, from, to }` — filters on the
  //     named field. `created_at` (default) and `updated_at` map to the
  //     real columns on `notes`; any other field must be declared
  //     `indexed: true` so the SQL targets a real B-tree index. The two
  //     shapes are mutually exclusive — the combination would silently
  //     AND, which would be surprising.
  //
  // `updated_at` enables incremental-rebuild flows (vault#285 1.5): an
  // SSG or syncer asks "what changed since my last build" via
  // `dateFilter: { field: "updated_at", from: lastBuildISO }`. There's
  // no B-tree on `updated_at` today; a sequential scan is acceptable up
  // to ~tens of thousands of notes. Add an index if the scan ever shows
  // up in a real workload.
  const hasLegacyDate = opts.dateFrom !== undefined || opts.dateTo !== undefined;
  const hasDateFilter = opts.dateFilter !== undefined;
  if (hasLegacyDate && hasDateFilter) {
    throw new QueryError(
      `cannot combine top-level date_from/date_to with date_filter — pass one or the other`,
      "INVALID_QUERY",
    );
  }
  if (hasDateFilter) {
    const filter = opts.dateFilter!;
    const field = filter.field ?? "created_at";
    let column: string;
    // vault#585: `updated_at` compares against the integer `updated_at_ms`
    // mirror (vault#586), not the TEXT `n.updated_at` — a TEXT compare
    // mis-filters non-canonical rows (space-form / offset / no-`Z`) the same
    // way the pre-v26 cursor keyset did. `created_at` has no ms mirror and
    // stays a TEXT compare (out of scope — tracked separately, see vault#585
    // follow-up note in the fix PR).
    const isUpdatedAt = field === "updated_at";
    if (field === "created_at") {
      column = "n.created_at";
    } else if (isUpdatedAt) {
      column = "n.updated_at_ms";
    } else {
      // An indexed field compares on its column; any other field is scanned
      // as text (dates are ISO-8601 text), with the same `scan` warning as
      // `metadata` operators and `orderBy`.
      column = getIndexedField(db, field) ? `"meta_${field}"` : `CAST(${scanValueSql(field)} AS TEXT)`;
    }
    if (filter.from !== undefined) {
      const label = field === "created_at" ? "date_filter.from" : `date_filter.from (${field})`;
      conditions.push(`${column} >= ?`);
      if (isUpdatedAt) {
        params.push(resolveUpdatedAtBoundMs(label, filter.from));
      } else {
        validateIsoDateValue(label, filter.from);
        params.push(filter.from);
      }
    }
    if (filter.to !== undefined) {
      const label = field === "created_at" ? "date_filter.to" : `date_filter.to (${field})`;
      conditions.push(`${column} < ?`);
      if (isUpdatedAt) {
        params.push(resolveUpdatedAtBoundMs(label, filter.to));
      } else {
        validateIsoDateValue(label, filter.to);
        params.push(filter.to);
      }
    }
  } else if (hasLegacyDate) {
    if (opts.dateFrom) {
      validateIsoDateValue("date_from", opts.dateFrom);
      conditions.push("n.created_at >= ?");
      params.push(opts.dateFrom);
    }
    if (opts.dateTo) {
      validateIsoDateValue("date_to", opts.dateTo);
      conditions.push("n.created_at < ?");
      params.push(opts.dateTo);
    }
  }

  return { conditions, params };
}

function resolveQueryOrderBy(db: Database, opts: QueryOpts, cursorMode: boolean): string {
  const direction = opts.sort === "desc" ? "DESC" : "ASC";
  if (cursorMode) {
    // Cursor mode forces a deterministic keyset order on the integer
    // `updated_at_ms` column (vault#586), matching the boundary predicate
    // above and the `idx_notes_updated_ms` index. `id` is the tiebreaker —
    // without it, two notes sharing an `updated_at_ms` would be at the mercy
    // of SQLite's row order and the next page could miss or duplicate one.
    return "n.updated_at_ms ASC, n.id ASC";
  }
  if (opts.orderBy === "updated_at") {
    // `updated_at` is a pseudo-field like `link_count` below — it's a native
    // notes column, not a declared-indexed metadata field, so it bypasses
    // `requireIndexedField` (vault#585). Prior to this, `order_by:
    // "updated_at"` always 400'd FIELD_NOT_INDEXED (a documented, intentional
    // reject — see the 2026-06 MCP-tool-description-audit CHANGELOG entry);
    // it never silently sorted on the TEXT column. Ordering on the integer
    // `updated_at_ms` mirror (vault#586) from the start means this new
    // capability is UTC-correct on day one — no TEXT-lexicographic pass ever
    // shipped for it. `id` is the explicit tiebreak for stable ordering when
    // two notes share a millisecond, matching the cursor keyset's tiebreak.
    return `n.updated_at_ms ${direction}, n.id ${direction}`;
  }
  if (opts.orderBy === "created_at") {
    // 0.9.2: `created_at` names the notes column (it used to be refused as a
    // field that isn't indexed; a metadata key of that name would shadow
    // nothing useful), so it is the default order made explicit.
    return `n.created_at ${direction}, n.id ${direction}`;
  }
  if (opts.orderBy === "link_count") {
    // `link_count` is a pseudo-field — like `created_at`/`updated_at` in the
    // dateFilter block above, it bypasses `requireIndexedField` (it's not a
    // metadata column). Sort by link DEGREE using the SAME directional-sum
    // definition as the `linkCount` response field (see `getLinkCounts` in
    // links.ts): two correlated COUNT subqueries summed. This MUST stay a
    // sum of two directional counts — a single
    // `COUNT(*) ... WHERE source_id=n.id OR target_id=n.id` would count a
    // self-loop ONCE (degree 1) and DIVERGE from the field's degree-2. Both
    // subqueries ride the existing `idx_links_source` / `idx_links_target`
    // B-trees. `created_at` stays the stable tiebreaker.
    //
    // Always the both-directions degree — inbound-only ordering is a future
    // extension and is not built here.
    //
    // Perf caveat: these are correlated subqueries, evaluated once per
    // candidate row. At small-to-moderate vault sizes (tens of thousands of
    // notes) that's fine — each subquery is an O(log n) index probe. At very
    // large vault sizes the per-row scan cost grows; the upgrade path is a
    // maintained `link_count` counter column on `notes`, incremented in
    // `createLink` and decremented in `deleteLink`, then ordered directly.
    // NOT built now — flagged so a future contributor sees the lever.
    return (
      `((SELECT COUNT(DISTINCT target_id || char(0) || relationship) FROM links WHERE source_id = n.id AND target_id IS NOT NULL) ` +
      `+ (SELECT COUNT(DISTINCT source_id || char(0) || relationship) FROM links WHERE target_id = n.id)) ${direction}, ` +
      `n.created_at ${direction}, n.id ${direction}`
    );
  }
  if (opts.orderBy) {
    // An indexed `orderBy` came from indexed_fields (validated on
    // declaration), so the column name is safe to interpolate. Any other
    // field sorts on a scan key with the indexed column's conversions
    // (`scanOrderSql`; the caller gets a `scan` warning). Append created_at
    // as a stable tiebreaker so two rows with the same value have a
    // deterministic order.
    const key = getIndexedField(db, opts.orderBy)
      ? `"meta_${opts.orderBy}"`
      : scanOrderSql(opts.orderBy, scanAffinityFor(db, opts.orderBy));
    return `${key} ${direction}, n.created_at ${direction}, n.id ${direction}`;
  }
  // id tiebreaker: same-millisecond inserts get deterministic relative
  // order — load-bearing now that the two-phase page fetch makes
  // pagination ordering the contract (#485 review nit).
  return `n.created_at ${direction}, n.id ${direction}`;
}

/**
 * Optional SQL visibility filter for {@link listMatchingNoteIds}:
 * - `tagFilter`: when defined, only notes carrying at least one name in this
 *   list (in `record_names`) match; an empty array matches nothing.
 * - `excludeTags`: notes carrying any name in this list (in `record_names`)
 *   are excluded (private tags, withheld skills).
 */
export interface NoteIdVisibility {
  tagFilter?: string[];
  excludeTags?: string[];
  /** When defined, only notes in one of these folders match (folders.ts). */
  folders?: readonly string[];
}

/**
 * Lightweight ids-only query (T-700 Pass 2 PR K-4): returns matching note IDs
 * using the exact same filter + ordering semantics as {@link queryNotes}, but
 * NEVER selects `n.content` or hydrates `Note` rows.
 *
 * Used by `core/src/live/` to:
 *   1. seed `heldIds` for narrowed (tag-scoped / skills-pinned) `snapshot=none`
 *      subscriptions without reading note bodies;
 *   2. re-seed held IDs on Parachute Cloud Durable Object hibernation wake;
 *   3. cap narrowed `snapshot=full` reads at `MAX_FULL_SNAPSHOT_RECORDS + 1`
 *      before fetching full rows.
 *
 * Unlike `queryNotes`, when `opts.limit` is omitted every matching ID is
 * returned (no implicit 100-row cap).
 */
export function listMatchingNoteIds(
  db: Database,
  opts: QueryOpts,
  visibility?: NoteIdVisibility,
): string[] {
  validateLimitOffset(opts);
  if (visibility?.tagFilter !== undefined && visibility.tagFilter.length === 0) {
    return [];
  }
  const { conditions, params } = buildFilterConditions(db, opts);

  if (visibility?.tagFilter !== undefined) {
    conditions.push(`EXISTS (SELECT 1 FROM record_names vt WHERE vt.note_id = n.id AND vt.name IN ${IN_VIA_JSON_EACH})`);
    params.push(jsonEachParam(visibility.tagFilter));
  }
  if (visibility?.excludeTags && visibility.excludeTags.length > 0) {
    conditions.push(`NOT EXISTS (SELECT 1 FROM record_names vd WHERE vd.note_id = n.id AND vd.name IN ${IN_VIA_JSON_EACH})`);
    params.push(jsonEachParam(visibility.excludeTags));
  }
  if (visibility?.folders) {
    conditions.push(inFoldersSql("n.path"));
    params.push(foldersParam(visibility.folders));
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  const orderBy = resolveQueryOrderBy(db, opts, false);

  let sql = `SELECT n.id FROM notes n ${whereClause} ORDER BY ${orderBy}`;
  if (typeof opts.limit === "number") {
    sql += ` LIMIT ? OFFSET ?`;
    params.push(opts.limit, typeof opts.offset === "number" ? opts.offset : 0);
  } else if (typeof opts.offset === "number" && opts.offset > 0) {
    sql += ` LIMIT -1 OFFSET ?`;
    params.push(opts.offset);
  }

  const rows = db.prepare(sql).all(...params) as { id: string }[];
  return rows.map((r) => r.id);
}

/**
 * `_outUpdatedAtMs` (internal, vault#586) — when supplied, the phase-1 page
 * query writes each returned id's integer `updated_at_ms` keyset key into it.
 * Only `queryNotesPaged` passes it, to derive the cursor watermark from the
 * SAME statement that determined page membership + order (one consistent
 * snapshot — see the call site). Ordinary callers omit it and are unaffected;
 * it never touches the returned `Note` shape.
 */
export function queryNotes(db: Database, opts: QueryOpts, _outUpdatedAtMs?: Map<string, number>): Note[] {
  validateLimitOffset(opts);
  const { conditions, params } = buildFilterConditions(db, opts);

  // ---- Cursor predicate (vault#313; keyset column vault#586) ----
  //
  // Cursor mode is keyed on PRESENCE of `opts.cursor`, not truthiness
  // (vault#550 bootstrap fix). `cursor: ""` is the bootstrap call — "I want
  // to paginate, I don't have a watermark yet" — and must still force the
  // keyset ORDER BY below so the FIRST page is taken in the same order
  // subsequent pages will be. `opts.cursor === undefined` is the only way
  // to opt OUT of cursor mode entirely (the legacy flat-array shape).
  // Before this fix, `if (opts.cursor)` treated an empty string exactly
  // like "no cursor" — the caller's bootstrap intent silently vanished and
  // the first page came back in `created_at` order instead of the
  // keyset order the SECOND page (a real cursor) would use,
  // so naive "did I see this note already" comparisons could skip or
  // duplicate rows across the boundary.
  //
  // The keyset orders on the integer `n.updated_at_ms` column (vault#586),
  // NOT the TEXT `n.updated_at`. That column is the single source of truth
  // for cursor ordering: walk-order, the boundary predicate below, and the
  // watermark in `queryNotesPaged` all read the SAME integer, so they can't
  // diverge the way three separate readings of `updated_at` did on
  // aged/imported vaults whose timestamps aren't canonical `.toISOString()`
  // (space-form / offset / no-`Z`) — under which TEXT-lex order, an ISO
  // boundary string, and a `Date.parse` watermark disagreed and silently
  // skipped or re-delivered rows.
  //
  // When a REAL (non-empty) cursor is present, decode it, verify its
  // query_hash matches the current query, and add a keyset predicate of
  // the form:
  //
  //   (updated_at_ms > last_updated_at)
  //     OR (updated_at_ms = last_updated_at AND id > last_id)
  //
  // The cursor payload's `last_updated_at` is ALREADY a millisecond epoch
  // (see cursor.ts) — the same units as the column — so it binds directly
  // with no ISO round-trip. This is also why existing client cursors keep
  // working unchanged across the upgrade: the encoded watermark was always
  // ms. The cursor forces ORDER BY n.updated_at_ms ASC, n.id ASC so the
  // watermark math is sound — paginating by update time while ordering by
  // created_at would skip rows whose update differs from their creation.
  // `orderBy` and `sort: "desc"` are mutually exclusive with cursor mode (a
  // "since last checked" loop wants ascending update order, full stop); we
  // reject with INVALID_QUERY so callers don't silently get a broken
  // iteration.
  const cursorMode = opts.cursor !== undefined;
  let cursorPayload: CursorPayload | null = null;
  if (cursorMode) {
    if (opts.orderBy) {
      throw new QueryError(
        `cursor and order_by are mutually exclusive — cursor pagination forces order by updated_at`,
        "INVALID_QUERY",
      );
    }
    if (opts.sort === "desc") {
      throw new QueryError(
        `cursor pagination requires ascending sort by updated_at — descending sort with a cursor would skip newly-written rows`,
        "INVALID_QUERY",
      );
    }
    if (opts.cursor !== "") {
      cursorPayload = decodeCursor(opts.cursor!);
      const expectedHash = computeQueryHash(toQueryHashInputs(opts));
      if (cursorPayload.query_hash !== expectedHash) {
        throw new CursorError(
          `cursor was minted for a different query — drop the cursor and restart iteration`,
          "cursor_query_mismatch",
        );
      }
      // The cursor's `last_updated_at` is a millisecond epoch (cursor.ts) —
      // the SAME units as the integer `n.updated_at_ms` column — so it binds
      // straight into the keyset predicate with no ISO round-trip. Ordering
      // and boundary now read one numeric column, so heterogeneous /
      // non-canonical `updated_at` TEXT (space-form, offset, no-`Z`) can no
      // longer make the walk and the watermark disagree.
      const cursorMs = cursorPayload.last_updated_at;
      conditions.push(
        "(n.updated_at_ms > ? OR (n.updated_at_ms = ? AND n.id > ?))",
      );
      params.push(cursorMs, cursorMs, cursorPayload.last_id);
    }
    // else: bootstrap call (`cursor === ""`) — no watermark yet, no
    // predicate to add, but the ORDER BY below still switches to the
    // keyset order so this first page is consistent with every page after
    // it.
  }

  const orderBy = resolveQueryOrderBy(db, opts, cursorMode);
  const limit = typeof opts.limit === "number" ? opts.limit : 100;
  const offset = typeof opts.offset === "number" ? opts.offset : 0;

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

  // Two-phase "deferred join" page fetch (2026-06-10 perf measurements).
  //
  // Phase 1 selects ONLY `n.id` — the ORDER BY temp B-tree (when one is
  // needed) holds narrow id/sort-key entries instead of full note rows, so
  // sort/materialization cost no longer scales with content size. With the
  // tag semijoin above there is no row multiplication, so no DISTINCT.
  //
  // Phase 2 fetches full rows for just the page (≤ limit ids) and re-orders
  // to the phase-1 order; tags are hydrated in ONE batched query instead of
  // one query per returned note.
  // Phase 1 also selects `n.updated_at_ms` (vault#586) so a paging caller can
  // read the keyset key from the SAME statement that applied the keyset order
  // — the watermark then comes from one consistent snapshot, immune to a
  // cross-process writer bumping a page row's ms between two separate reads.
  const idSql = `
    SELECT n.id, n.updated_at_ms FROM notes n
    ${whereClause}
    ORDER BY ${orderBy}
    LIMIT ? OFFSET ?
  `;
  params.push(limit, offset);

  const idRows = db.prepare(idSql).all(...params) as { id: string; updated_at_ms: number | null }[];
  if (_outUpdatedAtMs) {
    for (const r of idRows) {
      if (r.updated_at_ms !== null && r.updated_at_ms !== undefined) {
        _outUpdatedAtMs.set(r.id, r.updated_at_ms);
      }
    }
  }
  return fetchNotesByIdsOrdered(db, idRows.map((r) => r.id));
}

/**
 * Aggregation / rollup query (top new-feature ask from a UX round — see
 * `QueryOpts.aggregate` / `AggregateSpec` in types.ts). Applies the SAME
 * filter surface `queryNotes` does — via the shared `buildFilterConditions`:
 * tags, exclude-tags, presence filters, `ids`, path/extension, write-
 * attribution, metadata, date range — BEFORE grouping, so aggregating over a
 * filtered query rolls up exactly the notes that query would have listed.
 *
 * Tag-scope is NOT enforced here — core stays scope-unaware, same division
 * every other core query surface keeps. A tag-scoped caller narrows via
 * `opts.ids` to a pre-computed visible-note-id set (see `src/mcp-tools.ts`'s
 * `aggregateVisibility` wiring for MCP and `src/routes.ts`'s REST aggregate
 * branch — both filter to visible notes FIRST, then pass the resulting ids
 * in here, exactly like a normal query's `near` neighborhood scoping does).
 *
 * `group_by: "tag"` groups by tag MEMBERSHIP, not partition: implemented as
 * a JOIN against `note_tags`, so a note carrying N of the tags present in
 * the filtered result set contributes to N separate group rows (the
 * existing filter conditions, which reference `n.*`, compose unchanged
 * against the join). `group_by: "folder"` groups by the first part of the
 * note's path (a note outside any folder is the null group; "House" and
 * "house" are one group); with a `pathPrefix` ending in "/", by the folder
 * one step below that folder, named in full (a note right in it is null). Any other `group_by` value must be a declared
 * `indexed: true` metadata field — reuses `requireIndexedField`, the same
 * FIELD_NOT_INDEXED contract `metadata` operator queries and `order_by`
 * use — and groups by its generated `meta_<field>` column.
 *
 * `op: "sum"` requires `field` — another indexed field whose declared
 * storage type is `INTEGER` (the only indexable numeric shape; a bare
 * `type: "number"` schema field is never indexed — see
 * `indexed-fields.ts`'s `TYPE_MAP` — and a `TEXT`-backed field can't be
 * summed). `op: "count"` ignores `field`.
 *
 * `op: "count"` with no `group_by` (vault#626) is the filtered total: one
 * row `[{group: null, value: N}]` so list parsers keep a single shape.
 * `op: "sum"` still requires `group_by`. An empty match set still returns
 * that one row with `value: 0`, never `[]`.
 *
 * A note whose group_by value is absent/null collects into one
 * `{group: null, ...}` row — standard SQL `GROUP BY` behavior, not silently
 * dropped.
 */
export function aggregateNotes(db: Database, opts: QueryOpts): AggregateRow[] {
  const spec = opts.aggregate;
  if (!spec) {
    throw new QueryError(
      `aggregateNotes requires opts.aggregate`,
      "INVALID_QUERY",
      {
        error_type: "invalid_query",
        field: "aggregate",
        hint: `pass { op, group_by? } — op is "count" or "sum"; group_by is an indexed metadata field or "tag" (required for sum, optional for count)`,
      },
    );
  }
  if (spec.op !== "count" && spec.op !== "sum") {
    throw new QueryError(
      `invalid aggregate.op: ${JSON.stringify(spec.op)} — must be "count" or "sum"`,
      "INVALID_QUERY",
      { error_type: "invalid_query", field: "aggregate.op", got: spec.op, hint: `pass "count" or "sum"` },
    );
  }
  const ungroupedCount = spec.op === "count" && spec.group_by === undefined;
  if (!ungroupedCount && (typeof spec.group_by !== "string" || spec.group_by.length === 0)) {
    throw new QueryError(
      spec.op === "sum"
        ? `aggregate.group_by is required when aggregate.op is "sum" — an indexed metadata field name, or "tag"`
        : `aggregate.group_by is required — an indexed metadata field name, or "tag"`,
      "INVALID_QUERY",
      {
        error_type: "invalid_query",
        field: "aggregate.group_by",
        got: spec.group_by,
        hint: spec.op === "count"
          ? `omit group_by for a filtered total, or pass an indexed metadata field name / "tag"`
          : `pass an indexed metadata field name, or "tag"`,
      },
    );
  }
  if (spec.op === "sum" && (typeof spec.field !== "string" || spec.field.length === 0)) {
    throw new QueryError(
      `aggregate.field is required when aggregate.op is "sum"`,
      "INVALID_QUERY",
      {
        error_type: "invalid_query",
        field: "aggregate.field",
        hint: "pass the indexed numeric metadata field to sum",
      },
    );
  }

  assertNoAggregateScan(db, opts);
  const { conditions, params } = buildFilterConditions(db, opts);
  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

  if (ungroupedCount) {
    const row = db.prepare(
      `SELECT COUNT(*) AS value FROM notes n ${whereClause}`,
    ).get(...params) as { value: number | null } | null;
    return [{ group: null, value: row?.value ?? 0 }];
  }

  const groupByTag = spec.group_by === "tag";
  const groupByType = groupsByTypeName(db, spec.group_by);
  const groupByFolder = spec.group_by === "folder";
  let groupExpr: string;
  let keyExpr: string | null = null;
  let fromClause: string;
  if (groupByTag) {
    if (opts.plainTagsOnly) {
      groupExpr = "nt.tag_name";
      fromClause = "FROM notes n JOIN note_tags nt ON nt.note_id = n.id";
    } else {
      groupExpr = "rn.name";
      fromClause = "FROM notes n JOIN record_names rn ON rn.note_id = n.id";
    }
  } else if (groupByType) {
    groupExpr = "rt.type_name";
    fromClause = "FROM notes n JOIN record_types rt ON rt.note_id = n.id";
  } else if (groupByFolder) {
    // The first part of a note's path ("House/Paint/Kitchen" → "House"). A note with no folder (no "/" past its first
    // character, or no path) collects into the null group. Folders match without regard to case, as `path_prefix`
    // does: "house" and "House" are one group, named as one of its notes spells it.
    // Under a folder (`path_prefix` ending in "/", T-476): the folder one step below it, named in full
    // ("Notion/Wren's notes/Meetings" under "Notion/Wren's notes/"); a note right in it is the null group. The prefix's
    // length is in code points, as SQLite's substr counts them; it is a number, so it is written into the statement.
    const under = opts.pathPrefix && opts.pathPrefix.endsWith("/") ? [...opts.pathPrefix].length : 0;
    const top = under
      ? `CASE WHEN instr(substr(n.path, ${under + 1}), '/') > 1 THEN substr(n.path, 1, ${under} + instr(substr(n.path, ${under + 1}), '/') - 1) END`
      : "CASE WHEN instr(n.path, '/') > 1 THEN substr(n.path, 1, instr(n.path, '/') - 1) END";
    groupExpr = `lower(${top})`;
    keyExpr = `MIN(${top})`;
    fromClause = "FROM notes n";
  } else {
    // `group_by` came from indexed_fields (validated via FIELD_NAME_RE at
    // declaration time), so interpolating the column name is safe — same
    // justification `orderBy`/`buildOperatorClause` use.
    requireIndexedField(db, spec.group_by!);
    groupExpr = `"meta_${spec.group_by}"`;
    fromClause = "FROM notes n";
  }

  let valueExpr: string;
  if (spec.op === "count") {
    valueExpr = "COUNT(*)";
  } else {
    const fieldInfo = requireIndexedField(db, spec.field!);
    if (fieldInfo.sqliteType !== "INTEGER") {
      throw new QueryError(
        `aggregate.field "${spec.field}" is not numeric (declared sqlite type ${fieldInfo.sqliteType}) — "sum" requires a field declared type: "integer" or "boolean" in its tag schema`,
        "INVALID_QUERY",
        {
          error_type: "invalid_query",
          field: "aggregate.field",
          got: spec.field,
          hint: `sum requires a numeric indexed field (type: "integer"/"boolean"); "${spec.field}" is declared a non-numeric type`,
        },
      );
    }
    valueExpr = `SUM("meta_${spec.field}")`;
  }

  const sql = `
    SELECT ${keyExpr ?? groupExpr} AS group_key, ${valueExpr} AS value
    ${fromClause}
    ${whereClause}
    GROUP BY ${groupExpr}
    ORDER BY ${groupExpr}
  `;
  const rows = db.prepare(sql).all(...params) as { group_key: string | number | null; value: number | null }[];
  return rows.map((r) => ({ group: r.group_key, value: r.value ?? 0 }));
}

/**
 * Fetch full note rows for `ids`, preserving the input order, with tags
 * hydrated via ONE batched query per chunk (not one per note). Ids not
 * found (deleted between phases) are silently dropped.
 */
function fetchNotesByIdsOrdered(db: Database, ids: string[]): Note[] {
  if (ids.length === 0) return [];
  const rowsById = new Map<string, NoteRow>();
  // Chunk under the DO 100-bound-param cap (see sql-in.ts) — a single export
  // page (EXPORT_BATCH_SIZE=500) or a large query result exceeds it otherwise.
  for (const chunk of chunkForInClause(ids)) {
    const placeholders = chunk.map(() => "?").join(", ");
    const rows = db.prepare(
      `SELECT * FROM notes WHERE id IN (${placeholders})`,
    ).all(...chunk) as NoteRow[];
    for (const row of rows) rowsById.set(row.id, row);
  }
  const notes: Note[] = [];
  for (const id of ids) {
    const row = rowsById.get(id);
    if (row) notes.push(rowToNote(row));
  }
  const tagsById = getNoteTagsForNotes(db, notes.map((n) => n.id));
  const typesById = getNoteTypesForNotes(db, notes.map((n) => n.id));
  for (const note of notes) {
    note.tags = tagsById.get(note.id) ?? [];
    note.types = typesById.get(note.id) ?? [];
  }
  return notes;
}

/** Batched type lookup from `record_types`, sorted per note. */
export function getNoteTypesForNotes(db: Database, noteIds: string[]): Map<string, string[]> {
  const map = new Map<string, string[]>();
  if (noteIds.length === 0) return map;
  const ids = [...new Set(noteIds)];
  for (const id of ids) map.set(id, []);
  for (const chunk of chunkForInClause(ids)) {
    const placeholders = chunk.map(() => "?").join(", ");
    const rows = db.prepare(
      `SELECT note_id, type_name FROM record_types WHERE note_id IN (${placeholders}) ORDER BY type_name`,
    ).all(...chunk) as { note_id: string; type_name: string }[];
    for (const row of rows) map.get(row.note_id)!.push(row.type_name);
  }
  return map;
}

/**
 * Batched name lookup across `record_names` (union of `record_types` and `note_tags`) for 0.8/0.9 compat.
 * Every requested id is present in the map (empty array when untagged/untyped).
 */
export function getNoteTagsForNotes(db: Database, noteIds: string[]): Map<string, string[]> {
  const map = new Map<string, string[]>();
  if (noteIds.length === 0) return map;
  const ids = [...new Set(noteIds)];
  for (const id of ids) map.set(id, []);
  for (const chunk of chunkForInClause(ids)) {
    const placeholders = chunk.map(() => "?").join(", ");
    const rows = db.prepare(
      `SELECT note_id, name AS tag_name FROM record_names WHERE note_id IN (${placeholders}) ORDER BY name`,
    ).all(...chunk) as { note_id: string; tag_name: string }[];
    for (const row of rows) map.get(row.note_id)!.push(row.tag_name);
  }
  return map;
}

/**
 * Extract the result-set-affecting subset of `QueryOpts` for cursor hashing.
 *
 * `cursor`, `limit`, `offset`, `_tagsExpanded` (internal cache key) are
 * excluded — they don't change which rows match, just how many or how
 * the iteration advances. See `core/src/cursor.ts` for the rationale.
 */
function toQueryHashInputs(opts: QueryOpts): QueryHashInputs {
  return {
    tags: opts.tags,
    tagMatch: opts.tagMatch,
    excludeTags: opts.excludeTags,
    hasTags: opts.hasTags,
    hasLinks: opts.hasLinks,
    hasBrokenLinks: opts.hasBrokenLinks,
    hasAmbiguousLinks: opts.hasAmbiguousLinks,
    ...(opts.linksOutTo !== undefined ? { linksOutTo: opts.linksOutTo } : {}),
    path: opts.path,
    pathPrefix: opts.pathPrefix,
    excludePathPrefix: opts.excludePathPrefix,
    extension: opts.extension,
    ids: opts.ids,
    metadata: opts.metadata,
    createdBy: opts.createdBy,
    lastUpdatedBy: opts.lastUpdatedBy,
    createdVia: opts.createdVia,
    lastUpdatedVia: opts.lastUpdatedVia,
    dateFrom: opts.dateFrom,
    dateTo: opts.dateTo,
    dateFilter: opts.dateFilter,
    sort: opts.sort,
    orderBy: opts.orderBy,
  };
}

/**
 * Cursor paging for a caller that sees only some notes (scope gap 2): the
 * page is the first `limit` notes it may see after the cursor, and the
 * cursor it gets back is built from those notes only. Unfiltered, the
 * watermark advanced over hidden rows too and so carried a hidden note's id
 * and timestamp (base64 JSON, readable by anyone), and a page of only hidden
 * notes still moved it: a yes/no answer to "does a hidden note match". Here
 * the scan walks the keyset past hidden rows in batches until it has `limit`
 * visible notes or the rows run out; hidden rows after the last visible one
 * are scanned again by the next call, which is what keeps the watermark
 * honest. The answer is exactly what an unscoped caller gets on a vault
 * holding only the notes this caller may see.
 */
function queryVisibleNotesPaged(db: Database, opts: QueryOpts, visible: (note: Note) => boolean): QueryNotesPage {
  // A bad limit gets queryNotes' own error, before anything is read.
  if (opts.limit !== undefined && !(typeof opts.limit === "number" && Number.isInteger(opts.limit) && opts.limit >= 0)) {
    return queryNotesPaged(db, opts);
  }
  const limit = typeof opts.limit === "number" ? opts.limit : 100; // queryNotes' default
  const batch = Math.max(limit, 200);
  const queryHash = computeQueryHash(toQueryHashInputs(opts));
  let lastUpdatedAt = 0;
  let lastId = "";
  if (opts.cursor !== undefined && opts.cursor !== "") {
    const prior = decodeCursor(opts.cursor);
    lastUpdatedAt = prior.last_updated_at;
    lastId = prior.last_id;
  }
  const encode = (ms: number, id: string) =>
    encodeCursor({ v: CURSOR_VERSION, last_updated_at: ms, last_id: id, query_hash: queryHash });
  const notes: Note[] = [];
  if (limit === 0) return { notes, next_cursor: encode(lastUpdatedAt, lastId) };
  // The scan's own position, over every row; the returned watermark follows visible rows only.
  let scanCursor = opts.cursor ?? "";
  let scanMs = lastUpdatedAt;
  let scanId = lastId;
  for (;;) {
    const keys = new Map<string, number>();
    const rows = queryNotes(db, { ...opts, cursor: scanCursor, limit: batch, offset: undefined }, keys);
    for (const note of rows) {
      const ms = keys.get(note.id) ?? 0;
      if (ms > scanMs || (ms === scanMs && note.id > scanId)) {
        scanMs = ms;
        scanId = note.id;
      }
      if (!visible(note)) continue;
      notes.push(note);
      if (ms > lastUpdatedAt || (ms === lastUpdatedAt && note.id > lastId)) {
        lastUpdatedAt = ms;
        lastId = note.id;
      }
      if (notes.length === limit) return { notes, next_cursor: encode(lastUpdatedAt, lastId) };
    }
    if (rows.length < batch) break;
    scanCursor = encode(scanMs, scanId);
  }
  return { notes, next_cursor: encode(lastUpdatedAt, lastId) };
}

/**
 * `queryNotes` for a caller who sees only some records, with no cursor: the page holds the first `limit` records it
 * may see (after skipping `offset` of them), in the query's own order. Reading `limit` rows of the whole vault and
 * then dropping the hidden ones gave a narrow key an empty or short page whenever records it can't see came first
 * (found by the R4 door run); this reads on in batches, as `queryVisibleNotesPaged` does for a cursor.
 */
export function queryVisibleNotes(db: Database, opts: QueryOpts, visible: (note: Note) => boolean): Note[] {
  // A bad limit or offset gets queryNotes' own error, before anything is read.
  validateLimitOffset(opts);
  const limit = typeof opts.limit === "number" ? opts.limit : 100; // queryNotes' default
  let skip = typeof opts.offset === "number" ? opts.offset : 0;
  const notes: Note[] = [];
  if (limit === 0) return notes;

  if (opts.orderBy === "link_count") {
    // R4 (T-292): rank by the degree the caller can see, never the vault-wide one. Read ids in the
    // `(created_at, id)` tiebreak order, keep the visible ones, sort stably by visible degree (the same count
    // `include_link_count` reports, via `getLinkCounts`), and load full rows only for the page.
    const ids = listMatchingNoteIds(db, { ...opts, orderBy: "created_at", limit: undefined, offset: undefined });
    const tagsOf = getNoteTagsForNotes(db, ids);
    const seen = new Map<string, boolean>();
    const isVisible = (id: string): boolean => {
      let v = seen.get(id);
      if (v === undefined) {
        v = visible({ id, tags: tagsOf.get(id) ?? getNoteTags(db, id) } as Note);
        seen.set(id, v);
      }
      return v;
    };
    const shown = ids.filter(isVisible);
    if (shown.length === 0) return notes;
    const counts = getLinkCounts(db, shown, "both", isVisible);
    const dir = opts.sort === "desc" ? -1 : 1;
    shown.sort((a, b) => ((counts.get(a) ?? 0) - (counts.get(b) ?? 0)) * dir);
    return fetchNotesByIdsOrdered(db, shown.slice(skip, skip + limit));
  }

  const batch = Math.max(limit, 200);
  for (let at = 0; ; at += batch) {
    const rows = queryNotes(db, { ...opts, limit: batch, offset: at });
    for (const note of rows) {
      if (!visible(note)) continue;
      if (skip > 0) {
        skip--;
        continue;
      }
      notes.push(note);
      if (notes.length === limit) return notes;
    }
    if (rows.length < batch) return notes;
  }
}

/**
 * Cursor-paginated wrapper around `queryNotes` (vault#313).
 *
 * Always returns `{ notes, next_cursor }`. `next_cursor` advances even on
 * an empty result page — the caller can persist a single watermark and
 * keep polling without special-casing the empty-page condition. The
 * empty-page cursor's `last_updated_at` is the larger of:
 *   - the prior cursor's `last_updated_at` (when `opts.cursor` was set), or
 *   - the prior cursor's `last_updated_at` (defaults to 0 when not).
 *
 * Holding the watermark at the prior value on an empty page is the
 * conservative choice: if a note is written between this call and the
 * next at a timestamp BEFORE wall-clock-now (clock skew, batch import
 * with explicit `created_at`), advancing the watermark to `now()` would
 * skip it. The watermark advances only when actual rows are returned.
 *
 * First-call semantics (`opts.cursor` absent): query_hash is computed
 * from the result-set-affecting opts and bound into the minted cursor.
 * If zero rows match, the returned cursor encodes
 * `last_updated_at = 0, last_id = ""` so the next call returns
 * everything written since (the keyset predicate
 * `updated_at > 0 OR (updated_at = 0 AND id > "")` matches every row
 * with a non-null `updated_at` greater than the unix epoch).
 */
export function queryNotesPaged(db: Database, opts: QueryOpts, visible?: (note: Note) => boolean): QueryNotesPage {
  if (visible) return queryVisibleNotesPaged(db, opts, visible);
  // Capture each page row's integer keyset key (vault#586) from the SAME
  // phase-1 statement that ordered + sliced the page — one consistent
  // snapshot, so the watermark can't leapfrog rows a cross-process writer
  // bumps between reads. This replaces a separate post-query round-trip.
  const updatedAtMsById = new Map<string, number>();
  const notes = queryNotes(db, opts, updatedAtMsById);
  const queryHash = computeQueryHash(toQueryHashInputs(opts));

  // Watermark math: pick the larger of (last returned row, prior cursor
  // watermark, sentinel). When the page is empty, fall back to the prior
  // cursor's watermark — see the JSDoc rationale above.
  let lastUpdatedAt = 0;
  let lastId = "";
  // `opts.cursor === ""` is the bootstrap call (vault#550) — there's no
  // prior watermark to decode, so it takes the same 0/"" sentinel path as
  // `opts.cursor === undefined`. Only a REAL (non-empty) cursor gets
  // re-decoded here.
  if (opts.cursor !== undefined && opts.cursor !== "") {
    // Re-decode (we already validated in queryNotes); this is cheap.
    const prior = decodeCursor(opts.cursor);
    lastUpdatedAt = prior.last_updated_at;
    lastId = prior.last_id;
  }
  if (notes.length > 0) {
    // Advance the watermark to the page's MAX (updated_at_ms, id) using the
    // keyset keys captured in the phase-1 snapshot above (vault#586) — the
    // SAME integer `updated_at_ms` the walk-order used, from the SAME read.
    // Using the snapshot, rather than re-deriving ms from each note's
    // `updatedAt` string or re-reading the column, is what keeps walk-order
    // and watermark from diverging: a row whose backfilled column and
    // non-canonical `updated_at` TEXT disagree would otherwise re-parse to a
    // different ms here and skip or re-deliver at the boundary. No throw — a
    // NULL key (shouldn't occur post-migrateToV26) reads as 0. When a cursor
    // is in effect the SQL already returns rows in (updated_at_ms, id) order
    // so the last row IS the max; the explicit max also covers the
    // created_at-ordered no-cursor path.
    for (const note of notes) {
      const ms = updatedAtMsById.get(note.id) ?? 0;
      if (ms > lastUpdatedAt || (ms === lastUpdatedAt && note.id > lastId)) {
        lastUpdatedAt = ms;
        lastId = note.id;
      }
    }
  }

  const next_cursor = encodeCursor({
    v: CURSOR_VERSION,
    last_updated_at: lastUpdatedAt,
    last_id: lastId,
    query_hash: queryHash,
  });

  return { notes, next_cursor };
}

/**
 * Walk every note matching `opts` in bounded keyset-cursor pages of `pageSize`
 * (default `MAX_LIST_LIMIT`) via `store.queryNotesPaged` (T-700 K-5).
 *
 * Replaces internal `limit: 1_000_000` reads so no aggregate, tag migration,
 * export scan, or mirror prune materializes a whole vault into memory in one
 * query (or silently truncates past 1,000,000 rows). Strips `orderBy`, `sort`,
 * and `offset` because cursor pagination walks `(updated_at_ms ASC, id ASC)`.
 * Each note is yielded at most once, even if it is rewritten during the walk.
 */
export async function* walkNotesPaged(
  store: Pick<Store, "queryNotesPaged">,
  opts: QueryOpts,
  visible?: (note: Note) => boolean,
  pageSize: number = MAX_LIST_LIMIT,
): AsyncGenerator<Note[]> {
  const step = Math.max(1, Math.min(pageSize, MAX_LIST_LIMIT));
  const baseOpts: QueryOpts = {
    ...opts,
    orderBy: undefined,
    sort: undefined,
    offset: undefined,
    limit: step,
  };
  // A note written mid-walk moves past the watermark and comes round again;
  // yield each id once so callers can count and act on the pages directly.
  const seen = new Set<string>();
  let cursor = "";
  for (;;) {
    const page = await store.queryNotesPaged({ ...baseOpts, cursor }, visible);
    const fresh = page.notes.filter((n) => !seen.has(n.id));
    for (const n of fresh) seen.add(n.id);
    if (fresh.length > 0) yield fresh;
    if (page.notes.length < step || page.next_cursor === cursor) break;
    cursor = page.next_cursor;
  }
}

/**
 * Turn a thrown FTS5 MATCH error into the structured `invalid_search_syntax`
 * shape (vault#551, WS2A item 2). ALWAYS structured, never a raw rethrow —
 * a raw `SQLiteError` escaping to the transport is an unstructured 500
 * (REST) / generic `isError` text (MCP), which is exactly the swallowed-
 * failure class this wave is closing.
 *
 * The two modes carry different hints:
 *   - advanced: the caller passed raw FTS5 syntax that FTS5 rejected — tell
 *     them to fix it or drop back to literal.
 *   - literal: escaping + control-char sanitization
 *     (`buildLiteralSearchQuery`) make every input syntactically valid
 *     FTS5, so this is unreachable by construction — the belt-and-suspenders
 *     structured error (rather than a raw rethrow) means that IF the
 *     invariant is ever broken it still surfaces as an honest error, not a
 *     500. Signals a vault bug worth reporting.
 */
/**
 * FTS5's own error text for a syntax mistake is written for someone who
 * already knows FTS5's grammar — "no such column: espresso" for a bare
 * leading `-espresso` (NOT with no left-hand term — FTS5's `-`/`NOT` is a
 * BINARY operator, so a lone `-token` with nothing before it gets
 * misparsed as `column:term` filter syntax and fails looking for a column
 * named after the token) is confusing/leaky rather than actionable: it
 * reads as if a column literally named "espresso" was expected, which
 * exposes FTS5-internal parsing behavior instead of explaining the actual
 * mistake (vault#551 WS2B item 4 — interim harness finding). Detected
 * generically off the FTS5 error text (`/no such column:/i`) rather than
 * re-parsing the query ourselves, since the SAME message also covers the
 * other real cause (an explicit `column:term` filter naming a column that
 * isn't one of `notes_fts`'s declared columns, `path`/`content`/`fields`/`transcripts`) — the hint
 * below covers both without claiming to know which one happened.
 */
function advancedModeColumnHint(causeMessage: string): string | null {
  if (!/no such column:/i.test(causeMessage)) return null;
  return (
    `FTS5 read part of this query as column-filter syntax ("column:term") or as a ` +
    `leading "-" with no term to its left — NOT/"-" is a BINARY operator in FTS5 ` +
    `("good -bad", not "-bad" alone). Indexed columns are "path", "content", "fields" and "transcripts". ` +
    `Add a preceding positive term before a NOT, quote the phrase to search it ` +
    `literally, or use search_mode:"literal" (the default) to skip advanced syntax entirely.`
  );
}

function searchSyntaxError(rawQuery: string, err: unknown, mode: SearchMode): QueryError {
  const causeMessage = err instanceof Error ? err.message : String(err);
  const columnHint = mode === "advanced" ? advancedModeColumnHint(causeMessage) : null;
  const hint =
    columnHint ??
    (mode === "advanced"
      ? `FTS5 rejected this as advanced query syntax (${causeMessage}). Fix the syntax, or omit search_mode:"advanced" for literal (punctuation-safe) search.`
      : `FTS5 rejected the escaped literal query (${causeMessage}) — this should be impossible after literal-mode escaping + control-char sanitization; please report it as a vault bug.`);
  return new QueryError(`invalid search syntax: ${causeMessage}`, "INVALID_QUERY", {
    error_type: "invalid_search_syntax",
    field: "search",
    got: rawQuery,
    hint,
  });
}

/**
 * Post-rank a search result page (title axis, ratified 2026-07-17) so
 * notes whose display title (first line of content) contains EVERY boost
 * term outrank the rest — a title-match tier ahead of a body-only-match
 * tier. Stable partition: within a tier, the incoming order (FTS5
 * relevance, or an explicit `sort`) is preserved untouched — two notes
 * that both match, or both don't, keep their relative order.
 *
 * No-migration by design (see the search-seam note on `searchNotes`
 * below): re-orders the already-fetched page in memory instead of adding
 * a weighted title column to `notes_fts`, which would need a schema
 * migration + backfill. `notes_fts`'s existing `SEARCH_WEIGHT_PATH` bm25
 * weighting (above) already boosts by note PATH — a different axis from
 * the ratified title model (title = first line of CONTENT, not path).
 * This function is the one that boosts by the content-derived title.
 */
function boostTitleMatches(notes: Note[], terms: string[], tierById?: Map<string, number>): Note[] {
  if (terms.length === 0) return notes;
  // The boost works inside a tier only: a record found through its field values alone (tier 0) stays below every
  // title or body hit, however its first line reads.
  return notes
    .map((note, index) => ({ note, index, tier: tierById?.get(note.id) ?? 0, titleMatch: titleMatchesAllTerms(note.content, terms) }))
    .sort((a, b) => {
      if (a.tier !== b.tier) return b.tier - a.tier;
      if (a.titleMatch === b.titleMatch) return a.index - b.index; // stable
      return a.titleMatch ? -1 : 1;
    })
    .map((x) => x.note);
}

function titleMatchesAllTerms(content: string | null | undefined, terms: string[]): boolean {
  const title = computeDisplayTitle(content);
  if (!title) return false;
  const lower = title.toLowerCase();
  return terms.every((t) => lower.includes(t));
}

/**
 * Apply the title-boost post-rank to a fetched search page. Skipped
 * whenever it would fight the caller's intent:
 *   - an explicit `sort: "asc"|"desc"` means the caller wants chronological
 *     order, not relevance re-ranking;
 *   - `search_mode: "advanced"` text carries raw FTS5 syntax (boolean
 *     operators, column filters, prefix `*`) — naively tokenizing it into
 *     "terms" would misread operators as content (see
 *     `extractLiteralBoostTerms`'s doc comment). Only literal-mode queries
 *     (the default) get boosted today.
 */
function applySearchTitleBoost(
  notes: Note[],
  mode: SearchMode,
  rawQuery: string,
  sort: "asc" | "desc" | undefined,
  tierById?: Map<string, number>,
): Note[] {
  if (sort !== undefined || mode !== "literal") return notes;
  return boostTitleMatches(notes, extractLiteralBoostTerms(rawQuery), tierById);
}

export function searchNotes(
  db: Database,
  query: string,
  opts?: QueryOpts & { mode?: SearchMode; visible?: (note: Note) => boolean },
): Note[] {
  const limit = typeof opts?.limit === "number" ? opts.limit : 50;
  // Literal-by-default (vault#551): escape the caller's text so FTS5's own
  // query syntax (hyphen = NOT, apostrophe/period = tokenizer breakage,
  // etc.) is treated as ordinary content, not syntax. `search_mode:
  // "advanced"` opts back into raw FTS5 query syntax — today's pre-#551
  // behavior, unchanged — for callers who want boolean/phrase/prefix
  // operators.
  const mode: SearchMode = opts?.mode ?? "literal";
  let ftsQuery: string;
  if (mode === "literal") {
    const built = buildLiteralSearchQuery(query);
    // "Only whitespace/quotes" (vault#551 edge case): the caller (store.ts /
    // the REST + MCP entry points) is expected to short-circuit this case
    // itself (with an `empty_search` warning) before ever reaching here —
    // this is a defensive fallback for any direct-core caller that skips
    // that check.
    if (built.isEmpty) return [];
    ftsQuery = built.query;
  } else {
    ftsQuery = query;
  }

  // Weighted bm25 relevance expression (vault#551 WS2C, schema v25):
  // `notes_fts` now indexes `path` (title, column 0) then `content` (body,
  // column 1, then `fields` (0.9.3), column 2, then `transcripts` (T-701 C8), column 3) — SEARCH_BM25_WEIGHTS bias ranking so a
  // title match outranks a passing body mention. Raw SQLite bm25 is
  // negative-is-better; `-1.0 * bm25(...)` flips it so bigger is more
  // relevant (see `Note.score`'s doc comment for the external contract).
  // The weights are our own numeric constants (not user input) interpolated
  // directly — bm25()'s weight arguments are positional per-column
  // multipliers, not general SQL expressions callers can influence.
  //
  // NOTE: "title" here means the note's `path` — this predates the title
  // axis (ratified 2026-07-17), under which a note's title is its first
  // CONTENT line, not its path. `applySearchTitleBoost` (below) is the
  // mechanism for THAT axis: a post-rank pass over the already-scored page,
  // not a third FTS column. The two are complementary, not redundant — a
  // note can have a matching path with a non-matching first line, or vice
  // versa.
  const scoreExpr = `(-1.0 * bm25(notes_fts, ${SEARCH_BM25_WEIGHTS}))`;

  // `sort` honored under search (vault#551 WS2A item 3): default stays FTS5
  // relevance (the weighted `score` expression); an EXPLICIT
  // `sort: "asc"|"desc"` switches to `created_at` ordering. Checked against
  // the literal string values (not truthiness) so an absent `sort` can
  // never accidentally match a branch. `n.id ${direction}` is appended as a
  // deterministic tiebreaker in every branch — two notes at the same
  // created_at millisecond (structured-sort branches) OR with an
  // identical weighted score (relevance branch — much more likely than
  // with unweighted `rank`, since many notes share "zero path matches")
  // would otherwise return in arbitrary/unstable order.
  // Field values rank below the title and body (0.9.3): a record found only through its fields comes after every
  // record found in its path, content or attachment transcripts (a voice memo's transcript is its text, T-701 C8). bm25 alone can't promise that: it normalises by the length of the whole row,
  // so a hit in a short record's fields can outscore a hit in a long body. Relevance order only, literal mode only
  // (advanced text is raw FTS5; its author can say `fields:` or `content:` themselves).
  const tier = mode === "literal" && opts?.sort === undefined ? fieldTierOf(ftsQuery) : null;
  const orderBy =
    opts?.sort === "asc"
      ? "n.created_at ASC, n.id ASC"
      : opts?.sort === "desc"
        ? "n.created_at DESC, n.id DESC"
        : "score DESC, n.id ASC";

  // vault#647: compose FTS with the SAME filter builder queryNotes /
  // semanticSearch use (excludeTags, dateFrom/dateFilter, path, metadata,
  // …). Pre-fix only `tags` reached the WHERE clause; every other filter
  // was silently dropped. Historical FTS tag semantics are "any tag
  // matches" (a single IN (...)); preserve that when the caller didn't
  // set `tagMatch`. LIMIT still applies AFTER the filters, not to an
  // unfiltered FTS page.
  const filterOpts: QueryOpts = {
    ...(opts ?? {}),
    tagMatch: opts?.tagMatch ?? (opts?.tags && opts.tags.length > 0 ? "any" : undefined),
  };
  const { conditions, params } = buildFilterConditions(db, filterOpts);
  const extraWhere = conditions.length > 0 ? `AND ${conditions.join(" AND ")}` : "";

  try {
    const rows = opts?.visible
      ? searchVisibleOnly(db, ftsQuery, extraWhere, params, orderBy, limit, opts.visible, tier)
      : db.prepare(`
      SELECT n.*, ${scoreExpr} AS score${tier ? `, ${tier.select("n.rowid", "notes_fts")} AS tier` : ""} FROM notes n
      JOIN notes_fts fts ON fts.rowid = n.rowid
      WHERE notes_fts MATCH ?
        ${extraWhere}
      ORDER BY ${tier ? "tier DESC, " : ""}${orderBy}
      LIMIT ?
    `).all(...(tier ? [tier.param] : []), ftsQuery, ...params, limit) as (NoteRow & { score: number })[];
    const tierById = tier ? new Map(rows.map((r) => [r.id, (r as { tier?: number }).tier ?? 0])) : undefined;
    return applySearchTitleBoost(notesWithTags(db, rows, scoresById(rows)), mode, query, opts?.sort, tierById);
  } catch (err) {
    // Surface EVERY FTS5 error structured, never a raw rethrow (vault#551):
    // advanced mode expects it (the caller passed raw syntax); literal
    // mode should never reach it (escaping + control-char sanitization
    // make the query valid) but if the invariant breaks we still want an
    // honest error, not an unstructured 500. A QueryError we threw
    // ourselves (empty-limit validation, etc.) is re-raised untouched.
    if (err instanceof QueryError) throw err;
    throw searchSyntaxError(query, err, mode);
  }
}

/**
 * The "found in the title or body" tier of a literal search: 1 when the same words all match within path, content
 * and attachment transcripts alone, 0 when a field value is needed to match. `select(rowid, table)` is the SQL expression for one candidate row
 * in `table`; `param` is its one bound value.
 */
interface FieldTier {
  select(rowidExpr: string, table: string): string;
  param: string;
}
function fieldTierOf(ftsQuery: string): FieldTier {
  return {
    param: `{path content transcripts} : (${ftsQuery})`,
    select: (rowidExpr, table) => `CASE WHEN ${rowidExpr} IN (SELECT rowid FROM ${table} AS tier_fts WHERE tier_fts.${table} MATCH ?) THEN 1 ELSE 0 END`,
  };
}

let visibleSearchSeq = 0;

/**
 * A visibility predicate that also says, one tag at a time, what the tag does: `admits` (a note carrying it may be
 * seen) and `denies` (a note carrying it is hidden, whatever else it carries). Then the predicate is exactly
 * "has a tag that admits and none that denies" (no tags: not visible), and is in one of `folders` when that says any
 * (null: anywhere), which SQL can state over note_tags and the path. A predicate that has `byTag` and no `folders` isn't
 * stated in SQL at all: it is asked note by note, so a builder that forgot them can't widen what is found.
 * `byTag` MUST agree with the function it is attached to; the tag-scope builders attach it
 * (core/src/rest/scope.ts) and a property test compares the two.
 */
export type NoteVisible = ((note: Note) => boolean) & { byTag?: (tag: string) => { admits: boolean; denies: boolean }; folders?: () => readonly string[] | null };

/**
 * The SQL form of a `NoteVisible` over `n` (the notes table), or null when the predicate has no `byTag`. The rule is
 * applied to every tag name in use (one DISTINCT read of note_tags' tag index), so SQL tests set membership of a
 * name, never re-states the rule.
 */
function tagRuleSql(db: Database, visible: (note: Note) => boolean): { sql: string; params: string[] } | null {
  const { byTag, folders: inWhich } = visible as NoteVisible;
  if (!byTag || !inWhich) return null;
  const folders = inWhich();
  const admits: string[] = [];
  const denies: string[] = [];
  for (const { tag_name } of db.prepare("SELECT DISTINCT name AS tag_name FROM record_names").all() as { tag_name: string }[]) {
    const r = byTag(tag_name);
    if (r.admits) admits.push(tag_name);
    if (r.denies) denies.push(tag_name);
  }
  return {
    sql:
      "EXISTS (SELECT 1 FROM record_names vt WHERE vt.note_id = n.id AND vt.name IN (SELECT value FROM json_each(?))) " +
      "AND NOT EXISTS (SELECT 1 FROM record_names vd WHERE vd.note_id = n.id AND vd.name IN (SELECT value FROM json_each(?)))" +
      (folders ? ` AND ${inFoldersSql("n.path")}` : ""),
    params: [JSON.stringify(admits), JSON.stringify(denies), ...(folders ? [foldersParam(folders)] : [])],
  };
}

/**
 * Full-text search for a caller who sees only some notes (a tag-scoped pass,
 * via `searchNotes`'s `visible`): the answer depends on the visible notes
 * alone (fix 8). Ranking over `notes_fts` can't give that: bm25 reads
 * index-wide statistics (how many notes hold each term, the average length),
 * so a hidden note holding the word moved a visible note's score, and the
 * LIMIT ran before the scope filter, so hidden notes could take a visible
 * note's place. Here every match is found first, the visible ones kept, and
 * those ranked in a throwaway FTS5 index holding only them (same columns,
 * tokenizer and weights), with the LIMIT last. Scores are therefore relative
 * to the visible matches, which is all `Note.score` promises.
 */
function searchVisibleOnly(
  db: Database,
  ftsQuery: string,
  extraWhere: string,
  params: SQLQueryBindings[],
  orderBy: string,
  limit: number,
  visible: (note: Note) => boolean,
  tier: FieldTier | null,
): (NoteRow & { score: number })[] {
  // A predicate that can say, tag by tag, what admits or denies a note (`NoteVisible.byTag`) is applied inside the
  // match query as an EXISTS over note_tags: no per-note tag read and no per-note call. Same set as the line-by-line
  // path below (`tagRuleSql` builds it from the predicate's own rule); anything else takes that path.
  const inSql = tagRuleSql(db, visible);
  const matched = db.prepare(`
    SELECT n.rowid AS rowid, n.id AS id, n.path AS path FROM notes n
    JOIN notes_fts fts ON fts.rowid = n.rowid
    WHERE notes_fts MATCH ?
      ${extraWhere}
      ${inSql ? `AND ${inSql.sql}` : ""}
  `).all(ftsQuery, ...params, ...(inSql?.params ?? [])) as { rowid: number; id: string; path: string | null }[];
  if (matched.length === 0) return [];
  let keep = matched;
  if (!inSql) {
    const tagsById = getNoteTagsForNotes(db, matched.map((r) => r.id));
    keep = matched.filter((r) => visible({ id: r.id, path: r.path ?? undefined, tags: tagsById.get(r.id) ?? [] } as Note));
  }
  if (keep.length === 0) return [];
  const ftsSql = (db.prepare("SELECT sql FROM sqlite_master WHERE name = 'notes_fts'").get() as { sql: string } | null)?.sql ?? "";
  const tokenize = /tokenize\s*=\s*'([^']*)'/i.exec(ftsSql)?.[1] ?? "porter unicode61";
  const table = `visible_search_${++visibleSearchSeq}`;
  db.run(`CREATE VIRTUAL TABLE temp.${table} USING fts5(path, content, fields, transcripts, tokenize='${tokenize.replace(/'/g, "''")}')`);
  try {
    db.prepare(`
      INSERT INTO temp.${table}(rowid, path, content, fields, transcripts)
      SELECT rid, path, content, fields, transcripts FROM notes_fts_source WHERE rid IN (SELECT value FROM json_each(?))
    `).run(JSON.stringify(keep.map((r) => r.rowid)));
    return db.prepare(`
      SELECT n.*, (-1.0 * bm25(${table}, ${SEARCH_BM25_WEIGHTS})) AS score${tier ? `, ${tier.select(`${table}.rowid`, table)} AS tier` : ""}
      FROM ${table} JOIN notes n ON n.rowid = ${table}.rowid
      WHERE ${table} MATCH ?
      ORDER BY ${tier ? "tier DESC, " : ""}${orderBy}
      LIMIT ?
    `).all(...(tier ? [tier.param] : []), ftsQuery, limit) as (NoteRow & { score: number })[];
  } finally {
    db.run(`DROP TABLE temp.${table}`);
  }
}

/**
 * The best `limit` of a stream of scored notes, held in a bounded min-heap (T-463), so a meaning search keeps
 * `limit` scores rather than one per candidate. `ranked()` is score descending, ties by `at` (the candidate's
 * position) ascending: the order a stable descending sort of every score gives. A `limit` that isn't a finite
 * non-negative number keeps everything, and the caller's `slice(0, limit)` then does what it always did.
 */
class TopScores {
  private readonly k: number;
  private readonly heap: { id: string; score: number; at: number }[] = [];
  constructor(limit: number) {
    this.k = Number.isFinite(limit) && limit >= 0 ? Math.trunc(limit) : Infinity;
  }
  /** Whether `a` ranks below `b`. */
  private static worse(a: { score: number; at: number }, b: { score: number; at: number }): boolean {
    return a.score < b.score || (a.score === b.score && a.at > b.at);
  }
  offer(id: string, score: number, at: number): void {
    const h = this.heap;
    const item = { id, score, at };
    if (h.length < this.k) {
      h.push(item);
      let i = h.length - 1;
      while (i > 0) {
        const p = (i - 1) >> 1;
        if (!TopScores.worse(h[i]!, h[p]!)) break;
        [h[i], h[p]] = [h[p]!, h[i]!];
        i = p;
      }
      return;
    }
    if (h.length === 0 || !TopScores.worse(h[0]!, item)) return;
    h[0] = item;
    let i = 0;
    for (;;) {
      const l = 2 * i + 1;
      const r = l + 1;
      let m = i;
      if (l < h.length && TopScores.worse(h[l]!, h[m]!)) m = l;
      if (r < h.length && TopScores.worse(h[r]!, h[m]!)) m = r;
      if (m === i) break;
      [h[i], h[m]] = [h[m]!, h[i]!];
      i = m;
    }
  }
  ranked(): { id: string; score: number }[] {
    return [...this.heap].sort((a, b) => b.score - a.score || a.at - b.at);
  }
}

/**
 * Semantic-search scan (EXPERIMENTAL — `SEMANTIC-MVP-PLAN.md`). Structural
 * sibling of `searchNotes`: text-shaped filters compose the same way, but
 * ranking is cosine similarity over `note_vectors` instead of FTS5 bm25.
 *
 * Filter-then-rank (per the plan): `buildFilterConditions` — the SAME
 * filter builder `queryNotes` uses — narrows to the candidate note set
 * FIRST (tags/metadata/dates/path/etc. all apply), so "notes about X that
 * are also #project" is one call, exactly like `search` composes with
 * structured filters. Only THEN does the brute-force cosine scan run, and
 * only over that (usually much smaller) candidate set — this is the perf
 * lever the architecture doc calls out (filter shrinks N before the O(N)
 * vector work).
 *
 * `model` restricts the scan to vectors recorded under the CURRENTLY
 * configured embedding model — a row left over from a prior model (see
 * `core/src/embedding/staleness.ts`) never contributes to ranking, so a
 * model change can't silently blend two incomparable vector spaces.
 *
 * Ranking is best-CHUNK-per-note (max cosine over a note's chunks, per the
 * ratified per-section chunking decision), but the returned unit is
 * always the NOTE (via `fetchNotesByIdsOrdered`), never a bare chunk —
 * matching `search`'s "text in → ranked notes out" contract.
 *
 * `queryVector` MUST already be L2-normalized (so the dot product below
 * IS cosine similarity) — `Store.semanticSearch` normalizes right after
 * embedding the query text; stored vectors are normalized at write time.
 */
export function semanticSearchNotes(
  db: Database,
  queryVector: Float32Array,
  opts: QueryOpts & { visible?: (note: Note) => boolean },
  model: string,
): SemanticSearchResult {
  const limit = typeof opts.limit === "number" ? opts.limit : 10;
  const { conditions, params } = buildFilterConditions(db, opts);
  // Blank/whitespace-only notes are never candidates: they have nothing
  // embeddable and never get a note_vectors row (see `embedding-worker.ts`'s
  // chunk filter), so counting one as a "pending" candidate would produce a
  // phantom embeddings_pending warning that never drains. See
  // `nonBlankContentClause`'s doc comment.
  // Nor a record whose type is never embedded (T-668: a notification; a type the person hides), or it would stay
  // pending forever.
  const matching = (extra: string) =>
    (db.prepare(`SELECT n.id FROM notes n WHERE ${[...conditions, extra].join(" AND ")}`).all(...params) as { id: string }[]).map((r) => r.id);
  // A caller who sees only some notes (`visible`, a tag-scoped session): the candidates are narrowed to those it can
  // see BEFORE ranking and the limit, so its page is full, nothing it can't see takes a place on it, and the
  // pending/total counts are over what it can see.
  const seen = (ids: string[]): string[] => {
    const visible = opts.visible;
    if (!visible || ids.length === 0) return ids;
    const tagsById = getNoteTagsForNotes(db, ids);
    return ids.filter((id) => visible({ id, tags: tagsById.get(id) ?? [] } as Note));
  };
  const candidateIds = seen(matching(embeddableClause("n.id", "n.content")));
  // Hidden records a call asked for (by type, tag, path or `include_hidden`): counted, so the answer can say why they
  // aren't in it. A plain question leaves them out, and then there is nothing to say.
  const hiddenWithoutVectors =
    opts.excludeHiddenTypes === true || personHiddenTypeNames(db).size === 0
      ? 0
      : seen(matching(`${nonBlankContentClause("n.content")} AND ${hiddenFromMeaningClause("n.id")}`)).length;
  if (candidateIds.length === 0) {
    return { notes: [], pendingCount: 0, totalCandidates: 0, hiddenWithoutVectors };
  }

  // Read the candidates' vector rows for the ACTIVE model in batches of ids, staying under the DO 100-bound-param cap
  // (same chunking `fetchNotesByIdsOrdered` uses), and score each batch as it is read: only one batch of vectors and
  // the best `limit` scores are held at once, never every candidate's vectors (T-463: holding them all, a question at
  // 24,000 notes of 1024-dim vectors peaked ~190 MB on a box and ~104 MB in a Durable Object, whose limit is 128 MB). A note with no row here has no fresh vector yet — pending.
  // `+model` keeps SQLite on the primary key (note_id, chunk_ix): bare `model = ?` lets it pick
  // idx_note_vectors_stale (model, content_hash), which walks EVERY vector of the model once per batch, so a
  // question read N × N/90 rows (1.1 M at 10,000 notes on Cloud). Both guarded by row-costs.test.ts (T-463).
  //
  // Ranking is best-CHUNK-per-note (max cosine over the note's chunks): a long note whose 3rd section matches
  // outranks a note with weak whole-note similarity, the point of per-section chunking. A note's chunks all come in
  // its own batch. Order is score descending, ties in candidate order, exactly what a stable sort of every score gave.
  const top = new TopScores(limit);
  let embedded = 0;
  let at = 0;
  for (const idChunk of chunkForInClause(candidateIds)) {
    const placeholders = idChunk.map(() => "?").join(", ");
    const rows = db.prepare(
      `SELECT note_id, chunk_ix, vector FROM note_vectors WHERE +model = ? AND note_id IN (${placeholders})`,
    ).all(model, ...idChunk) as { note_id: string; chunk_ix: number; vector: Uint8Array }[];
    const best = new Map<string, number>();
    for (const row of rows) {
      const score = dot(decodeVector(row.vector), queryVector);
      // From -Infinity and only on `>`, as before: a NaN chunk (a corrupt vector) never wins or hides a real one.
      const prev = best.get(row.note_id) ?? -Infinity;
      best.set(row.note_id, score > prev ? score : prev);
    }
    embedded += best.size;
    for (const id of idChunk) {
      const score = best.get(id);
      if (score !== undefined) top.offer(id, score, at);
      at++;
    }
  }
  const ranked = top.ranked().slice(0, limit);

  // Reuse the existing hydration machinery — same as every other id-list
  // fetch path (tags batched, no N+1).
  const hydrated = fetchNotesByIdsOrdered(db, ranked.map((t) => t.id));
  const byId = new Map(hydrated.map((n) => [n.id, n]));
  const scoreById = new Map(ranked.map((t) => [t.id, t.score]));
  const notes: Note[] = [];
  for (const t of ranked) {
    const note = byId.get(t.id);
    if (!note) continue; // defensive: row vanished between the two queries
    note.score = scoreById.get(t.id);
    note.similarity = note.score; // hybrid replaces `score` with its rank score; the cosine stays here
    notes.push(note);
  }

  return {
    notes,
    pendingCount: candidateIds.length - embedded,
    totalCandidates: candidateIds.length,
    hiddenWithoutVectors,
  };
}

/**
 * Map rows → Notes with tags hydrated in one batched query. `scores`
 * (vault#551 WS2C) is an optional id → weighted-bm25-score map, attached
 * onto each returned `Note.score` when present — ONLY `searchNotes`'s two
 * callers pass it; every other caller (plain `queryNotes`, `getNotesByIds`,
 * ...) omits it and gets byte-identical output to before `score` existed.
 */
function notesWithTags(db: Database, rows: NoteRow[], scores?: Map<string, number>): Note[] {
  const notes = rows.map(rowToNote);
  const tagsById = getNoteTagsForNotes(db, notes.map((n) => n.id));
  const typesById = getNoteTypesForNotes(db, notes.map((n) => n.id));
  for (const note of notes) {
    note.tags = tagsById.get(note.id) ?? [];
    note.types = typesById.get(note.id) ?? [];
    if (scores) {
      const s = scores.get(note.id);
      if (s !== undefined) note.score = s;
    }
  }
  return notes;
}

/** Build an id → score map from search result rows carrying a `score` column. */
function scoresById(rows: (NoteRow & { score: number })[]): Map<string, number> {
  return new Map(rows.map((r) => [r.id, r.score]));
}

// ---- Type & Tag Operations (Schema 34 split) ----

/** Expand a list of type names to include their declared subtypes AND `name/...` prefix descendants (§2.2). */
export function expandTypeQuerySets(db: Database, rawTypes: string[]): string[][] {
  const h = loadTagHierarchy(db);
  const allTypeNames = (db.prepare("SELECT name FROM types").all() as { name: string }[]).map((r) => r.name);
  return rawTypes.map((raw) => {
    const clean = stripTagHash(raw);
    if (!clean) return [];
    const set = new Set<string>([clean]);
    // Subtypes via declared parents
    const stack = [clean];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      for (const child of h.childrenOf.get(cur) ?? []) {
        if (!set.has(child)) {
          set.add(child);
          stack.push(child);
        }
      }
    }
    // Prefix expansion `a` -> `a/...` (so `parachute` covers all `parachute/*`)
    const prefix = `${clean}/`;
    for (const n of allTypeNames) {
      if (n.startsWith(prefix)) set.add(n);
    }
    return [...set];
  });
}

/** Expand type names for exclusion (`a` excludes `a` and every `a/...` type in `types`). */
export function expandTypePrefixNames(db: Database, rawTypes: string[]): string[] {
  const allTypeNames = (db.prepare("SELECT name FROM types").all() as { name: string }[]).map((r) => r.name);
  const h = loadTagHierarchy(db);
  const out = new Set<string>();
  for (const raw of rawTypes) {
    const clean = stripTagHash(raw);
    if (!clean) continue;
    out.add(clean);
    const prefix = `${clean}/`;
    for (const n of allTypeNames) {
      if (n.startsWith(prefix)) out.add(n);
    }
    const stack = [clean];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      for (const child of h.childrenOf.get(cur) ?? []) {
        if (!out.has(child)) {
          out.add(child);
          stack.push(child);
        }
      }
    }
  }
  return [...out];
}

/** Count how many records matching `opts` (without hidden-type exclusion) carry a hidden type (`types.hidden = 1`). */
export function countHiddenExcluded(db: Database, opts: QueryOpts): number {
  const { excludeHiddenTypes: _drop, ...base } = opts;
  const { conditions, params } = buildFilterConditions(db, base);
  conditions.push(`EXISTS (SELECT 1 FROM record_types ht JOIN types ty ON ty.name = ht.type_name WHERE ht.note_id = n.id AND ty.hidden = 1)`);
  const where = `WHERE ${conditions.join(" AND ")}`;
  const row = db.prepare(`SELECT COUNT(*) AS c FROM notes n ${where}`).get(...params) as { c: number };
  return row.c;
}

/** Attach types to a record in `types` + `record_types`. Refuses plain tags (one name, one space). */
export function typeNote(db: Database, noteId: string, types: string[]): void {
  const now = new Date().toISOString();
  const isTagStmt = db.prepare("SELECT 1 FROM tags WHERE name = ?");
  const insertType = db.prepare(
    "INSERT OR IGNORE INTO types (name, fields, parents, origin, hidden, created_at, updated_at) VALUES (?, '{}', '[]', 'user', 0, ?, ?)",
  );
  const insertRecordType = db.prepare("INSERT OR IGNORE INTO record_types (note_id, type_name) VALUES (?, ?)");
  for (const raw of types) {
    const name = stripTagHash(raw);
    if (name === "") continue;
    if (isTagStmt.get(name)) {
      throw new Error(`"${name}" is a plain tag, not a type. Promote it first.`);
    }
    if (!isBuiltinType(name)) {
      insertType.run(name, now, now);
    }
    insertRecordType.run(noteId, name);
  }
}

/** Remove type memberships from `record_types`. */
export function untypeNote(db: Database, noteId: string, types: string[]): void {
  const stmt = db.prepare("DELETE FROM record_types WHERE note_id = ? AND type_name = ?");
  for (const raw of types) {
    const name = stripTagHash(raw);
    if (name === "") continue;
    stmt.run(noteId, name);
  }
}

/**
 * Attach names to a note. If a name is in `types`, or this write names it as one (`newTypes`), its membership lands in `record_types`
 * (preserving one-name-one-space and 0.8 note-door compat); otherwise it lands in `tags` + `note_tags`.
 */
export function tagNote(db: Database, noteId: string, tags: string[], newTypes: readonly string[] = []): void {
  const insertRecordType = db.prepare("INSERT OR IGNORE INTO record_types (note_id, type_name) VALUES (?, ?)");
  const insertTag = db.prepare("INSERT OR IGNORE INTO tags (name) VALUES (?)");
  const insertNoteTag = db.prepare("INSERT OR IGNORE INTO note_tags (note_id, tag_name) VALUES (?, ?)");

  // One transaction: the name's kind is read under the write lock, and a type is kept only with its record.
  transaction(db, () => {
    for (const raw of tags) {
      const tag = stripTagHash(raw);
      if (tag === "") continue;
      if (becomesType(db, tag, newTypes)) {
        insertRecordType.run(noteId, tag);
      } else {
        insertTag.run(tag);
        insertNoteTag.run(noteId, tag);
      }
    }
  });
}

/** Remove memberships from `note_tags` and (for note-door compat) `record_types`. */
export function untagNote(db: Database, noteId: string, tags: string[]): void {
  const delTag = db.prepare("DELETE FROM note_tags WHERE note_id = ? AND tag_name = ?");
  const delType = db.prepare("DELETE FROM record_types WHERE note_id = ? AND type_name = ?");
  for (const raw of tags) {
    const tag = stripTagHash(raw);
    if (tag === "") continue;
    delTag.run(noteId, tag);
    delType.run(noteId, tag);
  }
}

/** Read a record's types from `record_types`, sorted. */
export function getNoteTypes(db: Database, noteId: string): string[] {
  const rows = db.prepare(
    "SELECT type_name FROM record_types WHERE note_id = ? ORDER BY type_name",
  ).all(noteId) as { type_name: string }[];
  return rows.map((r) => r.type_name);
}

/** Read a record's plain tags from `note_tags`, sorted. */
export function getNotePlainTags(db: Database, noteId: string): string[] {
  const rows = db.prepare(
    "SELECT tag_name FROM note_tags WHERE note_id = ? ORDER BY tag_name",
  ).all(noteId) as { tag_name: string }[];
  return rows.map((r) => r.tag_name);
}

/** Read all names on a record across `record_names` (`types ∪ plain tags`), sorted, for 0.8/0.9 compat. */
export function getNoteTags(db: Database, noteId: string): string[] {
  const rows = db.prepare(
    "SELECT name AS tag_name FROM record_names WHERE note_id = ? ORDER BY name",
  ).all(noteId) as { tag_name: string }[];
  return rows.map((r) => r.tag_name);
}

/** Promote a plain tag to a type in one transaction (§2.2). */
export function promoteTagToType(db: Database, rawName: string): { promoted: boolean; records_moved: number } {
  const name = stripTagHash(rawName);
  if (!name) return { promoted: false, records_moved: 0 };
  if (isBuiltinType(name)) throw new BuiltinTypeLockedError(name);
  if (isReservedParachuteName(name)) {
    throw new Error(`"${name}" is in the reserved "parachute" namespace and cannot be promoted.`);
  }
  const alreadyType = db.prepare("SELECT 1 FROM types WHERE name = ?").get(name);
  if (alreadyType) return { promoted: false, records_moved: 0 };
  const tagRow = db
    .prepare("SELECT name, description, created_at, updated_at, created_by, created_via FROM tags WHERE name = ?")
    .get(name) as {
    name: string;
    description: string | null;
    created_at: string | null;
    updated_at: string | null;
    created_by: string | null;
    created_via: string | null;
  } | null;
  if (!tagRow) return { promoted: false, records_moved: 0 };

  return transaction(db, () => {
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO types (name, description, fields, parents, relationships, origin, hidden, created_at, updated_at, created_by, created_via)
       VALUES (?, ?, '{}', '[]', NULL, 'user', 0, ?, ?, ?, ?)`,
    ).run(tagRow.name, tagRow.description, tagRow.created_at ?? now, now, tagRow.created_by, tagRow.created_via);
    const moved = (db.prepare("SELECT COUNT(*) AS c FROM note_tags WHERE tag_name = ?").get(name) as { c: number }).c;
    db.prepare("INSERT OR IGNORE INTO record_types (note_id, type_name) SELECT note_id, tag_name FROM note_tags WHERE tag_name = ?").run(name);
    db.prepare("DELETE FROM note_tags WHERE tag_name = ?").run(name);
    db.prepare("DELETE FROM tags WHERE name = ?").run(name);
    return { promoted: true, records_moved: moved };
  });
}

/** List types from `types` + `record_types` with exact and expanded counts, origin, and hidden flag. */
export function listTypes(
  db: Database,
  opts?: { includeHidden?: boolean; builtin?: boolean; hiddenOnly?: boolean },
): {
  name: string;
  count: number;
  expanded_count: number;
  origin: "user" | "builtin";
  hidden: boolean;
  audience?: "builder" | "plumbing";
  description?: string;
  parents?: string[];
  fields?: Record<string, any>;
}[] {
  const rows = db.prepare(`
    SELECT t.name, t.origin, t.hidden, t.description, t.parents, t.fields, COUNT(rt.note_id) AS count
    FROM types t
    LEFT JOIN record_types rt ON rt.type_name = t.name
    GROUP BY t.name
    ORDER BY t.name
  `).all() as {
    name: string;
    origin: string;
    hidden: number;
    description: string | null;
    parents: string | null;
    fields: string | null;
    count: number;
  }[];

  const h = loadTagHierarchy(db);
  const expandedCounts = computeExpandedTagCounts(db, h);

  const out = [];
  for (const r of rows) {
    const b = builtinOf(r.name);
    const origin: "user" | "builtin" = b ? "builtin" : "user";
    const hidden = b ? true : r.hidden === 1;
    if (opts?.builtin) {
      // `list-types {builtin: true}` returns builder built-ins only (§2.8, §5.2); plumbing is by exact name
      if (!b || b.audience !== "builder") continue;
    } else if (opts?.hiddenOnly) {
      // `list-types {hidden: true}` returns the person's own hidden types (§2.8)
      if (origin !== "user" || !hidden) continue;
    } else if (!opts?.includeHidden) {
      if (hidden) continue;
    }
    let parents: string[] | undefined;
    try {
      const p = r.parents ? JSON.parse(r.parents) : [];
      if (Array.isArray(p) && p.length > 0) parents = p;
    } catch {}
    let userFields: Record<string, any> | undefined;
    try {
      const f = r.fields ? JSON.parse(r.fields) : {};
      if (f && typeof f === "object" && !Array.isArray(f) && Object.keys(f).length > 0) userFields = f;
    } catch {}
    const fields = b
      ? { ...(userFields ?? {}), ...(b.fields as Record<string, any>) }
      : userFields;
    out.push({
      name: r.name,
      count: r.count,
      expanded_count: expandedCounts.get(r.name) ?? r.count,
      origin,
      hidden,
      ...(b ? { audience: b.audience } : {}),
      ...(b ? { description: b.description } : r.description ? { description: r.description } : {}),
      ...(parents ? { parents } : {}),
      ...(fields && Object.keys(fields).length > 0 ? { fields } : {}),
    });
  }
  return out;
}

/** List plain tags ONLY from `tags` + `note_tags` (no types, no `kind`). */
export function listPlainTags(db: Database): { name: string; count: number; description?: string }[] {
  const rows = db.prepare(`
    SELECT t.name, t.description, COUNT(nt.note_id) AS count
    FROM tags t
    LEFT JOIN note_tags nt ON nt.tag_name = t.name
    GROUP BY t.name
    ORDER BY t.name
  `).all() as { name: string; description: string | null; count: number }[];
  return rows.map((r) => ({
    name: r.name,
    count: r.count,
    ...(r.description != null ? { description: r.description } : {}),
  }));
}

/**
 * Legacy listTags: returns all plain tags plus user types (for 0.8 `list-tags` compat).
 * Note: `/api/tags` uses `listPlainTags`, and `/api/types` + MCP `list-types` use `listTypes`.
 */
export function listTags(db: Database): { name: string; count: number; expanded_count: number }[] {
  const tagRows = db.prepare(`
    SELECT t.name, COUNT(nt.note_id) as count
    FROM tags t
    LEFT JOIN note_tags nt ON nt.tag_name = t.name
    GROUP BY t.name
  `).all() as { name: string; count: number }[];
  const typeRows = db.prepare(`
    SELECT t.name, COUNT(rt.note_id) as count
    FROM types t
    LEFT JOIN record_types rt ON rt.type_name = t.name
    WHERE t.origin = 'user'
    GROUP BY t.name
  `).all() as { name: string; count: number }[];
  const merged = [...tagRows, ...typeRows].sort((a, b) => a.name.localeCompare(b.name));
  const h = loadTagHierarchy(db);
  const expandedCounts = computeExpandedTagCounts(db, h);
  return merged.map((r) => ({ ...r, expanded_count: expandedCounts.get(r.name) ?? r.count }));
}

/** Options accepted by {@link deleteTag} (vault#552). */
export interface DeleteTagOpts {
  /**
   * Proceed with the delete even though another tag's `parent_names`
   * references this one — strip the reference from every referencing tag's
   * `parent_names` array as part of the same transaction. Accepted as a
   * synonym of `detach` (both name the identical repair: remove the stale
   * reference, never delete the referencing tag itself); offered as two
   * flags because operators reach for either word depending on whether
   * they're thinking "cascade the delete" or "detach the children."
   */
  cascade?: boolean;
  /** Synonym of `cascade` — see above. */
  detach?: boolean;
}

export type DeleteTagResult =
  | { deleted: boolean; notes_untagged: number; parent_refs_detached?: number }
  | { error: "tag_referenced_as_parent"; referencing_tags: string[] };

/**
 * Delete a tag: drop its identity row, untag every note carrying it, and
 * release any indexed fields it exclusively declared. Notes themselves are
 * NEVER deleted — only untagged.
 *
 * Referential integrity (vault#552): if another tag's `parent_names` array
 * names `name`, deleting it would silently orphan that reference — the
 * child tag's hierarchy edge would point at a name with no identity row
 * (the exact "renamed-away tag remains a live query surface" class of bug
 * the gardener found, one hop over from rename). Refuse by default with
 * `{ error: "tag_referenced_as_parent", referencing_tags }`; pass
 * `opts.cascade` or `opts.detach` (either — see {@link DeleteTagOpts}) to
 * proceed, stripping `name` from every referencing tag's `parent_names` in
 * the same transaction as the delete.
 */
/** Delete a plain tag ONLY (structurally unable to touch `types` or `record_types`, §2.2). */
export function deletePlainTag(db: Database, name: string): { deleted: boolean; notes_untagged: number } {
  if (isBuiltinType(name)) throw new BuiltinTypeLockedError(name);
  const row = db.prepare("SELECT name FROM tags WHERE name = ?").get(name);
  if (!row) return { deleted: false, notes_untagged: 0 };
  return transaction(db, () => {
    const countRow = db.prepare("SELECT COUNT(*) as c FROM note_tags WHERE tag_name = ?").get(name) as { c: number };
    db.prepare("DELETE FROM note_tags WHERE tag_name = ?").run(name);
    db.prepare("DELETE FROM tags WHERE name = ?").run(name);
    return { deleted: true, notes_untagged: countRow.c };
  });
}

/** Delete a user type from `types` + `record_types`. Refuses built-in types unconditionally (`BuiltinTypeLockedError`). */
export function deleteType(db: Database, name: string, opts?: DeleteTagOpts): DeleteTagResult {
  if (isBuiltinType(name)) throw new BuiltinTypeLockedError(name);
  const row = db.prepare("SELECT fields, origin FROM types WHERE name = ?").get(name) as
    | { fields: string | null; origin: string }
    | null;
  if (!row) return { deleted: false, notes_untagged: 0 };
  if (row.origin === "builtin") throw new BuiltinTypeLockedError(name);

  const hierarchy = loadTagHierarchy(db);
  const referencing = Array.from(hierarchy.childrenOf.get(name) ?? []);
  if (referencing.length > 0 && !opts?.cascade && !opts?.detach) {
    return { error: "tag_referenced_as_parent", referencing_tags: referencing.sort() };
  }

  return transaction(db, (): DeleteTagResult => {
    let parentRefsDetached = 0;
    if (referencing.length > 0) {
      const readStmt = db.prepare("SELECT parents FROM types WHERE name = ?");
      const updateStmt = db.prepare("UPDATE types SET parents = ?, updated_at = ? WHERE name = ?");
      const now = new Date().toISOString();
      for (const refTag of referencing) {
        const r = readStmt.get(refTag) as { parents: string | null } | null;
        if (!r?.parents) continue;
        let parsed: unknown;
        try { parsed = JSON.parse(r.parents); } catch { continue; }
        if (!Array.isArray(parsed)) continue;
        const next = (parsed as unknown[]).filter((p) => p !== name);
        if (next.length === parsed.length) continue;
        updateStmt.run(JSON.stringify(next), now, refTag);
        parentRefsDetached++;
      }
    }

    const countRow = db.prepare("SELECT COUNT(*) as c FROM record_types WHERE type_name = ?").get(name) as { c: number };
    const notesUntagged = countRow.c;

    if (row.fields) {
      try {
        const fields = JSON.parse(row.fields) as Record<string, { indexed?: boolean }>;
        for (const [fieldName, spec] of Object.entries(fields)) {
          if (spec?.indexed === true) {
            releaseField(db, fieldName, name);
          }
        }
      } catch {}
    }

    db.prepare("DELETE FROM record_types WHERE type_name = ?").run(name);
    db.prepare("DELETE FROM types WHERE name = ?").run(name);

    return {
      deleted: true,
      notes_untagged: notesUntagged,
      ...(parentRefsDetached > 0 ? { parent_refs_detached: parentRefsDetached } : {}),
    };
  });
}

/** Delete either a user type or a plain tag (refuses built-ins unconditionally). */
export function deleteTag(db: Database, name: string, opts?: DeleteTagOpts): DeleteTagResult {
  if (isBuiltinType(name)) throw new BuiltinTypeLockedError(name);
  if (db.prepare("SELECT 1 FROM types WHERE name = ?").get(name)) {
    return deleteType(db, name, opts);
  }
  return deletePlainTag(db, name);
}

// The UNIQUE PRIMARY KEY on tags.name means rename-to-existing is ambiguous:
// do you drop the source, or retag-and-drop? Callers must pick — rename errors
// out; mergeTags explicitly retags.
//
// Vault#240 + #247: rename is a transactional cascade across every surface
// where the old name is referenced. The shape `tag` → `tag/sub` paths
// recursively (sub-tags follow their root). Counts are returned per-surface
// so REST/MCP responses can report what changed without a re-scan.
export interface RenameTagSuccess {
  /** note_tags rows repointed (cumulative across self + every sub-tag). */
  renamed: number;
  /** Sub-tag rows renamed alongside the root (excludes the root itself). */
  sub_tags_renamed: number;
  /** OTHER tags whose `parent_names` JSON array referenced any old name. */
  parent_refs_updated: number;
  /** Tokens whose `scoped_tags` JSON array referenced any old name. */
  tokens_updated: number;
  /** indexed_fields rows whose `declarer_tags` JSON array referenced any old name. */
  indexed_field_declarers_updated: number;
  /** Notes whose `content` had `#oldname[/...]` references rewritten. */
  notes_rewritten: number;
  /** `_tags/<oldname>...` notes whose `path` was rewritten for hygiene. */
  paths_renamed: number;
}

export type RenameTagResult =
  | RenameTagSuccess
  | { error: "not_found" }
  | { error: "target_exists"; conflicting: string[] };

/**
 * Cascading tag rename — closes vault#240 (full cascade) and vault#247
 * (parent_names piece). When `task` becomes `todo`, the rename touches:
 *
 *   1. `tags` PK row (and sub-tag rows `task/...` → `todo/...`).
 *   2. `note_tags.tag_name` FK references for every renamed name.
 *   3. `tags.parent_names` JSON arrays in OTHER tag rows.
 *   4. `tokens.scoped_tags` JSON arrays.
 *   5. `indexed_fields.declarer_tags` JSON arrays.
 *   6. Note body `content`: `#oldname` and `#oldname/...` references
 *      become `#newname` / `#newname/...`. `[[_tags/oldname]]`
 *      wikilinks rewrite to `[[_tags/newname]]`.
 *   7. `_tags/<oldname>...` config-note paths (post-v14 these are inert
 *      historical breadcrumbs, but renaming for hygiene keeps the
 *      vault internally consistent).
 *
 * Atomicity: a single `BEGIN IMMEDIATE` transaction. Any failure rolls
 * back the entire cascade — no half-applied state. Pre-flight collision
 * check covers both the root rename and every sub-tag rename so a
 * partway-through abort can't happen on a UNIQUE-constraint violation.
 *
 * Cache invalidation: parent_names and tag-set both change, so callers
 * (the store wrapper) bust both `_tagHierarchy` and `_schemaConfig`
 * after the cascade returns.
 */
export function renameTag(
  db: Database,
  oldName: string,
  newName: string,
  attr?: { actor?: string | null; via?: string | null },
  policy: HistoryPolicy = DEFAULT_HISTORY_POLICY,
  /** `renamed` runs once the tags have their new names, before links are resolved in a key's view of them. */
  opts?: { space?: "type" | "tag"; renamed?: () => void },
): RenameTagResult {
  newName = stripTagHash(newName);
  if (isBuiltinType(oldName) || isBuiltinType(newName)) {
    throw new BuiltinTypeLockedError(isBuiltinType(oldName) ? oldName : newName);
  }
  if (isReservedParachuteName(newName)) {
    throw new Error(`"${newName}" is in the reserved "parachute" namespace.`);
  }

  const inTypes = !!db.prepare("SELECT 1 FROM types WHERE name = ?").get(oldName);
  const inTags = !inTypes && !!db.prepare("SELECT 1 FROM tags WHERE name = ?").get(oldName);
  if (opts?.space === "tag" && inTypes) {
    throw new Error(`"${oldName}" is a type, not a tag. Rename it via /api/types or manage-types.`);
  }
  if (opts?.space === "type" && inTags) {
    throw new Error(`"${oldName}" is a plain tag, not a type. Promote it first or rename it via /api/tags.`);
  }
  if (!inTypes && !inTags) return { error: "not_found" };

  if (oldName === newName) return emptyCascadeResult();

  const table = inTypes ? "types" : "tags";
  const subRows = db
    .prepare(`SELECT name FROM ${table} WHERE instr(lower(name), lower(?)) = 1 ORDER BY length(name) DESC`)
    .all(`${oldName}/`) as { name: string }[];
  const renames: { from: string; to: string }[] = [
    { from: oldName, to: newName },
    ...subRows.map((r) => ({ from: r.name, to: `${newName}${r.name.slice(oldName.length)}` })),
  ];
  for (const { from, to } of renames) {
    if (isBuiltinType(from) || isBuiltinType(to)) {
      throw new BuiltinTypeLockedError(isBuiltinType(from) ? from : to);
    }
  }

  // Pre-flight collision check across BOTH tables (one name, one space)
  const renamedAway = new Set(renames.map((r) => r.from));
  const conflicting: string[] = [];
  const existsTypeStmt = db.prepare("SELECT 1 FROM types WHERE name = ?");
  const existsTagStmt = db.prepare("SELECT 1 FROM tags WHERE name = ?");
  for (const { to } of renames) {
    if (renamedAway.has(to)) continue;
    if (existsTypeStmt.get(to) || existsTagStmt.get(to)) conflicting.push(to);
  }
  if (conflicting.length > 0) {
    return { error: "target_exists", conflicting };
  }

  const result = transaction(db, (): RenameTagSuccess => {
    let renamedMemberships = 0;
    let pathsRenamed = 0;
    const now = new Date().toISOString();
    const nowMs = timestampToMs(now) ?? Date.now();

    if (inTypes) {
      const readStmt = db.prepare(
        "SELECT description, fields, relationships, parents, origin, hidden, created_at, created_by, created_via, max_versions FROM types WHERE name = ?",
      );
      const insertStmt = db.prepare(
        `INSERT INTO types (name, description, fields, relationships, parents, origin, hidden, created_at, updated_at, created_by, created_via, max_versions)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const repointStmt = db.prepare(
        "UPDATE record_types SET type_name = ? WHERE type_name = ? RETURNING note_id",
      );
      const dropStmt = db.prepare("DELETE FROM types WHERE name = ?");
      for (const { from, to } of renames) {
        const old = readStmt.get(from) as {
          description: string | null;
          fields: string;
          relationships: string | null;
          parents: string;
          origin: string;
          hidden: number;
          created_at: string | null;
          created_by: string | null;
          created_via: string | null;
          max_versions: number | null;
        } | null;
        insertStmt.run(
          to,
          old?.description ?? null,
          old?.fields ?? "{}",
          old?.relationships ?? null,
          old?.parents ?? "[]",
          old?.origin ?? "user",
          old?.hidden ?? 0,
          old?.created_at ?? now,
          now,
          old?.created_by ?? null,
          old?.created_via ?? null,
          old?.max_versions ?? null,
        );
        const repointed = repointStmt.all(to, from) as { note_id: string }[];
        renamedMemberships += repointed.length;
        dropStmt.run(from);
      }
    } else {
      const readStmt = db.prepare(
        "SELECT description, created_at, created_by, created_via FROM tags WHERE name = ?",
      );
      const insertStmt = db.prepare(
        `INSERT INTO tags (name, description, created_at, updated_at, created_by, created_via)
         VALUES (?, ?, ?, ?, ?, ?)`,
      );
      const repointStmt = db.prepare(
        "UPDATE note_tags SET tag_name = ? WHERE tag_name = ? RETURNING note_id",
      );
      const dropStmt = db.prepare("DELETE FROM tags WHERE name = ?");
      for (const { from, to } of renames) {
        const old = readStmt.get(from) as {
          description: string | null;
          created_at: string | null;
          created_by: string | null;
          created_via: string | null;
        } | null;
        insertStmt.run(
          to,
          old?.description ?? null,
          old?.created_at ?? now,
          now,
          old?.created_by ?? null,
          old?.created_via ?? null,
        );
        const repointed = repointStmt.all(to, from) as { note_id: string }[];
        renamedMemberships += repointed.length;
        dropStmt.run(from);
      }
    }

    const renameMap = new Map(renames.map((r) => [r.from, r.to]));
    const remap = (s: string): string => renameMap.get(s) ?? s;
    const jsonNeedles = JSON.stringify(renames.map((r) => JSON.stringify(r.from)));
    const fromNames = JSON.stringify(renames.map((r) => r.from));
    const likeClauseFor = (column: string): string =>
      `EXISTS (SELECT 1 FROM json_each(?) j WHERE instr(${column}, j.value) > 0)`;

    let parentRefsUpdated = 0;
    {
      const rows = db
        .prepare(`SELECT name, parents FROM types WHERE parents IS NOT NULL AND (${likeClauseFor("types.parents")})`)
        .all(jsonNeedles) as { name: string; parents: string }[];
      const updateStmt = db.prepare("UPDATE types SET parents = ?, updated_at = ? WHERE name = ?");
      for (const row of rows) {
        const next = remapJsonArray(row.parents, remap);
        if (next === null) continue;
        updateStmt.run(next, now, row.name);
        parentRefsUpdated++;
      }
    }

    let tokensUpdated = 0;
    if (hasTable(db, "tokens")) {
      const rows = db
        .prepare(`SELECT token_hash, scoped_tags FROM tokens WHERE scoped_tags IS NOT NULL AND (${likeClauseFor("tokens.scoped_tags")})`)
        .all(jsonNeedles) as { token_hash: string; scoped_tags: string }[];
      const updateStmt = db.prepare("UPDATE tokens SET scoped_tags = ? WHERE token_hash = ?");
      for (const row of rows) {
        const next = remapJsonArray(row.scoped_tags, remap);
        if (next === null) continue;
        updateStmt.run(next, row.token_hash);
        tokensUpdated++;
      }
    }

    let declarersUpdated = 0;
    if (inTypes && hasTable(db, "indexed_fields")) {
      const rows = db
        .prepare(`SELECT field, declarer_tags FROM indexed_fields WHERE declarer_tags IS NOT NULL AND (${likeClauseFor("indexed_fields.declarer_tags")})`)
        .all(jsonNeedles) as { field: string; declarer_tags: string }[];
      const updateStmt = db.prepare("UPDATE indexed_fields SET declarer_tags = ? WHERE field = ?");
      for (const row of rows) {
        const next = remapJsonArray(row.declarer_tags, remap);
        if (next === null) continue;
        updateStmt.run(next, row.field);
        declarersUpdated++;
      }
    }

    // Each record's history cap, read after the types moved (the store's cache still holds the old names).
    let caps: ReadonlyMap<string, number> | undefined;
    const policyFor = (id: string) => historyPolicyFor(db, id, policy, (caps ??= loadSchemaConfig(db).historyCaps));

    let notesRewritten = 0;
    const rewrittenBodies: { id: string; before: string; after: string }[] = [];
    {
      const candidates = db
        .prepare(
          `SELECT id, content FROM notes WHERE content IS NOT NULL AND content != '' AND EXISTS (
             SELECT 1 FROM json_each(?) j
             WHERE instr(notes.content, '#' || j.value) > 0 OR instr(notes.content, '[[_tags/' || j.value) > 0)`,
        )
        .all(fromNames) as { id: string; content: string }[];
      const updateStmt = db.prepare("UPDATE notes SET content = ?, updated_at = ?, updated_at_ms = ? WHERE id = ?");
      for (const row of candidates) {
        const next = rewriteNoteBody(row.content, renames);
        if (next === row.content) continue;
        const prior = readPriorNoteRow(db, row.id);
        if (prior) captureVersion(db, prior, { actor: attr?.actor ?? null, via: attr?.via ?? null, op: "tag-rename", policy: policyFor(row.id) });
        updateStmt.run(next, now, nowMs, row.id);
        refreshCompactState(db, row.id);
        rewrittenBodies.push({ id: row.id, before: row.content, after: next });
        notesRewritten++;
      }
    }

    {
      const candidates = db
        .prepare(
          `SELECT id, path FROM notes WHERE path IS NOT NULL AND EXISTS (
             SELECT 1 FROM json_each(?) j WHERE instr(notes.path, '_tags/' || j.value) = 1)`,
        )
        .all(fromNames) as { id: string; path: string }[];
      const updateStmt = db.prepare("UPDATE notes SET path = ?, updated_at = ?, updated_at_ms = ? WHERE id = ?");
      for (const row of candidates) {
        const next = rewriteTagConfigPath(row.path, renames);
        if (next === row.path) continue;
        const prior = readPriorNoteRow(db, row.id);
        if (prior) captureVersion(db, prior, { actor: attr?.actor ?? null, via: attr?.via ?? null, op: "tag-rename", policy: policyFor(row.id) });
        updateStmt.run(next, now, nowMs, row.id);
        refreshCompactState(db, row.id);
        pathsRenamed++;
      }
    }
    // The links follow the text, once the `_tags/` records they name have their new paths too.
    opts?.renamed?.();
    for (const b of rewrittenBodies) resyncRewrittenBody(db, b.id, b.before, b.after, (w) => rewriteNoteBody(`[[${w}]]`, renames).slice(2, -2));

    return {
      renamed: renamedMemberships,
      sub_tags_renamed: renames.length - 1,
      parent_refs_updated: parentRefsUpdated,
      tokens_updated: tokensUpdated,
      indexed_field_declarers_updated: declarersUpdated,
      notes_rewritten: notesRewritten,
      paths_renamed: pathsRenamed,
    };
  });

  console.error(
    `[vault] ${inTypes ? "type" : "tag"} rename cascade: ${oldName} → ${newName}` +
      (renames.length > 1 ? ` (+${renames.length - 1} sub-names)` : "") +
      ` — memberships:${result.renamed} parent_refs:${result.parent_refs_updated} tokens:${result.tokens_updated} indexed:${result.indexed_field_declarers_updated} notes:${result.notes_rewritten} paths:${result.paths_renamed}`,
  );

  return result;
}

function emptyCascadeResult(): RenameTagSuccess {
  return {
    renamed: 0,
    sub_tags_renamed: 0,
    parent_refs_updated: 0,
    tokens_updated: 0,
    indexed_field_declarers_updated: 0,
    notes_rewritten: 0,
    paths_renamed: 0,
  };
}

/**
 * Re-encode a JSON-array column after applying `remap` to every entry,
 * dropping duplicates after remap. Returns the new JSON string, or null
 * if parsing failed / the array became empty (the caller decides whether
 * empty means "leave column" vs "set to NULL"; current callers leave the
 * column as the new array since the existing schema accepts empty JSON).
 */
function remapJsonArray(raw: string, remap: (s: string) => string): string | null {
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return null; }
  if (!Array.isArray(parsed)) return null;
  const seen = new Set<string>();
  const next: string[] = [];
  for (const v of parsed) {
    if (typeof v !== "string") continue;
    const mapped = remap(v);
    if (seen.has(mapped)) continue;
    seen.add(mapped);
    next.push(mapped);
  }
  return JSON.stringify(next);
}

/**
 * Apply every rename to a note's body content. Walks the rename list
 * longest-first so `#task/work` rewrites cleanly before `#task` would
 * grab the same prefix. Word-boundary semantics: a tag reference is
 * `#name` followed by either end-of-string, whitespace, punctuation, or
 * `/`. We ignore matches inside fenced code blocks — those are typically
 * escaped examples and rewriting them silently changes documented
 * behavior. (We DO touch inline code spans; the trade-off is too noisy
 * to track precisely and the operator can audit via the rewrite count.)
 */
function rewriteNoteBody(content: string, renames: { from: string; to: string }[]): string {
  // Sort longest-first so `task/work` is matched before `task`.
  const sorted = [...renames].sort((a, b) => b.from.length - a.from.length);
  let out = content;
  for (const { from, to } of sorted) {
    // `#tag` / `#tag/...` references. `(?<=^|[\s\p{P}])` would be ideal
    // but we use a simpler form: match at start of string, or after
    // whitespace, or after a character that isn't part of a tag run.
    // Tag references end at a whitespace, end-of-string, or any non-tag
    // character (we approximate with `[^a-zA-Z0-9/_-]`).
    const tagRe = new RegExp(
      `(^|[^a-zA-Z0-9/_#-])#${escapeRegex(from)}(?=$|[^a-zA-Z0-9/_-])`,
      "g",
    );
    out = out.replace(tagRe, `$1#${to}`);
    // `[[_tags/oldname]]` and `[[_tags/oldname#...]]` wikilink targets, with or without a space before what follows.
    const wikiRe = new RegExp(
      `\\[\\[_tags/${escapeRegex(from)}(?=[ \\t]*(?:[\\]|#]|\\\\\\|))`,
      "g",
    );
    out = out.replace(wikiRe, `[[_tags/${to}`);
  }
  return out;
}

/**
 * Apply every rename to a `_tags/<oldname>...` path.
 */
function rewriteTagConfigPath(path: string, renames: { from: string; to: string }[]): string {
  // Longest-first so `_tags/task/work` matches before `_tags/task`.
  const sorted = [...renames].sort((a, b) => b.from.length - a.from.length);
  for (const { from, to } of sorted) {
    if (path === `_tags/${from}`) return `_tags/${to}`;
    if (path.startsWith(`_tags/${from}/`)) {
      return `_tags/${to}${path.slice(`_tags/${from}`.length)}`;
    }
  }
  return path;
}

function hasTable(db: Database, name: string): boolean {
  const row = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(name);
  return !!row;
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function mergeTags(
  db: Database,
  sources: string[],
  target: string,
  opts?: { space?: "type" | "tag" },
): { merged: Record<string, number>; target: string } {
  target = stripTagHash(target);
  if (isBuiltinType(target)) throw new BuiltinTypeLockedError(target);
  if (isReservedParachuteName(target)) {
    throw new Error(`"${target}" is in the reserved "parachute" namespace.`);
  }
  const uniqueSources = Array.from(new Set(sources)).filter((s) => s !== target);
  for (const s of uniqueSources) {
    if (isBuiltinType(s)) throw new BuiltinTypeLockedError(s);
  }

  const targetInTypes = !!db.prepare("SELECT 1 FROM types WHERE name = ?").get(target);
  const anySourceInTypes = uniqueSources.some((s) => !!db.prepare("SELECT 1 FROM types WHERE name = ?").get(s));
  if (opts?.space === "tag" && (targetInTypes || anySourceInTypes)) {
    const off = targetInTypes ? target : uniqueSources.find((s) => !!db.prepare("SELECT 1 FROM types WHERE name = ?").get(s))!;
    throw new Error(`"${off}" is a type, not a tag. Merge types via /api/types or manage-types.`);
  }
  const targetIsType = opts?.space === "type" || targetInTypes || anySourceInTypes;

  const merged: Record<string, number> = {};

  transaction(db, () => {
    const now = new Date().toISOString();
    if (targetIsType) {
      // Ensure target exists in `types` (promoting if it was a plain tag)
      if (!targetInTypes && db.prepare("SELECT 1 FROM tags WHERE name = ?").get(target)) {
        promoteTagToType(db, target);
      } else {
        db.prepare(
          "INSERT OR IGNORE INTO types (name, fields, parents, origin, hidden, created_at, updated_at) VALUES (?, '{}', '[]', 'user', 0, ?, ?)",
        ).run(target, now, now);
      }
    } else {
      db.prepare("INSERT OR IGNORE INTO tags (name, created_at, updated_at) VALUES (?, ?, ?)").run(target, now, now);
    }

    const affectedIds = new Set<string>();

    for (const source of uniqueSources) {
      const srcInTypes = !!db.prepare("SELECT 1 FROM types WHERE name = ?").get(source);
      const srcInTags = !srcInTypes && !!db.prepare("SELECT 1 FROM tags WHERE name = ?").get(source);
      if (!srcInTypes && !srcInTags) {
        merged[source] = 0;
        continue;
      }
      if (srcInTypes) {
        const before = (db.prepare("SELECT COUNT(*) as c FROM record_types WHERE type_name = ?").get(source) as { c: number }).c;
        for (const row of db.prepare("SELECT note_id FROM record_types WHERE type_name = ?").all(source) as { note_id: string }[]) {
          affectedIds.add(row.note_id);
        }
        if (targetIsType) {
          db.prepare("INSERT OR IGNORE INTO record_types (note_id, type_name) SELECT note_id, ? FROM record_types WHERE type_name = ?").run(target, source);
        } else {
          db.prepare("INSERT OR IGNORE INTO note_tags (note_id, tag_name) SELECT note_id, ? FROM record_types WHERE type_name = ?").run(target, source);
        }
        // Release any indexed fields declared exclusively by the merged-away source type
        const srcRow = db.prepare("SELECT fields FROM types WHERE name = ?").get(source) as { fields: string | null } | null;
        if (srcRow?.fields) {
          try {
            const fields = JSON.parse(srcRow.fields) as Record<string, { indexed?: boolean }>;
            for (const [fn, spec] of Object.entries(fields)) {
              if (spec?.indexed === true) releaseField(db, fn, source);
            }
          } catch {}
        }
        db.prepare("DELETE FROM record_types WHERE type_name = ?").run(source);
        db.prepare("DELETE FROM types WHERE name = ?").run(source);
        merged[source] = before;
      } else {
        const before = (db.prepare("SELECT COUNT(*) as c FROM note_tags WHERE tag_name = ?").get(source) as { c: number }).c;
        for (const row of db.prepare("SELECT note_id FROM note_tags WHERE tag_name = ?").all(source) as { note_id: string }[]) {
          affectedIds.add(row.note_id);
        }
        if (targetIsType) {
          db.prepare("INSERT OR IGNORE INTO record_types (note_id, type_name) SELECT note_id, ? FROM note_tags WHERE tag_name = ?").run(target, source);
        } else {
          db.prepare("INSERT OR IGNORE INTO note_tags (note_id, tag_name) SELECT note_id, ? FROM note_tags WHERE tag_name = ?").run(target, source);
        }
        db.prepare("DELETE FROM note_tags WHERE tag_name = ?").run(source);
        db.prepare("DELETE FROM tags WHERE name = ?").run(source);
        merged[source] = before;
      }
    }

    if (affectedIds.size > 0) {
      const nowMs = timestampToMs(now) ?? Date.now();
      const bumpStmt = db.prepare(
        "UPDATE notes SET updated_at = ?, updated_at_ms = ? WHERE id = ?",
      );
      for (const id of affectedIds) {
        bumpStmt.run(now, nowMs, id);
      }
    }
  });

  return { merged, target };
}

// ---- Lean note index shape ----

export { computeDisplayTitle, DISPLAY_TITLE_MAX_LEN } from "./display-title.js";

/** Max code points in a NoteIndex preview. */
export const NOTE_INDEX_PREVIEW_LEN = 120;

/** Max code points in a computed `lede` (summaries-as-content, 2026-07-17 dialogue). */
export const LEDE_MAX_LEN = 400;

/**
 * Opens (or closes) a fenced code block: three or more backticks or tildes.
 * Capture 1 is the run itself so the scanner can require the CLOSING fence to
 * use the same character and be at least as long, per CommonMark.
 */
const FENCE_OPEN_RE = /^(`{3,}|~{3,})/;
/** A closing fence carries nothing but the run (an info string opens, never closes). */
const FENCE_CLOSE_RE = /^(`{3,}|~{3,})\s*$/;
/** An ATX heading line: 1-6 `#` followed by whitespace or end-of-line. */
const HEADING_LINE_RE = /^#{1,6}(?:\s|$)/;
/**
 * A thematic break (`---`, `***`, `___`) or a setext heading underline
 * (`---`, `===`). Both are pure markup with no text of their own — the
 * setext case is why `Title\n---\n\nreal text` used to yield a `---` lede.
 */
const BREAK_LINE_RE = /^(?:-{3,}|\*{3,}|_{3,}|={3,})$/;

/**
 * Derive a note's "lede": the first non-empty PROSE PARAGRAPH after the title
 * line (a run of consecutive non-blank lines, whitespace-collapsed to one
 * line, truncated to `LEDE_MAX_LEN` code points). `null` when there's no such
 * paragraph after the title — a title-only note has no lede to report, and
 * callers must not fall back to repeating the title itself.
 *
 * This is the machinery half of a soft convention (2026-07-17 dialogue):
 * summaries work better as visible CONTENT — a note's opening paragraph —
 * than as hidden metadata, because visible text gets corrected by the notes
 * that reference it while hidden metadata rots unnoticed. Nothing validates
 * that a note actually opens with a title + lede; this function just reports
 * what it finds, honestly, using the SAME title-line rule as
 * `computeDisplayTitle` (including its frontmatter skip) so a caller that
 * shows both title and lede sees them agree on where the title ends.
 *
 * Non-prose blocks are SKIPPED (vault#616). A note that opens with a code
 * fence, a section heading, or a horizontal rule used to have that raw markup
 * returned as its lede — backticks, `## ` markers and all — which contradicted
 * this function's own "first paragraph" contract and read as garbage in
 * `expand_mode: "summary"`. The scan now walks past fenced blocks (to the
 * matching closing fence, or to end-of-content when the fence is never
 * closed), heading lines, and break/underline lines until it reaches real
 * text, and returns `null` if it never does. Those same three shapes also
 * TERMINATE a paragraph already in progress, matching how markdown lets a
 * fence or heading interrupt a paragraph.
 *
 * Deliberately NOT normalized: list blocks. A `- milk` list is genuine prose
 * content, and how to flatten it into one line (drop the markers? join with
 * what?) is a rendering decision this function shouldn't make silently — it
 * reports the list as written.
 */
export function computeLede(content: string | null | undefined): string | null {
  if (!content) return null;
  const lines = content.split("\n");
  const bodyStart = skipLeadingFrontmatter(lines);

  let titleLine = -1;
  for (let i = bodyStart; i < lines.length; i++) {
    if (lines[i]!.replace(/^#{1,6}\s*/, "").trim() !== "") {
      titleLine = i;
      break;
    }
  }
  if (titleLine === -1) return null; // no title at all — nothing to find a lede after

  let i = titleLine + 1;
  const paragraphLines: string[] = [];

  // Walk blocks until one of them is prose. Each iteration consumes exactly
  // one block (blank run, fence, heading, break, or paragraph), so `i` always
  // advances and the loop terminates.
  scan: while (i < lines.length) {
    const trimmed = lines[i]!.trim();

    if (trimmed === "") {
      i++;
      continue;
    }

    const opening = FENCE_OPEN_RE.exec(trimmed);
    if (opening) {
      const marker = opening[1]!;
      i++;
      while (i < lines.length) {
        const closing = FENCE_CLOSE_RE.exec(lines[i]!.trim());
        i++;
        if (closing && closing[1]![0] === marker[0] && closing[1]!.length >= marker.length) break;
      }
      continue; // an unclosed fence runs off the end and leaves i past the last line
    }

    if (HEADING_LINE_RE.test(trimmed) || BREAK_LINE_RE.test(trimmed)) {
      i++;
      continue;
    }

    // Real text — gather the paragraph, stopping at a blank line or at any
    // block-level marker that interrupts it.
    while (i < lines.length) {
      const line = lines[i]!;
      const t = line.trim();
      if (t === "" || FENCE_OPEN_RE.test(t) || HEADING_LINE_RE.test(t) || BREAK_LINE_RE.test(t)) {
        break scan;
      }
      paragraphLines.push(line);
      i++;
    }
    break;
  }

  if (paragraphLines.length === 0) return null; // title-only note, or nothing but markup

  const paragraph = paragraphLines.join(" ").replace(/\s+/g, " ").trim();
  if (paragraph === "") return null;

  const codePoints = Array.from(paragraph);
  return codePoints.length > LEDE_MAX_LEN
    ? codePoints.slice(0, LEDE_MAX_LEN).join("")
    : paragraph;
}

/**
 * Convert a full Note into its lean index shape:
 * drops `content`, adds `byteSize`, a whitespace-collapsed `preview`, and a
 * computed `displayTitle`. Shared between the `query-notes` MCP tool, HTTP
 * /notes endpoints, and /graph.
 *
 * Perf note: `displayTitle` costs nothing extra here — every caller of this
 * function already has the full `Note` (content included) in hand by the
 * time it's called. `queryNotes`'s two-phase page fetch selects a narrow
 * `id`-only column list for the ORDER BY/pagination phase, but the second
 * phase (`fetchNotesByIdsOrdered`) always `SELECT *`s the page's full rows
 * before `toNoteIndex` ever runs — same as `preview`/`byteSize` today. If a
 * future lean-list path is added that genuinely avoids a content read, it
 * must NOT call this function (or `toNoteIndex`) on a content-less row.
 */
export function toNoteIndex(note: Note): NoteIndex {
  const content = note.content ?? "";
  const byteSize = Buffer.byteLength(content, "utf8");
  // Collapse whitespace for a readable single-line preview
  const collapsed = content.replace(/\s+/g, " ").trim();
  // Iterate by Unicode code points so we don't split surrogate pairs
  // (e.g. astral-plane emoji) mid-character.
  const codePoints = Array.from(collapsed);
  const preview = codePoints.length > NOTE_INDEX_PREVIEW_LEN
    ? codePoints.slice(0, NOTE_INDEX_PREVIEW_LEN).join("")
    : collapsed;
  return {
    id: note.id,
    path: note.path,
    extension: note.extension,
    createdAt: note.createdAt,
    updatedAt: note.updatedAt,
    createdBy: note.createdBy ?? null,
    createdVia: note.createdVia ?? null,
    lastUpdatedBy: note.lastUpdatedBy ?? null,
    lastUpdatedVia: note.lastUpdatedVia ?? null,
    tags: note.tags,
    ...(note.types ? { types: note.types } : {}),
    metadata: note.metadata,
    byteSize,
    preview,
    displayTitle: computeDisplayTitle(note.content),
    ...(note.score !== undefined ? { score: note.score } : {}),
    ...(note.similarity !== undefined ? { similarity: note.similarity } : {}),
    ...(note.matched_by ? { matched_by: note.matched_by } : {}),
  };
}

// ---- Metadata field filtering ----

/**
 * Filter metadata on a note/index result based on an include_metadata param.
 * - true / undefined → return as-is (all metadata)
 * - false → strip metadata entirely (key omitted — caller asked for none)
 * - string[] → return only those keys. Empty array = no filtering (all keys).
 *   A non-empty array whose keys miss still keeps `metadata: {}` (vault#600
 *   V1.1 invariant — the key must not vanish from the wire).
 */
export function filterMetadata(obj: any, includeMetadata: boolean | string[] | undefined): any {
  if (includeMetadata === undefined || includeMetadata === true) return obj;
  if (includeMetadata === false) {
    const { metadata, ...rest } = obj;
    return rest;
  }
  // Array of field names — empty array means no filtering (treat as "all")
  const fields = includeMetadata as string[];
  if (fields.length === 0 || !obj.metadata) return obj;
  const filtered = Object.fromEntries(
    Object.entries(obj.metadata).filter(([k]) => fields.includes(k)),
  );
  return { ...obj, metadata: filtered };
}

/**
 * Shallow-merge an incoming metadata patch onto a note's existing metadata,
 * with RFC 7386 (JSON Merge Patch) null-as-delete semantics — the canonical
 * merge for every metadata write surface (REST `PATCH /api/notes`, MCP
 * `update-note`, batch).
 *
 * An incoming value of `null` is a DELETE tombstone: the key is removed from
 * the result rather than persisted as a literal JSON `null`. This is the only
 * way to remove a metadata key through the API — under a plain
 * `{ ...existing, ...incoming }` merge, omission can't delete (it preserves the
 * prior value) and `null` used to persist literally, leaving no removal path.
 * Now key renames are pure-API: `{ new_key: "v", "old-key": null }` adds the
 * new key and drops the old one in one PATCH. See vault#478 / #479.
 *
 * Shallow by design — top-level keys only, matching the existing wholesale
 * top-level merge. A nested object value replaces its key wholesale (we do not
 * recurse), so an incoming `null` removes the whole key regardless of depth.
 * Compat: storing a literal null is no longer possible via this path; the
 * boulder migration confirmed zero callers relied on that (vault#478). A caller
 * that genuinely needs an absent-vs-null distinction should model it with a
 * sentinel string, not a JSON null.
 */
const isPlainObj = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);

/** RFC 7386 JSON Merge Patch recursion: `null` removes at any depth; nested objects merge; arrays/scalars replace whole. */
function applyRfc7386MergePatch(target: unknown, patch: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = isPlainObj(target) ? { ...target } : {};
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) {
      delete out[k];
    } else if (isPlainObj(v)) {
      out[k] = applyRfc7386MergePatch(out[k], v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

function isListAddRemovePatch(v: unknown): v is { add?: unknown[]; remove?: unknown[] } {
  if (!isPlainObj(v)) return false;
  const keys = Object.keys(v);
  if (keys.length === 0) return false;
  if (!keys.every((k) => k === "add" || k === "remove")) return false;
  if (v.add !== undefined && !Array.isArray(v.add)) return false;
  if (v.remove !== undefined && !Array.isArray(v.remove)) return false;
  return true;
}

function itemsMatchByKey(a: unknown, b: unknown, keyFields: readonly string[] | undefined): boolean {
  if (keyFields && keyFields.length > 0 && isPlainObj(a) && isPlainObj(b)) {
    return keyFields.every((k) => sameJsonValue(a[k], b[k]));
  }
  return sameJsonValue(a, b);
}

/**
 * RFC 7386 JSON Merge Patch for record `fields` updates (§2.6):
 * - `null` deletes a key at any depth.
 * - Plain objects deep-merge recursively.
 * - Top-level keys named in `opts.replaceFields` replace whole (or delete if `null`) without deep-merging.
 * - Fields declared `type: "json"` always replace whole, never merged into.
 * - Fields declared `many: true` / `cardinality: "many"` (and not `json`) accept `{ add?: [...], remove?: [...] }`,
 *   matching entries on `spec.key` (if declared) or canonical value equality. Anywhere else `{add, remove}` is plain data.
 */
export function mergeMetadata(
  existing: Record<string, unknown> | null | undefined,
  incoming: Record<string, unknown>,
  opts?: {
    replaceFields?: readonly string[];
    schemaFields?: ReadonlyMap<string, SchemaField> | Readonly<Record<string, SchemaField>>;
  },
): Record<string, unknown> {
  const result: Record<string, unknown> = { ...(existing ?? {}) };
  const replaceSet = new Set(opts?.replaceFields ?? []);
  const specOf = (key: string): SchemaField | undefined => {
    if (!opts?.schemaFields) return undefined;
    if (opts.schemaFields instanceof Map) return opts.schemaFields.get(key);
    return (opts.schemaFields as Record<string, SchemaField>)[key];
  };

  for (const [key, value] of Object.entries(incoming)) {
    if (value === null) {
      delete result[key];
      continue;
    }
    const spec = specOf(key);
    if (replaceSet.has(key) || spec?.type === "json") {
      result[key] = value;
      continue;
    }
    const isDeclaredList = !!spec && (spec.many === true || spec.cardinality === "many");
    if (isDeclaredList && isListAddRemovePatch(value)) {
      const current = Array.isArray(result[key]) ? [...(result[key] as unknown[])] : [];
      const keyFields = spec.key;
      let next = current;
      if (Array.isArray(value.remove) && value.remove.length > 0) {
        next = next.filter((item) => !value.remove!.some((rem) => itemsMatchByKey(item, rem, keyFields)));
      }
      if (Array.isArray(value.add) && value.add.length > 0) {
        for (const item of value.add) {
          const idx = next.findIndex((cur) => itemsMatchByKey(cur, item, keyFields));
          if (idx >= 0) {
            if (keyFields && keyFields.length > 0) next[idx] = item; // replace keyed entry in place
          } else {
            next.push(item);
          }
        }
      }
      result[key] = next;
      continue;
    }
    if (isPlainObj(value)) {
      result[key] = applyRfc7386MergePatch(result[key], value);
    } else {
      result[key] = value;
    }
  }
  return result;
}

// ---- Vault stats (aggregate situational awareness) ----

/**
 * Compute aggregate vault statistics for session-start situational awareness.
 *
 * All computation is done via SQL aggregation — no full-table scans into memory.
 * Safe to call on large vaults. Read-only.
 *
 * `opts.tagFilter` / `opts.excludeTags` (vault#766 — the scope-aware path for
 * a tag-scoped caller; core stays scope-unaware): every figure is computed
 * over only the "visible" notes — those reachable through `tagFilter` (all
 * notes when `tagFilter` is omitted) that carry none of `excludeTags`.
 * `tagCount`/`topTags` then count tags on visible notes (restricted to
 * `tagFilter` when given), `linkCount` only links with BOTH endpoints
 * visible, `attachmentCount` only attachments of visible notes. An empty
 * `tagFilter` yields all zeros. `folders` keeps only notes in one of them (folders.ts).
 */
export function getVaultStats(
  db: Database,
  opts?: { topTagsLimit?: number; tagFilter?: string[]; excludeTags?: string[]; folders?: readonly string[] },
): VaultStats {
  const topTagsLimit = opts?.topTagsLimit ?? 20;
  if (opts?.tagFilter !== undefined || (opts?.excludeTags && opts.excludeTags.length > 0) || opts?.folders) {
    return getScopedVaultStats(db, topTagsLimit, opts.tagFilter, opts.excludeTags ?? [], opts.folders ?? null);
  }
  const totalRow = db.prepare("SELECT COUNT(*) as c FROM notes").get() as { c: number };
  const totalNotes = totalRow.c;

  const earliestRow = db.prepare(
    "SELECT id, created_at FROM notes ORDER BY created_at ASC, id ASC LIMIT 1",
  ).get() as { id: string; created_at: string } | null;

  const latestRow = db.prepare(
    "SELECT id, created_at FROM notes ORDER BY created_at DESC, id DESC LIMIT 1",
  ).get() as { id: string; created_at: string } | null;

  const monthRows = db.prepare(`
    SELECT strftime('%Y-%m', created_at) AS month, COUNT(*) AS count
    FROM notes
    WHERE created_at IS NOT NULL
    GROUP BY month
    ORDER BY month ASC
  `).all() as { month: string; count: number }[];

  const topTagRows = db.prepare(`
    SELECT name AS tag, COUNT(*) AS count
    FROM record_names
    GROUP BY name
    ORDER BY count DESC, name ASC
    LIMIT ?
  `).all(topTagsLimit) as { tag: string; count: number }[];

  const tagCountRow = db.prepare("SELECT COUNT(DISTINCT name) as c FROM record_names").get() as { c: number };
  const tagCount = tagCountRow.c;

  const attachmentCountRow = db.prepare("SELECT COUNT(*) as c FROM attachments").get() as { c: number };
  const attachmentCount = attachmentCountRow.c;

  const linkCountRow = db.prepare("SELECT COUNT(*) as c FROM (SELECT DISTINCT source_id, target_id, relationship FROM links WHERE target_id IS NOT NULL)").get() as { c: number };
  const linkCount = linkCountRow.c;

  // Total content bytes. CAST(content AS BLOB) forces SQLite's LENGTH() to
  // count UTF-8 BYTES rather than characters (bare LENGTH on TEXT returns a
  // char count, which undercounts multibyte content). COALESCE because SUM
  // over zero rows is NULL. See VaultStats.contentBytes for the rationale.
  const contentBytesRow = db
    .prepare("SELECT COALESCE(SUM(LENGTH(CAST(content AS BLOB))), 0) as b FROM notes")
    .get() as { b: number };
  const contentBytes = contentBytesRow.b;

  return {
    totalNotes,
    earliestNote: earliestRow
      ? { id: earliestRow.id, createdAt: earliestRow.created_at }
      : null,
    latestNote: latestRow
      ? { id: latestRow.id, createdAt: latestRow.created_at }
      : null,
    notesByMonth: monthRows,
    topTags: topTagRows,
    tagCount,
    attachmentCount,
    linkCount,
    contentBytes,
  };
}


function getScopedVaultStats(
  db: Database,
  topTagsLimit: number,
  tagFilter: string[] | undefined,
  excludeTags: string[],
  folders: readonly string[] | null,
): VaultStats {
  if (tagFilter !== undefined && tagFilter.length === 0) {
    return {
      totalNotes: 0, earliestNote: null, latestNote: null, notesByMonth: [], topTags: [],
      tagCount: 0, attachmentCount: 0, linkCount: 0, contentBytes: 0,
    };
  }
  const tf = tagFilter ?? [];
  const inPh = tf.map(() => "?").join(",");
  const exPh = excludeTags.map(() => "?").join(",");
  const base = tagFilter !== undefined
    ? `SELECT DISTINCT note_id AS id FROM record_names WHERE name IN (${inPh})`
    : `SELECT id FROM notes WHERE 1`;
  const idCol = tagFilter !== undefined ? "note_id" : "id";
  const cte =
    `WITH visible AS (${base}` +
    (excludeTags.length > 0 ? ` AND ${idCol} NOT IN (SELECT note_id FROM record_names WHERE name IN (${exPh}))` : "") +
    (folders ? ` AND ${idCol} IN (SELECT id FROM notes fn WHERE ${inFoldersSql("fn.path")})` : "") +
    `), vn AS (SELECT n.* FROM notes n JOIN visible v ON v.id = n.id)`;
  const a = [...tf, ...excludeTags, ...(folders ? [foldersParam(folders)] : [])];
  const tagClause = tagFilter !== undefined ? `WHERE nt.name IN (${inPh})` : "";
  const one = <T>(sql: string, ...extra: unknown[]) => db.prepare(`${cte} ${sql}`).get(...(a as any[]), ...(extra as any[])) as T;
  const all = <T>(sql: string, ...extra: unknown[]) => db.prepare(`${cte} ${sql}`).all(...(a as any[]), ...(extra as any[])) as T[];

  const totalNotes = one<{ c: number }>("SELECT COUNT(*) as c FROM vn").c;
  const earliest = one<{ id: string; created_at: string } | null>("SELECT id, created_at FROM vn ORDER BY created_at ASC, id ASC LIMIT 1");
  const latest = one<{ id: string; created_at: string } | null>("SELECT id, created_at FROM vn ORDER BY created_at DESC, id DESC LIMIT 1");
  const notesByMonth = all<{ month: string; count: number }>(
    `SELECT strftime('%Y-%m', created_at) AS month, COUNT(*) AS count FROM vn WHERE created_at IS NOT NULL GROUP BY month ORDER BY month ASC`,
  );
  const topTags = all<{ tag: string; count: number }>(
    `SELECT nt.name AS tag, COUNT(*) AS count FROM record_names nt JOIN visible v ON v.id = nt.note_id
     ${tagClause} GROUP BY nt.name ORDER BY count DESC, nt.name ASC LIMIT ?`,
    ...tf, topTagsLimit,
  );
  const tagCount = one<{ c: number }>(
    `SELECT COUNT(DISTINCT nt.name) as c FROM record_names nt JOIN visible v ON v.id = nt.note_id ${tagClause}`,
    ...tf,
  ).c;
  const attachmentCount = one<{ c: number }>("SELECT COUNT(*) as c FROM attachments at JOIN visible v ON v.id = at.note_id").c;
  const linkCount = one<{ c: number }>(
    "SELECT COUNT(*) as c FROM (SELECT DISTINCT l.source_id, l.target_id, l.relationship FROM links l WHERE l.source_id IN (SELECT id FROM visible) AND l.target_id IN (SELECT id FROM visible))",
  ).c;
  const contentBytes = one<{ b: number }>("SELECT COALESCE(SUM(LENGTH(CAST(content AS BLOB))), 0) as b FROM vn").b;
  return {
    totalNotes,
    earliestNote: earliest ? { id: earliest.id, createdAt: earliest.created_at } : null,
    latestNote: latest ? { id: latest.id, createdAt: latest.created_at } : null,
    notesByMonth,
    topTags,
    tagCount,
    attachmentCount,
    linkCount,
    contentBytes,
  };
}

// ---- Vault map (front-door structural orientation) ----

/** Shared bucket-expression for the top-level path segment: the text before
 *  the first `/`, or the whole path when it has none. Applied to whichever
 *  `path` column reference the caller substitutes in (`path` or `n.path`). */
function pathBucketExpr(pathCol: string): string {
  return `CASE WHEN instr(${pathCol}, '/') > 0 THEN substr(${pathCol}, 1, instr(${pathCol}, '/') - 1) ELSE ${pathCol} END`;
}

/**
 * Compute the compact structural map `vault-info` surfaces for one-call
 * orientation: total note count, every tag currently carried by at least one
 * note with its membership count, and every top-level path "bucket" (the
 * first `/`-delimited segment of `path`) with its note count — plus a count
 * of notes with no path at all (excluded from `path_buckets`, nothing to
 * bucket). Counts only, no content; three grouped-COUNT queries, safe on
 * large vaults.
 *
 * `opts.tagFilter`, when the KEY IS PRESENT, restricts every count to notes
 * reachable through that exact tag-name set (an `IN`-clause join through
 * `note_tags`) — the scope-aware path a tag-scoped caller's already-expanded
 * allowlist takes (server layer; core stays scope-unaware, it just filters
 * by the plain tag-name list it's given). An empty array is a valid,
 * meaningful filter — "nothing is in scope" — and short-circuits to an
 * all-zero map WITHOUT falling through to the unfiltered/full-vault query;
 * only OMITTING `tagFilter` entirely computes the vault-wide map.
 *
 * `opts.excludeTags` (vault#766 private tags) removes every note carrying ANY
 * of those exact tag names from all four counts — deny wins over
 * `tagFilter`. The server layer resolves the caller's denied tag names; core
 * just subtracts.
 *
 * `opts.folders` counts only notes in one of those folders (a grant's, folders.ts).
 *
 * `opts.withoutHidden` leaves out records of the types the person hides, whatever else they carry (the brief's
 * examples, {@link getBriefMap}).
 */
export function getVaultMap(
  db: Database,
  opts?: { tagFilter?: string[]; excludeTags?: string[]; folders?: readonly string[]; withoutHidden?: boolean },
): VaultMap {
  const hasFilter = opts !== undefined && opts.tagFilter !== undefined;
  const tagFilter = opts?.tagFilter ?? [];
  const excludeTags = opts?.excludeTags ?? [];

  if (hasFilter && tagFilter.length === 0) {
    return { total_notes: 0, tags: [], path_buckets: [], unfiled_notes: 0 };
  }

  if (hasFilter || excludeTags.length > 0 || opts?.folders || opts?.withoutHidden) {
    // One CTE of the note ids that count. Every count reads from it. A scoped caller is told only the names in its own filter.
    const { cte, args } = visibleNotesCte(opts ?? {});
    const totalRow = db.prepare(`${cte} SELECT COUNT(*) as c FROM visible`).get(...args) as { c: number };
    const tagRows = db
      .prepare(
        `${cte}
         SELECT nt.name AS name, COUNT(*) AS count
         FROM record_names nt JOIN visible v ON v.id = nt.note_id
         ${hasFilter ? `WHERE nt.name IN (${tagFilter.map(() => "?").join(",")})` : ""}
         GROUP BY nt.name
         ORDER BY count DESC, name ASC`,
      )
      .all(...args, ...tagFilter) as { name: string; count: number }[];
    const bucketRows = db
      .prepare(
        `${cte}
         SELECT ${pathBucketExpr("n.path")} AS name, COUNT(*) AS count
         FROM notes n JOIN visible v ON v.id = n.id
         WHERE n.path IS NOT NULL
         GROUP BY name
         ORDER BY count DESC, name ASC`,
      )
      .all(...args) as { name: string; count: number }[];
    const unfiledRow = db
      .prepare(`${cte} SELECT COUNT(*) as c FROM notes n JOIN visible v ON v.id = n.id WHERE n.path IS NULL`)
      .get(...args) as { c: number };

    return {
      total_notes: totalRow.c,
      tags: withKinds(db, tagRows),
      path_buckets: bucketRows,
      unfiled_notes: unfiledRow.c,
    };
  }

  const totalRow = db.prepare("SELECT COUNT(*) as c FROM notes").get() as { c: number };

  const tagRows = db
    .prepare(
      `SELECT name, COUNT(*) AS count
       FROM record_names
       GROUP BY name
       ORDER BY count DESC, name ASC`,
    )
    .all() as { name: string; count: number }[];

  const bucketRows = db
    .prepare(
      `SELECT ${pathBucketExpr("path")} AS name, COUNT(*) AS count
       FROM notes
       WHERE path IS NOT NULL
       GROUP BY name
       ORDER BY count DESC, name ASC`,
    )
    .all() as { name: string; count: number }[];

  const unfiledRow = db
    .prepare("SELECT COUNT(*) as c FROM notes WHERE path IS NULL")
    .get() as { c: number };

  return {
    total_notes: totalRow.c,
    tags: withKinds(db, tagRows),
    path_buckets: bucketRows,
    unfiled_notes: unfiledRow.c,
  };
}

/** `WITH visible AS (…)`: the ids {@link getVaultMap}'s options leave, each once, and the values it binds. */
function visibleNotesCte(opts: { tagFilter?: string[]; excludeTags?: string[]; folders?: readonly string[]; withoutHidden?: boolean }): { cte: string; args: string[] } {
  const named = (names: string[]) => `SELECT note_id FROM record_names WHERE name IN (${names.map(() => "?").join(",")})`;
  const excluded = opts.excludeTags ?? [];
  const where = [
    ...(opts.tagFilter ? [`id IN (${named(opts.tagFilter)})`] : []),
    ...(excluded.length > 0 ? [`id NOT IN (${named(excluded)})`] : []),
    ...(opts.folders ? [inFoldersSql("notes.path")] : []),
    ...(opts.withoutHidden ? [`id NOT IN (SELECT note_id FROM record_types WHERE type_name IN (${PERSON_HIDDEN_TYPES_SQL}))`] : []),
  ];
  return {
    cte: `WITH visible AS (SELECT id FROM notes${where.length > 0 ? ` WHERE ${where.join(" AND ")}` : ""})`,
    args: [...(opts.tagFilter ?? []), ...excluded, ...(opts.folders ? [foldersParam(opts.folders)] : [])],
  };
}

/**
 * What the connect-time brief shows of the map: `hidden`, the types the person hides with how many of their records
 * this caller may see, most first; and `map`, the map without those records, so the brief never holds one up as the
 * way things are kept here. Null when nothing is hidden: the plain map is the brief's then. A type outside a scoped
 * caller's names is never listed, though a record of one that it sees by another name is still no example.
 */
export function getBriefMap(db: Database, opts: { tagFilter?: string[]; excludeTags?: string[]; folders?: readonly string[] } = {}): { hidden: VaultMapEntry[]; map: VaultMap } | null {
  const all = [...personHiddenTypeNames(db)];
  if (all.length === 0) return null;
  const names = all.filter((n) => opts.tagFilter === undefined || opts.tagFilter.includes(n));
  const { cte, args } = visibleNotesCte(opts);
  const hidden = names.length === 0 ? [] : (db
    .prepare(
      `${cte} SELECT rt.type_name AS name, COUNT(*) AS count, 'type' AS kind FROM record_types rt JOIN visible v ON v.id = rt.note_id
       WHERE rt.type_name IN (SELECT value FROM json_each(?)) GROUP BY rt.type_name ORDER BY count DESC, name ASC`,
    )
    .all(...args, JSON.stringify(names)) as VaultMapEntry[]);
  if (hidden.length === 0 && opts.tagFilter === undefined) return null;
  return { hidden, map: getVaultMap(db, { ...opts, withoutHidden: true }) };
}

/** Each counted name with its kind (T-476 structsims): a reader of the map can tell a type from a plain tag. */
function withKinds(db: Database, rows: { name: string; count: number }[]): VaultMapEntry[] {
  if (rows.length === 0) return rows;
  const kinds = tagKinds(db);
  return rows.map((r) => ({ ...r, kind: kinds.get(r.name) ?? "tag" }));
}

// ---- Bulk Operations ----

export interface BulkNoteInput {
  content: string;
  id?: string;
  path?: string;
  tags?: string[];
  metadata?: Record<string, unknown>;
  created_at?: string;
  extension?: string;
  /** Write-attribution (vault#298) — see WriteContext. Per-item so a batch can
   *  carry the same actor/via on every row. */
  actor?: string | null;
  via?: string | null;
}

export function createNotes(db: Database, inputs: BulkNoteInput[]): Note[] {
  const results: Note[] = [];

  transaction(db, () => {
    for (const input of inputs) {
      results.push(
        createNote(db, input.content, {
          id: input.id,
          path: input.path,
          tags: input.tags,
          metadata: input.metadata,
          created_at: input.created_at,
          extension: input.extension,
          actor: input.actor,
          via: input.via,
        }),
      );
    }
  });

  return results;
}

export function batchTag(db: Database, noteIds: string[], tags: string[]): number {
  const isTypeStmt = db.prepare("SELECT 1 FROM types WHERE name = ?");
  const insertRecordType = db.prepare("INSERT OR IGNORE INTO record_types (note_id, type_name) VALUES (?, ?)");
  const insertTag = db.prepare("INSERT OR IGNORE INTO tags (name) VALUES (?)");
  const insertNoteTag = db.prepare("INSERT OR IGNORE INTO note_tags (note_id, tag_name) VALUES (?, ?)");
  const bareTags = tags.map(stripTagHash).filter((t) => t !== "");
  let count = 0;

  transaction(db, () => {
    const typeFlags = bareTags.map((tag) => {
      const isT = !!isTypeStmt.get(tag);
      if (!isT) insertTag.run(tag);
      return isT;
    });
    for (const noteId of noteIds) {
      for (let i = 0; i < bareTags.length; i++) {
        if (typeFlags[i]) insertRecordType.run(noteId, bareTags[i]!);
        else insertNoteTag.run(noteId, bareTags[i]!);
        count++;
      }
    }
  });

  return count;
}

export function batchUntag(db: Database, noteIds: string[], tags: string[]): number {
  const delTag = db.prepare("DELETE FROM note_tags WHERE note_id = ? AND tag_name = ?");
  const delType = db.prepare("DELETE FROM record_types WHERE note_id = ? AND type_name = ?");
  const bareTags = tags.map(stripTagHash).filter((t) => t !== "");
  let count = 0;

  transaction(db, () => {
    for (const noteId of noteIds) {
      for (const tag of bareTags) {
        delTag.run(noteId, tag);
        delType.run(noteId, tag);
        count++;
      }
    }
  });

  return count;
}

// ---- Internal ----

interface NoteRow {
  id: string;
  content: string;
  path: string | null;
  metadata: string | null;
  created_at: string;
  updated_at: string | null;
  extension: string | null;
  // Write-attribution (vault#298). All four nullable — NULL on legacy rows and
  // on writes that carried no attribution context. A v22 vault reading these
  // before its migration runs would see them absent on the row object
  // (`SELECT *` simply omits non-existent columns); `?? null` normalizes.
  created_by?: string | null;
  created_via?: string | null;
  last_updated_by?: string | null;
  last_updated_via?: string | null;
}

function rowToNote(row: NoteRow): Note {
  // `metadata` is always present on the wire — NULL/"{}"/unparseable all
  // collapse to `{}` rather than an absent key. `tags` is already always
  // `[]` (see getNote/queryNotes/searchNotes hydration below); this keeps
  // the note shape internally consistent and fixes a real third-party
  // crash on clients that assumed `note.metadata` always exists.
  let metadata: Record<string, unknown> = {};
  if (row.metadata && row.metadata !== "{}") {
    try { metadata = JSON.parse(row.metadata); } catch {}
  }
  return {
    id: row.id,
    content: row.content,
    path: row.path ?? undefined,
    // `extension` is NOT NULL DEFAULT 'md' in v18+, but rows under a v17
    // migration window might briefly read as NULL. Fall back to "md" so
    // callers never see a missing extension.
    extension: row.extension ?? "md",
    metadata,
    createdAt: row.created_at,
    // Legacy notes (pre-#70) may have NULL updated_at. Fall back to created_at
    // so the optimistic-concurrency contract always has a real token to echo.
    updatedAt: row.updated_at ?? row.created_at,
    // Write-attribution (vault#298). NULL passes through verbatim — a missing
    // author is meaningful ("pre-attribution / unknown"), so we don't coerce
    // to a placeholder. `?? null` collapses both SQL NULL and an absent column
    // (pre-migration read) to the same `null`.
    createdBy: row.created_by ?? null,
    createdVia: row.created_via ?? null,
    lastUpdatedBy: row.last_updated_by ?? null,
    lastUpdatedVia: row.last_updated_via ?? null,
  };
}

/**
 * Whether an aggregate's `group_by` groups by type name (schema 34): `"type"`, unless the vault has an indexed field
 * called `type`, which kept its meaning from before (the field's values). The doors use it too, to scrub type-name
 * groups a tag-scoped key can't see.
 */
export function groupsByTypeName(db: Database, groupBy: unknown): boolean {
  return groupBy === "type" && getIndexedField(db, "type") === null;
}
