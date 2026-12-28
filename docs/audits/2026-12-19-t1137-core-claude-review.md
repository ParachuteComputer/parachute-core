# T-1137 review: the 0.9.2 portability and sharing prototype

Reviewed 2026-12-19 by a Claude worker that didn't write the prototype. Base `next` `45f11bf7`, a 17-file
prototype, fixes on top.

**Brought onto `next` on 2026-12-27** as one commit; the hashes and test counts below are from before that.
`next` had meanwhile given the older `/api/invites` its `member` role (#332), so `api-invites.ts`, its tests and
`admin-login-ui.ts` are `next`'s, unchanged. Keys held to folders (#356) carry `permissions.grant`, so the leave route
refuses them like any narrowed credential. A fresh review of the result changed three things below: a token minted for
a script (`cli_mint`) can no longer leave (1); the hub's calls ending typed keys' grants are made as `hub-internal`, at
once and with a 15-second wait, as #346 does, so `hubOwnerId` is gone (8); and `contracts/suites/door/sharing.test.ts`
now covers leaving and invite roles on a box (Open, "Contracts first"). The `"personal"` door kind is left out: the hub
takes `door-contract` from npm, and CI holds the source to the published 0.7.0, so it needs a published version first.

**Two outside reviews on 2026-12-27** (Codex: fix; Gemini: ship) led to these changes, each with a test that failed first:
- Another app or AI the person signed in to by OAuth can no longer make them leave, which was the limit named under 1
  and in Open. A person now leaves signed by their own key, in Parachute's web app, or in their browser session. An app
  that may return to this device, by any of its redirects, isn't taken as Parachute's own, because any program there can register that way.
- A restore doesn't take the export's id when a folder of vaults can't be listed, names the id it checked to the import
  (which stops if the export now says another, or none), and one vault is restored at a time on a home. It reads a busy vault in a scratch
  folder beside the home, as the other checks do.
- The hub's call ending grants reaches a vault hidden from other machines (`publicExposure: "loopback"`).
- An open invite to read only no longer makes the connect brief say others write there.

**Codex's second round, the same day** (fix), found three more in the restore, each fixed with a test that failed first:
- A folder of vaults (`vaults`, `vault/vaults`) that is itself a link to a disk not mounted read as no vaults. It now
  counts as vaults that can't be read, so the restore goes on without the export's id.
- A record, type or tag that something else wrote into the new vault before the import was wiped. The import now
  checks, in the transaction that would wipe, that the vault is new and empty. (Since the third round nothing else can write there.)
- The restore, and `vault import`, read the export's `.parachute/vault.yaml` through a link out of the export, and hung
  on a pipe. Both now read it with the importer's own check: only a regular file inside the export.

**Codex's third round** (fix) found that this still left races: a restore made the vault where others could write to it,
then deleted it when the import failed. It now imports into a staging home that it alone made, under a name nothing can
guess, checks the database there, and moves the vault into place with one rename, only if the name is free. A restore that
stops deletes only its staging home. Also fixed, each with a test that failed first:
- One vault out of a snapshot is staged the same way. Its folder's name came from the time, and a folder already there was
  deleted.
- A vault whose `vault.db` is a link to a database elsewhere is read with that database's WAL. Its id could be missed, and
  given to a second vault.

A fresh review of that change found that it hid the vaults of a home that keeps them in an older folder (`vaults/`,
`vault/vaults/`): they are now moved to `vault/data/` first, as `vault new` does, for one vault out of a snapshot too.
`parachute backup` leaves staging folders out.
A second one found two faults with a shared `ASSETS_DIR`: a file that didn't fit on the disk stayed there broken, and the
next restore took it for a good one (also for one vault out of a snapshot, before this branch); and a restore started in
a folder whose `.env` sets `ASSETS_DIR` wrote over files there. Files are now added whole or not at all.

**Codex's fourth and fifth rounds, 2026-12-28** (both fix), were about attachments in one folder that several vaults
share (`ASSETS_DIR`). Checking each file before adding it wasn't enough: a record without its file shows whatever a later
restore puts at that path, and a vault that releases a file it shares deletes it for the other. So, each with a test that
failed first:
- An export, or one vault out of a snapshot, isn't restored where its attachments would share a folder with another
  vault's, by the vault's own answer (`assetsDir`). The code that added files to a shared folder for these is gone. The
  portable-export contract is unchanged.
- The whole-home restore stops at a different file in a shared folder, before anything is written. It makes each file only
  where there is none, never renames over one, and follows no link below the folder.
- A snapshot's files are read one folder at a time, no link followed, and only from regular files, by `backup verify` too.
  A link under `files/` could bring in any file whose checksum the manifest gave, and a FIFO made it wait for ever.
- Also found: with `ASSETS_DIR` naming a folder in the home through a link, a whole-home restore left the attachments
  in the home it moved aside.

**Codex's sixth round, 2026-12-28** (fix). Uni then set this threat model for `parachute restore`: the input is the owner's own
backup or export, read by a program the owner runs. It may be damaged or come from elsewhere, so its contents aren't
trusted for where they write. A process that can already write in the live home while a restore runs is out of scope,
since it could edit `vault.db` itself. Fixed, each with a test that failed first:
- A snapshot's own `vault/.env` could send its attachments to any folder outside the home. That is refused unless the
  environment sets `ASSETS_DIR`.
- A file was checked, closed and opened again by its path to be copied. It is now copied from what was opened and checked.
- A killed restore left half a file in a shared folder, by its final name, which the next restore refused. Each is now
  written under a name of its own, put on the disk, then linked into place (or renamed without replacing, where the disk has no
  hard links). The next restore of that home that puts a file in the same folder deletes what was left.
- One vault out of a snapshot, beside its original, kept the original's vault id and its keys' link views. It now gets an id of
  its own and those views are dropped, by the check an export's restore uses.
- `backup status` and `backup now` suggested a one-vault restore where it would be refused.

A fresh Claude reviewer then read the whole restore change against this threat model: fix first. The new check read
`vault/.env` with a parser of its own, so a carriage return in the value, or an empty one, got past it: backup and restore now read it
with the vault's (`env-file.ts`). The commands suggested for a whole home left out the `ASSETS_DIR=` they needed, and named a
snapshot given by its path only by its name. All fixed, tests first. Kept on purpose: a vault recovered beside its own folder with no
readable `vault.db` gets a new id, as for an export, since that folder may hold the same one.

A second fresh reviewer said fix first again. Bun loads a `.env` from the folder it starts in, so a restore run in the backup's own
folder took an `ASSETS_DIR` from it as if the environment had set it; a `bunfig.toml` there could even name a program to run.
`bin/parachute` now has Bun read neither for `restore`, `backup verify` and `backup decrypt`, and nor do the vault commands a
restore runs. Three smaller points are fixed too: a suggested `--as` name could be too long or taken; after restoring a home that is
a link, the hint named the wrong backup folder; and a snapshot with no vault id kept its link views beside its renamed original.
Known: other commands (`vault import` among them) still read both files where they are run, as before.

A third fresh reviewer said **ship**, with three low points. One is fixed: a `.env` in the home's older place (its root), which the
vault moves to `vault/.env`, wasn't checked for `ASSETS_DIR`. Left: a crafted snapshot that lists files under `bin/` or `core/` puts
them in the restored home in place of the installed ones, as before this change (Parachute's own backups hold none); and once a
vault is back as `<name>-recovered`, but not yet renamed, `backup status` suggests a second name.

Known limits, by that threat model: something that swaps a folder for a link in the backup or in a shared folder, between a check
and the write, isn't guarded against.

Left as it is: a restore that is killed leaves its hidden staging folder, and `vault new` doesn't take its name first, so
on a host-managed home (which has no release lock) one that has just checked the name can still open the restored vault as its own.

**Verdict: ship after these fixes**, with the open items below for whoever takes it to a pull request.

## What was judged

| Surface | Files |
| --- | --- |
| A guest leaving a vault, `DELETE /account/vaults/<v>/membership` | `api-share-invites.ts`, `hub-server.ts` |
| Share invites at a role (`read` / `member` / `write`) | `share-invites.ts`, `account-mcp.ts`, `api-invites.ts`, `hub-db.ts`, `admin-login-ui.ts` |
| Format 4 restore keeping the export's vault id and link scopes | `cli/src/restore.ts`, `vault/core/src/portable-md.ts` |
| The `personal` door kind (left out of this branch, see the top) | `door-contract/src/{account-contract,conformance,index}.ts` |

## Found and fixed

Each fix has a test that fails without it. I proved that by reverting the fix, not the test, and watching the test
go red.

1. **Any vault token could take its person out of a vault.** The route accepted any valid Bearer with
   `aud: vault.<v>`. That included a key the person made for an app or an agent, a credential held to part of the
   vault, and one with no level on the vault. All of those are now refused. Accepted:
   - a sign-in for `<v>` at some level;
   - the account's admin Bearer (`account:self:admin`, the same bar as `/account/delete`);
   - the browser session, with same-origin and CSRF checks.

   It reuses the brief route's test, now shared as `vault-words.ts` `notThePersonsOwn`. Red: dropping that check, or
   the level requirement, fails "only the person's own sign-in leaves". **Limit, since closed (see the top):** an OAuth token looks the same
   whichever client asked for it (`created_via = oauth_refresh`). So an app or AI the person connected by OAuth, with
   any level on `<v>` or with `account:self:admin`, can still make them leave, as it can already say their words
   (`/brief`) or erase the account.
2. **The vault's maker could leave.** The prototype refused the recorded owner (`vault_owners`) only while no other
   `write` member existed. Once they left, that row named a non-member, and an erase of that person deletes vaults the
   row says they own. The maker is now always refused with 403 `owner_cannot_leave`, and so is the hub's owner. Red:
   dropping the guard fails "hub owner and the vault's maker are refused".
3. **Leaving did less than the owner ending the membership.** The statements route's person row also ends the vault's
   own grant for each typed key the person made. Self-leave only removed the role and tokens. Both now call one
   function, `vault-grants.ts` `endMembership`, which ends the role, every token naming the vault (with refresh
   families and consent; core #129), and the vault-side grants. The account MCP's `revoke-access` had the same gap,
   which was already on `next`. Its context now carries the hub's route to the vault, so it ends those grants too
   (`typedKeysOn` and `endFiledGrants`). Red: skipping that call fails "revoke-access ends the same as leaving". The test runs against a stand-in vault on a real port.
   It also shows the revocation push (`POST /internal/revocations`) reaching the vault, so open connections hear about
   it at once. Push delivery checks membership at send time (`push-deliver.ts`). Red: calling `removeUserVault`
   alone fails "leaving ends what the owner ending the membership ends".
4. **An open `write` share invite didn't count as admin.** `ownsShared`, which decides whether an AI is told a shared
   vault is still its owner's, counted older invites and other members but not share invites. That was safe only while
   they could give nothing above `member`. Red: the T-1137 test in `vault-words.test.ts`.
5. **The owner couldn't see what role an open invite gives.** `list-access`'s `invites` now carry `role`. An invite
   whose stored role this hub can't read is left out, matching `look`, which already refuses it.
6. **A portable restore took the export's vault id without being able to check.** The collision check skipped any
   sibling vault whose database wouldn't open, and any link to a disk that isn't mounted. Two vaults on one home could
   then share an id. Now it takes the id only when every vault on the home was read and none has it, and it says why
   when it doesn't. Red: restoring the prototype's skip fails "takes the export's vault id only when it can tell".
7. **Any string was taken as a vault id.** `readExportVaultId` accepted any non-empty string, and a restore made it
   the vault's permanent id. It was never used as a path or spliced into SQL, so the risk was an unchecked identity,
   not injection. It now accepts only the UUID `vault-id.ts` makes. Any other value counts as no id, for the import
   too: the vault keeps its own id and no link scope. Red: the two `readExportVaultId` tests in
   `portable-md-v4.test.ts`.
8. **Found by a second reviewer (`/code-review`, a fresh agent) after fixes 1 to 7.**
   - Someone a bound channel's roster let into a vault could leave, get 200, and be filed again on the reconciler's
     next pass (`channel-reconciler.ts` rewrites rows it owns). Leaving now answers 409 `channel_member` and the
     role stays: they leave by leaving the channel. Later review rounds set the exact rule: refuse while any binding
     on the vault writes that exact row. A `frozen` binding counts, because it files its roster again once set back
     to `sync`. A detached binding (`DELETE /api/channel-vaults`) doesn't, so nobody is stuck.
   - The hub's call ending a typed key's grant at the vault was minted as the person leaving: a 60-second admin
     token for someone who no longer belongs. It then ran as the hub's owner (since: `hub-internal`, see the top). On a hub with no admin, the call was
     skipped and logged; the token is already revoked at the hub.
   - A vault whose `vault.yaml` is present but whose `vault.db` is missing counted as "doesn't hold the id". It now
     counts as unreadable, like the other cases in 6. A folder with neither file isn't a vault (the vault's own
     `listVaults` reads it the same way), so it doesn't block a restore. A folder the user can't list counts as
     unreadable: `existsSync` returns false on a permission error, so the folder is now listed explicitly.
   - A vault call that throws after the membership has ended is logged. It never turns a leave that happened into
     a 500.
   - A restore printed the import's "(BLOW-AWAY)" wording although nothing was wiped. That wording is gone from a
     restore's output.
   - Red: the channel test fails with no refusal, with a refusal on any `channel:` row, and with a refusal for
     `sync` bindings only. The hub-owner assertion fails with the fix reverted. The restore test fails when a
     missing database is skipped, when a stray folder blocks, and when an unlistable folder is skipped.
   - A fourth round, on the revoke-access change: it then asked the vault as the hub's owner too (since: `hub-internal`),
     because the caller may have just revoked themself. Red: acting as the caller (a co-admin) fails "revoke-access
     ends the same as leaving". The last review round, on that final change, found nothing.
9. Lint: the prototype left biome errors (unsorted imports, formatting) in three files that were clean on `next`, and
   I added one duplicate import. Each touched file is now back to its count on `next`.

## Checked and found sound (tests pin them)

- **Invites:**
  - Only someone who runs the vault can invite. A `member` can't, at any role, and `admin`, `owner`, `Write`, empty,
    a number or a list is refused as a role.
  - Leaving out `role` gives `member`.
  - Accepting while already on the vault is refused, the role is unchanged and the invite stays open. A `write` admin
    offered a `read` invite stays admin.
  - The invite is single-use inside one transaction; expiry, taking back and a demoted maker all close it (tests
    already on `next`).
- **Older rows:** `share_invites.role` is added with `DEFAULT 'member'`, so existing rows read as `member`. A stored
  role outside the three opens nothing.
- **Restore:**
  - Both body links (`link_scopes`) and direct `link.scope` come back in a fresh home.
  - A sibling with the same id gets no adoption and no scopes, and the restore says so.
  - A malformed scope string is taken back as written without failing the restore. The view it names doesn't exist,
    so it matches nothing.
  - Adoption runs the import's `--blow-away` into a new vault in the restore's staging home, which wipes nothing. If it
    fails, that staging home is deleted; the home never had the vault.
  - Formats 1–4 still import: 245 vault portable and import tests pass, including old exports.
- **Brief edge cases, by reading:**
  - Case-insensitive homes: vault names are lowercase only (`validateVaultName`), so two valid names can't collide
    on one. Ids are compared case-insensitively.
  - Homes with several vaults: every vault folder is read (tested with an unreadable one, a missing database, an
    unlistable folder, a dangling link, a readable one and a stray folder).
  - Deleted vaults: `vault remove` deletes the folder, so its id is free. Core has no archived-vault state.
  - After leaving, the person's own `push_mutes` and `vault_words` rows stay. Push delivery checks membership at send
    time, and `vault_words` are read only for vaults the person reaches, so neither leaks anything. Re-invited, they
    get their own words back.
- **Door contract (left out of this branch, see the top):** `DoorKind` adds `"personal"` to `"hub" | "cloud"` and changes types only.
  `checkAccountDescriptor` compares against the kind the caller expects, so `hub` and `cloud` doors conform as
  before.

## Open

- **Ending a channel member's row on the statements route, or with `revoke-access`, comes undone.** The reconciler
  files it again; leaving refuses with 409 instead. This was already on `next`. Owner: core, channel sync.
- **Leaving while also on a bound channel's roster.** If someone joined by invite and their key is also on the roster
  of a `sync` channel bound to the vault, the reconciler holds back while the invite's row exists. Once they leave,
  its next pass files a channel row and they're back. The hub can't see a roster without a network call, so this
  needs the reconciler to remember a self-leave. Ending a channel member's row on the statements route has the same
  re-file problem, which was already on `next`. Owner: core, channel sync.
- **Rolling back after this ships.** An older hub ignores `share_invites.role`, so a `read` or `write` invite made on
  this code and accepted after a code-only rollback grants `member`. Take back open invites before rolling back.
  Owner: whoever releases 0.9.2.
- **Contracts first wasn't met (since closed for a box, see the top).** Then, nothing in `contracts/` described leaving or invite roles. The cross-door
  contract would be a `door/sharing` case: leave works for a guest, the maker gets 403, and `look` returns `role`.
  Moving that from `v1` to `today` is its own pull request. Owner: Uni, with Aaron or Benjamin for what the contract
  means. By reading (not run): no existing contract asserts a shape this branch changes. `look` is checked with
  `toMatchObject`; `list-access` is checked only on `access`; the golden pins only the list/grant/revoke schemas,
  which didn't change. `deliberate.json` (sharing) still says "becoming a member"; that's true by default, but it
  doesn't mention roles.
- **Cloud alignment, not verifiable here.**
  - Not checked against Cloud's code. Whether Cloud's personal door serves `door: "personal"` in
    `/.well-known/parachute-account` is unconfirmed.
  - The brief's `"local"` kind doesn't exist: a box's descriptor says `"hub"`, and the contracts call it `"box"`.
  - Cloud's email invites use `can: "write" | "read"`, where `write` means read and write. Here `role: "write"`
    means admin. The app must not map one onto the other.
  - Owner: Cloud and app, before the app offers a role picker.
- **`vault create` is deprecated.** A restore still makes its vault with `vault create`, which is now
  `vault new` (gone in 1.0). That was already on `next`. Owner: core, before 1.0.
- **Admin page wording.** The hub's admin invites page labels a shared `write` invite "read & write (shared)", but
  `write` is admin. That label was already on `next`; this branch doesn't touch the page. Owner: hub UI.
- **No cross-door route yet.** `DELETE /account/vaults/<v>/membership` isn't in `ACCOUNT_ROUTES`, which lists the
  routes every door serves; neither are the brief or statements routes. Add it when Cloud serves it too.

## Checks on the prototype, before it came onto `next`

The checks since are in the pull request (#362).

- `bun test packages/cli/src/restore.test.ts packages/vault/core/src/portable-md-v4.test.ts`: 38 pass, 0 fail.
- In `packages/hub`, `bun test src/__tests__/api-invites.test.ts src/__tests__/share-invites.test.ts
  packages/door-contract/src/__tests__/vectors.test.ts`: 135 pass, 0 fail.
- The whole hub suite, one process per file, six at a time (214 files): 5,602 pass, 1 fail. The failure is
  `api-modules-ops.test.ts` "runInstall sets PARACHUTE_HUB_ORIGIN in child env", which passes run alone (68 of 68)
  and in the earlier full run. It is under load, in code this branch doesn't touch. A single `bun test ./src` takes longer
  than the 10-minute limit for one command here. That run's first third was cut off by the timeout after 21 files;
  those same 21 files, run again together, passed (872 tests, 305s), so it was slowness, not a hang.
- The vault's portable and import tests (13 files, Formats 1–4 and old exports): 245 pass.
- `tsc --noEmit` exits 0 in hub, cli, vault and door-contract. biome matches `next` on every touched file.
- For real:
  - The `parachute-core` CLI exported a made-up vault and restored it twice. Beside the original in the same home,
    it didn't take the id and said why. In a fresh home with a stray folder, it took the id back and kept the link
    scope.
  - `hubFetch` served on a random loopback port, called with `curl`:
    - a narrowed credential: 403;
    - the vault's maker: 403;
    - the hub's owner: 403;
    - a channel member whose binding is frozen: 409;
    - the guest: 200, then 401 because the token was revoked;
    - `revoke-access` over `/account/mcp` with the owner's account token: 200, logged `vault access revoked … via=mcp`.
- Dependencies came from `bun install --frozen-lockfile`, which filled `node_modules` (gitignored) from bun's local
  cache in 3.5s. I didn't watch network traffic, so I can't say for certain it made no registry request.
- The restore test's unlistable-folder case is skipped when run as root, which can list any folder.
