/**
 * The vault rewrote the words of links someone else wrote (a rename's cascade, a tag rename): move their rows to the
 * new words, so each keeps its scope (whose link it is, D1), what it is bound to, its metadata and its dates. A sync
 * alone would drop the old row and make a new one with no scope, and a narrow key's link could then heal onto a
 * record that key can't see.
 */
import type { Database } from "bun:sqlite";
import { linkPipe } from "./markdown-ranges.js";
import { WIKILINK_RELATIONSHIP, linkTextKey, type LinkVia } from "./link-schema.js";
import {
  giveScope, insertRow, parseWikilinks, readOne, readRows, renamedBy, resolveLinkTarget, resolveWikilink, restoreLinkScope, setScope, sharedScope, syncWikilinks,
  UNKNOWN_SCOPE, type LinkRow, type LinkWriter, type ParsedWikilink,
} from "./wikilinks.js";

/** Whose the words a rename wrote are: null for the owner; a narrow writer with no name is no key we know. */
const renamerScope = (renamer?: LinkWriter): string | null => (renamer?.visible ? renamer.scope ?? UNKNOWN_SCOPE : null);

/**
 * Move `sourceId`'s rows under (`via`, `relationship`) from old words to new ones. `kept` are the old words still
 * written there as well: they keep a row of their own. Rows that come to the same words become one, which binds only
 * where every writer of theirs can see (`sharedScope`); one the owner already had under the new words stays the owner's.
 * It stays bound if both were bound to the record the new words name, or one was and the other adds no writer. A row bound to another record than that waits
 * again, for the next sync or heal to bind it in its own writer's view.
 *
 * `renamer`: who brought the new words. They are text it chose, and may name another record now (a path like
 * `Other]] [[x` or `Other#x`, another record's id) or once the renamed one is gone. So they go only where both a narrow
 * renamer and the link's writer can see; but it is no writer of the link, which goes back to its own record without it
 * (`renamedBy`).
 */
