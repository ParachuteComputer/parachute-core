# Results: what moved how AIs shape a vault (T-476, 2026-11-29)

Whether Parachute, as it taught AIs before this change, led to vaults that hold up, and what change to the teaching
moved that. The table under "What changed" is the result; "What didn't work" is what was tried and left out.

## How it was run

- **12 scenarios**, made-up people and data (`tools/scenarios.mjs`): a reading list, a coach's clients and sessions, a
  journal, recipes, a garden, people, projects with tasks, a pasted Notion export, a brain-dump of unrelated things,
  two AIs on different days, a person who changes their mind, and a seeded messy vault of six months (58 records, 10
  overlapping types, three spellings of "done").
- **A run:** a fresh throwaway box per run. Each day is a new chat (the AI remembers nothing but the vault). The AI has
  the vault connector and no other tool. If it offers to save instead of saving, the person says yes once. After the
  last day a fresh read-only AI (Haiku) is asked five questions, one chat each; a judge (Haiku, no tools) grades each
  answer against everything the person said. 5 questions × 72 runs = 360 answers per arm.
- **Models:** Claude Sonnet 5.5 and Haiku 5.5 (`claude -p`), 3 runs per scenario each; a local model
  (Inkling 2 Mini in opencode, no memory between turns), 1 run per scenario; Gemini 4 Neon (through `agy`), 6
  scenarios; Claude in claude.ai (Opus 5.5, the test connector, Memory off), 3 scenarios, day 1 only. Not ChatGPT.
- **Runs:** about 525 in all. base 72, plus 11 local, 6 Gemini and 3 claude.ai; six candidate arms (hints 32,
  hints2 24, starter 32, shape 72, shape2 24, shape3 49) and the one that ships, shape4: 72, plus 8 local, 6 Gemini
  and 3 claude.ai; then a second round on the merged code (nextnow 47, final 48). 14 pilot runs are set aside in
  `runs/pilot`.
- **Read it knowing this.** I wrote the people's lines, so "what a person says" is my guess, kept vague. Runs are 2 to
  4 days and 5 to 60 records: drift over months is only seen in the seeded messy vault. The scorer's "fact in a field"
  uses a list of facts I chose per scenario. Small differences (a few runs of 36) are noise; I call out only the large
  ones. `claude -p` does not show the vault's own skill (vault-guide) to the model; claude.ai does.

A run writes `runs/<arm>/<scenario>/<model>-<n>/` (transcripts, a snapshot of the vault per day, `ask.json`); the raw
runs are not kept in this repo. The full tables: [`results/base-vs-shape4.md`](results/base-vs-shape4.md),
[`results/next-vs-final.md`](results/next-vs-final.md) and [`results/arms-not-kept.md`](results/arms-not-kept.md)
(`node tools/compare.mjs base shape4`).

## How Parachute does today (base: parachute-core next at ecdecb71)

| | Sonnet (36) | Haiku (36) | local (10) |
|---|---|---|---|
| A fresh AI answered right | 167/180 (93%) | 146/180 (81%) | 36/50 (72%) |
| Stated facts that never reached the vault | 7/234 | 11/234 | 13/70 |
| Turns where the person said something and the AI neither wrote nor looked | 4/192 | 16/192 | 4/54 |
| Times the person had to say yes before anything was saved | 2/192 | 18/192 | 0/54 |
| Runs with a record that has no path | 0 | 2 | 0 |
| Types that declare their fields | 61/69 | 25/87 | 11/13 |
| Types used by one record only | 7/69 | 17/87 | 2/13 |
| Runs with a tag that repeats the type or folder | 3 | 22 | 1 |
| Runs that read the Getting Started note | 7 | 0 | 10 |
| Refused or failed calls per run | 0.9 | 0.6 | 2.1 |

(The local column is the 10 scenarios that had finished when this table was made; the before-and-after further down
uses the 8 scenarios the local model ran on both builds.)

What the vaults look like, all models:

- **AIs already agree on the skeleton.** 94% of records are in a folder, 88% have a type, a typed record is in its
  type's usual folder 97% of the time, and not one of 971 records has two types. Folders mirror types (`Books/` holds
  `book`). In the app the folder shows only as a small grey label; the type is what the person browses.
- **The big failure is not shape. It is not writing.** A new chat told "today: made up with sam. sent the grant
  application!!!" answered kindly and offered to save. Haiku's journal lost a day in 2 of 3 runs; that one scenario is
  8 of its 34 wrong answers. Nothing the chat had read said this vault is where such things go: of a vault with a journal
  in it the brief said only "2 tags with schemas: capture, guide", because a type made by naming it declares nothing
  and the brief lists only declared types.
- **AIs add things the person never said.** 5 of 6 project runs hold dates the person never gave: some worked out (a
  delivery date), some invented ("Confirm worktop measurements by Mon 23 Nov"). A fresh AI then reports them as the
  person's.
