import { Database } from "bun:sqlite";
import type { Note } from "./types.js";
import { getNote, findNotesByTitle, findNotesByBasename, extractH1Title } from "./notes.js";
import { chunkForInClause } from "./sql-in.js";
import { pathTitle } from "./paths.js";
import { transaction } from "./txn.js";
import type { QueryWarning } from "./query-warnings.js";
import { WIKILINK_RELATIONSHIP, linkTextKey, type LinkVia, type LinkState } from "./link-schema.js";

// ---------------------------------------------------------------------------
// Parser — extract [[wikilinks]] from markdown content
// ---------------------------------------------------------------------------

export interface ParsedWikilink {
  /** Raw match text (e.g., "[[Note Name|Display]]") */
  raw: string;
  /** Target path/name (e.g., "Note Name") */
  target: string;
  /** Display text if aliased (e.g., "Display") */
  display?: string;
  /** Section anchor (e.g., "Heading" from [[Note#Heading]]) */
  anchor?: string;
  /** Block reference (e.g., "block-id" from [[Note#^block-id]]) */
  blockRef?: string;
  /** Whether this is an embed (![[...]]) */
  embed: boolean;
  /** Whether the pipe is escaped, as in a table cell (`[[Target\|Display]]`) */
  escaped?: true;
}

/** Where the run of `\` and spaces that ends at `end` has its first `\`; `end` when it has none. */
function escapeStart(s: string, end: number): number {
  let start = end;
  for (let i = end - 1; i >= 0 && /[\\\s]/.test(s[i]!); i--) if (s[i] === "\\") start = i;
  return start;
}

/**
 * Split the inside of a `[[...]]` at its first `|`: what comes before (target and `#part`) and the words shown. A
 * `\` right before that pipe is the pipe's escape, as a table cell needs (`| [[Target\|Words]] |`), and is in
 * neither. That holds outside a table too: a path can't hold a `\` (paths.ts). (An H1 title can: one ending in `\` is
 * linked with words by its path.) Any run of `\` and spaces there goes, so a target with words never ends in a `\`.
 * The parser, the rename rewriter and `expand_links` all split here, so they agree on the target.
 */
export function splitWikilinkAlias(inner: string): { before: string; display?: string; escaped?: true } {
  const pipe = inner.indexOf("|");
  if (pipe === -1) return { before: inner };
  const end = escapeStart(inner, pipe);
  return { before: inner.slice(0, end), display: inner.slice(pipe + 1), ...(end < pipe ? { escaped: true as const } : {}) };
}

/**
 * The words of `[[Target\|Words]]` as recorded before its `\|` was read as a pipe (a row, a delete version, an export)
 * were `Target\`. Gives `Target`, or null when `written` doesn't end that way. `[[Target\]]` is recorded `Target\` too,
 * then and now, so the ending alone doesn't say which it was: callers also look at the text.
 */
export function wordsBeforeEscape(via: LinkVia, written: string): string | null {
  return via === "body" && written.endsWith("\\") ? written.slice(0, escapeStart(written, written.length)).trim() || null : null;
}

/**
 * The targets (as row keys) a text writes with an escaped pipe, the ones an old `Target\` row can be about: `only` when
 * every mention is, `some` when it is named another way too. `[[Target#part\|Words]]` is another way: its `\` ended the
 * part, so it was always recorded as `Target`.
 */
function escapedKeys(links: ParsedWikilink[]): Map<string, "only" | "some"> {
  const out = new Map<string, "only" | "some">();
  const whole = (l: ParsedWikilink) => l.escaped && l.anchor === undefined && l.blockRef === undefined;
  for (const l of links) if (whole(l)) out.set(linkTextKey(l.target), "only");
  for (const l of links) if (!whole(l) && out.has(linkTextKey(l.target))) out.set(linkTextKey(l.target), "some");
  return out;
}

/**
 * Whether an old `Target\` row with this metadata was `[[Target\|Words]]` for sure: it has words and no part, and no
 * other target ends in a `\` and has words. Without words it may have been `[[Target\]]`, or both.
 */
export function surelyEscaped(meta: Record<string, unknown>): boolean {
  return "display" in meta && !("anchor" in meta) && !("block_ref" in meta);
}

/**
 * Parse all [[wikilinks]] from markdown content.
 *
 * Handles:
 *   [[Target]]
 *   [[Target|Display Text]]
 *   [[Target\|Display Text]] (the pipe escaped, as in a table cell)
 *   [[Target#Heading]]
 *   [[Target#^block-id]]
 *   [[Target#Heading|Display]]
 *   ![[Target]] (embeds)
 *
 * Ignores wikilinks inside code blocks and inline code.
 */
export function parseWikilinks(content: string): ParsedWikilink[] {
  // Strip code blocks and inline code to avoid false matches
  const stripped = stripCode(content);

  const results: ParsedWikilink[] = [];
  // Match !?[[...]] — non-greedy, no newlines inside
  const regex = /(!)?\[\[([^\[\]\n]+?)\]\]/g;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(stripped)) !== null) {
    const embed = match[1] === "!";
    const inner = match[2]!;

    // Split on | (or \|) for display text: [[target|display]]
    const { before: targetPart, display, escaped } = splitWikilinkAlias(inner);

    // Split on # for anchor: [[target#heading]] or [[target#^block-id]]
    let target: string;
    let anchor: string | undefined;
    let blockRef: string | undefined;
    const hashIdx = targetPart.indexOf("#");
    if (hashIdx !== -1) {
      target = targetPart.slice(0, hashIdx);
      const fragment = targetPart.slice(hashIdx + 1);
      if (fragment.startsWith("^")) {
        blockRef = fragment.slice(1);
      } else {
        anchor = fragment;
      }
    } else {
      target = targetPart;
    }

    target = target.trim();
    if (!target) continue;

    results.push({
      raw: match[0],
      target,
      display: display?.trim(),
      anchor,
      blockRef,
      embed,
      ...(escaped ? { escaped } : {}),
    });
  }

  return results;
}

/** A link out of the vault written in a record's text (T-655 Phase 2, external links). */
export interface ParsedExternalLink {
  /** The URI exactly as written. */
  uri: string;
  /** The `[label]` of a Markdown link, when it has one. */
  label?: string;
  /** `![alt](uri)`: an image or other embed. */
  embed: boolean;
}

/**
 * A URI with a scheme. `javascript:`, `data:`, `vbscript:` and `file:` are never links: a note's text is untrusted,
 * and a click must not run script or open a file on the reader's machine (T-1527).
 */
const URI_SCHEME = /^([a-zA-Z][a-zA-Z0-9+.-]*):\S+$/;
const NEVER_LINK_SCHEMES = new Set(["javascript", "data", "vbscript", "file"]);

/** True when `s` is a URI an external link can point at (`scheme:rest`, no spaces, not a script, data or file URI). */
export function isExternalUri(s: string): boolean {
  const m = s.match(URI_SCHEME);
  return !!m && !NEVER_LINK_SCHEMES.has(m[1]!.toLowerCase());
}

/** True when `s` has a URI's shape (`scheme:rest`, no spaces), whatever the scheme: what `links.remove {href}` needs. */
export function isUriShaped(s: string): boolean {
  return URI_SCHEME.test(s);
}

/** True when a field value is a bare `scheme://…` URI (the form an undeclared field's value links out by). */
export function isFieldUri(v: unknown): v is string {
  return typeof v === "string" && /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/\S+$/.test(v.trim()) && isExternalUri(v.trim());
}

/**
 * Parse the external links in Markdown text: `[label](uri)`, `![alt](uri)` and `<uri>`, where the uri has a scheme.
 * `[[...]]` is never external: brackets always mean a vault record. A relative `[label](Some/Note.md)` is not a link.
 * Code spans and fences are skipped, as for wikilinks. Repeats of one URI are one link (the first one's label).
 */
export function parseExternalLinks(content: string): ParsedExternalLink[] {
  // Wikilinks first, blanked, so `[[a]](b)`-like text never reads as a Markdown link.
  const stripped = stripCode(content).replace(/\[\[[^\[\]\n]+?\]\]/g, (m) => " ".repeat(m.length));
  const out = new Map<string, ParsedExternalLink>();
  const md = /(!)?\[([^\[\]\n]*)\]\(\s*<?([^()\s<>]+)>?(?:\s+"[^"\n]*")?\s*\)/g;
  let m: RegExpExecArray | null;
  while ((m = md.exec(stripped)) !== null) {
    const uri = m[3]!;
    if (!isExternalUri(uri) || out.has(uri)) continue;
    const label = m[2]!.trim();
    out.set(uri, { uri, ...(label ? { label } : {}), embed: m[1] === "!" });
  }
  const auto = /<([a-zA-Z][a-zA-Z0-9+.-]*:[^\s<>]+)>/g;
  while ((m = auto.exec(stripped)) !== null) {
    const uri = m[1]!;
    if (!isExternalUri(uri) || out.has(uri)) continue;
    out.set(uri, { uri, embed: false });
  }
  return [...out.values()];
}

/**
 * Strip fenced code blocks and inline code from content.
 * Replaces them with spaces to preserve string positions.
 */
function stripCode(content: string): string {
  // Replace fenced code blocks (``` ... ```)
  let result = content.replace(/```[\s\S]*?```/g, (m) => " ".repeat(m.length));
  // Replace inline code (` ... `)
  result = result.replace(/`[^`\n]+`/g, (m) => " ".repeat(m.length));
  return result;
}

/**
 * Rewrite the TARGET portion of `[[wikilinks]]` in `content`, in place.
 *
 * `rename` is called with each bracket's parsed target (trimmed, exactly as
 * {@link parseWikilinks} would report it) and returns the replacement target
 * string, or `null`/`undefined` to leave that bracket alone. Everything else
 * about the bracket survives verbatim — the `!` embed marker, a `|display`
 * alias (its pipe still escaped if it was), a `#Heading` anchor, a `#^block-ref`, and any surrounding text.
 *
 * Brackets inside fenced/inline code are skipped, because {@link stripCode}
 * is applied before matching — same as the parser. That is deliberate: a
 * `[[link]]` in a code fence is not a link (it is never parsed, never
 * resolved, never given a `links` row), so a rename must not silently edit
 * someone's sample text. The pre-vault#708 cascade rewrote those too, via a
 * blind content-wide regex.
 */
export function rewriteWikilinkTargets(
  content: string,
  rename: (target: string) => string | null | undefined,
): string {
  const stripped = stripCode(content);
  const regex = /(!)?\[\[([^\[\]\n]+?)\]\]/g;
  let out = "";
  let last = 0;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(stripped)) !== null) {
    const inner = match[2]!;
    // Target part = everything before the first `#` (anchor/block-ref) or
    // `|` or `\|` (display alias), whichever comes first. Matches how
    // `parseWikilinks` splits, for every ordering of the two.
    let boundary = splitWikilinkAlias(inner).before.length;
    const hashIdx = inner.indexOf("#");
    if (hashIdx !== -1) boundary = Math.min(boundary, hashIdx);
    const targetPart = inner.slice(0, boundary);
    const target = targetPart.trim();
    if (!target) continue;

    const next = rename(target);
    if (!next || next === targetPart) continue;

    // `stripCode` preserves offsets, so the match indices address `content`.
    const start = match.index;
    const end = start + match[0].length;
    const innerStart = start + (match[1] ? 3 : 2);
    out += content.slice(last, innerStart) + next + content.slice(innerStart + boundary, end);
    last = end;
  }

  return last === 0 ? content : out + content.slice(last);
}

