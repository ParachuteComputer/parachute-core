/**
 * Tag scope on the MCP tools, one copy for every door (T-700 K-8, design §8). A tag-scoped key (`scoped_tags`, or a
 * grant narrowed to its types) reaches a tool only when this file says how that tool is narrowed: deny by default.
 * A tool the engine or a door adds later is refused to such a key until it gets an entry in {@link TAG_SCOPE}, so
 * nothing new is ever vault-wide by accident.
 *
 * Two places hold it:
 *   - {@link applyTagScopeWrappers} on the engine's tools, before the 0.9 surface is shaped: the wrappers that narrow
 *     each covered tool, and a refusal on every other one (so a folded action, `manage-types {action: "prune"}`,
 *     is refused too, though `manage-types` itself is callable);
 *   - {@link tagScopeCovers} on the shaped surface, which `callableTool` and `listedTools` (mcp-surface.ts) read, so
 *     a tool with no entry is neither listed nor callable.
 *
 * What stays with the door is passed in, never imported: the vault's `private_tags` (a box reads vault.yaml, Cloud
 * its Durable Object). Web-standard only: no Node or Bun import here (core/src/rest/boundary.test.ts checks it).
 */
import type { McpToolDef } from "./mcp.js";
import { resolveNote } from "./mcp.js";
import type { Note, Store } from "./types.js";
import type { PrivateTagsHost } from "./rest/host.js";
import {
  doctorScopeWithSkillsPin,
  expandTokenTagScope,
  noteVisibleWithSkillsPin,
  projectTagUpdate,
  scopedCountFilterWithSkillsPin,
  scopeQueryTagParam,
  scrubIndexedFieldConflictError,
  scrubNoteTagsByScope,
  scrubParentCycleError,
  scrubReferencingTagsByScope,
  scrubTagCountsForHiddenSkills,
  scrubTagCountsForPrivateTags,
  scrubTagFieldViolationsByScope,
  scrubValidationStatusByScope,
  tagsWithinScope,
  tagVisibleInScope,
} from "./rest/scope.js";
import { queryAsksForSkills, skillsHiddenForPin } from "./skills-rev.js";
import { getNoteTags, getVaultMap, getVaultStats, groupsByTypeName } from "./notes.js";
import { narrowLinkWarningsForVisibility } from "./wikilinks.js";
import { mergeTypesIntoTags, parseTypeListParam } from "./tag-kind.js";
import { stripTagHash } from "./tag-hierarchy.js";
import { TagFieldConflictError, ParentCycleError } from "./tag-schemas.js";
import { IndexedFieldError } from "./indexed-fields.js";
import { runDoctorScan } from "./doctor.js";
import type { VaultProjection } from "./vault-projection.js";
import { NOTE_TOOL_NAMES } from "./mcp-records.js";
import { NEW_TOOLS } from "./mcp-short.js";

/**
 * How a tag-scoped key reaches a tool:
 *   - `wrapped`: a wrapper below narrows what it reads and refuses a write outside the key's tags;
 *   - `seam`: the engine tool narrows itself through a visibility predicate the door passes in (the attachment
 *     tools: the owning record must be in scope);
 *   - `door`: a tool the door adds and narrows itself (`manage-token`: a mint never widens past the key's tags, and
 *     list and revoke see only the keys this session minted);
 *   - `no-vault-data`: it reads nothing from the vault (`docs`).
 * A tool not named here is refused to a tag-scoped key. `refused` names the vault-wide tools on purpose, so the
 * decision is written down and a test can say why each is refused.
 */
export type TagScopeRule = "wrapped" | "seam" | "door" | "no-vault-data" | "refused";

/** Every engine and door tool a tag-scoped key may reach, by its engine name, and the vault-wide ones it may not. */
export const TAG_SCOPE: Readonly<Record<string, TagScopeRule>> = {
  "query-notes": "wrapped",
  "create-note": "wrapped",
  "update-note": "wrapped",
  "delete-note": "wrapped",
  "list-tags": "wrapped",
  "find-path": "wrapped",
  "vault-info": "wrapped",
  "doctor": "wrapped",
  "update-tag": "wrapped",
  "rename-tag": "wrapped",
  "merge-tags": "wrapped",
  "delete-tag": "wrapped",
  "request-attachment-upload": "seam",
  "request-attachment-download": "seam",
  "add-attachment": "seam",
  "read-attachment": "seam",
  // T-721: a dry run reads nothing; a check by id resolves the record and its files through resolveVisibility.
  "check-applet": "seam",
  "manage-token": "door",
  "docs": "no-vault-data",
  // The vault's description is the whole vault's (the door's own override refuses it too).
  "update-vault": "refused",
  // Drops indexed-field columns across every type.
  "prune-schema": "refused",
  // Makes a plain tag a type for the whole vault.
  "promote-tag": "refused",
  // Rewrites every record of a type, including ones outside the key's tags.
  "migrate-field": "refused",
};

/** The 0.9 name → the engine names it runs (a record tool its note tool, a folded tool its actions' tools). */
function engineNames(name: string): string[] {
  const note = NOTE_TOOL_NAMES[name];
  if (note) return [note];
  const folds = NEW_TOOLS[name]?.folds;
  if (folds) return Object.values(folds);
  if (name === "manage-keys") return ["manage-token"];
  return [name];
}

/**
 * Does {@link TAG_SCOPE} cover this tool for a tag-scoped key? A folded tool (`manage-types`) is covered when any of
 * its actions is; each refused action is refused by {@link applyTagScopeWrappers}.
 */
export function tagScopeCovers(name: string): boolean {
  return engineNames(name).some((n) => {
    const rule = TAG_SCOPE[n];
    return rule !== undefined && rule !== "refused";
  });
}

