# Changelog: @openparachute/core

The 0.9 line ships from `main` to npm `next` and `latest` (0.9.0-pre.1 to pre.3 went to `beta`; RELEASING.md); the 0.8
line keeps its own CHANGELOG on `release/0.8`.
Each section says what changed since the one below it, for someone running Parachute. Pull request numbers are in
brackets. The hub's and the vault's own changelogs (`packages/hub/CHANGELOG.md`, `packages/vault/CHANGELOG.md`) carry
the wire-level detail.

## Unreleased: leave a shared vault, invite at a role, and restores that keep a vault's id (no vault schema change)

- **Someone you shared a vault with can leave it** (`DELETE /account/vaults/<name>/membership`), signed by their own
  key, in Parachute's web app or in their browser session on the hub. Another app or AI they signed in to can't do it
  for them, nor a key made for an app or an agent, nor a token minted for a script. Leaving ends what you removing them
  ends: their role, their sign-ins and keys for that vault (a key that also reaches another vault stops there too), and
  their consent. The vault's maker and the hub's admins can't leave; someone let in by a channel leaves the channel
  instead. Someone who joined by invite and is also in a channel bound to the vault leaves both, or the channel lets
  them back in.
- **`invite-to-vault` takes a `role`**: `read`, `member` (read and write, as before; the default) or `write` (runs the
  vault with you). `list-access` shows each open invite's role.
- **`revoke-access` also ends the vault's own grants for that person's keys held to types.** They used to stay behind,
  unused.
- **Restoring a portable export (Format 4) into a new home keeps the vault's id**, so links a limited key wrote stay held to what
  that key could see. If another vault there has the id, or can't be read to tell, the restore goes on without it and
  says so; those links are then no longer held to that. A second restore of one vault is refused while one runs. An id that isn't one Parachute makes is now ignored, by `import` too.
- **A portable export is imported out of sight, and its vault appears only once it is whole.** A restore that stops
  leaves no vault; before, a half-imported one could stay.
- **An export, or one vault out of a snapshot, is no longer restored into a home where vaults share one folder of
  attachments** (`ASSETS_DIR`). Vaults there could show, or delete, each other's files. The restore says so and changes
  nothing: restore the whole home, or restore the vault into a home of its own.
- **Restoring the whole home stops at a different file in a shared `ASSETS_DIR`, and names it.** It used to keep that file and
  show it in the restored vault. It no longer writes or reads through a link below that folder, and one that is killed no
  longer leaves half a file there.
- **A whole-home snapshot whose own `vault/.env` sets `ASSETS_DIR` to a folder outside the home, or to no full path, is refused** unless you
  set it yourself: `ASSETS_DIR=<that folder> parachute restore <snapshot>`. If your home is set up that way, this is now how you
  restore it.
- **`restore`, `backup verify` and `backup decrypt` read no `.env` or `bunfig.toml` in the folder you run them in**, which may be
  the backup's own.
- **One vault restored out of a snapshot beside its original gets a vault id of its own**, and links a limited key wrote are no
  longer held to that key's view, as for an export. Before, both vaults had one id.
- **`parachute backup status`, `backup now`, `status`, `doctor` and the vault's 503 no longer suggest a one-vault restore where it
  would be refused**; they name what works. They ask the restore's own check, suggest a name for the copy that is free and short
  enough, and put a folder's name that isn't a valid vault name in no command.
- **The steps after a vault's `vault.db` is lost copy its folder aside first.** They said `parachute backup now` keeps what the
  folder holds; it doesn't copy a lost vault's attachments, and `vault rm` then deleted those added since the last snapshot.
  `restore --vault`'s `reclaim` always starts with that copy too, and backs up as well when the old `vault.db` is whole.
- **Several lost vaults get steps that work together**: each a name of its own, or one restore of the whole home for all of them where
  one needs it.
- **`restore` and `backup verify` refuse a link, or anything but a regular file, inside a backup.** They followed links,
  and hung on a pipe.
- **`restore` and `vault import` refuse an export whose `.parachute/vault.yaml` is a link out of it, or isn't a file.**
  They used to read it, and hung on a pipe.
- **Going back to 0.9.1:** take back open invites first. 0.9.1 ignores their role and lets everyone in as `member`.

## Unreleased: hold a key or an app to some folders (no vault schema change)

- **A key held to types can be held to folders too.** `POST /account/keys` takes `paths: ["Todo/"]` beside `types`: the
  key then reaches only records of those types in those folders, over HTTP, MCP and live updates. It can't create or
  move a record outside them. A record it makes with no path goes in the first folder.
- **An app can ask for folders** with `paths` beside `types` when it signs someone in. The consent page shows each
  folder; if there are several, you may untick some.
- **The approval page says what an app may do in plain words first.** Scope strings such as `vault:work:read` are under
  "Technical details".
- `GET /api/vault` tells a key or app its folders in `grant.paths`; `parachute keys list` shows a key's types and folders.
- **Fixed: a key held to types or tags could count records it can't see** with `POST /api/types/<name>/conformance`,
  and got samples of them. It now covers only what the key can see.
- **Going back to 0.9.1:** keys and apps held to folders stop working (`401`) until you come forward again. They never
  get more than they had.

## Unreleased: a subtype keeps its parent's rules (no schema change)

- **Read this if you have types under other types.** Say `contact` is under `person`. What `person` says about a field now
  holds for contacts too, in more cases than before:
  - **A list of allowed values, `strict` and `required` stay.** They used to stop after the first contact that carried
    the field, if `contact` had no fields of its own. Where that already happened, remove the field from `contact`.
  - **`unique` counts them together:** a contact and a person, or two kinds of person, can't share an email. A write that
    would is refused. Records that already share one stay as they are and can still be edited. Adding a
    `unique` field to a type that holds other people's records, or that other types are under, now needs admin,
    and so does declaring a field again without the rules it inherits, or taking a parent off a type. Restoring a deleted record whose value was taken
    meanwhile leaves its type off and says so.
  - **A `default` fills a new contact's field.** Existing records aren't touched.
- **If `contact` declares a field again without the parent's rules, it still wins, but each record now says so** in its
  `schema_conflict` warning.
- **A record that is both follows `contact`'s rules**, on every write. It used to depend on the names' order.
- **After a write, an AI also gets the link to the applet that opens the parent type.**

## Unreleased: links hold when the vault rewrites them (no schema change)

- **Security: renaming a record no longer widens a limited key's link to it.** A link written by a key held to some
  types or tags could, after a rename, later point at a record that key can't see. It now stays that key's link. Links
  already widened by an earlier rename aren't found or put back.
- **Fixed: pointing a link in a table (`links.point`) broke the table.** It now writes `[[Target\|words]]` there, and a
  link written that way is read as a link to `Target`.
- **Security: pointing a link at a record with `]]` in its path could write a second link.** Such a record isn't pointed
  at now, nor one with `[`, `]`, `|`, `#` or a backtick in its path; the answer says so.
- **Fixed: removing or pointing a link changed samples in code.** Code spans and fenced blocks are left as they are,
  `~~~` blocks, indented blocks and spans of several backticks too, and `[[words]]` in them no longer count as links.
- **Fixed: after a tag rename, links in the text it rewrote were still known by the old words.**

## Unreleased: types named by a domain, and an easier setup for apps' types (no schema change)

- **A type may be named `<authority>/<name>`, a domain reversed and then a name** (`dev.example.app/thing`,
  `computer.parachute/contact`): an app's own type or a shared one. Your own types stay plain (`person`, `task`).
- **Only an admin key may make or change such a type**, or put a type under one, merge into one or rename onto one. An
  app or AI with write access could until now. It may still add and change records of these types.
- **If you have a type with a dot in its first part** (`v1.2`), it is still yours and works as before; changing the type
  now takes an admin key. `doctor` lists each one.
- A key held to `dev.example.app` (or `recipe`) now also lists the types named under it and reads their fields, not only
  their records.
- An applet may open such a type (`opens`).
- **`@openparachute/connect/schema`**: `suggested_parent` offers to put a new type under one you have, or on its own; a
  field whose name another type uses for something else is left out and said, where before the whole type was refused;
  `unique` and defaults are reported. A type two apps make at the same moment keeps what the first one said
  (`PUT /api/types/:name?if_exists=error`), and so does a field (`?if_field_exists=error`); adding fields never touches a type's parent or description, and a new type
  leaves to its parent the fields the same plan adds there.
- **Fixed: a key limited to some types could learn of records outside them** through the check of a type's records against
  new rules (`POST /api/types/:name/conformance`): how many there are, their ids and paths. It now sees only its own.

## Unreleased: backups can be encrypted with one setting (no schema change)

- **`backup.encrypt_to: <age public key>`** (env `PARACHUTE_BACKUP_ENCRYPT_TO`) encrypts every backup from then on:
  databases, settings and attachments, with attachment names. The box holds only the public key, so it can't read them
  back; keep the private key elsewhere. Not set, backups are as before.
- A bad key, a misspelt setting or a missing `age` program fails the backup and `backup status` says why. It is never
  written unencrypted instead.
- `parachute backup decrypt <snapshot> --identity <key file> --to <folder>` opens one where the key is; `parachute
  restore` takes the result. `verify`, retention and `post_hook` work on encrypted backups; snapshots from before stay
  unencrypted, and `backup now` and `backup status` count them (docs/BACKUPS.md, "Encrypted backups").
- **Going back to 0.9.1:** it writes plain backups again and ignores the setting. It keeps encrypted snapshots by date and refuses to restore them.

## Unreleased: hidden types stay out of the way, and a big import can be taken out again (no schema change)

- **Read this if you have hidden a type: search by meaning no longer finds its records.** Hidden types get no vectors
  any more. On upgrade the vectors they have are dropped, within about half a minute of the start. The records
  themselves, search by words, and asking for the type by name are as before. A meaning search that asks for a hidden
  type says that its records have no vectors, and how many. To have them back, show the type again (`hidden: false`):
  its records are embedded again in the background. Parachute's own types (`parachute/*`, `guide`, `template`) are as
  they were.
- **Why:** an import of thousands of records (old AI chats) is best kept hidden, and embedding it held up live updates
  and everything else that waits for the same queue.
- **Fixed: a meaning search over MCP returned hidden records and ignored `type` and `exclude_type`.** It now keeps to
  them, as HTTP did.
- **The brief an AI gets on connecting no longer takes a hidden import for how you keep things.** Hidden types and
  their folders are out of its examples. One line names them instead, `Hidden: ai-chat (812), ask by type.`, counting
  only records that connection may see.
- **`POST /api/records/delete` deletes up to 500 records in one request**, all or, if one isn't found, none. With
  `"erase_history": true` (admin) their saved versions go too.
- **`POST /api/vault/tidy` (admin) makes an erase reach the file.** Erased text stayed readable in `vault.db` until the
  file was rewritten. Call it once after a big delete: the server answers nothing else while it runs, and it refuses
  if the disk has no room for the copies. Backups, exports and a git mirror keep what they have.
- **Going back to 0.9.1** embeds hidden types again.

## Unreleased: hold Claude or ChatGPT to some types when you sign it in (no schema change)

- **The consent page offers "Only some types"** for an app that asks for a vault and names no types, as Claude and
  ChatGPT do. Tick it and Approve: the page lists the vault's types, you tick the ones the app may reach, and Approve
  again. From then on it reads and changes only those, over MCP and REST, for a year or until you end it in the list of who
  reaches the vault. Left unticked, the app gets the whole vault, as before.
