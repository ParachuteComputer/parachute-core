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
    the vault's 409 `id_conflict` is answered by reading the id back, and it counts as the app's own only if it reads.
  - `update` sends only what changed, with `if_updated_at`, never `force`. On 409 `conflict` it reads the record again:
    changes to different fields are both kept; where both sides changed the same field, `onConflict` decides. By
    default the vault's value wins and `update` returns the local value as `rejected`.
  - `sync` loads what changed since the newest change seen (`meta[updated_at][gte]`, paged by cursor), then lists
    the ids still there and drops the rest: the vault has no scoped "deleted since" feed yet (B7). A record moved out
    of the folder is dropped the same way.
  - Live: `<vault>/api/subscribe`, authenticated by its first frame, re-authenticated before the token expires.
- **Ends cleanly**: a 401 `grant_ended`, a refused refresh, or a socket closed 4401 whose refresh is refused clears
  the tokens and calls `onEnded` once. A sign-in made in another tab ends this tab's session without touching that
  one; `resume()` then returns a session for it. Signing in again as the same person keeps the session. The cache
  stays readable; writes throw `EndedError`. `signOut()` revokes the refresh token at the door (RFC 7009) and
  clears the cache unless `{ keepCache: true }` or a newer session of the same sign-in still uses it.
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
origin) and `connect-schema.test.ts`.
