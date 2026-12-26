import { listKeyNames, noteKeyName, rememberWriter } from "./key-names.js";
import type { StampKey } from "./write-stamp.js";
import { Database } from "bun:sqlite";
import { anyTermsQuery, fuseRanks, HYBRID_POOL } from "./hybrid.js";
import { HistoryPreconditionRequiredError } from "./history.js";
import type { Store, Note, Link, Attachment, QueryOpts, QueryNotesPage, AggregateRow, SemanticSearchResult } from "./types.js";
import { compactNote, compactVault, countNoteVersions, type CompactResult, type CompactSummary, captureVersion, capHistoryPolicy, HistoryCapError, historyCapOf, historyPolicyFor, historyPolicyForTypes, recordsOverHistoryCap, historyTablesPresent, readPriorNoteRow, resolveHistoryPolicy, appendRestoreMarker, listVersions, getVersion, latestTombstone, eraseHistory, eraseNoteVersions, listDeletedNotes, sweepDeletedHistory, pruneNotificationHistory, deletedHistoryStats, HistoryNotFoundError, HistoryOverflowError, HistoryUnrecoverableError, DEFAULT_HISTORY_POLICY, VERSION_MAX_BYTES, type VersionRow, type HistoryPolicy, type HistoryOp } from "./history.js";
import { initSchema } from "./schema.js";
import { refreshCompactState } from "./history-compact-state.js";
import * as noteOps from "./notes.js";
import * as linkOps from "./links.js";
import { applyLinkRemovals, mergeRelationships as mergeLinkRelationships, type LinkEditPlan, type MergeRelationshipsResult } from "./link-writes.js";
import * as tagSchemaOps from "./tag-schemas.js";
import { recordedTypeNames } from "./tag-kind.js";
import * as indexedFieldOps from "./indexed-fields.js";
import {
  pruneOrphanedIndexedFields,
  reconcileDeclaredIndexes,
  type PrunedField,
} from "./indexed-fields.js";
import {
  syncWikilinks,
  parseWikilinks,
  resolveWikilinkDetailed,
  rewriteWikilinkTargets,
  wikilinkPathForm,
  wikilinkRenameCandidates,
  resolveUnresolvedWikilinks,
  resolveOrQueueLink,
  refreshAmbiguousLinks,
  noteResolutionKeys,
  pathResolutionKeys,
  syncFieldLinks,
  snapshotLinks,
  restoreSavedLinks,
  snapshotMembership,
  deletedMembership,
  type SavedLink,
  healOrphansOf,
  readRows,
  addDirectLink,
  type ResolveOrQueueOutcome,
  isExternalUri,
  setLinkScopeResolver,
  type LinkWriter,
  type LinkScopeResolver,
  resolveLinkTargetDetailed,
} from "./wikilinks.js";
import { moveLinkRows, resyncRewrittenBody } from "./link-rewrites.js";
import { normalizePath } from "./paths.js";
import { assertMoveInFolders, assertNewPathInFolders, folderPlace } from "./folders.js";
import { chunkForInClause } from "./sql-in.js";
import { timestampToMs } from "./cursor.js";
import { afterCommit, afterTxnEnd, transaction, txnState } from "./txn.js";
import { HookRegistry } from "./hooks.js";
import {
  loadTagHierarchy,
  getTagExpansion,
  getTagDescendants,
  stripTagHash,
  TAG_CONFIG_PREFIX,
  DEFAULT_TAG_NAME,
  DEFAULT_TAG_EXPAND_MODE,
  type TagHierarchy,
  type TagExpandMode,
} from "./tag-hierarchy.js";
import {
  loadSchemaConfig,
  validateNote as runValidateNote,
  resolveNoteSchemas,
  walkAncestors,
  uniqueAcross,
  normalizeDateFields,
  type ResolvedSchemas,
  type ValidationStatus,
  assertFieldsNew,
} from "./schema-defaults.js";
import {
  countConformanceViolations,
  type ConformanceReport,
} from "./conformance.js";
import type { SearchMode } from "./search-query.js";
import { runDoctorScan, type AssetFileEntry, type DoctorReport, type DoctorScanOpts } from "./doctor.js";
import { EmbeddingError, type EmbeddingProvider } from "./embedding/provider.js";
import { normalize } from "./embedding/vector-codec.js";
import { QueryError } from "./query-operators.js";
import {
  allowsSkillWrite,
  APPLET_TYPE,
  AppletWriteError,
  hasAppletType,
  isSkillTags,
  refuseAppletWrite,
  refuseSkillWrite,
  skillTypeNames,
  SkillWriteError,
  type SkillAuthority,
} from "./skills.js";
import { declaresFromRecords, fieldsFromRecords, type DeclaredFields } from "./type-declare.js";
import { stampTypeCreator, typeIsUndefined } from "./type-write.js";
import {
  BuiltinRecordError,
  builtinOf,
  renamedBuiltin,
  builtinsIn,
  isBuiltinType,
  pathMatchesPinned,
  pinnedTrustTypeForPath,
  reshape,
  typedOf,
  type BuiltinDef,
} from "./builtin-types.js";
import {
  NOTIFICATION_LIMITS,
  NOTIFICATION_TYPE,
  checkNotificationDelete,
  checkNotificationUpdate,
  namesNotification,
  noticeEvent,
  notificationSource,
  notificationPath,
  prepareNotificationCreate,
  readEvent,
  type NotificationOutbox,
} from "./notifications.js";

/** Caller standing for store-level built-in write-class enforcement (§6.2). */
export interface BuiltinWriteStanding {
  admin?: boolean;
  scoped?: boolean;
  member?: boolean;
  shell?: boolean;
  requireShellClaim?: boolean;
  actor?: string | null;
  via?: string | null;
  /**
   * T-668: the account the caller signed in as, from a door's signed claim (cloud's token, the hub's JWT). Only a
   * caller with a person may create a `parachute/notification` (it is written `for` them) or mark one read.
   */
  person?: string | null;
  /** Optional visibility predicate for `unique` field checks so a scoped caller never sees out-of-scope records. */
  isVisible?: (note: Note) => boolean;
}

/**
 * Normalize a `type: "reference"` field value (scalar OR array — see
 * `BunSqliteStore.syncReferenceFieldArrayLinks`) into a Set of non-empty,
 * trimmed string elements. A bare scalar string becomes a one-element set
 * (so a cardinality transition between scalar and array diffs correctly
 * against the other side); a non-array/non-string value (undefined, null,
 * number, object, …) becomes the empty set; array elements that aren't
 * non-empty strings are dropped (they can never resolve to a link target).
 * Set semantics absorb both element ORDER and DUPLICATE entries, matching
 * how the underlying `links` table's UNIQUE(source_id, target_id,
 * relationship) would collapse duplicate-target elements anyway.
 */
function referenceValueToSet(value: unknown): Set<string> {
  const out = new Set<string>();
  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === "string" && item.trim() !== "") out.add(item);
    }
  } else if (typeof value === "string" && value.trim() !== "") {
    out.add(value);
  }
  return out;
}

function setsEqual(a: Set<string>, b: Set<string>): boolean {
  if (a.size !== b.size) return false;
  for (const v of a) if (!b.has(v)) return false;
  return true;
}

/**
 * bun:sqlite-backed Store implementation. Internally everything is
 * synchronous; the public Store API is async so the same interface
 * can back an async runtime (e.g. Cloudflare Durable Objects SQLite).
 */
/** Notes per checkpoint in {@link BunSqliteStore.syncAllWikilinks}. */
export const SYNC_ALL_WIKILINKS_CHECKPOINT = 200;

/**
 * {@link BunSqliteStore.holdUpdated} for code that holds a `Store`: a store without it (a test double) runs `fn` as is.
 */
export function holdUpdated<T>(store: Store, ids: Iterable<string>, fn: () => Promise<T>): Promise<T> {
  const s = store as Store & { holdUpdated?: BunSqliteStore["holdUpdated"] };
  return typeof s.holdUpdated === "function" ? s.holdUpdated(ids, fn) : fn();
}

export class BunSqliteStore implements Store {
  public readonly hooks: HookRegistry;
  private readonly historyPolicy: HistoryPolicy;

  // Lazy-built caches over the post-v14 `tags` table — hierarchy via
  // parent_names, schema validation via `fields`. Null means "not yet
  // loaded or invalidated"; the next read rebuilds. We invalidate
  // synchronously inside the writers that mutate the source rows so reads
  // after writes always see the post-write state. External commits are
  // detected via SQLite data_version at each accessor.
  private _tagHierarchy: TagHierarchy | null = null;
  private _schemaConfig: ResolvedSchemas | null = null;
  private configDataVersion: number | undefined;
  private configRollbacks = 0;

  /** SQLite data_version changes on commits by OTHER connections (e.g. CLI
   * pack installation). Check at both cache accessors so validation, defaults,
   * reference fields and scope/hierarchy expansion see external writes too.
   * Local writers keep their existing synchronous invalidation. A rollback on
   * this connection moves no data_version, and may have undone what a cache
   * read inside the transaction: a failed import must leave no history cap
   * behind to prune by. */
  private refreshExternalConfigWrites(): void {
    const { data_version } = this.db.query("PRAGMA data_version").get() as { data_version: number };
    const { rollbacks } = txnState(this.db);
    if (this.configDataVersion !== data_version || this.configRollbacks !== rollbacks) {
      this.rebuildConfigCaches();
      this.configDataVersion = data_version;
      this.configRollbacks = rollbacks;
    }
  }

  /**
   * The active `EmbeddingProvider` (EXPERIMENTAL — semantic search MVP),
   * when one is configured. `undefined` on a vault with no provider —
   * `semanticSearch` reports that honestly (`semantic_unavailable`)
   * rather than silently falling back to keyword search. Resolved ONCE at
   * construction (mirrors `hooks`) — self-host/cloud each build the
   * concrete provider (ONNX/external-API, Workers AI) and pass it in here;
   * core never imports a model library itself (dependency-purity rule).
   */
  public readonly embeddingProvider?: EmbeddingProvider;

  /**
   * WHY `embeddingProvider` is absent, when the caller knows a specific
   * reason (currently: the operator set `EMBEDDINGS_ENABLED=false` — see
   * `src/embedding/select.ts`). Core never reads env vars itself
   * (dependency-purity rule — see `embeddingProvider`'s doc comment
   * above), so it can't distinguish "explicitly turned off" from "never
   * configured" on its own; the caller passes this through so
   * `semanticSearch`'s error hint can be honest either way instead of
   * defaulting to generic provider-setup instructions when the operator
   * deliberately opted out.
   */
  public readonly embeddingDisabledReason?: string;

  /**
   * T-668 outbox seam: called synchronously INSIDE the SQLite write transaction when a live write makes a
   * `parachute/notification` (`notice`) or marks one read (`read`), so a door's outbox row commits atomically with
   * the record. A throw rolls the write back. Never called for imports, restores, seed packs or other writes below
   * the door. Every notice is reported, `priority: "low"` too; whether it pushes is the outbox consumer's choice.
   */
  public onNotification?: NotificationOutbox;

  /**
   * T-684 0.2 file seam: called after a delete commits, once for each attachment path that no attachment row
   * references any more (a record's permanent delete, its erase, a notification's purge, or removing one
   * attachment). The door removes the bytes: bun unlinks the file under the vault's assets folder; Cloud deletes
   * the object in R2 asynchronously. Core never touches files itself. A sync throw or rejected promise is logged,
   * never undoes the delete. When the hook returns a promise, it is handed to {@link afterResponse} (e.g. a
   * Durable Object's `ctx.waitUntil`). Unset: the bytes stay, as before.
   */
  public releaseAttachmentFile?: (path: string) => void | Promise<void>;

  /** Door-supplied asset-file lister used by `doctor({ deep: true })` to flag unreferenced `assets/` files. */
  public listAssetFiles?: (max: number) => AssetFileEntry[];

  /**
   * Optional background-work registration hook (e.g. Cloudflare Durable Object `ctx.waitUntil`).
   * Used when an async post-commit hook such as {@link releaseAttachmentFile} returns a promise so the host
   * keeps the runtime alive until the cleanup settles. Unset on the box (no behaviour change).
   */
  public afterResponse?: (p: Promise<unknown>) => void;

  constructor(
    public readonly db: Database,
    opts?: {
      history?: Partial<HistoryPolicy>;
      hooks?: HookRegistry;
      embeddingProvider?: EmbeddingProvider;
      embeddingDisabledReason?: string;
      onNotification?: NotificationOutbox;
      releaseAttachmentFile?: (path: string) => void | Promise<void>;
      listAssetFiles?: (max: number) => AssetFileEntry[];
      afterResponse?: (p: Promise<unknown>) => void;
    },
  ) {
    initSchema(db);
    this.onNotification = opts?.onNotification;
    this.releaseAttachmentFile = opts?.releaseAttachmentFile;
    this.listAssetFiles = opts?.listAssetFiles;
    this.afterResponse = opts?.afterResponse;
    this.historyPolicy = resolveHistoryPolicy(opts?.history);
    this.hooks = opts?.hooks ?? new HookRegistry();
    this.embeddingProvider = opts?.embeddingProvider;
    this.embeddingDisabledReason = opts?.embeddingDisabledReason;
  }

  /**
   * The transaction seam (see core/src/txn.ts). bun backs it with
   * `BEGIN IMMEDIATE … COMMIT`; a DO-backed Store overrides this with
   * `ctx.storage.transactionSync`. Synchronous — `fn` must not await.
   */
  transaction<T>(fn: () => T): T {
    return transaction(this.db, fn);
  }

  /**
   * Lazy accessor for the `_tags/*` config-note hierarchy. First call after
   * boot or after an invalidation does the scan; subsequent calls hit the
   * cache. Returns the same object until invalidated, so callers can rely
   * on identity for memoizing per-tag descendant sets.
   *
   * Public (vault#550 fold): the query-warnings collector
   * (`core/src/query-warnings.ts:collectUnknownTagWarnings`) runs on every
   * tag-filtered structured query — threading this cached hierarchy in
   * (instead of a fresh `loadTagHierarchy` per request) keeps the
   * common all-tags-known case at ~zero extra cost. Treat the returned
   * object as READ-ONLY — it's the shared cache, invalidated by writers.
   */
  getTagHierarchy(): TagHierarchy {
    this.refreshExternalConfigWrites();
    if (!this._tagHierarchy) this._tagHierarchy = loadTagHierarchy(this.db);
    return this._tagHierarchy;
  }

  /**
   * Lazy accessor for the per-tag `fields` resolution. Same lifecycle as
   * the tag hierarchy cache.
   */
  private getSchemaConfig(): ResolvedSchemas {
    this.refreshExternalConfigWrites();
    if (!this._schemaConfig) this._schemaConfig = loadSchemaConfig(this.db);
    return this._schemaConfig;
  }

  /**
   * Run the resolved schemas against a note and return the resulting
   * validation status, or null when no schema applies. Public so the MCP
   * layer can surface `validation_status` on create/update responses
   * without re-importing the config loader.
   */
  validateNoteAgainstSchemas(
    note: { path?: string | null; tags?: string[]; metadata?: Record<string, unknown> },
    opts?: { isVisible?: (note: Note) => boolean },
  ): ValidationStatus | null {
    return runValidateNote(this.getSchemaConfig(), note, (value) => {
      // Same id → path/basename/title resolution the reference auto-link uses.
      const hit = resolveLinkTargetDetailed(this.db, value);
      if (!hit.resolved || !hit.note_id) return { status: "unresolved" };
      // Tag-scoped caller: a target it cannot see is indistinguishable from a
      // missing one (no tag/existence oracle for invisible notes).
      if (opts?.isVisible) {
        const target = noteOps.getNote(this.db, hit.note_id);
        if (!target || !opts.isVisible(target)) return { status: "unresolved" };
      }
      const rows = this.db
        .prepare("SELECT name AS tag_name FROM record_names WHERE note_id = ?")
        .all(hit.note_id) as { tag_name: string }[];
      return { status: "resolved", tags: rows.map((r) => r.tag_name) };
    });
  }

  /**
   * Auto-link sync for `type: "reference"` schema fields
   * (vault#typed-reference-field — see `docs/design/typed-reference-field.md`
   * for the full design; gaps #2/#3 closed below, see the doc for what
   * remains open).
   *
   * A `reference`-typed field is BOTH an indexed value (handled by the
   * ordinary metadata write — no special casing needed there, see
   * `tag-schemas.ts`'s `VALID_FIELD_TYPES`) AND a graph link. This method
   * maintains the second half: for every field the note's EFFECTIVE schema
   * (its own tags + ancestors, same resolution `validateNoteAgainstSchemas`
   * uses) declares `type: "reference"`, resolve the field's current metadata
   * value to a note (reusing the SAME `resolveOrQueueLink` machinery
   * structured `links` entries use — id, then path/title, with lazy
   * forward-ref queueing on a miss) and maintain a `links` edge from this
   * note to that target, `relationship` = the field name.
   *
   * Called from `createNote`/`updateNote`/`createNotes` — the single
   * chokepoint both MCP and REST funnel through — AFTER the note row itself
   * is written, so `note.tags`/`note.metadata` reflect the final state. This
   * is the WRITE-PATH (reconciling) sync; the gap #3 schema-declaration
   * backfill is a separate, purely-additive path
   * ({@link backfillReferenceFieldLinks}), so a `update-tag` re-declare never
   * churns already-correct edges.
   *
   * `priorMetadata` is the note's metadata BEFORE this write (`undefined` on
   * create). For each SCALAR reference
   * field, if its value is unchanged from `priorMetadata`, nothing is
   * touched — the existing link (if any) already reflects it, and
   * re-running the resolve/queue machinery on every unrelated write (e.g. a
   * content-only edit) would be wasted work. When the value DID change (set,
   * changed, or removed), every existing link + queued forward-ref under
   * that field's relationship name is cleared first, then re-established
   * from the new value — this makes the field's current value the single
   * source of truth for "this field's link" without needing to track the
   * specific prior target.
   *
   * A `cardinality: "many"` (array) value takes a different path —
   * {@link syncReferenceFieldArrayLinks} — since a relationship name can now
   * back MULTIPLE edges (one per element) rather than at most one, so
   * "clear everything under this relationship, recreate" would be wrong: it
   * would drop+recreate edges for elements that didn't even change. That
   * method diffs old-vs-new array membership (a Set, so element order and
   * duplicate entries don't matter) and only touches what actually changed.
   * Dispatched whenever EITHER side of the comparison is an array — this
   * also correctly handles a field transitioning between scalar and array
   * shape (e.g. a schema's `cardinality` changes), by treating a scalar side
   * as a one-element set.
   */
  private syncReferenceFieldLinks(
    note: Note,
    priorMetadata: Record<string, unknown> | undefined,
    /** The writer (scope gap 1, D1): a narrow key's view and name; a hidden target resolves as a miss. */
    writer?: LinkWriter,
  ): void {
    const resolution = resolveNoteSchemas(this.getSchemaConfig(), { tags: note.tags ?? [] });
    const references = new Set<string>();
    const declared = new Set<string>();
    for (const [fieldName, { spec }] of resolution.mergedFields) {
      declared.add(fieldName);
      if (spec.type === "reference") references.add(fieldName);
    }
    const metadata = note.metadata ?? {};
    // On an update, only the fields whose value changed: an unchanged value's link stays as it is (D2), with no
    // resolving on every unrelated write. A create looks at every field.
    let only: Set<string> | undefined;
    if (priorMetadata) {
      only = new Set();
      for (const k of new Set([...Object.keys(metadata), ...Object.keys(priorMetadata)])) {
        if (JSON.stringify(metadata[k]) !== JSON.stringify(priorMetadata[k])) only.add(k);
      }
      if (only.size === 0) return;
    }
    syncFieldLinks(this.db, note.id, metadata, { references, declared }, writer, only);
  }

