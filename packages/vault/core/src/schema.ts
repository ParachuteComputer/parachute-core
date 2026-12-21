import { Database } from "bun:sqlite";
import { normalizePath } from "./paths.js";
import { rebuildIndexes, listIndexedFields } from "./indexed-fields.js";
import { findMixedTypeIndexedFieldNotes } from "./doctor.js";
import { transaction } from "./txn.js";
import { timestampToMs } from "./cursor.js";
import { ensureRelationshipColumn, parseWikilinks, parseExternalLinks, noteResolutionKeys } from "./wikilinks.js";
import { linksTableSql, migrateToV35 } from "./link-schema.js";
import { loadSchemaConfig, resolveNoteSchemas } from "./schema-defaults.js";
import { rebuildCompactState } from "./history-compact-state.js";
import { ensureKeyNames } from "./key-names.js";
import {
  BUILTINS,
  RENAMED_BUILTINS,
  builtinOf,
  builtinsIn,
  heldFields,
  isBuiltinType,
  isLegacyParachuteName,
  isReservedParachuteName,
  pathMatchesPinned,
  pinnedTrustTypeForPath,
  reshape,
  typedOf,
  validateBuiltinRecord,
} from "./builtin-types.js";

export const SCHEMA_VERSION = 35;
/**
 * The newest schema this engine can open (T-460). Schema 33 stored compressed version bodies (blob-codec.ts);
 * schema 34 splits `types` and `record_types` from `tags`, registers Parachute's 15 built-in `parachute/*` types,
 * and reshapes platform records (T-643). Schema 35 folds the three link tables into one `links` table with a state
 * per row (T-655 Phase 2, link-schema.ts). Older engines refuse a newer schema via NewerSchemaError.
 */
export const READABLE_SCHEMA_VERSION = 35;

function migrateToV32(db: Database): void {
    const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='history_compact_state'").get();
    // Read before initSchema records this open. On a timestamp tie, prefer
    // a harmless rebuild over missing an older writer's stale hints.
    const previous = latestStamp(db);
    if (exists && (previous === null || previous >= 32)) return;
    rebuildCompactState(db);
}

/**
 * Types and tags (T-318 design §8a): every tag record carries a kind, `type`
 * for a tag with fields or parent_names, `tag` for the rest (being named as a
 * parent is read live, tag-kind.ts). Not a numbered migration on purpose: the
 * column is additive and older code names the columns it writes, so a 0.7 or
 * 0.8 vault opens this file unchanged. The 0.8 takeover then opens a home with
 * no migration, and its code-only rollback still works (contracts:
 * lifecycle/takeover). Run on every full open (not the fast path: a vault
 * already current, its column there, writes nothing), idempotently: the column
 * if missing, then a kind for every row that has none. Rows an older vault adds
 * in between are read by the same rule (tag-kind.ts KIND_SQL) until a full open
 * records them. No membership moves; note_tags is untouched.
 */
/**
 * The write stamp (0.9.1, core write-stamp.ts): `note_versions.via_kind`, the kind of the key that replaced a
 * revision's content. Additive with no schema number, like ensureTagKinds: a 0.9.0 engine names the columns it
 * writes and reads, so it opens the vault unchanged and ignores the column. Never backfilled.
 */
function ensureRevisionKeyKind(db: Database): void {
  if (hasTable(db, "note_versions") && !hasColumn(db, "note_versions", "via_kind")) {
    db.exec("ALTER TABLE note_versions ADD COLUMN via_kind TEXT");
  }
}

/**
 * Who defined each type (T-476, docs/contracts/write-defines-types.md): `tags.created_by` and `tags.created_via`, the
 * write stamp of the call that first gave the type a definition. Write access may add fields to a type whose stamp is
 * its own. Additive with no schema number, like ensureTagKinds: an older engine ignores the columns. Never
 * backfilled: a type made before has no stamp, and stays admin's to change.
 */
function ensureTagCreators(db: Database): void {
  if (hasTable(db, "tags")) {
    if (!hasColumn(db, "tags", "created_by")) db.exec("ALTER TABLE tags ADD COLUMN created_by TEXT");
    if (!hasColumn(db, "tags", "created_via")) db.exec("ALTER TABLE tags ADD COLUMN created_via TEXT");
  }
}

/**
 * A type's history cap: `types.max_versions`, how many past versions each of its records keeps (NULL: the vault's own
 * setting). Additive with no schema number, like ensureTagCreators: an older engine ignores the column and keeps the
 * vault's setting for every record.
 */
function ensureTypeHistoryCap(db: Database): void {
  if (hasTable(db, "types") && !hasColumn(db, "types", "max_versions")) {
    db.exec("ALTER TABLE types ADD COLUMN max_versions INTEGER");
  }
}


/**
 * Deterministic last-resort epoch for a note whose `updated_at` AND
 * `created_at` are both unparseable (vault#586). 0 (the Unix epoch) sorts such
 * a row to the very start of the keyset walk — honest "oldest / unknown"
 * placement — and, being a fixed constant, keeps the backfill idempotent (a
 * re-run derives the identical value). NEVER null: a NULL `updated_at_ms`
 * would sort unpredictably and break the `> ?` keyset predicate.
 */
const UNPARSEABLE_UPDATED_AT_MS = 0;

/**
 * The text of a note's field values, for the search index (0.9.3): every leaf of the metadata JSON, joined with
 * spaces. Strings as they are, numbers as their text, booleans as `true`/`false` (json_tree's value for them is 1/0), a list or nested object by its leaves; null and the
 * field NAMES are left out. `m` is the SQL expression holding the metadata (`new.metadata`, `old.metadata`, or the
 * column). Malformed JSON gives '' rather than an error, so a bad value can't make a write fail.
 */
function fieldTextSql(m: string): string {
  return `COALESCE(CASE WHEN json_valid(${m}) THEN (SELECT group_concat(CASE type WHEN 'true' THEN 'true' WHEN 'false' THEN 'false' ELSE value END, ' ') FROM json_tree(${m}) WHERE type NOT IN ('object', 'array')) END, '')`;
}

/**
 * An attachment's transcript, from its metadata JSON in `m` (T-701 C8): `metadata.transcript` when it is a string,
 * whatever `transcribe_status` says (a failed run's saved words count: they are the words there are), else NULL.
 * Malformed JSON or a non-string transcript gives NULL rather than an error, so a bad value can't make a write fail.
 * CASE, not AND, so json_type never sees text that isn't JSON.
 */
function transcriptSql(m: string): string {
  return `(CASE WHEN json_valid(${m}) THEN CASE WHEN json_type(${m}, '$.transcript') = 'text' THEN json_extract(${m}, '$.transcript') END END)`;
}

/**
 * The text of every transcript on note `id` (an SQL expression), in attachment order, joined with blank lines; NULL
 * when none has one. Read through idx_attachments_note.
 */
function attachmentTextSql(id: string): string {
  return `(SELECT group_concat(t, char(10, 10)) FROM (SELECT ${transcriptSql("a.metadata")} AS t FROM attachments a WHERE a.note_id = ${id} ORDER BY a.created_at, a.id) WHERE t <> '')`;
}

/**
 * The search index's row for the note row `n`, as a value list in notes_fts column order, rowid first (rowid, path,
 * content, fields, transcripts): what a 'delete' must repeat exactly and what an insert writes. Reads the stored side
 * tables, never the metadata.
 */
function ftsRowSql(n: string): string {
  return `${n}.rowid, COALESCE(${n}.path, ''), ${n}.content, COALESCE((SELECT text FROM notes_field_text WHERE note_id = ${n}.id), ''), COALESCE((SELECT text FROM notes_attachment_text WHERE note_id = ${n}.id), '')`;
}

/**
 * Re-index note `id` after its attachments' transcripts changed (T-701 C8): take its entry out with the text that was
 * indexed, recompute `notes_attachment_text` from the attachments, put the entry back. Only when the note exists: an
 * attachment deleted by the ON DELETE CASCADE of its note fires after the note row is gone, and then the note's own
 * delete trigger takes the entry out with the stored text, which must still be there for that.
 */
function reindexTranscriptsSql(id: string): string {
  return `
  INSERT INTO notes_fts(notes_fts, rowid, path, content, fields, transcripts) SELECT 'delete', ${ftsRowSql("n")} FROM notes n WHERE n.id = ${id};
  DELETE FROM notes_attachment_text WHERE note_id = ${id} AND EXISTS (SELECT 1 FROM notes WHERE id = ${id});
  INSERT INTO notes_attachment_text(note_id, text) SELECT n.id, t FROM notes n, (SELECT ${attachmentTextSql(id)} AS t) WHERE n.id = ${id} AND t IS NOT NULL;
  INSERT INTO notes_fts(rowid, path, content, fields, transcripts) SELECT ${ftsRowSql("n")} FROM notes n WHERE n.id = ${id};`;
}

/**
 * The insert trigger of the search index. It starts by clearing any field-text row left for the new id (a leftover can
 * only come from outside this code), so the new note's own text, or none, is what gets indexed. A DELETE has no
 * conflict clause for an outer `INSERT OR IGNORE` to override. ensureFtsInsertTrigger brings a vault that has the
 * earlier form of this trigger to this one; keep the first DELETE's text as it is, since that is what it (and the
 * same check in a 0.9.3 engine) looks for. The transcript text is computed from the attachments rather than assumed
 * empty, for the same reason: a row can only be there from outside this code (foreign keys off).
 */
const FTS_INSERT_TRIGGER_SQL = `CREATE TRIGGER IF NOT EXISTS notes_fts_insert AFTER INSERT ON notes BEGIN
  DELETE FROM notes_field_text WHERE note_id = new.id;
  INSERT INTO notes_field_text(note_id, text) SELECT new.id, t FROM (SELECT ${fieldTextSql("new.metadata")} AS t) WHERE t <> '';
  DELETE FROM notes_attachment_text WHERE note_id = new.id;
  INSERT INTO notes_attachment_text(note_id, text) SELECT new.id, t FROM (SELECT ${attachmentTextSql("new.id")} AS t) WHERE t IS NOT NULL;
  INSERT INTO notes_fts(rowid, path, content, fields, transcripts) VALUES (new.rowid, COALESCE(new.path, ''), new.content, COALESCE((SELECT text FROM notes_field_text WHERE note_id = new.id), ''), COALESCE((SELECT text FROM notes_attachment_text WHERE note_id = new.id), ''));
END;`;

/**
 * The search index over path, content, field values and attachment transcripts, as DDL. Column order matters:
 * bm25(notes_fts, w0, w1, w2, w3) in core/src/notes.ts is positional (path, content, fields, transcripts; weights in
 * search-query.ts).
 *
 * External content, read from the view `notes_fts_source` (notes joined to `notes_field_text`, which holds each
 * record's field text, and to `notes_attachment_text`, which holds the finished transcripts of its attachments; one
 * small row per record that has any). FTS5 needs every one of its columns in the content table for 'rebuild',
 * 'integrity-check', snippet() and highlight(), and `notes` has neither text; a column on `notes` would change the
 * shape of the table every older engine reads with `SELECT n.*`, and a second FTS table would need two indexes ranked
 * against each other. A view that computes the text from the metadata would be simplest, but FTS5 reads a view with a
 * schema-qualified name, under which SQLite can't find json_tree ("no such table: main.json_tree"), so 'rebuild' would
 * fail; the stored text is also what makes the 'delete' commands exact.
 *
 * The triggers are the only writers of `notes_field_text` and `notes_attachment_text`. FTS5's 'delete' needs the
 * exact values that were indexed, so they read the old text from those tables, not from OLD.metadata. They live in
 * the database file, so an older engine that opens a vault of this shape keeps the index right through its own
 * writes, attachments included.
 *
 * UPDATE OF content, path, metadata, with a WHEN so a write that changes none of them (or sets metadata to what it
 * was) doesn't rewrite the index entry. On attachments, a WHEN on the transcript itself, so the progress ticks and
 * status changes a transcription writes to the same metadata never touch the index.
 */
const NOTES_FTS_SQL = `
CREATE TABLE IF NOT EXISTS notes_field_text (
  note_id TEXT PRIMARY KEY,
  text TEXT NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS notes_attachment_text (
  note_id TEXT PRIMARY KEY,
  text TEXT NOT NULL
) WITHOUT ROWID;

CREATE VIEW IF NOT EXISTS notes_fts_source AS
  SELECT n.rowid AS rid, COALESCE(n.path, '') AS path, n.content AS content, COALESCE(f.text, '') AS fields, COALESCE(x.text, '') AS transcripts
  FROM notes n LEFT JOIN notes_field_text f ON f.note_id = n.id LEFT JOIN notes_attachment_text x ON x.note_id = n.id;

CREATE VIRTUAL TABLE IF NOT EXISTS notes_fts USING fts5(
  path,
  content,
  fields,
  transcripts,
  content='notes_fts_source',
  content_rowid='rid',
  tokenize='porter unicode61'
);

${FTS_INSERT_TRIGGER_SQL}

CREATE TRIGGER IF NOT EXISTS notes_fts_delete AFTER DELETE ON notes BEGIN
  INSERT INTO notes_fts(notes_fts, rowid, path, content, fields, transcripts) VALUES('delete', ${ftsRowSql("old")});
  DELETE FROM notes_field_text WHERE note_id = old.id;
  DELETE FROM notes_attachment_text WHERE note_id = old.id;
END;

CREATE TRIGGER IF NOT EXISTS notes_fts_update AFTER UPDATE OF content, path, metadata ON notes
WHEN old.content IS NOT new.content OR old.path IS NOT new.path OR old.metadata IS NOT new.metadata BEGIN
  INSERT INTO notes_fts(notes_fts, rowid, path, content, fields, transcripts) VALUES('delete', ${ftsRowSql("old")});
  DELETE FROM notes_field_text WHERE note_id = old.id;
  INSERT OR REPLACE INTO notes_field_text(note_id, text) SELECT new.id, t FROM (SELECT ${fieldTextSql("new.metadata")} AS t) WHERE t <> '';
  INSERT INTO notes_fts(rowid, path, content, fields, transcripts) VALUES (${ftsRowSql("new")});
END;

CREATE TRIGGER IF NOT EXISTS attachments_fts_insert AFTER INSERT ON attachments
WHEN ${transcriptSql("new.metadata")} IS NOT NULL BEGIN${reindexTranscriptsSql("new.note_id")}
END;

CREATE TRIGGER IF NOT EXISTS attachments_fts_update AFTER UPDATE OF metadata ON attachments
WHEN old.note_id IS new.note_id AND ${transcriptSql("old.metadata")} IS NOT ${transcriptSql("new.metadata")} BEGIN${reindexTranscriptsSql("new.note_id")}
END;

CREATE TRIGGER IF NOT EXISTS attachments_fts_move AFTER UPDATE OF note_id ON attachments
WHEN old.note_id IS NOT new.note_id AND (${transcriptSql("old.metadata")} IS NOT NULL OR ${transcriptSql("new.metadata")} IS NOT NULL) BEGIN${reindexTranscriptsSql("old.note_id")}${reindexTranscriptsSql("new.note_id")}
END;

CREATE TRIGGER IF NOT EXISTS attachments_fts_delete AFTER DELETE ON attachments
WHEN ${transcriptSql("old.metadata")} IS NOT NULL BEGIN${reindexTranscriptsSql("old.note_id")}
END;
`;