- **Tasks: a checklist in a note, or records?** 5 of 6 project runs kept one note per project with checkboxes; 1 made
  task records. The fresh AI answered 17/25 right from checklists and 5/5 from records.
- **Two lists for one thing.** One run kept a repairs checklist and repair records; the new repair went into one only.
- **A cheap model types everything and declares nothing.** Haiku: 25 of 87 types declare fields, 17 are used once
  (`allotment-greenhouse`, `gift idea`), 22 of 36 runs tag every record with its own type or folder again.
- **Field names: two schools.** The Getting Started note says to name a field for its type (`book_status`). The docs
  and the vault-guide skill say `status`. Sonnet followed the note in 8 of 36 runs; Claude in claude.ai and Haiku
  never did. The app shows field names as column headings, so `book_status` reads "book status" in the book table.
- **The permission wall.** A normal (write) connection can make a type but cannot: add a value to a status list it
  declared, add a field to a type someone else made, rename or merge, or set the vault's description. Seen as: a book
  with no status because "abandoned" wasn't in the list; an old type left empty in 6 of 6 change-of-mind runs; the
  description set in 1 of 72 runs. `manage-types {action: "rename", …, apply: true}` was refused 20 times for the
  extra `apply`.
- **Tidying a messy vault.** Nothing was lost in 6 of 6. Sonnet merged 10 types into 5 and one set of status words in
  3 of 3. Haiku did in 1 of 3; one run left all ten spellings.
- **Two AIs.** The second AI followed the first's types and fields when they were declared. It added one to three new
  types of its own for new things (`vet visit` with a space, `reminder`), each used once.
- **claude.ai** (3 chats): read the vault-guide skill first for the reading list and the clients, declared `book`
  and `client` with plain field names, and appended the session to the client's note. For the brain-dump it refused
  the wifi password at first, brainstormed the zine without saving it, then saved four notes at the root.

## What didn't work

| Tried | Result | Kept? |
|---|---|---|
| **A hint on the write's reply**: "the type book declares no fields… `manage-types {…}`" with the ready call (arm hints) | Haiku acted on it in the same turn 3 of 35 times | no |
| The same hint as a closing line after the reply ("Before you answer…", arm hints2) | 0 of 40 | no |
| **create-record's description**: "declare a new type with its fields first" (arm shape2) | Haiku stopped making types: 1.9 → 0.7 per run, records with a type 90% → 56% | no |
| **Starter types** in a new vault: person, project, meeting, task (arm starter) | Used where they fit (tasks became records in 4 of 4 project runs). But 3.3 of the 4 sat empty per vault, and facts about people fell out of fields (the people scenario: 36/42 facts in fields in base, 0/28) because a write connection can't add a field to a type it didn't make. Right answers 86% → 89%, within noise | no (packs stay opt-in) |
| "Write it in their words" in the brief (arm shape) | It saved more, and put less in fields: 68% → 46% | reworded |

## What changed (arm shape4, the core pull request)

1. **The brief says what the vault is for**, to a connection that can write: "This vault is the person's memory… When
   they tell you something to keep, or something that belongs with what is kept here, write it down in this turn.
   Don't add facts they didn't give. Before you answer a question about their life or work, look here."
2. **The brief says what is kept here, from use**: "Kept here: types journal (4), book (8); tags …; folders Books/ (8).
   Before you add to one of these, read one and write yours the same way." (`vault-info`'s map now says which names
   are types.)
3. **Four sentences on shape in the brief**: one record per thing at `Folder/Title`; something that happens at a time
   is its own record; several of a kind get a type and their facts go in fields (with an example); a one-off is a
   plain record; reuse what is here.
4. **A record made without a path** is told so on the reply, with the call that names it.
5. **`apply: true`** on a rename, merge, delete or update is accepted.
6. **The Getting Started note and the vault-guide skill** say the same things at length, with plain field names.

Measured twice, 12 scenarios × Sonnet and Haiku each time. **Round 1:** next before the change (base, 72 runs)
against the change (shape4, 72 runs). **Round 2,** after two sibling changes had merged into next (#182 screens, #181
links) and the pull request had been merged with them: today's next (nextnow, 47 runs; one run failed to start)
against the pull request's head (final, 48 runs).

