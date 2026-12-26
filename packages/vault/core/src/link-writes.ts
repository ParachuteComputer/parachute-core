/**
 * What a write's `links.remove`, `links.point` and `links.add` do to the record itself (T-655 Phase 2), shared by
 * the MCP tools and the REST door so the two can't drift.
 *
 * A link lives in one of three places: the body (`[[words]]`), a field (a reference value or a URI), or the record's
 * own link list (a direct link). `links.remove` works wherever it lives: a body link loses its brackets, a field link
 * loses its value, a direct link its row. `links.point` (D4) says which record a body link's words mean, by writing
 * `[[path|words]]` (`[[path\|words]]` in a table row, where a bare pipe would end the cell), so the text a person
 * reads stays as written. Neither touches a sample link in code. `links.add` naming a field is refused (D6): the
 * field is where that link lives, and the refusal gives the call that writes it.
 *
 * Every lookup is in the writer's view (D1): a record a narrow key can't see is no record here, so a remove or point
 * naming it finds nothing, as for a record that doesn't exist. A narrow key's own words still match its own rows.
 */
import type { Database } from "bun:sqlite";
import type { Note } from "./types.js";
import { extractH1Title } from "./notes.js";
import { newReading } from "./link-rewrites.js";
import { isScopeOf, parseWikilinks, readRows, resolveBodyWordsForWriter, resolveTargetForWriter, sharedScope, type LinkRow } from "./wikilinks.js";
import { linkTextKey } from "./link-schema.js";
import { blankCode, linkPipe, tableRowTest } from "./markdown-ranges.js";
import { transaction } from "./txn.js";
import { NOTIFICATION_TYPE } from "./notifications.js";
import { loadSchemaConfig, resolveNoteSchemas } from "./schema-defaults.js";
import type { QueryWarning } from "./query-warnings.js";

export interface LinkRemoveItem {
  target?: string;
  href?: string;
  relationship?: string | null;
}

export interface LinkPointItem {
  words: string;
  target: string;
}

export interface LinkEditPlan {
  /** The body with removed brackets taken out and pointed words rewritten; undefined when the body is unchanged. */
  content?: string;
  /** Applied to the record's final metadata: removed field values dropped. Returns undefined when nothing changed. */
  editMetadata: (metadata: Record<string, unknown> | null | undefined) => Record<string, unknown> | undefined;
  /** Rows to delete once the record's own update has landed (direct rows; body and field rows go with their text). */
  rows: Pick<LinkRow, "source_id" | "via" | "relationship" | "text_key">[];
  /**
   * Words `links.point` couldn't place: not in the body as `[[words]]`, the target isn't one record the writer sees, or
   * it has no name a link here can go to it by.
   */
  unpointed: { words: string; target: string; reason: "words_not_found" | "target_not_found" | "target_not_writable" }[];
}

/** A body link as written: `[[target#part|label]]`. */
interface WrittenLink {
  embed: string;
  /** The words as the parser keys them (a code span in them reads as spaces), and as the body has them. */
  words: string;
  target: string;
  /** The `#part`, with its `#`; empty when it has none. */
  part: string;
  label?: string;
  /** Written `[[Target\|label]]`: `Target\`, the words it was once read by (link-rewrites.ts `newReading`). */
  old?: string;
  at: number;
}

/**
 * Replace each link in `content` the parser reads (none in code) with what `to` gives for it; null leaves it as it is.
 */
function replaceLinks(content: string, to: (link: WrittenLink) => string | null): string {
  let out = "";
  let last = 0;
  for (const m of blankCode(content).matchAll(/(!?)\[\[([^\[\]\n]+?)\]\]/g)) {
    const inner = m[2]!;
    const pipe = linkPipe(inner);
    const head = inner.slice(0, pipe?.end);
    const hash = head.indexOf("#");
    const words = (hash === -1 ? head : head.slice(0, hash)).trim();
    if (!words) continue; // `[[#Heading]]` names no record
    const end = m.index + m[0].length;
    const real = content.slice(end - 2 - inner.length, end - 2);
    const next = to({
      embed: m[1]!,
      words,
      target: real.slice(0, hash === -1 ? head.length : hash).trim(),
      part: hash === -1 ? "" : real.slice(hash, head.length).trimEnd(),
      label: pipe ? real.slice(pipe.label).trim() : undefined,
      old: pipe?.escaped && hash === -1 ? inner.slice(0, pipe.end + 1).trim() : undefined,
      at: m.index,
    });
    if (next === null) continue;
    out += content.slice(last, m.index) + next;
    last = end;
  }
  return out + content.slice(last);
}