/**
 * How a wikilink target names a note PATH — the shapes
 * {@link resolveWikilink} can match a path by, in its resolution order.
 * `null` means the target is not a path-derived name for `path` at all (e.g.
 * it resolved through the H1-title fallback, which a repath doesn't affect).
 *
 * Used by the rename cascade (vault#708) to rewrite a bracket into the SAME
 * shape it already had rather than forcing every reference to a full path.
 */
export type WikilinkPathForm =
  | { form: "path" }
  | { form: "title" }
  | { form: "path-ext"; ext: string };

export function wikilinkPathForm(target: string, path: string): WikilinkPathForm | null {
  const lower = target.toLowerCase();
  const title = pathTitle(path);
  // Order mirrors `resolveWikilink`: a literal path wins over the
  // explicit-extension reading of the same string (`Recipe.v2`).
  if (lower === path.toLowerCase()) return { form: "path" };
  if (lower === title.toLowerCase()) return { form: "title" };
  // Only the FULL-path `.ext` form exists: `resolveWikilink`'s
  // explicit-extension rule matches on `(path, extension)`, so a
  // basename+ext bracket (`[[Data.csv]]` for `move/Data`) never resolved in
  // the first place and is not this cascade's to repair.
  const extMatch = target.match(/^(.*)\.([a-z0-9]{1,16})$/i);
  if (extMatch && extMatch[1]!.toLowerCase() === path.toLowerCase()) {
    return { form: "path-ext", ext: extMatch[2]! };
  }
  return null;
}

/**
 * The candidate replacement texts for a bracket of `form` after the note
 * moved to `newPath`, most-preferred first. The caller picks the first one
 * that resolves back to the renamed note (see `Store.cascadeRename`):
 * a basename bracket stays a basename bracket unless the new basename would
 * now be ambiguous (or collide across extensions), in which case it widens
 * to the full path.
 */
export function wikilinkRenameCandidates(
  form: WikilinkPathForm,
  newPath: string,
  noteExtension: string | null | undefined,
): string[] {
  const newTitle = pathTitle(newPath);
  const ext = noteExtension || "md";
  switch (form.form) {
    case "path":
      return [newPath, `${newPath}.${ext}`];
    case "title":
      return [newTitle, newPath, `${newPath}.${ext}`];
    case "path-ext":
      return [`${newPath}.${form.ext}`];
  }
}

// ---------------------------------------------------------------------------
// Resolution — match wikilink targets to notes by path
// ---------------------------------------------------------------------------

/**
 * Resolve a wikilink target to a note ID.
 *
 * Resolution order:
 * 1. **Explicit-extension target**: `[[Foo.csv]]` matches the note with
 *    `path: "Foo"` AND `extension: "csv"` (vault#328). Lets a reader
 *    disambiguate when multiple notes share a path differing only by
 *    extension. The trailing `.<ext>` must match a known
 *    alphanumeric pattern (1–16 chars) — otherwise the dot is treated
 *    as part of the path string and falls through to the existing
 *    rules.
 * 2. Exact path match (case-insensitive) — multiple matches resolve to
 *    a single note when only ONE extension is in play; if `Foo.md` and
 *    `Foo.csv` both exist, the link refuses to resolve and the caller
 *    sees an unresolved-wikilink entry (vault#328 ambiguity policy).
 * 3. Basename match — target matches the last segment of a path
 *    (e.g., "README" matches "Projects/Parachute/README"). Same
 *    cross-extension ambiguity policy as #2.
 * 4. **Title fallback** (additive) — only tried when #2/#3 found NO
 *    candidates at all (a clean miss, not an ambiguous one). Matches the
 *    note whose H1 title (first `# ` line in its content, see
 *    {@link findNotesByTitle}) equals the target, case-insensitively.
 *    Resolves only when EXACTLY one note has that title; 2+ matches is
 *    ambiguous and stays unresolved rather than guessing. Rescues links
 *    into a note whose displayed title differs from its path/basename —
 *    the top source of silently-broken wikilinks.
 */
export function resolveWikilink(db: Database, target: string): string | null {
  // 1. Explicit extension form: `[[path.ext]]` where `.ext` is a
  // pattern-matching tail (lowercase alphanumeric, 1–16 chars).
  // Mirrors EXTENSION_PATTERN in core/src/notes.ts so the wikilink
  // parser and the API surface share the same notion of "this looks
  // like an extension."
  const extMatch = target.match(/^(.*)\.([a-z0-9]{1,16})$/i);
  if (extMatch) {
    const pathPart = extMatch[1]!;
    const extPart = extMatch[2]!.toLowerCase();
    const explicit = db.prepare(
      "SELECT id FROM notes WHERE path = ? COLLATE NOCASE AND LOWER(extension) = ?",
    ).get(pathPart, extPart) as { id: string } | null;
    if (explicit) return explicit.id;
    // No match for explicit (path, ext) — fall through to the looser
    // rules so a literal note named `Recipe.v2` (where `v2` isn't an
    // extension on a real note) can still resolve under exact-path
    // match.
  }

  // 2. Exact match (case-insensitive). When multiple notes share a path
  // (post-vault#328 this happens when `Foo.md` and `Foo.csv` both
  // exist, since path is stored extension-less), refuse to resolve.
  const exact = db.prepare(
    "SELECT id FROM notes WHERE path = ? COLLATE NOCASE",
  ).all(target) as { id: string }[];
  if (exact.length === 1) return exact[0]!.id;
  if (exact.length > 1) {
    // Ambiguous — refuse-and-require-explicit-extension policy
    // (vault#328). Returning null routes through the existing
    // unresolved-wikilinks workflow, so the reader (or the indexer)
    // sees the conflict.
    return null;
  }

  // 3. Basename match — last path segment equals target.
  // e.g., target "README" matches path "Projects/Parachute/README"
  const basename = findNotesByBasename(db, target);

  if (basename.length === 1) return basename[0]!.id;
  if (basename.length > 1) return null; // ambiguous basename — don't fall through to title

  // 4. Title fallback — only reached on a clean miss (0 basename
  // candidates). See the doc comment above for the ambiguity policy.
  const byTitle = findNotesByTitle(db, target);
  if (byTitle.length === 1) return byTitle[0]!.id;

  // Ambiguous or no match
  return null;
}

/** Result of a detailed wikilink resolution. */
export interface WikilinkResolution {
  resolved: boolean;
  note_id?: string;
  path?: string;
  ambiguous?: boolean;
  candidates: { note_id: string; path: string }[];
}

/**
 * Resolve a wikilink target with full detail — single match, ambiguous, or unresolved.
 * Mirrors `resolveWikilink`'s resolution order, including the explicit-
 * extension form `[[Foo.csv]]` introduced by vault#328.
 */
export function resolveWikilinkDetailed(db: Database, target: string): WikilinkResolution {
  // 1. Explicit-extension form: `[[path.ext]]`.
  const extMatch = target.match(/^(.*)\.([a-z0-9]{1,16})$/i);
  if (extMatch) {
    const pathPart = extMatch[1]!;
    const extPart = extMatch[2]!.toLowerCase();
    const explicit = db.prepare(
      "SELECT id, path FROM notes WHERE path = ? COLLATE NOCASE AND LOWER(extension) = ?",
    ).get(pathPart, extPart) as { id: string; path: string } | null;
    if (explicit) {
      return { resolved: true, note_id: explicit.id, path: explicit.path, candidates: [] };
    }
  }

  // 2. Exact path match (case-insensitive). Multiple matches → ambiguous.
  const exact = db.prepare(
    "SELECT id, path, extension FROM notes WHERE path = ? COLLATE NOCASE",
  ).all(target) as { id: string; path: string; extension: string }[];
  if (exact.length === 1) {
    return { resolved: true, note_id: exact[0]!.id, path: exact[0]!.path, candidates: [] };
  }
  if (exact.length > 1) {
    return {
      resolved: false,
      ambiguous: true,
      candidates: exact.map((r) => ({ note_id: r.id, path: r.path })),
    };
  }

  // 3. Basename match
  const basename = findNotesByBasename(db, target);

  if (basename.length === 1) {
    return { resolved: true, note_id: basename[0]!.id, path: basename[0]!.path, candidates: [] };
  }

  if (basename.length > 1) {
    return {
      resolved: false,
      ambiguous: true,
      candidates: basename.map((r) => ({ note_id: r.id, path: r.path })),
    };
  }

  // 4. Title fallback — only reached on a clean basename miss (0
  // candidates), mirroring resolveWikilink.
  const byTitle = findNotesByTitle(db, target);
  if (byTitle.length === 1) {
    const match = byTitle[0]!;
    return { resolved: true, note_id: match.id, path: match.path ?? undefined, candidates: [] };
  }
  if (byTitle.length > 1) {
    return {
      resolved: false,
      ambiguous: true,
      candidates: byTitle.map((r) => ({ note_id: r.id, path: r.path ?? "" })),
    };
  }

  return { resolved: false, ambiguous: false, candidates: [] };
}

// ---------------------------------------------------------------------------
// The link rows (schema 35, T-655 Phase 2) — one `links` table, a state per row. See link-schema.ts.
// ---------------------------------------------------------------------------

// From link-schema.ts, not links.ts: links.ts imports notes.ts, which imports this module, so a module-load read
// through links.ts sees it uninitialised whenever notes.ts loads first.
const WIKILINK_REL = WIKILINK_RELATIONSHIP;

