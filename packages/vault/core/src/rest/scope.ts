/**
 * Tag-scope enforcement for tag-scoped tokens (docs/contracts/tag-scoped-tokens.md).
 *
 * Portable: moved from `packages/vault/src/tag-scope.ts` in T-700 Pass 2 K-1a. The vault's `private_tags`
 * come from a `PrivateTagsHost` callback instead of `config.ts` file reads, so this module has no Node/Bun
 * imports and runs the same on the box (Bun) and Parachute Cloud (`workerd`). The box wrapper in
 * `packages/vault/src/tag-scope.ts` supplies the vault.yaml reader.
 *
 * A token's `scoped_tags` allowlist narrows its effective access to notes
 * carrying one of the allowlisted tags or a sub-tag thereof. The expansion
 * to descendants happens via the per-vault `_tags/<name>` config-note
 * hierarchy (see core/src/tag-hierarchy.ts).
 *
 * Auth check pseudocode (from docs/contracts/tag-scoped-tokens.md):
 *
 *   if (!hasScope(token, ...)) return forbidden();
 *   if (token.scoped_tags === null) return ok();   // unscoped
 *   const noteTags = note.tags;                     // hierarchy-aware
 *   if (noteTags.some(t => allowlist.includes(rootOf(t)))) return ok();
 *   return forbidden();
 *
 * This module returns the *expanded* allowlist (root + descendants), so
 * call-sites just intersect with the note's actual tag set — no per-tag
 * `rootOf` walk is needed at the boundary.
 */

import type { Store, Note } from "../types.js";
import type { NoteVisible } from "../notes.js";
import type { TagFieldViolation } from "../tag-schemas.js";
import { ParentCycleError } from "../tag-schemas.js";
import { IndexedFieldError, IndexedFieldLimitError } from "../indexed-fields.js";
import { DEFAULT_TAG_NAME, getTagExpansion, stripTagHash, type TagHierarchy } from "../tag-hierarchy.js";
import { isSkillTypeName } from "../skills.js";
import { BUILTINS, LEGACY_SCOPE_ALIASES, OLD_PLAIN_PLATFORM_NAMES } from "../builtin-types.js";
import { noteHiddenBySkillsPin, skillsHiddenForPin, skillTypeNamesInUse } from "../skills-rev.js";
import type { PrivateTagsHost } from "./host.js";
import { json } from "./json.js";
import { foldersParam, foldersProblem, inFolders, inFoldersSql } from "../folders.js";

/** Underlying SQLite handle type derived from `Store` without importing `bun:sqlite`. */
type ScopeDb = Store["db"];

/** Generic replacement for a redacted out-of-scope tag name — never the real name. */
const OUT_OF_SCOPE_LABEL = "(outside your token's tag scope)";

/**
 * The expanded allowlist for a tag-scoped token, carrying the vault's
 * private-tag deny side (vault#766) alongside it.
 *
 * It IS a `Set<string>` of allowed tags (root + descendants), so every
 * existing `allowed.has(t)` call site is unchanged. The deny side rides on
 * the same object so that every read path, which already threads `allowed`
 * into `noteWithinTagScope` / `filterNotesByTagScope`, enforces private tags
 * without per-path patches.
 *
 * `privateTags` is the vault's `private_tags` expanded through descendants,
 * MINUS anything the token's own allowlist covers. So naming a private tag
 * (or one of its ancestors) in `scoped_tags` is the only way a scoped token
 * sees it. `privateRoots` is the raw `private_tags` list for the string-form
 * sub-tag fallback (`capture/voice` with no declared hierarchy).
 */
export class TagScopeSet extends Set<string> {
  privateTags: Set<string> = new Set();
  privateRoots: string[] = [];
  /** The token's raw `scoped_tags`: a tag equal to or under one is never private to it. */
  scopedRoots: string[] = [];
  /**
   * Fail-closed marker (vault#766 retro-review): the vault's `private_tags`
   * could not be determined (key present but unparseable, vault.yaml
   * unreadable, or the store isn't bound to a vault name). The set is then
   * EMPTY and every predicate here denies: the scoped token sees no notes,
   * no tags, an all-zero map, and cannot write. Unscoped tokens never get a
   * TagScopeSet, so they are unaffected.
   */
  denyAll = false;
  /**
   * The folders a grant holds the token to (S15; core/src/folders.ts), beside its types: a record must carry one of the
   * types AND be in one of these. Null: anywhere. They ride on this object for the same reason the private tags do:
   * every read path already threads it into the one check.
   */
  paths: readonly string[] | null = null;
}

/** The folders `allowed` holds its token to; null when it may be anywhere. */
export function scopeFolders(allowed: Set<string> | null): readonly string[] | null {
  return allowed instanceof TagScopeSet ? allowed.paths : null;
}

/** Outcome of resolving a vault's private tags for enforcement. */
export type PrivateTagsResolution = { ok: true; tags: string[] } | { ok: false; reason: string };

const warnedFailClosed = new Set<string>();
function warnFailClosed(vault: string, reason: string): void {
  const key = `${vault}\u0000${reason}`;
  if (warnedFailClosed.has(key)) return;
  if (warnedFailClosed.size >= 1000) warnedFailClosed.clear();
  warnedFailClosed.add(key);
  console.warn(
    `[vault] private_tags for vault "${vault}" could not be read (${reason}); ` +
      `failing CLOSED: tag-scoped tokens see no notes in this vault until vault.yaml is fixed. Unscoped tokens are unaffected.`,
  );
}

/**
 * Build the effective tag-allowlist for a token: union of `{root} ∪
 * descendants(root)` for each root in `scoped_tags`. Returns null when the
 * token is unscoped (no enforcement needed). An empty array also returns
 * null — defensive parity with the token-store parser, which collapses
 * `[]` to null.
 *
 * `hostOrPrivateTags` is a `PrivateTagsHost` (the vault's configured
 * `private_tags`, vault#766) or an explicit list (tests, stores not opened
 * via `getVaultStore`). Required: the box wrapper in `src/tag-scope.ts`
 * supplies the vault.yaml reader.
 *
 * `scoped_paths`: the grant's folders beside its types (S15), null for none. Required, so a caller can't leave them out
 * by not knowing of them.
 */
function expandLegacyScopeAliases(names: readonly string[], opts?: { expandParachuteRoot?: boolean; ownType?: (name: string) => boolean }): string[] {
  const out = new Set<string>();
  for (const raw of names) {
    out.add(raw);
    const alias = LEGACY_SCOPE_ALIASES[raw];
    // A plain old word (`view`, `skill`…) meant Parachute's records only where the vault had no type of its own by
    // that name; where it has one, a key scoped to it reaches that type's records, not Parachute's.
    if (alias && !(raw in OLD_PLAIN_PLATFORM_NAMES && opts?.ownType?.(raw))) out.add(alias);
    if (opts?.expandParachuteRoot && raw === "parachute") {
      for (const b of BUILTINS) out.add(b.type);
    }
  }
  return [...out];
}

