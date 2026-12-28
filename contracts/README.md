# contracts

Black-box tests that say what Parachute must do. They speak HTTP and MCP to running services, through the same
doors real clients use, and never import vault or hub code. Today they run against today's hub and vault, so they
guard every step of the move into this repo: a step lands only when they still pass.

## Run

Needs Bun 1.4 and git. From this folder:

```bash
bun install
bun run today        # start a throwaway hub + vault from the pinned commits, run suites/today, stop them
bun run v1           # the v1 contracts: decided behaviour that today's code lacks (marked failing)
bun run mutants      # break today's vault five ways and check the contracts catch each one
bun run selftest     # the harness's own safety checks (below)
bun run typecheck

bun run build:stock      # build today's code as a candidate (.cache/candidate-stock)
bun run candidate        # every suite against that candidate, in a sandbox (below)
bun run prism-compat     # Benjamin's compatibility suite against the candidate
bun run mutants:candidate  # mutants and flips on rebuilt candidates (--shard k/n: CI's share k of n)
```

`bun run today -- suites/today/notes.test.ts` runs one file. `--keep` keeps the temp home afterwards. The first
run clones the pinned vault and hub into `.cache/repos/` (set `PARACHUTE_REPOS` to use clones you already have).
A full `today` run takes about a minute; half of that is one contract waiting out a 30-second window.

## What runs, and where

`harness/services.ts` starts both services from the commits in [`pins.json`](pins.json):

- **hub** `53d327b`, started with its module supervisor off, so it can't spawn or re-port anything;
- **vault** `42fbf93`, started by the harness, registered with the hub through the temp home's `services.json`.

Both listen on 127.0.0.1, on random ports between 47000 and 49500, with `HOME` and `PARACHUTE_HOME` in a fresh temp
dir. The harness points every issuer setting at the throwaway hub, because today's code otherwise falls back to the
live hub on 1939 (the comments in `services.ts` say where). Test data is made up.

What keeps a run away from the live install, each held by a test in `harness/selftest/`:

- **Every request goes through one guard** (`harness/guard.ts`). Only the throwaway hub and vault may be called,
  the live ports 1939–1946 are refused even if registered, and redirects are returned instead of followed, so a
  bounced request can't carry a cookie, code or token anywhere else. The MCP client uses the same guard. A
  self-test fails if any file calls `fetch()` directly.
- **Cleanup always finishes.** `stopAll()` (what the signal handlers call) waits for any cleanup already under way.
  The services also preload `harness/watchdog.ts` and exit within half a second if the harness dies, even by
  SIGKILL. The next run deletes temp homes whose owner process is gone, but never homes kept with `--keep`, and
  never another user's.
- **A pinned run runs the pinned code.** A cached checkout with edited tracked files, untracked files or unexpected
  ignored files is refused. The only ignored files allowed are `node_modules/` and the hub's `packages/*/dist/`,
  which its install builds. Their bytes are hashed at install time and checked on every run. Every run prints what
  it ran, e.g. `[contracts] code: vault 42fbf93 (clean), hub 53d327b (clean)`. A deliberate run against other code
  (`VAULT_REPO_DIR` / `HUB_REPO_DIR`, which the mutants use) says `NOT PINNED`.
  Files hidden from `git status` (skip-worktree, assume-unchanged) are refused too. **Not checked:** the contents
  of `node_modules/`. Dependencies come from `bun install --frozen-lockfile` against each repo's lockfile, but a
  hand-edited file inside them would go unnoticed. Delete `.cache/repos` if in doubt; CI starts from a cache keyed
  on `pins.json`.

To run the contracts against something else (a build of this repo, a cloud deployment), write a services file in
the `Services` shape and run `CONTRACT_SERVICES=<file> bun test ./suites/today`.

## The candidate (v0.8)

The pinned run above helps the code under test: it writes `hub/run/hub.port` and `vault/config.yaml`, starts the hub
with its supervisor off and the vault by hand. That hides exactly the issuer, supervisor and process-model bugs v0.8
changes. So v0.8's suites run against **the candidate**: a built `parachute`, launched the way a user launches it.

- **A candidate** is a folder with `bin/parachute`, `bin/parachute-vault` and `CANDIDATE.json` (what it is, and a
  sha256 of every other file). `bun run build:core` builds this repo's workspace that way, with profile `v0.8`:
  the v0.8 bundle tree ([`release/`](../release/README.md)), which is what the tarball holds. `bin/parachute-core`
  and its two aliases, `runtime/bun` (the pinned Bun), `lib/` (the workspace with a production install from the
  root `bun.lock`, the embedding stack for its platform and the pinned embedding model), a `package.json` naming `@openparachute/core`, the notices and the
  entitlements. It also packs the tarball and `SHA256SUMS` into `.cache/dist/`. It is what `bun run candidate` and
  `prism-compat` run by default; CI runs them on the tarball unpacked again.
  Its `serve` runs the vault inside its own process (lane A2, `packages/cli/src/serve.ts`); `--process-model child`
  builds the fallback, where the hub starts the vault as a child, until the Nov 3 decision (PLAN §2.1).
  `bun run build:stock` builds today's hub and vault from `pins.json` into the same layout (profile `stock-0.7`);
  the suites that need the old programs (takeover, identity, rollback) find it in `.cache/candidate-stock`, or at
  `OLD_STOCK_DIR`.