  /**
   * Gap #3 backfill (vault typed-reference-field,
   * docs/design/typed-reference-field.md): when `update-tag`'s persisted
   * schema for `tag` includes one or more `type: "reference"` fields,
   * existing notes that already carry a value for such a field may predate
   * the declaration (or predate the gap #2 array-link fix) and sit unlinked
   * — only a future write that actually touches the field would otherwise
   * sync it. This walks every note carrying `tag` (or a descendant, via
   * schema inheritance — same scope `countConformanceViolations` uses for
   * its own schema-change impact walk) and materializes the missing links
   * for each note's CURRENT value of the declared reference field(s).
   *
   * `referenceFieldNames` is the set of fields THIS `update-tag` persisted
   * as `type: "reference"` (round-4 review NIT 5) — the walk syncs ONLY
   * those, never every reference field the note happens to carry from OTHER
   * co-tags/ancestors, so declaring a reference field on tag A can't churn
   * an unrelated reference field contributed by tag B on a note carrying
   * both. Fired for ANY reference field in the declared schema, not just a
   * type-transition (round-4 review BLOCKER 2), so re-declaring an
   * already-reference field HEALS notes whose links were never built —
   * exactly what UPGRADING tells operators to do. Safe to re-run: the
   * backfill is purely ADDITIVE + idempotent (see
   * {@link backfillOneReferenceField}).
   *
   * Walks the FULL matching note set — the id sweep is unbounded (round-4
   * review BLOCKER 1: `queryNotes` silently caps at LIMIT 100, which on a
   * >100-note tag left the majority of notes unlinked — the exact
   * silent-half-graph this feature exists to prevent). Ids are collected by
   * a direct `note_tags` scan chunked under the IN-param cap, then hydrated
   * in batches.
   *
   * Runs INSIDE the caller's tag-write transaction (round-4 review NIT 4 —
   * NOT its own separate transaction), so a walk failure rolls the schema
   * write back and the retry re-fires rather than leaving a persisted
   * `reference` schema whose links never got built. `update-tag` is
   * `vault:admin`-tier, so a bounded per-tag(+descendants) walk is an
   * accepted cost.
   */
  private backfillReferenceFieldLinks(tag: string, referenceFieldNames: Set<string>): void {
    if (referenceFieldNames.size === 0) return;
    const hierarchy = this.getTagHierarchy();
    const tagSet = Array.from(getTagDescendants(hierarchy, tag));
    if (tagSet.length === 0) return;

    // Unbounded id sweep: every note carrying `tag` or a descendant. Direct
    // note_tags scan (deduped across tags), chunked under the IN-param cap —
    // NO default LIMIT, unlike `queryNotes`.
    const idSet = new Set<string>();
    for (const chunk of chunkForInClause(tagSet)) {
      const placeholders = chunk.map(() => "?").join(", ");
      const rows = this.db.prepare(
        `SELECT DISTINCT note_id FROM record_types WHERE type_name IN (${placeholders})`,
      ).all(...chunk) as { note_id: string }[];
      for (const r of rows) idSet.add(r.note_id);
    }
    if (idSet.size === 0) return;

    const ids = Array.from(idSet);
    const schemaConfig = this.getSchemaConfig();
    const tagsById = noteOps.getNoteTagsForNotes(this.db, ids);
    const notes = noteOps.getNotes(this.db, ids);

    for (const note of notes) {
      const tags = tagsById.get(note.id) ?? note.tags ?? [];
      const resolution = resolveNoteSchemas(schemaConfig, { tags });
      const metadata = note.metadata ?? {};
      for (const fieldName of referenceFieldNames) {
        const merged = resolution.mergedFields.get(fieldName);
        // The field must actually be `reference` in THIS note's effective
        // schema — a descendant tag can override it to a non-reference type
        // (a subtype, then first-in-walk), in which case this note doesn't get a link.
        if (!merged || merged.spec.type !== "reference") continue;
        this.backfillOneReferenceField(note.id, fieldName, metadata[fieldName]);
      }
    }
  }

  /**
   * Materialize the missing graph link(s) for ONE reference field's current
   * value on one note (gap #3 backfill helper). Purely ADDITIVE and
   * idempotent: for each element of the value (a scalar string is a
   * one-element set; an array is deduped via {@link referenceValueToSet}),
   * resolve-or-queue and, on a resolve, `createLink`. It NEVER deletes an
   * edge — a backfill materializes links that were never built; reconciling
   * divergent state (removing a stale edge when a value CHANGES) stays the
   * write path's job (`syncReferenceFieldLinks` /
   * {@link syncReferenceFieldArrayLinks}). Because `createLink` and the
   * forward-ref queue are both `INSERT OR IGNORE`, a re-run — or an edge
   * that already exists — is a no-op that preserves the existing row's
   * `created_at` (so re-declaring a schema doesn't churn already-correct
   * edges, and a scalar value that has since gone ambiguous doesn't silently
   * lose its already-built edge — round-4 review NIT 5).
   */
  private backfillOneReferenceField(noteId: string, fieldName: string, value: unknown): void {
    // Schema 35: the field's own rows, diffed by value (D2): a value's existing link is kept as it is.
    const names = new Set([fieldName]);
    syncFieldLinks(this.db, noteId, { [fieldName]: value }, { references: names, declared: names }, undefined, names);
  }

  /**
   * Drop the tag-hierarchy cache if the mutated path is in the `_tags/*`
   * namespace. Called from create/update/delete — old path is passed
   * alongside new for rename cases (a note moved out of `_tags/` should
   * still invalidate).
   *
   * Post-v17 the schema-config cache is purely tag-driven — its
   * invalidation hook is on `upsertTagSchema` / `upsertTagRecord` /
   * `deleteTagSchema` / `deleteTag` (mutations of `tags.fields`).
   */
  private invalidateConfigCachesForPath(path: string | null | undefined, oldPath?: string | null): void {
    const isTagConfig = (p: string | null | undefined): boolean =>
      typeof p === "string" && p.startsWith(TAG_CONFIG_PREFIX);
    if (isTagConfig(path) || isTagConfig(oldPath)) {
      this._tagHierarchy = null;
    }
  }

  /**
   * K0 (T-641): store-level skill-protection gate. Every mutation touching a note, its tags, its versions, or its
   * attachments requires an explicit `skillAuthority` (no default). Only `"caller-may"` (unscoped admin) or
   * `"owner-below-door"` (packs, imports, CLI, backup restore) may mutate a skill record or give a record a skill type.
   */
  private assertSkillAuthorityForNote(
    noteId: string,
    authority: SkillAuthority | undefined,
    what: string,
    opts?: { failClosedIfHistoryWithoutLiveNote?: boolean },
  ): void {
    if (allowsSkillWrite(authority)) return;
    const skillTypes = skillTypeNames(this.db);
    if (isSkillTags(noteOps.getNoteTypes(this.db, noteId), skillTypes)) {
      throw new SkillWriteError(what);
    }
    if (opts?.failClosedIfHistoryWithoutLiveNote && !noteOps.getNote(this.db, noteId) && countNoteVersions(this.db, noteId) > 0) {
      throw new SkillWriteError("erase a deleted record's history (it may have been a skill)");
    }
  }

  /**
   * T-685: store-level applet-protection gate (mirrors `assertSkillAuthorityForNote`). Only unscoped admin
   * (`"caller-may"`) or `"owner-below-door"` may mutate a `parachute/applet` record. Tag-scoped keys receive
   * `builtin_class_forbidden` without naming the applet type so out-of-scope types are never disclosed.
   */
  private assertAppletAuthorityForNote(
    noteId: string,
    authority: SkillAuthority | undefined,
    what: string,
    standing?: BuiltinWriteStanding,
    action: "write" | "remove" = "write",
  ): void {
    if (allowsSkillWrite(authority)) return;
    if (hasAppletType(noteOps.getNoteTypes(this.db, noteId))) {
      if (standing?.scoped) {
        throw new BuiltinRecordError(
          `A tag-scoped key cannot ${action === "remove" ? "delete or untype" : "write"} this record: it is a Parachute app record, and those need an unscoped key.`,
          { error_type: "builtin_class_forbidden", status: 403 },
        );
      }
      throw new AppletWriteError(what);
    }
  }

  /** Helper for tag/type mutations touching `parachute/applet` (case-insensitive, `#`-tolerant). */
  private assertAppletTagTransition(
    shape: { tags?: readonly unknown[] | null; wasTags?: readonly unknown[] | null },
    authority: SkillAuthority | undefined,
    standing?: BuiltinWriteStanding,
    action: "write" | "remove" = "write",
  ): void {
    if (allowsSkillWrite(authority)) return;
    if (!hasAppletType(shape.tags ?? []) && !hasAppletType(shape.wasTags)) return;
    if (standing?.scoped) {
      throw new BuiltinRecordError(
        `A tag-scoped key cannot ${action === "remove" ? "delete or untype" : "write"} this record: it is a Parachute app record, and those need an unscoped key.`,
        { error_type: "builtin_class_forbidden", status: 403 },
      );
    }
    refuseAppletWrite(shape, false);
  }

  /** Was the live record last changed before `at`? A machine write may leave `updated_at` alone, but not the history. */
  private unchangedSince(noteId: string, at: string): boolean {
    return !!this.db.prepare(
      "SELECT 1 FROM notes n WHERE n.id = ?1 AND n.updated_at_ms < ?3 AND NOT EXISTS (SELECT 1 FROM note_versions v WHERE v.note_id = n.id AND v.superseded_at >= ?2)",
    ).get(noteId, at, Date.parse(at));
  }

  /**
   * Store-level built-in write-class and shape enforcement (§6.2).
   * Runs below every route (REST, MCP, restore, field migration, triggers) so no path can bypass class or shape rules.
   * Bypassed only for explicit `"owner-below-door"` operations (imports, seed packs, CLI).
   */
  private assertBuiltinWriteRules(params: {
    op: "create" | "update" | "delete" | "retype";
    noteId?: string;
    existing?: Note | null;
    nextTypes: string[];
    nextPlainTags: string[];
    nextPath?: string | null;
    nextExtension?: string | null;
    nextMetadata?: Record<string, unknown>;
    skillAuthority: SkillAuthority | undefined;
    standing?: BuiltinWriteStanding;
    /** A deleted record coming back: when it was deleted, and the values it held then. */
    restoring?: { deletedAt: string; fields: Record<string, unknown> };
  }): void {
    if (params.skillAuthority === "owner-below-door") return;
    const st = params.standing;
    const isAdmin = st?.admin ?? (params.skillAuthority === "caller-may");
    const isScoped = st?.scoped === true;
    const isMember = st?.member === true;
    const hasShell = st?.shell === true;
    const requireShell = st?.requireShellClaim === true;

    const existingTypes = params.existing?.types ?? [];
    const existingMeta = params.existing?.metadata ?? {};
    const existingBuiltin = typedOf(existingTypes);
    const nextBuiltins = builtinsIn(params.nextTypes);

    // Rule 0 (§4.1): at most one `parachute/*` type per record
    if (nextBuiltins.length > 1) {
      throw new BuiltinRecordError(
        `A record can carry at most one parachute/* built-in type (got ${nextBuiltins.map((b) => b.type).join(", ")}).`,
        { error_type: "multiple_builtin_types", status: 400, field: "types" },
      );
    }
    const nextBuiltin = nextBuiltins[0] ?? null;

    // Resolve effective class for a built-in (for `parachute/held`, class is that of `was`, §4.2)
    const effectiveBuiltin = (b: BuiltinDef | null, meta: Record<string, unknown>): BuiltinDef | null => {
      if (!b) return null;
      if (b.type === "parachute/held" && typeof meta.was === "string") {
        // a record held as a `parachute/bundle` is a held setup (T-734)
        return builtinOf(renamedBuiltin(meta.was)) ?? b;
      }
      return b;
    };

    const isCreator = (): boolean => {
      if (!params.existing || !st) return false;
      if (st.actor && st.via) {
        return params.existing.createdBy === st.actor && params.existing.createdVia === st.via;
      }
      if (st.actor) return params.existing.createdBy === st.actor;
      return false;
    };

    const checkClass = (target: BuiltinDef, action: "write" | "remove"): void => {
      switch (target.cls) {
        case "admin":
          if (target.type === APPLET_TYPE) {
            if (isScoped) {
              // No type name: the record may carry a type this key can't see, and the refusal must not reveal it.
              throw new BuiltinRecordError(
                `A tag-scoped key cannot ${action === "remove" ? "delete or untype" : "write"} this record: it is a Parachute app record, and those need an unscoped key.`,
                { error_type: "builtin_class_forbidden", status: 403 },
              );
            }
            if (!allowsSkillWrite(params.skillAuthority)) {
              throw new AppletWriteError(action === "remove" ? "remove an applet" : "write an applet");
            }
            return;
          }
          if (!allowsSkillWrite(params.skillAuthority)) {
            throw new SkillWriteError(action === "remove" ? "remove a skill" : "write a skill");
          }
          return;
        case "open":
          // A notification's delete rule is its own (checkNotificationDelete): the member it is for may delete it.
          if (action === "remove" && isMember && !isCreator() && target.type !== NOTIFICATION_TYPE) {
            throw new BuiltinRecordError(
              `Only the owner or the writer who created this ${target.type} record may delete or untype it.`,
              { error_type: "builtin_class_forbidden", status: 403 },
            );
          }
          return;
        case "builder":
          if (isMember) {
            throw new BuiltinRecordError(
              `A member of a shared vault cannot ${action === "remove" ? "delete or untype" : "write"} ${target.type} records.`,
              { error_type: "builtin_class_forbidden", status: 403 },
            );
          }
          if (isScoped) {
            // No type name: the record may carry a type this key can't see, and the refusal must not reveal it.
            throw new BuiltinRecordError(
              `A tag-scoped key cannot ${action === "remove" ? "delete or untype" : "write"} this record: it is a Parachute app record, and those need an unscoped key.`,
              { error_type: "builtin_class_forbidden", status: 403 },
            );
          }
          if (action === "remove" && !isAdmin && !isCreator()) {
            throw new BuiltinRecordError(
              `Deleting or untyping ${target.type} requires an admin key or the key that created it.`,
              { error_type: "builtin_class_forbidden", status: 403 },
            );
          }
          return;
        case "shell":
          if (requireShell) {
            if (!hasShell) {
              throw new BuiltinRecordError(
                `Writing ${target.type} requires a Parachute app token with the shell claim. Sign in again if your app holds an older token.`,
                { error_type: "shell_claim_required", status: 403, hint: "sign in again from the Parachute app" },
              );
            }
            if (isMember && target.type !== "parachute/applet-settings") {
              throw new BuiltinRecordError(
                `A shared-vault member's Parachute app may write parachute/applet-settings, not ${target.type}.`,
                { error_type: "builtin_class_forbidden", status: 403 },
              );
            }
          }
          return;
        case "trust":
          if (requireShell) {
            if (!hasShell) {
              throw new BuiltinRecordError(
                `Writing ${target.type} requires a Parachute app token with the shell claim. Sign in again if your app holds an older token.`,
                { error_type: "shell_claim_required", status: 403, hint: "sign in again from the Parachute app" },
              );
            }
            if (isMember) {
              throw new BuiltinRecordError(
                `A member of a shared vault cannot write ${target.type} trust records.`,
                { error_type: "builtin_class_forbidden", status: 403 },
              );
            }
          }
          return;
      }
    };

    // Class enforcement on existing built-in (deleting, removing, or modifying)
    if (existingBuiltin) {
      const effExisting = effectiveBuiltin(existingBuiltin, existingMeta)!;
      const removing = params.op === "delete" || !nextBuiltin || nextBuiltin.type !== existingBuiltin.type;
      // Repairing a held record by swapping parachute/held -> was counts as a write on `was`, not a delete
      const repairingHeld = existingBuiltin.type === "parachute/held" && typeof existingMeta.was === "string" && nextBuiltin?.type === renamedBuiltin(existingMeta.was);
      checkClass(effExisting, removing && !repairingHeld ? "remove" : "write");
    }

    // Class enforcement on target built-in (creating or adding)
    if (nextBuiltin && params.op !== "delete") {
      const effNext = effectiveBuiltin(nextBuiltin, params.nextMetadata ?? existingMeta)!;
      checkClass(effNext, "write");
    }

    // T-668: a notification is sealed. Its type is fixed at create, its tags and types never change, and only the
    // person it is for, the vault's owner, or the key that wrote it deletes it.
    const wasNotification = existingTypes.includes(NOTIFICATION_TYPE);
    if (params.op === "delete") {
      if (wasNotification && params.existing) checkNotificationDelete(params.existing, st, isCreator());
    } else if (params.op !== "create") {
      const isNotification = params.nextTypes.includes(NOTIFICATION_TYPE);
      const existingPlain = (params.existing?.tags ?? []).filter((t) => !existingTypes.includes(t));
      const same = (a: readonly string[], b: readonly string[]) => [...new Set(a)].sort().join("\n") === [...new Set(b)].sort().join("\n");
      if (wasNotification !== isNotification || (wasNotification && (!same(existingTypes, params.nextTypes) || !same(existingPlain, params.nextPlainTags)))) {
        throw new BuiltinRecordError(
          wasNotification
            ? "A notification is fixed once made: its types and tags can't change."
            : "A record can't become a notification after it is made; write a new one.",
          { code: "notification_sealed", error_type: "notification_sealed", status: 422, field: "types" },
        );
      }
    }

    if (params.op === "delete") return;

    const finalPath = params.nextPath !== undefined ? params.nextPath : (params.existing?.path ?? null);
    const finalMeta = params.nextMetadata ?? existingMeta;

    // Shape Rule 1 (§6.2): Pinned trust paths (both directions!)
    if (nextBuiltin?.pinned && !pathMatchesPinned(nextBuiltin.pinned, finalPath)) {
      const expected = "exact" in nextBuiltin.pinned ? nextBuiltin.pinned.exact : `${nextBuiltin.pinned.prefix}...`;
      throw new BuiltinRecordError(
        `${nextBuiltin.type} must live at "${expected}" (got "${finalPath ?? ""}").`,
        { error_type: "pinned_path_mismatch", status: 422, field: "path" },
      );
    }
    const pinnedTypeAtPath = pinnedTrustTypeForPath(finalPath);
    if (pinnedTypeAtPath) {
      const isHeldForIt = nextBuiltin?.type === "parachute/held" && typeof finalMeta.was === "string" && renamedBuiltin(finalMeta.was) === pinnedTypeAtPath;
      if (nextBuiltin?.type !== pinnedTypeAtPath && !isHeldForIt) {
        throw new BuiltinRecordError(
          `Path "${finalPath}" is reserved for ${pinnedTypeAtPath} trust records.`,
          { error_type: "pinned_path_mismatch", status: 422, field: "path" },
        );
      }
    }

    // Shape Rule 3 (§6.2): Trust records carry no other type, no tags, and no undeclared fields
    if (nextBuiltin?.cls === "trust") {
      const extraTypes = params.nextTypes.filter((t) => t !== nextBuiltin.type);
      if (extraTypes.length > 0) {
        throw new BuiltinRecordError(
          `Trust record ${nextBuiltin.type} cannot carry other types (${extraTypes.join(", ")}).`,
          { error_type: "trust_record_shape", status: 422, field: "types" },
        );
      }
      if (params.nextPlainTags.length > 0) {
        throw new BuiltinRecordError(
          `Trust record ${nextBuiltin.type} cannot carry tags (${params.nextPlainTags.join(", ")}).`,
          { error_type: "trust_record_shape", status: 422, field: "tags" },
        );
      }
      for (const k of Object.keys(finalMeta)) {
        if (!(k in nextBuiltin.fields)) {
          throw new BuiltinRecordError(
            `Trust record ${nextBuiltin.type} cannot carry undeclared field "${k}".`,
            { error_type: "trust_record_shape", status: 422, field: k },
          );
        }
      }
    }

    // Shape Rule 2 (§6.2): Singletons (`parachute/settings`, `parachute/keys`)
    if (nextBuiltin?.singleton) {
      const conflict = this.db
        .prepare("SELECT note_id FROM record_types WHERE type_name = ? AND note_id != ? LIMIT 1")
        .get(nextBuiltin.type, params.noteId ?? "") as { note_id: string } | null;
      if (conflict) {
        throw new BuiltinRecordError(
          `Only one ${nextBuiltin.type} record may exist in a vault (existing record id: ${conflict.note_id}).`,
          { error_type: "singleton_conflict", status: 409, field: "types" },
        );
      }
    }

    // Shape Rule 2 (§6.2 & §2.5): Unique scalar fields (`slug`, `subject`, or user-declared `unique: true`)
    const uniqueFieldsToCheck: { typeName: string; field: string; across?: Set<string> }[] = [];
    if (nextBuiltin) {
      for (const [fname, fspec] of Object.entries(nextBuiltin.fields)) {
        if (fspec.unique) uniqueFieldsToCheck.push({ typeName: nextBuiltin.type, field: fname });
      }
    }
    const schemaCfg = this.getSchemaConfig();
    // A user type may arrive in `tags` (the note door folds them); only declared types have fields here, so walking
    // both lists checks every type the record will carry, and every type those are subtypes of.
    const carried = new Set([...params.nextTypes, ...params.nextPlainTags]);
    const walked = new Set<string>();
    for (const t of carried) walkAncestors(t, schemaCfg, walked, []);
    for (const t of walked) {
      if (isBuiltinType(t)) continue;
      for (const [fname, fspec] of Object.entries(schemaCfg.tagToFields.get(t) ?? {})) {
        if (!fspec.unique) continue;
        const across = uniqueAcross(schemaCfg, this.getTagHierarchy().childrenOf, t, fname);
        if ([...carried].some((c) => across.has(c))) uniqueFieldsToCheck.push({ typeName: t, field: fname, across });
      }
    }
    for (const { typeName, field, across = new Set([typeName]) } of uniqueFieldsToCheck) {
      const val = finalMeta[field];
      if (val === undefined || val === null || val === "") continue;
      // A record that already held this value under the rule isn't making a duplicate now: one from before the rule
      // reached its type (subtypes once weren't compared) must not lock the record. Records of the very type
      // that declares the rule are always compared, as before.
      const held = existingMeta[field] === val && (params.existing?.tags ?? []).some((t) => across.has(t));
      // Nor does a restore make one with a record nobody changed since the delete: the two shared the value before it.
      // (Versions don't keep a live record's types, so one changed since can't be told from one that took the value.)
      const back = !isBuiltinType(typeName) && params.restoring && params.restoring.fields[field] === val ? params.restoring : null;
      const among = held ? (carried.has(typeName) ? [typeName] : []) : [...across];
      if (among.length === 0) continue;
      const rows = this.db
        .prepare(
          `SELECT n.id, n.path, n.extension, n.metadata FROM notes n
            WHERE n.id IN (SELECT note_id FROM record_types WHERE type_name IN (SELECT value FROM json_each(?))) AND n.id != ?`,
        )
        .all(JSON.stringify(among), params.noteId ?? "") as { id: string; path: string | null; extension: string | null; metadata: string | null }[];
      const finalExt = params.nextExtension !== undefined ? params.nextExtension : (params.existing?.extension ?? "md");
      for (const row of rows) {
        if (typeName === "parachute/applet") {
          // T-476: only an applet that can run holds its slug. A markdown copy an earlier write left never opens and
          // must not block the corrected write; the record at this very path and extension is path_conflict's to refuse.
          if (!["tsx", "jsx", "html"].includes((row.extension ?? "md").toLowerCase())) continue;
          const here = finalPath ? normalizePath(finalPath) : null;
          if (here && row.path === here && (row.extension ?? "md") === (finalExt ?? "md")) continue;
        }
        let m: Record<string, unknown> = {};
        try { m = JSON.parse(row.metadata ?? "{}"); } catch {}
        if (m[field] !== val) continue;
        if (back && this.unchangedSince(row.id, back.deletedAt)) continue;
        if (st?.isVisible) {
          const other = noteOps.getNote(this.db, row.id);
          if (!other || !st.isVisible(other)) continue;
        }
        // An inherited rule's type isn't named: a scoped key may write the subtype and not know its parent.
        throw new BuiltinRecordError(
          `Another ${carried.has(typeName) ? `${typeName} ` : ""}record already uses ${field}="${String(val)}".`,
          { error_type: "unique_conflict", status: 409, field },
        );
      }
    }
  }