/** The refusal a tag-scoped key gets from a tool with no entry in {@link TAG_SCOPE} (REST's tagScopedVaultWideForbidden, in words). */
export function tagScopedToolRefusal(tool: string, scopedTags: readonly string[]): Error {
  return Object.assign(
    new Error(`Forbidden: ${tool} acts on the whole vault, and this key is restricted to tags: ${scopedTags.join(", ")}. It needs a key with no tag restriction.`),
    { error_type: "tag_scope_violation", scoped_tags: [...scopedTags] },
  );
}

function denyUnscopedTools(tools: McpToolDef[], scopedTags: readonly string[]): void {
  for (const tool of tools) {
    const rule = TAG_SCOPE[tool.name];
    if (rule !== undefined && rule !== "refused") continue;
    tool.execute = () => {
      throw tagScopedToolRefusal(tool.name, scopedTags);
    };
  }
}

/** What {@link applyTagScopeWrappers} needs from the door. */
export interface TagScopeContext {
  store: Store;
  /** The key's tag allowlist (`scoped_tags`), or null for a key with none. */
  scopedTags: string[] | null;
  /** The folders a grant holds the key to, beside its types (S15); null: anywhere. Required, so no door leaves it out. */
  scopedPaths: readonly string[] | null;
  /** The key's skills pin (T-641 K2), if any: hides the skills it withholds, without the tag-scoped deny. */
  skillsPin?: string | null;
  /** The key is under a 1.0 grant: no version history is visible until versions record their types. */
  grant?: boolean;
  /** The vault's `private_tags` (a box reads vault.yaml). */
  privateTags: PrivateTagsHost;
  /** Shared with the engine's visibility predicates: filled with the resolved allowlist before any tool runs. */
  allowedHolder?: { value: Set<string> | null };
}

/**
 * The vault projection as a tag-scoped key may see it (#271): `tags` to the allowed names, `indexed_fields` to the
 * fields an allowed tag declares, each with only its allowed declarers. Aggregate stats and the static `query_hints`
 * pass through. The JSON `vault-info` wrapper and the connect-time brief both use it, so they agree.
 */
export function filterProjectionByScope(projection: VaultProjection, allowed: Set<string>): VaultProjection {
  return {
    ...projection,
    tags: projection.tags.filter((t) => allowed.has(t.name)),
    indexed_fields: projection.indexed_fields
      .map((f) => ({ ...f, tags: f.tags.filter((t) => allowed.has(t)) }))
      .filter((f) => f.tags.length > 0),
  };
}

/**
 * Wrap read-tool execute() functions to filter results down to what the
 * token's `scoped_tags` allowlist permits. No-op when the token is
 * unscoped — the wrappers fast-path on `auth.scoped_tags === null` so
 * unscoped sessions retain identical pre-tag-scope behavior.
 *
 * Read tools handled here:
 *   - query-notes: filter single-note returns + result lists
 *   - list-tags:   filter to allowlisted tags + descendants
 *   - find-path:   require both endpoints (and every hop) in scope
 *   - vault-info:  filter projection.tags + projection.indexed_fields
 *                  to entries an in-scope tag contributes to
 *
 * Mutating-tool gating happens in handleScopedMcp at the verb-scope layer
 * (`vault:write` for create/update/delete-note, `vault:admin` for the
 * tag-schema/taxonomy tools since the write/admin re-tier) AND inside each
 * tool's wrapper here, so a tag-scoped token — whatever verb it holds —
 * can't mutate outside its allowlist. See applyTagScopeWriteGuards.
 */
