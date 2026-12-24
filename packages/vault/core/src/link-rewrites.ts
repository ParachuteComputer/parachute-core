/**
 * The vault rewrote the words of links someone else wrote (a rename's cascade, a tag rename): move their rows to the
 * new words, so each keeps its scope (whose link it is, D1), what it is bound to, its metadata and its dates. A sync
 * alone would drop the old row and make a new one with no scope, and a narrow key's link could then heal onto a
 * record that key can't see.
 */
import type { Database } from "bun:sqlite";
import { WIKILINK_RELATIONSHIP, linkTextKey, type LinkVia } from "./link-schema.js";
import { parseWikilinks, readRows, resolveLinkTarget, syncWikilinks, type LinkRow, type LinkWriter } from "./wikilinks.js";

/**
 * Move `sourceId`'s rows under (`via`, `relationship`) from old words to new ones. `kept` are the old words still
 * written there as well: they keep a row of their own. Where the new words already have a row, one stays: the one
 * already bound; otherwise the moved one, unless it is a narrow key's and the other isn't (then the words were
 * already someone's who sees everything).
 */
function moveLinkRows(
  db: Database,
  sourceId: string,
  via: LinkVia,
  relationship: string,
  moves: Iterable<readonly [from: string, to: string]>,
  kept: Iterable<string> = [],
): void {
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
  for (const { to, row } of moving.values()) {
    const key = linkTextKey(to);
    const there = rows.get(key);
    if (there) {
      if (there.state === "bound" || (there.scope === null && row.scope !== null)) continue;
      del.run(sourceId, via, relationship, key);
    }
    insert.run(sourceId, via, relationship, to, key, row.state, row.target_id, row.was_id, row.scope, row.bound_at, row.metadata, row.created_at);
    rows.set(key, { ...row, written: to, text_key: key });
  }
}

/**
 * Before a field sync: a rename rewrote a reference value to its record's new path, and the row still has the old one.
 * Such a row (bound, its words no longer naming its record) moves to the value that names that record now.
 */
export function keepRenamedFieldRows(
  db: Database,
  sourceId: string,
  desired: Iterable<{ relationship: string; written: string; external: boolean }>,
): void {
  const rows = readRows(db, sourceId, "field").filter((r) => r.state === "bound");
  if (rows.length === 0) return;
  const wanted = new Map<string, Map<string, string>>();
  for (const d of desired) {
    if (d.external) continue;
    if (!wanted.has(d.relationship)) wanted.set(d.relationship, new Map());
    wanted.get(d.relationship)!.set(linkTextKey(d.written), d.written);
  }
  for (const [relationship, values] of wanted) {
    const mine = rows.filter((r) => r.relationship === relationship);
    const have = new Set(mine.map((r) => r.text_key));
    const stale = mine.filter((r) => !values.has(r.text_key) && resolveLinkTarget(db, r.written) !== r.target_id);
    if (stale.length === 0) continue;
    const now = new Map([...values].filter(([key]) => !have.has(key)).map(([, v]) => [resolveLinkTarget(db, v), v]));
    const moves = stale.flatMap((r) => (now.has(r.target_id) ? [[r.written, now.get(r.target_id)!] as const] : []));
    if (moves.length > 0) moveLinkRows(db, sourceId, "field", relationship, moves);
  }
}

/**
 * Bring a record's body rows to `after`, the body the vault just wrote over `before`. The rewrite changes words inside
 * brackets, never the brackets, so the two bodies' links pair up in order. Words no moved row explains are `writer`'s.
 */
export function resyncRewrittenBody(db: Database, sourceId: string, before: string, after: string, writer?: LinkWriter): void {
  const was = parseWikilinks(before);
  const now = parseWikilinks(after);
  if (was.length === now.length) {
    const moves = was.map((l, i) => [l.target, now[i]!.target] as const).filter(([from, to]) => from !== to);
    if (moves.length > 0) moveLinkRows(db, sourceId, "body", WIKILINK_RELATIONSHIP, moves, now.map((l) => l.target));
  }
  syncWikilinks(db, sourceId, after, writer?.visible, writer?.scope);
}