  // ---- Notes ----

  /**
   * `deferWikilinkSync`: skip this note's own `[[wikilink]]` resolution. Only
   * for bulk writers that call {@link syncAllWikilinks} once every note exists
   * (the portable-md import): resolving each note as it lands misses on every
   * not-yet-imported target, and each miss scans all content for an H1 title.
   * `syncWikilinks` recomputes a note's wikilink rows, unresolved and ambiguous
   * rows from scratch, so the final pass gives the same result.
   */
  async createNote(content: string, opts: { id?: string; path?: string; tags?: string[]; types?: string[]; newTypes?: readonly string[]; metadata?: Record<string, unknown>; created_at?: string; extension?: string; actor?: string | null; via?: string | null; deferWikilinkSync?: boolean; linkVisible?: (noteId: string) => boolean; linkScope?: string | null; folders?: readonly string[] | null; skillAuthority: SkillAuthority; standing?: BuiltinWriteStanding }): Promise<Note> {
    const allIncomingNames = [...(opts?.types ?? []), ...(opts?.tags ?? [])];
    if (!allowsSkillWrite(opts?.skillAuthority)) {
      refuseSkillWrite({ tags: allIncomingNames }, false, skillTypeNames(this.db));
      this.assertAppletTagTransition({ tags: allIncomingNames }, opts?.skillAuthority, opts?.standing, "write");
    }
    // Determine effective types vs plain tags for built-in store enforcement
    const incomingTypes = [...new Set([
      ...(opts?.types ?? []).map(stripTagHash).filter(Boolean),
      ...(opts?.tags ?? []).map(stripTagHash).filter((t) => t && isBuiltinType(t)),
    ])];
    const incomingPlainTags = (opts?.tags ?? []).map(stripTagHash).filter((t) => t && !incomingTypes.includes(t));
    // T-668: a live write making a notification: the engine writes `for` and places it; the limits run in the
    // transaction below, and the outbox hears of it there. Below the door (imports, seed packs) it lands as written.
    const liveNotification = incomingTypes.includes(NOTIFICATION_TYPE) && opts?.skillAuthority !== "owner-below-door";
    if (liveNotification) {
      const now = new Date();
      const metadata = prepareNotificationCreate(opts, opts.standing, now);
      // One source for the place, the stamp and the limits: the write's via, else the caller's.
      const via = notificationSource(opts.via, opts.standing?.via);
      opts = { ...opts, metadata, via, path: notificationPath(String(metadata.for), via, opts.path, now) };
    }
    // A writer held to folders (folders.ts): checked where every create passes, before the path is looked up.
    if (opts?.folders) {
      assertNewPathInFolders(opts.folders, opts.path);
      if (normalizePath(opts.path) === null) {
        const id = opts.id ?? noteOps.generateId();
        opts = { ...opts, id, path: folderPlace(opts.folders, id) };
      }
    }
    this.assertBuiltinWriteRules({
      op: "create",
      noteId: opts?.id,
      nextTypes: incomingTypes,
      nextPlainTags: incomingPlainTags,
      nextPath: opts?.path ?? null,
      nextExtension: opts?.extension ?? null,
      nextMetadata: opts?.metadata ?? {},
      skillAuthority: opts?.skillAuthority,
      standing: opts?.standing,
    });
    if (opts?.metadata) {
      const normalized = normalizeDateFields(this.getSchemaConfig(), { tags: allIncomingNames, metadata: opts.metadata });
      if (normalized !== opts.metadata) opts = { ...opts, metadata: normalized };
    }

    const evicted: Note[] = [];
    const note = this.transaction(() => {
      if (liveNotification) {
        this.purgeExpiredNotificationRows(new Date(), evicted);
        this.makeRoomForNotification(String(opts.metadata!.for), opts.via ?? null, evicted);
        // Once the limits pass: prune the history of notifications that crossed 30 days since deletion in the last day
        // (bounded reads, so a vault sending notifications keeps up; the upkeep on open takes the rest). Inside the
        // create, so a refused create changes nothing.
        pruneNotificationHistory(this.db, new Date(), 86_400_000);
      }
      const created = noteOps.createNote(this.db, content, opts);
      // Explicit IDs may recreate a deleted note with retained history.
      this.assertRecreateKeepsHistory(created.id, opts);
      refreshCompactState(this.db, created.id);
      if (liveNotification) this.onNotification?.(noticeEvent(created));
      return created;
    });
    for (const gone of evicted) this.afterDelete(gone.id, gone);

    if (content && !opts?.deferWikilinkSync) {
      syncWikilinks(this.db, note.id, content, opts?.linkVisible, opts?.linkScope);
    }

    if (note.path) {
      resolveUnresolvedWikilinks(this.db, note.path, note.id);
      // vault#581 — this note becoming a NEW candidate can only make an
      // existing ambiguity wider, but the recorded `candidate_count` has to
      // stay honest. Bounded to rows whose target could name this note.
      refreshAmbiguousLinks(this.db, noteResolutionKeys(note));
    }

    // Reference-field auto-link (vault#typed-reference-field) — no prior
    // metadata on a fresh create. Cheap no-op when nothing on the note's
    // effective schema declares `type: "reference"`.
    this.syncReferenceFieldLinks(note, undefined, { visible: opts?.linkVisible, scope: opts?.linkScope ?? null });

    this.invalidateConfigCachesForPath(note.path);
    // Inside a batch (transactionAsync) the note exists only once the batch commits: no hook may hear of it before,
    // and none if it rolls back (T-421). Outside a transaction afterCommit runs at once, as before.
    afterCommit(this.db, () => this.hooks.dispatch("created", note, this));

    return note;
  }

  async getNote(id: string): Promise<Note | null> {
    return noteOps.getNote(this.db, id);
  }

  async getNoteByPath(path: string, extension?: string): Promise<Note | null> {
    return noteOps.getNoteByPath(this.db, path, extension);
  }

  async getNotes(ids: string[]): Promise<Note[]> {
    return noteOps.getNotes(this.db, ids);
  }

  /** Notes whose `updated` event waits (R3-P1-01/02): id → how many holds are open on it. */
  private readonly updatedHolds = new Map<string, number>();
  /** Held notes that were updated meanwhile: each gets one event when its last hold ends. */
  private readonly updatedPending = new Set<string>();
  /** Released notes whose event waits for another request's transaction to end; a dispatch meanwhile announces them. */
  private readonly updatedWaiting = new Set<string>();

  /** Fire `updated` for a note, read as committed now; or note it for later while a hold is open on it. */
  private dispatchUpdated(id: string, fallback: Note): void {
    if (this.updatedHolds.has(id)) {
      this.updatedPending.add(id);
      return;
    }
    this.hooks.dispatch("updated", noteOps.getNote(this.db, id) ?? fallback, this);
    // After: if that read or dispatch throws, the waiting release still fires. dispatch can't re-arm it meanwhile: it
    // runs only the synchronous `when` checks (handlers are queued), and a release only comes after an await.
    this.updatedWaiting.delete(id);
  }

  /**
   * Run `fn` (several writes to these notes: an update, then tag/type add and remove, links) with their `updated`
   * events held, then fire one per note that changed, with the note as it then stands (R3-P1-01/02). No transaction is
   * held, so nothing another request writes meanwhile is tied to this one; only these notes' events wait. If `fn`
   * fails part-way, what it committed is still announced. Call it outside any transaction (REST and MCP do).
   */
  async holdUpdated<T>(ids: Iterable<string>, fn: () => Promise<T>): Promise<T> {
    const held = [...new Set(ids)];
    for (const id of held) this.updatedHolds.set(id, (this.updatedHolds.get(id) ?? 0) + 1);
    try {
      return await fn();
    } finally {
      const release: string[] = [];
      for (const id of held) {
        const n = (this.updatedHolds.get(id) ?? 1) - 1;
        if (n > 0) {
          this.updatedHolds.set(id, n);
        } else {
          this.updatedHolds.delete(id);
          if (this.updatedPending.delete(id)) release.push(id);
        }
      }
      // Once no transaction is open on the connection: one open now is another request's, so reading inside it could
      // announce its uncommitted writes, and afterCommit would lose the event with its rollback. A note is only pending
      // once its own write committed.
      for (const id of release) {
        this.updatedWaiting.add(id);
        afterTxnEnd(this.db, () => {
          if (!this.updatedWaiting.delete(id)) return; // that transaction's commit announced it already
          if (this.updatedHolds.has(id)) {
            this.updatedPending.add(id); // a new hold opened meanwhile: its release announces it
            return;
          }
          try {
            const fresh = noteOps.getNote(this.db, id);
            if (fresh) this.hooks.dispatch("updated", fresh, this);
          } catch (err) {
            console.error("[store] updated event after a hold failed:", err);
          }
        });
      }
    }
  }

  async updateNote(
    id: string,
    updates: {
      content?: string;
      append?: string;
      prepend?: string;
      path?: string;
      extension?: string;
      metadata?: Record<string, unknown>;
      created_at?: string;
      skipUpdatedAt?: boolean;
      /**
       * State-transition compare-and-set (vault#299 Part B). DECLARED here as
       * of vault#524 — it always arrived at runtime (src/routes.ts:3214 sets
       * it on a `const updates: any = {}` at :3167 and passes it at :3257, and
       * noteOps.updateNote has read it at notes.ts:708 since #299) but it was
       * never on the declared type, so an object LITERAL carrying it did not
       * compile. Declaring it is what lets a core test construct the shape
       * directly (P1, P11b) instead of laundering it through `any`.
       */
      state_transition?: { field: string; from: unknown; to: unknown };
      /**
       * INTERNAL — the `op` stamped on the version row this write captures
       * (vault#524). Set ONLY by Store.restoreNoteVersion, to "restore".
       * noteOps.updateNote ignores it (it reads named fields, never
       * Object.keys), so it never reaches SQL. Do NOT accept it from REST or
       * MCP: src/routes.ts's PATCH handler builds `updates` field by field and
       * must not copy it out of the request body, and core/src/mcp.ts's
       * update-note executor must not either. §10.24 pins that.
       */
      historyOp?: HistoryOp;

      // Write-attribution (vault#298) — principal + interface of this edit.
      actor?: string | null;
      via?: string | null;
      if_updated_at?: string;
      if_body_rev?: string;
      /**
       * `date`-field normalization override (vault#date-field-type review
       * round 2). By default, `normalizeDateFields` below resolves the note's
       * effective schema against its CURRENT tags in the DB — correct when
       * this call doesn't also change tags. A caller that adds a tag IN THIS
       * SAME logical update (via a separate `store.tagNote` issued right
       * after this call — see mcp.ts's `update-note` handler and the batch
       * upsert "update"/"replace" branch) must pass the PROJECTED final tag
       * set here instead, or a newly-added tag's `type: "date"` field never
       * gets seen (the schema resolution would still be looking at the
       * pre-write tag set) and its offset-bearing value would persist
       * verbatim. Ignored when `updates.metadata` is undefined.
       */
      tagsForSchemaResolution?: string[];
      /** T-641 K0: required caller standing for skill writes (no default). Also governs rename cascades into skills. */
      skillAuthority: SkillAuthority;
      /** T-643 §6.2: caller standing for store-level built-in write-class enforcement. */
      standing?: BuiltinWriteStanding;
      /**
       * Scope gap 1: which notes a tag-scoped writer may see. A `[[wikilink]]`
       * or reference-field value naming a note outside that set resolves as
       * one that matched nothing (queued, no link). Never reaches SQL.
       */
      linkVisible?: (noteId: string) => boolean;
      /** The narrow writer's key (its `via`), kept on the link rows its write introduces (D1). */
      linkScope?: string | null;
      /** The folders the writer is held to (folders.ts): a path outside them is refused. Never reaches SQL. */
      folders?: readonly string[] | null;
    },
  ): Promise<Note> {
    if (updates.path !== undefined) assertMoveInFolders(updates.folders, updates.path);
    if (updates.folders !== undefined) {
      const { folders: _folders, ...rest } = updates;
      updates = rest;
    }
    const maySkills = allowsSkillWrite(updates?.skillAuthority);
    if (!maySkills) {
      this.assertSkillAuthorityForNote(id, updates?.skillAuthority, "change a skill");
      this.assertAppletAuthorityForNote(id, updates?.skillAuthority, "change an applet", updates?.standing);
    }
    const existingForGuard = noteOps.getNote(this.db, id);
    if (existingForGuard) {
      const projNames = updates.tagsForSchemaResolution ?? existingForGuard.tags ?? [];
      const projTypes = projNames.filter((n) => isBuiltinType(n) || (existingForGuard.types ?? []).includes(n));
      const projPlain = projNames.filter((n) => !projTypes.includes(n));
      this.assertBuiltinWriteRules({
        op: "update",
        noteId: id,
        existing: existingForGuard,
        nextTypes: projTypes,
        nextPlainTags: projPlain,
        nextPath: updates.path !== undefined ? updates.path : existingForGuard.path,
        nextExtension: updates.extension !== undefined ? updates.extension : existingForGuard.extension,
        nextMetadata: updates.metadata ?? existingForGuard.metadata ?? {},
        skillAuthority: updates.skillAuthority,
        standing: updates.standing,
      });
    }
    // T-668: after create a notification changes only by being marked read, by the person it is for.
    let markedRead = false;
    if (existingForGuard?.types?.includes(NOTIFICATION_TYPE) && updates.skillAuthority !== "owner-below-door") {
      markedRead = checkNotificationUpdate(existingForGuard, updates, updates.standing).readAt !== null && updates.historyOp !== "restore";
    }
    const linkVisible = updates.linkVisible;
    const linkScope = updates.linkScope ?? null;
    if (linkVisible || "linkScope" in updates) {
      const { linkVisible: _drop, linkScope: _dropScope, ...rest } = updates;
      updates = rest;
    }
    let oldPath: string | undefined;
    // Reference-field auto-link sync (vault#typed-reference-field) needs the
    // PRE-write metadata to detect which reference fields actually changed —
    // read it now, before `noteOps.updateNote` overwrites the row. Only
    // needed when this call touches `metadata` at all (a content/tags/path-
    // only update can't have changed a reference field's value, so this read
    // is skipped on the common non-metadata-touching path).
    let priorMetadataForRefs: Record<string, unknown> | undefined;
    if (updates.path !== undefined || updates.metadata !== undefined) {
      const existing = noteOps.getNote(this.db, id);
      if (updates.path !== undefined) oldPath = existing?.path;
      if (updates.metadata !== undefined) {
        priorMetadataForRefs = existing?.metadata;
        // Normalize `date`-typed field values to canonical UTC ISO form
        // BEFORE the write (vault#date-field-type — mixed-offset TEXT-
        // compare corruption). COPY-ON-WRITE (round 2) — reassign the local
        // `updates` binding from the returned value rather than mutating the
        // caller's object; see `normalizeDateFields`'s doc comment.
        // `tagsForSchemaResolution` (when the caller is ALSO adding a tag in
        // this same logical update) wins over the note's current DB tags.
        const tagsForResolution = updates.tagsForSchemaResolution ?? existing?.tags;
        const normalized = normalizeDateFields(this.getSchemaConfig(), { tags: tagsForResolution, metadata: updates.metadata });
        if (normalized !== updates.metadata) updates = { ...updates, metadata: normalized };
      }
    }

    // vault#708 — the rename cascade has to know which brackets resolved to
    // THIS note, and resolution is only observable BEFORE the path moves.
    // So the plan (source note -> the exact bracket texts that pointed here)
    // is computed against the pre-write index; `cascadeRename` applies it
    // after, when the new path is known.
    const cascadePlan = oldPath && updates.path !== undefined && oldPath !== updates.path
      ? this.planCascadeRename(id, oldPath)
      : undefined;

    // Keep the note-row write and every derived index/cascade write in one
    // atomic unit. Any later failure must leave the note and its indexes at
    // the pre-update state rather than committing only the first SQL write.
    // Other notes the rename rewrites (cascade content, reference metadata):
    // they get their own post-commit `updated` dispatch below.
    const rewritten = new Set<string>();
    const note = this.transaction(() => {
      if (!maySkills) {
        this.assertSkillAuthorityForNote(id, updates?.skillAuthority, "change a skill");
        this.assertAppletAuthorityForNote(id, updates?.skillAuthority, "change an applet", updates?.standing);
      }
      let before: string | undefined;
      if (willWriteNoteRow(updates)) {
        const prior = readPriorNoteRow(this.db, id);
        before = prior?.content ?? undefined;
        if (prior) captureVersion(this.db, prior, { actor: updates.actor ?? null, via: updates.via ?? null, op: historyOpFor(updates), policy: this.historyPolicyFor(id), next: { path: updates.path, extension: updates.extension } });
      }
      const note = noteOps.updateNote(this.db, id, updates);
      if (markedRead && typeof note.metadata?.read_at === "string") this.onNotification?.(readEvent(note, note.metadata.read_at));

      // Wikilink sync runs against the *resulting* content. For append/prepend
      // we don't have the new value pre-write — read it back off the returned
      // note so a `[[Foo]]` introduced via append still creates the link.
      if (updates.content !== undefined || updates.append !== undefined || updates.prepend !== undefined) {
        syncWikilinks(this.db, id, note.content, linkVisible, linkScope, before);
      }

      if (updates.path !== undefined && note.path) {
        if (cascadePlan && oldPath && oldPath !== note.path) {
          this.cascadeRename(cascadePlan, note, oldPath, { actor: updates.actor ?? null, via: updates.via ?? null }, rewritten, maySkills, { visible: linkVisible, scope: linkScope });
        }
        if (oldPath && oldPath !== note.path) {
          this.repairReferenceFieldPaths(note, oldPath, { actor: updates.actor ?? null, via: updates.via ?? null }, rewritten, maySkills, { visible: linkVisible, scope: linkScope });
        }
        resolveUnresolvedWikilinks(this.db, note.path, id);
        // vault#581 — a rename is one of the two ways an ambiguity stops being
        // ambiguous (the other is a delete). Sweep the OLD path's keys as well
        // as the new ones: it's the target the collision was recorded under.
        refreshAmbiguousLinks(this.db, [
          ...pathResolutionKeys(oldPath, note.extension),
          ...noteResolutionKeys(note),
        ]);
      }

      // Reference-field auto-link sync (vault#typed-reference-field). Only
      // when this call actually touched `metadata` — see the read above for
      // why a content/tags/path-only update is skipped.
      if (updates.metadata !== undefined) {
        this.syncReferenceFieldLinks(note, priorMetadataForRefs, { visible: linkVisible, scope: linkScope });
      }

      refreshCompactState(this.db, id);
      return note;
    });

    // Dispatch and invalidate only once the whole surrounding transaction
    // stack commits. In a multi-item transactionAsync batch the inner Store
    // transaction is a SAVEPOINT, so "after the inner closure" is not yet
    // post-commit; afterCommit carries these through to the outer boundary.
    afterCommit(this.db, () => {
      this.invalidateConfigCachesForPath(note.path, oldPath);
      // Read after commit (R3-P1-01/02): a REST PATCH or MCP update-note runs this update, then its tag/type
      // add/remove, inside one transaction; the event must carry the note as it stands once all of them landed,
      // never the half-applied row this update returned.
      this.dispatchUpdated(id, note);
      for (const otherId of rewritten) {
        if (otherId === id) continue;
        // Read after commit: a note both cascades touched dispatches once, final state.
        const other = noteOps.getNote(this.db, otherId);
        if (other) this.dispatchUpdated(otherId, other);
      }
    });

    return note;
  }

