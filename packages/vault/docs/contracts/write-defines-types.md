# Write access: lossless cross-AI schema evolution

**Status:** contract, 0.9 (T-476, 11-20; widened 11-30; widened T-581). The 11-20 default was chosen by Uni; the 11-30
widening was Aaron's call, and T-581 widens owner `write` to all lossless cross-AI schema evolution (while keeping
destructive, lossy, and security-fence actions admin, and shared-vault `member` strictly blocked). Enforced by
`core/src/type-write.ts` (and `core/src/type-declare.ts` for what a record write declares); pinned by
`contracts/suites/mcp/write-types.test.ts` (MCP), `contracts/suites/compat/types-write-rest.test.ts` (REST,
`/api/types/*`) and `contracts/suites/door/grow.test.ts` (both doors, box and Cloud).

## Why

1.0 is "Cloud, the AI connection, typed records and one simple app". The everyday path is any AI writing to a
person's vault over MCP with the write access the person grants, and the person's own app showing it. Before this,
defining a type was admin-only: with write access `manage-types` was not even in `tools/list`, so an AI asked for "a
reading tracker" could make records but not say what a book is. It kept state in note bodies, and the app and the AI
disagreed after one tap (the Claude audit of 11-20, walk 4). Asking every person to grant admin to every AI, to get
typed records, would give away rename, merge, delete and keys too.

The 11-20 rule let write make a type, and nothing more. The structsims runs (11-29, about 525 of them) showed what
that cost: a book with no status because "abandoned" wasn't in a list the AI had declared; people's birthdays falling
out of fields when `person` came from a starter pack (36 of 42 facts in fields without the pack, 0 of 28 with it); the
vault's description set in 1 of 72 runs. And a type made by naming it declared no fields: a cheap model made 87 types
and declared 25, and nothing said to it changed that.

## The rule

An **owner** caller holding `vault:write` (or `vault:<name>:write`) and not `admin`, with no tag scope and not a
shared-vault `member`, may perform all **lossless schema evolution** across any type in the vault (not limited to
types that single connection created):

1. **Create and update any type**: `manage-types {action: "update"}` (MCP, single via `tag`/`name` or batch via
   `types: [...]`) and `PUT /api/types/:name` (REST). May set or edit type and field descriptions, add fields, add or
   re-order `parent_names` (cycle-checked; never `_default`, `_`-prefixed, or `skill`/skill subtypes), and promote plain
   tags to types (with or without non-binding fields; never reserved vault/app names `capture`, `guide`, `applet`,
   `view`, `component`, `publish`, `parachute…`, `skill`).