- **`bun run candidate`** (`harness/run-candidate.ts`) refuses a candidate whose bytes don't match its manifest, or
  `CANDIDATE_SHA256` (CI passes the hash its build step produced). Then it starts a box: `parachute-vault create`, then
  `parachute serve` on a random port (with its vault inside, or supervised as a child on the child path). An admin pass is minted with the real CLI.
  It checks that every listening socket belongs to a process started from the candidate folder. It prints the hash,
  the source, the process model (as built and as seen) and any workaround, and hashes the candidate again after the
  run. The stock profile needs two workarounds, both fix 1, printed every run: it writes `hub/run/hub.port`, and it sets
  `PARACHUTE_HUB_JWKS_ORIGIN` (a hub-started vault otherwise looks for keys on :1939). A `v0.8` candidate may need none,
  and the core build needs none: fix 1's first half is in `packages/hub`.
- **The sandbox** (`harness/sandbox.ts`): every candidate run re-executes itself under `unshare` in its own network
  and PID namespace. Today's box puts its vault on :1940 whatever the hub's port, and a box like uni has its live
  vault there. Inside, only loopback exists, plus a dummy interface holding the default route. An nftables counter
  counts every packet that tries to leave (`outboundPackets()`). The guard still refuses 1939–1946. On Ubuntu 24.04
  runners, CI turns off AppArmor's unprivileged user-namespace restriction first.
- **On macOS** there are no namespaces. Only a GitHub runner may run a candidate there (`GITHUB_ACTIONS=true`), with
  `bun run candidate -- --no-box`, which starts no box: CI's `bundle-macos` workflow runs `embedded/bundle` and
  Benjamin's suite on the signed tree that way.
- **Suites that start the candidate themselves** (`embedded/`, `lifecycle/`) use `suites/candidate-lib.ts`:
  `newHome()`, `cli()`, `start()`, `listeners()`, `outboundPackets()`.

### Red today: `red()`

v0.8's contracts are written before the code, so most are red on today's code. `red(name, {reason, lane}, fn)`
(`suites/lib.ts`) wraps such a contract:
- it passes only while the body fails with an error matching `reason`;
- if the body passes, it fails with `now green`, and the lane that made it pass removes `red()` in the same PR;
- if the body fails for another reason, it fails too, so a broken setup can't pass as an expected failure;
- with `CONTRACT_RELEASE=1` it is a plain test, because release suites can't contain expected failures;
- `RED_SHOW=1` runs them plainly, to read why each fails.

Use `must(cond, "reason")` so the reason can be matched.

### Benjamin's suite

`bun run prism-compat` runs Prism's `scripts/parachute-compat/run.mjs` unchanged against the candidate, inside the
sandbox. It is fetched at the commit in `pins.json` and never copied here (it is his code, under his licence). It is
the Nov 9 gate: 0 FAIL from slice 1 on. Until then, each FAIL today's code gets is listed in
`prism-compat-expected.json` with its reason and lane. The run fails on any FAIL that isn't listed, and on any listed
one that now passes.

### Mutants and flips on the candidate

`bun run mutants:candidate` copies and installs the workspace once and builds the core candidate from it once. Each
mutant's candidate is that build with one file of `packages/vault`, `packages/hub` or `packages/cli` changed: a
hard-linked copy with only the changed file rewritten and the tree hashed afresh, which is byte for byte what a full
rebuild gives (every run checks one mutant of each kind of edit against a full rebuild, and that the shared build is unchanged at the
end). It requires the named contracts to go red
(`harness/mutants.ts`). A mutant whose suite is a door contract (`suites/door/…`) runs through `bun run doors` on
that candidate as a box. **Flips** go the other way: a small fix to today's code that must turn
named `red()` contracts "now green". A contract that is red today and green under the fix has a red/green proof
that it tests the fix. When the real fix lands, its flip becomes mutants that put each bug back.

## Doors: one suite, every way of running Parachute

Parachute runs as a box (this repo), as Parachute Cloud (parachute-cloud: two Cloudflare workers) and as a personal
door (cloud's two workers on someone's own Cloudflare account, one owner). An app that holds a vault's address and a
credential must not be able to tell which one it is talking to. `suites/door/` is that promise as a test: the same
files run against each door, and then the doors are compared with each other.

```bash
bun run build:core
bun run doors                                    # the box alone
CLOUD_REPO=<parachute-cloud checkout> bun run doors -- --doors box,cloud
PERSONAL_REPO=<a checkout with deploy/personal> bun run doors -- --doors box,personal
bun run doors -- --doors box --check-golden      # CI here: the box must match its kept file in suites/door/golden
bun run doors -- --doors cloud --with-golden box-0.8   # CI in parachute-cloud: its door against the kept box
bun run doors -- --remote door.json              # a deployed door (below)
bun run moves                                    # a made-up vault through all three doors, every direction
```

- **The contracts are door-blind.** They read a door file (kind, release, where the issuer and the vault answer,
  how this run is signed in) and speak HTTP and MCP. Getting the first sign-in is the one step that differs between
  doors on purpose, so it happens in `harness/doors/` (a box's login form; cloud's sign-up; a personal door's owner
  key over NIP-98). Everything after it goes through the account door, which every door has.
