/**
 * The vault rewrote the words of links someone else wrote (a rename's cascade, a tag rename): move their rows to the
 * new words, so each keeps its scope (whose link it is, D1), what it is bound to, its metadata and its dates. A sync
 * alone would drop the old row and make a new one with no scope, and a narrow key's link could then heal onto a
 * record that key can't see.
 */
import type { Database } from "bun:sqlite";
import { linkPipe } from "./markdown-ranges.js";
import { WIKILINK_RELATIONSHIP, linkTextKey, type LinkVia } from "./link-schema.js";
import { parseWikilinks, readRows, resolveLinkTarget, resolveWikilink, seesNamed, syncWikilinks, type LinkRow, type LinkWriter, type ParsedWikilink } from "./wikilinks.js";

/**
 * Move `sourceId`'s rows under (`via`, `relationship`) from old words to new ones. `kept` are the old words still
 * written there as well: they keep a row of their own. Where the new words already have a row, one stays: the one
 * already bound to the record they name, or another writer's (the words were theirs first, and must not bind in the
 * moved row's view); otherwise the moved one. Of two writers' rows moved to the same words, the one whose writer
 * can't see the record they name stays, then the one that waits, then a key's. A row bound to another record than the one its new
 * words name waits again, for the next sync or heal to bind it in its own writer's view.
 */
export function moveLinkRows(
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
  const wait = db.prepare(
    `UPDATE links SET state = 'missing', target_id = NULL, was_id = NULL, bound_at = NULL
      WHERE source_id = ? AND via = ? AND relationship = ? AND text_key = ?`,
  );
  const rank = ({ to, row }: { to: string; row: LinkRow }) =>
    (seesNamed(db, via, to, row.scope) ? 4 : 0) + (row.state === "bound" ? 2 : 0) + (row.scope === null ? 1 : 0);
  for (const { to, row } of moving.size < 2 ? moving.values() : [...moving.values()].sort((a, b) => rank(a) - rank(b))) {
    const key = linkTextKey(to);
    const names = (via === "body" ? resolveWikilink : resolveLinkTarget)(db, to);
    const there = rows.get(key);
    if (there) {
      const right = !names || there.target_id === names;
      if (there.state === "bound" && right) continue;
      if (there.scope !== row.scope) {
        if (!right) wait.run(sourceId, via, relationship, key);
        continue;
      }
      del.run(sourceId, via, relationship, key);
    }
    const was = row.target_id ?? row.was_id;
    const moved: LinkRow = { ...row, written: to, text_key: key };
    if (names && was && names !== was) Object.assign(moved, { state: "missing", target_id: null, was_id: null, bound_at: null });
    insert.run(sourceId, via, relationship, to, key, moved.state, moved.target_id, moved.was_id, moved.scope, moved.bound_at, moved.metadata, moved.created_at);
    rows.set(key, moved);
  }
}

/**
 * Bring a record's body rows to `after`, the body the vault just wrote over `before`. `reword` gives a link's words as
 * the rewrite left them. Words the rewrite brought in are `writer`'s. Words that were there with no row (they named the
 * record itself) stay without one until the record is saved: whose they are isn't known.
 */
export function resyncRewrittenBody(
  db: Database,
  sourceId: string,
  before: string,
  after: string,
  reword: (words: string) => string,
  writer?: LinkWriter,
): void {
  carryEscapedPipeRows(db, sourceId, before, before, undefined);
  const moves: [string, string][] = [];
  const old = new Set<string>();
  for (const { target } of parseWikilinks(before)) {
    // As the parser reads the new words: a path holding `#` or brackets isn't read whole.
    const to = parseWikilinks(`[[${reword(target)}]]`)[0]?.target;
    if (to !== undefined && to !== target) moves.push([target, to]);
    old.add(linkTextKey(to ?? target));
  }
  if (moves.length > 0) moveLinkRows(db, sourceId, "body", WIKILINK_RELATIONSHIP, moves, parseWikilinks(after).map((l) => l.target));
  for (const r of readRows(db, sourceId, "body")) old.delete(r.text_key);
  syncWikilinks(db, sourceId, after, writer?.visible, writer?.scope);
  const del = db.prepare("DELETE FROM links WHERE source_id = ? AND via = 'body' AND relationship = ? AND text_key = ?");
  for (const key of old) del.run(sourceId, WIKILINK_RELATIONSHIP, key);
}

/** The words a saved body link goes by now: one saved as `Target\` (below) is `Target`, unless its text still says so. */
export function currentWords(db: Database, sourceId: string, via: LinkVia, written: string): string {
  const now = via === "body" ? newReading(written) : null;
  if (now === null) return written;
  const key = linkTextKey(written);
  return readRows(db, sourceId, "body").some((r) => r.text_key === key) ? written : now;
}

/** `Target` for the words (or key) `Target\`, the old reading of `[[Target\|label]]` (`Target \` with a space); else null. */
export const newReading = (words: string): string | null => (words.endsWith("\\") ? words.slice(0, -1).trimEnd() : null);

/**
 * `[[Target\|label]]` used to be read as a link to `Target\`. A row kept under those words may be that link's, and then
 * its scope carries over to `Target`; or it is a `[[Target\]]`'s, whoever wrote that. It carries over when `before`, the
 * body it was kept for, has the first and not the second; when it is `writer`'s own; or when the writer sees everything
 * (`writer` null), which can only narrow. Otherwise the link is new words, the writer's: a key must not get a link that
 * binds in another key's view. A row with no scope never carries over, and none does where `Target` has a row.
 * `writer` is undefined for a rewrite, or a key with no name: only `before` counts.
 */
export function carryEscapedPipeRows(db: Database, sourceId: string, content: string, before: string | undefined, writer: string | null | undefined): void {
  if (!content.includes("\\|")) return;
  const links = parseWikilinks(content);
  const rows = readRows(db, sourceId, "body", WIKILINK_RELATIONSHIP);
  const keys = new Set(rows.map((r) => r.text_key));
  const escaped = escapedTargets(links);
  const was = before === undefined || before === content ? links : parseWikilinks(before);
  const wasEscaped = before === undefined ? new Map<string, string>() : escapedTargets(was);
  const wasPlain = new Set(was.map((l) => linkTextKey(l.target)));
  const moves: [string, string][] = [];
  for (const row of rows) {
    const from = row.text_key;
    const key = newReading(from);
    const target = key === null ? undefined : escaped.get(key);
    if (key === null || target === undefined || row.scope === null || keys.has(key)) continue;
    if (writer !== null && row.scope !== writer && !(wasEscaped.has(key) && !wasPlain.has(from))) continue;
    moves.push([from, target]);
  }
  if (moves.length > 0) moveLinkRows(db, sourceId, "body", WIKILINK_RELATIONSHIP, moves, links.map((l) => l.target));
}

/** Whether `content` also links to a saved row's words `Target\` as plain `Target`, which then has a row of its own. */
export function hasPlainReading(content: string, words: string): boolean {
  const now = newReading(words);
  return now !== null && parseWikilinks(content).some((l) => linkTextKey(l.target) === linkTextKey(now) && !readOtherwise(l));
}

/** Written `[[Target\|label]]`, which used to be read as `Target\`. (`[[Target#part\|label]]` was read as `Target`.) */
const readOtherwise = (l: ParsedWikilink) => l.anchor === undefined && l.blockRef === undefined && !!linkPipe(l.raw)?.escaped;

/** The words of the links written `[[Target\|label]]`, by key. */
function escapedTargets(links: ParsedWikilink[]): Map<string, string> {
  return new Map(links.filter(readOtherwise).map((l) => [linkTextKey(l.target), l.target]));
}
