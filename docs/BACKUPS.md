# Backups: the whole home, every night

`parachute serve` backs up the whole home (every vault, its attachment files, the accounts and keys in `hub.db`, and
the settings) once a day at 03:00 local time, and at its start when the last good backup is more than a day old. You
don't install anything: no cron job, launchd agent or systemd timer. It works the same on Linux, macOS, WSL and in a
container.

```
parachute backup now                  back up now
parachute backup status [--json]      ok, never, stale, failed, off, same-disk or degraded, and why
parachute backup list [--json]        the snapshots kept
parachute backup verify [<snapshot>]  check one (the newest by default): hashes, integrity, attachment files
parachute backup decrypt <snapshot> --identity <key file> --to <folder>   open an encrypted one (below)
parachute backup schedule off         no scheduled backups (`backup now` still works)
parachute backup schedule on          daily at 03:00 again
parachute backup schedule 04:30       daily at 04:30
```

`backup status` exits 1 while a registered vault's `vault.db` is missing on disk (a data problem, as `parachute status`
exits 1 for one) and says `degraded` when the backups are otherwise fine, with a `WARNING` line naming each one and the
`parachute restore` that brings it back. (With a shared `ASSETS_DIR` that would be refused, so it names what works
instead: see "A portable export" below. `parachute status`, `parachute doctor` and the vault's own 503 do the same.
They run the restore's own check, so the name they give the copy is free, and for a folder whose name isn't a valid vault name
they suggest only the whole home. An `ASSETS_DIR` set only for the server is seen only by the 503.)

