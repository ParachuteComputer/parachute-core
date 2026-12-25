# @openparachute/connect

Sign in with Parachute from a static web app, and keep the app's records in the person's own vault. ES modules, no
dependencies: `fetch`, `crypto.subtle`, `WebSocket`, IndexedDB and Web Locks.

| Import | For |
|---|---|
| `@openparachute/connect` | signing in, and records |
| `@openparachute/connect/schema` | what a vault's types look like, and adding what is missing ([below](#types-connectschema)) |
| `@openparachute/connect/testing` | your tests: a fake door and vault. Its shape will change |

An app ships only what it imports. Everything on this page is in the first unless it says otherwise.

Status: slice 0 of the "bring your own Parachute" design
(`docs/design/2026-12-19-unified-scoping-namespaced-schemas-and-byop.md`, §5). It works against today's hub (0.9.1)
with dynamic client registration. Not published to npm yet. Licence: MIT for now; the final permissive licence is
decision 6 of that design.

## Quick start

```js
import { connect, showDoorSheet } from "@openparachute/connect";

const parachute = connect({
  app: "https://natal.example/.well-known/parachute-app.json", // the app's address; its origin is the app's
  name: "Open Birth Chart",                                     // what the person sees at their door
  redirectUri: "https://natal.example/connected",               // default: this page
  pickDoor: showDoorSheet,                                      // optional: a small dialog asking which Parachute
});

signInButton.onclick = () => parachute.signIn();               // asks which Parachute, then goes there
const session = await parachute.resume();                      // on load: finishes the sign-in, or restores it
if (session) {
  const charts = session.records("dev.natal-example/chart", { pathPrefix: "Charts/" });
  charts.subscribe((list) => render(list));                    // from the cache at once, then live
  const chart = await charts.create({ fields: { born_at, place } });
  await charts.update(chart.id, { fields: { place } });        // sends if_updated_at for you
  session.onEnded(() => showSignIn());                         // the person ended the app's access
}
```

`signIn({ door: "parachute.example" })` skips the question. Without `pickDoor`, `signIn()` uses `defaultDoor`, else the
last door this browser used.

## What it does

- **Finds the door**: `/.well-known/oauth-authorization-server` and `/.well-known/parachute-account`. The issuer must
  be the address asked, and PKCE S256 must be on offer. The last door is remembered.
- **Signs in**: registers the app at the door (RFC 7591: once per door per browser, and again after a sign-in there
  that never came back, since a door that forgot the app can only show a page), then PKCE S256 with a random
  `state`. The verifier, state and issuer wait in `sessionStorage`. The reply must carry the same `state`, and, where
  the door sends one (RFC 9207), the same `iss`. The vault's name and URL come from the token reply
  (`services["vault:<name>"]`, else `services.vault`).
- **Keeps the tokens fresh**: renews a minute before expiry and once on a 401, one refresh at a time across tabs (a
  Web Lock, else an in-page queue), so a rotating refresh token is never spent twice.