/** One row of the `links` table. Internal: `state`, `scope`, `was_id` and `bound_at` never reach a narrow key (D5). */
export interface LinkRow {
  source_id: string;
  via: LinkVia;
  relationship: string;
  written: string;
  text_key: string;
  state: LinkState;
  target_id: string | null;
  was_id: string | null;
  scope: string | null;
  bound_at: string | null;
  metadata: string;
  created_at: string;
}

/**
 * Who is writing, for the link rows a write makes. `visible` is a narrow writer's view (a tag-scoped or skills-pinned
 * key): a record outside it resolves as no record (scope gap 1). `scope` names that key (its `via`); the rows its
 * write introduces carry it, so they later heal only onto records it can see (D1).
 */
export interface LinkWriter {
  visible?: (noteId: string) => boolean;
  scope?: string | null;
}

/**
 * The door's answer to "what can the key named `scope` see?": its view, or null when the door can't place the key any
 * more (removed or revoked). A row whose scope can't be placed never heals (doctor `frozen_links`). One per vault
 * database, set by the door that opens it (the box server; the cloud door sets its own).
 */
export type LinkScopeResolver = (scope: string) => ((noteId: string) => boolean) | null;
const SCOPE_RESOLVERS = new WeakMap<Database, LinkScopeResolver>();

export function setLinkScopeResolver(db: Database, resolver: LinkScopeResolver | null): void {
  if (resolver) SCOPE_RESOLVERS.set(db, resolver);
  else SCOPE_RESOLVERS.delete(db);
}

/** The view a row heals under: undefined = everything, null = frozen (its key can't be placed). */
function rowView(db: Database, row: Pick<LinkRow, "scope">, writer?: LinkWriter): ((noteId: string) => boolean) | undefined | null {
  if (!row.scope) return undefined;
  if (writer?.scope && writer.scope === row.scope) return writer.visible ?? undefined;
  const resolver = SCOPE_RESOLVERS.get(db);
  return resolver ? resolver(row.scope) : null;
}

/**
 * The view of the key named `scope`, for writing its rows again (a restore import): what the door's resolver says,
 * or nothing visible when the key can't be placed, so its links wait rather than bind outside its view.
 */
export function scopeView(db: Database, scope: string): (noteId: string) => boolean {
  return SCOPE_RESOLVERS.get(db)?.(scope) ?? (() => false);
}

/**
 * Put a body or field link back in the view of the key that wrote it (a restore import: the text was re-read as the
 * importer). The row takes `scope` and is resolved again in that view: a link bound to a record the key can't see
 * waits again, and one that view can bind is bound.
 */
export function restoreLinkScope(db: Database, sourceId: string, via: "body" | "field", relationship: string, words: string, scope: string): void {
  // An export from before a table's `\|` was read as a pipe lists `Target\` for `[[Target\|Words]]` (and `[[Target\]]`):
  // the scope goes to that link too, unless the export gave it one of its own.
  const plain = wordsBeforeEscape(via, words);
  if (plain && escapedKeys(parseWikilinks(contentOf(db, sourceId))).get(linkTextKey(plain)) === "only") {
    if (readOne(db, { source_id: sourceId, via, relationship, text_key: linkTextKey(plain) })?.scope === null) {
      setRowScope(db, sourceId, via, relationship, plain, scope);
    }
  }
  setRowScope(db, sourceId, via, relationship, words, scope);
}

/** Give the row of exactly these words `scope`, and resolve it again in that view. */
function setRowScope(db: Database, sourceId: string, via: "body" | "field", relationship: string, words: string, scope: string): void {
  const row = readOne(db, { source_id: sourceId, via, relationship, text_key: linkTextKey(words) });
  if (!row || row.state === "external") return;
  db.prepare("UPDATE links SET scope = ? WHERE source_id = ? AND via = ? AND relationship = ? AND text_key = ?")
    .run(scope, row.source_id, row.via, row.relationship, row.text_key);
  const view = scopeView(db, scope);
  if (row.state === "bound" && row.target_id && view(row.target_id)) return;
  if (row.state === "orphaned") return;
  const d = decide(db, row.via, row.written, view);
  if (d.state === row.state && (d.state !== "bound" || d.target === row.target_id)) return;
  // A body link never points at its own record (the syncs drop such a row too).
  if (d.state === "bound" && row.via === "body" && d.target === row.source_id) {
    deleteRow(db, row);
    return;
  }
  setState(db, row, d.state === "bound" ? { state: "bound", target: d.target } : { state: d.state });
}

function contentOf(db: Database, id: string): string {
  return (db.prepare("SELECT content FROM notes WHERE id = ?").get(id) as { content: string | null } | null)?.content ?? "";
}

/** Whether a row with `scope` can't heal because its key is gone (doctor `frozen_links`). */
export function isScopeFrozen(db: Database, scope: string | null): boolean {
  if (!scope) return false;
  const resolver = SCOPE_RESOLVERS.get(db);
  return resolver ? resolver(scope) === null : false;
}

const ROW_COLS = "source_id, via, relationship, written, text_key, state, target_id, was_id, scope, bound_at, metadata, created_at";