export function applyTagScopeWrappers(tools: McpToolDef[], ctx: TagScopeContext): void {
  const scopedTags = ctx.scopedTags ?? null;
  const scoped = Boolean(scopedTags && scopedTags.length > 0);
  const skillsPin = ctx.skillsPin ?? null;
  // Deny by default first (T-700 K-8): a tool this file has no wrapper for is refused to a tag-scoped key, whatever
  // the wrappers below do. A skills pin alone narrows, but is not held to the tag-scoped set.
  if (ctx.scopedTags != null) denyUnscopedTools(tools, ctx.scopedTags);
  if (!scoped && !skillsPin) return;
  const store = ctx.store;
  const allowedHolder = ctx.allowedHolder;
  // Lazy: only build the expanded allowlist on first tool call.
  let allowedPromise: Promise<Set<string> | null> | null = null;
  const getAllowed = (): Promise<Set<string> | null> => {
    if (!scoped) return Promise.resolve(null);
    if (!allowedPromise) {
      allowedPromise = expandTokenTagScope(store, scopedTags, ctx.scopedPaths, ctx.privateTags).then((a) => {
        // Publish the resolved allowlist into the shared holder so the
        // expand-visibility predicate (wired in generateScopedMcpTools and
        // baked into the query-notes expand context) sees the same set.
        // The query-notes wrapper awaits getAllowed() before calling the
        // core execute that runs expansion, so the holder is populated in
        // time. Security review: closes the expand_links content leak.
        if (allowedHolder) allowedHolder.value = a;
        return a;
      });
    }
    return allowedPromise;
  };
  const rawTags = scoped ? scopedTags : null;
  const isVisible = (note: Note, allowed: Set<string> | null = allowedHolder?.value ?? null): boolean =>
    noteVisibleWithSkillsPin(store.db, note, allowed, rawTags, skillsPin);
  const skillsHiddenNow = (): boolean => Boolean(skillsPin && skillsHiddenForPin(store.db, skillsPin));

  // Apply every scope scrub a returned note needs, in one place:
  //
  //  1. `links` (present when the caller set `include_links`) need nothing
  //     here: since T-655 the grouped read takes this key's view and leaves
  //     out hidden far ends and the types it may not see (core link-reads.ts).
  //  2. `validation_status` (vault#555 auth review) — a note the caller can
  //     see may ALSO carry an out-of-scope co-tag whose schema would
  //     otherwise leak (field name / type / enum values, the #560 class).
  //  3. the note's OWN `.tags` array (vault#568) — being admitted via one
  //     in-scope tag must not disclose the NAMES of its out-of-scope
  //     co-tags. This is the same leak class as (2) through a plainer field.
  //
  // (1) and (2) mutate in place; (3) is non-mutating and may return a NEW
  // object, so callers must use the RETURN VALUE, never rely on the mutation.
  //
  // Ordering invariant: reading `allowedHolder.value` here is safe ONLY
  // because every wrapper that calls scrubNoteForScope first does
  // `await getAllowed()` (which populates the holder) before `orig(params)`
  // and before this scrub runs. So by the time we read `holder.value` it is
  // the resolved allowlist, never the initial `null`. The `?? null` fallback
  // is the unscoped/holder-absent path.
  const scrubNoteForScope = (n: any): any => {
    // 0.9.2: a near_name warning on a new type names an existing type; keep it only when that type is in scope.
    if (scoped && n && Array.isArray(n.warnings)) {
      const allowed = allowedHolder?.value ?? null;
      n.warnings = n.warnings.filter((w: any) => w?.code !== "near_name" || w?.kind !== "type" || (allowed !== null && allowed.has(w.nearest)));
    }
    if (scoped && n && n.validation_status) {
      const scrubbed = scrubValidationStatusByScope(n.validation_status, allowedHolder?.value ?? null, rawTags);
      if (scrubbed === undefined) delete n.validation_status;
      else n.validation_status = scrubbed;
    }
    const out = scoped ? scrubNoteTagsByScope(n, allowedHolder?.value ?? null, rawTags) : n;
    // T-476: `applet_manifest` says the record is a `parachute/applet`. A key that can't see that type isn't told so
    // (the co-tag rule above: a reply names only names in scope).
    const namesApplet = (xs: unknown) => Array.isArray(xs) && xs.includes("parachute/applet");
    if (scoped && out && Array.isArray(out.warnings) && !namesApplet(out.types) && !namesApplet(out.tags)) {
      out.warnings = out.warnings.filter((w: any) => w?.code !== "applet_manifest");
      if (out.warnings.length === 0) delete out.warnings;
    }
    return out;
  };

  /**
   * Re-decide a write response's `ambiguous_link` warnings against the
   * caller's OWN sub-vault (vault#707's rule, write side). `candidate_count`
   * is derived vault-wide, so a `work`-scoped writer saving `[[Dup]]` would
   * otherwise learn from `candidate_count: 2` that a second `Dup` exists in a
   * scope it cannot see — the same oracle vault#707 closed on `query-notes`,
   * reachable through `create-note` / `update-note` instead. Same visibility
   * model as `ambiguityVisible` / `nearTraversable` in generateScopedMcpTools
   * (`noteWithinTagScope` by note id), and the same decision function in core
   * (`visibleResolutionCount`), so the surfaces cannot drift.
   *
   * Ordering: identical to `scrubNoteForScope` above — every write wrapper
   * `await getAllowed()`s before `orig(params)`, so `allowedHolder.value` is
   * the resolved allowlist by the time this runs.
   */
  const scrubWriteNote = (n: any): any => {
    const scrubbed = scrubNoteForScope(n);
    if (!scrubbed || !Array.isArray(scrubbed.warnings)) return scrubbed;
    const visible = (noteId: string) =>
      noteVisibleWithSkillsPin(
        store.db,
        { id: noteId, tags: getNoteTags(store.db, noteId) } as Note,
        allowedHolder?.value ?? null,
        rawTags,
        skillsPin,
      );
    const warnings = narrowLinkWarningsForVisibility(store.db, scrubbed.warnings, visible);
    if (warnings.length === 0) {
      const { warnings: _dropped, ...rest } = scrubbed;
      return rest;
    }
    return { ...scrubbed, warnings };
  };

  /**
   * Shape dispatcher for the WRITE tools (vault#568). `create-note` and
   * `update-note` echo the stored note, so they leak exactly what the read
   * paths leak — and a no-op `update-note` would otherwise be a one-call
   * bypass of the read-path scrub. Their result is a single note, a `notes`
   * array (batch), or a `{created, ids, failed}` batch summary (no note
   * bodies → nothing to scrub). Errors (`{error, error_type}`) pass through.
   */
  const scrubWriteResult = (result: any): any => {
    if (!result || typeof result !== "object") return result;
    if (Array.isArray(result)) return result.map(scrubWriteNote);
    if ("error" in result) return result;
    if (Array.isArray((result as any).notes)) {
      return { ...result, notes: (result as any).notes.map(scrubWriteNote) };
    }
    if ("id" in result && "tags" in result) return scrubWriteNote(result);
    return result;
  };

  /**
   * Neutralise out-of-scope tags NAMED IN THE QUERY (vault#675) before core
   * ever runs. Without this a scoped session could ask `query-notes { tag:
   * "project-manhattan" }` and read the answer off hit/miss — a co-tagged
   * note is in scope via its OTHER tag, so it survived the result filter
   * below and confirmed the guessed name. Rewriting the input (rather than
   * emptying the output) keeps the response byte-identical to the same call
   * naming a tag that doesn't exist, in every shape this tool returns —
   * including the `aggregate` rollup and the `next_cursor` envelope, which
   * an output-side patch could not reproduce. `exclude_tags` is rewritten on
   * the same terms (core skips an exclude clause that can't match, so it
   * excludes nothing — again exactly a nonexistent tag). Aliases mirror
   * core's `exclude_tags ?? excludeTags ?? exclude_tag` resolution order.
   */
  const QUERY_TAG_PARAMS = ["tag", "type", "exclude_type", "exclude_tags", "excludeTags", "exclude_tag"] as const;
  const scopeQueryTagParams = (params: any, allowed: Set<string> | null): any => {
    if (!params || typeof params !== "object") return params;
    let next = params;
    for (const key of QUERY_TAG_PARAMS) {
      if (params[key] === undefined) continue;
      // `type` / `exclude_type` take a comma list ("task,project"); scope each name, not the whole string.
      const value = (key === "type" || key === "exclude_type") && typeof params[key] === "string" && params[key].includes(",")
        ? parseTypeListParam(params[key])
        : params[key];
      const scoped = scopeQueryTagParam(value, allowed, rawTags);
      if (scoped === params[key]) continue;
      if (next === params) next = { ...params };
      next[key] = scoped;
    }
    return next;
  };

  const forbidden = (msg: string): unknown => ({
    error: "Forbidden",
    error_type: "tag_scope_violation",
    message: `${msg}${rawTags ? ` (token tag-allowlist: ${rawTags.join(", ")})` : ""}`,
    ...(rawTags ? { scoped_tags: rawTags } : {}),
  });

  const isAggregateRow = (r: unknown): boolean =>
    r !== null && typeof r === "object" && !Array.isArray(r)
    && "group" in r && "value" in r && !("id" in r) && !("tags" in r);

  wrapReadTool(tools, "query-notes", async (orig, params) => {
    const allowed = await getAllowed();
    const visPred = (n: Note) => isVisible(n, allowed);
    const hiddenSkills = skillsHiddenNow();
    // Check history visibility before materialisation can throw a content error.
    const historyId = (params as any)?.versions?.note_id;
    if ((allowed || skillsPin) && typeof historyId === "string") {
      // Resolve among visible notes only, like every other reference: a
      // hidden note at the path never shadows a visible one (path.ext,
      // title). Whatever doesn't resolve — missing, or matching only hidden
      // notes — gets one answer (vault#738's shape, echoing the caller's own
      // ref), so the response never tells the two apart.
      const note = resolveNote(store.db, historyId, visPred);
      if (!note) {
        // Scoped or pinned, a deleted note (no live tags to check) fails closed.
        if (allowed || skillsPin) return { error: "Note not found", error_type: "not_found", id: historyId };
      } else if (!visPred(note)) {
        return { error: "Note not found", error_type: "not_found", id: historyId };
      }
      // Under a grant no version is visible until versions record their types (routes.ts TagScopeCtx.noHistory).
      // Nor under a skills pin (T-641 K2): a past version may hold skill text the member never read.
      if (ctx.grant || skillsPin) {
        const v = (params as any).versions;
        if (v.version_ix !== undefined || v.import_ix !== undefined || v.origin !== undefined) return { error: "Version not found", error_type: "not_found", id: historyId };
        return { versions: [], total: 0 };
      }
      // T-685 P0: a tag-scoped key reads no history (versions don't record the tags they had then), whatever else the
      // call carries: nothing of it reaches core.
      if (allowed) {
        return forbidden("query-notes versions: version history is not available to tag-scoped keys because revisions do not yet record historical tags");
      }
    }
    // vault#738 review: scope before any note-dependent resolution/error
    // path. Otherwise content-range validation and ambiguous-path candidates
    // distinguish a hidden note from a missing one (and may expose ULIDs).
    // Incompatible aggregate/versions combinations still reach core's loud
    // parameter validation before any single-note lookup.
    const singleRef = (params as any)?.id;
    if ((allowed || skillsPin) && typeof singleRef === "string" && singleRef
        && (params as any).aggregate === undefined && !(params as any).versions) {
      try {
        const note = resolveNote(store.db, singleRef, visPred);
        if (!note || !visPred(note)) {
          return { error: "Note not found", error_type: "not_found", id: singleRef };
        }
      } catch (e: any) {
        // Never surface global ambiguous-path candidates to a scoped caller.
        // An ambiguous reference is deliberately unresolved; use an explicit
        // note ID to address an in-scope candidate.
        if (e?.code === "AMBIGUOUS_PATH") {
          return { error: "Note not found", error_type: "not_found", id: singleRef };
        }
        throw e;
      }
    }
    // Anchor must itself be visible (mirrors REST): otherwise a near walk
    // rooted at a hidden note would count/return visible notes beneath it.
    const nearRef = (params as any)?.near?.note_id;
    if ((allowed || skillsPin) && typeof nearRef === "string") {
      let anchor: Note | null = null;
      try { anchor = resolveNote(store.db, nearRef, visPred); } catch { anchor = null; }
      if (!anchor || !visPred(anchor)) {
        return { error: "Anchor note not found", error_type: "not_found", note_id: nearRef };
      }
    }
    // T-641 K2: explicit query for skill records while skills_pin withholds them returns empty + one withheld indicator.
    if (
      hiddenSkills &&
      singleRef === undefined &&
      !(params as any)?.versions &&
      (params as any)?.aggregate === undefined &&
      queryAsksForSkills(store.db, (params as any)?.type, (params as any)?.tag)
    ) {
      return { notes: [], withheld: true };
    }
    const result = await orig(allowed ? scopeQueryTagParams(params, allowed) : params);
    const hiddenAfter = skillsHiddenNow();
    if (!allowed && !skillsPin) return result;
    // `aggregate` mode returns `[{group, value}]` rollup rows — no `.tags`
    // to post-filter (and `noteWithinTagScope` would wrongly drop every
    // row, since an absent `.tags` reads as "out of scope"). WHICH NOTES
    // count was already narrowed INSIDE core via the `aggregateVisibility`
    // predicate (see `generateScopedMcpTools`): fetch the full filtered
    // set, keep only allowlisted notes, THEN aggregate.
    //
    // That note-level narrowing is NOT sufficient on its own under
    // `group_by: "tag"`, though: a note can be in scope via one tag while
    // ALSO carrying an out-of-scope co-tag (the same class of leak
    // `scrubValidationStatusByScope` closes for `validation_status`), and a
    // tag rollup's `group` values ARE tag names — the co-tag would surface
    // directly as a group. Scrub group NAMES here, the same way every other
    // tag-shaped output on this wrapper is scrubbed.
    // vault#738: key on the RESULT shape (rollup rows), not on the params —
    // any early-return mode core answers before aggregating (e.g. `id`) must
    // still fall through to the per-note scope filter below.
    if ((params as any).aggregate && Array.isArray(result) && result.every(isAggregateRow)) {
      const groupBy = (params as any).aggregate?.group_by;
      // Schema 34: a type rollup's groups are type names, scrubbed the same way.
      if (allowed && (groupBy === "tag" || groupsByTypeName(store.db, groupBy)) && Array.isArray(result)) {
        return result.filter(
          (r: any) => typeof r?.group === "string" && tagVisibleInScope(r.group, allowed, rawTags),
        );
      }
      return result;
    }
    if (result && typeof result === "object" && (
      ("versions" in result && Array.isArray((result as any).versions) && "total" in result)
      || ("version_ix" in result && "content" in result) || ("origin" in result && result.origin === "git-import" && "import_ix" in result)
      || ("version_ix" in result && "error" in result)
    )) {
      const id = (params as any).versions.note_id;
      const note = resolveNote(store.db, id, visPred);
      if ((!note && (allowed || hiddenAfter)) || (note && !visPred(note))) {
        return { error: "Note not found", error_type: "not_found", id };
      }
      if (allowed) {
        return forbidden("query-notes versions: version history is not available to tag-scoped keys because revisions do not yet record historical tags");
      }
      return result;
    }
    // Possible response shapes (vault#550 added the `warnings` variants):
    //   - Array (legacy list, no cursor, no warnings)
    //   - `{notes, next_cursor}` (cursor mode, vault#313)
    //   - `{notes, warnings}` (warnings present, not in cursor mode)
    //   - `{notes, next_cursor, warnings}` (both)
    //   - `{...note}` with `id`+`tags` (single-note by id)
    if (Array.isArray(result)) {
      return result
        .filter((n: any) => visPred(n))
        .map(scrubNoteForScope);
    }
    if (
      result &&
      typeof result === "object" &&
      "notes" in result &&
      Array.isArray((result as any).notes)
    ) {
      const r = result as { notes: any[]; next_cursor?: string | null; warnings?: unknown };
      return {
        notes: r.notes
          .filter((n: any) => visPred(n))
          .map(scrubNoteForScope),
        ...("next_cursor" in r ? { next_cursor: r.next_cursor } : {}),
        // `scan` is kept: it names only the caller's own fields (0.9.2).
        // Every other warning is intentionally DROPPED for a tag-scoped session: core's
        // `collectUnknownTagWarnings` (core/src/query-warnings.ts) resolves
        // `did_you_mean` against the FULL vault-wide tag catalog, which
        // would leak an out-of-scope tag's existence/name to a token that
        // can't otherwise see it — the same "no leak across the scope
        // boundary" stance this file takes everywhere else (see
        // docs/contracts/tag-scoped-tokens.md). Unscoped sessions keep
        // `warnings` untouched via the `!allowed` early return above.
        ...(allowed || hiddenAfter ? scopeSafeWarnings(r.warnings) : (r.warnings ? { warnings: r.warnings } : {})),
      };
    }
    if (result && typeof result === "object" && "id" in result && "tags" in result) {
      return visPred(result as any)
        // vault#738: echo the caller's own reference, never the resolved
        // ULID — otherwise a path/title lookup is an existence oracle that
        // also hands back the out-of-scope note's canonical id.
        ? scrubNoteForScope(result)
        : { error: "Note not found", error_type: "not_found", id: (params as any).id ?? null };
    }
    return result;
  });

  wrapReadTool(tools, "list-tags", async (orig, params) => {
    const allowed = await getAllowed();
    // Single-tag detail (`{tag}` param) — the non-array shape the old
    // wrapper silently passed through, which leaked BOTH the full record of
    // an existing out-of-scope tag (vault#560) AND, post-#550, a vault-wide
    // `did_you_mean` suggestion for a nonexistent one. This wrapper is the
    // enforcement layer for tag scope on this tool; core's list-tags stays
    // scope-unaware by architecture (same division as every other wrapper
    // in this file).
    if (!allowed && !skillsPin) return await orig(params);
    if (allowed) {
      const singleTag = typeof (params as any).tag === "string" ? ((params as any).tag as string) : null;
      if (singleTag !== null && !allowed.has(singleTag)) {
        // Out-of-scope name — whether the tag exists or not. Same
        // "tag_not_found, no leak" shape as the REST handlers' early-return,
        // and deliberately NO did_you_mean (any suggestion would be computed
        // vault-wide). Short-circuits BEFORE core runs, so the full record /
        // suggestion is never even computed.
        return { error: "Tag not found", error_type: "tag_not_found", tag: singleTag };
      }
    }
    const result = await orig(params);
    if (Array.isArray(result)) {
      const afterScope = allowed
        ? await scrubTagCountsForPrivateTags(store, result.filter((t: any) => allowed.has(t.name)), allowed)
        : result;
      return await scrubTagCountsForHiddenSkills(store, afterScope, skillsPin, allowed);
    }
    // Schema 34 `list-types` envelope: `{ types: [...], also: { tags, hidden } }`.
    if (result && typeof result === "object" && Array.isArray((result as any).types)) {
      const list = (result as any).types as any[];
      const afterScope = allowed
        ? await scrubTagCountsForPrivateTags(store, list.filter((t: any) => allowed.has(t.name)), allowed)
        : list;
      const afterSkills = await scrubTagCountsForHiddenSkills(store, afterScope, skillsPin, allowed);
      return {
        ...(result as Record<string, unknown>),
        types: afterSkills,
        ...(allowed ? { also: { tags: 0, hidden: 0 } } : {}),
      };
    }
    // Single-tag/type detail carries counts too: scrub private_tags and withheld skills.
    if (result && typeof result === "object" && typeof (result as any).count === "number" && typeof (result as any).name === "string") {
      const afterPrivate = allowed
        ? await scrubTagCountsForPrivateTags(store, [result as any], allowed)
        : [result as any];
      const [scrubbed] = await scrubTagCountsForHiddenSkills(store, afterPrivate, skillsPin, allowed);
      return scrubbed;
    }
    // In-scope single-tag miss (nonexistent but allowlisted name): core's
    // tag_not_found may carry a vault-wide `did_you_mean` — keep it only
    // when the suggestion itself is inside the allowlist.
    if (
      allowed &&
      result &&
      typeof result === "object" &&
      (result as any).error_type === "tag_not_found" &&
      typeof (result as any).did_you_mean === "string" &&
      !allowed.has((result as any).did_you_mean)
    ) {
      const { did_you_mean: _dropped, ...scrubbed } = result as Record<string, unknown>;
      return scrubbed;
    }
    return result;
  });

  wrapReadTool(tools, "find-path", async (orig, params) => {
    const allowed = await getAllowed();
    const visPred = (n: Note) => isVisible(n, allowed);
    let result: unknown;
    try {
      result = await orig(params);
    } catch (e: any) {
      // An end the session can't see doesn't resolve (resolveVisibility); it
      // reads as "no path", the same as a path through a hidden note.
      if ((allowed || skillsPin) && e?.error_type === "not_found") return null;
      throw e;
    }
    if ((!allowed && !skillsPin) || !result || typeof result !== "object" || !("path" in result)) return result;
    const ids = (result as any).path as string[];
    for (const id of ids) {
      const note = await store.getNote(id);
      if (!note || !visPred(note)) {
        return null;
      }
    }
    return result;
  });

  // vault-info projection (#271): filter the tags catalog to in-scope tags
  // and the indexed_fields catalog to fields with at least one in-scope
  // declarer. Within each surviving indexed_fields entry, also drop
  // out-of-scope declarer names from the `tags` array — a token scoped to
  // `task` shouldn't learn that `project` declares `status` too. Other
  // top-level keys (name, description, query_hints, stats) pass through:
  // counts are aggregate and existing pre-#271 behavior already returned
  // them to scoped tokens. The same `filterProjectionByScope` helper backs
  // `getServerInstruction` so the JSON tool and the connect-time markdown
  // brief stay in lockstep.
  wrapReadTool(tools, "vault-info", async (orig, params) => {
    const allowed = await getAllowed();
    const result = await orig(params);
    const hidden = skillsHiddenNow();
    if ((!allowed && !hidden) || !result || typeof result !== "object") return result;
    const r = result as Record<string, unknown> & Partial<VaultProjection>;
    if (allowed) {
      const partial: VaultProjection = {
        tags: Array.isArray(r.tags) ? r.tags : [],
        indexed_fields: Array.isArray(r.indexed_fields) ? r.indexed_fields : [],
        query_hints: Array.isArray(r.query_hints) ? r.query_hints : [],
        // Unused by filterProjectionByScope (map is handled separately below,
        // via a live recompute) — a placeholder to satisfy VaultProjection's
        // shape.
        map: { total_notes: 0, tags: [], path_buckets: [], unfiled_notes: 0 },
      };
      const filtered = filterProjectionByScope(partial, allowed);
      r.tags = filtered.tags;
      r.indexed_fields = filtered.indexed_fields;
    }
    // `map` (front-door structural rollup): post-hoc filtering the unscoped
    // aggregate isn't possible for path-bucket counts (they need per-note
    // tag membership, not just a tag-name allowlist over a precomputed
    // rollup) — so re-run the cheap grouped-count query restricted to the
    // resolved allowlist instead of filtering `orig`'s unscoped result.
    // vault#766: `scopedCountFilter` also drops notes hidden by a private
    // tag (deny wins) and zeroes everything for a fail-closed scope.
    // T-419: stats count the same visible notes as map (one filter for both).
    // (T-641 K2: the count filter also drops skills a skills_pin withholds.)
    const countScope = r.map || r.stats ? scopedCountFilterWithSkillsPin(store, allowed, skillsPin) : undefined;
    if (r.map && countScope) r.map = getVaultMap(store.db, countScope);
    if (r.stats && countScope) r.stats = getVaultStats(store.db, countScope);
    if (hidden) r.skills_withheld = true;
    return r;
  });

  // ---- Write-side guards ----
  //
  // The verb-scope check (`vault:write` for note ops, `vault:admin` for the
  // tag-schema/taxonomy ops post-re-tier) is enforced at the dispatch layer
  // in handleScopedMcp. These wrappers add the second axis: a scoped token
  // can only mutate within its tag-allowlist, never outside it. Tag
  // operations (`update-tag`, `delete-tag`, `rename-tag`, `merge-tags`) gate
  // on the tag name(s) themselves; note operations gate on the prospective
  // tag set.

  // migrate (0.9.2) rewrites every record carrying the type, including ones
  // outside the allowlist, and its plan lists them: vault-wide, refused for tag-scoped sessions.
  if (scoped) {
    wrapReadTool(tools, "migrate-field", async () => {
      throw Object.assign(new Error("Forbidden: migrate changes every record of a type, beyond this pass's tags"), forbidden("migrate changes every record of the type, including ones outside the allowlist") as object);
    });
  }

  wrapReadTool(tools, "create-note", async (orig, params) => {
    const allowed = await getAllowed();
    if (!allowed) return scrubWriteResult(await orig(params));
    // Single or batch shape: `{notes: [...]}` is the batch form (mirrors HTTP).
    const items = Array.isArray((params as any).notes)
      ? (params as any).notes
      : [params];
    for (const raw of items) {
      // T-318 §8a: `types` are memberships too; check them with the tags.
      const item = mergeTypesIntoTags(raw as Record<string, unknown>, "create");
      const itemTags = Array.isArray((item as any).tags) ? ((item as any).tags as string[]) : [];
      if (!tagsWithinScope(itemTags, allowed, rawTags)) {
        return forbidden("create-note: every note must carry at least one tag in the token's allowlist");
      }
    }
    // `if_exists` scope enforcement (vault#555 auth-review must-fix) is NOT
    // done here as a wrapper pre-check — that would miss core's concurrent-
    // INSERT race backstop. Instead the `ifExistsVisible` predicate wired into
    // generateMcpTools above fires INSIDE core's `applyExistingNote`, covering
    // both the proactive site and the race-backstop site with one guard. The
    // `await getAllowed()` at the top of this wrapper populates the shared
    // `allowedHolder` the predicate reads, before core's execute runs.
    // vault#568 — scrub the echoed note(s): under `if_exists: ignore|update|
    // replace` the response is a PRE-EXISTING note whose co-tags this caller
    // never supplied and must not learn.
    return scrubWriteResult(await orig(params));
  });

  wrapReadTool(tools, "update-note", async (orig, params) => {
    const allowed = await getAllowed();
    const items = Array.isArray((params as any).notes)
      ? (params as any).notes
      : [params];
    for (const raw of items) {
      const item = mergeTypesIntoTags(raw as Record<string, unknown>, "update");
      const id = (item as any).id ?? (item as any).note_id;
      if (!id) continue;
      const existing = await store.getNote(id as string);
      if (existing && !isVisible(existing, allowed)) {
        return { error: "Note not found", error_type: "not_found", id };
      }
      if (allowed) {
        if (!existing) return { error: "Note not found", error_type: "not_found", id };
        const { projected, added, removed } = projectTagUpdate(existing.tags, (item as any).tags?.add, (item as any).tags?.remove);
        if (!tagsWithinScope(projected, allowed, rawTags, added, removed)) {
          return forbidden("update-note: post-update tag set must satisfy the token's allowlist");
        }
      }
    }
    // vault#568 — scrub the echoed note(s). Without this a no-op update-note
    // is a one-call bypass of the read-path `.tags` scrub. Also closes two
    // pre-existing parity gap on this tool: `validation_status` (#555 wired
    // the scrub to the read paths only).
    return scrubWriteResult(await orig(params));
  });

  wrapReadTool(tools, "delete-note", async (orig, params) => {
    const allowed = await getAllowed();
    const id = (params as any).id ?? (params as any).note_id;
    if (id) {
      const existing = await store.getNote(id as string);
      if ((allowed && !existing) || (existing && !isVisible(existing, allowed))) {
        return { error: "Note not found", error_type: "not_found", id };
      }
    }
    // `ids` (T-412) is left to core: delete-note resolves every entry among the notes this session can see
    // (resolveVisibility) before deleting any, and with eraseHistory "visible" refuses an already-deleted id.
    // contracts/suites/safety/forget.test.ts pins both for a tag-scoped pass.
    return await orig(params);
  });

  wrapReadTool(tools, "update-tag", async (orig, params) => {
    const allowed = await getAllowed();
    if (!allowed) return await orig(params);
    const tag = (params as any).tag ?? (params as any).name;
    if (typeof tag === "string" && !allowed.has(tag)) {
      return forbidden(`update-tag: tag "${tag}" is outside the token's allowlist`);
    }
    // Scope gap 6: its parents too, or it could pour its notes into another key's reach.
    const parents = (params as any).parent_names;
    if (Array.isArray(parents) && parents.some((p) => typeof p !== "string" || !tagVisibleInScope(stripTagHash(p), allowed, rawTags))) {
      return forbidden("update-tag: a parent in parent_names is outside the token's allowlist");
    }
    try {
      const result: any = await orig(params);
      if (result && typeof result === "object") delete result.over_limit; // counts records the session can't see
      // 0.9.2 near_name warnings come from core's vault-wide name lists: keep a
      // type warning only when the existing type is in scope, a field warning
      // only when a type the caller may see declares the field.
      if (result && typeof result === "object" && Array.isArray(result.warnings)) {
        const kept = result.warnings
          .map((w: any) =>
            w?.code === "near_name" && w.kind === "field" && Array.isArray(w.declared_by)
              ? { ...w, declared_by: w.declared_by.filter((t: string) => allowed.has(t)) }
              : w)
          .filter((w: any) =>
            w?.code !== "near_name" || (w.kind === "type" ? allowed.has(w.nearest) : Array.isArray(w.declared_by) && w.declared_by.length > 0));
        const { warnings: _w, ...rest } = result;
        return kept.length > 0 ? { ...rest, warnings: kept } : rest;
      }
      return result;
    } catch (err: any) {
      // Tag-scope scrub for cross-tag field conflicts (vault#554
      // auth-and-scope fold). Core's validation scans EVERY tag's schema
      // (scope-unaware by architecture), so its TagFieldConflictError can
      // name an OUT-OF-SCOPE tag and reveal its declared type/flag in both
      // the violation entries and the error message. The write stays
      // rejected — schema integrity is scope-independent — but re-throw
      // with scrubbed violations (out-of-scope declarers generalized, no
      // tag name / declared type, `other_tag` dropped; in-scope declarers
      // keep full detail). Rebuilding via the constructor also rebuilds
      // the top-level message from the scrubbed entries. Same pattern as
      // the list-tags `did_you_mean` scrub above.
      if (err && err.code === "TAG_FIELD_CONFLICT" && Array.isArray(err.violations)) {
        throw new TagFieldConflictError(
          err.tag ?? (tag as string),
          scrubTagFieldViolationsByScope(err.violations, allowed),
        );
      }
      // Same leak through the OTHER door (wire-review interaction): a
      // both-indexed cross-tag type conflict deliberately bypasses the
      // pre-check (preserving its declareField → invalid_indexed_field
      // contract), and declareField's IndexedFieldError message names the
      // other declarer tag(s). Generalize for scoped callers; solo
      // own-field IndexedFieldErrors (no declarer_tags) pass untouched.
      if (err instanceof IndexedFieldError) {
        throw scrubIndexedFieldConflictError(err, allowed);
      }
      // parent_names cycle guard (vault#552) — the hierarchy `upsertTagRecord`
      // validates against is vault-wide (scope-unaware by architecture), so
      // the cycle path can name an out-of-scope tag. Same "write stays
      // rejected, path gets generalized" posture as the field-conflict scrub
      // above.
      if (err instanceof ParentCycleError) {
        throw scrubParentCycleError(err, allowed);
      }
      throw err;
    }
  });

  wrapReadTool(tools, "delete-tag", async (orig, params) => {
    const allowed = await getAllowed();
    if (!allowed) return await orig(params);
    const tag = (params as any).tag ?? (params as any).name;
    if (typeof tag === "string" && !allowed.has(tag)) {
      return forbidden(`delete-tag: tag "${tag}" is outside the token's allowlist`);
    }
    const result = await orig(params);
    // Referential-integrity refusal (vault#552) — scrub out-of-scope
    // referencing tag names before returning. The delete stays refused
    // either way; only the response's tag-name visibility changes.
    if (result && typeof result === "object" && (result as any).error_type === "tag_referenced_as_parent") {
      return {
        ...(result as Record<string, unknown>),
        referencing_tags: scrubReferencingTagsByScope((result as any).referencing_tags ?? [], allowed),
      };
    }
    return result;
  });

  // rename-tag / merge-tags (vault#552 — MCP parity with the pre-existing
  // REST engine). Same tag-scope posture as update-tag/delete-tag: every
  // tag NAMED in the request (source(s) + target, or old/new name) must be
  // inside the caller's allowlist — a rename/merge that pulls a tag out of
  // scope (or in) is a privilege-boundary move, refuse the whole op before
  // it reaches core.
  wrapReadTool(tools, "rename-tag", async (orig, params) => {
    const allowed = await getAllowed();
    if (!allowed) return await orig(params);
    const oldName = (params as any).old_name ?? (params as any).from ?? (params as any).tag;
    const newName = (params as any).new_name ?? (params as any).to;
    for (const t of [oldName, newName]) {
      if (typeof t === "string" && !allowed.has(t)) {
        return forbidden(`rename-tag: tag "${t}" is outside the token's allowlist`);
      }
    }
    return await orig(params);
  });

  wrapReadTool(tools, "merge-tags", async (orig, params) => {
    const allowed = await getAllowed();
    if (!allowed) return await orig(params);
    const sources = Array.isArray((params as any).sources) ? ((params as any).sources as unknown[]) : [];
    const target = (params as any).target;
    for (const t of [...sources, target]) {
      if (typeof t === "string" && !allowed.has(t)) {
        return forbidden(`merge-tags: tag "${t}" is outside the token's allowlist`);
      }
    }
    return await orig(params);
  });

  // doctor (vault#552) — the scan itself is re-run with the caller's
  // expanded allowlist rather than post-filtering the unscoped result, so
  // aggregate counts (findings summary) never reflect out-of-scope data.
  wrapReadTool(tools, "doctor", async (orig, params) => {
    const allowed = await getAllowed();
    if (params.deep && skillsPin) return forbidden("deep history audit requires an unrestricted session");
    const scope = doctorScopeWithSkillsPin(store.db, allowed, rawTags, skillsPin);
    if (!scope) return await orig(params);
    if (params.deep) return forbidden("deep history audit requires an unrestricted session");
    return runDoctorScan(store.db, scope);
  });

  // Every tool resolves an id/path/title through `resolveVisibility`
  // (generateScopedMcpTools), which reads the allowlist from the shared
  // holder synchronously. Resolve it before any tool runs, not only in the
  // tools wrapped above, so no reference is resolved against an empty holder.
  for (const tool of tools) {
    wrapReadTool(tools, tool.name, async (orig, params) => {
      await getAllowed();
      return await orig(params);
    });
  }
}

