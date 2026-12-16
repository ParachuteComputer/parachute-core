/**
 * The box's notification outbox table (T-668 Phase 2.3): its DDL and the three writes on it. Pure: no config, no
 * network, so the vault's drain (packages/vault/src/push-outbox.ts) and the CLI's restore share it.
 *
 * Made on first use, never by `initSchema`: a fresh vault's schema (Cloud's included, which shares this core) stays
 * byte for byte what it was, and SCHEMA_VERSION stays 35. Nothing in core calls it; a door wires `enqueueNotification`
 * as the store's `onNotification`.
 */
import type { Database } from "bun:sqlite";
import type { NotificationEvent } from "./notifications.js";

export const OUTBOX_DDL = `
  CREATE TABLE IF NOT EXISTS notification_outbox (
    seq       INTEGER PRIMARY KEY AUTOINCREMENT,
    kind      TEXT NOT NULL CHECK (kind IN ('notice', 'read')),
    note_id   TEXT NOT NULL CHECK (length(note_id) BETWEEN 1 AND 64),
    for_id    TEXT NOT NULL CHECK (length(for_id) BETWEEN 1 AND 128),
    due_ms    INTEGER NOT NULL CHECK (due_ms > 0),
    attempts  INTEGER NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 5),
    next_ms   INTEGER NOT NULL CHECK (next_ms >= due_ms)
  );
  CREATE INDEX IF NOT EXISTS notification_outbox_due  ON notification_outbox (next_ms, seq);
  CREATE INDEX IF NOT EXISTS notification_outbox_note ON notification_outbox (note_id);
`;

const ready = new WeakSet<Database>();

export function hasOutbox(db: Database): boolean {
  if (ready.has(db)) return true;
  const there = !!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'notification_outbox'").get();
  // Remember only what is committed: a table made inside a write that then rolls back is gone again.
  if (there && !db.inTransaction) ready.add(db);
  return there;
}

/** Make the table if it isn't there (inside the caller's transaction when there is one). */
export function ensureOutbox(db: Database): void {
  if (hasOutbox(db)) return;
  db.exec(OUTBOX_DDL);
  if (!db.inTransaction) ready.add(db);
}

/**
 * The store's `onNotification`: one outbox row, on the store's own connection, in the write's transaction. A throw
 * here rolls the write back (the store's contract), so a notification is never made without its row.
 */
export function enqueueNotification(db: Database, ev: NotificationEvent, now = Date.now()): void {
  ensureOutbox(db);
  let due = now;
  if (ev.kind === "notice") {
    const at = Date.parse(ev.deliverAt);
    if (Number.isFinite(at) && at > now) due = at;
  }
  db.query("INSERT INTO notification_outbox (kind, note_id, for_id, due_ms, next_ms) VALUES (?, ?, ?, ?, ?)").run(
    ev.kind,
    ev.id,
    ev.for,
    due,
    due,
  );
}

/** Empty the outbox (a restored or imported vault never sends what was queued in it). No table: nothing to do. */
export function clearOutbox(db: Database): number {
  if (!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'notification_outbox'").get()) return 0;
  return db.query("DELETE FROM notification_outbox").run().changes;
}