- **Records** (`session.records(type, { pathPrefix })`): `list()`, `get(id)`, `subscribe(cb)`, `sync()`, `create()`,
  `update()`, `remove()`. Changes apply to the cache at once and wait in an outbox when the vault can't be reached.
  The cache (IndexedDB) is one per door, vault and person (the access token's `sub`); a door whose tokens don't
  name the person gets one per sign-in, so two people on one browser never share one.
  - `create` makes the record's id (a ULID) on the client, so a retry after a lost reply can't make a second record:
    on a retry, the vault's 409 `id_conflict` is answered by reading the id back, and it counts as the app's own only
    if it reads. On a first try, an id the vault already holds is refused (`id_conflict`), even when it can be read.
  - `update` sends only what changed, with `if_updated_at`, never `force`. On 409 `conflict` it reads the record again:
    changes to different fields are both kept; where both sides changed the same field, `onConflict` decides. By
    default the vault's value wins and `update` returns the local value as `rejected`; the same goes for a clashing
    part the answer leaves out. The decision takes the change's place in the outbox, so if the vault can't be reached
    just then, the decision is what goes later.
  - `tags` in an `update` is the whole list the record should have. The SDK sends it as `{add, remove}`, since the
    vault refuses a plain list on a `PATCH` (0.9.1 and older answer 200 and ignore it). Tags changed on both sides are
    a clash, as a field is. But renaming a tag in the vault doesn't count as a change of its records, and a change
    queued behind another one meets the vault's newer copy: then every tag listed is written, and one the app never saw
    stays. Leaving a type out of `tags` doesn't take it off, so the SDK reads the record again just before it writes. (A
    tag made a type in the moment between that read and the write still comes off if the list leaves it out: only the
    vault could prevent that.) The vault files a type's name listed there under `types`.
  - `sync` loads what changed since the newest change seen (`meta[updated_at][gte]`, paged by cursor), then lists
    the ids still there and drops the rest: the vault has no scoped "deleted since" feed yet (B7). A record moved out
    of the folder is dropped the same way.
  - Live: `<vault>/api/subscribe`, authenticated by its first frame, re-authenticated before the token expires. The
    vault sends `remove` for every changed record outside the folder a socket watches, so a `remove` takes a record out
    of the cache only when the cache has it in that folder. For one cached from elsewhere, another open socket says what
    changed, or, with none on its folder, the SDK reads it again.
