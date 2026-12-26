/**
 * `vault doctor` — read-only taxonomy/metadata integrity scan (vault#552).
 *
 * NOT to be confused with `parachute-vault doctor` (the CLI's install/daemon
 * diagnostic in `src/cli.ts` — port reachability, config sanity, launchd/
 * systemd registration). This module answers a different question: "did my
 * tag reorg (rename/merge/delete) leak?" It never auto-fixes — every finding
 * carries a suggested `remedy` the caller applies deliberately (usually via
 * `rename-tag`/`merge-tags`/`prune-schema`/another `update-tag` call).
 *
 * Scans:
 *   - `dangling_parent_name`   — a `parent_names` entry naming a tag with no
 *     identity row.
 *   - `parent_names_cycle`     — a tag that reaches itself through its
 *     declared ancestor chain (traversal is cycle-safe; this just SURFACES
 *     data that predates the vault#552 write-time cycle guard, or was
 *     written by a path that bypasses it).
 *   - `mixed_type_indexed_field` — a note whose `metadata.<field>` JSON type
 *     disagrees with the field's declared indexed sqlite type. This is the
 *     WS4 typed-index "poison precursor": inconsistent column affinity
 *     coercion silently breaks ordering/comparison across rows. The finding
 *     shape here is intentionally reusable as WS4's migration pre-flight.
 *   - `orphaned_indexed_field_declarer` — an `indexed_fields` row naming a
 *     declarer tag with no `tags` row (overlaps `prune-schema`, which is the
 *     suggested remedy).
 *   - `dead_tag_metadata_reference` — HEURISTIC, always labeled `heuristic:
 *     true`. A metadata key is used elsewhere in the vault with values that
 *     ARE live tag names (establishing "this key holds tag-shaped values");
 *     a value under the same key that does NOT match any live tag is
 *     flagged as a possible stale reference to a renamed/merged/deleted tag
 *     — the PM's `metadata.epic` drift class from the #552 write-up. Vault
 *     has no history of past tag names, so this can never be certain —
 *     hence heuristic. Skips any key declared as an ENUM field on any tag
 *     schema (vault#570) — an enum is a closed, schema-governed vocabulary
 *     (drift there already surfaces as `enum_mismatch` validation, not this
 *     heuristic), so one enum value coincidentally matching an unrelated
 *     live tag name (e.g. a `status` enum with `"active"`/`"archived"`/
 *     `"done"` where some other tag happens to be named "archived") no
 *     longer drags the enum's OTHER legitimate values into a false
 *     "stale tag reference" finding.
 *
 *   - `mixed_type_field`        — (0.9.2) a field that ISN'T indexed, declared
 *     or not, holding values of more than one data type (string, number,
 *     boolean, array, object). Indexed fields keep their own finding above.
 *   - `declared_reference_gap`  — (0.9.2) a field whose text values name an
 *     existing record (its path, `[[path]]`, or id) in most records that
 *     carry it, but that no type declares `reference`.
 *   - `near_names`              — (0.9.2) two type names, or two field names,
 *     one edit apart (case aside). Advice only (`info`): `meeting` and
 *     `meetings` may both be meant.
 *
 *   - `dotted_type_name`        — a type whose first part has a dot (`v1.2`,
 *     `dev.example.app/thing`): such names are an app's own or shared types
 *     now, so only admin may change one. One from before the rule stays the
 *     owner's.
 *
 *   - `indexed_field_limit`     — (0.9.2, unscoped only) the vault holds
 *     INDEXED_FIELD_LIMIT (88) indexed fields or more: `info` at the limit,
 *     `warning` over it. The report also carries `indexed_fields:
 *     {count, limit}` on unscoped runs.
 *
 * Performance (T-624): the per-note checks (`mixed_type_indexed_field`,
 * `dead_tag_metadata_reference`, `mixed_type_field`, `declared_reference_gap`,
 * `near_names`) share one streaming pass over `notes`, one JSON.parse per
 * record. Before, each indexed field cost its own scan of every record. The
 * history checks keep their queries in history.ts and read storage stats once.
 * A tag-scoped run loads scope from `note_tags` in batched queries, not one
 * query per note. On a synthetic 15,000-record, 750 MB vault (150,000
 * versions, 60 indexed fields) an unscoped run takes about 0.6 s (it took
 * 4.0 s) and a wide scoped run about 0.2 s (it took 3.6 s).
 *
 * Tag-scope (vault#552): pass `allowedTags` (the caller's EXPANDED
 * allowlist, e.g. from `expandTokenTagScope`) to restrict every finding to
 * in-scope tags/fields/notes. `null` (or omitted) — the default — scans the
 * whole vault. The scan is re-run with the allowlist rather than filtering
 * an unscoped result afterward, so the `summary` counts never leak
 * out-of-scope activity.
 */

import { Database } from "bun:sqlite";
import { BUILTINS, builtinOf, isBuiltinType, validateBuiltinRecord } from "./builtin-types.js";
import { historyTablesPresent, deletedHistoryStats, historyStorageStats, topNotesByHistoryBytes, readBlobContent, HistoryDeltaOrphanError } from "./history.js";
import { readCompactStates, type CompactState } from "./history-compact-state.js";
import { loadTagHierarchy, findHierarchyCycles, nearName } from "./tag-hierarchy.js";
import { loadSchemaConfig, resolveNoteSchemas, validateNote, type ResolvedSchemas } from "./schema-defaults.js";
import { listIndexedFields, findUnusedIndexedFields, pruneOrphanedIndexedFields, INDEXED_FIELD_LIMIT, type IndexedField } from "./indexed-fields.js";
import { tagKinds, typeKindReport } from "./tag-kind.js";
import { hasDottedRoot, isNamespacedType } from "./type-names.js";
import { pathTitle } from "./paths.js";
import { computeDisplayTitle } from "./display-title.js";
import { IN_VIA_JSON_EACH, jsonEachParam } from "./sql-in.js";
import { isScopeFrozen } from "./wikilinks.js";

/**
 * Stream rows via `stmt.iterate()` when the SQLite driver supports it (bun:sqlite),
 * keeping peak RAM bounded; fall back to `stmt.all()` on minimal shims.
 */
function iterateRows<T>(stmt: ReturnType<Database["prepare"]>, ...params: unknown[]): Iterable<T> {
  const s = stmt as unknown as { iterate?: (...args: unknown[]) => Iterable<T>; all: (...args: unknown[]) => T[] };
  return typeof s.iterate === "function" ? s.iterate(...params) : s.all(...params);
}

export interface HistoryAuditPage {
  checked: number;
  corrupt: number;
  examples: string[];
  complete: boolean;
  next_after: string | null;
}

/** Read-only keyset page. Budgets apply between blobs, not inside one decode.
 * A sequence of pages is not a snapshot: use a consistent backup for a complete audit.
 */
export function auditHistoryBlobs(db: Database, after = "", maxBlobs = 100, budgetMs = 250): HistoryAuditPage {
  if (after !== "" && !/^[a-f0-9]{64}$/.test(after)) throw new Error("history_after must be a SHA-256 hash");
  if (!Number.isInteger(maxBlobs) || maxBlobs < 1 || maxBlobs > 500) throw new Error("history_max_blobs must be an integer from 1 to 500");
  if (!Number.isInteger(budgetMs) || budgetMs < 1 || budgetMs > 1000) throw new Error("history_budget_ms must be an integer from 1 to 1000");
  const page: HistoryAuditPage = { checked: 0, corrupt: 0, examples: [], complete: true, next_after: null };
  if (!historyTablesPresent(db)) return page;
  const start = performance.now();
  const stmt = db.prepare("SELECT hash FROM note_blobs WHERE hash > ? ORDER BY hash LIMIT ?");
  let cursor = after;
  for (const row of iterateRows<{ hash: string }>(stmt, after, maxBlobs + 1)) {
    if (page.checked >= maxBlobs || (page.checked > 0 && performance.now() - start >= budgetMs)) {
      page.complete = false;
      page.next_after = cursor;
      break;
    }
    let damaged = false;
    try {
      // readBlobContent checks the body's hash against row.hash itself (identity_mismatch).
      damaged = readBlobContent(db, row.hash) === null;
    } catch (error) {
      // Operational database failures must abort, not masquerade as corruption.
      if (!(error instanceof HistoryDeltaOrphanError)) throw error;
      damaged = true;
    }
    page.checked++;
    cursor = row.hash;
    if (damaged) { page.corrupt++; if (page.examples.length < 5) page.examples.push(row.hash); }
  }
  return page;
}

export type DoctorFindingType =
  | "dangling_parent_name"
  | "parent_names_cycle"
  | "mixed_type_indexed_field"
  | "orphaned_indexed_field_declarer"
  | "dead_tag_metadata_reference"
  | "deleted_note_history"
  | "history_storage"
  | "history_delta_orphan"
  | "history_content_audit"
  | "history_compact_state_drift"
  | "history_by_type"
  | "tag_used_like_type"
  | "mixed_type_field"
  | "declared_reference_gap"
  | "near_names"
  | "dotted_type_name"
  | "indexed_field_limit"
  | "record_fails_type"
  | "frozen_links"
  | "schema_drift"
  | "orphaned_asset";

/** A file present on disk under a vault's `assets/` directory (provided by the door for deep scans). */
export interface AssetFileEntry {
  /** Canonical `/`-separated path relative to the vault's `assets/` root. */
  relPath: string;
  /** File size in bytes. */
  size: number;
  /** Last modification timestamp in milliseconds since Unix epoch. */
  mtimeMs: number;
}

/** Most files the orphan scan lists, so a deep doctor never walks an unbounded folder on the request thread. */
export const ORPHAN_ASSET_SCAN_CAP = 100_000;

/** Default grace window for unreferenced files in `assets/` (1 hour, matching FRESH_UPLOAD_WINDOW_MS). */
export const ORPHAN_ASSET_GRACE_MS = 60 * 60 * 1000;

/** Bound on records validated for schema enum/strict drift per doctor scan. */
const SCHEMA_DRIFT_SCAN_CAP = 50_000;

export type DoctorSeverity = "error" | "warning" | "info";

export interface DoctorFinding {
  type: DoctorFindingType;
  severity: DoctorSeverity;
  /** The tag / field / metadata-key this finding is about. */
  subject: string;
  detail: string;
  remedy: string;
  /**
   * True ONLY for `dead_tag_metadata_reference` — flags the finding as a
   * best-effort inference (no tag-rename history exists to confirm it),
   * never present (not even `false`) on the other, structurally-certain
   * finding types.
   */
  heuristic?: true;
}

