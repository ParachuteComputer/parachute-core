/**
 * `note_vectors` CRUD — the small, pure-SQL surface the embed-on-write
 * hook (registered in `src/`, self-host; the DO-alarm drain, cloud) uses
 * to apply a `StalenessPlan` (see `staleness.ts`). Kept separate from
 * `notes.ts`'s read-side `semanticSearchNotes` scan so the write-path
 * helpers here have no dependency on the ranking/cosine code, and vice
 * versa.
 */

import { Database } from "bun:sqlite";
import { encodeVector } from "./vector-codec.js";
import type { Chunk } from "./chunker.js";
import type { ExistingVectorRow } from "./staleness.js";
import { noEmbedTypeNames } from "../notifications.js";
import { PERSON_HIDDEN_TYPES_SQL } from "../tag-kind.js";

/**
 * SQL fragment: `<colRef>` (a `content` column reference — bare `content`
 * or an aliased `n.content`) is non-blank. A blank/whitespace-only note
 * has nothing embeddable (see `embedding-worker.ts`'s chunk filter) and
 * NEVER gets a `note_vectors` row, so every "which notes still need
 * embedding" query — the backfill-sweep candidate list
 * (`getNotesPendingEmbedding`), the progress count
 * (`countNotesPendingEmbedding`), and the semantic-search scan's own
 * `pendingCount` (`notes.ts:semanticSearchNotes`) — must exclude it, or a
 * vault with even one blank note carries a permanent phantom "pending"
 * count that never drains.
 *
 * SQLite's `TRIM(x)` (no second arg) only strips literal SPACE
 * characters, unlike JS's `.trim()` — a note that's only tabs/newlines
 * would slip through a bare `TRIM(content) = ''` check. `TRIM(x, y)`'s
 * second-argument form strips every character IN `y` from both ends, so
 * passing the space/tab/LF/VT/FF/CR set (`char(32,9,10,11,12,13)`) makes
 * this match JS whitespace semantics closely enough for a "nothing here"
 * check (exotic Unicode whitespace isn't covered — not worth the
 * complexity for a defensive filter, not user-facing validation).
 */
export function nonBlankContentClause(colRef: string): string {
  return `TRIM(COALESCE(${colRef}, ''), char(32,9,10,11,12,13)) != ''`;
}

/**
 * SQL fragment: the note is one that gets embedded at all. Non-blank (above), not of a built-in type that says
 * `embed: false` (T-668: `parachute/notification`), and not of a type the person hides ({@link hiddenFromMeaningClause}),
 * so those never count as pending and the sweep never picks them.
 * `idRef` and `contentRef` are the note's `id` and `content` column references.
 */
export function embeddableClause(idRef: string, contentRef: string): string {
  const parts = [nonBlankContentClause(contentRef), `NOT ${hiddenFromMeaningClause(idRef)}`];
  const skip = noEmbedTypeNames();
  if (skip.length > 0) {
    const names = skip.map((t) => `'${t.replace(/'/g, "''")}'`).join(", ");
    parts.push(`NOT EXISTS (SELECT 1 FROM record_types rt_embed WHERE rt_embed.note_id = ${idRef} AND rt_embed.type_name IN (${names}))`);
  }
  return parts.join(" AND ");
}

/**
 * SQL fragment: the note has a type the person hides. Such a record has no vectors: a plain question leaves it out
 * anyway, and embedding thousands of them (an import) would hold up everything else that waits for the queue.
 */
export function hiddenFromMeaningClause(idRef: string): string {
  return `EXISTS (SELECT 1 FROM record_types rt_hidden WHERE rt_hidden.note_id = ${idRef} AND rt_hidden.type_name IN (${PERSON_HIDDEN_TYPES_SQL}))`;
}

/**
 * Whether a note may have vectors, as the database says now: it is there, and not of a type the person hides. Asked
 * before an embed and again before its vectors are written, since the note can be deleted or its type hidden meanwhile.
 */
export function mayHaveVectors(db: Database, noteId: string): boolean {
  return db.prepare(`SELECT 1 FROM notes WHERE id = ? AND NOT ${hiddenFromMeaningClause("notes.id")}`).get(noteId) != null;
}

/**
 * Drop the vectors of every record of a type the person hides; `type` narrows it to one. Hiding a type does it for
 * that type (tag-schemas.ts); the worker's sweep does it for all of them, which covers a type hidden before this
 * was so, and a record that was given a hidden type. Returns how many rows went. Showing a type again needs nothing here: its records have no
 * vectors, so they are pending.
 */
export function dropHiddenTypeVectors(db: Database, type?: string): number {
  return db
    .prepare(
      `DELETE FROM note_vectors WHERE note_id IN (
         SELECT note_id FROM record_types WHERE type_name IN (${PERSON_HIDDEN_TYPES_SQL}${type === undefined ? "" : " AND name = ?"}))`,
    )
    .run(...(type === undefined ? [] : [type])).changes;
}

