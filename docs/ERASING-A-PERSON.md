# Erasing a person

On a self-hosted Parachute box, erasing a person removes their account, their hub-side identity rows, and every vault they solely own in one resumable, verified pass.

```sh
# Preview what will be removed (dry run by default without --yes)
parachute user erase <username> --dry-run

# Erase permanently (prompts to type the username unless --yes is passed)
parachute user erase <username>
parachute user erase <username> --yes --json

# Also erase a shared vault explicitly, or keep signing attribution proofs
parachute user erase <username> --also-vault <vault> --keep-attribution --yes
```

HTTP surfaces:

- **Admin API:** `POST /api/users/:id/erase` (`Authorization: Bearer` with `parachute:host:admin`). Accepts `{ confirm, dry_run?, also_vaults?, keep_attribution? }` and returns the dry-run plan or verified purge receipt JSON. `confirm` is the person's username, retyped (like `DELETE /vaults/<name>` takes `{"confirm": "<name>"}`); without it nothing is erased (`400 confirm_mismatch`). A dry run doesn't need it.
- **Self-service API:** `POST /account/delete` (advertised by `capabilities.account_delete: true` on `GET /.well-known/parachute-account`). Allows an authenticated user on a multi-person box to erase their own account immediately (there is no 24-hour wait window on a box — a box's undo is its backup). Same body, with `confirm` set to the caller's own username.

## What is removed vs kept

- **Solely-owned vaults:** every vault this person made, that nobody else is a member of, is deleted through the full vault deletion cascade (tokens, grants, invites, `share_invites`, `vault_words`, storage caps, channel links, connections, `push_mutes`, and the vault directory on disk: `vault.db`, `assets/`, internal mirror, credentials).
- **Kept vaults:** vaults shared with at least one other user, vaults with no record of who made them, and vaults someone else made are kept; only this person's membership row is removed. Pass `--also-vault <name>` (or `also_vaults` on the admin API) if the operator explicitly wants to erase a shared vault too. What this person wrote inside other people's vaults belongs to those vaults and is not removed.
- **Hub rows:** in one transaction, removes the `users` row, `sessions`, expired `tokens`, `keys` owned by the user, `grants`, `grant_generations`, `auth_codes`, `user_vaults`, `vault_words`, `share_invites` they created or redeemed, `email` and `username` fields on `invites`, `user_pubkeys`, `pubkey_challenges`, `push_devices`, `push_mutes`, their `vault_owners` rows, and `attribution_proofs` for their subject (pass `--keep-attribution` to keep signed attribution proofs). A token that hasn't expired yet keeps an anonymous row: its id, expiry and revocation time, with nothing naming the person. The hub and the vaults refuse a token by finding its revoked row, so deleting the row would let the token work again until it expired.
- **Plain `DELETE /api/users/:id`:** unchanged — keeps its existing audit-row behavior (revoked token rows retained with `user_id = NULL`, vaults left on disk). Use `parachute user erase` or `POST /api/users/:id/erase` when you want full person erasure.

## Guards

- "Made it" is a record: the box writes `vault_owners(vault_name, owner_user_id, created_at)` when a vault is freshly created by or for a person (`POST /account/vaults`, the account MCP `create-vault`, an invite that makes a vault, `POST /vaults` by a signed-in admin). Rename carries the row, deleting the vault drops it.
- A vault with no such row is **never** erased on its own: vaults made before the box recorded owners, or by the CLI with no person behind it. Nor is a vault someone else made, even if this person is its only member (an admin's vault lent to them). The plan lists each kept vault with why (`kept_because`: `shared`, `unowned`, `owned_by_other`). An admin can still name one with `--also-vault` (`also_vaults`); a person deleting their own account can't.
- The erased person's owner rows go with them; a vault they made that others share stays, unowned.
- A username that names both a current account and an unfinished erase of an earlier account with the same name is refused; name the one you mean by its id.

- The box's sole/first admin cannot be erased (self-lockout guard). On `POST /account/delete`, a single-admin box responds `403` with: `"this is the box's only admin; remove the box instead"`.
- In a terminal, `parachute user erase` prints the plan first and requires typing the exact username unless `--yes` is passed. In non-interactive mode without `--yes` (or with `--dry-run`), it prints the plan and changes nothing.

## Resumability and purge receipt

Erasure records progress in the `erasures` table (`started` → `revoked` → `vaults_erased` → `hub_rows_erased`) and deletes the marker only after verification confirms every referencing hub table is at `0` (or notes `attribution_proofs` kept when `--keep-attribution` was passed) and every erased vault directory is gone from disk. If the process crashes mid-erase, re-running `parachute user erase <username>` resumes from the marker and finishes cleanly.

## External locations

Erasure does not modify locations outside the live home automatically:

- **Backups** under your backup destination (see [BACKUPS.md](BACKUPS.md)): the purge receipt lists pre-erase snapshots with a prune hint. Restoring an older backup brings back an erased account with its tokens and sign-ins revoked — prune pre-erase snapshots by hand if you must remove old copies, or re-run `parachute user erase` after a restore.
- **External git mirrors** configured outside `vault/data/<vault>/`.
- **`ASSETS_DIR` overrides** pointing outside `vault/data/<vault>/assets/`.