export interface DoctorReport {
  findings: DoctorFinding[];
  summary: string;
  scanned_at: string;
  /**
   * (0.9.2) Indexed fields against the ceiling every Parachute holds
   * (`INDEXED_FIELD_LIMIT`). Unscoped runs only: the count is vault-wide.
   */
  indexed_fields?: { count: number; limit: number };
  history_audit?: HistoryAuditPage;
  /**
   * The five types whose records hold the most past versions, most first. `max_versions` is the cap those records
   * follow (the type's own or an ancestor's), null for none. A record with two types counts under both. Unscoped runs
   * only, and only when a typed record has a version.
   */
  history_by_type?: { type: string; records: number; versions: number; max_versions: number | null }[];
}

export interface DoctorScanOpts {
  /**
   * The caller's expanded tag allowlist (root ∪ descendants). `null`
   * (default) scans the whole vault. See the module doc comment for how
   * each finding type is scoped.
   */
  allowedTags?: Set<string> | null;
  /**
   * Per-note visibility predicate over a note's FULL tag set (vault#766).
   * The server layer builds it from `noteWithinTagScope`, so a note hidden
   * by a private co-tag (deny wins) is out of scope here too. The note's
   * id rides along, for a scope that also depends on where the note is. When omitted,
   * a scoped run falls back to "any tag in `allowedTags`" (core callers
   * without a server-layer scope). Ignored when `allowedTags` is null.
   */
  noteTagsInScope?: (tags: string[], noteId?: string) => boolean;
  deep?: boolean;
  history_after?: string;
  history_max_blobs?: number;
  history_budget_ms?: number;
  /** List orphaned `assets/` files on a deep scan. Their names carry upload names, so the door sets this only for an
   *  unscoped admin (store.doctor supplies `listAssetFiles` then). */
  assets?: boolean;
  /** Door-supplied callback listing files under the vault's `assets/` folder (checked when `deep` and `assets`). */
  listAssetFiles?: (max: number) => AssetFileEntry[];
  /** Grace window (ms) before flagging an unreferenced `assets/` file (default: 1 hour). */
  orphanAssetGraceMs?: number;
  /** Clock override (ms) for deterministic orphan-asset grace checks. */
  nowMs?: number;
}

/** Cap on exemplar note IDs embedded in a finding's `detail` (vault#552 — keep report bodies bounded). */
const MAX_EXEMPLARS = 5;

/** Threshold for using PK-indexed `IN (json_each(?))` vs streaming full scan of `notes` on scoped runs. */
const SCOPED_INDEX_LOOKUP_LIMIT = 2000;

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

/**
 * T-678: a remedy that only an admin key can carry out says so, in these words, so an AI on a write key neither retries
 * the refused call nor deletes and rebuilds records to get around it (cold-agent runs did both).
 */
const NEEDS_ADMIN = "needs an admin key: ask the owner to reconnect with admin, or make the change in their Parachute app";

// ---------------------------------------------------------------------------
// Tag facts the per-note scans need (the tags table is small; read it once).
// ---------------------------------------------------------------------------

interface DeclaredFieldInfo {
  tag: string;
  type?: string;
  hasEnum?: boolean;
}

interface TagSnapshot {
  allTags: Set<string>;
  /** Types (effective kind, `tag-kind.ts`) within `allowedTags` when scoped, in `tags` row order. */
  allowedTypeNames: Set<string>;
  /** Keys declared as an enum on ANY tag's schema (vault#570), vault-wide. */
  enumFieldKeys: Set<string>;
  declared: Map<string, DeclaredFieldInfo[]>;
  /** Full resolved schema config loaded once for enum/strict drift checks. */
  schemas: ResolvedSchemas;
}

function loadTagSnapshot(db: Database, allowedTags: Set<string> | null): TagSnapshot {
  const kinds = tagKinds(db);
  const allowedTypeNames = new Set<string>();
  for (const [name, kind] of kinds) {
    if (kind === "type" && (!allowedTags || allowedTags.has(name))) allowedTypeNames.add(name);
  }
  // Schema-declared enum fields (vault#570): a metadata key declared as an enum on ANY user type's schema is a closed,
  // schema-governed vocabulary, skipped by the dead-tag heuristic (built-in fields like parachute/view.kind are excluded
  // so they don't suppress dead-tag findings on user records).
  const enumFieldKeys = new Set<string>();
  const userFieldRows = db
    .prepare("SELECT fields FROM types WHERE origin = 'user' AND fields IS NOT NULL AND fields != '{}'")
    .all() as { fields: string }[];
  for (const r of userFieldRows) {
    let parsed: unknown;
    try { parsed = JSON.parse(r.fields); } catch { continue; }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
    for (const [key, spec] of Object.entries(parsed as Record<string, { enum?: unknown }>)) {
      if (Array.isArray(spec?.enum) && spec.enum.length > 0) enumFieldKeys.add(key);
    }
  }
  return { allTags: new Set(kinds.keys()), allowedTypeNames, enumFieldKeys, declared: declaredFields(db, allowedTags), schemas: loadSchemaConfig(db) };
}