function isPrivateTagsHost(value: unknown): value is PrivateTagsHost {
  return value !== null && typeof value === "object" && !Array.isArray(value) && typeof (value as PrivateTagsHost).privateTags === "function";
}

function resolvePrivInput(hostOrPrivateTags: PrivateTagsHost | readonly string[]): readonly string[] | null {
  if (Array.isArray(hostOrPrivateTags)) return hostOrPrivateTags;
  if (isPrivateTagsHost(hostOrPrivateTags)) {
    const res = resolvePrivateTags(hostOrPrivateTags);
    return res.ok ? res.tags : null;
  }
  // Untyped callers only: no host and no list means private tags are unknown, so fail closed.
  warnFailClosed("(unknown)", "no private_tags host or list was given");
  return null;
}

export async function expandTokenTagScope(
  store: Store,
  scoped_tags: string[] | null,
  scoped_paths: readonly string[] | null,
  hostOrPrivateTags: PrivateTagsHost | readonly string[],
): Promise<TagScopeSet | null> {
  if (!foldersFit(scoped_tags, scoped_paths)) return null;
  const priv = resolvePrivInput(hostOrPrivateTags);
  if (priv === null) return deniedScope(scoped_paths);
  const ownType = (name: string) => store.db.prepare("SELECT 1 FROM types WHERE name = ?").get(name) != null;
  const aliasedScoped = expandLegacyScopeAliases(scoped_tags, { ownType });
  const aliasedPriv = expandLegacyScopeAliases(priv, { expandParachuteRoot: true });
  return buildScope(
    aliasedScoped,
    aliasedPriv,
    await store.expandTagsWithDescendants(aliasedScoped),
    aliasedPriv.length > 0 ? await store.expandTagsWithDescendants(aliasedPriv) : new Set(),
    store.getTagHierarchy(),
    scoped_paths,
  );
}

/** Synchronous twin of {@link expandTokenTagScope} (subscriptions, link-scope healing). */
export function expandTokenTagScopeNow(
  store: Store,
  scoped_tags: string[] | null,
  scoped_paths: readonly string[] | null,
  hostOrPrivateTags: PrivateTagsHost | readonly string[],
): TagScopeSet | null {
  if (!foldersFit(scoped_tags, scoped_paths)) return null;
  const priv = resolvePrivInput(hostOrPrivateTags);
  if (priv === null) return deniedScope(scoped_paths);
  const ownType = (name: string) => store.db.prepare("SELECT 1 FROM types WHERE name = ?").get(name) != null;
  const aliasedScoped = expandLegacyScopeAliases(scoped_tags, { ownType });
  const aliasedPriv = expandLegacyScopeAliases(priv, { expandParachuteRoot: true });
  const hierarchy = store.getTagHierarchy();
  const expand = (tags: readonly string[]) => {
    const out = new Set<string>();
    for (const t of tags) for (const x of getTagExpansion(hierarchy, t, "subtypes")) out.add(x);
    return out;
  };
  return buildScope(aliasedScoped, aliasedPriv, expand(aliasedScoped), expand(aliasedPriv), hierarchy, scoped_paths);
}

/**
 * Is there a scope to build? No tags is no scope, as before. Folders are a limit on it, so folders with no tags, or that
 * can't be read, are a caller's bug that must not come out as "no limit": it throws.
 */
function foldersFit(scoped_tags: string[] | null, scoped_paths: readonly string[] | null): scoped_tags is string[] {
  const tagged = !!scoped_tags && scoped_tags.length > 0;
  if (scoped_paths !== null && scoped_paths !== undefined) {
    const problem = tagged ? foldersProblem(scoped_paths) : "folders go with types";
    if (problem) throw new Error(`scoped_paths: ${problem}`);
  }
  return tagged;
}

function deniedScope(paths: readonly string[] | null): TagScopeSet {
  const denied = new TagScopeSet();
  denied.paths = paths ? [...paths] : null; // still its folders, for a subscription that goes on after this
  denied.denyAll = true;
  return denied;
}

function buildScope(scoped_tags: string[], priv: string[], expanded: Set<string>, privExpanded: Set<string>, hierarchy: TagHierarchy, paths: readonly string[] | null): TagScopeSet {
  const out = new TagScopeSet(expanded);
  out.paths = paths ? [...paths] : null;
  // Records of `recipe/soup` or `dev.example.app/thing` are in scope for `recipe` or `dev.example.app` by their first
  // part alone (`noteWithinTagScope`), so those names are too: the type list and one type's fields name them. Not one
  // under a parent this key can't see: reading the type would name that parent and its fields.
  const byName = [...hierarchy.allTags].filter((t) => !out.has(t) && scoped_tags.includes(t.split("/")[0]!));
  for (const t of byName) out.add(t);
  for (let hid = byName.length > 0; hid; ) {
    hid = false;
    for (const [parent, children] of hierarchy.childrenOf) {
      if (out.has(parent) || parent === DEFAULT_TAG_NAME) continue;
      for (const c of children) if (!expanded.has(c) && out.delete(c)) hid = true;
    }
  }
  out.scopedRoots = [...scoped_tags];
  if (priv.length > 0) {
    // Exempt = covered by the token itself: in the expanded allowlist, or
    // equal to / under a raw `scoped_tags` entry (string-form sub-tags).
    const named = (t: string) => out.has(t) || scoped_tags.some((s) => t === s || t.startsWith(`${s}/`));
    for (const t of privExpanded) {
      if (!named(t)) out.privateTags.add(t);
    }
    out.privateRoots = priv.filter((p) => !named(p));
  }
  return out;
}

/**
 * Resolve the vault's configured `private_tags` through the host callback.
 * Fails CLOSED (`ok: false`, logged once per vault+reason) when the host
 * reports `{ state: "invalid" }`. `{ state: "none" }` resolves to `[]`.
 */
export function resolvePrivateTags(host: PrivateTagsHost): PrivateTagsResolution {
  const vault = host.vaultName ?? "(unknown)";
  const parsed = host.privateTags();
  if (parsed.state === "none") return { ok: true, tags: [] };
  if (parsed.state === "ok") return { ok: true, tags: [...parsed.tags] };
  const reason = parsed.reason ?? "private_tags could not be read";
  warnFailClosed(vault, reason);
  return { ok: false, reason };
}

/** True when `allowed` is a fail-closed scope (see `TagScopeSet.denyAll`). */
export function scopeDeniesAll(allowed: Set<string> | null): boolean {
  return allowed instanceof TagScopeSet && allowed.denyAll;
}

/**
 * Every tag name currently in use that is denied to this caller by the
 * vault's private tags (exact private tags, their declared descendants and
 * string-form sub-tags). Feeds the SQL `excludeTags` of the count surfaces
 * (vault-info `map`/`stats`, connect-time brief). `[]` when nothing is
 * private or the caller isn't scoped.
 */
export function deniedTagNamesInUse(store: Store, allowed: Set<string> | null): string[] {
  if (!(allowed instanceof TagScopeSet)) return [];
  if (allowed.privateTags.size === 0 && allowed.privateRoots.length === 0) return [];
  const rows = store.db.prepare("SELECT DISTINCT name AS tag_name FROM record_names").all() as { tag_name: string }[];
  return rows.map((r) => r.tag_name).filter((t) => tagDeniedByPrivateTags(t, allowed));
}