export const SCHEMA_SQL = `
-- Notes: the universal record.
--
-- extension (v18, vault#328) carries the file suffix the note should
-- exhibit when serialized to disk — "md" by default, "csv"/"yaml"/"json"/
-- "mdx"/etc. for non-markdown notes. Stored extension-less in the path
-- column; on-disk uniqueness key is (path, extension). See
-- core/src/portable-md.ts:supportsInlineFrontmatter for the
-- frontmatter-vs-sidecar split.
--
-- Write-attribution (v23, vault#298) — two axes of provenance, both nullable:
--   created_by / created_via        — the principal + interface of the FIRST
--                                     write (set once at create; never rewritten).
--   last_updated_by / last_updated_via — the principal + interface of the MOST
--                                     RECENT write (set on every mutating update).
-- The *_by columns are the actor (a JWT sub, or an operator/token label for
-- non-JWT auth); the *_via columns are the channel the write arrived through
-- (mcp, surface:NAME, agent:ID, operator/cli, api). Legacy rows stay NULL —
-- we don't fabricate authors for writes that predate attribution. See
-- migrateToV23.
-- updated_at_ms (v26, vault#586) is the integer millisecond-epoch mirror of
-- updated_at, and the SINGLE source of truth for cursor keyset ordering. The
-- keyset walk-order, boundary predicate, and watermark all read this one
-- numeric column, so they can't diverge the way three separate readings of the
-- TEXT updated_at did on aged/imported vaults with non-canonical timestamps.
-- Maintained on every write (createNote / updateNote / restore / cascades) via
-- core/src/cursor.ts timestampToMs; existing rows backfilled by migrateToV26.
CREATE TABLE IF NOT EXISTS notes (
  id TEXT PRIMARY KEY,
  content TEXT DEFAULT '',
  path TEXT,
  metadata TEXT DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT,
  extension TEXT NOT NULL DEFAULT 'md',
  created_by TEXT,
  created_via TEXT,
  last_updated_by TEXT,
  last_updated_via TEXT,
  updated_at_ms INTEGER
);

-- Types (v34, T-643): first-class contracts carrying field schemas, hierarchy,
-- relationships, and visibility (hidden). Separated from plain tags so tag
-- operations can structurally never touch a type. Built-in parachute/* rows
-- carry origin = 'builtin' and hidden = 1; their declared schema comes from
-- the engine's registry (builtin-types.ts) and fields holds only user-added fields.
CREATE TABLE IF NOT EXISTS types (
  name          TEXT PRIMARY KEY,
  description   TEXT,
  fields        TEXT NOT NULL DEFAULT '{}',
  parents       TEXT NOT NULL DEFAULT '[]',
  relationships TEXT,
  origin        TEXT NOT NULL DEFAULT 'user',
  hidden        INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT,
  updated_at    TEXT,
  created_by    TEXT,
  created_via   TEXT,
  max_versions  INTEGER
);

-- Record-Type join (v34, T-643)
CREATE TABLE IF NOT EXISTS record_types (
  note_id   TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
  type_name TEXT NOT NULL REFERENCES types(name) ON UPDATE CASCADE,
  PRIMARY KEY (note_id, type_name)
);

-- Tags (v34, T-643): plain built-in label field with optional description.
-- No fields, no parents, no relationships, no kind.
CREATE TABLE IF NOT EXISTS tags (
  name        TEXT PRIMARY KEY,
  description TEXT,
  created_at  TEXT,
  updated_at  TEXT,
  created_by  TEXT,
  created_via TEXT
);

-- Note-Tag join (plain labels)
CREATE TABLE IF NOT EXISTS note_tags (
  note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
  tag_name TEXT NOT NULL REFERENCES tags(name),
  PRIMARY KEY (note_id, tag_name)
);

-- Union view across types and plain tags for scopes, private_tags, and 0.8/0.9 compat (§2.4).
CREATE VIEW IF NOT EXISTS record_names AS
  SELECT note_id, type_name AS name, 'type' AS space FROM record_types
  UNION ALL
  SELECT note_id, tag_name AS name, 'tag' AS space FROM note_tags;

-- Attachments: files associated with notes
CREATE TABLE IF NOT EXISTS attachments (
  id TEXT PRIMARY KEY,
  note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  metadata TEXT DEFAULT '{}',
  created_at TEXT NOT NULL
);

-- Links (schema 35, T-655 Phase 2): one row per link a record writes, whatever became of it — see link-schema.ts.
-- Its indexes and the orphaning trigger are made by migrateToV35, which every open of an older vault runs.
${linksTableSql()};

-- note_vectors (v27, semantic search MVP — EXPERIMENTAL): one row per
-- embedded CHUNK of a note (see core/src/embedding/chunker.ts). chunk_ix=0
-- is either the whole note (short notes, the degenerate/v1-equivalent
-- case) or the first section of a long, multi-section note.
--
-- vector is a Float32Array serialized to raw bytes (core/src/embedding/
-- vector-codec.ts), stored L2-NORMALIZED so ranking is a plain dot
-- product. model is recorded per-row so a provider/model change is
-- detectable (see core/src/embedding/staleness.ts) — a chunk_ix's row is
-- REPLACED wholesale on re-embed, never appended, so a vault only ever
-- carries vectors from ONE model at a time. content_hash is the freshness
-- gate: a create/update whose chunk text hashes the same as the stored
-- row is a no-op (no wasted embed on a metadata-only save).
-- ON DELETE CASCADE mirrors attachments/links above — a deleted note
-- drops its vectors for free.
CREATE TABLE IF NOT EXISTS note_vectors (
  note_id      TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
  chunk_ix     INTEGER NOT NULL DEFAULT 0,
  vector       BLOB NOT NULL,
  dims         INTEGER NOT NULL,
  model        TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  embedded_at  TEXT NOT NULL,
  PRIMARY KEY (note_id, chunk_ix)
);
-- Backs the staleness diff (per-note row fetch) and the model-mismatch
-- sweep (a model <> ? scan) the backfill/drain use to find pending work.
CREATE INDEX IF NOT EXISTS idx_note_vectors_stale ON note_vectors(model, content_hash);

-- note_blobs + note_versions (v29, vault#524): note-level version history.
--
-- STORAGE. A version row is skinny; the BODY lives once per distinct content,
-- keyed by its sha256, in note_blobs. A metadata-only edit on a 116 KB note
-- costs one ~300-byte version row and a no-op \`INSERT OR IGNORE\` on the blob —
-- the whole answer to "does every little update store an entirely new copy?"
-- Live \`notes.content\` stays on \`notes\`: no join on the hot read path.
--
-- encoding IS NULL FOR EVERY ORDINARY ROW IN v29. NULL means "content_hash
-- names a WHOLE blob". It exists so the PR-2 compactor can rewrite an old row
-- to reference a delta (setting a format marker) with no second migration and
-- no version-id change. The ONE non-NULL value v29 ever writes is the literal
-- 'overflow', on a delete tombstone for a note whose body exceeded
-- VERSION_MAX_BYTES: the row records that the note WAS deleted and how big it
-- was, with content_hash NULL because the bytes were never blobbed. A delete
-- must never be blocked by history (see history.ts captureVersion step 5).
-- A restore marker copied from that tombstone also retains overflow encoding
-- and a NULL hash, including after the note has been recreated.
--
-- content_hash IS NULLABLE, and it is nullable ONLY for that overflow
-- tombstone or its copied restore marker. Every consumer must filter NULL —
-- in particular gcBlobs's \`NOT IN (SELECT content_hash ...)\` MUST carry
-- \`WHERE content_hash IS NOT NULL\`, or one NULL in the subquery makes the
-- whole NOT IN evaluate to NULL and the sweep silently deletes nothing.
--
-- NO \`REFERENCES notes(id) ON DELETE CASCADE\` — the one deviation from
-- note_vectors above, deliberate. deleteNote writes a final op='delete' row and
-- the \`notes\` row then goes away; a cascade would delete the only surviving
-- copy at the instant it became the only copy. Deleted-note history is reaped
-- by the configurable sweep (history.deleted_retention_days) or an explicit
-- erase, never by the FK.
--
-- content_hash DOES have a real FK to note_blobs with the default NO ACTION,
-- so SQLite itself enforces the one invariant refcount GC protects: deleting a
-- still-referenced blob raises instead of silently orphaning a version.
-- foreign_keys is turned ON per connection in applyConnectionPragmas
-- (schema.ts:486) — but inside a SWALLOWING try/catch, so on a handle where
-- the pragma throws there is no FK enforcement at all and no signal. The
-- NOT EXISTS guard on every blob delete is therefore the PRIMARY defence and
-- the FK is the backstop, not the other way round (§4.6).
-- note_blobs.encoding IS NULL  -> \`content\` is the literal body, \`byte_size\`
--   is its UTF-8 byte length, and \`hash\` = sha256(content). This is every row
--   v29 ever wrote.
-- note_blobs.encoding = 'fossil-delta' -> \`content\` is the BASE64 of a Fossil
--   delta that reconstructs this row's logical body from the body of the blob
--   named by \`delta_of\`; \`byte_size\` is the length of that base64 payload, i.e.
--   the bytes actually stored. \`hash\` is STILL sha256 of the LOGICAL body, so
--   every note_versions.content_hash reference and its FK stay valid and
--   content-addressed identity is never a delta hash (ClaudeJi R3).
--   The LOGICAL byte length is note_versions.content_len, which PR 1
--   denormalised for exactly this moment (PR 1 §2.1: "it must stay readable
--   after PR 2 deltifies the blob").
-- ANY OTHER \`encoding\` VALUE IS CORRUPTION. It is not a future format marker to
--   be tolerated: a read of such a row answers 409 (materialise's
--   "unknown_encoding" branch) and the doctor counts it (historyStorageStats's
--   unknown_encoding_blobs). A later format adds its value here AND to both.
--
-- DEPTH IS EXACTLY ONE, AND THAT IS AN INVARIANT, NOT A TUNING CHOICE.
--   delta_of MUST name a row whose \`encoding IS NULL\`. A delta is never the
--   base of another delta. Rebuilding any version is therefore ONE applyDelta,
--   measured p95 3.73 ms / p99 4.68 ms on a 116 KB note, against 38.98 ms /
--   49.99 ms for a 24-link chain on the same note -- the chain sits ON the
--   50 ms budget with no headroom. Star also confines corruption: a damaged
--   delta loses one version, not every older one. See §11.1 D1.
--
-- delta_of carries a REAL self-referential FK with the default NO ACTION, and
-- it IS enforced on a bun handle (probe E: deleting a referenced base raises
-- FOREIGN KEY constraint failed). It is the backstop; the NOT EXISTS guards in
-- pruneVersions and gcBlobs are the primary defence, exactly as for
-- content_hash in v29 (PR 1 §4.6).
--
-- note_versions.created_at (#735) is the captured note's OWN creation time,
-- copied from notes.created_at at capture. NULL on every pre-v30 row; a
-- deleted-note restore falls back to the tombstone's superseded_at when it is
-- NULL, which is precisely v29's behaviour.
CREATE TABLE IF NOT EXISTS note_blobs (
  hash       TEXT PRIMARY KEY,
  content    TEXT NOT NULL,
  byte_size  INTEGER NOT NULL,
  encoding TEXT,
  delta_of TEXT REFERENCES note_blobs(hash)
);

CREATE TABLE IF NOT EXISTS note_versions (
  note_id       TEXT NOT NULL,
  version_ix    INTEGER NOT NULL,
  content_hash  TEXT REFERENCES note_blobs(hash),
  path          TEXT,
  metadata      TEXT,
  extension     TEXT,
  superseded_at TEXT NOT NULL,
  actor         TEXT,
  via           TEXT,
  -- The write stamp (0.9.1): the kind of the key in via (person, agent, app, service), NULL when via is no named
  -- key. Additive, with no schema number: see ensureRevisionKeyKind.
  via_kind      TEXT,
  op            TEXT NOT NULL,
  content_len   INTEGER NOT NULL,
  encoding      TEXT,
  created_at    TEXT,
  -- Schema 35 (D7): on a delete version only, the outgoing links the record wrote (JSON), for its restore.
  links         TEXT,
  PRIMARY KEY (note_id, version_ix)
);
-- list/get (newest first) + the prune walk.
CREATE INDEX IF NOT EXISTS idx_note_versions_note ON note_versions(note_id, version_ix DESC);
-- the age half of retention + the deleted-note sweep.
CREATE INDEX IF NOT EXISTS idx_note_versions_superseded ON note_versions(superseded_at);
-- refcount GC: "is any version still pointing at this blob?" This index is
-- what keeps gcBlobs's per-vault-open anti-join off a full table scan; the
-- boot sweep runs it on an opted-in vault's open path (§4.6).
CREATE INDEX IF NOT EXISTS idx_note_versions_hash ON note_versions(content_hash);

-- tag_schemas (v6) was retired in v14; description + fields lifted onto the
-- tags row directly. The CREATE TABLE was removed from SCHEMA_SQL after the
-- v14 data migration drops the table; existing v6+ vaults pick up the
-- migration on next boot. See migrateToV14.
--
-- note_schemas + schema_mappings (v15) were retired in v17 (vault#267).
-- The two-table validation subsystem turned out to be a parallel path to
-- the per-tag fields column with zero operator usage; v17 drops both
-- tables and the six MCP tools that managed them. Validation now reads
-- tags.fields exclusively — see core/src/schema-defaults.ts.

-- Indexed fields: SSOT for generated columns and indexes on notes derived
-- from tag-declared fields with indexed=true. One row per indexed metadata
-- field; declarer_tags is a JSON array of tags that currently declare it.
-- See core/src/indexed-fields.ts.
CREATE TABLE IF NOT EXISTS indexed_fields (
  field TEXT PRIMARY KEY,
  sqlite_type TEXT NOT NULL,
  declarer_tags TEXT NOT NULL DEFAULT '[]'
);

-- Tokens: API authentication with OAuth-standard scopes.
--
-- VESTIGIAL as of 0.5.0 (vault#282 Stage 2). Vault is a pure hub
-- resource-server: it no longer mints (pvt_*) or validates rows in this
-- table — auth runs through hub-issued JWTs + VAULT_AUTH_TOKEN + legacy YAML
-- api_keys only. The table is KEPT (not dropped) because migrateVaultKeys
-- raw-INSERTs legacy YAML api_keys here as its import landing zone, and
-- dropping it would trip an upgrade on a missing column for operators with
-- leftover rows. A future cosmetic migration may drop it alongside
-- oauth_clients/oauth_codes. 'tokens list' / 'tokens revoke' (CLI) still
-- read/delete here for cleanup of leftover rows. See the field docs below for
-- the historical (pre-0.5.0) semantics.
--
-- scopes is a whitespace-separated list of granted scopes (OAuth 2.0 §3.3)
-- — e.g. "vault:read vault:write". Introduced in v12 alongside enforcement;
-- NULL rows are pre-v12 tokens which fall back to deriving scopes from the
-- legacy permission column (see src/scopes.ts). permission is kept for the
-- one-release-cycle back-compat window and will be dropped in a future
-- migration.
--
-- scoped_tags is a JSON-encoded array of root tag names that constrain the
-- token's effective access (intersection with the scopes column). NULL
-- means unscoped — full vault access per scopes. Introduced in v13 per
-- docs/contracts/tag-scoped-tokens.md. Hierarchy expansion is applied at auth
-- time via getTagDescendants; the column stores root names only.
--
-- vault_name (v16) binds the token to a single vault. NULL means the
-- token is server-wide / legacy (pre-v16 rows backfill to NULL on the
-- migration; auth treats NULL as accept-any-vault for back-compat).
-- New tokens minted via per-vault routes write the column explicitly so
-- cross-vault presentation rejects in authenticateVaultRequest. See
-- vault#257.
--
-- scope_tag / scope_path_prefix are deprecated Phase-0 columns — never
-- enforced at runtime, kept only for schema stability.
-- created_via (v19) records the provenance of a token. NULL means the
-- legacy/unspecified path (CLI, REST mint, YAML import); 'mcp_mint' means
-- the token was minted by the manage-token MCP tool, which lets the
-- list/revoke surface of that tool restrict itself to its own session's
-- mints (no cross-session token management from inside MCP).
--
-- parent_jti (v19) is the display id (t_hashprefix) of the token that
-- minted this one, or the hub-JWT jti claim when minted from a hub
-- session. Session-pinned list+revoke in manage-token filters on this.
--
-- revoked_at (v19) marked soft-revocation of vault-DB tokens. Vestigial
-- post-0.5.0 (vault#282 Stage 2) — the validation path that read it
-- (resolveToken) was removed alongside the pvt_* mint.
CREATE TABLE IF NOT EXISTS tokens (
  token_hash TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  permission TEXT NOT NULL DEFAULT 'admin',
  scopes TEXT,
  scoped_tags TEXT,
  scope_tag TEXT,
  scope_path_prefix TEXT,
  expires_at TEXT,
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  vault_name TEXT,
  created_via TEXT,
  parent_jti TEXT,
  revoked_at TEXT
);

-- mcp_mint_ledger (v20) — session-pinned record of HUB JWTs minted by the
-- manage-token MCP tool (vault#403, MGT). After the auth-unification arc,
-- manage-token mints hub JWTs (via hub mint-token attenuation proxy), not
-- pvt_* vault-DB tokens — so the mints no longer live in the tokens table.
-- This ledger is a lightweight local index of (parent_jti to minted hub jti)
-- so the tool list/revoke surface can stay session-scoped: a session sees
-- and revokes only the hub JWTs it minted. Rows are NOT credentials — the
-- signed JWT is never stored, only its jti (the revocation handle) plus
-- display metadata. revoked_at mirrors the tokens-table soft-revoke marker
-- so a second revoke is idempotent even if the hub round-trip is skipped.
-- The authoritative revocation state lives in hub token registry; this is
-- the attribution index only.
CREATE TABLE IF NOT EXISTS mcp_mint_ledger (
  jti TEXT PRIMARY KEY,
  parent_jti TEXT NOT NULL,
  vault_name TEXT NOT NULL,
  label TEXT NOT NULL,
  scopes TEXT,
  scoped_tags TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT,
  revoked_at TEXT
);

-- Triggers (v21, vault frictionless-channel-setup PR 1): runtime, persisted,
-- per-vault webhook triggers. Complements the static config.yaml trigger
-- system — config.yaml triggers stay global; rows here are scoped to THIS
-- vault's DB and fire only for events on this vault. The structured columns
-- (events/when/action) are JSON-encoded; the action column carries the webhook
-- URL, send mode, timeout, and an optional auth { bearer } for the JWT webhook
-- path. Managed at runtime via the admin-scoped /api/triggers REST surface
-- and re-registered on the live hook registry at boot. See src/triggers-api.ts.
CREATE TABLE IF NOT EXISTS triggers (
  name TEXT PRIMARY KEY,
  events TEXT NOT NULL DEFAULT '[]',
  "when" TEXT NOT NULL DEFAULT '{}',
  action TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- OAuth: registered clients (Dynamic Client Registration)
-- VESTIGIAL after vault 0.4.x workstream E (2026-05-25). The standalone
-- OAuth issuer that wrote these rows was retired (hub is the issuer now;
-- vault is resource-server-only). The tables are left in place so an
-- upgrade doesn't trip on a missing column for any operator who still
-- has rows mid-upgrade. A future migration will drop them.
CREATE TABLE IF NOT EXISTS oauth_clients (
  client_id TEXT PRIMARY KEY,
  client_name TEXT,
  redirect_uris TEXT,
  created_at TEXT NOT NULL
);

-- OAuth: authorization codes (single-use, short-lived)
-- VESTIGIAL — see oauth_clients above. The vault_name column survives
-- as a sentinel of the per-vault-pinning invariant that used to apply
-- when vault was the issuer.
CREATE TABLE IF NOT EXISTS oauth_codes (
  code TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  code_challenge_method TEXT NOT NULL DEFAULT 'S256',
  scope TEXT NOT NULL DEFAULT 'full',
  redirect_uri TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  vault_name TEXT
);

-- Schema version tracking
CREATE TABLE IF NOT EXISTS schema_version (
  version INTEGER PRIMARY KEY,
  applied_at TEXT NOT NULL
);

-- Full-text search on a note's path (title), content (body), field values (0.9.3) and attachment transcripts
-- (T-701 C8). See NOTES_FTS_SQL above this string: the four columns, the view that feeds them and the sync triggers
-- on notes and attachments are one piece of DDL, shared with ensureFtsColumns (the step that brings an older vault
-- to this shape without a schema number).
${NOTES_FTS_SQL}

-- Indexes
CREATE INDEX IF NOT EXISTS idx_notes_created ON notes(created_at);
-- Path indexes are made by the migrations, not here: idx_notes_path_ext_unique (v18, uniqueness, case-sensitive) and
-- idx_notes_path_nocase (ensurePathNocaseIndex, the case-insensitive lookups). This block used to make
-- idx_notes_path, which v5 then dropped on every open: one index row written per note, twice, per wake (T-412).
CREATE INDEX IF NOT EXISTS record_types_by_type ON record_types(type_name, note_id);
CREATE INDEX IF NOT EXISTS idx_record_types_note ON record_types(note_id, type_name);
CREATE INDEX IF NOT EXISTS idx_note_tags_note ON note_tags(note_id, tag_name);
CREATE INDEX IF NOT EXISTS idx_note_tags_tag ON note_tags(tag_name, note_id);
CREATE INDEX IF NOT EXISTS idx_attachments_note ON attachments(note_id);
-- Session-pinned manage-token ledger lookup (v20): list/revoke scope on
-- (parent_jti, vault_name). The mcp_mint_ledger table is created
-- unconditionally above, so this index is safe in SCHEMA_SQL.
CREATE INDEX IF NOT EXISTS idx_mcp_mint_ledger_session ON mcp_mint_ledger(parent_jti, vault_name);
-- idx_tokens_vault_name is created in migrateToV16, not here. SCHEMA_SQL
-- runs BEFORE migrations; an upgrading v15 vault doesn't yet have the
-- vault_name column when this section evaluates, so the index has to
-- live downstream of the ALTER TABLE that adds the column. Fresh vaults
-- (column already present from this CREATE TABLE) still get the index
-- because migrateToV16 also runs the unconditional CREATE INDEX path.
`;