  /**
   * Plan the rename cascade (vault#708) — for a note about to move off
   * `oldPath`, the exact `[[bracket]]` texts in each source note that
   * RESOLVED TO THIS NOTE, keyed by source id.
   *
   * MUST run before the path write: resolution is a property of the index,
   * and once the row moves, `[[Rename]]` no longer means what it meant.
   *
   * The source set comes from the `links` rows pointing at this note
   * (`relationship = 'wikilink'`) — an index-driven prefilter that already
   * excludes the two classes the old basename-matching cascade corrupted:
   *   - AMBIGUOUS brackets (`[[Rename]]` with `keep/Rename` AND `move/Rename`
   *     present) never get a bound `links` row — their row is
   *     `ambiguous` (vault#581/#707) and are healed by
   *     `refreshAmbiguousLinks` after the rename, not by a text rewrite.
   *   - brackets that resolved to a DIFFERENT same-basename note, whose
   *     `links` row points elsewhere.
   * The note itself is added to the set because a self-referencing bracket
   * is deliberately never given a `links` row (`syncWikilinks` skips
   * self-links) yet the old cascade rewrote it — parity.
   *
   * `links` rows only say "this note links here", not WHICH bracket did it
   * (`syncWikilinks` dedupes by resolved target id and stores no bracket
   * text), so every candidate source is re-parsed and each bracket
   * re-resolved. That is also what keeps a source's OTHER same-named
   * brackets untouched.
   */
  private planCascadeRename(id: string, oldPath: string): Map<string, string[]> {
    const rows = this.db.prepare(
      "SELECT source_id FROM links WHERE target_id = ? AND relationship = 'wikilink'",
    ).all(id) as { source_id: string }[];
    const sourceIds = new Set<string>(rows.map((r) => r.source_id));
    sourceIds.add(id);

    const plan = new Map<string, string[]>();
    for (const sourceId of sourceIds) {
      const row = this.db.prepare("SELECT content FROM notes WHERE id = ?")
        .get(sourceId) as { content: string } | null;
      if (!row?.content) continue;
      const targets: string[] = [];
      const seen = new Set<string>();
      for (const wl of parseWikilinks(row.content)) {
        const key = wl.target.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        // Only path-derived forms of the old path can be invalidated by a
        // repath; an H1-title-fallback bracket keeps resolving and must not
        // be touched.
        if (!wikilinkPathForm(wl.target, oldPath)) continue;
        const detail = resolveWikilinkDetailed(this.db, wl.target);
        if (detail.resolved && detail.note_id === id) targets.push(wl.target);
      }
      if (targets.length > 0) plan.set(sourceId, targets);
    }
    return plan;
  }

  /**
   * Apply a {@link planCascadeRename} plan after the path write: rewrite only
   * the brackets that resolved to the renamed note, preserving each one's
   * shape (basename stays a basename, full path stays a full path, an
   * explicit `.ext` keeps its `.ext`). A basename widens to the full path
   * only when the NEW basename would no longer resolve back to this note —
   * i.e. the move created a fresh collision.
   *
   * Each rewritten source's `links` rows move to the new words, keeping the
   * scope of the key that wrote them, then follow the new text
   * (`resyncRewrittenBody`).
   */
  private cascadeRename(plan: Map<string, string[]>, note: Note, oldPath: string, attr: { actor: string | null; via: string | null }, rewritten?: Set<string>, maySkills = false, writer?: LinkWriter): void {
    if (plan.size === 0 || !note.path) return;
    const newPath = note.path;

    // One resolution per distinct bracket text, shared across sources.
    const replacement = new Map<string, string>();
    let skillTypes: Set<string> | undefined;

    for (const [sourceId, targets] of plan) {
      // T-476 / T-685: the new path is the renamer's text; written into a skill's body or an applet's code it would
      // mutate admin-only content without admin. Without that, the skill/applet keeps its link text as it was.
      const sourceTags = noteOps.getNoteTags(this.db, sourceId);
      if (!maySkills && (isSkillTags(sourceTags, (skillTypes ??= skillTypeNames(this.db))) || hasAppletType(sourceTags))) continue;
      const row = this.db.prepare("SELECT content FROM notes WHERE id = ?")
        .get(sourceId) as { content: string } | null;
      if (!row?.content) continue;

      const mapping = new Map<string, string>();
      for (const target of targets) {
        const key = target.toLowerCase();
        let next = replacement.get(key);
        if (next === undefined) {
          const form = wikilinkPathForm(target, oldPath);
          if (!form) continue;
          const candidates = wikilinkRenameCandidates(form, newPath, note.extension);
          // First candidate that actually resolves back to this note wins;
          // if none does (e.g. every shape is now ambiguous), keep the
          // preferred shape rather than inventing a third one.
          next = candidates.find((c) => {
            const detail = resolveWikilinkDetailed(this.db, c);
            return detail.resolved && detail.note_id === note.id;
          }) ?? candidates[0]!;
          replacement.set(key, next);
        }
        if (next !== target) mapping.set(key, next);
      }
      if (mapping.size === 0) continue;

      const updated = rewriteWikilinkTargets(
        row.content,
        (target) => mapping.get(target.toLowerCase()) ?? null,
      );
      if (updated !== row.content) {
        const prior = readPriorNoteRow(this.db, sourceId);
        if (prior) captureVersion(this.db, prior, { ...attr, op: "cascade-rename", policy: this.historyPolicyFor(sourceId) });
        noteOps.updateNote(this.db, sourceId, { content: updated });
        resyncRewrittenBody(this.db, sourceId, row.content, updated, (w) => mapping.get(w.toLowerCase()) ?? w, { id: note.id, writer });
        refreshCompactState(this.db, sourceId);
        rewritten?.add(sourceId);
      }
    }
  }

  /**
   * Rename repair for `type: "reference"` metadata values. The reference
   * field's graph edge survives a repath (it targets the note id), but the
   * metadata STRING that names the note by path would go stale and miss
   * `metadata: {field: {in: [...paths]}}` queries. For every non-wikilink
   * edge targeting the renamed note whose relationship is a field declared
   * `type: "reference"` on a tag the source carries, rewrite scalar / array
   * elements equal to the old path (normalised, case-insensitive) to the new
   * path. Ids and titles are left alone. Same policy as `cascadeRename`: a
   * store-level index repair with no tag-scope filtering, version-captured
   * (`cascade-rename`), attributed, and bumping `updated_at`. Runs in the
   * caller's transaction; the indexed generated columns recompute from the
   * metadata JSON on write. The value's link row moves with it, so it keeps
   * the scope of the key that wrote it.
   */
  private repairReferenceFieldPaths(note: Note, oldPath: string, attr: { actor: string | null; via: string | null }, rewritten?: Set<string>, maySkills = false, writer?: LinkWriter): void {
    if (!note.path) return;
    const oldKey = normalizePath(oldPath)?.toLowerCase();
    if (!oldKey) return;
    const rows = this.db.prepare(
      "SELECT DISTINCT source_id, relationship FROM links WHERE target_id = ? AND relationship != 'wikilink' AND source_id != ?",
    ).all(note.id, note.id) as { source_id: string; relationship: string }[];
    if (rows.length === 0) return;

    let skillTypes: Set<string> | undefined;
    const fieldsBySource = new Map<string, Set<string>>();
    for (const r of rows) {
      let set = fieldsBySource.get(r.source_id);
      if (!set) fieldsBySource.set(r.source_id, (set = new Set()));
      set.add(r.relationship);
    }

    const matches = (v: unknown): boolean =>
      typeof v === "string" && normalizePath(v)?.toLowerCase() === oldKey;

    for (const [sourceId, relationships] of fieldsBySource) {
      const source = noteOps.getNote(this.db, sourceId);
      if (!source?.metadata) continue;
      if (!maySkills && (isSkillTags(source.tags, (skillTypes ??= skillTypeNames(this.db))) || hasAppletType(source.tags))) continue; // T-476 / T-685: as cascadeRename above

      const resolution = resolveNoteSchemas(this.getSchemaConfig(), { tags: source.tags ?? [] });
      if (resolution.mergedFields.size === 0) continue;
      // Skip sources whose tags declare no reference fields at all.
      if (![...relationships].some((f) => resolution.mergedFields.get(f)?.spec.type === "reference")) continue;

      let next: Record<string, unknown> | undefined;
      for (const field of relationships) {
        if (resolution.mergedFields.get(field)?.spec.type !== "reference") continue;
        const value = source.metadata[field];
        let repaired: unknown = value;
        if (Array.isArray(value)) {
          if (!value.some(matches)) continue;
          repaired = value.map((v) => (matches(v) ? note.path : v));
        } else if (matches(value)) {
          repaired = note.path;
        } else {
          continue;
        }
        next ??= { ...source.metadata };
        next[field] = repaired;
        const old = (Array.isArray(value) ? value : [value]).filter(matches) as string[];
        moveLinkRows(this.db, sourceId, "field", field, old.map((v) => [v, note.path!] as const), [], { id: note.id, writer });
      }
      if (!next) continue;

      const prior = readPriorNoteRow(this.db, sourceId);
      if (prior) captureVersion(this.db, prior, { ...attr, op: "cascade-rename", policy: this.historyPolicyFor(sourceId) });
      noteOps.updateNote(this.db, sourceId, { metadata: next, actor: attr.actor, via: attr.via });
      refreshCompactState(this.db, sourceId);
      rewritten?.add(sourceId);
    }
  }

  async listNoteVersions(id: string, opts?: { limit?: number; offset?: number }) { return listVersions(this.db, id, opts); }
  async getNoteVersion(id: string, versionIx: number) { return getVersion(this.db, id, versionIx); }
  async eraseNoteHistory(id: string, opts: { skillAuthority: SkillAuthority; standing?: BuiltinWriteStanding }) {
    this.assertSkillAuthorityForNote(id, opts?.skillAuthority, "erase a skill's history", { failClosedIfHistoryWithoutLiveNote: true });
    this.assertAppletAuthorityForNote(id, opts?.skillAuthority, "erase an applet's history", opts?.standing, "remove");
    return eraseHistory(this.db, id);
  }
  /** The history policy one record follows: the vault's, lowered by its types' cap (history.ts). */
  private historyPolicyFor(id: string): HistoryPolicy { return historyPolicyFor(this.db, id, this.historyPolicy, this.getSchemaConfig().historyCaps); }
  sweepDeletedHistory() { return sweepDeletedHistory(this.db, this.historyPolicy); }
  async countNoteVersions(id: string) { return countNoteVersions(this.db, id); }
  compactNote(id: string) { return compactNote(this.db, id, this.historyPolicyFor(id)); }
  compactHistory(opts?: { noteId?: string; budgetMs?: number | null; maxNotes?: number | null }) { return compactVault(this.db, this.historyPolicy, opts, () => this.getSchemaConfig().historyCaps); }
  async deletedHistoryStats() { return deletedHistoryStats(this.db); }
  async restoreNoteVersion(id: string, versionIx: number, opts: { actor?: string | null; via?: string | null; if_updated_at?: string; skillAuthority: SkillAuthority; standing?: BuiltinWriteStanding; linkVisible?: (noteId: string) => boolean; linkScope?: string | null; membership?: { types: string[]; tags: string[] } }): Promise<Note> {
    const liveNote = noteOps.getNote(this.db, id);
    if (liveNote) {
      this.assertSkillAuthorityForNote(id, opts?.skillAuthority, "restore a version of a skill");
      this.assertAppletAuthorityForNote(id, opts?.skillAuthority, "restore a version of an applet", opts?.standing);
      const v = getVersion(this.db, id, versionIx);
      if (!v) throw new HistoryNotFoundError(id, versionIx);
      if (v.encoding === "overflow") throw new HistoryUnrecoverableError(id, versionIx);
      if (opts.if_updated_at === undefined) throw new HistoryPreconditionRequiredError(id);
      // §8.2: restoring a pre-v34 version reshapes it through `reshape(record)` first!
      const reshaped = reshape({
        types: liveNote.types ?? [],
        tags: noteOps.getNotePlainTags(this.db, id),
        fields: v.metadata ?? {},
        path: v.path ?? liveNote.path ?? null,
        extension: v.extension ?? liveNote.extension ?? null,
      });
      return await this.updateNote(id, {
        content: v.content!, metadata: reshaped.fields, extension: v.extension ?? undefined,
        actor: opts.actor ?? null, via: opts.via ?? null,
        ...(opts.if_updated_at !== undefined ? { if_updated_at: opts.if_updated_at } : {}),
        historyOp: "restore",
        skillAuthority: opts?.skillAuthority,
        standing: opts?.standing,
        // A restore resolves links with the restoring key's scope, as any write does (T-655 Phase 0 follow-up).
        ...(opts.linkVisible ? { linkVisible: opts.linkVisible, linkScope: opts.linkScope ?? null } : {}),
      });
    }
    const tomb = latestTombstone(this.db, id);
    if (!tomb) throw new HistoryNotFoundError(id, null);
    const v = getVersion(this.db, id, versionIx);
    if (!v) throw new HistoryNotFoundError(id, versionIx);
    if (v.encoding === "overflow") throw new HistoryUnrecoverableError(id, versionIx);
    if (opts.if_updated_at !== undefined) throw new noteOps.ConflictError(id, tomb.path, null, opts.if_updated_at);
    // T-797 M3: the types and plain tags its delete kept come back with it (a record deleted before they were kept has
    // none to give). A name that is no longer a type stays off: restoring must not make a type someone deleted.
    // The door may have chosen less (opts.membership: types whose rules the old fields break, left off).
    const kept = opts.membership ?? restorableMembership(this.db, deletedMembership(this.db, id, tomb.version_ix));
    // A skill or applet type the caller may not write stays off: the record returns plain, as it did before types were kept.
    const skillTypes = skillTypeNames(this.db);
    const keptTypes = allowsSkillWrite(opts?.skillAuthority)
      ? kept.types
      : kept.types.filter((t) => !isSkillTags([t], skillTypes) && !hasAppletType([t]));
    const shape = (types: string[]) => reshape({
      types,
      tags: kept.tags,
      fields: v.metadata ?? {},
      path: tomb.path ?? null,
      extension: v.extension ?? null,
    });
    const rules = (r: ReturnType<typeof shape>) => this.assertBuiltinWriteRules({
      op: "create",
      noteId: id,
      nextTypes: r.types,
      nextPlainTags: r.tags,
      nextPath: tomb.path ?? null,
      nextMetadata: r.fields,
      skillAuthority: opts?.skillAuthority,
      standing: opts?.standing,
      restoring: { deletedAt: tomb.superseded_at, fields: getVersion(this.db, id, tomb.version_ix)?.metadata ?? {} },
    });
    // Reshape pre-v34 deleted version if its path or metadata carries a legacy platform shape
    const passes = (types: string[]) => {
      try {
        rules(shape(types));
        return true;
      } catch {
        return false;
      }
    };
    let restoreTypes = keptTypes;
    if (keptTypes.length > 0 && !passes(keptTypes)) {
      // A built-in type's rules today that the old record breaks: that type stays off (the others come back); if
      // the ones that pass alone still fail together, it returns without types, as before T-797.
      restoreTypes = keptTypes.filter((t) => passes([t]));
      if (restoreTypes.length === keptTypes.length || !passes(restoreTypes)) restoreTypes = [];
    }
    const reshapedDeleted = shape(restoreTypes);
    rules(reshapedDeleted);
    return this.transaction(() => {
      const note = noteOps.createNote(this.db, v.content!, {
        id, path: tomb.path ?? undefined, metadata: reshapedDeleted.fields,
        types: reshapedDeleted.types, tags: reshapedDeleted.tags,
        extension: v.extension ?? undefined, created_at: v.created_at ?? tomb.superseded_at,
        actor: opts.actor ?? null, via: opts.via ?? null,
      });
      this.assertRecreateKeepsHistory(id, opts);
      appendRestoreMarker(this.db, id, tomb, { actor: opts.actor ?? null, via: opts.via ?? null }, this.historyPolicyFor(id));
      const now = new Date().toISOString();
      this.db.prepare("UPDATE notes SET updated_at = ?, updated_at_ms = ? WHERE id = ?").run(now, timestampToMs(now) ?? Date.now(), id);
      const writer: LinkWriter = { visible: opts.linkVisible, scope: opts.linkVisible ? opts.linkScope ?? null : null };
      if (note.content) syncWikilinks(this.db, id, note.content, writer.visible, writer.scope);
      // A deleted record's links went with it; its body and reference fields bring theirs back, as a create does, and
      // its delete version gives back the rest (D7): direct links, each row's metadata and saved scope.
      this.syncReferenceFieldLinks(note, undefined, writer);
      this.replayDeletedLinks(id, tomb.version_ix, writer);
      // Links elsewhere that pointed at it (orphaned by its delete) bind again; words waiting for its name too.
      if (note.path) resolveUnresolvedWikilinks(this.db, note.path, id);
      else healOrphansOf(this.db, id);
      refreshCompactState(this.db, id);
      return { ...note, updatedAt: now };
    });
  }

