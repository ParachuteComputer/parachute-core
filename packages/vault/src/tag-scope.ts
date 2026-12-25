/**
 * Box wrapper over `core/src/rest/scope.ts` (T-700 Pass 2 K-1a).
 *
 * Supplies the box's `private_tags` reader (`getVaultNameForStore` +
 * `readPrivateTagsConfig` from `vault.yaml`) to the portable engine's
 * tag-scope and skills-pin enforcement so every existing box caller and test
 * runs unedited.
 */

import type { Store } from "../core/src/types.ts";
import type { PrivateTagsHost, PrivateTagsState } from "../core/src/rest/host.ts";
import {
  expandTokenTagScope as expandTokenTagScopeCore,
  expandTokenTagScopeNow as expandTokenTagScopeNowCore,
  resolvePrivateTags as resolvePrivateTagsCore,
  type PrivateTagsResolution,
  type TagScopeSet,
} from "../core/src/rest/scope.ts";
import { getVaultNameForStore } from "./vault-store.ts";
import { readPrivateTagsConfig } from "./config.ts";

export {
  TagScopeSet,
  scopeDeniesAll,
  deniedTagNamesInUse,
  scopeFolders,
  scopedStatsFilter,
  scopedCountFilter,
  tagDeniedByPrivateTags,
  scrubTagCountsForPrivateTags,
  noteWithinTagScope,
  doctorNoteTagsPredicate,
  filterNotesByTagScope,
  tagVisibleInScope,
  scrubValidationStatusByScope,
  tagsWithinScope,
  projectTagUpdate,
  buildExpandVisibility,
  tagScopeVisibility,
  scrubNoteTagsByScope,
  scrubNotesTagsByScope,
  OUT_OF_SCOPE_QUERY_TAG,
  scopeQueryTags,
  scopeQueryTagParam,
  scrubTagFieldViolationsByScope,
  scrubIndexedFieldConflictError,
  scrubReferencingTagsByScope,
  scrubParentCycleError,
  tagScopedVaultWideForbidden,
  tagScopeForbidden,
  noteVisibleWithSkillsPin,
  filterNotesByVisibility,
  buildNoteVisibility,
  scopedCountFilterWithSkillsPin,
  scrubTagCountsForHiddenSkills,
  doctorScopeWithSkillsPin,
  doctorNoteTagsPredicateWithSkillsPin,
  type PrivateTagsResolution,
} from "../core/src/rest/scope.ts";

export function boxPrivateTagsHost(store: Store): PrivateTagsHost {
  const name = getVaultNameForStore(store);
  return {
    vaultName: name,
    privateTags(): PrivateTagsState {
      if (!name) return { state: "invalid", reason: "store is not bound to a vault name" };
      const parsed = readPrivateTagsConfig(name);
      if (parsed.kind === "absent") return { state: "none" };
      if (parsed.kind === "ok") return { state: "ok", tags: parsed.tags };
      return { state: "invalid", reason: parsed.reason };
    },
  };
}

/**
 * Resolve the vault's configured `private_tags` (vault.yaml) for a box store.
 * Fails CLOSED when the store isn't bound to a vault name, vault.yaml can't
 * be read, or `private_tags` is present but unparseable.
 */
export function resolvePrivateTags(store: Store): PrivateTagsResolution {
  return resolvePrivateTagsCore(boxPrivateTagsHost(store));
}

/**
 * Box entry point for `expandTokenTagScope`: resolves `private_tags` from
 * `vault.yaml` via the store's vault name unless `privateTags` is passed
 * explicitly (tests / unbound stores).
 */
export async function expandTokenTagScope(
  store: Store,
  scoped_tags: string[] | null,
  scoped_paths: readonly string[] | null,
  privateTags?: string[] | null,
): Promise<TagScopeSet | null> {
  return expandTokenTagScopeCore(store, scoped_tags, scoped_paths, privateTags ?? boxPrivateTagsHost(store));
}

/** Synchronous twin of {@link expandTokenTagScope} for box stores. */
export function expandTokenTagScopeNow(
  store: Store,
  scoped_tags: string[] | null,
  scoped_paths: readonly string[] | null,
): TagScopeSet | null {
  return expandTokenTagScopeNowCore(store, scoped_tags, scoped_paths, boxPrivateTagsHost(store));
}
