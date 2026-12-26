/**
 * Shared snapshot builder & ids-only seeding for live subscriptions
 * (T-700 Pass 2 PR K-4).
 *
 * Implements the three live-start paths once for BOTH doors (Box & Cloud):
 *   1. Whole-vault `snapshot=none`: reads NOTHING from SQLite and returns
 *      `[SNAPSHOT_NONE_FRAME]` immediately.
 *   2. Narrowed (tag-scoped or skills-pinned) `snapshot=none`: seeds `heldIds`
 *      via a lightweight ids-only SQL query (`listMatchingNoteIds`) without
 *      reading note bodies or hydrating `Note` rows, and returns
 *      `[SNAPSHOT_NONE_FRAME]`. Cloud can also call {@link seedHeldNoteIds}
 *      directly on Durable Object hibernation wake.
 *   3. `snapshot=full` (default): caps matching records at
 *      {@link MAX_FULL_SNAPSHOT_RECORDS} (5,000, configurable for tests) so
 *      neither a Box nor a Cloud Durable Object ever OOMs on a huge vault;
 *      when more matching records exist, the final frame ends with
 *      `{ ..., done: true, truncated: true }`.
 */

import type { Note, QueryOpts, Store } from "../types.js";
import { buildLiveMatcher, type LiveMatcher } from "../live-match.js";
import { listMatchingNoteIds as listMatchingNoteIdsSql, toNoteIndex, type NoteIdVisibility } from "../notes.js";
import { skillTypeNames } from "../skills.js";
import { skillsHiddenForPin } from "../skills-rev.js";
import { stripTagHash } from "../tag-hierarchy.js";
import type { PrivateTagsHost } from "../rest/host.js";
import {
  expandTokenTagScope,
  filterNotesByVisibility,
  scopeDeniesAll,
  scopeFolders,
  scopeQueryTags,
  scrubNotesTagsByScope,
  tagDeniedByPrivateTags,
  tagVisibleInScope,
} from "../rest/scope.js";
import {
  buildSnapshotFrames,
  MAX_FULL_SNAPSHOT_RECORDS,
  SNAPSHOT_NONE_FRAME,
} from "./query.js";

/**
 * Translate `(tagScopeAllowed, tagScopeRaw, skillsPin)` into a SQL visibility
 * filter (`tagFilter` / `excludeTags` over `record_names`) that matches
 * `noteVisibleWithSkillsPin` without loading note bodies.
 */
export function buildVisibilitySqlFilter(
  db: Store["db"],
  tagScopeAllowed: Set<string> | null,
  tagScopeRaw: string[] | null,
  skillsPin?: string | null,
): NoteIdVisibility | undefined {
  const hideSkills = Boolean(skillsPin && skillsHiddenForPin(db, skillsPin));
  if (tagScopeRaw === null && !hideSkills) return undefined;

  if (tagScopeRaw !== null && scopeDeniesAll(tagScopeAllowed)) {
    return { tagFilter: [], excludeTags: [] };
  }

  const skillTypes = hideSkills ? skillTypeNames(db) : null;
  const rows = db
    .prepare("SELECT DISTINCT name AS tag_name FROM record_names")
    .all() as { tag_name: string }[];

  const admits: string[] = [];
  const denies: string[] = [];
  for (const { tag_name: t } of rows) {
    if (tagScopeRaw !== null && tagVisibleInScope(t, tagScopeAllowed, tagScopeRaw)) {
      admits.push(t);
    }
    const deniedPrivate = tagScopeRaw !== null && tagDeniedByPrivateTags(t, tagScopeAllowed);
    const deniedSkill = skillTypes !== null && skillTypes.has(stripTagHash(t).toLowerCase());
    if (deniedPrivate || deniedSkill) {
      denies.push(t);
    }
  }

  const folders = scopeFolders(tagScopeAllowed);
  return {
    ...(tagScopeRaw !== null ? { tagFilter: admits } : {}),
    ...(denies.length > 0 ? { excludeTags: denies } : {}),
    ...(folders ? { folders } : {}),
  };
}

export interface SeedHeldNoteIdsArgs {
  /** Expanded tag-scope allowlist (from `expandTokenTagScope`). Null when unscoped. */
  tagScopeAllowed: Set<string> | null;
  /** Raw root-tag allowlist. Null when unscoped. */
  tagScopeRaw: string[] | null;
  /** Token `permissions.skills_pin`, when pinned. */
  skillsPin?: string | null;
  /** Optional cap (e.g. `maxRecords + 1` for truncated full snapshots). Omit for all matching IDs. */
  limit?: number;
}

/**
 * Seed the set of matching visible note IDs using an ids-only SQL query (no
 * note bodies read, no `Note` hydration). Safe to call both on initial
 * `snapshot=none` subscribe and on Parachute Cloud DO hibernation wake.
 */
export async function seedHeldNoteIds(
  store: Store,
  scopedOpts: QueryOpts,
  args: SeedHeldNoteIdsArgs,
): Promise<string[]> {
  const visibility = buildVisibilitySqlFilter(
    store.db,
    args.tagScopeAllowed,
    args.tagScopeRaw,
    args.skillsPin,
  );
  if (visibility?.tagFilter !== undefined && visibility.tagFilter.length === 0) {
    return [];
  }
  const queryOpts: QueryOpts = {
    ...scopedOpts,
    limit: args.limit,
    offset: undefined,
  };
  if (typeof store.listMatchingNoteIds === "function") {
    return store.listMatchingNoteIds(queryOpts, visibility);
  }
  // Fallback for minimal Store doubles that expose `db` + `expandTags` without `listMatchingNoteIds`.
  const expanded = await expandQueryTagsForIds(store, queryOpts);
  return listMatchingNoteIdsSql(store.db, expanded, visibility);
}

