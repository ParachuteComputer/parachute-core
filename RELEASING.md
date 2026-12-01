# Releasing @openparachute/core

Two ways out, both built by CI from the same commit:

- **npm:** `@openparachute/core`, commands `parachute` and `parachute-core`. For a person with Bun:
  `npm i -g @openparachute/core@next` or `bun add -g @openparachute/core@next`. Built by `release/npm.ts`.
- **The bundle:** `parachute-core-<version>-<platform>.tar.gz` plus `SHA256SUMS`, with its own pinned Bun. What Prism
  ships. Built by `release/bundle.ts`, attached to a GitHub release.

The npm name `parachute` belongs to someone else, so the package stays `@openparachute/core`; its command is
`parachute`.

## Two lines: 0.9 on `next` and `main`, 0.8.x from `release/0.8`

0.9 opened on `next` with `release/0.8` cut from `next` at 53f956f (the last 0.8 commit). From then on:

- **0.9** is on `next` and reaches `main` when Aaron merges next→main. From `main` its prereleases publish to `beta`.
  `main` publishes nothing to `next` or `latest`: `scripts/release-plan.ts` sends those only from `SERVED_FROM`
  (`release/0.8`), and a served-line version on `main` refuses. So no 0.9 commit can reach `next` or `latest`.
- **0.8.x fixes** are PRs with base `release/0.8`. That branch has its own `release.yml` and plan, which publish only
  from `release/0.8` and only `0.8.x`, to `next` and `latest` (the 0.8 line's RELEASING.md says how).
- A fix both lines need lands on each branch in its own PR (a cherry-pick).
- **Moving `next` to 0.9** is one PR: `NEXT_SERVES = "0.9"`, `SERVED_FROM = "main"`, the hub's upgrade hint (below).
  A PR on `release/0.8` in the same step stops that branch publishing to `next` (decided then: no publish, or its
  own dist-tag).

## Channels

| Version | npm dist-tag | Published |
|---|---|---|
| `0.8.0-dev.N` | none | never (not a release) |
| `0.8.x-pre.N` (the line `next` serves) | `next` | from `release/0.8` (`SERVED_FROM`) only, under that branch's own `release.yml` and RELEASING.md; never from `main` |
| `0.9.0-pre.N` (a later line) | `beta` | from `main`, when the merge that brings that version reaches `main`, once every `contracts.yml` check has passed on that commit and after an approval on the GitHub environment `npm-prerelease` (below). The one-liner and every installed box follow `next`, so a new line is tried on `beta` first (ROADMAP "Channel first") |
| `0.8.x` | `latest` | from `release/0.8` only, the same way, after an approval on the GitHub environment `npm-latest` |

Which line `next` serves is `NEXT_SERVES` in `scripts/release-plan.ts` (today `0.8`), and the branch it publishes from
is `SERVED_FROM` (today `release/0.8`). Moving them (to `0.9` and `main`, once 0.9 has been through beta, uni and cloud:
ROADMAP's pacing rule) is its own PR, merged before the stable of that line;
`plan` refuses a stable of a line `next` doesn't serve yet. After it moves, the next `0.9.0-pre.N` goes to `next`;
the same PR changes the hub's "upgrade core itself" hint (`packages/hub/src/commands/upgrade.ts`, `api-hub-upgrade.ts`),
which names `@beta` while 0.9 is tried there.

**A merge to `main` that changes the version is the 0.9 release** (`beta`). This branch's `.github/workflows/release.yml`
runs on it (0.8.x releases run `release/0.8`'s own copy):

1. `plan` (`scripts/release-plan.ts`, unit-tested) decides. It skips a version npm already has, and a package npm
   has never seen (the first publish is by hand, below). It refuses when npm can't be read, when a dist-tag would
   move backwards, for a prerelease of a version that already shipped stable, and for a stable `X.Y.Z` unless
   `X.Y.Z-pre.N` is already on npm and nothing changed since the tag `vX.Y.Z-pre.N` but `CHANGELOG.md`,
   `RELEASING.md` and the `"version"` lines of the four manifests below and `bun.lock`.
2. `build` builds the linux-x64 bundle, packs the npm package from it, and tests that `.tgz` the way the contracts
   job `npm` does: `npm i -g` and `bun add -g` into scratch prefixes, then Benjamin's suite on the npm install (0
   FAIL). That `.tgz` is the one published, checked by its sha256.
3. `contracts-green` waits until every `contracts.yml` job has passed on the same commit (the full set; about 30 minutes, the candidate job being the longest) and
   fails at the first red one. Neither publish job starts before it passes.
4. `publish-prerelease` (a prerelease, after approval on `npm-prerelease`) or `publish-latest` (a stable, after
   approval on `npm-latest`) first checks that its environment has a required reviewer (GitHub makes a named
   environment nobody set up, with no rules, which would hold nothing), then runs
   `npm publish package.tgz --tag <next|beta|latest> --access public --provenance`. No token: npm trusted publishing
   (OIDC). Provenance is added because the repository is public.
5. `tag-record` tags `v<version>` (kept if the GitHub pre-release already made it).

To cut a prerelease: a PR that bumps `version` in `package.json`, `packages/cli/package.json`,
`packages/hub/package.json` and `packages/vault/package.json` (and those lines in `bun.lock`) to the next `0.8.0-pre.N`,
CI green, merged. All four carry core's version because the hub and the vault report their own: `/health`,
`parachute status` and the vault's service card read them. A test in `scripts/release-plan.test.ts` goes red on a PR that
misses one, and `plan` refuses to publish it. They are not published on their own; npm's `@openparachute/hub` and `vault`
stay at 0.7. To promote: a PR that only drops the suffix (`0.8.0`), merged; then the approval.

## Who approves a release

`publish-latest` runs in the environment `npm-latest`, `publish-prerelease` in `npm-prerelease` (from `main`: `beta`
while `next` serves 0.8, `next` once it serves 0.9). On release/0.8 the 0.8 line's own workflow publishes `next` with
no approval step, as 0.8 always did; that branch's ruleset is its gate.
Each one's one required reviewer is the GitHub account `unforcedagi` (the account Uni works as), and each deploys
from `main` only; `npm-latest` also from `release/0.8` once an admin adds that branch policy (RELEASING.md on
`release/0.8`).

**Uni approves only after Aaron taps the approval card.** When a run waits, Uni posts an approval card to Aaron (the
version, its dist-tag, for a stable the prerelease it promotes, the run link). Only after his tap does Uni approve
the deployment, as `unforcedagi`. Nothing else approves it. "Prevent self-review" is off on purpose: Uni both merges and approves
as `unforcedagi`, so the human step is Aaron's tap, not a second GitHub account.

The environment was made with (for the record):

```bash
gh api -X PUT repos/ParachuteComputer/parachute-core/environments/npm-latest --input - <<'EOF'
{"reviewers":[{"type":"User","id":305537573}],"prevent_self_review":false,
 "deployment_branch_policy":{"protected_branches":false,"custom_branch_policies":true}}
EOF
gh api -X POST repos/ParachuteComputer/parachute-core/environments/npm-latest/deployment-branch-policies -f name=main -f type=branch
```

`npm-prerelease` the same way. It is needed before any prerelease publishes; without it `publish-prerelease` fails
closed. Made 2026-11-10 (read back 2026-11-14 with `gh api repos/ParachuteComputer/parachute-core/environments/npm-prerelease`:
required reviewer `unforcedagi`, self-review allowed, deploys from `main` only), with:

```bash
gh api -X PUT repos/ParachuteComputer/parachute-core/environments/npm-prerelease --input - <<'JSON'
{"reviewers":[{"type":"User","id":305537573}],"prevent_self_review":false,
 "deployment_branch_policy":{"protected_branches":false,"custom_branch_policies":true}}
JSON
gh api -X POST repos/ParachuteComputer/parachute-core/environments/npm-prerelease/deployment-branch-policies -f name=main -f type=branch
```

## One-time setup (Aaron, on his own machine and npmjs.com)

npm trusted publishing can't create a package. npm's docs, for the CLI form of the same setting: "The package
you're configuring must already exist on the npm registry"
([npm trust](https://docs.npmjs.com/cli/v11/commands/npm-trust)). The web form is on the package's own settings
page ([Trusted publishing](https://docs.npmjs.com/trusted-publishers): "Navigate to your package settings on
npmjs.com"), which exists only once the package does. So the first version is published once by hand, then the
trust is set. Until then `plan` skips every merge with that reason.

1. **Get the tested package.** From the GitHub pre-release `v0.8.0-pre.1` of ParachuteComputer/parachute-core,
   download `openparachute-core-0.8.0-pre.1.tgz` and `npm-SHA256SUMS`, then check it:
   `sha256sum -c npm-SHA256SUMS` (on macOS: `shasum -a 256 -c npm-SHA256SUMS`). CI built and tested this file.
2. **Publish it once.** Logged in as the npm owner of `@openparachute` (`npm whoami` says `unforced`; if not,
   `npm login`):

   ```bash
   npm publish openparachute-core-0.8.0-pre.1.tgz --tag next --access public
   ```

   npm asks for a one-time password (2FA). This one has no provenance (it was not published from CI); every later
   version has. Afterwards `npm dist-tag ls @openparachute/core` shows `next: 0.8.0-pre.1`. [inferred, check:] npm
   may also point `latest` at it, being the package's only version. Then a plain `npm i @openparachute/core` stays
   on 0.8.0-pre.1 until 0.8.0 ships (`latest` can't be removed, only moved): until then, tell people `@next`.
3. **Trust the workflow.** On npmjs.com → `@openparachute/core` → **Settings** → **Trusted Publisher** → "Select your
   publisher": **GitHub Actions**. Fill in exactly (case-sensitive; npm doesn't check them until a publish):
   - Organization or user: `ParachuteComputer`
   - Repository: `parachute-core`
   - Workflow filename: `release.yml`
   - Environment name: **leave blank** (one publisher covers both publish jobs; their gates are GitHub's
     `npm-prerelease` and `npm-latest` environments)
   - Allowed actions, if offered: `npm publish` (not `npm dist-tag`)

   Save. Or, with npm 11.15+ in a terminal (asks for 2FA once):
   `npm trust github @openparachute/core --repo ParachuteComputer/parachute-core --file release.yml`
4. **Shut the token door.** Same package → **Settings** → **Publishing access** → "Require two-factor authentication
   and disallow tokens" → **Update Package Settings**. Trusted publishing is not a token, so CI keeps working; a
   leaked token can't publish.

From then on, a version merged to `main` publishes from CI, with provenance: once its contracts pass and the
environment's reviewer approves (above). A prerelease of the line `next` serves goes to `next`, of a later line to
`beta`.

## If a publish fails

- `contracts-green` red or timed out: a `contracts.yml` job failed or was cancelled on that commit, so nothing
  published. Re-run that job in the contracts run, then re-run the release run's failed jobs. Don't bump the version.
- `404` / `ENEEDAUTH` on publish: the trusted publisher is missing or doesn't match. Check the three fields above
  exactly (`ParachuteComputer` / `parachute-core` / `release.yml`); a renamed workflow file needs the rule changed.
- `plan` refused "older than next" (or beta): two prerelease PRs merged out of order. Bump past the published one,
  merge again.
- `plan` refused "next still serves": a stable of a new line before `NEXT_SERVES` moved. Merge that PR first.
- A publish job failed "has no required reviewer": its environment isn't set up (above). Set it up, then re-run.
- `plan` skipped "never had this package": the one-time setup hasn't been done.

## The GitHub pre-release (the bundle)

The tarballs come from CI, never from a laptop: `bundle-macos` keeps the signed darwin-arm64 tarball and its
`SHA256SUMS`; the contracts job `npm` keeps the linux-x64 tarball, its `SHA256SUMS` and the npm `.tgz` (14 days).

```bash
gh run download <bundle-macos run id> -n parachute-core-<version>-darwin-arm64 -D dist/mac
gh run download <contracts run id> -n parachute-core-<version>-linux-x64 -D dist/linux
(cd dist/mac && sha256sum -c SHA256SUMS) && (cd dist/linux && sha256sum -c SHA256SUMS)
# one SHA256SUMS for both tarballs, one for the npm package
gh release create v<version> --prerelease --target <main commit> --title "<version>" --notes-file <notes> \
  dist/parachute-core-<version>-darwin-arm64.tar.gz dist/parachute-core-<version>-linux-x64.tar.gz dist/SHA256SUMS \
  dist/openparachute-core-<version>.tgz dist/npm-SHA256SUMS
```

A GitHub pre-release is not an npm publish and sends nothing to anyone.
