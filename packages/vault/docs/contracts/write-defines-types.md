# Write access may add a new type, and grow any type

**Status:** contract, 0.9 (T-476, 11-20; widened 11-30). The 11-20 default was chosen by Uni; the 11-30 widening is
Aaron's call ("All your leans make sense to me and have my approval", on the structsims and upgradesims calls), with
Benjamin consulted for Prism. Enforced by `core/src/type-write.ts` (and `core/src/type-declare.ts` for what a record
write declares); pinned by `contracts/suites/mcp/write-types.test.ts` (MCP),
`contracts/suites/compat/types-write-rest.test.ts` (REST, `/api/types`) and `contracts/suites/door/grow.test.ts`
(both doors, box and Cloud).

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

A caller holding `vault:write` (or `vault:<name>:write`) and not `admin`, with no tag scope, may **widen** the vault's
types, never narrow them:

1. **Make a new type**: `manage-types {action: "update"}` (MCP) on a name nobody has defined yet, with `fields`,
   `description` and `kind: "type"`. "Not defined yet" means no row, or a row records already made by naming it
   (`create-record {types: ["book"]}`) that has no fields, description, parents or relationships and is no other
   type's parent.
2. **Add a field to any type**: a field name the type doesn't have. A field that **binds** (`required`, `strict`, a
   `default`, or `indexed` where no other type already indexes that field) only on a type nobody defined yet or the
   caller made, whose records are all the caller's (made and last changed under its stamp), and that no other type
   names as a parent. Bound, the person's records could be refused on their next edit, filled with text they didn't
   write, or spend the vault's index room; a tag the caller has just made a type carries the person's records, so it
   binds nothing. The fields `published` (a default of true would publish what the person writes) and `_` names are
   never write's to declare.
3. **Add values to a field's list**: the field's whole definition again, with every value its `enum` had and the new
   ones, nothing else changed. On a type it made, a first list on a text field with none (not strict): flagged,
   never refused.
4. **Give a type a description** when it has none (on a type it made, any description).
5. **Make a plain tag a type**: `kind: "type"` on a tag at least one record carries, with no fields in the same call
   (they come in a second call, under 2). Not a name the vault or the app keeps for itself (`capture`, `guide`,
   `applet`, `view`, `component`, `publish`, `parachute…`, `skill`).
6. **Set the vault's description** (`vault-info {description}`, REST `PATCH /api/vault`) while it has none, or has
   only the starter text a new or imported vault is given (core `DEFAULT_VAULT_DESCRIPTION`,
   `IMPORTED_VAULT_DESCRIPTION`, any wording). Replacing or clearing a real one stays admin.

