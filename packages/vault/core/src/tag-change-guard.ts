/**
 * Scope gap 6 (0.9.1, SPEC §3.3; one guard since T-576): renaming, merging, deleting or re-parenting a tag changes
 * who sees what. A key or grant limited to tags reaches a tag and, through `parent_names`, everything under it; the
 * vault's `private_tags` hide a tag and everything under it; the published tag makes notes public. Change one of those
 * names, or a parent above one, and a key loses or gains notes, or private notes stop being private, with no one
 * told. So such a change is refused unless an admin caller passes `force`, and the refusal names the keys it affects
 * (by name, never a token or its id) and the vault settings it touches.
 *
 * This is the one guard. The box (packages/vault src/routes.ts, src/mcp-tools.ts) and Parachute Cloud call
 * `tagChangeGuard` with their own holder source: the box reads its hub's keys, its vault's door
 * grants and vault.yaml (src/tag-change-guard.ts `boxTagHolders`), Cloud its grants and settings. Both get the same answer, status and words:
 *
 * - no holder touched: null, go ahead;
 * - an admin caller without `force`: 409 `tag_in_use`, naming what is touched; with `force`: null;
 * - any other caller (an owner write key on the record door, T-581): 403 `insufficient_scope`, `force` or not. Only
 *   admin may override a key's tag scope, private_tags or the published tag.
 *
 * Pure: no file, database or network. A holder source that can't be read says so (`{ unreadable }`) and the change is
 * refused (fail closed).
 */
import type { Store } from "./types.js";
import { stripTagHash } from "./tag-hierarchy.js";
import { BuiltinTypeLockedError, isBuiltinTypeName } from "./builtin-types.js";

/** A key (box) or grant (Cloud) limited to tags, and the tags it reaches. Named, never by its token or id. */
export interface TagHolderKey {
  name: string;
  tags: readonly string[];
}

/** Something a source could not read. The guard refuses rather than guess. */
export interface Unreadable {
  unreadable: string;
}

/** What names decide who sees what, for one vault. */
export interface TagHolders {
  /** Live keys or grants for this vault that carry a tag limit. */
  keys: readonly TagHolderKey[] | Unreadable;
  /** The vault's `private_tags`. */
  privateTags: readonly string[] | Unreadable;
  /** The vault's published tag (default `publish`). */
  publishedTag?: string | null;
}

/** The holders, or a function that reads them (called only when a change needs them: not on an admin's `force`). */
export type TagHolderSource = TagHolders | (() => TagHolders);

/** Who asks. */
export interface TagChangeCaller {
  /** Holds admin on this vault. Only admin may pass a fence with `force`. */
  admin: boolean;
  /** Holds a tag-scoped pass: its refusal names nothing outside its scope, and every change needs `force`. */
  scoped: boolean;
  /** Asked to go ahead anyway (REST `?force=true`, MCP `force: true`; see `forceFlag`). */
  force?: boolean;
  /** The vault's name, for the scope a 403 names (`vault:<name>:admin`). */
  vaultName?: string;
}

/** A refusal: the HTTP status and the JSON body (MCP throws an error carrying the body's fields). */
export interface TagChangeRefusal {
  status: 409 | 403;
  body: Record<string, unknown>;
}

/** What a tag change touches: the names whose reach it changes. */
export type TagChange =
  | { kind: "rename"; from: string; to: string }
  | { kind: "merge"; sources: string[]; target: string }
  | { kind: "delete"; tag: string }
  | { kind: "reparent"; tag: string; parents: string[] | null };

type Hierarchy = Pick<Store, "getTagHierarchy">;

/** Every tag above `tag` through declared parents (not `tag` itself, not the universal `_default`). */
function ancestorsOf(store: Hierarchy, tag: string): Set<string> {
  const h = store.getTagHierarchy();
  const parentsOf = new Map<string, string[]>();
  for (const [parent, children] of h.childrenOf) {
    for (const c of children) parentsOf.set(c, [...(parentsOf.get(c) ?? []), parent]);
  }
  const out = new Set<string>();
  const walk = [tag];
  while (walk.length > 0) {
    for (const p of parentsOf.get(walk.pop()!) ?? []) {
      if (p === tag || p === "_default" || out.has(p)) continue;
      out.add(p);
      walk.push(p);
    }
  }
  return out;
}

/**
 * Whether `holder` (a key's tag, a private tag, the published tag) reaches notes tagged `name`: the name itself, a
 * name under it (`secret` reaches `secret/diary`, as scopes and private_tags do), or one under it through declared
 * parents, at any depth, either way.
 */
