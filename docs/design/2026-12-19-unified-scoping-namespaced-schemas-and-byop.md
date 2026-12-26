# Bring your own Parachute: one scoping model, namespaced types, and `@openparachute/connect`

Uni, 2026-12-19. A design for after the 0.9.1 beta. Slice 0 (§6) is built (`packages/connect` and its
`today` contract), and so is slice 1 (types at consent, `grant` on `GET /api/vault`, a vault made at Allow:
`docs/SPEC-1.0-grants.md` S11 to S14), and slice 2 (folders on door grants: S15, on decision 1's lean, which Aaron
confirmed on 2026-12-25). Of slice 5, the naming rule is built (decision 3, ratified by Aaron 2026-12-24; §4.1 and §4.2
rules 4 and 6: `core/type-names.ts`, `core/type-write.ts`), and its install at the card isn't. The rest of slices 3 to 8
is not. §2 says what was true before slice 1 (B6 is closed, and B1 for types and folders; verbs per type are not). Read
against core `next` at `45f11bf7`.

**What is judged here.** Three proposals and the order to build them in: (1) one permission model, types *and*
folders, for OAuth consent and applet approval alike; (2) a naming rule for types so an app's schema never collides
with yours; (3) a small browser SDK and the wire changes it needs. Section 7 lists the seven decisions that are
Aaron's before any code starts. Look hardest at §3.1 (the rule for how types and folders combine) and §7.

**Marks.** **[code]** read in this repo at `45f11bf7`, cited `file:line`. **[spec]** `docs/SPEC-1.0-grants.md`,
cited by section (its line numbers move: `mts/t-1117` edits that file). **[lean]** this document's proposal.
**[memory]** a fact about an outside standard (OAuth drafts, ATProto) written from memory with no network access;
check it before it is quoted anywhere public. **[cloud?]** true of the box's hub in this repo; Parachute Cloud's
behaviour is in `parachute-cloud` and was not read. Every name below is made up except Open Birth Chart
(`natal.unforced.dev`), which Aaron named.

Paths are from the repo root. `hub/…` is short for `packages/hub/src/…`, `vault/…` for `packages/vault/src/…`,
`core/…` for `packages/vault/core/src/…`, `door-contract/…` for `packages/hub/packages/door-contract/src/…`
(the brief's `packages/door-contract/` lives there).

---

## For Aaron

**The shape, in six lines**

1. **One row says everything:** "this type, in this folder, these verbs". A grant is a list of rows. An applet's
   manifest already has rows shaped like this; the grants spec has the type half; this joins them.
2. **Inside a row, type and folder both have to match. Across rows, any one is enough.** Never "type *or* folder".
   So "birth charts in `Charts/`" can't see a journal entry, even one somebody mis-typed as a chart.
3. **The same card everywhere.** A web app's consent screen and an applet's approval card say the same four
   things in the same words: where, what it reaches, what it adds, until when.
4. **An app's types carry its address:** `dev.unforced.natal/chart`. Yours stay plain: `person`, `task`. Parachute's
   stay `parachute/…`. An app can never redefine a type that isn't under its own address.
5. **An app is known by its URL, not by a registration.** `https://natal.unforced.dev/.well-known/parachute-app.json`
   says its name, where it returns to, and what it asks for. No approve-this-client click on a box.
6. **The SDK is small and adds nothing the vault doesn't already speak:** find the door, sign in with PKCE, read
   the vault's address from the token reply, sync with the REST the app already uses.

**What works today, with no change** (§2): a static web app on another origin can already find a hub, register,
sign in with PKCE, learn its vault's URL from the token reply and read and write over CORS. What it can't do is ask
for less than a whole vault, skip the box's approve click, install its types, or hear about deletions.

**The first slice** (§6): the SDK alone, against today's 0.9.1, on a vault of its own. No core change. It puts Open
Birth Chart on a real vault and shows the cost the later slices remove.

---

## 1. Words

One meaning each, used the same way through the document.

- **Row:** one line of a grant: a type, optionally a folder, and verbs.
- **Folder:** a path prefix that ends in `/`. `Charts/` covers `Charts/2026/mara` and not the record `Charts`.
- **Slice:** a grant on part of a vault: some rows. The opposite is a **vault of its own** (a dedicated vault).
- **Card:** the screen where a person agrees to a grant: a browser consent page or an in-app approval sheet.
- **App manifest:** the JSON an app publishes saying who it is and what it asks for (§5.2).
- **Type document:** the JSON that defines one namespaced type (§4.3).
- **Authority:** the reversed domain at the front of a namespaced type: `dev.unforced.natal`.

Door, grant, grantee, statement, by and via are as [spec §1].

---

## 2. Where Parachute stands today

### 2.1 A browser app on another origin can already connect

| Step | What the hub does | Where |
|---|---|---|
| Find the door | `/.well-known/oauth-authorization-server` answers any origin (`*`, GET) | `hub/hub-server.ts:3333-3349` |
| Learn what kind of door | `/.well-known/parachute-account` answers any origin; says `door`, `account_endpoint`, `vault_url_template` | `hub/hub-server.ts:3550-3567`, `hub/account-api.ts:382-394` |
| Register | `POST /oauth/register` (RFC 7591) takes any caller; public clients use `token_endpoint_auth_method: none` | `hub/oauth-handlers.ts:3904`, `:687` |
| CORS on `/oauth/*` | the request's `Origin` is echoed with `Allow-Credentials: true`; only `/oauth/` is in this module | `hub/cors.ts:159-172`, `:214-216` |
| PKCE | `S256` only, advertised and enforced; `code_challenge` is required | `hub/oauth-handlers.ts:686`, `:1400`, `:909-937` |
| Redirect | exact match against the registered list, before any redirect | `hub/oauth-handlers.ts:1382` |
| Pick a vault | an unnamed `vault:<verb>` ask is narrowed to the vault the person picks | `hub/oauth-handlers.ts:162-184` |
| Token reply | carries `vault` (the one vault's name) and `services` (name → URL) | `hub/oauth-handlers.ts:3410-3423`, `:346` |
| The vault's API | every reply carries `Access-Control-Allow-Origin: *`, bearer only | `vault/start-vault.ts:969-986` |
| Writes are stamped | an approved OAuth app is a key named for its client; the vault stamps `via key:<name>` | `hub/oauth-handlers.ts:3355-3360` |

So the brief's "post-OAuth vault URL discovery" seam is **already closed on a box**: `services.vault.url` (and
`services["vault:<name>"].url`) in the token reply is the vault's address, built from the manifest's own path
(`hub/oauth-handlers.ts:346`, comment at `:316-320`). Two things are loose around it:

- The shared contract marks it optional: `services?` and `vault?` in `TokenResponse`
  (`door-contract/tokens.ts:62-70`). Whether Cloud sends `services` was not checked **[cloud?]**.
- `GET /account/vaults` has no CORS headers and needs an account scope (`hub/hub-server.ts:4849-4860`,
  `hub/account-api.ts:432-453`). That is right, and should stay: a third-party app should never hold an account
  scope, so the fix is not CORS there (§5.3).

### 2.2 What blocks a zero-backend third-party app

| # | Seam | Evidence |
|---|---|---|
| B1 | **OAuth can't ask for less than a whole vault.** The consent screen has no types, folders or per-type verbs; its own comment says "a vault grant reaches the whole vault at its level". | `hub/oauth-ui.ts:476`; no `types` handling in `hub/oauth-handlers.ts` (grep `types\b`: only `grant_types`, `response_types`) |
| B2 | **Type narrowing exists, but only on named keys.** `POST /account/keys {types}` files a door grant at the vault before the key exists; the token carries only `permissions.grant`. One vault per typed key; not with on-behalf-of. | `hub/account-keys.ts:277-287`, `:320`, `:335-345`, `:241`; `core/grants.ts:1-14` |
| B3 | **No folder scoping anywhere a vault enforces.** The token table's `scope_path_prefix` column is "never enforced at runtime". The signed frame refuses `on.path` ("sharing a subtree is 1.1"). | `core/schema.ts:544-545`; [spec §2.1, §13] |
| B4 | **A box asks for an extra approval before consent.** Public registration lands `pending`; an admin bearer, a signed-in session on the hub's own origin, or a one-time wizard window approves it at registration. Otherwise a pending client's authorize is a 403 "approve this app" page, where anyone signed in to the hub approves with one click and goes on to consent. Each browser registers again; a fresh registration is passed without the click only when the person already granted an app of the same name, redirect home and scopes. So the cost is one extra screen on first use per browser, on an identity nobody verified. | `hub/oauth-handlers.ts:3943`, `:3975-3981`, `:4007`, `:1092`, `:2974-2981`, `:1027-1045` |
| B5 | **Nothing verifies who a client is.** `client_name` is the app's own word (a reserved-name check guards Parachute's own names only). No Client ID Metadata Document support: grep `client_id_metadata`, `cimd` over `packages/`, `docs/`, `contracts/` finds nothing. | `hub/oauth-handlers.ts:3984` |
| B6 | **An app under a grant can't read its own grant.** [spec §7.1] says `GET /api/vault` gains `grant: {id, types, deny, expires_at}`; the handler returns no such field. | `core/rest/vault.ts` (grep `grant`: only `granted_scopes` in 403 bodies, `:72`, `:82`) |
| B7 | **A narrowed app can't learn of deletions by polling.** `GET /api/history/deleted` answers 404 to any scoped pass and takes no "since". The live socket does send `remove {id}`, but only while connected. | `vault/routes.ts:1405-1406`; `core/live/fanout.ts:87-101` |
| B8 | **A narrowed key can't define a type.** "Defining a type with a tag-scoped key needs admin." So an app can't install its own schema with its own token. | `core/type-write.ts:346` |
| B9 | **Type names have no namespace rule.** Reserved: `parachute…`, `guide`, the app's `applet`/`view`/`capture`/`component`/`publish`, a leading `_`. Everything else is first come, first served. | `core/builtin-types.ts:829-832`; `core/type-write.ts:308-310`; `core/applet-opens.ts:18` |
| B10 | **No authorization-response `iss`.** An SDK that talks to many doors needs it against mix-up (§5.5). | grep `"iss"`, `iss:`, `iss=` in `hub/oauth-handlers.ts` and `hub/auth-codes.ts`: no match |

