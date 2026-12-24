/**
 * Who made a vault (T-751 step 6). A box records `vault_owners(vault_name, owner_user_id, created_at)` when a vault
 * is freshly created by or for a person: `POST /account/vaults`, the account MCP `create-vault`, an invite that
 * provisions a vault, and `POST /vaults` by a signed-in admin. Erasing a person deletes only the vaults this table
 * says they own and nobody else is a member of; a vault with no row (made before this table, or by the CLI with no
 * person behind it) is never erased on its own: an admin names it with `--also-vault`.
 *
 * `made_for_client` names the app whose Allow made it, when one did (BYOP slice 1), `made_in_request` the authorize
 * request it was made in, and `given_at` when an app was first given access to it.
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
     ON CONFLICT (vault_name) DO UPDATE SET owner_user_id = excluded.owner_user_id, created_at = excluded.created_at, made_for_client = NULL,
       made_in_request = NULL, given_at = NULL`,
  ).run(vaultName, ownerUserId, now.toISOString());
}

/**
 * Mark a vault just made at Allow (oauth-handlers.ts) as made for this app: its next sign-in starts on it. `request`:
 * the authorize request it was made in, by its PKCE challenge, which every new request has anew.
 */
export function recordVaultMadeFor(db: Database, vaultName: string, clientId: string, request: string): void {
  db.prepare("UPDATE vault_owners SET made_for_client = ?, made_in_request = ? WHERE vault_name = ?").run(clientId, request, vaultName);
}

export interface VaultMadeFor {
  name: string;
  at: string;
  /** The authorize request it was made in; null for one made before this was kept. */
  request: string | null;
  /** Some app was given access to it since it was made, whether or not it ever used it. */
  given: boolean;
}

/** The vaults this person made for this app at Allow, newest first. */
export function vaultsMadeFor(db: Database, ownerUserId: string, clientId: string): VaultMadeFor[] {
  return db
    .query<{ name: string; at: string; request: string | null; given_at: string | null }, [string, string]>(
      `SELECT vault_name AS name, created_at AS at, made_in_request AS request, given_at FROM vault_owners
       WHERE owner_user_id = ? AND made_for_client = ? ORDER BY created_at DESC, vault_name`,
    )
    .all(ownerUserId, clientId)
    .map(({ given_at, ...v }) => ({ ...v, given: given_at !== null }));
}

/**
 * Note that an app was given these scopes, on every vault they reach (issueAuthCode, which all of them pass). Kept on
 * the vault's own row: codes and tokens are cleaned up, and keep an old name when the vault is renamed.
 */
export function recordVaultsGiven(db: Database, scopes: readonly string[], at: string): void {
  for (const s of scopes) {
    const parts = s.split(":");
    // `vault:<name>:<level>`, `account:self:vaults:<name>:<level>`; any other account scope may reach them all
    const name = parts[0] === "vault" ? parts[1] : parts[0] === "account" ? (parts[2] === "vaults" && parts[3]) || "*" : undefined;
    if (name === "*") db.prepare("UPDATE vault_owners SET given_at = ? WHERE given_at IS NULL").run(at);
    else if (name) db.prepare("UPDATE vault_owners SET given_at = ? WHERE vault_name = ? AND given_at IS NULL").run(at, name);
  }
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