- **Everything local runs in the sandbox**, on one private loopback: the built box and both workers of each cloud
  checkout (`wrangler dev`, with the always-remote Workers AI binding taken out of the config it runs from). Nothing
  reaches the network. A cloud checkout needs its dependencies installed and its engine pin materialised.
- **Two checks.** Each contract passes on each door. And each run records a *fingerprint*: what an app could
  branch on without any contract noticing. That is every MCP tool, its input schema and its words, the discovery
  documents, the status, error code and hint of each refusal, the keys and value types of each reply, the exported
  files of a fixed made-up note. `harness/doors/compare.ts` compares doors on the same release line fact by fact.
- **A difference passes only if `suites/door/deliberate.json` names it**, with why, who decides, and how it ends
  (`decided` on `deliberate`; `review_by` ISO date on `drift`). Before the suites run, `suites/door/_probes.ts` asks
  each door directly what it serves (`has/<id>`). An entry that excuses nothing — or whose `lacks` door now probes
  `has/<id>: true` — fails the run as stale, so the list can't outlive the differences. A contract skips itself only
  through a live probe (`lacks(id)`). `bun run doors:expired` (or `--fail-expired`) fails on a `drift` entry past its
  `review_by` date; CI runs it nightly, never on a pull request or a manual run.
- **Across repos**, the box's fingerprint is kept in `suites/door/golden/`, one file per release line. CI here builds
  the box from this branch and fails when it no longer matches its file (`box-0.9.jsonl` on `next`; after a meant
  change, `bun run doors:keep box-0.9` and commit the diff). parachute-cloud's CI runs its own door from its pin of
  this folder and compares with the kept box of the release it runs (`box-0.8.jsonl` while cloud is on 0.8; that
  file was kept from `next` at 53f956f plus this suite's one fix to the box, the last 0.8 on `next`, and is checked
  again by building `release/0.8`: `CANDIDATE_DIR=<that build> bun run doors -- --doors box --check-golden`). A cloud checkout
  pinned to a 0.9 engine (`PARACHUTE_CORE_VERSION` 0.9.x in its `scripts/core-source.env`) runs as `cloud-0.9.1`
  against `box-0.9.1.jsonl`, with a made-up owner key linked to its account at `/account/pubkeys`.
  Neither repo builds the other's door.
- **A deployed door** is run from a door file written by hand (`kind`, `label`, `release`, `issuer`, `vaultOrigin`,
  `accountMcp` (left out: `<issuer>/account/mcp` on a box, `<issuer>/mcp` otherwise), `signIn: {how: "nostr", secretKeyFile}`), with `DOOR_REMOTE_HOSTS` naming its hosts. The run makes two vaults of
  its own there and removes them. A `parachute.computer` host is always refused: these contracts create and delete
  vaults.

Results go to `DOOR_RESULTS` (default `.cache/doors`): `MATRIX.md` (every contract on every door), `COMPARE.md`
(every difference and its verdict), and per door the output, the junit file and the fingerprint.

