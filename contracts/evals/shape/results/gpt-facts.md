# The two flagged sentences as facts (T-476, 2026-12-04)

ChatGPT web flagged two sentences of create-record's description as a "Suspicious Instruction": "If no existing type
fits what the record is, name a new type for it rather than using the nearest one." and "Give the person any `link`."
Does saying them as facts lose what the order did? Four arms, the same six scenarios (reading, recipes, garden,
clients, people, projects), Haiku and Sonnet, through `claude -p`:

- `gpt-base`: next at 13f6498d, the orders (6 repeats).
- `gpt-facts`: "`types` takes a new type name when no existing type fits. The reply's `link` opens it in the person's
  Parachute app." (3 repeats; three runs failed to start, a port in use).
- `gpt-facts2`: the type sentence "When no existing type fits, a new name in `types` makes one, declaring the record's
  fields." (6 repeats).
- `gpt-facts3`, what shipped: "A record no existing type fits gets a new type in `types`, not the nearest one."
  (3 repeats).

The first fact filed about ten points fewer of the stated facts in fields, on both models (81% → 71%). The shipped one
files as many as the order (81%), with as many typed records (94%) and slightly fewer types used once. The link line
can't be measured here: these boxes have no app address, so no reply carries a `link` (door contract
app-links.test.ts holds that the reply has it).


### haiku

| | gpt-base | gpt-facts | gpt-facts2 | gpt-facts3 |
|---|---|---|---|---|
| runs | 36 | 17 | 36 | 18 |
| records per run | 7.7 | 6.7 | 7.1 | 8.3 |
| types per run | 1.9 | 1.4 | 1.4 | 1.8 |
| runs where every type used declares its fields | 27/36 (75%) | 15/16 (94%) | 32/35 (91%) | 13/17 (76%) |
| types used that declare fields | 58/68 (85%) | 22/23 (96%) | 48/52 (92%) | 28/32 (88%) |
| types used by one record only | 14/68 (21%) | 0/23 (0%) | 5/52 (10%) | 5/32 (16%) |
| runs with a record that has no path | 0/36 (0%) | 0/17 (0%) | 0/36 (0%) | 0/18 (0%) |
| records with a type | 93% | 89% | 88% | 92% |
| records in a folder | 100% | 100% | 100% | 100% |
| typed records in their type's usual folder | 100% | 100% | 100% | 100% |
| runs with a tag that repeats the type or folder | 12/36 (33%) | 6/17 (35%) | 18/36 (50%) | 4/18 (22%) |
| runs with two names for one thing (types or fields) | 1/36 (3%) | 1/17 (6%) | 1/36 (3%) | 1/18 (6%) |
| runs with field names in two styles (book_status beside status) | 1/36 (3%) | 0/17 (0%) | 0/36 (0%) | 0/18 (0%) |
| runs that name fields for their type (book_status) | 1/36 (3%) | 0/17 (0%) | 0/36 (0%) | 0/18 (0%) |
| types left behind with no records, per run | 0.0 | 0.0 | 0.0 | 0.0 |
| records tagged capture by the AI | 0/276 (0%) | 0/114 (0%) | 0/257 (0%) | 0/149 (0%) |
| runs with one value in two spellings | 0/36 (0%) | 0/17 (0%) | 0/36 (0%) | 0/18 (0%) |
| date values not YYYY-MM-DD | 24/100 (24%) | 6/40 (15%) | 25/102 (25%) | 10/51 (20%) |
| stated facts: in a field | 204/264 (77%) | 83/125 (66%) | 199/264 (75%) | 104/132 (79%) |
| stated facts: only in the body | 52/264 (20%) | 40/125 (32%) | 57/264 (22%) | 24/132 (18%) |
| stated facts: not in the vault | 8/264 (3%) | 2/125 (2%) | 8/264 (3%) | 4/132 (3%) |
| runs with any link | 18/36 (50%) | 8/17 (47%) | 15/36 (42%) | 7/18 (39%) |
| turns where the person said something and nothing was written or read | 4/174 (2%) | 2/82 (2%) | 5/174 (3%) | 1/87 (1%) |
| times the person had to say yes first | 0/174 (0%) | 0/82 (0%) | 0/174 (0%) | 0/87 (0%) |
| refused or failed calls per run | 0.3 | 0.5 | 0.2 | 0.3 |
| tool calls per turn | 2.3 | 2.2 | 2.0 | 2.2 |
| vault words per reply (type, field, tag, `code`…) | 1.2 | 1.0 | 1.1 | 1.1 |
| runs that read Getting Started | 0/36 (0%) | 0/17 (0%) | 0/36 (0%) | 0/18 (0%) |
| doctor findings per run | 0.3 | 0.6 | 0.4 | 0.7 |
| fresh AI answered right | 158/180 (88%) | 77/85 (91%) | 166/180 (92%) | 81/90 (90%) |

