# evals/shape: how AIs shape a vault, and whether the teaching helps

Parachute teaches a connected AI how to file things: the connect-time brief, the tool descriptions, the Getting
Started note, the vault-guide skill, the warnings on a write. This eval measures what comes out: made-up people talk
to real models over several days, each on a fresh throwaway box, and the resulting vaults are scored. It was built
for T-476 ("structsims", 2026-11-29); the numbers that decided what shipped are in [`RESULTS.md`](RESULTS.md).

It is an eval, not a contract: it calls paid models, its numbers move from run to run, and CI doesn't run it.

## Run

Needs Bun, Node 22+, a logged-in `claude` CLI, and a built candidate
(`cd contracts && bun run harness/build-core-candidate.ts --out <dir> --no-pack`).

```bash
cd contracts/evals/shape
# tools/arms.json maps an arm's name to a candidate folder ($SCRATCH = $TMPDIR/structsims-t476)
node tools/batch.mjs base all sonnet,haiku 1-3 6 0      # arm, scenarios, models, repeats, at once, first slot
node tools/rejudge.mjs base                               # grade the answers (again, with the current judge)
node tools/compare.mjs base <another arm>                 # the table
node tools/show.mjs runs/base/journal/haiku-1             # one run, as a person would read it
python3 tools/vault.py runs/base/journal/haiku-1/snap-d4.json   # the vault it left
```

## How a run works

- **A fresh box per run** (`tools/hub.sh`): the candidate's own `bootstrap --embedded` and `serve --embedded` in a
  temp home on 127.0.0.1:(47900 + 2 × slot), vault `demo`, made-up data. The run stops it.
- **A scenario** (`tools/scenarios.mjs`, twelve of them) is days of turns: what a person types, short and vague. A
  day is a new chat: the AI remembers nothing but the vault. `messy` starts from a seeded vault of six months
  (`tools/seed-messy.mjs`).
- **The AI** has the vault connector and no other tool. Claude models run through `claude -p` with a one-line system
  prompt (`tools/lib.mjs`); a local model through opencode (`tools/local.mjs`; its launcher script is specific to one machine and not included); Gemini through `agy`
  (`tools/agy.mjs`). If the AI writes nothing and ends on a question, the person says yes once.
- **After the last day** a fresh read-only AI (Haiku) is asked the scenario's five questions, one chat each, and a
  judge (Haiku, no tools; `tools/judge.mjs`) grades each answer against everything the person said.
- **The score** (`tools/score.mjs`) reads the vault's snapshot after each day: records with a path, a folder, a type;
  types that declare fields; types used once; names one letter apart; where each stated fact ended up (a field, only
  the body, nowhere); links; and from the transcripts, turns with no call, refusals, and vault words in replies.

## What it can't tell you

The people's lines are written by us. Runs are days long, not months. "A fact in a field" uses a list of facts chosen
per scenario. `claude -p` does not show the vault's own skills to the model; claude.ai does, and was run by hand
through a test connector (three chats per arm).
