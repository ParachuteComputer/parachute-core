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

/**
 * The plain names of these keys, by via, for the ones this vault has a name for (T-709). Only the vias asked for, so
 * a caller learns the names of the writers on what it already reads and nothing of the rest of the vault's keys (a
 * tag-scoped key gets no `GET /api/writers` list). Asked in small batches: a door's SQLite may cap bound parameters.
 */
export function keyNamesFor(db: Database, vias: Iterable<string>): Map<string, string> {
  const want = [...new Set([...vias].filter((v) => typeof v === "string" && v.startsWith("key:")))];
  const out = new Map<string, string>();
  try {
    for (let i = 0; i < want.length; i += 90) {
      const batch = want.slice(i, i + 90);
      const rows = db.prepare(`SELECT via, name FROM key_names WHERE name IS NOT NULL AND via IN (${batch.map(() => "?").join(",")})`).all(...batch) as { via: string; name: string }[];
      for (const r of rows) out.set(r.via, r.name);
    }
  } catch (err) {
    if (!/no such table/i.test(String((err as Error)?.message))) throw err;
  }
  return out;
}

/** Where a writer's key sits on a record, and the name beside it. */
const ON_RECORD: ReadonlyArray<readonly [string, string]> = [["createdVia", "createdViaName"], ["lastUpdatedVia", "lastUpdatedViaName"]];
/** Where it sits on a version. */
const ON_VERSION: ReadonlyArray<readonly [string, string]> = [["via", "via_name"]];

/**
 * A query-notes answer with its writers named (T-709): over MCP an agent saw only `key:<id>` and guessed who wrote
 * from a record's text. Beside each `createdVia` or `lastUpdatedVia` (a record) or `via` (a version) that is a key
 * this vault has a name for: `createdViaName`, `lastUpdatedViaName` or `via_name`, the name the person approved for
 * the key. Nothing is added where no name is known, and the stamps themselves never change. Read on the answer the
 * caller is given (after any tag scope narrowed it, and a tag-scoped key's versions carry no `via`), so only the
 * writers of what it may read are named. Each shape query-notes returns: a record, a list, `{notes}`, `{versions}`,
 * one version; a record's own fields are never walked. Returns copies: a record may be the store's shared cache.
 */
export function nameWriters(db: Database, result: unknown): unknown {
  if (!result || typeof result !== "object") return result;
  const r = result as Record<string, unknown>;
  const isObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);
  const isVersion = (x: Record<string, unknown>) => "version_ix" in x || "import_ix" in x;
  let rows: Record<string, unknown>[];
  let put: (named: Record<string, unknown>[]) => unknown;
  let at: ReadonlyArray<readonly [string, string]> = ON_RECORD;
  if (Array.isArray(result)) {
    rows = result as Record<string, unknown>[];
    put = (named) => named;
  } else if ("error" in r) return result;
  else if (Array.isArray(r.notes)) {
    rows = r.notes as Record<string, unknown>[];
    put = (named) => ({ ...r, notes: named });
  } else if (Array.isArray(r.versions)) {
    rows = r.versions as Record<string, unknown>[];
    put = (named) => ({ ...r, versions: named });
    at = ON_VERSION;
  } else if (isVersion(r)) {
    rows = [r];
    put = (named) => named[0];
    at = ON_VERSION;
  } else if ("id" in r) {
    rows = [r];
    put = (named) => named[0];
  } else return result;
  const vias: string[] = [];
  for (const row of rows) if (isObj(row)) for (const [k] of at) if (typeof row[k] === "string") vias.push(row[k] as string);
  if (vias.length === 0) return result;
  const names = keyNamesFor(db, vias);
  if (names.size === 0) return result;
  return put(rows.map((row) => {
    if (!isObj(row)) return row;
    let out = row;
    for (const [k, nk] of at) {
      const name = typeof row[k] === "string" ? names.get(row[k] as string) : undefined;
      if (name !== undefined) out = { ...out, [nk]: name };
    }
    return out;
  }));
}