export function moveLinkRows(
  db: Database,
  sourceId: string,
  via: LinkVia,
  relationship: string,
  moves: Iterable<readonly [from: string, to: string]>,
  kept: Iterable<string> = [],
  renamer?: LinkWriter,
): void {
  const brings = renamedBy(renamerScope(renamer));
  const rows = new Map(readRows(db, sourceId, via, relationship).map((r) => [r.text_key, r]));
  const stay = new Set([...kept].map((w) => linkTextKey(w)));
  const moving = new Map<string, { to: string; row: LinkRow }>();
  for (const [from, to] of moves) {
    const row = rows.get(linkTextKey(from));
    if (row && row.state !== "external" && from !== to && !moving.has(row.text_key)) moving.set(row.text_key, { to, row });
  }
  const del = db.prepare("DELETE FROM links WHERE source_id = ? AND via = ? AND relationship = ? AND text_key = ?");
  for (const key of moving.keys()) {
    // (New words that differ only by case are the same key: the row is written again.)
    if (stay.has(key) && key !== linkTextKey(moving.get(key)!.to)) continue;
    del.run(sourceId, via, relationship, key);
    rows.delete(key);
  }
  const insert = db.prepare(
    `INSERT INTO links (source_id, via, relationship, written, text_key, state, target_id, was_id, scope, bound_at, metadata, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const wait = db.prepare(
    `UPDATE links SET state = 'missing', target_id = NULL, was_id = NULL, bound_at = NULL
      WHERE source_id = ? AND via = ? AND relationship = ? AND text_key = ?`,
  );
  const brought = new Set<string>();
  for (const { to, row: old } of moving.values()) {
    const key = linkTextKey(to);
    const at = { source_id: sourceId, via, relationship, text_key: key };
    const names = (via === "body" ? resolveWikilink : resolveLinkTarget)(db, to);
    const row = { ...old, scope: sharedScope(old.scope, brings) };
    const right = (r: LinkRow) => r.state === "bound" && (!names || r.target_id === names);
    const was = row.target_id ?? row.was_id;
    const moved: LinkRow = { ...row, written: to, text_key: key };
    if (names && was && names !== was) Object.assign(moved, { state: "missing", target_id: null, was_id: null, bound_at: null });
    const there = rows.get(key);
    const stays = there && (right(there) || (!right(moved) && there.scope !== row.scope));
    if (there && !stays) del.run(sourceId, via, relationship, key);
    if (!stays) insert.run(sourceId, via, relationship, to, key, moved.state, moved.target_id, moved.was_id, moved.scope, moved.bound_at, moved.metadata, moved.created_at);
    if (!there) {
      brought.add(key);
      rows.set(key, moved);
      continue;
    }
    if (stays && !right(there) && names) wait.run(sourceId, via, relationship, key);
    const scope = there.scope === null && !brought.has(key) ? null : sharedScope(there.scope, row.scope);
    setScope(db, at, scope);
    // Bound already for everyone whose link it now is: both were, or one was and the other adds no key.
    const agree = right(there) && right(moved) && there.target_id === moved.target_id;
    const bound = right(there) ? there : right(moved) ? moved : null;
    if (scope !== null && !agree && bound?.scope !== scope) restoreLinkScope(db, sourceId, via as "body" | "field", relationship, to, scope);
    const now = readOne(db, at);
    if (now) rows.set(key, now);
    else rows.delete(key);
  }
}

/**
 * Bring a record's body rows to `after`, the body the vault just wrote over `before`. `reword` gives a link's words as
 * the rewrite left them. Words the rewrite brought in are the renamer's. Words that were there with no row (they named the
 * record itself) stay without one until the record is saved: whose they are isn't known, unless a narrow renamer changed
 * them.
 */
export function resyncRewrittenBody(
  db: Database,
  sourceId: string,
  before: string,
  after: string,
  reword: (words: string) => string,
  renamer?: LinkWriter,
): void {
  carryEscapedPipeRows(db, sourceId, before, before, reword);
  const moves: [string, string][] = [];
  const old = new Set<string>();
  for (const { target } of parseWikilinks(before)) {
    // As the parser reads the new words: a path holding `#` or brackets isn't read whole.
    const to = parseWikilinks(`[[${reword(target)}]]`)[0]?.target;
    if (to !== undefined && to !== target) moves.push([target, to]);
    // A narrow renamer's new words are its own: the row the sync makes for them says so.
    if (!renamer?.visible || to === undefined || to === target) old.add(linkTextKey(to ?? target));
  }
  if (moves.length > 0) moveLinkRows(db, sourceId, "body", WIKILINK_RELATIONSHIP, moves, parseWikilinks(after).map((l) => l.target), renamer);
  for (const r of readRows(db, sourceId, "body")) old.delete(r.text_key);
  syncWikilinks(db, sourceId, after, renamer?.visible, renamerScope(renamer));
  const del = db.prepare("DELETE FROM links WHERE source_id = ? AND via = 'body' AND relationship = ? AND text_key = ?");
  for (const key of old) del.run(sourceId, WIKILINK_RELATIONSHIP, key);
}

/** The words a saved body link goes by now: one saved as `Target\` (below) is `Target`, unless its text still says so. */
export function currentWords(db: Database, sourceId: string, via: LinkVia, written: string): string {
  const now = via === "body" ? newReading(written) : null;
  if (now === null) return written;
  const has = db.prepare("SELECT 1 FROM links WHERE source_id = ? AND via = 'body' AND relationship = ? AND text_key = ?");
  return has.get(sourceId, WIKILINK_RELATIONSHIP, linkTextKey(written)) ? written : now;
}

/** `Target` for the words (or key) `Target\`, the old reading of `[[Target\|label]]` (`Target \` with a space); else null. */
export const newReading = (words: string): string | null => (words.endsWith("\\") ? words.slice(0, -1).trimEnd() : null);

/**
 * `[[Target\|label]]` used to be read as a link to `Target\`. A row kept under those words moves to `Target` with its
 * scope if `before`, the body it was kept for, has that link and no `[[Target\]]`. Where it has both, they shared the
 * row, and whose the first was isn't known: it gets a row of its own that never heals (`UNKNOWN_SCOPE`), so no later
 * save takes it for the saver's. Otherwise the link is new words, the saver's; so is a `[[Target\]]` that `before`
 * didn't have. A row with no scope never carries over, nor does one for words that name the record itself. `reword`: a
 * rewrite's new words, by which records already go.
 */