/**
 * The `getVaultStats` filter for a scoped caller: the same visible set as
 * `map` (`scopedCountFilter`), so every figure counts only notes reachable
 * through an in-scope tag and not hidden by a private tag, `topTags` names
 * only in-scope tags, and `earliestNote`/`latestNote` are visible notes.
 * T-419 (audit L3-10 #5): stats used to stay vault-wide for a scoped token
 * (minus private tags only), which named hidden tags and note ids. Returns
 * `undefined` (plain vault-wide stats) only when unscoped.
 */
export function scopedStatsFilter(
  store: Store,
  allowed: Set<string> | null,
): { tagFilter?: string[]; excludeTags?: string[]; folders?: readonly string[] } | undefined {
  if (!allowed) return undefined;
  return scopedCountFilter(store, allowed);
}

/**
 * The count-query filter for a scoped caller: the allowlist to count
 * through, minus notes carrying a denied tag. A fail-closed scope counts
 * nothing (empty allowlist). The allowlist also takes every tag in use whose
 * `/` root is one of the token's own `scoped_tags`, because
 * `noteWithinTagScope` admits those notes on reads. `buildScope` already puts
 * most of them in `allowed`, but not one declared under a parent the token
 * can't see; without this the counts missed notes the token can read.
 */
export function scopedCountFilter(
  store: Store,
  allowed: Set<string> | null,
): { tagFilter: string[]; excludeTags: string[]; folders?: readonly string[] } {
  if (!allowed || scopeDeniesAll(allowed)) return { tagFilter: [], excludeTags: [] };
  const roots = allowed instanceof TagScopeSet ? allowed.scopedRoots : [];
  const tagFilter = new Set(allowed);
  const excludeTags: string[] = [];
  const rows = store.db.prepare("SELECT DISTINCT name AS tag_name FROM record_names").all() as { tag_name: string }[];
  for (const { tag_name: t } of rows) {
    const root = t.split("/")[0];
    if (root && roots.includes(root)) tagFilter.add(t);
    if (tagDeniedByPrivateTags(t, allowed)) excludeTags.push(t);
  }
  const folders = scopeFolders(allowed);
  return { tagFilter: [...tagFilter], excludeTags, ...(folders ? { folders } : {}) };
}

/**
 * Is this tag private to the caller, i.e. denied by the vault's
 * `private_tags` and not explicitly named in the token's scope? Only
 * meaningful when `allowed` came from `expandTokenTagScope`; a plain Set
 * carries no deny side.
 */
export function tagDeniedByPrivateTags(tag: string, allowed: Set<string> | null): boolean {
  if (!(allowed instanceof TagScopeSet)) return false;
  if (allowed.denyAll) return true;
  if (allowed.privateTags.size === 0 && allowed.privateRoots.length === 0) return false;
  if (allowed.privateTags.has(tag)) return true;
  // String-form sub-tags (no declared hierarchy): a tag equal to or under a
  // private tag, at any depth (`secret/nested` hides `secret/nested/child`),
  // unless the token names it or an ancestor of it.
  const under = (t: string, root: string) => t === root || t.startsWith(`${root}/`);
  if (!allowed.privateRoots.some((p) => under(tag, p))) return false;
  return !(allowed.has(tag) || allowed.scopedRoots.some((s) => under(tag, s)));
}

/** Does the scope reach notes by this tag: in the allowlist, or under one of its roots by name? */
const tagReachedByScope = (tag: string, allowed: TagScopeSet): boolean => allowed.has(tag) || allowed.scopedRoots.includes(tag.split("/")[0]!);
/** A note with these tags is one the scope can't read ({@link noteWithinTagScope}). */
const tagsHiddenFromScope = (tags: string[], allowed: TagScopeSet): boolean =>
  tags.some((t) => tagDeniedByPrivateTags(t, allowed)) || !tags.some((t) => tagReachedByScope(t, allowed));

/**
 * Scoped `list-tags` counts under private tags (vault#766) and under a grant's folders (S15). Core's counts are
 * vault-wide; once a private tag hides a co-tagged note, or a note of the type is outside the folders, an in-scope tag's
 * `count` / `expanded_count` would still include it and leak its existence.
 * Subtract the notes the caller can't see. So with a subtype outside the scope, under a type the scope reaches only by
 * its name (`broth` under `recipe/soup`, for `recipe`). No-op when nothing is private, every subtype is in scope and the
 * grant has no folders.
 */
export async function scrubTagCountsForPrivateTags<T extends { name: string; count: number; expanded_count?: number }>(
  store: Store,
  tags: T[],
  allowed: Set<string> | null,
): Promise<T[]> {
  if (!(allowed instanceof TagScopeSet)) return tags;
  const outside = idsOutsideFolders(store.db, allowed);
  if (allowed.privateTags.size === 0 && allowed.privateRoots.length === 0 && !outside) {
    const under = await store.expandTagsWithDescendants(tags.map((t) => t.name));
    if ([...under].every((t) => tagReachedByScope(t, allowed))) return tags;
  }
  const rows = store.db.prepare("SELECT note_id, name AS tag_name FROM record_names").all() as { note_id: string; tag_name: string }[];
  const byNote = new Map<string, string[]>();
  for (const r of rows) {
    const l = byNote.get(r.note_id);
    if (l) l.push(r.tag_name);
    else byNote.set(r.note_id, [r.tag_name]);
  }
  const hidden = [...byNote].filter(([id, ts]) => outside?.has(id) || tagsHiddenFromScope(ts, allowed)).map(([, ts]) => ts);
  if (hidden.length === 0) return tags;
  const out: T[] = [];
  for (const t of tags) {
    const exact = hidden.filter((ts) => ts.includes(t.name)).length;
    let next = { ...t, count: Math.max(0, t.count - exact) };
    if (typeof t.expanded_count === "number") {
      const expansion = await store.expandTagsWithDescendants([t.name]);
      const under = hidden.filter((ts) => ts.some((x) => expansion.has(x))).length;
      next = { ...next, expanded_count: Math.max(0, t.expanded_count - under) };
    }
    out.push(next);
  }
  return out;
}

/** The ids of every record outside the grant's folders; null when it has none. */
function idsOutsideFolders(db: ScopeDb, allowed: Set<string> | null): Set<string> | null {
  const folders = scopeFolders(allowed);
  if (!folders) return null;
  return new Set((db.prepare(`SELECT id FROM notes n WHERE NOT ${inFoldersSql("n.path")}`).all(foldersParam(folders)) as { id: string }[]).map((r) => r.id));
}