export function parseMeta(raw: string | null | undefined): Record<string, unknown> {
  if (!raw || raw === "{}") return {};
  try {
    const v = JSON.parse(raw);
    return v && typeof v === "object" && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

function withoutNulls(o: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) if (v !== null && v !== undefined) out[k] = v;
  return out;
}

/** The resolver a row's words go through: body text never names a record by id; fields and direct links may. */
function resolveFor(db: Database, via: LinkVia, written: string): WikilinkResolution {
  return via === "body" ? resolveWikilinkDetailed(db, written) : resolveLinkTargetDetailed(db, written);
}

/** A row's state for `written`, as `visible` sees the vault. */
function decide(
  db: Database,
  via: LinkVia,
  written: string,
  visible?: ((noteId: string) => boolean) | undefined,
): { state: "bound"; target: string } | { state: "ambiguous"; candidates: { note_id: string; path: string }[] } | { state: "missing" } {
  const detail = narrowForWriter(resolveFor(db, via, written), visible);
  if (detail.resolved) {
    if (visible && !visible(detail.note_id!)) return { state: "missing" };
    return { state: "bound", target: detail.note_id! };
  }
  if (detail.ambiguous) return { state: "ambiguous", candidates: detail.candidates };
  return { state: "missing" };
}

function nowIso(): string {
  return new Date().toISOString();
}

function insertRow(db: Database, row: Omit<LinkRow, "was_id"> & { was_id?: string | null }): void {
  db.prepare(
    `INSERT INTO links (${ROW_COLS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    row.source_id, row.via, row.relationship, row.written, row.text_key, row.state, row.target_id,
    row.was_id ?? null, row.scope, row.bound_at, row.metadata, row.created_at,
  );
}

function setState(db: Database, row: LinkRow, next: { state: LinkState; target?: string | null }): void {
  const bound = next.state === "bound";
  db.prepare(
    `UPDATE links SET state = ?, target_id = ?, was_id = ?, bound_at = ?
      WHERE source_id = ? AND via = ? AND relationship = ? AND text_key = ?`,
  ).run(
    next.state, bound ? next.target! : null, next.state === "orphaned" ? row.was_id : null, bound ? nowIso() : null,
    row.source_id, row.via, row.relationship, row.text_key,
  );
}

function setMetadata(db: Database, row: Pick<LinkRow, "source_id" | "via" | "relationship" | "text_key">, metadata: Record<string, unknown>): void {
  db.prepare(
    "UPDATE links SET metadata = ? WHERE source_id = ? AND via = ? AND relationship = ? AND text_key = ?",
  ).run(JSON.stringify(metadata), row.source_id, row.via, row.relationship, row.text_key);
}

function deleteRow(db: Database, row: Pick<LinkRow, "source_id" | "via" | "relationship" | "text_key">): void {
  db.prepare(
    "DELETE FROM links WHERE source_id = ? AND via = ? AND relationship = ? AND text_key = ?",
  ).run(row.source_id, row.via, row.relationship, row.text_key);
}

/** A record's rows under `via` (and `relationship`, when given). Uses the primary key. */
export function readRows(db: Database, sourceId: string, via?: LinkVia, relationship?: string): LinkRow[] {
  const where = ["source_id = ?"];
  const params: string[] = [sourceId];
  if (via) { where.push("via = ?"); params.push(via); }
  if (relationship !== undefined) { where.push("relationship = ?"); params.push(relationship); }
  return db.prepare(`SELECT ${ROW_COLS} FROM links WHERE ${where.join(" AND ")}`).all(...params) as LinkRow[];
}

/** Every row a set of records wrote, under the bound-param cap. */
export function readRowsForSources(db: Database, sourceIds: string[], states?: LinkState[]): LinkRow[] {
  const rows: LinkRow[] = [];
  const stateClause = states && states.length > 0 ? ` AND state IN (${states.map(() => "?").join(", ")})` : "";
  for (const chunk of chunkForInClause([...new Set(sourceIds)])) {
    const placeholders = chunk.map(() => "?").join(", ");
    rows.push(...db.prepare(
      `SELECT ${ROW_COLS} FROM links WHERE source_id IN (${placeholders})${stateClause}`,
    ).all(...chunk, ...(states ?? [])) as LinkRow[]);
  }
  return rows;
}

/**
 * Re-decide an unbound row whose words are unchanged (a re-save of its source, or a sweep). It heals in its own
 * writer's view (`rowView`): a scoped row onto a record its key can see, never while its key can't be placed.
 * Returns the new state, or null when nothing changed. A body row that would bind to its own source is dropped
 * (body links never point at their own record).
 */
function redecide(db: Database, row: LinkRow, writer?: LinkWriter): LinkState | "dropped" | null {
  if (row.state === "bound" || row.state === "external") return null;
  const view = rowView(db, row, writer);
  if (view === null) return null; // frozen
  const d = decide(db, row.via, row.written, view);
  if (d.state === "bound") {
    if (row.via === "body" && d.target === row.source_id) {
      deleteRow(db, row);
      return "dropped";
    }
    setState(db, row, { state: "bound", target: d.target });
    return "bound";
  }
  // An orphan stays an orphan until its words find another record: it still remembers what it pointed at, so a
  // restore of that record heals it (healOrphansOf looks it up by was_id).
  if (row.state === "orphaned") return null;
  if (d.state !== row.state) {
    setState(db, row, { state: d.state });
    return d.state;
  }
  return null;
}

/** One target's ambiguity — surfaced target string + how many notes it matched. */
export interface AmbiguousWikilinkTarget {
  target: string;
  count: number;
}

/**
 * The link a desired row will be: its words (or URI), its derived metadata and whether it points out of the vault.
 */
interface DesiredLink {
  written: string;
  external: boolean;
  /** Metadata the text or value itself says (display, anchor, label, embed): refreshed on every sync. */
  derived?: Record<string, unknown>;
  /** Written as `[[Target\|Words]]`, so a row from before may hold it as `Target\` ({@link rowBeforeEscape}). */
  escaped?: "only" | "some";
}

const DERIVED_BODY_KEYS = ["display", "anchor", "block_ref", "embed", "label"];

function withoutDerived(meta: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(meta).filter(([k]) => !DERIVED_BODY_KEYS.includes(k)));
}

/**
 * `[[Target\|Words]]` has no row under `Target` yet, but `existing` may hold it as `Target\`, from before its `\|` was
 * read as a pipe. Whose link it is, so that it stays in its writer's view (D2), and the row it continues, if any. It is
 * always resolved afresh: its words changed, so what the old row was bound to says nothing.
 *
 * The owner's own table link stays the owner's. Otherwise a target also named plainly takes the writer's view, as new
 * words do. A row that may have been `[[Target\]]` binds nothing on a narrow writer's save that the writer can't see.
 */
function rowBeforeEscape(db: Database, old: LinkRow[], want: DesiredLink, writer?: LinkWriter): { writer?: LinkWriter; row?: LinkRow } {
  const sure = old.filter((r) => surelyEscaped(parseMeta(r.metadata)));
  const open = sure.find((r) => !r.scope);
  if (open) return { row: open };
  const row = want.escaped === "only" ? sure[0] ?? old.find((r) => r.scope) : undefined;
  if (!row) return { writer };
  const view = rowView(db, row, writer);
  const its: LinkWriter = { visible: view === null ? () => false : view, scope: row.scope };
  if (sure[0] || !writer?.visible || writer.scope === row.scope) return { writer: its, row };
  // Not sure, and two narrow keys: the one that can't bind it now. A row holds one scope, so a record made later is
  // bound by that key's view alone.
  return decide(db, "body", want.written, its.visible).state === "bound" ? { writer } : { writer: its, row };
}

/**
 * D2: bring one record's rows under (`via`, `relationship`) to `desired`, by row key. A row whose words are still
 * there keeps its binding, `bound_at`, `created_at`, metadata and scope; an unbound one is re-decided in its own
 * writer's view. Rows whose words are gone are deleted. Only new words take the writer's scope.
 *
 * `keepRelationships`, when set, limits deletion to rows under those relationships (a field sync owns only the
 * fields it looked at).
 */
function syncRows(
  db: Database,
  sourceId: string,
  via: LinkVia,
  desired: Map<string, DesiredLink & { relationship: string }>,
  writer: LinkWriter | undefined,
  owns: (row: LinkRow) => boolean,
): { added: number; removed: number; rows: Map<string, LinkRow | null> } {
  const existing = readRows(db, sourceId, via);
  const byKey = new Map(existing.map((r) => [`${r.relationship}\u0000${r.text_key}`, r]));
  const beforeEscape = new Map<string, LinkRow[]>();
  for (const r of existing) {
    const plain = r.state === "external" ? null : wordsBeforeEscape(via, r.written);
    if (plain) beforeEscape.set(linkTextKey(plain), [...(beforeEscape.get(linkTextKey(plain)) ?? []), r]);
  }
  let added = 0;
  let removed = 0;
  for (const row of existing) {
    if (!owns(row)) continue;
    if (!desired.has(`${row.relationship}\u0000${row.text_key}`)) {
      deleteRow(db, row);
      if (row.state === "bound") removed++;
    }
  }
  const out = new Map<string, LinkRow | null>();
  const created = nowIso();
  for (const [key, want] of desired) {
    const have = byKey.get(key);
    if (have) {
      if (want.derived) {
        const meta = parseMeta(have.metadata);
        const next = { ...withoutDerived(meta), ...want.derived };
        if (JSON.stringify(next) !== JSON.stringify(meta)) setMetadata(db, have, next);
      }
      const changed = redecide(db, have, writer);
      if (changed === "dropped") { out.set(key, null); continue; }
      if (changed === "bound") added++;
      out.set(key, readOne(db, have));
      continue;
    }
    const textKey = linkTextKey(want.written, want.external);
    if (want.external) {
      insertRow(db, {
        source_id: sourceId, via, relationship: want.relationship, written: want.written, text_key: textKey,
        state: "external", target_id: null, scope: null, bound_at: null,
        metadata: JSON.stringify(want.derived ?? {}), created_at: created,
      });
      out.set(key, readOne(db, { source_id: sourceId, via, relationship: want.relationship, text_key: textKey }));
      continue;
    }
    const old = want.escaped ? beforeEscape.get(textKey) : undefined;
    const from = old ? rowBeforeEscape(db, old, want, writer) : { writer };
    const d = decide(db, via, want.written, from.writer?.visible);
    if (d.state === "bound" && via === "body" && d.target === sourceId) { out.set(key, null); continue; }
    insertRow(db, {
      source_id: sourceId, via, relationship: want.relationship, written: want.written, text_key: textKey,
      state: d.state, target_id: d.state === "bound" ? d.target : null, scope: from.writer?.scope ?? null,
      bound_at: d.state === "bound" ? created : null,
      metadata: JSON.stringify({ ...withoutDerived(parseMeta(from.row?.metadata)), ...want.derived }),
      created_at: from.row?.created_at ?? created,
    });
    if (d.state === "bound") added++;
    out.set(key, readOne(db, { source_id: sourceId, via, relationship: want.relationship, text_key: textKey }));
  }
  return { added, removed, rows: out };
}

function readOne(db: Database, k: Pick<LinkRow, "source_id" | "via" | "relationship" | "text_key">): LinkRow | null {
  return (db.prepare(
    `SELECT ${ROW_COLS} FROM links WHERE source_id = ? AND via = ? AND relationship = ? AND text_key = ?`,
  ).get(k.source_id, k.via, k.relationship, k.text_key) as LinkRow | null) ?? null;
}

/** The words a resolution reports when ambiguous, counted for the caller (D1: in its own view). */
function candidateCount(db: Database, row: Pick<LinkRow, "via" | "written">, visible?: (noteId: string) => boolean): number {
  const detail = resolveFor(db, row.via, row.written);
  if (detail.resolved) return detail.note_id && (!visible || visible(detail.note_id)) ? 1 : 0;
  return visible ? detail.candidates.filter((c) => visible(c.note_id)).length : detail.candidates.length;
}

/**
 * Sync a record's body links (D2): its `[[wikilinks]]` (rows keyed by their words, without case) and its external
 * links (`[label](uri)`, `<uri>`, keyed by the URI as written). Every body row has relationship `wikilink`.
 *
 * Returns counts of bound links added and removed, the words that match no record (`unresolved`) and those that
 * match several (`ambiguous`, with how many) as the writer sees the vault.
 */
export function syncWikilinks(
  db: Database,
  noteId: string,
  content: string,
  /**
   * Scope gap 1: which notes the WRITER may see (a tag-scoped writer only). A target it can't see is handled as a
   * target that matched nothing: missing, never bound, so the write neither makes a link into a hidden note nor tells
   * the writer it exists. A link to it that is already there (made by someone who could see it) is kept (D2).
   */
  visible?: (noteId: string) => boolean,
  scope?: string | null,
): { added: number; removed: number; unresolved: string[]; ambiguous: AmbiguousWikilinkTarget[] } {
  const desired = new Map<string, DesiredLink & { relationship: string }>();
  const links = parseWikilinks(content);
  const escaped = escapedKeys(links);
  for (const [key, wl] of dedupeWikilinkTargets(links)) {
    const derived: Record<string, unknown> = {};
    if (wl.display) derived.display = wl.display;
    if (wl.anchor) derived.anchor = wl.anchor;
    if (wl.blockRef) derived.block_ref = wl.blockRef;
    if (wl.embed) derived.embed = true;
    desired.set(`${WIKILINK_REL}\u0000${key}`, { relationship: WIKILINK_REL, written: wl.target, external: false, derived, escaped: escaped.get(key) });
  }
  for (const ext of parseExternalLinks(content)) {
    const derived: Record<string, unknown> = {};
    if (ext.label) derived.label = ext.label;
    if (ext.embed) derived.embed = true;
    desired.set(`${WIKILINK_REL}\u0000${linkTextKey(ext.uri, true)}`, { relationship: WIKILINK_REL, written: ext.uri, external: true, derived });
  }
  const writer = { visible, scope: visible ? scope ?? null : null };
  const { added, removed, rows } = syncRows(db, noteId, "body", desired, writer, () => true);
  const unresolved: string[] = [];
  const ambiguous: AmbiguousWikilinkTarget[] = [];
  for (const row of rows.values()) {
    if (!row || row.state === "bound" || row.state === "external") continue;
    if (row.state === "ambiguous") ambiguous.push({ target: row.written, count: candidateCount(db, row, visible) });
    else unresolved.push(row.written);
  }
  return { added, removed, unresolved, ambiguous };
}

/**
 * Sync the field links of one record: each declared `reference` field's values link to records (`via = 'field'`,
 * relationship = the field's name, one row per value), and each undeclared field whose value is a bare `scheme://`
 * URI links out of the vault (state `external`). Rows are diffed by key (D2): an unchanged value keeps its link as it
 * is, a removed value loses its row, a new one is resolved in the writer's view.
 *
 * `references` names the fields declared `reference` on the record's types; `declared` every declared field. A field
 * neither in `references` nor undeclared is left alone (a field whose declaration went keeps its rows until it is
 * written again as an undeclared value).
 */
export function syncFieldLinks(
  db: Database,
  noteId: string,
  metadata: Record<string, unknown>,
  fields: { references: Set<string>; declared: Set<string> },
  writer?: LinkWriter,
  /** Only these fields are looked at (the ones a write touched); all of them when omitted. */
  only?: Set<string>,
): void {
  const valuesOf = (v: unknown): string[] =>
    (Array.isArray(v) ? v : [v]).filter((x): x is string => typeof x === "string" && x.trim() !== "").map((x) => x.trim());
  const desired = new Map<string, DesiredLink & { relationship: string }>();
  const looked = new Set<string>();
  const consider = new Set<string>([...Object.keys(metadata), ...fields.references]);
  for (const row of readRows(db, noteId, "field")) consider.add(row.relationship);
  for (const name of consider) {
    if (only && !only.has(name)) continue;
    if (fields.references.has(name)) {
      looked.add(name);
      for (const v of valuesOf(metadata[name])) {
        desired.set(`${name}\u0000${linkTextKey(v)}`, { relationship: name, written: v, external: false });
      }
    } else if (!fields.declared.has(name)) {
      looked.add(name);
      for (const v of valuesOf(metadata[name])) {
        if (!isFieldUri(v)) continue;
        desired.set(`${name}\u0000${linkTextKey(v, true)}`, { relationship: name, written: v, external: true });
      }
    }
  }
  const scoped: LinkWriter | undefined = writer?.visible ? writer : undefined;
  syncRows(db, noteId, "field", desired, scoped, (row) =>
    looked.has(row.relationship) && (fields.references.has(row.relationship) || row.state === "external"));
}

// ---------------------------------------------------------------------------
// Direct links (`links.add` / `links.remove`, T-655 Phase 2)
// ---------------------------------------------------------------------------

/** Outcome of {@link resolveOrQueueLink} — a discriminated union so callers can't confuse "queued" with "ambiguous" (vault#570). */
export type ResolveOrQueueOutcome =
  | { status: "resolved"; note_id: string }
  | { status: "ambiguous"; candidates: { note_id: string; path: string }[] }
  | { status: "queued" }
  | { status: "external"; href: string };

/** Merge `metadata` into a row's metadata one level deep; a null key removes it (T-655 B2). */
function mergeMeta(current: Record<string, unknown>, metadata: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!metadata || Object.keys(metadata).length === 0) return current;
  return withoutNulls({ ...current, ...metadata });
}

/**
 * Add a direct link (`links.add`, `links` on create) — to a record named by id or words, or out of the vault by
 * `href`. One row per (source, relationship, words); a link to a record an existing direct link under the same
 * relationship already points at is that link (its metadata merges, B2). Metadata is kept whatever becomes of the
 * link, including a forward reference that binds later.
 *
 * Returns how it went: `resolved` (bound now), `ambiguous` (two or more records match: recorded, not bound — the caller
 * warns), `queued` (no record matches yet, or none the writer may see: recorded as missing, binds when one appears) or
 * `external`.
 */
export function addDirectLink(
  db: Database,
  sourceId: string,
  link: { target?: string; href?: string; relationship: string; metadata?: Record<string, unknown> | null; label?: string },
  writer?: LinkWriter,
): ResolveOrQueueOutcome {
  const relationship = link.relationship;
  const metadata = link.metadata ?? undefined;
  const created = nowIso();
  if (typeof link.href === "string" && link.href.trim() !== "") {
    const href = link.href.trim();
    const key = linkTextKey(href, true);
    const have = readOne(db, { source_id: sourceId, via: "direct", relationship, text_key: key });
    const extra = link.label ? { label: link.label } : undefined;
    if (have) {
      const next = mergeMeta(mergeMeta(parseMeta(have.metadata), metadata), extra);
      setMetadata(db, have, next);
    } else {
      insertRow(db, {
        source_id: sourceId, via: "direct", relationship, written: href, text_key: key, state: "external",
        target_id: null, scope: null, bound_at: null,
        metadata: JSON.stringify(withoutNulls({ ...(metadata ?? {}), ...(extra ?? {}) })), created_at: created,
      });
    }
    return { status: "external", href };
  }
  const written = (link.target ?? "").trim();
  const key = linkTextKey(written);
  const visible = writer?.visible;
  const d = decide(db, "direct", written, visible);
  if (d.state === "bound") {
    // One link per (source, relationship, target): the row already pointing there takes the metadata.
    const same = db.prepare(
      `SELECT ${ROW_COLS} FROM links WHERE source_id = ? AND via = 'direct' AND relationship = ? AND target_id = ? LIMIT 1`,
    ).get(sourceId, relationship, d.target) as LinkRow | null;
    if (same) {
      setMetadata(db, same, mergeMeta(parseMeta(same.metadata), metadata));
      // Words that were waiting under another key are this same link now.
      const waiting = readOne(db, { source_id: sourceId, via: "direct", relationship, text_key: key });
      if (waiting && waiting.state !== "bound") deleteRow(db, waiting);
      return { status: "resolved", note_id: d.target };
    }
  }
  const have = readOne(db, { source_id: sourceId, via: "direct", relationship, text_key: key });
  // D1: the same words already bound to a record this writer can't see. Nothing changes and the answer is the one a
  // miss gets, so the duplicate check tells a narrow key nothing about the hidden record.
  if (have && have.state === "bound" && visible && !visible(have.target_id!)) return { status: "queued" };
  if (have) {
    setMetadata(db, have, mergeMeta(parseMeta(have.metadata), metadata));
    // D2: the words keep their binding; the answer is the record the link holds, not what the words name now.
    if (have.state === "bound") return { status: "resolved", note_id: have.target_id! };
    // An orphan stays one (it heals when its record comes back) unless the words now name one record; it waits.
    if (have.state === "orphaned" && d.state !== "bound") return { status: "queued" };
    if (d.state === "bound") setState(db, have, { state: "bound", target: d.target });
    else if (d.state !== have.state) setState(db, have, { state: d.state });
  } else {
    insertRow(db, {
      source_id: sourceId, via: "direct", relationship, written, text_key: key, state: d.state,
      target_id: d.state === "bound" ? d.target : null, scope: visible ? writer?.scope ?? null : null,
      bound_at: d.state === "bound" ? created : null,
      metadata: JSON.stringify(withoutNulls(metadata ?? {})), created_at: created,
    });
  }
  if (d.state === "bound") return { status: "resolved", note_id: d.target };
  if (d.state === "ambiguous") return { status: "ambiguous", candidates: d.candidates };
  return { status: "queued" };
}

/**
 * Resolve a structured link NOW, or record it for later when no record matches yet — the pre-35 name for
 * {@link addDirectLink}, kept for its callers. `metadata` rides the row from the start.
 */
export function resolveOrQueueLink(
  db: Database,
  sourceId: string,
  target: string,
  relationship: string,
  visible?: (noteId: string) => boolean,
  opts?: { metadata?: Record<string, unknown> | null; scope?: string | null },
): ResolveOrQueueOutcome {
  return addDirectLink(db, sourceId, { target, relationship, metadata: opts?.metadata ?? undefined }, { visible, scope: opts?.scope ?? null });
}

/** Queue a structured-link forward-ref for lazy resolution (a `missing` direct row). */
export function queueUnresolvedLink(db: Database, sourceId: string, targetPath: string, relationship: string): void {
  const key = linkTextKey(targetPath);
  if (readOne(db, { source_id: sourceId, via: "direct", relationship, text_key: key })) return;
  insertRow(db, {
    source_id: sourceId, via: "direct", relationship, written: targetPath, text_key: key, state: "missing",
    target_id: null, scope: null, bound_at: null, metadata: "{}", created_at: nowIso(),
  });
}

/**
 * Remove links a record wrote (`links.remove`): wherever they live (direct, field or body rows), every row under
 * `relationship` that points at `targetId`, or is waiting on the words `written`, or points out at `href`. Returns
 * how many rows went. The doors decide first whether the caller may see the link (D1).
 */
export function removeLinks(
  db: Database,
  sourceId: string,
  relationship: string,
  what: { targetId?: string; written?: string; href?: string },
): number {
  let n = 0;
  if (what.targetId) {
    n += db.prepare("DELETE FROM links WHERE source_id = ? AND relationship = ? AND target_id = ?")
      .run(sourceId, relationship, what.targetId).changes;
  }
  if (what.written) {
    n += db.prepare(
      "DELETE FROM links WHERE source_id = ? AND relationship = ? AND text_key = ? AND state IN ('missing', 'ambiguous', 'orphaned')",
    ).run(sourceId, relationship, linkTextKey(what.written)).changes;
  }
  if (what.href) {
    n += db.prepare("DELETE FROM links WHERE source_id = ? AND relationship = ? AND text_key = ? AND state = 'external'")
      .run(sourceId, relationship, linkTextKey(what.href, true)).changes;
  }
  return n;
}

// ---------------------------------------------------------------------------
// Healing — rows that bind when a matching record appears, is renamed or comes back
// ---------------------------------------------------------------------------

/**
 * A record appeared or moved: bind every missing or orphaned row whose words now resolve to it, in each row's own
 * writer's view, and every orphan that pointed at its id (a restore, or an explicit-id recreate). Candidates come
 * from `links_by_words` (the record's names, lower-cased in JS so a non-ASCII title matches) and `links_by_was`.
 * Returns how many rows bound.
 */
export function resolveUnresolvedWikilinks(db: Database, notePath: string | null | undefined, noteId: string): number {
  const note = getNote(db, noteId);
  if (!note) return 0;
  const keys = new Set(noteResolutionKeys(note));
  if (notePath) for (const k of pathResolutionKeys(notePath, note.extension)) keys.add(k);
  keys.add(noteId.toLowerCase());
  const keyList = [...keys];
  const rows: LinkRow[] = [];
  for (const chunk of chunkForInClause(keyList)) {
    const placeholders = chunk.map(() => "?").join(", ");
    rows.push(...db.prepare(
      `SELECT ${ROW_COLS} FROM links WHERE state <> 'external' AND text_key IN (${placeholders}) AND state IN ('missing', 'orphaned')`,
    ).all(...chunk) as LinkRow[]);
  }
  let bound = 0;
  for (const row of rows) {
    if (row.via === "body" && row.source_id === noteId) continue;
    const view = rowView(db, row);
    if (view === null) continue; // frozen
    const detail = narrowForWriter(resolveFor(db, row.via, row.written), view);
    if (!detail.resolved || detail.note_id !== noteId) continue;
    if (view && !view(noteId)) continue;
    setState(db, row, { state: "bound", target: noteId });
    bound++;
  }
  bound += healOrphansOf(db, noteId);
  return bound;
}

/** Bind every orphan that pointed at `noteId` (D7: its record is back). Scoped orphans only for a key that sees it. */
export function healOrphansOf(db: Database, noteId: string): number {
  const rows = db.prepare(
    `SELECT ${ROW_COLS} FROM links WHERE was_id = ? AND state = 'orphaned'`,
  ).all(noteId) as LinkRow[];
  let n = 0;
  for (const row of rows) {
    const view = rowView(db, row);
    if (view === null || (view && !view(noteId))) continue;
    // A body orphan whose words now name another record stays for its words to decide (a re-save or a sweep).
    if (row.via === "body") {
      const detail = resolveFor(db, "body", row.written);
      if (detail.resolved && detail.note_id !== noteId) continue;
    }
    setState(db, row, { state: "bound", target: noteId });
    n++;
  }
  return n;
}

/**
 * Re-evaluate every ambiguous row whose words are one of `keys` — called after a record is created, deleted or
 * renamed with that record's names (plus a rename's old names). Each row is re-resolved in its own writer's view:
 * one match binds it, none makes it missing, several leave it ambiguous. Returns how many rows changed.
 */
export function refreshAmbiguousLinks(db: Database, keys: (string | null | undefined)[]): number {
  const normalized = [...new Set(keys.map((k) => k?.trim().toLowerCase()).filter((k): k is string => Boolean(k)))];
  if (normalized.length === 0) return 0;
  const rows: LinkRow[] = [];
  for (const chunk of chunkForInClause(normalized)) {
    const placeholders = chunk.map(() => "?").join(", ");
    rows.push(...db.prepare(
      `SELECT ${ROW_COLS} FROM links WHERE state <> 'external' AND text_key IN (${placeholders}) AND state = 'ambiguous'`,
    ).all(...chunk) as LinkRow[]);
  }
  let changed = 0;
  for (const row of rows) if (redecide(db, row) !== null) changed++;
  return changed;
}

/**
 * Before 35 a delete re-queued the deleted record's inbound body links by re-reading each source's text. The
 * `links_orphan_target` trigger keeps every inbound row now (orphaned, with its words), so this has nothing to do.
 */
export function requeueInboundWikilinksForDelete(_db: Database, _noteId: string): void {}

/**
 * Every string a `[[wikilink]]` / structured-link target could have used to match `note` — its path, its basename,
 * its `path.ext` form, and its H1 title: the four legs {@link resolveWikilinkDetailed} matches on. Lower-cased and
 * trimmed: the form `text_key` is in.
 */
export function noteResolutionKeys(note: Pick<Note, "path" | "extension" | "content"> | null | undefined): string[] {
  const keys = new Set<string>();
  const addKey = (s: string | null | undefined): void => {
    const k = s?.trim().toLowerCase();
    if (k) keys.add(k);
  };
  if (note?.path) {
    addKey(note.path);
    const slash = note.path.lastIndexOf("/");
    addKey(slash >= 0 ? note.path.slice(slash + 1) : note.path); // basename
    if (note.extension) addKey(`${note.path}.${note.extension}`);
  }
  if (note?.content) addKey(extractH1Title(note.content));
  return [...keys];
}

/** {@link noteResolutionKeys} for a bare path string (no note row to read) — used for a note's OLD path after a rename. */
export function pathResolutionKeys(path: string | null | undefined, extension?: string | null): string[] {
  if (!path) return [];
  const keys = [path];
  const slash = path.lastIndexOf("/");
  keys.push(slash >= 0 ? path.slice(slash + 1) : path);
  if (extension) keys.push(`${path}.${extension}`);
  return keys.map((k) => k.trim().toLowerCase()).filter(Boolean);
}

// ---------------------------------------------------------------------------
// Reading unbound links — broken (missing, orphaned) and ambiguous, as each reader sees the vault
// ---------------------------------------------------------------------------

/** An unbound link across the vault (`GET /unresolved-wikilinks`). */
export interface UnresolvedWikilink {
  source_id: string;
  source_path?: string;
  target_path: string;
  /** `"wikilink"` for body links; the relationship otherwise. */
  relationship: string;
}

function sourcePaths(db: Database, ids: string[]): Map<string, string | null> {
  const out = new Map<string, string | null>();
  for (const chunk of chunkForInClause([...new Set(ids)])) {
    const placeholders = chunk.map(() => "?").join(", ");
    for (const r of db.prepare(`SELECT id, path FROM notes WHERE id IN (${placeholders})`).all(...chunk) as { id: string; path: string | null }[]) {
      out.set(r.id, r.path);
    }
  }
  return out;
}

/**
 * The words each source's own text writes in `[[...]]`, for the sources given. A bound body row to a record a scoped
 * reader can't see is reported by its words only when the source's text says them: a row made some other way (by id,
 * through an import, or kept from before 35 with the target's path as its words) could otherwise name the hidden
 * record (vault#714).
 */
function bracketWordsOf(db: Database, sourceIds: string[]): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const chunk of chunkForInClause([...new Set(sourceIds)])) {
    const placeholders = chunk.map(() => "?").join(", ");
    for (const n of db.prepare(`SELECT id, content FROM notes WHERE id IN (${placeholders})`).all(...chunk) as { id: string; content: string | null }[]) {
      out.set(n.id, new Set(parseWikilinks(n.content ?? "").map((w) => linkTextKey(w.target))));
    }
  }
  return out;
}