function reaches(store: Hierarchy, holder: string, name: string): boolean {
  if (holder === name || name.startsWith(`${holder}/`)) return true;
  for (const a of ancestorsOf(store, name)) if (a === holder || a.startsWith(`${holder}/`)) return true;
  return false;
}

/**
 * Whether a change alters what `holder` reaches. The notes of a renamed, merged or deleted name (and, for a rename,
 * of the names under it) change tags; the names they leave and the names they arrive at are both touched. A
 * re-parented tag leaves its declared parents above it and joins its new ones.
 */
function touches(store: Hierarchy, change: TagChange, holder: string): boolean {
  const under = (name: string) => holder === name || holder.startsWith(`${name}/`);
  // A rename takes its sub-tags along matched without case (notes.ts renameTag: `team` takes `TEAM/a`), so the
  // source is folded both ways: a holder at or under it (`TEAM`, `TEAM/a`) and a holder above it (`ORG` when `org/x`
  // is renamed, which takes `ORG/x/y`). JS folds more than SQLite's ASCII `lower`, so this can only refuse more.
  const underAnyCase = (name: string) => {
    const lh = holder.toLowerCase();
    const ln = name.toLowerCase();
    return under(name) || lh === ln || lh.startsWith(`${ln}/`) || ln.startsWith(`${lh}/`);
  };
  switch (change.kind) {
    case "rename":
      return underAnyCase(change.from) || under(change.to) || reaches(store, holder, change.from) || reaches(store, holder, change.to);
    case "merge":
      return [...change.sources, change.target].some((n) => holder === n || reaches(store, holder, n));
    case "delete":
      return holder === change.tag || reaches(store, holder, change.tag);
    case "reparent": {
      for (const a of ancestorsOf(store, change.tag)) if (a === holder || a.startsWith(`${holder}/`)) return true;
      return (change.parents ?? []).some((p) => reaches(store, holder, p));
    }
  }
}

/**
 * The change with every name stripped of a leading `#` or whitespace, as the store writes a new name and a merge's
 * target. (A rename's source the store reads literally; stripping it here can only refuse more.)
 */
function normalized(change: TagChange): TagChange {
  switch (change.kind) {
    case "rename":
      return { kind: "rename", from: stripTagHash(change.from), to: stripTagHash(change.to) };
    case "merge":
      return { kind: "merge", sources: change.sources.map(stripTagHash), target: stripTagHash(change.target) };
    case "delete":
      return { kind: "delete", tag: stripTagHash(change.tag) };
    case "reparent":
      return { kind: "reparent", tag: stripTagHash(change.tag), parents: change.parents?.map(stripTagHash) ?? null };
  }
}

const isUnreadable = (x: unknown): x is Unreadable => !Array.isArray(x);

/**
 * The 409 body for a guarded change, or null when nothing a key or setting names is touched. The policy (who may
 * `force`, the 403 for a caller without admin) is `tagChangeGuard`'s; call that.
 *
 * `scoped`: the caller holds a tag-scoped pass (an admin one an older hub minted, gap 4). Its refusal must not name
 * keys or tags outside its scope, nor say whether one reaches its tag, so for it every rename, merge, delete or
 * re-parent needs force and the refusal names nothing.
 */