/**
 * `[[words]]`, `[[words|shown]]`, `[[words#part]]` → the text a reader sees, for every case of `words`. A row kept under
 * the old reading, `Target\`, is the table link's (`[[Target\|shown]]`) when no link in the text has those words now.
 */
function unbracket(content: string, words: string): string {
  const key = linkTextKey(words);
  const old = newReading(words) !== null && !parseWikilinks(content).some((l) => linkTextKey(l.target) === key);
  const hit = (l: WrittenLink) => linkTextKey(l.words) === key || (old && l.old !== undefined && linkTextKey(l.old) === key);
  return replaceLinks(content, (l) => (hit(l) ? l.label || l.target + l.part : null));
}

/**
 * The words that name record `id` in a link the writer makes: its path, its path with its extension (two records may
 * share a path), or its title when it has no path. Null when none of them both reads back whole and finds the record.
 * A path is any text its writer chose: one holding `]]`, `|`, `#` or a backtick would end the link, the cell or the
 * name early, and could write another link. Words the body already has a link by are no use when that link
 * goes to another record, or is another writer's and doesn't go to this one or is being removed (`gone`): the new link
 * would share its row, and so its scope.
 */
function linkNameOf(
  db: Database,
  id: string,
  body: LinkRow[],
  /** The words of the links in the body as saved, by key. */
  saved: Set<string>,
  gone: LinkRow[],
  visible?: (noteId: string) => boolean,
  writerScope: string | null = null,
): string | null {
  const note = db.prepare("SELECT path, extension, content FROM notes WHERE id = ?").get(id) as { path: string | null; extension: string | null; content: string | null } | null;
  if (!note) return null;
  const names = note.path ? [note.path, `${note.path}.${note.extension || "md"}`] : [extractH1Title(note.content ?? "")];
  return names.find((name) => {
    if (!name || name.includes("`")) return false;
    const key = linkTextKey(name);
    const has = body.find((r) => r.text_key === key);
    if (has && has.state === "bound" && has.target_id !== id) return false;
    if (has && has.scope !== writerScope && (has.target_id !== id || gone.includes(has))) return false;
    // A row under the old reading of `[[name\|x]]` comes to these words at the save (link-rewrites.ts): another key's
    // brings its scope, and one the text also has the old words for leaves a row that never binds.
    const beside = (r: LinkRow) => saved.has(r.text_key);
    if ((!has || has.scope !== null) && body.some((r) => newReading(r.text_key) === key && r.scope !== null &&
      (has ? sharedScope(has.scope, r.scope) !== has.scope && !beside(r) : r.scope !== writerScope || beside(r)))) return false;
    const raw = `[[${name}|x]]`;
    const read = parseWikilinks(raw);
    return read.length === 1 && read[0]!.raw === raw && read[0]!.target === name && read[0]!.display === "x" &&
      resolveBodyWordsForWriter(db, name, visible) === id;
  }) ?? null;
}

