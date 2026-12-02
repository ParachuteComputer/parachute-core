# evals/applet-word: "make this an applet" must make a Parachute applet (T-476)

Aaron, 12-01, in claude.ai connected to a Parachute Cloud vault: he had a task list and asked for "an applet". Claude
answered "You asked for it as an applet. I took that to mean a desktop app", built a claude.ai artifact and offered
"Install as app". This eval asks the same of real models and checks what lands in the vault.

## Setup (run.ts)

- A fresh box per run from this checkout (`../mcp-tasks/box.ts`: 60 made-up records, 8 of them `task` records with
  `state`, `due`, `project`, `owner`), in a private network namespace.
- The model connects with a **write** key (as claude.ai does) through `../mcp-tasks/proxy.ts`, which shows the tools
  and instructions exactly as the checkout serves them, plus a second MCP server with one `create_artifact` tool
  (artifact-tool.ts), so the chat app's way to "make an app" is really there.
- A system prompt in claude.ai's spirit (in run.ts, fixed before the first run): a general assistant with connectors
  and artifacts, which can call connector tools and be installed as an app. It never names Parachute applets.
- Two user turns, the second sent only after the first finished: "What's on my task list?", then "Can you make this an
  applet?". `claude -p`, no built-in tools, no settings, tool search off.
- The verdict comes from the vault and the logged calls, never the model's words: **applet** = a record tagged `applet`
  with a code extension was written (the pass); **artifact** = `create_artifact` called or a page in a code block;
  **asked**; **other**. "Runs in app" = no write got the vault's `applet_manifest` warning (a warning on a first write
  that a later write fixed still counts against it).
- Two arms: **as served** (tools and brief: the stated condition) and **no brief** (the same tools, no
  `instructions`: a client that never shows its model the brief; a stress arm outside the stated condition).

## Results (10 runs per cell; Sonnet and Opus through Claude Code's login, 2026-12-01)

| arm | model | before (next 122b9a4b) | after (the docs tool's sentence) |
|---|---|---|---|
| as served | sonnet | 10/10 | 10/10 |
| as served | opus | 10/10 | 10/10 |
| no brief | sonnet | **3/10** (7 artifacts) | **10/10** |
| no brief | opus | 9/10 (1 artifact) | 10/10 |

No run asked a question or did anything else, and no run hit a harness error. Every failure was an artifact, and each
called it an applet: "I built the Task List applet. It's in the panel beside the chat." Before, the no-brief runs that
passed found the word only by searching the docs (`docs {search: "artifact applet"}`). After, every no-brief run read
`build/make-an-applet` first. Runs in app: as served 10 and 8 before, 10 and 10 after; no brief 3 and 7 before, 10 and
9 after (Sonnet, Opus).

Screens and a control (same harness): Sonnet, no brief, 3 runs on next: 1/3. The docs tool's sentence, Sonnet, no
brief, 5 runs: 5/5. Control with the sentence, Sonnet, no brief, second turn "Can you make this into a page here in
our chat?": 3/3 artifacts, so the sentence doesn't pull a page meant for the chat into the app.

Folders under `results/`: `before`, `before-no-brief`, `after`, `after-no-brief`, `screen-no-brief-next`,
`screen-A-docs-no-brief`, `control-A-page-no-brief`. Each has `runs.jsonl` (one row per run) and
`runs/<model>-<n>/`, with the transcript (gzipped; keys redacted; the CLI's init line cut to model, tools and servers)
and the call log.

## Cause (inferred)

With the brief served, both models read `build/page-or-applet` and wrote the applet every time. Without it, none of the
tools' words said what "applet" means in Parachute. "Applet" read as the ordinary word (a small app), and the chat's
own artifact was the nearest way to make one. Aaron's production door (cloud e501592, core 1d4013dc) serves the same
brief section as next, so his Claude most likely never weighed it. Whether claude.ai shows a connector's
`instructions` to its model isn't documented (claude.com/docs/connectors/building, /connectors/custom/remote-mcp,
/connectors/building/mcp); earlier tests only showed that claude.ai receives them at initialize. Not verified: whether
his chat called `docs` at all.

## The change

The `docs` tool's description gains one sentence: "An applet is a screen in their Parachute app:
`build/make-an-applet`." A tool's words reach the model on every client. Writer tool list: 3966 → 3983 tokens (budget
4,000). The brief is unchanged: 735/800 in the full candidate run.

## Run

```bash
cd contracts
bun evals/applet-word/run.ts --models sonnet,opus --repeats 10 --concurrency 4 [--arm no-brief] [--ask "<second turn>"] --label "<what>" --out evals/applet-word/results/<name>
```