/**
 * Return true iff the note's tag set intersects the expanded allowlist OR
 * — fail-open per docs/contracts/tag-scoped-tokens.md §Storage — any of the
 * note's tags has a string-form root inside `rawRoots`. The string-form
 * fallback covers the orphan-sub-tag case: a token allowlisted for
 * `health` should still see `#health/food` even when no `_tags/health/food`
 * schema declares the hierarchy. The raw `rawRoots` array is the canonical
 * allowlist source; `allowed` is just a precomputed expansion for the
 * common (declared-hierarchy) case.
 *
 * Deny wins (vault#766): a note carrying ANY private tag the token did not
 * explicitly name is invisible, even when another of its tags is in scope.
 *
 * Under a grant with folders (S15) the note must also be in one of them. A caller that has no path to give (`undefined`)
 * gets a no here; `noteVisibleWithSkillsPin` reads it from the note's row first.
 *
 * Pass `null` for both when the token is unscoped (always permitted).
 */
export function noteWithinTagScope(
  note: Note,
  allowed: Set<string> | null,
  rawRoots: string[] | null,
): boolean {
  if (rawRoots === null) return true;
  if (scopeDeniesAll(allowed)) return false;
  if (!note.tags || note.tags.length === 0) return false;
  const folders = scopeFolders(allowed);
  if (folders && !inFolders(note.path, folders)) return false;
  let admitted = false;
  for (const t of note.tags) {
    if (tagDeniedByPrivateTags(t, allowed)) return false;
    if (admitted) continue;
    if (allowed && allowed.has(t)) admitted = true;
    else {
      const root = t.split("/")[0];
      if (root && rawRoots.includes(root)) admitted = true;
    }
  }
  return admitted;
}

/**
 * The `DoctorScanOpts.noteTagsInScope` predicate for a scoped doctor run
 * (vault#766): the same `noteWithinTagScope` every read path uses, so the
 * private-tags deny applies to doctor's per-note findings too. `undefined`
 * when unscoped.
 */
export function doctorNoteTagsPredicate(
  allowed: Set<string> | null,
  rawRoots: string[] | null,
): ((tags: string[]) => boolean) | undefined {
  if (rawRoots === null) return undefined;
  return (tags: string[]) => noteWithinTagScope({ tags } as Note, allowed, rawRoots);
}

/**
 * Filter an array of notes to those within the token's tag scope.
 * No-op when `rawRoots` is null. See `noteWithinTagScope` for the
 * string-form fallback semantics.
 */
export function filterNotesByTagScope<T extends Note>(
  notes: T[],
  allowed: Set<string> | null,
  rawRoots: string[] | null,
): T[] {
  if (rawRoots === null) return notes;
  return notes.filter((n) => noteWithinTagScope(n, allowed, rawRoots));
}

/**
 * Is a SINGLE tag name visible to this token? The per-tag core of
 * `noteWithinTagScope` — exact allowlist membership OR string-form root
 * match — pulled out so the `validation_status` scrub below (which reasons
 * about a warning's `schema`/`loser_schema` tag NAMES, not a note's whole
 * tag set) uses the identical visibility rule. `rawRoots === null` (unscoped)
 * → always visible.
 *
 * Exported (vault aggregate/rollup feature) so `query-notes`'s `aggregate`
 * mode under `group_by: "tag"` can scrub GROUP NAMES for a scoped caller —
 * a co-tagged note that's itself in scope (visible via one tag) still
 * carries out-of-scope tags, and a tag rollup's groups ARE tag names, so
 * narrowing which NOTES count (the `aggregateVisibility` note-level
 * predicate) isn't sufficient on its own to keep an out-of-scope tag name
 * from surfacing as a group. See `src/mcp-tools.ts` / `src/routes.ts`'s
 * aggregate branches.
 */
export function tagVisibleInScope(
  tag: string,
  allowed: Set<string> | null,
  rawRoots: string[] | null,
): boolean {
  if (rawRoots === null) return true;
  if (scopeDeniesAll(allowed)) return false;
  if (allowed && allowed.has(tag)) return true;
  const root = tag.split("/")[0];
  return !!root && rawRoots.includes(root);
}

/**
 * Scrub a note's `validation_status` so a tag-scoped caller can't learn the
 * SCHEMA SHAPE (field name, type, enum values) of an OUT-OF-SCOPE tag that
 * happens to co-tag a note it can otherwise see (vault#555 auth review;
 * the #560 leak class). Repro: a scoped caller reading a note tagged both
 * `mine` (in scope) and `project-manhattan` (out of scope) received
 * `validation_status.warnings: [{ schema: "project-manhattan", message:
 * "'codeword' must be one of [fizzbuzz] ...", ... }]` and
 * `schemas: ["project-manhattan"]` — leaking that tag's field/enum.
 *
 * Core produces the FULL status (scope-unaware by architecture, same as
 * every other core surface); this server-layer scrub — mirroring
 * `scrubTagFieldViolationsByScope` — drops any warning whose declaring
 * tag (`schema`, and for a `schema_conflict` the overridden `loser_schema`)
 * is out of scope, and filters the `schemas` array to visible tags. When
 * nothing in-scope remains (the note's only schema-declaring tag was
 * out-of-scope), returns `undefined` so the caller omits `validation_status`
 * entirely — byte-identical to a note with no applicable schema. Unscoped
 * callers (`rawRoots === null`) get the status untouched.
 *
 * Applied at every point a scoped caller receives `validation_status`: the
 * MCP `query-notes` wrapper and the REST `GET /notes[/{id}]` read paths.
 */
export function scrubValidationStatusByScope<
  S extends { schemas: string[]; warnings: Array<{ schema: string; loser_schema?: string }> },
>(
  status: S | null | undefined,
  allowed: Set<string> | null,
  rawRoots: string[] | null,
): S | undefined {
  if (!status || rawRoots === null) return status ?? undefined;
  const schemas = status.schemas.filter((s) => tagVisibleInScope(s, allowed, rawRoots));
  const warnings = status.warnings.filter(
    (w) =>
      tagVisibleInScope(w.schema, allowed, rawRoots) &&
      (w.loser_schema === undefined || tagVisibleInScope(w.loser_schema, allowed, rawRoots)),
  );
  if (schemas.length === 0 && warnings.length === 0) return undefined;
  return { ...status, schemas, warnings };
}

/**
 * For write paths: a note being created/updated must end up carrying at
 * least one tag inside the allowlist. `tags` is the post-write tag set
 * (already including any tag updates). The string-form fallback in
 * `rawRoots` mirrors the read-path semantics — a token allowlisted for
 * `health` can write `#health/food` even when the sub-tag has no
 * declared schema.
 *
 * G2 (fixes 6 and 15): every tag the write ADDS must itself be one the
 * token can read (`tagVisibleInScope`). `added` is the tags this write puts
 * on the note that it didn't carry before (on a create, all of them, the
 * default). Before G2 one in-scope tag let a write add any other
 * (vault#568): `publish` (making the note public on /view), a tag outside
 * the scope, or a `private_tags` tag. A private tag is never in scope unless
 * the token names it (`expandTokenTagScope` exempts exactly those), so this
 * one rule covers both. Editing a note that already carries out-of-scope
 * co-tags still works: those tags aren't added. Returns true iff the write
 * is permitted.
 */
