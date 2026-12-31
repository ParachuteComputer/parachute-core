# NOTES: 5 `packages/cli` test failures on `next` (`27ad7430`)

## Summary

All 5 failures share one root cause: the tests compare unresolved paths built from `os.tmpdir()` against paths that POSIX `process.cwd()` or `realpathSync()` has canonicalized. On a host where `TMPDIR` / `tmpdir()` passes through a symlink, all 5 fail with the link path expected and the real path received.

Production code is right in all 5 cases. The fix is `realpathSync()` in the 5 test assertions (6 assertion lines total, including the second `cp -a` check in the bad-page test).

## Reproduction

- With this session's default `TMPDIR=/tmp` (not a symlink), all 5 tests passed after `bun run build`.
- With `TMPDIR` pointing through a symlink (`$PWD/.tmp-symtest-$$/link -> $PWD/.tmp-symtest-$$/real`), `bun test ./packages/cli/src/install.test.ts ./packages/cli/src/restore.test.ts` failed with `51 pass, 5 fail` — the exact 5 tests listed in the brief.

## Root cause and fix for each test

1. **`install.test.ts` — `"an empty PATH entry is the current folder"`**
   - Cause: `otherParachuteFirst` (`packages/cli/src/install.ts:165`) uses `const d = entry || process.cwd()`. On POSIX, `process.cwd()` returns the symlink-resolved directory. `install.test.ts:59` (at `27ad7430`) compared `?.at` against unresolved `join(here, "parachute")`. Tests 1 and 2 passed because their non-empty `PATH` entries kept the symlink spelling.
   - Fix: compare against `join(realpathSync(here), "parachute")` (`packages/cli/src/install.test.ts:60`). Non-empty `PATH` entries stay unresolved.

2. **`restore.test.ts` — `"the whole home: revocations since carried forward, notes since rescued, the old home moved aside, databases and files back"`**
   - Cause: `restoreHome` (`packages/cli/src/restore.ts:873`) intentionally resolves `home = real(resolve(home))` so a symlinked home is restored where its data lives. `out.rescue_dir` is built from `dirname(home)`. Line 161 asserted `dirname(out.rescue_dir)` equals unresolved `h.base`.
   - Fix: compare against `realpathSync(h.base)` (`packages/cli/src/restore.test.ts:162`).

3. **`restore.test.ts` — `"one vault beside the live ones, under a new name: its notes and files, the live vault untouched; an existing name is refused"`**
   - Cause: `restoreVault` (`packages/cli/src/restore.ts:1276`) resolves `home = real(resolve(home))`, so `reclaim[0]` from `copyAside(home, vault)` uses the resolved path. Line 429 asserted `reclaim[0]` starts with `cp -a ${join(h.home, "vault", "data", "journal")} `.
   - Fix: compare against `join(realpathSync(h.home), "vault", "data", "journal")` (`packages/cli/src/restore.test.ts:431`).

4. **`restore.test.ts` — `"one vault beside a live one with a bad page: its folder is copied aside first, never left to a backup that leaves it out"`**
   - Cause: same as #3 (`restoreVault` resolves `home = real(resolve(home))`). Line 477 failed first; line 485 has the same assertion for the corrupted-header pass.
   - Fix: use `realpathSync(h.home)` on both assertions (`packages/cli/src/restore.test.ts:480` and `:488`).

5. **`restore.test.ts` — `"the whole home, with a shared ASSETS_DIR: a different file there stops it, named; the same is used, a missing one added"`**
   - Cause: `restoreHomeLocked` (`packages/cli/src/restore.ts:949`) resolves the shared `ASSETS_DIR` with `real(root)`, and line 958 reports `${p.dest} is there already, with other content`. Line 971 asserted `r.err` contains unresolved `h.photo`.
   - Fix: assert against `realpathSync(h.photo)` (`packages/cli/src/restore.test.ts:975`).

## Verification

- Symlinked `TMPDIR` (reproduction, before fix): `bun test ./packages/cli/src/install.test.ts ./packages/cli/src/restore.test.ts` → `51 pass, 5 fail` (the 5 tests above).
- Symlinked `TMPDIR` (after fix): `bun test ./packages/cli` (with symlink inside `$PWD`) → all 5 target tests passed; 2 unrelated failures:
  - `backup.test.ts` `"a backup under a live writer..."` timed out at `5004.45ms` (5000ms default timeout; passed in `3040.86ms`–`4884.66ms` in other runs).
  - `takeover.test.ts:178` `"a row on npm's 0.7 vault still is"` failed only because the temporary symlink dir was placed inside the repo checkout, making `oldOwner`'s `ours(dir)` check treat it as core's own checkout.
- Acceptance — default `TMPDIR` (after fix):
  - `bun test ./packages/cli` → `268 pass, 11 skip, 0 fail` (279 tests, 23 files, 3289 expect() calls, 231.54s).
  - `(cd packages/vault && bun test ./src)` → `3715 pass, 2 skip, 0 fail` (3717 tests, 173 files, 16398 expect() calls, 313.51s).

## Notes and what was not done here

- **CI check (`gh run list` / `gh run view`)**: skipped — `gh` is not authenticated in this environment.
- **`bun install`**: failed with `error: EROFS accessing temporary directory. set $BUN_TMPDIR or $BUN_INSTALL` because `/home/agi/.bun/install` is read-only here. `node_modules` was already populated; running `bun run build` built `@openparachute/depcheck` and `@openparachute/door-contract` (without it, 66 CLI tests failed with `Cannot find module '@openparachute/depcheck'`).
- **Incidental observation**: `doctor`/`status` checks in `restore.test.ts:1359` passed under a symlinked `TMPDIR` because they pass `home` directly to `copyAside` without calling `real(resolve(home))`. Both paths work when pasted into a shell, so that code was left unchanged.
- **Git**: no branch switch, commit, or push was done; changes are left uncommitted on `mts/run-fy1scnjj` (at `27ad7430`).