/**
 * List broken links (missing or orphaned) across the vault. `narrow` (a tag-scoped or skills-pinned reader) leaves
 * out orphaned direct links: their words may name the deleted record, which that reader may never have been able to
 * see, and before schema 35 such a link went with its record. A body or field link's words are in its source's text
 * or value, which the reader sees anyway.
 */
export function listUnresolvedWikilinks(db: Database, limit = 50, opts: { narrow?: boolean } = {}): { unresolved: UnresolvedWikilink[]; count: number } {
  const where = `state IN ('missing', 'orphaned')${opts.narrow ? " AND NOT (state = 'orphaned' AND via = 'direct')" : ""}`;
  const total = (db.prepare(`SELECT COUNT(*) AS c FROM links WHERE ${where}`).get() as { c: number }).c;
  const rows = db.prepare(
    `SELECT source_id, written, relationship FROM links WHERE ${where} ORDER BY source_id, relationship, text_key LIMIT ?`,
  ).all(limit) as { source_id: string; written: string; relationship: string }[];
  if (rows.length === 0) return { unresolved: [], count: total };
  const paths = sourcePaths(db, rows.map((r) => r.source_id));
  return {
    unresolved: rows.map((r) => ({
      source_id: r.source_id,
      source_path: paths.get(r.source_id) ?? undefined,
      target_path: r.written,
      relationship: r.relationship,
    })),
    count: total,
  };
}