/** Field name → [type, its declared data type, whether it declares an enum] for every type (in scope) that declares it. */
function declaredFields(db: Database, allowedTags: Set<string> | null): Map<string, DeclaredFieldInfo[]> {
  const out = new Map<string, DeclaredFieldInfo[]>();
  const rows = db.prepare("SELECT name, fields FROM types WHERE origin = 'user' AND fields IS NOT NULL AND fields != '{}'").all() as { name: string; fields: string }[];
  for (const r of rows) {
    if (allowedTags && !allowedTags.has(r.name)) continue;
    let fields: unknown;
    try { fields = JSON.parse(r.fields); } catch { continue; }
    if (!fields || typeof fields !== "object" || Array.isArray(fields)) continue;
    for (const [k, spec] of Object.entries(fields as Record<string, any>)) {
      const list = out.get(k) ?? [];
      list.push({
        tag: r.name,
        type: typeof spec?.type === "string" ? spec.type : undefined,
        ...(Array.isArray(spec?.enum) && spec.enum.length > 0 ? { hasEnum: true } : {}),
      });
      out.set(k, list);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Batched scope + type membership loader (zero N+1 queries on note_tags).
// ---------------------------------------------------------------------------

interface ScopeAndTypes {
  /** Null when unscoped; otherwise exact set of in-scope note IDs (or null if `admitsUntagged` is true). */
  generalScopeSet: Set<string> | null;
  /** Exact predicate for general scans when `admitsUntagged` is true (uncommon test predicates). */
  generalScopeFn: ((id: string) => boolean) | null;
  /** Null when unscoped; otherwise exact set of note IDs visible to field-shape scans. */
  fieldShapesScopeSet: Set<string> | null;
  /** Per-note allowed `type` tags (kind === 'type' and within `allowedTags`). */
  noteTypes: Map<string, string[]>;
  /** Tag -> note count (all tags on unscoped runs; allowed types within fieldShapesScope on scoped runs). */
  tagCounts: Map<string, number>;
}

function loadScopeAndTypes(
  db: Database,
  allowedTags: Set<string> | null,
  noteTagsInScope: ((tags: string[], noteId?: string) => boolean) | undefined,
  allowedTypeNames: Set<string>,
): ScopeAndTypes {
  const noteTypes = new Map<string, string[]>();
  const tagCounts = new Map<string, number>();

  if (allowedTags === null) {
    for (const r of iterateRows<{ name: string; n: number }>(
      db.prepare("SELECT name, COUNT(*) AS n FROM record_names GROUP BY name"),
    )) {
      tagCounts.set(r.name, r.n);
    }
    if (allowedTypeNames.size > 0) {
      const stmt = db.prepare(`SELECT note_id, type_name AS tag_name FROM record_types WHERE type_name IN ${IN_VIA_JSON_EACH}`);
      for (const r of iterateRows<{ note_id: string; tag_name: string }>(stmt, jsonEachParam([...allowedTypeNames]))) {
        let list = noteTypes.get(r.note_id);
        if (!list) noteTypes.set(r.note_id, (list = []));
        list.push(r.tag_name);
      }
    }
    return { generalScopeSet: null, generalScopeFn: null, fieldShapesScopeSet: null, noteTypes, tagCounts };
  }

  const admitsUntagged = noteTagsInScope ? noteTagsInScope([]) : false;
  const fieldShapesScopeSet = new Set<string>();

  if (allowedTags.size === 0 && !noteTagsInScope) {
    return { generalScopeSet: fieldShapesScopeSet, generalScopeFn: null, fieldShapesScopeSet, noteTypes, tagCounts };
  }

  if (!noteTagsInScope) {
    const allowedParam = jsonEachParam([...allowedTags]);
    const stmt = db.prepare(`SELECT DISTINCT note_id FROM record_names WHERE name IN ${IN_VIA_JSON_EACH}`);
    for (const r of iterateRows<{ note_id: string }>(stmt, allowedParam)) {
      fieldShapesScopeSet.add(r.note_id);
    }
    if (allowedTypeNames.size > 0 && fieldShapesScopeSet.size > 0) {
      const typeStmt = db.prepare(`SELECT note_id, type_name AS tag_name FROM record_types WHERE type_name IN ${IN_VIA_JSON_EACH}`);
      for (const r of iterateRows<{ note_id: string; tag_name: string }>(typeStmt, jsonEachParam([...allowedTypeNames]))) {
        if (!fieldShapesScopeSet.has(r.note_id)) continue;
        let list = noteTypes.get(r.note_id);
        if (!list) noteTypes.set(r.note_id, (list = []));
        list.push(r.tag_name);
        tagCounts.set(r.tag_name, (tagCounts.get(r.tag_name) ?? 0) + 1);
      }
    }
    return {
      generalScopeSet: fieldShapesScopeSet,
      generalScopeFn: null,
      fieldShapesScopeSet,
      noteTypes,
      tagCounts,
    };
  }

  const tagsByNote = new Map<string, string[]>();
  for (const r of iterateRows<{ note_id: string; tag_name: string }>(db.prepare("SELECT note_id, name AS tag_name FROM record_names"))) {
    let list = tagsByNote.get(r.note_id);
    if (!list) tagsByNote.set(r.note_id, (list = []));
    list.push(r.tag_name);
  }
  const admitted = new Set<string>();
  const denied = new Set<string>();
  for (const [noteId, tags] of tagsByNote) {
    if (!noteTagsInScope(tags, noteId)) {
      denied.add(noteId);
      continue;
    }
    admitted.add(noteId);
    if (!tags.some((t) => allowedTags.has(t))) continue;
    fieldShapesScopeSet.add(noteId);
    for (const t of tags) {
      if (!allowedTypeNames.has(t)) continue;
      let list = noteTypes.get(noteId);
      if (!list) noteTypes.set(noteId, (list = []));
      list.push(t);
      tagCounts.set(t, (tagCounts.get(t) ?? 0) + 1);
    }
  }
  return admitsUntagged
    ? { generalScopeSet: null, generalScopeFn: (id: string) => !denied.has(id), fieldShapesScopeSet, noteTypes, tagCounts }
    : { generalScopeSet: admitted, generalScopeFn: null, fieldShapesScopeSet, noteTypes, tagCounts };
}

// ---------------------------------------------------------------------------
// Main entry point
// ---------------------------------------------------------------------------

export function runDoctorScan(db: Database, opts?: DoctorScanOpts): DoctorReport {
  const allowedTags = opts?.allowedTags ? new Set(opts.allowedTags) : null;
  if (opts?.deep && allowedTags !== null) throw new Error("deep history audit requires an unrestricted session");

  const tags = loadTagSnapshot(db, allowedTags);
  const indexedFields = listIndexedFields(db);
  const indexedCount = allowedTags === null ? indexedFields.length : null;
  const scope = loadScopeAndTypes(db, allowedTags, opts?.noteTagsInScope, tags.allowedTypeNames);

  // Single streaming pass over `notes` computing mixed-type indexed fields,
  // dead-tag metadata references, field stats, and reference-gap inputs.
  const noteScan = scanNotesSinglePass(db, allowedTags, tags, indexedFields, scope);

  const byType = allowedTags === null ? historyByType(db, tags.schemas) : null;

  const findings: DoctorFinding[] = [
    ...scanDanglingParentNames(db, allowedTags),
    ...scanParentNamesCycles(db, allowedTags),
    ...buildDottedTypeFindings(tags.allowedTypeNames),
    ...buildMixedTypeIndexedFindings(db, noteScan.indexedTrackers, allowedTags),
    ...scanOrphanedIndexedFieldDeclarers(db, allowedTags),
    ...buildDeadTagMetadataFindings(noteScan.deadMeta),
    ...(allowedTags === null ? scanHistoryHealth(db) : []),
    ...(byType ? buildHistoryByTypeFindings(byType) : []),
    ...(allowedTags === null ? scanTagsUsedLikeTypes(db) : []),
    ...buildMixedTypeFieldFindings(noteScan.fieldStats, indexedFields, tags.declared, allowedTags),
    ...buildReferenceGapFindings(noteScan, tags.declared, scope.noteTypes, allowedTags),
    ...buildNearNameFindings(noteScan.fieldStats, tags.declared, tags.allowedTypeNames, scope.tagCounts, allowedTags === null ? relationshipUse(db) : []),
    ...(allowedTags === null ? scanFrozenLinks(db) : []),
    ...(indexedCount !== null ? scanIndexedFieldLimit(db, indexedCount) : []),
    ...scanRecordFailsType(db, allowedTags),
    ...buildSchemaDriftFindings(noteScan.schemaDrift, noteScan.schemaDriftCapped),
  ];

  const audit = opts?.deep ? auditHistoryBlobs(db, opts.history_after, opts.history_max_blobs, opts.history_budget_ms) : undefined;
  if (audit) findings.push({ type: "history_content_audit", severity: audit.corrupt ? "error" : audit.complete ? "info" : "warning",
    subject: "history content audit page",
    detail: `Checked ${audit.checked} blob(s); ${audit.corrupt} corrupt. ${audit.complete ? "End of scan reached." : "Incomplete: continue with next_after."} Examples: ${audit.examples.join(", ") || "none"}.`,
    remedy: "Continue incomplete scans with history_after=next_after. For snapshot-level assurance, audit a consistent backup. Preserve backups and investigate corruption; this audit never repairs or erases history." });
  // Asset files belong to the whole vault (their names carry upload names): only an unrestricted scan lists them.
  // Only on the first page of a deep audit (no history_after), so paging through history doesn't walk assets/ again.
  if (opts?.deep && opts.assets && opts.listAssetFiles && allowedTags === null && opts.history_after === undefined) {
    findings.push(
      ...scanOrphanedAssets(
        db,
        opts.listAssetFiles,
        opts.orphanAssetGraceMs ?? ORPHAN_ASSET_GRACE_MS,
        opts.nowMs ?? Date.now(),
      ),
    );
  }

  const errors = findings.filter((f) => f.severity === "error").length;
  const warnings = findings.filter((f) => f.severity === "warning").length;
  const infos = findings.filter((f) => f.severity === "info").length;
  const summary =
    findings.length === 0
      ? "clean — no integrity findings"
      : `${findings.length} finding(s): ${errors} error(s), ${warnings} warning(s), ${infos} info(s)`;

  return { findings, summary, scanned_at: new Date().toISOString(),
    ...(indexedCount !== null ? { indexed_fields: { count: indexedCount, limit: INDEXED_FIELD_LIMIT } } : {}),
    ...(byType && byType.types.length > 0 ? { history_by_type: byType.types } : {}),
    ...(audit ? { history_audit: audit } : {}) };
}

// ---------------------------------------------------------------------------
// Indexed-field ceiling (0.9.2). At the limit the next new indexed field is
// refused; over it (a vault that got there before 0.9.2) nothing breaks, but
// the vault can't move to cloud until it's back under.
// ---------------------------------------------------------------------------

function scanIndexedFieldLimit(db: Database, count: number): DoctorFinding[] {
  if (count < INDEXED_FIELD_LIMIT) return [];
  const unused = findUnusedIndexedFields(db).map((u) => u.field);
  const over = count > INDEXED_FIELD_LIMIT;
  return [{
    type: "indexed_field_limit",
    severity: over ? "warning" : "info",
    subject: "indexed fields",
    detail: over
      ? `${count} indexed fields, over the limit of ${INDEXED_FIELD_LIMIT}: every one still works here, but a new indexed field is refused and the vault can't move to cloud (100 columns per table) until it's at ${INDEXED_FIELD_LIMIT} or fewer.`
      : `${count} indexed fields, at the limit of ${INDEXED_FIELD_LIMIT}: the next new indexed field is refused.`,
    remedy: unused.length > 0
      ? `unused indexed fields: ${unused.slice(0, 20).join(", ")}${unused.length > 20 ? `, and ${unused.length - 20} more` : ""}. Run manage-types {action: "prune"} for fields no type declares; for the others drop \`indexed\` (manage-types, on every type that declares the field). Both ${NEEDS_ADMIN}.`
      : `drop \`indexed\` from fields you don't filter or sort by (manage-types); an unindexed field can still be filtered, by a scan. Dropping \`indexed\` ${NEEDS_ADMIN}.`,
  }];
}

// ---------------------------------------------------------------------------
// A. dangling parent_names
// ---------------------------------------------------------------------------

function scanDanglingParentNames(db: Database, allowedTags: Set<string> | null): DoctorFinding[] {
  const rows = db
    .prepare("SELECT name, parents AS parent_names FROM types WHERE parents IS NOT NULL AND parents != '[]'")
    .all() as { name: string; parent_names: string }[];
  const allTypes = new Set(
    (db.prepare("SELECT name FROM types").all() as { name: string }[]).map((r) => r.name),
  );

  const findings: DoctorFinding[] = [];
  for (const row of rows) {
    if (allowedTags && !allowedTags.has(row.name)) continue;
    let parsed: unknown;
    try { parsed = JSON.parse(row.parent_names); } catch { continue; }
    if (!Array.isArray(parsed)) continue;
    for (const parent of parsed) {
      if (typeof parent !== "string" || parent.length === 0) continue;
      if (allTypes.has(parent)) continue;
      findings.push({
        type: "dangling_parent_name",
        severity: "warning",
        subject: row.name,
        detail: `type "${row.name}" declares parent "${parent}", which has no identity row — a typo, a type that was never created, or a rename/delete that didn't update this reference.`,
        remedy: `remove "${parent}" from "${row.name}"'s parent_names (manage-types), or create the missing "${parent}" type if it's meant to exist`,
      });
    }
  }
  return findings;
}

/** Types an app or a domain now owns by their name (type-names.ts). It can't tell one an app brought from one the owner
 *  named that way before the rule, so it lists both. */
function buildDottedTypeFindings(types: Iterable<string>): DoctorFinding[] {
  return [...types].filter(hasDottedRoot).map((name) => ({
    type: "dotted_type_name",
    severity: "warning",
    subject: name,
    detail: `"${name}" has a dot in its first part. ${isNamespacedType(name) ? "That is how an app's own type or a shared one is named (a domain reversed, then a name)" : "Such names are kept for apps' own and shared types (a domain reversed, then a name: dev.example.app/thing), and this isn't one"}. It is still yours, and its records read and write as before; only an admin key may change the type.`,
    remedy: `if an app brought it, nothing to do. If you named it yourself, give it a name without the dot: manage-types {action: "rename", old_name: "${name}", new_name: "..."}. That ${NEEDS_ADMIN}.`,
  }));
}

/** §2.5 & §4.2: report `parachute/held` records and any built-in records failing their type schema, counted per type. */
function scanRecordFailsType(db: Database, allowedTags: Set<string> | null): DoctorFinding[] {
  const findings: DoctorFinding[] = [];
  const counts = new Map<string, { count: number; samples: string[] }>();

  // One read of every record carrying a built-in type (the doctor's statement count stays flat: doctor-perf.test.ts).
  const wanted = BUILTINS.map((b) => b.type).filter((t) => !allowedTags || allowedTags.has(t));
  const rows = wanted.length === 0 ? [] : (db
    .prepare(
      // Driven by record_types' type index: only built-in records are read, never the whole notes table.
      `SELECT rt.type_name AS type_name, n.id, n.path, n.content, n.metadata
         FROM record_types rt JOIN notes n ON n.id = rt.note_id
        WHERE rt.type_name IN (SELECT value FROM json_each(?))`,
    )
    .all(JSON.stringify(wanted)) as { type_name: string; id: string; path: string | null; content: string | null; metadata: string | null }[]);
  const held: { label: string }[] = [];
  for (const r of rows) {
    let fields: Record<string, unknown> = {};
    try { fields = JSON.parse(r.metadata ?? "{}"); } catch {}
    if (r.type_name === "parachute/held") {
      const was = typeof fields.was === "string" ? fields.was : "unknown";
      const why = typeof fields.why === "string" ? fields.why : "";
      held.push({ label: `${r.path ?? r.id} (was ${was}${why ? `: ${why}` : ""})` });
      continue;
    }
    const b = builtinOf(r.type_name);
    if (!b) continue;
    const res = validateBuiltinRecord(b, fields, { content: r.content ?? "" });
    if (res.violations.length === 0) continue;
    const entry = counts.get(b.type) ?? { count: 0, samples: [] };
    entry.count++;
    if (entry.samples.length < 5) entry.samples.push(`${r.path ?? r.id}: ${res.violations[0]!.message}`);
    counts.set(b.type, entry);
  }
  if (held.length > 0) {
    findings.push({
      type: "record_fails_type",
      severity: "warning",
      subject: "parachute/held",
      detail: `${held.length} held record(s) did not fit their built-in type and were set aside whole: ${held.slice(0, 5).map((h) => h.label).join("; ")}.`,
      remedy: `Fix each record's fields and swap types from "parachute/held" back to its intended type (listed in fields.was) in one update-record call.`,
    });
  }

  for (const [typeName, info] of counts) {
    findings.push({
      type: "record_fails_type",
      severity: "error",
      subject: typeName,
      detail: `${info.count} record(s) of built-in type "${typeName}" fail its schema: ${info.samples.join("; ")}.`,
      remedy: `Update the failing fields on each record to match "${typeName}"'s schema (list-types {name: "${typeName}"}).`,
    });
  }
  return findings;
}

// ---------------------------------------------------------------------------
// B. parent_names cycles (pre-existing data — the write-time guard blocks
//    NEW ones; this surfaces anything already on disk)
// ---------------------------------------------------------------------------

function scanParentNamesCycles(db: Database, allowedTags: Set<string> | null): DoctorFinding[] {
  const hierarchy = loadTagHierarchy(db);
  const cycles = findHierarchyCycles(hierarchy);
  const findings: DoctorFinding[] = [];
  for (const tag of cycles) {
    if (allowedTags && !allowedTags.has(tag)) continue;
    findings.push({
      type: "parent_names_cycle",
      severity: "error",
      subject: tag,
      detail: `tag "${tag}" reaches itself through its declared parent_names ancestor chain. Query expansion tolerates this (a visited-set stops it looping), but it's confusing hierarchy state.`,
      remedy: `clear or correct parent_names on one of the tags in "${tag}"'s ancestor chain (manage-types) to break the cycle`,
    });
  }
  return findings;
}

// ---------------------------------------------------------------------------
// C. mixed-type values in an indexed column (WS4 poison precursor)
// ---------------------------------------------------------------------------

/** `json_type()` results consistent with each declared indexed sqlite storage class. */
const EXPECTED_JSON_TYPES: Record<string, Set<string>> = {
  INTEGER: new Set(["integer", "real", "true", "false"]),
  TEXT: new Set(["text"]),
};

/** A field's data type as a person names it; JSON's integer and real are both a number. */
const DATA_TYPE: Record<string, string> = {
  text: "string", integer: "number", real: "number", true: "boolean", false: "boolean", array: "array", object: "object",
};

/** Map a parsed JSON value to its SQLite `json_type()` vocabulary. */
function jsValueToSqliteJsonType(val: unknown): string {
  if (val === null) return "null";
  switch (typeof val) {
    case "string": return "text";
    case "boolean": return val ? "true" : "false";
    case "number": return Number.isInteger(val) ? "integer" : "real";
    case "object": return Array.isArray(val) ? "array" : "object";
    default: return "null";
  }
}

/** One vault-wide-scan result row from {@link findMixedTypeIndexedFieldNotes}. */
export interface MixedTypeIndexedFieldRow {
  id: string;
  /** SQLite `json_type()` of the CURRENT `metadata.<field>` value — "text", "integer", "real", "true", "false", "array", "object" (never "null": absent/null keys are excluded upstream). */
  jt: string;
}

/**
 * Vault-wide detector: every note whose `metadata.<field>` JSON type
 * disagrees with `sqliteType` (the field's declared indexed storage class —
 * "INTEGER" or "TEXT"). Returns `[]` for an unknown `sqliteType` or when
 * nothing mismatches. UNSCOPED — no tag-scope filtering (that's the caller's
 * job; see `runDoctorScan` for the tag-scoped doctor finding, and
 * `migrateToV24` in `core/src/schema.ts` for the unscoped migration consumer).
 * `json_type(metadata, ?)` returns NULL when the key is absent — those notes
 * simply don't declare the field and aren't a mismatch.
 *
 * Extracted (vault#553 Decision D) for the `migrateToV24` startup
 * migration's poison scan. Since T-624 the doctor finding no longer runs this
 * query per field: it classifies each value in its one pass over `notes`
 * (`jsValueToSqliteJsonType`, against the same `EXPECTED_JSON_TYPES`), and
 * asks SQLite's `json_type` only for an exemplar's real-vs-integer label.
 * The two agree except on metadata with a duplicate key, which JSON.parse
 * reads last-wins and `json_type` first-wins (writes through the store never
 * produce one); `doctor-perf.test.ts` checks them on `1.0`, `1` and `null`.
 */
export function findMixedTypeIndexedFieldNotes(
  db: Database,
  field: string,
  sqliteType: string,
): MixedTypeIndexedFieldRow[] {
  const expected = EXPECTED_JSON_TYPES[sqliteType];
  if (!expected) return []; // unknown sqlite_type — nothing to compare against
  const path = `$."${field}"`;
  const expectedSql = [...expected].map((t) => `'${t}'`).join(", ");
  return db
    .prepare(
      `SELECT id, jt FROM (
        SELECT id, json_type(metadata, ?) AS jt
        FROM notes
        WHERE metadata IS NOT NULL AND metadata != '' AND json_valid(metadata)
      ) WHERE jt IS NOT NULL AND jt NOT IN (${expectedSql})`,
    )
    .all(path) as MixedTypeIndexedFieldRow[];
}

interface IndexedFieldTracker {
  field: IndexedField;
  expected: Set<string>;
  count: number;
  exemplars: { id: string; jt: string; checkSqlType: boolean }[];
}

function buildMixedTypeIndexedFindings(
  db: Database,
  trackers: IndexedFieldTracker[],
  allowedTags: Set<string> | null,
): DoctorFinding[] {
  const findings: DoctorFinding[] = [];
  let exactTypeStmt: ReturnType<Database["prepare"]> | null = null;

  for (const tr of trackers) {
    if (tr.count === 0) continue;
    const f = tr.field;
    const visibleDeclarers = allowedTags
      ? f.declarerTags.filter((t) => allowedTags.has(t))
      : f.declarerTags;
    const exemplars = tr.exemplars.map((ex) => {
      let jt = ex.jt;
      if (ex.checkSqlType) {
        // Distinguish JSON `1.0` ("real") from `1` ("integer") via SQLite's json_type on the <=5 exemplars.
        if (!exactTypeStmt) {
          exactTypeStmt = db.prepare("SELECT json_type(metadata, ?) AS jt FROM notes WHERE id = ?");
        }
        const row = exactTypeStmt.get(`$."${f.field}"`, ex.id) as { jt: string | null } | null;
        if (row?.jt) jt = row.jt;
      }
      return `${ex.id} (${jt})`;
    });
    findings.push({
      type: "mixed_type_indexed_field",
      severity: "error",
      subject: f.field,
      detail: `field "${f.field}" is indexed as ${f.sqliteType} but ${tr.count} record(s) carry a fields."${f.field}" value of a disagreeing JSON type — the generated column's affinity coercion makes ordering/filtering across these rows inconsistent. Declared by: ${visibleDeclarers.join(", ") || "(no live declarer)"}. Example record(s): ${exemplars.join(", ")}${tr.count > exemplars.length ? ", …" : ""}`,
      remedy: `backfill each listed record's fields."${f.field}" (update-record, or manage-types {action: "migrate"}) to a value matching the declared type. Relaxing the field's declared type instead (manage-types), if the mixed values are intentional, ${NEEDS_ADMIN}`,
    });
  }
  return findings;
}

// ---------------------------------------------------------------------------
// D. orphaned indexed_fields declarers (overlaps prune-schema)
// ---------------------------------------------------------------------------

function scanOrphanedIndexedFieldDeclarers(db: Database, allowedTags: Set<string> | null): DoctorFinding[] {
  const plan = pruneOrphanedIndexedFields(db, { dryRun: true });
  const findings: DoctorFinding[] = [];
  for (const p of plan) {
    if (allowedTags && !p.deadDeclarers.some((t) => allowedTags.has(t))) {
      // Dead declarer names never survive `allowedTags` (it's derived from
      // LIVE tags only) — this branch exists for completeness; in practice
      // a scoped caller only sees this finding when the report is unscoped.
      continue;
    }
    findings.push({
      type: "orphaned_indexed_field_declarer",
      severity: p.dropped ? "warning" : "info",
      subject: p.field,
      detail: p.dropped
        ? `field "${p.field}" has NO surviving live declarer (dead: ${p.deadDeclarers.join(", ")}) — the generated column + index are stale and will be dropped on next prune (field values are never lost, only the index).`
        : `field "${p.field}" has dead declarer type/tag(s) [${p.deadDeclarers.join(", ")}] still listed alongside live ones — cosmetic, no functional impact.`,
      remedy: `run manage-types {action: "prune", apply: true} to drop the dead declarer(s)${p.dropped ? " and the now-unreferenced column/index" : ""}; prune ${NEEDS_ADMIN}`,
    });
  }
  return findings;
}

// ---------------------------------------------------------------------------
// E. metadata values equal to a tag name that no longer exists (heuristic)
// ---------------------------------------------------------------------------

interface DeadMetaBucket {
  firstLive: string | null;
  dead: Map<string, { count: number; exemplars: string[] }>;
}

function buildDeadTagMetadataFindings(deadMeta: Map<string, DeadMetaBucket>): DoctorFinding[] {
  const findings: DoctorFinding[] = [];
  for (const [key, bucket] of deadMeta) {
    if (bucket.firstLive === null) continue;
    for (const [value, info] of bucket.dead) {
      findings.push({
        type: "dead_tag_metadata_reference",
        severity: "info",
        subject: `metadata.${key}`,
        detail: `${info.count} record(s) carry fields.${key} = "${value}", which matches no current tag — other records' fields.${key} values ARE live tags (e.g. "${bucket.firstLive}"), suggesting "${value}" may be a stale reference to a tag that was renamed, merged, or deleted. Example record(s): ${info.exemplars.join(", ")}${info.count > info.exemplars.length ? ", …" : ""}`,
        remedy: `if "${value}" was renamed/merged/deleted, update these records' fields.${key} (update-record) to the current tag name; if "${value}" was never a tag, ignore this finding`,
        heuristic: true,
      });
    }
  }
  return findings;
}

// ---------------------------------------------------------------------------
// F. History health (unscoped only). Storage stats are read once and feed two
//    findings; the compact-state sample is checked in one batched query.
// ---------------------------------------------------------------------------

type HistoryStorageStats = ReturnType<typeof historyStorageStats>;

function scanHistoryHealth(db: Database): DoctorFinding[] {
  if (!historyTablesPresent(db)) return [];
  const s = historyStorageStats(db);
  return [...scanDeletedNoteHistory(db), ...scanHistoryStorage(db, s), ...scanDeltaOrphans(s), ...scanCompactStateDrift(db)];
}

type HistoryByType = { types: NonNullable<DoctorReport["history_by_type"]>; total: number };

/** Which types hold the vault's past versions, in one query. Caps come from the schemas doctor already read. */
function historyByType(db: Database, schemas: ResolvedSchemas): HistoryByType {
  if (!historyTablesPresent(db)) return { types: [], total: 0 };
  const rows = db.prepare(
    `SELECT rt.type_name AS type, COUNT(*) AS records, SUM(v.n) AS versions, (SELECT COUNT(*) FROM note_versions) AS total
       FROM (SELECT note_id, COUNT(*) AS n FROM note_versions GROUP BY note_id) v
       JOIN record_types rt ON rt.note_id = v.note_id
      GROUP BY rt.type_name ORDER BY versions DESC, rt.type_name LIMIT 5`,
  ).all() as { type: string; records: number; versions: number; total: number }[];
  return {
    types: rows.map(({ total: _t, ...r }) => ({ ...r, max_versions: schemas.historyCaps.get(r.type) ?? null })),
    total: rows[0]?.total ?? 0,
  };
}

/** A type with no cap that holds this many versions, and more than half of the vault's, is worth a cap. */
const UNCAPPED_TYPE_VERSIONS = 10_000;

function buildHistoryByTypeFindings({ types, total }: HistoryByType): DoctorFinding[] {
  return types
    // A built-in type takes no cap, so there would be nothing to do about it.
    .filter((t) => t.max_versions === null && !isBuiltinType(t.type) && t.versions > UNCAPPED_TYPE_VERSIONS && t.versions * 2 > total)
    .map((t) => ({
      type: "history_by_type",
      severity: "warning",
      subject: t.type,
      detail: `Records of type "${t.type}" hold ${t.versions} of the vault's ${total} past versions (${t.records} record(s)), and the type sets no max_versions.`,
      remedy: `If old versions of these records aren't worth keeping (a run log, a sync mirror), cap them with manage-types {action: "update", name: "${t.type}", max_versions: 5}: later writes and REST \`POST /api/history/compact\` then drop the older ones for good. Setting it ${NEEDS_ADMIN}.`,
    }));
}

function scanCompactStateDrift(db: Database): DoctorFinding[] {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='history_compact_state'").get()) return [];
  const sample = db.prepare("SELECT note_id,versions,stored,live FROM history_compact_state ORDER BY stored DESC LIMIT 200").all() as CompactState[];
  const actual = readCompactStates(db, sample.map((row) => row.note_id));
  const drift = sample.filter(row => {
    const a = actual.get(row.note_id);
    return !a || a.versions !== row.versions || a.stored !== row.stored || a.live !== row.live;
  }).length;
  return drift ? [{ type: "history_compact_state_drift", severity: "warning", subject: "history compaction scheduling hints",
    detail: `${drift} of ${sample.length} sampled hint rows differ from history. Sample is bounded to the 200 largest hints; this is not a full audit.`,
    remedy: "Investigate missed history-write refreshes. Self-hosted: history rebuild-state --vault <name>. Cloud: deploy a core-pin migration that rebuilds hints; no operator repair API. This scan does not repair them." }] : [];
}

/** Deleted rows have no tags to authorize against; callers omit this for scoped sessions. */
function scanDeletedNoteHistory(db: Database): DoctorFinding[] {
  const stats = deletedHistoryStats(db);
  if (stats.versions === 0) return [];
  return [{ type: "deleted_note_history", severity: "info",
    subject: `${stats.notes} deleted note(s)`,
    detail: `${stats.versions} version row(s) retained for records that no longer exist, holding ~${stats.bytes} bytes of blob content. Blobs shared with a live record's history are counted here as well, so this is an upper bound, not an exact figure.`
      + (stats.overflow_tombstones > 0 ? ` ${stats.overflow_tombstones} of these are overflow tombstone(s): the record exceeded the 2 MB version ceiling, so its deletion, size and fields were recorded but its body was not and cannot be restored.` : ``),
    remedy: `Erase one record's history permanently with \`delete-record {id: "<id>", erase_history: true}\` (REST \`GET /api/history/deleted\` lists the ids); that ${NEEDS_ADMIN} (one limited to no tags). The vault's operator can sweep these automatically with \`history.deleted_retention_days\` in its config (null, the default, keeps them until an erase).`,
  }];
}

function scanHistoryStorage(db: Database, s: HistoryStorageStats): DoctorFinding[] {
  if (s.whole_blobs + s.delta_blobs === 0) return [];
  const top = topNotesByHistoryBytes(db, 5);
  return [{ type: "history_storage", severity: "info",
    subject: `${s.whole_blobs + s.delta_blobs} history blob(s)`,
    detail: `${s.whole_bytes} byte(s) stored whole across ${s.whole_blobs} blob(s) and ${s.delta_bytes} byte(s) stored as fossil deltas across ${s.delta_blobs} blob(s). Largest histories by stored bytes: ${top.map(t => `${t.note_id} (${t.bytes} bytes, ${t.versions} versions)`).join(", ")}.`,
    remedy: "Operator only: nothing for an AI or a user to do. History is compacted when the server first opens the vault, within a time budget, while `history.compact_enabled` is on; the operator can compact now with REST `POST /api/history/compact` (no MCP tool does) and bound each record's history with `history.max_bytes_per_note` in the vault's config." }];
}
function scanDeltaOrphans(s: HistoryStorageStats): DoctorFinding[] {
  if (s.orphan_deltas + s.unknown_encoding_blobs === 0) return [];
  return [{ type: "history_delta_orphan", severity: "error",
    subject: `${s.orphan_deltas + s.unknown_encoding_blobs} unrecoverable history blob(s)`,
    detail: `${s.orphan_deltas} blob(s) are stored as fossil deltas whose base blob is missing or is itself a delta, and ${s.unknown_encoding_blobs} carry an encoding this version does not know how to read, so the versions referencing them cannot be reconstructed. Reading one answers 409 history_unrecoverable; listing versions still works.`,
    remedy: `Erase the affected record's history, keeping the record, with REST \`DELETE /api/notes/<id>/versions\` (no MCP tool erases history alone: \`delete-record {erase_history: true}\` deletes the record too), or restore the vault database from backup; either ${NEEDS_ADMIN}. This is a corruption finding, not a retention setting.` }];
}


/**
 * T-318 §8a step 2, the dry run: a plain tag on many notes is probably a kind
 * of thing (a type) waiting to be named one. Advisory; nothing changes until
 * the owner promotes it.
 */
function scanTagsUsedLikeTypes(db: Database): DoctorFinding[] {
  return typeKindReport(db).look_like_types.map((t) => ({
    type: "tag_used_like_type" as const,
    severity: "info" as const,
    subject: t.name,
    detail: `"${t.name}" is a plain tag on ${t.notes} records; it may be a type (a kind of thing, with fields).`,
    remedy: `If it is: manage-types {name: "${t.name}", kind: "type"}. If it is a label, nothing to do.`,
  }));
}

// ---------------------------------------------------------------------------
// Single streaming pass over `notes`: feeds indexed-field mismatch scan,
// dead-tag metadata heuristic, field-shape stats, and reference-gap inputs.
// ---------------------------------------------------------------------------

interface FieldStat {
  key: string;
  /** data type → number of records holding it */
  types: Map<string, number>;
  /** data type → smallest record id holding it */
  examples: Map<string, string>;
  records: number;
}

interface RefCandidateList {
  ids: string[];
  vals: (string | string[])[];
}

interface SchemaDriftBucket {
  schema: string;
  field: string;
  count: number;
  hasStrict: boolean;
  reasons: Set<string>;
  exemplars: string[];
}

interface NoteScanResult {
  indexedTrackers: IndexedFieldTracker[];
  deadMeta: Map<string, DeadMetaBucket>;
  fieldStats: FieldStat[];
  byId: Set<string>;
  byPath: Map<string, Set<string>>;
  byTitle: Map<string, Set<string>>;
  refCandidates: Map<string, RefCandidateList>;
  /** Undeclared key → (allowed type name → count of in-scope notes holding `key` and carrying that type). */
  undeclaredKeyTypeCounts: Map<string, Map<string, number>>;
  /** User-type enum/strict drift aggregated per (schema, field). */
  schemaDrift: Map<string, SchemaDriftBucket>;
  /** True when more records had enum/strict rules than SCHEMA_DRIFT_SCAN_CAP: counts are a lower bound. */
  schemaDriftCapped: boolean;
}

/**
 * A note's display title when it is also one of its headings (`# North Bed`): a plain first line ("Done",
 * "Active") is text, and would make a status value look like a link.
 */
function headingDisplayTitle(content: string | null): string | null {
  const dt = computeDisplayTitle(content)?.trim();
  if (!dt || dt.length < 2) return null;
  for (const line of content!.split("\n")) {
    const m = /^#{1,6}\s+(.*)$/.exec(line);
    if (m && m[1]!.trim() === dt) return dt;
  }
  return null;
}

function addLookupKey(map: Map<string, Set<string>>, key: string, id: string): void {
  let set = map.get(key);
  if (!set) map.set(key, (set = new Set()));
  set.add(id);
}

function scanNotesSinglePass(
  db: Database,
  allowedTags: Set<string> | null,
  tags: TagSnapshot,
  indexedFields: IndexedField[],
  scope: ScopeAndTypes,
): NoteScanResult {
  // Prepare mixed-type-indexed-field trackers (in `listIndexedFields` order).
  const indexedTrackers: IndexedFieldTracker[] = [];
  const indexedByName = new Map<string, IndexedFieldTracker>();
  for (const f of indexedFields) {
    if (allowedTags && !f.declarerTags.some((t) => allowedTags.has(t))) continue;
    const expected = EXPECTED_JSON_TYPES[f.sqliteType];
    if (!expected) continue;
    const tracker: IndexedFieldTracker = { field: f, expected, count: 0, exemplars: [] };
    indexedTrackers.push(tracker);
    indexedByName.set(f.field, tracker);
  }

  const deadMeta = new Map<string, DeadMetaBucket>();
  const fieldStatsByKey = new Map<string, FieldStat>();
  const byId = new Set<string>();
  const byPath = new Map<string, Set<string>>();
  const byTitle = new Map<string, Set<string>>();
  const refCandidates = new Map<string, RefCandidateList>();
  const undeclaredKeyTypeCounts = new Map<string, Map<string, number>>();
  const minIdByJsonType = new Map<string, Map<string, string>>();
  const schemaDrift = new Map<string, SchemaDriftBucket>();

  // Precompute which user types (including via inheritance) have at least one `enum` or `strict` field
  // so the per-note scan skips `validateNote` entirely for unconstrained types and vaults.
  const constrainedTypes = new Set<string>();
  // An enum or strict rule anywhere in a spec, object sub-fields included.
  const specConstrained = (f: { strict?: boolean; enum?: unknown; fields?: unknown } | undefined): boolean =>
    !!f && (f.strict === true || (Array.isArray(f.enum) && f.enum.length > 0) ||
      (!!f.fields && typeof f.fields === "object" && Object.values(f.fields as Record<string, any>).some(specConstrained)));
  const hasConstraint = (fields: Record<string, { strict?: boolean; enum?: string[] }>): boolean =>
    Object.values(fields).some((f) => specConstrained(f));
  for (const typeName of tags.allowedTypeNames) {
    if (builtinOf(typeName)) continue;
    const resolved = resolveNoteSchemas(tags.schemas, { tags: [typeName] });
    for (const [_, entry] of resolved.mergedFields) {
      if (builtinOf(entry.sourceTag)) continue;
      if (allowedTags && !allowedTags.has(entry.sourceTag)) continue;
      if (specConstrained(entry.spec as any)) {
        constrainedTypes.add(typeName);
        break;
      }
    }
  }
  const defaultFields = tags.schemas.tagToFields.get("_default");
  const defaultHasConstraint =
    Boolean(defaultFields && hasConstraint(defaultFields) && (!allowedTags || allowedTags.has("_default")));
  const checkSchemaDrift = constrainedTypes.size > 0 || defaultHasConstraint;
  let schemaDriftChecked = 0;
  let schemaDriftCapped = false;

  // Keys that can never trigger `declared_reference_gap`.
  const skipRefKeys = new Set<string>();
  for (const [k, decls] of tags.declared) {
    if (decls.some((d) => d.type === "reference" || d.hasEnum)) skipRefKeys.add(k);
  }

  const { generalScopeSet, generalScopeFn, fieldShapesScopeSet, noteTypes } = scope;
  const isUnscoped = allowedTags === null;

  // Short-circuit when a scoped run can see zero notes.
  if (!isUnscoped && generalScopeSet !== null && generalScopeSet.size === 0) {
    return {
      indexedTrackers,
      deadMeta,
      fieldStats: [],
      byId,
      byPath,
      byTitle,
      refCandidates,
      undeclaredKeyTypeCounts,
      schemaDrift,
      schemaDriftCapped: false,
    };
  }

  // Choose PK-indexed lookup for narrow scoped runs (<=2000 notes) vs streaming full scan.
  const useIndexedScopeQuery = !isUnscoped && generalScopeSet !== null && generalScopeSet.size <= SCOPED_INDEX_LOOKUP_LIMIT;
  const rows: Iterable<{ id: string; path: string | null; content: string | null; metadata: string | null }> = useIndexedScopeQuery
    ? iterateRows(
        db.prepare(`SELECT id, path, substr(content, 1, 2000) AS content, metadata FROM notes WHERE id IN ${IN_VIA_JSON_EACH} ORDER BY rowid`),
        jsonEachParam([...generalScopeSet]),
      )
    : iterateRows(db.prepare("SELECT id, path, substr(content, 1, 2000) AS content, metadata FROM notes"));

  const hasIndexed = indexedByName.size > 0;
  const liveTags = tags.allTags;
  const enumFieldKeys = tags.enumFieldKeys;
  const declared = tags.declared;

  for (const row of rows) {
    const id = row.id;
    const inGeneral = isUnscoped
      ? true
      : generalScopeSet !== null
        ? (useIndexedScopeQuery ? true : generalScopeSet.has(id))
        : generalScopeFn!(id);
    const inShapes = isUnscoped
      ? true
      : (generalScopeSet === fieldShapesScopeSet ? inGeneral : fieldShapesScopeSet!.has(id));

    if (!inGeneral && !inShapes) continue;

    // Parse metadata JSON at most once per note.
    let parsed: Record<string, unknown> | null = null;
    if (row.metadata && row.metadata !== "") {
      try {
        const v = JSON.parse(row.metadata);
        if (v && typeof v === "object" && !Array.isArray(v)) {
          parsed = v as Record<string, unknown>;
        }
      } catch {}
    }

    if (inShapes) {
      byId.add(id);
      if (row.path) {
        addLookupKey(byPath, row.path.toLowerCase(), id);
        const pt = pathTitle(row.path).trim().toLowerCase();
        if (pt.length >= 2) addLookupKey(byTitle, pt, id);
      }
      const dt = headingDisplayTitle(row.content);
      if (dt) addLookupKey(byTitle, dt.toLowerCase(), id);
    }

    const nTypes = inShapes ? noteTypes.get(id) : undefined;

    // Unreadable metadata isn't drift: it would read as every required field missing.
    const driftCandidate = inShapes && checkSchemaDrift && !(row.metadata && !parsed) &&
      (defaultHasConstraint || (nTypes !== undefined && nTypes.some((t) => constrainedTypes.has(t))));
    if (driftCandidate && schemaDriftChecked >= SCHEMA_DRIFT_SCAN_CAP) schemaDriftCapped = true;
    else if (driftCandidate) {
      schemaDriftChecked++;
      const status = validateNote(tags.schemas, {
        path: row.path ?? null,
        tags: nTypes ?? [],
        metadata: parsed ?? {},
      });
      if (status && status.warnings.length > 0) {
        const seenKeysForNote = new Set<string>();
        for (const w of status.warnings) {
          if (w.reason === "schema_conflict" || w.reason === "near_name") continue;
          if (builtinOf(w.schema)) continue;
          if (w.reason !== "enum_mismatch" && w.strict !== true) continue;
          // validateNote marks an indexed, non-strict field's type_mismatch strict; mixed_type_indexed_field reports it.
          const top = w.field.includes(".") ? undefined : tags.schemas.tagToFields.get(w.schema)?.[w.field];
          if (w.reason === "type_mismatch" && top?.indexed === true && top.strict !== true) continue;
          if (allowedTags && !allowedTags.has(w.schema)) continue;
          const bKey = `${w.schema}\u0000${w.field}`;
          let bucket = schemaDrift.get(bKey);
          if (!bucket) {
            bucket = {
              schema: w.schema,
              field: w.field,
              count: 0,
              hasStrict: false,
              reasons: new Set(),
              exemplars: [],
            };
            schemaDrift.set(bKey, bucket);
          }
          if (!seenKeysForNote.has(bKey)) {
            seenKeysForNote.add(bKey);
            bucket.count++;
            if (bucket.exemplars.length < MAX_EXEMPLARS) {
              bucket.exemplars.push(row.path ?? id);
            }
          }
          if (w.strict === true) bucket.hasStrict = true;
          bucket.reasons.add(w.reason);
        }
      }
    }

    if (!parsed) continue;

    for (const [key, value] of Object.entries(parsed)) {
      // 1. General-scope checks: mixed_type_indexed_field + dead_tag_metadata_reference
      if (inGeneral) {
        if (hasIndexed) {
          const tracker = indexedByName.get(key);
          if (tracker) {
            const jt = jsValueToSqliteJsonType(value);
            if (!tracker.expected.has(jt)) {
              tracker.count++;
              if (tracker.exemplars.length < MAX_EXEMPLARS) {
                tracker.exemplars.push({ id, jt, checkSqlType: typeof value === "number" });
              }
            }
          }
        }
        if (typeof value === "string" && value.length > 0 && !enumFieldKeys.has(key)) {
          let bucket = deadMeta.get(key);
          if (!bucket) deadMeta.set(key, (bucket = { firstLive: null, dead: new Map() }));
          if (liveTags.has(value)) {
            if (bucket.firstLive === null) bucket.firstLive = value;
          } else {
            let info = bucket.dead.get(value);
            if (!info) {
              info = { count: 1, exemplars: [id] };
              bucket.dead.set(value, info);
            } else {
              info.count++;
              if (info.exemplars.length < MAX_EXEMPLARS) info.exemplars.push(id);
            }
          }
        }
      }

      // 2. Field-shapes checks: fieldStats + referenceGaps candidates + undeclared topType counts
      if (inShapes) {
        if (value !== null) {
          let st = fieldStatsByKey.get(key);
          if (!st) fieldStatsByKey.set(key, (st = { key, types: new Map(), examples: new Map(), records: 0 }));
          const jt = jsValueToSqliteJsonType(value);
          const t = DATA_TYPE[jt] ?? jt;
          st.types.set(t, (st.types.get(t) ?? 0) + 1);
          // Smallest record id per json_type; the data type's example is picked below.
          let minIds = minIdByJsonType.get(key);
          if (!minIds) minIdByJsonType.set(key, (minIds = new Map()));
          const prevId = minIds.get(jt);
          if (prevId === undefined || id < prevId) minIds.set(jt, id);
          st.records++;
        }

        if (!skipRefKeys.has(key)) {
          if (typeof value === "string") {
            if (value.length >= 1 && value.length <= 512) {
              let cand = refCandidates.get(key);
              if (!cand) refCandidates.set(key, (cand = { ids: [], vals: [] }));
              cand.ids.push(id);
              cand.vals.push(value);
            }
          } else if (
            Array.isArray(value) &&
            value.length > 0 &&
            value.every((x): x is string => typeof x === "string" && x.length >= 1 && x.length <= 512)
          ) {
            let cand = refCandidates.get(key);
            if (!cand) refCandidates.set(key, (cand = { ids: [], vals: [] }));
            cand.ids.push(id);
            cand.vals.push(value);
          }
        }

        // Exact mirror of `topTypeHolding`: any JSON value (including null) counts when `key` is undeclared.
        if (nTypes && !declared.has(key) && !/["\\]/.test(key)) {
          let counts = undeclaredKeyTypeCounts.get(key);
          if (!counts) undeclaredKeyTypeCounts.set(key, (counts = new Map()));
          for (const typeName of nTypes) {
            counts.set(typeName, (counts.get(typeName) ?? 0) + 1);
          }
        }
      }
    }
  }

  // Keep what this was as SQL (`GROUP BY j.key, j.type`, MIN(id)): fields by name; a field's data types in the order
  // of their first json_type name, so ties among equal counts list the same way; and as a data type's example, the
  // smallest id of that first json_type (an integer's before a real's). A number written `1.0` or `1e5` counts as an
  // integer here and as a real in SQLite, which can only change which record is the example.
  const byName = (x: string, y: string) => (x < y ? -1 : x > y ? 1 : 0);
  const fieldStats = [...fieldStatsByKey.values()].sort((a, b) => byName(a.key, b.key));
  for (const st of fieldStats) {
    const firstJsonType = new Map<string, string>();
    for (const jt of [...minIdByJsonType.get(st.key)!.keys()].sort(byName)) {
      const t = DATA_TYPE[jt] ?? jt;
      if (!firstJsonType.has(t)) firstJsonType.set(t, jt);
    }
    st.types = new Map([...st.types].sort(([a], [b]) => byName(firstJsonType.get(a)!, firstJsonType.get(b)!)));
    for (const [t, jt] of firstJsonType) st.examples.set(t, minIdByJsonType.get(st.key)!.get(jt)!);
  }

  return {
    indexedTrackers,
    deadMeta,
    fieldStats,
    byId,
    byPath,
    byTitle,
    refCandidates,
    undeclaredKeyTypeCounts,
    schemaDrift,
    schemaDriftCapped,
  };
}

function buildSchemaDriftFindings(schemaDrift: Map<string, SchemaDriftBucket>, capped: boolean): DoctorFinding[] {
  const capNote = `The scan stopped after ${SCHEMA_DRIFT_SCAN_CAP} records, so counts are a lower bound.`;
  const sorted = [...schemaDrift.values()].sort(
    (a, b) => (a.schema < b.schema ? -1 : a.schema > b.schema ? 1 : a.field < b.field ? -1 : a.field > b.field ? 1 : 0),
  );
  const findings: DoctorFinding[] = sorted.map((b) => {
    const reasons = [...b.reasons].sort().join(", ");
    const strictNote = b.hasStrict ? "; the field is strict, so writes to these records fail 422 until fixed" : "";
    // `_default` applies to every record and has no conformance route of its own; a real type does.
    const check = b.schema === "_default"
      ? "Fix the listed records with update-record (PATCH /api/records/:id)."
      : `See every record it affects with POST /api/types/${encodeURIComponent(b.schema)}/conformance ({"fields": ...}), then fix them with update-record or POST /api/types/${encodeURIComponent(b.schema)}/migrate (manage-types {action: "migrate"}).`;
    return {
      type: "schema_drift" as const,
      severity: "warning" as const,
      subject: `${b.schema}.${b.field}`,
      detail: `${plural(b.count, "record")} break field "${b.field}" as "${b.schema}" declares it (${reasons}${strictNote}). Example record(s): ${b.exemplars.join(", ")}${b.count > b.exemplars.length ? ", …" : ""}.${capped ? ` ${capNote}` : ""}`,
      remedy: check,
    };
  });
  if (capped && findings.length === 0) {
    findings.push({
      type: "schema_drift",
      severity: "info",
      subject: "schema drift scan incomplete",
      detail: `No enum or strict drift in the records checked. ${capNote}`,
      remedy: "Check each type with an enum or strict field through POST /api/types/:name/conformance.",
    });
  }
  return findings;
}

/** One spelling per file: `/`, no empty or `.` segments, `..` resolved (older or imported rows may write `a/./b.png`). */
function normalizeAssetRelPath(raw: string): string | null {
  const out: string[] = [];
  for (const seg of raw.replace(/\\/g, "/").split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (out.length === 0) return null; // leaves the assets folder: names no file in it
      out.pop();
    } else out.push(seg);
  }
  return out.join("/");
}

function scanOrphanedAssets(
  db: Database,
  listAssetFiles: (max: number) => AssetFileEntry[],
  graceMs: number,
  nowMs: number,
): DoctorFinding[] {
  const rows = db.prepare("SELECT path, metadata FROM attachments").all() as {
    path: string;
    metadata: string | null;
  }[];
  const referenced = new Set<string>();
  for (const row of rows) {
    let released = false;
    if (row.metadata) {
      try {
        released = JSON.parse(row.metadata)?.file_released === true;
      } catch {}
    }
    if (released) continue;
    // Lower-cased too: on a case-insensitive disk `A.PNG` in a row is the file `a.png`. Erring toward "referenced" is safe.
    const key = normalizeAssetRelPath(row.path);
    if (key === null) continue;
    referenced.add(key);
    referenced.add(key.toLowerCase());
  }

  // Older clients upload with POST /api/storage/upload and link the file from a record's body, with no attachment
  // row: a body link counts as a reference too.
  const linked = db.prepare("SELECT content FROM notes WHERE content LIKE '%/api/storage/%'").all() as { content: string | null }[];
  for (const { content } of linked) {
    for (const m of (content ?? "").matchAll(/\/api\/storage\/([^\s)"'\]<>`?#]+)/g)) {
      let raw = m[1]!;
      try { raw = decodeURIComponent(raw); } catch {}
      const key = normalizeAssetRelPath(raw);
      if (key === null) continue;
      referenced.add(key);
      referenced.add(key.toLowerCase());
    }
  }

  const orphans: AssetFileEntry[] = [];
  const listed = listAssetFiles(ORPHAN_ASSET_SCAN_CAP + 1);
  const partial = listed.length > ORPHAN_ASSET_SCAN_CAP;
  for (const entry of listed.slice(0, ORPHAN_ASSET_SCAN_CAP)) {
    const norm = normalizeAssetRelPath(entry.relPath);
    if (!norm || referenced.has(norm) || referenced.has(norm.toLowerCase())) continue;
    if (nowMs - entry.mtimeMs < graceMs) continue;
    orphans.push({ ...entry, relPath: norm });
  }
  if (orphans.length === 0) return [];

  orphans.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
  const totalBytes = orphans.reduce((sum, f) => sum + f.size, 0);
  const examples = orphans.slice(0, MAX_EXEMPLARS).map((f) => `${f.relPath} (${f.size} B)`);
  const graceLabel =
    graceMs >= 60 * 60 * 1000 && graceMs % (60 * 60 * 1000) === 0
      ? `${graceMs / (60 * 60 * 1000)} hour(s)`
      : `${Math.round(graceMs / 1000)}s`;
  return [
    {
      type: "orphaned_asset",
      severity: "info",
      subject: plural(orphans.length, "orphaned asset file"),
      detail: `${plural(orphans.length, "unreferenced file")} in assets/ (${totalBytes} bytes) older than ${graceLabel} have no attachment row (e.g. left by an interrupted upload or crash): ${examples.join(", ")}${orphans.length > examples.length ? ", …" : ""}.${partial ? ` Only the first ${ORPHAN_ASSET_SCAN_CAP} files were checked.` : ""}`,
      remedy: "No attachment row and no live record body points to these files, but an earlier version or a deleted record may still link one, and restoring it would need the file. Doctor never deletes them; remove one only when you know nothing will restore it. To attach one to a record, upload it again.",
    },
  ];
}

// ---------------------------------------------------------------------------
// 0.9.2: field shapes (mixed data types, the reference gap, near names)
// ---------------------------------------------------------------------------

function buildMixedTypeFieldFindings(
  stats: FieldStat[],
  indexedFields: IndexedField[],
  declared: Map<string, DeclaredFieldInfo[]>,
  allowedTags: Set<string> | null,
): DoctorFinding[] {
  const indexed = new Set(indexedFields.map((f) => f.field));
  const findings: DoctorFinding[] = [];
  for (const st of stats) {
    if (st.types.size < 2 || indexed.has(st.key)) continue;
    const counts = [...st.types.entries()].sort((a, b) => b[1] - a[1]);
    const decl = declared.get(st.key) ?? [];
    const declText = decl.length > 0
      ? `Declared by ${decl.map((d) => `${d.tag}${d.type ? ` (${d.type})` : ""}`).join(", ")}.`
      : allowedTags ? "No type this pass can see declares it." : "No type declares it.";
    findings.push({
      type: "mixed_type_field",
      severity: "warning",
      subject: st.key,
      detail: `field "${st.key}" holds values of ${counts.length} data types: ${counts.map(([t, c]) => `${t} (${plural(c, "record")})`).join(", ")}. ${declText} Examples: ${counts.map(([t]) => `${st.examples.get(t)} (${t})`).join(", ")}.`,
      remedy: `Give "${st.key}" one data type: update the records holding the odd values${decl.length > 0 ? " to the declared type" : ""}, or, if they are different things, move one kind into a field of its own. A field holds one data type per vault in 1.0.`,
    });
  }
  return findings;
}

const PURE_NUMBER_RE = /^[+-]?\d+(?:\.\d+)?$/;
const TITLE_IGNORE_WORDS = new Set(["true", "false", "yes", "no", "null"]);

/** Strip `[[...]]`, `|alias`, and `#heading` from a wikilink-like or plain value, trimmed. */
function extractRefTarget(raw: string): string {
  let s = raw.trim();
  if (s.startsWith("[[") && s.endsWith("]]") && s.length > 4) s = s.slice(2, -2);
  const pipeIdx = s.indexOf("|");
  if (pipeIdx > 0) s = s.slice(0, pipeIdx);
  const hashIdx = s.indexOf("#");
  if (hashIdx > 0) s = s.slice(0, hashIdx);
  return s.trim();
}

/** Types (kind === 'type', within `allowedTags` if scoped) carried by EVERY record in `targetIds`. */
function sharedTargetTypesInMemory(targetIds: ReadonlySet<string>, noteTypes: Map<string, string[]>): string[] {
  if (targetIds.size === 0) return [];
  let common: Set<string> | null = null;
  for (const id of targetIds) {
    const types = noteTypes.get(id);
    if (!types || types.length === 0) return [];
    if (common === null) {
      common = new Set(types);
    } else {
      const typeSet = types.length <= 4 ? null : new Set(types);
      for (const t of common) {
        if (typeSet ? !typeSet.has(t) : !types.includes(t)) common.delete(t);
      }
      if (common.size === 0) return [];
    }
  }
  return common ? [...common].sort() : [];
}

function buildReferenceGapFindings(
  scan: NoteScanResult,
  declared: Map<string, DeclaredFieldInfo[]>,
  noteTypes: Map<string, string[]>,
  allowedTags: Set<string> | null,
): DoctorFinding[] {
  if (scan.byId.size === 0 || scan.refCandidates.size === 0) return [];

  const { byId, byPath, byTitle, refCandidates, undeclaredKeyTypeCounts } = scan;

  const matchRecord = (raw: string, sourceId: string): string | null => {
    if (raw.length < 1 || raw.length > 512) return null;
    if (byId.has(raw)) return raw === sourceId ? null : raw;
    const target = extractRefTarget(raw);
    if (!target) return null;
    const lower = target.toLowerCase();
    const pathHits = byPath.get(lower);
    if (pathHits) {
      for (const id of pathHits) if (id !== sourceId) return id;
      return null;
    }
    // Display-title match: guard against false positives (short strings, pure
    // numbers/booleans, ambiguous titles shared by >1 record, and self-matches).
    if (target.length < 2 || PURE_NUMBER_RE.test(target) || TITLE_IGNORE_WORDS.has(lower)) return null;
    const titleHits = byTitle.get(lower);
    if (titleHits && titleHits.size === 1) {
      const [onlyId] = titleHits;
      return onlyId !== sourceId ? onlyId! : null;
    }
    return null;
  };

  const findings: DoctorFinding[] = [];
  for (const [key, cand] of refCandidates) {
    const total = cand.ids.length;
    if (total < 2) continue;

    let hits = 0;
    let sawScalar = false;
    let sawArray = false;
    const targets = new Set<string>();

    for (let i = 0; i < total; i++) {
      const sourceId = cand.ids[i]!;
      const value = cand.vals[i]!;
      if (typeof value === "string") {
        const hit = matchRecord(value, sourceId);
        if (hit) {
          hits++;
          sawScalar = true;
          targets.add(hit);
        }
      } else {
        let elemHits = 0;
        const matched: string[] = [];
        for (const item of value) {
          const hit = matchRecord(item, sourceId);
          if (hit) {
            elemHits++;
            matched.push(hit);
          }
        }
        if (elemHits >= 1 && elemHits * 2 > value.length) {
          hits++;
          sawArray = true;
          for (const id of matched) targets.add(id);
        }
      }
    }

    // "Most": more than half the records holding text in this field, and at least two.
    if (hits < 2 || hits * 2 <= total) continue;

    const decl = declared.get(key) ?? [];
    let on: string[];
    if (decl.length > 0) {
      on = decl.map((d) => d.tag);
    } else {
      const counts = undeclaredKeyTypeCounts.get(key);
      let bestName: string | null = null;
      let bestCount = -1;
      if (counts) {
        for (const [name, c] of counts) {
          if (c > bestCount || (c === bestCount && (bestName === null || name < bestName))) {
            bestName = name;
            bestCount = c;
          }
        }
      }
      on = bestName !== null ? [bestName] : [];
    }

    const targetTypes = sharedTargetTypesInMemory(targets, noteTypes);
    const specParts = ['type: "reference"'];
    if (targetTypes.length > 0) specParts.push(`target_types: ${JSON.stringify(targetTypes)}`);
    if (sawArray && !sawScalar) specParts.push('cardinality: "many"');
    const fieldSpec = `{${specParts.join(", ")}}`;
    const call = on.length > 0
      ? `manage-types {name: "${on[0]}", fields: {"${key}": ${fieldSpec}}}${on.length > 1 ? ` (and on ${on.slice(1).join(", ")})` : ""}`
      : `manage-types {name: <the type its records carry>, fields: {"${key}": ${fieldSpec}}}`;
    // A write key may declare a new field, or convert one whose every value already names a record (type-write.ts);
    // converting a declared field some of whose values don't needs admin (a lossy change).
    const lossy = decl.length > 0 && hits < total;
    findings.push({
      type: "declared_reference_gap",
      severity: "info",
      subject: key,
      detail: `field "${key}" names another record in ${hits} of ${plural(total, "record")} that hold text in it, but it isn't declared a reference${allowedTags ? " on any type this pass can see" : ""}, so the vault keeps it as plain text: it isn't a link, renames don't follow it, and near and backlinks don't see it.`,
      remedy: lossy
        ? `If it points at records, declare it a reference: ${call}. ${total - hits} of its values don't name a record, so converting it ${NEEDS_ADMIN}; or first fix those values (update-record) and a write key can convert it.`
        : `If it points at records, declare it a reference: ${call}.`,
    });
  }
  return findings;
}

const MAX_NEAR_NAMES = 25;

/**
 * Find all pairs `(sorted[i], sorted[k])` (`i < k`) with `nearName(a, b) === true`
 * in O(M * L) time via 1-edit-distance bucketing (exact match + single-char deletion
 * + same-length single-position wildcard) instead of O(M^2 * L^2) pairwise Levenshtein.
 */
/** The relationships of links added to records directly (a field's links are its field's name), with their use. */
function relationshipUse(db: Database): { name: string; c: number }[] {
  return (db.prepare("SELECT relationship AS name, COUNT(*) AS c FROM links WHERE via = 'direct' GROUP BY relationship").all() as { name: string; c: number }[]);
}

/**
 * T-655 D1: links a narrow key wrote that wait for a record (missing, orphaned) but can't heal any more, because the
 * door can no longer place the view they were written in (its key's types are gone, or another door wrote them).
 * Never a link out (`external`): it isn't waiting for anything. Unscoped passes only: a row's view is the vault's.
 */
function scanFrozenLinks(db: Database): DoctorFinding[] {
  const rows = db.prepare(
    "SELECT scope, COUNT(*) AS n FROM links WHERE scope IS NOT NULL AND state IN ('missing', 'orphaned', 'ambiguous') GROUP BY scope",
  ).all() as { scope: string; n: number }[];
  const frozen = rows.filter((r) => isScopeFrozen(db, r.scope)).reduce((n, r) => n + r.n, 0);
  if (frozen === 0) return [];
  return [{
    type: "frozen_links",
    severity: "info",
    subject: `${plural(frozen, "link")} that can't heal`,
    detail: `${plural(frozen, "link")} written by a narrow key wait for a record, but the vault can no longer tell what that key could see (its types are gone) or which of two keys wrote the link, so they won't bind on their own.`,
    remedy: "Read them with query-notes {has_broken_links: true, include_broken_links: true}; add each again from a key that can see its record (links.add), or remove it (links.remove). For a [[link]] in the text or a field's value, take it out, save, and write it again.",
  }];
}

function findNearNamePairs(
  list: { name: string; c: number }[],
): { a: { name: string; c: number }; b: { name: string; c: number } }[] {
  const sorted = list
    .filter((item) => item.name.length >= 3)
    .sort((p, q) => p.name.length - q.name.length || (p.name < q.name ? -1 : 1));
  if (sorted.length < 2) return [];

  const exactBuckets = new Map<string, number[]>();
  const subBuckets = new Map<string, number[]>();
  const lowers: string[] = new Array(sorted.length);

  for (let i = 0; i < sorted.length; i++) {
    const low = sorted[i]!.name.toLowerCase();
    lowers[i] = low;
    let exact = exactBuckets.get(low);
    if (!exact) exactBuckets.set(low, (exact = []));
    exact.push(i);
    for (let p = 0; p < low.length; p++) {
      const key = `${p}\u0000${low.slice(0, p)}${low.slice(p + 1)}`;
      let sub = subBuckets.get(key);
      if (!sub) subBuckets.set(key, (sub = []));
      sub.push(i);
    }
  }

  // Collect deduplicated candidate pairs keyed by (minIdx, maxIdx).
  const candidateNeighbors = new Map<number, Set<number>>();
  const addCandidate = (i: number, k: number) => {
    const lo = i < k ? i : k;
    const hi = i < k ? k : i;
    let set = candidateNeighbors.get(lo);
    if (!set) candidateNeighbors.set(lo, (set = new Set()));
    set.add(hi);
  };

  // 1. Exact lowercase matches (case-only difference)
  for (const idxs of exactBuckets.values()) {
    for (let a = 0; a < idxs.length; a++) {
      for (let b = a + 1; b < idxs.length; b++) addCandidate(idxs[a]!, idxs[b]!);
    }
  }
  // 2. Same-length 1-char substitutions
  for (const idxs of subBuckets.values()) {
    for (let a = 0; a < idxs.length; a++) {
      for (let b = a + 1; b < idxs.length; b++) addCandidate(idxs[a]!, idxs[b]!);
    }
  }
  // 3. Length diff = 1 (deleting 1 char from longer string yields shorter string)
  for (let i = 0; i < sorted.length; i++) {
    const low = lowers[i]!;
    if (low.length <= 3) continue;
    for (let p = 0; p < low.length; p++) {
      const del = low.slice(0, p) + low.slice(p + 1);
      const matches = exactBuckets.get(del);
      if (!matches) continue;
      for (const j of matches) addCandidate(j, i);
    }
  }

  const out: { a: { name: string; c: number }; b: { name: string; c: number } }[] = [];
  for (let i = 0; i < sorted.length; i++) {
    const neighbors = candidateNeighbors.get(i);
    if (!neighbors) continue;
    const sortedNeighbors = [...neighbors].sort((x, y) => x - y);
    for (const k of sortedNeighbors) {
      if (nearName(sorted[i]!.name, sorted[k]!.name)) {
        out.push({ a: sorted[i]!, b: sorted[k]! });
      }
    }
  }
  return out;
}

function buildNearNameFindings(
  stats: FieldStat[],
  declared: Map<string, DeclaredFieldInfo[]>,
  allowedTypeNames: Set<string>,
  tagCounts: Map<string, number>,
  /** T-655 (T-678 catch): the vault's link relationships with their use; only on an unscoped pass. */
  relationships: { name: string; c: number }[] = [],
): DoctorFinding[] {
  const types = [...allowedTypeNames].map((name) => ({ name, c: tagCounts.get(name) ?? 0 }));
  const fieldUse = new Map<string, number>();
  for (const st of stats) fieldUse.set(st.key, st.records);
  for (const k of declared.keys()) if (!fieldUse.has(k)) fieldUse.set(k, 0);
  const fields = [...fieldUse.entries()].map(([name, c]) => ({ name, c }));

  const pairs: { kind: "type" | "field" | "relationship"; a: { name: string; c: number }; b: { name: string; c: number } }[] = [];
  for (const [kind, list] of [["type", types], ["field", fields], ["relationship", relationships]] as const) {
    for (const pair of findNearNamePairs(list)) {
      pairs.push({ kind, ...pair });
    }
  }
  pairs.sort((p, q) => q.a.c + q.b.c - (p.a.c + p.b.c));
  const findings: DoctorFinding[] = pairs.slice(0, MAX_NEAR_NAMES).map(({ kind, a, b }) => ({
    type: "near_names" as const,
    severity: "info" as const,
    subject: `${a.name}, ${b.name}`,
    detail: `two ${kind} names ${a.name.toLowerCase() === b.name.toLowerCase() ? "that differ only in case" : "one letter apart"}: "${a.name}" (${plural(a.c, kind === "relationship" ? "link" : "record")}) and "${b.name}" (${plural(b.c, kind === "relationship" ? "link" : "record")}).`,
    remedy: kind === "type"
      ? `If they mean the same thing, merge them: manage-types {action: "merge", sources: ["${b.c > a.c ? a.name : b.name}"], target: "${b.c > a.c ? b.name : a.name}"}. If both are meant, nothing to do.`
      : kind === "relationship"
      ? `If they mean the same thing, merge them: manage-types {action: "merge", kind: "relationship", sources: ["${b.c > a.c ? a.name : b.name}"], target: "${b.c > a.c ? b.name : a.name}"}. If both are meant, nothing to do.`
      : `If they mean the same thing, move the records holding "${b.c > a.c ? a.name : b.name}" to "${b.c > a.c ? b.name : a.name}" (update each record's fields). If both are meant, nothing to do.`,
  }));
  if (pairs.length > MAX_NEAR_NAMES) {
    findings.push({
      type: "near_names",
      severity: "info",
      subject: "more near names",
      detail: `${pairs.length - MAX_NEAR_NAMES} more pairs of names one letter apart; the ${MAX_NEAR_NAMES} most used are listed.`,
      remedy: "Look at the listed pairs first; run doctor again after merging.",
    });
  }
  return findings;
}