Each of them says first to copy the lost vault's folder aside, with the command. A backup copies attachments by the
vault's database, so photos added since the last good snapshot are in that folder only, and `parachute vault rm`
deletes it. The copy goes beside the home, or inside it when the home is at the top of its disk (a container's volume), where
the backups then hold its files too, all but its `vault.db`: remove it once the vault is right. When several vaults are lost and one of them needs the whole home's restore (or `hub.db` is lost too), all are
given that one restore, once: it moves the home aside, and a vault restored beside the others before it would go with it.
(A damaged `hub.db` makes it stop and ask for `--forget-revocations`: see below.) A 503 speaks of its own vault only, and sends you to `parachute doctor` when more than one is lost.

A vault whose `vault.db` SQLite can't read (damaged: its header overwritten, a bad page) doesn't stop the backup.
The run copies `hub.db`, every other vault and the home's settings, leaves that vault out, names it in
`vaults_damaged` (in the snapshot's manifest and `last-backup.json`), removes no file from `files/`, and keeps the
earlier snapshots holding a good copy of it, as for a missing one. `backup now` warns and exits 1 (the snapshot is
made and recorded, but isn't whole, so `parachute backup now && parachute vault rm <vault>` stops there), and `backup
status` says `degraded` and exits 1, naming the vault and the `parachute restore` that brings it back. `parachute
restore` lists such a snapshot with `lacks <vault> (damaged)` (`lacks` in `--json`), and a whole-home restore of it
warns that it has no copy of that vault. Copy the damaged vault's folder somewhere safe before `parachute vault rm`
(the backup has no copy of it). Status names the vault until the next backup reads it again, so after putting it
right (restore, rename back) run `parachute backup now`; renaming the damaged vault away also drops it from status,
though the newest snapshot still has no copy. A damaged `hub.db`, or every vault damaged, still fails the run.

`parachute status` prints one `backup:` line, and `parachute doctor` has a Backups check. For a vault admin,
`GET /vault/<name>/api/health` (and the root `GET /health` with an admin key) answers `backup: { status, last_at }`.
A reader's token and the unauthenticated `/health` get nothing about backups, and no answer ever shows a path.

## Where it goes

By default the backups go beside the home, in a folder named for it: `~/.parachute` is backed up to
`~/.parachute-backups`, `/srv/parachute/home` to `/srv/parachute/home-backups`. They never go inside the home, because a
backup there would be lost with the home. A backup holds password hashes and signing keys, so its folders are 0700 and
its files 0600.

A folder holds one home's backups (`home.json` in it names the home): another home's backup there is refused, since
each home's clean-up would remove the other's snapshots. A `backup.dir` you set must already exist. The backup never
makes it, because a missing folder is most often a disk that isn't mounted, and a backup made in its place would land on
the home's own disk.

```
~/.parachute-backups/
  files/<vault>/<attachment path>       each attachment, copied once and never rewritten
  files/index.json                      "<vault>/<path>" -> { size, mtime, sha256, file }
  snapshots/2026-12-11T03-00-00.000Z/
    manifest.json                       version 2: release, schema numbers, a sha256 per file,
                                        each vault's attachments and its released and missing files
    home/hub.db
    home/vault/data/<vault>/vault.db, vault.yaml, …
    home/…                              the rest of the home (below)
  home.json                             the home these backups are of
  last-backup.json                      the last run: when, ok or failed, bytes, files missing, same disk
```

- **The whole home.** Besides the databases: the settings (`vault/config.yaml`, `vault/.env`, `parachute.yaml`), the
  hub's state files (services, connections, agent grants, the tunnel's config, well-known files, the hub's git
  repositories) and each vault's own files. Left out: what an install brings back (`core/`, `bin/`, `transcription/`
  models, `.bun/`, `node_modules/`), run state (`run/`), logs, attachments and git mirrors (`files/` has the
  attachments), and database sidecars. A database other than `hub.db` and the vaults' is never copied byte by byte
  while live; the manifest names it under `left_out`.
- **Databases first, then files.** Each database is copied with SQLite's `VACUUM INTO`, which gives a consistent copy
  while the server keeps writing. The attachment list is then read from the copied databases, so every file a snapshot
  names was on disk when its database was copied, or is listed as missing.
- **Files once.** An attachment already in `files/` with the same size and modification time is not copied or hashed
  again. A new file is copied as a reflink where the disk supports it (APFS, Btrfs, XFS), otherwise byte by byte. It
  is never a hard link, which would share the live file's fate. A copy in `files/` is never rewritten: if a file's
  content changes, the new content goes beside it as `<path>@<sha256 prefix>`, and each manifest names the copy it
  means.
- **Released and missing.** An audio file the vault deleted after transcription counts as released. A file the
  database names but the disk doesn't have counts as missing (`files_missing` in last-backup.json). The backup still
  succeeds in both cases, and when a file is deleted while the backup runs.
- **Unreadable.** A file or folder in the home the backup can't read (its permissions) doesn't stop the backup: the
  snapshot is made without it, its manifest lists it under `unreadable`, and the run is recorded as failed, naming it,
  until the permissions are fixed. A day's kept snapshot may be an incomplete one, but retention also keeps the newest
  complete snapshot whatever its age, so weeks of permission trouble never leave only incomplete ones.
- **Room first.** Before anything is written the backup checks free space. If there isn't enough it fails, says how much
  it needs, and removes nothing.
- **Kept.** The newest snapshot of each of the last 7 days, 4 weeks, 12 months and 1 year (local calendar), so an
  extra run in a day doesn't push older days out, plus the newest complete snapshot (see Unreadable). A file in `files/` is removed only
  when no remaining snapshot and no live vault names it. If any snapshot's manifest can't be read, no file is removed.
- **A vault lost or emptied is never pruned away.** Each manifest records every vault's record count, and the vaults
  whose `vault.db` was missing (`vaults_missing`) or damaged (`vaults_damaged`). When the newest snapshot has lost a vault an earlier one holds,
  retention keeps two earlier snapshots for it, even ones the rules above would remove (the same day's included): the
  newest holding more of its records than the newest snapshot does (the latest work) and the one holding most of them
  (a vault lost over several backups). It goes by record counts: a copy with no more records than the newest, even
  different ones, isn't held; a newer copy whose count can't be read is held too. Lost means: its `vault.db` is
  missing or damaged, or its copy in the newest snapshot had no count it could read; it holds sharply fewer records
  (none, or half or fewer having lost at least 5); or it is gone from the home entirely (its folder deleted, or `vault/data` unreadable). The last looks the same as a
  vault removed or renamed on purpose, so it is kept for 30 days from the first backup that found it gone (that
  snapshot, and the last one listing the vault, are kept too, so the 30 days don't slide), then lets go. A
  vault that held no records keeps nothing. The run says which snapshots it kept and why (`held` in last-backup.json,
  and a `WARNING` line), and warns about each registered vault whose `vault.db` is missing. Kept snapshots age out
  normally once a backup holds the vault whole again. If the loss was on purpose (a vault you emptied or removed),
  delete the kept snapshot's folder under `snapshots/` by hand to let it go sooner.
- **A history cap reaches new snapshots only.** Versions trimmed by a type's `max_versions` are gone from the vault, and
  so from every snapshot taken after. Snapshots taken before still hold them until retention removes those.
- **One at a time.** A lock in the folder stops two backups from running into it at once. A second one does nothing,
  says so, records nothing and exits 75. What a run cut short leaves (a half snapshot, a half-copied file) is removed
  by the next one.
- **Your folder.** Folders the backup makes are 0700. A `backup.dir` you made yourself keeps its own mode, but
  everything the backup writes in it is 0700/0600.

## Encrypted backups

Off unless you set it. Give the backup an [age](https://age-encryption.org) **public** key and everything it writes from
then on is encrypted to it:

```
age-keygen -o parachute-backup.key      # on another machine: your laptop, a USB stick
parachute config set backup.encrypt_to age1…   # on the box: the public key it printed
parachute backup now
```

**Keep the private key off the box.** The box needs only the public key, so it can write backups it can't read, and
someone who takes the backup disk or the copy in the cloud gets nothing. It also means nobody can open these backups
without `parachute-backup.key`: keep two copies of it, away from the box and from the backups.

The box needs the `age` program (`apt`, `dnf`, `pacman` or `brew install age`; the longer `age1pq1…` keys need age 1.3
or newer) and `tar`. Set the key in `parachute.yaml`, as above: a variable set for the service only
(`PARACHUTE_BACKUP_ENCRYPT_TO`) isn't seen by a `backup now` you run yourself, which then warns that it wasn't
encrypted. If the key is mistyped or set under a misspelt name, or `age` isn't there or fails, the backup fails and
`backup status` says why. It is never written unencrypted instead.

```
~/.parachute-backups/
  files/<random>.age                    each attachment, encrypted once
  snapshots/2026-12-11T03-00-00.000Z/
    snapshot.tar.age                    the manifest.json and home/ described above
    manifest.json                       version 3: what retention needs, in the open
```

- **What can still be read** in the folder: the vaults' names, how many records and attachments each has, sizes and
  times, the home's path, and in `last-backup.json` why the last run failed (it names a file that couldn't be read). No
  note, setting, password hash, key or attachment name.
- **On the box** each snapshot is put together in the home's `run/` folder, then encrypted, and the plain copy removed,
  so the home's disk needs free room for about twice its databases while a backup runs, or three times when the backups
  are on the same disk. The room is checked first.
- **Backups from before stay as they were.** `backup now` and `backup status` say how many unencrypted snapshots are
  left. Retention removes them in time (the yearly one last). To be rid of them now, delete their folders under
  `snapshots/` and run `parachute backup now`, which removes the files only they used. One stays, unencrypted: an
  attachment the vault still names whose file is gone from the home, since the backup may hold its last copy. For
  the same reason encrypted copies that can't be matched to an attachment stay while one is missing.
- **Schedule, retention, `post_hook`, `backup verify`** work as before. `verify` on the box checks that the encrypted
  files are as they were written; it can't look inside.
- **A new key** applies from the next backup, which encrypts the attachments again. Older snapshots still need the old one.
- **Not covered:** the home itself (encrypt the disk for that), and the copies a takeover, an upgrade or a restore leaves
  beside the home (`parachute-upgrade/`, `<home>.before-restore-…`).

**Opening one.** Where the private key is, with the backup folder (or a copy of it) at hand:

```
PARACHUTE_BACKUP_DIR=<the backup folder> parachute backup decrypt <snapshot> --identity parachute-backup.key --to opened
parachute restore opened/snapshots/<snapshot>          # or copy `opened` to the box and restore it there
```

`decrypt` checks every file on the way in and out, and `opened` is a plain backup folder: restore from it as below, then
delete it. Restoring an encrypted snapshot directly is refused, saying this. Without Parachute, age and tar are enough:

```sh
age -d -i parachute-backup.key snapshot.tar.age | tar -x      # manifest.json and home/
age -d -i parachute-backup.key -o photo.png files/<random>.age   # manifest.json says which file is which
```

## Checking a snapshot

`parachute backup verify [<snapshot>] [--json]` checks the newest snapshot, or the one named:

- every file under `home/` against the sha256 in its manifest;
- `PRAGMA integrity_check` on hub.db and every vault.db (read-only: nothing is written beside them);
- every attachment file the manifest names, hashed again in `files/`.

It names each file that is missing or damaged and exits 1 if there is any. It refuses any snapshot whose manifest
names a path `parachute restore` would refuse to follow (a part that is empty, `.` or `..`, or a vault named by a
path): verify and restore read paths by one rule. Run it on a copy you made with a post_hook
too: `PARACHUTE_BACKUP_DIR=<the copy> parachute backup verify`.

## Restoring

```
parachute restore [--json]                                   the snapshots, newest first
parachute restore <snapshot> [--yes] [--forget-revocations]  the whole home
parachute restore <snapshot> --vault <name> --as <new-name>  one vault, beside the live ones
parachute restore <export.tar | folder> --as <new-name>      a portable export, into a new vault
```

`<snapshot>` is a name from the list, or a snapshot folder's path (a copy elsewhere, or an upgrade's backup in
`parachute-upgrade/`). Nothing a restore does deletes anything.

**What a restore trusts.** You run it, on your own backup or export. That may be damaged, or come from elsewhere, so what
is in it never decides where outside the home a restore writes, and a link in it is never followed. Nor does `restore` take
settings from a `.env`, or run what a `bunfig.toml` names, in the folder you run it in, which may be the backup's. A program that can already write in your
home (or the backup, or a shared `ASSETS_DIR`) while the restore runs isn't guarded against: it could change `vault.db` itself.

**One vault back** (the everyday case: something was deleted last week). `--vault notes --as notes-back` adds the
snapshot's `notes` as a new vault, `notes-back`, with its attachment files. The live `notes` is not touched, and the
server can keep running: the new vault is registered and served at once. It has no git mirror, no triggers (a copy
must not fire the live vault's webhooks) and none of the old vault's own keys; the box's admins reach it, and you share it like any vault. Copy back what you need, then remove it.
A name that is already taken is refused.

Beside the vault it came from, the new vault is a vault of its own: it gets a new vault id, and links a narrow key wrote are no
longer held to that key's view, as when an export is restored beside its vault (below). The restore says so. Where that vault is
gone, as in a new home, the restored one keeps both; a vault folder whose `vault.db` is missing or can't be read isn't gone, since it may
have the same id. A snapshot with no vault id (nothing had asked for one yet) can't tell, so it is treated as beside its original
wherever the home has a vault.

**The whole home** (a broken disk, a bad change). Stop Parachute first: the restore refuses (exit 7) while anything
holds the home's databases. Then it:

1. checks the snapshot as `backup verify` does, and refuses one that doesn't check out;
2. copies it beside the home (`.<home>.restoring-<time>`) and checks every file and database again there;
3. carries every revocation made since the snapshot from the live hub.db into the restored one: a token, session,
   app, invite or signing key revoked since stays revoked, a password changed since stays changed, and a token minted
   since is revoked (the restored hub wouldn't know it). Not carried: an account deleted or erased since comes back
   (its tokens and sign-ins stay revoked), and an account's role and vaults are the snapshot's again. The command names
   those accounts — re-run `parachute user erase <username>` after the restore if the person should stay erased.
   Backups are never modified automatically when a person is erased (see `docs/ERASING-A-PERSON.md`); delete pre-erase
   snapshot folders under `snapshots/` by hand if old copies must be removed. A live
   hub.db that can't be read, or is another hub's, stops the restore; `--forget-revocations` goes on without (whatever
   was revoked since then works again);
4. exports every note changed or added since the snapshot to `<home>-restore-rescue-<time>/`, one JSON file a vault;
5. moves the installed program (`core/`, `bin/`, `transcription/`) into the restored home, moves the live home aside to
   `<home>.before-restore-<time>`, and puts the restored home in its place (0700).

With `ASSETS_DIR` outside the home, only the attachments missing there are added. The environment must set it: a
snapshot whose own `vault/.env` names a folder outside the home, or no full path, is refused, and the restore says how to run it if that folder is
yours. A file already there with other content stops the restore, which names it: move it away and run the restore again. So does
a link below that folder (`ASSETS_DIR` itself may be one). If the restore stops after adding some, they stay there, and it says how
many. Each file gets its name only once it is whole; one that was killed can leave a hidden `.restoring-…` file, which the
next restore of that home that puts a file in the same folder deletes.

Restores and `backup verify` read a snapshot's regular files only. A link inside the snapshot or under `files/` is refused,
even one to the right bytes; the backup folder itself may be behind one.

Attachment files added since the snapshot, and the vaults' git mirrors, are in the home moved aside. With no live home
(the disk is gone), the restore puts the snapshot in place and has nothing to carry or rescue; point it at the backups
with `PARACHUTE_BACKUP_DIR` or the snapshot's path. It asks before it starts; add `--yes` where nobody can be asked.

A snapshot from before manifest version 2 (an upgrade's database backup) holds only the databases: the restore puts
those back over the live home's settings, keeps the live attachment files and any live database the snapshot doesn't
hold (one its backup skipped as unreadable, a vault it doesn't have), and says that attachment files weren't in the
snapshot. The vaults' git mirrors go along too. A vault such a snapshot keeps in another folder than the home
keeps it in now (`vaults/` before `vault/data/`) is refused, since restoring it would leave two copies.

A home that is a symlink (`~/.parachute` → a data disk) is restored where its data is; the link is left as it is. If
a step fails, the restore puts back what it moved and removes its staged copy; if putting back fails too, it says
where everything is.

**A portable export.** `parachute restore notes.tar --as notes-2` (or an export folder) imports it as the new vault
`notes-2`, printing the import's report: what it created, and each record it held or skipped, and why. Stop Parachute
first. The import runs in a hidden staging folder (`vault/data/.restoring-…`), and the vault appears only once it is
whole. A restore that stops leaves no vault; one that was killed can leave that hidden folder, which you may delete when
no restore is running. If something takes the name `notes-2` meanwhile, the restore stops and leaves it alone. If another
`parachute` command is still running on the home when the import is done, it stops too (exit 7); run it again.

**With a shared `ASSETS_DIR`** (one folder of attachments for every vault), an export, or one vault out of a snapshot,
isn't restored: vaults there can show each other's files, and one that lets go of a file deletes it for the other. The
restore says so and changes nothing. Restore the whole home instead (with `ASSETS_DIR=<that folder>` in front, if
only `vault/.env` sets it and it is outside the home), or restore the vault into a home of its own:
`PARACHUTE_HOME=<a new folder> parachute restore <the snapshot's path, or the export> …`, with `ASSETS_DIR` not set. Run
a restore with the same `ASSETS_DIR` as the server (both also read `vault/.env`): one set only for the server can't be seen.

A Format 4 export carries its vault's id, and the new vault takes it back as a restore of that vault, so links a narrow
key wrote stay held to that key's view. It doesn't when another vault on this home already has that id (as when you
restore beside the original), when one can't be read to tell, or when the id isn't one Parachute makes. The restore still
runs and says so, but links a narrow key wrote are then no longer held to that key's view. If the id the vault
is to take back changes in the export while it is being read, the restore stops. A second restore of one vault, from an export or a snapshot, is refused (exit
7) while one runs on the same home. An export whose `.parachute/vault.yaml` is a link out of it, or isn't a file, is
refused before anything is made.

## Settings

In `parachute.yaml` (or the environment, which wins). The server reads them each time it runs a backup, so an edit
needs no restart:

```yaml
backup:
  schedule: "03:00"               # or "off"                                 env PARACHUTE_BACKUP_SCHEDULE
  dir: /mnt/second-disk/parachute # the backup folder                        env PARACHUTE_BACKUP_DIR
  post_hook: restic backup "$1"   # run after each backup, with its path     env PARACHUTE_BACKUP_POST_HOOK
  encrypt_to: age1…               # encrypt every backup to this public key  env PARACHUTE_BACKUP_ENCRYPT_TO
```

`parachute config set backup.dir /mnt/second-disk/parachute` sets one.

The old settings under `backup:` in `vault/config.yaml` (schedule, destinations) are no longer read. `parachute backup
status` says so when it finds them. To copy each backup to where those destinations pointed, use a `post_hook`.

## same-disk: one disk loses both

If the backup folder is on the same disk (the same device) as the home, a failing disk takes both, and the status
says `same-disk`. Two things clear it:

- a `backup.dir` on another disk or mount (an external drive, a NAS mount, a second volume);
- a `backup.post_hook` that copies each backup off the machine and exits 0.

The hook runs as `sh -c '<post_hook>' post_hook <snapshot path>` once the snapshot is complete, so the path is `$1`.
`PARACHUTE_BACKUP_SNAPSHOT` and `PARACHUTE_BACKUP_DIR` are set too, and `PARACHUTE_BACKUP_INCOMPLETE=1` when the
snapshot lacks something it couldn't read. If the hook exits non-zero, or runs longer than six
hours, the run is recorded as failed and the snapshot is kept. Some hooks:

```sh
# restic (encrypted, deduplicated; RESTIC_REPOSITORY and RESTIC_PASSWORD_FILE in the server's environment)
restic backup "$PARACHUTE_BACKUP_DIR" --exclude "$PARACHUTE_BACKUP_DIR/.lock"

# rclone to any cloud store; with an rclone `crypt` remote the copy is encrypted
rclone sync "$PARACHUTE_BACKUP_DIR" my-crypt-remote:parachute-backups

# rsync to another machine over ssh
rsync -a --delete "$PARACHUTE_BACKUP_DIR/" backup-host:parachute-backups/
```

Backups hold password hashes, signing keys and your notes. Anything that leaves the machine should be encrypted: set
`backup.encrypt_to` (above) and any copy is, or use restic (always encrypted) or an rclone `crypt` remote.

## In a container

A home at the top of a disk (`PARACHUTE_HOME=/data`, as in a container) has no folder beside it that survives the
container. With no `backup.dir` set, the backup refuses and the status is `failed`. Mount a second volume and point
`PARACHUTE_BACKUP_DIR` at it:

```yaml
services:
  parachute:
    environment:
      - PARACHUTE_HOME=/data
      - PARACHUTE_BACKUP_DIR=/backups
    volumes:
      - parachute-data:/data
      - /mnt/other-disk/parachute-backups:/backups   # a bind mount on another disk clears same-disk
```

Two Docker volumes on the host's one disk still count as `same-disk`. Use a bind mount on another disk, or a
`post_hook`.

## What it replaced

Before 0.9.x the vault had its own backup (`parachute-vault backup`, a tarball of the vaults to configured destinations)
and a macOS-only launchd agent for its schedule. Both are gone. `parachute-vault backup [status] [--schedule]` now
runs the home backup described here (`--schedule manual` is `off`; `hourly`, `daily` and `weekly` are all the one
daily schedule), and `parachute serve` removes the old launchd agent
(`computer.parachute.vault.backup`) the first time it starts.