export function tagsWithinScope(
  tags: string[] | undefined,
  allowed: Set<string> | null,
  rawRoots: string[] | null,
  added: string[] = tags ?? [],
  removed: string[] = [],
): boolean {
  if (rawRoots === null) return true;
  if (scopeDeniesAll(allowed)) return false;
  // Compared bare, as stored: tagNote / untagNote strip a leading `#`.
  const bare = (list: unknown) =>
    (Array.isArray(list) ? list : []).filter((t): t is string => typeof t === "string").map(stripTagHash).filter((t) => t !== "");
  const result = bare(tags);
  if (result.length === 0) return false;
  if ([...added, ...removed].some((t) => typeof t !== "string")) return false;
  // A tag the pass can't read is neither attached nor detached by it: detaching
  // one would change what other readers see, and checking only when present
  // would tell the writer whether a hidden tag is there.
  for (const t of [...bare(added), ...bare(removed)]) {
    if (!tagVisibleInScope(t, allowed, rawRoots)) return false;
  }
  for (const t of result) {
    if (allowed && allowed.has(t)) return true;
    const root = t.split("/")[0];
    if (root && rawRoots.includes(root)) return true;
  }
  return false;
}

/**
 * An update's `tags: {add, remove}` applied to a note's tags the way the
 * store applies them (tagNote(add), then untagNote(remove), both stripping a
 * leading `#`): the tags the note ends with, and every tag the write asks to attach. Feed both
 * to `tagsWithinScope`; a projection that differs from what is stored is a
 * way around the check (`remove: ["#mine"]`, or a tag in both lists).
 */
export function projectTagUpdate(
  existing: string[] | undefined,
  add: unknown,
  remove: unknown,
): { projected: string[]; added: string[]; removed: string[] } {
  const bare = (v: unknown) =>
    (Array.isArray(v) ? v : []).filter((t): t is string => typeof t === "string").map(stripTagHash).filter((t) => t !== "");
  const before = new Set(existing ?? []);
  const removed = new Set(bare(remove));
  const after = new Set([...before, ...bare(add)].filter((t) => !removed.has(t)));
  // `added` is every tag the write asks to attach: one it removes again in the
  // same write (the store attaches it first, applying its schema defaults),
  // and one the note already carries (re-adding re-applies the defaults, and
  // refusing only when absent would tell the writer whether a hidden tag is
  // there). Edits that don't ask to add a tag are unaffected.
  return { projected: [...after], added: [...new Set(bare(add))], removed: [...removed] };
}

/**
 * Build a per-note visibility predicate for wikilink expansion
 * (`ExpandContext.isVisible` in core/src/expand.ts). When the token is
 * unscoped (`rawRoots === null`) this returns `undefined` so the expander
 * keeps its original scope-unaware behavior (no predicate installed). When
 * scoped, it returns a closure over the SAME `noteWithinTagScope` allowlist
 * logic every other read path uses — so a wikilink whose target is outside
 * the token's tag scope is left unresolved during inlining, never embedded.
 *
 * This is the seam that keeps core scope-unaware: the predicate is built
 * server-side from the tag-scope machinery and injected into the context;
 * core only calls it.
 */
export function buildExpandVisibility(
  allowed: Set<string> | null,
  rawRoots: string[] | null,
): ((note: Note) => boolean) | undefined {
  if (rawRoots === null) return undefined;
  return tagScopeVisibility(() => ({ allowed, rawRoots }));
}

/**
 * The tag-scope visibility predicate and its per-tag rule, built together from ONE scope source, so they cannot
 * disagree: the function is `noteWithinTagScope` under the scope `scope()` returns now (read at each call, for a
 * scope filled in later), and `byTag` says what a single tag does under that same scope (admit: `tagVisibleInScope`;
 * deny: `tagDeniedByPrivateTags`). Core runs the rule as SQL over note_tags (the scoped keyword arm).
 */
export function tagScopeVisibility(scope: () => { allowed: Set<string> | null; rawRoots: string[] | null }): NoteVisible {
  const visible = ((note: Note) => {
    const { allowed, rawRoots } = scope();
    return noteWithinTagScope(note, allowed, rawRoots);
  }) as NoteVisible;
  visible.byTag = (tag: string) => {
    const { allowed, rawRoots } = scope();
    return { admits: tagVisibleInScope(tag, allowed, rawRoots), denies: tagDeniedByPrivateTags(tag, allowed) };
  };
  visible.folders = () => scopeFolders(scope().allowed);
  return visible;
}

/**
 * Filter a note's OWN `.tags` array to the tags this token can see
 * (vault#568). A tag-scoped token is admitted to a note when ANY of its tags
 * is in scope (`noteWithinTagScope`) — but the note that came back carried
 * its FULL tag set, so a note tagged `["mine","project-manhattan"]` read by a
 * `mine`-scoped token disclosed the NAME `project-manhattan`. Same
 * out-of-scope-tag-name disclosure class as #560 and the `validation_status`
 * scrub above, through a different field.
 *
 * Policy: `.tags` becomes exactly the in-scope subset, using the SAME
 * per-tag rule (`tagVisibleInScope`) that admitted the note — allowlist
 * membership OR string-form root match. Non-mutating: returns the input
 * untouched when nothing is filtered (and always when unscoped), otherwise a
 * shallow copy with a fresh `tags` array. That matters at the live-
 * subscription seam, where ONE `Note` payload fans out to many subscribers
 * with different allowlists — mutating it would cross-contaminate.
 *
 * **The result is never empty for a note the caller can see.** A note whose
 * tags are ALL out of scope fails `noteWithinTagScope` and is already
 * invisible (404 on a single read, silently dropped from lists) — it never
 * reaches this scrub. So the visible-subset is non-empty by construction,
 * and this fix introduces no new "note with no tags" shape. The precedent
 * it follows is the contract's §Semantics "out-of-scope reads return 404,
 * not 403": the scope boundary is invisible, not redacted-in-place.
 *
 * Applies to READ responses on both doors AND to write responses, which
 * echo the stored note — a scoped caller could otherwise recover the full
 * tag set with a no-op `update-note`/`PATCH`.
 */
export function scrubNoteTagsByScope<T extends { tags?: string[]; types?: string[] }>(
  note: T,
  allowed: Set<string> | null,
  rawRoots: string[] | null,
): T {
  if (rawRoots === null || !note || !Array.isArray(note.tags)) return note;
  const visible = note.tags.filter((t) => tagVisibleInScope(t, allowed, rawRoots));
  // `types` (T-318 §8a) is a subset of `tags`: it gets the same scrub.
  const types = Array.isArray(note.types) ? note.types.filter((t) => tagVisibleInScope(t, allowed, rawRoots)) : undefined;
  if (visible.length === note.tags.length && (!types || types.length === note.types!.length)) return note;
  return { ...note, tags: visible, ...(types ? { types } : {}) };
}

/** Array form of `scrubNoteTagsByScope`. No-op when unscoped. */
export function scrubNotesTagsByScope<T extends { tags?: string[] }>(
  notes: T[],
  allowed: Set<string> | null,
  rawRoots: string[] | null,
): T[] {
  if (rawRoots === null) return notes;
  return notes.map((n) => scrubNoteTagsByScope(n, allowed, rawRoots));
}