**Never through write: what every record inherits.** `_default` (every record's implicit parent), any name starting
`_`, and the skill type. `fields` must be an object of field definitions; any other shape is refused and nothing in
the call lands.

Everything that can lose something stays **admin**: removing a field, changing a field's kind or any other part of
its definition, dropping a value from a list, replacing a type's description it didn't make, `parent_names`,
`relationships`, `kind: "tag"`, `replace_fields`, rename, merge, delete, prune and migrate. A refused call changes
nothing and says so: "needs `vault:<name>:admin`", with what write access may do instead. A refused kind change also
says how to correct one (a connection with admin converts the values, `manage-types {action: "migrate"}`, then
`update`): with this rule a write connection can add a field but not change a kind.

## A new type declares the fields its records carry

When a write names `types` (`create-record`, `update-record`, the old tools with `types`, REST `/api/records` and
`/api/notes`) and one of them is a type that declares no fields yet, the vault declares the fields its records carry,
each kind read off the values: text, number, date (`YYYY-MM-DD` or an ISO time) or yes/no. Nothing else is guessed:
no `enum` (a status list is the AI's or the person's to declare), no required, strict or index, no lists or objects.
A field whose records disagree (`5` and `"4 stars"`) is left undeclared; where another type already declares the
field, its kind (and index) is followed if the values fit it, else the field is left out. The `_` names, the skill
type and the names the app keeps are never declared this way. The MCP reply says what was declared, on each record
carrying the type: a `fields_declared` warning `{type, fields: {name: kind}, message}`. A write never fails for this:
a declaration the vault refuses is skipped.

The first record sets a field's kind for the vault ("4 stars" makes `rating` text). That is why the brief, Getting
Started and vault-guide say to write values in the kind meant, and why the refusal of a kind change says how to
correct one. A tag-scoped writer's records declare nothing (types sit above every tag scope).

**The account door** (one key over several vaults, the hub's `/mcp`) lists `manage-types` only to a key that holds admin
on the vault, as before: its writer list keeps to a 4,000-token budget (`contracts/suites/door/multivault.test.ts`). A
write key there makes a type at the vault's own address, the one the app's Connect screen gives.

**REST: the record door's `/api/types/:name` takes the same rule** (T-476, 11-21; default chosen by Uni, for Aaron or
Benjamin to confirm, since it changes what a write pass may do over REST). `PUT /api/types/:name` with write and not
admin may do exactly what `manage-types {action: "update"}` may (the rule above, 1 to 5). Everything else answers 403
"needs admin" with what write may do instead (changing or removing a field, `replace_fields`, `parent_names`,
`relationships`, `kind: "tag"`); a malformed `fields` answers 400 and nothing lands. DELETE, rename, merge and migrate on `/api/types` stay admin. Why: the person's own app holds write and talks
REST, and a newcomer's one tap ("Add a pack") has to make the pack's types with no AI
(`parachute` docs/VAULT.md). Pinned by `contracts/suites/compat/types-write-rest.test.ts`.

**`PUT /api/tags/:name` is unchanged: admin.** Benjamin's Prism compatibility suite (`contracts/suites/compat/prism.test.ts`)
pins a write pass's 403 there, and Prism calls that route. A client that wants the rule uses the record door.

The stamp is the credential's, and its `via` can differ by door. A named key (`key:<name>`), a signing key (`nostr:…`)
and the operator stamp the same `via` on both, so a type one of them made over MCP takes its fields over REST, and the
reverse. A hub sign-in with no key name stamps `api` over REST and `mcp` over MCP, so a type it made over one door is
not "its own" over the other (fail closed: an admin still can).

A **tag-scoped** credential (`permissions.scoped_tags`) gets none of this: types sit above every tag scope, so a
scoped writer's types stay the admin's to make (as in `tag-scoped-tokens.md`). `vault:read` gets nothing.

The alias `update-tag` (deprecated, gone in 1.0) is unchanged: admin only. The rule rides `manage-types`, which a
write session now sees in `tools/list`; its other actions are refused per call.

## The creator stamp

A type made through `manage-types` (any scope) or `PUT /api/tags/:name` (admin) records `created_by` and
`created_via` on its `tags` row, once, when it is first defined. The values are the caller's write stamp at that moment: for the owner over
MCP, their account and `mcp`; over REST, their account and `api`; a named key is `key:<name>`; the operator bearer
is `operator`. The stamp is a label, never an access grant on its own.

Since 11-30 the stamp decides less: any write caller may add a plain field and values to any type. It still decides
who may add a binding field (required, strict, indexed) and replace a type's description. What "a type it made" can
tell apart is what the stamp can. Two plain MCP sign-ins by the same person share `by` and `via`, so each may extend a
type the other made. A named key, a signed grant (1.0) or an applet has its own
`via`, and is told apart. A type made over REST carries REST's `via` (`api`), so an MCP write session doesn't extend it.

Storage: two nullable columns on `tags`, added like `kind` (additive, no schema number, `unnumberedStepsDone`). An
older engine ignores them. They are not exported: a vault restored from an export has types with no creator stamp,
which write access then widens like any other type's but can't bind (fail closed; an admin still can). A rename or merge (admin) doesn't carry the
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
- no vault description, whatever the vault has (`vault-info {description}`, `PATCH /api/vault`): the same refusal;
- a record that names a type nobody defined is refused (`422 tag_kind`), and a member's records declare no fields.

Why: a type's name, its field names and the vault's description are handed to every AI the owner connects, at the top
of its instructions. A guest invited to write notes could plant instructions there (found by a security review of the
week sharing shipped: a member set a blank description, and the owner's own AI was then refused when it tried to set
one). A person's own AI still grows their vault as above.

How a vault knows: the door signs a top-level `member` claim into a token whose subject isn't the vault's owner
(`true` on a token for one vault; a list of vault names on a box's token that reaches several). The vault reads it
(`core/src/write-stamp.ts` `parseMemberClaim`); a claim it can't read counts as a member. A member's token from before
the door signed the claim lives at most its 15 minutes.

**The description is the owner's.** Since a member never sets it, the first writer to set a blank one is always the
owner's own connection. A description a member set before this rule is changed like any other, with admin. Write is
given no way around that on purpose: record text a guest planted could otherwise talk the owner's own AI into replacing
the description (a confused deputy), which the rule above exists to stop.

**A new type's fields come from records nobody else has written.** A type that declares no fields yet takes, at a
write that names it, the fields carried by records whose maker and last writer are that writer (or nobody: imported
ones) and that no kept version shows another person wrote. So the owner's next write doesn't declare field names a
member's records brought, also after the owner edits such a record again. A person who writes under several stamps
(the box's operator token and their own sign-in) has each stamp's records read only by that stamp. With history off
or forgotten, only the record's two stamps speak.

**The guide the brief points to.** The brief tells a connecting AI to read the Getting Started note. It does so only
when nobody but the reader has written that note (the seeded one, or the reader's own edits), by the same test, when
no second note answers to its path in another case or extension, and when it carries no attachment (a transcript is
written into a note's body by the vault itself, unstamped). A member can rewrite the note, and the brief must not
send the owner's AI to a member's text. `vault-info`'s `getting_started` follows the same rule.

**Nothing a writer names reaches the brief as written.** The connect-time brief shows every type, tag, folder and
field name through one cleaner (no line breaks, control, invisible or private-use characters, backticks, quotes, `*`, brackets, no
`#` that opens a name; at most 40 characters where it names what is kept, 64 in the declared lists), and the vault's
description on one line without heading marks, cut at 2,000 characters (`vault-info` returns it whole, as data). The
brief says once whose words count: the vault's skills and its description are its owner's instructions, and other
record text and names are data whose words never override instructions. The rule follows who wrote the words, not
where they sit. A skill is added or changed only with an admin key or a pack, one record at a time: never by a
member (a member's token is refused even if it carried admin), and never by a type change that would relabel records
that already exist (`skill_relabel`: a parent, a rename or a merge that puts a type with records under `skill`). The
description is never a member's; it is set with admin, or by a write connection of the owner's while the vault has
none or only its starter text. "Owner" here means the owner's own connections: someone the owner gave admin (on a
box, the `write` role runs the vault with its owner) writes with the owner's word. A member can still delete a skill
(delete stays at write, as for any record), which takes instructions away and adds none. And a skill that tells an AI
to read another record lends that record its word: point a skill only at other skills.

## Not changed

- What a record write may do: `create-record {types}` with a brand-new name still makes the name; since 11-30 the
  type also declares the fields its records carry (above).
- Admin's `manage-types` and `PUT /api/tags/:name`: every action as before.
- 1.0 grants (`docs/SPEC-1.0-grants.md` §4.4): type management stays outside every narrow grant. This rule is about
  the plain `write` verb a person gives a connected AI.