- **Ends cleanly**: a 401 `grant_ended`, a refused refresh, or a socket closed 4401 whose refresh is refused clears
  the tokens and calls `onEnded` once. A sign-in made in another tab ends this tab's session without touching that
  one; `resume()` then returns a session for it. Signing in again as the same person keeps the session. The cache
  stays readable; writes throw `EndedError`. `signOut()` revokes the refresh token at the door (RFC 7009) and
  clears the cache unless `{ keepCache: true }` or a newer session of the same sign-in still uses it. It rejects when
  the cache couldn't be deleted (call it again to retry), and with `cache_blocked` when another tab holds it open: the deletion
  then still goes ahead by itself once that tab lets go (calling it again doesn't wait for that), and this session
  reads an empty cache meanwhile.
- **Retries**: a change waits in the outbox while the vault is unreachable or busy (429, 502–504), or while the
  door can't renew the token for any reason short of an OAuth refusal (400 or 401, which ends access). Other vault
  answers reject the change and revert the cache. `session.lastError` says why changes are waiting (null once all
  are sent). A session sends what is queued when it opens, so changes left by an earlier visit or a replaced
  session go out by themselves. The app's tabs share the outbox; one flush sends it at a time (a Web Lock), reading
  each change just before it goes, so none goes twice. A write never waits for that lock: while another tab's flush
  runs it resolves as pending, and that flush sends it; while this page's runs, it gets the vault's answer. A vault
  request that takes over 30 s counts as offline. `onConflict` may write; while it waits on the person, other tabs'
  changes wait too. Without Web Locks tabs don't coordinate.

Outside a browser (tests, Bun, Node) pass `storage: { session, local }` (Web Storage shape; `MemoryKV` is one),
`idb: memoryCache` (or an `IDBFactory`), `fetch`, `WebSocket` and `navigate`.

## Types: `/connect/schema`

**What it never does.** It never writes without a yes. It never changes, removes, renames or moves a field, a type or a
record; the one thing it sends is `PUT /api/types/<name>` with fields the type lacks, and, for a type that isn't there
yet, the parent the person chose. It never uses `force`, and never
asks for admin or for the account. It draws no screen: your app shows the plan, in its own words.

```js
import { ensure } from "@openparachute/connect/schema";

const declaration = {
  uses: [{                                              // the person's own types: no domain in the name
    type: "person", folder: "People/", label: "People", why: "To show and edit the people you know.",
    fields: { email: { type: "string" }, phones: { type: "string", cardinality: "many" } },
  }],
  types: [],                                            // types your app brings, under its domain: type documents
};

const report = await ensure(session, declaration, (plan, found) => askThePerson(plan, found));
if (report.types.some((t) => t.state === "cannot-write")) showReadOnly();
```

`ensure` looks, asks, adds, and returns what is there afterwards. The parts are exported too:

- **`inspect(session, declaration)`** sends `GET` only: the type with the fields its parents give it, how many records
  there are, and the shapes in fifty of them. Each type is `fits`, `notes` (some fields work differently), `missing` or
  `cannot-write` (a read-only sign-in, or a type this key can't see: with `records: null`, it may be there or not). Each field is one of:

  | | |
  |---|---|
  | `same` | as you expect |
  | `undeclared` | the type doesn't list it. It works anyway |
  | `differs` | another type, or one value and not many, or a closed list of values. Also: not listed, and most records hold one value where you expect a list, or the reverse. Read forgivingly |
  | `refuses` | the vault would reject what you write. Don't write that field. In doubt it says this: for a strict link to a type the field doesn't name (even if that type's parent is named), and a strict list with closed values |
  | `needed` | a new record must have it, and you don't know it. Ask for it, even if the type has a `default` for it |

  A field also says `unique: true` when the vault refuses a second record with the same value (`409`: have words for it),
  and `default` when the vault fills one in. Either makes the type `notes`, not `fits`. `clash` names another type that
  uses the field's name for something else, so it can't be described here.

- **`plan(report, declaration, { describeFields })`** takes `inspect`'s report on the same declaration, and sends nothing. It
  defines a type that is missing (unless the use is
  `optional`), and adds new fields to types your app brings. For a type that is the person's own it adds fields only with
  `describeFields`: offer that where someone asked for it, not at sign-in, since undeclared fields work. A vault wants
  one meaning per field name and refuses a whole type over one that clashes, so the plan leaves such a field out:
  `left_out` lists each with a `message` to show (without a `field`, it is a type your app brings). The field
  works undescribed. `ensure` returns the report and asks only when there is something to add, so for these after it, read
  `plan(report, declaration).left_out`. A type you use in two folders is made once, with both uses' fields.
- **`apply(session, plan)`** does exactly that plan. It looks just before it writes and refuses (`changed`) if the type has
  moved, or a type to make is there already. A type that is there is only ever sent fields. It looks again after, so a lost answer is never sent twice. `refused` says why, in words: `needs-admin` for a key
  limited to types or a member of someone else's vault, `offline`, or `refused` with the vault's reason. `done` is what was
  added before that. It throws only when it is stopped before writing anything.

`ensure` doesn't ask when there is nothing to add, or when `report.canChangeTypes` is `false`. If the vault refuses
after the yes, or can't be reached, it throws: `code` is one of `apply`'s reasons and `message` its words. A vault
that uses the name as a plain tag, not a type, is refused by `inspect` the same way: making it a type is the owner's.

**A type that could go under another.** Ask for a type and its fields, never for a parent: `inspect` compares with what
the type has in effect, inherited or not, and your app works the same either way. You may suggest a parent, once, for
when the type is first made:

```js
uses: [{ type: "contact", suggested_parent: "person", label: "Contacts", why: "…", fields: { email, phones } }]
```

When the vault has no `contact` but has `person`, the report's `parent` says how your fields sit with `person`'s, how many
records it has, and which `setup` to offer first: `inherit`, or `standalone` when a rule of `person`'s would refuse what you
write, or when the parent is named by a domain and you aren't admin. The plan follows it. Under the parent, the one write
names the parent and only the fields it lacks, counting those the same plan adds to the parent. For the other one, answer `ask` with the person's choice instead of `true`:

```js
await ensure(session, declaration, async (plan, found) => {
  const choice = await showCard(plan, found.types[0].parent);   // "inherit", "standalone", or null for not now
  return choice && { contact: choice };                         // or plan(found, declaration, { setup: { contact: choice } })
});
```

The other choice can leave out other fields: `left_out` of the plan for that `setup` says which, so read it before the
person decides. Without a `person` in the vault the hint means nothing. Once the type is there it is the person's:
`parent` isn't reported, and no parent is ever changed. If the parent goes away, or comes to refuse, fill in or hold
otherwise what you write, while the person is reading, `ask` is called again with what is so now, so let your card be
shown more than once. It is called five times at most. A vault that keeps changing is left after a few tries, and the
report then says what is still so: a type `missing`, a field `undeclared`. If a key or an app reaches `person`, only
admin may put a type under it (`needs-admin`): offer `standalone`.

**Types your app brings** are named `<authority>/<name>`: your domain reversed, then a name in lower case, at most 128
characters (`natal.unforced.dev` brings `dev.unforced.natal/chart`). Vaults after 0.9.1 let only admin make or change
one, so with the write access an app has the plan has no step for it, and `left_out` says so. Records may carry the type
all the same, and its fields work undescribed.

**A declaration is refused** (`bad_declaration`, before any call) when a field sets anything but `type`, `cardinality`,
`description`, `target_types` and `fields`: `strict`, `required` and `unique` could make another app's write fail,
`indexed` and `default` bind records that aren't yours, and an `enum` warns about every value you didn't think of. So
are a name with a domain in `uses`, one without in `types`, a `#` before a name, two suggested parents for one type,
and, if you pass your manifest's `access` rows along, a use or a personal type that only one of the two names.

**Two apps at once.** Both sets of fields are there afterwards. If the other app got there while the person was
reading, what is still missing of what they agreed to is added, without asking again (but for a parent that changed,
above). A type to make is sent with `?if_exists=error`, so one the other app made a moment before is kept as it is; a
vault up to 0.9.1 doesn't know that word, and there the later write goes over the earlier. If both add the *same* field
in two shapes to a type that is there within the same few milliseconds, the last one stays and the other app's report
says `differs`.

**`session.reach()`**, in the core, says what the sign-in may do, from the granted scope and the access token:
`{ level, types, owner, applets }`. What nothing says is `"unknown"` or `null`. It is for your words; the vault decides.

## Threat model, briefly

- **No browser storage is safe from script on the app's own origin.** An XSS in the app can read the tokens wherever
  they are kept. This SDK keeps them in `localStorage` and does not pretend otherwise. What bounds the damage is the
  grant: today a whole vault at read and write (a vault of its own is the safe choice); later a slice of types and
  folders, checked by the vault on every request. Access tokens last 15 minutes; a replayed refresh token ends the
  family. History records every write as the app's key.
- **Mix-up between doors**: the SDK sends a code only to the token endpoint of the door it started at, and checks
  `state`. Today's hub sends no `iss` on the redirect yet (B10), so `iss` is checked only when present or promised.
- **The app holds no secret.** It is a public client; PKCE S256 is required by the door.

## Limits today

- **Each browser registers the app at each door** (again after an abandoned sign-in there); the registration lands
  `pending`, and the signed-in person's visit to the consent screen approves it, so consent is the only screen. Client ID Metadata Documents (slice 4) will replace registration; the SDK already
  uses the manifest URL as the client id when a door says `client_id_metadata_document_supported`.
- **Live updates filter by folder, not type**: a door on 0.9.1 or older announces the first record of a new type
  untyped (its name only in `tags`), so a `?type=` subscription there misses it. The SDK works with those doors too: it
  subscribes by folder (or to the whole vault) and filters by type itself.
- **Localhost**: `http://localhost` doors work from `http://localhost` pages; from an `https` page, Chromium and Firefox
  allow it and Safari may not. A door on the tailnet works only from a browser on the tailnet.
- **Offline**: changes wait in the outbox while the page is open and go out on the next sync, socket open or `online`
  event. There is no background sync when the page is closed, no merge of body text, no CRDT.

## Develop

```sh
bun test ./src          # unit tests (a fake door and vault)
bun run typecheck
bun run build           # dist/: one minified ES module per entry, and *.d.ts
bun run size            # what an app ships for each entry; CI runs it with --check, which fails over budget
```

A new entry goes in `scripts/entries.ts` and in `exports`. It imports the core from `./index.ts` only, so the built
entry shares the core's file (and its one `ConnectError`), and the core never imports it.

The end-to-end contracts, against a real hub and vault, are `contracts/suites/today/connect-sdk.test.ts` (from another
origin), `connect-live.test.ts` (what a live `remove` means) and `connect-schema.test.ts`.
