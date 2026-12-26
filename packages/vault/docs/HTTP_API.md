# Parachute Vault HTTP API

A flat reference for the Parachute Vault REST surface. Intended for humans
*and* agents building tools that read or write a vault over HTTP.

All endpoints serve JSON. Every per-vault resource lives under a vault-scoped
root:

- `/vault/{name}/api/...` — the REST surface for one vault (`/api/records` is the record door
  from 0.9.1; `/api/notes` is its deprecated alias through 0.9, see "Records" below)
- `/vault/{name}/mcp[/*]` — the MCP endpoint (not covered here; see
  `core/src/mcp.ts`)
- `/vault/{name}/.well-known/oauth-{protected-resource,authorization-server}`
  — OAuth discovery; both documents forward to the hub as the authorization
  server. See [`docs/auth-model.md`](./auth-model.md). (The matching
  `/vault/{name}/oauth/{register,authorize,token}` endpoints were retired
  in vault 0.4.x — workstream E — and now return `410 Gone`. Hub is the
  issuer; install it to drive the OAuth flow.)
- `/vault/{name}/view/{idOrPath}` — auth-aware HTML rendering of published
  notes.

A fresh install creates a vault named `default`, so `/vault/default/api/...`
is the baseline URL for single-vault deployments. There is no unscoped
`/api/...` fallback — a request must name the vault it targets. Examples
below assume `default` for brevity.

> **URL change.** Prior to vault 0.4.x, the API also accepted
> `/api/...` (unscoped) and `/vaults/{name}/api/...` (plural). Both shapes
> have been removed; clients must re-authenticate and point at the
> `/vault/{name}/...` (singular) URLs.

## Quick start — render a graph in 5 lines

```js
// Fetch every note + every link as one payload, shape it for a force layout.
const res = await fetch("http://localhost:1940/vault/default/api/notes?format=graph&include_links=true", {
  headers: { Authorization: `Bearer ${apiKey}` },
});
const { nodes, edges } = await res.json();
// nodes: { id, path, tags }[]
// edges: { source, target, relationship }[]
// Hand this to d3-force, cytoscape, sigma.js, etc.
```

That's the whole happy path. Everything else in this doc is detail.

## Conventions

- **Response payloads are camelCase**: `createdAt`, `sourceId`, `mimeType`,
  `totalNotes`.
- **Request bodies are mixed**: top-level keys mostly use snake_case
  (`if_missing`, `if_updated_at`, `include_content`) for parity with the MCP
  tool surface, but a few legacy fields (`createdAt`, `mimeType`) accept
  both. When in doubt, snake_case is the contract.
- **Query params are snake_case**: `?include_content=true`, `?tag_match=any`,
  `?path_prefix=Projects`. This matches the MCP tool-arg convention, so one
  concept ports cleanly between HTTP and MCP.
- **Timestamps are ISO-8601** UTC strings (e.g. `2026-04-07T15:30:00.000Z`).
- **No envelope**. Successful responses are the data itself (`{...}` or
  `[...]`), not wrapped in `{data: ...}`. Errors use a structured shape with
  at least `error` (a short code) and `message` (human-readable text). Many
  4xx responses additionally carry `error_type` (snake_case canonical name)
  and context fields (`path`, `note_id`, `current_updated_at`, …).
- **CORS**: every endpoint sends `Access-Control-Allow-Origin: *` so static
  sites on any origin can call the API. Writes still require a valid token.
- **Two doors, one doc.** This file is the shared HTTP contract. Self-hosted
  (bun, `parachute-vault`) and hosted (cloud, `parachute-cloud`) do not yet
  parse the same query/write params. The table below is the lag list: a
  param is "honored" only when that door's parser reads it. A cloud client
  following this doc without checking the table will hit a silent drop or a
  400. **Every cloud parity PR that lands or removes a
  param from this list updates this table.**

Version history is the first self-hosted-first feature tracked in this table.