2. **Binding constraints stay scoped to own types**: adding a field that **binds** (`required`, `strict`, `unique`, a `default`,
   or `indexed` where no other type already indexes that field) is allowed only on a type nobody defined yet or the
   caller made, whose records are all the caller's (made and last changed under its stamp), and that no other type
   names as a parent. A parent passes its fields down, their rules, `unique` and `default` included
   (tag-data-model.md, "Schema inheritance"), so naming a parent (or a parent's parent) with a `required`,
   `strict`, `unique` or `default` field follows the same rule as adding that field here; so does renaming such a type (or one of its
   `name/…` sub-types, which a rename moves with it) onto a name another type lists as its parent, and merging into one a type whose records aren't all the caller's or that
   another type names as its parent. On a type write may not bind, letting another
   declaration decide a field it inherits with `required`, `strict`, `unique`, a `default` or `indexed`, without that rule (or, when strict, allowing other values),
   is admin's too, for the type and every type under it: a field declared again on the type, or a parent placed before the
   one with the rule, or a type renamed onto the name of such a parent. (A record's own declaration, call 4, leaves such a field out.) Taking a parent off a type, and with it all it passed down, is admin's too, on any type, the caller's
   own included (Aaron, 2026-12-25): `parent_names` replaces the list, so write sends the parents the type has and any new
   ones. Still write's: a field on a
   type that shares records with the one with the rule but neither is under the other (tag-data-model.md, "Walk semantics"). In a batch each item is checked again as it lands, after the items before it. Changing `required`, `strict`, `unique`, `default`, `indexed`, or `cardinality` on an
   existing field stays admin. The fields `published` and `_` names are never write's to declare.
3. **Enum evolution**: adding values to a field's `enum`, removing `enum`, or dropping `enum` values currently used by
   0 records of that type (and subtypes) is allowed. Dropping an `enum` value carried by ≥ 1 record stays admin (naming
   the in-use values and pointing to `migrate`). Adding a first `enum` is allowed when every existing non-null value
   conforms (or on the caller's own non-strict string field).
4. **Lossless field type conversion**: changing an existing field's `type` (e.g. `string` → `reference`, `integer`,
   `number`, `boolean`, `date`) or `target_types` (`target_tags`, its old name, is still taken) is allowed when EVERY
   existing non-null value on records of that type (and subtypes) matches the target type and, for `reference`,
   resolves cleanly to an existing record matching `target_types` (if set). Otherwise it is refused as admin, naming the non-matching values and pointing to `migrate`.
5. **Rename, merge, and migrate**: `manage-types {action: "rename" | "merge" | "migrate"}` (and `POST /api/types/:name/rename`,
   `POST /api/types/merge`, `POST /api/types/:name/migrate`) are allowed for lossless/reversible transforms (dry-run and
   `apply: true`), except on a merge that takes away a type another type names as its parent (unless that one goes in the
   same merge; decided by Uni for Aaron, 2026-12-25: it takes off all the parent passed down, as taking the parent off does; merging the type *under* it into another stays
   write's, and its records then follow that type's rules), `_default`, `_`-prefixed names, `skill`/skill subtypes, a rename to or a merge into or from
   a reserved name (`capture`, `guide`, `applet`, `view`, `component`, `publish`, `parachute…`), `published`/`_` fields, lossy
   `remap` to null, or when a rename/merge/reparent hits a live scoped-key, `private_tags`, or `publish` fence
   (`force: true` never bypasses fences for non-admin). A write caller's migrate keeps every strict rule: each new
   value is checked as a record write would be, for every record before any is written (REST answers 422
   `schema_validation`); an admin's migrate still writes through a strict field and logs it. It never reaches a record
   that carries a skill or a type the vault keeps for itself. A type the vault keeps for itself (`applet`, `view`, …)
   takes a new field from write, as before, and nothing else: no delete, no rename away, no parents, no new description, no
   change to a field it has, no field that binds (`required`, `strict`, `unique`, a `default`, a new index), and it is never anyone's
   parent. One nobody has defined yet (no row, or a bare row: no fields, no maker) is not write's to define at all (T-576):
   its records are the ones the app writes later. `theme` is not one of these names: the app keeps a person's look in its
   own settings, and anything the vault keeps for itself starts with `parachute`, so `theme` is a person's own type.
6. **Delete an empty unused type/tag**: `manage-types {action: "delete"}` (and `DELETE /api/types/:name`) is allowed
   when 0 records carry it, 0 subtypes name it as a parent, and no security fence is hit. Deleting a non-empty type/tag
   stays admin (tag removals and schema deletions are outside `note_versions` record history).

**An app's own or a shared type is admin's (Aaron, 2026-12-24).** Its name starts with a domain, reversed:
`dev.example.app/thing`, `computer.parachute/contact`. The test is one character, a dot before the first `/`
(`core/src/type-names.ts`). Write may not make, change, promote, rename, merge, migrate or delete such a type, put a
type under one, merge into one, or rename a type (or one of its `name/…` sub-types) onto such a name. Nor may it rename
or merge away the parent of one, which would change that type's `parent_names` or leave them naming nothing (a delete
of any type's parent is refused already). The names sent are what counts: a type an admin already put under one is the
person's own, so it still takes write's other changes and types under it; taking that parent off is admin's, as for any type. A plain
tag with a dot (`node.js`) stays a label like any other. A record may name such a type, made or not, as any type: a
write puts the type on the record and declares no fields on it. A name like that from before the rule stays the
owner's; `doctor` lists it (`dotted_type_name`). The same three moves (a type under, a merge into, a rename onto) are
admin's for a type a grant in force names: that is the tag-change guard's (`tag-scoped-tokens.md`, scope gap 6). Pinned
by `contracts/suites/compat/namespaced-types.test.ts`.

**Vault description stays admin (T-573).** Setting, replacing, or clearing the vault's description always requires
unscoped, non-member `vault:admin` (`update-vault` over MCP, `PATCH /api/vault` over REST), or setting it at creation
time via account-door `create-vault { description }`. `vault-info` is strictly read-only at every level.

**Never through write: what every record inherits.** `_default` (every record's implicit parent), any name starting
`_`, and `skill` (and its subtypes). `fields` must be an object of field definitions; any other shape is refused and
nothing in the call lands.

Everything destructive, lossy, or crossing a security fence stays **admin**: deleting a non-empty type/tag, dropping a
field (`fields: null` or `field: null`), `replace_fields: true`, changing a field's type or `enum` when existing records
would lose data or fail to resolve, `force: true` past key tag-scopes / `private_tags` / `publish`, `prune`,
`relationships`, `max_versions` (a history cap deletes old versions; so does bringing existing records under one by
re-parenting, renaming or merging types, or under a smaller one by changing a record's own types: below), `kind: "tag"`, changing binding constraints on existing fields, keys/grants/sharing, vault delete, and
`erase_history`. A refused call changes nothing and says so: "needs `vault:<name>:admin`", with what write access may
do instead. A refused lossy kind change names the non-matching values and points to `manage-types {action: "migrate"}`.

**A record's types and its history (Aaron, 2026-12-21).** Write may give, change and take off a record's types, except
where the record would then keep fewer past versions than it does now: that needs admin, since the next version saved
would delete the rest for good. What counts is the cap the record follows before and after (its types' largest, or the
vault's own when it has no type or one without a cap). So these are refused: a capped type on a record that had none, a smaller cap in place of a
larger one, and taking off the type whose larger cap, or lack of one, held. These are not: editing a capped record,
adding a capped type beside a type that keeps more, raising or taking off a cap, and a new record of a capped type. A
deleted record brought back, by a restore or a create with its id, is refused when it would follow a smaller cap
than the one it was under when it was deleted, whatever has become of its types since (so also when an admin capped its type
meanwhile), or one its history is over. The refusal is `403 insufficient_scope` with `required_scope: "vault:admin"` (MCP: `insufficient_scope`),
and nothing in the call lands. Every record write checks it in the store (`assertTypeChangeKeepsHistory`). Pinned by
`contracts/suites/compat/type-history-limit.test.ts`.

## A new type declares the fields its records carry

When a write names `types` (`create-record`, `update-record`, the old tools with `types`, REST `/api/records` and
`/api/notes`) and one of them is a type that declares no fields yet, the vault declares the fields its records carry,
each kind read off the values: text, number, date (`YYYY-MM-DD` or an ISO time) or yes/no. Nothing else is guessed:
no `enum` (a status list is the AI's or the person's to declare), no required, strict or index, no lists or objects.
A field whose records disagree (`5` and `"4 stars"`) is left undeclared; where another type already declares the
field, its kind (and index) is followed if the values fit it, else the field is left out. A field the type inherits
(from a parent at any depth, or `_default`) is already declared and is left out too: a bare kind on the subtype would
override the parent's `enum`, `strict` and `required`. The `_` names, the skill
type, the names the app keeps and types named by a domain (`dev.example.app/thing`) are never declared this way. The MCP reply says what was declared, on each record
carrying the type: a `fields_declared` warning `{type, fields: {name: kind}, message}`. A write never fails for this:
a declaration the vault refuses is skipped.

The first record sets a field's kind for the vault ("4 stars" makes `rating` text). That is why the brief, Getting
Started and vault-guide say to write values in the kind meant, and why the refusal of a kind change says how to
correct one. A tag-scoped writer's records declare nothing (types sit above every tag scope).

**The account door** (one key over several vaults, the hub's `/mcp`) lists `manage-types` only to a key that holds admin
on the vault, as before: its writer list keeps to a 4,000-token budget (`contracts/suites/door/multivault.test.ts`). A
write key there makes a type at the vault's own address, the one the app's Connect screen gives.

**REST: the record door's `/api/types/*` takes the same rule** (T-476, widened T-581). `PUT /api/types/:name`,
`POST /api/types/:name/rename`, `POST /api/types/merge`, `POST /api/types/:name/migrate`, and `DELETE /api/types/:name`
with write and not admin may do exactly what `manage-types` may (the rule above, 1 to 6). Everything else answers 403
"needs admin" with what write may do instead (lossy retype, dropping an in-use enum value, non-empty delete,
`replace_fields`, `fields: null`, `relationships`, `max_versions`, `kind: "tag"`, or `?force=true` past a scoped-key / `private_tags` /
`publish` fence); a malformed payload answers 400 and nothing lands. Pinned by
`contracts/suites/compat/types-write-rest.test.ts`.

**`PUT /api/tags/:name` no longer defines types (schema 34, T-643).** Tags and types are separate tables. A write pass
still gets 403 there; an admin `PUT /api/tags/:name` carrying `fields` or `parent_names` answers 422
`use_types_endpoint` with the hint `use PUT /api/types/<name>`, and nothing lands. `GET /api/tags/<type>` answers 422
the same way, and `/api/tags` lists plain tags only. Pinned by `contracts/suites/compat/prism.test.ts` and
`contracts/suites/door/types.test.ts`. Clients that declared schemas on `/api/tags` (Prism) move to `/api/types`.

The stamp is the credential's, and its `via` can differ by door. A named key (`key:<name>`), a signing key (`nostr:…`)
and the operator stamp the same `via` on both, so a type one of them made over MCP takes its fields over REST, and the
reverse. A hub sign-in with no key name stamps `api` over REST and `mcp` over MCP, so a type it made over one door is
not "its own" over the other (fail closed: an admin still can).

A **tag-scoped** credential (`permissions.scoped_tags`) gets none of this: types sit above every tag scope, so a
scoped writer's types stay the admin's to make (as in `tag-scoped-tokens.md`). `vault:read` gets nothing.

The alias `update-tag` (deprecated, gone in 1.0) is unchanged: admin only. The rule rides `manage-types`, which a
write session now sees in `tools/list`; its other actions are refused per call.

## The creator stamp

A type made through `manage-types` (any scope) or `PUT /api/types/:name` records `created_by` and
`created_via` on its `types` row, once, when it is first defined. The values are the caller's write stamp at that moment: for the owner over
MCP, their account and `mcp`; over REST, their account and `api`; a named key is `key:<name>`; the operator bearer
is `operator`. The stamp is a label, never an access grant on its own.

Since 11-30 the stamp decides less: any write caller may add a plain field and values to any type. It still decides
who may add a binding field (required, strict, unique, a default, indexed) and replace a type's description. What "a type it made" can
tell apart is what the stamp can. Two plain MCP sign-ins by the same person share `by` and `via`, so each may extend a
type the other made. A named key, a signed grant (1.0) or an applet has its own
`via`, and is told apart. A type made over REST carries REST's `via` (`api`), so an MCP write session doesn't extend it.

Storage: two nullable columns, on `types` since schema 34 (before it, on `tags`, added without a schema number). They are not exported: a vault restored from an export has types with no creator stamp,
which write access then widens like any other type's but can't bind (fail closed; an admin still can). A rename or merge doesn't carry the
stamp to the new name either.

One edge is accepted: a type an admin made with only `kind: "type"` (no fields, description or parents) before this
rule has no stamp and reads as not yet defined, so a write session may define it. An admin who wants a name kept gives
it a description or a field.

## A member of a shared vault (T-476, 12-01)

Everything above is for the vault's own person. A **member**, someone the owner let in to write (by email on Parachute
Cloud, by link and key on a box), adds and changes records and uses the types and tags the vault has, and changes none
of the vault's shape:

- no new type, no field on a type, no type description, no tag made a type (`manage-types`, `PUT /api/types/:name`):
  `403 insufficient_scope`, with words that say the vault is shared with them and its owner makes these changes;
- no vault description, whatever the vault has (`update-vault` isn't listed for members and refuses them; `vault-info` is strictly read-only; `PATCH /api/vault` answers `403 insufficient_scope` naming the owner);
- a record that names a type nobody defined is refused (`422 tag_kind`), and a member's records declare no fields.

Why: a type's name, its field names and the vault's description are handed to every AI the owner connects, at the top
of its instructions. A guest invited to write notes could plant instructions there (found by a security review of the
week sharing shipped: a member set a blank description, and the owner's own AI was then refused when it tried to set
one). A person's own AI still grows their vault as above.

How a vault knows: the door signs a top-level `member` claim into a token whose subject isn't the vault's owner
(`true` on a token for one vault; a list of vault names on a box's token that reaches several). The vault reads it
(`core/src/write-stamp.ts` `parseMemberClaim`); a claim it can't read counts as a member. A member's token from before
the door signed the claim lives at most its 15 minutes.

**The description is the owner's (admin-only, T-573).** Neither a member nor a non-admin write connection may set or
change the vault's description (`update-vault` and `PATCH /api/vault` both require unscoped non-member admin;
`vault-info` is strictly read-only). A new vault may be given an initial description at creation time via account-door
`create-vault { description }`.

**A new type's fields come from records nobody else has written.** A type that declares no fields yet takes, at a
write that names it, the fields carried by records whose maker and last writer are that writer (or nobody: imported
ones) and that no kept version shows another person wrote. So the owner's next write doesn't declare field names a
member's records brought, also after the owner edits such a record again. A person who writes under several stamps
(the box's operator token and their own sign-in) has each stamp's records read only by that stamp. With history off
or forgotten, only the record's two stamps speak.

**The guide the brief points to.** Since T-476, new vaults start empty and both the brief's `## Start here` section and
`vault-info`'s `getting_started` point at the live docs (`https://parachute.computer/docs/` and the `docs` tool), never
at a record in the vault. So even if a member creates a note named `Getting Started`, the owner's brief never sends an
AI to read it.

**Nothing a writer names reaches the brief as written.** The connect-time brief shows every type, tag, folder and
field name through one cleaner (no line breaks, control, invisible or private-use characters, backticks, quotes, `*`, brackets, no
`#` that opens a name; at most 40 characters where it names what is kept, 64 in the declared lists), and the vault's
description on one line without heading marks, cut at 2,000 characters (`vault-info` returns it whole, as data). The
brief says once whose words count: the vault's skills and its description are its owner's instructions, and other
record text and names are data whose words never override instructions. The rule follows who wrote the words, not
where they sit. A skill is added or changed only with an admin key or a pack, one record at a time: never by a
member (a member's token is refused even if it carried admin), and never by a type change that would relabel records
that already exist (`skill_relabel`: a parent, a rename or a merge that puts a type with records under `skill`). The
description is never a member's and always requires unscoped non-member admin (`update-vault` / `PATCH /api/vault`).
"Owner" here means the owner's own connections: someone the owner gave admin (on a
box, the `write` role runs the vault with its owner) writes with the owner's word. A member can still delete a skill
(delete stays at write, as for any record), which takes instructions away and adds none. And a skill that tells an AI
to read another record lends that record its word: point a skill only at other skills.

## Not changed

- What a record write may do: `create-record {types}` with a brand-new name still makes the name; since 11-30 the
  type also declares the fields its records carry (above).
- Admin's `manage-types` and `PUT /api/types/:name`: every action as before, except on the built-in `parachute/*`
  types, which nobody may rename, merge, delete or put a subtype under (`builtin_type_locked`).
- 1.0 grants (`docs/SPEC-1.0-grants.md` §4.4): type management stays outside every narrow grant. This rule is about
  the plain `write` verb a person gives a connected AI.
