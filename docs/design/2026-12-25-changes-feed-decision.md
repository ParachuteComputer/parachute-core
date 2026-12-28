# The held changes feed: drop it, and make the id pass an ids-only list

2026-12-25, against `next` at `e351f1c1`. No product code here.

**The question (Aaron or Benjamin, yes or no):** close #113 and the five held PRs around it (#114, #115, #117, #118,
#123; branches kept), and have `@openparachute/connect` ask for a list of ids only?

**Recommendation: yes, drop.** The id pass is expensive because each id comes with about 700 bytes the client throws
away, in pages of 500. The vault already has a query for the ids alone. A prototype that serves it cut 100,000 records
from 71 MB and 28 s of CPU to 2.9 MB and 0.2 s. It can't name a record that left, because it only lists what the
caller can see now. A feed means rebuilding two large PRs and writing a log row on every change in every vault,
whether or not anyone reads it. `connect` isn't on npm yet, so no published app is waiting for one.

## What it costs today

One catch-up's id pass, as `connect` sends it (`packages/connect/src/session.ts`, `doSync`). After the first load it
runs each time the app opens and each time its live socket reconnects. "Ids only" is a scratch prototype: the same
request answered by `seedHeldNoteIds`.

| Records of the app's type | Today: requests, bytes | Today: time, vault CPU (whole vault / held to the type) | Ids only: bytes | Ids only: time, vault CPU (whole vault / held to the type) |
|---|---|---|---|---|
| 1,000 | 3, 0.71 MB | 0.15 s / 0.28 s, CPU 0.09 s / 0.10 s | 29 kB | 0.06 s / 0.04 s, CPU under 0.02 s |
| 20,000 | 41, 14.1 MB | 3.2 s / 3.8 s, CPU 2.1 s / 2.2 s | 0.58 MB | 0.07 s / 0.11 s, CPU 0.04 s / 0.04 s |
| 100,000 | 201, 70.6 MB | 49 s / 48 s, CPU 27.9 s / 28.6 s | 2.9 MB | 0.21 s / 0.27 s, CPU 0.14 s / 0.17 s |

- The cost follows the app's own list, not the vault: 1,000 charts beside 100,000 tasks still take 0.71 MB and about
  0.06 s of CPU. For a small app there is little to fix. At 20,000 there is.
- Measured on a throwaway box built from `next`, over HTTP, with made-up 1.4 kB records. Medians of 3, after one
  warm-up. The machine was busy (load 14 to 52 on 12 cores), so trust bytes and CPU more than time. An earlier run of
  5 gave the same bytes and 28 s of CPU at 100,000. The hosted door wasn't measured.
- The box sends no compression. A door that does would narrow the gap in bytes (gzipped, 2.2 MB against 0.8 MB at
  100,000, on repetitive made-up text). CPU is the firmer argument.

## Does the hold still stand?

Its reason is gone. #113 waits for "0.9.0 to 0.9.3" to ship together first. The 0.9.3 commit it branches from (#105)
went out in 0.9.0-pre.1; 0.9.0 went stable on 12-04 and 0.9.1 on 12-21. npm has no 0.9.2 or 0.9.3, and neither the
changelog nor `RELEASING.md` mentions a hold.

## What reviving takes

Trial merge of `next` into each branch, in a scratch clone, not pushed. Both are 315 commits behind.

- **#114: 12 of its 30 files conflict** (34 places): `store.ts`, `schema.ts`, `history.ts`, `mcp-short.ts`,
  `row-costs.test.ts` in core; `routes.ts`, `routing.ts`, `mcp-tools.ts` in the server; `mutants.ts`, the `box-0.9.1`
  golden file, `HTTP_API.md`, the vault changelog.
- **#113: the same 12 files** (36 places), since it carries #114.
- **What git doesn't flag is worse.** Since schema 34 a record's types are in their own table, `record_types`. #114's
  triggers watch `notes`, `note_tags` and `links`. Run on today's schema, renaming a type logs nothing, and a delete,
  or taking a type off, logs at most a row that doesn't name the old type. A key held to a type would never hear that
  anything left.
- The REST handlers both PRs edit have moved from `src/routes.ts` to `core/src/rest/`, so those edits are made again.
- **Size:** #114 adds about 1,190 lines of product code and #113 another 520, plus 1,390 of tests and harness. Most of
  it has to be fitted again, with types, old paths and erasure added to the scope rules. Those rules took three review
  rounds the first time.