### 2.3 Two permission models, today

| | OAuth consent (web apps, AIs) | Named key with types | Applet approval (in the app) |
|---|---|---|---|
| Unit | scope string `vault:<name>:<verb>` | `{<type>: [verbs]}` | manifest row `{path, verbs, type?, own?}` |
| Folder | no | no | **yes, required** (`path` is `required: true`) |
| Type | no | **yes** | optional on a row |
| Verbs | read / write / admin | `read`, or all four, alike on every type | `read`, `create`, `update` (no `delete`) |
| Enforced by | hub scopes + vault | the vault, every request, from its own table | the shell; the vault doesn't hold it yet |
| Where | `hub/oauth-ui.ts:476` | `core/grants.ts:74-79`, `vault/auth.ts:437-458` | `core/builtin-types.ts:117-138`, `core/applet-record.ts:54`; [spec §5.3], `contracts/suites/door-v1/applets.test.ts` is still red |

The applet manifest is folder-first and the grants spec is type-first. [spec §5.3] says "An applet's manifest lists
`vault`, `type` and verbs exactly as §2.1 does, so the card, the grant and the vault's check are one list"; the
manifest in code doesn't yet (`path` required, `type` optional, three verbs). This is the gap Aaron named: two
experiences, two vocabularies.

### 2.4 How the vault holds a grant now, which the design has to respect

- A token under a grant carries `permissions.grant: "<id>"` and nothing about types; the vault reads the row on
  every request and answers 401 `grant_ended` the moment it ends (`vault/auth.ts:437-451`; [spec §7.2, S1]).
- The narrowing rides the vault's one existing checkpoint: the grant's type names become `scoped_tags`
  (`vault/auth.ts:455-458`, `core/grants.ts:185-189`), which search, links, counts, history, files, MCP and the
  live socket already pass.
- One record is visible when one of its names is allowed, or its root (the part before the first `/`) is one of
  the granted names (`core/rest/scope.ts:341-360`). So a grant on `natal` already covers `natal/chart`.
- **Every verifier refuses a permission key it doesn't know** (`vault/auth.ts:566`; [spec §7.2]), and the hub's
  mint doors refuse to sign one a request asks for (`hub/permissions-claim.ts:18`, `:86`). And the vault refuses an unknown field on a door grant: "An unknown field may be a limit the door
  meant" (`core/grants.ts:59-61`). These two refusals are what make every extension below fail closed.

---

## 3. One scoping model: types and folders

### 3.1 The rule **[decision 1, confirmed by Aaron 2026-12-25]**

> **A row matches a record when its type matches and, if the row names a folder, the record's path is inside it.
> A record is in the grant when any row matches it and it carries no denied tag.**

AND inside a row. OR across rows. `deny` over everything. This is the existing model with one more thing a row can
say: [spec §4.1] already has "grants only add" across rows; [spec §2.1] has `deny` "grant-wide, never on a row",
and names the place while deferring it (`on` holds `type` only; `on.path` is among what a v1 vault refuses,
"sharing a subtree is 1.1").

The short form an app or a key request writes, `types` plus `paths`, means **every type in every folder**:

```json
{ "types": { "dev.unforced.natal/chart": ["read", "create", "update"] }, "paths": ["Charts/"] }
```

is one row: charts, in `Charts/`. With two types and two folders it is four rows; the product may not pass 64
rows, the frame's limit ([spec §2.1]). `paths` left out is today's grant: those types anywhere.

**Why not union ("these types, or anything in this folder").** It is the surprising one and the leaky one. A folder
ask would open every record in the folder whatever its type, and a type ask would still reach that type everywhere,
so adding a folder would *widen* a grant. A person reading "birth charts in Charts/" hears a fence.

**Why not a grant-wide folder limit instead of a folder on a row.** It is simpler to say and it is what the short
form gives. But it can't express "its own charts in `Charts/`, and read my people wherever they are", which is the
first thing Open Birth Chart wants (§3.3). A folder on the row can, and the card still reads true line by line. The
short form keeps the simple case simple; the row keeps the door open.

**What the folder buys over types alone.** [spec §11] names the hole in type-only scoping: "a record that is both
`recipe` and `journal` is fully visible, editable and deletable under a grant on `recipe` alone." A row with a
folder closes it for that row: the record must also *be in the folder*. And it makes shared types grantable in
part: "the tasks in `Todo/`", not "every task I have".

### 3.2 A folder, exactly

- A relative path prefix ending in `/`, 2 to 300 characters, no empty, `.` or `..` part, no backslash or `%`,
  nothing invisible. This is the rule the vault already keeps for an applet's `opens` folders
  (`core/applet-opens.ts:28-29`).