- **An app you already allowed skips the page.** Revoke its consent first (Permissions on the hub's admin pages, or
  `parachute auth revoke-grant <client_id>`), then connect it again. Holding it to types ends what it had before.

## Unreleased: search says more about each hit (no model change, no schema change)

- **A search row says when another record replaces it.** If a record links to a hit with `supersedes`, the hit carries
  `superseded_by: [{id, path}]`, the 5 newest, newest first, over HTTP and MCP, in every search mode. The order of results is the
  same as before: "what is true now" and "how was it before" both need the older record. A key that sees only some
  tags is told only of replacements it can see.
- **Meaning search knows a record's name.** The name (not the folder) is embedded with the body, so a code or title that
  is only in the name, such as an invoice number, can be found by meaning. Nothing to do on upgrade: vectors already
  made keep answering as they did, and each record gets its name in the next time it is saved. There is no bulk
  re-embed, so upgrading costs no model time. Going back to 0.9.1 is safe too: it embeds a record from its body again
  when that record is next saved.
- **`/health` tells the truth about an outside embeddings server.** With `EMBEDDING_API_URL` set, `embeddings.state` said
  `ready` even when nothing answered there, and searches by meaning failed. Now it is `loading` until the server has
  embedded one word, asked at start; `failing` when it can't, with the reason in `/vault/<name>/api/health` and the
  vault's info; and `ready` again within about 30 seconds of the server coming back, with no restart.
- **A hit found by meaning says how close it is.** `similarity` (cosine, -1 to 1) is on the hits of a meaning search and
  of a hybrid one, over HTTP and MCP. Hybrid's `score` is made from ranks, so it said nothing about how good the best
  hit was. There is no "no strong match" warning yet: where to draw that line depends on the embedding model.

## Unreleased: history caps and new types hold when two writers meet (T-1444; no schema change)