`bun run moves` (`harness/doors/moves.ts`) is the same idea for moving a vault: [`tools/move`](../tools/move/README.md)
run as a person would run it, a made-up vault through box, cloud and a personal door in all six directions, each
arrival checked by digest, then the refusals (a taken name, a changed target, a source written to before it is
deleted, a note the export format can't carry).

| File | What it holds |
|---|---|
| `door/rest.test.ts` | Notes over REST: exact round trip, unique paths, 428/409 on updates, field merge, batches that keep nothing when half bad, paging by offset and by cursor, who may do what, CORS for a browser app, what a vault says about itself. |
| `door/write-shape.test.ts` | A wrong-shaped write is a 400 that names the field and stores nothing: `tags`, `types` and `fields` that aren't what they should be, a plain list of `tags` on a PATCH (it takes `{add, remove}`; an upsert takes a list), a type's `fields`; and the token mint refuses `scoped_tags`. |
| `door/types.test.ts` | Types: declare and read back, strict and loose fields, find by typed field with every operator, rename and delete. |
| `door/links.test.ts` | Wikilinks both ways, typed links and find-path, search that forgets, versions and restore, what an admin can list and forget. |
| `door/mcp.test.ts` | The cold 401 and both discovery addresses; per level, every tool with its schema and words; a write, a read and the refusals through the official SDK; the root `/mcp`. |
| `door/account-door.test.ts` | 0.9.1, the account door (`door().accountMcp`): tool names, schemas, words, hints and connect brief across read, write and admin via `accountSession`; refusals (unknown tool, write without vault, uncovered vault, read calling write); plain account credential fact; and the end-to-end AI client OAuth connect path (cold 401 → PRM → AS metadata → DCR → consent → token → MCP initialize, `tools/list`, and write). |
| `door/connect.test.ts` | Discovery, registration, PKCE, the token and its claims, refresh rotation and replay, read-only and admin approvals, revoke, the published keys; the account door (credential, list, mint, make and remove a vault). |
| `door/files.test.ts` | Upload, attach, byte-equal download, a ranged read, refused active content, tickets over MCP, `read-attachment` (an image block; a text window, which also goes out as `structuredContent`), `add-attachment` (a file in the call: a wrong digest or size, too large or no record refused, then the same bytes back). |
| `door/exit.test.ts` | The export: every note, type and file; the bytes of a fixed made-up note are compared across doors (a box's come from its own command). |
| `door/records.test.ts`, `door/keys.test.ts` | 0.9 doors: the record door over MCP and REST. 0.9.1 doors: the owner's key (NIP-98), named app keys that stop when revoked; on a box, a browser session alone can't link another key, and a key already linked can approve it. |
| `door/live-patch.test.ts`, `door/live-type.test.ts` | 0.9 doors, the live socket: a PATCH that takes a record out of what a socket watches sends `remove`; `?type=` hears the record that makes a type, typed, and nothing of another type or outside a key's scope. |
| `door/guest-shape.test.ts` | 0.9 doors: a planted type name, field name or vault description reaches the connect-time brief as plain words on one line, cut short. The brief says whose words count (the vault's skills and description are its owner's instructions; other record text and names are data), and the owner's skill is listed as instructions for a reader and a writer. Where a vault is shared by email (Cloud): a member adds records and uses the vault's types, and may not set the description, define a type, add a field, make a tag a type, or add, change or unmake a skill; the owner's own write connection still can. `door/sharing.test.ts` holds the same for a box's member. |
| `door/multivault.test.ts` | 0.9.1, the one multi-vault door: a key covering several vaults, each at its own level, through the account door. It sees only its vaults, writes only where it holds write and must name the vault, its writes are stamped with its name, queries fan out at read, the writer's tool list stays within 4,000 tokens, it opens no vault directly and stops when revoked. The account door's consent per vault (none / read / write), with a level above write or an unknown vault refused. |
| `door/nudge.test.ts`, `door/annotations.test.ts` | 0.9.1: the five note-named tools add the refresh nudge; a reply whose JSON has a top-level `content` key (ChatGPT reads it as `{}`) also goes out as `structuredContent`, the nudge inside; the read sentence per level. Every tool carries MCP annotations, honest for what the connection can do with it (vault-info changes the vault for an admin only, attachment-url for a writer), at the vault and the account door. |

### 0.9.2: the dial works (`suites/v092/`)

Door contracts for ROADMAP 0.9.2, written before the code, one file per roadmap row. They use the door suite's
client (`door/_door.ts`) and run on the box with `bun run doors -- --doors box suites/v092` (CI's `doors` job runs
them on a second box from the same build, after the door suite). Each is `red()` with the reason it fails today; the lane that makes one pass removes its
`red()` in the same pull request. They record no fingerprint, so the kept box fingerprint doesn't move. Wire shapes
not yet decided are written at the top of each file, marked proposed.

| File | What it holds |
|---|---|
| `v092/query.test.ts` | Filter and sort any field: every operator on a field that isn't indexed gives its indexed twin's rows, with a warning that it scanned (REST and MCP); a field no type declares; a word that is only in a field value is found by search (REST and MCP), ranks below a title or body hit, is searchable at once after a field-only edit and not by its old value, and a list, number or nested value is searchable by its text. `safety/search-fields.test.ts` adds the tag-scoped side. |
| `v092/schema-change.test.ts` | A retype that would strand records is refused and says how many; a dry-run migrate over REST (admin) and MCP says what would change and writes nothing. |
| `v092/field-types.test.ts` | A record with two types is checked against both; `doctor` reports a field holding two data types, declared or not. |
| `v092/teaching.test.ts` | The nearest existing name on a new type or field (a warning); `vault-info`'s tag map capped (700 types fit in about 4,000 tokens); manage-types' own schema names `reference`, `required`, `strict`, `cardinality`; search says it needs every word. |
| `v092/doctor.test.ts` | `doctor` finds a field that names records but isn't a declared reference, and names one letter apart; it counts indexed fields against 88, and the 89th is refused with what to prune. |

### 0.9.3: hybrid search (`suites/v093/`)

Door contracts for 0.9.3, built red-first like v092's. `v093/hybrid.test.ts` is run twice on a box from the same build,
because meaning search is opt-in and a box has it only when switched on: `bun run doors -- --doors box --embeddings
suites/v093` (the bundled embedding model on the box; nothing faked) and `bun run doors -- --doors box suites/v093`
(no embedding provider, the default). Each run first checks which mode it is in. `--embeddings` makes the runner
start the box with `EMBEDDINGS_ENABLED=true`; a suite sees it as `DOOR_EMBEDDINGS=on`.

| File | What it holds |
|---|---|
| `v093/hybrid.test.ts` | `search_mode: "hybrid"` finds a plain-words question that literal search misses, with `matched_by: ["meaning"]`, and puts a rare exact word first with `"keyword"`; with no provider it answers by keyword alone with a `semantic_unavailable` warning; a tag-scoped pass (minted by attenuation over the hub's HTTP mint, so box only) gets a full page of in-scope notes through either arm, plain meaning search included, with nothing out of scope in the reply and the same answer whether or not hidden notes exist; REST (`/api/notes`, `/api/records`) answers the same ids as MCP; `auto` is on by default: a 4+ word question with no `search_mode` is answered by hybrid with `search_auto` (also for a tag-scoped pass); 1–3 word searches, `search_mode: "literal"` and a search with `sort` are byte-identical to literal; a call's `search_mode` beats the vault's `search.auto_hybrid`, which an admin sets over `PATCH /api/vault` (true, false, null) and only an admin reads. |
| `v093/search-marks.test.ts` | A search row says more than its rank, on REST and MCP: a record another one links to with `supersedes` carries `superseded_by` (id and path), the page's order doesn't change, and a tag-scoped pass is told only of replacements it can see. With embeddings: a hit found by meaning carries `similarity`, the same from meaning search and hybrid, and an invoice number that is only in a record's name is found by meaning. |
| `v093/hidden-types.test.ts` | A type the person hides: the connect-time brief names it with its count in one line and never holds its folder up as an example, and tells a tag-scoped key of no type outside its tags. With embeddings: a plain meaning search leaves its records out and `type` / `exclude_type` hold, the same on REST and MCP; naming it says its records have no vectors (`hidden_type_no_vectors`); shown again, they are found by meaning. |
| `v093/batch-erase.test.ts` | `POST /api/records/delete` deletes up to 500 or, if one name isn't found, none; erasing their history needs admin; a tag-scoped key can't name a record outside its tags. `POST /api/vault/tidy` needs admin, and the vault answers as before after it. That erased text is out of the file's bytes is checked in `packages/vault/src/batch-erase-tidy.test.ts`. |

`suites/bench/query-092.bench.ts` is the 0.9.2 bench, not a contract: made-up records at `BENCH_N` on the box, every
operator, search, a type PUT and a retype, timed (`BENCH_N=94000 bun run doors -- --doors box suites/bench/query-092.bench.ts`).

## The contracts

| File | What it holds |
|---|---|
| `today/notes.test.ts` | Notes keep their body, fields, tags and path exactly. Paths are unique. An update must name the version it saw: blind writes get 428 and stale ones 409, never a silent merge. Fields merge, `null` removes. Deletes are complete. No token, no notes. |
| `today/tags.test.ts` | Types are tags with fields. Strict fields refuse bad values on create and update, including adding the type later. Loose fields accept but warn. Notes can be listed by tag (all, any) and found by a typed field. Two types that disagree about a shared field are refused. |
| `today/links-search-history.test.ts` | `[[wikilinks]]` become links both ends see. A link to a missing note resolves when the note is made, and goes away when the text does. The neighbourhood is followed two steps out. Search finds by body and forgets old words and deleted notes. Every change keeps the version before it, readable and restorable, with who made it. |
| `today/access.test.ts` | **Property tests** (fast-check). Random populations of notes with random tags. Every tag-scoped pass must see exactly the notes under its tags on list, search, get, history, links and MCP, never learn hidden tags, and never see less than a narrower pass ("only adds up", for today's passes). Scoped writers can't touch or create outside their scope; read passes can't write. A failure prints its seed; `FC_SEED=<n>` replays it, `FC_RUNS=<n>` runs more. |
| `today/consumer-connector.test.ts` | **The consumer connector**, end to end, as a consumer AI app does it: MCP 401 → protected-resource metadata → server metadata → dynamic registration → sign in and consent → PKCE code → token. Then it writes, searches, reads and updates over MCP with the official SDK. It refreshes the token, and checks that replaying a used refresh token after the 30-second retry window ends the session. A read-only approval can't write. A forged token gets 401. |
| `today/connect-sdk.test.ts` | **Sign in with Parachute from another origin**: `@openparachute/connect` driven as a static web app uses it, with a browser's CORS rules applied to every call. Discovery, registration, consent, PKCE and the token; records created (a retry is the same record), updated (a merge, or the app decides a clash, which holds when the network goes before it is written; its tags too, which leave its type alone) and deleted; live changes over the socket and catch-up after time away; ending the app's access closes the socket and clears its tokens. Candidate only. |
| `today/connect-live.test.ts` | **What a live `remove` means to `@openparachute/connect`**: the vault sends one for every changed record outside the folder a line watches, so a change in one folder doesn't take the record from the app's list of another; a record that moves, loses its type or is deleted does leave. Candidate only. |
| `today/connect-schema.test.ts` | **What an app may ask of a vault's types** (`@openparachute/connect/schema`): looking writes nothing; adding, once agreed, adds only the fields a type lacks and leaves every other field and record as it was; a field whose name another type has for something else is left out, and the plan says so; a new type goes under its suggested parent or on its own, as the person says, who is asked again (five times at most) if that parent came to refuse what the app writes; a key limited to types isn't told a type hidden from it is missing; `unique` and a default are reported; a key limited to types can look and can't add; only admin makes a type the app brings; two apps adding to one type at once both get their fields; a type or a field another app makes just before the write arrives is kept as made; a step that adds fields can't change a type's parent. Candidate only. |
| `compat/prism.test.ts` | **What Prism relies on**, from its code: passes as it mints them, its JWT check, REST shapes and 409/428s, tag-schema rights, MCP tools per scope against its allowlists, revocation. The REST part runs once on `/api/notes` and once on `/api/records` (`compat/_prefix.ts`: record words sent and read back at the test's edge, the record door's promises checked on each answer), and both must answer alike. Green today; must stay green. Candidate only. |
| `compat/uni.test.ts` | **One probe per client of uni's box** (`uni-writers.json`: call shapes only), NIP-98 in both shapes, single-use events and tickets, one process per `vault.db`, config files unchanged across a restart. The REST clients run once per prefix (`/api/notes`, `/api/records`) with equal results. Green today. Candidate only. |
| `compat/transcribe-honest.test.ts` | **Asked to transcribe, a vault that can't says so at once** (T-701 B12): on a vault whose info says transcription is off, a REST attach and a ticket upload with `transcribe: true` come back `failed` with `missing_provider` or `engine_broken`, and the note no longer reads "Transcript pending"; asking to retry it is refused with `409` (T-701 P1-9), not "queued". Box only for now (the cloud twin is a follow-up). Candidate only. |
| `compat/types-rest.test.ts` | **The record door over REST** (0.9.1): Prism's probe, `?type=`, `/api/types` and `/api/types/<name>` against MCP `list-types`, type writes (write may define a new type, `compat/types-write-rest.test.ts`), a user type's name in `tags` auto-filed into `types` with a `type_in_tags` warning and a built-in or reserved name refused (REST and MCP), old and new words together refused after auth, the `Deprecation` header on every `/api/notes` answer, and the usage counts. Candidate only. |
| `compat/type-inheritance.test.ts` | **A subtype keeps its parent's rules**: its first record doesn't loosen them, nor does a parent filled later by a rename or a record, a rule it drops is named in `schema_conflict`, `unique` counts the whole family (old duplicates stay editable), a `default` passes down, an applet that opens the parent opens it, taking a parent off a type or merging one away needs admin, and on a record with both types the subtype decides whatever the order. |
| `compat/types-write-rest.test.ts` | **Owner write evolves types over REST** (T-476, T-581): with a write pass and no tag scope, `/api/types/*` creates and updates types, sets parents, renames, merges, migrates, retypes a field when every value converts, drops an enum value no record holds and deletes an empty type, as `manage-types`; a non-empty delete, a lossy retype, `relationships`, `replace_fields`, `_default` and `?force=true` past a key, `private_tags` or the published tag stay admin; `/api/tags/*` stays admin (Prism). Candidate only. |
| `compat/namespaced-types.test.ts` | **A type named `<authority>/<name>`** (`dev.example.app/thing`, `computer.parachute/contact`) reads, takes records, opens in an applet, and survives an export and an import; a key held to `dev.example.app` reaches everything under it and nothing else, and a conformance check by it counts no record out of its reach; a read key refused such a change is told it takes admin; only admin makes, changes, promotes, renames or deletes one, or puts a type under one, merges into one, renames onto one, or renames or merges away its parent; putting under, merging into and renaming onto are admin's also for a type a grant in force names; `doctor` lists each type whose first part has a dot. REST and MCP. Candidate only. |
| `safety/*.test.ts` | **Fixes 2, 5–8, 13–15** (PLAN §5): loopback by default, `/view` scope, scoped writes attach or detach no tag the pass can't read and can't publish (REST and MCP), every reference resolves among the notes the caller may read, deletes only to subscribers who could see the note, search answers that don't depend on hidden notes, a mint never widens, unknown permission keys refused. Fixes 5–8 and 13–15 are green on the core build (lane F, in `packages/vault` and `packages/hub`) and red on the stock build (`CANDIDATE_DIR=.cache/candidate-stock`); loopback (fix 2) is green too since lane C. They stay here, not in `today/`, because `today/` runs against the pinned stock code. |
| `safety/search-transcripts.test.ts` | **A record is found by the words of its recording** (T-701 C8). A transcript written to an audio attachment (`PUT .../attachments/{id}/transcript`) is searchable at once in the `transcripts` column, a rewrite replaces the words, removing the attachment removes them, and a tag-scoped pass (REST and MCP) finds a visible memo by its transcript word but never one outside its tags. Most searches name the `transcripts` column (advanced mode), since the write-back also puts the words into the memo's body; one plain search (REST and MCP) runs after the body is typed over. Red on core before C8: the plain search misses the memo, and the column searches are refused there (no such column). |
| `safety/bare-equality.test.ts`, `safety/since.test.ts`, `safety/export-roundtrip.test.ts` | **Three things that returned a wrong answer with no error** (T-395). A bare filter finds a stored boolean or number (`{done: true}`, `?meta[done]=true`), and a string filter still means the string. `since` on MCP `query-notes` finds notes edited since then, and `date_from` still means `created_at`. Export then import gives equal digests when a list item holds a colon, and an export written before the fix restores right. Here because the pinned stock code has all three bugs. |
| `safety/forget.test.ts` | **Deleting can forget** (T-412). `DELETE /notes/:id?erase_history=true` and MCP `delete-note` with `erase_history` (and `ids`) delete a note and every version of it, need admin, and delete nothing when a list names a missing note; `GET /history/deleted` lists what plain deletes left, for an unscoped pass with write (admin until T-476; read is refused). A plain delete still keeps its tombstone. Here because the pinned stock code has none of it. The wake and path-index fixes of the same task are pinned by engine tests (`packages/vault/core/src/row-costs.test.ts`) and by cloud's billed-row test, since rows read aren't visible at the door. |
| `door/folder-keys.test.ts` | **Folders on door grants, at the door**: which folders a key may name, the grant and `needs`, `grant.paths`, the live socket, and the consent page's folders, unticked or all. |
| `safety/folder-scope.test.ts` | **A key held to folders sees and changes nothing outside them** (unified scoping slice 2). One key held to a type in one folder, beside the same type elsewhere, with no path and in look-alike folders: list, by id, by path, search, links, counts, conformance, history, files, MCP and writes answer as if the rest weren't there, and a refused create or move says the same whether the path is taken or free. |
| `safety/link-rewrites.test.ts` | **Links stay their writer's when the vault rewrites them.** After a rename, a restore or `links.point`, a link a scoped key wrote, or whose words its rename changed, never points at a record that key can't see. `links.point` escapes the pipe in a table and writes nothing where its link would go to another record; `links.remove` leaves samples in code. |
| `safety/revoke-grant.test.ts` | **Revoking a token ends the consent behind it** (T-476). An app that approved read+write, then got read alone without a page, revokes its read+write token (RFC 7009): its next ask for read+write shows the consent page, read alone stays silent while its read token lives. Revoking the only token (by its access token) brings the page back for read; revoking it again after a fresh approval takes nothing away; another app's revoke changes nothing. Here because the pinned stock hub keeps the consent; not a door contract, as cloud's identity worker doesn't do this yet. |
| `safety/import-confine.test.ts` | **Import reads only the repo it was given** (T-419, audit L3-02). `POST /.parachute/mirror/import` refuses a local path, `file://`, `http://`, `git://`, `ext::` and a leading `-` with 400, and still takes https and ssh; a cloned repo's symlinks (a note, a folder, a sidecar, a schema, an attachment) don't bring a server file into the vault. The https remote is honest without the network: the box's own git config (`url.<repo>.insteadOf`, in the throwaway box's HOME) points one made-up https URL at a local repo. Here because the pinned stock code has both bugs. |
| `embedded/*.test.ts` | **Embedded mode for Prism** (PLAN §3): serve, issuer (fix 1), JSON outputs, newer data (fix 4), modes (fix 3), bootstrap, refusals, ready and stop, offline (outbound trap), rollback to stock, hostile local callers. Green since lane C: serve, issuer, refusals, ready-stop (its "nothing outside the home" case with lane D's bundle), hostile-local. Rollback is green too (lane C stopped the embedded vault rewriting services.json). Green since lane E: bootstrap (Prism's installer with no password, Prism's suite with `--username --password-file`, idempotent), and the embedded cases of json, modes and offline; every embedded contract now sets its home up with `bootstrap --embedded` (`embeddedHome()`). |
| `embedded/bundle.test.ts` | **The bundle as shipped** (PLAN §3 "The bundle", "Signing"): the tarball's layout; its own pinned Bun with no Bun on PATH; the tarball and `SHA256SUMS` against the tree; the embedding stack and its pinned model, no dev tools, native code only for the platform; notices for every package and the source commit; a run from a path with a space (argon2 sign-in, admin page, a write and a read); on macOS, every Mach-O signed ad hoc with the hardened runtime and only `runtime/bun` entitled (allow-jit). Green from lane D. |
| `embedded/embeddings.test.ts` | **Semantic search from a fresh install** (T-418): with it turned on and no network, a note written gets an embedding from the bundled model and a semantic search finds it; `/health` and the vault's info say `ready`. The bundle without `@huggingface/transformers` (what 0.8.0-pre.1 shipped) says `failing` on `/health` and names why in the vault's info, before any note is written. With an outside server (`EMBEDDING_API_URL`) that is down, `/health` never says `ready`: it says `failing`, then `ready` by itself once the server answers. `harness/npm-package.ts` checks the same embedding from a fresh `npm i -g` and `bun add -g`. |
| `embedded/transcription-status.test.ts` | **`transcription status` says what the running box says** (T-701 P1-8): a served box's `/health` carries its live transcription state (`unavailable` in the sandbox, which has no engine), and `parachute vault transcription status` finds the box from `run/ready.json` and reports that state, naming the box; once the box stops it falls back to the files on disk. |
| `lifecycle/shutdown.test.ts` | **One shutdown coordinator** (PLAN §2.2, §7.4): every stop path keeps acknowledged writes, checkpoints the WAL, closes every port and removes its run files. |
| `lifecycle/takeover.test.ts` | **First-run takeover** (PLAN §8.0): on a machine with the old 0.7 programs installed as `bun add -g` lays them out and a fake `systemctl`: detect, dry run, `serve` refusing with exit 7, backup with a sha256 manifest, refuse while an old process holds the data (exit 7), pause only the old units that are on, same data and old passes under core, a takeover from the old box's shell, rollback with writes kept. Green since lane E. |
| `lifecycle/takeover-launchd.test.ts` | **Takeover on a Mac** (T-472): the same machine with a fake `launchctl` (an outside system; it runs each agent's plist for real) instead of systemd units, the old hub as `computer.parachute.hub` and a tunnel `computer.parachute.cloudflared.vault-tunnel`: the dry run names only the hub's agent, `serve` refuses naming it, takeover unloads it and moves its plist aside and runs `computer.parachute.core` on the same notes, rollback puts the plist back and loads it, the tunnel is never touched; an old agent that isn't running and whose plist doesn't say its home is refused. Never run against a real launchd. |
| `lifecycle/probe.test.ts` | **A box probe** (audit L6-03): `parachute probe` on a healthy vault prints one ok line with timings and exits 0; a vault whose database can't open (while the hub's `/health` stays green), a vault the box doesn't have, a pass for another vault, a missing canary note and a closed port each exit 1 naming the step; a pass given as an argument is refused (exit 2). The line holds no note content and no pass, and the probe touches no home. |
| `lifecycle/narrowed-app.test.ts` | **An app held to types at consent never widens** (BYOP slice 1): what is stored beside its refresh token reaches the next token unread, and the vault refuses what it doesn't know; the page is always shown, and showing it files nothing; after a rollback to the real 0.9.1 (`bun run build:rollback`, pins.json `rollback_core`) that hub can't refresh the app, redeem its code or skip its page, while an app never held still refreshes; forward again, the app is as it was. |
| `lifecycle/box-backup.test.ts` | **The home's nightly backup** (T-700 F6, the backup half of box-backup-restore): `parachute backup now` backs up hub.db, each vault.db (VACUUM INTO) and the settings into `.parachute-backups` beside the home, with a version 2 manifest, folders 0700 and files 0600; a folder inside the home is refused; the vault's old `backup` runs the same backup; `status` says `never`, then `same-disk`, then `off`; `parachute serve` backs a never-backed-up home up at its start in a child, and a vault admin's `/api/health` reports it while a reader's and the open `/health` don't. **The restore half**: `parachute backup verify` fails a snapshot with one database byte flipped or an attachment file tampered with; `parachute restore` lists the snapshots; `restore <snapshot>` refuses (exit 7) while `serve` runs, and once stopped puts the whole home back carrying a token revoked after the snapshot and exporting the notes changed since, with the live home moved aside; `--vault <name> --as <new>` adds one vault beside the live one while `serve` runs, and serve answers for it; `restore <export.tar> --as <new>` imports a portable export into a new vault. A vault whose `vault.db` is gone answers 503 with the way back, as `status` and `doctor` give it: the vault beside the others, or the whole home where vaults share `ASSETS_DIR` and the first is refused. |
| `lifecycle/identity.test.ts` | **The new name** (PLAN §2.5; the command `parachute`, Aaron 10-27): `@openparachute/core`, bins `parachute` and `parachute-core`, with `parachute-vault` inside the folder only; the vault serve starts is core's own even with the old one first on PATH (green on the core build); installing it with `parachute install --prefix` links `parachute` and `parachute-core`, leaves the old global packages byte-identical, and names `parachute-core` when the old hub's `parachute` comes first on PATH (green from lanes D and R). |
| `v1/sharing.test.ts` | Grants (who × what × how much). A pass alone grants nothing. Grants add up. Private notes are the exception inside a shared page. Revoking takes effect at once. |
| `v1/connector-attribution.test.ts` | When an app writes for a person, the note names both. |
| `door-v1/*.test.ts` | **1.0 grants, as door contracts** (decided, not built; [`docs/SPEC-1.0-grants.md`](../docs/SPEC-1.0-grants.md)). An owner-signed grant opens named types and verbs to one key; expiry and a signed revoke; members, agents, applets and services; the link statement; what a narrow grant must never learn; what the export carries. Each is `red()` and runs on any door: `bun run doors -- --doors box,personal suites/door-v1`. See [`suites/door-v1/README.md`](suites/door-v1/README.md). |

### today and v1

- **`today`** contracts must pass against the pins. CI runs them on every push and pull request.
- **`door-v1`** is the same idea for behaviour that has to be shown on more than one door: door contracts wrapped
  in `red()`, run by the door harness. CI runs them on the box.
- **`v1`** contracts describe behaviour Aaron has decided for v1 that today's code lacks. They are `test.failing`:
  green while the behaviour is missing, red the day it works. That red is the signal to move the test to
  `today/` in its own pull request. `V1_SHOW=1 bun run v1` shows why each fails today. Each v1 file also has a
  plain test that its setup works, so a broken setup can't pass as an "expected failure".

### Mutants

`harness/mutate.ts` proves the suite can fail. For each mutant it checks the pinned vault out into a temp git
worktree, applies a one-line bug, runs the contract file that should catch it, and requires red. These are the five
bugs:

1. a scoped pass treated as unscoped;
2. untagged notes shown to everyone;
3. history switched off;
4. a stale write that wins;
5. a wrong MCP resource URL in discovery.

CI runs them after the main job. Add a mutant whenever you add a contract that guards something new.

## Bumping the pins

Change `pins.json` in its own pull request, run `bun run today` and `bun run mutants`, and paste the summary lines
into the pull request. If a contract now fails, that's a change in behaviour: either the new code is wrong, or the
contract changes, and that's a decision for Aaron or Benjamin, not a quiet edit.