/**
 * The ambiguous rows that are BROKEN in a tag-scoped reader's own sub-vault — every candidate invisible to it —
 * shaped for `/unresolved-wikilinks` (vault#239). Callers apply their own source-note scope filter afterwards.
 */
export function listZeroVisibleAmbiguousAsUnresolved(
  db: Database,
  visible: (noteId: string) => boolean,
  limit = 50,
): UnresolvedWikilink[] {
  const rows = db.prepare(
    `SELECT ${ROW_COLS} FROM links WHERE state = 'ambiguous' ORDER BY source_id LIMIT ?`,
  ).all(limit) as LinkRow[];
  const out = rows.filter((r) => candidateCount(db, r, visible) === 0);
  const paths = sourcePaths(db, out.map((r) => r.source_id));
  return out.map((r) => ({ source_id: r.source_id, source_path: paths.get(r.source_id) ?? undefined, target_path: r.written, relationship: r.relationship }));
}

/**
 * Bound body and field links whose target a scoped reader can't see, shaped for its unresolved listing (vault#714):
 * in its sub-vault they match nothing. Reported by their own words (the source's text or value, which the reader
 * can see), never the hidden target's path; direct links are left out (their words may name the hidden record).
 * Bounded: at most 2,000 rows scanned.
 */
export function listResolvedToInvisibleAsUnresolved(
  db: Database,
  visible: (noteId: string) => boolean,
  limit = 50,
): UnresolvedWikilink[] {
  if (limit <= 0) return [];
  const rows = db.prepare(
    `SELECT source_id, via, written, relationship, target_id FROM links
      WHERE target_id IS NOT NULL AND via IN ('body', 'field') ORDER BY source_id, relationship, text_key LIMIT ?`,
  ).all(Math.min(2000, Math.max(200, limit * 20))) as { source_id: string; written: string; relationship: string; target_id: string }[];
  const hidden = rows.filter((r) => !visible(r.target_id));
  const words = bracketWordsOf(db, hidden.filter((r) => r.relationship === WIKILINK_REL).map((r) => r.source_id));
  const out: UnresolvedWikilink[] = [];
  for (const row of hidden) {
    if (row.relationship === WIKILINK_REL && !words.get(row.source_id)?.has(linkTextKey(row.written))) continue;
    out.push({ source_id: row.source_id, target_path: row.written, relationship: row.relationship });
    if (out.length >= limit) break;
  }
  const paths = sourcePaths(db, out.map((r) => r.source_id));
  for (const r of out) r.source_path = paths.get(r.source_id) ?? undefined;
  return out;
}

/** One note's dangling outbound link, as surfaced on a note read (vault#555). */
export interface BrokenLink {
  target: string;
  relationship: string;
}

/**
 * Each note's broken outbound links — `include_broken_links` on `query-notes` / `GET /notes`: its missing and
 * orphaned rows, by their words. One query per 100 notes.
 *
 * `visible` (vault#239, #714), for a TAG-SCOPED reader, adds what is broken in its own sub-vault: ambiguous rows none
 * of whose candidates it can see, and bound body/field links whose target it can't see (by the words the source's
 * own text or value used); it leaves out orphaned direct links (see listUnresolvedWikilinks). An unscoped reader
 * does no extra work.
 */
export function getUnresolvedLinksForNotes(
  db: Database,
  noteIds: string[],
  visible?: (noteId: string) => boolean,
): Map<string, BrokenLink[]> {
  const result = new Map<string, BrokenLink[]>(noteIds.map((id) => [id, []]));
  if (noteIds.length === 0) return result;
  const states: LinkState[] = visible ? ["missing", "orphaned", "ambiguous", "bound"] : ["missing", "orphaned"];
  const rows = readRowsForSources(db, noteIds, states)
    .sort((a, b) => (a.relationship + "\u0000" + a.text_key < b.relationship + "\u0000" + b.text_key ? -1 : 1));
  const hiddenBody = visible
    ? rows.filter((r) => r.state === "bound" && r.via === "body" && !visible(r.target_id!)).map((r) => r.source_id)
    : [];
  const words = hiddenBody.length > 0 ? bracketWordsOf(db, hiddenBody) : new Map<string, Set<string>>();
  for (const row of rows) {
    // A narrow reader isn't told of someone's direct link to a deleted record (see listUnresolvedWikilinks).
    if (visible && row.state === "orphaned" && row.via === "direct") continue;
    let broken = row.state === "missing" || row.state === "orphaned";
    if (!broken && visible) {
      if (row.state === "ambiguous") broken = candidateCount(db, row, visible) === 0;
      else if (row.state === "bound" && row.via !== "direct" && !visible(row.target_id!)) {
        broken = row.via === "field" || !!words.get(row.source_id)?.has(row.text_key);
      }
    }
    if (broken) result.get(row.source_id)?.push({ target: row.written, relationship: row.relationship });
  }
  return result;
}