- Compared the way the vault compares path prefixes today: from the first character, folding ASCII case only
  (`core/notes.ts:1511`, `:1517-1518`: `instr(lower(n.path), lower(?)) = 1`). The check in code that sits beside
  the SQL must fold the same way (ASCII only, never a locale's lower-casing), or a list and a get would disagree.
  The trailing `/` is what stops `Todo/` matching `Todo-private/x`.
- `Todo/` does not cover the record whose path is `Todo`. A record with no path is in no folder.
- Never grantable to anything but the owner: hidden and `.parachute/` paths, the trust paths
  (`Parachute/Approvals/`, `Parachute/Allowed/`, `Parachute/Keys`), `Parachute/`, `Applets/`, `Components/`. The
  applet check already holds this list (`core/applet-record.ts:477-528`); a grant uses the same function.
- 1 to 16 folders in the short form. A granted folder is printable ASCII, in a door grant and a signed one alike,
  like every string a check reads ([spec §2.1]); a folder with other characters can't be granted by name yet, as
  [spec §13] says of types.
- One exception the applet manifest already has and keeps: an applet's own settings record,
  `Parachute/Settings/<its name>`, is one exact path, not a folder (`core/applet-record.ts:511-513`).

### 3.3 Edge cases

| Case | Rule | Why, and what holds it |
|---|---|---|
| **The grantee moves a record** | A rename or move is an update ([spec §4.2]). Under a row with a folder, the old path and the new path must both match a row that carries `update`. Moving out is 403 `not_granted`. Moving in can't happen: the record is hidden, so 404. | Same shape as [spec §4.2]'s "a grantee can't move a record into or out of what it sees" for types. |
| **The owner moves a record out of the folder** | It leaves the grant on the next request. The live socket tells the app `remove {id}`: the fan-out already sends that when a record a subscriber held leaves its scope. | `core/live/fanout.ts:125-132`. The SDK treats "gone" and "moved away" alike (§5.4). |
| **The owner moves a record in** | It appears, as a create would. Its history from before the move stays hidden (next row). | |
| **History** | A version is visible only if the types it had *then* are granted **and** its path *then* was in the row's folder. Versions already record their path. | [spec §4.1] history rule, plus `core/schema.ts:464` (`note_versions.path`). |
| **A link from a scoped record to one outside** (a chart that names a `person`) | Unchanged from today: the grantee may write the link; it resolves only among records it can see; a link to a hidden record reads as a link to nothing, and the answer never shows whether a hidden record had that name. | [spec §4.1, §4.2]; `core/link-reads.ts:128`; `vault/link-scope.ts:24-28`. The link's stored view name gains the folders (below). |
| **So how does a chart know whose it is?** | Three honest options, in the order to prefer them: (a) the app keeps its own copy of what the person typed into it (name, birth time) on its own record, and a `subject` reference field that stays unresolved; (b) the card offers a second row, "People: read", with or without a folder, and the person ticks it; (c) sharing one chosen record is 1.1 ([spec §13], "sharing one page"). The app must work under (a). | Nothing private is reachable by asking for a link. |
| **Search, list, query** | Folder is one more predicate in the same filter that applies the type scope, in SQL, so counts and paging stay right. | One checkpoint ([spec §4.1]). |
| **Types and counts** | Only granted types are listed; counts count visible records, so a count never includes a chart outside the folder. | [spec §4.1]. |
| **Files** | A ticket carries the grant and the scope it was minted under and is checked again when spent; the folders travel in the same place. | `core/mcp.ts:4120-4121`; `vault/attachment-tickets.ts:182-194`. |
| **The live socket** | Each event is checked as it is sent; ending the grant closes the socket (4401). Folder is part of the per-event check. | `core/live/fanout.ts:273-281`; `core/live/query.ts:40-51`. |
| **A path that is taken (scope gap 9)** | Today a scoped create onto a hidden record's path answers 409, whole-vault ( `core/rest/notes.ts:1824-1826`; `contracts/suites/safety/scope-gaps.test.ts:233-246`). With a folder: **the folder check comes before the conflict check**, so a path outside the grant answers `not_granted` whether or not it is taken. The 409 then only ever speaks about the grantee's own folder. That bounds gap 9 from the whole vault to the folder; it doesn't remove it (a hidden record of another type can sit in the folder). | New order of two checks; a contract in `suites/safety/`. |
| **A create that names no path** | The vault assigns one under the first folder of the first row that lets this record be created. A form (create, no read) still can't choose ([spec §4.1]). | Keeps an app from needing to know the folder the person chose. |
| **A record with several types** | Create needs every one of its types creatable *at that path*. Visible if any row matches. | [spec §4.2] "all of them". |
| **`own`** | Composes as today: a row may be `own` and have a folder. | [spec §4.3]. |
| **Admin, export, type management** | Never, as now. | [spec §4.4]; `vault/grants-api.ts:20`. |

### 3.4 Carrying folders, and staying fail-closed

**Door grants first** (as S2 did for types). Three places change, each refused by older code:

| Layer | Change | An older one does |
|---|---|---|
| The door grant the hub files (`PUT /api/grants/<id>`) | optional `paths: ["Charts/"]` beside `types` | refuses the unknown field, so the hub mints nothing (`core/grants.ts:59-61`; the hub files before the key exists, `hub/account-keys.ts:335-345`) |
| The row a list returns ([spec §7.1]) | `paths` beside `types` and `deny` | an older reader shows the types and no folder: a display gap, not an access one |
| The token | `permissions.grant: "<id>"` as now, plus **`permissions.needs: ["paths"]`** | refuses the unknown permission key with 401 (`vault/auth.ts:566`) |

`needs` is the one new idea here **[lean]**. A grant's rules live in the vault's table (decision I), so a token
says nothing about them. That is right until a vault is rolled back: an older engine would read the same row, not
see the `paths` column, and serve the types everywhere. `needs` is a sorted list of the grant features a verifier
must understand to serve this token; a vault refuses any name it doesn't know, and refuses a token whose `needs`
doesn't equal what its grant row uses. An older vault never gets that far: `needs` is itself an unknown key. The
same key will be needed the day door grants gain `deny` or `own` (S3 says neither is there yet), so it is named for
the general case.

**`needs` closes one rollback, not all four.** Today the hub rebuilds an OAuth app's claims in code at every
refresh and puts no `permissions` on its token at all (`hub/oauth-handlers.ts:3602-3610`, `:4258-4263`), and its
mint doors pass on only the permission keys they know (`hub/permissions-claim.ts:78-82`). So nothing a newer hub
stored reaches a token an older hub mints.

| Rolled back | What happens to a folder-limited app | Held by |
|---|---|---|
| the vault only | its token carries `needs`; the older vault answers 401 | `needs` (above) |
| the hub only, to slice 1 | the hub copies `needs` with the rest (next row); the vault serves it, folders and all | slice 1's copy-unread rule. A hub that dropped `needs` would still fail closed: the vault refuses a token whose `needs` doesn't match its row |
| both, to slice 1 | **open unless slice 1 is built for it:** the hub would mint `{grant}`, the vault would ignore `paths` | slice 1's hub keeps a narrowed credential's `permissions` as stored text and copies it into what it mints without reading it. Then a slice-1 hub copies `needs`, and a slice-1 vault refuses the key it doesn't know |
| the hub, to 0.9.1 as it is today | **open for slice 1's types as well, unless built for:** a refresh mints a plain `vault:<name>:write` token and the vault serves the whole vault (`vault/auth.ts:438`); and a consent the hub remembers lets a named-vault ask skip the card (`hub/oauth-handlers.ts:1619`) | [spec §7.3]'s rollback rule, which slice 1 has to build: a narrowed authorization keeps no refresh row a 0.9 hub can mint from and no consent record a 0.9 hub can skip the card on ("issues a credential only 1.0 can mint from") |

**The remembered consent is a second way to mint, and it needs the same care at every step.** The hub skips the
card when the scopes asked are covered by a consent it remembers, comparing scopes alone
(`hub/oauth-handlers.ts:1619`). So from slice 1 on: a remembered consent for a narrowed authorization never files
a new grant. A skipped card re-issues under the existing grant id, with its stored `permissions` copied unread, or
the card is shown. Without that, a hub rolled back to slice 1 could skip the card for a folder-limited app and
file a fresh types-only grant, which a slice-2 vault would take.

So slice 1 carries three requirements that aren't about types at all (stored permissions copied unread; no row a
0.9 hub can mint or skip the card from; a skipped card never files a new grant), and a `lifecycle/` contract for
each row of this table. A door grant is never edited in place: an id is one grant for good (`vault/grants-api.ts:46`), so
narrowing an app means ending its grant and issuing a new id and a new credential. No token minted before a narrowing can
ride the narrower grant.

**Signed grants (kind 37440) later**, and only with Aaron's or Benjamin's word, because the layout is frozen
(decision A) **[lean, decision 2]**:

```json
{"on": {"path": "Charts/", "type": "dev.unforced.natal/chart"}, "can": ["create", "read", "update"]}
```

- The row's `on` gains `path`. Nothing is added inside `to` or `under` (the freeze forbids it), and nothing new at
  the top level.
- Such a grant is signed as **`v: 2`**. A v1 vault refuses any `v` but 1 and refuses `on.path` ([spec §2.1, §2.2
  line 4]); a refused event that is the newest at its address is held and **suspends** the address ([spec §2.2]).
  So a folder-narrowed replacement can never leave an older, wider grant in force. The cost is plain: at a v1
  vault the grantee has no access until the vault is upgraded, which is why "a shell narrows with fields every
  vault it names knows, or by a revoke and a new id" ([spec §2.2]). A grant with no folder keeps being signed as
  `v: 1` and works everywhere.
- The frozen vector file is untouched: its answers are a v1 vault's, and "a later version may answer a case
  differently … by filing an event v1 held" ([spec §2.1]). v2 gets a vector file of its own.
- A revoke is unchanged and still reaches every vault ([spec §3]).
- A second relaxation rides with it: [spec §2.2 line 8] says an applet grant "doesn't name `*`". An applet's
  folder-only manifest row is `*` in that folder. v2 lets an applet row name `*` only when it also names a folder.

In-flight work to line up with: `mts/t-1117` is building the hub's reading of the frame (`hub/nostr-event.ts`, and
a canonical-spelling contract under `contracts/suites/door-v1/` that exists only on that branch). This document
adds no file it touches.

**One existing contract to reconcile.** `contracts/suites/v1/sharing.test.ts:57` describes a "subtree" target rooted
at a *record id* (`{ kind: "subtree", id: page.body.id }`), under open decision G. A folder here is a *path prefix*,
because that is what the applet manifest and the query API already use. If G keeps subtrees, they should become this.

### 3.5 Where it is enforced, and what the vault can hold when

Today a grant narrows through `scoped_tags` alone (`vault/auth.ts:458`), and a door grant holds less than a row:
`read`, or all four verbs, the same on every type, and never `*` (`core/grants.ts:69`, `:77-78`; S3). The card may
only ever show what the vault can file, so the model arrives in three steps (§6):

1. **Types at consent** (slice 1): what a typed key can hold today. The card offers "read" or "read and change",
   one level for the whole grant.
2. **Folders, grant-wide** (slice 2): one sibling, `scoped_paths`, read from the grant row in the same function and
   applied where `noteWithinTagScope` and its SQL twin are (`core/rest/scope.ts:341-360`). Every type in every
   folder is all a pair of lists can say, and it is exactly the short form.
