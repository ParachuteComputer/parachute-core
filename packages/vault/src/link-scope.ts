/**
 * T-655 Phase 2 (D1): which records a narrow writer's links may heal onto later.
 *
 * A link a tag-scoped or skills-pinned key writes binds only to records that key can see. When it can't bind yet
 * (no such record, or only hidden ones), the row waits, and it must later heal only onto a record that same view
 * can see, whoever's write makes the record appear. So the row carries its writer's view by name (`links.scope`),
 * and the vault asks the door to turn the name back into a view (core wikilinks.ts `setLinkScopeResolver`).
 *
 * The name *is* the view: the key's scoped tags (as granted, before expansion) and its skills pin, as JSON. The
 * box rebuilds the view from it at heal time, the way subscriptions rebuild a subscriber's scope
 * (`expandTokenTagScopeNow`), so nothing has to be remembered between requests or across restarts. A name this
 * door can't read (written by another door) can't be placed: its rows stay as they are (doctor `frozen_links`).
 *
 * The name never leaves the vault: no reply carries `scope` (D5).
 */
import type { Database } from "bun:sqlite";
import type { Note, Store } from "../core/src/types.ts";
import { getNoteTags } from "../core/src/notes.ts";
import { setLinkScopeResolver } from "../core/src/wikilinks.ts";
import { expandTokenTagScopeNow, noteVisibleWithSkillsPin } from "./tag-scope.ts";

const PREFIX = "view:";

/** The scope name for a narrow writer's view, or null for an unscoped, unpinned writer. */
export function linkScopeName(rawTags: string[] | null | undefined, skillsPin?: string | null): string | null {
  const tags = rawTags && rawTags.length > 0 ? [...new Set(rawTags)].sort() : null;
  if (!tags && !skillsPin) return null;
  return PREFIX + JSON.stringify({ tags, pin: skillsPin ?? null });
}

/** The view a scope name stands for, rebuilt now; null when the name isn't one this door writes. */
export function linkScopeView(store: Store, db: Database, scope: string): ((noteId: string) => boolean) | null {
  if (!scope.startsWith(PREFIX)) return null;
  let parsed: { tags?: unknown; pin?: unknown } | null;
  try {
    parsed = JSON.parse(scope.slice(PREFIX.length));
  } catch {
    return null;
  }
  // An import can bring any JSON. A part we don't write, or not as we write it, leaves the name unread: without it the view would be wider.
  if (parsed && Object.keys(parsed).some((k) => k !== "tags" && k !== "pin")) return null;
  const { tags: rawTags = null, pin: rawPin = null } = parsed ?? {};
  if (rawTags !== null && !(Array.isArray(rawTags) && rawTags.every((t) => typeof t === "string"))) return null;
  if (rawPin !== null && typeof rawPin !== "string") return null;
  const tags = rawTags as string[] | null;
  const pin = rawPin as string | null;
  if (!tags && !pin) return null;
  // A view whose every type and tag is gone can't be placed any more: its rows stay as they are (doctor frozen_links).
  // A root (`dev.example.app`) needs no type of its own: the key reaches what is named under it.
  const names = db.prepare("SELECT 1 FROM (SELECT name FROM tags UNION ALL SELECT name FROM types) WHERE name = ?1 OR instr(name, ?2) = 1 LIMIT 1");
  if (tags && !tags.some((t) => names.get(t, t.includes("/") ? null : `${t}/`))) return null;
  const allowed = expandTokenTagScopeNow(store, tags);
  return (noteId: string) =>
    noteVisibleWithSkillsPin(db, { id: noteId, tags: getNoteTags(db, noteId) } as Note, allowed, tags, pin);
}

/** Let the vault turn its rows' scope names back into views (once per opened vault). */
export function installLinkScopeResolver(store: Store): void {
  setLinkScopeResolver(store.db, (scope) => linkScopeView(store, store.db, scope));
}