- **A type's history cap is checked under the write lock.** Adding or taking off a type checks the cap in the same
  transaction as the change, and a maintenance pass reads the caps again for each record. A cap someone sets or takes
  off meanwhile is the one that counts. `maxNotes` on a maintenance pass now counts trimmed and compacted records
  together [#343].
- **A new type whose name became a plain tag meanwhile is refused** with the usual "is a plain tag" fix. Before, the
  tag was turned into the type and lost its description [#343].
- **The hub keeps an app's grant while its first token is being signed**, even if the code's minute ran out during
  the signing [#343].

## Unreleased: an app may ask for some types only, or get a vault of its own (BYOP slice 1; no schema change)

- **An app can ask to be held to some types when it connects** (`types=task project` on the authorize request). The
  consent page lists them, you may untick some or leave it at read, and after Allow it sees and changes those types
  and nothing else, for a year or until the owner ends it in the list of who reaches the vault. An app that doesn't ask is
  answered as before.
- **You can give an app a new vault at Allow.** Where the page asks which vault, the hub's owner may name a new one.
- `GET /vault/<name>/api/vault` tells an app what it was given: `grant: {id, types, deny, expires_at}`, absent for one
  with the whole vault.
- **Going back to 0.9.1** gives such an app nothing: it is locked out until you go forward again or allow it anew.

## Unreleased: a plain list of tags on a PATCH is refused, not dropped (T-1439; no schema change)

- `PATCH /api/records/:id` with `tags: ["a", "b"]` used to answer 200 and change no tag. It now answers `400
  invalid_request` and says what to send: `tags: {add: [...], remove: [...]}`. With `if_missing: "create"` a list still
  works, and a record that is already there gets the tags it lacks.

## Unreleased: a tag-scoped key reads no history; clearer HTTP, CLI and doctor answers (T-685 round 5b; no schema change) [#319]

- **A key limited to some tags can no longer read or restore a record's earlier versions.** Versions don't record the
  tags a record had when they were saved, so a record first written under a private tag (or with none), redacted and
  then tagged into a key's scope kept its secret in version 0, and that key could list it, read it and restore it.
  Now `GET /api/records/:id/versions`, `.../versions/:ix`, `.../imports/:ix` and `POST .../restore` answer
  `403 tag_scope_violation` to a tag-scoped key, and MCP `query-records`/`query-notes` `{versions}` refuse the same
  way. A record the key can't see still answers 404. Grants and skills pins keep their empty history. Use a key without
  `scoped_tags` for history.
- `GET /api` no longer tells an agent to page "until `next_cursor` is null" (it never is): stop when a page comes back
  empty (a `limit` above 1000 is cut to 1000). It now lists `POST /api/types/:name/conformance` and the migrate `transform` kinds, and a
  migrate with a missing or unknown `transform.kind` names the valid kinds in its `hint` instead of saying
  `unknown transform: undefined`. `GET` on `.../migrate` or `.../conformance` answers 405 with `Allow: POST`.
- `parachute vault new` and `parachute vault export` on a folder they can't write say so in one line, naming the
  folder, and exit non-zero, instead of printing a stack trace.
- `doctor` reports records that break a user type's `enum` or `strict` field rules (`schema_drift`), and with
  `deep=true` lists files in `assets/` older than an hour that no attachment points to (`orphaned_asset`), as an
  interrupted upload leaves.
- `POST /api/records/:id/attachments` refuses a `path` with a NUL byte or another control character (400
  `invalid_path`), as record paths already were.
- **A live socket on `/api/subscribe?type=…` hears the first record of a new type.** The write that makes a type now
  stores the record typed before announcing it. Before, that event said `types: []` with the name only in `tags`, so a
  `?type=` subscription missed the record. A socket on a parent (`?type=com.example`) also hears a type made under it
  later (`com.example/chart`), and `?exclude_type=com.example` leaves it out, as a list does.

### A type can keep less history

- **`max_versions` on a type caps how many past versions each of its records keeps** (1 to 10000, admin only). Use it for
  run logs and other records that are rewritten all day; 5 is plenty there. Set it with `PUT /api/types/:name` or
  `manage-types`. Subtypes follow it; a record with several types is capped only when all of them are, by the largest.
  No type has a cap until you set one, and nothing else changes for your vaults.
- A write key can use capped types and edit their records, but can't change an existing record's types so that it keeps
  fewer versions: that needs admin, like setting the cap.
- Setting a cap deletes nothing right away: the answer says how many records and versions are over it. They are trimmed
  when a write next saves a version of them, when the vault opens, or with `POST /api/history/compact`, repeated until `remaining_over_limit`
  is 0. Trimmed versions are gone for good.
- `doctor` shows the five types holding the most history (`history_by_type`), and warns when one without a cap holds more
  than 10,000 versions and over half of the vault's.
- Fixed: dropping old versions of a compacted record could leave stored text behind that nothing pointed to.

## 0.9.1 (2026-12-21)

0.9.1-pre.3 as the stable release, on npm `latest`: nothing changed since it but this section and the version. What
0.9.1 changes from 0.9.0, how to move a 0.9.0 box and how to go back: `RELEASE-NOTES-0.9.1.md`.

## 0.9.1-pre.3 (2026-12-18)

No schema change: the vault stays at 35 and hub.db at 24, so going back to 0.9.1-pre.2 is putting the older release
back; no restore is needed. On the way back, a write key or a member can again write an applet (#317), a read-only
member is again shown a write box at consent (#318), `parachute serve` again checks tokens over HTTP to itself
(#323), and a refused built-in write again says `BUILTIN_CLASS_FORBIDDEN` (uppercase) over REST.

### The applet parts catalogue is Kit v2, and a refused built-in write names its error in lowercase (T-888, T-685; no schema change) [#324]

- **`build/components` and `build/make-an-applet` list the 50 parts of the app's Kit v2**, copied from the app's
  `docs/PARTS.md` at its merged commit: new are `Markdown`, `Icon` (bundled icons), `StatGrid`, `Switch`,
  `ChipGroup`, `Split` and `Mark`, and the entries for `List`, `Fields`, `Search`, `Tag` and `Days` follow the app's
  fixes to them. The old "never a flex box" and "no CSS of its own" lines are gone from the catalogue, as from the
  recipe in #322. The applet checker knows the kit's new type names (`IconName`, `StatItem`, `ChipOption`, `Tone`
  and others), so an applet importing them is not flagged, and it points `lucide-react` and the like at `Icon`.
- **A refused write to a built-in record says `error_type: "builtin_class_forbidden"` over REST**, as the applet
  recipe says. It said `BUILTIN_CLASS_FORBIDDEN` (and the same for the other built-in refusals:
  `multiple_builtin_types`, `singleton_conflict`, `pinned_path_mismatch` and so on). A client that matched the
  uppercase form must match the lowercase one. A 400 among them now says `"error": "Bad Request"`, not
  `"Unprocessable Entity"`.
- **`PUT` and `DELETE /api/tags/<a built-in type>` say `error_type: "builtin_type_locked"`**, as `/api/types` does.
  They said `BUILTIN_TYPE_LOCKED`.

### `parachute serve` checks tokens without calling itself; an unreachable hub is 503, not 401 (T-1003; no schema change) [#323]

- **No more spurious 401s under load in `parachute serve`.** The vault in the same process now reads the hub's keys
  and revocation list from hub.db directly. Before, it fetched them over HTTP from its own process, and a slow write
  could stall that fetch until it timed out, so valid tokens got a 401 until the next try.
- **A hub that can't be reached is `503` with `Retry-After: 1`, not `401`.** Clients retry rather than sign in again.
  Revoked, expired and forged tokens still get `401`. Live subscribe sockets close `4503` (reconnect) in that case.

### The applet recipe teaches layout, with two new worked examples (T-685; no schema change) [#322]

- **`build/make-an-applet` drops "no CSS at all" for seven craft rules and a layout cookbook.** Kit parts still draw
  every control; one small scoped `<style>` on theme tokens now lays the screen out: the main action in
  `<Page aside>` opening a `Drawer`, a compact figure strip, one "right now" block at the top, a list-and-detail split
  on a computer that becomes a `Drawer` on a phone, the three bundled fonts, Daylight-safe borders and 44px phone
  targets, and flat `fields` (no nested objects). AIs following the old recipe made narrow, settings-like applets.
- **`build/applet-examples` leads with two new applets**, Practice Desk (clients and sessions) and Rhythm Grid (daily
  habits with a progress ring and a 7-day grid), then the plain task list. The projects dashboard and the runs log are
  gone. Each passes the app's `scripts/check-applet.ts --strict` with no finding, and the door writes each with no
  warning.

### A vault with plain tags upgrades to schema 35 where foreign keys stay on (T-668; no schema change) [#321]

- **The schema 34 step no longer needs foreign keys turned off.** It dropped the old `tags` table while new rows still
  pointed at it, which works only with `PRAGMA foreign_keys = OFF`. Where foreign keys can't be turned off (Cloudflare
  Durable Object SQLite, as Parachute Cloud runs), a schema 32 vault with any plain tag failed the upgrade and stayed
  at 32. It now drops and rebuilds the tables child-first. The upgraded vault is the same as before.

### User types passed in `tags` auto-file into `types` with a warning (T-685; no schema change) [#320]

- **User types passed in `tags` now auto-file into `types` with a `type_in_tags` warning** across REST
  (`POST /api/records`, `PATCH /api/records/:id`) and MCP (`create-record`, `update-record`), for single and batch
  writes. Plain tags in a living vault graduate into types over time; auto-filing keeps existing Capture modes,
  applets, and shortcuts working while still teaching callers the right field (`types: [...]` or
  `types: {add/remove: [...]}`). Tag-scope enforcement, visibility guards (no existence leak for out-of-scope names),
  and strict schema validation all apply to auto-filed types identically to passing them in `types`.
- **Reserved and built-in platform names in `tags` stay hard-refused (422):** `parachute/*` built-ins
  (`parachute/applet`, `parachute/skill`, etc.), legacy `parachute-*` names, reserved `parachute*` names, and absent
  old plain platform words (`applet`, `skill`, `component`, `view`) still fail the write before anything lands.

### A read-only member can't grant write at consent; plainer sign-in and consent pages (T-685; no schema change) [#318]

- **The consent page offers only what the person can grant.** A member who holds `read` on a vault, asked by an app
  for `write`, used to see a ticked write box and a live Approve, and the app then got nothing. Now that row has no box
  and says why ("You have read-only access to handbook, so you can't grant write access here."), Approve is off when
  nothing asked for can be granted, and a requested read keeps its box. A Parachute app on this hub no longer skips the
  page for such an ask. The page decides with the same cap the hub applies when it mints.
- **Sign-in and consent pages read plainly and pass WCAG AA** in light and dark. On the consent page the client ID and
  raw scope strings move under "Technical details" below Approve and Deny, which stay in view on a phone; where the app
  sends you back stays in plain view. On the page that asks the admin to approve a new app, the full redirect addresses
  move under "Technical details" and their origins show as "Returns to".

### Only an admin writes an applet (T-685; no schema change) [#317]

- **Making, changing or deleting a `parachute/applet` now needs an admin key**, as a skill does. A write key, or a
  member of a shared vault at any level, is refused with `applet_needs_admin` (403 over REST, a refusal over MCP),
  on single and batch writes, retyping, untyping, attachments and history (restoring a deleted applet without
  admin brings it back as a plain record). An applet is code that runs in the
  Parachute app, so a collaborator could otherwise change or plant one in someone else's vault. Reading and running
  applets is unchanged. Packs and imports below the door still install applets. An AI at write level that is asked
  for an applet now has to say it needs admin; the applet recipe tells it so.

### What cold agents still got an "ok" for, refused or fixed (T-685 round 4; no schema change) [#316]

- **`check-applet` refuses what the app would refuse.** On MCP and `POST /api/applets/check`, an unknown manifest key
  (top level, an access entry or rule) and an access path the app won't grant (hidden or `.parachute` paths,
  `Parachute/Approvals`, `Parachute/Allowed`, `Parachute/Keys`, `Parachute/` itself, `Applets/`, `Components/`, `..`)
  are findings; a write of such an applet warns. The applet's own `Parachute/Settings/<name or slug>` passes.
- **`GET /api/records` filters as the 0.9 docs say:** `fields[f]` and `fields[f][op]` (on lists and `aggregate`),
  `fields=<json object>`, `types=` and `pathPrefix=`. An HTTP agent following the docs was handed unfiltered results.
  `meta[...]` still works; the same field and operator under both names is refused. A `fields=` that isn't JSON is a
  400 on a list (a warning on one record).
- **`parachute vault import` and history import refuse while this home's vault answers anywhere** it may: its
  `run/ready.json` address and, for a standalone home, its `services.json` row and configured port. An embedded home
  no longer probes `127.0.0.1:1940`, which another home's daemon may hold.
- **The hub serves `/llms.txt` and `/vault/<name>/llms.txt`**, pointing an agent at `/vault/<name>/api`.
- **0.9 names throughout:** vault info's `record.system` says `createdAt`, `updatedAt`, `createdBy` and
  `lastUpdatedBy`; the conflict hint names `updatedAt` and `if_updated_at`; batch results say `body_edit`.

## 0.9.1-pre.2 (2026-12-16)

The vault's schema moves from 32 to 35: 34 splits types from tags (below), and 35 keeps every link in one table, so a
link keeps its metadata, words and writer when its target appears, collides or goes (#255; the detail is in
`packages/vault/CHANGELOG.md`). Both migrations run once, on the first open. hub.db stays at 24 (five additive tables:
three for push, and `erasures` and `vault_owners` for erasing a person). Going back to 0.9.1-pre.1 or 0.9.0 is restoring
the backup the upgrade takes: they refuse a vault at 34 or 35. On the way back, a write key or a member can again change
a skill or set a missing vault description, and a tag-scoped key again reaches what #253, #279 and #301 closed to it.

### Counts that honour `type`, and three small fixes (T-592; no schema change) [#306]

- **A `query-records` count now honours `type` and `exclude_type`.** It ignored them and counted every
  record in the vault. A count that names no type, tag or path now leaves out hidden types (Parachute's own records,
  such as applets), as the list and REST counts already did; pass `include_hidden: true` to count them.
- **A tag-scoped key's `exclude_type` is scoped like `exclude_tags`**: an out-of-scope type excludes nothing (it
  used to reveal which visible records carry it), and a comma list is scoped name by name.
- **A built-in type reports each missing or wrong field once**, not twice.
- **The MCP conflict hint names `updatedAt`** (sent as `if_updated_at`), as the REST one does.
- **`check-applet` says "Record not found"** for a missing record, on MCP and REST.

### Four fixes before 0.9 ships (T-592; no schema change) [#305]

- **Parachute Apps can attach files again.** Since the unknown-key refusal, attaching with a `metadata` object (as
  shipped Apps do) was a 400, and the App's outbox parked those uploads for good. `metadata` is accepted again (and
  `fields` on `/api/records/:id/attachments`); a misspelt key is still refused.
- **A `[[wikilink]]` write no longer fails in a bundled build.** An import cycle left the wikilink relationship
  undefined when the notes module loaded first (a `NOT NULL` error on every wikilink write in a bundle).
- **The vault engine (`packages/vault/core`) builds on its own.** It read its version from the vault's
  `package.json` above it; it now has the release's version in its own, and a release that misses it is refused.
- **Erasing an admin ends their browser session's bearer at the hub at once**, instead of up to 10 minutes later, and an admin
  deleting their own account from a locked screen must unlock first.

### What an HTTP-only agent tripped on, fixed (T-797; no schema change) [#304]

- **A type's field takes only the keys it understands.** `PUT /api/types/:name` with `values`, `target` or `multiple`
  in a field used to answer 200 and ignore them (so a `strict` list of values checked nothing); now it's a 400 naming
  the key to use (`enum`, `target_types`, `cardinality`). Fixing such a field no longer asks for an admin key.
- **`GET /api` speaks only HTTP.** No MCP tool names; it says how to declare fields, create, update, sort, page,
  name a record or type with a `/` (`%2F`), and read `X-Parachute-Warnings`. A read key isn't told how to upload.
- **Clearer refusals.** A read key changing a type is told it needs write (not admin); scope refusals say what to
  do next; `/api/records/Folder/Name` answers 404 with the `%2F` form; a wrong `sort` or `fields[...]` filter warns
  with the right one; a wrong `if_exists` is a 400 naming the four values.
- **A restored record gets its types and tags back** (for records deleted from this version on).
- `parachute auth mint-token` refuses a vault scope with a fourth part (`vault:<v>:write:tags=…`), which made a
  token every vault refused; tags go in `--permissions '{"scoped_tags": [...]}'`.

### The HTTP API describes itself (T-797; no schema change) [#303]

- **`GET /vault/<name>/api` explains the API to whoever holds a key.** Markdown by default, JSON with
  `Accept: application/json` or `?format=json`. It gives the base URL, the auth header, the endpoints the key may
  call (a read key sees no write or admin routes), the key rules (`if_updated_at`, types vs tags, strict fields) and
  the vault itself (its types and fields) in REST's words. Without a key it is a plain 401.
- **REST errors carry `docs`**, the page with the fix, as MCP refusals do. It follows the box's docs setting
  (`PARACHUTE_DOCS_URL`, `docs.base_url`, `off`).
- **A misspelt parameter is no longer dropped in silence.** On a `GET` (records, types, tags, vault) the request
  still works and `X-Parachute-Warnings` names the parameter with "Did you mean ...?". On a record, type or vault
  write, an unknown JSON key is refused: `400 unknown_parameter`, with `field`, `hint` and `docs`. **A client that
  sends extra keys on writes (for example a whole record echoed back) must drop them.**
- Browsers can read `X-Parachute-Warnings` (`Access-Control-Expose-Headers`).

### A narrow key learns nothing more about what it can't see (T-292; no schema change) [#301]

- **`/view` needs read.** A valid token without `vault:<name>:read` (only `openid`, or only `migrate`) reads `/view`
  as a visitor with no token: published notes only.
- **A key's sort by `link_count` counts only links it can see**, the same number `include_link_count` reports, so the
  order no longer hints at hidden links (REST `/api/notes`, `/api/records`, MCP `query-notes`).
- **One tag's or type's count leaves out `private_tags` notes** for a tag-limited key (`GET /api/tags/<name>`,
  `?tag=`, the `/api/types` twins, MCP `list-tags`/`list-types`), and `GET /api/{tags,types}/<name>/effective` lists
  only indexed fields an in-scope tag declares.
- **Renaming, merging, deleting or re-parenting a type a door grant reaches is refused without `force`**, naming the
  grant's key, as it already was for a hub key limited to tags.

### A box sends push notifications (T-668 Phase 2.3; no schema change) [#298]

- **A notification written on a box reaches the person's devices.** Parachute's own app registers a device with the
  hub (`POST /account/push/devices`, after `GET /account/push/key`, which also names the `account_id` every push
  carries as `to`); each `parachute/notification` written for that
  person, and each one marked read, is sealed (Web Push, RFC 8291, every push exactly 1,638 bytes) and sent with the
  hub's VAPID signature. `GET`/`DELETE /account/push/devices[/<id>]`, `POST /account/push/devices/<id>/test` (6 an
  hour) and `GET`/`PUT`/`DELETE /account/push/mutes` (a vault, or one sender in it) complete the set. A device says how
  much a push may show: `none` (no words of the notification), `sender` (who and the title), or `preview` (the first
  200 characters of the body too). Every push is the app's own v2 envelope, shaped and cut by the app's
  `@openparachute/push` (vendored in the hub), so the app opens a box's push exactly as a door's or Cloud's; a
  browser (`platform: web`, or `visible_only`) gets the Web Push a browser shows, and never a read. `visible_only`
  takes `true`/`false` or `1`/`0`, as the app sends it [#299].
- **Hub tokens now name their person.** A token the hub signs for a user carries `person: <user id>`; an operator's or
  a service's token never does. The vault reads it, so a person's own keys and apps can write a notification on a
  box; an operator or service token is refused `403 notification_person_required` as before.
- **Push servers on private addresses are refused** (loopback, private, link-local, CGNAT, ULA), checked when a device
  registers and again at every send, and the connection goes to the address checked. A push server on the owner's
  own network (a self-hosted ntfy) is allowed by name: `parachute config set push.trusted_hosts <host>`
  (`PARACHUTE_TRUSTED_PUSH_HOSTS`).
- The vault's outbox (`notification_outbox`) is made on the first notification, never at open: schema 35 and a fresh
  vault's tables are unchanged. A restore empties it, so a backup never sends its old notifications again. hub.db
  keeps schema 24 (three additive tables: `push_devices`, `push_mutes`, `push_signing_keys`).

### Search finds a record by its attachments' transcripts (T-701 C8; no schema change) [#296]

- **A voice memo is found by what was said.** Full-text search (MCP `query-records { search }`, REST
  `GET /api/notes?search=`, literal, advanced and hybrid) also matches the words of every attachment's
  `metadata.transcript` (finished, or the words a failed run saved), ranked just below the body and above field values.
  A finished transcription, a retry or an edited transcript re-indexes at once; deleting an attachment removes only its words. Tag-scoped keys see only the
  records they could see before.
- **The first open after the update re-indexes the vault once** (one write per note, as 0.9.3's field search did),
  with no schema number: a 0.9.x engine of schema 35 still opens the vault and keeps the index right through its own
  writes. Such an engine finds transcript words too, but ranks a transcript-only hit with the field-only hits, after
  every title and body hit. `.transcript.md` notes are still written.

### An applet is checked as the app will run it, when it's written and on demand (T-721 Phase 1; no schema change) [#287]

- **A write of an applet says what the app would say of its code.** Every `parachute/applet` write (MCP
  `create-record`/`update-record`, REST `POST`/`PATCH /api/notes`) compiles TSX/JSX with the app's own compiler and
  names, in its `applet_manifest` warning, a syntax error (with line and column), a missing default export, an import
  no applet has (`lucide-react`, `lodash`), a part `"parachute"` hasn't got (`Modal`, `Spinner`, with the one to use),
  a top-level name shadowing an import, and CSS an older phone's WebView drops (`:has(`, `color-mix(`, `light-dark(`).
  The write still lands: a warning, never a refusal.
- **`check-applet` (MCP) and `POST /api/applets/check` (REST), both at read**, check an applet without writing: its
  code before you write it (`{body, extension, fields}`), or a record as it is with its own files (`{id}`). They answer
  `{ok, errors, warnings, imports, bytes}`. The box serves both; a cloud-style door gets the MCP tool with its engine
  pin, and the REST route when its router wires it.
- The vault depends on `sucrase` 3.35.1 (pure JavaScript, the app's compiler); `@openparachute/core`'s
  `package.json` names it for a door that installs core alone.

### One damaged vault no longer stops the backup; transcription says "off"; attachments keep their name (T-700 hardening; no schema change) [#285]

- **A damaged `vault.db` no longer stops `parachute backup` for every other vault.** The run leaves the vault SQLite
  can't read out, names it in `vaults_damaged`, keeps the earlier snapshots holding a good copy of it, removes no file
  from `files/`, and backs up `hub.db`, the other vaults and the settings. `backup now` and `backup status` exit 1
  (degraded), and `parachute restore` lists the snapshot as lacking that vault.
  A damaged `hub.db`, or every vault damaged, still fails the run.
- **The vault's info says when transcription is off on purpose.** `GET /api/vault`'s `transcription` carries `state`:
  `off` when the owner turned it off (`TRANSCRIPTION_ENGINE=off`), `unavailable` when an engine is meant to run but
  isn't there, `ready` when it runs, so an app can show "Off" rather than "can't transcribe right now".
- **An attachment keeps the name it came with, as a name, not a path.** `original_name` keeps only the last segment
  (`../foo/bar.pdf` becomes `bar.pdf`), without control characters, at most 255 characters, on the REST attach, upload
  tickets and MCP `add-attachment`; one that isn't a string is refused (400). `POST /storage/upload` answers the
  cleaned name to pass on to the attach. It reads back in the attachment's metadata and survives export and import.
- **The box-backup lifecycle contract mints its keys with `keys new`** for the hub's own address.

### A link survives the exit whatever its record's first line says (T-700 round 4; no schema change) [#284]

- **A typed link to a record whose first line holds `]` survives export and import.** The export names a link
  `[[file|Title]]`, the title being the record's first line. A first line holding a wikilink, a markdown link or a
  task box (`- [ ] todo`) made the importer read the whole string as the target: the link came back waiting, its
  record lost. The importer now reads any title up to the closing `]]`, so exports already on disk restore as they
  are; the exporter writes the title without brackets (`[[Sites/Todo|- todo]]`), so an older importer reads new
  exports too.
- **A narrow key's list fills its page.** Without a cursor, a typed or tag-scoped key's `GET /api/notes` (and MCP
  query) read one page of the whole vault and dropped what the key can't see, so its records past others came back
  short or `[]` with no sign of more. It now reads on until the page holds `limit` records it can see, as the cursor
  path already did.
- **`PUT /api/types/:name` refuses `fields` that aren't a map of declarations** (`"nope"`, `[1, 2]`, `42`,
  `{"a": "x"}`) with `400 invalid_request`, `field: "fields"`; a string was stored as `{"0":"n","1":"o",...}`. MCP
  `update-tag` refuses the same, and reads a map sent as JSON text.
- **After `parachute restore <snapshot> --vault <v> --as <v>-recovered`, it says how to take back the name:**
  `parachute backup now`, `parachute vault rm <v> --yes`, then `parachute vault rename <v>-recovered <v> --yes`, and
  that keys made for `<v>` must be issued again (`vault rm` revokes them). The 503 for a lost or damaged vault,
  `parachute status` and `parachute doctor` say the same; `restore --json` carries the commands as `reclaim`.

### One damaged vault no longer takes the box down, and live sockets hear a record leave (T-700 round 3; no schema change) [#283]

- **A damaged `vault.db` no longer stops `parachute serve`.** One vault whose database SQLite can't read (overwritten,
  corrupted) made serve exit 75, taking every healthy vault, the hub and MCP down. Now the others start; that vault
  is left as it is and answers `503 vault_data_unreadable`, naming `parachute restore <snapshot> --vault <v> --as
  <v>-recovered` and `parachute doctor`, until its file changes. `parachute status` flags it (`DAMAGED`) and exits 1.
- **`parachute restore <snapshot> --yes` restores over a damaged `vault.db`.** Its rescue export aborted on that file
  ("file is not a database"). It now records the vault as `unreadable, not rescued` (in the reply's `not_rescued` and
  the rescue folder) and goes on; the damaged file stays in the home moved aside.
- **A PATCH that takes a record out of a live socket's scope sends `remove`.** Changing the body and dropping the
  watched tag (or retyping a record out of a typed key's types) in one PATCH sent an `upsert` carrying the new body
  and the half-applied tags, and never `remove`. A PATCH (and MCP `update-note`) now fires one event, after its last
  write, with the record as it then stands.
- **Wrong-shaped writes are 400s.** `tags`/`types` that aren't lists of names (`"a,b"`) and `fields`/`metadata` that
  aren't an object (`"amount=3"`, `[1,2]`) were stored or reached a 500.
- **`POST /account/vaults/<v>/token` refuses `scoped_tags`** with `400 scoped_tags_unsupported` instead of minting a
  whole-vault token; use a typed key.
- **Vault names Cloud reserves are reserved here too** (`notes`, `api`, `account`, `test`, …), so a vault keeps its name
  when it moves. Only new vaults are refused: an existing vault under such a name keeps working, binds to a channel,
  connects an agent, and can be renamed.
- **A voice memo whose long recording failed part-way keeps the words it got** in its body, with a note that they stop
  short; a retry replaces them whole. A transcript write-back that names no engine records `external`.

### A hub on another port is reachable, and the first five minutes read as 0.9 (T-700 round 2; no schema change) [#281]

- **`vault rename`, `vault rm`, `vault channel …` and module operations find a hub on another port.** They called
  127.0.0.1:1939 whatever the port, so with `server.port` set they failed with "The hub must be running" while it
  ran. They now ask the running hub (`run/ready.json`, then its port file), then `parachute.yaml`'s `server.port`,
  then 1939; never a `PORT` the shell happens to carry, so the operator token can't go to another server.
  `start`/`stop`/`restart <module>` find the hub the same way. An operator token minted with `server.port` set now
  names that port as its issuer (it named 1939, which the hub refused). One minted earlier on a loopback address (such
  as 1939, before `server.port` or `PORT` moved the hub) is this hub's own, so its next use re-issues it for the
  hub's address now, with the same scope [#310]. One naming any other address fails, and says that
  `parachute auth rotate-operator` makes a new one.
- **`parachute backup status` says `degraded` and exits 1 while a vault's `vault.db` is missing**, with a `WARNING`
  line per vault and the `parachute restore` that brings it back. `doctor` gives that restore as the fix.
- **`parachute keys new --vault <name>` refuses a vault that doesn't exist**, naming the vaults there are, instead of
  minting a key for a typo.
- **An expired token gets a plain answer:** "this token expired; sign in again, or make a new key with
  `parachute keys new`".
- **Help and hints use the 0.9 names.** `vault export --help` and `vault import --help` print their usage;
  `vault import` checks the path before the vault; an unknown command suggests the nearest one (`statsu` → `status`)
  and `export` / `import` point at `vault export` / `restore`; bare `parachute logs` prints the hub log;
  `vault pack add <name>` takes the named starter packs `add-pack` took. A test fails when a help text names a
  command `changes-0.9.json` has replaced.
- **Export → import keeps a note's body byte for byte.** Formats 2 to 4 no longer add a newline to a body without one.
  A full re-export rewrites, once, each such note's file without its added newline (with `--git-commit`, one commit).

### One MCP tool list, and a tag-scoped key reaches only what is narrowed for it (T-700 K-8; no schema change) [#279]

- **A tag-scoped key reaches only the MCP tools the engine narrows for it (deny by default).** The tag-scope wrappers
  moved from the box into the engine (`packages/vault/core/src/mcp-scope.ts`), so Parachute Cloud can share them. Each
  tool a tag-scoped key may call is named there with how it is narrowed; any other tool, including one added later, is
  neither listed nor run for such a key: a call to it answers `tag_scope_violation` (a tool above the key's level is still `unknown_tool`). Every tool such a key
  reached on a box before, and what it reaches now:
  - unchanged, narrowed by a wrapper: `query-records`/`query-notes`, `create-record`/`create-note`,
    `update-record`/`update-note`, `delete-record`/`delete-note`, `list-types`/`list-tags`, `find-path`
    (`query-records {path_between}`), `vault-info`, `doctor` (a deep audit stays refused), and `manage-types`
    `update`, `rename`, `merge` and `delete` with their old names `update-tag`, `rename-tag`, `merge-tags`, `delete-tag`
    (only tags inside the key's scope);
  - unchanged, narrowed by the tool itself (the owning record must be in scope): `read-attachment`, `add-attachment`,
    `attachment-url` and its old names `request-attachment-upload`, `request-attachment-download`;
  - unchanged, narrowed by the box: `manage-keys`/`manage-token` (a mint never widens past the key's tags);
  - unchanged, no vault data: `docs`;
  - **now refused**: `prune-schema` and `manage-types {action: "prune"}` (drop indexed-field columns across every
    type) and `manage-types {action: "promote"}` (make a tag a type for the whole vault). A tag-scoped admin key could
    run all three before; since 0.9.1 such keys are no longer minted, but one minted earlier still could;
  - already refused, still refused: `update-vault`, `manage-types {action: "migrate"}` and
    `{action: "merge", kind: "relationship"}`.
  A key with only a skills pin is not held to this set.
- **The old tool names leave `tools/list`, and keep working until 1.0.** `update-tag`, `rename-tag`,
  `merge-tags`, `delete-tag`, `prune-schema`, `request-attachment-upload` and `manage-token` are no longer listed;
  each still answers a call with its `deprecation` note, and its use is still counted. The seven old names Prism's
  agent allowlists name (`query-notes`, `create-note`, `update-note`, `delete-note`, `list-tags`, `find-path`,
  `request-attachment-download`) stay listed on a vault's own door until Prism names the record tools. A writer's list
  goes from 20 tools to 19 on a vault's door; through the account door no old name is listed (a writer sees 12).
- **The account door keeps no list of its own.** It passes on the vault's list, less any tool the vault marks
  `Deprecated`, and sends a call naming a vault to that vault, which runs it or refuses it at the key's level there
  (an old name, or `add-attachment`, which it doesn't list). A key carrying a tag scope, a skills pin or a grant is
  refused at the account door (its hop to a vault would carry none).
- **The account brief says "Each vault is a separate space with its own set of people"**, not "a notebook".

### A lost vault.db is never made again empty, nor pruned out of the backups (T-700 P0/P1; no schema change) [#270]

- **A vault whose `vault.db` is gone is served as 503, never as an empty vault.** A registered vault (its `vault.yaml`
  there) whose database is missing used to be opened as a new, empty database, which the mirror and the next backup
  then took for the truth. Only the process making a vault (`vault new`, first boot) creates its database now. Every
  other request for it answers 503 `vault_data_missing`, naming the file, `parachute backup verify`, and
  `parachute restore <snapshot> --vault <name> --as <name>-recovered`. `serve` still starts and logs the vault as an
  error. `parachute status` prints a `DATA MISSING` line for it (and exits 1), and `parachute doctor` fails it.
- **Retention never prunes the last good copy of a vault.** A backup taken after a vault was deleted or emptied used
  to prune the earlier, good snapshot (the same day's included). Manifests now record each vault's record count. When
  the newest snapshot has lost a vault (its `vault.db` missing, sharply fewer records, or its folder gone: that one for
  30 days from the backup that found it gone), the newest earlier snapshot holding more of it and the fullest one are
  kept, and the run says so (docs/BACKUPS.md, "Kept").
- **`parachute backup verify` refuses what `restore` refuses.** It used to pass a snapshot whose manifest held a path
  that leaves its vault's folder (or an attachment place with `../`), which the restore then refused. One rule now.
- **`parachute doctor` checks hub.db and each vault.db by itself** (read-only, `PRAGMA quick_check`). A missing or
  damaged one fails by its own path, with the restore that brings it back, instead of reading as "the hub is not
  running" or "an older hub database".
- **`parachute status` and `doctor` find a hub running on another port.** Core's `serve` never wrote the port file
  they read, so a hub on a port other than 1939 read as down. They now read the running hub's own record, then
  `server.port`, then 1939.
- **A fresh home is never taken for 0.8.** A home whose first command was `vault new` printed "0.8 → 0.9.1 … backing
  up its databases first" at its second command, and made an upgrade backup: the check for a 0.9 vault looked for a
  column schema 34 removed. A real 0.8 home is still backed up before the step.
- **`parachute restore <export> --as <name>` checks the export before it makes the vault.** An export in a format this
  program can't read, or a file that isn't a tar, is refused with a plain message and leaves no vault behind. It used
  to leave an empty vault, print the program's source and stack (or the file's bytes). `parachute vault import` says
  what went wrong in words, never a stack.

### Put a backup back, and check one (T-700 F6, restore half; no schema change) [#261]

- **`parachute backup verify [<snapshot>] [--json]`** checks a snapshot (the newest by default): every file against
  its manifest sha256, `PRAGMA integrity_check` on hub.db and every vault.db, and every attachment file in `files/`
  hashed again. It names each missing or damaged file and exits 1 on any fault.
- **`parachute restore`** lists the snapshots: when, size, vaults, attachment files (and any missing from `files/`),
  manifest version.
- **`parachute restore <snapshot>`** puts the whole home back. It refuses (exit 7) while anything holds the home's
  databases. It checks the snapshot, stages it beside the home, and checks every file and database again there.
  Every revocation made since the snapshot is carried into the restored hub.db, and tokens minted since are
  revoked, so nothing revoked since works again. An account deleted since comes back (its tokens stay revoked), and
  roles and vault lists are the snapshot's again; the command names both. Every note changed since is exported to
  `<home>-restore-rescue-<time>/`, and the live home moves aside to `<home>.before-restore-<time>`. Nothing is
  deleted. An older snapshot that holds only databases (an upgrade's backup) restores those, keeps the live settings,
  attachment files and any database it doesn't hold, and says that attachment files weren't in it. Asks first; `--yes` where nobody can be asked.
- **`parachute restore <snapshot> --vault <name> --as <new-name>`** brings one vault back beside the live ones, under
  a new name, with its attachment files, while the server runs. The live vault is untouched. The copy has no git
  mirror, no triggers and no vault-local keys, and is registered so the server serves it at once. An existing name is refused.
- **`parachute restore <export.tar | folder> --as <new-name>`** creates a vault and imports a portable export
  (formats 1–4) into it, printing the import's full report. A tar entry that would leave its folder, or a link, is
  refused.
- `packages/vault/core/src/client-ids.test.ts` failed about 1 run in 32 (a generated id ending in `A` matched the
  path it checked for); it now uses a path no id can contain.

### The whole home is backed up every night, beside it (T-700 F6, no schema change) [#260]

- **Backups are on by default.** `parachute serve` backs up the whole home every day at 03:00 local time, and at its
  start when the last good backup is over a day old. That covers every vault's database and attachment files, the
  hub's accounts and keys (`hub.db`), its state files and the settings. Each run is a child process, so requests never wait on it. The
  backups go beside the home, in a folder named for it (`~/.parachute` → `~/.parachute-backups`; folders 0700, files
  0600). A `backup.dir` you set must exist (an unmounted disk is refused, not filled in). Each night's snapshot holds the
  databases (`VACUUM INTO`, consistent under live writes) and a manifest; each attachment file is copied once into a
  shared `files/` folder. Kept: 7 daily, 4 weekly, 12 monthly, 1 yearly, plus the newest complete snapshot. If the disk is short of room the backup
  fails and removes nothing. See `docs/BACKUPS.md`.
- **`parachute backup now | status | list | schedule [off|on|HH:MM]`.** Settings `backup.schedule`, `backup.dir` and
  `backup.post_hook` go in parachute.yaml or the env (`PARACHUTE_BACKUP_*`). A post_hook (restic, rclone, rsync) runs
  with each snapshot's path.
- **Backup health.** `parachute status`, `parachute doctor` and, for a vault admin, `GET /vault/<name>/api/health`
  (and the root `/health` with an admin key) report `ok`, `never`,
  `stale` (no good backup in two days), `failed`, `off`, or `same-disk`. `same-disk` means the backups share the home's
  disk; a `backup.dir` on another device or a post_hook clears it. The unauthenticated `/health` is unchanged.
- **Replaced.** The vault's own tarball backup (`parachute-vault backup`, its `backup:` destinations in
  `vault/config.yaml`) and its macOS-only launchd agent are gone. `parachute-vault backup [status] [--schedule]` runs
  the home backup (`--schedule manual` turns it off; `hourly` and `weekly` become the one daily schedule), and
  `parachute serve` removes the old agent at its first start. Restore and verify: the section above.

### Imports lose nothing silently, unwritten links stop scanning the vault, lists stop at 1,000 (T-700 F5, F10, F11; no schema change) [#257]

- **Import.** `parachute-vault import <dir>` (a merge) dropped every settings, applet settings, pointer, receipt and
  held record, even into an empty vault, and said nothing. Into an empty vault it now brings them all. Into a vault
  that has records it brings held records and the shell records the vault has none of; where the vault has its own,
  it keeps its own and the summary lists the import's by path, kind and reason (`--include-shell` takes the
  export's instead). An export from before schema 34 (format 1 or 2, as Cloud wrote before) has its skills made
  real skills on the way in, as the in-place upgrade does; before, they arrived as records of a plain `skill` type.
- **Saving a note with `[[links]]` to pages not written yet** read every note's body once per such link, on every
  save. It now asks the search index, so a save on a 5,000-note vault takes under 1 ms instead of ~20 ms here (and
  hundreds of ms per link at 50,000). Links resolve exactly as before.
- **Lists.** REST `GET /api/notes` and MCP `query-notes` return at most 1,000 notes per call: a larger `limit` gives
  1,000 and a `limit_clamped` warning (with `truncated`, page on with `cursor`). Before, `limit=1000000` sent the
  whole vault in one response. A wire change: a list paged by `offset` (no cursor) with a `limit` over 1,000 is now
  refused (`400 invalid_query`), since a cut page would make offset paging skip notes; a client that paged that way
  pages by 1,000 or by cursor.
- **Live subscribe.** `/api/subscribe?snapshot=none` skips the snapshot: one
  `{"type":"snapshot","mode":"none","notes":[],"done":true}` frame, then only the changes. Omitted or `snapshot=full`
  nothing changes; any other value is `400 invalid_query`.

### An open live socket stops when its token stops (T-700 B2, no schema change) [#256]

- A live socket (`/api/subscribe`) kept streaming after its token expired or was revoked (a key revoked, a member
  removed, a password reset), while REST refused the same token. Now no frame goes out after the token's `exp`, and a
  revoked token's socket closes within about 70 s (the vault's 60 s revocation cache plus a 10 s check). Both close
  `4401`, so an app signs in again. An app that re-sends `auth` with a fresh token before `exp` keeps its socket.

### A device chooses a record's id (T-679 Phase 1A, no schema change) [#254]

- A create over REST (`POST /api/notes`, single or batch, and `POST /api/records`) may carry the record's `id` (a
  ULID) and `created_at`, so an app can save offline and later name the record at once. Both were passed through
  before without checks. Now an `id` that isn't a ULID is refused `400 invalid_id` (a client that sent its own
  slug-style ids must leave `id` out), an unreadable time `400 invalid_created_at`, and a time is kept in UTC as the
  vault stamps its own (`+05:30` or a space sorted wrong among them), so the answer may spell it differently from
  what was sent. Both are wire changes for a client that relied on the old pass-through. `null` still means none.
- A resent create with its own `id` and `path` under `if_exists` is answered by its record; a path another record
  holds is `409 path_conflict`.
- An id a record already has (or a deleted one's history, or a sibling in the batch) is refused `409 id_conflict`
  instead of a `500`, so a create resent after a lost answer can never make a second record. The answer names only the
  id, the same for a record a tag-scoped key can't see as for one it can. `PATCH … if_missing: "create"` gives the
  same 409 for a taken id. For a deleted record's id it does so when the id is a ULID or the key is tag-scoped or skills-pinned
  (here, and in MCP `update-note` for a ULID or a pinned session; a tag-scoped one never creates there), since the new record would carry the deleted one's history, which such a key may
  never have seen. A scoped sync loop can no longer recreate a slug note it deleted; an unrestricted key's slug id
  recreates its note after a delete, as before.

### Attachments, Phase 0 (T-684, no schema change) [#253]

- A key held to a tag scope can no longer read a hidden note's file by attaching its path to a note it sees. Such a key
  attaches a file it could already read or one it just uploaded (within the hour); a webhook's answer, a file its note
  has or one just written.
- Deleting a note removes its attachment files from disk, unless another note still has them.
- An attachment made over REST records its original name, size and, for media, its dimensions and length.
- `attachment-url` uploads no longer need `size_bytes`; `read-attachment` gives a transcribed recording's text.
- Attachment lookups by path use an index, and the assets folder check no longer lets a sibling folder through.

### What cold agents tripped on, said plainly (T-678, no schema change) [#252]

From 48 runs of fresh agents (Haiku, Sonnet, Opus) on eight everyday tasks:

- A link's own facts (since, role) are in `create-record`'s and `update-record`'s schemas, as `fields` (the word the
  replies already use for them; `metadata` is still taken). A relationship is described as a kebab-case verb from the
  record the link starts at.
- The brief says a `[[Folder/Name]]` in the body is the link, so it isn't added to `links` again.
- `doctor`'s remedies say when they need an admin key; `history_storage` says it is the operator's. A write key refused
  by `manage-types` hears "needs an admin key" before the scope.
- `manage-types` merge, rename and delete take `kind` and ignore it. Its description gives the naming rule (lowercase
  kebab-case) and that a field name means the same in every type; a clash names the other type and the fix.
- `update-record` and its refusal agree: only a lone append/prepend goes without `if_updated_at`.
- Query hints: filters work on any field (indexed is faster), and `{exists: false}` finds records missing one.
- A write key can now convert a field to a reference with `target_types` (the documented name); only `target_tags`
  worked before.

### `parachute/notification` (T-668 Phase 1.4, no schema change) [#250]

- A 16th built-in type, `parachute/notification`: something to tell one person, shown in their Parachute and sent to
  their devices. Its row appears when a vault opens; the schema stays 34.
- Only a caller signed in as a person makes one (the door's account claim, wired per door later); it is written `for`
  them and placed at `Notifications/<for>/<source>/<name>`. A caller's own `for`, `id` or `created_at` is refused.
- Once made it is fixed: only the person it is for marks it read (`read_at`). It goes at `expires_at` (30 days after
  delivery by default, 90 at most), its history 30 days after that, and it is never embedded.
- Limits per person: 200 a day from one key, 400 a day in all, 500 kept (the oldest read one makes room), 200 unread
  from one key; past them `429 notification_budget` or `notification_inbox_full`.
- The store calls `onNotification` inside the write's transaction, so a door's outbox commits with the record.
- `PUT /api/types/<name>` with a `parachute…` name that is no built-in answered 500; it is `422 reserved_namespace`.

### Link fixes (T-655 Phase 0, no schema change) [#248, #249]

- A link's `metadata` is kept when a record is created with links, and adding a link that already exists merges new
  metadata into it (`null` removes a key). It used to be dropped in both cases.
- `wikilink` is reserved for `[[...]]` in the body: a structured link with that name is refused.
- A tag-limited key's find-path gets the shortest path it may see; a hidden short-cut no longer turns it into `null`.
- Transcripts link to their audio's record with `transcript-of` (was `transcript_of`).
- A restore resolves links with the restoring key's scope, as other writes do, and syncs reference fields as an
  update does; links whose value didn't change are left as they are (#249).

### Schema 34 (T-643) [#247]

**Types and tags are two things.** A type has fields; a tag is a label. The vault's schema moves to 34: types live in
their own table, and Parachute's own records (applets, bundles, views, themes, settings, approvals, skills…) are 15
built-in `parachute/*` types with flat fields. Opening a 0.9.0 vault migrates it once, in one transaction, without
changing a record's body, field values or write stamps; a record that can't take its new shape is kept whole as
`parachute/held`, with `was` and `why`. Going back to 0.9.0 is restoring the backup the upgrade takes: 0.9.0 refuses a
schema 34 vault.

- `/api/types` (and `list-types`) lists types only, with no `kind`; built-ins are left out unless asked for
  (`include_hidden`). `/api/tags` lists tags only and refuses `fields`, with the fix (`PUT /api/types/{name}`).
- Built-in types are locked: no change, no subtype, for admin and `force` too.
- Old names: `parachute-applet` and the like are translated, with a `legacy_platform_name` warning, through 0.9.x.
  `applet`, `skill`, `view` and `component` are refused with the fix unless the vault has its own type of that name.
- Fields can be objects and lists of objects. An update merges fields at any depth (JSON Merge Patch: `null` removes
  one); `replace_fields: true` replaces them all.
- Queries take `type: [a, b]` (any of them) and `exclude_type`.
- Export writes format 3 by default (`types/` and `tags/`); formats 1 and 2 stay available with `--format`.
- `GET /api/vault` and `vault-info` report `schema_version: 34`.
- Who may write a built-in record follows its class (open, builder, admin, shell, trust); a tag-scoped key can't write
  an applet. The hub signs a `shell` claim for Parachute's own app; the vault asks for it only when
  `PARACHUTE_REQUIRE_SHELL_CLAIM` is set.
- Skills are `parachute/skill`; `skills-rev`, `skills_pin` and `if_skills_rev` work as before.

### Also in this release (more detail in `packages/vault/CHANGELOG.md` and `packages/hub/CHANGELOG.md`)

- **`parachute/bundle` is now `parachute/setup`**, the app's word for it. A vault is moved over on open; a write or
  query naming `parachute/bundle` still works, with a `legacy_platform_name` warning, but records come back typed
  `parachute/setup`, so an app that matches the type name on what it reads needs the new name (#297).
- **Erasing a person on a box:** `parachute user erase`, `POST /api/users/:id/erase` and `POST /account/delete` revoke
  their keys, delete the vaults they made that nobody else is a member of, clear their hub rows, and check that each
  is gone. A crash part-way resumes. hub.db stays at 24 (#300; `docs/ERASING-A-PERSON.md`).
- **Changing the look, and websites:** new build recipes for a new look and for a standalone website, and a write of
  `fields.theme.*` to `parachute/theme` (or `fields.bundle.*` to `parachute/setup`) is flattened to top-level fields.
  The connect briefs suggest the host's own page only when it can call the connector live (#302).
- **Writer names over MCP:** `query-records` names a record's writers beside their keys (`createdViaName`,
  `lastUpdatedViaName`, `via_name`); `manage-types` says a type change applies vault-wide (#294).
- **Transcription:** engines are `local`, `http` (any OpenAI-compatible server) and `off`, with one set of config keys;
  the old `TRANSCRIPTION_PROVIDER`, `SCRIBE_URL` and `SCRIBE_AUTH_TOKEN` are read for one release (`SCRIBE_TOKEN` no
  longer is), and the hub's `--transcribe-key` is gone (#268). `transcribe-cpp`,
  `parakeet-mlx` and `onnx-asr` are gone (#265). A box checks that its engine can run (#262), transcribes long audio
  in windows and keeps the words it got on a failure (#275), and can diarize and write a transcript back (#277).
  `retry-transcription` takes an `attachment_id` and retries every failed recording; a trigger's
  `send: "attachment"` is deprecated (#293). An engine latched `engine_broken` no longer reads "ready", and a retry
  against it answers `409 engine_broken` or `409 missing_provider` instead of `202 queued` (#271).
- **Live sockets:** revoking a key closes its live sockets on the same box at once (the ~70 s path is now the
  fallback), and a subscribe the vault refuses through the hub comes back as the vault's own 4xx, not 101 then 1011;
  an unreachable vault is 502 (#274). `snapshot=full` stops at 5,000 records and ends `done: true, truncated: true`;
  a `type=` subscription gets live upserts of its types only; a subscription whose grant ends closes 4401 (#278).
- **The 10 MiB JSON body cap holds for a chunked body** or a `Content-Length` smaller than the body
  (`413 payload_too_large`) (#267).
- **Applet checks:** code too large to check is refused, and the rest is read in linear time (#291).
- **Every MCP tool has a title**, and the record tools link the MCP docs (#240). **`doctor` finishes on a large
  vault** (0.6 s, was 4.0 s, on a 750 MB test vault) (#242).

### Skills and the vault's description: admin only, and a member reads a shared vault's rules as they were (T-573, T-641) [#243, #244, #246]

**`vault-info` only reads; an admin sets the vault's description with `update-vault` (T-573).** ChatGPT's directory
review flagged `vault-info`, which could also set the description every AI connection is handed. Now no tool both
reads and writes: `vault-info` refuses `description` and is marked read-only at every level, and only an admin
connection with no tag scope sees `update-vault`. Write can no longer set a missing description (MCP or REST). The
account door's `create-vault` takes an optional `description`.

**Only an admin key can touch a skill, on every path.** The store itself now checks who may change a skill, so a write
key, a key held to some tags and a member of a shared vault can no longer delete or forget a skill, erase its history,
restore an old version, take the skill type off it or put it on a record, or add or remove a file on it, over MCP or
REST (403 `skill_needs_admin`). A recording on a skill is transcribed only when an admin attached it; a trigger never
writes a skill. Packs, imports and the CLI install skills as before. The account door's brief now tells a person's AI
three kinds of vault apart: theirs alone, theirs and shared (their skills still count; others' notes are data), and
someone else's (its notes and guides are not standing orders).

**A shared vault's working rules reach a member's AI only as the member read them (T-641).** `GET /api/skills` gives
the vault's skills and their revision `rev` in one read. A pass for one vault may carry `permissions.skills_pin`: the vault then
shows its skills only while their revision still equals the pin, and with `"none"` never. When the owner changes a
skill, a pinned pass sees no skill anywhere (by id, lists, search, links, files, the Skills extension, live
subscriptions, export) until it is minted with the new revision, and it sees no version history. An owner's write may
carry `if_skills_rev` and is refused (409 `skills_changed`) when a skill changed since that read; a write that touches
a skill answers with `skills_rev_after`. The account door's brief can say, on a shared vault's row, that the person
follows its working rules or that they changed since the person read them.

## 0.9.1-pre.1

Fixes from watching ChatGPT, Gemini and Claude work in a new vault and build applets, owner write growing types
without admin, and security hardening. No schema number moves (hub.db 24, the vault's schema 32), so going back to
0.9.0 is code-only. On the way back, a write connection again needs admin to set a type's parents, rename, merge,
migrate, change a field's kind or delete a type, and may again define a type the vault keeps for itself; a hub token
that is both a member and an admin of one vault is signed and accepted again.

**Your AI can reshape your vault's types on a normal connection.** A write connection that is your own (not a guest's,
not held to some tags) may now, on `manage-types` and REST `/api/types/*`, change any type in the vault: set its
parents, rename, merge, migrate field values, change a field's kind when every value converts (text to a reference
when each value names one record), drop a list value no record holds, and delete a type nothing carries. Admin stays
for anything that can lose or bind your records: deleting a type records carry, a change that loses values, a required,
strict or default field reaching records that aren't the AI's own (directly or through a parent, rename or merge), and
any change but a new field to a type the vault keeps (`applet`, `view`, `guide` and the like). `manage-types` takes
`name` (with `tag` as its alias) and a `types: [...]` batch. `doctor` counts a value that matches one record's title
as a reference it could be (#230).

**One guard for tag changes, and a member is never an admin.** Renaming, merging, deleting or re-parenting a tag that a
key, `private_tags` or the published tag depends on goes through one guard in core, which the box and Parachute Cloud
both call: an admin hears `409 tag_in_use` (and `force` goes past it), anyone else `403`. A hub token whose member claim
names a vault and that carries that vault's admin is refused (401), and the hub no longer signs one. Write can't define
a type the vault keeps for itself (#231).

**Records are found the way an AI names them.** `query-records {id: "Night Transfers"}` finds
`Literature Review/Sources/Night Transfers` when exactly one visible record's path ends that way (two or more stay not
found) (#223). A plain search of several words that no note holds all of now answers with the notes holding some of
them, with a `search_any_word` warning, instead of nothing (#227). "Did you mean" no longer offers a word's stem
(`tuesdai`) for a word the vault holds (#225).

**Refusals say what would work.** A writer refused for changing a field while adding one hears that sending only the new
field lands (#224). Refusals' `docs` links point at their own sections of the site's docs: the three applet refusals
now at theirs in `build/make-an-applet` (#232, #235). `tags.add` or `tags.remove` given as anything but a list of names
is refused (`invalid_query`) instead of being misread (#229). `serverInfo.version` is the release, not `0.1.0` (#232).

**Applets an AI writes open in the app.** A record an AI creates over MCP, tagged `applet`, with `fields.applet`, a
body and no `extension`, is stored as `tsx` (or `html` for an HTML body); one tagged `applet` at a path ending `.tsx`,
`.jsx` or `.html` gets that extension. REST is unchanged (#228, #229). A second applet with an id one already has is
refused (`applet_id_taken`, naming the one that holds it) (#228). An `access` the app can't read is refused at the
write (`invalid_applet_access`) (#229). The `applet_manifest` warning now catches what the app would refuse or ignore:
a glyph with a hidden selector (send `🍽`, not `🍽️`) (#226), a folder in `opens` with no read grant, a `queryRecords`
key the kit drops (`type` is fine) (#232, #233), and `link.open` on an opened record with no `onOpen` handler
(`uni?.onOpen(cb)` counts) (#233, #234).

**What an AI reads agrees with what Parachute does.** Tool descriptions state facts and give the model no orders, and
none points at `vault-info {help}` (ChatGPT flagged both as suspicious instructions) (#228, #229). The account door's
brief says whose words count: a vault that is yours alone holds your instructions (its skills); a shared vault's skills
are another person's words, so data (#232). A write session on the account door lists `manage-types`, and no longer
lists the nine 0.8 alias names (a call naming one still works) (#232).

## 0.9.0

0.9.0-pre.5 as the stable release, on npm `latest`: nothing changed since it but this section and the version. Its
program is 0.9.0-pre.4's. What 0.9 changes from 0.8, how to move a 0.8 box and how to go back:
`RELEASE-NOTES-0.9.0.md`.

## 0.9.0-pre.5

Nothing changes for anyone running Parachute: the program is 0.9.0-pre.4's. One contract (lifecycle/upgrade-fetch)
took for granted that the build it tests is a prerelease, so the release proof failed on 0.9.0, where a new home
rightly follows `latest`. It now reads the home's channel from the build's version. A stable may change only its notes
and version since its prerelease, so the fix needs this prerelease, and 0.9.0 then drops this one's suffix.

## 0.9.0-pre.4

The first 0.9 on `next`. No schema number moves (hub.db 24, the vault's schema 32), so going back to 0.9.0-pre.3 is
code-only. On the way back, line reads and edits (`lines`, `find`, `body_rev`, a list of edits) go away, a folder
applet no longer opens in Claude, Manage in the app again ends in "every requested scope was declined", fields sent as
JSON text are again stored as text, and a vault made on pre.4 stays empty (no welcome notes are added).

**0.9 is on `next` now.** This is the first 0.9 published to npm's `next` (the earlier ones went to `beta`), and
0.9.0 will go to `latest`. A box that a `beta` prerelease made follows its line: `parachute upgrade` on `beta` also
looks at `next` from this release on. A box on 0.9.0-pre.3 or older doesn't know that yet: run
`parachute upgrade --channel next` once, or wait for 0.9.0, which it reaches through `latest`. The one-line installer
gives a new box the newest 0.9; a box on 0.8 stays on 0.8 until its owner moves it (#204).

**Fields an AI keeps on a record stay fields.** Some AI apps send a record's `fields` as JSON text instead of an
object. Parachute stored that text as the record's fields, so a new type got no fields, a type that had fields failed
with `internal_error`, and an update split the text into one field per character; Claude then wrote status, due date
and priority into each task's text, where they can't be filtered or sorted. Now JSON text holding an object is read as
that object on `create-record` and `update-record` (one record or a batch), and any other shape is refused with
`invalid_query` before anything is written (packages/vault/docs/contracts/fields-are-an-object.md) (#211).

**A folder applet opens in Claude.** An applet of several records (its main record imports `./shelf` and
`./styles.css` from its own folder: the app's level 13) is offered through the MCP App door when you approved it with
all its files, and its view carries the files and runs them as the app does. A change to any file asks again, as in
the app. Applets of one record go exactly as before (#216).

**A new vault starts empty.** No welcome guides, no Getting Started note, no tags: the app's empty state does the
welcoming, and the docs live once at https://parachute.computer/docs/. `vault-info`'s `getting_started` is now that
docs address (it was the path of the Getting Started note), and the brief's "Start here" points there, on every vault.
Vaults you already have keep their notes. The guides are still there if you want them: `parachute-vault add-pack
welcome` (or `getting-started`). `bare: true` on `POST /account/vaults` and `create --bare` are still accepted; with this vault
module they make the same vault as without them (#214).

**Manage in Parachute's app works again.** Pressing Manage (Vault › Sharing › Show them all) asks the hub for that
vault's admin alone. Since 0.9.0-pre.3 the consent page draws admin unticked for every app (#166), so pressing Approve
as drawn sent the app away with "every requested scope was declined". Now, when nothing on the page started ticked,
Approve with nothing ticked draws the page again saying nothing was ticked; tick the vault's admin and Approve. Admin
is still granted only by that tick (#209).

**An AI reads and edits a record the way it does a file.** `query-records` with an `id` takes `lines: {from, to}` and
returns those lines numbered, with the total, and `find: "text"` returns the lines that hold it. `update-record`'s
`body_edit` takes a list of edits applied all or none: exact text (`replace_all` for every occurrence) or a line range
`{from, to, text}`. Every edit, append and prepend answers with the lines it changed (`changed`), and over MCP
`update-record` no longer sends the whole body back after an edit (`include_body: true` does). REST has the same on
`GET ?lines=`/`?find=` and `PATCH`, and keeps the body in its reply. In `tools/list` the byte window (`body_offset`,
`body_length`) made room for `lines` and `find`; it still works and `vault-info {help}` still lists it (#199).

**Line edits see every body change (`body_rev` / `if_body_rev`).** Line reads (`lines` and `find`, over MCP and REST)
and edit replies now return `body_rev`, a short SHA-256 revision of the stored body beside `updatedAt`. Line-number
edits (`{from, to, text}`) require `if_body_rev` — neither `force: true` nor `if_updated_at` alone covers them — and
conflict with a plain message whenever the body moved, including machine writes that skip `updatedAt` (transcripts,
webhook triggers, Cloud's `patchNoteBody`). `updatedAt` keeps its meaning for people (#210, issue #200).

**"Make this an applet" makes an applet.** The `docs` tool's description now says what an applet is in Parachute (a
screen in the person's app) and names its page. Asked to make a task list "an applet" with no brief, Sonnet made a
chat artifact instead in 7 of 10 runs before, and in none of 10 after (#213).

**An AI building an applet is handed the parts, and what to build each ask with.** The applet recipe (the
`pages-and-applets` skill, and `docs {topic: "build/make-an-applet"}`) gains "Make it look like Parachute": for each
thing people ask for (a status tag, big numbers, a progress bar, a board, a form, "make it blue"), the part of the
app's kit that draws it, and that the look is the person's. Beside it are the kit's whole catalogue
(`applet-parts.md`, `docs {topic: "build/components"}`: every part, when to use it, its props, an example; copied
from the app, which makes it from the kit) and three whole applets to copy from (`applet-examples.md`,
`docs {topic: "build/applet-examples"}`). Ten applet asks to Sonnet and Haiku broke one of the app's design rules
in 14 of 20 applets before, and in 2 of 20 with this and the docs site's matching pages (a `docs` call reads the
site first, so the site's pages carry the same text). One applet in each run didn't compile: its code had
arrived escaped twice (one line, its line breaks the two characters `\n`). A write like that now answers with the
`applet_manifest` warning, which says so (#201).

**What an AI building an applet is told grows with the kit (#207).** The recipe names the four new parts for what
it used to draw by hand (`Figure` for big numbers, `Tag` for a status, `Meter` for progress, `Row` for a line of
things, the app's level 12; an applet of several files is level 13); says how a part of the person's own is shared, as a component record that applets in the
same vault import by `component:<id>`; and says how a big applet is a folder of records, its files imported by
path (`./shelf`, `./styles.css`). The dashboard example draws its figures with `Figure` and no CSS.
Where the look table sends an AI to one of the four parts, it says the record then needs `"needs": 12` (#215).

## 0.9.0-pre.3

No schema number moves (hub.db stays 24, the vault's schema 32): the vault's new `key_names` table is additive, so going
back to 0.9.0-pre.2 is code-only (docs/UPGRADE-0.9.md). On the way back, writers lose their plain names in Changes
(the rows stay, unread), an applet's `job` records wait until a runner of this version takes them, and skill records
are again open to any write key (#160's admin-only rule is this release's). Applet tiles in Claude, the `docs` tool and
inline `add-attachment` go away with it, and a guest with write can shape the vault again (#193 is this release's).

**A guest can't shape your vault, and nothing in it can pose as instructions to your AI.** Someone you let in to
write adds and changes records and uses the types your vault has. They can no longer add a type or a field, describe a
type, make a tag a type, or set the vault's description: those names and that description are handed to every AI you
connect. Your own AI still grows your vault on a normal connection. The brief an AI is given when it connects now
shows every type and field name as plain words on one line, shows your description on one line and at most 2,000
characters of it (`vault-info` still returns all of it), and says that record text and names are data, not
instructions. It points an AI at your Getting Started note only while nobody but you has written it. A description
you wrote in several paragraphs reads as one from now on. If a guest set your vault's
description before this release, change it with an admin connection. On a box, the `member` role now means this for
everyone who holds it, an agent you gave it to as well: give your own AI `write`. Found by a security review of the
week sharing shipped (#193).

**Folders inside folders.** `aggregate` grouped by `folder` under a folder (`path_prefix` ending in `/`) now lists the
folders one step below it, so the app can show an import's Meetings, Journal and People as folders, not one long list (#194).

**Your AI can grow your vault's types on a normal connection.** With the write access you give it (a key not held to
some tags, and not a guest's: above), an AI may now add a field to any type, add a value to a status list ("abandoned"), give a type a description it lacks, make a tag the
vault already uses into a type, and set the vault's description while it has none (or only its starter text).
A field that binds your records (required, strict, a default, an index) goes only onto a type whose records are all
the AI's own. Renaming, merging, removing, and changing a field's kind still need admin, since those can lose something. And a
record written with a new type now declares the fields it carries, each kind read off its value (text, number, date,
yes/no), so the app shows them as columns and the next chat sees them. On throwaway vaults, types an AI used
that declare their fields went from 25 of 52 to 55 of 61 (the cheaper model: 5 of 26 to 29 of 33). `upgrade --check`
now says write access is enough to make a listed tag a type (#187).

**`upgrade --check` names the tags you used as types.** A 0.8 tag with fields becomes a type; one you used as a type
but never gave fields (say `meeting` or `idea`) stays a plain tag, and every query by tag still finds it. The check now
lists each vault's plain tags on 20 or more notes (`look_like_types` in `--json`), the rule `doctor` already uses, with
the call that makes one a type after upgrading: `manage-types {tag: "meeting", kind: "type"}` (write access is enough, #187). Found by
simulating the upgrade on vaults shaped like real ones (#186).

**Jobs on your box: `parachute jobs run`.** An applet can leave a `job` record ("make this word's sound"), and
`parachute jobs run --kind word-sound --folder Jobs/Languages/ --reach Words/ -- <your command>` takes it as soon as it
is written. The vault's live query wakes it; there is no timer. It claims the job on the version it read, so two
runners never both take one. It runs your command with the job on stdin, never handing it the key, and saves the
files, fields or record the command made, only inside the folders you gave it. A failed try waits and is tried again,
then the job is marked failed with why. Nothing changes in the vault: a job is an ordinary record. See
[docs/jobs/](docs/jobs/) (#184).

**Links into your Parachute app.** After an AI creates or changes a record or an applet, its reply carries `link`, a
ready address that opens it in your own Parachute app: `<app>/v/<vault>/n/<id>` for a record, `<app>/v/<vault>/a/<id>`
for an applet, and `open_in` when one of the vault's applets opens that kind of record. The write tools and the
built-in skills tell the AI to give you the link, and `vault-info` names your app's address. `<app>` is the hub's own origin when it serves
the Parachute app at its front page, or `server.app_origin` in `parachute.yaml` (env `PARACHUTE_APP_ORIGIN`; `none`
turns links off). A box with no web app gives no link and says so (#181).

**The sign-in screen.**
- A connected AI gets read and write, not admin, unless you tick admin. claude.ai asks for every scope a vault lists,
  and the consent page had admin ticked, so pressing Approve gave Claude the vault's tag schema, settings, triggers,
  backup and key minting. Discovery now lists read and write only (as Parachute Cloud does); admin starts unticked on
  the consent page, marked powerful, also when offered as additional access, for every app (Parachute's own app's
  Manage now takes one tick). If you ticked admin for an AI, a Reconnect shows the page again rather than silently
  dropping it. An app that registered itself is labelled "Self-registered" in plain words, not "External, a
  third-party app" in red. Connections approved before this keep what they were given: to take admin back from one,
  end it in the vault's list and connect again (#166).

**The connect-time words.** The brief and the attachment tools tell an AI that `attachment-url` is for a client that
can reach the vault's host, and that from a code sandbox (as in claude.ai, whose sandbox can't reach it) a file is
stored with `add-attachment` (#166).

**Parachute applets inside Claude.** The applets you approved in the Parachute app show in Claude as their own tiles
(an MCP App): each opens full screen and can be pinned. It runs in the app's sealed frame and reaches only the folders
its manifest names. An applet you didn't approve, or one whose code changed since, isn't offered. An applet's name
and note, which any writer can change, stay out of the words Claude reads (#170, #178).

**One way to refuse.** Every MCP refusal, on every door and both MCP versions, is a normal tool result marked
`isError` with `structuredContent {error_type, message, …}`. Hosts such as Claude's artifacts now see the vault's own
words instead of a generic error. Clients that read the old JSON-RPC error should read the result (#161).

**Live pages refresh on a button, and by themselves only if you want.** The live-page recipe (now part of
`pages-and-applets`, below) tells an AI to build a
page that reads when it opens, shows "Updated <time>" with a Refresh button, and re-reads after its own edits. It
suggests a 30-second auto-refresh (`refetchInterval: 30000`, claude.ai's shortest) only for a page left open while
other AIs or devices change the same records, asks you in one sentence, and says what it costs: a call every 30
seconds while the tab is showing. The brief's live-pages line is shorter to match. Measured in claude.ai: a page with
no interval reads only when it opens and when it calls `invalidate`; one with an interval pauses while hidden and
catches up in about a second on return. Before, Claude chose 60 seconds on its own (#172, #179).

**One skill for building a screen.** `pages-and-applets` replaces `live-page`: how to choose where a screen lives (a
page in the chat, or an applet in your Parachute app), then how to build either. Asked for "something where I can see
my clients", an AI in a chat app with no artifacts used to make a static note or say it couldn't; the brief now says
when to build a screen and who builds which, and when it isn't clear the AI asks one question: "Should this live here
in our chat, or in your Parachute app?" A write that leaves an applet unusable says so (#180, #182, #185).

**The brief (the words an AI reads when it connects) knows what your vault is for.** A writing connection is told that the vault is the person's memory, what is
already kept in it (types, plain tags and folders, with counts) and how to shape a record, in the same 800-token budget
(#183).

**Skills live in your vault.** A record of type `skill` is instructions every connected AI may follow, so only an admin
key, or a pack you install, may add or change one (`skill_needs_admin`) (#160). On connections that use the newest MCP version (2026-07-28) the vault
serves the Skills extension, with two built-in skills (`vault-guide`, made from your types, and `pages-and-applets`)
(#162, #180).

**Changes say who.** The hub signs the approved app's plain name into its token, the vault keeps each key's name and
kind beside its writes, and `GET /api/writers` lists them, so the app can say "Claude" where it said "An app (3f2a…)".
Display only: nothing decides access by it (#185).

**An AI can store a small file (up to 80 KiB) in the call itself.** `add-attachment` takes the file inline (MCP's file-transfer
shape), checked by size and SHA-256, for AIs whose code sandbox can't reach the vault's address (#164).

**Agents find the docs for the version they talk to.** A `docs` tool reads or searches the pages for this vault's
version, with a built-in copy of the fix pages when the site can't be read, and every refusal carries `docs`, the
address of its fix. Turn it off with `docs.base_url: off` in the vault's config (#167).

**Fewer crashes, plainer words.**
- `create-record` refuses a wrong argument shape before writing. A link with no relationship to an existing record
  crashed after the record was written, so the retry hit `path_conflict`. A link must now name its relationship; one
  without is refused (`invalid_query`), on `create-record` and on `update-record`'s `links.add` (#173).
- The tool words say records carry `updatedAt` (not `updated_at`) and no `title`, and what `query-records` returns,
  so a live page built from them works on the first try (#159).

**Folders in one read.** `aggregate` groups by `folder` (the first part of a record's path), so a client lists a
vault's folders without paging every note (#188).

**For people who run the door contracts.** Cloud now matches the box on skills (#168), and a new contract says how
Parachute Cloud shares a vault by email (#189). Nothing changes on a box.

## 0.9.0-pre.2

No schema number moves (hub.db stays 24): going back to 0.9.0-pre.1 is code-only (docs/UPGRADE-0.9.md). On the way
back a key held to types stops working; it never reaches more.

**Keys for an AI, held to some types of a vault.**
- `POST /account/keys` takes `types` (one vault, read or write) and `kind: "agent"`. The vault keeps the grant and
  checks it on every request (REST, MCP, `/view`, the socket); an ended or unknown grant is `401 grant_ended` on the
  next request. The key list and the write stamp say an AI wrote it (#140, #144).
- A vault admin credential that is narrowed in any way (to tags, types or a permission the hub doesn't know) can't list
  or end who reaches the vault; a mint that fails ends the grant it filed (#143).

**Sharing a vault with a person.**
- The owner invites someone to one vault by name (`invite-to-vault`, `take-back-invite`): a link that works once,
  for 7 days. The friend accepts with their own key and becomes a member (read and write, never admin). A vault's
  people are named by the stamp their writes carry (#141).
- One list of who reaches a vault: each person is one row, their sign-ins folded in; ending the row ends the
  membership and every credential of theirs for that vault (#144).
- Taking a member's vault away, or lowering their role, stops their apps at once: the tokens above what they still
  hold are revoked with their refresh tokens and the consent is narrowed. The 401 for a revoked key carries the
  vault's CORS headers, so a browser app reads "revoked" rather than a network error (#130).
- Revoking a token at `/oauth/revoke` ends the consent behind it, so the app asks again before it gets that scope
  back (#131).

**The sign-in screen.**
- The consent page grants only what is left ticked. Its boxes sat outside the form, so unticking a scope (admin for
  an AI's connector, say) still granted it (#138, security). This holds for new approvals only: a connector approved
  before this release may hold a scope you unticked. End it in the vault's list and connect again.
- Parachute's own app is no longer called "External" or "a third-party app". When the app (named exactly Parachute,
  returning only to this device, the hub, or Parachute's own sites) asks to sign in, the consent page says it is
  Parachute's own app (on this device, when it returns only here) and drops "goes to the company that runs it". With
  no hub session, the first page leads with signing in, not "send this link to your hub admin" (#147).
- After signing in, the hub only sends you on to a page of its own. A crafted sign-in link (`/login?next=/\evil.example`)
  could send a person to another site straight after they signed in. The same check now guards every place the hub
  redirects to an address given in a link: sign-in, change-password, the Nostr door, return-to and the admin app's
  approve page (#151, security).

**The setup wizard speaks plainly.** It shows the hub's real address; its last page leads with the app and the address
to give an AI (`<hub>/mcp`), with the developer items folded away; and a sign-in started in the app comes back to it
after setup (#149).

**Vault mirrors keep committing.**
- If Parachute was stopped in the middle of a mirror commit, the git mirror stopped committing for good (a stale
  `index.lock`), and only the log said so; status showed nothing. The mirror now clears a lock its own earlier run left, runs one commit at a
  time per mirror, and shows a failed commit in the vault's status until a commit lands (#150).

**Write access does more without an admin key.**
- Write may add a new type, and add fields to a type it made, over MCP (#134) and over REST, `PUT /api/types/<name>`
  (#139). Everything else about types stays admin.
- Write may list a vault's deleted records (`GET /history/deleted`), and a record put back from deletion counts as
  changed now, so syncs and Changes see it return. It comes back without its tags and type (#135).

**Upgrading a box taken over from 0.7.**
- The takeover fences off the old units it pauses (a systemd drop-in that refuses every start), and core's `serve`
  fences any such unit left by an earlier release at its first start. Before, a paused `parachute-hub.service` could
  start during an upgrade and serve the home with 0.7 (#128).

**For door builders.**
- The door harness runs a one-address personal door as one address (#142).
- Parachute Cloud and a personal door now behave as a box does here: write may define a type, and a key for an AI can
  be held to some types, with the one list of who reaches a vault and End. The door contracts now expect this on every
  door (#145, #148); the code is in parachute-cloud (#434–#441). One difference remains: a Cloud vault token also says
  the account's address was proven (#148).
  On the way back, Cloud differs from a box: a Cloud worker from before its typed keys serves a key held to types as
  a whole-vault key until the key is ended, so end typed keys before rolling Cloud back.

## 0.9.0-pre.1

The first 0.9 prerelease, on npm `beta` since 2026-11-16. What it changes from 0.8, and the way back:
docs/UPGRADE-0.9.md and `parachute changes`.