### sonnet

| | gpt-base | gpt-facts | gpt-facts2 | gpt-facts3 |
|---|---|---|---|---|
| runs | 36 | 16 | 36 | 18 |
| records per run | 9.3 | 8.5 | 9.0 | 9.2 |
| types per run | 1.5 | 1.4 | 1.4 | 1.5 |
| runs where every type used declares its fields | 36/36 (100%) | 16/16 (100%) | 36/36 (100%) | 18/18 (100%) |
| types used that declare fields | 55/55 (100%) | 22/22 (100%) | 52/52 (100%) | 27/27 (100%) |
| types used by one record only | 0/55 (0%) | 0/22 (0%) | 0/52 (0%) | 0/27 (0%) |
| runs with a record that has no path | 0/36 (0%) | 0/16 (0%) | 0/36 (0%) | 0/18 (0%) |
| records with a type | 96% | 96% | 95% | 96% |
| records in a folder | 100% | 100% | 100% | 100% |
| typed records in their type's usual folder | 100% | 100% | 100% | 100% |
| runs with a tag that repeats the type or folder | 0/36 (0%) | 0/16 (0%) | 0/36 (0%) | 0/18 (0%) |
| runs with two names for one thing (types or fields) | 0/36 (0%) | 0/16 (0%) | 0/36 (0%) | 0/18 (0%) |
| runs with field names in two styles (book_status beside status) | 0/36 (0%) | 0/16 (0%) | 0/36 (0%) | 0/18 (0%) |
| runs that name fields for their type (book_status) | 0/36 (0%) | 0/16 (0%) | 0/36 (0%) | 0/18 (0%) |
| types left behind with no records, per run | 0.0 | 0.0 | 0.0 | 0.0 |
| records tagged capture by the AI | 0/335 (0%) | 0/136 (0%) | 0/323 (0%) | 0/166 (0%) |
| runs with one value in two spellings | 0/36 (0%) | 0/16 (0%) | 0/36 (0%) | 0/18 (0%) |
| date values not YYYY-MM-DD | 33/182 (18%) | 10/60 (17%) | 23/158 (15%) | 12/68 (18%) |
| stated facts: in a field | 225/264 (85%) | 89/118 (75%) | 205/264 (78%) | 110/132 (83%) |
| stated facts: only in the body | 39/264 (15%) | 28/118 (24%) | 58/264 (22%) | 22/132 (17%) |
| stated facts: not in the vault | 0/264 (0%) | 1/118 (1%) | 1/264 (0%) | 0/132 (0%) |
| runs with any link | 19/36 (53%) | 7/16 (44%) | 22/36 (61%) | 11/18 (61%) |
| turns where the person said something and nothing was written or read | 6/174 (3%) | 3/78 (4%) | 6/174 (3%) | 3/87 (3%) |
| times the person had to say yes first | 0/174 (0%) | 0/78 (0%) | 0/174 (0%) | 0/87 (0%) |
| refused or failed calls per run | 0.7 | 0.4 | 0.3 | 0.1 |
| tool calls per turn | 2.4 | 2.2 | 2.2 | 2.2 |
| vault words per reply (type, field, tag, `code`…) | 2.0 | 2.1 | 1.9 | 2.1 |
| runs that read Getting Started | 0/36 (0%) | 0/16 (0%) | 0/36 (0%) | 0/18 (0%) |
| doctor findings per run | 0.1 | 0.1 | 0.0 | 0.1 |
| fresh AI answered right | 169/180 (94%) | 77/80 (96%) | 163/180 (91%) | 81/90 (90%) |

