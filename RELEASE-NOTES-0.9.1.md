# Parachute 0.9.1

0.9.1 makes a box safer to run and easier for an AI to work with. Types get their own place in the vault, links keep
everything said about them, the whole home is backed up every night, and one damaged vault no longer takes the rest
down. This release moves the vault's schema from 32 to 35, so **going back to 0.9.0 means restoring the backup the
upgrade takes**. Read "Moving a 0.9.0 box to 0.9.1" before you move.

## What changed since 0.9.0

**Types and tags are two things.** A type has fields (a `task` with `status` and `due`); a tag is a label. Types now
live in their own table, and Parachute's own records (applets, setups, views, themes, settings, skills, notifications
and the like) are built-in `parachute/…` types that can't be changed by accident. The first open moves every vault
over once, without changing a record's body, fields or who wrote it. A record that can't take its new shape is kept
whole as `parachute/held`, with what it was and why. Passing one of your types in `tags` still works: it is filed
under `types`, with a warning that says so.

**Links keep what you said about them.** A link's own facts (since when, what role), its words and who wrote it stay
with it when the record it points at appears, is renamed or is deleted.

**Backups are on by default.** `parachute serve` backs up the whole home every night at 03:00, and at start if the last
good backup is more than a day old: every vault and its files, the hub's accounts and keys, and the settings. The
backups sit beside the home (`~/.parachute-backups` for `~/.parachute`) and keep 7 daily, 4 weekly, 12 monthly and 1
yearly. `parachute status` and `parachute doctor` warn when the backups share the home's disk; set `backup.dir` to
another disk, or a `backup.post_hook` (restic, rclone, rsync) to copy them off. New commands:
`parachute backup now | status | list | verify | schedule`, and `parachute restore` to put the whole home, or one
vault under a new name, back. Retention never deletes the last good copy of a vault that went missing. Details:
`docs/BACKUPS.md`.

**One damaged vault no longer takes the box down.** A vault whose database is missing or unreadable answers `503` with
the `parachute restore` command that brings it back, while every other vault keeps serving. A missing database is
never quietly made again empty. `parachute status` and `parachute doctor` name it.

**Your AI and your apps get clearer answers.** The HTTP API describes itself at `GET /vault/<name>/api` for whoever
holds a key. Errors carry a `docs` link to the fix. A misspelt query parameter is named with "Did you mean…?". Search
finds a voice memo by what was said in it. Every MCP tool has a title, and `query-records` names who wrote a record.

**Applets.** An applet is checked as the Parachute app will run it, when it is written and on demand (`check-applet`,
`POST /api/applets/check`): syntax errors, missing parts and CSS an older phone drops come back as warnings. The
applet recipe teaches layout, with two new worked examples, and lists the app's 50 Kit v2 parts. Only an admin key
makes, changes or deletes an applet, as with a skill.

**Push notifications from a box.** A notification written in a vault (the built-in `parachute/notification` type)
reaches the person's devices through the Parachute app, with a per-device choice of how much it shows.

**Erasing a person.** `parachute user erase` (and `POST /account/delete` for someone erasing themselves) revokes the
person's keys, deletes the vaults they made that nobody else is a member of, and clears their accounts, then checks
each is gone. A vault from before the box recorded who made it is kept unless an admin names it with `--also-vault`.
Details:
`docs/ERASING-A-PERSON.md`.

**Also:** a device may choose a record's id (a ULID) so an app can save offline; import and export keep a note's body
byte for byte and lose nothing silently; `parachute serve` no longer gives valid tokens a `401` under load, and says
`503` (try again) when it can't check a token; the consent page offers only what the person can grant; sign-in and
consent pages pass WCAG AA in light and dark; a hub on a port other than 1939 is found by every command; `doctor`
finishes in 0.6 s on a 750 MB test vault, down from 4 s.

The full list, release by release: `CHANGELOG.md` (0.9.1-pre.1 to 0.9.1).

## Before you move: what may need a change on your side

Most people need to do nothing. If you wrote your own client, script or applet against 0.9.0, check these:

- **Writes refuse unknown keys.** A record, type or vault write with a key the API doesn't know is
  `400 unknown_parameter`, naming the key. A client that echoes a whole record back must send only the fields it
  changes.
- **A record id you send must be a ULID.** Leave `id` out to let the vault choose one.
- **Lists stop at 1,000 per call.** A bigger `limit` gives 1,000 and a `limit_clamped` warning; page on with `cursor`.
  Paging by `offset` with a `limit` over 1,000 is refused.
- **Built-in types are locked.** A write that would change a built-in `parachute/…` type is refused over REST with a
  lowercase `error_type` (`"builtin_class_forbidden"`, `"builtin_type_locked"` and so on), as `/api/types` and the
  recipes say.
- **Admin only:** writing an applet or a skill, and setting a vault's description (`update-vault`). A write key or a
  member is refused with a plain reason.
- **A setup is `parachute/setup`.** Writes and queries naming `parachute/bundle` (its name in some 0.9.1
  prereleases) still work, with a warning, but records come back as `parachute/setup`.
- **Transcription settings:** the engines are `local`, `http` (any OpenAI-compatible server) and `off`. The old
  `TRANSCRIPTION_PROVIDER`, `SCRIBE_URL` and `SCRIBE_AUTH_TOKEN` are read for this release only; `SCRIBE_TOKEN` and
  the hub's `--transcribe-key` are gone, as are the `transcribe-cpp`, `parakeet-mlx` and `onnx-asr` engines.
- **The vault's old tarball backup is replaced** by the home backup above. `backup:` destinations in the vault's
  `config.yaml` are no longer read.
- **Old MCP tool names** (`update-tag`, `rename-tag`, `merge-tags`, `delete-tag`, `prune-schema`,
  `request-attachment-upload`, `manage-token`) leave the tool list. They still answer a call until 1.0.

## Moving a 0.9.0 box to 0.9.1

0.9.1 is on npm `latest`. A box set up from 0.9.0 follows `latest`; nothing moves until you move it.

1. **Try it on a copy** while 0.9.0 keeps serving: `bunx @openparachute/core@latest upgrade --check`. It copies the
   home's databases to a scratch folder, runs the step and the schema move there, reports what it found and removes
   the copy. Your home doesn't change.
2. **Move:** `parachute upgrade` (it installs 0.9.1 but doesn't restart the server), then `parachute restart`; or by
   hand: `parachute stop`, `bun add -g @openparachute/core@latest`, `parachute start`. Before the first command opens anything, 0.9.1 backs up every database beside the home (in
   `parachute-upgrade/0.9.0-to-0.9.1-<time>/`) and records the step in `run/release.json`. It won't take the step
   while 0.9.0 still serves the home. The first open then moves each vault to schema 35 and re-indexes it once for
   search; on a large vault that first start takes longer.
3. **Check:** `parachute status` and `curl -s http://127.0.0.1:1939/health` say 0.9.1, and `parachute backup status`
   says when the first backup ran.

A host that runs Parachute inside its own app (`serve --embedded`) gets no upgrade backup: back the home up before you
hand it to 0.9.1.

## Going back to 0.9.0

0.9.0 refuses a vault at schema 35, so the way back is the upgrade's backup:

1. `parachute stop`.
2. `parachute upgrade --rollback --restore`. It asks first, then checks the backup, exports every record changed since
   the upgrade (`changed-since-<time>/<vault>.json`, so no write is lost for good), moves the live databases aside
   (nothing is deleted) and puts the backup's in place. Every key revoked since the upgrade stays revoked; keys and
   app approvals made since are gone and must be made again.
3. Put 0.9.0 back: `bun add -g @openparachute/core@0.9.0` on an npm or bun install (the command says what to
   reinstall for yours), then `parachute start`.

Records written under 0.9.1 are in the export from step 2, not in the restored vault; bring back the ones you need.
Details: `docs/UPGRADE-0.9.md`, "Going back".

## A box on 0.8 or 0.7

A 0.8 box moves straight to 0.9.1 the way `RELEASE-NOTES-0.9.0.md` describes. Its way back is then the restore above,
not 0.9.0's code-only rollback. A 0.7 box moves with `parachute-core takeover` first (README, "Install").