  async restoreNoteTimestamps(id: string, createdAt: string, updatedAt: string, opts: { skillAuthority: SkillAuthority }): Promise<void> {
    this.assertSkillAuthorityForNote(id, opts?.skillAuthority, "change a skill");
    this.assertAppletAuthorityForNote(id, opts?.skillAuthority, "change an applet");
    // Import-only: direct UPDATE so the importer can restore a note's
    // historical `created_at`/`updated_at` from the portable-md export
    // bytes. `updateNote` either bumps `updated_at` to wall-clock-now or
    // (with `skipUpdatedAt: true`) leaves it untouched — neither lets
    // the importer write a specific historical timestamp. Skips hooks
    // by design: this isn't a user-edit, it's a state restoration.
    // See vault#308 PR 2.
    //
    // This is THE path by which non-canonical timestamps (space-form,
    // `+02:00` offset, no-`Z`) land in a vault — frontmatter is preserved
    // VERBATIM (byte-identical re-export round-trip), so `updated_at` is NOT
    // canonicalized here. The keyset ordering key `updated_at_ms` (vault#586)
    // is derived UTC-correctly from that verbatim value: `timestampToMs` does
    // NOT read space-form as local time. A genuinely unparseable `updated_at`
    // falls back to `created_at`'s ms, then to 0 — never NULL, never a throw.
    const updatedAtMs = timestampToMs(updatedAt) ?? timestampToMs(createdAt) ?? 0;
    this.db
      .prepare("UPDATE notes SET created_at = ?, updated_at = ?, updated_at_ms = ? WHERE id = ?")
      .run(createdAt, updatedAt, updatedAtMs, id);
  }

  async listDeletedNotes(opts?: { limit?: number; offset?: number }) { return listDeletedNotes(this.db, opts); }
  async listKeyNames() { return listKeyNames(this.db); }
  rememberWriter(key: StampKey, label: string | null) { rememberWriter(this.db, key, label); }

  async forgetNote(id: string, opts: { actor?: string | null; via?: string | null; skillAuthority: SkillAuthority; standing?: BuiltinWriteStanding }): Promise<{ deleted: boolean; versionsDeleted: number; blobsDeleted: number }> {
    const existing = noteOps.getNote(this.db, id);
    const erased = this.transaction(() => {
      this.assertSkillAuthorityForNote(id, opts?.skillAuthority, "remove a skill", { failClosedIfHistoryWithoutLiveNote: true });
      this.assertAppletAuthorityForNote(id, opts?.skillAuthority, "remove an applet", opts?.standing, "remove");
      if (existing) {
        this.assertBuiltinWriteRules({
          op: "delete",
          noteId: id,
          existing,
          nextTypes: [],
          nextPlainTags: [],
          skillAuthority: opts?.skillAuthority,
          standing: opts?.standing,
        });
        this.deleteNoteRows(id, existing, { ...opts, captureHistory: false });
      }
      return eraseNoteVersions(this.db, id);
    });
    if (existing) this.afterDelete(id, existing);
    return { deleted: existing !== null, ...erased };
  }

  async deleteNote(id: string, opts: { actor?: string | null; via?: string | null; captureHistory?: boolean; keepAttachmentFiles?: boolean; skillAuthority: SkillAuthority; standing?: BuiltinWriteStanding }): Promise<void> {
    const existing = noteOps.getNote(this.db, id);
    this.transaction(() => {
      this.assertSkillAuthorityForNote(id, opts?.skillAuthority, "remove a skill");
      this.assertAppletAuthorityForNote(id, opts?.skillAuthority, "remove an applet", opts?.standing, "remove");
      if (existing) {
        this.assertBuiltinWriteRules({
          op: "delete",
          noteId: id,
          existing,
          nextTypes: [],
          nextPlainTags: [],
          skillAuthority: opts?.skillAuthority,
          standing: opts?.standing,
        });
      }
      this.deleteNoteRows(id, existing, opts);
    });
    this.afterDelete(id, existing);
  }

  /**
   * T-668 upkeep: delete every `parachute/notification` whose `expires_at` has passed (with a history tombstone,
   * which `sweepDeletedHistory` prunes 30 days on). Runs when a vault opens and before each new notification; a door
   * with its own clock (cloud's alarm) may call it too. Returns how many went.
   */
  purgeExpiredNotifications(now = new Date()): number {
    const gone: Note[] = [];
    this.transaction(() => this.purgeExpiredNotificationRows(now, gone));
    for (const n of gone) this.afterDelete(n.id, n);
    // The history of a deleted notification goes 30 days on: here, every version past that line is read.
    pruneNotificationHistory(this.db, now);
    return gone.length;
  }

  private purgeExpiredNotificationRows(now: Date, out: Note[]): void {
    const rows = this.db
      .prepare(
        `SELECT n.id, json_extract(n.metadata, '$.expires_at') AS expires_at FROM notes n
           JOIN record_types rt ON rt.note_id = n.id AND rt.type_name = ?
          WHERE json_extract(n.metadata, '$.expires_at') IS NOT NULL`,
      )
      .all(NOTIFICATION_TYPE) as { id: string; expires_at: unknown }[];
    for (const r of rows) {
      const at = typeof r.expires_at === "string" ? Date.parse(r.expires_at) : NaN;
      if (Number.isNaN(at) || at > now.getTime()) continue;
      const existing = noteOps.getNote(this.db, r.id);
      this.deleteNoteRows(r.id, existing, { actor: null, via: null });
      if (existing) out.push(existing);
    }
  }

  /**
   * T-668 limits, inside the create's transaction: 200 a day per (person, source) and 400 a day per person (deleted
   * ones count: a key can't refill its budget by deleting), 200 unread per (person, source), and 500 live per person,
   * where the oldest read notification makes room and an unread one never does.
   */
  private makeRoomForNotification(person: string, source: string | null, out: Note[]): void {
    const L = NOTIFICATION_LIMITS;
    const since = new Date(Date.now() - 86_400_000).toISOString();
    const live = (extra: string, ...args: (string | null)[]) =>
      (this.db
        .prepare(
          `SELECT COUNT(*) AS n FROM notes n JOIN record_types rt ON rt.note_id = n.id AND rt.type_name = ?
            WHERE json_extract(n.metadata, '$.for') = ? ${extra}`,
        )
        .get(NOTIFICATION_TYPE, person, ...args) as { n: number }).n;
    // Deleted today: a tombstone whose path the engine placed for this person (and source). A record made in the last
    // day was deleted in it too, so only the last day's versions are read (by superseded_at's index), never them all.
    const deleted = (prefix: string) =>
      (this.db
        .prepare(
          `SELECT COUNT(DISTINCT v.note_id) AS n FROM note_versions v INDEXED BY idx_note_versions_superseded
            WHERE v.superseded_at >= ? AND v.op = 'delete' AND v.created_at >= ? AND substr(v.path, 1, ?) = ?
              AND json_extract(v.metadata, '$.for') = ? AND NOT EXISTS (SELECT 1 FROM notes n WHERE n.id = v.note_id)`,
        )
        .get(since, since, prefix.length, prefix, person) as { n: number }).n;
    const personPrefix = notificationPath(person, "x", "x").split("/").slice(0, 2).join("/") + "/";
    const sourcePrefix = notificationPath(person, source, "x").split("/").slice(0, 3).join("/") + "/";
    const budget = (message: string): never => {
      throw new BuiltinRecordError(message, { code: "notification_budget", error_type: "notification_budget", status: 429 });
    };
    if (live("AND n.created_via IS ? AND n.created_at >= ?", source, since) + deleted(sourcePrefix) >= L.perSourceDaily) {
      budget(`This key has sent ${L.perSourceDaily} notifications to this person in the last day; try again tomorrow.`);
    }
    if (live("AND n.created_at >= ?", since) + deleted(personPrefix) >= L.perPersonDaily) {
      budget(`This person has had ${L.perPersonDaily} notifications in the last day; try again tomorrow.`);
    }
    const full = (message: string): never => {
      throw new BuiltinRecordError(message, { code: "notification_inbox_full", error_type: "notification_inbox_full", status: 429 });
    };
    if (live("AND n.created_via IS ? AND json_extract(n.metadata, '$.read_at') IS NULL", source) >= L.unreadPerSource) {
      full(`This key has ${L.unreadPerSource} unread notifications waiting for this person; send more once they read some.`);
    }
    let count = live("");
    while (count >= L.livePerPerson) {
      const oldest = this.db
        .prepare(
          `SELECT n.id FROM notes n JOIN record_types rt ON rt.note_id = n.id AND rt.type_name = ?
            WHERE json_extract(n.metadata, '$.for') = ? AND json_extract(n.metadata, '$.read_at') IS NOT NULL
            ORDER BY n.created_at ASC, n.id ASC LIMIT 1`,
        )
        .get(NOTIFICATION_TYPE, person) as { id: string } | null;
      if (!oldest) full(`This person has ${L.livePerPerson} notifications and has read none of them; send more once they read some.`);
      const existing = noteOps.getNote(this.db, oldest!.id);
      this.deleteNoteRows(oldest!.id, existing, { actor: null, via: null });
      if (existing) out.push(existing);
      count--;
    }
  }

  /** deleteNote's writes, for one transaction (forgetNote shares them). */
  private deleteNoteRows(id: string, existing: Note | null, opts?: { actor?: string | null; via?: string | null; captureHistory?: boolean; keepAttachmentFiles?: boolean }): void {
    // T-684 0.2: the record's attachment rows go with it (ON DELETE CASCADE); its files go too once the delete has
    // committed and no other row references them. A blow-away import keeps them: it restores rows to the same paths.
    const attachmentPaths = opts?.keepAttachmentFiles
      ? []
      : (this.db.prepare("SELECT DISTINCT path FROM attachments WHERE note_id = ?").all(id) as { path: string }[]).map((r) => r.path);
    if (attachmentPaths.length > 0) afterCommit(this.db, () => this.releaseUnreferencedAttachmentFiles(attachmentPaths));
    // D7: the outgoing links this record wrote, read before they go (ON DELETE CASCADE), kept on its delete version.
    const savedLinks = snapshotLinks(this.db, id);
    // vault#581 — the deleted note's resolution keys, captured BEFORE the row
    // goes away and swept AFTER, so a `[[Dup]]` that was ambiguous only
    // because of THIS note resolves (or, if it was the last candidate,
    // demotes to an ordinary broken link).
    const ambiguityKeys = noteResolutionKeys(existing);
    if (opts?.captureHistory !== false) {
      const prior = readPriorNoteRow(this.db, id);
      // The delete version this call captures, if it captures one (history off, or no history tables: none). Only that
      // row is written: never an older delete's, whose saved links belong to an earlier life of the record.
      const newestVersion = () => historyTablesPresent(this.db)
        ? ((this.db.prepare("SELECT MAX(version_ix) AS ix FROM note_versions WHERE note_id = ?").get(id) as { ix: number | null } | null)?.ix ?? null)
        : null;
      const before = prior ? newestVersion() : null;
      if (prior) captureVersion(this.db, prior, { actor: opts?.actor ?? null, via: opts?.via ?? null, op: "delete", policy: this.historyPolicyFor(id) });
      const captured = prior ? newestVersion() : null;
      // T-797 M3: and its types and plain tags, as one more entry no link reader takes (wikilinks.ts SavedMembership).
      if (captured !== null && captured !== before) {
        this.db.prepare("UPDATE note_versions SET links = ? WHERE note_id = ? AND version_ix = ? AND op = 'delete'")
          .run(JSON.stringify([...savedLinks, snapshotMembership(this.db, id, historyCapOf(noteOps.getNoteTypes(this.db, id), this.getSchemaConfig().historyCaps))]), id, captured);
      }
    }
    noteKeyName(this.db, opts?.via ?? null);
    noteOps.deleteNote(this.db, id);
    refreshAmbiguousLinks(this.db, ambiguityKeys);
    refreshCompactState(this.db, id);
  }

  /** D7: give a restored deleted record the outgoing links its delete version kept. */
  private replayDeletedLinks(id: string, versionIx: number, writer: LinkWriter): void {
    const row = this.db.prepare("SELECT links FROM note_versions WHERE note_id = ? AND version_ix = ?").get(id, versionIx) as { links: string | null } | null;
    if (!row?.links) return;
    let saved: SavedLink[];
    try {
      saved = JSON.parse(row.links);
    } catch {
      return;
    }
    if (!Array.isArray(saved)) return;
    restoreSavedLinks(this.db, id, saved, writer);
  }

  /**
   * T-684 0.2: hand each path no attachment row references any more to the door's {@link releaseAttachmentFile}.
   * The deletes call it after their commit, so a delete that rolls back releases nothing and a path another row still
   * holds stays; a blow-away import calls it once the import is done, for the paths it wiped. A row whose file audio
   * retention already let go (`metadata.file_released`) doesn't hold the file.
   */
  releaseUnreferencedAttachmentFiles(paths: Iterable<string>): void {
    const release = this.releaseAttachmentFile;
    if (!release) return;
    const stillReferenced = this.db.prepare(`SELECT 1 FROM attachments WHERE path = ? AND ${HOLDS_FILE} LIMIT 1`);
    for (const path of new Set(paths)) {
      if (stillReferenced.get(path)) continue;
      try {
        const result = release(path);
        if (result && typeof (result as PromiseLike<unknown>).then === "function") {
          const handled = Promise.resolve(result).catch((err) => {
            console.warn(`[vault] could not remove attachment file ${path}:`, err);
          });
          try {
            this.afterResponse?.(handled);
          } catch (err) {
            console.warn(`[vault] afterResponse could not take the removal of ${path}:`, err);
          }
        }
      } catch (err) {
        console.warn(`[vault] could not remove attachment file ${path}:`, err);
      }
    }
  }

  /** What follows a delete's commit: config caches and the `deleted` hook. */
  private afterDelete(id: string, existing: Note | null): void {
    if (existing?.path) this.invalidateConfigCachesForPath(existing.path);
    // Dispatch even when `existing` was null — the caller asked for a
    // deletion, and downstream consumers (e.g. the mirror) reconcile via
    // id. Path is undefined in that case; the mirror sweep will catch
    // any orphans missed by the targeted-removal fast path. Inside a batch,
    // only once it commits (T-421), as createNote and updateNote.
    afterCommit(this.db, () =>
      this.hooks.dispatch(
        "deleted",
        { id, ...(existing?.path ? { path: existing.path } : {}), ...(existing ? { tags: existing.tags ?? [] } : {}) },
        this,
      ),
    );
  }

  /**
   * Canonical-bare-tag guard (vault#XXX) for the QUERY path. Strip any leading
   * `#` from `tags` / `excludeTags` BEFORE hierarchy expansion so a
   * `#agent/message`-form query matches a bare-stored `agent/message` row (and
   * vice-versa). This is what makes the data migration non-breaking — every
   * old `#`-decorated query keeps working, mapping onto the same bare rows.
   * Runs before `expandQueryTags` so hierarchy resolution / `_default` collapse
   * see the bare names. Empty-after-strip entries are dropped.
   */
  private normalizeQueryTags(opts: QueryOpts): QueryOpts {
    let next = opts;
    if (opts.tags && opts.tags.length > 0) {
      const tags = opts.tags.map(stripTagHash).filter((t) => t !== "");
      next = { ...next, tags };
    }
    if (opts.excludeTags && opts.excludeTags.length > 0) {
      const excludeTags = opts.excludeTags.map(stripTagHash).filter((t) => t !== "");
      next = { ...next, excludeTags };
    }
    return next;
  }

  async queryNotes(opts: QueryOpts, visible?: (note: Note) => boolean): Promise<Note[]> {
    const expanded = this.expandQueryTags(this.normalizeQueryTags(opts));
    // `visible`: the page holds the first `limit` notes the caller may see, not a page of all notes filtered after.
    return visible ? noteOps.queryVisibleNotes(this.db, expanded, visible) : noteOps.queryNotes(this.db, expanded);
  }

  async listMatchingNoteIds(
    opts: QueryOpts,
    visibility?: { tagFilter?: string[]; excludeTags?: string[]; folders?: readonly string[] },
  ): Promise<string[]> {
    return noteOps.listMatchingNoteIds(this.db, this.expandQueryTags(this.normalizeQueryTags(opts)), visibility);
  }

  async queryNotesPaged(opts: QueryOpts, visible?: (note: Note) => boolean): Promise<QueryNotesPage> {
    // Hierarchy expansion happens internally — but importantly the cursor's
    // query_hash is computed from the CALLER'S opts (pre-expansion), so a
    // tag hierarchy edit between calls invalidates the cursor (different
    // descendant set → different rows match → caller should restart). The
    // alternative — hash the expanded set — would silently keep returning
    // stale results from a hierarchy snapshot the caller never saw.
    //
    // Bare-tag normalization runs first (before the hash is taken inside
    // queryNotesPaged) so a `#tag`-form page-1 and a bare `tag`-form follow-up
    // resolve to the same cursor query_hash.
    // `visible` (scope gap 2): the page and its cursor follow only the notes the caller may see.
    return noteOps.queryNotesPaged(this.db, this.expandQueryTags(this.normalizeQueryTags(opts)), visible);
  }

  async aggregateNotes(opts: QueryOpts): Promise<AggregateRow[]> {
    // Same bare-tag normalization + hierarchy expansion `queryNotes` gets —
    // `opts.tags`/`excludeTags` filter the aggregate's input set the same
    // way they'd filter a normal query's result list.
    return noteOps.aggregateNotes(this.db, this.expandQueryTags(this.normalizeQueryTags(opts)));
  }

  /**
   * If `tags` are present, attach a parallel `_tagsExpanded` array where
   * each input tag is replaced with `{tag} ∪ descendants(tag)`. The SQL
   * builder uses this to widen the tag join from `name = ?` to
   * `name IN (...)`, so a query for `#manual` matches notes tagged with
   * any descendant declared via `tags.parent_names`.
   *
   * `_default` magic (vault#270): when a `_default` tag row exists in the
   * vault, it's the implicit parent of every note (tagged or not). A query
   * filter that names `_default` is therefore equivalent to "no tag filter
   * at all" — but the precise treatment depends on `tagMatch`:
   *
   * - `all` (default, AND-semantics): `_default` is universally satisfied,
   *   so it can be dropped from the tag list. Other tags' AND-semantics
   *   still apply. If `_default` was the only entry, drop the filter
   *   entirely so untagged notes match.
   * - `any` (OR-semantics): `_default` matches every note, so the disjunction
   *   collapses to "every note." Drop the filter entirely regardless of
   *   what else was in the list (otherwise we'd narrow to the union of
   *   the other tags' notes — wrong).
   *
   * Other filters (path, metadata, dates) still apply in both cases.
   *
   * `expand` axis (vault tag `expand` axis): `opts.expand` selects WHICH axis
   * each tag expands along — `"subtypes"` (default, the parent_names path
   * documented above, with the `_default` magic), `"namespace"` (lexical
   * `tag/*`), `"both"` (union), or `"exact"` (no expansion). The `_default`
   * universal-parent magic is a SUBTYPES-axis concept, so it fires only when
   * the resolved mode includes subtypes (`"subtypes"`/`"both"`); under
   * `"namespace"`/`"exact"` a literal `_default` tag is treated like any other.
   */
  private expandQueryTags(opts: QueryOpts): QueryOpts {
    if (!opts.tags || opts.tags.length === 0) return opts;
    const hierarchy = this.getTagHierarchy();
    const mode: TagExpandMode = opts.expand ?? DEFAULT_TAG_EXPAND_MODE;
    const subtypeAxis = mode === "subtypes" || mode === "both";

    let tags = opts.tags;
    // `_default` collapse only applies on the subtypes axis — it's the
    // universal *parent* (an is-a relationship), not a namespace prefix.
    if (subtypeAxis && hierarchy.allTags.has(DEFAULT_TAG_NAME) && tags.includes(DEFAULT_TAG_NAME)) {
      const match = opts.tagMatch ?? "all";
      if (match === "any") {
        const { tags: _drop, ..._rest } = opts;
        return _rest as QueryOpts;
      }
      tags = tags.filter((t) => t !== DEFAULT_TAG_NAME);
      if (tags.length === 0) {
        const { tags: _drop, ..._rest } = opts;
        return _rest as QueryOpts;
      }
      opts = { ...opts, tags };
    }

    // Subtypes fast-path: with no declared hierarchy there are no descendants,
    // so the engine's `[tag]` fallback already produces the literal-tag join —
    // skip attaching `_tagsExpanded` to stay byte-identical to pre-axis
    // behavior. `exact` likewise needs no expansion. Namespace/both must still
    // run (lexical expansion is independent of `parent_names`).
    if (mode === "exact") return opts;
    if (mode === "subtypes" && hierarchy.childrenOf.size === 0) return opts;

    const expanded = tags.map((t) => Array.from(getTagExpansion(hierarchy, t, mode)));
    return { ...opts, _tagsExpanded: expanded } as QueryOpts;
  }