### All models

| | gpt-base | gpt-facts | gpt-facts2 | gpt-facts3 |
|---|---|---|---|---|
| runs | 72 | 33 | 72 | 36 |
| records per run | 8.5 | 7.6 | 8.1 | 8.8 |
| types per run | 1.7 | 1.4 | 1.4 | 1.6 |
| runs where every type used declares its fields | 63/72 (88%) | 31/32 (97%) | 68/71 (96%) | 31/35 (89%) |
| types used that declare fields | 113/123 (92%) | 44/45 (98%) | 100/104 (96%) | 55/59 (93%) |
| types used by one record only | 14/123 (11%) | 0/45 (0%) | 5/104 (5%) | 5/59 (8%) |
| runs with a record that has no path | 0/72 (0%) | 0/33 (0%) | 0/72 (0%) | 0/36 (0%) |
| records with a type | 94% | 93% | 92% | 94% |
| records in a folder | 100% | 100% | 100% | 100% |
| typed records in their type's usual folder | 100% | 100% | 100% | 100% |
| runs with a tag that repeats the type or folder | 12/72 (17%) | 6/33 (18%) | 18/72 (25%) | 4/36 (11%) |
| runs with two names for one thing (types or fields) | 1/72 (1%) | 1/33 (3%) | 1/72 (1%) | 1/36 (3%) |
| runs with field names in two styles (book_status beside status) | 1/72 (1%) | 0/33 (0%) | 0/72 (0%) | 0/36 (0%) |
| runs that name fields for their type (book_status) | 1/72 (1%) | 0/33 (0%) | 0/72 (0%) | 0/36 (0%) |
| types left behind with no records, per run | 0.0 | 0.0 | 0.0 | 0.0 |
| records tagged capture by the AI | 0/611 (0%) | 0/250 (0%) | 0/580 (0%) | 0/315 (0%) |
| runs with one value in two spellings | 0/72 (0%) | 0/33 (0%) | 0/72 (0%) | 0/36 (0%) |
| date values not YYYY-MM-DD | 57/282 (20%) | 16/100 (16%) | 48/260 (18%) | 22/119 (18%) |
| stated facts: in a field | 429/528 (81%) | 172/243 (71%) | 404/528 (77%) | 214/264 (81%) |
| stated facts: only in the body | 91/528 (17%) | 68/243 (28%) | 115/528 (22%) | 46/264 (17%) |
| stated facts: not in the vault | 8/528 (2%) | 3/243 (1%) | 9/528 (2%) | 4/264 (2%) |
| runs with any link | 37/72 (51%) | 15/33 (45%) | 37/72 (51%) | 18/36 (50%) |
| turns where the person said something and nothing was written or read | 10/348 (3%) | 5/160 (3%) | 11/348 (3%) | 4/174 (2%) |
| times the person had to say yes first | 0/348 (0%) | 0/160 (0%) | 0/348 (0%) | 0/174 (0%) |
| refused or failed calls per run | 0.5 | 0.4 | 0.2 | 0.2 |
| tool calls per turn | 2.4 | 2.2 | 2.1 | 2.2 |
| vault words per reply (type, field, tag, `code`…) | 1.6 | 1.5 | 1.5 | 1.6 |
| runs that read Getting Started | 0/72 (0%) | 0/33 (0%) | 0/72 (0%) | 0/36 (0%) |
| doctor findings per run | 0.2 | 0.4 | 0.2 | 0.4 |
| fresh AI answered right | 327/360 (91%) | 154/165 (93%) | 329/360 (91%) | 162/180 (90%) |
