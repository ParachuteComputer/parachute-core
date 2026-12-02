# Releasing @openparachute/core

Two ways out, both built by CI from the same commit:

- **npm:** `@openparachute/core`, commands `parachute` and `parachute-core`. For a person with Bun:
  `bun add -g @openparachute/core@~0.8.0` for the 0.8 line (`@next` serves 0.9 from 0.9.0-pre.4 on, and `@latest` once 0.9.0
  ships). Built by `release/npm.ts`.
- **The bundle:** `parachute-core-<version>-<platform>.tar.gz` plus `SHA256SUMS`, with its own pinned Bun. What Prism
  ships. Built by `release/bundle.ts`, attached to a GitHub release.

The npm name `parachute` belongs to someone else, so the package stays `@openparachute/core`; its command is
`parachute`.

## Two lines: 0.8.x ships from `release/0.8`

`release/0.8` was cut from `next` at 53f956f (the last 0.8 commit) when 0.9 opened on `next`. From then on:

- **0.8.x fixes** are PRs with base `release/0.8`, merged there. A merge to `release/0.8` that changes the version is
  the 0.8 release (`latest` for a stable; a prerelease no longer publishes, below). This branch's `scripts/release-plan.ts` publishes
  only from `release/0.8` (`RELEASE_BRANCH`) and only `0.8.x` (`LINE`): a 0.9 version merged here refuses.