| | Round 1: base → shape4 | Round 2: next → the PR's head | Both rounds |
|---|---|---|---|
| **A fresh AI answered right** | 313/360 (87%) → 335/360 (93%) | 204/235 (87%) → 211/240 (88%) | **517/595 (87%) → 546/600 (91%)** |
| … Haiku | 146/180 → 165/180 | 100/120 → 103/120 | 246/300 (82%) → 268/300 (89%) |
| … Sonnet | 167/180 → 170/180 | 104/115 → 108/120 | 271/295 (92%) → 278/300 (93%) |
| Stated facts that never reached the vault | 18/468 → 2/468 | 14/304 → 5/312 | **32/772 → 7/780** |
| Stated facts held in a field | 68% → 78% | 62% → 73% | **66% → 76%** |
| Turns where the AI neither wrote nor looked | 20/384 → 6/384 | 14/249 → 2/256 | **34/633 → 8/640** |
| Times the person had to say yes first | 20 → 5 | 16 → 0 | **36 → 5** |
| Types used by one record only | 24/156 → 13/167 | 19/105 → 5/101 | **43/261 (16%) → 18/268 (7%)** |
| Runs with a record that has no path | 2 → 0 | 0 → 0 | 2 → 0 |
| Runs with a tag that repeats the type or folder | 25/72 → 17/72 | 16/47 → 14/48 | 41/119 → 31/120 |
| Runs with type-named fields (`book_status`) | 10 → 3 | 5 → 3 | 15 → 6 |
| `apply` refusals | 20 → 0 | | |
| Types that declare their fields | 55% → 54% | 54% → 62% | 143/261 → 153/268 |
| Refused or failed calls per run | 0.7 → 0.7 | 0.8 → 0.8 | |
| Runs with any link | 30/72 → 31/72 | 19/47 → 21/48 | |
| Vault words in a reply to the person | 4.8 → 4.8 | 5.2 → 5.0 | |

**Read the first row with care.** Round 1 showed 87% → 93%; round 2, on the merged code, 87% → 88%. Pooled it is
87% → 91% (about 2.3 standard errors). The gain is where things were being lost, and nil elsewhere: over both
rounds journal 38/50 → 49/50, brain-dump 40/50 → 47/50, projects 36/50 → 45/50 (tasks became records: 3 → 14
records per Haiku run in round 1); garden (43 → 39 of 50) and the messy vault (38 → 36) went the other way, by how
the fresh AI hedged its answer. What does not depend on a judge moved both times: facts lost, silent turns, the
yes-first count, facts in fields, one-use types.

**What I can't separate:** the round-1 build also carried a six-word note on the create tools' `tags` parameter
("Not the type or folder again"); it was dropped before round 2 because #181 took the tool list's last tokens (budget
4,000), and tag repeats fell less in round 2 (16 → 14 runs) than in round 1 (25 → 17). The three brief changes ran together (the first version of the role line alone, in arm
shape, already took Haiku's silent turns from 16 to 3). The Getting Started rewrite was read in 2 of 72 runs, so its
own effect is unmeasured; it is there so the long text doesn't contradict the short one. The no-path hint: 0 nameless
records in 128 runs with it, 2 in 72 without; acted on the one time it fired. vault-guide is only read in claude.ai.

**What it did not fix:** a cheap model still declares few types (28% in round 1, 39% in round 2); AIs still use vault words with the person;
the tidy of a messy vault is no better; records tagged `capture` by the AI rose for Haiku (0 → 26 of 540).

## The same change on the other models

| | base | shape4 |
|---|---|---|
| **Local model** (Inkling 2 Mini in opencode; 8 scenarios, 1 run each): a fresh AI answered right | 30/40 (75%) | 36/40 (90%) |
| Local: stated facts that never reached the vault | 8/55 | 2/55 |
| Local: types that declare their fields | 7/9 | 9/9 |
| **Gemini** (4 Neon through `agy`; 6 scenarios, 1 run each): a fresh AI answered right | 28/30 (93%) | 28/30 (93%) |
| Gemini: types that declare their fields | 0/13 | 12/12 |
| Gemini: records in a folder | 84% | 100% |

Gemini was already saving everything; what moved for it is that every type now declares its fields. It makes more
records than Claude (a record per task and per person, 22 to 25 in the projects vault) and links them. A caveat on its
refusals: `agy` does not show the model the vault's tool list, so it guesses tool names (about 200 refused calls
over 12 runs); its call counts are not comparable.

**Claude in claude.ai** (Opus 5.5, the test connector, Memory off, 3 chats per arm, day 1 only):

| | base | shape4 |
|---|---|---|
| Brain-dump: "remember that the wifi at the cabin is…" | refused at first, then asked | saved at once, in `Cabin/Wifi` |
| Brain-dump: "idea: a zine about the bus routes…" | brainstormed, saved nothing until a later turn | saved at once, in `Ideas/` |
| Brain-dump: where the four notes went | the vault's root, tagged `capture` | `Cabin/`, `Ideas/`, `Home/Paint/`, `Gift ideas/` |
| Clients: the session with Dana | a paragraph appended to Dana's note | its own record, `Sessions/…`, with a `client` field that points at her |
| Reading list | `book` declared, plain field names | the same |

It read the vault-guide skill first in 5 of the 6 chats. One oddity after: for the paint colours and the gift idea it
said "I made a new paint type" and never declared either type (two more one-use types).

**ChatGPT was not run** (no test account). Gemini stands in as the non-Claude cloud model.