export function wrapReadTool(
  tools: McpToolDef[],
  name: string,
  wrapper: (orig: (params: Record<string, unknown>) => Promise<unknown>, params: Record<string, unknown>) => Promise<unknown>,
): void {
  const tool = tools.find((t) => t.name === name);
  if (!tool) return;
  // McpToolDef.execute returns `unknown | Promise<unknown>` (sync OR async).
  // Adapt to the wrapper's strictly-async signature so wrappers can `await
  // orig(params)` uniformly without re-checking each tool.
  const orig = tool.execute;
  const origAsync = (params: Record<string, unknown>): Promise<unknown> =>
    Promise.resolve(orig(params));
  tool.execute = (params) => wrapper(origAsync, params);
}


/** The warnings a tag-scoped session may see: those that carry no tag or record information (`scan`, how a hybrid search ran, that a search fell back to any word, and that the limit was cut). */
function scopeSafeWarnings(warnings: unknown): { warnings?: unknown[] } {
  if (!Array.isArray(warnings)) return {};
  // `search_auto` and `semantic_unavailable` (hybrid search) say how the search ran, not what is in the vault.
  // `limit_clamped` carries only the limit asked for and the one applied. `hidden_type_no_vectors` counts only records
  // the session can see, and names a type only when the call named it.
  const kept = warnings.filter((w) => ["scan", "search_auto", "semantic_unavailable", "search_any_word", "limit_clamped", "hidden_type_no_vectors"].includes((w as { code?: unknown } | null)?.code as string));
  return kept.length > 0 ? { warnings: kept } : {};
}