- **0.9** lives on `next` and reaches `main` when Aaron merges next→main. Since 2026-12-01 it publishes from `main`
  under its own plan: its prereleases to `next`, its stable to `latest` (main's RELEASING.md, "Two lines").
- A fix both lines need lands on `release/0.8` and is cherry-picked to `next` (or the other way), one PR each.

Before anything merged into this branch, a repository admin did two things (both in place, read back 2026-11-12):

```bash
# 1. let the npm-latest gate deploy from release/0.8 (until then publish-latest fails closed there)
gh api -X POST repos/ParachuteComputer/parachute-core/environments/npm-latest/deployment-branch-policies -f name=release/0.8 -f type=branch
# 2. protect release/0.8 like main and next (no deletion, no force push, PRs with the seven contracts checks): add it
#    to the ruleset "T-420 main+next" (id 26847383). Do this BEFORE merging anything into release/0.8.
gh api -X PUT repos/ParachuteComputer/parachute-core/rulesets/26847383 --input - <<'JSON'
{"conditions":{"ref_name":{"include":["refs/heads/main","refs/heads/next","refs/heads/release/0.8"],"exclude":[]}}}
JSON
```

## After next moved to 0.9 (2026-12-01)

`next` serves 0.9 from `main` (main's `NEXT_SERVES`, T-476), so 0.9.0 can ship to `latest`. On this branch
`PUBLISHES_NEXT` is false: a 0.8.x prerelease merged here is not published (the plan says why). A 0.8.x stable still
goes to `latest` while `latest` is 0.8, but it needs its prerelease on npm first, so in practice 0.8.x ships nothing
new. How a 0.8 fix ships once 0.9.0 is `latest` (a dist-tag of its own, or none) is Aaron's call.

The one-liner keeps a 0.8 box on 0.8 (`@openparachute/core@~0.8.0`), and the hub's "upgrade core itself" hint says
so and points at parachute.computer/docs/run/self-host/#from-08-to-09 for moving to 0.9. That hint reaches 0.8 boxes
only with a 0.8.x release.

## Channels

| Version | npm dist-tag | Published |
|---|---|---|
| `0.8.0-dev.N` | none | never (not a release) |
| `0.8.x-pre.N` | none | not since 2026-12-01 (`PUBLISHES_NEXT = false`): `next` is 0.9's. Until then, on its own, when the merge that brought it reached `release/0.8` |
| `0.8.x` | `latest` while it is 0.8 | only after an approval on the GitHub environment `npm-latest` (below); refused once `latest` is 0.9.0 (backwards) |
| `0.9.x` and later | `next`, `latest` | never from this branch: from `main`, under 0.9's own plan |

**A merge to `release/0.8` that changes the version is the release.** `.github/workflows/release.yml` runs on it:

1. `plan` (`scripts/release-plan.ts`, unit-tested) decides. It skips a version npm already has, and a package npm
   has never seen (the first publish is by hand, below). It refuses when npm can't be read, when a dist-tag would
   move backwards, for a prerelease of a version that already shipped stable, and for a stable `X.Y.Z` unless
   `X.Y.Z-pre.N` is already on npm and nothing changed since the tag `vX.Y.Z-pre.N` but `CHANGELOG.md`,
   `RELEASING.md` and the `"version"` lines of the four manifests below and `bun.lock`.
2. `build` builds the linux-x64 bundle, packs the npm package from it, and tests that `.tgz` the way the contracts
   job `npm` does: `npm i -g` and `bun add -g` into scratch prefixes, then Benjamin's suite on the npm install (0
   FAIL). That `.tgz` is the one published, checked by its sha256.
3. `contracts-green` waits until every `contracts.yml` job has passed on the same commit (about 80 minutes) and
   fails at the first red one. Neither publish job starts before it passes.
4. `publish-latest` (a stable, after approval) runs `npm publish package.tgz --tag latest --access public
   --provenance`. (`publish-next`, for a prerelease, no longer runs: `plan` skips every prerelease.) No token: npm trusted publishing
   (OIDC). Provenance is added because the repository is public.
5. `tag-record` tags `v<version>` (kept if the GitHub release already made it).

To cut a prerelease (it no longer publishes, above, so a new 0.8.x stable is blocked until Aaron decides how 0.8 fixes
ship): a PR that bumps `version` in `package.json`, `packages/cli/package.json`,
`packages/hub/package.json` and `packages/vault/package.json` (and those lines in `bun.lock`) to the next `0.8.x-pre.N`,
CI green, merged. All four carry core's version because the hub and the vault report their own: `/health`,
`parachute status` and the vault's service card read them. A test in `scripts/release-plan.test.ts` goes red on a PR that
misses one, and `plan` refuses to publish it. They are not published on their own; npm's `@openparachute/hub` and `vault`
stay at 0.7. To promote: a PR that only drops the suffix (`0.8.x`), merged; then the approval.
A prerelease on this branch publishes to `next` with no approval step (as 0.8 always did): the branch's ruleset
(review, green contracts) is the gate, so it must be in place before anything merges here.

## Who approves a `latest`

`publish-latest` runs in the environment `npm-latest`. Its one required reviewer is the GitHub account
`unforcedagi` (the account Uni works as), and it deploys from `main` and (once the admin step above is done)
`release/0.8`.

**Uni approves only after Aaron taps the approval card.** When a `latest` run waits, Uni posts an approval card to
Aaron (the version, the prerelease it promotes, the run link). Only after his tap does Uni approve the deployment,
as `unforcedagi`. Nothing else approves it. "Prevent self-review" is off on purpose: Uni both merges and approves
as `unforcedagi`, so the human step is Aaron's tap, not a second GitHub account.

The environment was made with (for the record):

```bash
gh api -X PUT repos/ParachuteComputer/parachute-core/environments/npm-latest --input - <<'EOF'
{"reviewers":[{"type":"User","id":305537573}],"prevent_self_review":false,
 "deployment_branch_policy":{"protected_branches":false,"custom_branch_policies":true}}
EOF
gh api -X POST repos/ParachuteComputer/parachute-core/environments/npm-latest/deployment-branch-policies -f name=main -f type=branch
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
   version has. Afterwards `npm dist-tag ls @openparachute/core` shows `next: 0.8.0-pre.1`. npm also pointed `latest` at
   it, being the package's only version, and `latest` stayed at 0.8.0-pre.1 until 0.8.0 shipped (`latest` can't be
   removed, only moved).
3. **Trust the workflow.** On npmjs.com → `@openparachute/core` → **Settings** → **Trusted Publisher** → "Select your
   publisher": **GitHub Actions**. Fill in exactly (case-sensitive; npm doesn't check them until a publish):
   - Organization or user: `ParachuteComputer`
   - Repository: `parachute-core`
   - Workflow filename: `release.yml`
   - Environment name: **leave blank** (one publisher covers both jobs; `publish-next` has no environment, and the
     `latest` gate is GitHub's `npm-latest` environment)
   - Allowed actions, if offered: `npm publish` (not `npm dist-tag`)

   Save. Or, with npm 11.15+ in a terminal (asks for 2FA once):
   `npm trust github @openparachute/core --repo ParachuteComputer/parachute-core --file release.yml`
4. **Shut the token door.** Same package → **Settings** → **Publishing access** → "Require two-factor authentication
   and disallow tokens" → **Update Package Settings**. Trusted publishing is not a token, so CI keeps working; a
   leaked token can't publish.

From then on, the next `0.8.x-pre.N` merged to `release/0.8` publishes itself to `next`, with provenance.

## If a publish fails

- `404` / `ENEEDAUTH` on publish: the trusted publisher is missing or doesn't match. Check the three fields above
  exactly (`ParachuteComputer` / `parachute-core` / `release.yml`); a renamed workflow file needs the rule changed.
- `plan` refused "older than next": two prerelease PRs merged out of order. Bump past the published one, merge again.
- `plan` skipped "never had this package": the one-time setup hasn't been done.

## The GitHub release (the bundle)

The tarballs come from CI, never from a laptop: `bundle-macos` keeps the signed darwin-arm64 tarball and its
`SHA256SUMS`; the contracts job `npm` keeps the linux-x64 tarball, its `SHA256SUMS` and the npm `.tgz` (14 days).

```bash
gh run download <bundle-macos run id> -n parachute-core-<version>-darwin-arm64 -D dist/mac
gh run download <contracts run id> -n parachute-core-<version>-linux-x64 -D dist/linux
(cd dist/mac && sha256sum -c SHA256SUMS) && (cd dist/linux && sha256sum -c SHA256SUMS)
# one SHA256SUMS for both tarballs, one for the npm package
gh release create v<version> --prerelease --target <release/0.8 commit> --title "<version>" --notes-file <notes> \
  dist/parachute-core-<version>-darwin-arm64.tar.gz dist/parachute-core-<version>-linux-x64.tar.gz dist/SHA256SUMS \
  dist/openparachute-core-<version>.tgz dist/npm-SHA256SUMS
```

For a stable (`X.Y.Z`), drop `--prerelease`, and take the npm file from the release run's `npm-package` artifact
(`package.tgz`, the bytes it published) rather than the contracts job's. A GitHub release is not an npm publish and
sends nothing to anyone.
