/**
 * Schema 35 (T-655 Phase 2): one `links` table for every link a record writes, whatever became of it.
 *
 * Before 35 a link lived in one of three tables: `links` (resolved), `unresolved_wikilinks` (matched nothing yet)
 * and `ambiguous_wikilinks` (matched two or more). A link changed tables as the vault changed, so it lost what it
 * carried on the way (a forward reference's metadata, the words a body link was written with, who wrote it). Now a
 * link is one row from the moment it is written, keyed by what was written, and only its `state` moves:
 *
 *   - `bound`     — points at `target_id` (since `bound_at`)
 *   - `missing`   — its words match no record (yet)
 *   - `ambiguous` — its words match two or more records
 *   - `orphaned`  — it pointed at `was_id`, which was deleted; it heals when that record is restored, or when a
 *                   record its words match appears
 *   - `external`  — it points outside the vault (`written` is the URI); never bound, healed or reported broken
 *
 * The row key is (source_id, via, relationship, text_key). `via` says who maintains the row: `body` (the record's
 * text: `[[...]]`, `[label](uri)`, `<uri>`), `field` (a reference field's value, or a URI in an undeclared field) or
 * `direct` (`links.add`). A sync diffs a record's rows by that key, so a link whose words didn't change keeps its
 * binding, `bound_at`, `created_at`, `metadata` and `scope` (D2).
 *
 * `scope` names the narrow key (a tag-scoped or skills-pinned key's `via`) that introduced the row; NULL for any
 * other writer. A scoped row heals only onto a record that key can see (see `setLinkScopeResolver`). A row two keys
 * share names both, and heals onto what both see (wikilinks.ts `sharedScope`). `renamed:<key>` is a key that renamed the
 * record and so chose the words, without writing the link (`renamedBy`).
 */
import type { Database } from "bun:sqlite";
import { transaction } from "./txn.js";

/**
 * The relationship name a body `[[wikilink]]` writes. Only the body sync (wikilinks.ts) creates it; a structured
 * `links` entry naming it is refused (T-655 B5), so a wikilink row always has a `[[...]]` in the body behind it.
 * It lives here, in a module that imports none of notes.ts, links.ts or wikilinks.ts, because those three import
 * each other: read across that cycle at module load, it was undefined in a bundle (a NOT NULL failure on every
 * `[[wikilink]]` write) and a ReferenceError under bun when notes.ts loaded first. links.ts re-exports it.
 */
export const WIKILINK_RELATIONSHIP = "wikilink";

export const LINK_VIAS = ["body", "field", "direct"] as const;
export const LINK_STATES = ["bound", "missing", "ambiguous", "orphaned", "external"] as const;
export type LinkVia = (typeof LINK_VIAS)[number];
export type LinkState = (typeof LINK_STATES)[number];

/** The `links` table's DDL under `name` (the migration builds `links_v35` and renames it). */
export function linksTableSql(name = "links"): string {
  return `CREATE TABLE IF NOT EXISTS ${name} (
  source_id    TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
  via          TEXT NOT NULL CONSTRAINT links_via CHECK (via IN ('body', 'field', 'direct')),
  relationship TEXT NOT NULL,
  written      TEXT NOT NULL,
  text_key     TEXT NOT NULL,
  state        TEXT NOT NULL CONSTRAINT links_state CHECK (state IN ('bound', 'missing', 'ambiguous', 'orphaned', 'external')),
  target_id    TEXT REFERENCES notes(id),
  was_id       TEXT,
  scope        TEXT,
  bound_at     TEXT,
  metadata     TEXT NOT NULL DEFAULT '{}',
  created_at   TEXT NOT NULL,
  CONSTRAINT links_bound CHECK (
    (state = 'bound' AND target_id IS NOT NULL AND bound_at IS NOT NULL) OR (state <> 'bound' AND target_id IS NULL AND bound_at IS NULL)
  ),
  CONSTRAINT links_orphaned CHECK ((state = 'orphaned') = (was_id IS NOT NULL)),
  CONSTRAINT links_external CHECK (state <> 'external' OR (scope IS NULL AND was_id IS NULL)),
  PRIMARY KEY (source_id, via, relationship, text_key)
)`;
}

