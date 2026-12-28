/**
 * The vault's own id (T-655 Phase 2, D3): a random id made the first time anything asks, kept in `vault_meta`. A
 * Format 4 export carries it, so an import can tell whether it is going back into the vault it came from: only then
 * do its links keep `scope` (the narrow view they were written in), which names that vault's own keys' types.
 */
import type { Database } from "bun:sqlite";
import { forgetLinkScopes } from "./wikilinks.js";
import { transaction } from "./txn.js";

/** A vault's id as this file makes it: a random UUID. */
export const VAULT_ID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function vaultId(db: Database): string {
  db.exec("CREATE TABLE IF NOT EXISTS vault_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  db.prepare("INSERT OR IGNORE INTO vault_meta (key, value) VALUES ('vault_id', ?)").run(crypto.randomUUID());
  return (db.prepare("SELECT value FROM vault_meta WHERE key = 'vault_id'").get() as { value: string }).value;
}

/** The vault's id if it has one yet, without making one (a dry run reads, it doesn't write). */
export function storedVaultId(db: Database): string | null {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'vault_meta'").get()) return null;
  return (db.prepare("SELECT value FROM vault_meta WHERE key = 'vault_id'").get() as { value: string } | null)?.value ?? null;
}

/**
 * Whether the vault has had records, live or deleted. An export carries the vault's id only then, and a restore takes
 * an export's id only into a vault that hasn't (and has no id of its own).
 */
export function vaultHasBeenUsed(db: Database): boolean {
  return !!(db.prepare("SELECT 1 FROM notes LIMIT 1").get() || db.prepare("SELECT 1 FROM note_versions LIMIT 1").get());
}

/**
 * Whether a blow-away import into the vault wipes nothing and may take an id back: no records, live or deleted, no id of
 * its own, and no types, fields or tags but the built-in ones.
 */
export function vaultIsNew(db: Database): boolean {
  return !vaultHasBeenUsed(db)
    && storedVaultId(db) === null
    && !db.prepare("SELECT 1 FROM types WHERE origin <> 'builtin' OR fields <> '{}' LIMIT 1").get()
    && !db.prepare("SELECT 1 FROM tags LIMIT 1").get();
}

/**
 * Make a copy of a vault, restored beside it, a vault of its own: a new id, and no link held to the view of one of the
 * other vault's keys, as when an export is imported into another vault.
 */
export function newVaultIdentity(db: Database): void {
  transaction(db, () => {
    if (storedVaultId(db) !== null) db.exec("DELETE FROM vault_meta WHERE key = 'vault_id'");
    vaultId(db);
    forgetLinkScopes(db);
  });
}