/** Single-note convenience wrapper around {@link getUnresolvedLinksForNotes}. */
export function getUnresolvedLinksForNote(db: Database, noteId: string, visible?: (noteId: string) => boolean): BrokenLink[] {
  return getUnresolvedLinksForNotes(db, [noteId], visible).get(noteId) ?? [];
}

/** Narrow a page by `has_broken_links` as a TAG-SCOPED reader sees it (vault#239); no-op unscoped. */
export function narrowByVisibleBrokenness<T extends { id: string }>(
  db: Database,
  notes: T[],
  wanted: boolean | undefined,
  visible: ((noteId: string) => boolean) | undefined,
): T[] {
  if (wanted === undefined || !visible || notes.length === 0) return notes;
  const byNote = getUnresolvedLinksForNotes(db, notes.map((n) => n.id), visible);
  return notes.filter((n) => ((byNote.get(n.id)?.length ?? 0) > 0) === wanted);
}

/** `hasBrokenLinks` to push into SQL: both polarities are lifted under scope (vault#239). */
export function sqlHasBrokenLinks(wanted: boolean | undefined, scoped: boolean): boolean | undefined {
  return scoped ? undefined : wanted;
}

/** One note's ambiguous outbound link, as surfaced on a note read (vault#581). */
export interface AmbiguousLink {
  target: string;
  relationship: string;
  /** How many records the words match, in the reader's view. */
  candidate_count: number;
}

/**
 * Each note's ambiguous outbound links — `include_ambiguous_links`. The count is the reader's: re-resolved now,
 * and for a TAG-SCOPED reader (`visible`) only the candidates it can see, a row reported only while two or more
 * remain (vault#581, #707), so it can't learn that a record it can't see shares the name.
 */
export function getAmbiguousLinksForNotes(
  db: Database,
  noteIds: string[],
  visible?: (noteId: string) => boolean,
): Map<string, AmbiguousLink[]> {
  const result = new Map<string, AmbiguousLink[]>(noteIds.map((id) => [id, []]));
  if (noteIds.length === 0) return result;
  for (const row of readRowsForSources(db, noteIds, ["ambiguous"])) {
    let count = candidateCount(db, row, visible);
    if (visible && count < 2) continue;
    if (count < 2) count = 2; // a row a sweep hasn't reached yet still says what it was written as
    result.get(row.source_id)?.push({ target: row.written, relationship: row.relationship, candidate_count: count });
  }
  return result;
}

/** Single-note convenience wrapper around {@link getAmbiguousLinksForNotes}. */
export function getAmbiguousLinksForNote(db: Database, noteId: string, visible?: (noteId: string) => boolean): AmbiguousLink[] {
  return getAmbiguousLinksForNotes(db, [noteId], visible).get(noteId) ?? [];
}

/** Narrow a page by `has_ambiguous_links` as a TAG-SCOPED reader sees it (vault#581); no-op unscoped. */
export function narrowByVisibleAmbiguity<T extends { id: string }>(
  db: Database,
  notes: T[],
  wanted: boolean | undefined,
  visible: ((noteId: string) => boolean) | undefined,
): T[] {
  if (wanted === undefined || !visible || notes.length === 0) return notes;
  const byNote = getAmbiguousLinksForNotes(db, notes.map((n) => n.id), visible);
  return notes.filter((n) => ((byNote.get(n.id)?.length ?? 0) > 0) === wanted);
}

/** `hasAmbiguousLinks` to push into SQL: `true` stays (a superset), `false` is lifted under scope. */
export function sqlHasAmbiguousLinks(wanted: boolean | undefined, scoped: boolean): boolean | undefined {
  return scoped && wanted === false ? undefined : wanted;
}

/**
 * How many notes this target resolves to IN THE READER'S OWN SUB-VAULT: `>= 2` ambiguous, `0` broken, `1` clean.
 * Shared by the warning narrowing so the scoped surfaces cannot drift.
 */
function visibleResolutionCount(
  db: Database,
  targetPath: string,
  relationship: string,
  visible: (noteId: string) => boolean,
): number {
  return candidateCount(db, { via: relationship === WIKILINK_REL ? "body" : "direct", written: targetPath }, visible);
}

/** Build the `ambiguous_link` write-time warning (one template per relationship shape). */
export function ambiguousLinkWarning(target: string, relationship: string, candidateCount: number): QueryWarning {
  return {
    code: "ambiguous_link",
    message: relationship === WIKILINK_REL
      ? `wikilink target "${target}" matched ${candidateCount} notes — ambiguous, no link created. Use a more specific path, [[Target.ext]], or the note's ID to disambiguate.`
      : `link target "${target}" (relationship "${relationship}") matched ${candidateCount} notes — ambiguous, no link created. Use a more specific path or the note's ID to disambiguate.`,
    target,
    relationship,
    candidate_count: candidateCount,
  };
}

/** Twin of {@link ambiguousLinkWarning} for the "matched nothing" outcome. */
export function unresolvedLinkWarning(target: string, relationship: string): QueryWarning {
  return {
    code: "unresolved_link",
    message: relationship === WIKILINK_REL
      ? `wikilink target "${target}" did not resolve to any note — queued and will backfill automatically if a matching note is created later.`
      : `link target "${target}" (relationship "${relationship}") did not resolve to any note — queued and will backfill automatically if a matching note is created later.`,
    target,
    relationship,
  };
}

/**
 * Re-decide a write response's `ambiguous_link` warnings in a scoped writer's sub-vault (vault#707): `>= 2` visible
 * keeps it with the visible count, `1` drops it, `0` demotes it to `unresolved_link`. Others pass through.
 */
export function narrowLinkWarningsForVisibility(
  db: Database,
  warnings: QueryWarning[],
  visible: (noteId: string) => boolean,
): QueryWarning[] {
  const out: QueryWarning[] = [];
  for (const w of warnings) {
    if (w.code !== "ambiguous_link" || typeof w.target !== "string") {
      out.push(w);
      continue;
    }
    const relationship = typeof w.relationship === "string" ? w.relationship : WIKILINK_REL;
    const count = visibleResolutionCount(db, w.target, relationship, visible);
    if (count >= 2) out.push(ambiguousLinkWarning(w.target, relationship, count));
    else if (count === 0) out.push(unresolvedLinkWarning(w.target, relationship));
  }
  return out;
}

// ---------------------------------------------------------------------------
// Structured-link target resolution (vault#555) — shared by MCP and REST
// ---------------------------------------------------------------------------

/** Resolve a structured-link `target` — an ID or a path/title — to a note ID (ID first, then as `[[wikilinks]]` do). */
export function resolveLinkTarget(db: Database, idOrPath: string): string | null {
  const detail = resolveLinkTargetDetailed(db, idOrPath);
  return detail.resolved ? detail.note_id! : null;
}

/** Detailed {@link resolveLinkTarget}: ambiguous (≥2 path/basename/title matches) is its own outcome (vault#570). */
export function resolveLinkTargetDetailed(db: Database, idOrPath: string): WikilinkResolution {
  const byId = db.prepare("SELECT id, path FROM notes WHERE id = ?").get(idOrPath) as { id: string; path: string | null } | null;
  if (byId) {
    return { resolved: true, note_id: byId.id, path: byId.path ?? undefined, candidates: [] };
  }
  return resolveWikilinkDetailed(db, idOrPath);
}

/** A link target (id, path or title) as `visible` sees the vault: the one record it names, or null (none, or several). */
export function resolveTargetForWriter(db: Database, target: string, visible?: (noteId: string) => boolean): string | null {
  const d = decide(db, "direct", target, visible);
  return d.state === "bound" ? d.target : null;
}

/** Resolve a structured-link `target` to its full {@link Note} (`links.remove` needs the target's path). */
export function resolveStructuredLinkNote(db: Database, target: string): Note | null {
  const id = resolveLinkTarget(db, target);
  return id ? getNote(db, id) : null;
}

/**
 * Scope gap 1: an ambiguous name, as the WRITER sees it. Of the notes sharing the name, only those it may see count:
 * one left resolves to it, none left is a miss, two or more stay ambiguous among those. Unscoped: unchanged.
 */
function narrowForWriter(detail: WikilinkResolution, visible?: (noteId: string) => boolean): WikilinkResolution {
  if (!visible || !detail.ambiguous) return detail;
  const seen = detail.candidates.filter((c) => visible(c.note_id));
  if (seen.length === 1) return { resolved: true, note_id: seen[0]!.note_id, path: seen[0]!.path, candidates: [] };
  if (seen.length === 0) return { resolved: false, ambiguous: false, candidates: [] };
  return { ...detail, candidates: seen };
}

/**
 * The `unresolved_link`/`ambiguous_link` warnings for a record's body links (vault#570), READ-ONLY: recomputed from
 * the text as the writer sees the vault, after the write committed. Same dedupe and self-link skip as the sync.
 */
export function getContentWikilinkWarnings(
  db: Database,
  noteId: string,
  content: string,
  /** Scope gap 1: a target the writer can't see warns as one that matched nothing. */
  visible?: (noteId: string) => boolean,
): QueryWarning[] {
  const targetMap = dedupeWikilinkTargets(parseWikilinks(content));
  const warnings: QueryWarning[] = [];
  // A word whose row is already bound (D2 kept it) gives no warning, whatever the words would match today.
  const boundKeys = new Set(
    (db.prepare("SELECT text_key FROM links WHERE source_id = ? AND via = 'body' AND state = 'bound'").all(noteId) as { text_key: string }[])
      .map((r) => r.text_key),
  );
  for (const [key, wl] of targetMap) {
    if (boundKeys.has(key)) continue;
    const detail = narrowForWriter(resolveWikilinkDetailed(db, wl.target), visible);
    if (detail.resolved && visible && detail.note_id !== noteId && !visible(detail.note_id!)) {
      warnings.push(unresolvedLinkWarning(wl.target, WIKILINK_REL));
      continue;
    }
    if (detail.resolved) continue;
    if (detail.ambiguous) warnings.push(ambiguousLinkWarning(wl.target, WIKILINK_REL, detail.candidates.length));
    else warnings.push(unresolvedLinkWarning(wl.target, WIKILINK_REL));
  }
  return warnings;
}