| Param | Self-hosted (bun) | Hosted (cloud) | Note |
|---|---|---|---|
| `POST /api/history/compact` | honored | honored since [cloud#304](https://github.com/ParachuteComputer/parachute-cloud/pull/304) | The hosted door bounds one request (its own limit; see parachute-cloud `HISTORY.md`). |
| `GET /notes/:id/versions` | honored | honored since [cloud#304](https://github.com/ParachuteComputer/parachute-cloud/pull/304) | Same shapes; held by cloud's own suite, not by this repo. |
| `GET /notes/:id/versions/:version_ix` | honored | honored since [cloud#304](https://github.com/ParachuteComputer/parachute-cloud/pull/304) | Same shapes; held by cloud's own suite, not by this repo. |
| `POST /notes/:id/restore` | honored | honored since [cloud#304](https://github.com/ParachuteComputer/parachute-cloud/pull/304) | Same shapes; held by cloud's own suite, not by this repo. |
| `DELETE /notes/:id/versions` | honored | honored since [cloud#304](https://github.com/ParachuteComputer/parachute-cloud/pull/304) | Same shapes; held by cloud's own suite, not by this repo. |
| `query-notes versions (MCP)` | honored | honored since [cloud#304](https://github.com/ParachuteComputer/parachute-cloud/pull/304) | Same shapes; held by cloud's own suite, not by this repo. |
| `DELETE /notes/:id?erase_history=true` | honored | honored once cloud pins core with T-412 | T-412 |
| `GET /history/deleted` | honored (write, since T-476) | honored at write since [cloud#435](https://github.com/ParachuteComputer/parachute-cloud/pull/435) (its router gates `isDeletedList` at write, as core's `routing.ts` does) | T-412, T-476 |
| `POST /api/records/delete` (and `/api/notes/delete`) | honored | honored once cloud pins core with it | core's handler, so both doors get it from the pin |
| `POST /api/vault/tidy` | honored | not there: a Durable Object's storage has no `VACUUM` | box only |
| `delete-note` `ids` / `erase_history` (MCP) | honored | honored once cloud pins core with T-412 | T-412; core's tool, so both doors get it from the pin |
| `has_broken_links` | honored | honored | [cloud#290](https://github.com/ParachuteComputer/parachute-cloud/pull/290) (B1) |
| `has_ambiguous_links` | honored | honored | [cloud#290](https://github.com/ParachuteComputer/parachute-cloud/pull/290) (B1) |
| `include_broken_links` | honored | honored | [cloud#298](https://github.com/ParachuteComputer/parachute-cloud/pull/298) (B7) |
| `include_ambiguous_links` | honored | honored | [cloud#298](https://github.com/ParachuteComputer/parachute-cloud/pull/298) (B7) |
| `exclude_path_prefix` | honored | honored | [cloud#290](https://github.com/ParachuteComputer/parachute-cloud/pull/290) (B1) |
| repeated `?tag=a&tag=b` (also `exclude_tag`, `exclude_path_prefix`) | accumulates (`getAll` + comma-list) | accumulates (`getAll` + comma-list) | vault#659 on bun; [cloud#290](https://github.com/ParachuteComputer/parachute-cloud/pull/290) (B1) |
| `aggregate[op]` / `aggregate[group_by]` / `aggregate[field]` | honored; `search`+`aggregate` → 400 `invalid_query` | honored; same exclusions as bun (`search`, `semantic`, `cursor` → 400 `invalid_query`); `aggregate`+`near` only after cloud repins the vault | [cloud#291](https://github.com/ParachuteComputer/parachute-cloud/pull/291) (B2) |
| `if_exists` (POST `/notes`) | honored (`error`/`ignore`/`update`/`replace`) | honored (`error`/`ignore`/`update`/`replace`); `existed` returned only in the three engaged modes | [cloud#300](https://github.com/ParachuteComputer/parachute-cloud/pull/300) (B8) |
| `summary` (batch POST `/notes`) | honored — `{created, ids, failed}` | honored — `{created, ids, failed}`; `created` excludes collision hits, `failed` is always `[]` | [cloud#298](https://github.com/ParachuteComputer/parachute-cloud/pull/298) (B7), [cloud#300](https://github.com/ParachuteComputer/parachute-cloud/pull/300) (B8) |
| `search_mode` | honored (`literal`/`advanced`/`hybrid`) | 200 + `unsupported_param` warning | cloud v1 is literal-only; `hybrid` (0.9.3: keyword + meaning, see `matched_by`) lands on cloud with its twin (T-463) |
| `sort` under `?search=` | honored | 200 + `unsupported_param` warning | cloud v1 always ranks by relevance |
| `{idOrPath}` note addressing (H1-title fallback) | honored | honored — every REST note address, incl. `find-path`'s `source`/`target` | [cloud#302](https://github.com/ParachuteComputer/parachute-cloud/pull/302) (B9) |
| `unresolved_link` / `ambiguous_link` write warnings (POST/PATCH `/notes`) | honored — in the response body as `warnings` | honored — in the response body as `warnings`, never the `X-Parachute-Warnings` header | [cloud#302](https://github.com/ParachuteComputer/parachute-cloud/pull/302) (B9); a `links.remove` miss never queues on either door |

## Authentication

Pass a credential as either:

```
Authorization: Bearer <token>
X-API-Key: <token>
?key=<token>                 # query-param fallback, accepted everywhere
```

The query-param fallback exists for URL-only auth clients (Claude Web's
MCP transport, shareable `/view/...` links). Header forms are preferred
everywhere else — query strings end up in access logs.

Three credential types are accepted, in checking order:

| Type | Format | Provenance | Scope claim shape |
|---|---|---|---|
| Hub-issued JWT | three dot-separated base64url segments | minted by `parachute-hub` after an OAuth flow, or via `parachute auth mint-token` / `parachute-vault mcp-install --mint` | resource-narrowed (`vault:<name>:<verb>`); broad `vault:<verb>` claims are rejected. Also carries a `vault_scope` claim — see below. |
| Server-wide operator token | `VAULT_AUTH_TOKEN` env var | set by the operator at boot | implicit `vault:admin` against every vault |
| Legacy `pvk_*` YAML key | bcrypt-hashed in `config.yaml` / `vault.yaml` `api_keys` | pre-0.3 deployments, and first boots that named their vault before 0.9.1 (nothing mints one from 0.9.1) | mapped onto the modern scope set on the fly; emits a deprecation log line |

The legacy `permission: "full" \| "read"` column and unscoped vault.yaml /
config.yaml `pvk_*` api_keys still resolve for back-compat — they're mapped
onto the modern scope set on the fly and emit a deprecation log line. New
deployments should use the hub-JWT path (`parachute auth mint-token`).

> **`pvt_*` tokens were dropped at 0.5.0 (vault#282 Stage 2).** Vault no
> longer mints or accepts the vault-local opaque token; a `pvt_`-prefixed
> bearer now gets a `401` pointing you at the hub. Use a hub-issued JWT
> instead.

**A refused credential is a `401`, and which body says why:**

| What happened | Body |
|---|---|
| A revoked token, or a key held to some types that was ended from the door (`DELETE …/statements/<id>`), through the hub | `{"error": "invalid_token", "error_description": "this key has been revoked"}`, and the same in `WWW-Authenticate` |
| The same token at the vault's own port, past the hub | `{"error": "Unauthorized", "message": "token has been revoked"}` |
| A key held to some types whose grant the vault no longer has in force, its token not revoked | `{"error": "grant_ended", "message": …}` |
| No credential, an expired token, or one that isn't valid | `{"error": "Unauthorized", "message": …}`: `API key required`, `this token expired; …`, `Invalid API key`, or what is wrong with the token |

None of them carries `error_type`. Treat any `401` as "renew or sign in again"; `grant_ended` alone doesn't cover a
revoked key.

### Scopes

Every authenticated request resolves a `{vault, verb}` pair against the
token's scope list. Verbs and inheritance:

| Required verb | Triggered by | Inherited from |
|---|---|---|
| `read` | `GET`, `HEAD`, `OPTIONS` on `/api/*` | `write`, `admin` |
| `write` | `POST`, `PATCH`, `PUT`, `DELETE` on `/api/*` | `admin` |
| `admin` | `/.parachute/config` (read), `/.parachute/mirror` (read+write) | — |

`vault:<name>:export` (0.9.3) is off this ladder: it grants one route, `GET /api/export`, and
nothing else. A key holding only it gets 403 on every other route (REST reads and writes,
MCP, `/view`, attachments, the vault root, admin routes). See [Export](#get-vaultnameapiexport--vaultread-or-vaultexport).

A grant satisfies a (vault, verb) request if either:

- the granted scope is broad (`vault:<verb>` — only from a legacy `pvk_*`
  YAML key or `VAULT_AUTH_TOKEN`, resolved against the requesting vault), or
- the granted scope is narrowed and names this vault
  (`vault:<this-vault>:<verb>` — what hub JWTs carry).

`vault:<other-vault>:<verb>` never satisfies; broad scopes inside hub-issued
JWTs are rejected at validation.

### `vault_scope` claim (hub JWTs)

Hub-issued JWTs additionally carry a `vault_scope: string[]` claim — the set
of vault names this token's holder may reach. `[]` means "any vault"
(admin); a non-empty array is a hard pin. The check runs defense-in-depth
after audience verification: a token with `vault_scope: ["alice-vault"]`
presented to `/vault/bob-vault/api/...` is refused with:

```
HTTP/1.1 403 Forbidden
{
  "error": "Forbidden",
  "error_type": "vault_scope_mismatch",
  "message": "token's vault_scope (alice-vault) does not include the requested vault 'bob-vault'",
  "required_vault": "bob-vault"
}
```

See [`docs/auth-model.md`](./auth-model.md) for the full OAuth flow,
discovery shape, and credential storage details.

### Insufficient-scope response

A token that authenticates but doesn't carry the required verb gets a 403
with a structured envelope:

```json
{
  "error": "Forbidden",
  "error_type": "insufficient_scope",
  "message": "This endpoint requires the 'vault:write' scope (or 'vault:default:write').",
  "required_scope": "vault:write",
  "granted_scopes": ["vault:read"]
}
```

### A key held to some types (1.0 grants, first slice, T-476)

`POST /account/keys {name, vault, can, types: ["recipe"]}` makes a key that reaches only records of those types. Its
token carries `permissions.grant: "<name>"`; the vault keeps the grant (`GET /api/grants`, `PUT|DELETE /api/grants/<id>`,
the door's, admin on the whole vault only) and reads it on every request: an ended or unknown grant answers
`401 grant_ended` (a key ended from the door is revoked there too, and the hub answers first, `401 invalid_token`:
"Authentication" above); one in force narrows the request to its types as a tag-scoped key is narrowed (search, links,
counts, files, MCP, the live socket), never admin, and shows no history until versions record their types. Who reaches
a vault is `GET <hub>/account/vaults/<v>/statements` (every credential a grant row) and `DELETE …/statements/<id>` ends
one (docs/SPEC-1.0-grants.md, "Settled by the first slice").

**Held to folders too.** With `paths: ["Todo/", "Work/Todo/"]` beside `types`, the key reaches only records of those
types that are in one of those folders. Everything above holds for both together: a record of the type in another
folder, or with no path, is as absent as one of another type. A folder ends in `/`, is printable ASCII and at most
300 characters; 1 to 16 of them, none inside another; not a hidden folder, `Parachute/`, `Applets/` or `Components/`. ASCII case doesn't count.

- **A create or a move outside the folders** answers `403` `{"error_type": "not_granted", "error", "path", "folders",
  "hint"}`, the same whether or not something is there. A `409 path_conflict` is only ever about a path in the key's folders.
- **A create with no path** is put in the first folder, named by its id. Taking a record's path away is refused (`403`).
- **The token** carries `permissions.needs: ["paths"]` beside `grant`. If it doesn't match what the grant uses, or
  names something this vault doesn't know, the answer is `401`. A vault from before this refuses the token.

### The write stamp: via and by (0.9.1)

Every write records two facts, on the record (`createdBy`/`createdVia`, `lastUpdatedBy`/`lastUpdatedVia`) and on
each kept revision (`actor`/`via`, plus `via_kind`):

- **via** is the key that made the write, read from the signed token, never from the request. A named key (an app
  key from `POST /account/keys`, a key from `parachute keys new <name>`, or an approved OAuth app) writes as
  `key:<name>` on REST and MCP alike. A credential with no named key keeps the channel (`api`, `mcp`) or its class
  (`operator`, `nostr:<pubkey>`). A revision's `via_kind` is the kind of that key (`person`, `agent`, `app`,
  `service`), or null; tag-scoped sessions don't receive it, as with `actor` and `via`. A key writing through the
  account door (`/account/mcp`, including a key that covers several vaults) is stamped the same: the hub's hop to
  the vault carries the key's name and kind.
- **by** is the person the write was for: the token's subject (the key's owner), unless the vault's owner let the
  key write on behalf of others when minting it (`POST /account/keys {..., on_behalf_of: true}`, or
  `parachute keys new <name> --vault <v> --can write --on-behalf-of`). Then a write may send

  ```
  Parachute-On-Behalf-Of: client-42
  ```

  (MCP: an `on_behalf_of` parameter on the write tools, shown only to such a key) and is stamped
  `by <key name>:client-42`. The prefix comes from the token; the request gives only the id: 1–64 letters, digits,
  `.`, `_`, `-`, no `:` or `@`. So a "by" a key sets can't be an account, a `nostr:` value or another key's people.
  A key's name must fit the prefix rule (lowercase `[a-z0-9.-]`, at most 64, not `nostr`, `key`, `grant`, `agent`,
  `applet`, `token`, `operator`, `migrate`, `surface`, `mcp`, `api`) to get the permission.

Refusals, before anything is written:

| When | Status | `error_type` |
|---|---|---|
| The header (or `on_behalf_of`) from a key without the permission | 403 | `on_behalf_not_allowed` |
| An id outside the rule | 400 | `invalid_on_behalf_of` |
| The header on a write that records no writer (attachments, history erases, tag schemas, vault config) | 400 | `on_behalf_not_recorded` |
| A token whose `permissions` carry a key this vault doesn't enforce, or a malformed `key`/`acts_for` | 401 | — |

A read (GET) with the header is answered as usual by a key with the permission, and refused (403) from a key
without it. The header is answered on the vault's authenticated routes; a few routes outside them (the server-level
routes, an attachment ticket's spend) never read it and write no stamp. On MCP a batch's `on_behalf_of` goes on the
call and stamps every item; inside an item it is refused. On-behalf-of never opens access: scope and level are the token's.
Records written via `/api/notes` and `/api/records` (create, patch, delete, batch, restore) and tag renames carry
the stamp; an attachment row has no writer.

A "by" is a label, not an account id. Link statements ("client-42 is this Nostr key") are not built; when they are,
they attach beside the stamp, keyed by the whole "by" string, and the stamp itself never changes.

## The shapes

### `Note`

```ts
{
  id: string;
  content: string;
  path?: string;
  metadata?: Record<string, unknown>;
  createdAt: string;
  updatedAt?: string;
  tags?: string[];
  validation_status?: ValidationStatus;  // present when any tag declares fields
  score?: number;  // vault#551 — search results ONLY; higher = more relevant, see "Full-text search" below
  similarity?: number;  // hits found by meaning ONLY (`semantic=true`, `search_mode=hybrid`)
  superseded_by?: { id: string; path?: string }[];  // search results ONLY, and only when another record links here with `supersedes`
  existed?: boolean;  // vault#555 — POST /notes ONLY, and only when that item's if_exists was ignore/update/replace; see "if_exists" above
  broken_links?: { target: string; relationship: string }[];  // vault#555 — only when include_broken_links=true was passed
  ambiguous_links?: { target: string; relationship: string; candidate_count: number }[];  // vault#581 — only when include_ambiguous_links=true was passed
}
```

### `NoteIndex` (lean shape)

Returned by list endpoints by default. Same as `Note` minus `content`, plus
`byteSize`, a one-line `preview` (~120 code points, whitespace collapsed),
and a computed `displayTitle`.

```ts
{
  id: string;
  path?: string;
  createdAt: string;
  updatedAt?: string;
  tags?: string[];
  metadata?: Record<string, unknown>;
  byteSize: number;  // UTF-8 bytes of the full content
  preview: string;   // first ~120 chars, single line
  displayTitle: string | null;  // title axis (ratified 2026-07-17) — first non-empty content line, heading markers stripped, ~120 chars max; null when content is empty. Never stored — computed fresh from content at read time.
  score?: number;    // vault#551 — search results ONLY, carried onto the lean shape too (search's default response IS NoteIndex[])
  similarity?: number;  // see `Note`
  superseded_by?: { id: string; path?: string }[];  // search results ONLY, see `Note`
  broken_links?: { target: string; relationship: string }[];  // vault#555 — only when include_broken_links=true was passed
  ambiguous_links?: { target: string; relationship: string; candidate_count: number }[];  // vault#581 — only when include_ambiguous_links=true was passed
}
```

### `Link`

```ts
{
  sourceId: string;
  targetId: string;
  relationship: string;
  metadata?: Record<string, unknown>;
  createdAt: string;
}
```

### `Attachment`

```ts
{
  id: string;
  noteId: string;        // `noteId` on /api/records too
  path: string;          // vault-relative; resolve under /storage to fetch bytes
  mimeType: string;
  metadata?: Record<string, unknown>;  // `fields` on /api/records
  createdAt: string;
}
```

Attaching or removing a file doesn't move the note's `updatedAt`, so a sync that reads what changed since its last
`updatedAt` doesn't see it. Read the attachment list again.

### `VaultStats`

```ts
{
  totalNotes: number;
  earliestNote: { id: string; createdAt: string } | null;
  latestNote:   { id: string; createdAt: string } | null;
  notesByMonth: { month: string; count: number }[];  // e.g. "2026-04"
  topTags:      { tag: string; count: number }[];
  tagCount:     number;
}
```

**`tagCount` vs `GET /tags`'s row count (vault#555).** These answer two
different questions and can legitimately disagree — `tagCount` here is
`COUNT(DISTINCT tag_name)` over `note_tags`, i.e. "how many tags does the
vault ACTUALLY use right now" (a tag with zero notes currently carrying it
doesn't count). `GET /vault/{name}/api/tags` (and the MCP `list-tags` tool)
instead enumerates every row in the `tags` IDENTITY table via a `LEFT JOIN`,
so it INCLUDES zero-membership tags — a tag whose schema was declared via
`PUT /api/tags/{name}` but never applied to a note yet, or one every note
was later untagged/deleted from, still shows up there with `count: 0`. If
`vault-info`'s `tagCount` reads lower than the length of `GET /tags`'s
array, that gap IS the zero-membership tags — not a bug in either endpoint.

## Defaults: lean lists, fat point reads

- **List endpoints** (`GET /notes`) default to `NoteIndex[]`. The common case
  is viz/listing, which doesn't need the full body of every note.
- **Point reads** (`GET /notes/{id}`) default to the full `Note`. If you
  asked for one specific thing by ID, you probably want its content.

Both shapes can be forced either way with `?include_content=true|false`.

## Cursor pagination — the "since last checked" pattern

`GET /vault/{name}/api/notes?cursor=<opaque>` switches the response to
`{notes, next_cursor}` and routes through keyset pagination on
`(updated_at, id)`. Shipped in 0.4.8 (vault#313) for agent loops that need
to walk newly-written rows without losing the millisecond-tie edge.

**When to use.** Agent loops, `parachute-runner` polling, "give me what's
new since my last call" patterns. Wall-clock watermarks (passing back a
prior `updated_at` as `meta[updated_at][gte]`) miss or double-count at the
millisecond boundary; cursors eliminate the bookkeeping.

**Bootstrap (vault#550).** `cursor` is keyed on PRESENCE, not on having a
real value yet — pass `?cursor=` (present, empty) on the FIRST call to
opt into the envelope with no watermark. `?cursor=` and an omitted `cursor`
param are different things: omitting `cursor` entirely stays a plain flat
array with no pagination and no way to resume (today's non-cursor
behavior, unchanged); `?cursor=` is "I want to paginate, starting now."
(Before 0.7.0-rc.2 the first call could never obtain a cursor at all — the
route only wrapped the response in `{notes, next_cursor}` when a cursor
param was ALREADY present, so there was no way to get the first one. This
is the fix.)

**Format.** Opaque. Treat as a black box — base64url over an internal
shape, self-contained, survives process restarts. Cursors bind to the query
that produced them (sha256 over the result-set-affecting filters: tags,
path, metadata, date filters), so reusing a cursor against a different
query returns `400 cursor_query_mismatch` rather than silently wrong rows.

**Incompatible parameters.** Cursor mode rejects:

- `sort=desc` — descending iteration would skip newly-written rows.
- `order_by=<other>` — incompatible with the updated_at keyset.
- `search=` (full-text) — cursor pagination needs a stable keyset; FTS5
  ranking (or, under an explicit `sort`, `created_at` ordering — see
  [Full-text search](#endpoints) below) isn't cursor-stable the way
  `(updated_at, id)` is.
- `near[note_id]=` (graph neighborhood) — neighborhoods aren't
  cursor-stable.

All four return `400` with `code: "INVALID_QUERY"`.

**Cycle.**

```
# First call — bootstrap with an EMPTY cursor, not an omitted one
GET /vault/default/api/notes?cursor=&limit=50
→ 200 {
    "notes": [...],
    "next_cursor": "eyJxaCI6IjU3OS4uLiIsInUiOiIyMDI2LTA1LTIxVDA4OjAwOjAwLjAwMFoiLCJpIjoibm90ZS00MiJ9"
  }

# Persist next_cursor; on next iteration pass it back
GET /vault/default/api/notes?cursor=eyJxaC...
→ 200 {
    "notes": [],          # nothing new
    "next_cursor": "eyJxaC..."   # watermark unchanged
  }

# A note lands somewhere
POST /vault/default/api/notes  { content: "..." }

# Next call returns it; next_cursor advances
GET /vault/default/api/notes?cursor=eyJxaC...
→ 200 {
    "notes": [{ "id": "note-43", "updatedAt": "2026-05-21T08:01:23.456Z", ... }],
    "next_cursor": "eyJxaC2..."
  }
```

`next_cursor` is **always present**, even on an empty page — the watermark
only advances when rows were returned, so a polling client can persist a
single string and keep calling without special-casing the empty case.

**Tag-scoped passes (0.9.1, scope gap 2).** A scoped page holds the first
`limit` notes the pass may see after the cursor (the vault reads past hidden
rows), and `next_cursor` is built from those notes only. A cursor is base64
JSON anyone holding it can read; before 0.9.1 a scoped cursor could carry a
hidden note's id and time, and moved on a page of only hidden notes. Now a
scoped answer is what an unscoped pass gets from a vault holding only the
notes the scoped one can see. MCP `query-notes` with `cursor` does the same.

**Error shapes.**

```json
{ "error": "...", "code": "cursor_invalid" }          // malformed / bad hash — message now states the bootstrap flow (vault#550)
{ "error": "...", "code": "cursor_query_mismatch" }   // filters changed; drop cursor + restart
```

`dateFilter` remains the lower-level primitive for absolute date ranges —
cursors and date filters coexist (cursor = "since last checked", dateFilter
= "between X and Y").

## Honest queries — warnings channel + structured invalids (vault#550)

Ratified principle: if the vault can still answer the question asked,
answer it and attach a warning; if it would answer a DIFFERENT question,
return a structured named error. Silence is never the third option.

**Warnings channel (additive).** `GET /vault/{name}/api/notes` — both the
structured-query path and (as of vault#551) `search=` — can return
`warnings: [{code, message, ...}]` when something about the request looks
like a mistake but the query still ran and the result is still meaningful.
Warning codes today:

- `unknown_tag` — a `tag=` filter names a tag with no identity row, no
  notes carrying it, and (given the request's `expand` axis) no expansion
  members either. Carries `tag` and, when a close match exists,
  `did_you_mean` (case variant, prefix relationship, or small edit
  distance against the vault's real tag catalog). Capped at **8 per
  query** — past the cap a single `warnings_truncated` entry (carrying
  `suppressed` + `limit`) reports how many were dropped, so a garbage
  `tags` array can't inflate the response or the header unboundedly.
  Structured-query only.
- `removed_param` — the flat `date_field` / `date_from` / `date_to` query
  params (removed at 0.6.4, see below) are present. Carries `param`. One
  entry per removed param present. Structured-query only.
- `empty_search` (vault#551) — `search=` carried no literal content: blank/
  whitespace-only, or (in the default literal `search_mode`, where a
  manually-typed `"` is ordinary content and control bytes are separators)
  nothing but quote/whitespace/control characters. The query short-circuits
  to `[]` without ever calling FTS5, rather than risking a syntax error on a
  degenerate escaped phrase. `search=` only.
- `ignored_param` (vault#551) — a param was passed that has no effect given
  the rest of the request. Today's only case: `search_mode=` without
  `search=` (the mode only shapes how `search` text becomes an FTS5 query).
  Carries `param`. Structured-query only (by construction — this fires
  precisely because `search=` was absent).
- `limit_clamped` (T-700 F11) — `limit` was over 1000, the most one list
  call returns, so the page holds up to 1000. Carries `requested` and `limit`
  (1000). A full page also carries `truncated`. Page with `cursor=` for more.
  A structured list paged by `offset=` (no `cursor=`) refuses a `limit` over
  1000 (`400 invalid_query`, field `limit`) rather than cutting it; search,
  semantic and aggregate ignore offset and cut. A tag-scoped MCP session sees
  this warning too.
  Every list branch (structured, `search=`, `semantic=true`); MCP
  `query-notes` returns the same warning.
- `truncated` (contracts-brief V1.3) — the page came back full (`limit`
  rows) without `cursor=` or `offset=`, so there may be more. Carries
  `limit`. Structured-query only. For a tag-scoped token it is decided on
  the page the token gets back, after the scope filter (T-419): hidden notes
  matching the filter never cause it.
- `search_did_you_mean` (vault#551 WS2B, schema v25) — `search=` returned
  ZERO results and a spelling suggestion cleared the similarity bar
  (edit-distance against the FTS5 vocabulary + tag names). Carries `query`
  and `did_you_mean`. `search=` only, only on a zero-result query, and only
  for UNSCOPED sessions (the suggestion is computed vault-wide — see below).
- `search_any_word` (T-476) — a literal `search=` of 2+ words that no note
  holds ALL of was answered with the notes holding SOME of them (any of the
  content words, stopwords dropped), best matches first, or in the
  `sort=` order when one is given. Carries `query`. Same filters and tag
  scope as the search itself, so it is sent to scoped sessions too. Never on
  a one-word or `search_mode=advanced` search, nor when some note holds
  every word. MCP `query-notes` / `query-records` do the same.
- `unresolved_link` (vault#555; content `[[wikilinks]]` since vault#570) — a
  link target — a structured `links` entry OR a content-parsed
  `[[wikilink]]` — on `POST /notes` or `PATCH /notes/{id}` (mirrored by MCP
  `create-note` / `update-note`) didn't resolve to any note. Carries
  `target` and `relationship` (`"wikilink"` for a content wikilink, the
  caller's own string for a structured link). **Write path, not the query
  path above** — see "Structured `links` resolution" below for where this
  attaches on the response. Before vault#570, a content `[[wikilink]]` to a
  missing target was queued (same as a structured link; since schema 35 a
  `links` row in state `missing`) but fired NO write-time warning — the asymmetry is closed.
- `ambiguous_link` (vault#570) — a link target (structured `links` OR a
  content `[[wikilink]]`) matched **≥2 notes** (e.g. two notes share an H1
  title/basename) rather than zero. Distinct from `unresolved_link` because
  it's a factually different situation — "matched 2, not 0" — and the
  response would be WRONG to describe it as "did not resolve to any note".
  Carries `target`, `relationship`, and `candidate_count` (the number of
  matching notes — never their ids/paths, to avoid leaking which specific
  notes collided). **No edge is created** — there's no principled way to
  pick one of the candidates — and the target is **not queued** for lazy
  resolution either: a future note being created can't retroactively
  resolve an ambiguity between two notes that already exist. Use a more
  specific path, `[[Target.ext]]` (vault#328), or the note's ID to
  disambiguate and retry.

**Surfacing differs by response shape** (compat-preserving — this is why
it's additive, not a breaking wire-shape change):

- **Bare-array responses** (no `cursor` param, e.g. the plain
  `GET /notes?tag=...` list — this includes `search=`, which is always a
  bare `Note[]`, never an envelope) keep the bare-array body — a code
  consumer doing `for (const note of await res.json())` is unaffected —
  but gain a response header, `X-Parachute-Warnings`, set only when
  there's something to say: `encodeURIComponent(JSON.stringify(warnings))`.
  Percent-encoded because header VALUES are ASCII/Latin1-only while warning
  `message` text may not be; decode with `decodeURIComponent` then
  `JSON.parse`.
- **Envelope responses** (cursor mode, `{notes, next_cursor}`; also
  `{nodes, edges}` for `?format=graph`) carry `warnings` INLINE in the body
  when non-empty, in addition to the same header.

Tag-scoped tokens never see `unknown_tag`/`did_you_mean` or
`search_did_you_mean` — all are computed against the full vault-wide tag
catalog / FTS5 vocabulary, and surfacing them to a scoped session would
leak an out-of-scope tag's or note's name/existence across the scope
boundary (this codebase's standing "no leak" stance — see
[`docs/contracts/tag-scoped-tokens.md`](./contracts/tag-scoped-tokens.md)).
`removed_param` carries no tag information and is unaffected by scope.

**Structured invalids (400, `error_type: "invalid_query"`).** Three cases
that used to silently mean something OTHER than what was typed now error
loudly instead, each carrying `{error_type, field, got, hint}` alongside
the existing `error`/`code`:

- `limit` negative or non-numeric — SQLite treats a negative `LIMIT` as
  "no limit," so `?limit=-1` used to silently return EVERYTHING.
- `offset` negative or non-numeric.
- an unparseable value in a bracket date filter
  (`?meta[created_at][gte]=not-a-date`) — used to bind straight into a
  lexicographic string comparison against real ISO timestamps and quietly
  match nothing, or everything, depending on how the garbage happened to
  sort.
- `search_mode` set to anything other than `literal` / `advanced` / `hybrid`.

```json
{
  "error": "invalid limit: -1 — must be a non-negative integer ...",
  "code": "INVALID_QUERY",
  "error_type": "invalid_query",
  "field": "limit",
  "got": "-1",
  "hint": "pass a non-negative integer, or omit for the default"
}
```

The MCP `query-notes` tool call surfaces the identical `error_type` (as an
`isError` refusal, "MCP refusals" below) for the same cases — see the tool description
for `limit`/`offset`/`date_filter`/`search_mode`.

**Structured invalids (400, `error_type: "invalid_search_syntax"`, vault#551).**
A DISTINCT `error_type` from `invalid_query` above — this one is specifically
about `search_mode: "advanced"` raw FTS5 syntax that FTS5 itself rejected
(an unbalanced quote, a dangling boolean operator, ...). Before vault#551
every FTS5 syntax error — in EITHER search mode — was silently swallowed
into `[]`. **Literal mode (the default) cannot produce this error:** the
query text is escaped, phrase-quoted, and control-character-sanitized
(NUL and other C0/DEL bytes become token separators) *before* FTS5 ever
sees it, so no user input can reach the FTS5 parser as syntax. As a
belt-and-suspenders guarantee, if a literal-mode query somehow still made
FTS5 throw (a vault bug), it surfaces as this same structured error — never
a raw `SQLiteError` 500. Advanced mode is where a syntax error is a normal,
caller-fixable outcome:

```json
{
  "error": "invalid search syntax: fts5: syntax error near \".\"",
  "code": "INVALID_QUERY",
  "error_type": "invalid_search_syntax",
  "field": "search",
  "got": "18.6",
  "hint": "FTS5 rejected this as advanced query syntax (fts5: syntax error near \".\"). Fix the syntax, or omit search_mode:\"advanced\" for literal (punctuation-safe) search."
}
```

**Wrapped column-filter hint (vault#551 WS2B item 4).** A bare leading
`-token` in advanced mode (e.g. `search_mode=advanced&search=-espresso`)
misparses — FTS5's `NOT`/`-` is a BINARY operator, so a lone `-token` with
nothing to its left gets read as `column:term` filter syntax and fails
looking for a column literally named after your token. The raw FTS5
message (`no such column: espresso`) is confusing on its own — the `hint`
is rewritten for this specific pattern instead of forwarding it verbatim:

```json
{
  "error": "invalid search syntax: no such column: espresso",
  "code": "INVALID_QUERY",
  "error_type": "invalid_search_syntax",
  "field": "search",
  "got": "-espresso",
  "hint": "FTS5 read part of this query as column-filter syntax (\"column:term\") or as a leading \"-\" with no term to its left — NOT/\"-\" is a BINARY operator in FTS5 (\"good -bad\", not \"-bad\" alone). Indexed columns are \"path\", \"content\" and \"fields\". Add a preceding positive term before a NOT, quote the phrase to search it literally, or use search_mode:\"literal\" (the default) to skip advanced syntax entirely."
}
```

The MCP `query-notes` tool call surfaces the identical `error_type` (as an
`isError` refusal, "MCP refusals" below).

## Error taxonomy — `error_type` contract table (vault#554, Wave 4)

Every error body an agent or client can receive — REST 4xx/5xx JSON and MCP
refusal's `structuredContent` — carries a stable `error_type` string, additive to
whatever transport-specific fields already existed (`error`, `code`, HTTP
status). Structured fields beyond `error_type` follow one vocabulary:
`field` (which input), `expected`/`got` (what was wrong), `hint` (how to
fix it), plus error-specific extras (`violations`, `candidates`, ...).
**Agents branch on `error_type` alone** — the prose in `error`/`message` is
for humans and may be reworded across releases; `error_type` strings and
HTTP statuses are wire contract and do not change without a migration.

On REST, every error below arrives as the JSON response body at the listed HTTP status; on MCP, as a refusal
(below) with the same `error_type` and fields. Where a row lists two statuses, REST and MCP intentionally differ only
in HTTP-status framing.

A REST error body with an `error_type` also carries `docs`, the address of the page with its fix: the same page an
MCP refusal names, from the same docs setting (`PARACHUTE_DOCS_URL`, `docs.base_url`; `off` leaves it out). T-797.

**Unknown parameters (T-797).** On `GET` records, notes, types, tags, vault and find-path, a query parameter the route
doesn't know still answers, with an `unknown_parameter` warning (`param`, `did_you_mean`) in `X-Parachute-Warnings`.
On record and note create/update, attachments, restore, retry-transcription, type/tag `PUT`, merge, rename,
migrate, conformance and `PATCH /api/vault`, an unknown JSON body key is refused: `400`, `error_type:
"unknown_parameter"`, `field`, `message` with "Did you mean ...?", `hint`, `docs`. Keys starting with `_` pass on both.
The accepted sets are in `core/src/rest/params.ts`.

**What a cold HTTP caller tripped on (T-797).** A field declaration in `PUT /api/types/{name}` takes `type`,
`description`, `enum`, `indexed`, `strict`, `required`, `cardinality` (or `many`), `fields`, `open`, `key`, `unique`,
`default`, `target_types` (or `target_tags`); another key is refused `400 unknown_parameter` with `field:
"fields.<f>.<key>"` and `did_you_mean` (`values` → `enum`, `target` → `target_types`, `multiple` → `cardinality`),
unless the field already holds that key with that value. A read key asking for a type change on `/api/types` is told
`required_scope: "vault:write"`, or `"vault:admin"` where a write key would be refused too. For a key
that can't read the whole vault (no read scope, or a skills pin) only the names and the change decide, so that answer can be off;
a merge or a `parent_names` always says `"vault:admin"` there. An `insufficient_scope` 403 carries a `hint`. A path under `/api/records/` or
`/api/types/` that matches no route because a name holds a `/` answers `404` with `did_you_mean`, the `%2F` form.
`sort` takes `asc` or `desc` (any case); another value sorts by the default with an `invalid_value` warning. `if_exists`
takes `error`, `ignore`, `update`, `replace`; another value is `400 invalid_request` (`valid`, `did_you_mean`).
`fields[x]=` / `fields[x][op]=` (plus `fields=<json object>`, `types=` for `type=`, `pathPrefix=` for `path_prefix=`) work directly on `GET /api/records`
(including `aggregate`), alongside legacy `meta[...]`; unknown bracket aliases like `filter[x]=` or `where[x]=` warn with
`did_you_mean: "fields[x][eq]"`.

### MCP refusals: one shape (T-476)

Every refusal of a `tools/call`, on the vault door (`/vault/<name>/mcp`) and the account door (`/account/mcp`, `/mcp`),
is a normal JSON-RPC result:

```json
{ "isError": true,
  "structuredContent": { "error_type": "conflict", "message": "…", "current_updated_at": "…", "record_id": "…", "hint": "…" },
  "content": [{ "type": "text", "text": "<the same object as JSON>" }] }
```

- `error_type`: what to branch on (the table below; plus `unknown_tool` for a tool that doesn't exist or isn't offered
  at the caller's level, and `internal_error` for a crash).
- `message`: words for a person. It no longer starts with `[error_type]`.
- every other field the refusal carries, as listed below.

Only the protocol's own errors (bad JSON, an unknown method) are JSON-RPC errors.

**Before this change (core #161, T-476; a meaning change for clients).** A refusal came three ways: a JSON-RPC error with `data.error_type`
(conflicts, bad queries, schema refusals; `error.message` read `MCP error -32602: [error_type] …`), a normal reply
whose JSON was `{error, error_type}` (a missing note or tag, a tag-scope refusal, manage-keys' refusals), or an
`isError` result of bare text (`Unknown tool: x`). A client that reads both: when `result.isError`, read
`result.structuredContent.error_type` (and `message`); else when there is a JSON-RPC `error`, read
`error.data.error_type`. A reply's own `error` key is gone from refusals (its words are `message`).

### Write-path conflicts (optimistic concurrency, path, schema)

| `error_type` | HTTP | Key fields | Meaning |
|---|---|---|---|
| `conflict` | 409 | `note_id`, `path`, `current_updated_at`, `your_updated_at` (or `current_body_rev`, `your_body_rev`) | `if_updated_at` didn't match the note's current `updatedAt`, or `if_body_rev` didn't match its current `body_rev` — someone (or a machine write) changed it first. Re-read and retry. |
| `skills_changed` | 409 | `expected_skills_rev`, `current_skills_rev` | A write's `if_skills_rev` didn't match the vault's skills revision: a skill changed since that read (T-641). Re-read `GET /api/skills` and retry. A pass whose `skills_pin` withholds skills gets no `current_skills_rev`. |
| `transition_conflict` | 409 | `note_id`, `path`, `field`, `expected_from`, `to`, `current` | `state_transition`'s compare-and-set: the field's CURRENT value didn't equal `from`. Distinct vocabulary from `conflict` — a value mismatch, not a stale `updated_at` token. |
| `path_conflict` | 409 | `path` | The requested `path` is already taken by another note (UNIQUE constraint). Compared case-sensitively: `Notes/x` and `Notes/X` can both exist, though `path_prefix` and a read by path ignore case. |
| `id_conflict` | 409 | `id` | A create's caller-chosen `id` is already a record's (or a deleted one's history's), or repeats within the batch (T-679). Names nothing else of that record. |
| `invalid_id` / `invalid_created_at` | 400 | `field`, `index` (batch) | A create's caller-chosen `id` isn't a ULID, or its `created_at` isn't an ISO-8601 time (T-679). |
| `ambiguous_path` | 409 | `path`, `candidates` | The `{idOrPath}` (or a `source`/`target`/note reference) matched more than one note: one path with different extensions, or paths that differ only in case. Pass `extension` to tell extensions apart, or use the candidate's ID. |
| `schema_validation` | 422 | `violations[]` (`{field, reason, message, strict}`) | One or more `strict: true` field constraints were violated — **or** an `indexed: true` field's TYPE was violated (vault#553 Decision A: an indexed field's type is a query contract, enforced unconditionally, independent of that field's own `strict` flag — a `type_mismatch` violation carries `strict: true` either way). Carries EVERY violation in one response — nothing was written. |
| `precondition_required` | 428 | `note_id`, `path` | A mutating update needs `if_updated_at` or `force: true` and got neither. Append/prepend-only, transition-only, and body-only updates carrying `if_body_rev` are exempt. |
| `batch_too_large` | 413 | `limit`, `got` | A batch `create-note`/`update-note`/`POST /notes` exceeded the 500-item cap. |
| `invalid_extension` | 400 | `extension`, `reason` | The `extension` field failed validation (empty, uppercase, contains `.`/`/`, reserved `parachute` prefix, ...). |

### Content-edit branch (`content`/`append`/`content_edit` on update-note)

| `error_type` | HTTP | Key fields | Meaning |
|---|---|---|---|
| `mutually_exclusive` | 400 | `hint` | More than one of `content`, `append`/`prepend`, `content_edit` was passed — pick exactly one content-update mode. |
| `invalid_content_edit` | 400 | `field: "content_edit"` (`content_edit[n]` in a list) | `content_edit` isn't `{old_text: string, new_text: string, replace_all?}`, a line range `{from, to, text}`, or a list of 1 to 100 of them. |
| `content_edit_not_found` | 422 | `field: "content_edit.old_text"` | `old_text` doesn't occur in the note's current content — it may have been edited since you last read it. Also a line range past the last line. |
| `content_edit_ambiguous` | 409 | `field: "content_edit.old_text"` | `old_text` matches more than once — add surrounding context so it matches exactly once, or pass `replace_all: true`. |
| `content_edit_overlap` | 409 | `field: "content_edit[n]"` | Two edits of one list touch the same text. Each is found in the content as it was before the call; merge them. Nothing was applied. |
| `precondition_required` | 428 | `field: "if_body_rev"` | An edit by line number (`{from, to, text}`) came without `if_body_rev`. Neither `force` nor `if_updated_at` covers it: a line number is only as good as the body it was read from. |
| `invalid_lines` | 400 | `field: "lines"` | A read's `lines` isn't `from-to` (REST) / `{from, to}` (MCP) with line numbers from 1. |
| `invalid_state_transition` | 400 | `field: "state_transition.field"` | `state_transition.field` must be a non-empty string. |

### Tag schema (`update-tag` / `PUT /api/types/{name}`; `PUT /api/tags/{name}` before schema 34)

| `error_type` | HTTP | Key fields | Meaning |
|---|---|---|---|
| `retype_conflict` | 409 | `tag`, `field`, `count`, `conflicts[]`, `hint` | 0.9.2: a type PUT changes a field's `type` and existing records hold values the new spec refuses strictly; nothing was changed. `hint` names the migrate call to convert them first (see `PUT /tags/{name}`). |
| `tag_field_conflict` | 422 | `tag`, `violations[]` (`{field, reason, message, other_tag?}`) | One or more fields in this call conflict with another tag's declaration, OR a field's declared `default` doesn't conform to its own `type`/`enum` (vault#553 Decision B), OR a field declares a `type` outside the recognized vocabulary (vault#555 fix 4). Carries EVERY violation found in one response (vault#553; extended to `invalid_default`/`invalid_type` by vault#555 fix 5 — both REST and MCP used to report only the FIRST bad field of these two classes) and states explicitly that **no changes were applied**. `reason` is `type_conflict` (NON-indexed incoming fields only — see `invalid_indexed_field` for the both-indexed case), `indexed_flag_conflict`, `invalid_default`, or `invalid_type` (the latter two are own-field — no `other_tag`, nothing to scope-scrub); `other_tag` names the conflicting declarer for the cross-tag reasons. **Tag-scope generalization:** for a tag-scoped session, a violation whose conflicting declarer is outside the token's allowlist is generalized — the write is still rejected, but the message names no tag and reveals no declared type/flag, and `other_tag` is omitted. In-scope declarers keep full detail; own-field violations (`invalid_default`/`invalid_type`) are never scrubbed (they never named another tag). |
| `invalid_indexed_field` | 400 | (message only) | An indexed-field declaration failed: an unsupported type for indexing (only string/integer/boolean/reference/date — this ALSO covers a recognized-but-unindexable type like `array`/`object`/`number`, a different case from a genuinely unrecognized type string, which is `invalid_field_type` below), an invalid identifier (must match `[A-Za-z_][A-Za-z0-9_]{0,62}`), or a cross-tag TYPE conflict where the incoming field is itself `indexed: true` (the pre-existing vault#478 contract — this case stays 400 here rather than joining `tag_field_conflict`'s 422). **Tag-scope generalization:** the cross-declarer message names the other declarer tag(s) + their storage type; for a tag-scoped session with any out-of-scope declarer, the message is generalized (no tag names, no existing type) — same status, same `error_type`. |
| `invalid_field_default` | 400 | `field` | vault#553 Decision B: a field's declared `default` doesn't match its own `type` (or isn't one of its own `enum` values). Own-field error — a DEFENSE-IN-DEPTH path only as of vault#555 fix 5: both REST's `PUT /api/tags/:name` and MCP's `update-tag` now pre-validate every field and report this bundled as `tag_field_conflict`'s `invalid_default` reason instead (every invalid field in the call, not just the first); this single-violation 400 only surfaces for a caller that bypasses that pre-check (e.g. a direct `store.upsertTagRecord` call from outside REST/MCP). **BREAKING (vault#555 fix 5):** a REST `PUT /api/tags/:name` client that previously pinned on a **400 `invalid_field_default`** for the single-bad-default case now receives **422 `tag_field_conflict`** (with the bad default in `violations[]` as reason `invalid_default`). Re-key on the `tag_field_conflict` 422 + its `violations[]`; the 400 path above is now unreachable from REST/MCP. This aligns REST with MCP's already-bundled reporting. |
| `indexed_field_limit` | 409 | `field`, `fields[]`, `limit`, `got`, `unused[]` (`{field, reason, declarer_tags}`) | 0.9.2: a write whose new indexed fields (`fields`; `field` is the first) would take the vault past `limit` (88) is refused whole, counted before any column is added; `got` is how many the vault holds. This holds on every Parachute (cloud keeps each as a column, 100 per table, 12 taken). Only a field that would add a column is refused: a second declarer of an indexed field, a re-declare, a sole declarer's retype, and a write that drops one indexed field while adding another all pass. `unused` lists what to drop first: `reason: "no_live_declarer"` (no type declares it; `prune-schema` drops it) before `"no_values"` (no record holds a value; drop `indexed` on every type that declares it). Nothing is written. **Tag-scope:** a scoped session's `unused` (and message) names only fields every declarer of which it can read, and the message says when some were held back. The refusal still tells a scoped caller the vault-wide `got` and, by which of its fields it lists in `fields`, whether a name is already indexed by a type it can't see (as the cross-type conflict errors already do). MCP `update-tag`/`manage-types` carry the same `error_type`, `fields`, `limit`, `got` and `unused`. Importing an export from a vault over the limit restores the fields that fit with their index and the rest unindexed (an import warning) rather than failing; a blow-away import first drops indexed fields no type declares. |
| `invalid_field_type` | 400 | `field`, `type`, `valid_types[]` | vault#555 fix 4: a field's declared `type` isn't one of the recognized values (`string`/`number`/`integer`/`boolean`/`array`/`object`/`reference`/`date`) — e.g. `type: "frobnicator"`. Before this fix a NON-indexed field's `type` was never validated at all and a bogus type was silently accepted and persisted verbatim (indexed fields already got a type check, but scoped to "unsupported for indexing," not "unrecognized"). Same defense-in-depth posture as `invalid_field_default` — the normal path reports this bundled as `tag_field_conflict`'s `invalid_type` reason (see that row); this single-violation 400 only surfaces for a caller that bypasses the pre-check. |
| `invalid_relationships` | 400 | (message only) | `relationships` isn't a JSON object, or isn't JSON-serializable. |
| `invalid_parent_names` | 400 | `field: "parent_names"` | `parent_names` isn't an array of tag-name strings. |
| `tag_not_found` | 404 | `tag`, `did_you_mean?` | The named tag has no identity row AND no notes carrying it. `did_you_mean` (a close match) is present only when found AND — for a tag-scoped session — itself in-scope. |
| `tag_in_use_by_tokens` | 409 | `tag`, `referenced_by[]` | Deleting or merging away this tag would orphan a tag-scoped token's allowlist. Revoke or re-mint the token(s) first. |
| `target_exists` | 409 | `target`, `conflicting` | `POST /tags/{name}/rename`'s `new_name` (or a sub-tag of it) already exists — use `POST /tags/merge` instead. |
| `tag_referenced_as_parent` | 409 | `tag`, `referencing_tags[]` | vault#552: `DELETE /tags/{name}` refused because another tag's `parent_names` still names this one — deleting would silently orphan that reference. Pass `?cascade=true` or `?detach=true` (synonyms — either strips the stale reference from every referencing tag's `parent_names`; neither deletes the referencing tags) to proceed. **Tag-scope generalization:** `referencing_tags` entries outside the caller's allowlist are replaced with a generic label — the delete stays refused either way (referential integrity is scope-independent). |
| `parent_cycle` | 409 | `tag`, `cycle[]` | vault#552: `PUT /tags/{name}`'s `parent_names` would create a cycle in the hierarchy (a direct A↔B, a longer transitive chain, or a bare self-parent). `cycle` is the offending path (e.g. `["A", "B", "A"]`). Nothing is persisted. **Tag-scope generalization:** a hop in `cycle` outside the caller's allowlist is replaced with a generic label; the caller's own tag (`tag`) is always in-scope and never redacted. |

### Query / search validation

| `error_type` | HTTP | Key fields | Meaning |
|---|---|---|---|
| `invalid_query` | 400 | `field`, `got`, `hint`, `code` | A structured-query or bracket-filter param is malformed: bad `limit`/`offset`, an unparseable date, an unknown `expand`/`search_mode` value, an incompatible `cursor`+`search`/`near` combo, a bracket-filter shape error, an unindexed field in an operator query, and other `QueryError` throws. `code` carries the finer-grained legacy vocabulary (`INVALID_QUERY`, `FIELD_NOT_INDEXED`, `UNKNOWN_OPERATOR`, `INVALID_OPERATOR_VALUE`, ...) for callers that already keyed on it. |
| `invalid_search_syntax` | 400 | `field: "search"`, `got`, `hint` | `search_mode: "advanced"` raw FTS5 syntax that FTS5 itself rejected. Distinct from `invalid_query` — literal mode (the default) cannot produce this, since the query is escaped before FTS5 ever sees it. |
| `cursor_invalid` | 400 | (message only) | The `cursor` string is malformed, not base64url, not JSON, or fails schema validation. Restart iteration with a fresh (empty) cursor. |
| `cursor_query_mismatch` | 400 | (message only) | The `cursor` was minted for a different query (its embedded hash doesn't match this call's filters). Drop the cursor and restart. |

### Not found / method / transport

| `error_type` | HTTP | Key fields | Meaning |
|---|---|---|---|
| `not_found` | 404 | `id?`/`note_id?` (varies by endpoint) | Generic resource-not-found: a note, an anchor/source/target note reference, a vault, or (for a tag-scoped session) a note outside the token's allowlist — 404, never 403, so scope boundaries don't leak existence. An unknown vault's `404` has no `error_type`: `/vault/<name>/…` through the hub is the plain text `not found`, from the vault itself `{"error": "Vault not found", "vault": "<name>"}`. |
| `method_not_allowed` | 405 | — | The HTTP method isn't supported on this route. |
| `invalid_json` | 400 | — | The request body failed to parse as JSON. |
| `invalid_request` | 400 | `field?`, `hint?` | A required param/field is missing or the wrong shape (e.g. `find-path`'s `source`/`target`, tag-merge's `sources`/`target`, a JSON body that parsed but isn't the expected object — `null`/a bare number/an array to `POST /notes`, a non-array `notes` — or a `POST /upload` body that isn't parseable as `multipart/form-data` at all — vault#588). |
| `missing_required_field` | 400 | `field?`, `hint?` | A specific named field is required and absent (e.g. attachment `path`/`mimeType`, storage upload `file`). |
| `payload_too_large` | 413 | `limit`, `got` | The JSON request body exceeds the 10MB cap on the mutating routes (`POST /notes`, `POST /notes/{id}/attachments`, `PATCH /notes/{idOrPath}`, `PUT /tags/{name}`, `PATCH /vault`). Parallel to `file_too_large` (the 100MB `/upload` cap); use the binary `/upload` path for large attachments. |
| `tag_scope_violation` | 403 (REST) / forbidden (MCP) | `scoped_tags` | A tag-scoped token attempted a write outside its allowlist. |
| `skill_needs_admin` | 403 (REST) / -32600 (MCP) | `message`, `hint` | A key without admin, or a member of a shared vault at any level, tried to make, change or unmake a skill (a record of type `skill`, any case). A skill is instructions every connected AI may follow, so only an admin key, or a pack installed with `add-pack`, adds or changes one (T-476). Reading skills needs no admin; deleting one stays at write, as for any record. |
| `applet_needs_admin` | 403 (REST) / structured refusal (MCP) | `message`, `hint` | A key without admin, or a member of a shared vault at any level, tried to create, edit, retype into, untype, or remove an applet (a record of type `parachute/applet`, any case). An applet is executable code that runs inside the Parachute app, so only an unscoped admin key, or a pack/import below the door, may write one (T-685). Reading and running applets (and `POST /api/applets/check`) need no admin. |
| `type_exists` | 409 | `type`, `message`, `hint` | `PUT /api/types/{name}?if_exists=error`, and the name is already a type or a plain tag. Nothing was written. |
| `field_exists` | 409 | `type`, `fields`, `message`, `hint` | `PUT /api/types/{name}?if_field_exists=error`, and the type already has `fields`, of its own or from a parent. Nothing was written. `GET /api/types/{name}/effective` lists them all; `GET /api/types/{name}` only its own. |
| `skill_relabel` | 409 (REST) / -32600 (MCP) | `message`, `hint`, `tag`, `records` | A type change would turn records that already exist into skills: a parent that is `skill` or a type under it (`PUT /api/types/:name`, `PUT /api/tags/:name`, `manage-types`), or a rename or merge into one. Admin doesn't lift it: it would make skills of records nobody passed through the skill rule, whoever wrote them. Make the type a kind of skill while it has no records, or add the skill type to each record (T-476). |
| `internal_error` | 500 | — | An invariant the server expected to hold didn't (e.g. a just-created note not found on immediate re-read). Rare; file an issue if seen. |

### Vault config (`PATCH /api/vault`)

| `error_type` | HTTP | Key fields | Meaning |
|---|---|---|---|
| `invalid_audio_retention` | 400 | `field`, `got`, `hint` | `config.audio_retention` isn't one of `keep`, `until_transcribed`, `never`. |
| `invalid_auto_transcribe` | 400 | `field`, `got`, `hint` | `config.auto_transcribe.enabled` isn't a boolean. |
| `invalid_search_auto_hybrid` | 400 | `field`, `got`, `hint` | `config.search.auto_hybrid` isn't `true`, `false` or `null`. A `PATCH` body carrying `config.search` from a non-admin is `403 insufficient_scope`. |
| `insufficient_scope` | 403 | `required_scope: "vault:admin"`, `granted_scopes` | The body carries `description` and the token lacks admin for this vault (since 0.9.1 with no exception for write, T-573). |
| `tag_scope_violation` | 403 | `scoped_tags` | The token is tag-scoped. Description and config are vault-wide, so a tag-scoped token can't PATCH here at any verb. |

### Storage upload/serve

| `error_type` | HTTP | Key fields | Meaning |
|---|---|---|---|
| `file_too_large` | 413 | `limit`, `got` | Upload exceeds the 100MB cap. |
| `blocked_upload_extension` | 400 | `extension` | The extension is on the active-content blocklist (`.html`, `.svg`, `.js`, `.css`, ...) — same-origin XSS surface if served back. |
| `invalid_path` | 400 | — | A record's `path` isn't text, holds a NUL byte or has a `..` part. Nothing was written. |
| `invalid_path` | 403 | — | The requested storage path resolves outside the vault's assets directory (traversal guard). |
| `invalid_request` | 400 | `hint` | The body isn't parseable as `multipart/form-data` at all (bad boundary, truncated body, wrong `Content-Type`) — vault#588. Distinct from `missing_required_field`, which is a well-formed multipart body missing the `file` field. |

### Transcription retry (`POST /notes/{idOrPath}/retry-transcription` / `POST /records/{idOrPath}/retry-transcription`)

| `error_type` | HTTP | Meaning |
|---|---|---|
| `invalid_query` | 400 | `attachment_id` is not a non-empty string, `diarize` / `transcription.diarize` is invalid or conflicting, or the targeted attachment is not transcribable audio/video media. |
| `not_found` | 404 | The target note/record does not exist, or the requested `attachment_id` does not exist on that note. |
| `transcription_pending` | 409 | The targeted attachment is already queued or being transcribed (a row only waiting out a transient failure's backoff is re-armed instead). |
| `not_failed` | 400 | The transcript note's status isn't `"failed"` — only failed transcripts can be retried. |
| `missing_attachment_id` | 400 | The transcript note has no `transcript_attachment_id` to locate the original audio. |
| `attachment_missing` | 404 | The original audio attachment row no longer exists. |
| `audio_missing` | 404 | The original audio file no longer exists on disk (already unlinked, e.g. by retention policy). |
| `no_failed_attachment` | 400 | (note-level retry) The note has no audio/video attachment with a failed transcription to retry. |
| `engine_broken` | 409 | The transcription engine is latched broken (wrong-arch binary or failed boot probe). |
| `missing_provider` | 409 | No transcription engine is configured or available (e.g. `transcription.engine=off`). |

## Lines and find — a note read as a file

```
GET /vault/{name}/api/notes/{id}?lines=120-160
→ { ...note fields (no "content"),
    "body_rev": "9f86d081884c7d65",
    "lines": { "from": 120, "to": 160, "total": 391,
               "text": "120\tfunction weekTotals(…\n121\t  const keys = …" } }

GET /vault/{name}/api/notes/{id}?find=timeout&context=1
→ { ...note fields (no "content"),
    "body_rev": "9f86d081884c7d65",
    "found": { "count": 3, "lines": [9, 15, 21], "total": 391,
               "text": "8\t  retries: 2,\n9\t  timeout: 3000,\n10\t  backoff: 250,\n--\n…" } }
```

- `lines=from-to` (also `from-` to the end, or one number): lines are numbered from 1 and split on line breaks.
  `text` is `<n>\t<line>` per line; the number and tab are not part of the note. A range past the end returns the
  lines there are. `400 invalid_lines` for anything else.
- `find=text`: plain text, letter case ignored. `lines` lists the matching line numbers (the first 50; `more: true`
  when there are more; `count` counts them all). `text` shows them with `context` lines each side (default 1, at
  most 5), `--` between blocks. `lines=` beside it narrows the search.
- One note only (`/notes/{id}`, `/records/{id}`); not combinable with `content_offset`/`content_length` or
  `include_content=false`.
- The MCP face is the same: `query-records { id, lines: {from, to} }`, `{ id, find, context }`.
- Both `lines` and `find` return `body_rev` (a 16-hex SHA-256 prefix of the stored body, beside `updatedAt`). Use the
  lines with `PATCH` `content_edit` (`{from, to, text}`) and pass `body_rev` as `if_body_rev`: every body write moves
  `body_rev` — including machine writes with `skipUpdatedAt` (transcripts, triggers) that leave `updatedAt` untouched
  for people.

For a note with no line breaks (one very long line), use the byte window below.

## Content range — bounded reads for large notes

MCP responses are size-limited: a 100KB transcript can't come back from one
`query-notes` call, and a remote MCP client has no `curl | head -c` escape
hatch. `content_offset` / `content_length` page through note *content* in
byte windows (orthogonal to `cursor`, which pages through note *lists*):

```
GET /vault/{name}/api/notes/{id}?content_offset=0&content_length=65536
→ { ..., "content": "<first ≤64KB>",
       "content_offset": 0,            // effective start (see alignment below)
       "content_total_length": 118034, // full size, UTF-8 bytes
       "content_next_offset": 65530 }  // pass back as content_offset; null when done
```

Loop until `content_next_offset` is `null`; concatenating the slices
reconstructs the content byte-for-byte (the reassembly invariant is pinned
by a property test).

**Unit + alignment.** The unit is **UTF-8 bytes** (same as `byteSize` on the
lean `NoteIndex`). Slices always end on a codepoint boundary *within* the
budget — never over `content_length`, but up to 3 bytes under when a
multi-byte character straddles the cut (which is why the example above
resumes at 65530, not 65536). An offset landing mid-codepoint (only possible
when you compute offsets by hand — chained `content_next_offset` values are
always aligned) is aligned **down** to the codepoint's leading byte so no
bytes are skipped; the effective start is echoed back as `content_offset`.

**Rules.**

- `content_offset` ≥ 0 (default 0); `content_length` ≥ 4 (the largest UTF-8
  codepoint, so every window makes progress). Invalid values → `400
  INVALID_QUERY`.
- Range params require content in the response. With
  `include_content=false` — or a list query left on its lean default — they
  error (`400 INVALID_QUERY`) rather than silently no-op.
- An offset at/past the end returns `content: ""` with
  `content_next_offset: null` (graceful loop termination, e.g. when the
  note shrank between calls).
- On **list** queries (with `include_content=true`) the same window applies
  to each note's content independently — every note reports its own
  `content_total_length` / `content_next_offset`. The primary use is a
  single large note.
- With `expand=true` (wikilink inlining) the range applies to the returned
  (expanded) content.
- Without range params, responses are byte-identical to the pre-pagination
  shape — no new fields appear.

The MCP face is identical: `query-notes` takes `content_offset` /
`content_length` as tool params and returns the same response fields.

## Guarantees

Contracts verified by the 2026-07-09 nine-persona deep test (ground-truth
reproduced against a live REST API, not just unit-tested) but previously
undocumented — real properties of this vault, not aspirational ones. Every
item below has a companion regression test: append/prepend order, the
`if_updated_at` conflict, `path_conflict` on a create race, and the metadata
merge all live in `core/src/contract-concurrency.test.ts`; the
`state_transition` compare-and-set (a second write whose `from` no longer
matches gets rejected, unchanged) lives in `core/src/enforced-writes.test.ts`.

- **`append`/`prepend` preserve commit order under concurrent writers —
  atomically, with no precondition.** `content = content || ?` (or the
  frontmatter-aware prepend variant) runs as ONE SQL `UPDATE` under the
  write lock — two callers appending to the SAME note never overwrite each
  other, and every append/prepend lands in the order its call actually
  committed in, never reordered and never dropped. This is why
  `append`/`prepend`-only updates are EXEMPT from the `if_updated_at`
  precondition (see the `precondition_required` row above) — there's no
  lost-write window to guard against.
- **`state_transition` is a real compare-and-set, not read-then-write.**
  `update-note`'s `state_transition: {field, from, to}` rides the SAME
  conditional `UPDATE` as `if_updated_at` — `... WHERE
  json_extract(metadata,'$.field') IS ?` — so the check and the write are
  one atomic statement. Two callers racing to transition the same field can
  never both observe `from` and both commit; exactly one succeeds, the
  other gets `transition_conflict` (409) naming the `current` value that
  beat it. Safe to use as a state machine's advance-step primitive without
  a separate read-check-write round trip.
- **Metadata updates MERGE — they never clobber untouched fields.**
  `PATCH .../notes/{idOrPath}` and MCP `update-note`'s `metadata` field
  follow RFC 7386 merge-patch: keys you pass overwrite, keys you omit are
  left exactly as they were, and an explicit `null` value DELETES that key
  (the only way to remove a metadata field — see the `Note` shape notes
  above). A partial `metadata: {"status": "done"}` patch on a note with
  five other metadata fields leaves all five untouched. (`create-note`'s
  `if_exists: "replace"` mode is the deliberate exception — it's an
  explicit wholesale-overwrite opt-in, not the default merge behavior; see
  its docs above.)
- **`path_conflict` on a create race — never a silent overwrite.** Two
  callers creating a note at the SAME `path` at the same time: exactly one
  INSERT wins (the `idx_notes_path_unique` partial index is enforced at the
  SQLite layer, not application-checked-then-written), the other gets `409
  path_conflict` — never a silently-overwritten note, never two notes
  sharing a path. `create-note`'s `if_exists: "ignore"/"update"/"replace"`
  (vault#555, see above) turns this same race into a clean idempotent
  upsert instead of an error the caller has to retry by hand.
- **`if_updated_at` conflict shape is a full diagnostic, not a bare 409.**
  A losing optimistic-concurrency write gets `409 conflict` carrying
  `note_id`, `path`, `current_updated_at` (what's actually on disk right
  now), and `your_updated_at` (the stale token you sent) — enough to decide
  programmatically whether to re-read-and-retry or surface a merge conflict
  to a human, without a follow-up GET just to find out what changed.

## Endpoints

The rest of this section documents every endpoint reachable on the REST
surface. Auth scope and HTTP method are noted on each.

### Server-level (cross-vault)

#### `GET /health` — no auth (vault names elided)
Liveness ping. Unauthenticated callers get `{status: "ok"}`; authenticated
callers also get `{vaults: string[]}`.

Both also get `transcription`, the running server's live engine state, which
`parachute-vault transcription status` reads (a latched `engine_broken` shows
there, not only in the files on disk): `status` (`ready` | `starting` |
`engine_broken` | `unavailable`), `ready`, `active`, `provider`, `error_code`
(`engine_broken` | `missing_provider` | `null`) and `fix_command`. An admin
also gets `reason` and `restart_required`; the reason can name install paths
and a crash's stderr, so an anonymous caller doesn't get it (as with
`embeddings`). The block is left out if the engine's files can't be read.

#### `GET /auth/status` — no auth
Tells a first-contact client what auth shapes the server accepts: whether
there's an owner password set, TOTP enrolled, vaults configured, and
whether any tokens exist (`hasTokens`: `boolean | null`). Used by the hub
and the Notes PWA's connect flow. Honors the global `discovery: disabled`
flag (returns 404 when discovery is off).

#### `GET /vaults/list` — no auth
Public vault-name discovery. Honors `discovery: disabled` (returns 404
when off).

```json
{ "vaults": ["default", "work"] }
```

#### `GET /vaults` — `vault:read` (any vault)
Vault metadata for every vault on the server.

```json
{
  "vaults": [
    { "name": "default", "description": "...", "created_at": "2026-..." }
  ]
}
```

### Per-vault landing

#### `GET /vault/{name}` — `vault:<name>:read`
Single-vault landing payload — name, description, createdAt, and stats in
one round trip. A token for this vault with no vault verb gets `403
insufficient_scope` (`required_scope: "vault:read"`); before T-419 it got the
payload. A tag-scoped token's `stats` count only the notes it can see (see
`GET /api/vault` below).

```json
{
  "name": "default",
  "description": "My knowledge graph",
  "createdAt": "2026-01-01T00:00:00.000Z",
  "stats": { "totalNotes": 617, "topTags": [...], "notesByMonth": [...], ... }
}
```

#### `GET /vault/{name}/.parachute/info` — no auth
Service-info card the hub fans out to render module tiles.

#### `GET /vault/{name}/.parachute/icon.svg` — no auth
Module-tile icon.

#### `GET /vault/{name}/.parachute/config/schema` — no auth
JSON Schema (draft-07) describing this vault's per-vault configurable shape —
what the hub admin SPA renders as a form (`audio_retention`, `autoTranscribe.enabled`).

#### `GET /vault/{name}/.parachute/config` — `vault:<name>:admin`
Current effective per-vault config values. Shape mirrors the schema.

```json
{
  "audio_retention": "keep",
  "autoTranscribe": {
    "enabled": true
  }
}
```

#### `GET /vault/{name}/api` — `vault:<name>:read` (T-797)
The API describing itself to whoever holds a key: base URL, MCP URL, the auth header, the endpoints this key may
call (a read key sees no write or admin routes, a write key no admin routes), the key rules, the write and query
shapes (a field declaration's keys, create with `if_exists`, update with `{add, remove}`, `sort`, cursor paging, `%2F`
for a name with a `/`, how to read `X-Parachute-Warnings`), each error type's fix page, and the vault (its types and
their fields) in REST's words; no MCP tool is named. `text/markdown` by default; JSON (`vault`, `base_url`, `auth`,
`endpoints`, `rules`, `shapes`, `errors`, `projection` with REST `query_hints`, `brief`) with
`Accept: application/json` or `?format=json`. A read key gets no write shapes and no upload route. No key: `401`,
nothing else.

### Records (`/api/records`, `/api/types`) — from 0.9.1

"Record" is the noun. `/vault/{name}/api/records[/...]` is every `/api/notes` route below under its new name
(list, get, create, patch, delete, batch, versions and restore, attachments, retry-transcription), with the same
scopes and gates, in the words of the MCP record tools (`query-records`, `create-record`, `update-record`,
`delete-record`; one translator serves both, `core/src/rest-records.ts`):

| `/api/notes` | `/api/records` |
|---|---|
| `content`, `metadata`, `content_edit` | `body`, `fields`, `body_edit` |
| a batch `{notes: [...]}` / `{notes, next_cursor}` | `{records: [...]}` / `{records, next_cursor}` |
| `?include_content`, `?include_metadata`, `?content_offset`, `?content_length` | `?include_body`, `?include_fields`, `?body_offset`, `?body_length` |
| `note_id` in an answer (a version row, a conflict) | `record_id` |
| `tags`: every name on the note, `types` beside it | `tags`: plain labels only; `types`: what it is |

A person's own field names are never renamed (a field called `content` stays `content` inside `fields`).

- **Writes.** `types` names a record's types (`types: ["task"]`; on PATCH `types: {add, remove}`); `tags` holds plain
  labels, a list on create and `{add, remove}` on PATCH, where a flat `tags` list of plain names is refused
  (`400 invalid_request`, `field: "tags"`; 0.9.1 and older answered `200` and changed no tag). An upsert
  (`if_missing: "create"`) takes one, see `PATCH` below. A user type passed in `tags` (create or patch, single or
  batch, on REST and on MCP `create-record`/`update-record`) is auto-filed into `types` (preserving sibling plain tags and any existing `types`, and still
  enforcing tag scope and strict schema validation) with a soft `type_in_tags` warning in the JSON `warnings` array
  (a batch answered as an array carries each record's warnings on that record). On PATCH, a flat `tags` list holding
  a type becomes `types: {add}` plus `tags: {add}` for the plain names beside it. A type's name in `tags` beside a
  batch's `records` belongs to no record and is refused (`422 tag_kind`).
  Reserved and built-in platform names (`parachute/*` built-ins, legacy `parachute-*`, reserved `parachute*`, and
  absent old plain platform words like `applet`/`skill`) remain hard-refused (`422` with `tag_kind`,
  `reserved_namespace`, or `old_platform_name`), and nothing is written. A body that names an old word beside its new
  one (`body` and `content`) is refused: `400 {error_type: "invalid_query", field: "body"}`. An old word alone is
  still taken.
- **`GET /api/records?type=<name>`** — records of that type and its subtypes (`event` finds `event/meeting`); several
  types match any of them (`&tag_match=all`: all of them); with `?tag=`, records carrying all of them. A plain tag's name is refused with the fix
  (`422 tag_kind`, use `?tag=`). An empty `?type=` is no filter.
- **`GET /api/types`** — every type (schema 34: types only, no `kind`; built-in `parachute/*` types only with
  `?include_hidden=true`) with its `count` and `expanded_count`, as MCP `list-types`; `?include_schema=true` adds
  each one's fields and parents. **`GET /api/types/{name}`** (or
  `?name=`) — one in full, as `list-types {name}`. **`PUT` / `DELETE /api/types/{name}`**, `POST /api/types/merge`
  and `POST /api/types/{name}/rename` are `/api/tags`' writes under the new name, and need `vault:admin`, with one
  exception: `PUT /api/types/{name}` with `vault:write` may define a type nobody has defined yet and widen any type
  (a field, values added to a field's list, a description it lacks, a plain tag in use made a type), as MCP
  `manage-types` may (`contracts/write-defines-types.md`). Built-in `parachute/*` types refuse every write
  (`builtin_type_locked`), admin and `force` included. Since schema 34, `/api/tags` lists plain tags only: a `PUT`
  with `fields`, or a read of a type's name, answers `422 use_types_endpoint` with the `/api/types/{name}` fix.
- **`PUT /api/types/{name}?if_exists=error`** makes a type and never changes one: `409 type_exists` when the name is
  already a type or a plain tag, checked in the same transaction as the write. `if_exists=update` is the default.
  **`?if_field_exists=error`** adds fields and changes nothing else (any key but `fields` is a `400`): `409 field_exists` with `fields` when the type has one
  of those sent, of its own or from a parent, and `404 tag_not_found` when there is no such type. `update` is the default.
  A vault up to 0.9.1 ignores both.
- **A type you hide** (`PUT /api/types/{name}` with `{"hidden": true}`) stays out of a query that doesn't ask for it by
  type, tag or path (or `include_hidden=true`), and is one line in the brief an AI gets on connecting (`Hidden: ai-chat
  (812), ask by type.`). Its records have no vectors: hiding the type drops them, showing it again makes them anew. Asked
  for, they are found by their words, not by meaning.

**`/api/notes` is leaving.** It answers as before through 0.9, and every answer (success or error) carries
`Deprecation: true` and `Link: </vault/{name}/api/records/...>; rel="successor-version"`. Each `/api/notes` route's
use is counted in the home's `run/deprecations.json` (under `names`); `/api/records` and `/api/types` are counted
under `adopted`. At 1.0 `/api/notes` answers `410 Gone` with the route to use (SPEC v2 §5.1).

### Notes

The routes below are 0.8's note door; each one is also served under `/api/records` in record words (above).

#### `GET /vault/{name}/api/notes` — `vault:read`
Query notes. Returns `NoteIndex[]` by default (lean shape). Many filter
modes coexist; the canonical query body is sketched in the cursor section
above. Each result carries `validation_status` when any tag it carries
declares `fields` (vault#555 — additive, absent entirely for a vault that
declares no tag schemas; same attachment rule as create/update responses,
now extended to reads).

Query params:

- **Output shape**
  - `include_content=true|false` — return `Note[]` (full body) instead of
    the default lean `NoteIndex[]`.
  - `content_offset=N&content_length=M` — byte window over each returned
    note's content (requires `include_content=true` here; the lean default
    has no content to slice). See "Content range — bounded reads for large
    notes" above for units, alignment, and the response fields
    (`content_total_length`, `content_next_offset`).
  - `include_links=true` — fold each note's first links each way into the
    result rows as `links: {out: [item], in: [item]}`: at most 5 each way,
    each item with its `relationship` and `via` (schema 35, T-655 D12; see
    [Links (schema 35)](#links-schema-35)). The object form reads one page
    of each record's links instead.
  - `include_broken_links=true` — fold each note's DANGLING outbound links
    (a `[[wikilink]]` or structured `links` target that never resolved to a
    note) into a `broken_links: [{target, relationship}]` field, `[]` when
    none (vault#555). One batched query for the whole page, same shape as
    `include_links`.
  - `include_ambiguous_links=true` — fold each note's AMBIGUOUS outbound
    links (a `[[wikilink]]` or structured `links` target that matched TWO OR
    MORE notes, so no link was created) into an
    `ambiguous_links: [{target, relationship, candidate_count}]` field, `[]`
    when none (vault#581). Same one-batched-query-per-page shape as
    `include_broken_links`.
  - `include_link_count=true` — add `linkCount`, the inbound + outbound
    edge-row count (a self-loop counts as 2), without hydrating link objects.
    `link_count_direction=both|outbound|inbound` selects the counted direction
    (default `both`). For tag-scoped tokens, an edge counts only when both
    endpoints are visible, in all three directions. Unscoped counts are unchanged.
  - `include_attachments=true` — fold each note's attachments into the
    result rows.
  - `include_metadata=...` — comma-separated allowlist of metadata keys;
    other keys are stripped.
  - `format=graph` — reshape into `{nodes, edges}` for force-layout
    visualizations. Pairs with `include_links=true` to populate `edges`.

- **Selection by id / path**
  - `id=<id-or-path>` — fetch a single note. (Equivalent to
    `GET /api/notes/{id}` for the bare-fetch case but allows folding into
    the same response shape.)
  - `ids=a,b,c` — multi-fetch. Practical limit ~50 IDs due to URL length;
    for larger batches call multiple times.

- **Tag / link / structural filters**
  - `tag=foo,bar` — comma-list to pass multiple. Repeating the param
    (`tag=foo&tag=bar`) accumulates, and the two forms compose
    (`tag=foo,bar&tag=baz` → three tags) — same as `extension` (vault#659).
  - `tag_match=all|any` — default `all` (or `any` when more than one tag
    is supplied without an explicit `tag_match`).
  - `exclude_tag=foo` — exclude notes carrying this tag. Comma-list form
    (`exclude_tag=foo,bar`) and repeated params (`exclude_tag=foo&exclude_tag=bar`)
    both accumulate.
  - `has_tags=true|false`.
  - `has_links=true|false` — presence of an inbound or outbound link. For a
    tag-scoped token, both endpoints must be visible: `true` selects notes
    with at least one such edge, `false` selects notes with none. Both
    polarities are decided after the page is drawn, so a scoped page can
    come back shorter than `limit` while more results remain. The filter
    does not participate in a scoped cursor's query hash. Unscoped behavior
    is unchanged.
  - `has_broken_links=true|false` — presence filter on dangling outbound
    links (vault#555): `true` returns only notes with at least one
    unresolved `[[wikilink]]` or structured `links` target; `false` returns
    only notes with none. Backed by the same `missing` link rows
    `GET /vault/{name}/api/unresolved-wikilinks` enumerates; a target
    created later backfills the edge automatically and the note drops out
    of `has_broken_links=true` on the next call.
    **Tag-scoped tokens** get the answer computed on the notes they can see
    (vault#239): a target whose candidates are ALL outside the token's scope
    matches nothing in that token's sub-vault, so it counts as broken for it
    even though the vault-wide record calls it ambiguous or its content wikilink
    resolves to an invisible note (vault#714). Resolved structured links to
    invisible notes are suppressed from degree/presence/links but are not
    named in `broken_links`: storage retains only the target id, not the
    original caller string, and the hidden target's path must not be disclosed.
    Without that, the note would only become "broken" once the last invisible candidate was
    deleted — an oracle for a naming collision the token cannot see. Both
    polarities are decided after the page is drawn (the filter is not pushed
    into SQL for a scoped token), so a scoped page can come back shorter than
    `limit` while more results remain, and the filter does not participate in
    a scoped cursor's query hash.
  - `has_ambiguous_links=true|false` — presence filter on AMBIGUOUS outbound
    links (vault#581): `true` returns only notes with at least one
    `[[wikilink]]` or structured `links` target that matched two or more
    notes — so no link was created and none was guessed at; `false` returns
    only notes with none. **Disjoint from `has_broken_links`**: a dangling
    target matched NOTHING, an ambiguous one matched too much, and a note is
    never reported under both for the same target. Backed by the
    `ambiguous` link rows — the same record the `ambiguous_link`
    warning on `POST`/`PATCH /notes` draws from, so the collision stays
    findable after the write instead of living only in that response. It
    self-heals: delete or rename one of the colliding notes and the
    reference resolves for real (the note drops out of
    `has_ambiguous_links=true` and gains the link); delete them all and it
    demotes to an ordinary broken link. (For a tag-scoped token that demotion
    has already happened at read time — see `has_broken_links` above.) Safe on a vault where no link has
    ever been ambiguous — `true` matches nothing, `false` is a no-op.
    **Tag-scoped tokens** get the answer computed on the notes they can see:
    each collision's candidates are re-counted against the token's scope and
    only counts as ambiguous when two or more remain, so a collision between
    a visible and an invisible note is not reported (and, symmetrically, is
    not excluded from `has_ambiguous_links=false`). Like every scoped read,
    the page is narrowed after it is drawn, so a scoped page can come back
    shorter than `limit` while more results remain.
  - `path=foo/bar` — exact path match.
  - `path_prefix=foo/` — startswith. Matched literally: `%` and `_` in the
    prefix are escaped, so `path_prefix=_tags/` does not also match
    `atags/…` (vault#659). ASCII case-insensitive.
  - `exclude_path_prefix=.parachute/` — drop notes whose path matches any
    of these prefixes (vault#628). Same LIKE matching as `path_prefix`. A
    note with no path is not excluded. Comma-list form
    (`exclude_path_prefix=a/,b/`) and repeated params
    (`exclude_path_prefix=a/&exclude_path_prefix=b/`) both accumulate.
  - `extension=md&extension=csv` — filter by file extension (vault#328).

- **Date filters**
  - **Bracket-style** (the query-string date filter): `meta[created_at][gte]=ISO`,
    `meta[updated_at][lt]=ISO`, etc. Composes with arbitrary metadata
    filters through the same grammar. Only `gte` (inclusive lower) and `lt`
    (exclusive upper) are accepted on the `created_at` / `updated_at` columns.
  - **Removed (vault#288)**: the flat `date_field` / `date_from` / `date_to`
    query params (and the legacy bare `date_from`/`date_to` shape) were removed
    in 0.6.4 and are now silently ignored — a request that passes only flat date
    params comes back unfiltered. Use bracket-style. (The MCP `query-notes`
    `date_from` / `date_to` shorthand is a separate, supported convenience and
    is unaffected.) Since vault#550, passing any of them now ALSO surfaces a
    `removed_param` entry on the [warnings channel](#honest-queries--warnings-channel--structured-invalids-vault550) — still ignored, no longer silent.
  - An unparseable value on either bound (`meta[created_at][gte]=not-a-date`)
    is a `400 invalid_query` (vault#550) — see the warnings-channel section.

- **Metadata filters (bracket-style)**

  | Pattern | Meaning |
  |---|---|
  | `meta[field]=value` | exact match on the JSON, indexed or not (see below) |
  | `meta[field][eq|ne|gt|gte|lt|lte]=value` | comparison ops |
  | `meta[field][exists]=true|false` | presence check |
  | `meta[field][in]=a,b,c` or `meta[field][in][]=a&meta[field][in][]=b` | set membership |
  | `meta[field][not_in]=...` | set non-membership |

  Mixing shorthand and operator form on the same field is rejected.

  **Every operator works on any field** (0.9.2). On a field declared
  `indexed: true` in a tag schema (`PUT /api/tags/{name}`) operators route
  through the generated column backing the index. On any other field they
  read every record's JSON that the other filters leave and give the same
  rows the indexed column would, comparing the way a column of the field's
  declared type does (`string`/`date`/`reference` as text;
  `integer`/`boolean`/`number` as numbers; an undeclared field compares a
  number-like value as a number and other text as text). The reply carries a
  `scan` warning in `X-Parachute-Warnings` naming the fields; declare them
  `indexed: true` to make the query fast (a `number` field can't be indexed).
  The plain shorthand (`meta[field]=value`) has always read the JSON and
  carries no warning.

  A query string carries no types, so a shorthand value that is exactly how
  JSON writes a boolean or number reads as one: `meta[done]=true` finds a stored
  `true`, and `meta[streak]=4` a stored `4`. Each also finds the same text stored
  as a string. Anything else is a string: `meta[zip]=01234` finds only `"01234"`.
  A number doesn't match a boolean, or the other way round.

- **Metadata filters (JSON alias)**
  - `metadata=<json>` — the JSON-object form of the same filter, e.g.
    `metadata={"status":{"eq":"open"},"priority":{"gte":3}}`. This is
    **symmetric with the nested `metadata` object the MCP `query-notes` tool
    takes** — paste the same object you'd send over MCP, URL-encoded.
    Shorthand equality works too: `metadata={"status":"open"}` lowers through
    the `json_extract` fallback. JSON preserves real number/boolean types, so
    `{"priority":{"gte":3}}` compares numerically.
  - **Not both.** Pass metadata filters as *either* the JSON `metadata=` param
    *or* the bracket `meta[field][op]=` form, not both — supplying both is a
    `400 INVALID_QUERY` (we won't silently pick a winner). The `metadata=`
    alias does compose with bracket *date* filters (`meta[created_at][gte]=…`),
    which are a separate axis.

- **Full-text search** (vault#551 — literal-by-default)
  - `search=query` — switches to FTS mode. Returns a bare array (lean
    `NoteIndex[]` by default, `Note[]` with `include_content=true` — same
    lean/full-shape default as the structured-query path). Optional `tag=`
    filters compose. `limit` defaults to 50. Incompatible with `cursor`.
  - **Literal by default.** Your query text is escaped and phrase-quoted
    before it reaches FTS5: control bytes (NUL and other C0/DEL characters)
    are sanitized to token separators, then split on whitespace, each token
    wrapped in `"..."` with internal `"` doubled, joined with spaces
    (implicit AND). This is the fix for ordinary punctuation silently
    returning `[]` — `search=didn't`, `search=eleven-day capping delay`,
    and `search=18.6` all now find their matches; before vault#551 the bare
    hyphen was parsed as an FTS5 NOT-operator and the apostrophe/decimal
    point broke the FTS5 parse outright. Because every input is sanitized +
    escaped before FTS5 sees it, literal mode can never surface an FTS5
    syntax error (a residual parser error would surface *structured*, never
    a 500 — see [`invalid_search_syntax`](#honest-queries--warnings-channel--structured-invalids-vault550) above).
  - `search_mode=advanced` opts back into RAW FTS5 query syntax — the
    pre-vault#551 behavior, unchanged: boolean operators (`AND`/`OR`/`NOT`),
    manual phrase quoting (`"exact phrase"`), and prefix matching
    (`term*`) are honored as syntax. A malformed advanced query now throws
    a structured `400 invalid_search_syntax` (see above) instead of
    silently returning `[]`. `search_mode=hybrid` (0.9.3) ranks by keyword
    (any content word) and meaning together, fused by rank: each note carries
    `matched_by` and an RRF `score`, and one found by meaning its `similarity`; with no embedding provider it answers by
    keyword alone with a `semantic_unavailable` warning; `sort` is ignored
    (warning); a tag-scoped pass is ranked over the notes it can see. It is
    the same answer MCP gives. `search_mode` values other than
    `literal`/`advanced`/`hybrid` are `400 invalid_query`; passing `search_mode`
    without `search` is a no-op that surfaces an `ignored_param` warning.
  - **Breaking change / migration.** A caller who relied on raw FTS5 syntax
    working under the DEFAULT `search=` (no `search_mode`) — e.g. manual
    phrase quoting to force an exact match, boolean operators, prefix `*`
    — must add `search_mode=advanced` to keep that exact behavior. A
    manually-quoted phrase like `search="exact phrase"` still finds the
    same content under the new literal default (the embedded quote
    characters get escaped as content, and FTS5's tokenizer strips
    punctuation from BOTH the query and the indexed content the same way,
    so the match usually survives) — but is no longer being honored as
    phrase SYNTAX, which matters if you were relying on the phrase
    boundary specifically (e.g. `word1 word2*` prefix matching only inside
    the phrase).
  - **`sort` under search.** Default stays FTS5 relevance ranking
    (unchanged). An EXPLICIT `sort=asc` or `sort=desc` switches ordering to
    `created_at` instead — previously `sort` was silently ignored under
    `search=` (the REST doc used to claim "FTS owns its own ordering";
    that's now honored, not assumed).
  - **`empty_search` warning.** A query that's blank, whitespace-only, or
    (in literal mode) nothing but quote/whitespace/control characters
    short-circuits to `[]` with an `empty_search` warning instead of
    risking an FTS5 syntax error on a degenerate escaped phrase. See the
    warnings channel above.

- **Recall + ranking legibility** (vault#551 WS2B/C, schema v25 — Wave 7 of
  the Reliability & Usability Program; the title/path-indexing fix and the
  `did_you_mean` finding below both came out of the program's interim
  ground-truth-verified harness round, not the original 32-probe scorecard)
  - **Title (`path`) is now indexed, alongside `content`.** Before v25,
    `search=` only matched a note's BODY — a note's title/path was
    completely unsearchable, which was both a plain recall gap (users
    naturally expect a title match to be findable) and made "bias ranking
    toward title" impossible (there was nothing to bias). `search=` now
    matches a term appearing in EITHER the path or the content.
  - **Title matches rank far above body-only mentions.** The two indexed
    columns carry different bm25 weights (10:1, path:content) — a
    dedicated note whose title contains the search term outranks another
    note that merely references it once in passing body text. This is the
    fix for a repeatedly-observed harness finding: a clearly-on-topic
    dedicated note buried at position #3–4 behind incidental mentions.
  - **Field values are searched too (0.9.3).** `search=` also matches the text
    of a note's metadata values (strings as they are, booleans as the words true/false, numbers as
    text, lists and nested objects by their leaves; field names and nulls are
    left out). They sit in a third indexed column, `fields`, below the body:
    a note found only through a field value comes after every note found in
    its title or body. An edit that changes only metadata re-indexes at once.
  - **Attachment transcripts are searched too (T-701 C8).** `search=` also
    matches the words of an attachment's `metadata.transcript` (a finished,
    or a partial saved, transcription), so a voice memo with an empty body is
    found by what was said. Every transcript on a record sits in a fourth
    indexed column, `transcripts`, ranked just below the body and above field
    values. The index follows the attachment: a transcription that finishes,
    a retry or an edited transcript re-indexes at once, removing an attachment
    removes its words, and progress updates leave the index alone. Tag scope
    applies as to any other hit. In advanced mode the column can be named
    (`transcripts:word`).
  - **`score` field.** Every search result (`Note` or `NoteIndex` — carried
    onto the lean shape too, since search's default response IS
    `NoteIndex[]`) now carries a `score: number`. Higher is more relevant;
    the number is only meaningful as a RELATIVE comparison within one
    result set (different queries have no shared scale). Absent on every
    non-search response.
  - **`similarity` field.** A hit found by meaning (`semantic=true`, or
    `search_mode=hybrid`) carries the cosine of its best section to the
    question, in [-1, 1]. Hybrid's `score` is made from ranks, so only this
    tells a weak best hit from a strong one. Absent on a hit found only by its
    words. What counts as strong depends on the embedding model; the vault
    draws no line. What is compared is the record's name (the last segment of
    its `path`) with each section of its body; a record last saved before that
    (0.9.1 or older) is compared by its body alone until it is saved again.
  - **`hidden_type_no_vectors` warning.** Records of a type you hid have no
    vectors, so a search by meaning (`semantic=true`, or hybrid's meaning
    part) can't rank them. When the query asks for some, the warning says
    `records` (how many matched it) and `types` (those the query named).
  - **`superseded_by` field.** A search result (`search=` in every mode, and
    `semantic=true`) that another record links to with the relationship
    `supersedes` says so: `superseded_by: [{id, path}]`, the 5 newest, newest first. Absent
    when nothing replaces it. The order is not changed. A tag-scoped pass is
    told only of replacements it can see.
  - **Content-title boost (title axis, ratified 2026-07-17).** A SEPARATE
    signal from the `path` bm25 weighting above: literal-mode results
    (`search_mode=advanced` is unaffected — see below) whose `displayTitle`
    (the first non-empty line of CONTENT, not the note's `path`) contains
    every search term are moved ahead of body-only-match results —
    implemented as an in-memory post-rank pass over the already-fetched
    page, not a `notes_fts` schema change. Only applies to the default
    relevance ordering; an explicit `sort=asc`/`sort=desc` disables it (the
    caller asked for chronological order, not relevance). Within a tier,
    relative order is preserved (stable) — two results that both match, or
    both don't, keep the order FTS5 (or the explicit sort) gave them.
  - **Porter stemming.** The FTS5 tokenizer is now `porter unicode61`
    (previously bare `unicode61`) — regular English affixes match across
    forms: `search=firefighter` finds "firefighters", `search=microbe`
    finds "microbes". This does NOT cover irregular plurals with a
    consonant change (`wolf`/`wolves`, `knife`/`knives` — Porter is a
    suffix-stripping algorithm, not a dictionary) or synonyms
    (microbes/bacteria) — both out of scope for this wave; a genuinely
    irregular or synonymous term needs to be searched for directly.
  - **`search_any_word` fallback (T-476).** A literal search of 2+ words
    that no note holds all of answers with the notes holding any of its
    words (stopwords dropped), ranked by bm25 (more, rarer and title
    matches first), plus a `search_any_word` warning. A
    multi-word search with one word the vault never saw (`calendar events
    Tuesday afternoon` against a note saying "Tuesday 2pm dentist") used
    to return `[]`, which an AI read as "nothing planned".
  - **`search_did_you_mean` warning.** A search that returns ZERO results
    (after the any-word fallback)
    computes a cheap spelling suggestion (edit-distance against the FTS5
    index's own vocabulary, plus the vault's tag names) and, when one
    clears the similarity bar, returns a `search_did_you_mean` warning
    (`{code, message, query, did_you_mean}`) alongside the honest `[]` —
    e.g. `search=Vasqez` → `did_you_mean: "vasquez"`. Mirrors the tag
    `did_you_mean` above. Only computed on the already-rare zero-result
    path (never on the hot "found something" path), and only for UNSCOPED
    sessions — the suggestion is computed against the whole vault's
    vocabulary regardless of any tag-scoped token's allowlist, so
    surfacing it to a scoped caller would leak an out-of-scope note's
    content across the scope boundary (same "no leak" stance as
    `unknown_tag`/`did_you_mean` above). The closest CANDIDATE is found
    against the FTS5 vocabulary (the post-stemming index — cheap to scan,
    since it's small and deduped), but a stemmed candidate is never
    returned verbatim (vault#570): the suggestion is mapped back to the
    real dictionary word a note actually contains (`propolis`, not
    `propoli`) before it's returned. Irregular cases where the stem isn't a
    literal prefix of the original word are a known, accepted limitation
    (same class as the tokenizer gaps below) and fall back to the raw stem
    rather than nothing.
  - **Known tokenizer limitations (documented, not fixed — not worth
    fighting FTS5's tokenizer for):**
    - A fused decimal+unit token like `3.14mm` is ONE token to the
      tokenizer — `search=3.14` will NOT find content containing
      `3.14mm`. Search for the fused form itself, or a word boundary
      around it, instead.
    - Emoji and other non-alphanumeric symbol characters are dropped by
      the tokenizer entirely — they're not indexed and can't be searched
      for.
  - **Advanced-mode column-filter errors are wrapped.** `search_mode:
    "advanced"` raw FTS5 syntax can misparse a leading bare `-token` (NOT
    is a BINARY operator in FTS5 — `x -y`, not `-y` alone) as
    column-filter syntax (`column:term`), producing a raw
    `no such column: <token>` error that reads as if a column named after
    your search term was expected. The `invalid_search_syntax` `hint` now
    detects this pattern and explains the actual two likely causes (a
    leading `-` with no left-hand term, or a literal `column:` filter
    naming something other than `path`/`content`) instead of surfacing the
    bare FTS5 internals.
  - **Startup migration (schema v25).** Existing vaults get a one-time,
    idempotent startup pass (`migrateToV25`) that rebuilds `notes_fts` from
    its pre-v25 single-column (`content` only) shape into the two-column
    `path`+`content` shape with porter stemming, then repopulates it from
    every existing note. A fresh vault (created at v25+) gets the new shape
    directly from schema creation and never runs the rebuild. No note data
    is touched — this only rebuilds a derived search index, not `notes`
    itself.

- **Cursor pagination** (see [Cursor pagination](#cursor-pagination--the-since-last-checked-pattern))
  - `cursor=<opaque>` — switches response to `{notes, next_cursor}`.

- **Aggregation / rollup** — count/sum, optional group_by
  - `aggregate[op]=count|sum` with optional `aggregate[group_by]=<field|tag>`
    and `aggregate[field]=<numeric field>` — every OTHER filter above
    (`tag`, `meta[...]`/`metadata=`, date filters, write-attribution, ...)
    narrows the input set FIRST, exactly as a normal query would; the
    matching notes are then grouped and the response becomes
    `[{group, value}]` — one row per group — instead of `NoteIndex[]` /
    `Note[]`. `value` is the count (or sum, per `op`) for that group.
  - **Filtered total (vault#626):** `?aggregate[op]=count` with no
    `group_by` returns `[{"group":null,"value":N}]` — the count of the
    filtered set, including `value: 0` when nothing matches. Same row
    shape as a grouped rollup so parsers need no second envelope. MCP
    `query-notes` takes `{aggregate: {op: "count"}}`.
  - `aggregate[group_by]` is either the special value `tag` (group by tag
    MEMBERSHIP — a note carrying N of the tags present in the filtered
    result set contributes to N separate groups; a membership rollup, not a
    partition) or an indexed metadata field name. A non-`"tag"` value must
    be declared `indexed: true` in a tag schema, or the request 400s
    `FIELD_NOT_INDEXED` (filters and `order_by` scan a field that isn't
    indexed; an aggregate doesn't, since its reply has no warnings). Required for
    `sum`; optional for `count`.
  - `aggregate[op]=count` — number of matching notes per group, or the
    filtered total when `group_by` is omitted.
    `aggregate[op]=sum` additionally requires `aggregate[group_by]` and
    `aggregate[field]=<field>` — a SECOND indexed metadata field, numeric
    (declared `type: "integer"` or `type: "boolean"` — the only indexable
    numeric storage shapes; a bare `type: "number"` field is never indexed,
    and a `TEXT`-backed field can't be summed) — and sums that field's
    value per group.
  - A note whose `group_by` value is absent/unset collects into one
    `{group: null, value: ...}` row — standard SQL `GROUP BY` behavior, not
    silently dropped from the rollup. Ungrouped count always uses this
    same `{group: null}` row for the total.
  - **Mutually exclusive with `cursor`, `search`, and `semantic`** — a
    rollup has no pagination watermark or ranked-search shape to compose
    with; combining any of them is `400 invalid_query`
    (`field: "aggregate"`). It **does** compose with `near[...]`: the
    neighborhood id set is resolved first (tag-scope wall at every hop) and
    scopes the rollup before all other filters; the rollup spans the whole
    set (no LIMIT truncation). Subtree rollup, one request:
    `GET /notes?tag=task&meta[state]=open&near[note_id]=<X>&near[relationship]=parent&near[direction]=inbound&near[depth]=5&near[then][relationship]=node&near[then][direction]=inbound&aggregate[group_by]=owner&aggregate[op]=count`. Bun REST now rejects
    `aggregate[...]` combined with `search=` (`400 invalid_query`); earlier
    builds silently ignored `aggregate` there and returned plain note rows.
    `near[then][...]` without `near[note_id]` is a `400 invalid_query`
    (`field: "near"`), not silently ignored.
  - **Cloud-door coverage (vault#626).** Both cloud doors serve the
    rollup: MCP `query-notes` uses the core-driven aggregate surface, and
    REST parses `aggregate[...]` since cloud B2
    ([cloud#291](https://github.com/ParachuteComputer/parachute-cloud/pull/291)).
    REST enforces the same exclusions as bun: `search`, `semantic`, and
    `cursor` combined with aggregation return
    `400 invalid_query` (`field: "aggregate"`). The promoted vault-core
    pin also supplies the ungrouped filtered total to both cloud surfaces.
    `aggregate` + `near[...]` (including `near[then]`) works on the bun door
    now; the cloud door supports it only after cloud repins the vault-core
    version that includes it.
  - **Tag-scope respected.** A tag-scoped token's rollup is computed only
    over notes it can see — exactly like a normal query — AND, under
    `group_by: "tag"`, group NAMES themselves are scrubbed to the token's
    allowlist: a note visible via one tag but ALSO carrying an
    out-of-scope co-tag does not leak that co-tag as a group (the narrower
    "which notes count" restriction alone isn't sufficient once tag names
    are the output, not just note content).
  - Example: `GET /notes?tag=expense&aggregate[group_by]=category&aggregate[op]=sum&aggregate[field]=amount`
    → `[{"group":"food","value":142},{"group":"travel","value":900}]`.

- **Graph-neighborhood scope**
  - `near[note_id]=<id>` — restrict results to the graph neighborhood of
    this anchor.
  - `near[depth]=N` — default 2, capped at 5.
  - `near[relationship]=cites` — restrict the walked edges.
  - `near[direction]=` — both (default) | inbound = notes that link TO the current note (e.g. children via parent) | outbound = notes the current note links to. Applies at every hop.
  - `near[then][relationship|direction|depth]=` — optional second hop. A second directed walk starts from EVERY note in the first neighborhood (anchor included) and the result is the notes it reaches. `then` defaults: direction both, depth 1 (max 5). Use for "A's subtree via `parent`, then notes whose `node` link points into it". Cycles are safe (visited sets); tag-scope wall applies at every hop of both walks, and a scoped token anchoring on an invisible note gets 404.
  - Neighborhood scope applies before ordering, limit, and offset, together with tag and metadata filters; under `aggregate` it scopes the whole rollup.

- **Sort + paging**
  - `sort=asc|desc` — by `created_at`. Default `asc`. (vault#555 fix — this
    previously said "by `updated_at`"; that's only true in cursor mode,
    which forces `updated_at ASC` keyset ordering and rejects `sort=desc`
    outright. Outside cursor mode, `sort` orders by `created_at`.)
  - `order_by=<metadata field>` — sort by a metadata field instead of
    `created_at`. An indexed field sorts on its index; any other field is
    sorted by a scan, in the order an indexed column would give, with a `scan`
    warning (0.9.2; before, it 400'd `FIELD_NOT_INDEXED`). Two
    special values need no `indexed: true` declaration: `link_count` sorts by
    visible link DEGREE (see `include_link_count` above; under tag scope only
    edges whose endpoints are visible count, matching `linkCount`).
    `updated_at` (vault#585) sorts on the integer `updated_at_ms` mirror column — correct on
    non-canonical/imported timestamps, unlike a plain TEXT sort — with `id`
    as the tiebreaker instead of `created_at`.
  - `limit=N` — default 50, at most 1000 (T-700 F11): a larger `limit`
    returns 1000 with a `limit_clamped` warning (before, `limit=1000000`
    sent the whole vault in one response). A structured list paged by
    `offset` (no `cursor=`) answers a `limit` over 1000 with `400
    invalid_query` instead (a cut page would make offset paging skip
    notes); drop `offset` and page with `cursor=`. Must be a non-negative integer;
    `limit=-1` or a non-numeric value is a `400 invalid_query` (vault#550) —
    a negative limit used to silently mean "unlimited" (SQLite semantics
    leaking through).
  - `offset=N` — default 0. Same non-negative-integer validation.

- **Wikilink expansion**
  - `expand=true&depth=2` — recursively inline `[[wikilink]]` targets into
    the returned content. `include_content=true` is required to see the
    effect.

Error shapes notable to callers:

- `400 INVALID_QUERY` — unknown operator, cursor +
  incompatible param, a malformed `metadata=` JSON alias (parse failure, or a
  non-object value), or supplying both the `metadata=` alias and bracket
  `meta[...]` forms, etc.
- `400 invalid_query` (vault#550) — negative/non-numeric `limit` or `offset`,
  an unparseable date value in a bracket date filter, or (vault#551) an
  unrecognized `search_mode` value. Carries `{error_type, field, got, hint}`
  — see the [warnings channel](#honest-queries--warnings-channel--structured-invalids-vault550)
  section.
- `400 invalid_search_syntax` (vault#551) — `search_mode=advanced` raw FTS5
  syntax that FTS5 itself rejected. Same `{error_type, field, got, hint}`
  shape, distinct `error_type` from `invalid_query` above.
- `400 cursor_invalid` / `400 cursor_query_mismatch` — see cursor section.
- `409 ambiguous_path` — `id=<path>` resolved to more than one note. Body
  carries `path` + `candidates: NoteIndex[]`. Re-issue with the exact id of
  the intended candidate.
- `400 FIELD_NOT_INDEXED` — `aggregate[group_by]` (when not `"tag"`) or
  `aggregate[field]` names a metadata field that isn't declared
  `indexed: true` in any tag schema. Same contract as `meta[field][op]=`
  operators and `order_by`.
- `400 invalid_query` (`field: "aggregate"` / `"aggregate.field"` /
  `"aggregate.op"` / `"aggregate.group_by"`) — `aggregate[op]=sum` without
  `aggregate[field]` or without `aggregate[group_by]`, an unrecognized
  `aggregate[op]` value, `aggregate[group_by]` without `aggregate[op]`,
  `aggregate[field]` naming a non-numeric (TEXT-backed) indexed field under
  `sum`, or `aggregate[...]` combined with
  `cursor`/`near[...]`/`search`/`semantic`.

Response may also carry a `warnings` field / `X-Parachute-Warnings` header —
see [Honest queries](#honest-queries--warnings-channel--structured-invalids-vault550) above.

#### `POST /vault/{name}/api/notes` — `vault:write`
Create a note, or a batch.

Single:

```json
{
  "content": "...",                // required (defaults to "" for an empty note)
  "id": "01JF3Q8Z9X4K7M2N5P6R8T0V1W", // optional: a ULID the client chose (below)
  "path": "Projects/Foo",
  "tags": ["a", "b"],
  "metadata": { "status": "draft" },
  "created_at": "2026-04-07T...",    // optional (`createdAt` also read); default now
  "extension": "md",
  "links": [
    { "target": "<id-or-path>", "relationship": "cites", "metadata": { "page": 12 } }
  ]
}
```

A link's `metadata` (optional) must be an object; it is saved with the link. `relationship` may not be `wikilink`
(any case): that name is kept for `[[...]]` links in the body. Either refusal is `422` with `error_type:
"invalid_link"` and the `field` (e.g. `links.0.relationship`), before anything is written.

Batch (atomic — mid-batch failure rolls every prior insert back):

```json
{ "notes": [ {...}, {...} ] }
```

Returns the created `Note` (single) or `Note[]` (batch). `201 Created`.

Batch cap (vault#213): 500 notes per request. Exceeding it returns:

```
HTTP/1.1 413
{ "error_type": "batch_too_large", "limit": 500, ... }
```

Error shapes:

- `409 path_conflict` — UNIQUE(path) tripped; body carries `path`.
- `400 invalid_extension` — extension validation failed (vault#328); body
  carries `extension`, `reason`.
- `409 id_conflict` — a record already has the `id` you chose (below); body
  carries `id`.
- `400 invalid_id` / `400 invalid_created_at` — a malformed `id` or
  `created_at` (below); body carries `field` (and `index` in a batch).

**A client-chosen `id` and `created_at` (T-679, offline saves).** A client
that saves a record while offline picks its `id` and `created_at` there, so
later queued actions can name the record at once, and a create resent after
a lost answer can never make a second record.

- `id`: a ULID — 26 upper-case Crockford base32 characters (`0-9`, `A-Z`
  without `I L O U`), the first `0`–`7`. Anything else (a path, a legacy or
  lower-case id, an empty string, a number) is `400 invalid_id`; until
  T-679 any string was taken. Omitted or `null`: the vault makes one, as
  before.
- `created_at` (or `createdAt`): an ISO-8601 date or date-time (`T` or a
  space between; optional zone `Z` or `±HH:MM`, none reads as UTC) with a real
  calendar date and time. Kept as the vault stamps its own times, UTC with
  milliseconds (`2026-12-10T09:30:00+05:30` is kept as
  `2026-12-10T04:00:00.000Z`), since records are ordered by `created_at` as
  text. Anything else is `400 invalid_created_at`. Omitted or `null`: now, as
  before.
- An `id` a record already has — or a deleted record's history still holds,
  or a sibling in the same batch — is `409 id_conflict`, before anything is
  written (a batch is all or nothing), and the record is untouched. It is
  checked before the path, so a resend that repeats both is `id_conflict`.
  **A resent create:** on `409 id_conflict` for an id you chose, `GET` that id;
  if it answers, your first send landed. A `404` there means the id is used up
  (deleted since, or a record you can't see): create again with a new id.
- With `if_exists` (`ignore`/`update`/`replace`) and a `path`, a resend whose
  `id` and `path` are its own record's is answered by that record, as
  `if_exists` says. A `path` another record holds is `409 path_conflict`: that
  record is never handed back under the id you chose.
- The 409 names only the `id` you sent. A tag-scoped key gets the same bytes
  for a record it can't see as for one it can (scope gap 11 in
  `docs/contracts/tag-scoped-tokens.md`).
- The same rules hold on the record door (`POST /api/records`). On `PATCH
  /api/notes/{id}` with `if_missing: "create"` the URL's id is taken as
  before (any note-id shape), `created_at` is checked as here, and an id a
  record the caller can't see already has, or a deleted record's history
  holds, is the same `409 id_conflict` (a deleted record's history holds
  a ULID id, or any id for a tag-scoped or skills-pinned key, which can't
  read a deleted record's history either; MCP `update-note` with `if_missing:
  "create"` does the same for a ULID or a skills-pinned session, and a
  tag-scoped session never creates through it (it answers `not_found`); an unrestricted key's slug id recreates its note
  after a delete, as before).
  MCP `create-note` / `create-record` take no `id`.

**Structured `links` resolution (vault#555, title-fallback + ambiguity
additive — vault#570).** A `links` entry's `target` resolves with the SAME
semantics as a `[[wikilink]]` — ID match first, then exact path, then
basename (e.g. `target: "Alice"` resolves a note filed at `People/Alice`),
then — only on a CLEAN miss (zero candidates, not an ambiguous one) — a
fallback match against the note whose H1 title (its first `# Heading`
content line) equals `target`, case-insensitively. The title fallback
resolves ONLY when exactly one note in the vault carries that title;
two-or-more is **ambiguous** rather than a guess (same "don't guess" policy
the basename step already has). This rescues a link into a note whose
displayed title differs from its path/basename — e.g. a daily-note-style
path (`Inbox/2026-07-10-abc123`) whose content opens with `# Weekly Review`
is now reachable via `target: "Weekly Review"`, not just its path. Exact
id/path/basename resolution is unchanged and always wins first. This is NOT
path-only as before. The `relationship` you pass is preserved verbatim
(wikilinks always use `"wikilink"`; a structured link carries whatever you
named). Content `[[wikilinks]]` and structured `links` share ONE resolver
(`resolveWikilinkDetailed`/`resolveOrQueueLink` in `core/src/wikilinks.ts`),
so every case below applies identically to both — a `links` entry and an
equivalent `[[wikilink]]` in `content` behave the same:

- **Same batch.** A link pointing at a note created LATER in the same
  `notes` array (POST) resolves once every note in the batch exists — order
  doesn't matter. This applies to a content `[[wikilink]]` too (vault#570).
- **Later call.** A target that doesn't exist yet anywhere is queued (the same
  `missing` link row for both kinds) and backfills
  automatically the moment a matching note is created, in this vault, by
  any client. The response carries an `unresolved_link` warning (see the
  [warnings channel](#honest-queries--warnings-channel--structured-invalids-vault550)
  above) naming the `target` and `relationship` so the caller knows the edge
  isn't live yet — it's never silently dropped. Before vault#570 this
  warning fired for a structured `links` miss but NOT for the equivalent
  content `[[wikilink]]` miss (both were queued identically — only the
  write-time signal was asymmetric).
- **A note the writer can't see** (0.9.1, scope gap 1). For a tag-scoped
  pass, a `links` entry, `[[wikilink]]` or `reference` field value that names
  a note outside its scope is handled exactly like a target that matched
  nothing: queued, with the same `unresolved_link` warning, and no link is
  made into the hidden note. A link someone else already made stays.
- **Genuinely unresolvable** (typo, or a target that will never exist)
  looks identical to the "later call" case on the wire — the write still
  queues it. Use `GET /vault/{name}/api/unresolved-wikilinks` to audit what's
  pending across the vault (rows now carry a `relationship` field alongside
  `source_id`/`target_path`).
- **Ambiguous** (vault#570) — the target matches ≥2 notes (e.g. two notes
  share a basename/title). The response carries an `ambiguous_link` warning
  instead of `unresolved_link` — see the warnings-channel entry above for
  the full shape. No edge is created and the target is NOT queued (queuing
  would imply "wait for this to be created," which doesn't describe an
  ambiguity between notes that already exist).

**`if_exists` — idempotent upsert on a path conflict (vault#555).** Pass
`if_exists: "error"|"ignore"|"update"|"replace"` (default `"error"` —
unchanged `path_conflict` behavior) on any item whose `path` might already
name an existing note:

- `"error"` (default): unchanged — `409 path_conflict`, nothing written.
- `"ignore"`: return the existing note UNCHANGED — no error, no mutation of
  any kind (content/metadata/tags/links untouched, no schema-default
  backfill). Response carries `existed: true`. The idempotent-retry
  primitive: a crash-replay or the losing side of a create-race gets back
  the same note a first-time caller would have created, safely, any number
  of times.
- `"update"`: merge this payload into the existing note — `content` (if
  provided) fully replaces the existing content (omit to leave it
  untouched); `metadata` (if provided) is RFC-7386 merged — existing keys
  preserved, incoming keys overwrite, an incoming `null` deletes a key —
  same semantics as `PATCH .../notes/{idOrPath}`; `tags`/`links` (if
  provided) are ADDED to the existing set (union — nothing already there is
  removed). Response carries `existed: true`.
- `"replace"`: overwrite `content` and `metadata` WHOLESALE — `content`
  becomes exactly the incoming value (or `""` if omitted) and `metadata`
  becomes exactly the incoming object (or `{}` if omitted), NOT merged, so a
  prior metadata key absent from this payload is dropped. `tags`/`links`
  stay additive (same union behavior as `"update"`) — a replace targets the
  free-form fields, not the taxonomy/graph, so it can't silently orphan
  links or detach tags the caller didn't mention. The note's `id` and
  `createdAt` are preserved either way.

Only meaningful when `path` is set — a pathless create can never conflict.
A note's response carries `existed` (`true`/`false`) whenever ITS
`if_exists` was one of `"ignore"`/`"update"`/`"replace"` — `false` means a
normal fresh insert happened (including a pathless create, which reports
`existed: false` since there was nothing to conflict with). Absent entirely
under the default `"error"` mode, so a plain `POST /notes` response is
byte-identical to before this feature. Batch-aware, per-item: set
`if_exists` on each entry inside `notes` — a top-level `if_exists` alongside
a `notes` array is NOT inherited by items that omit their own (matches
`if_missing` on `PATCH .../notes/{idOrPath}`; it only takes effect on a
single-note POST, where the body IS the one item).

**`summary` — compact batch response (vault#555).** Pass `summary: true` on
a batch (`notes` array) POST to receive a compact shape instead of N full
note objects:

```json
{ "created": 2, "ids": ["id-a", "id-b", "id-c"], "failed": [] }
```

`created` counts items that resulted in a BRAND-NEW insert (excludes
`if_exists` collisions); `ids` lists every resulting note id in item order
(fresh creates AND `existed` hits alike); `failed` is reserved for future
partial-batch-failure reporting — today a batch create is all-or-nothing
(any thrown error aborts and rolls back the WHOLE call, same with or without
`summary`), so it's always `[]`. Ignored on a single-note POST.

#### `GET /vault/{name}/api/notes/{idOrPath}` — `vault:read`
Returns the full `Note` (defaults to `include_content=true` for point
reads). `?include_content=false` returns a `NoteIndex`. Carries
`validation_status` when any tag on the note declares `fields` (vault#555 —
previously this signal was visible ONLY on the one-time create/update write
response; every subsequent read showed nothing even for an advisory
violation like an out-of-enum value on a non-strict field). Same shape and
attachment rule as the structured-query list below.

> **Percent-encode slashes in `{idOrPath}`.** This route (and the `PATCH` /
> `DELETE` siblings below) resolves a note by id-or-path; a literal `/` in a
> path must be percent-encoded as `%2F` (e.g.
> `GET .../api/notes/Projects%2FFoo`) so it isn't parsed as a route separator.
> The same applies to path-valued query params like `?path=Projects%2FFoo`.

> **Title fallback (additive).** `{idOrPath}` resolution order is: exact ID,
> then exact path (or `path.ext` to disambiguate a path shared by two
> extensions — see `ambiguous_path` below), then — only when id and path
> BOTH miss cleanly — a fallback match against the note whose H1 title (its
> first `# Heading` content line) equals `{idOrPath}`, case-insensitively.
> Resolves only when exactly one note carries that title; two-or-more stays
> a `404 not_found` rather than guessing. Exact id/path resolution is
> unchanged and always wins first — this only rescues the case where a
> note's displayed title differs from its path/basename (the same
> resolution `find-path`'s `source`/`target`, `update-note`/`delete-note`
> `id`, and `[[wikilink]]`/structured-`links` targets already use).
> Identical on the self-hosted and hosted doors since [cloud#302](https://github.com/ParachuteComputer/parachute-cloud/pull/302) (B9).

Folding options:

- `include_links=true` — append the record's links, grouped by direction and
  relationship, as a `links` field; or an object for one page of them (see
  [Links (schema 35)](#links-schema-35)).
- `include_broken_links=true` — append dangling outbound links as
  `broken_links: [{target, relationship}]` (vault#555). See `has_broken_links`
  above — including the tag-scoped rule, where a target whose candidates are
  all out of scope is listed here rather than under `ambiguous_links`.
- `include_ambiguous_links=true` — append ambiguous outbound links as
  `ambiguous_links: [{target, relationship, candidate_count}]` (vault#581).
  See `has_ambiguous_links` above. `candidate_count` is the number of
  candidates VISIBLE to the caller — for a tag-scoped token that is the count
  within its own scope, and a row with fewer than two visible candidates is
  omitted entirely.
- `include_attachments=true` — append attachments as an `attachments` field.
- `include_metadata=...` — same allowlist as the list endpoint.
- `expand=true&depth=N` — inline `[[wikilink]]` targets.
- `content_offset=N&content_length=M` — bounded read of a large note's
  content in byte windows; the response gains `content_offset` /
  `content_total_length` / `content_next_offset`. See "Content range —
  bounded reads for large notes" above.

### Live subscribe (`GET /api/subscribe`, WebSocket)

`GET /vault/{name}/api/subscribe?<query>` with `Upgrade: websocket` streams the notes a structured query matches.
The query takes the list filters (`tag`, `meta[...]`, `path_prefix` and the rest; not `search`, `near`, `cursor`,
`has_links` or date filters, which answer `400 UNSUPPORTED_SUBSCRIPTION_QUERY`); `limit` and `offset` are ignored.
The first message is `{"type":"auth","token":"..."}`. Then:

- By default (or `snapshot=full`), the snapshot: one or more `{"type":"snapshot","notes":[...],"done":false|true}`
  frames holding up to 5,000 matching notes (concatenate until `done: true`, then replace your set), on every connect
  and reconnect. When more than 5,000 records match, the snapshot stops at 5,000 records and the final frame ends with
  `{"type":"snapshot","notes":[...],"done":true,"truncated":true}` (pass `snapshot=none` and page via `GET /notes`
  when holding a larger set).
- `snapshot=none` (T-700 F11): no snapshot. One `{"type":"snapshot","mode":"none","notes":[],"done":true}` frame
  says the subscription is live; every change after it arrives. `mode: "none"` means "no snapshot", not "the set is
  empty": keep the set you already hold (from a REST list or a cache). Changes made between your list and that frame
  are not sent; read the list again after it (or with a `cursor`) if you can't miss one. Any other
  `snapshot` value answers `400 invalid_query` with `field: "snapshot"`.
- Then live frames: `{"type":"upsert","note":{...}}`, `{"type":"remove","id":"..."}`, and
  `{"type":"attachment.transcribed","vault":"...","note_id":"...","note_path":null|"...","attachment_id":"...","path":"...","mime_type":"...","status":"done"|"failed","transcribe_diarize":null|"...","audio_seconds":null|number,"source":"worker"|"attach"|"writeback"}`
  (delivered to subscribers whose scope and query filter cover the owning note whenever an attachment reaches terminal `done` or `failed`).
- **`remove` means "not in this query now", not "you had it and it's gone".** With or without a snapshot, a line gets
  `remove` for every changed note its token can see that the query doesn't match, whether or not it ever matched, and
  for every deleted note its token could see. So an unscoped token's line on `path_prefix=A/` gets a `remove` for each
  edit to a note in `B/`. A tag-scoped token gets it for notes in its scope; a tag-scoped or skills-pinned one also
  gets it when a note leaves its scope. If several lines share one cache, drop the note only when your copy of it
  matched the line the `remove` came on; if it didn't, and no other open line covers it, read the note again (a `404`
  means it's gone).

`include_content=false` (or `include_body=false`) makes snapshot and upsert notes the lean `NoteIndex`. Close codes: `4400` protocol, `4401`
unauthorized, expired or revoked, `4403` scope, `4408` no `auth` within 10 s,
`4503` the token couldn't be checked right now (the hub's keys or revocation list unreachable; reconnect and retry).

### Imported git history references

Imported history appears in existing version lists with `origin: "git-import"` and nonnegative `import_ix`, omitting `version_ix`. The newest imported observation is `import_ix: 0`; older observations increase that index. Native rows keep their existing `version_ix` shape and appear before imported rows. For example: native 1, native 0, import 0, import 1. The boundary is provenance, not a claim about exact edit chronology.

`GET /vault/{name}/api/notes/{idOrPath}/imports/{import_ix}` reads a retained imported observation. Paths use the same URL encoding and tag-scope checks as `/versions/{version_ix}`. Restore uses the existing POST `/notes/{idOrPath}/restore` with `{ "origin": "git-import", "import_ix": 0 }` and requires `if_updated_at` when the note currently exists (omit it for deleted-note recovery). `restored_from` is that reference object for imports. Native `{version_ix}` remains unchanged. Mixed, incomplete, negative, fractional or unsafe selectors are rejected. Pruned imports return 404 with their public reference; unrecoverable imports return 409 `history_unrecoverable` with the reference, never an internal storage index.

MCP `query-notes` accepts `versions: {note_id, origin:"git-import", import_ix:0}` for reads. It preserves existing live-note and tag-scope restrictions. Corrupt imported content produces an `isError` refusal whose `structuredContent` carries `error_type`, `origin`, and `import_ix`; it is not a successful tool result. There is no new MCP restore operation.

The hosted door reads imported history with these same shapes. It never reads a git archive itself: the archive is imported on a self-hosted copy with `parachute-vault history-import`, and an operator then sends the result behind the notes of the person's Cloud vault (parachute-cloud `HISTORY.md`, "Operator history import"). Retention on the hosted door is parachute-cloud's to state (its `HISTORY.md`).

History erasure removes retained content through the existing GC rules. Minimal import receipts and commit/blob references remain to prevent re-import after erasure; a full vault wipe removes them. Git committer identity is not historical note authorship: imported rows have null actor and `via: "git-import"`.

### Version history

Tag-restricted sessions read and restore no history (T-685): version lists, native/imported version reads and
restore answer `403 tag_scope_violation`, and MCP `{versions}` refuses the same way, because versions don't record
the tags a note had when they were saved. Grants and skills pins get an empty list. Unrestricted reads keep full
provenance; see [history privacy](history-privacy.md).

Self-hosted only in PR 1 of #524; the hosted door follows in PR 4. History
begins at the v29 upgrade (**no backfill** — the git mirror repo is the only
pre-v29 record). A **create** writes no version. Each later mutation captures
the prior content and metadata; identical content shares one SHA-256 blob.
Versions are **not** full-text searchable.

- `GET /vault/{name}/api/notes/{idOrPath}/versions?limit=50&offset=0`
  (`vault:read`) returns `{versions, total}`, newest first, without content.
  Maximum page size is 200.
- `GET /vault/{name}/api/notes/{idOrPath}/versions/{version_ix}`
  (`vault:read`) returns one version with its content; missing versions are 404.
- `POST /vault/{name}/api/notes/{idOrPath}/restore` (`vault:write`)
  accepts `{version_ix, if_updated_at}` for an existing note and returns the note with
  `restored_from` and `recreated`. A stale token is 409 `conflict`; an omitted
  token is 428 `precondition_required`, even with `force:true`. Deleted-note
  recovery omits the token because no current note exists to compare.
- `DELETE /vault/{name}/api/notes/{idOrPath}/versions` is **`vault:admin`
  and irreversible**. It returns `{erased:true, id, versions_deleted,
  blobs_deleted}` without deleting a live note.
- **Deleting and forgetting (T-412).** A plain `DELETE /notes/{idOrPath}`
  (`vault:write`) keeps a tombstone version, so the note can be restored.
  `DELETE /vault/{name}/api/notes/{idOrPath}?erase_history=true` is
  **`vault:admin` and irreversible**: it deletes the note and every version
  of it in one transaction, writes no tombstone, and returns `{deleted:true,
  id, history_erased:{versions_deleted, blobs_deleted}}`. `erase_history=false`
  is a plain delete; any other value is 400 `invalid_request` (and needs admin
  to get that far). MCP `delete-note` takes the same `erase_history: true`
  (admin) and `ids: [...]` (up to 500) for a list; every reference is resolved
  before anything is deleted, so a list naming a missing note deletes nothing.
  With `erase_history`, an unscoped admin may also name a note already deleted
  whose history is left; its history is erased and it reports `deleted: false`.
- `POST /vault/{name}/api/records/delete` (`vault:write`) is that list over HTTP: `{"ids": [...]}`, up to 500 ids or
  paths, answering `{deleted: <count>, results: [{deleted, id, history_erased?}]}`. One that isn't found is 404
  `not_found` with `missing: [...]`, and nothing is deleted; over 500 is 413 `batch_too_large`. `"erase_history": true`
  in the body also erases every version and needs **`vault:admin`** (403 `insufficient_scope`). An option in the query
  is refused, so a misplaced `?erase_history=true` never passes for an erase. Each record is its own transaction: if
  one fails part way, the answer is `partial_failure` with `done` (ids already gone) and `failed`. With a skill in the
  list, or `if_skills_rev`, they all go or none do.
- `POST /vault/{name}/api/vault/tidy` (**`vault:admin`**, no body; box only) rewrites the vault's file. SQLite keeps a
  deleted record's text in free pages, and the search index keeps its words, so after an erase the text can still be
  read out of `vault.db` until this has run. It builds the search index again, runs `VACUUM`, empties the write-ahead log and
  answers `{ok: true, bytes_before, bytes_after, took_ms}`.
  - **The server answers nothing else while it runs**, for any vault it holds: seconds for most vaults, longer for one
    of many gigabytes. Run it once, after the last delete, not after each. If the client gives up waiting, it still finishes.
  - It needs room for two copies of what is left in the vault: one in SQLite's temporary folder (`SQLITE_TMPDIR`,
    `TMPDIR`, else `/var/tmp`), one beside the vault. Without it: 507 `insufficient_storage` with `needed_bytes` and
    `free_bytes`, and nothing is touched.
  - It waits for a write another request has under way. When another program holds the file (a backup, a CLI command)
    it answers 503 `vault_busy`: nothing is lost, but erased text may still be in the file, so call it again.
  - It cleans the vault's own file. Backups, exports, a git mirror and the disk's old blocks keep what they have.
  - A tag-scoped key gets 404, as on `/history/compact`.
- `GET /vault/{name}/api/history/deleted?limit=100&offset=0` requires
  **`vault:write`** (admin until T-476: write may delete and restore, so it may
  list what it can put back; read is 403) and lists deleted notes that still have history, newest
  deletion first: `{notes: [{id, path, extension, deleted_at, versions}],
  total}`. `deleted_at` is null when no tombstone is left. `limit` is at most
  1000. Erase a listed note's history with `DELETE /notes/{id}/versions` or
  MCP `delete-note` with `erase_history` (`DELETE /notes/{id}?erase_history=true`
  needs a live note). Erasing takes only an exact id or case-sensitive path,
  and reaches the vault's own history only: a git mirror, an export or a
  backup keeps its own copy. Tag-scoped callers receive 404, as on `/history/compact`. A deleted
  note's tombstone and versions are kept until erased, unless the vault sets
  `history.deleted_retention_days`.

- `POST /vault/{name}/api/history/compact` requires **`vault:admin`** and
  returns a compaction summary, including `remaining_candidates`,
  `remaining_over_limit` and `notes_failed`. It first trims records that hold more versions than their type's
  `max_versions` allows (even with `compact_enabled: false`; trimmed versions count in `versions_dropped`), then
  compacts. After setting a cap on a large type, repeat the call, for example with `{"budget_ms": 500}`, until
  `remaining_over_limit` is 0. A call trims at least one record unless trimming fails (`notes_failed`), so stop when a
  call leaves `remaining_over_limit` unchanged. Optional JSON `{note_id, budget_ms, max_notes}` restricts the
  run; absent bounds mean unbounded, while explicit zero bounds are 400
  `invalid_request`. Tag-scoped callers and every other method receive 404.

Older version bodies may be stored compressed, or as deltas against a newer body. Reads are
transparent: the content returned is always the full body. The individual GET's `encoding` names how the
body is stored: null (whole text), `"deflate"` (whole, compressed), `"fossil-delta"` or `"fossil-delta-z"`
(a delta, the second compressed). The list view shows null, since it does not resolve storage. A missing base or unknown encoding returns 409
`history_unrecoverable`; unscoped doctor reports `history_delta_orphan`.
The default doctor census checks structure, not content checksums. Opt in to
`GET /api/doctor?deep=true` (unrestricted sessions only; scoped sessions get 403)
for a bounded content audit. MCP `doctor` accepts the same `deep` option.
`history_audit` reports `checked`, `corrupt`, up to five example hashes,
`complete`, and `next_after`. An incomplete page is not a clean bill of health:
continue with `history_after=next_after` and aggregate counts across all pages.
`history_max_blobs` defaults to 100 (1–500); `history_budget_ms` defaults to 250
(1–1000). The time budget is checked between blobs, not within one decode; the
ordinary taxonomy/structural census is outside this budget. Operational database
errors abort rather than being counted as corrupt content. This never repairs or
erases history. Pages over a live database are not one snapshot; use a consistent
backup for an exhaustive point-in-time audit. This is the vault data doctor,
not the installation-health CLI `parachute-vault doctor`.

```json
{"version_ix": 3, "if_updated_at": "2026-09-14T20:00:00.000Z"}
```

Every version row includes `created_at`: the captured note creation time, identical
across its captured rows and NULL on pre-v30 rows.

Restore does not restore `path` on a live note: it restores content, metadata
and extension without undoing a later move. Restore of a DELETED note
re-creates it at the same id, at the tombstone's path, with the types and plain tags its delete kept (T-797; a
record deleted before has none kept and gets a `restored_without_types` warning; a type deleted since, a type whose
strict rules today (its own or a parent's) the old fields break, and a skill the key may not write are left off and
named in a `types_left_off` warning, while its other types come back), with
`created_at` restored from the captured original creation timestamp, and `updated_at` the
restore's own time (T-476; it was the old `created_at`, so a reader asking what changed since never saw the note come
back). Pre-v30 rows with a NULL timestamp fall back to the tombstone timestamp. A path collision is 409 `path_conflict`.
Restore checks today's strict schemas using the current note's tags before
writing; on a live note a rejected restore is 422 `schema_validation` and changes neither
note nor history (a deleted note is not refused for its types: those that fail are left off, above). The existing `vault:migrate` bypass applies and is logged.

A `version_ix` is a stable bookmark **only within a lineage** (an erase
restarts it at 0). Deleted-note history is readable only by an unscoped REST
session using the note's id and is **not readable over MCP at all**. Scoped
sessions get the ordinary 404 for deleted notes. A tag-scoped session reads and restores no history of a live note
either (T-685): versions, version and import reads and restore answer `403 tag_scope_violation`, because versions
don't record the tags a note had then. A note it can't see still answers 404.

Malformed version indices return 400 `invalid_request`; restore without
`version_ix` returns 400 `missing_required_field`. Insufficient permission
returns 403 `insufficient_scope`.

A note over 2 MB cannot be updated while history is on (413
`history_overflow`) but can always be deleted, leaving an overflow tombstone
whose content is unrecoverable. Reading that version returns `content:null`
and `encoding:"overflow"`; restoring it is 409 `history_unrecoverable`.

Edits in a burst make one version (`history.burst_window_seconds`, default 900,
0 off): an update, append or prepend (a metadata-only change too) by the same
writer through the same named key (the same `actor`, and the same `via` naming a
key, `key:<name>` or `nostr:<pubkey>`) within 15 minutes of the note's newest
version, which was also such an edit at the same path, captures nothing. Writes
through a channel (`api`, `mcp`), the operator or a legacy token never do,
since several writers can share one. The newest version keeps the
body from before the burst, so a version read "as of" a moment inside a burst is
late by at most one burst. A writer with no actor, a rename, a delete or restore,
an import, and a newest version stamped in the future always capture. An
oversized body is still refused inside a burst.

The defaults are enabled, a 20-version floor, a 100-version ceiling and
180-day maximum age above the floor. The ceiling is at least 1 and at least
the floor; both age settings are capped at 36,500 days. Delete tombstones are exempt from this
pruning. `history.deleted_retention_days: null` retains deleted-note history
until explicit erasure; a number enables sweeping on open. A `history:`
config change in the vault's **`vault.yaml`** takes effect at the next daemon
restart.

**A type may keep fewer versions.** `max_versions` on a type (`PUT /api/types/{name}`, below) lowers the ceiling for
its records, and the floor with it: a record keeps at most `min(history.max_versions, cap)` versions. A type without
its own cap follows its nearest ancestor's. A record with several types is capped only when all of them are, by the
largest cap; untyped records and built-in types follow the vault. Version numbers never restart: after trimming, the
oldest kept version may be 40, and a trimmed one answers 404. Delete tombstones and deleted records' history stay
under `deleted_retention_days`. Changing a record's types so that it keeps fewer versions needs admin.

Compaction adds these `history:` defaults:

| Key | Default |
|---|---:|
| `compact_enabled` | `true` |
| `compact_ratio` | `3` |
| `compact_min_versions` | `10` |
| `compact_run_length` | `24` |
| `max_bytes_per_note` | `8388608` (8 MiB) |
| `compact_budget_ms` | `250` |
| `compact_max_notes` | `50` |

History has three ceilings: count, age and `max_bytes_per_note`. The
`min_versions` floor outranks all three, includes tombstones, and can leave a
note over its byte ceiling. `max_bytes_per_note: null` disables the byte ceiling;
numeric values, including zero, are clamped to at least 65,536 bytes.
`compact_enabled: false` also disables byte-ceiling enforcement.
Compaction runs synchronously at first vault open, with budgets checked between
notes: one note can overshoot the time budget. Zero boot budget skips the pass.
Schema 32 backfills per-note scheduling hints once. Later opens select hints by
stored size without aggregating all history. A no-op attempt marks a note refused;
new capture, pruning or import re-arms it. Notes with zero live bytes are excluded
from ratio-based selection, but remain eligible when over the byte ceiling.
The bounded selection window is four times the note budget; `remaining_candidates`
is the total eligible count at selection time minus notes attempted, not the window
size. Shared-blob rewrites refresh affected hints without re-arming other notes.
Doctor checks up to 200 largest hint rows and reports `history_compact_state_drift`
as a warning when their counters disagree with history. This read-only sample is
not a full audit and does not repair hints. Scoped sessions do not receive it.
On re-upgrade after an older writer, the newest schema-ledger entry triggers an
atomic hint rebuild (timestamp ties prefer the lower version). Ordinary v32
reopens preserve refusal flags. Self-hosted operators can run
`parachute-vault history rebuild-state --vault <name> [--json]` to rebuild hints
without compacting history. The current server may remain running; write
transactions serialize. Rebuilding resets refusals, not notes or versions.
Cloud has no operator repair endpoint: other hint-drift bugs are repaired through
a numbered core migration delivered by a core-pin update. Doctor remains read-only.
The unbounded admin route visits every candidate and completes even when some
bodies cannot be reduced. Byte totals attribute directly referenced blobs to a
note; shared blobs can count for multiple notes, and indirect bases are excluded.

#### `PATCH /vault/{name}/api/notes/{idOrPath}` — `vault:write`
Update content, path, metadata, extension, tags, or links. The body
supports three mutually-exclusive content modes:

```json
{
  "content": "new full body",                        // mode 1: full replace
  "append":  "trailing text",                        // mode 2: SQL-atomic concat
  "prepend": "leading text",                         //         (no precondition)
  "content_edit": { "old_text": "...", "new_text": "..." },  // mode 3: single-match replace

  "path": "new/path",
  "extension": "md",
  "metadata": { "status": "done" },                  // shallow merge with existing

  "tags": { "add": ["a"], "remove": ["b"] },         // set semantics; a plain list is refused (400), except with if_missing
  "links": {
    "add":    [{ "target": "<id-or-path>", "relationship": "cites", "metadata": {} }],
    "remove": [{ "target": "<id-or-path>", "relationship": "cites" }],
    "point":  [{ "words": "Ada", "target": "People/Ada Lovelace" }]
  },                                                 // add: a link that exists gets its metadata merged (null removes a key);
                                                     // `wikilink` is refused (422), as on POST; add takes `href` for a
                                                     // link out; see "Links (schema 35)"

  "if_updated_at": "2026-05-20T...",                 // optimistic concurrency (updatedAt)
  "if_body_rev": "9f86d081884c7d65",                 // body revision (required for line-number edits)
  "force": true,                                     // bypass the *requirement* for if_updated_at
  "if_missing": "create",                            // vault#309 — upsert
  "include_content": false                           // optional lean response
}
```

**Optimistic concurrency.** Updates require `if_updated_at` (the
`updatedAt` you last read for this note) unless `force: true`. Missing both
returns `428 Precondition Required`. Pure append/prepend updates (no
content/metadata/path/tags/links) are exempt — concatenation is
no-conflict-by-design.

**Body revision (`if_body_rev`, core #200).** Line-number edits
(`content_edit` with `{from, to, text}`) require `if_body_rev` — the
`body_rev` returned by a `lines`/`find` read or a prior edit reply. Neither
`force: true` nor `if_updated_at` alone satisfies a line-number edit, because
machine body writes (`skipUpdatedAt`: transcripts, triggers) move lines without
moving `updatedAt`. A body-only update carrying `if_body_rev` needs no separate
`if_updated_at` (when both are passed, both are checked atomically); combining
a line edit with metadata/path/tags/links still requires `if_updated_at` or
`force: true` for those fields. A stale `if_body_rev` returns `409 conflict`
carrying `current_body_rev` and `your_body_rev`.

If you supply both `if_updated_at` and `force: true`, the precondition
still applies — `if_updated_at` wins and a mismatch returns `409 conflict`.
`force` only waives the requirement to supply `if_updated_at`; it does not
override one you actually passed. To update unconditionally, omit
`if_updated_at` and send `force: true` alone.

**`updated_at` bumps on every real mutation (vault#555)**, and on a write of the value already there: the same
content, path, metadata value or tag sent again moves it. A PATCH that names nothing to change (`{"force": true}`)
doesn't. A `tags`-only or
`links`-only update bumps `updated_at` exactly like a `content`/`path`/
`metadata` change does — this held true when the request carried
`if_updated_at` even before this fix, but a `force: true` tags/links-only
update used to skip the underlying `UPDATE notes` entirely and leave
`updated_at` frozen, making the mutation invisible to cursor pagination
(which orders by `updated_at`) and any `updated_at`-based sync filter. A tag
**rename** cascade that rewrites note `content` (`#oldtag` → `#newtag`
references) or a note's `path` bumps the rewritten notes' `updated_at` too,
for the same reason. **`merge-tags` bumps `updated_at` on every note whose
tags it actually repoints (vault#567).** A merge only relabels `note_tags`
rows (it never rewrites a note's own `content` or `path`), but the retag
is a real mutation: a tags-only `update-note` already bumps, and a
cursor/sync consumer that misses the bulk equivalent would silently skip
notes whose only change was the merge. Notes that did not carry a
merged-away source tag are left untouched. `rename-tag`'s bulk `note_tags`
repoint still does not bump on its own — the rename cascade only bumps
notes whose `content` or `path` it rewrote.

**Batch `force`/`if_updated_at` defaults (MCP `update-note` only, vault#554).**
REST `PATCH` is single-note; the MCP `update-note` tool additionally accepts
a top-level `notes` array for batch updates. A top-level `force` and/or
`if_updated_at` alongside `notes` applies as the DEFAULT for every item that
doesn't set its own — e.g. `{force: true, notes: [{id: "a", content: "..."},
{id: "b", content: "...", if_updated_at: "..."}]}` forces item "a" but item
"b"'s own `if_updated_at` still applies (and wins). Before this fix the
top-level fields were silently ignored in a batch call — every item without
its OWN `force`/`if_updated_at` threw `428 precondition_required` regardless
of a top-level `force: true`.

**`if_missing: "create"` (vault#309 — shipped 0.4.5).** When the target
note doesn't exist, treat the PATCH body as a create. Useful for sync
loops that want one endpoint for both branches; the response carries
`created: true` (false on the update branch) so the caller can branch
without a second lookup. The create branch returns `200`, not `201` — the
response is "the note as it now exists", same contract as the update
path. `links.add` is applied on the create branch (mirrors MCP), `links.remove`
is ignored. `tags` may be a plain list here, since one body serves both branches:
the note is made with it, and a note that exists gets the names it lacks and
keeps the rest (as `if_exists: "update"` does on POST).

**Response shape.** Defaults to the full `Note` plus `validation_status`
(when any tag declares fields) plus `created: true|false`.
`include_content: false` returns the lean `NoteIndex` shape with the same
attached fields.

**Rename side effects (path change).** Besides rewriting `[[wikilinks]]` in
other notes' content, a rename repairs `type: "reference"` metadata values
(scalar or cardinality-many arrays) in other notes that name the renamed note
by its OLD path: they are rewritten to the new path (ids and titles are left
alone; only fields declared `reference` on a tag the source note carries).
Repaired notes get a version snapshot (`cascade-rename`) and a bumped
`updated_at`, but, exactly like the wikilink cascade, they do **not** fire
`updated` webhooks/hooks — only the renamed note dispatches. Consumers that
mirror reference metadata must re-read, or watch the renamed note's event.
Both cascades are store-level and not tag-scope filtered.

Error shapes (`error_type` — see the "Error taxonomy" section above for the full field contract):

- `409 conflict` — `if_updated_at` mismatched (body carries
  `current_updated_at`, `your_updated_at`, `path`, `note_id`, `hint`) or
  `if_body_rev` mismatched (body carries `current_body_rev`, `your_body_rev`,
  `path`, `note_id`, `hint`).
- `409 path_conflict` — UNIQUE(path) tripped on a rename.
- `409 ambiguous_path` — `{idOrPath}` matched multiple notes.
- `409 content_edit_ambiguous` — `content_edit.old_text` matched twice (and no `replace_all`).
- `409 content_edit_overlap` — two edits of a `content_edit` list touch the same text.
- `422 content_edit_not_found` — `content_edit.old_text` not found, or a line range past the end.
- `428 precondition_required` — an edit by line number without `if_body_rev`, or a general update without `if_updated_at`/`force`.
- `400 invalid_request` — malformed `if_updated_at` or `if_body_rev`.

`content_edit` (`body_edit` on `/api/records`) is one edit or a list of up to 100, applied all or none: `{old_text,
new_text, replace_all?}` or a line range `{from, to, text}` (`text: ""` removes the lines; needs `if_body_rev`). The
reply carries `changed: [{from, to, text}]` (the lines each edit left, numbered, one line of context each side),
`total_lines`, and the new `body_rev`; an `append` or `prepend` reply carries them too. See "Read and edit a note by
line" in the README.
- `400 mutually_exclusive` — caller passed more than one content mode.
- `400 invalid_content_edit` — `content_edit` isn't `{old_text, new_text}`.
- `400 invalid_state_transition` — `state_transition.field` isn't a non-empty string.
- `400 invalid_extension` — extension validation failed.

#### `DELETE /vault/{name}/api/notes/{idOrPath}` — `vault:write`
Returns `{deleted: true, id}`. The note's attachment rows go with it, and each attachment file no other attachment row
still references is removed from the vault's assets folder (T-684). A file on disk that no row ever owned (one an old
client linked from a body without attaching it) is never touched. A replace import (`--replace`) keeps the files, since
it restores rows to the same paths.

#### `POST /vault/{name}/api/notes/{idOrPath}/attachments` — `vault:write`
Body: `{"path": "files/a.png", "mimeType": "image/png", "transcribe"?: boolean, "transcription"?: {"diarize"?: boolean | "auto"}, "original_name"?: string,
"size"?: number, "width"?: number, "height"?: number, "duration_ms"?: number}`.

`transcription.diarize` (T-701 C6; omitted, it follows) the vault's `transcription.diarize` setting (`boolean | "auto"`, default `false`, configurable via `vault.yaml` or `PATCH /api/vault` `config.transcription.diarize`; `null` clears it). When diarization is requested and the active engine supports it (`http` with `http_extensions: true`, advertised as `transcription.diarize: true` on `GET /api/vault`), the worker passes `diarize: true` and records `transcribe_diarize: "done"` once speakers come back (an engine that returns none leaves `"wanted"`; a retry of a `"done"` row asks again). When the engine cannot diarize (`local` or `http` with `http_extensions: false`), the worker transcribes plainly and leaves `transcribe_diarize: "wanted"` so an after-the-fact enricher can locate it. Passing `diarize: false` records `transcribe_diarize: "off"`, never requests diarization and keeps the body plain even if the engine labels speakers. Passing `"auto"` records `"auto"`: diarize when the engine can, whatever the vault setting; omitting it follows the vault setting. The same `transcription.diarize` option is accepted on upload-ticket creation and inline `add-attachment`.

What the file is goes on the attachment's `metadata`, with the same keys an upload ticket records (T-684):
`original_name` (or send it as `name`), `size` (the file's own size when it is in the assets folder, else the one sent),
`width` and `height` (whole numbers above 0) and `duration_ms` (from 0). A value of the wrong kind is left out; the
attach still succeeds, except an `original_name` that isn't a string: `400 invalid_request`, `field: "original_name"`,
and nothing is attached (T-700). `original_name` is a display name, never a path: only its last segment after any `/`
or `\` is kept (`../foo/bar.pdf` is stored as `bar.pdf`), without control or text-direction characters, trimmed, at
most 255 characters; a name with nothing left is left out. An upload ticket and MCP `add-attachment` keep the file's
`filename` / `name` the same way. It reads back in the attachment's `metadata` (the attachment list,
`include_attachments=true`) and survives an export and import.

Which `path` may be attached (T-684):
- A path that would leave the assets folder (`../x`) is `400 invalid_path`, for every key.
- A key held to a tag scope (or a skills pin) may attach a path only when it could already read that file: a record it
  sees has it attached, or it is a fresh upload, meaning the shape `POST /storage/upload` returns
  (`<YYYY-MM-DD>/<ms>-<uuid><ext>`), written within the last hour and on disk. Anything else is `404 not_found`, the
  answer a missing note gets, so the refusal tells nothing about a file the key can't see. Without this, a scoped key
  that learned a hidden note's file path could attach it to a note it sees and then read the bytes.
- An unscoped key reads every file already, so it may attach any path inside the assets folder, as a client that
  attaches long after uploading does.
- The path is stored in one spelling, relative to the assets folder (`/2026-01-01/./a.png` is stored as
  `2026-01-01/a.png`), since a file goes only once no row names it.

There are **two transcription paths**; both feed the same worker but
differ in how the transcript surface is materialized.

**Path A — explicit caller opt-in (`transcribe: true`).** Legacy flow,
used by the Notes voice-memo client. Server queues a transcription job:
`attachment.metadata.transcribe_status = "pending"` is set, and
`note.metadata.transcribe_stub = true` is written as the opt-in to
overwrite content when the transcript lands. On success the worker
replaces the literal `_Transcript pending._` placeholder in the note
body with the transcript (or, on a retry, the `_Transcription
unavailable._` failure marker). If neither marker is present — the user
edited the note while transcription was pending — the worker **appends**
the transcript rather than overwriting the body, so the user's edits and
the `![[<audio>]]` embed are never destroyed. A user edit clearing
`transcribe_stub` before the transcript arrives opts out of the overwrite
entirely. On terminal failure the worker writes `_Transcription
unavailable._` the same way (surgical replace of the placeholder, or
append if it's gone — never a full-body replace); a failed legacy memo can
be retried via `/retry-transcription` (legacy in-body form) below.

Path A checks the engine first (the same check Path B uses). Ready, or
still starting (the one-time startup probe on a second of silence is
running): the job is queued as `pending`. No engine (`missing_provider`)
or a broken one (`engine_broken`: a binary built for another machine,
or one that failed the startup probe): the attachment is marked
`transcribe_status: "failed"` at once, with `transcribe_error_code` and
a `transcribe_error` that names the repair (`parachute setup
transcription`), and the note's `_Transcript pending._` becomes
`_Transcription unavailable._`. Retry once the engine is fixed and the
vault restarted. The same applies to an upload ticket minted with
`transcribe: true`. `GET /.parachute/transcription` reports the engine as
`status`: `ready`, `starting`, `engine_broken` or `unavailable`, with
`error_code`.

**Path B — auto-transcribe.** When
`mimeType` starts with `audio/` AND `autoTranscribe.enabled === true` AND
a transcription engine (`local` or `http`) is ready, the attachment is queued
automatically — no caller flag needed. Instead of patching the source note,
the worker materializes a sibling `<attachment-path>.transcript.md` note with
frontmatter:

```yaml
title: Transcript of <filename>
tags: [transcript, capture]
transcript_of: <attachment-path>
transcript_attachment_id: <id>
transcript_status: complete | failed
transcript_duration_ms: <ms>
transcript_error: <cause — failed only>
```

On success the transcript text is the note body. On failure (no engine
configured, upstream down, timeout) the same note is written with
`transcript_status: failed`, empty body, and the cause in
`transcript_error`. A long recording that fails part-way keeps the words
transcribed so far in the body, with `transcribe_partial: true` on the
attachment and `transcribe_partial_seconds` (the audio the words cover). A
later retry that fails leaves them alone; one that ends partial replaces them
only if it covers at least as much audio. The original audio attachment is never deleted by this
path — operators can retry via `/retry-transcription` below.

Across both paths, `attachment.metadata.transcribe_status` becomes `"done"`
and `transcript`, `transcribe_done_at`, `transcribe_duration_ms` are
recorded on the attachment row, so the transcript is always addressable
from the attachment side too. When an engine (or write-back) returns timed
`segments`, they are saved as a derived attachment on the same note at
`<audio path>.transcript.json` (`mime_type: "application/json"`, metadata
`{ role: "transcript-segments", transcript_of: <audioAttachmentId> }`) holding
`{ version: 1, engine, model, text, duration, language, segments, speakers }`,
with a compact `transcript_segments: { path, count, speakers }` pointer on the
audio attachment. When segments carry speakers, the note body is formatted with
one paragraph per speaker turn while raw words stay in `metadata.transcript`.
Every terminal `done` or `failed` outcome emits `attachment.transcribed` over
live WebSocket subscriptions and box webhook triggers (supported alongside
`created` and `updated` in trigger `events`; such a trigger always posts JSON,
so `send` must be `json` or absent). The event's `source` says what reached the
terminal state (`worker`, `attach` refusal, or `writeback`). A trigger skips
`source: "writeback"` events, so an enricher's own write-back does not wake it
again; name `event.source` in the trigger's `when.metadata` to receive them. In
such a trigger's `when.metadata`, the event's fields are `event.status`,
`event.source`, `event.transcribe_diarize`, `event.mime_type` and
`event.audio_seconds`; other keys test the note's own metadata. The worker retries 5xx / network
errors with exponential backoff (up to three attempts); 4xx errors with
structured `error_code` (e.g. `missing_provider`) are treated as terminal.

The queue lives in the DB (`attachments` table), so a server restart
resumes pending work without replay.

#### `GET /vault/{name}/api/notes/{idOrPath}/attachments` — `vault:read`
Returns `Attachment[]`. Derived attachments (rows the vault made from another
attachment; today `metadata.role: "transcript-segments"`) are omitted by default across attachment list
and `include_attachments=true` responses (REST and MCP); pass `?include=derived`
on REST to include them. Internal deletion, storage accounting, and portable
export always include derived attachments automatically, and deleting an
attachment deletes the derived rows made from it.

#### `PUT /vault/{name}/api/notes/{idOrPath}/attachments/{attId}/transcript` — `vault:write`
Also available at `PUT /vault/{name}/api/records/{idOrPath}/attachments/{attId}/transcript`.
Writes or enriches a transcript externally using the `http` transcription
response shape:
`{ "text"?: string, "duration"?: number, "language"?: string, "segments"?: [{ "start": number, "end": number, "text": string, "speaker"?: string }], "speakers"?: string[], "engine"?: string, "model"?: string | null }`.
Requires a non-empty `text` or a non-empty `segments` array, on an audio or
video attachment or one already in the transcription flow (`400` on invalid
shape or another kind of file, `404` on unknown or out-of-scope note/attachment, `403` without
`vault:write` or on a skill note without admin standing). Creates or replaces
the `<audio path>.transcript.json` derived attachment when `segments` are
supplied (cleaning up any duplicate rows), updates `transcript_segments`,
`metadata.transcript`, and the note (or sibling transcript note) body, records
`transcribe_engine` (`"external"` when the write-back names no `engine`, never an earlier run's) / `transcribe_model` / `transcribe_status: "done"` (clearing
`transcribe_diarize: "wanted"` to `"done"` when speakers are provided), emits
`attachment.transcribed` (`source: "writeback"`), and returns the updated
`Attachment`. In the note body it replaces what an earlier run wrote (speaker
turns or the plain transcript, matched only as whole lines; a row uploaded with `diarize: false` keeps a plain body); if the body no longer holds either, it is left
as is rather than given a second copy. A write-back without `segments` removes
the earlier segments attachment and pointer, since its timings no longer match
the words (a worker run that returns no segments does the same). While the
attachment is still `pending`, the route answers `409 transcription_pending`:
the box's own run would overwrite the write-back. A tag-scoped token whose scope
does not cover the sibling transcript note (auto-transcribed audio) leaves that
note alone; the words still land on the attachment. When another attachment row
already holds `<audio path>.transcript.json` (two rows sharing one audio file),
the segments go to `<audio path>.<attId>.transcript.json`.

#### `DELETE /vault/{name}/api/notes/{idOrPath}/attachments/{attId}` — `vault:write`
Returns `204 No Content`. The attachment record is removed and the
underlying storage file is unlinked when no other attachment still
references the same path (orphan-check; the same release a note's delete uses). Returns `404` if the attachment
doesn't exist or belongs to a different note. Idempotent: a second delete
of the same id returns `404`.

#### `POST /vault/{name}/api/notes/{idOrPath}/retry-transcription` (and `/api/records/{idOrPath}/retry-transcription`) — `vault:write`
Queues audio/video attachment(s) on a note/record for transcription or retry.
Accepts an optional JSON body:

```json
{
  "attachment_id": "<optional attachment id>",
  "diarize": true,
  "transcription": { "diarize": "auto" }
}
```

Both `/api/notes/{idOrPath}/retry-transcription` and `/api/records/{idOrPath}/retry-transcription`
share the exact same handler and behavior. Returns `202` on success:

```json
{
  "status": "queued",
  "attachment_id": "<first queued id>",
  "attachment_path": "<first queued path>",
  "attachment_ids": ["<id1>", "<id2>"],
  "queued": 2,
  "transcript_note_id": "<id>",
  "worker": "kicked" | "sweep-only"
}
```

`worker: "kicked"` means an in-process worker was woken; `"sweep-only"`
means no worker is registered this boot and the 30s sweep will pick up
the row(s). Stored per-attachment `transcribe_diarize` options are preserved
unless overridden with optional `diarize` or `transcription.diarize`
(`true | false | "auto"`).

**Per-attachment on-demand form (`{ attachment_id }`, T-701 C7 / B21).**
Locates `attachment_id` on the target note (`404 not_found` if missing or owned
by another note; `400 invalid_query` if `attachment_id` is not a non-empty
string or if the attachment is not transcribable audio/video media; `409
transcription_pending` if already queued; a row only waiting out a transient
failure's backoff is re-armed at once and its backoff cleared). Queues that single
attachment whether it previously failed, was never requested for transcription,
or is being re-requested. When the note carries no in-body transcription marker
(`_Transcript pending._` / `_Transcription unavailable._` / `_Transcription incomplete…_`),
the transcript lands on the attachment itself (plus derived `<audio>.transcript.json`
segments and `attachment.transcribed` event) without inventing a fake sidecar
note or modifying the note body. If an auto-origin sidecar `<audio>.transcript.md`
already exists, it is updated in place; if the note carries a pending/failure
marker, `transcribe_stub` is re-armed so the marker is replaced in place.

**Auto-flow sidecar form (Path B, vault#353, no `attachment_id`).** The target is a
`<audio>.transcript.md` note with `transcript_status: failed` frontmatter.
The audio is located via `transcript_attachment_id`; `transcribe_origin:
"auto"` is preserved so a retried success overwrites the transcript note in
place (note id preserved across retries). Shipped in 0.4.8-rc.1 (design Q5).

Auto-flow error branches:

- `400 not_failed` — transcript already succeeded; nothing to retry.
- `400 missing_attachment_id` — transcript note lacks
  `transcript_attachment_id` (likely written by an older vault version).
- `404 attachment_missing` — original audio attachment row has been
  deleted.
- `404 audio_missing` — original audio file no longer exists on disk
  (e.g. `audio_retention: never` already unlinked it).
- `409 transcription_pending` — the linked attachment is already queued/processing.

**Note-level in-body / multi-attachment form (Path A + B21 parity, no `attachment_id`).**
The target is the owning note itself — no `transcript_status` frontmatter.
Re-queues **every** failed transcribable audio/video attachment on the note
whose file still exists on disk (returning `attachment_ids` and `queued` count,
with backward-compatible `attachment_id` / `attachment_path` pointing to the
first queued item). Failed rows whose audio file is gone are left out and
listed in `skipped: [{ "attachment_id": "<id>", "reason": "audio_missing" }]`
(the field appears only when there are any). When the note carries an in-body marker
(`_Transcription unavailable._`, `_Transcription incomplete…_`, or per-part
`(part N)` variants), `transcribe_stub: true` is re-armed so the worker
replaces each marker in place on success; plain notes without markers keep
their body untouched and receive transcripts on their attachments. (Before
T-701 C7 the stub was re-armed even when the marker had been edited out, and
the transcript was appended to the body.) The stub is re-armed before any row
is queued, so a `409 conflict` (the note kept changing) leaves the rows failed
and can simply be retried.

A non-empty body must be a JSON object (`400 invalid_json` / `invalid_request`
otherwise); an empty body is the plain note-level retry.

Note-level error branches:

- `400 no_failed_attachment` — the target note has no `transcript_status`
  frontmatter and owns no audio/video attachment with a failed transcription.
- `404 audio_missing` — none of the failed attachments still have audio files
  on disk.

Engine-readiness error branches (all forms):

- `409 engine_broken` — the running server has latched `engine_broken` (wrong-arch
  binary or failed boot probe). If the engine binary/model files on disk changed
  since latching, the endpoint automatically re-runs the 1-second silence probe
  first; if the probe now passes, `engine_broken` clears and the retry proceeds
  with `202`. Otherwise the retry is refused with `409` and an actionable
  `fix_command` instead of falsely returning `202 queued`.
- `409 missing_provider` — the running server has no configured or available
  transcription engine (e.g. `transcription.engine=off`, or missing local binary/model
  or HTTP URL).

### Applets: check one as the app will run it (`POST /api/applets/check`, T-721)

`POST /vault/{name}/api/applets/check` checks an applet (a `parachute/applet` record) the way the Parachute app will
run it, and writes nothing. It is a POST for its body, gated on `vault:read` (the same read-only carve-out as the
conformance preview). The MCP tool `check-applet` takes the same input and gives the same answer.

Send one of:

- `{ "id": "<id or path>" }`: the record as it is in the vault, with the records beside it in its folder (its own
  files, which `import … from "./shelf"` loads). Only records the key may see are read; one it can't is `404`.
- `{ "body": "<code>", "extension"?: "tsx"|"jsx"|"html", "fields"?: {…}, "path"?: "…", "types"?: […], "tags"?: […] }`:
  a dry run before writing. `fields` is the manifest; left out, only the code is checked. With no `extension`, the one
  a create would infer (a path ending `.tsx`, an HTML body), else `tsx`.

The answer, always `200` when the call can be read:

```json
{ "ok": false, "errors": ["the code takes \"Modal\" from \"parachute\", which has no such part or call, so it would stop when it uses it: use `Drawer`"],
  "warnings": [], "imports": ["react/jsx-runtime", "parachute"], "bytes": 412 }
```

`ok` is `errors.length === 0`. **Errors** keep the app from running it: the manifest's problems (`contract`, `slug`,
`name`, `access`), a syntax error (with its line and column), no default export, an import no applet has (an applet
may import `react`, `react-dom`, `react-dom/client`, `react/jsx-runtime`, `parachute`, `yaml`, its own files `./name`
and components `component:<id>`), a name `"parachute"` hasn't got, a file it imports that isn't in its folder, and
TSX/JSX past the checker's compile ceiling (400,000 characters in one file, or 1,000,000 across an applet and its own
files): it isn't compiled, so it isn't known to fail, and a write gives it as advice. HTML has no ceiling.
**Warnings** are what runs, but not right: advice on the manifest and on `queryRecords`, a top-level name that shadows
an import, CSS an older phone's WebView drops (`:has(`, `color-mix(`, `light-dark(`), code past 200,000 characters. HTML applets
aren't compiled; their CSS and size are checked. The code is compiled with the app's own compiler (sucrase 3.35.1,
its transforms) and the rules are the app's (`core/src/applet-code-check.ts` names the app commit they were copied
from). A body it can't read (`id` with `body`, an unknown key, a `body` that isn't a string) is `400 invalid_request`
with `field` and `hint`.

Every write of an applet carries the same findings: `POST /api/notes` and `PATCH /api/notes/{id}` (and MCP
`create-record` / `update-record`) answer with an `applet_manifest` warning in `warnings` whose `problems` list them.
A warning, never a refusal: the app owns the rules, and a newer app may take what an older vault doesn't know.

### Graph queries

There is **no separate `/api/graph` or `/api/links` endpoint**. Both shapes
are derived projections of the notes endpoint:

- **`?format=graph` on `GET /api/notes`** returns `{nodes, edges}` instead
  of a flat list. Combine with `include_links=true` to populate `edges`.
  Filter parameters (`tag=`, `path_prefix=`, `near[...]`, etc.) all apply
  before the graph is shaped.
- **`?include_links=true` on `GET /api/notes` or `GET /api/notes/{id}`**
  folds the links (both directions) into each result row, grouped (see
  [Links (schema 35)](#links-schema-35)).
- **Link mutations** go through `PATCH /api/notes/{id}` with `links.add` /
  `links.remove` / `links.point`.

### Links (schema 35)

Since schema 35 (T-655) a vault keeps every link a record writes in one table, one row per link, whatever became of
it: `bound` (reaches a record), `missing` (its words match nothing yet), `ambiguous` (they match two or more),
`orphaned` (its record was deleted; it heals if the record is restored or another one matches its words) and
`external` (a URI outside the vault). Each row says where it was written: `via` is `body` (the text), `field` (a
reference field) or `direct` (`links.add`). Only bound and external links appear in `include_links`; the others are
the broken and ambiguous links the existing filters and listings report.

**Reading.** `include_links` takes three forms:

- `true` on one record: `{out: [group], in: [group], also?, more?}`. A group is
  `{relationship, via, count, more?, items}`: `count` counts up to 100 (`more: true` past that), `items` shows 5.
  At most 12 groups each way; `also` says how many groups and links the rest hold. The read stops at 2,000 index rows
  (`more: true`). An item is `{id, path, types?, metadata?}` for a record or `{href, label?, metadata?}` for a link
  out of the vault. `metadata` is the link's own fields (`links.add`'s `metadata`); the record door
  (`/api/records`) and the MCP record tools name it `fields`, as they name a record's.
- `true` on a list page: `{out: [item], in: [item]}`, at most 5 each way, each item with `relationship` and `via`.
- An object (or its JSON in a query string): `{direction: "out" | "in", relationship?, via?, limit?, offset?,
  context?}` reads one page of a record's links (of each record's, on a list): `{direction, items, next_offset?}` (`limit` 20 by default, at most 100).
  `context: true` adds the line of the source's text a body link sits in. A page that stopped at its read budget
  before it filled (a key that can see few of a record's links) says `more: true`. `limit: 0` gives counts instead:
  `{out: [{relationship, via, count}], in: [...]}`.

`false`, `0` or nothing means no links. `PATCH /api/notes/{id}` takes the same forms for its reply, on the
`if_missing: "create"` branch too; a write that changes links (`links.add`, `links.remove`, `links.point`) answers with
them grouped. A reader sees links in its own view: a far end it can't see is left out, `types` holds only the types
it may see, and a row's bookkeeping (state, scope, the deleted record's id) is never in a reply. Anything else is
refused with `400 invalid_query`, `field: "include_links"`.

**Records linking out to a URI.** `GET /api/notes?href=<uri>` returns the records with a link out to exactly that
URI (as written), scoped like every filter.

**Writing.** On create (`links: [...]`) and update (`links: {add, remove, point}`):

- `links.add` items take `target` (an id, path or title) or `href` (a URI: a link out, with an optional `label`),
  with `relationship` and optional `metadata`. A link a tag-scoped key adds remembers that key's view, and heals
  only onto a record that view can see.
- `links.remove` removes a link wherever it lives: a `[[link]]` in the body, a reference field's value, or the
  direct link. A `[[link]]` shown in code (a code span, a ``` or ~~~ block, an indented block) is sample text and stays.
- `links.point: [{words, target}]` says which record a `[[words]]` link in the body means; the body is rewritten as
  `[[path|words]]`, or `[[path\|words]]` in a table row, where a bare pipe would end the cell. Code is left alone. A record
  with no path is written by its title. `path.ext` is written where the plain path wouldn't do: another record shares it,
  or the body has a link by it that goes elsewhere, or another key's that is still waiting or that this write removes. When neither will
  do, there is no path or title, or the name has `[`, `]`, `|`, `#` or a backtick in it, the words stay, with a
  `link_not_pointed` warning.
  Refused with `422 invalid_link`, `field: "links.point"`, unless each item has both.
- A `links.add` whose relationship is a reference field of the record's type is refused with
  `422 link_is_field`: the link belongs in the field, and the hint is the update that writes it there.

**Merging relationship names.** `POST /api/tags/merge` with `kind: "relationship"` (below).

#### `GET /vault/{name}/api/find-path?source=...&target=...` — `vault:read`
BFS shortest path through the link graph between two notes (by id or
path). Optional `max_depth=N` (default 5, capped at 10). A tag-limited key
gets the shortest path through notes it can see: the search never steps onto
a hidden note, so a hidden short-cut neither shows nor hides a visible path.

Returns either `null` (no path) or:

```json
{
  "path": ["note-a", "note-b", "note-c"],
  "relationships": ["mentions", "related-to"],
  "nodes": [
    { "id": "note-a", "path": "People/Alice" },
    { "id": "note-b", "path": null },
    { "id": "note-c", "path": "Projects/X" }
  ],
  "edges": [
    { "source": "note-a", "target": "note-b", "relationship": "mentions", "sourcePath": "People/Alice", "targetPath": null },
    { "source": "note-b", "target": "note-c", "relationship": "related-to", "sourcePath": null, "targetPath": "Projects/X" }
  ]
}
```

`path` (note IDs, source → target) and `relationships` (`relationships[i]`
connects `path[i]` to `path[i+1]`) are the original shape. `nodes` and
`edges` (vault#550, additive) hydrate each id with the note's own `path`
field — `nodes` mirrors `path[]` one-for-one; `edges` is a self-contained
hop list for rendering the chain without cross-referencing `nodes`. The
MCP `find-path` tool returns the identical shape.

Tag-scoped tokens see `null` when any intermediate hop is outside the
allowlist — a reachable target via an out-of-scope hop is not a permitted
answer.

### Tags

#### `GET /vault/{name}/api/tags` — `vault:read`
List all tags. Returns `[{name, count, expanded_count}]` by default;
`?include_schema=true` folds each tag's identity row (description, fields,
relationships, parent_names, created_at, updated_at) into the response.
`count` is notes carrying the EXACT tag; `expanded_count` (vault#550) is
distinct notes matching the tag OR any transitive descendant under the
default (subtypes) expansion — the number that makes a parent tag whose
notes are all tagged with a more specific child read as non-empty instead
of reporting `count: 0`. This list INCLUDES zero-membership tags
(`count: 0` — a schema declared via `PUT .../tags/{name}` but never yet
applied to a note, or a tag every note was since untagged from), so its
length can run higher than `GET /vault/{name}/api/vault`'s stats `tagCount`
(vault#555 — see the `VaultStats` shape above), which counts only tags at
least one note currently carries.

#### `GET /vault/{name}/api/tags?tag=<name>` — `vault:read`
Single-tag detail (full identity record).

```json
{
  "name": "project",
  "count": 12,
  "expanded_count": 19,
  "description": "...",
  "fields": { ... },
  "relationships": { ... },
  "parent_names": [...],
  "created_at": "...",
  "updated_at": "..."
}
```

**404 `tag_not_found` (vault#550).** When the name has no identity row AND
no note carries it (directly or via expansion) — a typo, or a tag from a
different vault — this now 404s instead of synthesizing an all-null 200:

```json
{ "error": "Tag not found", "error_type": "tag_not_found", "tag": "projcet", "did_you_mean": "project" }
```

`did_you_mean` is present only when a close match exists (case variant,
prefix relationship, or small edit distance). A tag with an identity row
but zero notes is still a legitimate 200 (declaring a tag via `update-tag`
before using it is fine) — the 404 only fires when NEITHER an identity row
NOR any membership exists. The MCP `list-tags` tool returns the same
`{error, error_type: "tag_not_found", tag, did_you_mean?}` shape (as a
returned object, not a thrown error) for a nonexistent `tag` param.

Tag-scoped tokens: an out-of-scope name (whether the tag exists or not)
gets the bare `tag_not_found` with **no** `did_you_mean` and no record
fields — same "no leak" stance as note reads; and for an in-scope miss,
`did_you_mean` only surfaces suggestions inside the token's allowlist.
Enforced on both REST (handler early-return + scoped candidate pool) and
MCP (the `list-tags` scope wrapper — also closes the pre-#550 full-record
leak for existing out-of-scope tags, vault#560).

#### `GET /vault/{name}/api/tags/{name}` — `vault:read`
Same as the `?tag=` query — single-tag detail by path, same 404 shape.

#### `PUT /vault/{name}/api/tags/{name}` — `vault:admin`
Upsert a tag's identity row. A body that changes `parent_names` is a
re-parent: it is refused with `409 tag_in_use` unless the request carries `?force=true` when the change
alters who sees what: a live key's tag limit (`permissions.scoped_tags`, read
from the hub's keys) names the tag, a tag the change moves notes into or out
of, or (for a re-parent) a tag above it; or `private_tags` or the published
tag does. The body names the keys (`keys: [name, ...]`, names only, never a
token or its id), `private_tags` and `published_tag` it touches; check them
with `parachute keys list` and vault.yaml, then repeat with `?force=true`. If
the hub's keys can't be read, the change is refused the same way (fail
closed). MCP takes `force: true` on the same tools. A name counts with every name under it, by `/` (`secret` reaches `secret/diary`) or through declared parents, as scopes and `private_tags` reach them. To a tag-scoped pass every such change needs `force`, and the refusal names no key or tag. A tag-scoped admin pass (minted before 0.9.1) may name only
parents inside its scope (`403 tag_scope_violation`). Body accepts any combination of:

```json
{
  "description": "string | null",
  "fields": { "<field>": { "type": "string", "enum": [...], ... } } | null,
  "relationships": {                                 // opaque map (relName → arbitrary JSON); never a top-level array; | null clears
    "<relName>": <any JSON-serializable value>
  },
  "parent_names": ["parent-tag", ...] | null
}
```

Omitted keys are preserved; explicit `null` clears. `fields` merges into
the existing schema (mirrors MCP `update-tag`).

**Typed indexes — indexed⇒strict, explicit defaults, honest types (vault#553,
0.7.0).** Two BREAKING changes to `fields.<field>`:

- **`indexed: true` ⇒ the field's TYPE is always enforced.** A write whose
  value's type contradicts the declared indexed type (e.g. a string into an
  indexed `integer` field) is now **rejected** with `422 schema_validation`
  — independent of that field's own `strict` flag. Before 0.7.0 this was
  only an advisory `validation_status` warning, and the accepted bad value
  would poison range queries (`gt`/`gte`/`lt`/`lte`) on that field via
  SQLite's TEXT-sorts-above-INTEGER affinity ordering (the root cause
  #553 tracks). Every OTHER constraint on an indexed field (enum/required/
  cardinality) is still governed by `strict` as before — **`indexed: true`
  guarantees TYPE, not enum-domain** (vault#555). An indexed field with an
  `enum` declared but `strict` unset still accepts an out-of-enum value: it's
  stored, fully queryable (`eq`/`in`/range operators all work normally — the
  index doesn't care about enum membership), and surfaces an advisory
  `enum_mismatch` warning in `validation_status.warnings`. Mark the field
  `strict: true` too if you want an out-of-enum value hard-rejected instead.
- **`default` is now the ONLY way to backfill a field.** `fields.<field>.default`
  (new, optional, typed per the field's own `type`/`enum` — a non-conforming
  value is rejected with `invalid_field_default`/`tag_field_conflict`
  `invalid_default`) is written onto a note that gains this tag without
  setting the field. A field with NO `default` stays genuinely absent — this
  is what makes `metadata: { <field>: { exists: false } }` trustworthy.
  Before 0.7.0, an unset field silently backfilled to the first `enum` value
  or a type zero-value (`0`/`false`/`""`), making "never set" indistinguishable
  from "explicitly set to the default." **Blast radius:** this only changes
  FUTURE writes — notes already backfilled under the old behavior keep their
  values; no migration touches them. **Parachute Cloud's REST kept the old
  fill until parachute-cloud#403 (T-437)** (its MCP was already right): a note it
  created or tagged may hold `""`, `0`, `false` or the first enum value in
  fields it never set. A field that is `indexed` or `strict: true` and was
  filled with a value of the wrong type (`""` in a `date`, `number`, `array`
  or `object` field) refuses every later edit of the note
  (`422 schema_validation`, `type_mismatch`) until the field is set or
  removed: `PATCH` it with `metadata: { "<field>": null }` and
  `if_updated_at` (or `force: true`).
- **Honest type list.** `type` accepts all eight of `string`/`boolean`/
  `integer`/`number`/`array`/`object`/`reference`/`date` for storage and
  advisory validation, but only `string`/`integer`/`boolean`/`reference`/
  `date` are INDEXABLE — declaring `indexed: true` with `number`/`array`/
  `object` is rejected (`unsupported_indexed_type` / `invalid_indexed_field`,
  unchanged behavior from before 0.7.0 — only the DOCUMENTED type list was
  dishonest, not the enforcement).

**`type: "reference"` — typed reference field (0.7.1).** A dual-write field
type: the value is stored + validated exactly like `string` (pass a note id,
path, or title), **and** `POST`/`PATCH /api/notes` additionally resolve that
value to a note and maintain a graph link from this note to it, with
`relationship` set to the field name — reusing the same id/path/title
resolution and lazy forward-ref queueing that structured `links` entries use
(`core/src/wikilinks.ts`'s `resolveOrQueueLink`). Kept in sync on every write
that changes the field's value: a new value re-points the link (the old edge
is dropped first), clearing the field drops the link entirely, and an
unchanged value is left untouched. A target that doesn't resolve yet is
queued and backfills automatically the moment a matching note is created —
same contract as an unresolved structured link, visible today via
`has_broken_links`/`include_broken_links` on `query-notes`/`GET /api/notes`.
A value that matches TWO OR MORE notes is ambiguous rather than unresolved —
no link, no queue — and is surfaced by
`has_ambiguous_links`/`include_ambiguous_links` instead (vault#581).
Declare `indexed: true` alongside `type: "reference"` to also get a B-tree
index over the raw value for operator queries (`eq`/`in`/...); a plain
metadata-equality filter works either way. Scalar values only in this
release — an array (`cardinality: "many"`) reference value is stored and
validated but does NOT create a link. See
`docs/design/typed-reference-field.md` for the full design and known gaps.

**`type: "date"` — ISO-8601 date field (0.7.3).** Stores/validates exactly
like `string` — the value must be an ISO-8601 date (`"2026-07-09"`) or a
full RFC3339 timestamp (`"2026-07-09T00:00:00.000Z"`) — validated with the
SAME parser `date_filter`'s `updated_at` bound uses
(`core/src/cursor.ts`'s `timestampToMs`), so there's one ISO-parsing
implementation, not a second one that could drift. An unparseable value is a
`type_mismatch` (advisory by default; hard-rejected under `strict: true` or
`indexed: true`, same as any other typed field — vault#553). Declare
`indexed: true` alongside `type: "date"` to get a B-tree index backing
`gt`/`gte`/`lt`/`lte` range queries, `date_filter: { field }`, and
`order_by` — the index stores TEXT, so no new SQL path was needed; the
existing string-indexed-field machinery does the comparing. **Offset
normalization (write-time):** a value carrying an explicit `±HH:MM` offset
does NOT persist verbatim — a raw TEXT compare only sorts ISO-8601
timestamps correctly when every value shares the SAME offset
representation, and a mixed-offset vault (`"...+02:00"` alongside `"...Z"`)
would otherwise silently mis-order/mis-filter. `create-note`/`update-note`
rewrite any FULL timestamp on a `date`-typed field to canonical UTC
(`Z`-suffixed, millisecond precision) before writing — the same
"normalized, not rejected" treatment `paths are normalized on write`
already gets elsewhere, chosen because rejecting offsets outright would
defeat the type's own motivation (calendar integrations commonly emit
offsets, not always `Z`). A bare `YYYY-MM-DD` value has no offset and is
left untouched — it's already canonical and prefix-sorts correctly against
full timestamps on the same calendar day. Motivation: before this, a
date-ish field (e.g. a `meeting` tag's `meeting_date`) could only be
declared `type: "string"` with "ISO date" explained in prose, so nothing
could programmatically discover date-candidate fields for calendar-view
UIs. **Backward compat:** existing `type: "string"` date fields remain
valid forever — `date` is opt-in per schema edit, and switching a field's
declared `type` does NOT retroactively revalidate existing notes (no
migration, no data rewrite) — only the field's NEXT write is checked
against the new type. `POST /vault/{name}/api/tags/{name}/conformance`
(admin-SPA-internal, undocumented above) counts how many existing notes
would fail the tightened type before you commit the schema edit; a key
limited to some types counts and is shown only the notes it can see.

**Nearest existing name (0.9.2).** A PUT that makes a new type one letter
from an existing type, or declares a new field one letter from a field
another type declares, succeeds and adds `warnings: [{code: "near_name",
kind: "type"|"field", name, nearest, message}]` to its reply. The same
warning rides a note write that adds such a type (on the note's
`warnings`), and a note field one letter from a field its types declare is
warned in `validation_status.warnings` (`reason: "near_name"`, `nearest`).
Never a refusal; a tag-scoped caller is only named types it may see.

**A retype that would strand records is refused (0.9.2).** When a PUT
changes the `type` of a field the tag already declares, and existing
records carrying the tag (or a subtype) hold a value the NEW spec refuses
strictly (the field is `strict`, or `indexed`, whose type is always
enforced), the PUT answers `409 retype_conflict` and changes nothing:
`{error_type: "retype_conflict", tag, field, count, conflicts: [{field,
from, to, count, sample: [{id, path}]}], hint}`. Those records' next edit
would be refused (422) until their value is fixed; the count uses the same
validator writes use (reference targets and `_default` included), so a
retype it accepts can't be followed by such a 422. Records already refused
under the type as it is aren't counted: the change doesn't strand them. (A
PUT that only turns on `strict` or `indexed` isn't a retype and isn't
checked here; the conformance count warns about those.) The `hint` names the
migrate call that converts the values first. A retype of a loose field
(neither strict nor indexed) strands nothing and is accepted, as before. A
tag-scoped admin gets the counts without `sample`.

#### `POST /vault/{name}/api/tags/{name}/migrate` — `vault:admin` (0.9.2)

Change a field's values on every record carrying the type (descendants
included), e.g. before a retype. Body `{field, transform, apply?,
continue_on_error?}`; `transform` is `{kind: "to_string"|"to_int"|
"to_number"|"to_boolean"}`, `{kind: "rename", to}`, `{kind: "remap", map,
default?}` or `{kind: "set_default", value, onlyInvalid?}` (the CLI's
`schema migrate-field` engine). **A dry run unless `apply: true`**: it
returns `{tag, field, transform, applied: false, scanned, would_change,
unchanged, errored, sample, errors}` and writes nothing. With `apply:
true` it returns `changed` instead of `would_change`. Every value is
converted before the first write, so one that can't be converted stops the
run with nothing written (`applied: false`) unless `continue_on_error:
true`. The writes themselves go record by record, not in one transaction:
a record edited during the run keeps whichever write lands last. Writes that bypass a strict field
are logged. Admin even for the dry run, and refused (403) to a tag-scoped
pass: it rewrites, and lists, records beyond its tags. MCP:
`manage-types {action: "migrate", tag, field, transform, apply?}`.

**Startup migration (schema v24).** Existing vaults get a one-time,
idempotent startup pass (`migrateToV24`) that reuses `doctor`'s
`mixed_type_indexed_field` detector: a poisoned value that can be coerced
losslessly (a clean numeric string into an integer-indexed field, a
`"true"`/`"false"` string into a boolean-indexed field, a number into a
string-indexed field) is rewritten in place; anything else (e.g. `"hello"`
in an integer field) is LEFT UNTOUCHED — the migration never deletes or
nulls note data — and continues to surface via `GET /api/doctor`'s
`mixed_type_indexed_field` finding for deliberate operator cleanup.

**`relationships` shape.** An **opaque vocabulary map** (vault#431): a JSON
object whose keys are relationship names and whose values are arbitrary
JSON the declaring app interprets. Vault does **not** enforce any inner
structure — it stores and returns the values verbatim. Any
JSON-serializable value is accepted, e.g. the Weaver-style structural-link
shape:

```json
{
  "relationships": {
    "works-on": { "from": "person", "to": "project" }
  }
}
```

The older typed `{ target_tag, cardinality }` shape is a **recommended
convention** that's still accepted (it's just a valid opaque value), so
existing typed declarations keep working:

```json
{
  "relationships": {
    "works-on": {
      "target_tag": "project",
      "cardinality": "many",
      "description": "projects this person contributes to"
    }
  }
}
```

Only the top-level shape is validated. A payload is **rejected with `400`
and `error_type: invalid_relationships`** (the `error` field carries the
specific violation) when it is a top-level array, a top-level primitive,
has an empty-string key, or is not JSON-serializable. Explicit `null`
**clears** the field (it is not rejected). Inner values — including ones
missing `target_tag` or `cardinality`, or with a `cardinality` outside the
old vocabulary — are **no longer** rejected; they persist verbatim.

**`fields` cross-tag validation (vault#553/#554).** `type` and `indexed`
must agree across every tag that declares the same field. Declaring one or
more fields that conflict with another tag's declaration in the SAME call
is **rejected with `422` and `error_type: "tag_field_conflict"`**, carrying
EVERY conflicting field in one response — not just the first — plus a
`violations: [{field, reason, message, other_tag?}]` array (`reason` is
`type_conflict` or `indexed_flag_conflict`; `other_tag` names the
conflicting declarer) and a `message` stating explicitly that no changes
were applied. Nothing is persisted before this check runs, so the tag's
existing fields are always left exactly as they were on rejection.

Two case families stay on the pre-existing `400 invalid_indexed_field`
path instead (unchanged wire contract): the SOLO, single-tag errors (an
unsupported type for indexing, or an invalid field identifier —
vault#478), and a cross-tag TYPE conflict where the incoming field is
itself `indexed: true` (that combination already returned 400 before
vault#554 via the indexed-field engine's cross-declarer check, and keeps
doing so — only the previously-silent cases, non-indexed type conflicts
and indexed-flag conflicts, are the new 422). The MCP `update-tag` tool
reports the same split via `isError` refusals.

**Tag-scope generalization (both error shapes).** For a tag-scoped
session, the write is still rejected when the conflict is with an
out-of-scope tag — schema integrity is scope-independent — but the
response must not leak that tag: a `tag_field_conflict` violation whose
conflicting declarer is outside the token's allowlist is generalized (no
tag name, no declared type/flag, `other_tag` omitted), and the
`invalid_indexed_field` cross-declarer message is likewise generalized
when any declarer is out of scope. In-scope declarers keep full detail;
unscoped callers always see full detail.

**`parent_names` cycle guard (vault#552).** A `parent_names` write that
would create a cycle (a direct A↔B, a longer transitive chain, or a bare
self-parent) is **rejected with `409` and `error_type: "parent_cycle"`**,
carrying `{ tag, cycle: [...] }` (the offending path). Traversal elsewhere
(`getTagDescendants`) was already cycle-safe — a visited-set stops it
looping forever — but the write itself was previously dishonest about
creating one; this closes that gap. Nothing is persisted on rejection. The
MCP `update-tag` tool reports the same shape via a structured JSON-RPC
error. See the error taxonomy table above for the full field contract,
including the tag-scope generalization.

#### `DELETE /vault/{name}/api/tags/{name}` — `vault:admin`
Removes the tag, its identity row, and untags every note. Returns the
delete result — `{ deleted: true, notes_untagged: number, parent_refs_detached?: number }`.
Refused with `409 tag_in_use_by_tokens` if any token in the vault's legacy
(pre-0.5) tokens table references this tag — revoke or re-mint the tokens first.

**Keys, private tags and the published tag (0.9.1, scope gap 6).** Refused
with `409 tag_in_use` unless the request carries `?force=true` when the change
alters who sees what: a live key's tag limit (`permissions.scoped_tags`, read
from the hub's keys) names the tag, a tag the change moves notes into or out
of, or (for a re-parent) a tag above it; or `private_tags` or the published
tag does. The body names the keys (`keys: [name, ...]`, names only, never a
token or its id), `private_tags` and `published_tag` it touches; check them
with `parachute keys list` and vault.yaml, then repeat with `?force=true`. If
the hub's keys can't be read, the change is refused the same way (fail
closed). MCP takes `force: true` on the same tools. A name counts with every name under it, by `/` (`secret` reaches `secret/diary`) or through declared parents, as scopes and `private_tags` reach them. To a tag-scoped pass every such change needs `force`, and the refusal names no key or tag.

**Referential integrity (vault#552).** Also refused — with `409` and
`error_type: "tag_referenced_as_parent"`, carrying `{ tag, referencing_tags: [...] }`
— when another tag's `parent_names` still names this one; deleting would
silently orphan that reference (the exact class of bug a manual
retag→delete dance produces — see `rename-tag` below). Pass
`?cascade=true` or `?detach=true` (query params — **synonyms**: either one
strips the stale reference from every referencing tag's `parent_names` in
the same transaction as the delete; neither deletes the referencing tags
themselves) to proceed anyway. Default (neither flag) is refuse. See the
error taxonomy table above for the tag-scope generalization on
`referencing_tags`.

#### `POST /vault/{name}/api/tags/{name}/rename` — `vault:admin`
Body: `{ "new_name": string }`. Atomically renames the tag across EVERY
surface that references it in a single transaction: the `tags` row,
`note_tags`, OTHER tags' `parent_names`, tag-scoped tokens' allowlists,
indexed-field declarer lists, inline `#tag` mentions in note bodies, and
`_tags/<name>` config-note paths. Sub-tags rename recursively (`task` →
`todo` also renames `task/work` → `todo/work`).

Returns the full cascade report: `{ renamed, sub_tags_renamed, parent_refs_updated, tokens_updated, indexed_field_declarers_updated, notes_rewritten, paths_renamed }`
(`renamed` is the `note_tags` rows rewritten, cumulative across the root +
every sub-tag).

Errors:

- `404 not_found` — source tag does not exist.
- `409 target_exists` — `new_name` (or one of its sub-tags) is already a
  tag. Caller should `POST /tags/merge` instead if combining the two tags
  is the intent.
- `409 tag_in_use` — see below.

The cascade rewrites only the vault's legacy tokens table: a hub key limited to
the old name keeps that name, and so loses its notes (or gains the notes of a
later tag of that name). **Hence: keys, private tags and the published tag (0.9.1, scope gap 6).** Refused
with `409 tag_in_use` unless the request carries `?force=true` when the change
alters who sees what: a live key's tag limit (`permissions.scoped_tags`, read
from the hub's keys) names the tag, a tag the change moves notes into or out
of, or (for a re-parent) a tag above it; or `private_tags` or the published
tag does. The body names the keys (`keys: [name, ...]`, names only, never a
token or its id), `private_tags` and `published_tag` it touches; check them
with `parachute keys list` and vault.yaml, then repeat with `?force=true`. If
the hub's keys can't be read, the change is refused the same way (fail
closed). MCP takes `force: true` on the same tools. A name counts with every name under it, by `/` (`secret` reaches `secret/diary`) or through declared parents, as scopes and `private_tags` reach them. To a tag-scoped pass every such change needs `force`, and the refusal names no key or tag.

**Does NOT rewrite metadata.** A metadata value that happens to equal the
old tag name (e.g. `metadata.epic: "task"`) is left untouched — rename's
cascade is structural (tags/note_tags/parent_names/tokens/content), not a
blind string search-and-replace over arbitrary metadata values. The
`doctor` scan's `dead_tag_metadata_reference` finding flags this drift
class heuristically after the fact.

**MCP parity (vault#552).** Exposed as the `rename-tag` MCP tool —
`{ old_name (aliases: from, tag), new_name (alias: to) }` — delegating to
the SAME `store.renameTag` this endpoint calls; same cascade, same error
shapes (`tag_not_found` / `target_exists` as `isError` refusals).
Tag-scoped callers: both `old_name` and `new_name` must be in the caller's
allowlist.

#### `POST /vault/{name}/api/tags/merge` — `vault:admin`
**Relationships (schema 35, T-655 D8).** With `"kind": "relationship"`, the body
`{ "kind": "relationship", "sources": string[], "target": string, "reverse"?: boolean }` renames link relationships
across the vault instead of tags: every direct link under a source name moves to `target` (with `reverse: true`, it
is also turned around). A link that meets its twin under `target` becomes one when their metadata agrees; a pair
whose metadata disagrees stays as it was and is listed under `skipped` with its `conflicts`. Links written in a body
or a field stay (their text names them) and are counted as `left_in_text`. A notification's links are fixed once
made: one that would move stays and is listed in `skipped` with `reason: "notification_sealed"`. `wikilink` is
reserved for body links, so naming it as a source or the target is refused (`400 invalid_request`). Returns
`{ "kind": "relationship", "target", "merged": [{from, into, reverse, moved, merged, skipped, left_in_text}] }`.
Needs an admin key that isn't tag-scoped or skills-pinned (`403 insufficient_scope`). MCP: `manage-types
{action: "merge", kind: "relationship", ...}`.

**Tags.** Body: `{ "sources": string[], "target": string }`. Retags every note
carrying any of the `sources` tags with `target`, then drops the source
tags (and their identity rows — description/fields/relationships/parent_names)
in a single transaction. `target`'s own schema is preserved (sources'
schemas are consumed, not merged field-by-field).

`target` is created if it doesn't exist yet. Sources that don't exist are
recorded with count `0`. Duplicate sources are deduped; `target` appearing
in `sources` is a no-op for that entry.

Returns `{ "merged": { [source]: count }, "target": string }`. Every note
that carried a merged-away source tag has its `updated_at` bumped
(vault#567), so cursor/sync consumers re-deliver those notes.

Refused with `409 tag_in_use_by_tokens` if any source tag is referenced by
a token in the vault's legacy (pre-0.5) tokens table.

**Keys, private tags and the published tag (0.9.1, scope gap 6).** Refused
with `409 tag_in_use` unless the request carries `?force=true` when the change
alters who sees what: a live key's tag limit (`permissions.scoped_tags`, read
from the hub's keys) names the tag, a tag the change moves notes into or out
of, or (for a re-parent) a tag above it; or `private_tags` or the published
tag does. The body names the keys (`keys: [name, ...]`, names only, never a
token or its id), `private_tags` and `published_tag` it touches; check them
with `parachute keys list` and vault.yaml, then repeat with `?force=true`. If
the hub's keys can't be read, the change is refused the same way (fail
closed). MCP takes `force: true` on the same tools. A name counts with every name under it, by `/` (`secret` reaches `secret/diary`) or through declared parents, as scopes and `private_tags` reach them. To a tag-scoped pass every such change needs `force`, and the refusal names no key or tag. For a merge, the sources and the target count.

**MCP parity (vault#552).** Exposed as the `merge-tags` MCP tool —
`{ sources: string[], target: string }` — delegating to the SAME
`store.mergeTags` this endpoint calls, including the same token-reference
guard. Tag-scoped callers: every source AND the target must be in the
caller's allowlist.

#### `PUT /vault/{name}/api/types/{name}` `max_versions` — `vault:admin`
Besides the keys a tag takes, a type takes `max_versions`: how many past versions each of its records keeps, an
integer from 1 to 10000, or `null` for no cap of its own (a parent's then holds, if it has one). For example `{"max_versions": 5}` suits a run log, whose
records are rewritten often and rarely read back. No type has a cap unless an admin sets one. MCP: `manage-types
{action: "update", name, max_versions}`.

Setting or clearing a cap deletes nothing in that request. The answer carries `over_limit: {records, versions}`, what is over it
now (left out for a tag-scoped caller). Each such record is trimmed when a write next saves a version of it, when the vault opens
(within the compaction budget), or by `POST /api/history/compact`. **Trimmed versions are gone for good**; raising or
clearing the cap brings none back.

Any other value, or a cap on `_default`, is `400 invalid_request`; a write pass gets 403; a built-in type answers `builtin_type_locked`;
`PUT /api/tags/{name}` answers `use_types_endpoint`. A rename carries the cap along, a merge keeps the target's, and a
portable export and import keep it. A write pass can't put existing records under a cap by re-parenting,
renaming or merging types, nor under a smaller one by changing a record's own types: a write that would leave the record keeping fewer past
versions than it does now is `403 insufficient_scope` (`required_scope: "vault:admin"`), and nothing in it lands. That
holds for `PATCH`, a create with `if_exists`, a batch, and bringing back a deleted record, by restore or by a create with
its id, under a smaller cap than it had when it was deleted (also when its type was capped since) or one its history is over. A write pass may still edit a capped record, give it types that keep as much or
more, take its cap off, and create records of a capped type.

#### `GET /vault/{name}/api/doctor` — `vault:read`
Read-only integrity scan across the tag/metadata taxonomy (vault#552) —
run after any bulk tag reorg (rename/merge/delete/subtree move) to confirm
nothing leaked. `read`-tier (was `admin` — re-tiered to match the MCP
`doctor` tool's own admin→read move: doctor never mutates and is already
tag-scope-restricted, so a read-scoped monitoring/tending caller doesn't
need an admin credential over either door), gated BEFORE the generic
read/write scope check — same dispatch shape as `/api/triggers`.

Never mutates. Returns `{ findings: [...], summary: string, scanned_at: string, indexed_fields? }`,
where each finding is `{ type, severity, subject, detail, remedy, heuristic? }`.
`indexed_fields` (0.9.2) is `{ count, limit }`: the vault's indexed fields
against the limit of 88 every Parachute holds (see `indexed_field_limit` in
the error table); unscoped runs only, since the count is vault-wide.
`history_by_type` is the five types whose records hold the most past versions,
`[{type, records, versions, max_versions}]` (`max_versions` is the cap they
follow, null for none; a record with two types counts under both); unscoped
runs only, and only when a typed record has a version.

- `dangling_parent_name` (`warning`) — a `parent_names` entry naming a tag
  with no identity row.
- `parent_names_cycle` (`error`) — a tag reaching itself through its
  declared ancestor chain (surfaces pre-existing/pre-guard cyclic data;
  see the `parent_cycle` write-time guard above).
- `mixed_type_indexed_field` (`error`) — a note's `metadata.<field>` value
  has a JSON type disagreeing with the field's declared indexed sqlite
  type. Reuses the SAME detector the `migrateToV24` startup migration runs
  on every boot (schema v24, vault#553 Decision D) — post-0.7.0 this finding
  surfaces only the genuinely NON-coercible leftovers (a migration already
  auto-coerced everything it could losslessly convert on upgrade); a note
  listed here needs deliberate operator cleanup (backfill the value, or
  relax the field's declared type via `update-tag`).
- `orphaned_indexed_field_declarer` (`warning`/`info`) — an indexed field
  naming a dead declarer tag; overlaps `prune-schema`, which is the
  suggested remedy.
- `dead_tag_metadata_reference` (`info`, always carries `heuristic: true`)
  — a metadata value that looks like a stale reference to a
  renamed/merged/deleted tag, inferred from sibling notes using the same
  metadata key with values that ARE live tags. Never certain — vault keeps
  no tag-rename history. Skips any metadata key declared as an ENUM field
  on a tag schema (vault#570) — an enum is a closed, schema-governed
  vocabulary, so one of its values coincidentally matching an unrelated
  live tag name no longer drags the enum's OTHER legitimate values into a
  false positive.
- `mixed_type_field` (`warning`, 0.9.2) — a field that isn't indexed,
  declared or not, holds values of more than one data type (string,
  number, boolean, array, object), with the count of each and one example
  record per type. Indexed fields keep `mixed_type_indexed_field`.
- `declared_reference_gap` (`info`, 0.9.2) — a field whose text values name
  another record (its path in any case, `[[path]]`, or its id) in more than
  half of the records holding text in it, and that no type declares a
  `reference`. The remedy names the `manage-types` call.
- `history_by_type` (`warning`): a type with no `max_versions` holds more than
  10,000 past versions and more than half of the vault's. The remedy names the
  `manage-types` call that caps it. Unscoped runs only.
- `near_names` (`info`, 0.9.2) — two type names, or two field names, one
  edit apart (case aside). A series (`item1`/`item2`, `phase-a`/`phase-b`)
  is left out; at most 25 pairs, most used first. Advice: both may be meant.
- `dotted_type_name` (`warning`) — a type whose first part has a dot. Such
  names (`dev.example.app/thing`: a domain reversed, then a name) are apps' own
  and shared types, and only admin may change one. A type named that way
  before the rule is still its owner's, and works as before.
- `indexed_field_limit` (`info` at the limit, `warning` over it; 0.9.2,
  unscoped runs only) — the vault holds 88 indexed fields or more. At 88 the
  next new indexed field is refused; over 88 (a vault that got there before
  0.9.2) every field still works, but no new one can be indexed and the
  vault can't move to cloud until it is back at 88. The remedy lists unused
  indexed fields.
- `schema_drift` (`warning`; T-685) — records that break a field whose own
  spec is `strict` or has an `enum` (one finding per type and field, up to 5
  example records). At most 50,000 records are validated; past that the
  detail says the counts are a lower bound, and an `info` finding says so when
  nothing was found. The remedy points at `POST /api/types/:name/conformance`.
- `orphaned_asset` (`info`; T-685) — with `deep=true`, no `history_after`,
  and an unscoped admin: files in `assets/` older
  than one hour that no attachment row and no `/api/storage/<path>` body link
  points to. At most 100,000 files are listed. Not reported when `ASSETS_DIR`
  makes every vault share one folder.

The three 0.9.2 scans read every record's metadata (timed at about 0.6 s
and 0.5 s at 94,000 records on a box). A scoped run counts only the records
it may see, and a reference counts only when its target is one of them, so
the report can't reveal whether a hidden path exists.

**Tag-scope.** A tag-scoped admin token's scan covers only in-scope
tags/fields/notes — the report is re-run with the caller's expanded
allowlist rather than filtered after the fact, so aggregate `summary`
counts never reflect out-of-scope activity.

### Shared working rules (`GET /api/skills`, `skills_pin`) — T-641

- `GET /vault/{name}/api/skills` (`vault:read`; refused for a pass held to some tags) returns
  `{rev, skills: [{id, path, name, hash, fields, body, links, updated_at, last_updated_by}]}` from one read, so the
  revision shown is the revision pinned. `rev` is a SHA-256 over every record of type `skill` (and its subtypes):
  body, fields, path, extension, types, outgoing links and files. It moves on any such change, never on a read or on other records.
  `hash` is one skill's part of it, for marking New, Changed and Removed.
- A hub pass may carry `permissions.skills_pin`: `"none"` or a `rev`, on a pass whose scopes name exactly one vault
  (the hub refuses it on any other). While the vault's `rev` equals the pin, the
  pass sees skills as usual; with `"none"` or a stale pin every skill record is hidden on every read surface (by id
  and path, lists and counts, search, links, `near`, files and tickets, the MCP Skills extension, live
  subscriptions, export), and `GET /api/skills` answers 403 `skills_withheld`. A pinned pass reads no version
  history. A malformed pin is refused (401), never read as no pin. A pinned pass mints only passes with the same pin
  or `"none"`.
- A write that may change a skill (create, update, delete, restore, a file on a skill) accepts `if_skills_rev`
  (body or query) and is refused with `skills_changed` (409) when it doesn't match. A write that touched a skill
  answers with `skills_rev_after` (and the header `X-Parachute-Skills-Rev-After`), computed in the same transaction.

### Export

#### `GET /vault/{name}/api/export` — `vault:read` or `vault:export`
The whole vault as one tar (`application/x-tar`, `Content-Disposition: attachment;
filename="vault-<name>-<time>.tar"`, streamed): the same files as
`parachute-vault export` (notes as markdown, `.parachute/vault.yaml`, one
`.parachute/schemas/<type>.yaml` per type, each attachment under
`.parachute/attachments/<id>/`), in the same layout Parachute Cloud gives, so the
archive imports into either. Attachments stream from disk; memory does not grow with
their size. `?since=<iso>` keeps only notes changed since then, as on Cloud.

A read key (or better) may pull it, and so may a key that holds only `vault:<name>:export`
(`parachute keys new <name> --vault <v> --can export`, or `POST /account/keys` with
`can: "export"`). A tag-scoped key may not (403 `tag_scope_violation`): the export is the
whole vault, and a token that carries both the export scope and a tag scope is refused on
every route. No key gets 401; any other method gets 405 (403 for the export-only key).

When the last byte has gone out the vault records the time and the key
(`last_export_at`, `last_export_by`, e.g. `key:nightly-backup`). An admin sees both on
`GET /api/vault`; `parachute-vault status` shows them per vault. A pull the client
abandons records nothing, so the stamp means a whole tar was handed over; a `?since=` pull
is a piece of the vault and doesn't move it. A pull from a
cron job:

```bash
# crontab: every night at 03:10, one tar per day
# save the key in a file only you can read: ~/.parachute-backup-key (chmod 600)
# crontab: every night at 03:10 (cron needs % written as \%)
10 3 * * *  curl -fsS -H "Authorization: Bearer $(cat $HOME/.parachute-backup-key)" https://my-box.example.ts.net/vault/<n>/api/export -o $HOME/backups/vault-$(date +\%F).tar
```

(`-f` makes curl fail on a 401 or 403 instead of saving the error as a backup.) Mint the
key once with `parachute keys new nightly-backup --vault <n> --can export` and keep it in
the job's environment; revoke it with `parachute keys revoke nightly-backup`. It can do
nothing else, so a leaked backup key leaks the vault's contents (as the tars do) but can't
change or delete anything.

### Vault config

#### `GET /vault/{name}/api/vault` — `vault:read`
Returns the vault's identity plus a nested `config` block for mutable
settings (an admin also gets `last_export_at` and `last_export_by`: when the last
full export went out and to which key, `null` before the first), and a `map` — a compact, counts-only structural rollup meant to
orient a fresh reader in this ONE call, no `?include_stats=true` needed:

```json
{
  "name": "default",
  "description": "My knowledge graph",
  "config": {
    "audio_retention": "keep"
  },
  "map": {
    "total_notes": 42,
    "tags": [
      { "name": "meeting", "count": 18 },
      { "name": "person", "count": 9 }
    ],
    "path_buckets": [
      { "name": "Projects", "count": 12 },
      { "name": "Decisions", "count": 4 }
    ],
    "unfiled_notes": 6
  }
}
```

`map.tags` lists every tag currently carried by at least one note, with its
membership count (sorted by count desc, then name — uncapped, unlike the
`stats.topTags` list below). `map.path_buckets` lists every top-level path
segment (the text before the first `/`, or the whole path when it has none)
among notes that HAVE a path, with how many notes live under it.
`unfiled_notes` counts notes with no `path` at all — excluded from
`path_buckets` (nothing to bucket); `unfiled_notes` plus the sum of every
`path_buckets[].count` equals `map.total_notes`. A tag-scoped token's `map`
covers only notes reachable through an in-scope tag — same confidentiality
posture as `GET /tags` and `GET /vault/{name}/api/find-path`.

A caller held to some types (a key made with `types`, an app allowed for some types) also gets `grant`: its own
`{"id": "...", "types": {"recipe": ["read"]}, "deny": [], "expires_at": "..."}`, and `"paths": ["Todo/"]` where it is also held to folders. A caller with the
whole vault gets no `grant` field. An app that asked for folders should check `paths` here: an older hub ignores the ask.

`transcription` says whether this box can turn a recording into text now:
`{"enabled": boolean, "state": "ready" | "off" | "unavailable", "provider"?, "long_audio"?, "diarize"?}`. `state` is
`off` when the owner turned transcription off (`TRANSCRIPTION_ENGINE=off`), `unavailable` when an engine is meant to
run but is missing, broken or unreachable, and `ready` (with `enabled: true`) when it runs; an app shows "Off" for the
first and "can't transcribe right now" for the second (T-700). `provider`, `long_audio` and `diarize` come only with
`ready`. Parachute Cloud answers `{"enabled", "minutes_remaining"}` here (its plan's voice minutes) and no `state` yet.

`?include_stats=true` folds the same `VaultStats` shape into the response
under `stats` — the deeper aggregate (monthly distribution, earliest/latest
note, content bytes, top 20 tags). `map` is always present and cheaper;
reach for `include_stats` only when you need those extras. For a tag-scoped
token, `stats` covers the same notes as `map`: every count, `topTags` (only
in-scope tags) and `earliestNote`/`latestNote` come from notes reachable
through an in-scope tag and not hidden by a private tag (T-419; before, stats
stayed vault-wide and named hidden tags and note ids). The same holds for the
bare vault root, `/.parachute/usage` counts, MCP `vault-info`
`include_stats` and the counts line of the MCP connect-time instructions.

#### `PATCH /vault/{name}/api/vault` — `vault:write` for `config`, `vault:admin` for `description` and `config.search`
Update the description and/or nested `config` fields. Only the fields you
pass are changed; omitted fields are left alone.

- A body carrying `description` needs `vault:admin`, the same rule as MCP
  `update-vault`: the description is the text every MCP `initialize` hands every
  AI connection, so editing it is curation. A write token gets
  `403 insufficient_scope` with `required_scope: "vault:admin"` and nothing in
  the body is applied. (0.9.1-pre.1 let write set one the vault lacked; T-573
  dropped that.)
- A member of a shared vault (a token carrying `member`, T-476) never sets the
  description: `403 insufficient_scope` whose `message` and `hint` name the
  vault's owner (`docs/contracts/write-defines-types.md`, "A member of a
  shared vault").
- A body with only `config` needs `vault:write` (the Notes app sets
  `config.audio_retention` with a read+write token).
- A body carrying `config.search` needs `vault:admin` too (a write token gets
  `403 insufficient_scope`): it changes how every reader's searches are ranked.
- A tag-scoped token gets `403 tag_scope_violation` at any verb: description
  and config are vault-wide.

(T-419, audit L3-01: before, any write token could set the description.)

```json
{
  "description": "new description",
  "config": { "audio_retention": "until_transcribed" }
}
```

Response echoes the full vault payload (same shape as `GET`).

##### `config.audio_retention`

Controls what the transcription worker does with the audio file on disk
once it reaches a terminal state. The attachment row (including any
recorded transcript) is always preserved — only the file on disk is
affected.

| Value | Behavior |
|---|---|
| `"keep"` (default) | Never unlink. The original audio stays on disk indefinitely. |
| `"until_transcribed"` | Unlink on successful transcription. On failure the file is kept so you can retry or re-upload. |
| `"never"` | Unlink on any terminal state — **including failure**. Users who opt in accept that losing a bad transcription also loses the source audio. |

Validation: `audio_retention` must be exactly one of those three strings.
Any other value returns `400 invalid_audio_retention`. Vaults created
before this setting existed read back as `"keep"`.

##### `config.search.auto_hybrid` (0.9.3)

Whether a search of 4+ words (2 or more of them content words) with no
`search_mode` is ranked by keyword and meaning together on this vault, as
`query-notes`/`query-records` (MCP) do by default when the vault has meaning
search. `true` or `false` overrides the default for this vault; `null` clears
it, so the vault follows the default again (on). Stored in `vault.yaml` as
`search:` / `  auto_hybrid: true|false`. A `search_mode` passed on a call
always wins over it. Needs `vault:admin`; `GET /api/vault` shows the effective
value in `config.search.auto_hybrid` to an admin token only. Any other value is
`400 invalid_search_auto_hybrid`. (REST `GET /api/notes?search=` stays literal
without `search_mode`.)

### Mirror config (vault-sync Phase A1)

The mirror endpoints expose the persistent `mirror:` block in
`config.yaml` and the in-process watch lifecycle — shipped in 0.4.7-rc.1
(vault#346 follow-up).

Every `/.parachute/mirror[/…]` route (config, `run-now`, `push-now`,
`history`, `import`, `auth`) needs admin with no tag restriction: a
tag-scoped admin token gets `403 tag_scope_violation` (T-419), since these
routes export, replace or describe the whole vault. `/api/triggers[/…]`,
`/.parachute/config`, `/.parachute/embeddings` and
`/.parachute/transcription` are refused the same way (a trigger fires on any
matching note, hidden ones included; the others read or set vault-wide and
host-wide settings).

#### `GET /vault/{name}/.parachute/mirror` — `vault:<name>:admin`
Returns the current persisted config + runtime status:

```json
{
  "config": {
    "enabled": false,
    "location": "internal" | "external",
    "external_path": "/abs/path" | null,
    "watch": true,
    "auto_commit": true,
    "auto_push": false,
    "commit_template": "vault: ${count} note(s) updated",
    "interval_seconds": 60
  },
  "status": {
    "resolved_path": "/.../mirror",
    "watching": true,
    "last_export_at": "ISO",
    "last_commit_sha": "abc123",
    "last_error": null
  }
}
```

Returns 503 when the mirror manager hasn't initialized yet (fresh deploy,
boot error).

#### `PUT /vault/{name}/.parachute/mirror` — `vault:<name>:admin`
Update the mirror config. Atomic write to `config.yaml`, then in-process
restart of the watch loop with the new shape — no vault restart needed.

- `enabled=true` + `location=external` requires `external_path` to exist
  and be a git repo. Failure returns `400` naming the offending field.
- `enabled=false` PUTs skip path validation so an operator can disable a
  mirror whose path has gone missing.

### Token management — minting lives on the hub

The per-vault `/vault/{name}/tokens` REST surface (the old `GET` list,
`POST` mint, `DELETE` revoke of `pvt_*` tokens) was **removed at 0.5.0**
(vault#282 Stage 2 — vault is a pure hub resource-server). A request to
`/vault/{name}/tokens` now falls through to the catch-all `404`.

Mint and revoke vault access tokens on the hub instead:

- `parachute auth mint-token --scope vault:<name>:<verb>` — mint a scoped
  hub JWT for scripts.
- `parachute-vault mcp-install --mint` — mint + wire a JWT into an MCP
  client config in one step.
- The admin SPA's **Tokens** page — mint / list / revoke from the browser.

Hub JWTs are audience-bound (`aud=vault.<name>`) and scope-narrowed; vault
validates each one against the hub's JWKS per-request and stores nothing.
See [`docs/auth-model.md`](./auth-model.md) for the full validation
contract.

### Maintenance

#### `GET /vault/{name}/api/unresolved-wikilinks` — `vault:read`
List `[[wikilink]]`s AND pending structured `links` forward-refs (vault#555)
that don't currently resolve to any note. `?limit=N` (default 50). Each row
carries `source_id`, `source_path`, `target_path`, and `relationship`
(`"wikilink"` for content-parsed `[[targets]]`; the caller's own
relationship string for a structured-link forward-ref queued by
`create-note`/`update-note`/`POST /notes`/`PATCH /notes/{id}`).

A **tag-scoped token** sees only rows whose SOURCE note is in its scope, and
`count` is recomputed from that filtered set. It also sees the rows that are
broken in ITS sub-vault but ambiguous vault-wide — a target whose candidates
are all out of scope (vault#239) — for the same reason `has_broken_links`
does: otherwise the row would appear here only once the last invisible
candidate was deleted. Resolved-to-invisible content wikilinks are folded
in too (vault#714), using the source's own bracket target, never the hidden
note's path. Resolved structured links cannot be reconstructed and are omitted.
This fold-in is bounded and non-exhaustive: it scans at most
`min(2000, max(200, limit * 20))` resolved edge rows in source/target order,
stops at `limit` folded rows, and shares the final deduplicated `limit` slice
with the unresolved and ambiguous rows. Unscoped listing is unchanged.

#### `GET /vault/{name}/api/health` — `vault:read`
Per-vault liveness ping. `{status: "ok", vault: "<name>"}`.

### Published notes (HTML)

#### `GET /vault/{name}/view/{idOrPath}` — auth-aware
Renders a single note as clean HTML. Unauthenticated requests see only
notes tagged with the configured `published_tag` (default `publish`) or
carrying `metadata.published === true`. A valid API key (header, query
param `?key=`, or session cookie via the consent flow) unlocks private
notes.

The legacy `/public/{noteId}` URL 301-redirects here.

### Storage

#### `POST /vault/{name}/api/storage/upload` — `vault:write`
Multipart form upload.

- `file` — required, ≤100MB.
- Allowed extensions: `.wav .mp3 .m4a .ogg .webm .png .jpg .jpeg .gif
  .webp .pdf .mp4`. `.svg` and `.html` are explicitly disallowed (XSS).

Returns `{path, size, mimeType, original_name?}` with status `201` on success. `original_name` is the file's own name,
cleaned as the attach cleans it (T-700): pass it on as the attach's `original_name` so the record shows the name the
file came with. The stored `path` is the vault's own and keeps nothing of it. A file
larger than the 100MB limit is rejected with `413`. A body that isn't
parseable as `multipart/form-data` at all is rejected with `400
invalid_request` (vault#588) rather than a generic `500`.

The server's `Bun.serve` `maxRequestBodySize` is set to 120MB — the 100MB
`/upload` cap plus headroom for multipart overhead — so this transport-level
ceiling never rejects a legitimate max-size upload before the app-level
100MB check above even runs. A body that exceeds 120MB is rejected by the
transport layer itself, *before* any app handler runs, so it does **not**
carry the JSON `error_type` envelope: a request with a `Content-Length` over
the cap gets a bare `413`, and an over-cap chunked body is dropped mid-stream
with a raw `400 Bad Request` + `Connection: close`. (App-level caps — the
10MB JSON body and the 100MB `/upload` — still return the normal
`payload_too_large` / `file_too_large` error shapes.)

#### `GET /vault/{name}/api/storage/{date}/{filename}` — `vault:read`
Serves the uploaded file bytes with the matching `Content-Type`. Path is
sandboxed under the vault's assets dir; traversal attempts return `403`,
including into a sibling folder whose name starts with the assets folder's
(`assets-evil` beside `assets`): the file must be inside `assets/` itself.
The `{date}/{filename}` slash may be sent either literally or
`%2F`-encoded — both forms resolve to the same file. (Note the contrast
with the single-note routes, which **require** `%2F` for a slash inside an
id/path segment.)

With a **tag-scoped** token, the serve is additionally gated by the owning
note's tag scope: the requested storage path is reverse-looked-up to its
owning attachment row(s) → note(s), and the bytes are served only if at
least one owning note is in scope. The serve returns `404` in **both**
failure cases — when no attachment row owns the path (owner-less) and when
an owning note exists but falls outside the token's scope. The same `404`
either way keeps the endpoint from acting as an existence oracle. Unscoped
tokens keep the path-only behavior.

### Attachment tickets (vault#611; both doors)

MCP tool args are model-emitted, so a base64 upload through a tool call is
small (`add-attachment`, below, takes up to 80 KiB). The `request-attachment-upload`
/ `request-attachment-download` MCP tools (`core/src/mcp.ts`) mint a
short-lived, single-use, capability-in-URL ticket instead of moving bytes
through the tool call itself — a runtime's shell spends the ticket directly
against the two routes below. Bytes never touch the model.

**Auth: none — the ticket itself is the credential.** These two routes are
deliberately outside the authed `/api` and `/mcp` trees (`src/routing.ts`
dispatches them *before* `authenticateVaultRequest` runs) so a bearer-less
shell (a bare `curl`) can spend a ticket without ever holding the vault's
API key. Every ticket is single-use — deleted from the process-wide ticket
store on the first spend attempt, whether or not that attempt succeeds —
scoped to exactly one upload slot or one existing attachment's bytes, and
expires on a size-scaled window (10 minutes base + 10s/MiB, capped at 30
minutes). A daemon restart drops every outstanding ticket; a caller
mid-upload across a restart just re-mints.

A ticket that doesn't exist, was already spent, has expired, names the
wrong vault, or is spent against the wrong route (a `GET` against an
upload ticket, etc.) all collapse to the SAME `404 not_found` — no oracle
on which of those actually happened.

#### `PUT|POST /vault/{name}/tickets/{id}` — no auth (spends an upload ticket)
Spends a ticket minted by `request-attachment-upload`. `PUT` is what the
mint response's `curl_example` advertises; `POST` is accepted too for
runtimes/proxies that rewrite methods. Body is the raw file bytes. The
ticket's declared `size_bytes` (set at mint time) is the enforced cap here
— tighter than the flat 100MB REST `/storage/upload` ceiling; a ticket
minted without `size_bytes` (optional since T-684) is held to that 100MB
ceiling, and the attachment records the size that arrived — checked
against both the `Content-Length` header (when present) and the actual
received body length; exceeding it is `413 file_too_large`. On success,
writes the file under the vault's assets dir (same path convention as
`POST /storage/upload`), registers the attachment row, and — mirroring the
REST attach flow's transcribe decision — enqueues transcription when the
mint call passed `transcribe: true` or the vault's auto-transcribe config
opts the MIME type in. Returns the created `Attachment` shape, `201`.

#### `GET /vault/{name}/tickets/{id}` — no auth (spends a download ticket)
Spends a ticket minted by `request-attachment-download`. Serves the
attachment's raw bytes with its stored `Content-Type`
(`X-Content-Type-Options: nosniff`, same defense-in-depth as
`GET /storage/{date}/{filename}`). `404` if the attachment row was deleted
between mint and spend, or if its bytes are missing on disk
(`error_type: "attachment_binary_missing"`).

**Both doors.** Bun always wires the ticket provider — a process-wide (not
per-vault) in-memory store, since the 256-bit ticket id is already globally
unguessable. Cloud keeps tickets in the vault's Durable Object (since
[cloud#177](https://github.com/ParachuteComputer/parachute-cloud/pull/177)),
so they outlive a restart, and stores the bytes in R2. The spend routes are
the same, with one difference: cloud refuses an upload without a
`Content-Length` (`411 length_required`). The tool names differ by surface:
bun's 0.9 tool list folds both into `attachment-url {action: "upload" |
"download"}` (the old names stay as deprecated aliases); the hosted door
lists `request-attachment-upload` / `request-attachment-download`.

**The ticket URL names the host the MCP client connected to**:
`X-Forwarded-Host`, else the request's own origin, on both doors (bun, when
the tools are built without a request, uses the configured hub origin). On
the hosted door that is
`https://my.parachute.computer/vault/{name}/tickets/{id}`. Spending it needs
a runtime that can reach that host. Sandboxed runtimes often can't:

- **Claude's code sandbox** (claude.ai and the Claude desktop app) reaches
  only an allow-list of package registries, `github.com` and two Anthropic
  hosts, unless the organization allows more. On Team and Enterprise plans an
  owner can add the host of the vault's connector URL under *Organization
  settings > Capabilities > Allow network egress to package managers and
  specific domains* (on the hosted door, `my.parachute.computer`); Anthropic's
  article names no per-domain setting for Free, Pro and Max. The MCP call
  itself still works, because Claude makes connector calls from Anthropic's
  servers, outside the sandbox; only the PUT or GET is refused.
- **The API code-execution tool** has no internet access, so its sandbox
  can't spend a ticket at all.

In those runtimes, `add-attachment` (below) stores a small file through the
MCP call itself, `read-attachment` reads text and images into the
conversation, and text can be written as a record (`create-note`, or
`create-record` on bun's 0.9 list). See Anthropic's
[network settings for file creation](https://support.claude.com/en/articles/12111783-create-and-edit-files-with-claude).

### A file in the call: `add-attachment` (T-476)

`add-attachment {record, file, transcribe?}` (MCP, `vault:write`) stores a
file whose bytes ride in the tool call, so it works wherever the MCP call
does, sandbox or not. `file` is the FileInput object of MCP's file-transfer
extension (`io.modelcontextprotocol/files`, draft):

```json
{ "id": "f1", "name": "notes.pdf", "mimeType": "application/pdf", "size": 18213,
  "digest": { "algorithm": "sha-256", "value": "<base64url, no padding; hex also taken>" },
  "data": "<RFC 4648 base64; line breaks ignored>" }
```

- Checked before anything is stored: `size` must be the decoded length
  (`size_mismatch`), the SHA-256 must match `digest` (`digest_mismatch`: the
  base64 was copied wrong), and the file must be at most 80 KiB
  (`inline_too_large`, refused on the declared size and on the base64's length
  before decoding, and on the decoded length; its hint names `attachment-url`). A file without `data`,
  an empty file, a record that isn't there or is outside a tag scope
  (`not_found`, `field: "record"`) and active content (`.html`, `.svg`,
  `.js` … by name, `text/html` and the like by type:
  `blocked_upload_extension`) are refused too. With no `name` the file is
  stored as `file` plus its type's extension; `id` is only a label.
- Then it is stored by the same writer as a spent upload ticket (bun:
  `storeTicketUpload` in `src/attachment-tickets.ts`), with the same
  transcription decision. Returns
  `{attachment: {id, path, mime_type, size}, record}`.
- **The cap is measured, not guessed.** A model fills `data` by typing the
  base64, at about one output token per character. On 2026-11-24 Claude Opus
  5.5 retyped 16, 24, 32, 40, 56 and 80 KiB of random bytes into one tool
  argument, every byte right (SHA-256 checked); the climb stopped at 80 KiB,
  the cap. A bigger file goes through `attachment-url` from a runtime that
  can reach the ticket host.
- **`x-mcp-file`.** The `file` schema carries the extension's marker,
  `{"x-mcp-file": {"maxSize": 81920}}`, only for a `tools/list` request whose
  `_meta` declares the extension
  (`io.modelcontextprotocol/clientCapabilities.extensions["io.modelcontextprotocol/files"]`).
  Other clients get the same object unmarked, which an AI can fill itself: the
  spec asks a host not to show a marked schema to a model that types its
  arguments. No out-of-band upload yet (the extension's `upload`); a host
  that transfers files itself sends them inline.
- `digest` is required here, though the extension makes it optional: the
  spec lets a tool that needs it require it, and a model copying base64 by
  hand needs the check. A model types about 4 KiB a minute, so an 80 KiB
  file is a call of about 20 minutes; with network, `attachment-url` is
  faster for anything but a small file.
- Refusals take every tool's shape (MCP refusals, above): a tool result with
  `isError: true` and `structuredContent {error_type, message, ...}`
  (`digest_mismatch`, `size_mismatch`, `inline_too_large`, ...), as the
  extension asks for a failed size, digest or quota check.
- The account door (`/account/mcp`) doesn't list it, so an AI stores a file
  through the vault it is connected to (the writer's tool list there keeps
  the 4,000-token budget). A call naming it there still reaches the vault,
  which checks the write verb as always.

### MCP

`query-notes` supports a read-only, tag-scope-enforced `versions` mode on the
self-hosted door, with no deleted-note history; restore is deliberately
REST-only in PR 1 of #524.

`GET|POST /vault/{name}/mcp[/*]` — Streaming HTTP transport. Auth is by
the same credentials as REST (Bearer / X-API-Key). Per-tool scope is
enforced inside the MCP layer; the same `vault:read` / `vault:write` /
`vault:admin` shape applies. `requiredVerb` on each tool in
`core/src/mcp.ts` is the source of truth; as of this PR the tiers are:

| Verb | Tools |
|---|---|
| `read` | `query-notes`, `list-tags`, `find-path`, `vault-info` (get/stats), `doctor`, `check-applet` (T-721), `request-attachment-download`¹ |
| `write` (additive over read) | `create-note`, `update-note`, `delete-note`, `request-attachment-upload`¹, `add-attachment`² |
| `admin` (additive over write) | `update-tag`, `delete-tag`, `rename-tag`, `merge-tags`, `prune-schema`, `manage-token`, `update-vault` (set or clear the description, T-573) |

¹ Conditionally appended (vault#611) — present only when the door wires an
attachment-ticket provider. Always true on bun's server and on cloud. See
"Attachment tickets" above.

² Present when the door wires the ticket seam's `storeUpload` (T-476): bun's
server now, a cloud-style door once its engine pin carries it. See "A file in
the call" above.

**BREAKING (this release):** `update-tag`/`delete-tag`/`rename-tag`/`merge-tags`
moved `write` → `admin` (schema/taxonomy curation is a distinct tier from
content authorship); `vault-info`'s description-update branch moved
`write` → `admin` for the same reason. `doctor` moved `admin` → `read` (it's
a read-only, tag-scope-restricted diagnostic). A token that used to hold
`vault:write` and rename/merge/delete/update tags now gets
`insufficient_scope` and needs `vault:admin`; a `vault:read` token can now
run `doctor`.

**Both doors agree.** The REST surface mirrors every one of these moves:
`PUT`/`DELETE /vault/{name}/api/tags/{name}`, `POST /vault/{name}/api/tags/merge`,
and `POST /vault/{name}/api/tags/{name}/rename` now require `vault:admin`
(was `vault:write` — the generic method→verb default every other mutating
REST verb still gets); `GET /vault/{name}/api/doctor` (above) now requires
only `vault:read` (was hardcoded `vault:admin`). A `vault:write` token is
denied tag rename/merge/delete/update over BOTH MCP and REST; a `vault:read`
token can run `doctor` over BOTH. See CHANGELOG.

## See also

- [`core/src/mcp.ts`](../core/src/mcp.ts) — MCP tools mirror most REST
  reads. Tools use the same snake_case arg names and the same
  `include_content: true|false` lean/fat convention. The two surfaces are
  designed to stay in lockstep.
- [`docs/auth-model.md`](./auth-model.md) — full credential layering
  (OAuth, hub JWT, `pvk_*` / vault.yaml back-compat), discovery, session
  cookies, rate limiting.
- [`CHANGELOG.md`](../CHANGELOG.md) — canonical version history. Notable
  recent entries:
  - 0.4.8 — WAL mode (#326), cursor pagination (#313), auto-transcribe
    (#353), self-register (#266).
  - 0.4.7 — vault-sync Phase A1 / mirror endpoints (#346 follow-up),
    case-collision strict mode (#327).
  - 0.4.5 — `if_missing: "create"` on PATCH (#309).
- [`parachute.computer/design/2026-04-20-module-architecture.md`](https://github.com/ParachuteComputer/parachute.computer/blob/main/design/2026-04-20-module-architecture.md)
  — module protocol (info / config / services.json / `.well-known`).
- [`parachute.computer/design/2026-04-20-hub-as-portal-oauth-and-service-catalog.md`](https://github.com/ParachuteComputer/parachute.computer/blob/main/design/2026-04-20-hub-as-portal-oauth-and-service-catalog.md)
  — OAuth-issuer architecture (the hub mints the JWTs that land here).
- [`parachute.computer/design/2026-05-21-scribe-config-and-vault-scribe-connect.md`](https://github.com/ParachuteComputer/parachute.computer/blob/main/design/2026-05-21-scribe-config-and-vault-scribe-connect.md)
  — vault↔scribe handoff (the design behind auto-transcribe).