- **It keeps costing.** #123 measured the log at 55 MB per 30 days on a heavy writer's vault, compressed; #114
  measured adding a tag at 0.7 ms before and 2.4 ms after.

## What a key held to folders would be told

The key may see type `task` in `Todo/`. The first two columns are #113's own page code, run with the folder rule from
#356 (an open draft). The third is my fix on top of it. The last is the query on #356's branch.

| What happened | #113 as written | #113, judging by types alone | #113, old path read from the log | Ids-only list |
|---|---|---|---|---|
| Moved out of `Todo/` | nothing: stale copy stays | nothing: stale copy stays | `removed` | gone from the list |
| Moved into `Todo/` | nothing: missed | `upsert` | `upsert` | on the list; the date catch-up brings it |
| Another type renamed to `task`, in `Todo/` | nothing: missed | `upsert` | `upsert` | on the list, but its date doesn't change: `connect` must fetch it (today it doesn't) |
| Deleted in `Todo/` | nothing: stale copy stays | `delete` | `delete` | gone from the list |
| Type renamed or merged away, in `Todo/` | nothing: stale copy stays | `removed` | `removed` | gone from the list |
| Deleted and erased, in `Todo/` | nothing: stale copy stays | `delete` | nothing: **the erased text stays on the device** | gone from the list |
| Deleted, or deleted and erased, never in `Todo/` | nothing | **leaks the id** | nothing | nothing |
| Type renamed or merged away, never in `Todo/` | nothing | **leaks the id** | nothing | nothing |

- As written nothing leaks, but the feed is silent: it hands the rule tags and no path, and the folder rule says no.
- The old path is in the log (`before_row`), so the third column is possible. Erasing clears it, as it should.
- **Two leaks don't need folders.** A new key starts at position 0, so it is told the ids of records that left up to
  30 days before the key existed. And an id that was in scope only between two reads is named to a caller who never
  saw it.
- The #113 columns ran on #113's schema, where types are still tags. On today's they are worse, as above.

## The three sizes

| | What it is | Today's id pass in `connect` |
|---|---|---|
| **Full** (#114 + #113) | Who and why on each write, a change log, a position per reader held by the vault, whole records in each page | Goes, once 0.9.1 doors are no longer supported, if a 410 (cursor too old) means loading everything again |
| **Smallest feed** | #114's `record_changes` cut to id, transaction, time, old types and tags, old path; no write sets, bodies or links. One read, `GET /api/records/gone?after=…&type=…&path_prefix=…`, answers ids and the next cursor; the client holds it. Nothing from before the grant. After an erase, a type or private-tag change, a restore or 30 days: 410, list again. About 400 lines (my estimate) and a row per change | The same |
| **Ids only** (recommended) | `ids_only=true` on `GET /api/records`, answered by the query the vault already runs when a limited key opens a live socket (`core/src/live/snapshot.ts`, `seedHeldNoteIds`). No log, no table, nothing on writes. The prototype was 7 lines | Becomes one small request |

The smallest feed is the least that lets `connect` drop the pass. The full one does too, and sends a whole-vault key
every changed record in the vault, since it has no type or folder filter.

## If yes

1. Close the six PRs with a link here.
2. One PR: the contract first (types, private tags, folders once #356 lands), then `ids_only`, refusing the filters
   that query doesn't apply (`search`, `has_links` and the like).
3. In the same PR `connect` uses it, fetches listed ids it doesn't hold, and falls back to today's pages when the
   answer has no `ids` (an older door ignores the parameter).
4. Slice 6 of `2026-12-19-unified-scoping-namespaced-schemas-and-byop.md` (§5.4, §6) and `packages/connect/README.md`
   promise a scoped feed. They change with it. The hosted door needs the same parameter.

**What we give up:** undo, who and why on writes, and export with history (#114, #115, #117) go back to being ideas
with a branch to read. Each needs the same rework whenever it is wanted. To keep those five open, answer "yes, only
#113".

**When to look again:** an app's list passes 100,000 records, undo is wanted, or a reader on the server needs every
change once.

**Subtract:** the held PRs, on the day of the yes. `connect`'s paged id pass, once doors on 0.9.1 are no longer
supported.

**If no:** build the smallest feed, not #113.