/**
 * The stand-in an out-of-scope QUERY tag is rewritten to (vault#675) — a
 * name no real tagging workflow can produce, so a filter naming it matches
 * nothing. See `scopeQueryTags` for why that is the whole fix.
 *
 * Two properties are load-bearing, both pinned by
 * `tag-scope-query-tag.test.ts`:
 *
 *  1. **It survives `stripTagHash`.** `SqliteStore.normalizeQueryTags` maps
 *     `stripTagHash` over query tags and drops the empties — a substitute
 *     that normalized away would collapse `tags` to `[]`, skip the tag
 *     filter entirely, and hand an out-of-scope probe the caller's WHOLE
 *     visible set. Hence the NUL rather than a leading `#`/space.
 *  2. **A collision is inert.** Storage does not police tag bytes, so a
 *     note CAN be written carrying this name (nothing that reads YAML
 *     front-matter or a JSON `tags` array will do so by accident). It buys
 *     an attacker nothing: this rewrite only changes which notes the query
 *     matches, and every read path still applies the unchanged result-side
 *     `filterNotesByTagScope` — so a planted decoy can only ever surface to
 *     a caller who could already read it.
 */
export const OUT_OF_SCOPE_QUERY_TAG = "\u0000out-of-scope";

/**
 * Rewrite an out-of-scope tag NAMED IN A QUERY to `OUT_OF_SCOPE_QUERY_TAG`
 * (vault#675 — the existence-oracle class left open after #568/#674).
 *
 * #568 stopped scoped reads from DISCLOSING an out-of-scope co-tag's name.
 * A scoped caller could still name one itself — `?tag=project-manhattan`,
 * `query-notes { tag }`, a live subscription — and read the answer off
 * hit/miss: a note tagged `["mine","project-manhattan"]` passes
 * `noteWithinTagScope` via `mine`, so the co-tagged filter came back with a
 * row and confirmed the guessed name. No name leaked; membership did.
 *
 * Policy: **an out-of-scope tag behaves exactly as a tag that does not
 * exist** — the same equivalence the rest of this contract already runs on
 * (an out-of-scope note 404s like a missing one; `list-tags { tag }` /
 * `GET /api/tags?tag=` return `tag_not_found` for an out-of-scope name
 * "whether the tag exists or not"). In the FILTER position a nonexistent tag
 * is not an error — it is a filter that matches nothing — so this is a
 * rewrite, not a rejection: the query still runs and still returns 200, it
 * just can't match. Rewriting (rather than short-circuiting per door) is
 * what makes the response byte-identical to the nonexistent-tag control on
 * every door and in every shape — list, cursor envelope, `format=graph`,
 * aggregate rollup, live snapshot — because it IS the nonexistent-tag code
 * path, not a reconstruction of it.
 *
 * Composition falls out of that, no special cases:
 *   - `tag=X` (out of scope) → matches nothing → `[]`.
 *   - `tag=mine&tag=X&tag_match=all` → the `X` membership clause matches
 *     nothing → `[]` (dropping `X` instead would have WIDENED the answer).
 *   - `tag=mine&tag=X&tag_match=any` → the union is just `mine`'s notes.
 *   - `exclude_tag=X` → core skips an exclude clause that can't match,
 *     so it excludes nothing — again exactly a nonexistent tag.
 *
 * Visibility uses the same `tagVisibleInScope` rule that admits a note and
 * scrubs `.tags`, applied to the BARE form (`stripTagHash`) because the
 * query engine strips `#` before matching — otherwise `?tag=%23mine` would
 * be neutralised for a `mine`-scoped caller.
 *
 * Non-mutating, and a no-op for unscoped tokens (`rawRoots === null`) and
 * for queries whose tags are all in scope — the input object is returned by
 * reference in both cases.
 */
export function scopeQueryTags<T extends { tags?: string[]; excludeTags?: string[] }>(
  opts: T,
  allowed: Set<string> | null,
  rawRoots: string[] | null,
): T {
  if (rawRoots === null || !opts) return opts;
  const tags = scopeQueryTagList(opts.tags, allowed, rawRoots);
  const excludeTags = scopeQueryTagList(opts.excludeTags, allowed, rawRoots);
  if (tags === opts.tags && excludeTags === opts.excludeTags) return opts;
  const next: T = { ...opts };
  if (tags !== opts.tags) next.tags = tags;
  if (excludeTags !== opts.excludeTags) next.excludeTags = excludeTags;
  return next;
}

/** `scopeQueryTags` for one array of query tags. Same array back if unchanged. */
function scopeQueryTagList(
  tags: string[] | undefined,
  allowed: Set<string> | null,
  rawRoots: string[] | null,
): string[] | undefined {
  if (!tags || tags.length === 0) return tags;
  let changed = false;
  const out = tags.map((t) => {
    if (typeof t !== "string" || tagVisibleInScope(stripTagHash(t), allowed, rawRoots)) return t;
    changed = true;
    return OUT_OF_SCOPE_QUERY_TAG;
  });
  return changed ? out : tags;
}

/**
 * `scopeQueryTags` for an MCP tool param, which is `string | string[]`
 * (`normalizeTags` accepts either). Shape-preserving — a string stays a
 * string — so the rewritten params lower to the same `QueryOpts` the
 * original would have. Same reference back when nothing is rewritten.
 */
export function scopeQueryTagParam<V>(value: V, allowed: Set<string> | null, rawRoots: string[] | null): V {
  if (rawRoots === null || value === undefined || value === null) return value;
  if (typeof value === "string") {
    return (tagVisibleInScope(stripTagHash(value), allowed, rawRoots)
      ? value
      : OUT_OF_SCOPE_QUERY_TAG) as unknown as V;
  }
  if (Array.isArray(value)) {
    const scoped = scopeQueryTagList(value as string[], allowed, rawRoots);
    return (scoped === (value as unknown as string[]) ? value : scoped) as unknown as V;
  }
  return value;
}

/**
 * Scrub `tag_field_conflict` violations for a tag-scoped caller
 * (vault#554 auth-and-scope review fold). Core's cross-tag field
 * validation (`collectCrossTagFieldViolations` / `collectTagFieldViolations`
 * in core/src/tag-schemas.ts) scans EVERY tag's schema — scope-unaware by
 * architecture — so a scoped caller updating its own in-scope tag can
 * receive a violation whose `message` names an OUT-OF-SCOPE tag and
 * reveals its declared type/indexed flag (proven live on both MCP and
 * REST). Policy: the write is STILL rejected (schema integrity is
 * scope-independent — do not weaken the check), but the violation entry
 * for an out-of-scope conflicting declarer is generalized: no tag name,
 * no declared type/flag, `other_tag` dropped. In-scope conflicting
 * declarers keep full detail; solo own-field violations (no `other_tag`)
 * pass through untouched; unscoped callers (`allowed === null`) keep full
 * detail everywhere.
 *
 * Membership is `allowed.has(other_tag)` — the same convention the
 * `did_you_mean` scrub and the update-tag/delete-tag wrappers use in
 * src/mcp-tools.ts (no string-form root fallback: when in doubt, scrub —
 * the fail-closed direction only costs detail, never correctness).
 */
