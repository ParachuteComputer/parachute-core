/**
 * Who made a vault (T-751 step 6). A box records `vault_owners(vault_name, owner_user_id, created_at)` when a vault
 * is freshly created by or for a person: `POST /account/vaults`, the account MCP `create-vault`, an invite that
 * provisions a vault, and `POST /vaults` by a signed-in admin. Erasing a person deletes only the vaults this table
 * says they own and nobody else is a member of; a vault with no row (made before this table, or by the CLI with no
 * person behind it) is never erased on its own: an admin names it with `--also-vault`.
 *
 * Keyed by vault name, like `vault_caps`, with no FK (vaults live in services.json). The table is created at start-up
 * (`ensureVaultOwners` in hub-db.ts), so hub.db stays at schema 24 and an older hub simply ignores it.
 */
import type { Database } from "bun:sqlite";

/** Record the owner of a vault just made. A row already there (a re-made name) is replaced. */
export function recordVaultOwner(
  db: Database,
  vaultName: string,
  ownerUserId: string,
  now: Date = new Date(),
): void {
  db.prepare(
    `INSERT INTO vault_owners (vault_name, owner_user_id, created_at) VALUES (?, ?, ?)
     ON CONFLICT (vault_name) DO UPDATE SET owner_user_id = excluded.owner_user_id, created_at = excluded.created_at`,
  ).run(vaultName, ownerUserId, now.toISOString());
}

/** The owner's user id, or null for an unowned vault. */
export function getVaultOwner(db: Database, vaultName: string): string | null {
  return (
    db
      .query<{ owner_user_id: string }, [string]>(
        "SELECT owner_user_id FROM vault_owners WHERE vault_name = ?",
      )
      .get(vaultName)?.owner_user_id ?? null
  );
}

/** Rename hook; called inside the vault-rename transaction. */
export function renameVaultOwner(db: Database, oldName: string, newName: string): number {
  // A row under the new name can only be left from a vault removed outside the hub: it names nothing now.
  db.prepare("DELETE FROM vault_owners WHERE vault_name = ?").run(newName);
  return Number(
    db.prepare("UPDATE vault_owners SET vault_name = ? WHERE vault_name = ?").run(newName, oldName)
      .changes,
  );
}

/** Vault-delete cascade hook: a vault made again under this name starts unowned. */
export function removeVaultOwner(db: Database, vaultName: string): number {
  return Number(db.prepare("DELETE FROM vault_owners WHERE vault_name = ?").run(vaultName).changes);
}

/** Person-erase hook: forget every vault this person made. A kept vault becomes unowned. */
export function removeVaultOwnersForUser(db: Database, userId: string): number {
  return Number(db.prepare("DELETE FROM vault_owners WHERE owner_user_id = ?").run(userId).changes);
}
