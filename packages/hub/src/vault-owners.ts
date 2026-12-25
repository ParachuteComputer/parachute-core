/**
 * Who made a vault (T-751 step 6). A box records `vault_owners(vault_name, owner_user_id, created_at)` when a vault
 * is freshly created by or for a person: `POST /account/vaults`, the account MCP `create-vault`, an invite that
 * provisions a vault, and `POST /vaults` by a signed-in admin. Erasing a person deletes only the vaults this table
 * says they own and nobody else is a member of; a vault with no row (made before this table, or by the CLI with no
 * person behind it) is never erased on its own: an admin names it with `--also-vault`.
 *
 * `made_for_client` names the app whose Allow made it, when one did (BYOP slice 1), `made_by_press` that one press of
 * Allow (until another gives it), and `given_at` when that app was first given access to it.
 *
 * Keyed by vault name, like `vault_caps`, with no FK (vaults live in services.json). The table is created at start-up
 * (`ensureVaultOwners` in hub-db.ts), so hub.db stays at schema 24 and an older hub simply ignores it.
 */
import type { Database } from "bun:sqlite";
import { ACCOUNT_VAULTS_UNNARROWED, accountVaultsGrant, composedAccountGrant } from "@openparachute/door-contract";
import { ACCOUNT_SELF_ADMIN_SCOPE, vaultScopeName } from "./scope-explanations.ts";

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
       made_by_press = NULL, given_at = NULL`,
  ).run(vaultName, ownerUserId, now.toISOString());
}

/**
 * Mark a vault just made at Allow (oauth-handlers.ts) as made for this app: its next sign-in starts on it. `press`:
 * the press that made it (oauth-handlers.ts `pressOf`); null when the form didn't say which page it was.
 */
export function recordVaultMadeFor(db: Database, vaultName: string, clientId: string, press: string | null): void {
  db.prepare("UPDATE vault_owners SET made_for_client = ?, made_by_press = ? WHERE vault_name = ?").run(clientId, press, vaultName);
}

export interface VaultMadeFor {
  name: string;
  at: string;
  /** The press of Allow that made it; null when that isn't known. */
  press: string | null;
  /** When the app was first given access to it, whether or not it ever used it; null for never. */
  given: string | null;
}

/** The vaults this person made for this app at Allow, newest first. */
export function vaultsMadeFor(db: Database, ownerUserId: string, clientId: string): VaultMadeFor[] {
  return db
    .query<VaultMadeFor, [string, string]>(
      `SELECT vault_name AS name, created_at AS at, made_by_press AS press, given_at AS given FROM vault_owners
       WHERE owner_user_id = ? AND made_for_client = ? ORDER BY created_at DESC, vault_name`,
    )
    .all(ownerUserId, clientId);
}

/** The vaults these scopes reach by name, and whether they reach every vault of the person who gave them. */
function vaultsReached(scopes: readonly string[]): { all: boolean; named: Set<string> } {
  const door = composedAccountGrant(scopes, "self");
  const older = accountVaultsGrant(scopes, "self");
  const named = new Set([...door.vaults.keys(), ...(older && "vaults" in older ? older.vaults : [])]);
  for (const s of scopes) {
    const name = vaultScopeName(s);
    if (name) named.add(name);
  }
  // account admin mints a token for any vault
  const all = door.wildcard !== null || (older !== null && "blanket" in older) || scopes.includes(ACCOUNT_VAULTS_UNNARROWED) || scopes.includes(ACCOUNT_SELF_ADMIN_SCOPE);
  return { all, named };
}

/**
 * Note that an app was given these scopes, on the vaults made for it that they reach (issueAuthCode, which every
 * giving passes). Kept on the vault's own row: codes and tokens are cleaned up, and keep an old name when the vault is
 * renamed. `press`: the press of Allow this answers. Given by any other, the vault is no longer that of the press that
 * made it, so an old page can't bring back what a later one gave less of.
 */
export function recordVaultsGiven(db: Database, to: { clientId: string; userId: string; scopes: readonly string[]; at: string; press?: string | null }): void {
  const { all, named } = vaultsReached(to.scopes);
  const rows = db
    .query<{ name: string; owner: string }, [string]>("SELECT vault_name AS name, owner_user_id AS owner FROM vault_owners WHERE made_for_client = ?")
    .all(to.clientId);
  for (const v of rows) {
    if (!named.has(v.name) && !(all && v.owner === to.userId)) continue;
    db.prepare(
      "UPDATE vault_owners SET given_at = COALESCE(given_at, ?), made_by_press = CASE WHEN made_by_press = ? THEN made_by_press END WHERE vault_name = ?",
    ).run(to.at, to.press ?? null, v.name);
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
