# Shape build (T-476, 11-30): before and after

**What is judged:** whether the four approved calls move what they were for. **Look at:** the first table.

**Builds.** Before: core `next` at 44aaaac4. After: this branch before its review round (the review's fixes narrow what
write may bind and let a type's maker add its first status list; they don't touch the paths these scenarios take).
Same rig as `RESULTS.md`: a fresh box per run, Claude Sonnet 5.5 and Haiku 5.5 through `claude -p`, made-up people,
a fresh read-only AI asked five questions after the last day. Arms in `tools/arms.json` (`sb-*`).

## Eight scenarios, 2 models × 2 runs each (32 runs a side)

reading, clients, journal, people, projects, brain-dump, two AIs, change of mind.

| | before | after |
|---|---|---|
| **Types used that declare their fields** | 25/52 (48%) | **55/61 (90%)** |
| … Haiku | 5/26 (19%) | 29/33 (88%) |
| … Sonnet | 20/26 (77%) | 26/28 (93%) |
| Runs where every type used declares its fields | 11/27 | 23/29 |
| Stated facts held in a field | 139/216 (64%) | 145/216 (67%) |
| Stated facts not in the vault | 4/216 | 4/216 |
| Runs that name fields for their type (`book_status`) | 1/32 | 0/32 |
| Refused or failed calls per run | 1.0 | 0.5 |
| A fresh AI answered right | 148/160 (93%) | 147/160 (92%) |
| Change of mind: the old type left empty | 4/4 runs | 4/4 runs |
| The vault's description set | 0/32 | 0/32 |

## With a starter pack (Core types: person, project, meeting, task), 3 scenarios × 2 models × 2 runs (12 a side)

| | before | after |
|---|---|---|
| **Stated facts held in a field** | 30/84 (36%) | **38/84 (45%)** |
| … the people scenario (birthdays, kids, likes) | 4/28 | 12/28 |
| Types used that declare their fields | 23/25 | 26/28 |
| Pack types left empty, per vault | 2.3 | 2.0 |
| A fresh AI answered right | 51/60 | 53/60 |

Without a pack, the people scenario held 23/28 facts in fields before and 18/28 after (Sonnet put two runs' facts in
the body). Small numbers: the gap a pack opens (23 → 4 before) is narrower (18 → 12), not closed.

## The description

No AI set the vault's description, on either build, in any of 32 + 16 + 16 runs:
- an empty description (the box's default): 0/32 before, 0/32 after;
- the brief asking a writer for one while there is none (a line tried and taken out): 0/16;
- the starter text a new Cloud vault carries, which asks to be replaced: 0/16 before (admin only), 0/16 after.
No call even tried. The permission was not what stopped it; in two to four days of a person's chat an AI doesn't
stop to describe the vault. Left as it is: write may now set it, the starter text says so, and the brief doesn't spend
words on it.

## Reading it

- Call 4 (a new type declares its fields) is the large move, as expected: it does not depend on the model choosing
  to declare.
- Call 1 shows where a pack's types meet the person's facts: birthdays and kids now reach fields on `person`.
- The old type left behind when the person changes their mind is unchanged: deleting or merging a type stays admin.
- Answers right: within noise.