  async searchNotes(query: string, opts?: QueryOpts & { mode?: SearchMode; visible?: (note: Note) => boolean }): Promise<Note[]> {
    // Same bare-tag strip + hierarchy expansion queryNotes uses, so
    // `search` + `tag: "manual"` still matches declared descendants
    // (vault#227) and `#tag` / `tag` resolve identically. Default
    // `tagMatch` to `"any"` when the caller didn't set it — historical FTS
    // tag semantics are a single IN (...) ("any tag matches"), which also
    // makes `_default` collapse drop the whole tag filter (OR + universal
    // parent = every note).
    const incoming = opts ?? {};
    const withTagMatch: QueryOpts & { mode?: SearchMode; visible?: (note: Note) => boolean } = {
      ...incoming,
      tagMatch: incoming.tagMatch ?? (incoming.tags && incoming.tags.length > 0 ? "any" : undefined),
    };
    const expanded = this.expandQueryTags(this.normalizeQueryTags(withTagMatch));
    const { expand: _e, ...rest } = expanded as QueryOpts & { mode?: SearchMode; visible?: (note: Note) => boolean };
    return noteOps.searchNotes(this.db, query, rest);
  }

  /**
   * Semantic search (EXPERIMENTAL — `SEMANTIC-MVP-PLAN.md`). The ONE
   * invocation point for `embeddingProvider`: resolves it, embeds
   * `nearText` into a query vector, normalizes it (stored vectors are
   * ALSO L2-normalized — see `note_vectors`'s schema comment — so the
   * scan's dot product is cosine similarity), and calls
   * `noteOps.semanticSearchNotes` with the SAME tag-hierarchy expansion
   * `queryNotes` applies (so `semantic: true, tag: "manual"` composes with
   * the tag `expand` axis identically to a structured query).
   *
   * Throws a `QueryError` (`error_type: "semantic_unavailable"`) when no
   * provider is configured, the configured one reports itself not ready,
   * OR the embed call itself fails mid-flight (e.g. the bundled ONNX
   * floor's lazy model load fails on this — the FIRST — real `embed()`
   * attempt, after `available()` optimistically reported `ok: true`; see
   * `onnx-transformers.ts`'s "lazy-fail, not crash" doc) — NEVER a silent
   * fallback to keyword search, and never a raw unstructured 500. Callers
   * (MCP/REST) let this propagate uncaught, same as
   * `invalid_search_syntax` above.
   */
  async semanticSearch(nearText: string, opts?: QueryOpts & { visible?: (note: Note) => boolean }): Promise<SemanticSearchResult> {
    if (!this.embeddingProvider) {
      // Honest either way: if the caller told us WHY (operator explicitly
      // set EMBEDDINGS_ENABLED=false), say that — not generic provider-setup
      // instructions that would be actively misleading for a deliberate
      // opt-out. See `embeddingDisabledReason`'s doc comment.
      throw new QueryError(
        `semantic search requires an embedding provider — none is configured on this vault`,
        "SEMANTIC_UNAVAILABLE",
        {
          error_type: "semantic_unavailable",
          hint:
            this.embeddingDisabledReason ??
            "configure EMBEDDING_API_URL/EMBEDDING_API_KEY/EMBEDDING_MODEL, or rely on the bundled floor provider (self-host); semantic search is not yet available on this door otherwise",
        },
      );
    }
    const availability = await this.embeddingProvider.available();
    if (!availability.ok) {
      throw new QueryError(
        `semantic search is unavailable: ${availability.reason ?? "embedding provider not ready"}`,
        "SEMANTIC_UNAVAILABLE",
        { error_type: "semantic_unavailable", hint: availability.reason },
      );
    }

    let vectors: Float32Array[];
    try {
      ({ vectors } = await this.embeddingProvider.embed({ texts: [nearText] }));
    } catch (err) {
      // `available()` passing is only a CHEAP readiness check (never a real
      // network/model round-trip — see EmbeddingProvider.available's doc
      // comment) — it can't catch a provider whose actual first embed call
      // fails (a lazy model load blowing up, a transient upstream error).
      // Map ANY embed()-time failure to the same honest semantic_unavailable
      // shape as the checks above, rather than letting a raw EmbeddingError
      // (or whatever else a provider throws) surface as an unstructured 500.
      const reason = err instanceof EmbeddingError ? err.message : err instanceof Error ? err.message : String(err);
      throw new QueryError(`semantic search is unavailable: ${reason}`, "SEMANTIC_UNAVAILABLE", {
        error_type: "semantic_unavailable",
        hint: reason,
      });
    }
    const queryVector = normalize(vectors[0]!);

    const filterOpts = this.expandQueryTags(this.normalizeQueryTags(opts ?? {}));
    return noteOps.semanticSearchNotes(this.db, queryVector, filterOpts, this.embeddingProvider.model);
  }

  /**
   * Hybrid search (T-461 prototype for 0.9.3): the keyword arm (any of the
   * question's terms, bm25) and the meaning arm (`semanticSearch`) each take
   * `HYBRID_POOL` candidates under the same filters, fused by reciprocal rank
   * (`core/src/hybrid.ts`). With no embedding provider (or one not ready) the
   * answer is the keyword arm alone and `meaning` says why, never a silent
   * swap: the caller turns it into a warning.
   *
   * `opts.visible` (a tag-scoped session): BOTH arms run under it before they rank and take their candidates, so a
   * scoped caller's page is full and only in-scope notes reach the fusion, the scores, or the counts. The keyword arm
   * ranks over the visible notes only (`searchNotes`'s `visible`); the meaning arm narrows its candidates first
   * (`semanticSearchNotes`).
   */
  /** Until when (ms) the meaning arm is known to be failing, so `auto` doesn't retry it on every search. */
  private meaningDownUntil = 0;

  /** Whether meaning search can answer: a provider is configured and it hasn't failed in the last minute. */
  hasMeaningSearch(): boolean {
    return this.embeddingProvider !== undefined && Date.now() >= this.meaningDownUntil;
  }

  async hybridSearch(
    text: string,
    opts?: QueryOpts & { visible?: (note: Note) => boolean },
  ): Promise<{ notes: Note[]; meaning: "ok" | "unavailable"; meaningReason?: string; pendingCount: number; totalCandidates: number; hiddenWithoutVectors: number }> {
    const limit = typeof opts?.limit === "number" ? opts.limit : 50; // the same default as `search`
    const pool = { ...(opts ?? {}), limit: Math.max(HYBRID_POOL, limit) };
    const anyQuery = anyTermsQuery(text);
    // Start the meaning arm first (its embed call may be a network round-trip), then run FTS while it waits.
    const meaningP = this.semanticSearch(text, pool);
    meaningP.catch(() => {}); // handled below; keeps an early rejection from being reported as unhandled
    const keyword = anyQuery ? await this.searchNotes(anyQuery, { ...pool, mode: "advanced" }) : [];
    let meaningNotes: Note[] | undefined;
    let meaningReason: string | undefined;
    let pendingCount = 0;
    let totalCandidates = 0;
    let hiddenWithoutVectors = 0;
    try {
      const r = await meaningP;
      meaningNotes = r.notes;
      pendingCount = r.pendingCount;
      totalCandidates = r.totalCandidates;
      hiddenWithoutVectors = r.hiddenWithoutVectors;
    } catch (err) {
      if (!(err instanceof QueryError) || (err as QueryError & { error_type?: string }).error_type !== "semantic_unavailable") throw err;
      meaningReason = err.message;
      this.meaningDownUntil = Date.now() + 60_000; // a broken provider costs one try a minute, not one per search
    }
    const fused = fuseRanks({ keyword: keyword.map((n) => n.id), meaning: meaningNotes?.map((n) => n.id) }).slice(0, limit);
    const byId = new Map<string, Note>([...keyword, ...(meaningNotes ?? [])].map((n) => [n.id, n]));
    const notes: Note[] = fused.map((h) => ({ ...byId.get(h.id)!, score: h.score, matched_by: Object.keys(h.ranks) }));
    return { notes, meaning: meaningNotes ? "ok" : "unavailable", meaningReason, pendingCount, totalCandidates, hiddenWithoutVectors };
  }

  // ---- Tags & Types ----

  /**
   * The one check behind every write that changes a record's types: without admin, it may not make the record keep fewer
   * past versions (history.ts `historyPolicyForTypes`), since the next version saved would delete the rest for good.
   * `steps` are the record's types before the write and after each part of it. Judged by the cap, whether or not the
   * record is over it yet, and with history off too: versions saved before stay, and turning it on would trim them.
   */
  private assertHistoryKept(steps: readonly (readonly string[])[], opts: { skillAuthority?: SkillAuthority; standing?: BuiltinWriteStanding } | undefined): void {
    if (this.mayDropHistory(opts)) return;
    const keeps = steps.map((types) => this.versionsKept(types));
    if (keeps.some((n, i) => i > 0 && n < keeps[i - 1]!)) throw new HistoryCapError();
  }

  /** Nothing to check: the caller is an admin or works below the door, or no type has a cap. */
  private mayDropHistory(opts: { skillAuthority?: SkillAuthority; standing?: BuiltinWriteStanding } | undefined): boolean {
    return opts?.skillAuthority === "owner-below-door" || (opts?.standing?.admin ?? opts?.skillAuthority === "caller-may") || this.getSchemaConfig().historyCaps.size === 0;
  }

  /** How many past versions a record of these types keeps at most. */
  private versionsKept(types: readonly string[]): number {
    return historyPolicyForTypes(types, this.historyPolicy, this.getSchemaConfig().historyCaps).max_versions;
  }

  /** Those of `names` that are types, or that this write makes types (`newTypes`, tag-kind.ts becomesType). */
  private typesAmong(names: Iterable<string>, newTypes: readonly string[] = []): string[] {
    const isType = this.db.prepare("SELECT 1 FROM types WHERE name = ?");
    return [...new Set(names)].filter((n) => isBuiltinType(n) || !!isType.get(n) || newTypes.includes(n));
  }

  assertTypeChangeKeepsHistory(noteId: string, change: { add?: readonly string[] | null; remove?: readonly string[] | null; newTypes?: readonly string[] }, opts: { skillAuthority: SkillAuthority; standing?: BuiltinWriteStanding }): void {
    if (this.mayDropHistory(opts)) return;
    const now = this.typesAmong(noteOps.getNoteTags(this.db, noteId));
    const added = [...new Set([...now, ...this.typesAmong((change.add ?? []).map(stripTagHash), change.newTypes)])];
    const gone = new Set((change.remove ?? []).map(stripTagHash));
    this.assertHistoryKept([now, added, added.filter((t) => !gone.has(t))], opts);
  }

  /**
   * The same for a record made again under a deleted one's id, by a restore or a create: it may not follow a smaller cap
   * than its delete version says it was under (none said, or its last delete saved no version: uncapped). What its old types are now is no guide: a write key
   * may have deleted, renamed or re-parented them since. Nor may its history be over the cap.
   */
  private assertRecreateKeepsHistory(noteId: string, opts: { skillAuthority?: SkillAuthority; standing?: BuiltinWriteStanding } | undefined): void {
    if (this.mayDropHistory(opts) || !historyTablesPresent(this.db)) return;
    const keep = this.versionsKept(this.typesAmong(noteOps.getNoteTags(this.db, noteId)));
    if (keep >= this.versionsKept([])) return;
    // What pruning would drop for the count: a version, not a delete marker, past the newest `keep`.
    const over = this.db
      .prepare("SELECT 1 FROM (SELECT op FROM note_versions WHERE note_id = ? ORDER BY version_ix DESC LIMIT -1 OFFSET ?) WHERE op <> 'delete' LIMIT 1")
      .get(noteId, keep);
    const newest = this.db.prepare("SELECT op FROM note_versions WHERE note_id = ? ORDER BY version_ix DESC LIMIT 1").get(noteId) as { op: string } | null;
    const cap = newest?.op === "delete" ? deletedMembership(this.db, noteId)?.cap ?? null : null;
    if (over || (newest && keep < capHistoryPolicy(this.historyPolicy, cap).max_versions)) throw new HistoryCapError(true);
  }

  async tagNote(noteId: string, tags: string[], opts: { newTypes?: readonly string[]; skillAuthority: SkillAuthority; standing?: BuiltinWriteStanding }): Promise<void> {
    const existing = noteOps.getNote(this.db, noteId);
    const wasTags = existing?.tags ?? noteOps.getNoteTags(this.db, noteId);
    if (!allowsSkillWrite(opts?.skillAuthority)) {
      const skillTypes = skillTypeNames(this.db);
      refuseSkillWrite({ wasTags, tags: [...wasTags, ...tags] }, false, skillTypes);
      this.assertAppletTagTransition({ wasTags, tags: [...wasTags, ...tags] }, opts?.skillAuthority, opts?.standing, "write");
    }
    if (existing) {
      const stripped = tags.map(stripTagHash).filter(Boolean);
      const nextTypes = [...new Set([...(existing.types ?? []), ...stripped.filter((t) => isBuiltinType(t))])];
      const nextPlain = [...new Set([...noteOps.getNotePlainTags(this.db, noteId), ...stripped.filter((t) => !nextTypes.includes(t))])];
      this.assertBuiltinWriteRules({
        op: "retype",
        noteId,
        existing,
        nextTypes,
        nextPlainTags: nextPlain,
        skillAuthority: opts?.skillAuthority,
        standing: opts?.standing,
      });
    }
    // The cap check and the write under one lock: a cap another connection sets meanwhile is the one checked.
    this.transaction(() => {
      this.assertTypeChangeKeepsHistory(noteId, { add: tags, newTypes: opts?.newTypes }, opts);
      noteOps.tagNote(this.db, noteId, tags, opts?.newTypes);
    });
  }

  async untagNote(noteId: string, tags: string[], opts: { skillAuthority: SkillAuthority; standing?: BuiltinWriteStanding }): Promise<void> {
    const existing = noteOps.getNote(this.db, noteId);
    const wasTags = existing?.tags ?? noteOps.getNoteTags(this.db, noteId);
    const removing = new Set(tags.map((t) => stripTagHash(t).toLowerCase()));
    if (!allowsSkillWrite(opts?.skillAuthority)) {
      const skillTypes = skillTypeNames(this.db);
      const nextTags = wasTags.filter((t) => !removing.has(stripTagHash(t).toLowerCase()));
      refuseSkillWrite({ wasTags, tags: nextTags }, false, skillTypes);
      this.assertAppletTagTransition({ wasTags, tags: nextTags }, opts?.skillAuthority, opts?.standing, "remove");
    }
    if (existing) {
      const nextTypes = (existing.types ?? []).filter((t) => !removing.has(t.toLowerCase()));
      const nextPlain = noteOps.getNotePlainTags(this.db, noteId).filter((t) => !removing.has(t.toLowerCase()));
      this.assertBuiltinWriteRules({
        op: "retype",
        noteId,
        existing,
        nextTypes,
        nextPlainTags: nextPlain,
        skillAuthority: opts?.skillAuthority,
        standing: opts?.standing,
      });
    }
    this.transaction(() => {
      this.assertTypeChangeKeepsHistory(noteId, { remove: tags }, opts);
      noteOps.untagNote(this.db, noteId, tags);
    });
  }

  async typeNote(noteId: string, types: string[], opts: { skillAuthority: SkillAuthority; standing?: BuiltinWriteStanding }): Promise<void> {
    const existing = noteOps.getNote(this.db, noteId);
    const wasTypes = existing?.types ?? noteOps.getNoteTypes(this.db, noteId);
    if (!allowsSkillWrite(opts?.skillAuthority)) {
      refuseSkillWrite({ wasTags: wasTypes, tags: [...wasTypes, ...types] }, false, skillTypeNames(this.db));
      this.assertAppletTagTransition({ wasTags: wasTypes, tags: [...wasTypes, ...types] }, opts?.skillAuthority, opts?.standing, "write");
    }
    if (existing) {
      const nextTypes = [...new Set([...wasTypes, ...types.map(stripTagHash).filter(Boolean)])];
      this.assertBuiltinWriteRules({
        op: "retype",
        noteId,
        existing,
        nextTypes,
        nextPlainTags: noteOps.getNotePlainTags(this.db, noteId),
        skillAuthority: opts?.skillAuthority,
        standing: opts?.standing,
      });
    }
    this.transaction(() => {
      this.assertTypeChangeKeepsHistory(noteId, { add: types }, opts);
      noteOps.typeNote(this.db, noteId, types);
    });
  }

  async untypeNote(noteId: string, types: string[], opts: { skillAuthority: SkillAuthority; standing?: BuiltinWriteStanding }): Promise<void> {
    const existing = noteOps.getNote(this.db, noteId);
    const wasTypes = existing?.types ?? noteOps.getNoteTypes(this.db, noteId);
    const removing = new Set(types.map((t) => stripTagHash(t).toLowerCase()));
    const nextTypes = wasTypes.filter((t) => !removing.has(t.toLowerCase()));
    if (!allowsSkillWrite(opts?.skillAuthority)) {
      refuseSkillWrite({ wasTags: wasTypes, tags: nextTypes }, false, skillTypeNames(this.db));
      this.assertAppletTagTransition({ wasTags: wasTypes, tags: nextTypes }, opts?.skillAuthority, opts?.standing, "remove");
    }
    if (existing) {
      this.assertBuiltinWriteRules({
        op: "retype",
        noteId,
        existing,
        nextTypes,
        nextPlainTags: noteOps.getNotePlainTags(this.db, noteId),
        skillAuthority: opts?.skillAuthority,
        standing: opts?.standing,
      });
    }
    this.transaction(() => {
      this.assertTypeChangeKeepsHistory(noteId, { remove: types }, opts);
      noteOps.untypeNote(this.db, noteId, types);
    });
  }

  async expandTagsWithDescendants(tags: string[]): Promise<Set<string>> {
    // Thin `mode:"subtypes"` shim over the mode-aware `expandTags`, so existing
    // callers (tag-scope auth, search) keep the exact descendant semantics.
    return this.expandTags(tags, "subtypes");
  }

  async expandTags(tags: string[], mode: TagExpandMode = DEFAULT_TAG_EXPAND_MODE): Promise<Set<string>> {
    const expanded = new Set<string>();
    if (tags.length === 0) return expanded;
    const hierarchy = this.getTagHierarchy();
    for (const t of tags) {
      for (const x of getTagExpansion(hierarchy, t, mode)) expanded.add(x);
    }
    return expanded;
  }

  async listTags(): Promise<{ name: string; count: number; expanded_count: number }[]> {
    return noteOps.listTags(this.db);
  }

  async listPlainTags(): Promise<{ name: string; count: number; description?: string }[]> {
    return noteOps.listPlainTags(this.db);
  }

  async listTypes(opts?: { includeHidden?: boolean; builtin?: boolean; hiddenOnly?: boolean }) {
    return noteOps.listTypes(this.db, opts);
  }

  async promoteTagToType(name: string): Promise<{ promoted: boolean; records_moved: number }> {
    const res = noteOps.promoteTagToType(this.db, name);
    if (res.promoted) {
      this._tagHierarchy = null;
      this._schemaConfig = null;
    }
    return res;
  }

  async deletePlainTag(name: string): Promise<{ deleted: boolean; notes_untagged: number }> {
    const res = noteOps.deletePlainTag(this.db, name);
    if (res.deleted) {
      this._tagHierarchy = null;
      this.hooks.dispatchTag("deleted", name, this);
    }
    return res;
  }

  async deleteTag(name: string, opts?: noteOps.DeleteTagOpts): Promise<noteOps.DeleteTagResult> {
    const result = noteOps.deleteTag(this.db, name, opts);
    // Referential-integrity refusal (vault#552) — nothing was written;
    // caches and hooks are untouched.
    if ("error" in result) return result;
    // The deleted tag may have been a parent or child in the hierarchy
    // and may have declared `fields` powering schema validation. A
    // cascade/detach repair also rewrites OTHER tags' parent_names, so
    // busting the hierarchy cache covers both cases.
    this._tagHierarchy = null;
    this._schemaConfig = null;
    // Fire "deleted" only when SOMETHING happened (the underlying
    // deleteTag returns `deleted: false` when the tag didn't exist).
    // The git-mirror reacts to this by sweeping the schema sidecar.
    if (result.deleted) this.hooks.dispatchTag("deleted", name, this);
    return result;
  }