/**
 * The secondary indexes. Outbound reads use the primary key (source_id first). Each partial index's WHERE is one a
 * query can imply: `target_id = ?` implies `target_id IS NOT NULL`; the word and external lookups say their state.
 */
export const LINK_INDEXES_SQL = `
CREATE INDEX IF NOT EXISTS links_in ON links(target_id, relationship) WHERE target_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS links_by_words ON links(text_key, state) WHERE state <> 'external';
CREATE INDEX IF NOT EXISTS links_ext ON links(text_key, relationship, created_at) WHERE state = 'external';
CREATE INDEX IF NOT EXISTS links_by_was ON links(was_id) WHERE state = 'orphaned';
`;

/**
 * A deleted record's inbound links are kept, orphaned: they remember what they pointed at (`was_id`) and come back
 * when it is restored. One trigger, so every way a record is deleted (delete, erase, purge, a replace import) does it.
 * A record's own outbound rows go with it (ON DELETE CASCADE on source_id).
 */
export const LINK_ORPHAN_TRIGGER_SQL = `
CREATE TRIGGER IF NOT EXISTS links_orphan_target BEFORE DELETE ON notes BEGIN
  UPDATE links SET state = 'orphaned', was_id = OLD.id, target_id = NULL, bound_at = NULL
   WHERE target_id = OLD.id AND source_id <> OLD.id;
END;
`;

function hasTable(db: Database, name: string): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
}

function hasColumn(db: Database, table: string, column: string): boolean {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).some((r) => r.name === column);
}

/** True when the vault's links are in the Schema 35 shape (the fast path's check, too). */
export function linksAtV35(db: Database): boolean {
  return hasTable(db, "links") && hasColumn(db, "links", "state") && !hasTable(db, "unresolved_wikilinks") &&
    !hasTable(db, "ambiguous_wikilinks") &&
    !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'links_orphan_target'").get() &&
    (!hasTable(db, "note_versions") || hasColumn(db, "note_versions", "links"));
}

/** The text a row is keyed by: an external URI as written, anything else without case or surrounding space. */
export function linkTextKey(written: string, external = false): string {
  return external ? written.trim() : written.trim().toLowerCase();
}

interface OldLink { source_id: string; target_id: string; relationship: string; metadata: string | null; created_at: string }
interface Pending { source_id: string; target_path: string; relationship: string }

/**
 * Migrate v34 → v35: fold `links`, `unresolved_wikilinks` and `ambiguous_wikilinks` into the one table, losslessly.
 *
 * - A resolved body link (`wikilink`) keeps the words its source's text names it by: the source's first `[[...]]`
 *   whose words are one of the target's names (path, basename, `path.ext`, H1 title). A link no bracket explains any
 *   more keeps the target's path.
 * - A resolved link whose relationship is a field of its source that names the target (the id, or one of its names)
 *   is that field's link (`via = 'field'`, written as the field's value).
 * - Every other resolved link is direct, written as the target's id (an id always finds the same record again).
 * - `transcript_of` links become `transcript-of` (the name since T-655 Phase 0); a pair merges its metadata.
 * - Queued and ambiguous rows become `missing` and `ambiguous` rows with their own words; their `created_at` is
 *   the source's last change (the old tables had no time).
 * - Body text with external links (`[label](uri)`, `<uri>`) gets its `external` rows.
 * - A dangling row (an old migration ran with foreign keys off): from a record that is gone, it goes; to one, it is
 *   an orphan (it heals on restore) under the words that name the gone record, once every live link has its own. A
 *   body link nothing in the body names goes; a field link whose value a live link holds stays direct, under the id.
 *
 * One transaction: a crash leaves the old tables, and the next open does it again.
 */
