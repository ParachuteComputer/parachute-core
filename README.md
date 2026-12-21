# parachute-core

**Steady core, living surface.** Parachute's core is a plain vault: notes (markdown plus typed fields), tags with
schemas, links, files, history, identity and access, and a change feed. It has no opinion about how a life or a team
is organised. Apps such as Uni and Prism bring their own shape and declare what they need from the vault; the core
checks those needs and keeps every app honest about who may see and change what. The core changes slowly and is held
by tests. The surface (apps, screens, agents) can change every day on top of it.

One path is first-class from day one. Someone whose only AI is a consumer app (the Claude app, ChatGPT, a Dots-like
app) should be able to own one vault, connect that app to it over MCP, and have the app read, write and search it.
That path has its own contract, the consumer connector, and nothing ships that breaks it.

This repo is where Parachute v1 gets built as one program. It holds today's vault and hub, moved in with their
history, as one workspace with one command (`parachute`, npm package `@openparachute/core`), and the tests that
say what that program must do, written so they ran against **today's** code first.

## What's here

| Path | What it is |
|---|---|
| [`packages/vault/`](packages/vault/) | Today's vault, moved in with `git subtree` at `42fbf93` (vault 0.7.9), history kept. |
| [`packages/hub/`](packages/hub/) | Today's hub, moved in with `git subtree` at `53d327b` (hub 0.7.19), history kept. |
| [`packages/cli/`](packages/cli/) | The one command, `parachute`: the hub's 0.7 commands as they were, `vault <command>` for the vault's, `version [--json]`, `install` (this program), `probe` (does one vault on a running box open and answer; [`docs/probe/`](docs/probe/)), and `jobs run` (take one kind of `job` record as it appears and run your command on it; [`docs/jobs/`](docs/jobs/)). `parachute-core` is the same program under another name, kept for now; `parachute-vault` is the vault's commands under their 0.7 name, inside the built folder only. |
| `package.json`, `bun.lock` | One Bun workspace over `packages/`. `bun.lock` keeps the versions the two repos had locked, except seven listed with their reasons in `scripts/check-dependency-tree.ts` (one otpauth and its @noble/hashes for both, the hub's @emnapi/runtime, and type packages). |
| [`release/`](release/) | The v0.8 bundle: the tarball's tree (its own pinned Bun, a production `node_modules`, notices), ad hoc signing for macOS, `SHA256SUMS`. `parachute install` installs an unpacked bundle. |
| [`contracts/`](contracts/) | A black-box contract suite (Bun + TypeScript). It talks to a running vault and hub over HTTP and MCP, the same doors real clients use. It never imports their code. |
| [`contracts/harness/`](contracts/harness/) | Starts a throwaway vault and hub from today's repos at pinned commits, on random local ports, in a temp home; stops and deletes them after. |
| [`PROCESS.md`](PROCESS.md) | How we build: what we reuse and what we rewrite, which tests we write, how a change lands, how people and agents work here together. |
| [`AGENTS.md`](AGENTS.md) | The short rules for any agent (Uni's workers, Benjamin's agent, reviewers) working in this repo. |
| `.github/workflows/contracts.yml` | CI: on every pull request and every push to `next`, the fast set (the moved code's own checks and tests, the contract suite against the pinned commits, the door contracts, Benjamin's suite, the npm package, the mutants on the pinned vault); on a release pull request, the merge to `main`, nightly on `next` and by hand, also every suite against the core build and the mutant sweep on rebuilt candidates (`PROCESS.md` §3). |
| `.github/workflows/bundle-macos.yml` | CI on macos-15: the darwin-arm64 bundle signed ad hoc with the hardened runtime, unpacked to a path with a space; `embedded/bundle` and Benjamin's suite on the signed tree. On pushes to main and next, nightly, and pull requests that touch the bundle. |
| `.github/workflows/applet-parts-drift.yml` | Nightly and by hand: checks out the Parachute app at `next` and runs `scripts/sync-applet-parts.ts --check`, so a part the app adds, changes or drops shows up as a red run, not a stale copy in core. Not a pull request check: core's pull requests shouldn't go red because the app moved. |
| [`docs/jobs/`](docs/jobs/) | `parachute jobs run`: an applet's `job` records taken from the change feed, run by your own command, the result saved on the record; the key to give it and a user unit. |
| [`docs/probe/`](docs/probe/) | `parachute probe` against a canary vault: setting up the vault and a read-only pass, and systemd user units that run it every five minutes with an `OnFailure=` hook. |
| [`docs/walkthrough/`](docs/walkthrough/) | The script and code for the short narrated walkthrough video. |

## Install

Install a released version, not a clone of a branch. The latest stable is npm's `latest` tag and the GitHub release
marked **Latest** (today both are 0.9.1).

**The one line** (Mac or Linux): `curl -fsSL https://parachute.computer/install/parachute.sh | bash` installs the
newest stable and starts it; a box already on 0.8 stays on 0.8 ([Run your own](https://parachute.computer/docs/run/self-host/)).
**npm** (needs Bun 1.4+): `bun add -g @openparachute/core@latest`, or run it once with
`bunx @openparachute/core@latest`. `@next` is the current line's prereleases, `@beta` a later line's.
**The bundle** (its own Bun, nothing else needed): download `parachute-core-<version>-<platform>.tar.gz` and
`SHA256SUMS` from the [Latest release](https://github.com/ParachuteComputer/parachute-core/releases/latest), check,
unpack, and run `bin/parachute install` (it links `parachute` and `parachute-core` into
`~/.local/share/parachute-core/bin`).

**Branches.** `next` is where work lands. `main` is the publish branch: a merge to `main` that changes the version
publishes it (a stable to `latest`, a prerelease to `next` or `beta`), so while a prerelease is out `main` is ahead of
the latest stable. [`RELEASING.md`](RELEASING.md) has the details.

**Moving a 0.9.0 box to 0.9.1.** 0.9.1 moves the vault's schema from 32 to 35, so going back to 0.9.0 means restoring
the backup the upgrade takes. Try it on a copy first with `bunx @openparachute/core@latest upgrade --check`, then
`parachute upgrade` and `parachute restart` (the upgrade doesn't restart the server). A host running
`serve --embedded` gets no upgrade backup: back the home up first. 0.9.1 also backs up the whole home every night
([`docs/BACKUPS.md`](docs/BACKUPS.md)). The steps and the way back:
[`RELEASE-NOTES-0.9.1.md`](RELEASE-NOTES-0.9.1.md). Moving a box from 0.8: [`docs/UPGRADE-0.9.md`](docs/UPGRADE-0.9.md).

**On a machine with Parachute 0.7** (`@openparachute/hub`, whose command is also `parachute`):
- `npm i -g @openparachute/core` refuses (`EEXIST`: npm won't replace another package's `parachute`), and the old
  install is untouched. Use the bundle, or npm with a different `--prefix`.
- `bun add -g @openparachute/core` **replaces** `~/.bun/bin/parachute` with this version's, silently; the old hub stays
  installed but loses its command name (and `bun remove -g @openparachute/core` then leaves no `parachute` at all).
  Its systemd unit is not affected (it runs the old hub by its file path), but every script that calls `parachute`
  by name now runs this version against the old home. Don't use `bun add -g` there before the takeover.
- The bundle's `parachute install` never touches the old install. If the old `parachute` comes first on your PATH,
  it says so: until you move over, this version answers to `parachute-core`, and `parachute-core takeover` moves
  the home the old hub and vault keep onto this version (first-run takeover).

[`RELEASING.md`](RELEASING.md) is how versions reach npm and GitHub; [`docs/PRISM.md`](docs/PRISM.md) is how Prism
runs v0.8 embedded.

Run the suite (needs Bun 1.4 and git):

```bash
bun install          # the workspace (packages/)
cd contracts
bun install
bun run today        # clones vault + hub at the pinned commits (once), starts them, runs every contract, stops them
bun run build:core   # builds packages/ as the v0.8 bundle (.cache/candidate-core; tarball in .cache/dist)
bun run build:stock  # builds the pinned 0.7 programs, which takeover and identity need as "the old programs"
bun run candidate    # every suite against the core build, in a sandbox
bun run mutants      # breaks today's vault five ways; the contracts must catch each
```

Never run `bun test` inside `packages/vault` or `packages/hub` on a machine with a live Parachute: their tests bind
fixed ports, and history shows they have written into a live home before. CI runs them on its own runner.

[`contracts/README.md`](contracts/README.md) explains the pins, what each contract holds, the two kinds of contract
(`today` and `v1`), and how to point the suite at a different build.

## What's not decided

- **The final shape of the code.** The vault and hub have moved in as they were (lane A1). The hub runs the vault
  in-process; the child-process path is kept as a fallback. The order of the next moves is in `PROCESS.md`; each lands only when the contracts
  still pass.
- **The grants model in code.** "Sharing only adds up, private notes for exceptions" is decided (A13). Today's code
  has no grants, so the suite checks the part today's tag-scoped tokens already promise and keeps the rest as `v1`
  contracts, written but not yet required.
- **Licence details (pending legal review).** The licence is AGPL-3.0-or-later, and the copyright line is "the
  Parachute contributors". Both are defaults until a lawyer has looked. Other terms are possible because the CLA
  lets ParachuteComputer offer them, but the CLA is still a draft. Until it has been reviewed and is in force, this
  repo takes no outside code. Who holds the copyright (Aaron or OpenParachute PBC) is also open.
- **Prism's part.** Benjamin's feedback on the shape (comments and suggestions as attached notes, B-questions) can
  change the `v1` contracts.

## Licence

Copyright © 2026 the Parachute contributors.

Licensed under the [GNU Affero General Public License, version 3 or later](LICENSE) (`AGPL-3.0-or-later`).

**Other terms on request.** The contributor licence agreement (CLA) lets ParachuteComputer offer this code under other
terms as well, for example to a company that can't use the AGPL. Ask, and we'll talk. Two things are pending legal
review: the CLA itself (open question A4 in the Parachute v1 notes), and the choice of "or later" and of the
copyright line.