  async renameTag(oldName: string, newName: string, opts?: { actor?: string; via?: string }): Promise<noteOps.RenameTagResult> {
    let result: noteOps.RenameTagResult;
    try {
      result = noteOps.renameTag(this.db, oldName, newName, opts, this.historyPolicy, { renamed: () => { this._tagHierarchy = null; } });
    } finally {
      this._tagHierarchy = null; // also when it rolled back after `renamed`
    }
    // Vault#240: the cascade rewrites parent_names in OTHER tag rows as
    // part of the same transaction, plus tokens.scoped_tags and
    // indexed_fields.declarer_tags. Both caches are tag-keyed, so they
    // must be rebuilt regardless — the hierarchy by tag-set identity,
    // the schema-config by parent_names + fields content.
    this._tagHierarchy = null;
    this._schemaConfig = null;
    // Rename = delete-then-upsert from the perspective of any consumer
    // that keys schema artifacts on the tag name (e.g. the git-mirror's
    // `.parachute/schemas/<tag>.yaml` sidecar file). Fire both events
    // so the consumer drops the old artifact and writes the new one.
    // Only dispatch when the rename actually happened — error returns
    // ({ error: ... }) shouldn't notify subscribers about phantom moves.
    if ("renamed" in result) {
      this.hooks.dispatchTag("deleted", oldName, this);
      this.hooks.dispatchTag("upserted", newName, this);
    }
    return result;
  }

  async mergeTags(
    sources: string[],
    target: string,
  ): Promise<{ merged: Record<string, number>; target: string }> {
    const result = noteOps.mergeTags(this.db, sources, target);
    // Source tags drop out of the hierarchy; downstream callers asking
    // for descendants of target should pick up any merged children. Also
    // bust the schema cache — `fields` declarations follow tag identity.
    this._tagHierarchy = null;
    this._schemaConfig = null;
    // Each merged source vanishes from the tag set; the target's
    // schema may have absorbed fields/relationships from the sources.
    // Fire "deleted" for each source and "upserted" for the target so
    // the mirror sweeps the source sidecars and rewrites the target.
    for (const source of sources) {
      if (source === target) continue;
      this.hooks.dispatchTag("deleted", source, this);
    }
    this.hooks.dispatchTag("upserted", target, this);
    return result;
  }

  // ---- Vault Stats ----

  async getVaultStats(opts?: { topTagsLimit?: number; tagFilter?: string[]; excludeTags?: string[]; folders?: readonly string[] }) {
    return noteOps.getVaultStats(this.db, opts);
  }

  // ---- Links ----

  async createLink(sourceId: string, targetId: string, relationship: string, metadata?: Record<string, unknown>, opts?: { skillAuthority?: SkillAuthority }): Promise<Link> {
    this.assertLinksMayChange(sourceId, opts?.skillAuthority);
    return linkOps.createLink(this.db, sourceId, targetId, relationship, metadata);
  }

  async deleteLink(sourceId: string, targetId: string, relationship: string, opts?: { skillAuthority?: SkillAuthority }): Promise<void> {
    this.assertLinksMayChange(sourceId, opts?.skillAuthority);
    linkOps.deleteLink(this.db, sourceId, targetId, relationship);
  }

  /**
   * Add a direct link (`links.add`, `links` on create; T-655 Phase 2): to a record by id or words, or out by `href`.
   * The writer's view decides what it binds to (D1); its key's name rides the row (`linkScope`) so the link later heals
   * only onto records that key can see.
   */
  async addLink(
    sourceId: string,
    link: { target?: string; href?: string; relationship: string; metadata?: Record<string, unknown> | null; label?: string },
    opts?: { skillAuthority?: SkillAuthority; linkVisible?: (noteId: string) => boolean; linkScope?: string | null },
  ): Promise<ResolveOrQueueOutcome> {
    this.assertLinksMayChange(sourceId, opts?.skillAuthority);
    const writer: LinkWriter | undefined = opts?.linkVisible ? { visible: opts.linkVisible, scope: opts.linkScope ?? null } : undefined;
    return addDirectLink(this.db, sourceId, link, writer);
  }

  /** Delete link rows a write's `links.remove` planned (link-writes.ts planLinkEdits). */
  async removeLinkRows(sourceId: string, rows: LinkEditPlan["rows"], opts?: { skillAuthority?: SkillAuthority }): Promise<number> {
    if (rows.length === 0) return 0;
    this.assertLinksMayChange(sourceId, opts?.skillAuthority);
    return applyLinkRemovals(this.db, rows);
  }

  /** D8: merge relationship `from` into `into` (direct links), optionally read the other way (`reverse`). */
  async mergeRelationships(from: string, into: string, reverse = false): Promise<MergeRelationshipsResult> {
    return mergeLinkRelationships(this.db, from, into, reverse);
  }

  /** T-668: a notification's links are fixed at create (its `target`); only a write below the door (import) adds one. */
  private assertLinksMayChange(sourceId: string, authority: SkillAuthority | undefined): void {
    if (authority === "owner-below-door") return;
    if (!noteOps.getNoteTypes(this.db, sourceId).includes(NOTIFICATION_TYPE)) return;
    throw new BuiltinRecordError("A notification is fixed once made: its links can't change.", {
      code: "notification_sealed",
      error_type: "notification_sealed",
      status: 422,
      field: "links",
    });
  }

  async getLinks(noteId: string, opts?: { direction?: "outbound" | "inbound" | "both" }): Promise<Link[]> {
    return linkOps.getLinks(this.db, noteId, opts);
  }

  async listLinks(opts?: { noteId?: string; direction?: "outbound" | "inbound" | "both"; relationship?: string }): Promise<Link[]> {
    return linkOps.listLinks(this.db, opts);
  }

  // ---- Bulk Operations ----

  async createNotes(inputs: noteOps.BulkNoteInput[], opts: { skillAuthority: SkillAuthority }): Promise<Note[]> {
    if (!allowsSkillWrite(opts?.skillAuthority)) {
      const skillTypes = skillTypeNames(this.db);
      for (const input of inputs) {
        refuseSkillWrite({ tags: input.tags }, false, skillTypes);
        refuseAppletWrite({ tags: input.tags }, false);
      }
    }
    // Same pre-write `date`-field normalization as singleton createNote
    // (vault#date-field-type) — this bulk path bypasses it otherwise.
    // COPY-ON-WRITE (round 2) — build a new array with only the items that
    // actually need a rewrite replaced; never mutate the caller's `inputs`
    // or its element objects.
    const schemaConfig = this.getSchemaConfig();
    const normalizedInputs = inputs.map((input) => {
      if (!input.metadata) return input;
      const normalized = normalizeDateFields(schemaConfig, { tags: input.tags, metadata: input.metadata });
      return normalized !== input.metadata ? { ...input, metadata: normalized } : input;
    });
    const notes = this.transaction(() => {
      const made = noteOps.createNotes(this.db, normalizedInputs);
      for (const note of made) this.assertRecreateKeepsHistory(note.id, opts);
      return made;
    });
    for (const note of notes) {
      // Bulk path needs the same config-cache invalidation as singleton
      // createNote — without it, a batch that includes `_tags/*` notes
      // would leave the hierarchy cache stale until the next singleton
      // write happened to bust it.
      this.invalidateConfigCachesForPath(note.path);
      // Same reference-field auto-link sync as singleton createNote
      // (vault#typed-reference-field) — no prior metadata on a fresh create.
      this.syncReferenceFieldLinks(note, undefined);
      afterCommit(this.db, () => this.hooks.dispatch("created", note, this)); // after the batch commits, as createNote
    }
    return notes;
  }

  async batchTag(noteIds: string[], tags: string[], opts: { skillAuthority: SkillAuthority }): Promise<number> {
    if (!allowsSkillWrite(opts?.skillAuthority) && noteIds.length > 0) {
      const skillTypes = skillTypeNames(this.db);
      refuseSkillWrite({ tags }, false, skillTypes);
      refuseAppletWrite({ tags }, false);
      const tagsById = noteOps.getNoteTagsForNotes(this.db, noteIds);
      for (const noteId of noteIds) {
        const wasTags = tagsById.get(noteId) ?? [];
        refuseSkillWrite({ wasTags, tags: [...wasTags, ...tags] }, false, skillTypes);
        refuseAppletWrite({ wasTags, tags: [...wasTags, ...tags] }, false);
      }
    }
    return this.transaction(() => {
      for (const noteId of noteIds) this.assertTypeChangeKeepsHistory(noteId, { add: tags }, opts);
      return noteOps.batchTag(this.db, noteIds, tags);
    });
  }

  async batchUntag(noteIds: string[], tags: string[], opts: { skillAuthority: SkillAuthority }): Promise<number> {
    if (!allowsSkillWrite(opts?.skillAuthority) && noteIds.length > 0) {
      const skillTypes = skillTypeNames(this.db);
      const removing = new Set(tags.map((t) => stripTagHash(t).toLowerCase()));
      const tagsById = noteOps.getNoteTagsForNotes(this.db, noteIds);
      for (const noteId of noteIds) {
        const wasTags = tagsById.get(noteId) ?? [];
        const nextTags = wasTags.filter((t) => !removing.has(stripTagHash(t).toLowerCase()));
        refuseSkillWrite({ wasTags, tags: nextTags }, false, skillTypes);
        refuseAppletWrite({ wasTags, tags: nextTags }, false);
      }
    }
    return this.transaction(() => {
      for (const noteId of noteIds) this.assertTypeChangeKeepsHistory(noteId, { remove: tags }, opts);
      return noteOps.batchUntag(this.db, noteIds, tags);
    });
  }

  // ---- Deeper Link Queries ----

  async traverseLinks(noteId: string, opts?: { max_depth?: number; relationship?: string; direction?: "outbound" | "inbound" | "both" }) {
    return linkOps.traverseLinks(this.db, noteId, opts);
  }

  async findPath(sourceId: string, targetId: string, opts?: { max_depth?: number }) {
    return linkOps.findPath(this.db, sourceId, targetId, opts);
  }

  // ---- Tag Schemas ----

  async listTagSchemas() {
    return tagSchemaOps.listTagSchemas(this.db);
  }

  async getTagSchema(tag: string) {
    return tagSchemaOps.getTagSchema(this.db, tag);
  }

  async upsertTagSchema(tag: string, schema: { description?: string; fields?: Record<string, tagSchemaOps.TagFieldSchema> }) {
    const result = tagSchemaOps.upsertTagSchema(this.db, tag, schema);
    // `fields` drives validation — bust the schema cache so the next
    // create/update sees the new declarations.
    this._schemaConfig = null;
    // The tag schema sidecar in the mirror needs to track this. Fire
    // "upserted" regardless of whether the row was created or modified
    // — the mirror writes the sidecar fresh either way.
    this.hooks.dispatchTag("upserted", tag, this);
    return result;
  }

  async deleteTagSchema(tag: string) {
    const result = tagSchemaOps.deleteTagSchema(this.db, tag);
    if (result) {
      this._schemaConfig = null;
      // Schema-only delete: the tag may still exist as a name in the
      // hierarchy, but the sidecar lost its content. Mirror reacts by
      // sweeping the sidecar file. (If the underlying row was reduced
      // to a bare name with no schema content, hasSchemaContent() in
      // exportVaultToDir already wouldn't have written it on the next
      // export pass — the targeted delete is the fast path; the sweep
      // is the safety net.)
      this.hooks.dispatchTag("deleted", tag, this);
    }
    return result;
  }

  async getTagSchemaMap() {
    return tagSchemaOps.getTagSchemaMap(this.db);
  }

  // ---- Indexed-field lifecycle (generated columns + indexes) ----

  /**
   * Prune orphaned `indexed_fields` declarers — declarer tags that no longer
   * have a `tags` row. Fields with no surviving live declarer are dropped
   * wholesale (row + generated column + index); co-declared fields keep their
   * column and just lose the dead declarers. `dryRun` (default true) returns
   * the plan without mutating. See the gitcoin orphaned-fields bug.
   */
  async pruneIndexedFields(opts?: { dryRun?: boolean }): Promise<PrunedField[]> {
    const plan = pruneOrphanedIndexedFields(this.db, opts);
    // A drop changes the queryable-field catalog vault-info advertises; bust
    // the schema cache so the next read reflects it.
    if (opts?.dryRun === false && plan.length > 0) this._schemaConfig = null;
    return plan;
  }

  /**
   * Replay `declareField` for every `indexed: true` field across all current
   * tag records, materializing the generated columns + indexes. Idempotent —
   * used by the portable-md import path so a fresh import ends with the same
   * backing columns a live vault would have. Returns the count of (tag, field)
   * declarations replayed.
   */
  async reconcileDeclaredIndexes(): Promise<number> {
    const schemas = await this.listTagRecords();
    const count = reconcileDeclaredIndexes(this.db, schemas);
    if (count > 0) this._schemaConfig = null;
    return count;
  }

  /**
   * Read-only taxonomy/metadata integrity scan (vault#552). Pure read — no
   * cache invalidation needed since nothing is written.
   */
  async doctor(opts?: DoctorScanOpts): Promise<DoctorReport> {
    const merged: DoctorScanOpts | undefined =
      opts?.deep && opts.assets && !opts.listAssetFiles && this.listAssetFiles
        ? { ...opts, listAssetFiles: this.listAssetFiles }
        : opts;
    return runDoctorScan(this.db, merged);
  }

  // ---- Tag Records (post-v14: full identity row) ----

  async listTagRecords() {
    return tagSchemaOps.listTagRecords(this.db);
  }

  async getTagRecord(tag: string) {
    return tagSchemaOps.getTagRecord(this.db, tag);
  }

  async recordedTypeNames() {
    return recordedTypeNames(this.db);
  }

  /**
   * After a write that named `types` (T-476 call 4, type-declare.ts): each of `names` that is a type declaring no
   * fields yet declares the fields its records carry, kinds read off their values, and `writer` (the write's stamp)
   * becomes its maker when nobody had defined it. Returns what it declared, per
   * type. Never fails the write that called it: a declaration the vault refuses is skipped.
   */
  async declareFieldsOfNewTypes(names: readonly string[], writer?: { by: string | null; via: string | null } | null): Promise<DeclaredFields[]> {
    const done: DeclaredFields[] = [];
    for (const raw of new Set(names)) {
      const name = stripTagHash(raw);
      if (!declaresFromRecords(this.db, name)) continue;
      const fields = fieldsFromRecords(this.db, name, writer ?? null);
      if (Object.keys(fields).length === 0) continue;
      // The writer whose record defines the type is its maker, as if it had called manage-types (type-write.ts): it
      // may then give a field its status list. Only when nobody had defined it.
      const wasUndefined = typeIsUndefined(this.db, name);
      try {
        await this.upsertTagRecord(name, { fields });
        stampTypeCreator(this.db, name, writer ?? null, wasUndefined);
        done.push({ type: name, fields: Object.fromEntries(Object.entries(fields).map(([f, spec]) => [f, spec.type])) });
      } catch (err) {
        // e.g. an index the vault has no room for: the type stays as it was, and the write stands. Said in the log by the
        // error's kind only: a type's name can be personal, and a door's logs may be collected.
        console.warn(`[vault] a new type's fields were not declared: ${(err as { error_type?: string; name?: string })?.error_type ?? (err as Error)?.name ?? "error"}`);
      }
    }
    return done;
  }