/**
 * Deduplicate parsed wikilinks by target (case-insensitively) — the same target mentioned several times is ONE row.
 * The key is the row's `text_key`.
 */
function dedupeWikilinkTargets(parsed: ParsedWikilink[]): Map<string, ParsedWikilink> {
  const targetMap = new Map<string, ParsedWikilink>();
  for (const wl of parsed) {
    const key = linkTextKey(wl.target);
    if (!targetMap.has(key)) targetMap.set(key, wl);
  }
  return targetMap;
}

// ---------------------------------------------------------------------------
// Pre-35 tables — only the v28 heal still reads them, on a vault older than 35
// ---------------------------------------------------------------------------

/**
 * Self-heal the `relationship` column onto a pre-vault#555 `unresolved_wikilinks` table (the body of `migrateToV28`).
 * Schema 35 then folds the table into `links` and drops it; on a 35 vault there is no such table and this returns.
 */
export function ensureRelationshipColumn(db: Database): void {
  const cols = db.prepare("PRAGMA table_info(unresolved_wikilinks)").all() as { name: string }[];
  if (cols.length === 0) return;
  if (cols.some((c) => c.name === "relationship")) return;
  const migrate = (): void => {
    db.exec("ALTER TABLE unresolved_wikilinks RENAME TO unresolved_wikilinks_pre_v555");
    db.exec(`
      CREATE TABLE unresolved_wikilinks (
        source_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
        target_path TEXT NOT NULL COLLATE NOCASE,
        relationship TEXT NOT NULL DEFAULT '${WIKILINK_REL}',
        PRIMARY KEY (source_id, target_path, relationship)
      )
    `);
    db.exec(`
      INSERT INTO unresolved_wikilinks (source_id, target_path, relationship)
      SELECT source_id, target_path, '${WIKILINK_REL}' FROM unresolved_wikilinks_pre_v555
    `);
    db.exec("DROP TABLE unresolved_wikilinks_pre_v555");
  };
  if (db.inTransaction) migrate();
  else transaction(db, migrate);
}

// ---------------------------------------------------------------------------
// D7 — a deleted record's outgoing links, kept on its delete version and given back on restore
// ---------------------------------------------------------------------------

/** One saved outgoing link (`note_versions.links`). Internal: never returned by a version read, never exported. */
export interface SavedLink {
  via: LinkVia;
  relationship: string;
  written: string;
  /** The record it pointed at when the record was deleted, if any. */
  target: string | null;
  metadata: Record<string, unknown>;
  scope: string | null;
  external?: true;
}

/** The outgoing links `sourceId` wrote, as {@link SavedLink}s (read just before its delete). */
export function snapshotLinks(db: Database, sourceId: string): SavedLink[] {
  return readRows(db, sourceId).map((r) => ({
    via: r.via,
    relationship: r.relationship,
    written: r.written,
    target: r.target_id ?? r.was_id ?? null,
    metadata: parseMeta(r.metadata),
    scope: r.scope,
    ...(r.state === "external" ? { external: true as const } : {}),
  }));
}

/**
 * Give a restored record its saved links back (D7). Body and field rows the syncs already rebuilt from its text and
 * values get their saved metadata and scope; the rest (direct links, and field links whose type the restored record
 * no longer carries) are written again. A link binds to the record it pointed at if that is back and both the
 * restoring key and the row's own key can see it; otherwise its words decide, in the same view.
 */
export function restoreSavedLinks(db: Database, sourceId: string, saved: SavedLink[], writer?: LinkWriter): void {
  const created = nowIso();
  const isSaved = (key: string) =>
    saved.some((o) => o?.via === "body" && o.relationship === WIKILINK_REL && typeof o.written === "string" && linkTextKey(o.written) === key);
  // The owner's own old `[[Target\|Words]]` was saved too, under other spacing: the link stays the owner's.
  const ownerSaved = (plainKey: string) => saved.some((o) => o?.via === "body" && !o.scope && typeof o.written === "string"
    && linkTextKey(wordsBeforeEscape("body", o.written) ?? "") === plainKey && surelyEscaped(o.metadata ?? {}));
  let escaped: ReturnType<typeof escapedKeys> | undefined;
  for (const entry of saved) {
    if (!entry || typeof entry.written !== "string" || !LINK_VIA_SET.has(entry.via) || typeof entry.relationship !== "string") continue;
    let s = entry;
    const external = s.external === true;
    const key = linkTextKey(s.written, external);
    const have = readOne(db, { source_id: sourceId, via: s.via, relationship: s.relationship, text_key: key });
    const plain = external ? null : wordsBeforeEscape(s.via, s.written);
    if (plain) {
      s = { ...s, metadata: withoutDerived(s.metadata ?? {}) }; // the sync read those off the text
      // Saved before a table's `\|` was read as a pipe, when `Target` has no entry: this one was `[[Target\|Words]]` (and
      // `[[Target\]]`, if the text has it), so that link gets its metadata and scope.
      const plainKey = linkTextKey(plain);
      escaped ??= escapedKeys(parseWikilinks(contentOf(db, sourceId)));
      const twin = escaped.get(plainKey) === "only" && !isSaved(plainKey)
        ? readOne(db, { source_id: sourceId, via: s.via, relationship: s.relationship, text_key: plainKey })
        : null;
      if (twin) {
        setMetadata(db, twin, { ...s.metadata, ...parseMeta(twin.metadata) });
        if (s.scope && !twin.scope && !ownerSaved(plainKey)) setRowScope(db, sourceId, "body", s.relationship, plain, s.scope);
      }
      if (!have) continue; // no `[[Target\]]` in the text
    }
    if (have) {
      const merged = { ...(s.metadata ?? {}), ...parseMeta(have.metadata) };
      setMetadata(db, have, merged);
      // Rebuilt from the text or a field in the restorer's view: back in the view of the key that wrote it.
      if (s.scope && !have.scope && have.state !== "external" && s.via !== "direct") {
        setRowScope(db, sourceId, s.via as "body" | "field", s.relationship, s.written, s.scope);
      }
      continue;
    }
    if (external) {
      insertRow(db, {
        source_id: sourceId, via: s.via, relationship: s.relationship, written: s.written, text_key: key, state: "external",
        target_id: null, scope: null, bound_at: null, metadata: JSON.stringify(s.metadata ?? {}), created_at: created,
      });
      continue;
    }
    const own = s.scope ? rowView(db, { scope: s.scope }) : undefined;
    const view = own === null
      ? null
      : (own || writer?.visible)
        ? (id: string) => (!own || own(id)) && (!writer?.visible || writer.visible(id))
        : undefined;
    let state: LinkState = "missing";
    let target: string | null = null;
    if (view !== null) {
      const back = s.target ? (db.prepare("SELECT id FROM notes WHERE id = ?").get(s.target) as { id: string } | null) : null;
      if (back && (!view || view(back.id)) && !(s.via === "body" && back.id === sourceId)) {
        state = "bound";
        target = back.id;
      } else {
        const d = decide(db, s.via, s.written, view);
        if (d.state === "bound" && !(s.via === "body" && d.target === sourceId)) { state = "bound"; target = d.target; }
        else if (d.state === "ambiguous") state = "ambiguous";
      }
    }
    insertRow(db, {
      source_id: sourceId, via: s.via, relationship: s.relationship, written: s.written, text_key: key, state,
      target_id: target, scope: s.scope ?? (writer?.visible ? writer.scope ?? null : null),
      bound_at: state === "bound" ? created : null, metadata: JSON.stringify(s.metadata ?? {}), created_at: created,
    });
  }
}

const LINK_VIA_SET = new Set<string>(["body", "field", "direct"]);

/**
 * T-797 M3: what a deleted record was, besides its links: its types and plain tags, so a restore gives them back.
 * Versions don't record them (no column, and none is added: no schema change), so the delete version's `links` list
 * carries them as one more entry. Its `via` is no link's and it has no `written`, so every link reader passes over it
 * ({@link restoreSavedLinks}'s guard, here and in engines from before).
 */
export interface SavedMembership {
  via: "membership";
  types: string[];
  tags: string[];
  /** The history cap those types gave the record then (history.ts `historyCapOf`); absent when none. */
  cap?: number;
}

/** The types and plain tags `noteId` carries now, and the `cap` they give it, as the entry its delete version keeps. */
export function snapshotMembership(db: Database, noteId: string, cap: number | null = null): SavedMembership {
  const types = (db.prepare("SELECT type_name FROM record_types WHERE note_id = ? ORDER BY type_name").all(noteId) as { type_name: string }[]).map((r) => r.type_name);
  const tags = (db.prepare("SELECT tag_name FROM note_tags WHERE note_id = ? ORDER BY tag_name").all(noteId) as { tag_name: string }[]).map((r) => r.tag_name);
  return { via: "membership", types, tags, ...(cap !== null ? { cap } : {}) };
}

/**
 * The types and plain tags a deleted record's delete version kept (the latest delete, or the one at `versionIx`), or
 * null when it kept none: deleted before they were kept, or with no history captured.
 */
export function deletedMembership(db: Database, noteId: string, versionIx?: number): { types: string[]; tags: string[]; cap?: number } | null {
  const row = (versionIx === undefined
    ? db.prepare("SELECT links FROM note_versions WHERE note_id = ? AND op = 'delete' ORDER BY version_ix DESC LIMIT 1").get(noteId)
    : db.prepare("SELECT links FROM note_versions WHERE note_id = ? AND version_ix = ?").get(noteId, versionIx)) as { links: string | null } | null;
  if (!row?.links) return null;
  let saved: unknown;
  try {
    saved = JSON.parse(row.links);
  } catch {
    return null;
  }
  if (!Array.isArray(saved)) return null;
  const m = saved.find((s) => s && typeof s === "object" && (s as { via?: unknown }).via === "membership") as Partial<SavedMembership> | undefined;
  if (!m) return null;
  const names = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x !== "") : []);
  return { types: names(m.types), tags: names(m.tags), ...(typeof m.cap === "number" ? { cap: m.cap } : {}) };
}