/**
 * Connection-level pragmas applied on every Database open, in the order they
 * appear here.
 *
 * `journal_mode = WAL` is a persistent, DB-level setting (lives in the SQLite
 * header). Once any writer flips a DB into WAL it stays in WAL across opens
 * and processes — so daemon + CLI + parachute-runner + any read-side tool
 * see the same mode. Re-applying on every open is cheap and idempotent;
 * SQLite returns the current mode either way.
 *
 * `synchronous = NORMAL` is the safe, recommended pairing with WAL per the
 * SQLite docs: fsync only at checkpoint rather than on every commit. Crash
 * safety is preserved (WAL frames are still ordered + checksummed); the only
 * cost vs FULL is that an OS-level crash *between* checkpoints might lose
 * the last transaction. Acceptable for a knowledge graph that's snapshotted
 * by `VACUUM INTO` for backups.
 *
 * `wal_autocheckpoint = 1000` is SQLite's default; we set it explicitly so
 * the contract is visible in code rather than implicit. 1000 pages ≈ 4MB
 * before a passive checkpoint is triggered on the next write.
 *
 * `foreign_keys = ON` is per-connection (not persistent) — must be re-applied
 * on every open. Migrations occasionally disable it transiently (see
 * migrateToV14's BEGIN IMMEDIATE block); the boot path re-enables.
 *
 * `busy_timeout` is likewise per-connection. See {@link BUSY_TIMEOUT_MS} for
 * why a zero default is wrong for a daemon-plus-CLI deployment.
 *
 * WAL requires a filesystem that supports memory-mapped shared-memory
 * (the `-shm` sidecar). NFS, some FUSE mounts, and a few Docker volume
 * drivers don't qualify and silently fall back to the prior journal mode
 * (typically `delete`). `applyConnectionPragmas` detects this and returns
 * `wal: false` so the caller can log a warning — operators on those
 * filesystems should know they've lost multi-process concurrency.
 */
const APPLY_PRAGMAS_LOGGED = new WeakSet<Database>();

/**
 * How long SQLite parks on a locked database before giving up with
 * SQLITE_BUSY (vault#527).
 *
 * The default is 0 — a contended write fails INSTANTLY. That's the wrong
 * default for this product's actual deployment shape: the daemon holds a live
 * WAL connection on :1940 while the operator runs a CLI command (`add-pack`,
 * `schema migrate-field`, an import) against the same file from another
 * process. Under WAL, readers never block, but two WRITERS still serialize —
 * and with no timeout the CLI's write loses the instant it overlaps the
 * daemon's, surfacing as an error whose only remedy is "please re-run".
 *
 * Five seconds is far longer than any single vault write (these are
 * millisecond-scale row inserts) so it costs nothing on an uncontended box,
 * while comfortably covering an overlapping daemon transaction. It is not a
 * substitute for retry logic on a genuinely long-held lock — it's the
 * difference between "wait your turn" and "fail immediately", which is the
 * behaviour a single-file embedded database should have had from the start.
 *
 * Per-connection (not persistent), so it must be re-applied on every open —
 * which is why it lives here rather than in a migration.
 */
export const BUSY_TIMEOUT_MS = 5000;

export interface ConnectionPragmaResult {
  /** True when the connection ended up in WAL mode. False means the FS doesn't support WAL. */
  wal: boolean;
  /** The actual journal_mode SQLite reports — "wal", "delete", "memory", etc. */
  journalMode: string;
}

/**
 * Apply connection-level pragmas (journal mode, synchronous, FK enforcement)
 * and verify WAL took effect. Idempotent — safe to call multiple times on
 * the same connection. Logs a one-time warning per connection when WAL
 * couldn't be applied.
 *
 * Exported for read-side callers (auth-status, mirror-manager, etc.) that
 * open a Database directly without going through initSchema. Setting
 * `journal_mode` on a read-only handle is a no-op but harmless; the
 * useful state is set by whichever writer opens first.
 */