  /**
   * Partial upsert of the full tag record. Any patch field left undefined
   * is preserved; pass null to clear. Invalidates the tag-hierarchy cache
   * when `parent_names` is touched.
   *
   * Indexed-field lifecycle is reconciled HERE — at the single store
   * chokepoint every caller (MCP update-tag, REST PUT /tags/:name, import)
   * funnels through — so no caller can persist a `fields` change without the
   * matching declareField/releaseField. When `patch.fields` is touched
   * (object or explicit `null`), the prior-vs-next indexed-field set is
   * diffed: added indexed fields get `declareField`, removed ones get
   * `releaseField` (which drops the generated column + index only when this
   * tag is the last live declarer — the co-declaration guard). `patch.fields
   * === undefined` (no-touch) skips reconciliation entirely. Centralizing
   * here is the same discipline as moving delete-release into noteOps.deleteTag
   * — it closes the REST PUT orphaned-column leak. See the gitcoin bug.
   */
  async upsertTagRecord(
    tag: string,
    patch: {
      description?: string | null;
      fields?: Record<string, tagSchemaOps.TagFieldSchema> | null;
      relationships?: tagSchemaOps.TagRelationshipMap | null;
      parent_names?: string[] | null;
      hidden?: boolean;
      max_versions?: number | null;
      kind?: "type" | "tag";
    },
    /** `onlyNew`: write only if the name is free. `newFields`: only if the type is there and has none of these, of its own
     *  or from a parent. Else throw `TypeConditionError`. Checked in the write's transaction. */
    opts?: { onlyNew?: boolean; newFields?: readonly string[] },
  ) {
    // Canonical-bare-tag guard (vault#XXX) for the SCHEMA path. Strip leading
    // `#` from the tag NAME being upserted and from every `parent_names` entry,
    // so the `tags` rows and the inheritance graph stay bare — matching the
    // bare-stored note_tags. A `#foo` schema with `parent_names: ["#bar"]`
    // becomes `foo` / `["bar"]`, so `tag:bar` still expands to `foo`.
    tag = stripTagHash(tag);
    if (patch.parent_names != null) {
      patch = {
        ...patch,
        parent_names: patch.parent_names.map(stripTagHash).filter((p) => p !== ""),
      };
    }
    // Only the new fields go on from here; the write's transaction puts them beside the ones the type has by then.
    if (opts?.newFields) {
      const sent = new Set(opts.newFields);
      patch = { ...patch, fields: Object.fromEntries(Object.entries(patch.fields ?? {}).filter(([k]) => sent.has(k))) };
    }
    // Snapshot the prior indexed-field set BEFORE the write so the diff below
    // sees what this tag declared going in. Only needed when `fields` changes.
    const priorRecord =
      patch.fields !== undefined && !opts?.newFields ? tagSchemaOps.getTagRecord(this.db, tag) : null;

    const indexedSet = (fields: Record<string, tagSchemaOps.TagFieldSchema> | null | undefined) =>
      new Set(
        Object.entries(fields ?? {})
          .filter(([, v]) => v.indexed === true)
          .map(([k]) => k),
      );
    const nextFields = patch.fields; // object | null | undefined
    const priorIndexed = indexedSet(priorRecord?.fields);
    const nextIndexed = indexedSet(nextFields);

    // Gap #3 backfill target set (vault typed-reference-field,
    // docs/design/typed-reference-field.md) — the field names THIS call
    // persists as `type: "reference"`. Fired for ANY reference field in the
    // declared schema, NOT just a type-transition (round-4 review BLOCKER
    // 2): keying on "transition to reference" made the documented
    // "re-declare the field to heal existing notes" path a silent no-op (an
    // already-reference field stays reference, so the transition never
    // fires), stranding pre-fix vaults whose reference-many links were never
    // built. The backfill itself is additive + idempotent, so re-firing on
    // every declare is safe; `update-tag` is a rare admin op, so the bounded
    // walk is an accepted cost. Empty when `fields` is untouched or cleared.
    const referenceFieldNames = new Set<string>(
      patch.fields !== undefined
        ? Object.entries(nextFields ?? {})
            .filter(([, spec]) => spec.type === "reference")
            .map(([name]) => name)
        : [],
    );

    // PRE-VALIDATE every newly-indexed field BEFORE any persistence. A bad
    // field name (or unmappable type) must fail closed — the schema record
    // must NOT be written when the backing index can't be created. Pre-checking
    // here, before the transaction even opens, turns the failure into a clean
    // caller error (IndexedFieldError → 400) and leaves the schema untouched.
    // Without this, the prior code persisted the field declaration, THEN threw
    // on declareField — a 500 plus a tag claiming an index the engine can't
    // build (the "lying schema" loop). See vault#478.
    if (patch.fields !== undefined) {
      for (const fieldName of nextIndexed) {
        const spec = nextFields![fieldName]!;
        const mapped = indexedFieldOps.mapFieldType(spec.type);
        if (!mapped) {
          throw new indexedFieldOps.IndexedFieldError(
            `field "${fieldName}" has unsupported type "${spec.type}" for indexing (supported: string, integer, boolean, reference, date)`,
          );
        }
        // Throws IndexedFieldError on an invalid identifier (e.g. kebab-case).
        indexedFieldOps.validateFieldName(fieldName);
      }
      // Default-conformance + type-vocabulary pre-validate (vault#553
      // Decision B; vault#555 fix 4/5) — mirrors the indexed-type/name
      // checks above: fail BEFORE any persistence so a bad `default` or an
      // unrecognized `type` never gets written. Runs over EVERY field in the
      // full (already-merged) `nextFields` map, not just indexed ones — both
      // are tag-schema errors regardless of queryability. This is a
      // DEFENSE-IN-DEPTH backstop, not the primary user-facing gate: both
      // REST's `PUT /api/tags/:name` (`collectCrossTagFieldViolations` +
      // `collectOwnFieldDefaultAndTypeViolations`, bundled 422) and MCP's
      // `update-tag` (`collectTagFieldViolations`, same bundle) now
      // pre-validate every field and report ALL violations together BEFORE
      // ever reaching this chokepoint — a conforming call never trips this
      // fail-fast loop. It stays here so any OTHER caller of
      // `store.upsertTagRecord` (imports, migrations, scripts) still fails
      // closed rather than persisting a lying schema.
      for (const [fieldName, spec] of Object.entries(nextFields ?? {})) {
        const typeViolation = tagSchemaOps.validateFieldType(fieldName, spec);
        if (typeViolation) {
          throw new tagSchemaOps.InvalidFieldTypeError(fieldName, spec.type);
        }
        const defaultViolation = tagSchemaOps.validateFieldDefault(fieldName, spec);
        if (defaultViolation) {
          throw new tagSchemaOps.InvalidFieldDefaultError(fieldName, defaultViolation.message);
        }
      }
    }

    // Persist the record + reconcile the indexed-field lifecycle AND the
    // gap #3 reference-link backfill atomically, in ONE transaction (round-4
    // review NIT 4). If declareField throws (e.g. a cross-tag type mismatch
    // only detectable once the existing declarer set is consulted) OR the
    // backfill walk throws, the whole write rolls back — the schema never
    // ends up claiming an index that doesn't exist (vault#478), and never
    // persists a `reference` declaration whose links silently failed to
    // build (a partial-state 500 whose retry, post-BLOCKER-2, would re-fire
    // and heal — but atomic avoids the partial state in the first place).
    let result: tagSchemaOps.TagRecord;
    try {
      result = this.transaction(() => {
        if (opts?.onlyNew) tagSchemaOps.assertNameFree(this.db, tag);
        if (opts?.newFields) assertFieldsNew(this.db, tag, opts.newFields);
        const record = tagSchemaOps.upsertTagRecord(this.db, tag, opts?.newFields ? { ...patch, fields: { ...tagSchemaOps.getTagRecord(this.db, tag)!.fields, ...patch.fields } } : patch);

        if (patch.fields !== undefined && !isBuiltinType(tag)) {
          // Release first (0.9.2 ceiling): a write that swaps one indexed
          // field for another frees its column before the new one is counted
          // against INDEXED_FIELD_LIMIT. The two sets are disjoint, so the
          // order changes nothing else; a refusal rolls both back.
          for (const fieldName of priorIndexed) {
            if (!nextIndexed.has(fieldName)) {
              indexedFieldOps.releaseField(this.db, fieldName, tag);
            }
          }
          // Count the write's new indexed fields together, before any column
          // is added and after its releases (so `got` is what the vault would
          // hold without the new fields; the import retry relies on that).
          indexedFieldOps.assertIndexedFieldRoom(this.db, nextIndexed);
          for (const fieldName of nextIndexed) {
            const spec = nextFields![fieldName]!;
            // Type already validated above; non-null assertion is safe here.
            const mapped = indexedFieldOps.mapFieldType(spec.type)!;
            indexedFieldOps.declareField(this.db, fieldName, mapped, tag);
          }
        }

        // Gap #3 backfill — INSIDE the transaction. Bust the in-memory
        // caches FIRST (round-4 review NIT 6): the walk's
        // `resolveNoteSchemas` must see the just-persisted reference
        // declaration, and `getTagDescendants` must see the post-write
        // hierarchy — including the `_default` universal-parent gate a
        // first-time `_default` row flips (which used to be busted only
        // AFTER the backfill call). Nulling a cache inside the txn is safe:
        // it only forces a rebuild from the current in-txn DB state; the
        // `finally` below re-nulls so a rollback can't strand the rebuild.
        if (referenceFieldNames.size > 0) {
          this._tagHierarchy = null;
          this._schemaConfig = null;
          this.backfillReferenceFieldLinks(tag, referenceFieldNames);
        }
        return record;
      });
    } finally {
      // Invalidate whatever this write (or the backfill's mid-txn cache
      // rebuild) may have touched — on BOTH the commit and the rollback
      // path. `parent_names` drives query expansion + (vault#270) schema
      // inheritance; `fields` drives schema validation; a first-time
      // `_default` row flips the universal-parent gate; and the backfill
      // above re-caches mid-transaction state a rollback must not keep.
      if (
        patch.parent_names !== undefined ||
        patch.fields !== undefined ||
        patch.max_versions !== undefined ||
        tag === "_default" ||
        referenceFieldNames.size > 0
      ) {
        this._tagHierarchy = null;
        this._schemaConfig = null;
      }
    }

    // Tag-mutation event for the git-mirror and any other downstream
    // consumer. Fire "upserted" on every successful tag-record write —
    // schema/relationship/parent-name mutations all alter the sidecar
    // contents the mirror persists. (Success path only — a thrown/rolled-back
    // write never reaches here.)
    this.hooks.dispatchTag("upserted", tag, this);
    if (patch.max_versions === undefined) return result;
    // A cap deletes nothing here: say what the next writes and `compactHistory` will trim. Taking one off counts too: a
    // parent's smaller cap may now hold.
    const over = recordsOverHistoryCap(this.db, this.historyPolicy, this.getSchemaConfig().historyCaps, {
      typeNames: getTagDescendants(this.getTagHierarchy(), tag),
    });
    return { ...result, over_limit: { records: over.length, versions: over.reduce((n, r) => n + r.over, 0) } };
  }

  /**
   * Conformance check (vault#283) — count how many EXISTING notes carrying
   * `tag` (descendants included) would violate the PROPOSED field spec, so a
   * tightening edit (strict / required / narrowed enum / changed type) can
   * warn the operator BEFORE save. Pure read — no mutation. See
   * core/src/conformance.ts.
   */
  async countTagConformance(
    tag: string,
    proposedFields: Record<string, tagSchemaOps.TagFieldSchema>,
    opts?: { sampleLimit?: number; visible?: (note: Note) => boolean },
  ): Promise<ConformanceReport> {
    return countConformanceViolations(this.db, tag, proposedFields, opts);
  }

  // ---- Batch Wikilink Sync ----

  /**
   * Create a note without triggering wikilink sync.
   * Use this during bulk imports, then call syncAllWikilinks() after.
   *
   * Does **not** invalidate the `_tags/*` config cache — importers writing
   * tag-hierarchy notes through this path must call `rebuildConfigCaches()`
   * once the import is done. (Default importers follow `createNoteRaw` with
   * `syncAllWikilinks`, so adding the cache rebuild there is the natural
   * place.)
   */
  async createNoteRaw(content: string, opts: { id?: string; path?: string; tags?: string[]; metadata?: Record<string, unknown>; created_at?: string; extension?: string; skillAuthority: SkillAuthority }): Promise<Note> {
    if (!allowsSkillWrite(opts?.skillAuthority)) {
      refuseSkillWrite({ tags: opts?.tags }, false, skillTypeNames(this.db));
      refuseAppletWrite({ tags: opts?.tags }, false);
    }
    // Same pre-write `date`-field normalization as createNote
    // (vault#date-field-type) — the legacy Obsidian importer (obsidian.ts)
    // funnels through this path and bypasses createNote's copy otherwise.
    // COPY-ON-WRITE (round 2) — see normalizeDateFields's doc comment.
    if (opts?.metadata) {
      const normalized = normalizeDateFields(this.getSchemaConfig(), { tags: opts.tags, metadata: opts.metadata });
      if (normalized !== opts.metadata) opts = { ...opts, metadata: normalized };
    }
    return this.transaction(() => {
      const created = noteOps.createNote(this.db, content, opts);
      this.assertRecreateKeepsHistory(created.id, opts);
      refreshCompactState(this.db, created.id);
      return created;
    });
  }

  /**
   * Drop the config caches unconditionally. Used by bulk-import paths that
   * skip per-note invalidation for throughput, and by importers that
   * directly mutate `tags` / `tags.fields` outside the singleton write
   * methods.
   */
  rebuildConfigCaches(): void {
    this._tagHierarchy = null;
    this._schemaConfig = null;
  }

  /**
   * Sync wikilinks for all notes in the vault.
   * Efficient for bulk imports — call once after importing all notes.
   *
   * `opts.checkpoint` is awaited every {@link SYNC_ALL_WIKILINKS_CHECKPOINT}
   * notes (the cloud import passes one so its writes commit in chunks; see
   * ImportEngineOptions.checkpoint). Nothing else may write notes on this
   * database until the returned promise settles.
   */
  async syncAllWikilinks(opts?: { checkpoint?: () => Promise<void> }): Promise<{ synced: number; totalAdded: number; totalRemoved: number }> {
    let synced = 0;
    let totalAdded = 0;
    let totalRemoved = 0;

    // One H1-title index for the whole pass: this loop writes only link rows,
    // so titles can't change under it (see withTitleIndex). It also hands us
    // every note's id and content, so the notes are read once, not twice.
    await noteOps.withTitleIndexAsync(this.db, async (rows) => {
      let sinceCheckpoint = 0;
      for (const note of rows) {
        if (opts?.checkpoint && ++sinceCheckpoint >= SYNC_ALL_WIKILINKS_CHECKPOINT) {
          sinceCheckpoint = 0;
          await opts.checkpoint();
        }
        if (!note.content) continue;
        const result = syncWikilinks(this.db, note.id, note.content);
        if (result.added > 0 || result.removed > 0) {
          synced++;
          totalAdded += result.added;
          totalRemoved += result.removed;
        }
      }
    });

    return { synced, totalAdded, totalRemoved };
  }

  // ---- Attachments ----

  async addAttachment(noteId: string, filePath: string, mimeType: string, metadata: Record<string, unknown> | undefined, opts: { skillAuthority: SkillAuthority; standing?: BuiltinWriteStanding }): Promise<Attachment> {
    this.assertSkillAuthorityForNote(noteId, opts?.skillAuthority, "add an attachment to a skill");
    this.assertAppletAuthorityForNote(noteId, opts?.skillAuthority, "add an attachment to an applet", opts?.standing);
    const id = noteOps.generateId();
    const now = new Date().toISOString();
    const metadataJson = metadata ? JSON.stringify(metadata) : "{}";
    this.db.prepare(
      "INSERT INTO attachments (id, note_id, path, mime_type, metadata, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(id, noteId, filePath, mimeType, metadataJson, now);

    const attachment: Attachment = { id, noteId, path: filePath, mimeType, metadata, createdAt: now };
    this.hooks.dispatchAttachment("created", attachment, this);
    return attachment;
  }

  async getAttachments(noteId: string): Promise<Attachment[]> {
    const rows = this.db.prepare(
      "SELECT * FROM attachments WHERE note_id = ? ORDER BY created_at",
    ).all(noteId) as { id: string; note_id: string; path: string; mime_type: string; metadata: string | null; created_at: string }[];

    return rows.map((r) => {
      let metadata: Record<string, unknown> | undefined;
      if (r.metadata && r.metadata !== "{}") {
        try { metadata = JSON.parse(r.metadata); } catch {}
      }
      return {
        id: r.id,
        noteId: r.note_id,
        path: r.path,
        mimeType: r.mime_type,
        metadata,
        createdAt: r.created_at,
      };
    });
  }

  async deleteAttachment(
    noteId: string,
    attachmentId: string,
    opts: { skillAuthority: SkillAuthority; standing?: BuiltinWriteStanding },
  ): Promise<{ deleted: boolean; path: string | null; orphaned: boolean }> {
    this.assertSkillAuthorityForNote(noteId, opts?.skillAuthority, "remove an attachment from a skill");
    this.assertAppletAuthorityForNote(noteId, opts?.skillAuthority, "remove an attachment from an applet", opts?.standing, "remove");
    // Scope by noteId so a token authorized for note A can't delete note B's attachments.
    const row = this.db.prepare(
      "SELECT path FROM attachments WHERE id = ? AND note_id = ?",
    ).get(attachmentId, noteId) as { path: string } | null;
    if (!row) return { deleted: false, path: null, orphaned: false };

    this.db.prepare("DELETE FROM attachments WHERE id = ? AND note_id = ?").run(attachmentId, noteId);

    // Orphan check: caller uses this to decide whether to unlink the file on disk.
    const other = this.db.prepare(
      `SELECT 1 FROM attachments WHERE path = ? AND ${HOLDS_FILE} LIMIT 1`,
    ).get(row.path);

    // Post-delete event for downstream consumers (e.g. the git-mirror's
    // sweep of `.parachute/attachments/<id>/...`). Payload is the
    // DeletedAttachmentRef — the row is gone, so we pass only id /
    // note_id / path.
    this.hooks.dispatchAttachment(
      "deleted",
      { id: attachmentId, noteId, path: row.path },
      this,
    );
    // T-684 0.2: the file goes with its last row (the door's releaseAttachmentFile; was an unlink in the REST route).
    if (!other) afterCommit(this.db, () => this.releaseUnreferencedAttachmentFiles([row.path]));

    // T-701 C6: a derived row (e.g. `<audio>.transcript.json`, `metadata.transcript_of`) goes with its source.
    const derived = this.db.prepare(
      "SELECT id FROM attachments WHERE note_id = ? AND json_valid(metadata) AND json_extract(metadata, '$.role') = 'transcript-segments' AND json_extract(metadata, '$.transcript_of') = ?",
    ).all(noteId, attachmentId) as { id: string }[];
    for (const d of derived) await this.deleteAttachment(noteId, d.id, opts);

    return { deleted: true, path: row.path, orphaned: !other };
  }

  async getAttachment(attachmentId: string): Promise<Attachment | null> {
    const row = this.db.prepare(
      "SELECT * FROM attachments WHERE id = ?",
    ).get(attachmentId) as { id: string; note_id: string; path: string; mime_type: string; metadata: string | null; created_at: string } | null;
    if (!row) return null;
    let metadata: Record<string, unknown> | undefined;
    if (row.metadata && row.metadata !== "{}") {
      try { metadata = JSON.parse(row.metadata); } catch {}
    }
    return {
      id: row.id,
      noteId: row.note_id,
      path: row.path,
      mimeType: row.mime_type,
      metadata,
      createdAt: row.created_at,
    };
  }

  /**
   * Reverse-lookup: every attachment row whose `path` column equals the given
   * vault-internal relative path (`<date>/<filename>`). A single on-disk asset
   * can be referenced by more than one attachment row (the orphan check in
   * `deleteAttachment` accounts for that), so this returns an array. Used by
   * the raw `/api/storage/<date>/<file>` byte-serve path to map a requested
   * file back to its owning note(s) for tag-scope enforcement — without this,
   * a tag-scoped token could fetch an out-of-scope note's attachment bytes
   * directly by path (the path-secrecy-only bypass; see the C0 adversarial
   * audit finding).
   */
  async getAttachmentsByPath(path: string): Promise<Attachment[]> {
    const rows = this.db.prepare(
      "SELECT * FROM attachments WHERE path = ? ORDER BY created_at",
    ).all(path) as { id: string; note_id: string; path: string; mime_type: string; metadata: string | null; created_at: string }[];

    return rows.map((r) => {
      let metadata: Record<string, unknown> | undefined;
      if (r.metadata && r.metadata !== "{}") {
        try { metadata = JSON.parse(r.metadata); } catch {}
      }
      return {
        id: r.id,
        noteId: r.note_id,
        path: r.path,
        mimeType: r.mime_type,
        metadata,
        createdAt: r.created_at,
      };
    });
  }

  /**
   * Replace the attachment's metadata JSON blob. The caller passes the full
   * merged object — this is a set, not a patch, so partial-field updates
   * don't silently drop other keys.
   */
  async setAttachmentMetadata(attachmentId: string, metadata: Record<string, unknown>, opts: { skillAuthority: SkillAuthority; standing?: BuiltinWriteStanding }): Promise<void> {
    if (!allowsSkillWrite(opts?.skillAuthority)) {
      const owner = this.db.prepare("SELECT note_id FROM attachments WHERE id = ?").get(attachmentId) as { note_id: string } | null;
      if (owner) {
        this.assertSkillAuthorityForNote(owner.note_id, opts?.skillAuthority, "change a skill's attachment");
        this.assertAppletAuthorityForNote(owner.note_id, opts?.skillAuthority, "change an applet's attachment", opts?.standing);
      }
    }
    const json = JSON.stringify(metadata);
    this.db.prepare("UPDATE attachments SET metadata = ? WHERE id = ?").run(json, attachmentId);
  }

  /**
   * Return attachments whose metadata.transcribe_status matches the given
   * status, oldest first (FIFO). Used by the transcription worker to drain
   * the queue. `status = "pending"` is the queue; `"failed"` feeds a retry
   * sweep; `"done"` is only useful for tests and diagnostics.
   */
  async listAttachmentsByTranscribeStatus(
    status: "pending" | "failed" | "done",
    limit = 50,
  ): Promise<Attachment[]> {
    const rows = this.db.prepare(
      `SELECT * FROM attachments
       WHERE json_extract(metadata, '$.transcribe_status') = ?
       ORDER BY created_at ASC
       LIMIT ?`,
    ).all(status, limit) as { id: string; note_id: string; path: string; mime_type: string; metadata: string | null; created_at: string }[];

    return rows.map((r) => {
      let metadata: Record<string, unknown> | undefined;
      if (r.metadata && r.metadata !== "{}") {
        try { metadata = JSON.parse(r.metadata); } catch {}
      }
      return {
        id: r.id,
        noteId: r.note_id,
        path: r.path,
        mimeType: r.mime_type,
        metadata,
        createdAt: r.created_at,
      };
    });
  }
}

/**
 * An attachment row that still holds its file: not one whose bytes audio retention already let go
 * (`metadata.file_released`, T-684), which stays only so its transcript is addressable.
 */
const HOLDS_FILE = "(CASE WHEN json_valid(metadata) THEN COALESCE(json_extract(metadata, '$.file_released'), 0) ELSE 0 END) != 1";

/** @deprecated Renamed to `BunSqliteStore` to make the runtime split explicit. Kept as an alias for backward compatibility. */
export const SqliteStore = BunSqliteStore;
/** @deprecated Renamed to `BunSqliteStore`. */
export type SqliteStore = BunSqliteStore;

const MUTATING_UPDATE_KEYS = ["content", "append", "prepend", "path", "extension", "metadata", "created_at", "state_transition"] as const;
function willWriteNoteRow(u: Parameters<Store["updateNote"]>[1]): boolean {
  for (const key of MUTATING_UPDATE_KEYS) if (u[key] !== undefined) return true;
  return u.skipUpdatedAt !== true;
}
function historyOpFor(u: Parameters<Store["updateNote"]>[1]): HistoryOp {
  if (typeof u.historyOp === "string") return u.historyOp;
  if (u.append !== undefined) return "append";
  if (u.prepend !== undefined) return "prepend";
  return "update";
}
export { HistoryNotFoundError, HistoryOverflowError, HistoryUnrecoverableError, DEFAULT_HISTORY_POLICY, VERSION_MAX_BYTES };
export type { HistoryPolicy, HistoryOp, VersionRow, CompactResult, CompactSummary };

/**
 * T-797 M3: of the types and plain tags a deleted record's delete version kept, what a restore gives back: a type that
 * is still a type (or a built-in), a plain tag as a plain tag, or as a type if it was made one since. A type deleted
 * or made a plain tag since is left off (`left`), never made again by the restore.
 */
export function restorableMembership(
  db: Database,
  kept: { types: string[]; tags: string[] } | null,
): { types: string[]; tags: string[]; left: string[]; kept: boolean } {
  if (!kept) return { types: [], tags: [], left: [], kept: false };
  const isType = (n: string) => isBuiltinType(n) || !!db.prepare("SELECT 1 FROM types WHERE name = ?").get(n);
  const types: string[] = [];
  const tags: string[] = [];
  const left: string[] = [];
  for (const t of kept.types) (isType(t) ? types : left).push(t);
  for (const t of kept.tags) (isType(t) ? types : tags).push(t);
  return { types: [...new Set(types)], tags: [...new Set(tags)], left, kept: true };
}