export function carryEscapedPipeRows(db: Database, sourceId: string, content: string, before = content, reword = (words: string) => words): void {
  if (!before.includes("\\|")) return;
  const links = parseWikilinks(content);
  const escaped = escapedTargets(links);
  const was = before === content ? links : parseWikilinks(before);
  const wasEscaped = escapedTargets(was);
  const wasPlain = new Set(was.map((l) => linkTextKey(l.target)));
  const moves: [string, string][] = [];
  const unknown: [string, string][] = [];
  const drop = db.prepare("DELETE FROM links WHERE source_id = ? AND via = 'body' AND relationship = ? AND text_key = ?");
  for (const { text_key: from, scope, state } of readRows(db, sourceId, "body", WIKILINK_RELATIONSHIP)) {
    const key = newReading(from);
    const target = key === null ? undefined : escaped.get(key);
    if (key === null || state === "external" || !wasEscaped.has(key)) continue;
    const carries = target !== undefined && scope !== null && resolveWikilink(db, reword(target)) !== sourceId;
    if (wasPlain.has(from)) {
      if (carries) unknown.push([key, target]);
    } else if (carries) moves.push([from, target]);
    else drop.run(sourceId, WIKILINK_RELATIONSHIP, from);
  }
  for (const [key, target] of unknown) {
    const at = { source_id: sourceId, via: "body" as const, relationship: WIKILINK_RELATIONSHIP, text_key: key };
    if (!readOne(db, at)) insertRow(db, { ...at, written: target, state: "missing", target_id: null, scope: UNKNOWN_SCOPE, bound_at: null, metadata: "{}", created_at: new Date().toISOString() });
  }
  if (moves.length > 0) moveLinkRows(db, sourceId, "body", WIKILINK_RELATIONSHIP, moves);
}

/**
 * Give a record's links the scopes an export saved for them (`content` is the body they were saved with). An entry
 * under the old reading, `Target\`, is `Target`'s now, unless `content` also has a plain `[[Target]]` of the owner's
 * (no entry): then the row stays the owner's. Beside a real `[[Target\]]` the entry is that link's, and whose the other
 * was isn't known (`UNKNOWN_SCOPE`). A row has one key, so only the first entry for it counts.
 */
export function restoreLinkScopes(
  db: Database,
  sourceId: string,
  content: string,
  entries: readonly { via: "body" | "field"; relationship: string; words: string; scope: string; target?: string }[],
): void {
  const byRow = new Map<string, (typeof entries)[number]>();
  for (const e of entries) {
    const row = `${e.via}\u0000${e.relationship}\u0000${linkTextKey(e.words)}`;
    if (!byRow.has(row)) byRow.set(row, e);
  }
  const all = [...byRow.values()];
  const body = new Set(all.filter((e) => e.via === "body").map((e) => linkTextKey(e.words)));
  const links = [...body].some((key) => newReading(key) !== null) ? parseWikilinks(content) : [];
  const plain = new Set(links.filter((l) => !readOtherwise(l)).map((l) => linkTextKey(l.target)));
  const read = new Set(links.map((l) => linkTextKey(l.target)));
  const escaped = escapedTargets(links);
  const given = new Map<string, { scope: string; bound?: string }>();
  for (const { via, relationship, words, scope, target: bound } of all) {
    const now = via === "body" ? newReading(words) : null;
    if (now === null || read.has(linkTextKey(words))) giveScope(db, given, sourceId, via, relationship, words, scope, bound);
    if (now === null) continue;
    const key = linkTextKey(now);
    const beside = read.has(linkTextKey(words));
    const free = body.has(key) ? !beside : !plain.has(key);
    if (escaped.has(key) && free) giveScope(db, given, sourceId, via, relationship, now, beside ? UNKNOWN_SCOPE : scope, beside ? undefined : bound);
  }
}

/** Written `[[Target\|label]]`, which used to be read as `Target\`. (`[[Target#part\|label]]` was read as `Target`.) */
const readOtherwise = (l: ParsedWikilink) => l.anchor === undefined && l.blockRef === undefined && !!linkPipe(l.raw)?.escaped;

/** The keys of the links in `content` written `[[Target\|label]]` and in no other way. */
export function onlyEscaped(content: string): string[] {
  const links = parseWikilinks(content);
  const plain = new Set(links.filter((l) => !readOtherwise(l)).map((l) => linkTextKey(l.target)));
  return [...escapedTargets(links).keys()].filter((key) => !plain.has(key));
}

/** The words of the links written `[[Target\|label]]`, by key. */
function escapedTargets(links: ParsedWikilink[]): Map<string, string> {
  return new Map(links.filter(readOtherwise).map((l) => [linkTextKey(l.target), l.target]));
}