/** Drop one note's vectors. */
export function dropNoteVectors(db: Database, noteId: string): void {
  db.prepare("DELETE FROM note_vectors WHERE note_id = ?").run(noteId);
}

/** Read a note's existing `note_vectors` rows — the shape `planStaleness` diffs against. */
export function getNoteVectorRows(db: Database, noteId: string): ExistingVectorRow[] {
  return db
    .prepare("SELECT chunk_ix, model, content_hash FROM note_vectors WHERE note_id = ?")
    .all(noteId) as ExistingVectorRow[];
}

/**
 * Delete specific obsolete chunk rows for a note — the "cheap sync write"
 * that keeps a shrunk note (or a model change) from leaving a ghost
 * vector that `semanticSearchNotes` would otherwise still rank against.
 * No-op on an empty list (avoids an `IN ()` syntax error).
 */
export function deleteObsoleteVectorRows(db: Database, noteId: string, obsoleteIxs: number[]): void {
  if (obsoleteIxs.length === 0) return;
  const placeholders = obsoleteIxs.map(() => "?").join(", ");
  db.prepare(`DELETE FROM note_vectors WHERE note_id = ? AND chunk_ix IN (${placeholders})`).run(
    noteId,
    ...obsoleteIxs,
  );
}

/**
 * Write (insert or replace) one chunk's embedded vector. Replace-by-PK
 * semantics — a re-embed (content changed, or the model changed)
 * overwrites the existing `(note_id, chunk_ix)` row in place; a vault
 * never carries two models' vectors for the same chunk simultaneously
 * (see the `note_vectors` schema doc comment).
 */
export function upsertNoteVector(
  db: Database,
  noteId: string,
  chunk: Chunk,
  vector: Float32Array,
  model: string,
  contentHash: string,
): void {
  db.prepare(
    `INSERT INTO note_vectors (note_id, chunk_ix, vector, dims, model, content_hash, embedded_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (note_id, chunk_ix) DO UPDATE SET
       vector = excluded.vector,
       dims = excluded.dims,
       model = excluded.model,
       content_hash = excluded.content_hash,
       embedded_at = excluded.embedded_at`,
  ).run(noteId, chunk.ix, encodeVector(vector), vector.length, model, contentHash, new Date().toISOString());
}

/**
 * Count notes that have zero `note_vectors` rows under `model` — the same
 * "pending" definition `semanticSearchNotes`/`getNotesPendingEmbedding`
 * use (see `nonBlankContentClause`'s doc for why blank notes are excluded
 * from `total`, not just `pending` — otherwise `pending` could go
 * negative, or a vault with only blank notes would report 100% pending
 * forever). Used by the `embeddings` capability field (`GET /api/vault`)
 * to report backfill progress without a full semantic scan.
 */
export function countNotesPendingEmbedding(db: Database, model: string): { total: number; pending: number } {
  const total = (
    db.prepare(`SELECT COUNT(*) AS n FROM notes WHERE ${embeddableClause("notes.id", "content")}`).get() as { n: number }
  ).n;
  const embedded = (
    db
      .prepare(`SELECT COUNT(DISTINCT note_id) AS n FROM note_vectors WHERE model = ? AND NOT ${hiddenFromMeaningClause("note_vectors.note_id")}`)
      .get(model) as { n: number }
  ).n;
  return { total, pending: Math.max(0, total - embedded) };
}

/**
 * Notes with zero `note_vectors` rows under `model` — the actual
 * candidate list (not just a count) the self-host in-process drain and
 * the cloud DO-alarm drain walk to backfill/catch up a vault. A note with
 * SOME but not all chunks embedded (a partial prior embed, e.g. a crash
 * mid-drain) is NOT returned here — see the module doc on
 * `countNotesPendingEmbedding` for the same coarse-but-honest tradeoff;
 * the embed-on-write hook re-derives full freshness per note via
 * `planStaleness`, so a partially-embedded note self-heals on its next
 * edit even if the sweep doesn't re-visit it.
 *
 * Excludes blank/whitespace-only notes — see `nonBlankContentClause`'s
 * doc comment for why (they'd otherwise be "pending" FOREVER, hammering
 * the provider with empty input every sweep pass forever).
 */
export function getNotesPendingEmbedding(
  db: Database,
  model: string,
  limit?: number,
): { id: string; content: string }[] {
  const sql = `SELECT id, content FROM notes
    WHERE id NOT IN (SELECT DISTINCT note_id FROM note_vectors WHERE model = ?)
      AND ${embeddableClause("notes.id", "content")}${typeof limit === "number" ? " LIMIT ?" : ""}`;
  const params: (string | number)[] = typeof limit === "number" ? [model, limit] : [model];
  return db.prepare(sql).all(...params) as { id: string; content: string }[];
}
