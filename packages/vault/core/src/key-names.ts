/**
 * Who wrote, in words (T-476 picks, "changes say who"). A write's stamp says which key made it (`via`, `key:<name>`),
 * and a key is often named for an app's client id, which no person can read. The door that authenticates a request
 * hands the vault's store the key's kind and plain name from the signed token (`rememberWriter`, per vault: a
 * door's key names may be unique only per account, so nothing is shared between vaults); each write keeps them here,
 * one row per key, so a reader can name the writer later: `GET /api/writers`. A row is the newest name and kind the
 * key's token carried, and the hour it last wrote. Writes of records (create, update, delete) record their key; a key
 * that only makes tags, links or attachments is not listed.
 *
 * Additive and unnumbered (initSchema's `ensureKeyNames`, checked in `unnumberedStepsDone`): an older engine never
 * reads or writes the table, and a vault rolled back to one keeps its rows for when it comes forward.
 */
import type { Database } from "bun:sqlite";
import { keyVia, kindOfVia, type StampKey } from "./write-stamp.js";

export interface KeyName {
  via: string;
  name: string | null;
  kind: string | null;
  seen_at: string;
}

/** Each vault's keys as their tokens last named them, by via: set at the request edge, read by the writes. */
const WRITERS = new WeakMap<Database, Map<string, { name: string | null; kind: string }>>();
/** The key that is about to write in this vault, as its signed token names it (write-stamp.ts parseKeyLabel). */
export function rememberWriter(db: Database, key: StampKey, label: string | null): void {
  let m = WRITERS.get(db);
  if (!m) WRITERS.set(db, (m = new Map()));
  m.set(keyVia(key.name), { name: label, kind: key.kind });
}

/**
 * The kind of the key behind `via` for a revision this vault writes (`note_versions.via_kind`): the kind its own
 * request's token named in this vault, else the process-wide one a door remembered (write-stamp.ts kindOfVia; on a door
 * whose key names are unique only per account that map can hold another account's key of the same name, so the vault's
 * own comes first).
 */
export function kindForWrite(db: Database, via: string | null | undefined): string | null {
  if (typeof via !== "string") return null;
  return WRITERS.get(db)?.get(via)?.kind ?? kindOfVia(via);
}

export function ensureKeyNames(db: Database): void {
  db.exec("CREATE TABLE IF NOT EXISTS key_names (via TEXT PRIMARY KEY, name TEXT, kind TEXT, seen_at TEXT NOT NULL)");
}

/**
 * Keep the name and kind of the key behind `via`, inside the write's own transaction. Nothing for a via that is no
 * named key, or a key the door told nothing about. Writes a row only when the name or kind changed or the hour
 * turned, so a busy key costs one small write an hour.
 */
export function noteKeyName(db: Database, via: string | null | undefined): void {
  if (typeof via !== "string" || !via.startsWith("key:")) return;
  const known = WRITERS.get(db)?.get(via);
  if (!known) return;
  const { name, kind } = known;
  const now = new Date().toISOString();
  try {
    db.prepare(
      `INSERT INTO key_names (via, name, kind, seen_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(via) DO UPDATE SET name = COALESCE(excluded.name, key_names.name), kind = COALESCE(excluded.kind, key_names.kind), seen_at = excluded.seen_at
       WHERE key_names.name IS NOT COALESCE(excluded.name, key_names.name) OR key_names.kind IS NOT COALESCE(excluded.kind, key_names.kind)
          OR substr(key_names.seen_at, 1, 13) <> substr(excluded.seen_at, 1, 13)`,
    ).run(via, name, kind, now);
  } catch (err) {
    // A vault opened without the table (an engine's fast path from before it): the name is only shown, never worth a
    // failed write.
    if (!/no such table/i.test(String((err as Error)?.message))) throw err;
  }
}

/** Every key this vault has a name or kind for, the most recent writer first (at most 500). */
export function listKeyNames(db: Database): KeyName[] {
  try {
    return db.prepare("SELECT via, name, kind, seen_at FROM key_names ORDER BY seen_at DESC, via LIMIT 500").all() as KeyName[];
  } catch (err) {
    if (/no such table/i.test(String((err as Error)?.message))) return [];
    throw err;
  }
}