export function applyConnectionPragmas(db: Database): ConnectionPragmaResult {
  // PRAGMA journal_mode returns a row { journal_mode: "wal" } on success.
  // Use `.get()` (not `.exec()`) so we capture the result. Some bun:sqlite
  // versions throw on readonly handles attempting to set journal_mode; treat
  // that as "we couldn't set it, just read the current value" and recover.
  let journalMode: string;
  try {
    const row = db.prepare("PRAGMA journal_mode = WAL").get() as { journal_mode?: string } | null;
    journalMode = (row?.journal_mode ?? "").toLowerCase();
  } catch {
    // Most likely: readonly handle. Read-only opens never write the DB
    // header, so they can't change journal_mode — but they can still query
    // the current mode, which is set by the most recent writer.
    const row = db.prepare("PRAGMA journal_mode").get() as { journal_mode?: string } | null;
    journalMode = (row?.journal_mode ?? "").toLowerCase();
  }
  const wal = journalMode === "wal";

  // synchronous + wal_autocheckpoint only matter when WAL is active. They're
  // harmless under DELETE mode but the rationale is WAL-specific, so gate
  // them on the success path. Both are best-effort — wrap in try to keep
  // readonly handles (which reject writes) from failing the whole open.
  if (wal) {
    try { db.exec("PRAGMA synchronous = NORMAL"); } catch {}
    try { db.exec("PRAGMA wal_autocheckpoint = 1000"); } catch {}
  } else if (journalMode !== "memory" && !APPLY_PRAGMAS_LOGGED.has(db)) {
    // `journalMode === "memory"` ⇒ this is a `:memory:` database, an
    // explicit choice (tests, ephemeral probes) rather than a filesystem
    // limitation. Suppress the warning so the test suite stays quiet;
    // real on-disk vaults that can't host WAL (NFS, some FUSE/Docker
    // volume drivers) still surface the diagnostic.
    APPLY_PRAGMAS_LOGGED.add(db);
    // eslint-disable-next-line no-console
    console.warn(
      `[vault] WAL mode could not be enabled (journal_mode=${journalMode || "unknown"}). ` +
      `The underlying filesystem may not support WAL (NFS, some FUSE/Docker volume drivers). ` +
      `Multi-process concurrent access will be limited to a single writer at a time.`,
    );
  }

  try { db.exec("PRAGMA foreign_keys = ON"); } catch {}

  // Deliberately NOT gated on the WAL branch: SQLITE_BUSY is not WAL-specific,
  // and a rollback-journal DB (the NFS/FUSE fallback above) serializes harder,
  // so it needs the grace more, not less.
  try { db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`); } catch {}

  return { wal, journalMode };
}

/**
 * Initialize database schema. Idempotent — safe to call on every startup.
 */
/** A vault.db stamped with a schema newer than this code: it was written by a newer vault (PLAN §3, fix 4). */
export class NewerSchemaError extends Error {
  constructor(readonly found: number, readonly known: number = SCHEMA_VERSION) {
    super(`vault.db is at schema ${found}, newer than this vault knows (${known}); refusing to migrate it`);
    this.name = "NewerSchemaError";
  }
}

/** Throw NewerSchemaError if the database records a schema newer than READABLE_SCHEMA_VERSION. Reads only. */
export function assertNotNewer(db: Database): void {
  const v = highestStamp(db);
  if (v !== null && v > READABLE_SCHEMA_VERSION) throw new NewerSchemaError(v, READABLE_SCHEMA_VERSION);
}

function highestStamp(db: Database): number | null {
  if (!hasTable(db, "schema_version")) return null;
  const row = db.prepare("SELECT MAX(version) AS v FROM schema_version").get() as { v: number | null } | null;
  return row?.v ?? null;
}

/**
 * The version the most recent initSchema stamped. An older vault that opened this file after a newer one stamps its
 * own, older version later, so the latest stamp (not the highest) says whether the schema is current. On an
 * applied_at tie the lower version wins: a needless full run is safe, a skipped one isn't.
 */
function latestStamp(db: Database): number | null {
  if (!hasTable(db, "schema_version")) return null;
  const row = db.prepare("SELECT version FROM schema_version ORDER BY applied_at DESC, version ASC LIMIT 1").get() as { version: number } | null;
  return row?.version ?? null;
}

/**
 * Whether every step initSchema runs without a schema number is already done. Such a step is additive, so an
 * older engine of the same SCHEMA_VERSION still opens the vault and a rollback stays code-only; but that older
 * engine also stamps the vault current, so the fast path must look for the step's own mark. The rule: **every
 * un-numbered step in initSchema has its check here.** Missing one breaks every vault an older engine opened last
 * (audit L2-01: 0.8 stamps 32 with the path index, 0.9's `kind` column came after, and every type lookup then
 * failed with "no such column: t.kind"). Each check is one catalog read, no writes.
 */
export function unnumberedStepsDone(db: Database): boolean {
  return (
    hasIndex(db, "idx_notes_path_nocase") && // ensurePathNocaseIndex (T-412)
    hasTable(db, "types") && // v34 split (T-643)
    hasTable(db, "record_types") &&
    !hasColumn(db, "tags", "kind") &&
    !hasColumn(db, "tags", "fields") &&
    hasColumn(db, "tags", "created_via") && // ensureTagCreators (T-476)
    hasColumn(db, "types", "max_versions") && // ensureTypeHistoryCap
    (!hasTable(db, "note_versions") || hasColumn(db, "note_versions", "via_kind")) && // ensureRevisionKeyKind (0.9.1)
    (!hasTable(db, "notes") || hasColumn(db, "notes_fts", "transcripts")) && // ensureFtsColumns (0.9.3 fields, T-701 C8 transcripts)
    (!hasTable(db, "notes") || ftsInsertTriggerIsCurrent(db)) && // ensureFtsInsertTrigger (0.9.3)
    hasTable(db, "key_names") && // ensureKeyNames (T-476 picks)
    (!hasTable(db, "attachments") || hasIndex(db, "idx_attachments_path")) // ensureAttachmentsPathIndex (T-684)
  );
}

export function initSchema(db: Database): void {
  // Before anything writes: an older vault must never half-migrate, or re-stamp, a newer database.
  assertNotNewer(db);
  applyConnectionPragmas(db);

  // A vault this code already brought to SCHEMA_VERSION needs nothing more. Every step below is meant to be
  // idempotent, but running them all on each open is not free: on cloud every Durable Object wake did it, reading
  // the vault several times over and (through v5) writing one index row per note (T-412). The stamp is written
  // last, so an open that stopped part way runs everything again. The steps that came without a version bump are
  // checked too (unnumberedStepsDone): an engine of the same SCHEMA_VERSION from before one of them, or a rollback
  // to one, stamps the vault current without making it.
  // A vault a newer engine brought past SCHEMA_VERSION, to a schema this engine reads (READABLE_SCHEMA_VERSION):
  // that engine ran every step below already. Open it as it is, and never stamp it back to an older version.
  const highest = highestStamp(db);
  if (highest !== null && highest > SCHEMA_VERSION) {
    if (!unnumberedStepsDone(db)) {
      ensurePathNocaseIndex(db);
      ensureRevisionKeyKind(db);
      ensureTagCreators(db);
      ensureTypeHistoryCap(db);
      ensureFtsColumns(db);
      ensureFtsInsertTrigger(db);
      ensureKeyNames(db);
      ensureAttachmentsPathIndex(db);
      ensureBuiltinTypes(db);
    }
    rebuildIndexes(db);
    return;
  }
  if (latestStamp(db) === SCHEMA_VERSION && unnumberedStepsDone(db)) {
    // Still heal declared indexed fields (a column or index missing after a restore): a few catalog reads, no
    // writes when nothing is missing.
    ensureBuiltinTypes(db);
    rebuildIndexes(db);
    return;
  }

  // Track whether this is a brand-new DB before SCHEMA_SQL creates tables so
  // legacy pre-v34 tag migrations (v14) don't re-add retired columns to tags.
  const preExistingNotes = hasTable(db, "notes");
  const preExistingTags = hasTable(db, "tags");

  // Check if we need to migrate from v2
  const hasOldTables = hasTable(db, "things");
  if (hasOldTables) {
    migrateFromV2(db);
  }

  db.exec(SCHEMA_SQL);

  // Migrate v3 → v4: add metadata columns
  migrateToV4(db);

  // Migrate v4 → v5: unique path constraint
  migrateToV5(db);

  // Migrate v5 → v6: tag_schemas table (created by SCHEMA_SQL above,
  // this just ensures the table exists for databases created before v6)
  migrateToV6(db);

  // Migrate v6 → v7: tokens table (created by SCHEMA_SQL above,
  // this just ensures the table exists for databases created before v7)
  migrateToV7(db);

  // Migrate v7 → v8: OAuth tables (created by SCHEMA_SQL above,
  // this just ensures the tables exist for databases created before v8)
  migrateToV8(db);

  // Migrate v8 → v9: add vault_name column to oauth_codes
  migrateToV9(db);

  // Migrate v9 → v10: indexed_fields table (created by SCHEMA_SQL above).
  migrateToV10(db);

  // Migrate v10 → v11: backfill updated_at = created_at for legacy rows.
  migrateToV11(db);

  // Migrate v11 → v12: add `scopes` column to tokens for Phase 2 enforcement.
  migrateToV12(db);

  // Migrate v12 → v13: add `scoped_tags` column to tokens for tag-scoped tokens.
  migrateToV13(db);

  // Migrate v13 → v14: tag-data-model reshape. Augment `tags` row with
  // description/fields/relationships/parent_names/timestamps; copy data
  // from the v6-era tag_schemas sidecar and from `_tags/<name>` config
  // notes; drop tag_schemas after copy. See docs/contracts/tag-data-model.md.
  if (preExistingTags || hasTable(db, "tag_schemas")) {
    migrateToV14(db);
  }

  // Migrate v14 → v15: retire the `_schemas/<name>` and `_schema_defaults`
  // notes-as-config sidecars. Copy each `_schemas/<name>` note into the
  // new `note_schemas` table and the `_schema_defaults` mappings into
  // `schema_mappings`. The legacy notes are LEFT IN PLACE — they are
  // inert post-v15 (no resolver reads them) and serve as audit trail.
  migrateToV15(db);

  // Migrate v15 → v16: add `vault_name` column to tokens. Existing rows
  // backfilled to NULL ("server-wide / legacy" semantic) — at the time auth
  // accepted NULL for any vault so pre-v16 pvt_* tokens kept working. (pvt_*
  // validation was dropped at 0.5.0 / vault#282 Stage 2; the column is now
  // vestigial.) See vault#257.
  migrateToV16(db);

  // Migrate v16 → v17: rip the standalone `note_schemas` + `schema_mappings`
  // subsystem. Validation now reads `tags.fields` exclusively. The two
  // tables are dropped wholesale; if a vault carried rows we log a warning
  // naming the dropped schemas/mappings so the operator can recreate them
  // as `tags.fields` if needed. See vault#267.
  migrateToV17(db);

  // Migrate v17 → v18: add `notes.extension TEXT NOT NULL DEFAULT 'md'`.
  // Backward-compat by construction — every existing row defaults to "md"
  // (markdown), unchanged in meaning. See vault#328.
  migrateToV18(db);

  // Migrate v18 → v19: add MCP-mint provenance columns to `tokens`
  // (created_via, parent_jti, revoked_at) for vault#376's manage-token tool.
  // All three are nullable; existing rows backfill to NULL which means
  // "non-MCP-minted, not revoked" — identical pre-v19 semantics.
  migrateToV19(db);

  // Migrate v19 → v20: the `mcp_mint_ledger` table (session-pinned record of
  // hub JWTs minted by the manage-token MCP tool). Created by SCHEMA_SQL's
  // `CREATE TABLE IF NOT EXISTS` above, so this is a no-op confirmation hook
  // — present for symmetry with the other migration steps and to anchor the
  // version bump. See vault#403 (MGT — manage-token mints hub JWTs).
  migrateToV20(db);

  // Migrate v20 → v21: ensure the `triggers` table exists (runtime per-vault
  // webhook triggers). Created by SCHEMA_SQL's CREATE TABLE IF NOT EXISTS
  // above, so this is a defensive confirmation hook for upgrading vaults.
  migrateToV21(db);

  // Migrate v21 → v22: composite index notes(updated_at, id) backing cursor
  // keyset pagination and date_filter on updated_at — both were full table
  // scans. See the 2026-06-10 query-perf measurements.
  migrateToV22(db);

  // Migrate v22 → v23: write-attribution columns on `notes`
  // (created_by/created_via/last_updated_by/last_updated_via) + their indexes.
  // All four nullable; existing rows backfill to NULL ("written before
  // attribution" — we don't fabricate authors for legacy writes). See
  // vault#298.
  migrateToV23(db);

  // Migrate v23 → v24: coerce existing typed-index poison where lossless,
  // leave the rest in place for `doctor` to surface. See vault#553.
  migrateToV24(db);

  // Migrate v24 → v25: rebuild notes_fts with path+content columns +
  // porter stemming, repopulate from every existing note. See vault#551.
  migrateToV25(db);

  // Migrate v25 → v26: add the integer `notes.updated_at_ms` column — the
  // single source of truth for cursor keyset ordering — plus its
  // (updated_at_ms, id) index, and backfill every existing row from its
  // `updated_at` string with a UTC-correct parse. See vault#586.
  migrateToV26(db);

  // Migrate v26 → v27: create the `note_vectors` table (semantic search
  // MVP, EXPERIMENTAL) — one row per embedded note chunk. No backfill loop:
  // every pre-existing note simply has zero rows, which the staleness gate
  // already reads as "needs embedding." See vault semantic-search MVP plan.
  migrateToV27(db);

  // Migrate v27 → v28: fold the lazy unresolved_wikilinks `relationship`
  // column self-heal into the versioned chain (vault#567 item 2). Gated:
  // no table → no-op; 3-column table → no-op; only a pre-#555 2-column
  // table is rebuilt. Does not create the table on vaults that never
  // queued an unresolved link, and does not rewrite notes.
  migrateToV28(db);

  // v29: note-level history, no backfill.
  migrateToV29(db);
  // v30: depth-one history deltas and captured creation time, no backfill.
  migrateToV30(db);
  migrateToV31(db);
  migrateToV32(db);
  // Steps with no version bump. Each has its check in unnumberedStepsDone, or the fast path skips it.
  // A case-insensitive path index for the `path = ? COLLATE NOCASE` lookups (T-412).
  ensurePathNocaseIndex(db);
  // The write stamp: each revision says what kind of key wrote it (0.9.1).
  ensureRevisionKeyKind(db);
  // Who defined each tag/type, for write access's own types (T-476).
  ensureTagCreators(db);
  // How many versions a type's records keep.
  ensureTypeHistoryCap(db);
  // Field values (0.9.3) and attachment transcripts (T-701 C8) in the search index: notes_fts columns, rebuilt once.
  ensureFtsColumns(db);
  // The insert trigger clears a leftover field-text row first (0.9.3).
  ensureFtsInsertTrigger(db);
  // Each key's plain name and kind, for "who wrote it" (T-476 picks, key-names.ts).
  ensureKeyNames(db);
  // Attachment rows by path: the storage gate, the attach check and file release look a path up (T-684).
  ensureAttachmentsPathIndex(db);
  // v34 (T-643): split types & record_types from tags, register 15 built-in parachute/* types, reshape platform records.
  migrateToV34(db, preExistingNotes || preExistingTags);
  // v35 (T-655 Phase 2): one links table, a state per row; delete versions keep the record's outgoing links.
  migrateToV35(db, {
    parseWikilinks,
    parseExternalLinks,
    noteKeys: (n) => noteResolutionKeys({ path: n.path ?? undefined, extension: n.extension ?? undefined, content: n.content ?? "" } as Parameters<typeof noteResolutionKeys>[0]),
    referenceFields: referenceFieldsReader(db),
  });

  // Rebuild any generated columns + indexes declared in indexed_fields.
  // No-op for a fresh vault; idempotent on existing vaults.
  rebuildIndexes(db);

  // Record schema version
  db.prepare("INSERT OR REPLACE INTO schema_version (version, applied_at) VALUES (?, ?)").run(
    SCHEMA_VERSION,
    new Date().toISOString(),
  );
}

/**
 * Field values (0.9.3) and attachment transcripts (T-701 C8) in search: bring notes_fts to the four-column shape of
 * NOTES_FTS_SQL and index every note's field text and transcript text, once. Deliberately NOT a SCHEMA_VERSION bump,
 * like ensurePathNocaseIndex: an older engine of this schema number still opens the vault, reads its search index (its
 * bm25 call names fewer weights; a column it doesn't name gets the default 1.0, and a 0.9.3 engine's literal-search
 * tier counts path and content only, so it ranks a transcript-only hit with the field-only hits, until that engine is
 * updated) and edits it through these same triggers, which live in the file. initSchema's fast
 * path checks for the last column, `transcripts`, instead. A vault in the three-column (0.9.3) shape takes the same
 * one-time rebuild as a two-column one.
 *
 * One transaction (drop, create, rebuild) so a crash leaves the old shape and the next open does it again, never a
 * new but empty index that looks done (the migrateToV25 lesson). The drop makes the old index's pages free and the
 * rebuild writes the new ones: on a Durable Object that is one row write per note plus the index segments, once.
 */
function ensureFtsColumns(db: Database): void {
  if (!hasTable(db, "notes")) return;
  if (hasColumn(db, "notes_fts", "transcripts")) return;
  transaction(db, () => {
    db.exec("DROP TRIGGER IF EXISTS notes_fts_insert");
    db.exec("DROP TRIGGER IF EXISTS notes_fts_delete");
    db.exec("DROP TRIGGER IF EXISTS notes_fts_update");
    db.exec("DROP TRIGGER IF EXISTS attachments_fts_insert");
    db.exec("DROP TRIGGER IF EXISTS attachments_fts_update");
    db.exec("DROP TRIGGER IF EXISTS attachments_fts_move");
    db.exec("DROP TRIGGER IF EXISTS attachments_fts_delete");
    db.exec("DROP TABLE IF EXISTS notes_fts");
    db.exec("DROP VIEW IF EXISTS notes_fts_source");
    db.exec("DROP TABLE IF EXISTS notes_field_text");
    db.exec("DROP TABLE IF EXISTS notes_attachment_text");
    db.exec(NOTES_FTS_SQL);
    db.exec(`INSERT OR REPLACE INTO notes_field_text(note_id, text) SELECT id, t FROM (SELECT id, ${fieldTextSql("metadata")} AS t FROM notes) WHERE t <> ''`);
    db.exec(`INSERT OR REPLACE INTO notes_attachment_text(note_id, text) SELECT id, t FROM (SELECT n.id AS id, ${attachmentTextSql("n.id")} AS t FROM notes n WHERE n.id IN (SELECT note_id FROM attachments)) WHERE t IS NOT NULL`);
    db.exec("INSERT INTO notes_fts(notes_fts) VALUES('rebuild')");
  });
}

function ftsInsertTriggerIsCurrent(db: Database): boolean {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'notes_fts_insert'").get() as
    | { sql: string }
    | undefined;
  return !!row && row.sql.includes("DELETE FROM notes_field_text WHERE note_id = new.id");
}

/**
 * Give a vault that has the earlier insert trigger (which left a stale field-text row in place for a record with no
 * field values) the current one. Unnumbered like ensureFtsColumns, with its check in unnumberedStepsDone. Only the
 * trigger changes: it writes no data and the index stays as it is.
 */
function ensureFtsInsertTrigger(db: Database): void {
  if (!hasTable(db, "notes") || !hasColumn(db, "notes_fts", "fields")) return;
  if (ftsInsertTriggerIsCurrent(db)) return;
  transaction(db, () => {
    db.exec("DROP TRIGGER IF EXISTS notes_fts_insert");
    db.exec(FTS_INSERT_TRIGGER_SQL);
  });
}

function hasColumn(db: Database, table: string, column: string): boolean {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  return rows.some((r) => r.name === column);
}

/**
 * Migrate v3 → v4: add metadata JSON columns to notes and links.
 */
function migrateToV4(db: Database): void {
  if (hasTable(db, "notes") && !hasColumn(db, "notes", "metadata")) {
    db.exec("ALTER TABLE notes ADD COLUMN metadata TEXT DEFAULT '{}'");
  }
  if (hasTable(db, "links") && !hasColumn(db, "links", "metadata")) {
    db.exec("ALTER TABLE links ADD COLUMN metadata TEXT DEFAULT '{}'");
  }
  if (hasTable(db, "attachments") && !hasColumn(db, "attachments", "metadata")) {
    db.exec("ALTER TABLE attachments ADD COLUMN metadata TEXT DEFAULT '{}'");
  }
}

/**
 * Migrate v4 → v5: add UNIQUE constraint on path, normalize existing paths.
 */
function migrateToV5(db: Database): void {
  if (!hasTable(db, "notes")) return;

  // Done once already if either unique path index exists: v5's own, or v18's (path, extension) that replaced it.
  // Checking only v5's made this run on every open of every vault past v18 (T-412): it rewrote no path in the common
  // case, but its dedupe below renamed the second of any two notes whose paths differ only by extension or by case
  // (both allowed since v18) to `<path>-1`, and it rebuilt a path index over every note for v18 to drop again.
  const indexes = db.prepare(
    "SELECT name FROM sqlite_master WHERE type='index' AND name IN ('idx_notes_path_unique', 'idx_notes_path_ext_unique')",
  ).all();
  if (indexes.length > 0) return;

  // Normalize existing paths
  const rows = db.prepare("SELECT id, path FROM notes WHERE path IS NOT NULL").all() as { id: string; path: string }[];
  for (const row of rows) {
    const normalized = normalizePath(row.path);
    if (normalized !== row.path) {
      db.prepare("UPDATE notes SET path = ? WHERE id = ?").run(normalized, row.id);
    }
  }

  // Handle duplicate paths (can happen after normalization) — append note ID suffix
  const dupes = db.prepare(`
    SELECT path, GROUP_CONCAT(id) as ids FROM notes
    WHERE path IS NOT NULL
    GROUP BY path COLLATE NOCASE
    HAVING COUNT(*) > 1
  `).all() as { path: string; ids: string }[];
  for (const dupe of dupes) {
    const ids = dupe.ids.split(",");
    // Keep first, rename the rest
    for (let i = 1; i < ids.length; i++) {
      const newPath = `${dupe.path}-${i}`;
      db.prepare("UPDATE notes SET path = ? WHERE id = ?").run(newPath, ids[i]!);
    }
  }

  // Drop the old non-unique partial index and create a unique one
  db.exec("DROP INDEX IF EXISTS idx_notes_path");
  db.exec("CREATE UNIQUE INDEX idx_notes_path_unique ON notes(path) WHERE path IS NOT NULL");
}

/**
 * Migrate v5 → v6: create tag_schemas table.
 * The table is already in SCHEMA_SQL so it's created for new vaults.
 * This migration handles existing vaults that were created before v6.
 */
function migrateToV6(db: Database): void {
  // SCHEMA_SQL already creates the table via CREATE TABLE IF NOT EXISTS,
  // so this is a no-op for new vaults. For existing vaults where SCHEMA_SQL
  // ran above, the table now exists. Nothing extra needed here — the
  // vault.yaml → DB migration happens at the server level (see server.ts),
  // not at the core schema level, because core doesn't know about config files.
}

/**
 * Migrate v6 → v7: create tokens table.
 * The table is already in SCHEMA_SQL so it's created for new vaults.
 * This migration handles existing vaults that were created before v7.
 */
function migrateToV7(db: Database): void {
  // SCHEMA_SQL already creates the table via CREATE TABLE IF NOT EXISTS,
  // so this is a no-op for new vaults. For existing vaults where SCHEMA_SQL
  // ran above, the table now exists. Nothing extra needed here.
}

function migrateToV8(db: Database): void {
  // SCHEMA_SQL already creates oauth_clients and oauth_codes via
  // CREATE TABLE IF NOT EXISTS. Nothing extra needed here.
}

function migrateToV9(db: Database): void {
  // Add vault_name column to existing oauth_codes tables. Codes predating
  // this migration have NULL vault_name and will fail the token-exchange
  // vault check — acceptable because codes expire in 10 minutes.
  if (hasTable(db, "oauth_codes") && !hasColumn(db, "oauth_codes", "vault_name")) {
    db.exec("ALTER TABLE oauth_codes ADD COLUMN vault_name TEXT");
  }
}

function migrateToV10(db: Database): void {
  // SCHEMA_SQL's CREATE TABLE IF NOT EXISTS covers fresh vaults; this
  // ensures indexed_fields exists on vaults created before v10. No data
  // migration — rebuildIndexes() downstream handles column/index creation
  // if any rows are already present.
}

/**
 * Migrate v10 → v11: backfill `updated_at = created_at` for notes that never
 * received an update. Pre-v11 inserts left `updated_at` NULL, which broke
 * optimistic concurrency for clients that fall back to `createdAt` (the
 * common `updatedAt ?? createdAt` pattern) — the `updated_at IS ?` guard
 * never matched. From v11 onward, `createNote` sets both columns at insert.
 * Idempotent — safe to run on every boot.
 */
function migrateToV11(db: Database): void {
  if (!hasTable(db, "notes")) return;
  db.exec("UPDATE notes SET updated_at = created_at WHERE updated_at IS NULL");
}

/**
 * Migrate v11 → v12: add `scopes` column to tokens. Existing rows get NULL
 * and fall back to legacy `permission` → scopes derivation at read time
 * (see src/scopes.ts:legacyPermissionToScopes). New tokens minted on v12+
 * populate the column explicitly.
 */
function migrateToV12(db: Database): void {
  if (hasTable(db, "tokens") && !hasColumn(db, "tokens", "scopes")) {
    db.exec("ALTER TABLE tokens ADD COLUMN scopes TEXT");
  }
}

/**
 * Migrate v12 → v13: add `scoped_tags` column to tokens. NULL means unscoped
 * (current full-vault behavior); a JSON array of root tag names narrows the
 * token's access to notes carrying one of those tags or a sub-tag thereof
 * (hierarchy expansion via getTagDescendants at auth time). See
 * docs/contracts/tag-scoped-tokens.md.
 */
function migrateToV13(db: Database): void {
  if (hasTable(db, "tokens") && !hasColumn(db, "tokens", "scoped_tags")) {
    db.exec("ALTER TABLE tokens ADD COLUMN scoped_tags TEXT");
  }
}

/**
 * Migrate v13 → v14: tag-data-model reshape (docs/contracts/tag-data-model.md).
 *
 * Augments the `tags` table with five new columns and one timestamp pair,
 * then copies pre-existing data from two notes-as-config sidecars:
 *
 *   - tag_schemas (v6 sidecar) → tags.{description,fields}
 *   - notes at path `_tags/<name>` → tags.parent_names (from metadata.parents)
 *
 * After the copy lands, `tag_schemas` is dropped. The `_tags/<name>` notes
 * are LEFT IN PLACE — they're harmless historical record and a user might
 * have other content there. Future writes go to the tags row directly.
 *
 * Wrapped in BEGIN IMMEDIATE / COMMIT (with a try/catch ROLLBACK) so a
 * crash mid-migration leaves the DB in either pre-v14 or post-v14 state,
 * never half-migrated. Each step remains individually idempotent — the
 * transaction wrap is belt-and-suspenders, not load-bearing — so a future
 * reader who removes the `hasColumn` / `hasTable` guards still gets correct
 * behavior on retry.
 */
function migrateToV14(db: Database): void {
  if (!hasTable(db, "tags")) return;

  const { copiedSchemas, copiedHierarchy } = transaction(db, () => {
    // 1. ALTER TABLE — additive, idempotent.
    const cols: [string, string][] = [
      ["description", "TEXT"],
      ["fields", "TEXT"],
      ["relationships", "TEXT"],
      ["parent_names", "TEXT"],
      ["created_at", "TEXT"],
      ["updated_at", "TEXT"],
    ];
    for (const [col, type] of cols) {
      if (!hasColumn(db, "tags", col)) {
        db.exec(`ALTER TABLE tags ADD COLUMN ${col} ${type}`);
      }
    }

    const now = new Date().toISOString();
    let copiedSchemas = 0;
    let copiedHierarchy = 0;

    // 2. Copy tag_schemas → tags.{description,fields}.
    if (hasTable(db, "tag_schemas")) {
      const rows = db.prepare(
        "SELECT tag_name, description, fields FROM tag_schemas",
      ).all() as { tag_name: string; description: string | null; fields: string | null }[];
      const upsert = db.prepare(
        "INSERT OR IGNORE INTO tags (name, created_at, updated_at) VALUES (?, ?, ?)",
      );
      const update = db.prepare(
        "UPDATE tags SET description = ?, fields = ?, updated_at = ? WHERE name = ?",
      );
      for (const row of rows) {
        upsert.run(row.tag_name, now, now);
        update.run(row.description, row.fields, now, row.tag_name);
        copiedSchemas++;
      }
    }

    // 3. Copy `_tags/<name>` notes' metadata.parents → tags.parent_names.
    // Only runs if the notes table exists (it always does post-SCHEMA_SQL,
    // but stay defensive — initSchema runs SCHEMA_SQL first so this is true).
    if (hasTable(db, "notes")) {
      const tagNotes = db.prepare(
        "SELECT path, metadata FROM notes WHERE path GLOB '_tags/*'",
      ).all() as { path: string; metadata: string | null }[];
      const upsert = db.prepare(
        "INSERT OR IGNORE INTO tags (name, created_at, updated_at) VALUES (?, ?, ?)",
      );
      const update = db.prepare(
        "UPDATE tags SET parent_names = ?, updated_at = ? WHERE name = ?",
      );
      for (const note of tagNotes) {
        const tagName = note.path.slice("_tags/".length);
        if (!tagName) continue;
        let parents: string[] | null = null;
        try {
          const meta = note.metadata ? JSON.parse(note.metadata) : {};
          const raw = meta?.parents;
          if (Array.isArray(raw) && raw.length > 0) {
            const cleaned = raw.filter((p: unknown): p is string => typeof p === "string" && p.length > 0);
            if (cleaned.length > 0) parents = cleaned;
          }
        } catch {
          // Malformed metadata — skip; the note is left untouched.
          continue;
        }
        if (!parents) continue;
        upsert.run(tagName, now, now);
        update.run(JSON.stringify(parents), now, tagName);
        copiedHierarchy++;
      }
    }

    // 4. Backfill timestamps for rows the copies didn't touch.
    db.exec(`UPDATE tags SET created_at = '${now}' WHERE created_at IS NULL`);

    // 5. Drop the sidecar after the copy is complete.
    if (hasTable(db, "tag_schemas")) {
      db.exec("DROP TABLE tag_schemas");
    }

    return { copiedSchemas, copiedHierarchy };
  });

  if (copiedSchemas > 0 || copiedHierarchy > 0) {
    console.error(
      `[vault] migrated to schema v14: copied ${copiedSchemas} tag_schemas + ${copiedHierarchy} _tags/* hierarchies onto tags rows`,
    );
  }
}

/**
 * Migrate v14 → v15: retire `_schemas/<name>` + `_schema_defaults` notes
 * as the canonical source for schema definitions and mapping rules. After
 * this migration the resolver reads from `note_schemas` and
 * `schema_mappings` tables. The legacy notes are LEFT IN PLACE — they're
 * harmless historical record and a user might have other content there.
 *
 * Idempotent: SCHEMA_SQL creates the tables before this runs (CREATE TABLE
 * IF NOT EXISTS); the data copy uses INSERT OR IGNORE so re-running on a
 * post-v15 DB is a no-op. Wrapped in BEGIN/COMMIT so a crash mid-migration
 * leaves the DB in either pre-v15 or post-v15 state, never partial.
 */
function migrateToV15(db: Database): void {
  // note_schemas was dropped in v17; on any v17+ vault (or a v14→v17 skip),
  // this guard returns immediately and the function is effectively dead code.
  // Left in place rather than deleted because removing it would change initSchema's
  // migration call ordering. Safe to delete in a future cleanup.
  if (!hasTable(db, "note_schemas") || !hasTable(db, "notes")) return;

  // Short-circuit: if either destination table already has data, the
  // migration has run before. `||` not `&&` — a vault with schemas but zero
  // mappings (or mappings but zero schemas) is a valid post-v15 state, and
  // re-scanning notes on every boot would be wasted I/O.
  const hasSchemas = (db.prepare(
    "SELECT 1 FROM note_schemas LIMIT 1",
  ).get()) !== null;
  const hasMappings = (db.prepare(
    "SELECT 1 FROM schema_mappings LIMIT 1",
  ).get()) !== null;
  if (hasSchemas || hasMappings) return;

  const { copiedSchemas, copiedMappings } = transaction(db, () => {
    const now = new Date().toISOString();
    let copiedSchemas = 0;
    let copiedMappings = 0;

    // 1. Copy `_schemas/<name>` notes → note_schemas.
    const defRows = db.prepare(
      "SELECT path, metadata FROM notes WHERE path GLOB '_schemas/*'",
    ).all() as { path: string; metadata: string | null }[];
    const insertSchema = db.prepare(
      "INSERT OR IGNORE INTO note_schemas (name, description, fields, required, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
    );
    for (const row of defRows) {
      const name = row.path.slice("_schemas/".length);
      if (!name) continue;
      let description: string | null = null;
      let fields: string | null = null;
      let required: string | null = null;
      try {
        const meta = row.metadata ? JSON.parse(row.metadata) : {};
        if (typeof meta?.description === "string") description = meta.description;
        if (meta?.fields && typeof meta.fields === "object" && !Array.isArray(meta.fields)) {
          fields = JSON.stringify(meta.fields);
        }
        if (Array.isArray(meta?.required)) {
          const cleaned = meta.required.filter((x: unknown): x is string => typeof x === "string");
          if (cleaned.length > 0) required = JSON.stringify(cleaned);
        }
      } catch {
        // Malformed metadata — skip; the note is left alone.
        continue;
      }
      insertSchema.run(name, description, fields, required, now, now);
      copiedSchemas++;
    }

    // 2. Copy `_schema_defaults` note → schema_mappings.
    const mappingNote = db.prepare(
      "SELECT metadata FROM notes WHERE path = '_schema_defaults'",
    ).get() as { metadata: string | null } | null;
    if (mappingNote?.metadata) {
      const insertMapping = db.prepare(
        "INSERT OR IGNORE INTO schema_mappings (schema_name, match_kind, match_value) VALUES (?, ?, ?)",
      );
      const ensureSchemaRow = db.prepare(
        "INSERT OR IGNORE INTO note_schemas (name, created_at, updated_at) VALUES (?, ?, ?)",
      );
      try {
        const meta = JSON.parse(mappingNote.metadata);
        const pathPrefixes = meta?.path_prefixes;
        if (pathPrefixes && typeof pathPrefixes === "object" && !Array.isArray(pathPrefixes)) {
          for (const [prefix, schema] of Object.entries(pathPrefixes as Record<string, unknown>)) {
            if (typeof schema === "string" && schema.length > 0 && prefix.length > 0) {
              // Foreign key requires the schema row to exist; create a stub
              // if the user mapped to a name with no _schemas/<name> note.
              ensureSchemaRow.run(schema, now, now);
              insertMapping.run(schema, "path_prefix", prefix);
              copiedMappings++;
            }
          }
        }
        const tags = meta?.tags;
        if (tags && typeof tags === "object" && !Array.isArray(tags)) {
          for (const [tag, schema] of Object.entries(tags as Record<string, unknown>)) {
            if (typeof schema === "string" && schema.length > 0 && tag.length > 0) {
              ensureSchemaRow.run(schema, now, now);
              insertMapping.run(schema, "tag", tag);
              copiedMappings++;
            }
          }
        }
      } catch {
        // Malformed _schema_defaults — leave both note and table empty;
        // user can fix and re-run.
      }
    }

    return { copiedSchemas, copiedMappings };
  });

  if (copiedSchemas > 0 || copiedMappings > 0) {
    console.error(
      `[vault] migrated to schema v15: copied ${copiedSchemas} _schemas/* + ${copiedMappings} _schema_defaults mappings into note_schemas/schema_mappings`,
    );
  }
}

/**
 * Migrate v15 → v16: per-vault token storage (vault#257).
 *
 * Adds `tokens.vault_name TEXT` (nullable). Existing rows stay NULL —
 * "server-wide / legacy" semantic. At the time, `authenticateVaultRequest`
 * accepted NULL for any vault so pre-v16 pvt_* tokens kept working. (pvt_*
 * validation + the `/vault/<name>/tokens` mint route were both removed at
 * 0.5.0 / vault#282 Stage 2 — the column + index are now vestigial; the
 * index still speeds the per-vault `listTokens` cleanup listing.)
 *
 * Wrapped in BEGIN IMMEDIATE / COMMIT (with try/catch ROLLBACK) per the
 * v14/v15 wrap pattern from vault#251 — the column add and index create
 * are individually idempotent (`hasColumn` / IF NOT EXISTS), but the
 * transaction means a crash mid-migration leaves either pre-v16 or
 * post-v16 state, never partial.
 */
function migrateToV16(db: Database): void {
  if (!hasTable(db, "tokens")) return;

  // Two responsibilities, separated so the index lands for both fresh
  // vaults (SCHEMA_SQL already created the column) and upgrading v15
  // vaults (column missing). Index creation lives outside the wrapped
  // ALTER block so a fresh vault — where the column exists but the index
  // doesn't — still gets it.
  if (!hasColumn(db, "tokens", "vault_name")) {
    transaction(db, () => {
      db.exec("ALTER TABLE tokens ADD COLUMN vault_name TEXT");
      db.exec("CREATE INDEX IF NOT EXISTS idx_tokens_vault_name ON tokens(vault_name)");
    });
    return;
  }

  // Column exists (fresh vault from SCHEMA_SQL, or post-upgrade vault).
  // Make sure the index exists too. IF NOT EXISTS makes this a no-op on
  // the steady-state path.
  db.exec("CREATE INDEX IF NOT EXISTS idx_tokens_vault_name ON tokens(vault_name)");
}

/**
 * Migrate v16 → v17: rip `note_schemas` + `schema_mappings` (vault#267).
 *
 * The two-table validation subsystem from v15 turned out to be a parallel
 * path to `tags.fields` with zero operator usage. v17 drops both tables
 * outright. Fresh vaults never see them; upgrading vaults lose them.
 *
 * If an upgrading vault DID carry rows (which Aaron's didn't, but a future
 * operator's might), the migration logs the dropped names + mapping rules
 * so the operator can re-create them as `tags.fields` declarations on the
 * relevant tag rows. We don't try to auto-migrate path_prefix mappings —
 * the new validation surface is tag-axis only, and a path_prefix → tag
 * translation has no faithful one-to-one shape.
 *
 * Wrapped in BEGIN IMMEDIATE / COMMIT / ROLLBACK per the v14/v15/v16
 * pattern from vault#251 — DROP TABLE statements are individually atomic,
 * but the wrap means a crash mid-migration leaves either pre-v17 or
 * post-v17 state, never partial.
 */
function migrateToV17(db: Database): void {
  const hasNoteSchemas = hasTable(db, "note_schemas");
  const hasSchemaMappings = hasTable(db, "schema_mappings");
  if (!hasNoteSchemas && !hasSchemaMappings) return;

  // Snapshot any data so the operator can recreate as `tags.fields` if
  // needed. Read BEFORE the transaction so we don't lose the warning if
  // the DROP fails (the COMMIT below atomically swaps state).
  let droppedSchemas: { name: string; description: string | null }[] = [];
  let droppedMappings: { schema_name: string; match_kind: string; match_value: string }[] = [];
  if (hasNoteSchemas) {
    droppedSchemas = db.prepare(
      "SELECT name, description FROM note_schemas",
    ).all() as { name: string; description: string | null }[];
  }
  if (hasSchemaMappings) {
    droppedMappings = db.prepare(
      "SELECT schema_name, match_kind, match_value FROM schema_mappings",
    ).all() as { schema_name: string; match_kind: string; match_value: string }[];
  }

  transaction(db, () => {
    // Drop the index first — the index references the table; SQLite would
    // tear it down on DROP TABLE but the explicit DROP keeps the order
    // obvious if a future migration reads from sqlite_master mid-flight.
    db.exec("DROP INDEX IF EXISTS idx_schema_mappings_match");
    // schema_mappings has an FK to note_schemas — drop it first.
    if (hasSchemaMappings) {
      db.exec("DROP TABLE schema_mappings");
    }
    if (hasNoteSchemas) {
      db.exec("DROP TABLE note_schemas");
    }
  });

  if (droppedSchemas.length > 0 || droppedMappings.length > 0) {
    const schemaNames = droppedSchemas.map((s) => s.name).join(", ");
    const tagMappings = droppedMappings.filter((m) => m.match_kind === "tag");
    const pathMappings = droppedMappings.filter((m) => m.match_kind === "path_prefix");
    const lines: string[] = [
      `[vault] migrated to schema v17 (vault#267): note_schemas + schema_mappings retired.`,
    ];
    if (droppedSchemas.length > 0) {
      lines.push(`  dropped schemas (${droppedSchemas.length}): ${schemaNames}`);
    }
    if (tagMappings.length > 0) {
      const list = tagMappings.map((m) => `${m.match_value}→${m.schema_name}`).join(", ");
      lines.push(
        `  dropped tag mappings (${tagMappings.length}): ${list}`,
        `  recreate as \`tags.fields\` declarations on the relevant tag rows.`,
      );
    }
    if (pathMappings.length > 0) {
      const list = pathMappings.map((m) => `${m.match_value}→${m.schema_name}`).join(", ");
      lines.push(
        `  dropped path_prefix mappings (${pathMappings.length}): ${list}`,
        `  no path-prefix-driven validation in v17 — file vault#267 if you need this.`,
      );
    }
    console.error(lines.join("\n"));
  }
}

/**
 * Migrate v17 → v18: add `notes.extension TEXT NOT NULL DEFAULT 'md'`
 * (vault#328) AND widen the path-uniqueness index from `(path)` to
 * `(path, extension)` so two notes can share a path differing only by
 * extension (`Recipes/pasta` with both .md and .csv variants).
 *
 * Backward-compat by construction — every existing row defaults to "md",
 * so the new composite-index uniqueness collapses to the v5
 * "(path WHERE NOT NULL) is unique" behavior on existing data. Wrapped
 * in BEGIN IMMEDIATE / COMMIT / ROLLBACK per the v14+ pattern.
 */
function migrateToV18(db: Database): void {
  if (!hasTable(db, "notes")) return;

  // Two responsibilities (column add + index swap) — both idempotent
  // individually. Wrap in one transaction so an upgrading v17 vault
  // ends up at exactly v17 or v18, never partial.
  const needsColumn = !hasColumn(db, "notes", "extension");
  const indexes = db.prepare(
    "SELECT name FROM sqlite_master WHERE type='index' AND name IN ('idx_notes_path_unique', 'idx_notes_path_ext_unique')",
  ).all() as { name: string }[];
  const hasOldUnique = indexes.some((r) => r.name === "idx_notes_path_unique");
  const hasNewUnique = indexes.some((r) => r.name === "idx_notes_path_ext_unique");
  if (!needsColumn && hasNewUnique && !hasOldUnique) return;

  transaction(db, () => {
    if (needsColumn) {
      db.exec("ALTER TABLE notes ADD COLUMN extension TEXT NOT NULL DEFAULT 'md'");
    }
    if (hasOldUnique) {
      db.exec("DROP INDEX idx_notes_path_unique");
    }
    if (!hasNewUnique) {
      db.exec(
        "CREATE UNIQUE INDEX idx_notes_path_ext_unique ON notes(path, extension) WHERE path IS NOT NULL",
      );
    }
  });
}

/**
 * Migrate v18 → v19: add `created_via`, `parent_jti`, `revoked_at` columns
 * to `tokens` so manage-token can attribute mints to the MCP session that
 * minted them, scope its list+revoke to those tokens, and soft-revoke
 * (preserving the audit trail).
 *
 * All three columns are nullable; existing rows backfill to NULL with
 * back-compat semantics — `created_via IS NULL` matches the CLI/REST-mint
 * provenance, `revoked_at IS NULL` matches "still active". Idempotent —
 * the column-existence guard means the migration is safe to re-run on a
 * post-v19 vault. See vault#376.
 */
function migrateToV19(db: Database): void {
  if (!hasTable(db, "tokens")) return;
  const cols: [string, string][] = [
    ["created_via", "TEXT"],
    ["parent_jti", "TEXT"],
    ["revoked_at", "TEXT"],
  ];
  for (const [col, type] of cols) {
    if (!hasColumn(db, "tokens", col)) {
      db.exec(`ALTER TABLE tokens ADD COLUMN ${col} ${type}`);
    }
  }
}

/**
 * Migrate v19 → v20: ensure the `mcp_mint_ledger` table exists. SCHEMA_SQL's
 * `CREATE TABLE IF NOT EXISTS` already covers fresh vaults AND upgrading
 * vaults (SCHEMA_SQL runs unconditionally on every open before the migration
 * steps), so this is a defensive no-op confirmation — there is no ALTER to
 * perform. Kept as a named step so the version-bump arc reads cleanly and a
 * future column addition has an obvious home. See vault#403 (MGT).
 */
function migrateToV20(db: Database): void {
  if (hasTable(db, "mcp_mint_ledger")) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS mcp_mint_ledger (
      jti TEXT PRIMARY KEY,
      parent_jti TEXT NOT NULL,
      vault_name TEXT NOT NULL,
      label TEXT NOT NULL,
      scopes TEXT,
      scoped_tags TEXT,
      created_at TEXT NOT NULL,
      expires_at TEXT,
      revoked_at TEXT
    )
  `);
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_mcp_mint_ledger_session ON mcp_mint_ledger(parent_jti, vault_name)",
  );
}

/**
 * Migrate v20 → v21: ensure the `triggers` table exists (runtime per-vault
 * webhook triggers — vault frictionless-channel-setup PR 1). SCHEMA_SQL's
 * `CREATE TABLE IF NOT EXISTS` already covers fresh AND upgrading vaults
 * (it runs unconditionally before the migration steps), so this is a
 * defensive no-op confirmation for vaults created before v21. The reserved
 * keyword `when` is quoted in the column definition. Idempotent.
 */
function migrateToV21(db: Database): void {
  if (hasTable(db, "triggers")) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS triggers (
      name TEXT PRIMARY KEY,
      events TEXT NOT NULL DEFAULT '[]',
      "when" TEXT NOT NULL DEFAULT '{}',
      action TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `);
}

/**
 * Migrate v21 → v22: composite B-tree on notes(updated_at, id).
 *
 * Two query shapes ride it (2026-06-10 perf measurements — both were full
 * table scans + temp-B-tree sorts before):
 *
 *   1. Cursor keyset pagination (vault#313): the predicate
 *      `updated_at > ? OR (updated_at = ? AND id > ?)` with
 *      `ORDER BY updated_at ASC, id ASC` matches the composite key exactly,
 *      so a "since last checked" poll seeks straight to the watermark and
 *      streams in order — no scan, no sort.
 *   2. `date_filter: { field: "updated_at" }` range queries (incremental
 *      rebuild flows, vault#285 1.5).
 *
 * Lives here (not SCHEMA_SQL) following the idx_tokens_vault_name precedent:
 * migrations run after every column-shape change, so the index statement
 * never races an older table shape. Fresh vaults reach this through the
 * same initSchema path — CREATE INDEX IF NOT EXISTS is idempotent.
 */
function migrateToV22(db: Database): void {
  if (!hasTable(db, "notes")) return;
  db.exec("CREATE INDEX IF NOT EXISTS idx_notes_updated ON notes(updated_at, id)");
}

/**
 * Migrate v22 → v23: per-identity + per-interface write attribution
 * (vault#298). Adds four nullable columns to `notes` and an index on each so
 * "what did Mathilda write" / "what came in via the meeting-ingest surface"
 * are indexed lookups, not scans:
 *
 *   created_by        — principal (actor) of the first write
 *   created_via       — interface/channel of the first write
 *   last_updated_by   — principal of the most recent write
 *   last_updated_via  — interface/channel of the most recent write
 *
 * `*_by` is the JWT `sub` (or an operator / `token:<id>` label for non-JWT
 * auth); `*_via` is the channel (`mcp`, `surface:<name>`, `agent:<id>`,
 * `nostr:<pubkey>`, `operator`/`cli`, `api`). All four NULL on legacy rows — we deliberately do
 * NOT backfill an author for writes that predate attribution; NULL reads as
 * "unknown / pre-attribution," distinct from any real principal.
 *
 * Columns live here (not SCHEMA_SQL's index block) following the
 * idx_tokens_vault_name / idx_notes_updated precedent: SCHEMA_SQL runs before
 * the migration steps, so an upgrading v22 vault doesn't yet have the columns
 * when that block evaluates. Fresh vaults get the columns from the CREATE
 * TABLE above and the indexes from this same path. All idempotent — the
 * column-existence guard + CREATE INDEX IF NOT EXISTS make re-runs no-ops.
 */
function migrateToV23(db: Database): void {
  if (!hasTable(db, "notes")) return;
  const cols = ["created_by", "created_via", "last_updated_by", "last_updated_via"];
  for (const col of cols) {
    if (!hasColumn(db, "notes", col)) {
      db.exec(`ALTER TABLE notes ADD COLUMN ${col} TEXT`);
    }
  }
  for (const col of cols) {
    db.exec(`CREATE INDEX IF NOT EXISTS idx_notes_${col} ON notes(${col})`);
  }
}

/** Sentinel returned by {@link coerceIndexedValue} when no lossless conversion exists. */
const NOT_COERCIBLE = Symbol("not-coercible");

/** Full JSON-number grammar — used to gate string→number coercion to values that round-trip exactly. */
const JSON_NUMBER_RE = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?$/;

/**
 * Decide the lossless coercion (if any) for a single poisoned indexed-field
 * value, given `jt` — the SQLite `json_type()` of its CURRENT value (the
 * SAME vocabulary `doctor`'s `findMixedTypeIndexedFieldNotes` compares
 * against: "text", "integer", "real", "true", "false", "array", "object")
 * — and `targetSqliteType`, the field's declared storage class ("INTEGER"
 * or "TEXT"). Returns the coerced value, or {@link NOT_COERCIBLE} when no
 * exact round-trip conversion exists — the caller leaves the value
 * untouched (never deletes or nulls note data).
 *
 * Coercible cases (vault#553 Decision D):
 *   - INTEGER target, TEXT source: a clean numeric string ("5", "5.5",
 *     "-3") → the JSON number, ONLY when `String(Number(str)) === str`
 *     (exact round-trip — rejects "5.50", scientific-notation reformats,
 *     and anything outside safe double precision that wouldn't survive the
 *     trip). "true"/"false" (exact string match) → the JSON boolean.
 *   - TEXT target, INTEGER/REAL/boolean source: a number or boolean → its
 *     JSON string form via `String(value)` — always exact for finite JS
 *     numbers and booleans within IEEE-754 double precision.
 * Never coercible: array/object/null values in either direction, or a TEXT
 * value that isn't a clean number/boolean string (e.g. "four", "5,000").
 */
function coerceIndexedValue(
  value: unknown,
  jt: string,
  targetSqliteType: string,
): unknown | typeof NOT_COERCIBLE {
  if (targetSqliteType === "INTEGER") {
    if (jt !== "text" || typeof value !== "string") return NOT_COERCIBLE;
    if (value === "true") return true;
    if (value === "false") return false;
    if (JSON_NUMBER_RE.test(value)) {
      const n = Number(value);
      if (Number.isFinite(n) && String(n) === value) return n;
    }
    return NOT_COERCIBLE;
  }
  if (targetSqliteType === "TEXT") {
    if ((jt === "true" || jt === "false") && typeof value === "boolean") {
      return jt; // "true" / "false" — the json_type string IS the target text
    }
    if ((jt === "integer" || jt === "real") && typeof value === "number") {
      const s = String(value);
      if (Number(s) === value) return s;
    }
    return NOT_COERCIBLE;
  }
  return NOT_COERCIBLE;
}

/**
 * Migrate v23 → v24: typed-index poison coercion (vault#553 Decision D).
 *
 * For every declared indexed field (`indexed_fields` — the SSOT from
 * `core/src/indexed-fields.ts`) and every note whose `metadata.<field>` JSON
 * type disagrees with the field's declared sqlite storage class — reusing
 * `doctor`'s `findMixedTypeIndexedFieldNotes` (`core/src/doctor.ts`) as the
 * DETECTOR, the exact same query that powers the `mixed_type_indexed_field`
 * finding, so migration and diagnostic can never disagree on what counts as
 * poisoned:
 *
 *   - COERCE where {@link coerceIndexedValue} finds a lossless conversion —
 *     rewrites `notes.metadata` in place (the generated `meta_<field>`
 *     column re-derives via `json_extract` automatically; nothing else to
 *     touch).
 *   - LEAVE IN PLACE everything else. NEVER DELETE OR NULL NOTE DATA in a
 *     startup migration — a non-coercible value (e.g. `"hello"` in an
 *     integer field) stays exactly as written and remains visible via
 *     `doctor`'s `mixed_type_indexed_field` finding for the operator to
 *     clean up deliberately.
 *
 * Rewrites happen at the JS level — `SELECT metadata` → `JSON.parse` →
 * mutate the one field → `JSON.stringify` → single-row `UPDATE ... WHERE id
 * = ?` (two bound params) — rather than SQL `json_set`, so the migration
 * stays portable to a narrower json1 surface (Cloudflare DO SQLite; flagged
 * for the wire reviewer to confirm). Detection still uses
 * `json_extract`/`json_type`/`json_valid`, the same functions the indexed
 * generated columns and `doctor` already depend on everywhere in this
 * codebase — not a new cross-runtime risk. One row at a time also means this
 * never approaches SQLite's bound-parameter ceiling regardless of how many
 * notes are poisoned (no batched `WHERE id IN (...)`).
 *
 * Idempotent: every step is naturally re-runnable (a coerced value now
 * agrees with the declared type and is never re-detected as a mismatch; a
 * left-in-place value re-detects identically and is re-skipped identically).
 * Safe on a vault with zero indexed fields (the field-list guard short-
 * circuits before any table scan) and safe to run on every boot, matching
 * the unconditional-migration-function idiom the rest of this file uses.
 */
function migrateToV24(db: Database): void {
  if (!hasTable(db, "notes") || !hasTable(db, "indexed_fields")) return;
  const fields = listIndexedFields(db);
  if (fields.length === 0) return;

  let coerced = 0;
  let left = 0;

  transaction(db, () => {
    const readStmt = db.prepare("SELECT metadata FROM notes WHERE id = ?");
    const updateStmt = db.prepare("UPDATE notes SET metadata = ? WHERE id = ?");

    for (const f of fields) {
      const mismatches = findMixedTypeIndexedFieldNotes(db, f.field, f.sqliteType);
      for (const { id, jt } of mismatches) {
        const row = readStmt.get(id) as { metadata: string | null } | null;
        if (!row?.metadata) continue;
        let meta: unknown;
        try {
          meta = JSON.parse(row.metadata);
        } catch {
          continue; // shouldn't happen — findMixedTypeIndexedFieldNotes already filters to json_valid rows
        }
        if (!meta || typeof meta !== "object" || Array.isArray(meta)) continue;
        const obj = meta as Record<string, unknown>;
        if (!(f.field in obj)) continue;
        const coercedValue = coerceIndexedValue(obj[f.field], jt, f.sqliteType);
        if (coercedValue === NOT_COERCIBLE) {
          left++;
          continue;
        }
        obj[f.field] = coercedValue;
        updateStmt.run(JSON.stringify(obj), id);
        coerced++;
      }
    }
  });

  if (coerced > 0 || left > 0) {
    console.error(
      `[vault] migrated to schema v24 (vault#553): typed-index poison scan — coerced ${coerced} value(s) to their declared indexed type; left ${left} non-coercible value(s) in place (see \`doctor\`'s mixed_type_indexed_field finding for cleanup).`,
    );
  }
}

/**
 * Migrate v24 → v25: rebuild `notes_fts` to index BOTH `path` (title) and
 * `content` as separate weighted FTS5 columns, with Porter stemming added
 * to the tokenizer (vault#551 WS2B/C — the Reliability & Usability
 * Program's interim-harness finding: a note's title/path was completely
 * unsearchable pre-v25, which both defeated title-biased ranking and was a
 * plain recall gap on its own).
 *
 * `notes_fts` is an EXTERNAL CONTENT table (`content='notes'`) — the FTS5
 * index is a side structure over `notes`, not a copy of the data itself, so
 * changing its column shape means DROP + CREATE, not `ALTER`. FTS5 virtual
 * tables don't support `ALTER TABLE ... ADD COLUMN` the way ordinary tables
 * do. The three sync triggers are defined ON `notes` (`AFTER INSERT/UPDATE/
 * DELETE ON notes`), not on `notes_fts` itself, so dropping `notes_fts`
 * does NOT drop them automatically — they're dropped explicitly FIRST
 * (referencing the old single-column shape, they'd fail on the very next
 * note write if left in place against the new table) and recreated
 * immediately after in the new two-column form. SCHEMA_SQL carries the
 * identical CREATE VIRTUAL TABLE + trigger definitions for fresh vaults;
 * this function is the upgrade path for a vault that already has the old
 * shape.
 *
 * External-content tables start EMPTY after a bare CREATE — unlike a normal
 * table, there's no data to inherit from the old dropped table (FTS5 stores
 * its own inverted-index structures, not a row-for-row copy). The
 * repopulation pass below re-derives every row from `notes` directly, so
 * this migration is self-contained (it does NOT read from the old
 * `notes_fts` — that data is gone the moment DROP TABLE runs).
 *
 * ALL-OR-NOTHING (generalist review, #565): the entire DROP + CREATE +
 * trigger-recreate + repopulation sequence runs inside a SINGLE
 * `transaction`, not just the repopulation loop. A crash partway through
 * with the DDL committed but the index empty would otherwise be
 * unrecoverable — the recreated table already has the `path` column, so the
 * `hasColumn(db, "notes_fts", "path")` guard would report "done" and never
 * retry, leaving search permanently empty. Wrapping the whole sequence means a
 * rollback restores the pre-v25 single-column shape (no `path`), so the
 * guard correctly re-detects "not migrated" and the next boot re-runs it —
 * correct-by-construction rather than dependent on the DDL fully
 * completing.
 *
 * Idempotent via `hasColumn(db, "notes_fts", "path")` (checked first — a
 * vault already on the v25 shape, including every fresh vault, no-ops
 * immediately; `PRAGMA table_info` returns `[]` for a nonexistent table and
 * the declared columns for an FTS5 virtual table, so the shared helper is
 * correct here without a separate `hasTable` pre-check).
 * Cross-runtime: DROP/CREATE VIRTUAL TABLE, triggers, and the repopulation
 * SELECT/INSERT are all standard FTS5 + SQL surface — no bun-only
 * functions — but `tokenize='porter unicode61'` and the two-column
 * external-content shape are new usage for this codebase; flagged for the
 * wire reviewer to confirm against Cloudflare DO SQLite's FTS5 build (the
 * hosted door's async Store backend is not shipped yet — see `store.ts`'s
 * `BunSqliteStore` doc comment — so this is unverified-until-that-lands,
 * not a regression against a working path). Porter is part of the same
 * FTS5 extension registration as unicode61 (not a separately-enabled
 * module) and `PRAGMA table_info` on a virtual table is standard SQLite,
 * so the expected risk surface is narrow, but it hasn't been exercised
 * against DO SQLite directly.
 */
function migrateToV25(db: Database): void {
  if (!hasTable(db, "notes")) return;
  if (hasColumn(db, "notes_fts", "path")) return;

  console.error(
    "[vault] migrating to schema v25 (vault#551): rebuilding notes_fts with path+content columns and porter stemming...",
  );

  // The ENTIRE sequence — DROP triggers + table, CREATE the new virtual
  // table, CREATE the three sync triggers, AND repopulate — runs inside ONE
  // transaction so it's strictly all-or-nothing (generalist review, #565).
  //
  // Why this matters: if the DDL ran outside the transaction (only the
  // repopulation transacted, the pre-review shape), a crash between
  // "CREATE VIRTUAL TABLE" and the end of repopulation would leave a
  // recreated-but-EMPTY notes_fts — and the idempotency guard
  // (`hasColumn(db, "notes_fts", "path")`) would see the new `path` column
  // and report the migration "done" on the next boot, so search stays
  // PERMANENTLY empty with no retry. Worse, a crash before the CREATE TRIGGERs would leave
  // future writes unindexed too. Wrapping the whole thing means a rollback
  // restores the pre-v25 shape (single `content` column, no `path`), so the
  // guard correctly reports "not migrated" and the next boot re-runs it
  // cleanly — the guard becomes correct-by-construction rather than relying
  // on the DDL having fully completed. The reviewer verified CREATE VIRTUAL
  // TABLE + CREATE TRIGGER execute fine inside bun's `BEGIN IMMEDIATE …
  // COMMIT`; a DO backend routes the same block through `transactionSync`
  // (see core/src/txn.ts) with the identical commit-on-return /
  // rollback-on-throw contract.
  let repopulated = 0;
  transaction(db, () => {
    db.exec("DROP TRIGGER IF EXISTS notes_fts_insert");
    db.exec("DROP TRIGGER IF EXISTS notes_fts_delete");
    db.exec("DROP TRIGGER IF EXISTS notes_fts_update");
    db.exec("DROP TABLE IF EXISTS notes_fts");

    db.exec(`
      CREATE VIRTUAL TABLE notes_fts USING fts5(
        path,
        content,
        content='notes',
        content_rowid='rowid',
        tokenize='porter unicode61'
      )
    `);
    db.exec(`
      CREATE TRIGGER notes_fts_insert AFTER INSERT ON notes BEGIN
        INSERT INTO notes_fts(rowid, path, content) VALUES (new.rowid, COALESCE(new.path, ''), new.content);
      END
    `);
    db.exec(`
      CREATE TRIGGER notes_fts_delete AFTER DELETE ON notes BEGIN
        INSERT INTO notes_fts(notes_fts, rowid, path, content) VALUES('delete', old.rowid, COALESCE(old.path, ''), old.content);
      END
    `);
    db.exec(`
      CREATE TRIGGER notes_fts_update AFTER UPDATE OF content, path ON notes BEGIN
        INSERT INTO notes_fts(notes_fts, rowid, path, content) VALUES('delete', old.rowid, COALESCE(old.path, ''), old.content);
        INSERT INTO notes_fts(rowid, path, content) VALUES (new.rowid, COALESCE(new.path, ''), new.content);
      END
    `);

    const rows = db.prepare("SELECT rowid, path, content FROM notes").all() as {
      rowid: number;
      path: string | null;
      content: string | null;
    }[];
    const insert = db.prepare("INSERT INTO notes_fts(rowid, path, content) VALUES (?, ?, ?)");
    for (const row of rows) {
      insert.run(row.rowid, row.path ?? "", row.content ?? "");
      repopulated++;
    }
  });

  console.error(
    `[vault] migrated to schema v25 (vault#551): notes_fts rebuilt with path+content columns + porter stemming; repopulated ${repopulated} note(s).`,
  );
}

/**
 * Migrate v25 → v26: integer `notes.updated_at_ms` as the single source of
 * truth for cursor keyset ordering (vault#586).
 *
 * THE BUG this closes: the `(updated_at, id)` cursor keyset used THREE
 * inconsistent orderings of `updated_at` that agree only when every timestamp
 * is canonical `.toISOString()` output — TEXT-lexicographic walk order, a
 * canonical-ISO boundary string compared as TEXT, and a `Date.parse`-derived
 * millis watermark that read space-form timestamps in LOCAL time. Import
 * stores frontmatter timestamps VERBATIM, so aged/imported vaults carry
 * non-canonical `updated_at` (`2024-11-02 14:30:00` space-form, `+02:00`
 * offset, no-`Z`) — under which the three orderings diverge and cursor
 * pagination silently skipped notes, re-delivered rows in a loop, or 400'd the
 * whole walk. A single integer column makes walk-order, keyset boundary, and
 * watermark ONE numeric ordering.
 *
 * Backfill parse (`timestampToMs`) is UTC-correct — it does NOT use
 * `Date.parse` for zone-less forms (the live bug was space-form read as LOCAL
 * time). A genuinely unparseable `updated_at` falls back to the row's
 * `created_at` ms, then to a stable sentinel ({@link UNPARSEABLE_UPDATED_AT_MS})
 * — never NULL, never a throw.
 *
 * ALL-OR-NOTHING (matches the #565 migrateToV25 pattern): the ALTER + backfill
 * run inside a SINGLE `transaction`. If the ALTER committed but the backfill
 * then crashed, a column-presence-only guard would see the column on the next
 * boot and skip — leaving rows with NULL `updated_at_ms` and a permanently
 * broken keyset. Wrapping the whole sequence means a rollback removes the
 * column too, so the next boot re-detects "not migrated" and re-runs cleanly.
 * The index create lives OUTSIDE the wrapped block (`CREATE INDEX IF NOT
 * EXISTS`) so a fresh vault — column already present from SCHEMA_SQL — still
 * gets the index.
 *
 * SELF-HEALING (generalist review nit 1): the backfill is NOT gated on column
 * absence — it runs whenever ANY row has a NULL `updated_at_ms`, via a single
 * `WHERE updated_at_ms IS NULL` pass that serves BOTH the fresh-ALTER case
 * (every row NULL right after ADD COLUMN) AND the leak case (a row that slipped
 * in with NULL while the column already existed). The leak is real: a
 * schema-v2-era vault upgrades through `migrateFromV2`, whose
 * `INSERT INTO notes … SELECT` omits `updated_at_ms`, landing rows with NULL
 * even though SCHEMA_SQL created the column — a column-presence guard would
 * skip them forever (the exact keyset-invisibility class this migration
 * closes). Steady state (column present, zero NULLs) does a single cheap
 * COUNT and no writes.
 */
function migrateToV26(db: Database): void {
  if (!hasTable(db, "notes")) return;

  const needsColumn = !hasColumn(db, "notes", "updated_at_ms");
  // Backfill runs when the column is being added OR when any existing row
  // carries a NULL keyset key (self-heal). A steady-state boot short-circuits
  // here on the cheap COUNT and touches nothing.
  let pending = needsColumn;
  if (!needsColumn) {
    const nulls = (
      db.prepare("SELECT COUNT(*) AS n FROM notes WHERE updated_at_ms IS NULL").get() as { n: number }
    ).n;
    pending = nulls > 0;
  }

  if (pending) {
    let backfilled = 0;
    let fellBack = 0;
    transaction(db, () => {
      if (needsColumn) {
        db.exec("ALTER TABLE notes ADD COLUMN updated_at_ms INTEGER");
      }
      // One `WHERE updated_at_ms IS NULL` pass covers both cases: right after
      // ALTER every row is NULL; on a self-heal only the leaked rows are.
      const rows = db.prepare(
        "SELECT id, created_at, updated_at FROM notes WHERE updated_at_ms IS NULL",
      ).all() as { id: string; created_at: string | null; updated_at: string | null }[];
      const update = db.prepare("UPDATE notes SET updated_at_ms = ? WHERE id = ?");
      for (const row of rows) {
        // `updated_at` is the ordering authority; fall back to `created_at`
        // (legacy rows can carry NULL updated_at), then the stable sentinel.
        let ms = timestampToMs(row.updated_at);
        if (ms === null) {
          ms = timestampToMs(row.created_at);
          fellBack++;
        }
        if (ms === null) ms = UNPARSEABLE_UPDATED_AT_MS;
        update.run(ms, row.id);
        backfilled++;
      }
    });
    if (backfilled > 0) {
      console.error(
        `[vault] migrated to schema v26 (vault#586): backfilled updated_at_ms for ${backfilled} note(s)` +
          (needsColumn ? "" : " (self-heal — NULL keyset keys on an existing column)") +
          (fellBack > 0 ? ` (${fellBack} fell back to created_at / sentinel for an unparseable updated_at)` : "") +
          `.`,
      );
    }
  }

  // Index lives outside the ALTER transaction (idx_tokens_vault_name /
  // idx_notes_updated precedent): a fresh vault has the column from SCHEMA_SQL
  // but not yet the index, so this ensures it for both paths. Idempotent.
  db.exec("CREATE INDEX IF NOT EXISTS idx_notes_updated_ms ON notes(updated_at_ms, id)");
}

/**
 * Migrate v26 → v27: the `note_vectors` table (semantic search MVP,
 * EXPERIMENTAL — `SEMANTIC-MVP-PLAN.md`). Created by SCHEMA_SQL's
 * `CREATE TABLE IF NOT EXISTS` above, so on a FRESH vault this is a no-op
 * confirmation hook (same pattern as `migrateToV7`/`V20`/`V21` — the table
 * is new, not a column added to existing rows). On an EXISTING vault
 * upgrading through this version, the `CREATE TABLE IF NOT EXISTS` +
 * `CREATE INDEX IF NOT EXISTS` calls create it for the first time.
 *
 * Deliberately NO backfill loop, and no embedding call of any kind — this
 * function never resolves an `EmbeddingProvider` or does network/CPU work.
 * "Backfill" for existing notes is implicit and free: every note that
 * predates this migration simply has ZERO rows in the (now-created, empty)
 * `note_vectors` table, which `core/src/embedding/staleness.ts:planStaleness`
 * already treats as "stale — needs embedding" (no existing row at a given
 * `chunk_ix` ⇒ stale). The async drain (self-host: the `onNote` hook +
 * its sweep; cloud: the DO-alarm drain) discovers this pending work by
 * scanning for notes lacking a fresh vector row — the exact same "queue is
 * implicit in the diff, not a separate table" property the `updated_at_ms`
 * self-heal above relies on. So this migration is intentionally ALL
 * schema, zero data movement — the whole point of "enqueue, never embed
 * inside the migration."
 *
 * Wrapped in a transaction for symmetry with `migrateToV25`/`V26` (a
 * multi-statement DDL block should commit or roll back as one unit), even
 * though there's no row data to lose here.
 */
function migrateToV27(db: Database): void {
  transaction(db, () => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS note_vectors (
        note_id      TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
        chunk_ix     INTEGER NOT NULL DEFAULT 0,
        vector       BLOB NOT NULL,
        dims         INTEGER NOT NULL,
        model        TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        embedded_at  TEXT NOT NULL,
        PRIMARY KEY (note_id, chunk_ix)
      )
    `);
    db.exec("CREATE INDEX IF NOT EXISTS idx_note_vectors_stale ON note_vectors(model, content_hash)");
  });
}

/**
 * Migrate v27 → v28: version the unresolved_wikilinks relationship-column
 * self-heal that used to run lazily on first touch (vault#567 item 2).
 *
 * COST: this does NOT rewrite every vault on open. `ensureRelationshipColumn`
 * gates on PRAGMA table_info:
 *   - table missing (most vaults — lazy creation, never queued a dangling
 *     link) → return immediately, no CREATE;
 *   - `relationship` already present (post-#555 / fresh 3-column table) →
 *     return immediately;
 *   - pre-#555 2-column table only → one atomic 4-statement rebuild of
 *     `unresolved_wikilinks` (typically tiny; not a notes rewrite).
 * Subsequent opens are the same PRAGMA no-op. The per-touch lazy call in
 * `wikilinks.ts` stays as a no-op safety net after this version.
 */
function migrateToV28(db: Database): void {
  ensureRelationshipColumn(db);
}

/** Add history tables and indexes without moving existing note data. */
function migrateToV29(db: Database): void {
  transaction(db, () => {
    db.exec(`
-- note_blobs + note_versions (v29, vault#524): note-level version history.
--
-- STORAGE. A version row is skinny; the BODY lives once per distinct content,
-- keyed by its sha256, in note_blobs. A metadata-only edit on a 116 KB note
-- costs one ~300-byte version row and a no-op \`INSERT OR IGNORE\` on the blob —
-- the whole answer to "does every little update store an entirely new copy?"
-- Live \`notes.content\` stays on \`notes\`: no join on the hot read path.
--
-- encoding IS NULL FOR EVERY ORDINARY ROW IN v29. NULL means "content_hash
-- names a WHOLE blob". It exists so the PR-2 compactor can rewrite an old row
-- to reference a delta (setting a format marker) with no second migration and
-- no version-id change. The ONE non-NULL value v29 ever writes is the literal
-- 'overflow', on a delete tombstone for a note whose body exceeded
-- VERSION_MAX_BYTES: the row records that the note WAS deleted and how big it
-- was, with content_hash NULL because the bytes were never blobbed. A delete
-- must never be blocked by history (see history.ts captureVersion step 5).
-- A restore marker copied from that tombstone also retains overflow encoding
-- and a NULL hash, including after the note has been recreated.
--
-- content_hash IS NULLABLE, and it is nullable ONLY for that overflow
-- tombstone or its copied restore marker. Every consumer must filter NULL —
-- in particular gcBlobs's \`NOT IN (SELECT content_hash ...)\` MUST carry
-- \`WHERE content_hash IS NOT NULL\`, or one NULL in the subquery makes the
-- whole NOT IN evaluate to NULL and the sweep silently deletes nothing.
--
-- NO \`REFERENCES notes(id) ON DELETE CASCADE\` — the one deviation from
-- note_vectors above, deliberate. deleteNote writes a final op='delete' row and
-- the \`notes\` row then goes away; a cascade would delete the only surviving
-- copy at the instant it became the only copy. Deleted-note history is reaped
-- by the configurable sweep (history.deleted_retention_days) or an explicit
-- erase, never by the FK.
--
-- content_hash DOES have a real FK to note_blobs with the default NO ACTION,
-- so SQLite itself enforces the one invariant refcount GC protects: deleting a
-- still-referenced blob raises instead of silently orphaning a version.
-- foreign_keys is turned ON per connection in applyConnectionPragmas
-- (schema.ts:486) — but inside a SWALLOWING try/catch, so on a handle where
-- the pragma throws there is no FK enforcement at all and no signal. The
-- NOT EXISTS guard on every blob delete is therefore the PRIMARY defence and
-- the FK is the backstop, not the other way round (§4.6).
CREATE TABLE IF NOT EXISTS note_blobs (
  hash       TEXT PRIMARY KEY,
  content    TEXT NOT NULL,
  byte_size  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS note_versions (
  note_id       TEXT NOT NULL,
  version_ix    INTEGER NOT NULL,
  content_hash  TEXT REFERENCES note_blobs(hash),
  path          TEXT,
  metadata      TEXT,
  extension     TEXT,
  superseded_at TEXT NOT NULL,
  actor         TEXT,
  via           TEXT,
  op            TEXT NOT NULL,
  content_len   INTEGER NOT NULL,
  encoding      TEXT,
  PRIMARY KEY (note_id, version_ix)
);
-- list/get (newest first) + the prune walk.
CREATE INDEX IF NOT EXISTS idx_note_versions_note ON note_versions(note_id, version_ix DESC);
-- the age half of retention + the deleted-note sweep.
CREATE INDEX IF NOT EXISTS idx_note_versions_superseded ON note_versions(superseded_at);
-- refcount GC: "is any version still pointing at this blob?" This index is
-- what keeps gcBlobs's per-vault-open anti-join off a full table scan; the
-- boot sweep runs it on an opted-in vault's open path (§4.6).
CREATE INDEX IF NOT EXISTS idx_note_versions_hash ON note_versions(content_hash);
    `);
  });
}