export function migrateToV35(
  db: Database,
  helpers: {
    parseWikilinks: (content: string) => { target: string }[];
    parseExternalLinks: (content: string) => { uri: string; label?: string; embed: boolean }[];
    noteKeys: (note: { path: string | null; extension: string | null; content: string | null }) => string[];
    /** The fields declared `reference` on a record's types: only their links become field links. */
    referenceFields?: (noteId: string) => Set<string>;
  },
): void {
  if (!hasTable(db, "links")) return;
  const reshape = !hasColumn(db, "links", "state");
  const work = (): void => {
    foldLinkTables(db, helpers, reshape);
    if (hasTable(db, "unresolved_wikilinks")) db.exec("DROP TABLE unresolved_wikilinks");
    if (hasTable(db, "ambiguous_wikilinks")) db.exec("DROP TABLE ambiguous_wikilinks");
    db.exec("DROP INDEX IF EXISTS idx_links_source");
    db.exec("DROP INDEX IF EXISTS idx_links_target");
    db.exec(LINK_INDEXES_SQL);
    db.exec(LINK_ORPHAN_TRIGGER_SQL);
    // D7: the outgoing links a deleted record wrote, kept on its delete version so a restore brings them back.
    if (hasTable(db, "note_versions") && !hasColumn(db, "note_versions", "links")) {
      db.exec("ALTER TABLE note_versions ADD COLUMN links TEXT");
    }
  };
  if (db.inTransaction) work();
  else transaction(db, work);
}

