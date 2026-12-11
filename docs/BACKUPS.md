# Backups: the whole home, every night

`parachute serve` backs up the whole home (every vault, its attachment files, the accounts and keys in `hub.db`, and
the settings) once a day at 03:00 local time, and at its start when the last good backup is more than a day old. You
don't install anything: no cron job, launchd agent or systemd timer. It works the same on Linux, macOS, WSL and in a
container.

```
parachute backup now                  back up now
parachute backup status [--json]      ok, never, stale, failed, off or same-disk, and why
parachute backup list [--json]        the snapshots kept
parachute backup schedule off         no scheduled backups (`backup now` still works)
parachute backup schedule on          daily at 03:00 again
parachute backup schedule 04:30       daily at 04:30
```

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
- **One at a time.** A lock in the folder stops two backups from running into it at once. A second one does nothing,
  says so, records nothing and exits 75. What a run cut short leaves (a half snapshot, a half-copied file) is removed
  by the next one.
- **Your folder.** Folders the backup makes are 0700. A `backup.dir` you made yourself keeps its own mode, but
  everything the backup writes in it is 0700/0600.

Restoring from these snapshots (`parachute restore`) and checking them (`parachute backup verify`) come in the next
release.

## Settings

In `parachute.yaml` (or the environment, which wins). The server reads them each time it runs a backup, so an edit
needs no restart:

```yaml
backup:
  schedule: "03:00"               # or "off"                                 env PARACHUTE_BACKUP_SCHEDULE
  dir: /mnt/second-disk/parachute # the backup folder                        env PARACHUTE_BACKUP_DIR
  post_hook: restic backup "$1"   # run after each backup, with its path     env PARACHUTE_BACKUP_POST_HOOK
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

Backups hold password hashes, signing keys and your notes. Anything that leaves the machine should be encrypted (restic
always is; with rclone use a `crypt` remote).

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