/** Add delta representation and creation time without moving prior rows. */
function migrateToV30(db: Database): void {
  transaction(db, () => {
    if (hasTable(db, "note_blobs") && !hasColumn(db, "note_blobs", "encoding")) db.exec("ALTER TABLE note_blobs ADD COLUMN encoding TEXT");
    if (hasTable(db, "note_blobs") && !hasColumn(db, "note_blobs", "delta_of")) db.exec("ALTER TABLE note_blobs ADD COLUMN delta_of TEXT REFERENCES note_blobs(hash)");
    if (hasTable(db, "note_versions") && !hasColumn(db, "note_versions", "created_at")) db.exec("ALTER TABLE note_versions ADD COLUMN created_at TEXT");
    // SCHEMA_SQL runs before migrations: the index must be created here.
    db.exec("CREATE INDEX IF NOT EXISTS idx_note_blobs_delta_of ON note_blobs(delta_of)");
  });
}

function hasTable(db: Database, name: string): boolean {
  const row = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(name);
  return !!row;
}

/**
 * Migrate from v2 (things/thing_tags/edges/tools) to v3 (notes/note_tags/links).
 */
function migrateFromV2(db: Database): void {
  const alreadyMigrated = hasTable(db, "notes");
  if (alreadyMigrated) return;

  // Disable FK checks during migration to allow dropping tables freely
  db.exec("PRAGMA foreign_keys = OFF");

  // Drop old FTS, triggers, and tables that will be recreated with new schema
  db.exec("DROP TRIGGER IF EXISTS things_fts_insert");
  db.exec("DROP TRIGGER IF EXISTS things_fts_delete");
  db.exec("DROP TRIGGER IF EXISTS things_fts_update");
  db.exec("DROP TABLE IF EXISTS things_fts");

  // Rename old tags table so we can create the new simplified one
  // (old tags has display_name, schema_json, etc. — new one is just name)
  db.exec("ALTER TABLE tags RENAME TO _old_tags");

  // Create new tables
  db.exec(SCHEMA_SQL);

  // Migrate things → notes
  db.exec(`
    INSERT INTO notes (id, content, created_at, updated_at)
    SELECT id, content, created_at, updated_at FROM things WHERE status = 'active'
  `);

  // Collect tag names from thing_tags, renaming known ones
  // We insert into the new tags table (which only has a 'name' column)
  db.exec(`
    INSERT OR IGNORE INTO tags (name)
    SELECT DISTINCT CASE
      WHEN tag_name = 'note' THEN 'daily'
      WHEN tag_name = 'daily-note' THEN 'daily'
      ELSE tag_name
    END
    FROM thing_tags
  `);

  // Migrate thing_tags → note_tags
  db.exec(`
    INSERT OR IGNORE INTO note_tags (note_id, tag_name)
    SELECT tt.thing_id, CASE
      WHEN tt.tag_name = 'note' THEN 'daily'
      WHEN tt.tag_name = 'daily-note' THEN 'daily'
      ELSE tt.tag_name
    END
    FROM thing_tags tt
    WHERE tt.thing_id IN (SELECT id FROM notes)
  `);

  // Migrate edges → links
  db.exec(`
    INSERT OR IGNORE INTO links (source_id, via, relationship, written, text_key, state, target_id, bound_at, created_at)
    SELECT source_id, 'direct', relationship, target_id, lower(target_id), 'bound', target_id, created_at, created_at FROM edges
    WHERE source_id IN (SELECT id FROM notes) AND target_id IN (SELECT id FROM notes)
  `);

  // Drop old tables
  db.exec("DROP TABLE IF EXISTS thing_tags");
  db.exec("DROP TABLE IF EXISTS edges");
  db.exec("DROP TABLE IF EXISTS tools");
  db.exec("DROP TABLE IF EXISTS things");
  db.exec("DROP TABLE IF EXISTS _old_tags");

  // Re-enable FK checks
  db.exec("PRAGMA foreign_keys = ON");
}