/** A field value's words, as the field sync keyed them: the brackets and display of `[[x|y]]` are not the words. */
function valueKey(v: string, external: boolean): string {
  if (external) return linkTextKey(v, true);
  const m = /^\s*\[\[([^\]|#]+)(?:[#|][^\]]*)?\]\]\s*$/.exec(v);
  return linkTextKey(m ? m[1]! : v);
}

/**
 * Plan a write's `links.remove` and `links.point` against `note` (no writes). `content` is the body the write will
 * leave before these edits (after a content edit, append or prepend).
 */
export function planLinkEdits(
  db: Database,
  note: Pick<Note, "id">,
  edits: { remove?: LinkRemoveItem[]; point?: LinkPointItem[] },
  content: string,
  visible?: (noteId: string) => boolean,
  /** The narrow writer's scope name: its own rows match by their words even when bound to a record it can't see. */
  writerScope?: string | null,
): LinkEditPlan {
  const rows = readRows(db, note.id);
  const gone: LinkRow[] = [];
  for (const item of edits.remove ?? []) {
    const rel = typeof item.relationship === "string" && item.relationship !== "" ? item.relationship : undefined;
    const mine = rel ? rows.filter((r) => r.relationship === rel) : rows;
    if (typeof item.href === "string" && item.href.trim() !== "") {
      const key = linkTextKey(item.href, true);
      gone.push(...mine.filter((r) => r.state === "external" && r.text_key === key));
      continue;
    }
    if (typeof item.target !== "string" || item.target.trim() === "") continue;
    const targetId = resolveTargetForWriter(db, item.target.trim(), visible);
    const key = linkTextKey(item.target);
    // A row matches by the record it points at (visible to the writer), or by its words. Words bound to a record the
    // writer can't see match only when the writer wrote them (its own scope), a rename of its own included: someone else's link to a hidden record
    // is no link here (D1), and removing its own says nothing about the record.
    // A body link's words are in text the writer reads, so they're its words too.
    const wordsMay = (r: LinkRow) =>
      r.via === "body" || r.state !== "bound" || !visible || visible(r.target_id!) || (!!writerScope && isScopeOf(r.scope, writerScope));
    gone.push(...mine.filter((r) => r.state !== "external" && ((targetId !== null && r.target_id === targetId) || (r.text_key === key && wordsMay(r)))));
  }
  let body = content;
  for (const r of gone) if (r.via === "body") body = unbracket(body, r.written);

  const unpointed: LinkEditPlan["unpointed"] = [];
  const saved = new Set<string>();
  if (edits.point?.length && rows.some((r) => r.via === "body" && newReading(r.text_key) !== null)) {
    const was = db.prepare("SELECT content FROM notes WHERE id = ?").get(note.id) as { content: string | null } | null;
    for (const l of parseWikilinks(was?.content ?? "")) saved.add(linkTextKey(l.target));
  }
  for (const p of edits.point ?? []) {
    const words = p.words.trim();
    const targetId = resolveTargetForWriter(db, p.target.trim(), visible);
    if (!targetId) {
      unpointed.push({ words, target: p.target, reason: "target_not_found" });
      continue;
    }
    const name = linkNameOf(db, targetId, rows.filter((r) => r.via === "body"), saved, gone, visible, writerScope ?? null);
    if (name === null) {
      unpointed.push({ words, target: p.target, reason: "target_not_writable" });
      continue;
    }
    // Only plain `[[words]]` (or `[[words#part]]`) is pointed; a link that already says where it goes keeps it.
    const key = linkTextKey(words);
    const before = body;
    const inTableRow = tableRowTest(body);
    body = replaceLinks(body, ({ embed, words: read, target, part, label, at }) => {
      if (label !== undefined || part.endsWith("\\")) return null;
      const pipe = inTableRow(at) ? "\\|" : "|";
      if (linkTextKey(read) === key || linkTextKey(target) === key) return `${embed}[[${name}${part}${pipe}${target}]]`;
      // The words may name the part too: `[[words#part]]` shown whole.
      return linkTextKey(target + part) === key ? `${embed}[[${name}${pipe}${target}${part}]]` : null;
    });
    if (body === before) unpointed.push({ words, target: p.target, reason: "words_not_found" });
  }

  const fieldGone = gone.filter((r) => r.via === "field");
  const editMetadata = (metadata: Record<string, unknown> | null | undefined): Record<string, unknown> | undefined => {
    if (fieldGone.length === 0 || !metadata) return undefined;
    const out = { ...metadata };
    let changed = false;
    for (const r of fieldGone) {
      const v = out[r.relationship];
      const external = r.state === "external";
      const hit = (x: unknown) => typeof x === "string" && (linkTextKey(x.trim(), external) === r.text_key || valueKey(x, external) === r.text_key);
      if (Array.isArray(v)) {
        const kept = v.filter((x) => !hit(x));
        if (kept.length !== v.length) {
          out[r.relationship] = kept;
          changed = true;
        }
      } else if (hit(v)) {
        delete out[r.relationship];
        changed = true;
      }
    }
    return changed ? out : undefined;
  };

  // Words the final body still links by (a `point` wrote them) keep their row.
  const still = new Set(parseWikilinks(body).map((l) => linkTextKey(l.target)));
  return {
    content: body !== content ? body : undefined,
    editMetadata,
    rows: gone.filter((r) => r.via !== "body" || r.state === "external" || !still.has(r.text_key)).map((r) => ({ source_id: r.source_id, via: r.via, relationship: r.relationship, text_key: r.text_key })),
    unpointed,
  };
}

/** Delete the planned rows (after the record's update: body and field rows already went with their text). */
export function applyLinkRemovals(db: Database, rows: LinkEditPlan["rows"]): number {
  const del = db.prepare("DELETE FROM links WHERE source_id = ? AND via = ? AND relationship = ? AND text_key = ?");
  let n = 0;
  for (const r of rows) n += del.run(r.source_id, r.via, r.relationship, r.text_key).changes;
  return n;
}

/**
 * D6: a `links.add` whose relationship is a field of the record, one holding link values or a reference field on a
 * type the writer can see, is refused: that link lives in the field. Returns the field's name and whether it holds a
 * list, or null when the relationship isn't a field.
 */
export function linkFieldFor(
  db: Database,
  noteId: string,
  relationship: string,
  references: Map<string, { many: boolean }>,
): { field: string; many: boolean } | null {
  const ref = references.get(relationship);
  if (ref) return { field: relationship, many: ref.many };
  const row = db.prepare("SELECT 1 FROM links WHERE source_id = ? AND via = 'field' AND relationship = ? LIMIT 1").get(noteId, relationship);
  if (!row) return null;
  const meta = db.prepare("SELECT metadata FROM notes WHERE id = ?").get(noteId) as { metadata: string | null } | null;
  let many = false;
  try {
    many = Array.isArray((JSON.parse(meta?.metadata ?? "{}") as Record<string, unknown>)[relationship]);
  } catch {}
  return { field: relationship, many };
}

/** The exact call that writes a link into a field (D6's refusal gives it). */
export function fieldLinkCall(noteId: string, field: string, many: boolean, link: { target?: string; href?: string }, updatedAt?: string | null): string {
  const value = link.href ?? link.target ?? "";
  const v = JSON.stringify(value);
  const fields = many ? `{${JSON.stringify(field)}: {add: [${v}]}}` : `{${JSON.stringify(field)}: ${v}}`;
  const rev = updatedAt ? `, if_updated_at: ${JSON.stringify(updatedAt)}` : "";
  return `update-note {id: ${JSON.stringify(noteId)}, metadata: ${fields}${rev}}`;
}

/**
 * D6, for a write's link list: the first link naming a field of the record, with the call that writes it there, or
 * null. `noteId` is null on a create (only the item's types' reference fields count); `tags` are the record's types
 * and tags as the write leaves them; `tagSeen` hides a type the writer can't see (its fields aren't named).
 */
export function fieldLinkProblem(
  db: Database,
  noteId: string | null,
  tags: string[],
  links: unknown[],
  field: string,
  tagSeen?: (tag: string) => boolean,
): { message: string; hint: string; field: string } | null {
  const seen = tagSeen ? tags.filter((t) => tagSeen(t)) : tags;
  const refs = new Map<string, { many: boolean }>();
  for (const [name, { spec }] of resolveNoteSchemas(loadSchemaConfig(db), { tags: seen }).mergedFields) {
    if (spec.type === "reference") refs.set(name, { many: (spec as { many?: boolean }).many === true });
  }
  for (let i = 0; i < links.length; i++) {
    const l = links[i] as Record<string, unknown> | null;
    if (!l || typeof l !== "object" || typeof l.relationship !== "string") continue;
    const rel = l.relationship;
    const hit = noteId ? linkFieldFor(db, noteId, rel, refs) : refs.has(rel) ? { field: rel, many: refs.get(rel)!.many } : null;
    if (!hit) continue;
    const link = { target: typeof l.target === "string" ? l.target : undefined, href: typeof l.href === "string" ? l.href : undefined };
    const value = JSON.stringify(link.href ?? link.target ?? "");
    const updatedAt = noteId ? (db.prepare("SELECT updated_at FROM notes WHERE id = ?").get(noteId) as { updated_at: string | null } | null)?.updated_at : null;
    const call = noteId
      ? fieldLinkCall(noteId, hit.field, hit.many, link, updatedAt)
      : `metadata: {${JSON.stringify(hit.field)}: ${hit.many ? `[${value}]` : value}} on this note`;
    return {
      message: `\`${field}[${i}]\`: "${hit.field}" is a field of this record, so this link lives in the field. Write it there: ${call}.`,
      hint: call,
      field: `${field}.${i}.relationship`,
    };
  }
  return null;
}

/** The warning for words `links.point` couldn't place. */
export function unpointedWarning(u: LinkEditPlan["unpointed"][number]): QueryWarning {
  return {
    code: "link_not_pointed",
    message: u.reason === "words_not_found"
      ? `links.point: no [[${u.words}]] in the body to point.`
      : u.reason === "target_not_writable"
      ? `links.point: "${u.target}" has no name a [[link]] here can go to it by, so [[${u.words}]] was left as it was. Its path (or, with no path, its title) is missing, is another record's too or has [ ] | # or a backtick in it; or this body has a link by that name to another record, or one that is or may be someone else's (one this same write removes too: then point again in a second write).`
      : `links.point: "${u.target}" isn't one record here, so [[${u.words}]] was left as it was.`,
    field: "links.point",
  } as QueryWarning;
}

// ---------------------------------------------------------------------------
// D8: merge one relationship into another
// ---------------------------------------------------------------------------

export interface MergeRelationshipsResult {
  from: string;
  into: string;
  reverse: boolean;
  /** Direct links now under `into`. */
  moved: number;
  /** Links that met their twin under `into` and became one (metadata combined). */
  merged: number;
  /** Pairs left as they were because their metadata disagrees: both stay, under their own names. */
  skipped: { source_id: string; target_id: string | null; written: string; conflicts: string[]; reason?: "notification_sealed" }[];
  /** `from` links that live in a body or a field: their record's text names them, so they stay (rename the field). */
  left_in_text: number;
}

function conflicts(a: Record<string, unknown>, b: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const k of Object.keys(a)) if (k in b && JSON.stringify(a[k]) !== JSON.stringify(b[k])) out.push(k);
  return out;
}

function meta(raw: string | null): Record<string, unknown> {
  try {
    const v = JSON.parse(raw ?? "{}");
    return v && typeof v === "object" && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

/**
 * Merge the direct links under `from` into `into` (D8). Plain: each `A -from-> B` becomes `A -into-> B`.
 * `reverse`: `from` is `into` read the other way (`mentored-by` into `mentors`), so `A -from-> B` becomes
 * `B -into-> A`; that needs a bound target. Where the result already exists (the mirrored pair), the two become one
 * only when their metadata doesn't disagree; a pair that disagrees is left as it is and listed. One transaction.
 */
export function mergeRelationships(db: Database, from: string, into: string, reverse = false): MergeRelationshipsResult {
  return transaction(db, () => {
    const result: MergeRelationshipsResult = { from, into, reverse, moved: 0, merged: 0, skipped: [], left_in_text: 0 };
    if (from === into && !reverse) return result;
    result.left_in_text = (db.prepare("SELECT COUNT(*) AS n FROM links WHERE relationship = ? AND via <> 'direct'").get(from) as { n: number }).n;
    const rows = db.prepare(
      "SELECT source_id, via, relationship, written, text_key, state, target_id, was_id, scope, bound_at, metadata, created_at FROM links WHERE relationship = ? AND via = 'direct'",
    ).all(from) as LinkRow[];
    const find = db.prepare(
      "SELECT source_id, via, relationship, written, text_key, state, target_id, was_id, scope, bound_at, metadata, created_at FROM links WHERE source_id = ? AND via = 'direct' AND relationship = ? AND (text_key = ? OR (? IS NOT NULL AND target_id = ?)) LIMIT 1",
    );
    const del = db.prepare("DELETE FROM links WHERE source_id = ? AND via = 'direct' AND relationship = ? AND text_key = ?");
    const setMeta = db.prepare("UPDATE links SET metadata = ? WHERE source_id = ? AND via = 'direct' AND relationship = ? AND text_key = ?");
    const rename = db.prepare("UPDATE links SET relationship = ? WHERE source_id = ? AND via = 'direct' AND relationship = ? AND text_key = ?");
    const insert = db.prepare(
      `INSERT INTO links (source_id, via, relationship, written, text_key, state, target_id, was_id, scope, bound_at, metadata, created_at)
       VALUES (?, 'direct', ?, ?, ?, 'bound', ?, NULL, ?, ?, ?, ?)`,
    );
    // A notification's links are fixed once made (T-668): a link out of one, or one a reverse merge would make out of
    // one, stays and is listed.
    const sealed = db.prepare("SELECT 1 FROM record_types WHERE note_id = ? AND type_name = ? LIMIT 1");
    const isSealed = (id: string | null) => id !== null && sealed.get(id, NOTIFICATION_TYPE) !== null;
    for (const r of rows) {
      if (isSealed(r.source_id) || (reverse && isSealed(r.target_id))) {
        result.skipped.push({ source_id: r.source_id, target_id: r.target_id, written: r.written, conflicts: [], reason: "notification_sealed" });
        continue;
      }
      if (reverse) {
        if (r.state !== "bound" || !r.target_id || r.target_id === r.source_id) {
          result.skipped.push({ source_id: r.source_id, target_id: r.target_id, written: r.written, conflicts: [] });
          continue;
        }
        const twinKey = r.source_id.toLowerCase();
        const twin = find.get(r.target_id, into, twinKey, r.source_id, r.source_id) as LinkRow | null;
        if (twin) {
          const clash = conflicts(meta(r.metadata), meta(twin.metadata));
          if (clash.length > 0) {
            result.skipped.push({ source_id: r.source_id, target_id: r.target_id, written: r.written, conflicts: clash });
            continue;
          }
          setMeta.run(JSON.stringify({ ...meta(r.metadata), ...meta(twin.metadata) }), twin.source_id, into, twin.text_key);
          del.run(r.source_id, from, r.text_key);
          result.merged++;
        } else {
          insert.run(r.target_id, into, r.source_id, twinKey, r.source_id, r.scope, r.bound_at, r.metadata, r.created_at);
          del.run(r.source_id, from, r.text_key);
          result.moved++;
        }
        continue;
      }
      const twin = find.get(r.source_id, into, r.text_key, r.target_id, r.target_id) as LinkRow | null;
      if (twin) {
        const clash = conflicts(meta(r.metadata), meta(twin.metadata));
        if (clash.length > 0) {
          result.skipped.push({ source_id: r.source_id, target_id: r.target_id, written: r.written, conflicts: clash });
          continue;
        }
        setMeta.run(JSON.stringify({ ...meta(r.metadata), ...meta(twin.metadata) }), twin.source_id, into, twin.text_key);
        del.run(r.source_id, from, r.text_key);
        result.merged++;
      } else {
        rename.run(into, r.source_id, from, r.text_key);
        result.moved++;
      }
    }
    return result;
  });
}