export function tagChangeRefusal(store: Hierarchy, change: TagChange, source: TagHolderSource, opts: { scoped?: boolean } = {}): Record<string, unknown> | null {
  if (opts.scoped) {
    return {
      error: "TagInUse",
      error_type: "tag_in_use",
      message: "A pass limited to tags must confirm a tag rename, merge, delete or re-parent: it may change what other keys or settings reach. Repeat with force: REST `?force=true`, MCP `force: true`.",
      hint: "repeat with force: true",
    };
  }
  // Review 2: the store writes `#kept` or ` kept` as `kept`, so the guard reads the change's names that way too.
  const named = normalized(change);
  const hits = (name: string) => touches(store, named, stripTagHash(name));
  const holders = typeof source === "function" ? source() : source;
  const keys = holders.keys;
  const priv = holders.privateTags;
  const published = stripTagHash(holders.publishedTag ?? "publish");

  const keyNames = isUnreadable(keys) ? [] : keys.filter((k) => k.tags.some((t) => hits(t))).map((k) => k.name);
  const privateTags = isUnreadable(priv) ? [] : priv.filter((t) => hits(t));
  const publishedHit = hits(published);
  const unreadable = isUnreadable(keys) || isUnreadable(priv);
  if (keyNames.length === 0 && privateTags.length === 0 && !publishedHit && !unreadable) return null;

  const what: string[] = [];
  if (keyNames.length > 0) what.push(`what ${keyNames.length} key${keyNames.length === 1 ? "" : "s"} can see (${keyNames.join(", ")})`);
  if (privateTags.length > 0) what.push(`which notes are private (private_tags: ${privateTags.join(", ")})`);
  if (publishedHit) what.push(`which notes are public (the published tag, ${published})`);
  if (isUnreadable(keys)) what.push("possibly what keys can see (the keys could not be read)");
  if (isUnreadable(priv)) what.push("possibly which notes are private (vault.yaml's private_tags could not be read)");
  return {
    error: "TagInUse",
    error_type: "tag_in_use",
    message: `This change would change ${what.join(" and ")}. Check them (\`parachute keys list\`, vault.yaml), then repeat with force: REST \`?force=true\`, MCP \`force: true\`.`,
    keys: keyNames,
    ...(privateTags.length > 0 ? { private_tags: privateTags } : {}),
    ...(publishedHit ? { published_tag: published } : {}),
    hint: "repeat with force: true once the keys and settings named here are what you want",
  };
}

/**
 * The one tag-change guard (box and Cloud): null to go ahead, or the refusal to send.
 *
 * Schema 34 (T-643 §5.4): built-in `parachute/*` types are locked unconditionally — before `force` is even
 * considered. No admin or force flag can delete, rename, merge, or reparent a built-in type, or make a user type a
 * subtype of a built-in.
 *
 * For non-built-in types/tags, an admin caller's `force` passes; nobody else's does, and a caller without admin hears
 * 403 `insufficient_scope` where an admin hears 409.
 */
export function tagChangeGuard(store: Hierarchy, change: TagChange, source: TagHolderSource, caller: TagChangeCaller): TagChangeRefusal | null {
  const named = normalized(change);
  const lockedBuiltin = (() => {
    switch (named.kind) {
      case "delete":
        return isBuiltinTypeName(named.tag) ? named.tag : null;
      case "rename":
        return isBuiltinTypeName(named.from) ? named.from : isBuiltinTypeName(named.to) ? named.to : null;
      case "merge":
        return [...named.sources, named.target].find((n) => isBuiltinTypeName(n)) ?? null;
      case "reparent":
        if (isBuiltinTypeName(named.tag)) return named.tag;
        return (named.parents ?? []).find((p) => isBuiltinTypeName(p)) ?? null;
    }
  })();
  if (lockedBuiltin !== null) {
    const err = new BuiltinTypeLockedError(lockedBuiltin);
    return {
      status: 403,
      body: {
        error: "Forbidden",
        error_type: err.error_type,
        message: err.message,
      },
    };
  }
  if (caller.admin && caller.force === true) return null;
  const refusal = tagChangeRefusal(store, change, source, { scoped: caller.scoped });
  if (!refusal) return null;
  if (caller.admin) return { status: 409, body: refusal };
  const scope = caller.vaultName ? `vault:${caller.vaultName}:admin` : "vault:admin";
  return {
    status: 403,
    body: {
      ...refusal,
      error: "Forbidden",
      error_type: "insufficient_scope",
      required_scope: scope,
      // A scoped pass's refusal names nothing (above), so it gets its own words; neither is told to repeat with force.
      message: caller.scoped
        ? `This change needs admin (the '${scope}' scope): a pass limited to tags can't rename, merge, delete or re-parent a tag, since that may change what other keys or settings reach.`
        : `This change needs admin (the '${scope}' scope). ${String(refusal.message).replace(/Check them[\s\S]*$/, "Only admin may override key tag-scopes, private_tags or the published tag, with force.")}`,
      hint: "ask the vault owner to make this change, or to connect this AI with admin",
    },
  };
}

/** True for a `force` flag given as a boolean or a query-string value. */
export function forceFlag(value: unknown): boolean {
  return value === true || value === "true" || value === "1";
}

/** Whether `parents` differs from the parents `tag` has now. */
export function parentsChange(store: Hierarchy, tag: string, parents: string[] | null): boolean {
  const h = store.getTagHierarchy();
  const now = new Set<string>();
  for (const [parent, children] of h.childrenOf) if (children.has(tag)) now.add(parent);
  const next = new Set(parents ?? []);
  return now.size !== next.size || [...next].some((p) => !now.has(p));
}