/** Import receipts deliberately survive version retention and erasure. */
function migrateToV31(db: Database): void {
  transaction(db, () => db.exec(`
    CREATE TABLE IF NOT EXISTS history_import_runs (
      run_id TEXT PRIMARY KEY,
      source_fingerprint TEXT NOT NULL,
      tip TEXT NOT NULL,
      options_digest TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('applying', 'complete')),
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS history_import_receipts (
      note_id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL REFERENCES history_import_runs(run_id),
      state_digest TEXT NOT NULL,
      imported_count INTEGER NOT NULL,
      retained_count INTEGER NOT NULL,
      pruned_imported INTEGER NOT NULL,
      pruned_native INTEGER NOT NULL,
      completed_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS history_import_refs (
      note_id TEXT NOT NULL REFERENCES history_import_receipts(note_id),
      import_ix INTEGER NOT NULL CHECK(import_ix >= 0),
      source_commit TEXT NOT NULL,
      source_blob TEXT NOT NULL,
      PRIMARY KEY(note_id, import_ix)
    );
  `));
}

function hasIndex(db: Database, name: string): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?").get(name);
}

/**
 * Index paths without case (T-412). Every path lookup (getNoteByPath, a reference field's target, wikilink
 * resolution, if_exists) asks `path = ? COLLATE NOCASE`, and the only path index left was v18's case-sensitive
 * unique `(path, extension)`, so each lookup read every note. This index answers them; it is not unique, so path
 * uniqueness stays exactly v18's: `(path, extension)`, case-sensitive. Also drops the plain `idx_notes_path` wherever
 * an older SCHEMA_SQL left it (it duplicates the leading column of v18's index). Building it writes one index row
 * per note, once.
 *
 * Deliberately NOT a SCHEMA_VERSION bump: an extra index changes nothing an older engine reads or writes, while a
 * bump would make an older engine refuse the vault (NewerSchemaError), so rolling a deploy back would take every
 * vault it had opened offline. initSchema's fast path checks for this index instead.
 */