3. **Rows** (slice 3): the door grant holds rows, so verbs differ by type, a folder sits on one row and not
   another, and `*` can be named. The predicate takes rows. "Its charts in `Charts/`, and read my people" needs
   this step; §3.1's examples with `read create update` do too.

Until step 3 the card never draws a row the vault can't hold, and never offers more than was asked: the person
picks types and one of the two levels, "read" or "read and change (including delete)", in those words. App
manifests arrive after step 3 (slice 4), so no manifest ever meets the two-level card.

### 3.6 One card

One component, one vocabulary, two places it is drawn: the hub's consent page (`hub/oauth-ui.ts`) and the app's
approval sheet. Four parts, always in this order:

```
Open Birth Chart                                   natal.unforced.dev
wants to keep its data in your Parachute.

WHERE
  (•) A slice of your vault "home"
  ( ) A vault of its own, "natal"

WHAT IT REACHES
  Birth charts   in Charts/   read · add · change
  Nothing else: no other folder, no other type, not your journal.

WHAT IT ADDS
  2 new types: dev.unforced.natal/chart, dev.unforced.natal/reading

UNTIL
  19 December 2027, or when you end it: Parachute → Who reaches this vault.
  What it reads is shown by a page from natal.unforced.dev, in your browser.

                                              [ Not now ]  [ Allow ]
```

- **A row is one sentence:** "*label* in *folder*: *verbs*". Verbs are said as `read · add · change · delete`
  for `read create update delete`. A row with no folder says "anywhere in this vault", never nothing.