async function expandQueryTagsForIds(store: Store, opts: QueryOpts): Promise<QueryOpts> {
  let next = opts;
  if (opts.tags && opts.tags.length > 0) {
    const bare = opts.tags.map(stripTagHash).filter((t) => t !== "");
    const sets: string[][] = [];
    for (const t of bare) {
      const set = await store.expandTags([t], opts.expand);
      set.add(t);
      sets.push([...set]);
    }
    next = { ...next, tags: bare, _tagsExpanded: sets } as QueryOpts;
  }
  if (opts.excludeTags && opts.excludeTags.length > 0) {
    next = { ...next, excludeTags: opts.excludeTags.map(stripTagHash).filter((t) => t !== "") };
  }
  return next;
}

export interface PrepareLiveSubscriptionArgs {
  store: Store;
  queryOpts: QueryOpts;
  includeContent: boolean;
  snapshotNone: boolean;
  tagScopeRaw: string[] | null;
  /** The folders of the token's grant, null for none (S15). Required: a door that forgets them doesn't compile. */
  scopedPaths: readonly string[] | null;
  skillsPin?: string | null;
  /** Host `private_tags` provider or explicit list (same contract as `expandTokenTagScope`). */
  privateTags: PrivateTagsHost | readonly string[];
  /** Override {@link MAX_FULL_SNAPSHOT_RECORDS} (5,000) for tests. */
  maxFullSnapshotRecords?: number;
}

export interface PreparedLiveSubscription {
  readonly matcher: LiveMatcher;
  readonly tagScopeAllowed: Set<string> | null;
  readonly frames: string[];
  readonly heldIds: string[];
  readonly lean: boolean;
  readonly truncated: boolean;
}

/**
 * Prepare a live subscription after auth succeeds:
 *   - expand tag scope + neutralize out-of-scope query tags (`scopeQueryTags`)
 *   - build the frozen `LiveMatcher`
 *   - execute the right initial read path:
 *       * `snapshot=none` + whole-vault → zero SQLite note reads
 *       * `snapshot=none` + narrowed → ids-only seeding (`seedHeldNoteIds`)
 *       * `snapshot=full` → capped at `maxFullSnapshotRecords` (default 5,000)
 *         with `{ ..., done: true, truncated: true }` when more matching records exist
 */
export async function prepareLiveSubscription(
  args: PrepareLiveSubscriptionArgs,
): Promise<PreparedLiveSubscription> {
  const {
    store,
    queryOpts,
    includeContent,
    snapshotNone,
    tagScopeRaw,
    scopedPaths,
    privateTags,
  } = args;
  const skillsPin = args.skillsPin ?? null;
  const lean = !includeContent;

  const tagScopeAllowed = await expandTokenTagScope(store, tagScopeRaw, scopedPaths, privateTags);
  const scopedOpts = scopeQueryTags(queryOpts, tagScopeAllowed, tagScopeRaw);
  const matcher = await buildLiveMatcher(store, scopedOpts);
  const holdsIds = tagScopeRaw !== null || Boolean(skillsPin);

  if (snapshotNone) {
    if (!holdsIds) {
      return {
        matcher,
        tagScopeAllowed,
        frames: [SNAPSHOT_NONE_FRAME],
        heldIds: [],
        lean,
        truncated: false,
      };
    }
    const heldIds = await seedHeldNoteIds(store, scopedOpts, {
      tagScopeAllowed,
      tagScopeRaw,
      skillsPin,
    });
    return {
      matcher,
      tagScopeAllowed,
      frames: [SNAPSHOT_NONE_FRAME],
      heldIds,
      lean,
      truncated: false,
    };
  }

  const rawMax = args.maxFullSnapshotRecords ?? MAX_FULL_SNAPSHOT_RECORDS;
  const maxRecords = Math.max(0, Math.min(Math.floor(rawMax), Number.MAX_SAFE_INTEGER - 1));
  const probeLimit = maxRecords + 1;

  let snapshotNotes: Note[];
  let truncated = false;

  if (holdsIds) {
    const ids = await seedHeldNoteIds(store, scopedOpts, {
      tagScopeAllowed,
      tagScopeRaw,
      skillsPin,
      limit: probeLimit,
    });
    truncated = ids.length > maxRecords;
    const pageIds = truncated ? ids.slice(0, maxRecords) : ids;
    if (pageIds.length === 0) {
      snapshotNotes = [];
    } else {
      const fetched = await store.getNotes(pageIds);
      const byId = new Map(fetched.map((n) => [n.id, n]));
      const ordered = pageIds
        .map((id) => byId.get(id))
        .filter((n): n is Note => n !== undefined);
      snapshotNotes = filterNotesByVisibility(
        store.db,
        ordered,
        tagScopeAllowed,
        tagScopeRaw,
        skillsPin,
      );
    }
  } else {
    const raw = await store.queryNotes({
      ...scopedOpts,
      limit: probeLimit,
      offset: undefined,
    });
    truncated = raw.length > maxRecords;
    snapshotNotes = truncated ? raw.slice(0, maxRecords) : raw;
  }

  const projected = lean
    ? scrubNotesTagsByScope(snapshotNotes.map(toNoteIndex), tagScopeAllowed, tagScopeRaw)
    : scrubNotesTagsByScope(snapshotNotes, tagScopeAllowed, tagScopeRaw);

  const frames = buildSnapshotFrames(projected, { maxRecords, truncated });

  return {
    matcher,
    tagScopeAllowed,
    frames,
    heldIds: holdsIds ? snapshotNotes.map((n) => n.id) : [],
    lean,
    truncated,
  };
}
