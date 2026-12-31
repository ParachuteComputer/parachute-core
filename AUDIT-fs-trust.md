# Filesystem, Terminal, Probe, and PID/Port Trust Audit

- **Base commit:** `fad9dfa9` (`origin/next`, `uni/audit-fs-trust`)
- **Scope:** non-test source in `packages/cli`, `packages/hub`, and `packages/vault/src`
- **Status:** 15 High findings fixed in working tree (uncommitted; commit hash pending — runner forbade committing). Medium (22) and Low (11) remain open. Ports `1939` and `1940` were never contacted directly by new tests.
- **Shallow-history caveat:** this clone contains only two commits (`3374297e`, PR #367; `fad9dfa9`, PR #368). Commits for PRs #364–#366 are not in local git history, so items already hardened in the tree without an explicit commit link are noted as hardened at `fad9dfa9` without attributing them to a specific PR number.

## Summary

| Severity | Count |
| --- | ---: |
| High | 0 open (15 fixed in working tree, pending commit) |
| Medium | 22 |
| Low | 11 |
| **Total open** | **33** |

By class (findings spanning multiple classes are counted under each applicable class):
- Symlink / non-regular file trust (`readFileSync`, `openSync`, `Bun.file`, predictable temp files): 27
- Health / probe / fetch check (`res.ok`, missing `redirect: "manual"`, missing body validation): 18
- PID / port read from disk or `lsof` and acted on without ownership/liveness check: 13
- Terminal output without control-character sanitizing: 9

## Already fixed / hardened (not repeated below)

| Area | Location | Status |
| --- | --- | --- |
| Restart error-log tail race | `packages/vault/src/health.ts:288,303,306,314,322,323` | **Fixed by #368 (`fad9dfa9`)**: `tailFile` opens `allowedRoot` with `O_RDONLY \| O_DIRECTORY \| O_NOFOLLOW`, walks below it with `openat(..., O_NOFOLLOW \| O_DIRECTORY)`, opens the target with `O_NOFOLLOW \| O_NONBLOCK`, requires `fstatSync(fileFd).isFile()`, and reads from `fileFd`. (A redundant pre-check remains in `cli.ts`, listed as Low #44.) |
| CLI tests on symlinked `TMPDIR` | PR #367 (`3374297e`) | **Fixed by #367** (test-only change). |
| Error-log tail terminal sanitizing | `packages/vault/src/cli.ts:2041,2180,2190,2233` | **Already hardened at `fad9dfa9`** (PR #364–#366 attribution not verifiable from shallow clone): `sanitizeLogLine` strips escape/control/format characters. This is the only terminal sanitizer found in `cli`, `hub/src/commands`, and `vault/src`. |
| Vault `/health` probe | `packages/vault/src/health.ts:52,54,57,61` | **Already hardened at `fad9dfa9`** (PR attribution unverifiable): uses `redirect: "manual"`, requires `resp.status === 200`, and parses JSON with `vaultShaped`. Note: `checkHealth` still sets `status: "healthy"` when `vault === false`, so callers must check `health.vault`. |
| Live transcription probe redirect | `packages/vault/src/transcription-status.ts:189` | **Already hardened at `fad9dfa9`** (PR attribution unverifiable): sets `redirect: "manual"` before sending `VAULT_AUTH_TOKEN`. (Remaining non-200 / body-shape gap is Medium #22.) |
| Snapshot manifest & file open | `packages/cli/src/restore.ts:87,305,312` | **Already hardened at `fad9dfa9`**: `openPlain` rejects symlinks component-by-component and opens with `O_NOFOLLOW \| O_NONBLOCK` + `fstatSync`. (`readJson` and `untar` still follow symlinks; Medium #37.) |
| Home mode repair | `packages/cli/src/home.ts:158,170` | **Already hardened at `fad9dfa9`**: `repairModes` opens entries with `O_NOFOLLOW \| O_NONBLOCK` and chmods via fd. |
| Export manifest read on import | `packages/vault/src/cli.ts:2939` | **Already hardened at `fad9dfa9`**: `cmdImport` calls `readExportManifest(fullPath)` rather than raw `readFileSync`. (`cmdExport` still uses raw `readFileSync`; Medium #37.) |
| Module-port orphan attribution | `packages/hub/src/commands/install.ts:1195`, `packages/hub/src/commands/migrate-cutover.ts:493` | **Already hardened at `fad9dfa9`**: `orphanAttributable` checks cmdline attribution before killing module-port orphans. (Hub-port callers still skip attribution; High #1 and #3.) |
| Takeover check-run leftover sweep | `packages/cli/src/takeover.ts:1431,1433,1444,1450` | **Already hardened at `fad9dfa9`**: `checkLeftovers` verifies `PARACHUTE_TAKEOVER_CHECK=1` and `sameHome` in `/proc/<pid>/environ` before signalling. |
| Probe / jobs / takeover redirect handling | `packages/cli/src/probe.ts:105`, `packages/cli/src/jobs.ts:227,257`, `packages/cli/src/takeover.ts:1400`, `packages/hub/src/commands/doctor.ts:309`, `packages/hub/src/commands/status.ts:481` | **Already hardened at `fad9dfa9`**: all set `redirect: "manual"`. (Remaining status/body gaps are listed below.) |

## Ranked Findings

### High

1. **`packages/hub/src/hub-control.ts:293,305,306,321,336`** — *high* — **FIXED (uncommitted, pending commit)** (PID/port kill without ownership check): `stopHub` reads `hub/run/hub.pid` (via symlink-following `readPid`), falls back to `lsof` on port `1939`, and sends `SIGTERM`/`SIGKILL` with no process ownership check, so a reused PID or unrelated listener on 1939 gets killed.
   - **Fix (Round 4):** Uses `readPidRecord` (`O_NOFOLLOW` via `process-state.ts`, accepts JSON `{pid, startTime}` and legacy plain-integer files) and requires an exact `(pid, startTime)` match via `matchesProcessIdentity` before `SIGTERM` and again before `SIGKILL`. Legacy pidfiles without `startTime` and `lsof` port orphans are never signalled unless `--force-pid <n>` matches verbatim; refusals print a plain message naming the PID, command, and `--force-pid <n>`. Test: `packages/hub/src/__tests__/fs-trust-highs.test.ts` (#1 & R4).

2. **`packages/hub/src/commands/migrate-cutover.ts:428,435,449`** — *high* — **FIXED (uncommitted, pending commit)** (PID/port kill without ownership check): `stopDetachedModule` (called `stopLegacyService` in initial audit) reads a PID via symlink-following `readPid` (`process-state.ts:46`) and sends `SIGTERM`/`SIGKILL` to the entire process group (`-pid`, lines 306 and 309) with no ownership check.
   - **Fix (Round 4):** Uses `readPidRecord` (`O_NOFOLLOW` via `process-state.ts`) and requires an exact `(pid, startTime)` match before `SIGTERM` and again before `SIGKILL`. Legacy pidfiles lacking `startTime` are never signalled unless `--force-pid <n>` matches verbatim; refusals print a plain message naming the PID, command, and `--force-pid <n>`. Test: `packages/hub/src/__tests__/fs-trust-highs.test.ts` (#2, #3 & R4).

3. **`packages/hub/src/commands/migrate-cutover.ts:488,515,524`** — *high* — **FIXED (uncommitted, pending commit)** (PID/port kill without ownership check): when `sweepOrphanOnPort` is called with `attribute: undefined` (for the hub port), it kills the entire process group (`-pid`) of whatever `lsof` finds on the port without checking ownership.
   - **Fix (Round 4):** `sweepOrphanOnPort` no longer signals processes discovered only via `lsof` (no start time recorded), for either the hub port or module ports, unless the operator explicitly passes `--force-pid <n>`. Refusals print a plain message naming the PID, command, and `--force-pid <n>`, leaving the port to report `port-stuck`. Test: `packages/hub/src/__tests__/fs-trust-highs.test.ts` (#2, #3 & R4).

4. **`packages/hub/src/vault-revocation-push.ts:81,127`** — *high* — **FIXED (uncommitted, pending commit)** (symlink read + missing PID check + redirect with bearer): reads `run/ready.json` via `readFileSync` without checking symlinks or `pid` liveness/ownership, then POSTs a signed revocation-push `Bearer` token to `http://127.0.0.1:<port>/internal/revocations` without `redirect: "manual"`.
   - **Fix (Round 4):** Reads `run/ready.json` via `readRegularFileNoFollow`, requires an exact `(pid, startTime)` match via `matchesProcessIdentity` and an exact non-wildcard loopback `vault_listen` origin via `parseExactLoopbackOrigin`, and POSTs via shared `fetchLocal` directly to that recorded origin (`redirect: "manual"`, HTTP `200`, JSON `{ ok: true }` shape). Test: `packages/hub/src/__tests__/fs-trust-highs.test.ts` (#4 & R4 Codex-N4).

5. **`packages/hub/src/commands/expose-cloudflare.ts:880,889,921,1194`** — *high* — **FIXED (uncommitted, pending commit)** (symlink read + PID kill without ownership check): reads PIDs from `cloudflared-state.json` (via symlink-following `readFileSync` at `cloudflare/state.ts:144`) and sends `SIGTERM` after only `kill(pid, 0)`, risking killing an unrelated process on PID reuse or forged state.
   - **Fix (Round 4):** Reads `cloudflared-state.json` via `readRegularFileNoFollowResult` (throws `CloudflaredStateError` on symlink/non-regular file), records `startTime` when spawning a transient connector, and gates every `SIGTERM` (prior, legacy, orphan, teardown) on an exact `(pid, startTime)` match — refusing legacy records and unrecorded `pgrep` orphans with a plain message naming the PID, command, and `--force-pid <n>` unless `--force-pid` matches verbatim. Test: `packages/hub/src/__tests__/fs-trust-highs.test.ts` (#5 & R4).

6. **`packages/cli/src/takeover.ts:1477,1483,1484,1492,1494`** — *high* — **FIXED (uncommitted, pending commit)** (shared-`/tmp` symlink + unsanitized terminal output): writes child stdout/stderr to the predictable path `join(tmpdir(), "parachute-takeover-check-<pid>.log")`, reads it back via symlink-following `readFileSync`, and appends the raw tail into `problems` without control-character sanitizing.
   - **Fix:** Uses shared `createTempLog("parachute-takeover-check-")` (`0700` `mkdtempSync` directory, `O_RDWR | O_CREAT | O_EXCL | O_NOFOLLOW` mode `0600`), reads the tail directly from that open fd via `tempLog.readTail(6)`, sanitizes every line with `sanitizeForTerminal`, and cleans up the fd and directory in `finally`. Test: `packages/cli/src/fs-trust-highs.test.ts` (#6).

7. **`packages/hub/src/commands/lifecycle.ts:644,747,754,755,809,837`** — *high* — **FIXED (uncommitted, pending commit)** (symlink read + unsanitized terminal output): `logs` spawns `tail` on and reads `Bun.file(...).text()` from module and hub log files (following symlinks, buffering the full file) and outputs raw lines with no control-character sanitizing.
   - **Fix:** Checks/opens logs under `configDir` via `statRegularNoFollow` and `readTailLinesNoFollow` (bounded tail, `openat` + `O_NOFOLLOW`), replaces raw `tail -f` production follow paths with `followFilesNoFollow`/`followFileStreamNoFollow` reading from the verified fd, and passes every printed line (plain, filtered backlog, and streamed) through `sanitizeForTerminal`. Test: `packages/hub/src/__tests__/fs-trust-highs.test.ts` (#7).

8. **`packages/vault/src/cli.ts:2003`** — *high* — **FIXED (uncommitted, pending commit)** (symlink read + unsanitized terminal output): `cmdLogs` spawns `tail -f LOG_PATH ERR_PATH`, following symlinks on both files and streaming raw untrusted bytes directly to the terminal with no control-character sanitizing.
   - **Fix:** Replaced `tail -f` with shared `followFilesNoFollow([LOG_PATH, ERR_PATH], { allowedRoot: VAULT_HOME, ... })` (refusing symlinks/non-regular files under `VAULT_HOME`, reading from open fds, sanitizing every line via shared `sanitizeLogLine` from `packages/vault/src/fs-trust.ts`). Test: `packages/vault/src/fs-trust-highs.test.ts` (#8).

9. **`packages/cli/src/upgrade.ts:555,556,581,582,606,607,620,625`** — *high* — **FIXED (uncommitted, pending commit)** (fetch redirects + symlink read + unsanitized terminal output): `distTags`, `download`, and `installBundle` omit `redirect: "manual"` and accept any 2xx (`res.ok`); line 620 reads `package.json` from the unpacked bundle via `readFileSync` (following symlinks); line 625 prints unpacked installer stdout/stderr without control-character sanitizing.
   - **Fix:** `distTags` uses `redirect: "manual"` and requires HTTP `200`; `SHA256SUMS` and bundle downloads use `fetchReleaseAsset` (`redirect: "manual"`, following only same-origin or HTTPS allowlisted GitHub release hosts, requiring HTTP `200`); `package.json` is read via `readRegularFileNoFollow(..., { allowedRoot: dir })`; installer stdout/stderr and tar error lines pass through `sanitizeForTerminal`. Test: `packages/cli/src/fs-trust-highs.test.ts` (#9).

10. **`packages/hub/src/commands/init.ts:665,668`** — *high* — **FIXED (uncommitted, pending commit)** (fetch redirect + non-200 on secret retrieval): `defaultFetchBootstrapToken` fetches `/admin/setup` without `redirect: "manual"` and accepts any `res.ok` (200–299) before extracting and printing `body.bootstrapToken`.
    - **Fix:** Uses shared `fetchLocal` (loopback only, `redirect: "manual"`, HTTP `200`, JSON `content-type`, plain object shape check) and rejects control characters in `bootstrapToken`. Test: `packages/hub/src/__tests__/fs-trust-highs.test.ts` (#10).

11. **`packages/hub/src/commands/expose-cloudflare.ts:120`** — *high* — **FIXED (uncommitted, pending commit)** (symlink write): `defaultCloudflaredSpawner` opens the connector log with `openSync(logFile, "a")` without `O_NOFOLLOW`, allowing a planted symlink to redirect appended `cloudflared` output to an arbitrary file.
    - **Fix:** Uses shared `openAppendRegularNoFollow(logFile, 0o600)` (`O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW` + `fstatSync(fd).isFile()`), closing the parent descriptor in `finally`. Test: `packages/hub/src/__tests__/fs-trust-highs.test.ts` (#11).

12. **`packages/hub/src/process-state.ts:46,54,112`** — *high* — **FIXED (uncommitted, pending commit)** (symlink read/write on pidfiles): `readPid`, `writePid`, and `processState` read, overwrite, and `statSync` `<svc>/run/<svc>.pid` while following symlinks, letting a planted symlink spoof returned PIDs or overwrite another file.
    - **Fix (Round 4):** `readPid` / `readPidRecord` use `readPidNoFollow` / `readPidRecordNoFollow` (accepting JSON `{pid, startTime}` and legacy plain-integer files); `writePid` validates positive safe integer PID, captures `readProcessStartTime(pid)` (unless explicitly supplied), and writes JSON `{pid, startTime}` via `writeFileAtomicNoFollow` (random temp file, `O_CREAT | O_EXCL | O_NOFOLLOW`, mode `0600`, rename); `processState` uses `readPidRecordWithStatNoFollow` to read PID and `mtime` from the same descriptor. `packages/vault/src/config.ts` (`isHubPort`) reads `hub/run/hub.pid` via `readPidNoFollow` so both formats parse safely. Test: `packages/hub/src/__tests__/fs-trust-highs.test.ts` (#12 & R4).

13. **`packages/hub/src/operator-token.ts:157,285`, `packages/hub/src/commands/doctor.ts:1054`, `packages/vault/src/mcp-install.ts:213`, `packages/cli/src/bootstrap.ts:221`** — *high* — **FIXED (uncommitted, pending commit)** (symlink read on credential): every reader of `<home>/operator.token` uses `readFileSync` or `fs.readFile` without `O_NOFOLLOW` or a regular-file check.
    - **Fix:** Routed all five readers through shared `readOperatorTokenFileNoFollow` (`O_RDONLY | O_NOFOLLOW | O_NONBLOCK`, `fstatSync(fd).isFile()`, returns `mode` from `fstat`). Tests: `packages/hub/src/__tests__/fs-trust-highs.test.ts` (#13), `packages/vault/src/fs-trust-highs.test.ts` (#13), `packages/cli/src/fs-trust-highs.test.ts` (#13).

14. **`packages/hub/src/push-loopback.ts:26`, `packages/vault/src/push-outbox.ts:48`** — *high* — **FIXED (uncommitted, pending commit)** (symlink read on loopback secret): both read `<home>/push-loopback.key` via `readFileSync` without `O_NOFOLLOW` or a regular-file check.
    - **Fix:** Both read via shared `readRegularFileNoFollowResult` (`O_RDONLY | O_NOFOLLOW | O_NONBLOCK`, `fstatSync(fd).isFile()`), falling through to key creation only on `ENOENT`. Tests: `packages/hub/src/__tests__/fs-trust-highs.test.ts` (#14), `packages/vault/src/fs-trust-highs.test.ts` (#14).

15. **`packages/vault/src/transcription-status.ts:92,100,110,128,183`** — *high* — **FIXED (uncommitted, pending commit)** (symlink read + PID reuse steers bearer token): `discoverRunningVaultUrl` reads `run/ready.json` and `services.json` via `readFileSync` (following symlinks) and trusts `ready.pid` with bare `processAlive(ready.pid)` (no ownership check), allowing a symlink or reused PID to direct `Authorization: Bearer $VAULT_AUTH_TOKEN` (line 183) to another loopback listener.
    - **Fix (Round 4):** Reads `run/ready.json` and `services.json` via `readRegularFileNoFollow`, requires an exact `(pid, startTime)` match via `matchesProcessIdentity` (and exact non-wildcard loopback origin via `parseExactLoopbackOrigin` for `ready.json`), probes loopback `/health` anonymously first via `fetchLocal` (`redirect: "manual"`, HTTP `200`, vault-shaped JSON), and sends `Authorization: Bearer $VAULT_AUTH_TOKEN` only when `(pid, startTime)` matched and the target origin matches the exact recorded origin. Tests: `packages/vault/src/fs-trust-highs.test.ts` (#15 & R4) and updated `packages/vault/src/transcription-status-cli.test.ts`.

### Round 2 hardening (Codex review N1–N7, uncommitted working tree)

All 7 findings from Codex review round 1 are fixed in the working tree (commit hash pending — runner forbade committing). Note: verified on Linux aarch64 only; macOS `ps`/arm64 variadic `openat` paths were not executed here (and `processOwnedBy` fails closed when structured `argv` is unavailable, such as macOS `ps`).

- **N1 (`packages/vault/src/transcription-status.ts`)**: `fetchLiveTranscriptionStatus` now sends `VAULT_AUTH_TOKEN` only to a loopback URL whose `run/ready.json` or `services.json` `pid` is a live safe integer owned by this home (and matches `opts.vaultUrl`'s origin when overridden), after the anonymous vault-shaped `/health` probe passes.
- **N2 (`packages/hub/src/fs-trust.ts`, `hub-control.ts`, `commands/migrate-cutover.ts`, `vault-revocation-push.ts`)**: replaced substring `cmdlineAll`/`cmdlineAny` matching in `processOwnedBy` with exact `argv` element matching (`role: "hub" | "vault" | "module"`, exact executable/script path segments, `serve` subcommand, and `--home` flag agreement when present).
- **N3 (`packages/hub/src/commands/expose-cloudflare.ts`)**: `exposeCloudflareUp` (prior, orphan, legacy) and `teardownOne` (`exposeCloudflareOff`) ignore `record.tunnelUuid` / `record.configPath` as ownership markers, validate `isValidTunnelName(record.tunnelName)`, derive the config path strictly from `r.configDir`, and require exact `cloudflared` basename, `argv[1] === "tunnel"`, exact `"run"` token, and unambiguous `--config` matching that canonical path.
- **N4 (`packages/hub/src/fs-trust.ts`, `process-state.ts`)**: `writeFileAtomicNoFollow` opens parent directory fds with `O_RDONLY | O_DIRECTORY | O_NOFOLLOW` (walking and creating only missing segments below `allowedRoot` via `openat`/`mkdirat`), creates temp files via `openat(..., O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, mode)`, `fchmod`s, renames via `renameat`, and unlinks via `unlinkat` on error. `process-state.ts` passes `{ allowedRoot: configDir }` to `readPidNoFollow`, `readPidWithStatNoFollow`, and `writeFileAtomicNoFollow`.
- **N5 (`packages/hub/src/fs-trust.ts`)**: `openAppendRegularNoFollow` adds `O_NONBLOCK` so a FIFO with no reader fails immediately (`ENXIO`) instead of blocking `openSync`.
- **N6 (`packages/vault/src/transcription-status.ts`)**: `toLiveHealth` and `formatTranscriptionStatusLines` sanitize every server-supplied string (`url`, `provider`, `error_code`, `reason`, `fix_command`, `httpUrl`, `httpHealth.error`) with `sanitizeForTerminal`.
- **N7 (`packages/hub/src/fs-trust.ts`, `packages/vault/src/fs-trust.ts`)**: `followFilesNoFollow` caps per-handle `carry` at 64 KiB, scans only newly decoded chunks (no O(n²) rescanning), and uses a per-handle `TextDecoder` reset on truncation.

### Round 3 hardening (Codex N1–N5 & Claude N1–N6, uncommitted working tree)

All open findings from Codex review round 1 and Claude review round 1 are fixed in the working tree (commit hash pending — runner forbade committing). Note: Darwin `sysctl([CTL_KERN, KERN_PROCARGS2, pid])` and `lsof` paths were not executed on macOS here (only Linux aarch64); `parseKernProcArgs2` is unit-tested on Linux.

- **Claude N1 (`packages/hub/src/fs-trust.ts`, `packages/vault/src/fs-trust.ts`, `packages/vault/src/transcription-status.ts`, `packages/hub/src/vault-revocation-push.ts`)**: `matchHome` checks `--home` before requiring `environ`; `isVaultScript` includes `packages/cli/src/parachute-vault.ts` and `lib/packages/cli/src/parachute-vault.ts`; `run/ready.json` ownership in `transcription-status.ts` and `vault-revocation-push.ts` accepts either `role: "vault"` or `role: "hub"` with `argvTokens: ["--embedded"]` (handling `serve --embedded --home <dir>` without `PARACHUTE_HOME` in its start environ).
- **Codex N1 (`packages/hub/src/fs-trust.ts`, `packages/vault/src/fs-trust.ts`, `packages/vault/src/transcription-status.ts`, `packages/hub/src/vault-revocation-push.ts`)**: added `processOwnsLoopbackPort` (Linux `/proc/<pid>/fd` + `/proc/net/tcp{,6}` inode matching; Darwin `lsof`; optional `allowEmbeddedVaultChild` verifying a direct owned vault child of a `serve --embedded` parent). `fetchLiveTranscriptionStatus` sends `VAULT_AUTH_TOKEN` only when the owning PID actually holds the target loopback port; `collectSameBoxVaultPorts` applies the same check to `run/ready.json`.
- **Codex N2 (`packages/hub/src/fs-trust.ts`, `packages/vault/src/fs-trust.ts`)**: replaced Darwin `ps` inspector with `sysctl([CTL_KERN, KERN_PROCARGS2, pid])` parsed by exported `parseKernProcArgs2` (exact structured `argv` and `environ`, failing closed on invalid/truncated buffers) plus `lsof -d cwd -Fn` for `cwd`.
- **Codex N3 (`packages/hub/src/fs-trust.ts`, `packages/vault/src/fs-trust.ts`, `packages/hub/src/commands/migrate-cutover.ts`)**: removed `isHubScript` and `parachute`/`parachute-core` from `isVaultScript` and `matchRole` for `vault` / `moduleShort: "vault"`, and excluded `hub`/`vault` from `module.json` `serviceCommands` widening (and rejected `isHubArgv` inside `matchServiceCommand` when `moduleShort !== "hub"`).
- **Codex N4 (`packages/hub/src/fs-trust.ts`, `packages/vault/src/fs-trust.ts`, `packages/hub/src/commands/expose-cloudflare.ts`)**: added `allowedRoot` support to `ProcessArgvFlagSpec` via `canonicalPathNoFollowUnder` (and `canonicalPathNoFollowLeaf` fallback), walking every segment below `realpath(allowedRoot)` with `lstatSync` to refuse symlinked `config.yml` or tunnel directories; `expose-cloudflare.ts` passes `allowedRoot` at all three `cloudflaredMarker` call sites.
- **Codex N5 (`packages/hub/src/fs-trust.ts`, `packages/vault/src/fs-trust.ts`, `packages/hub/src/process-state.ts`)**: added `unlinkNoFollow` (`openat(..., O_DIRECTORY | O_NOFOLLOW)` walk + `unlinkat`) and routed `clearPid` through it so symlinked `hub/run` cannot delete external files.
- **Claude N2 (`packages/hub/src/fs-trust.ts`, `packages/vault/src/fs-trust.ts`, `packages/hub/src/commands/migrate-cutover.ts`)**: added `processGroupOwnedBy` (checks leader directly if live and non-zombie; if leader exited/zombie, requires at least one live group member matching `marker` and none declaring a conflicting `PARACHUTE_HOME`) and wired it into `stopDetachedModule` before `SIGTERM` and `SIGKILL`.
- **Claude N3 (`packages/hub/src/fs-trust.ts`, `packages/vault/src/fs-trust.ts`, `packages/hub/src/commands/migrate-cutover.ts`)**: added `serviceCommands` (`ServiceCommandSpec[]`) populated from configured `module.json` `startCmd` (read with `readRegularFileNoFollowResult` under `installDir`) and `getSpec(short)?.startCmd`, matching direct argv (with `cwd` enforcement for relative generic-runtime scripts) and wrapper grandchildren in both `stopDetachedModule` and `sweepOrphanOnPort`.
- **Claude N4 (`packages/hub/src/commands/lifecycle.ts`)**: `logs()` prints a sanitized note whenever the hub log exceeds the 4 MB / 50,000-line tail search window and fewer than `lines` matches are found.
- **Claude N5 (`packages/hub/src/fs-trust.ts`, `packages/vault/src/fs-trust.ts`)**: already fixed in Round 2 (per-handle `TextDecoder`); added regression test `R3 Claude-N5` covering interleaved split multi-byte UTF-8 across two files.
- **Claude N6 (`packages/hub/src/commands/migrate-cutover.ts`)**: updated `sweepOrphanOnPort` JSDoc and Step 4 comment to reflect required ownership attribution on both hub and module ports and that recorded PIDs are never trusted alone.

### Round 4 redesign (`(pid, startTime)` identity; replaces Round 2/3 argv/cwd/config-path/listener heuristics)

Replaced `processOwnedBy`, `processGroupOwnedBy`, `processOwnsLoopbackPort`, `parseKernProcArgs2`, and all argv/cwd/config-path/wildcard-listener heuristics in `packages/hub/src/fs-trust.ts` and `packages/vault/src/fs-trust.ts` with one shared `(pid, startTime)` check (`parseProcStatStartTime`, `readProcessStartTime`, `readProcessCommand`, `matchesProcessIdentity`, `parsePidRecord`, `readPidRecordNoFollow`, `readPidRecordWithStatNoFollow`, `parseForcePid`, `parseExactLoopbackOrigin`). Kept `O_NOFOLLOW` reads/writes/unlinks, loopback-only `fetchLocal`, temp logs, and `sanitizeLogLine`/`sanitizeForTerminal`.

- **Writers updated to record `{pid, startTime}`:** `packages/hub/src/process-state.ts` (`writePid`, used by `hub-server.ts`), `packages/cli/src/embedded.ts` (`run/ready.json`), and `packages/hub/src/commands/expose-cloudflare.ts` (`cloudflared-state.json` on transient `spawner.spawn`).
- **Signalers updated to require exact `(pid, startTime)` or explicit `--force-pid <n>`:** `packages/hub/src/hub-control.ts` (`stopHub`), `packages/hub/src/commands/migrate-cutover.ts` (`stopDetachedModule`, `sweepOrphanOnPort`), `packages/hub/src/commands/expose-cloudflare.ts` (`exposeCloudflareUp`, `teardownOne`). Legacy files without `startTime` and unrecorded `lsof`/`pgrep` PIDs are never signalled; refusals print a plain message naming the PID, command, and `--force-pid <n>`. A recorded `startTime` mismatch refuses to signal even if `--force-pid` matches. `SIGTERM`→`SIGKILL` escalation re-checks `startTime` before `SIGKILL` (note: an already-reaped leader returns `undefined`, so `SIGKILL` fails closed).
- **CLI flags:** wired `--force-pid <n>` in `packages/hub/src/cli.ts` for `migrate --to-supervised` and `expose public --cloudflare [off]`, and updated `packages/hub/src/help.ts`.
- **Listener checks simplified:** `packages/hub/src/vault-revocation-push.ts` and `packages/vault/src/transcription-status.ts` drop `processOwnsLoopbackPort` and wildcard (`0.0.0.0` / `[::]`) rewriting; they connect only to the exact recorded loopback origin from `parseExactLoopbackOrigin` after matching `(pid, startTime)`.
- **Codex & Claude Round 1 review disposition:**
  - **Fixed directly (still applied):** Codex N4 [medium] (`packages/hub/src/vault-revocation-push.ts`) — added `collectSameBoxVaultOrigins` and updated `notifyLocalVaultsOfRevocation` plus callers (`commands/auth.ts`, `hub-server.ts`) to POST to the exact recorded origin (e.g. `http://[::1]:P` or `http://127.0.0.2:P`), never rewriting to `127.0.0.1`.
  - **Removed by redesign (heuristics deleted):** Codex N1 [high] (wrapper script path anywhere in argv), Codex N2 [high] (commands without relative script bypassing cwd), Codex N3 [high] (IPv4/IPv6 wildcard listener inference), Codex N5 [high] (`--config` relative symlink/`..` normalization), Codex N6 [medium] (empty argv token rejection), Claude N1 [high] (`matchServiceCommand` cwd bypass + `matchHome` default-home fallback + `sweepOrphanOnPort`), Claude N2 [medium] (wrapper grandchild fallback), Claude N3 [medium] (relative `startCmd` exe resolved against CLI cwd), Claude N4 [medium] (shebang script modules).
- **macOS caveat:** `ps -o lstart= -p` and `ps -o command= -p` paths were not executed on macOS here (verified on Linux aarch64 only).

### Medium

16. **`packages/hub/src/hub-unit.ts:106,109,127,133`** — *medium* (health probe lacks redirect/200/body checks): `defaultProbeHealth` and `defaultProbeHealthVersion` omit `redirect: "manual"`, accept any `res.ok` (200–299), and `defaultProbeHealthVersion` parses `version`/`db` even on non-200 responses without verifying `service === "parachute-hub"`.
    - **Fix:** Pass `redirect: "manual"`, require `res.status === 200`, and verify the JSON body has `service === "parachute-hub"` (and `status === "ok"`) before treating the hub as healthy or trusting `version`/`db`.

17. **`packages/hub/src/hub-instance.ts:191,196`** — *medium* (health probe lacks redirect/200 check): `probeLoopbackInstance` omits `redirect: "manual"` and parses JSON `instance`/`service` regardless of HTTP status.
    - **Fix:** Pass `redirect: "manual"` and only parse `instance`/`service` when `res.status === 200`.

18. **`packages/hub/src/commands/doctor.ts:295,298,320,323`** — *medium* (health probe lacks redirect/200/body checks): `defaultProbeHubHealth` and `defaultProbePublicHealth` omit `redirect: "manual"`, accept any `res.ok` (plus `401` for public), and never verify the JSON response shape.
    - **Fix:** Pass `redirect: "manual"`, require `res.status === 200` (keeping `401` only where explicitly auth-gated), and check the expected hub JSON fields on `200`.

19. **`packages/hub/src/commands/doctor.ts:307,311`, `packages/hub/src/commands/status.ts:478,483`** — *medium* (health probe accepts non-200 2xx without body check): `defaultProbeModuleHealth` sets `redirect: "manual"` but treats any `res.ok` (200–299) or `401` as live without checking JSON shape on 2xx.
    - **Fix:** Require `res.status === 200` (plus valid JSON object/status when applicable) for the non-401 branch.

20. **`packages/hub/src/hub-server.ts:1490,1493`** — *medium* (health probe lacks redirect/200/body checks): boot-window readiness probe omits `redirect: "manual"`, accepts any `r.ok` or `401`/`403`, and discards the body.
    - **Fix:** Pass `redirect: "manual"` and require `r.status === 200` with a JSON body (or explicit `401`/`403` for auth-gated vaults) before marking the module up.

21. **`packages/cli/src/embedded.ts:241,243`** — *medium* (health probe lacks redirect/200/body checks): `answers` polls the vault child `/health` without `redirect: "manual"`, accepts any `r.ok`, and ignores the body, so an unrelated responder on that port marks `vaultUp = true`.
    - **Fix:** Pass `redirect: "manual"`, require `r.status === 200`, and reuse the vault-shaped JSON check from `packages/vault/src/health.ts`.

22. **`packages/vault/src/transcription-status.ts:192,193`** — *medium* (health probe accepts non-200 2xx without envelope check): `fetchLiveTranscriptionStatus` uses `if (!resp.ok)` (accepting 201/204/etc.) and trusts `body.transcription` without verifying the response is a vault `/health` body.
    - **Fix:** Require `resp.status === 200` and confirm `body?.status === "ok"` (or vault health shape) before reading `body.transcription`.

23. **`packages/vault/src/cli.ts:2611,2673`** — *medium* (symlink read + probe lacks redirect/status checks): `readMcpEntry` reads `~/.claude.json` and `./.mcp.json` via `readFileSync` (following symlinks), and `probeMcpUrl` sends `HEAD` to the extracted URL without `redirect: "manual"` and treats every HTTP status (including 3xx/5xx) as `ok: true`.
    - **Fix:** Open client config files with `O_NOFOLLOW` + regular-file check, pass `redirect: "manual"` in `probeMcpUrl`, and report 3xx/5xx distinctly rather than `ok: true`.

24. **`packages/vault/src/mcp-install.ts:292,293`** — *medium* (health probe lacks redirect/200/body checks): `detectHubPresence` fetches `http://127.0.0.1:<hubPort>/health` without `redirect: "manual"`, accepts any `res.ok`, and skips checking `service === "parachute-hub"`, which can silently suppress vault daemon autostart if another server answers 2xx.
    - **Fix:** Pass `redirect: "manual"`, require `res.status === 200`, and confirm the JSON body identifies `parachute-hub`.

25. **`packages/vault/src/transcription/providers/http.ts:96,101`** — *medium* (health probe follows redirects with bearer + accepts non-200 2xx): `probeHttpHealth` forwards `Authorization: Bearer <token>` without `redirect: "manual"` and accepts any `resp.ok` without inspecting the body.
    - **Fix:** Pass `redirect: "manual"` so the bearer token is never forwarded on redirect, require `resp.status === 200`, and verify the body parses as expected JSON (or document plain-text endpoints explicitly).

26. **`packages/hub/src/api-modules.ts:450,451`** — *medium* (fetch follows redirects + accepts non-200 2xx): `fetchLatestNpmVersion` fetches npm dist-tags without `redirect: "manual"` and accepts any `res.ok` before parsing JSON.
    - **Fix:** Pass `redirect: "manual"` (or verify final URL stays on `registry.npmjs.org` over HTTPS) and require `res.status === 200`.

27. **`packages/vault/src/external-packs.ts:108,109,125,146,154`** — *medium* (fetch redirect/2xx + symlink reads): `loadManifest` fetches remote manifests without `redirect: "manual"` and accepts any `response.ok`; local manifest and state reads follow symlinks via `readFileSync`.
    - **Fix:** Require `redirect: "manual"` (or an explicit HTTPS redirect allowlist) and `response.status === 200` for remote manifests, and open local manifest/state files with `O_NOFOLLOW` + regular-file check.

28. **`packages/hub/src/hub-control.ts:46,61,63,82,118`** — *medium* (symlink reads + weak PID checks): `readHubPort`, `readReadyHubPort`, `readParachuteYamlServerPort`, and `runningHubPort` read `hub.port`, `run/ready.json`, `parachute.yaml`, and `hub-instance.json` via `readFileSync` (symlink-following) and trust `pid` using bare `alive(pid)` without ownership checks or `Number.isInteger(pid)`.
    - **Fix:** Read these files with `O_NOFOLLOW` + regular-file check, require `Number.isInteger(pid) && pid > 0`, and verify process ownership before trusting a recorded port.

29. **`packages/vault/src/config.ts:2184,2198,2204,2207,2210,2212,2220`** — *medium* (symlink reads + weak PID check): `isHubPort` reads `run/ready.json`, `hub/run/hub.port`, `hub/run/hub.pid`, `hub-instance.json`, and `parachute.yaml` via `readFileSync` (symlink-following), parses `hub.pid` with `Number(...)` without `Number.isInteger`, and trusts liveness via bare `process.kill(pid, 0)`.
    - **Fix:** Read all five files with `O_NOFOLLOW` + regular-file check, validate `Number.isInteger(pid) && pid > 0`, and verify process ownership before treating a PID as a live hub.

30. **`packages/cli/src/managed.ts:34,64,71,73`** — *medium* (symlink read + permissive PID check): `lockPid` reads `run/serve.lock` via `readFileSync` (symlink-following), and `liveEmbedded` returns `true` for any live PID when `/proc/<pid>/cmdline` is absent/unreadable (or non-Linux) and otherwise matches only `"--embedded"` without checking the home or binary.
    - **Fix:** Open `run/serve.lock` with `O_NOFOLLOW` + regular-file check and tighten `liveEmbedded` to verify the executable/home where available (failing closed only when lock contention is confirmed by the SQLite hold).

31. **`packages/cli/src/takeover.ts:218,2210,2212`** — *medium* (symlink read + loose PID match): `putBackInterrupted` reads `takeover.json` via `readJson` (symlink-following) and decides a takeover is still running from `cmd.includes("takeover")`, which any unrelated process containing that substring satisfies.
    - **Fix:** Read `takeover.json` with `O_NOFOLLOW` + regular-file check and match the Parachute executable plus `takeover` command argument (or rely solely on the exclusive `flock`).

32. **`packages/vault/src/cli.ts:1257,2117,2122,2132`** — *medium* (unsanitized terminal output): `cmdList` and `cmdStatus` print vault `name`, `description`, `last_export_by`, and trigger `name`/`webhook` without `sanitizeLogLine`.
    - **Fix:** Pass every config- or export-derived string printed by `cmdList` and `cmdStatus` through `sanitizeLogLine`.

33. **`packages/vault/src/transcription-status.ts:245,249,250,260,283,290,344`** — *medium* (unsanitized terminal output): `formatTranscriptionStatusLines` echoes server-supplied `live.url`, `live.reason`, `live.fix_command`, `httpHealth.error`, and local snapshot fields with no control-character sanitizing.
    - **Fix:** Sanitize all dynamic fields (`live.*`, `snap.*`, `httpUrl`, `httpHealth.error`) with the same escape/control-character stripper before pushing output lines.

34. **`packages/cli/src/front.ts:167,337,341,347`** — *medium* (symlink read + unsanitized terminal output): `readUsage` reads `run/deprecations.json` via `readFileSync` (symlink-following) and `changes` prints its `name` and `last_seen` keys raw.
    - **Fix:** Open `run/deprecations.json` with `O_NOFOLLOW` + regular-file check and sanitize `name` and `last_seen` before printing.

35. **`packages/hub/src/commands/doctor.ts:756,806,1136,1743`, `packages/hub/src/commands/auth.ts:695,904,2029`, `packages/cli/src/release.ts:272,289`, `packages/cli/src/restore.ts:877`** — *medium* (unsanitized terminal output): `doctor` prints `services.json` `health`/parse errors and `operator.token` `iss` raw; `auth` prints DCR `clientName`, `clientId`, and `username` raw; `release`/`restore` print raw `/proc/<pid>/cmdline` slices (`h.cmd.slice(0, 80)`).
    - **Fix:** Run all untrusted/external strings through a shared terminal control-character sanitizer before writing them to stdout or stderr.

36. **`packages/hub/src/hub-upgrade-helper.ts:124,213,215`** — *medium* (PID kill without integer/ownership check): sends `SIGTERM` to `args.hubPid` (from argv on container upgrades) after checking only `Number.isFinite(args.hubPid) && args.hubPid > 0`, without `Number.isInteger` or verifying it is the hub process.
    - **Fix:** Require `Number.isInteger(args.hubPid) && args.hubPid > 1` and verify the target process command line is the hub before calling `signalHub`.

37. **`packages/cli/src/backup.ts:701,1882`, `packages/cli/src/embedded.ts:139`, `packages/cli/src/parachute-yaml.ts:414`, `packages/cli/src/restore.ts:96,1361,1409,1581`, `packages/cli/src/scribe-migration.ts:44`, `packages/hub/src/docs-links.ts:140`, `packages/hub/src/env-file.ts:52`, `packages/hub/src/services-manifest.ts:639,689`, `packages/hub/src/commands/doctor.ts:777,883,1813`, `packages/vault/src/cli.ts:3256`, `packages/vault/src/config.ts:827,1670,1917,2035`, `packages/vault/src/services-manifest.ts:80`** — *medium* (symlink reads on config/manifest/archive files): `parachute.yaml`, `config.yaml`, `vault.yaml`, `vault/.env`, `services.json`, `restore`'s `readJson`, `untar`'s archive path, and `cmdExport`'s existing `.parachute/vault.yaml` are all opened with `readFileSync` or `openSync(..., "r")` without `O_NOFOLLOW` or regular-file checks (a FIFO on `untar` hangs).
    - **Fix:** Replace direct `readFileSync`/`openSync(..., "r")` calls on home config, manifest, and archive paths with a shared `openNoFollowRegularFile` helper using `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` and `fstatSync(fd).isFile()`.

### Low

38. **`packages/cli/src/embedded.ts:159,160,172`, `packages/cli/src/bootstrap.ts:149,165`, `packages/cli/src/managed.ts:111,113`, `packages/cli/src/backup.ts:611`, `packages/cli/src/front.ts:189`, `packages/cli/src/parachute-yaml.ts:421`, `packages/cli/src/release.ts:148`, `packages/hub/src/hub-instance.ts:94,98`, `packages/hub/src/services-manifest.ts:970`, `packages/hub/src/cloudflare/state.ts:160`, `packages/hub/src/expose-state.ts:123`, `packages/vault/src/services-manifest.ts:91`, `packages/vault/src/name-usage.ts:103`, `packages/vault/src/export-stamp.ts:35`** — *low* (predictable atomic-write temp files & `embedded.json` symlink read): atomic writers use predictable `${path}.${process.pid}.tmp` (or `.tmp-${pid}-${Date.now()}`) names without `wx`/`O_NOFOLLOW`, and `recordIssuer`/`settleIssuer` read `embedded.json` via `readFileSync` following symlinks.
    - **Fix:** Use a random suffix with `O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW` (mode `0o600`) for temp files and read `embedded.json` with `O_NOFOLLOW` + regular-file check.

39. **`packages/cli/src/jobs.ts:224,227,233,256,257,258`, `packages/cli/src/probe.ts:89,113`** — *low* (symlink reads on CLI-supplied files + non-200 2xx accepted): both read `--token-file` (and `jobs` reads the upload file) via `readFileSync` following symlinks, and accept any 2xx (`< 300` / `200..299`) instead of strictly `200` on JSON GETs.
    - **Fix:** Open `--token-file` and upload files with `O_NOFOLLOW | O_NONBLOCK` + regular-file check (or document intentional symlink support) and check exact expected statuses per endpoint.

40. **`packages/cli/src/upgrade.ts:287,291`** — *low* (symlink read + bare PID liveness): `clearStale` reads `pid` inside scratch directories via `readFileSync` (following symlinks) and checks `process.kill(pid, 0)` without ownership verification (only used to skip `rmSync` when alive or `EPERM`).
    - **Fix:** Read the scratch `pid` file with `O_NOFOLLOW` + regular-file check and avoid removing directories unless the PID is absent and the marker file is verified as a regular file.

41. **`packages/cli/src/serve.ts:142`, `packages/cli/src/release.ts:94,99,584`, `packages/cli/src/backup.ts:293,595`, `packages/cli/src/upgrade.ts:187,477`, `packages/cli/src/takeover.ts:1607,1612,2185`, `packages/hub/src/hub-instance.ts:139`, `packages/hub/src/embedded-home.ts:39`, `packages/hub/src/expose-state.ts:109`, `packages/hub/src/expose-last-provider.ts:38`, `packages/hub/src/core-host.ts:96,104,115,146`, `packages/hub/src/hub-upgrade-status.ts:104`** — *low* (symlink reads on remaining `PARACHUTE_HOME` state/unit files): state markers, unit/fence files, backup metadata, and `takeover.lock` are opened with `readFileSync` / `openSync(..., "r"|"a")` without `O_NOFOLLOW`.
    - **Fix:** Switch these readers (and `openSync` lock opens) to `O_NOFOLLOW | O_NONBLOCK` + `fstatSync(fd).isFile()`.

42. **`packages/vault/src/cli.ts:4249`, `packages/vault/src/name-usage.ts:48,92`, `packages/vault/src/export-stamp.ts:21`, `packages/vault/src/daemon.ts:142`, `packages/vault/src/mirror-config.ts:552`, `packages/vault/src/mirror-credentials.ts:419`, `packages/vault/src/mirror-remote-guard.ts:158`, `packages/vault/src/module-manifest.ts:93`, `packages/vault/src/vault-rename.ts:57,60`, `packages/vault/src/history-import.ts:530,538,669,674,680,707,723`** — *low* (symlink reads on vault-home state/credentials/import files): all read vault state, mirror credentials, git config, or history-import inputs via `readFileSync` / `openSync(..., "r")` without `O_NOFOLLOW` or regular-file checks.
    - **Fix:** Route vault-home file reads through a shared `O_NOFOLLOW | O_NONBLOCK` + `fstatSync(fd).isFile()` helper.

43. **`packages/hub/src/process-state.ts:72`, `packages/hub/src/commands/lifecycle.ts:86,92,110,113`, `packages/hub/src/commands/serve.ts:316`** — *low* (PID helpers lack ownership checks and disagree on `EPERM`): `defaultAlive`, `pidAlive`, and `defaultKill` wrap bare `process.kill(pid|-pid, ...)` without ownership checks; `lifecycle.ts:86` (and `migrate-cutover.ts:326`) treat any non-`ESRCH` error as alive while `process-state.ts:72` treats `EPERM` as dead.
    - **Fix:** Consolidate onto one liveness helper that treats `EPERM` consistently and require callers that send destructive signals to pass an ownership check.

44. **`packages/vault/src/cli.ts:2193,2213,2214,2223`** — *low* (redundant pre-check before #368 fix): `printErrLogTail` still runs `lstatSync` and `realpathSync` on `ERR_PATH` before calling `tailFile` (`packages/vault/src/health.ts:288`); not a symlink bypass because `tailFile` enforces `openat` + `O_NOFOLLOW`, but a race can produce a misleading diagnostic message.
    - **Fix:** Remove the `lstatSync`/`realpathSync` pre-check and report failure directly from `tailFile` (returning a structured reason if distinct messages are needed).

45. **`packages/cli/src/takeover.ts:1499`** — *low* (probe skips HTTP status check): `checkRun` compares `meta.body?.issuer !== d.issuer` without checking `meta.status === 200` (unlike `jwks.status !== 200` at line 1503 and `isReady` at line 1525).
    - **Fix:** Check `meta.status === 200 && meta.body?.issuer === d.issuer` explicitly.

46. **`packages/cli/src/scribe-migration.ts:139`, `packages/cli/src/embedded.ts:220`** — *low* (terminal output without sanitizer): `scribe-migration` logs the validated `inEffect` URL without stripping control characters, and `embedded.ts` forwards vault child `stderr` bytes verbatim.
    - **Fix:** Sanitize the logged URL in `scribe-migration.ts` and line-sanitize forwarded stderr bytes in `embedded.ts` when attached to a TTY.

47. **`packages/cli/src/bootstrap.ts:117`, `packages/vault/src/cli.ts:4513`, `packages/vault/src/mcp-install.ts:53,149`, `packages/hub/src/commands/install.ts:574,587`, `packages/hub/src/commands/upgrade.ts:595`, `packages/hub/src/scope-registry.ts:103`** — *low* (symlink reads on CLI-supplied/external config & `package.json` files): `--password-file`, `~/.claude.json`, `./.mcp.json`, and package/module manifests are read via `readFileSync` without `O_NOFOLLOW` or regular-file checks.
    - **Fix:** Open these files with `O_NOFOLLOW | O_NONBLOCK` and require `fstatSync(fd).isFile()` (keeping an explicit flag or documented exception only where symlinks are intended, e.g., global node_modules links).

48. **`packages/vault/src/config.ts:2237`, `packages/vault/src/triggers.ts:266,318,328,356,711`, `packages/vault/src/transcription/download.ts:110,128`** — *low* (`ls` stdout parsing; user-configured webhooks; model downloads): `listVaults` parses `ls` output split on `\n` instead of `readdirSync`; webhook triggers follow redirects, accept any `resp.ok`, and read `audio.filePath` without `O_NOFOLLOW`; `downloadTo` writes with `Bun.file(dest).writer()` without `O_NOFOLLOW`/`wx` (redirect following there is intentional for HuggingFace/GitHub).
    - **Fix:** Replace `Bun.spawnSync(["ls", dir])` with `readdirSync(dir)`, open webhook attachment files and model download targets with `O_NOFOLLOW`, and consider `redirect: "manual"` or documented policy for webhooks.

## Skipped / Out of Scope

- `packages/vault/core/` — not read line-by-line (brief scopes `packages/cli`, `packages/hub`, and `packages/vault`; `cmdImport`'s `readExportManifest` call into `core/src/portable-md.ts` was noted from `packages/vault/src/cli.ts:2939` only).
- `packages/vault/web/ui/` — browser SPA code, not local CLI/hub filesystem or terminal trust.
- `packages/hub/src/vendor/` — vendored push library (`VENDORED.md`), excluded from grep scans.
- Files in `packages/hub/src/` and `packages/vault/src/` that had no hits in the `readFileSync`/`openSync`/`Bun.file`/`readFile`/`fetch`/`kill`/`console.*` scans were not read in full.
- All `*.test.*` files and `packages/hub/src/__tests__/`.
- Dynamic/runtime verification (e.g., running the CLI/hub or probing ports) was intentionally skipped because this is a read-only static audit and ports `1939`/`1940` are off-limits.