function ensurePathNocaseIndex(db: Database): void {
  if (!hasTable(db, "notes")) return;
  transaction(db, () => {
    db.exec("DROP INDEX IF EXISTS idx_notes_path");
    db.exec("CREATE INDEX IF NOT EXISTS idx_notes_path_nocase ON notes(path COLLATE NOCASE) WHERE path IS NOT NULL");
  });
}

/**
 * Index attachment rows by `path` (T-684 0.5). The byte-serve scope gate, the attach check and the file release after
 * a delete each ask which rows hold a path; without this every ask read every attachment row. Not unique: one file
 * may hang on several records. Deliberately NOT a SCHEMA_VERSION bump, as ensurePathNocaseIndex: an extra index
 * changes nothing an older engine reads or writes. initSchema's fast path checks for it.
 */
function ensureAttachmentsPathIndex(db: Database): void {
  if (!hasTable(db, "attachments")) return;
  db.exec("CREATE INDEX IF NOT EXISTS idx_attachments_path ON attachments(path)");
}

/**
 * Ensure every built-in `parachute/*` type has a row in `types` (`origin = 'builtin'`, `hidden = 1`).
 * Their definitions come from the engine's registry (builtin-types.ts); the DB row anchors foreign keys
 * on `record_types` and holds any user-added fields. Idempotent, cheap no-op when all exist. A built-in added later (T-668 `parachute/notification`) gets its row on the next open, with no migration.
 */
export function ensureBuiltinTypes(db: Database): void {
  if (!hasTable(db, "types")) return;
  // one read: the built-in rows, and a renamed built-in's old name of any origin (an import or a store-level write
  // before this engine may have left it as a plain type)
  const olds = Object.keys(RENAMED_BUILTINS);
  const rows = db
    .prepare(`SELECT name, origin FROM types WHERE origin = 'builtin' OR name IN (${olds.map(() => "?").join(", ")})`)
    .all(...olds) as { name: string; origin: string }[];
  const existing = new Set(rows.filter((r) => r.origin === "builtin").map((r) => r.name));
  const renamed = Object.entries(RENAMED_BUILTINS).filter(([from]) => rows.some((r) => r.name === from));
  for (const [from, to] of renamed) renameBuiltinType(db, from, to);
  if (renamed.length === 0 && existing.size >= BUILTINS.length && BUILTINS.every((b) => existing.has(b.type))) return;
  const now = new Date().toISOString();
  const upsert = db.prepare(`
    INSERT INTO types (name, description, fields, parents, relationships, origin, hidden, created_at, updated_at)
    VALUES (?, ?, '{}', '[]', NULL, 'builtin', 1, ?, ?)
    ON CONFLICT(name) DO UPDATE SET
      origin = 'builtin',
      hidden = 1,
      description = excluded.description
  `);
  transaction(db, () => {
    for (const b of BUILTINS) {
      upsert.run(b.type, b.description, now, now);
    }
  });
}

/**
 * T-734: `parachute/bundle` became `parachute/setup` with no SCHEMA_VERSION bump (before public beta). A vault a
 * schema-34/35 engine wrote keeps a `parachute/bundle` type row and records typed with it; on open, their types move
 * to `parachute/setup` and the old row goes. Record contents, `updated_at` and write stamps are untouched: only the
 * type name changes, as a `manage-types` rename would. Input that still says `parachute/bundle` (an older app build)
 * is translated as a legacy name (builtin-types.ts), so it keeps working.
 */
function renameBuiltinType(db: Database, from: string, to: string): void {
  const def = BUILTINS.find((b) => b.type === to)!;
  const now = new Date().toISOString();
  transaction(db, () => {
    db.prepare(`
      INSERT INTO types (name, description, fields, parents, relationships, origin, hidden, created_at, updated_at)
      SELECT ?, ?, fields, '[]', NULL, 'builtin', 1, created_at, ? FROM types WHERE name = ?
      ON CONFLICT(name) DO NOTHING
    `).run(to, def.description, now, from);
    // both rows (a rollback wrote the old one again): fields a person added to either are kept, the new row's first
    const both = db.prepare("SELECT name, fields FROM types WHERE name IN (?, ?)").all(from, to) as { name: string; fields: string | null }[];
    if (both.length === 2) {
      const [oldF, newF] = [from, to].map((n) => parseJsonObjectSafe(both.find((r) => r.name === n)!.fields));
      // not a field the engine declares on the built-in: its definition is the registry's
      const added = Object.fromEntries(Object.entries(oldF!).filter(([k]) => !(k in def.fields)));
      const merged = { ...added, ...newF };
      if (Object.keys(merged).length > Object.keys(newF!).length) db.prepare("UPDATE types SET fields = ? WHERE name = ?").run(JSON.stringify(merged), to);
    }
    db.prepare("INSERT OR IGNORE INTO record_types (note_id, type_name) SELECT note_id, ? FROM record_types WHERE type_name = ?").run(to, from);
    // a field a person indexed on the old type keeps its declarer, or the store would prune its column
    if (hasTable(db, "indexed_fields")) {
      const rows = db.prepare("SELECT field, declarer_tags FROM indexed_fields WHERE declarer_tags LIKE ?").all(`%${JSON.stringify(from)}%`) as { field: string; declarer_tags: string }[];
      for (const r of rows) {
        const names = parseJsonStringArray(r.declarer_tags);
        if (!names.includes(from)) continue;
        db.prepare("UPDATE indexed_fields SET declarer_tags = ? WHERE field = ?").run(JSON.stringify([...new Set(names.map((n) => (n === from ? to : n)))]), r.field);
      }
    }
    db.prepare("DELETE FROM record_types WHERE type_name = ?").run(from);
    db.prepare("DELETE FROM types WHERE name = ?").run(from);
  });
}

function ensureRecordNamesView(db: Database): void {
  db.exec(`
    CREATE VIEW IF NOT EXISTS record_names AS
      SELECT note_id, type_name AS name, 'type' AS space FROM record_types
      UNION ALL
      SELECT note_id, tag_name AS name, 'tag' AS space FROM note_tags
  `);
}

function parseJsonStringArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((x): x is string => typeof x === "string" && x.length > 0);
  } catch {
    return [];
  }
}

function parseJsonObjectSafe(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {}
  return {};
}

function hasNonEmptyJsonObj(raw: string | null | undefined): boolean {
  if (!raw || raw === "" || raw === "{}" || raw === "null") return false;
  return Object.keys(parseJsonObjectSafe(raw)).length > 0;
}

function hasNonEmptyJsonArr(raw: string | null | undefined): boolean {
  if (!raw || raw === "" || raw === "[]" || raw === "null") return false;
  return parseJsonStringArray(raw).length > 0;
}

/**
 * Migrate to schema v34 (T-643):
 * - Separates `types` + `record_types` from plain `tags` + `note_tags`.
 * - Registers every built-in `parachute/*` types (`origin = 'builtin'`, `hidden = 1`), and sets `hidden = 1` on `guide` and `template`.
 * - Reshapes existing platform records using the one pure `reshape()` function below the door (never changing write stamps or updated_at).
 * - Converts skill subtypes cleanly by adding `parachute/skill` and detaching `skill` as a parent.
 * - Moves any non-conforming, clashing, out-of-path trust, or duplicate singleton/unique built-in into `parachute/held` whole (never drops data).
 * - Rebuilds `tags` without `fields`, `relationships`, `parent_names`, `kind`.
 *
 * One atomic transaction; idempotent.
 */