function foldLinkTables(db: Database, helpers: Parameters<typeof migrateToV35>[1], reshape: boolean): void {
  // On a vault whose links are already in this shape only a leftover queue table needs folding in.
  const into = reshape ? "links_v35" : "links";
  if (!reshape && !hasTable(db, "unresolved_wikilinks") && !hasTable(db, "ambiguous_wikilinks")) return;
  if (reshape) db.exec(linksTableSql("links_v35"));
  const noteRow = db.prepare("SELECT id, path, extension, content, metadata, updated_at, created_at FROM notes WHERE id = ?");
  type NoteRow = { id: string; path: string | null; extension: string | null; content: string | null; metadata: string | null; updated_at: string | null; created_at: string };
  const notes = new Map<string, NoteRow | null>();
  const note = (id: string): NoteRow | null => {
    if (!notes.has(id)) notes.set(id, (noteRow.get(id) as NoteRow | null) ?? null);
    return notes.get(id)!;
  };
  const keysOf = new Map<string, Set<string>>();
  const keys = (id: string): Set<string> => {
    let k = keysOf.get(id);
    if (!k) {
      const n = note(id);
      k = new Set(n ? helpers.noteKeys(n) : []);
      keysOf.set(id, k);
    }
    return k;
  };
  const brackets = new Map<string, string[]>();
  const bracketsOf = (id: string): string[] => {
    let b = brackets.get(id);
    if (!b) {
      b = helpers.parseWikilinks(note(id)?.content ?? "").map((w) => w.target);
      brackets.set(id, b);
    }
    return b;
  };
  const refs = new Map<string, Set<string>>();
  const isReference = (id: string, field: string): boolean => {
    let r = refs.get(id);
    if (!r) refs.set(id, (r = helpers.referenceFields?.(id) ?? new Set()));
    return r.has(field);
  };
  const fieldValues = (n: NoteRow | null, field: string): string[] => {
    if (!n?.metadata) return [];
    let m: unknown;
    try { m = JSON.parse(n.metadata); } catch { return []; }
    if (!m || typeof m !== "object" || Array.isArray(m)) return [];
    const v = (m as Record<string, unknown>)[field];
    const list = Array.isArray(v) ? v : [v];
    return list.filter((x): x is string => typeof x === "string" && x.trim() !== "");
  };

  const insert = db.prepare(
    `INSERT OR IGNORE INTO ${into} (source_id, via, relationship, written, text_key, state, target_id, bound_at, metadata, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const existing = db.prepare(`SELECT metadata FROM ${into} WHERE source_id = ? AND via = ? AND relationship = ? AND text_key = ?`);
  const setMeta = db.prepare(`UPDATE ${into} SET metadata = ? WHERE source_id = ? AND via = ? AND relationship = ? AND text_key = ?`);

  // `transcript-of` first, so a `transcript_of` twin merges into it rather than the other way round.
  const old = !reshape ? [] : db.prepare(
    "SELECT source_id, target_id, relationship, metadata, created_at FROM links ORDER BY relationship = 'transcript_of', created_at",
  ).all() as OldLink[];
  // A key already taken for a source, so two old rows never land on one key (a word that names two targets, say,
  // when the second came after the first was bound): the next candidate is used, and the target's id last of all.
  const used = new Set<string>();
  const pk = (s: string, via: string, rel: string, key: string): string => `${s}\u0000${via}\u0000${rel}\u0000${key}`;
  let merged = 0;
  // Rows an earlier migration left dangling (it ran with foreign keys off). A link from a record that is gone goes. A
  // link to a record that is gone is kept as an orphan (it heals if that record comes back), under the words that name
  // it: its id, or the path its history last gave it. A body link whose words name it nowhere in the body goes (the
  // record's next save lists what its body names). Counted for the check.
  let dropped = 0;
  let orphaned = 0;
  const orphanInsert = db.prepare(
    `INSERT OR IGNORE INTO ${into} (source_id, via, relationship, written, text_key, state, was_id, metadata, created_at)
     VALUES (?, ?, ?, ?, ?, 'orphaned', ?, ?, ?)`,
  );
  const lastSeen = hasTable(db, "note_versions")
    ? db.prepare("SELECT path, extension FROM note_versions WHERE note_id = ? AND path IS NOT NULL ORDER BY version_ix DESC LIMIT 1")
    : null;
  const goneKeys = (id: string): Set<string> => {
    const v = lastSeen?.get(id) as { path: string; extension: string | null } | null | undefined;
    const k = new Set<string>([id.toLowerCase()]);
    if (v) for (const key of helpers.noteKeys({ path: v.path, extension: v.extension, content: "" })) k.add(key);
    return k;
  };
  const gone: OldLink[] = [];
  // Which gone record's orphan holds a key, so a twin finds its pair.
  const goneHolder = new Map<string, string>();
  for (const row of old) {
    if (!note(row.source_id)) {
      dropped++;
      continue;
    }
    const target = note(row.target_id);
    if (!target) {
      // After every live link has its words, so an orphan never takes words a live link holds.
      gone.push(row);
      continue;
    }
    const relationship = row.relationship === "transcript_of" ? "transcript-of" : row.relationship;
    let via: "body" | "field" | "direct" = "direct";
    let candidates: string[] = [];
    if (relationship === "wikilink") {
      via = "body";
      const k = keys(row.target_id);
      candidates = bracketsOf(row.source_id).filter((w) => k.has(w.trim().toLowerCase()));
      if (target?.path) candidates.push(target.path);
    } else if (isReference(row.source_id, relationship)) {
      const k = keys(row.target_id);
      const named = fieldValues(note(row.source_id), relationship)
        .filter((v) => v === row.target_id || k.has(v.trim().toLowerCase()));
      if (named.length > 0) {
        via = "field";
        candidates = named;
      }
    }
    const free = candidates.find((w) => !used.has(pk(row.source_id, via, relationship, linkTextKey(w))));
    const written = free ?? row.target_id;
    const key = linkTextKey(written);
    const metadata = row.metadata && row.metadata !== "" ? row.metadata : "{}";
    const res = insert.run(row.source_id, via, relationship, written, key, "bound", row.target_id, row.created_at, metadata, row.created_at);
    used.add(pk(row.source_id, via, relationship, key));
    if (res.changes === 0) {
      // Only a `transcript_of` row and its `transcript-of` twin meet here: one link, both rows' metadata (the
      // `transcript-of` row's wins a clash).
      merged++;
      const have = existing.get(row.source_id, via, relationship, key) as { metadata: string } | null;
      const both = { ...parseObject(metadata), ...parseObject(have?.metadata ?? "{}") };
      setMeta.run(JSON.stringify(both), row.source_id, via, relationship, key);
    }
  }

  for (const row of gone) {
    const rel = row.relationship === "transcript_of" ? "transcript-of" : row.relationship;
    const meta = row.metadata && row.metadata !== "" ? row.metadata : "{}";
    const k = goneKeys(row.target_id);
    let via: "body" | "field" | "direct" = "direct";
    let written = row.target_id;
    if (rel === "wikilink") {
      const words = bracketsOf(row.source_id).find((w) => k.has(w.trim().toLowerCase()) && !used.has(pk(row.source_id, "body", rel, linkTextKey(w))));
      if (words === undefined) {
        dropped++;
        continue;
      }
      via = "body";
      written = words;
    } else if (isReference(row.source_id, rel)) {
      const named = fieldValues(note(row.source_id), rel).filter((v) => v === row.target_id || k.has(v.trim().toLowerCase()));
      // The value its own twin (same gone record) took, so the pair merges below; else the first value no other link
      // took. With neither (a live link, or another gone record's orphan, holds what the field names), it stays a direct
      // orphan under the gone record's id: its metadata stays its own and it heals on restore (as a direct link, shown
      // and removable like any other), rather than lending its metadata to another record's link.
      const free = named.find((v) => goneHolder.get(pk(row.source_id, "field", rel, linkTextKey(v))) === row.target_id)
        ?? named.find((v) => !used.has(pk(row.source_id, "field", rel, linkTextKey(v))));
      if (free !== undefined) {
        via = "field";
        written = free;
      }
    }
    const key = linkTextKey(written);
    used.add(pk(row.source_id, via, rel, key));
    // Only a `transcript-of`/`transcript_of` pair shares a source and target (the old key is source, target, name).
    if (via === "field" && !goneHolder.has(pk(row.source_id, via, rel, key))) goneHolder.set(pk(row.source_id, via, rel, key), row.target_id);
    const res = orphanInsert.run(row.source_id, via, rel, written, key, row.target_id, meta, row.created_at);
    if (res.changes > 0) orphaned++;
    else {
      // A `transcript_of` row meeting its `transcript-of` twin (same gone record, same words, body, field or direct):
      // one link, both rows' metadata.
      merged++;
      const have = existing.get(row.source_id, via, rel, key) as { metadata: string } | null;
      setMeta.run(JSON.stringify({ ...parseObject(meta), ...parseObject(have?.metadata ?? "{}") }), row.source_id, via, rel, key);
    }
  }

  for (const [table, state] of [["unresolved_wikilinks", "missing"], ["ambiguous_wikilinks", "ambiguous"]] as const) {
    if (!hasTable(db, table)) continue;
    const hasRel = hasColumn(db, table, "relationship");
    const rows = db.prepare(
      `SELECT source_id, target_path, ${hasRel ? "relationship" : "'wikilink' AS relationship"} FROM ${table}`,
    ).all() as Pending[];
    for (const row of rows) {
      const src = note(row.source_id);
      if (!src) continue;
      const relationship = row.relationship === "transcript_of" ? "transcript-of" : (row.relationship || "wikilink");
      const lower = row.target_path.trim().toLowerCase();
      const via = relationship === "wikilink"
        ? "body"
        : isReference(row.source_id, relationship) && fieldValues(src, relationship).some((v) => v.trim().toLowerCase() === lower) ? "field" : "direct";
      insert.run(row.source_id, via, relationship, row.target_path, linkTextKey(row.target_path), state, null, null, "{}",
        src.updated_at ?? src.created_at);
    }
  }

  if (!reshape) return;
  // External links already written in body text.
  const bodies = db.prepare(
    "SELECT id, content, updated_at, created_at FROM notes WHERE content LIKE '%](%:%' OR content LIKE '%<%:%>%'",
  ).all() as { id: string; content: string; updated_at: string | null; created_at: string }[];
  for (const b of bodies) {
    for (const ext of helpers.parseExternalLinks(b.content)) {
      const meta: Record<string, unknown> = {};
      if (ext.label) meta.label = ext.label;
      if (ext.embed) meta.embed = true;
      insert.run(b.id, "body", "wikilink", ext.uri, linkTextKey(ext.uri, true), "external", null, null, JSON.stringify(meta),
        b.updated_at ?? b.created_at);
    }
  }

  // Lossless: every resolved link is a bound row or merged into its twin; every dangling one is an orphan, merged into
  // its twin, or dropped (its source is gone, or its body no longer names it).
  const before = (db.prepare("SELECT COUNT(*) AS n FROM links").get() as { n: number }).n;
  const bound = (db.prepare("SELECT COUNT(*) AS n FROM links_v35 WHERE state = 'bound'").get() as { n: number }).n;
  if (bound !== before - merged - dropped - orphaned) {
    throw new Error(`schema 35: ${before} links became ${bound} bound rows, ${merged} merges, ${orphaned} orphans and ${dropped} dropped; nothing was changed`);
  }
  db.exec("DROP TABLE links");
  db.exec("ALTER TABLE links_v35 RENAME TO links");
}

function parseObject(raw: string): Record<string, unknown> {
  try {
    const v = JSON.parse(raw);
    return v && typeof v === "object" && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}
