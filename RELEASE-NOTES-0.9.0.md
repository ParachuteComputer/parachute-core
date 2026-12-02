# Parachute 0.9.0

0.9 gives Parachute plainer names and a vault your AI can shape. Notes are now **records**, and a tag with fields is
now a **type**. Everything you have keeps working: old names still answer, and nothing in your data is lost or
rewritten. This is the same 0.9 that Parachute Cloud runs, and what the one-line installer gives a new box.

## What changed since 0.8

**Records and types.** A record is anything in your vault: a note, a task, a person, a meeting. A type says what kind
of thing it is and which fields it has (a `task` with `status` and `due`). In 0.8 both were tags; in 0.9 a tag with
fields or parents is a type, and every other tag stays a plain tag. Every tag query finds what it found before.

**New names for your AI's tools.** `query-records`, `create-record`, `update-record`, `delete-record`, `list-types`
and `manage-types` replace the note and tag tools. An AI connected on 0.8 keeps working: the old tool names still
answer through 0.9, and are removed at 1.0.

**New names for commands.** About a dozen verbs you can guess: `parachute setup`, `serve`, `start`, `stop`, `status`,
`logs`, `doctor`, `vault`, `keys`, `user`, `backup`, `upgrade`, `changes`, `version`. The old ones (`auth mint-token`,
`vault create`, `expose`, …) still run and print one line saying what replaced them. `parachute changes` lists every
rename; `parachute changes <old name>` answers for one.

**Keys.** `parachute keys new <name> --vault <vault> --can read|write` makes a key for a script or an AI, held to one
vault. From the Parachute app you can also hold an AI's key to some of the vault's types. 0.8's tokens become keys.

**Your AI can grow your vault.** On a normal write connection it can add a type, add fields and status values, and
describe them. Someone you share a vault with can add and change records, but can't reshape it. On a box that goes for
everyone with the `member` role, an agent too: give your own AI `write`, not `member`.

**Also new:** sharing a vault with a person by email; applets (small screens over your vault) in the Parachute app and
inside Claude; skills kept in your vault (an admin key adds or changes one); `parachute jobs run` for an applet's jobs; a `docs` tool so an AI reads how
to do a thing; an AI reads and edits a record by line, as it does a file; Changes that say who wrote what; folders;
one plain shape for every refusal, with the fix. A new vault starts empty: the app welcomes you, and the guides live
at https://parachute.computer/docs/ (`parachute-vault add-pack welcome` adds them as notes if you want them).

The full list, release by release: `CHANGELOG.md` (0.9.0-pre.1 to 0.9.0).

## Moving a 0.8 box to 0.9

Nothing moves on its own: a 0.8 box stays on 0.8 until you move it.

1. **Try it on a copy** while 0.8 keeps serving: `bunx @openparachute/core@latest upgrade --check`. It changes
   nothing, and lists your busy plain tags (on 20 or more notes) with the call that makes one a type.
2. **Move.** Re-run the one line with `--channel latest`
   (`curl -fsSL https://parachute.computer/install/parachute.sh | bash -s -- --channel latest`), or by hand:
   `parachute stop`, `bun add -g @openparachute/core@latest`, `parachute start`. The first start backs the home up
   beside it (`~/parachute-upgrade/`) and records the step in `run/release.json`. 0.9 won't take the step while 0.8
   still serves the home.
3. **Check:** `parachute status` and `curl -s http://127.0.0.1:1939/health` say 0.9.0.

No schema number moves from 0.8 to 0.9, so the way back keeps every write.

## Going back to 0.8

`parachute stop`, then `parachute upgrade --rollback`. It changes no database: it records the way back in
`run/release.json` and says what to put back. On an npm or bun install that is
`bun add -g @openparachute/core@0.8`, then `parachute start`. Records, tags and keys written under 0.9 are kept and
0.8 serves them, with one exception: a key held to some types stops working on 0.8 (0.8 can't enforce that limit,
so it refuses the key rather than open the whole vault). Use `--restore` only if 0.9 damaged data: it puts the
step's backup in place and exports what changed since. Details: `docs/UPGRADE-0.9.md`.

## A box on 0.7

Move it with `parachute-core takeover` first (README, "Install"); 0.9 then takes it from there.