export function scrubTagFieldViolationsByScope(
  violations: TagFieldViolation[],
  allowed: Set<string> | null,
): TagFieldViolation[] {
  if (allowed === null) return violations;
  return violations.map((v) => {
    if (v.other_tag === undefined || allowed.has(v.other_tag)) return v;
    const generalized =
      v.reason === "type_conflict"
        ? `field "${v.field}" type conflict: another type (outside your token's tag scope) declares this field with a different type. A field name means the same in every type that declares it: give this field another name.`
        : `field "${v.field}" indexed-flag conflict: another type (outside your token's tag scope) declares this field with a different indexed flag. A field name means the same in every type that declares it: give this field another name.`;
    const { other_tag: _dropped, ...rest } = v;
    return { ...rest, message: generalized };
  });
}

/**
 * Companion scrub for the OTHER door the same information can leak
 * through (vault#554 auth-and-scope × wire-review interaction): a
 * both-indexed cross-tag type conflict deliberately bypasses the
 * `tag_field_conflict` pre-check (preserving its pre-existing
 * `declareField` → 400 `invalid_indexed_field` contract — see
 * `collectCrossTagFieldViolations`'s doc comment), and declareField's
 * message names the other declarer tag(s) plus their sqlite type. For a
 * tag-scoped caller with any out-of-scope declarer, return a REPLACEMENT
 * `IndexedFieldError` with a generalized message (no tag names, no
 * existing type) — same rejection, same 400 status, same `error_type`,
 * just no leak. If every declarer is in scope (or the error carries no
 * `declarer_tags` — the solo own-field throws), or the caller is unscoped
 * (`allowed === null`), the original error is returned untouched.
 */
export function scrubIndexedFieldConflictError(
  err: IndexedFieldError & { field?: string; declarer_tags?: string[] },
  allowed: Set<string> | null,
): IndexedFieldError {
  if (allowed === null) return err;
  // The 0.9.2 ceiling's refusal lists unused indexed fields vault-wide. A
  // scoped caller hears only the ones every declarer of which it can read;
  // the count and limit stay (the refusal needs them to make sense).
  if (err instanceof IndexedFieldLimitError) {
    const unused = err.unused.filter((u) => u.declarer_tags.length > 0 && u.declarer_tags.every((t) => allowed.has(t)));
    if (unused.length === err.unused.length) return err;
    return new IndexedFieldLimitError(err.fields, err.got, unused, true);
  }
  if (!Array.isArray(err.declarer_tags) || err.declarer_tags.length === 0) return err;
  if (err.declarer_tags.every((t) => allowed.has(t))) return err;
  return new IndexedFieldError(
    `field "${err.field ?? "?"}" is already indexed by another tag (outside your token's tag scope) with a conflicting type. Types must agree across all declarers.`,
  );
}

/**
 * Scrub the `referencing_tags` list on a `tag_referenced_as_parent` refusal
 * (vault#552 — deleteTag's referential-integrity guard) for a tag-scoped
 * caller. The delete is refused regardless of scope (referential integrity
 * is scope-independent, same posture as `tag_field_conflict`), but a
 * referencing tag OUTSIDE the caller's allowlist must not be named — same
 * "in doubt, scrub" convention `scrubTagFieldViolationsByScope` uses.
 * No-op for unscoped callers (`allowed === null`).
 */
export function scrubReferencingTagsByScope(
  referencing: string[],
  allowed: Set<string> | null,
): string[] {
  if (allowed === null) return referencing;
  return referencing.map((t) => (allowed.has(t) ? t : OUT_OF_SCOPE_LABEL));
}

/**
 * Scrub a `ParentCycleError`'s `cycle` path (vault#552 — the `parent_names`
 * cycle guard) for a tag-scoped caller. The write is still rejected — a
 * cycle is a structural problem independent of who's asking — but the
 * cycle path can walk through tags OUTSIDE the caller's allowlist (the
 * hierarchy `upsertTagRecord` validates against is vault-wide, scope-unaware
 * by architecture, same as the cross-tag field checks). Returns a
 * REPLACEMENT error with out-of-scope hops in `cycle` generalized; the
 * caller's own tag (`err.tag`) is always in-scope by the time this runs (the
 * update-tag wrapper already gates on it) so it's never redacted. No-op for
 * unscoped callers or a cycle with no out-of-scope hop.
 */
export function scrubParentCycleError(
  err: ParentCycleError,
  allowed: Set<string> | null,
): ParentCycleError {
  if (allowed === null) return err;
  if (err.cycle.every((t) => allowed.has(t))) return err;
  const scrubbedCycle = err.cycle.map((t) => (allowed.has(t) ? t : OUT_OF_SCOPE_LABEL));
  return new ParentCycleError(err.tag, scrubbedCycle);
}

/**
 * 403 for a tag-scoped token on a vault-wide surface (T-419, audit L3-01 and
 * L3-10 #4): the vault's description and config, triggers, and the mirror and
 * import routes act on every note, not on a tag, so a scoped token can't use
 * them at any verb. Same envelope as `tagScopeForbidden`.
 */
export function tagScopedVaultWideForbidden(scoped_tags: string[]): Response {
  return json(
    {
      error: "Forbidden",
      error_type: "tag_scope_violation",
      message: `This token is restricted to tags: ${scoped_tags.join(", ")}. This endpoint acts on the whole vault and needs a token with no tag restriction.`,
      scoped_tags,
    },
    403,
  );
}

/**
 * Standard 403 response shape for tag-scope rejections. Mirrors the
 * `insufficient_scope` 403 shape used elsewhere in the API so clients
 * get a consistent error envelope.
 */
export function tagScopeForbidden(scoped_tags: string[]): Response {
  return json(
    {
      error: "Forbidden",
      error_type: "tag_scope_violation",
      message: `This token is restricted to tags: ${scoped_tags.join(", ")}. The note (or write) is outside that scope.`,
      scoped_tags,
    },
    403,
  );
}

// ---------------------------------------------------------------------------
// Unified tag-scope + skills_pin visibility (T-641 K2)
// ---------------------------------------------------------------------------

/** Note visibility combining tag scope AND live `skills_pin` check (fail-closed). */
export function noteVisibleWithSkillsPin(
  db: ScopeDb,
  note: Note,
  allowed: Set<string> | null,
  rawRoots: string[] | null,
  skillsPin?: string | null,
): boolean {
  // many callers know a record by its id and tags alone: its path decides too, so read it
  if (note?.path === undefined && note?.id && rawRoots !== null && scopeFolders(allowed)) {
    note = { ...note, path: (db.prepare("SELECT path FROM notes WHERE id = ?").get(note.id) as { path: string | null } | null)?.path ?? undefined };
  }
  if (!noteWithinTagScope(note, allowed, rawRoots)) return false;
  if (skillsPin && noteHiddenBySkillsPin(db, note, skillsPin)) return false;
  return true;
}