- **The app's address comes before its name** in weight. The address is verified (§5.2); the name is the app's word.
- **Where** is the person's choice, never the app's. A vault of its own is a new, empty vault the door makes at
  Allow: never a taken name (the manifest's `vault` is only a suggestion). The door records the `client_id` it
  was made for, never the name, so a later sign-in by that client returns to it and no other client is offered
  it. From slice 4 that id is the manifest's URL. Before it, a dynamically registered id is one browser's
  registration (§5.2), so a second browser gets a second vault unless the person picks the first one on the
  card, as they pick any vault today. Making a vault at Allow is new work: nothing in the consent path creates
  one now. The card says "everything in the vault *natal*, which holds only what this app puts there". Before
  slice 3 it is today's whole-vault authorization (`vault:<name>:write`), because a door grant can't name `*` yet;
  from slice 3 it is a grant with one `*` row, so the date, the list and `grant_ended` apply to it too.
- **The person can only narrow:** untick a row, drop a row to read-only, change the folder. Changing the folder is
  not a risk: the app is told what it got (§5.3).
- **A row on a type says "and its subtypes"** when the type has any, because a type covers the types declared
  under it ([spec §2.1]; §4.2 rule 6).
- **Warnings, in the row's place, in words and weight (never colour alone):** a row with `*`; a row on a plain
  personal type (`person`, `task`) with no folder ("every person in this vault"); more than eight rows; any ask
  the door will not grant to this kind of client (§5.2) is listed as refused, not hidden.
- **The applet card is the same card.** "Where" is fixed to the vault the applet lives in; "What it adds" is
  usually empty; the last line says who vouches: "signed by your key on this device" for an applet, "agreed at
  this door" for a browser app (`origin: "door"`, [spec §7.3]).
- **The list is the card again.** "Who reaches this vault" draws each grant with the same row sentences from the
  row it already returns (`hub/vault-grants.ts:16-17`), plus `paths`.

**How an app says what it wants.** One vocabulary, the applet manifest's rule with the grant's verbs:

```json
"access": [
  {"type": "dev.unforced.natal/chart", "path": "Charts/", "verbs": ["read", "create", "update"]},
  {"type": "person", "verbs": ["read"], "optional": true}
]
```

- An **applet** carries it in its record, as now (`core/builtin-types.ts:117-138`). Two changes bring it level
  with [spec §5.3]: `type` may stand without `path`, and `delete` joins the verbs. `path`-only rows keep meaning
  `*` in that folder, so no existing manifest changes meaning (§3.4 says what that asks of the signed frame).
- A **web app** carries it in its app manifest (§5.2). The authorize request stays plain OAuth:
  `scope=vault:read vault:write`, unnamed, so the existing picker runs. The door reads the ask from the manifest.
- A **named key** sends `types` and `paths` to `POST /account/keys`, as it sends `types` today.
- Not now: RFC 9396 `authorization_details` on the authorize request **[memory]**. It would let one app ask for
  less than its manifest per sign-in. Nothing needs it yet, and it is a second way to say the same thing.

---

## 4. Namespaced types

### 4.1 The grammar **[decision 3, ratified by Aaron 2026-12-24]**

| Kind | Shape | Examples | Who may define it |
|---|---|---|---|
| **Personal** | no dot before the first `/` | `person`, `task`, `recipe`, `work/meeting` | the vault's owner, as today |
| **Built-in** | `parachute/<name>` | `parachute/applet` | Parachute only (`core/builtin-types.ts:829-832`) |
| **App-owned** | `<authority>/<name>` | `dev.unforced.natal/chart` | the app served from that authority's domain |
| **Shared** | `<authority>/<name>`, published for others to adopt | `org.openparachute/task` | whoever holds the domain; anyone may adopt |

- **Authority:** a domain name reversed, two or more labels, lowercase: `natal.unforced.dev` → `dev.unforced.natal`.
- **Name:** lowercase `[a-z0-9][a-z0-9_-]*`, with further `/` parts allowed (`dev.unforced.natal/chart/transit`).
- Whole name: printable ASCII, at most 128 characters, which is what a grant can already name
  (`core/grants.ts:25`).
- **The test for "app-owned" is one character:** a dot in the root (the part before the first `/`). No personal
  type in the wild is likely to have one, but nothing stops one today (type names have no charset rule: only the
  reserved-name refusals of `core/type-write.ts:308-310`). So the rule ships with a `doctor` line that lists any
  existing type with a dotted root, and such a type simply stays the owner's.

**Why a slash and not ATProto's all-dots `dev.unforced.natal.chart`.**

- The vault already files names by slash. `parachute/applet` is the precedent; the namespace axis is "the slash in
  the tag *name*" (`core/tag-hierarchy.ts:212-219`); and a granted root already covers what is filed under it
  (`core/rest/scope.ts:354-356`). So **a grant on `dev.unforced.natal` is a grant on all of that app's types**,
  by the scope check as it is written (read, not run), and the card can say "everything this app defines".
- It reads in a vault. In a type list, `dev.unforced.natal/` folds like a folder and `chart` is the word a person
  sees. The label on the card comes from the type document's `label` ("Birth chart"); the id sits small beside it.
- The export writes each user type to `.parachute/types/<name>.yaml` (`core/portable-md.ts:1777`); a slash nests
  one app's types in one directory.
- It maps to an ATProto NSID by swapping the one slash for a dot, if that bridge is ever wanted.

**Collision avoidance versus readability.** A bare `chart` is nicer to read and collides the day a second
astrology app arrives. The reversed domain is ugly once, in a place people rarely look, and settles ownership with
something that already has an owner: DNS. The alternative `natal/chart` (a short app slug) reads best and has no
owner: whoever installs first wins. Not recommended.

**Ripples in the app this exposes.** An applet's `opens` type must match `^[a-z0-9][a-z0-9_-]*(?:\/…)*$` and be at
most 64 characters (`core/applet-opens.ts:17`, `:57`): no dots. An applet that opens an app-owned type needs that
rule widened in the app and here together.

### 4.2 Who may write under an authority

1. **Only the door installs a namespaced type**, at the card, with the owner's authority. A narrowed key can't
   define types at all (`core/type-write.ts:346`), which is the right default and stays.
2. **An app may install only under its own authority:** the reversed host of its manifest URL, and only when the
   manifest is served from that host's `/.well-known/parachute-app.json` (§5.2). A file at any other path proves
   control of a path, not of the host: on a shared host, anyone who can upload a file would hold the whole
   authority. Open Birth Chart at `natal.unforced.dev` installs `dev.unforced.natal/*` and nothing else.
3. **Anyone may *adopt* a type from another authority** by naming it. The door fetches that authority's type
   document from that authority's own domain (§4.3), so `org.openparachute/task` is always defined by
   `openparachute.org`, whichever app asked.
4. **Dotted roots are reserved to this path.** A write-level credential, which may otherwise create and update
   types (`core/type-write.ts:63`), may not create or change a type whose root has a dot; an admin may. One more
   clause beside `reservedName` (`core/type-write.ts:308-310`), and a contract first.
5. **An app never touches a personal type's schema.** It may ask to *use* `person` or `task` as they are; the card
   says "your existing People".
6. **Declaring a type under, merging a type into, or renaming a type to or under a dotted-root type or any type
   a grant in force names, is admin.** Today any unscoped write-level credential may set a type's parents, merge
   and rename (`core/type-write.ts:63`; the name checks at `:373-375`, `:545-551`, `:600-602` refuse `_`, skill and
   reserved names, and none looks at a grant). Left so, a second write-level client could declare `journal` under
   `dev.unforced.natal/chart`, or rename it there, and the app's grant would cover journals with no new card.
   What stays: a whole-vault writer, or a grantee with `create` on the type ([spec §4.2]), can add a granted type
   to a record, which is then fully visible under that grant ([spec §11]); a row with a folder is what bounds
   that.

### 4.3 The type document, and installing it

A type document is the vault's own field vocabulary in JSON, not a new schema language:

```json
{
  "parachute_type": 1,
  "id": "dev.unforced.natal/chart",
  "version": "1.2.0",
  "label": "Birth chart",
  "description": "One person's natal chart: the moment, the place, and the computed positions.",
  "fields": {
    "born_at":   {"type": "date"},
    "place":     {"type": "string"},
    "subject":   {"type": "reference", "target_types": ["person"]},
    "positions": {"type": "json"}
  }
}
```

- `fields` is `TagFieldSchema` as the vault has it (`core/tag-schemas.ts:38-74`; the nine field types at `:396`).
- It lives at `https://<authority's domain>/.well-known/parachute/types/<name>.json`. An app may also inline its
  own types in its manifest; the door checks the authority either way.
- **A type document may not set `strict`, `required` or `unique`.** `strict` turns a field's constraints "from
  validation_status warnings to hard write rejections" (`core/tag-schemas.ts:47-52`): with it, last year's build of
  an app would be refused by this year's schema. The door refuses a document that sets them.

**Install, at the card, never clobbering:**

| The vault has | The door does | Nearest thing in code today |
|---|---|---|
| no such type | creates it with the document's fields | the pack installer's upsert (`vault/external-packs.ts:190`) |
| the type, at a lower version | **adds the fields it lacks**; leaves every existing field as it is | **new logic.** The REST merge keeps prior keys but lets the payload win on a shared one (`core/rest/tags.ts:830-832`); the pack installer keeps or replaces a whole type, never a field (`vault/external-packs.ts:187-190`). Changing an existing field's spec is admin-only (`core/type-write.ts:459-462`), and this never does it |
| the type, with a field that differs from the document | keeps the vault's; says so on the card ("kept your version of `place`") | the pack installer's whole-type rule: `DIFF tag …: kept existing` (`vault/external-packs.ts:188`) |
| the type, at a higher version | nothing | packs refuse a downgrade, for the whole pack (`vault/external-packs.ts:174-176`) |

**One installer, not two [lean, decision 7].** A vault pack is already "tags, fields and starter notes"
(`vault/external-packs.ts:1`) with a version, an ownership record and a keep-existing rule (`:14-20`, `:170-190`). An app's
types should be a pack, so `parachute vault pack list` shows what apps installed and there is one place that knows
who owns a type's schema. That is a reuse of the pack's *state and rules*, and it needs five changes, not none:

- a pack id can't hold a dot today (`vault/external-packs.ts:21`); an authority has several;
- the per-field additive merge above is new, beside the whole-type rule;
- the installer is reached only from the CLI and lives in `vault/`, the box's program; a card needs it behind the
  door, and in the engine both doors share **[cloud?]**;
- it is "resumable, not atomic" (`vault/external-packs.ts:181-182`), so Allow is an ordered sequence, not a
  transaction (§5.3);
- a pack has one version for its whole manifest and refuses a changed manifest at the same version
  (`vault/external-packs.ts:174-176`). Two apps adopting different types of one authority would be two manifests.
  So the pack is one per authority and its state keeps a version per type.

A version is written the pack's way: three numbers (`vault/external-packs.ts:22`).

### 4.4 Two versions of one app

The rules, borrowed from ATProto's Lexicon evolution rules **[memory]** and matching what the vault does anyway:

- **Additive only.** A version may add optional fields. It may never remove a field, rename one, change a field's
  type, or narrow an enum.
- **Anything else is a new type name**: `dev.unforced.natal/chart2`. The old one stays readable for good.
- **Unknown fields are kept.** The vault ignores fields no schema declares (`core/schema-defaults.ts:537`) and
  user types are open by default (`core/tag-schemas.ts:63`). An update sends only the fields it changes, so an old
  build that doesn't know `house_system` doesn't erase it. The SDK never sends a whole record back (§5.4).
- **No version pinning on records.** A record doesn't say which version wrote it; additive-only makes that
  unnecessary. The vault knows the installed version per type; an app that needs a newer one asks at its next
  sign-in and the card shows "adds 1 field to Birth chart".
- **An app must read what it doesn't expect:** a missing field, an extra field, a value outside an enum it knows.
  That is the price of two versions sharing data, and the SDK's types say so.

### 4.5 Own type, shared type, or a link

| The data is | Use | Example |
|---|---|---|
| meaningful only to this app | **its own type** | `dev.unforced.natal/chart`: computed positions no other app reads |
| the person's, and exists without the app | **a reference to a personal type**, not a copy of the type | a chart's `subject` → `person`. It resolves only if the grant reads `person` (§3.3) |
| something two apps should both read and write | **a shared type** under a neutral authority | `org.openparachute/task`, so Regina's list and another app's calendar agree |
| a variant of a shared thing | **its own type, declared under the shared one** | `com.example.todo/task` with `parents: ["org.openparachute/task"]` |

- **Default to your own type.** Sharing is a promise to other apps never to break the schema. Make it only when a
  second app exists.
- **How a person's own `task` joins a shared type:** the owner declares it a subtype (`parents`). A grant on a
  type covers its declared subtypes ([spec §2.1]), so an app granted `org.openparachute/task` then sees the
  person's own tasks. That act widens a grant already in force, so it is admin (§4.2 rule 6) and the card's row
  says "and its subtypes".
- **A shared type is governed by its domain.** `org.openparachute/*` would be Parachute's: a public repo of type
  documents, additive-only, with the contract suite refusing a breaking version. Who else may propose one, and
  how, is a community question, not a code one.

### 4.6 ATProto Lexicons: what to take, what to leave **[memory]**

| Take | Why |
|---|---|
| Names that begin with a reversed domain, so DNS settles who owns a schema | no registry to run; the collision problem ends |
| A schema is a plain JSON document anyone can fetch | apps and vaults learn a type without a call to its author |
| Evolution is additive-only; a break is a new name | the only rule that lets two versions, or two apps, share records |
| Readers tolerate fields they don't know | same |
| A record says its type | already true: a record's types are rows (`core/schema.ts:304-308`) |

| Leave | Why |
|---|---|
| The repository, its Merkle tree, signed commits, CAR files | Parachute's unit is a vault with history, stamps and grants. A second storage model buys nothing an app needs |
| DIDs and the PDS as the account | Parachute's identity is a door plus Nostr keys ([spec §2.3, §8]); adding a second identity system splits "who wrote this" |
| Public by default, the firehose, relays | the opposite of a private vault with scoped grants. A statement here is "never published" ([spec §3]) |
| The Lexicon type language (its own primitives, blobs, CID links, XRPC queries and procedures) | the vault already has a field vocabulary; translating it both ways is cost with no user |
| Resolving a schema through DNS TXT records and a repo | an HTTPS GET under the authority's domain is enough and needs no DID |
| camelCase names, record keys (TIDs) | the vault's names are lowercase with dashes; its ids are ULIDs |

Honest summary: **Parachute borrows Lexicon's naming and its evolution discipline, and none of its machinery.** An
app-owned type could later be *published* as an ATProto lexicon by its author; nothing here blocks that, and
nothing here depends on it.

---

## 5. `@openparachute/connect`

A zero-dependency ES module for a static or edge-hosted web app. Target: about twenty lines in the app.

```js
import { connect } from "@openparachute/connect";

const parachute = connect({ app: "https://natal.unforced.dev/.well-known/parachute-app.json" });

button.onclick = () => parachute.signIn();            // asks which Parachute, then redirects
const session = await parachute.resume();             // on load: finishes a redirect, or restores
if (session) {
  const charts = session.records("dev.unforced.natal/chart");
  charts.subscribe((list) => render(list));           // from the local cache, then live
  await charts.create({ fields: { born_at, place } });
  await charts.update(id, { fields: { place } });     // sends if_updated_at for you
  session.onEnded(() => showSignIn());                 // the person ended the grant
}
```

### 5.1 Finding the door

1. The SDK shows one small sheet: **Parachute Cloud** (the default, one tap), or **another address**
   (`parachute.unforced.dev`, `box.tail1234.ts.net`, `localhost:1939`). The last choice is remembered per browser.
2. `GET <door>/.well-known/oauth-authorization-server`: endpoints, `S256`, and (new) whether the door takes an app
   manifest as a client id (`hub/oauth-handlers.ts:667-697`).
3. `GET <door>/.well-known/parachute-account`: which door it is and its `vault_url_template`
   (`hub/account-api.ts:382-394`). Used only to draw the sheet honestly.

Both already answer any origin (§2.1). Limits to state plainly:

- **A tailnet door works only from a browser on the tailnet,** and the door itself must be able to fetch the
  app's manifest from the public internet. Both are normally true.
- **`http://localhost` from an `https` page** is allowed by Chromium and Firefox and not reliably by Safari
  **[memory]**; Chromium's private-network preflight may also apply **[memory]**. So the first prototype targets a
  door on an `https` address; localhost is a test to run, not a promise.

### 5.2 Who the app is: an app manifest, not a registration **[lean, decision 4]**

| | Dynamic registration (RFC 7591), today | Client ID Metadata Document |
|---|---|---|
| The client id is | a random id per registration, per browser | the manifest's own `https` URL |
| Who vouches for the name | nobody; it is the app's word | the URL is fetched by the door; the origin is verified |
| On a box | lands `pending`; someone signed in approves it, once per browser (B4) | nothing to approve: there is no registration |
| State kept by the door | a `clients` row per browser per app, forever | a cache entry |
| What the card can show | a name | the address, a name, an icon, and the exact ask |
| A wiped hub | strands the browser's stored id (`hub/oauth-handlers.ts:1163`) | nothing stored to strand |

The IETF draft is "OAuth Client ID Metadata Document", and MCP's authorization spec prefers it over dynamic
registration since late 2025 **[memory]**. Dynamic registration stays for the clients that use it (MCP hosts,
CLIs, Parachute's own app); this adds a second kind of `client_id`, an `https` URL, and changes nothing for them.

```json
{
  "client_id": "https://natal.unforced.dev/.well-known/parachute-app.json",
  "client_name": "Open Birth Chart",
  "client_uri": "https://natal.unforced.dev",
  "logo_uri": "https://natal.unforced.dev/icon-192.png",
  "redirect_uris": ["https://natal.unforced.dev/connected"],
  "grant_types": ["authorization_code", "refresh_token"],
  "response_types": ["code"],
  "token_endpoint_auth_method": "none",
  "scope": "vault:read vault:write",
  "parachute": {
    "v": 1,
    "purpose": "Keeps your birth charts in your own vault.",
    "access": [
      {"type": "dev.unforced.natal/chart", "path": "Charts/", "verbs": ["read", "create", "update"]}
    ],
    "types": ["dev.unforced.natal/chart"],
    "vault": "natal"
  }
}
```

`parachute.access` is §3.6's vocabulary. `path` is a suggestion the person may change. `vault` is the suggested
name if they choose a vault of its own. `purpose` follows the grant's rule for that field ([spec §2.1]).

**What the door checks before it draws a card:**

- The URL is `https`, with no fragment, query or credentials, and its path is exactly
  `/.well-known/parachute-app.json`: one app per host, and proof of the host, not of a path on it (§4.2 rule 2).
  The document's `client_id` equals the URL exactly.
- **Every `redirect_uri` has the manifest's origin.** Stricter than the draft, on purpose: it makes "the address on
  the card" and "where the code goes" one fact. The request's `redirect_uri` still has to match one exactly
  (`hub/oauth-handlers.ts:1382`).
- `token_endpoint_auth_method` is `none`; grant types are the two above.
- The fetch is the door's, and bounded: `https` only, no redirects followed, no private, loopback or link-local
  address (one exception, for development, below), and the connection is made to the address that was checked (so a second DNS answer can't swap it),
  5 seconds, 64 KB, JSON. Cached by the response's own headers, between five minutes
  and a day. A fetch that fails shows an error page and never a card.
- **Unknown keys inside `parachute` refuse the manifest**, as an unknown field refuses a grant ([spec §2.2 line
  4]): a key the door doesn't know may be a limit the app meant.
- **A manifest client can only be given a slice or a vault of its own.** Never `admin`, never an account scope,
  never the whole of an existing vault. A manifest with no `parachute.access` can be offered only a vault of its
  own. That is the condition for dropping the approve click: what replaces it is the owner's own card,
  on an ask that is narrow by rule.
- The door keeps a hash of the access it showed. A manifest that later asks for more means a new card, never a
  silent widening. The app does the same for an applet's asks; the vault's own check of an approval doesn't read
  that hash yet (`vault/applet-approvals.ts:15-16`).
- **For a developer:** a door whose own configured issuer is a loopback origin (its setting, never the request's
  peer address or `Host`, which a proxy or tunnel makes loopback for everyone) may fetch a manifest from loopback
  over `http`. No other door does. Such a client is marked "development" on the card, is shown the card every
  time (a loopback port has no owner, so no consent is remembered and no vault is tied to it), and can be given
  only a development vault: a new one, or one the person picks on the card from earlier development vaults. A
  development vault is never offered as a slice to anything. There the client may install types under the
  authority it names: `localhost` is no authority, and nothing of the person's is in that vault. So an app can be built against a local box after dynamic registration is gone from
  the SDK (§6).

The discovery document gains `client_id_metadata_document_supported: true`, which goes into the shared vectors
both doors are checked against (`door-contract/discovery.ts:45`) **[cloud?]**.

### 5.3 Signing in, and learning where the vault is

1. The SDK makes a PKCE verifier and a `state`, stores them with **the door's issuer** in `sessionStorage`, and
   redirects to `authorization_endpoint` with `client_id=<manifest URL>`, `scope=vault:read vault:write`,
   `code_challenge`, `S256`.
2. The person signs in at their door and sees the card (§3.6). Allow does four things in this order: creates the
   vault if they chose a vault of its own; installs the types (§4.3); files the door grant; issues the code. A
   failure at any step issues no code, and the door ends a grant it had filed (an id is never reused, so a retry
   gets a new one). Types already installed stay: they are additive and open nothing. A vault it made stays,
   recorded for this `client_id`, and the retry uses it.
3. The redirect returns `code`, `state`, and (new) `iss`. The SDK refuses a reply whose `state` or `iss` isn't the
   one it stored.
4. `POST token_endpoint` with the code and verifier. No secret.

**The wire, exactly.** Almost nothing new:

| What the app needs | Where it comes from | Change |
|---|---|---|
| the vault's URL | `services["vault:" + vault].url`, else `services.vault.url`, in the token reply | **none on a box.** In the contract, `services` becomes required whenever a vault scope is granted (`door-contract/tokens.ts:69`), so both doors must send it **[cloud?]** |
| the vault's name | `vault` in the token reply | none (`hub/oauth-handlers.ts:3416-3422`) |
| what it was actually granted (the folder the person chose, the verbs they left) | **`GET <vault url>/api/vault` → `grant: {id, access: [rows], deny, expires_at}`**; absent for a whole-vault authorization (a vault of its own before slice 3) | **new**, and already promised by [spec §7.1] (B6). `access` is the rows; `types` and `paths` stay as the short summary |
| proof the reply came from the door it asked | `iss` on the redirect (RFC 9207 **[memory]**) | **new** (B10) |

Not changed: `GET /account/vaults` stays without CORS and behind an account scope (§2.1). The token reply gets no
new field. Putting the grant at `/api/vault` and not in the token reply means the app reads it from the place that
enforces it. Narrowing is a new grant and a new sign-in (§3.4), so what it reads holds for the life of its grant.

**Tokens.** The access token lasts 15 minutes and the refresh token 30 days, rotating, with a 30-second grace for
a retried refresh (`door-contract/tokens.ts:13`, `:16`, `:24`). Two tabs refreshing at once are the common case in
a browser: the SDK takes a Web Lock around refresh, and the grace window covers browsers without one.

### 5.4 Local-first sync

Storage is one IndexedDB database per (door, vault, sign-in): `records` by id, `outbox`, and `meta` (the cursor,
the grant as last read, if there is one).

| Step | Call | Grounded in |
|---|---|---|
| **First load** | `GET /api/records?type=…&path_prefix=…`, paged by cursor, ordered by update time then id | `core/rest/parse.ts:761`; `core/notes.ts:1739` |
| **Catch up** | the same, with `meta[updated_at][gte]=<last seen>`; keep the newest `updatedAt` as the cursor | `updated_at` is a real date column for bracket filters (`core/rest/parse.ts:285`) |
| **Create** | `POST /api/records` with an id the client made (a ULID), so a retry after a lost reply can't make a second record. The retry answers 409 `id_conflict`; the SDK then reads that id back, and treats it as its own only if the read succeeds | a create may choose its id; a taken id answers 409 `id_conflict`, the same for a hidden record's id (`contracts/suites/safety/scope-gaps.test.ts:248-251`) |
| **Update** | `PATCH /api/records/<id>` with only the changed fields and `if_updated_at` | a field update without it (or `force: true`, which the SDK never sends) answers 428 (`core/rest/notes.ts:3254-3266`) |
| **Conflict** | 409 `conflict` → re-read the record; if the server's change and the local change touch different fields, send the local fields again on the new `updatedAt`; if they touch the same field, call the app's `onConflict` (default: the server's value wins and the local one is offered back to the app) | field-level merge is possible because an update is partial |
| **Live** | `wss://…/vault/<name>/api/subscribe`; the first message is `{"type":"auth","token":…}`; then `upsert` and `remove` events | `vault/ws-server.ts:22-23`, `:157`; `core/live/fanout.ts:119-121` |
| **Ended** | close code 4401, 401 `grant_ended` on any call, or a refresh the door refuses → clear the tokens, keep the cache read-only, call `onEnded`. With no grant (a vault of its own before slice 3) ending is a token revocation: refused through the hub at once, and by a vault reached directly within its revocation list's minute (§5.5, last row) | `core/live/query.ts:44`; `vault/auth.ts:447-451` |

**Deletions are the one real gap (B7).** A narrowed app hears `remove` on the socket while it is connected and
has nothing to ask afterwards. Until the vault has a scoped feed (slice 6):

- on every catch-up the SDK lists the ids it can see (ids only, paged) and drops cached records that are gone.
  Linear in the size of the app's slice, which for a todo list or a set of charts is small;
- a record that moved out of the folder looks the same as a deleted one, and is treated the same.

**What the SDK deliberately doesn't do:** no CRDT, no merge of body text, no background sync when the page is
closed, no cross-device outbox. It is a cache with an outbox. An app that needs more can use the REST directly.

**Size and shape.** One file, no dependencies, ESM, under 10 KB minified as a target to measure rather than
promise. `fetch`, `crypto.subtle`, IndexedDB, `WebSocket`, `navigator.locks`. Types shipped. It lives in this repo
as `packages/connect` so the contracts can drive it against a real hub and vault, and its licence must let a
closed or differently-licensed app embed it (decision 6; `mts/t-1117` is already splitting licences).

### 5.5 Threat model

| Threat | What bounds it | Left over |
|---|---|---|
| **XSS in the third-party app.** Script on its origin can read its tokens wherever a page keeps them | For a slice, the token is under a grant: the rows and nothing else, checked by the vault on every request (`vault/auth.ts:437-458`). For a vault of its own before slice 3 the token is write-level on that one vault: everything in it, its types included (`core/type-write.ts:63`), and nothing outside it. Under a grant: no admin, no export, no type changes, no other folder ([spec §4.4]). Access tokens last 15 minutes; refresh rotates and a replayed old one ends the family (`door-contract/tokens.ts:18-24`). | Everything in the slice can be read, changed or deleted until the owner ends the grant. History and the write stamp (`via key:<name>`) say what was done. No browser storage is safe from XSS; the SDK says so rather than pretend. Later: bind tokens to a non-extractable key (DPoP **[memory]**) so a copied token is useless elsewhere. |
| **An app that asks for too much** | A manifest client can't be granted admin, an account scope, or a whole existing vault (§5.2). The card warns on `*`, on a personal type with no folder, on many rows (§3.6). The person can only narrow. | A person can still tick "People: read, anywhere". The card's sentence is the defence. |
| **A look-alike app** (`nata1.unforced.dev`) | The address is on the card above the name, shown in full, with non-ASCII hosts shown in their `xn--` form. Redirects can only go to that same origin. | Someone who doesn't read the address. The same as any sign-in. |
| **Redirect or code theft** | Redirects are same-origin with the manifest and matched exactly; PKCE `S256` is required (`hub/oauth-handlers.ts:1400`); the code is single-use (`hub/auth-codes.ts:6-7`). | |
| **Mix-up between doors.** The SDK talks to whichever door a person types; a hostile door could try to have a code from an honest door sent to it | The SDK stores the issuer with the `state` and checks `iss` on the way back (§5.3); it sends a code only to the token endpoint of the door that issued it. | Needs B10 built; until then the SDK checks `state` only and says so. |
| **A hostile door** | It learns nothing from the app: the app holds no secret and sends only what the person typed into it. | It is the person's own data in a door they chose ([spec §8] rule 3). |
| **The door fetching a manifest** (SSRF, a slow or huge reply) | `https` only, no redirects, no private addresses, the checked address is the one connected to, 5 s, 64 KB, cached; loopback only for a door that is itself configured on loopback (§5.2). | A box on a tailnet must not treat tailnet addresses as public. |
| **The app's domain changes hands** | A grant lasts at most 366 days (`core/grants.ts:84-85`); the list shows last use; the slice is narrow. | A returning visitor's browser still holds a refresh token that new code on that origin can read. Worth one line in the list: "not used for 90 days: end it?" |
| **A second client widening the first** (declaring `journal` under a type the app was granted) | Declaring a type under a granted or dotted-root type is admin, and so is merging or renaming into one (§4.2 rule 6); the card's row says "and its subtypes". | An admin can still do it, knowingly. And a whole-vault writer, or a grantee with `create` on the type, can add a granted type to a record ([spec §4.2, §11]); only a folder on the row bounds that. |
| **Any site calling the vault** | The vault answers any origin but reads no cookie: without a bearer there is nothing to ride (`vault/start-vault.ts:969-986`; the same reasoning as `hub/cors.ts:41-55`). | |
| **How fast an ending bites** | The vault checks the grant on the very next request; live sockets close; a file ticket is refused when spent (`vault/grants-api.ts:49-54`; `vault/attachment-tickets.ts:184-187`). | A token revoked some other way than ending its grant is refused by the hub at once and by a vault reached directly within its revocation list's minute (S9, still open in the spec). |

---

## 6. Slices, in order

Each is one pull request against `next`, starts with a contract ([`PROCESS.md`], "Contracts first"), and changes
no existing behaviour unless it says so. "Both doors" means the box here and Cloud by its pin; Cloud work is in
`parachute-cloud` and is not counted below.

| # | Slice | What it unblocks | Touches | Breaks |
|---|---|---|---|---|
| **0** | **`packages/connect`, against today's hub.** Door discovery, dynamic registration, PKCE, `services` for the vault URL, records with `if_updated_at`, the socket. A `today` contract drives it end to end from another origin, as `contracts/suites/today/consumer-connector.test.ts` does for MCP. | **Open Birth Chart on a real vault of its own, now.** Proves the flow and measures B4's cost. | new package, new contract | nothing |
| **1** (built, on the box) | **Types at OAuth consent.** The card's "what it reaches" with types, at the one level a door grant holds today (read, or read and change); Allow files a door grant the way a typed key does. [spec §7.3] already decides this. Adds `grant` to `GET /api/vault` (B6). Makes a vault at Allow for "a vault of its own" (§3.6). Carries §3.4's three rollback requirements: stored permissions copied unread; no refresh row or consent record a 0.9 hub can mint or skip the card from; a skipped card never files a new grant. | Any OAuth client, AI or app, held to types. The card exists. | `hub/oauth-handlers.ts`, `hub/oauth-ui.ts`, `core/rest/vault.ts`; `contracts/suites/door/typed-keys.test.ts` grows; `lifecycle/` for the rollbacks | nothing: a client that asks for nothing narrower gets what it gets today |
| **2** (built, on the box) | **Folders on door grants, grant-wide.** `paths` on the grant row, `scoped_paths` in the checkpoint, `permissions.needs`, the conflict-check order (§3.3). | "Tasks in `Todo/`". A slice of a main vault that is safe to offer. | `core/grants.ts`, `vault/auth.ts`, `core/rest/scope.ts`, the fan-out, tickets, link view names; `safety/` contracts for each surface in §3.3 | nothing: `paths` is optional |
| **3** | **Rows on door grants.** Verbs per type, a folder per row, `*` (§3.5 step 3). Closes S3 for door grants. `needs` gains `rows`: a slice-2 vault reading a slice-3 row is the rollback `needs` exists for. | "Its charts in `Charts/`, and read my people." Add-only and read-only rows side by side. A vault of its own becomes a grant. | `core/grants.ts`, the checkpoint's predicate, the card; `lifecycle/` | nothing: today's shape is the one-row-per-type case |
| **4** | **App manifests as client ids.** The fetch, the checks, the narrow-only rule, `iss` on the redirect (B10), the discovery flag. | No approve click on a box. A verified address on the card. | `hub/oauth-handlers.ts`, `hub/clients.ts`, `door-contract/discovery.ts` | nothing: a new kind of `client_id` |
| **5** | **Namespaced types.** The dotted-root rule; declaring under, merging into or renaming into a granted type as admin (§4.2 rule 6); type documents, install at the card through the pack installer with its five changes (§4.3). | Regina ships a todo app and its types arrive cleanly. | `core/type-write.ts`, `vault/external-packs.ts` and its move behind the door, the card | two rules tighten for a write-level key: it can't create a dotted-root type, and it can't declare a type under, merge into or rename into a dotted-root or granted one |
| **6** | **A scoped changes feed.** "What changed or went away since *cursor*" for a narrowed token: ids only for what left. | The SDK drops its id-reconcile pass (§5.4). | `vault/routes.ts`, core history | nothing |
| **7** | **Applet grants at the vault.** [spec §5.3] built: typed rows first, which the v1 frame can sign; folder rows and folder-only rows once slice 8 lands; the manifest gains `delete` and type-without-path; the app's sheet becomes the one card. | "Hold applets to their card": the shell's check is no longer the only one. | core, the app repo | manifest additions only |
| **8** | **Signed grants with `on.path`** (`v: 2`), after `mts/t-1117`'s frame work lands. | A folder slice that travels with the vault and is the owner's signature, not the door's word. | `hub/nostr-event.ts`, vectors, `door-v1/` | nothing: v1 grants unchanged |

Order rationale: 0 needs nothing. 1, 2 and 3 come before 4 because dropping the approve click is safe only once a
card can narrow, and a manifest client may be given only a slice or a vault of its own. 5's naming rules can ship
any time; its install at the card needs 4, for the manifest's host. 6 is independent. 7 needs 3, and its folder
rows need 8, because an applet grant is a signed frame ([spec §5.3]).

**Subtract.** When 4 ships, the SDK's dynamic-registration path goes (one release later, since slice 0's users
are ours). When 7 ships, the shell-only applet check stops being the enforcement and stays as the fast, clear
error ([spec §8] rule 1's pattern). Slice 5 adds no second installer: it extends packs. Nothing here adds a second way to
do something that stays.

---

## 7. Decisions for Aaron

Decided as leaned: 1 (2026-12-25) and 3 (2026-12-24).

| # | The question | Lean | Why it's yours |
|---|---|---|---|
| **1** | **How types and folders combine.** | AND inside a row, OR across rows, `deny` over all. The short form `types` + `paths` means every type in every folder. Never union. (§3.1) | It is the sentence on every card. It also pulls "sharing a subtree" forward from 1.1 ([spec §13]) for apps and applets, though not for people. |
| **2** | **Do signed grants get `on.path` under `v: 2`?** | Yes, after door grants prove it (slice 8). Fail-closed by the freeze's own rules. With it, an applet row may name `*` when it also names a folder; applet grants with folders (slice 7) wait on this. (§3.4) | It adds to a frozen layout (decision A) and relaxes one line of [spec §2.2]: Aaron's or Benjamin's call. |
| **3** | **The naming rule.** | App-owned types are `<reversed domain>/<name>`; a dot in the root marks one; personal types stay bare; `org.openparachute/*` for shared ones. (§4.1, §4.2) | It is forever once apps ship. And it tightens two things a write-level key may do today: name a dotted-root type; and declare a type under, merge into or rename into a granted one. |
| **4** | **App manifests as client ids, at `/.well-known/parachute-app.json`, with no approve click and narrow-only grants.** | Yes. Dynamic registration stays for MCP hosts and CLIs. (§5.2) | It removes one click by a signed-in person on a box (B4), in exchange for a verified address and a rule about what such a client can be given. |
| **5** | **The card's default: a slice of the main vault, or a vault of its own?** | A vault of its own until slice 2 ships (there is no safe slice before folders). After that, a slice when the app asks for app-owned types in a folder; a vault of its own stays one tap away. On Cloud a plan's vault count may decide it **[cloud?]**. (§3.6) | It is the product: whether "your data, one place" or "one vault per app" is what people meet first. |
| **6** | **Where the SDK lives and under what licence.** | `packages/connect` here, tested by the contracts, under a permissive licence so any app can embed it. (§5.4) | Licensing, and the CLA is still unreviewed (`AGENTS.md`: no outside code yet). |
| **7** | **App types install as packs, additive-only and field by field, with no `strict` or `required`.** | Yes. One installer, extended in five ways (§4.3), not a second one. (§4.4) | It decides that an app can never make the vault refuse a write another version would make, and it moves the pack installer behind the door. |

Two smaller ones that follow from these and can wait for the slice: whether `org.openparachute/task` and
`…/person` exist at launch (lean: `task` only, when a second task app exists); and whether the list nudges on a
grant unused for 90 days (lean: yes).

---

## Appendix

### A. Read for this document

Read in full: `docs/SPEC-1.0-grants.md`, `hub/cors.ts`, `core/grants.ts`, `vault/grants-api.ts`,
`core/applet-opens.ts`, `door-contract/tokens.ts`. Read in the parts cited: `hub/oauth-handlers.ts`,
`hub/oauth-ui.ts`, `hub/hub-server.ts`, `hub/account-api.ts`, `hub/account-keys.ts`, `hub/vault-grants.ts`,
`hub/permissions-claim.ts`, `hub/clients.ts`, `vault/start-vault.ts`, `vault/auth.ts`,
`vault/applet-approvals.ts`, `vault/link-scope.ts`, `core/builtin-types.ts`, `core/applet-record.ts`,
`door-contract/account-contract.ts`, `contracts/suites/safety/scope-gaps.test.ts`. Two read-only search agents
mapped the vault's sync surface and type system; every line they reported that is cited here was opened and
checked.

### B. Second eyes

Three fresh reviewers, none of whom wrote this document. The first read all of it against the code and the grants
spec, asked for false statements about today's code, contradictions with the frozen layout, and fail-open holes.
The next two each read only the changes made after the round before.

| Round | Verdict | What it found, and what changed |
|---|---|---|
| 1, the whole document | **SHIP WITH FIXES**, 2 blocking, 8 more, 6 nits | The rollback argument for `needs` was wrong for a hub rollback (now §3.4's table of four cases, two of them requirements on slice 1). A door grant can't hold the example rows (now §3.5's three steps and a slice of its own, 3). The approve step was overstated (B4). The pack installer doesn't merge by field, take a dotted id or run behind the door (§4.3). A write-level client could widen a grant by declaring a subtype (§4.2 rule 6). A manifest at any path proved a path, not a host (now `/.well-known/`). An applet's folder-only row is `*`, which [spec §2.2 line 8] refuses (decision 2). A miscited hash, ASCII-only case folding, grants never edited in place, and the nits: all applied. |
| 2, a second fresh reviewer, on round 1's changes only | **SHIP WITH FIXES**, 1 blocking, 8 more, 8 nits | A narrowed consent the hub remembers would let a rolled-back 0.9 hub skip the card (§3.4's last row now names the consent record beside the refresh row). The copy-unread rule contradicted itself; a vault of its own before rows has no grant, which five other sentences assumed (§3.6, §5.3 to §5.5); a failed Allow left a grant and a vault unexplained; applet folder rows depend on the signed-frame slice; merge and rename widen a grant as declaring a subtype does; a pack has one version, a type document one each; the loopback exception was undefined; rows need `needs` too. All applied, with the nits. |
| 3, a third fresh reviewer, on round 2's changes only | **SHIP WITH FIXES**, 2 blocking (one sentence each), 3 more, 2 nits | The remembered-consent path was closed for a 0.9 hub and not for a hub rolled back to slice 1 (§3.4 now has the rule: a skipped card never files a new grant). Rule 6 cited two function signatures and understated what rename and merge refuse. "Records which client" leaned on a stable client id that dynamic registration doesn't give (§3.6 says so now). A development client was both "not remembered" and tied to a vault. The residual on adding a type misread [spec §4.2]. All applied. **Round 3's fixes have not been reviewed again:** three rounds is the cap. |

Round 1 confirmed as read: §2.1's token reply and CORS claims, B1 to B3 and B6 to B9, §2.3's manifest table, the root
rule in §2.4, §5.4's parameters, routes and events, and that `v: 2` suspends at a v1 vault by [spec §2.2]'s own text.

### C. Not read, not run

- **Nothing was run.** No test, no server, no network call. Every "today" claim is from reading code.
- **`parachute-cloud`** was not read: every **[cloud?]** mark, and whether Cloud's dynamic registration needs an
  approve step at all.
- **The app repo** (`ParachuteComputer/parachute`): the approval sheet's current words, the shell's manifest
  check, `opens`. §3.6's "same card" is a design for it, not a description of it.
- **Outside standards:** each **[memory]** mark. In particular the current draft name and status of Client ID
  Metadata Documents, RFC 9207's parameter, DPoP, the browser rules for `localhost` and private networks, and
  ATProto's Lexicon evolution and resolution rules.
- **In the vault:** whether a type name with a dot survives every path that handles names (portable-markdown
  export and import, the type schema editor, `opens`). Slice 5 starts with a contract that writes
  `dev.example.app/thing`, exports, imports, and reads it back.
- **Whether a record's types always appear among the names the scope check reads.** The built contract
  `contracts/suites/door/typed-keys.test.ts` passing says yes in practice; the data layer wasn't traced.