export function migrateToV34(db: Database, preExisting = true): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS types (
      name          TEXT PRIMARY KEY,
      description   TEXT,
      fields        TEXT NOT NULL DEFAULT '{}',
      parents       TEXT NOT NULL DEFAULT '[]',
      relationships TEXT,
      origin        TEXT NOT NULL DEFAULT 'user',
      hidden        INTEGER NOT NULL DEFAULT 0,
      created_at    TEXT,
      updated_at    TEXT,
      created_by    TEXT,
      created_via   TEXT,
      max_versions  INTEGER
    );
    CREATE TABLE IF NOT EXISTS record_types (
      note_id   TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
      type_name TEXT NOT NULL REFERENCES types(name) ON UPDATE CASCADE,
      PRIMARY KEY (note_id, type_name)
    );
    CREATE INDEX IF NOT EXISTS record_types_by_type ON record_types(type_name, note_id);
    CREATE INDEX IF NOT EXISTS idx_record_types_note ON record_types(note_id, type_name);
  `);

  const needsSplit =
    hasTable(db, "tags") &&
    (hasColumn(db, "tags", "fields") ||
      hasColumn(db, "tags", "kind") ||
      hasColumn(db, "tags", "parent_names") ||
      hasColumn(db, "tags", "relationships"));

  if (!needsSplit) {
    ensureBuiltinTypes(db);
    ensureRecordNamesView(db);
    return;
  }

  type OldTagRow = {
    name: string;
    description: string | null;
    fields: string | null;
    relationships: string | null;
    parent_names: string | null;
    kind: string | null;
    created_at: string | null;
    updated_at: string | null;
    created_by: string | null;
    created_via: string | null;
  };

  const hasKind = hasColumn(db, "tags", "kind");
  const hasFields = hasColumn(db, "tags", "fields");
  const hasRel = hasColumn(db, "tags", "relationships");
  const hasParents = hasColumn(db, "tags", "parent_names");
  const hasCreatedBy = hasColumn(db, "tags", "created_by");
  const hasCreatedVia = hasColumn(db, "tags", "created_via");

  const now = new Date().toISOString();

  transaction(db, () => {
      const oldTags = db
        .prepare(
          `SELECT name,
                  description,
                  ${hasFields ? "fields" : "NULL"} AS fields,
                  ${hasRel ? "relationships" : "NULL"} AS relationships,
                  ${hasParents ? "parent_names" : "NULL"} AS parent_names,
                  ${hasKind ? "kind" : "NULL"} AS kind,
                  created_at,
                  updated_at,
                  ${hasCreatedBy ? "created_by" : "NULL"} AS created_by,
                  ${hasCreatedVia ? "created_via" : "NULL"} AS created_via
             FROM tags`,
        )
        .all() as OldTagRow[];

      const oldTagByName = new Map<string, OldTagRow>(oldTags.map((r) => [r.name, r]));

      // Determine pre-v34 parent graph and effective types
      const childrenByParent = new Map<string, Set<string>>();
      const isParentSet = new Set<string>();
      for (const r of oldTags) {
        const parents = parseJsonStringArray(r.parent_names);
        for (const p of parents) {
          isParentSet.add(p);
          let kids = childrenByParent.get(p);
          if (!kids) childrenByParent.set(p, (kids = new Set()));
          kids.add(r.name);
        }
      }

      const preV34TypeSet = new Set<string>();
      for (const r of oldTags) {
        if (
          r.kind === "type" ||
          hasNonEmptyJsonObj(r.fields) ||
          hasNonEmptyJsonArr(r.parent_names) ||
          isParentSet.has(r.name)
        ) {
          preV34TypeSet.add(r.name);
        }
      }

      // Check whether pre-v34 `view` carries core's starter-ontology view-pack fields
      const oldView = oldTagByName.get("view");
      const oldViewFields = oldView ? parseJsonObjectSafe(oldView.fields) : {};
      const isCoreViewPack =
        !!oldView &&
        ("query" in oldViewFields || ("kind" in oldViewFields && ("lane_by" in oldViewFields || "date_field" in oldViewFields)));

      // Collect all transitive subtypes of `skill` (lower-cased, excluding `skill` itself)
      const skillSubtypes = new Set<string>();
      {
        const stack: string[] = [];
        for (const p of childrenByParent.keys()) {
          if (p.toLowerCase() === "skill") stack.push(p);
        }
        const visited = new Set<string>();
        while (stack.length > 0) {
          const cur = stack.pop()!;
          for (const child of childrenByParent.get(cur) ?? []) {
            const lc = child.toLowerCase();
            if (visited.has(lc)) continue;
            visited.add(lc);
            if (lc !== "skill") skillSubtypes.add(lc);
            stack.push(child);
          }
        }
      }

      // 1. Register every built-in type
      const insertType = db.prepare(`
        INSERT INTO types (name, description, fields, parents, relationships, origin, hidden, created_at, updated_at, created_by, created_via)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(name) DO UPDATE SET
          description = excluded.description,
          fields = excluded.fields,
          parents = excluded.parents,
          relationships = excluded.relationships,
          origin = excluded.origin,
          hidden = excluded.hidden,
          created_at = excluded.created_at,
          updated_at = excluded.updated_at,
          created_by = excluded.created_by,
          created_via = excluded.created_via
      `);
      for (const b of BUILTINS) {
        // Preserve any user-added fields if a row with the exact built-in name already existed
        const prior = oldTagByName.get(b.type);
        let userFields = "{}";
        if (prior && hasNonEmptyJsonObj(prior.fields)) {
          const parsed = parseJsonObjectSafe(prior.fields);
          const extra: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(parsed)) {
            if (!(k in b.fields)) extra[k] = v;
          }
          userFields = JSON.stringify(extra);
        }
        insertType.run(
          b.type,
          b.description,
          userFields,
          "[]",
          null,
          "builtin",
          1,
          prior?.created_at ?? now,
          prior?.updated_at ?? now,
          null,
          null,
        );
      }

      // 2. Copy user types into `types`
      for (const r of oldTags) {
        if (!preV34TypeSet.has(r.name)) continue;
        if (isBuiltinType(r.name)) continue;
        if (isLegacyParachuteName(r.name) || isReservedParachuteName(r.name)) continue;
        if (r.name.toLowerCase() === "skill") continue;
        // Strip `skill` from parents of skill subtypes (§8.1: built-ins have no subtypes)
        const rawParents = parseJsonStringArray(r.parent_names);
        const parents = skillSubtypes.has(r.name.toLowerCase())
          ? rawParents.filter((p) => p.toLowerCase() !== "skill")
          : rawParents;
        const hidden = r.name === "guide" || r.name === "template" ? 1 : 0;
        const fieldsJson = hasNonEmptyJsonObj(r.fields) ? JSON.stringify(parseJsonObjectSafe(r.fields)) : "{}";
        insertType.run(
          r.name,
          r.description ?? null,
          fieldsJson,
          JSON.stringify(parents),
          r.relationships ?? null,
          "user",
          hidden,
          r.created_at ?? now,
          r.updated_at ?? now,
          r.created_by ?? null,
          r.created_via ?? null,
        );
      }

      // 3. Load all notes and their pre-v34 memberships
      const allNotes = db
        .prepare("SELECT id, path, extension, content, metadata FROM notes ORDER BY created_at ASC, id ASC")
        .all() as { id: string; path: string | null; extension: string | null; content: string | null; metadata: string | null }[];

      const noteTagsMap = new Map<string, string[]>();
      const rawNoteTags = db.prepare("SELECT note_id, tag_name FROM note_tags ORDER BY note_id, tag_name").all() as {
        note_id: string;
        tag_name: string;
      }[];
      for (const nt of rawNoteTags) {
        let list = noteTagsMap.get(nt.note_id);
        if (!list) noteTagsMap.set(nt.note_id, (list = []));
        list.push(nt.tag_name);
      }

      // First pass: reshape every record and collect skill paths so sub-files (`Skills/brand/voice`) are recognized
      type PendingRecord = {
        id: string;
        path: string | null;
        extension: string | null;
        content: string;
        originalMetadataRaw: string;
        originalFields: Record<string, unknown>;
        types: string[];
        tags: string[];
        fields: Record<string, unknown>;
      };

      const pending: PendingRecord[] = [];
      const skillPaths: string[] = [];

      for (const n of allNotes) {
        const names = noteTagsMap.get(n.id) ?? [];
        const initTypes = names.filter((nm) => preV34TypeSet.has(nm));
        const initTags = names.filter((nm) => !preV34TypeSet.has(nm));
        const origFields = parseJsonObjectSafe(n.metadata);

        const recHasCoreViewFields =
          "query" in origFields ||
          ("kind" in origFields && ("lane_by" in origFields || "date_field" in origFields));
        const shaped = reshape(
          {
            types: initTypes,
            tags: initTags,
            fields: origFields,
            path: n.path,
            extension: n.extension,
          },
          {
            isCoreViewPack: recHasCoreViewFields,
            migrateSkills: true,
            skillSubtypes,
            migrateAppletSettingsByPath: true,
          },
        );

        if (shaped.types.includes("parachute/skill") && n.path) {
          skillPaths.push(n.path);
        }

        pending.push({
          id: n.id,
          path: n.path,
          extension: n.extension,
          content: n.content ?? "",
          originalMetadataRaw: n.metadata ?? "{}",
          originalFields: origFields,
          types: shaped.types,
          tags: shaped.tags,
          fields: shaped.fields,
        });
      }

      // Second pass: validate built-in records (pinned paths, singletons, unique fields, schema); hold non-conforming records whole
      const seenSingletons = new Set<string>();
      const seenUnique = new Map<string, Set<string>>(); // `${type}:${field}` -> Set<value>
      const insertRecordType = db.prepare("INSERT OR IGNORE INTO record_types (note_id, type_name) VALUES (?, ?)");
      const updateMetadataOnly = db.prepare("UPDATE notes SET metadata = ? WHERE id = ?");
      const ensureUserType = db.prepare(
        "INSERT OR IGNORE INTO types (name, description, fields, parents, relationships, origin, hidden, created_at, updated_at) VALUES (?, NULL, '{}', '[]', NULL, 'user', 0, ?, ?)",
      );

      const finalNoteTags: { note_id: string; tag_name: string }[] = [];
      const referencedTags = new Set<string>();
      const referencedTypes = new Set<string>();

      for (const rec of pending) {
        const matchedBuiltins = builtinsIn(rec.types);
        const holdRecord = (was: string, why: string) => {
          const nonBuiltinTypes = rec.types.filter((t) => !isBuiltinType(t));
          rec.types = ["parachute/held", ...nonBuiltinTypes];
          rec.fields = heldFields(rec.originalFields, was, why);
        };

        if (matchedBuiltins.length > 1) {
          holdRecord(matchedBuiltins[0]!.type, `multiple built-in types on one record: ${matchedBuiltins.map((b) => b.type).join(", ")}`);
        } else if (matchedBuiltins.length === 1 && matchedBuiltins[0]!.type !== "parachute/held") {
          const b = matchedBuiltins[0]!;
          const reasons: string[] = [];

          // Pinned trust path check
          if (b.pinned && !pathMatchesPinned(b.pinned, rec.path)) {
            reasons.push(`${b.type} must live at ${"exact" in b.pinned ? b.pinned.exact : b.pinned.prefix + "..."}`);
          }
          // Trust records allow no other type and no tags
          if (b.cls === "trust") {
            const extraTypes = rec.types.filter((t) => t !== b.type);
            if (extraTypes.length > 0) reasons.push(`trust record cannot carry other types (${extraTypes.join(", ")})`);
            if (rec.tags.length > 0) reasons.push(`trust record cannot carry tags (${rec.tags.join(", ")})`);
          }
          // Check strict schema validation
          const isSkillSubfile =
            b.type === "parachute/skill" &&
            !!rec.path &&
            skillPaths.some((p) => p !== rec.path && rec.path!.startsWith(`${p}/`));
          const val = validateBuiltinRecord(b, rec.fields, { content: rec.content, isSkillSubfile });
          for (const v of val.violations) reasons.push(v.message);

          // Singleton check
          if (reasons.length === 0 && b.singleton) {
            if (seenSingletons.has(b.type)) {
              reasons.push(`duplicate singleton ${b.type}`);
            } else {
              seenSingletons.add(b.type);
            }
          }

          // Unique scalar field check (slug, subject)
          if (reasons.length === 0) {
            for (const [fname, fspec] of Object.entries(b.fields)) {
              if (!fspec.unique) continue;
              const fv = rec.fields[fname];
              if (typeof fv === "string" && fv !== "") {
                const key = `${b.type}:${fname}`;
                let set = seenUnique.get(key);
                if (!set) seenUnique.set(key, (set = new Set()));
                if (set.has(fv)) {
                  reasons.push(`duplicate unique ${fname}="${fv}" on ${b.type}`);
                } else {
                  set.add(fv);
                }
              }
            }
          }

          if (reasons.length > 0) {
            holdRecord(b.type, reasons.join("; "));
          }
        } else if (matchedBuiltins.length === 0) {
          // Record sitting at a pinned trust path without the right trust type -> hold it
          const expectedTrust = pinnedTrustTypeForPath(rec.path);
          if (expectedTrust) {
            holdRecord(expectedTrust, `record at pinned trust path "${rec.path}" does not carry ${expectedTrust}`);
          }
        }

        // Persist types
        for (const t of rec.types) {
          if (!isBuiltinType(t)) {
            ensureUserType.run(t, now, now);
          }
          insertRecordType.run(rec.id, t);
          referencedTypes.add(t);
        }

        // Collect plain tags (never overlapping a type name)
        for (const tg of rec.tags) {
          if (isBuiltinType(tg) || isReservedParachuteName(tg)) continue;
          finalNoteTags.push({ note_id: rec.id, tag_name: tg });
          referencedTags.add(tg);
        }

        // Write reshaped metadata ONLY if it changed — never touching write stamps or updated_at!
        const nextMetaRaw = JSON.stringify(rec.fields);
        if (nextMetaRaw !== rec.originalMetadataRaw) {
          updateMetadataOnly.run(nextMetaRaw, rec.id);
        }
      }

      // 4. Drop empty migrated legacy types (`view` if core view pack had 0 remaining records)
      if (isCoreViewPack && !referencedTypes.has("view")) {
        db.prepare(
          "DELETE FROM types WHERE origin = 'user' AND name = 'view' AND NOT EXISTS (SELECT 1 FROM record_types WHERE type_name = 'view')",
        ).run();
      }

      // 5. Rebuild `tags` (slim) and `note_tags` (plain labels only).
      // All old rows are already in memory (`oldTags`, `finalNoteTags`, `referencedTags`) inside
      // this atomic transaction. Drop child (`note_tags`) before parent (`tags`) and recreate both
      // directly so the migration succeeds even when `PRAGMA foreign_keys = ON` cannot be disabled
      // (Cloudflare Durable Object SQLite).
      const typeNamesNow = new Set(
        (db.prepare("SELECT name FROM types").all() as { name: string }[]).map((r) => r.name),
      );
      const dropIfEmptyLegacy = new Set(["applet", "component", "skill", ...(isCoreViewPack ? ["view"] : [])]);

      db.exec("DROP VIEW IF EXISTS record_names");
      db.exec("DROP TABLE note_tags");
      db.exec("DROP TABLE tags");
      db.exec(`
        CREATE TABLE tags (
          name        TEXT PRIMARY KEY,
          description TEXT,
          created_at  TEXT,
          updated_at  TEXT,
          created_by  TEXT,
          created_via TEXT
        );
        CREATE TABLE note_tags (
          note_id  TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
          tag_name TEXT NOT NULL REFERENCES tags(name),
          PRIMARY KEY (note_id, tag_name)
        );
      `);

      const insertSlimTag = db.prepare(
        "INSERT OR IGNORE INTO tags (name, description, created_at, updated_at, created_by, created_via) VALUES (?, ?, ?, ?, ?, ?)",
      );
      for (const r of oldTags) {
        if (typeNamesNow.has(r.name)) continue;
        if (isReservedParachuteName(r.name) || isLegacyParachuteName(r.name)) continue;
        if (dropIfEmptyLegacy.has(r.name.toLowerCase()) && !referencedTags.has(r.name)) continue;
        insertSlimTag.run(
          r.name,
          r.description ?? null,
          r.created_at ?? now,
          r.updated_at ?? now,
          r.created_by ?? null,
          r.created_via ?? null,
        );
      }
      for (const tg of referencedTags) {
        if (typeNamesNow.has(tg)) continue;
        insertSlimTag.run(tg, null, now, now, null, null);
      }

      const insertNewNoteTag = db.prepare("INSERT OR IGNORE INTO note_tags (note_id, tag_name) VALUES (?, ?)");
      for (const nt of finalNoteTags) {
        if (typeNamesNow.has(nt.tag_name)) {
          // One name, one space: if a name is a type, membership belongs in record_types
          insertRecordType.run(nt.note_id, nt.tag_name);
        } else {
          insertNewNoteTag.run(nt.note_id, nt.tag_name);
        }
      }

      db.exec("CREATE INDEX IF NOT EXISTS idx_note_tags_note ON note_tags(note_id, tag_name)");
      db.exec("CREATE INDEX IF NOT EXISTS idx_note_tags_tag ON note_tags(tag_name, note_id)");

      // 6. Clean indexed_fields.declarer_tags so retired platform names aren't left dangling
      if (hasTable(db, "indexed_fields")) {
        const idxRows = db.prepare("SELECT field, declarer_tags FROM indexed_fields").all() as {
          field: string;
          declarer_tags: string;
        }[];
        const updateDecl = db.prepare("UPDATE indexed_fields SET declarer_tags = ? WHERE field = ?");
        for (const ir of idxRows) {
          const decls = parseJsonStringArray(ir.declarer_tags);
          const kept = decls.filter((d) => typeNamesNow.has(d) && !isBuiltinType(d));
          if (kept.length !== decls.length) {
            updateDecl.run(JSON.stringify(kept), ir.field);
          }
        }
      }

      ensureRecordNamesView(db);
  });

  if (preExisting) {
    console.error(`[vault] migrated to schema v34 (T-643): separated types/record_types from tags, registered ${BUILTINS.length} built-in types.`);
  }
}


/**
 * For the v35 migration: the fields declared `reference` on a record's types (and their parents), as the store's
 * field-link sync reads them. Only those fields' links are field links; another link under a field's name is direct.
 * A vault whose schemas can't be read gets none, so its links stay direct (what they were before 35).
 */
function referenceFieldsReader(db: Database): (noteId: string) => Set<string> {
  let config: ReturnType<typeof loadSchemaConfig> | null | undefined;
  const names = db.prepare("SELECT name FROM record_names WHERE note_id = ?");
  return (noteId) => {
    const refs = new Set<string>();
    try {
      if (config === undefined) config = loadSchemaConfig(db);
      if (!config) return refs;
      const tags = (names.all(noteId) as { name: string }[]).map((r) => r.name);
      for (const [field, { spec }] of resolveNoteSchemas(config, { tags }).mergedFields) if (spec.type === "reference") refs.add(field);
    } catch {
      config = null;
    }
    return refs;
  };
}