/** Filter notes by both tag scope and live `skills_pin`. No-op when unscoped and unpinned. */
export function filterNotesByVisibility<T extends Note>(
  db: ScopeDb,
  notes: T[],
  allowed: Set<string> | null,
  rawRoots: string[] | null,
  skillsPin?: string | null,
): T[] {
  if (rawRoots === null && !skillsPin) return notes;
  return notes.filter((n) => noteVisibleWithSkillsPin(db, n, allowed, rawRoots, skillsPin));
}

/**
 * Unified `NoteVisible` predicate combining tag scope and live `skills_pin`.
 * Returns `undefined` when unscoped and unpinned. Attaches `.byTag` only when tag-scoped
 * (an un-tag-scoped `skills_pin` token must still see untagged notes in FTS search).
 */
export function buildNoteVisibility(
  db: ScopeDb,
  allowed: Set<string> | null,
  rawRoots: string[] | null,
  skillsPin?: string | null,
): NoteVisible | undefined {
  if (rawRoots === null && !skillsPin) return undefined;
  const visible = ((note: Note) => noteVisibleWithSkillsPin(db, note, allowed, rawRoots, skillsPin)) as NoteVisible;
  if (rawRoots !== null) {
    visible.byTag = (tag: string) => ({
      admits: tagVisibleInScope(tag, allowed, rawRoots),
      denies:
        tagDeniedByPrivateTags(tag, allowed) ||
        (Boolean(skillsPin) && skillsHiddenForPin(db, skillsPin) && isSkillTypeName(db, tag)),
    });
    visible.folders = () => scopeFolders(allowed);
  }
  return visible;
}

/** Count/stats filter combining tag scope and withheld skills (`excludeTags`). `undefined` when unrestricted. */
export function scopedCountFilterWithSkillsPin(
  store: Store,
  allowed: Set<string> | null,
  skillsPin?: string | null,
): { tagFilter?: string[]; excludeTags?: string[]; folders?: readonly string[] } | undefined {
  const hideSkills = Boolean(skillsPin && skillsHiddenForPin(store.db, skillsPin));
  if (!allowed && !hideSkills) return undefined;
  const skillExcludes = hideSkills ? skillTypeNamesInUse(store.db) : [];
  if (!allowed) {
    return skillExcludes.length > 0 ? { excludeTags: skillExcludes } : undefined;
  }
  const base = scopedCountFilter(store, allowed);
  if (skillExcludes.length === 0) return base;
  return { ...base, excludeTags: [...new Set([...base.excludeTags, ...skillExcludes])] };
}

/**
 * Subtract hidden skill notes from `list-tags` counts when `skillsPin` withholds skills. Runs after
 * {@link scrubTagCountsForPrivateTags}, so a note that one already took off (its tags hide it, or it is outside the grant's folders) is not taken off twice.
 */
export async function scrubTagCountsForHiddenSkills<T extends { name: string; count: number; expanded_count?: number }>(
  store: Store,
  tags: T[],
  skillsPin?: string | null,
  allowed: Set<string> | null = null,
): Promise<T[]> {
  if (!skillsPin || !skillsHiddenForPin(store.db, skillsPin)) return tags;
  const skillSet = new Set(skillTypeNamesInUse(store.db));
  if (skillSet.size === 0) return tags;
  // Only the skill records' own rows: a few, where every row of the vault would be many.
  const ph = [...skillSet].map(() => "?").join(", ");
  const rows = store.db
    .prepare(`SELECT note_id, name AS tag_name FROM record_names WHERE note_id IN (SELECT note_id FROM record_types WHERE type_name IN (${ph}))`)
    .all(...skillSet) as { note_id: string; tag_name: string }[];
  const byNote = new Map<string, string[]>();
  for (const r of rows) {
    const l = byNote.get(r.note_id);
    if (l) l.push(r.tag_name);
    else byNote.set(r.note_id, [r.tag_name]);
  }
  const outside = idsOutsideFolders(store.db, allowed);
  const takenOff = (id: string, ts: string[]) => outside?.has(id) || (allowed instanceof TagScopeSet && tagsHiddenFromScope(ts, allowed));
  const hidden = [...byNote].filter(([id, ts]) => ts.some((t) => skillSet.has(t)) && !takenOff(id, ts)).map(([, ts]) => ts);
  if (hidden.length === 0) return tags;
  const out: T[] = [];
  for (const t of tags) {
    const exact = hidden.filter((ts) => ts.includes(t.name)).length;
    let next = { ...t, count: Math.max(0, t.count - exact) };
    if (typeof t.expanded_count === "number") {
      const expansion = await store.expandTagsWithDescendants([t.name]);
      const under = hidden.filter((ts) => ts.some((x) => expansion.has(x))).length;
      next = { ...next, expanded_count: Math.max(0, t.expanded_count - under) };
    }
    out.push(next);
  }
  return out;
}

/**
 * The doctor's scope for a token: `null` when it may scan the whole vault. Core's doctor reads its per-note predicate
 * only on a scoped run (`allowedTags` set), so a pin that withholds skills, on a token with no tag limit, scans every
 * tag but the skill types, and the predicate keeps skill records out.
 */
export function doctorScopeWithSkillsPin(
  db: ScopeDb,
  allowed: Set<string> | null,
  rawRoots: string[] | null,
  skillsPin?: string | null,
): { allowedTags: Set<string>; noteTagsInScope: (tags: string[], noteId?: string) => boolean } | null {
  const hidden = Boolean(skillsPin && skillsHiddenForPin(db, skillsPin));
  if (allowed === null && !hidden) return null;
  const noteTagsInScope = doctorNoteTagsPredicateWithSkillsPin(db, allowed, rawRoots, skillsPin)!;
  if (!hidden) return { allowedTags: allowed!, noteTagsInScope };
  const names = allowed ?? new Set([
    ...(db.prepare("SELECT name FROM types").all() as { name: string }[]).map((r) => r.name),
    ...(db.prepare("SELECT name FROM tags").all() as { name: string }[]).map((r) => r.name),
  ]);
  const kept = new Set([...names].filter((t) => !isSkillTypeName(db, t)));
  return { allowedTags: kept, noteTagsInScope };
}

/** Doctor note predicate combining tag scope and live `skills_pin`. */
export function doctorNoteTagsPredicateWithSkillsPin(
  db: ScopeDb,
  allowed: Set<string> | null,
  rawRoots: string[] | null,
  skillsPin?: string | null,
): ((tags: string[], noteId?: string) => boolean) | undefined {
  if (rawRoots === null && !skillsPin) return undefined;
  if (!scopeFolders(allowed)) return (tags: string[]) => noteVisibleWithSkillsPin(db, { tags } as Note, allowed, rawRoots, skillsPin);
  // the scan asks of every record: its path, read once for all of them
  let paths: Map<string, string | null> | null = null;
  return (tags: string[], noteId?: string) => {
    paths ??= new Map((db.prepare("SELECT id, path FROM notes").all() as { id: string; path: string | null }[]).map((r) => [r.id, r.path]));
    return noteVisibleWithSkillsPin(db, { tags, path: (noteId && paths.get(noteId)) || undefined } as Note, allowed, rawRoots, skillsPin);
  };
}
