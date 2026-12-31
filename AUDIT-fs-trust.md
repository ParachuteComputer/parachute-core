# Filesystem, Terminal, Probe, and PID/Port Trust Audit

- **Base commit:** `fad9dfa9` (`origin/next`, `uni/audit-fs-trust`)
- **Scope:** non-test source in `packages/cli`, `packages/hub`, and `packages/vault/src`
- **Status:** read-only audit — no code modified; no commits made (left uncommitted per runner instructions); ports `1939` and `1940` were never contacted
- **Shallow-history caveat:** this clone contains only two commits (`3374297e`, PR #367; `fad9dfa9`, PR #368). Commits for PRs #364–#366 are not in local git history, so items already hardened in the tree without an explicit commit link are noted as hardened at `fad9dfa9` without attributing them to a specific PR number.

## Summary

| Severity | Count |
| --- | ---: |
| High | 15 |
| Medium | 22 |
| Low | 11 |
| **Total open** | **48** |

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

1. **`packages/hub/src/hub-control.ts:293,305,306,321,336`** — *high* (PID/port kill without ownership check): `stopHub` reads `hub/run/hub.pid` (via symlink-following `readPid`), falls back to `lsof` on port `1939`, and sends `SIGTERM`/`SIGKILL` with no process ownership check, so a reused PID or unrelated listener on 1939 gets killed.
   - **Fix:** Verify the target process's command line (or start-time/instance identity) belongs to this hub home before sending `SIGTERM` or escalating to `SIGKILL`, and refuse to kill unattributable PIDs.

2. **`packages/hub/src/commands/migrate-cutover.ts:428,435,449`** — *high* (PID/port kill without ownership check): `stopLegacyService` reads a PID via symlink-following `readPid` (`process-state.ts:46`) and sends `SIGTERM`/`SIGKILL` to the entire process group (`-pid`, lines 306 and 309) with no ownership check.
   - **Fix:** Open the pidfile with `O_NOFOLLOW` and confirm the process belongs to that Parachute service before signalling the PID or process group.

3. **`packages/hub/src/commands/migrate-cutover.ts:488,515,524`** — *high* (PID/port kill without ownership check): when `sweepOrphanOnPort` is called with `attribute: undefined` (for the hub port), it kills the entire process group (`-pid`) of whatever `lsof` finds on the port without checking ownership.
   - **Fix:** Require hub ownership attribution (matching executable/home markers via `orphanAttributable`) before signalling any listener on the hub port.

4. **`packages/hub/src/vault-revocation-push.ts:81,127`** — *high* (symlink read + missing PID check + redirect with bearer): reads `run/ready.json` via `readFileSync` without checking symlinks or `pid` liveness/ownership, then POSTs a signed revocation-push `Bearer` token to `http://127.0.0.1:<port>/internal/revocations` without `redirect: "manual"`.
   - **Fix:** Read `run/ready.json` with `O_NOFOLLOW` + regular-file check, require a live owned `pid` (and loopback-only `vault_listen`), and pass `redirect: "manual"` on the fetch.

5. **`packages/hub/src/commands/expose-cloudflare.ts:880,889,921,1194`** — *high* (symlink read + PID kill without ownership check): reads PIDs from `cloudflared-state.json` (via symlink-following `readFileSync` at `cloudflare/state.ts:144`) and sends `SIGTERM` after only `kill(pid, 0)`, risking killing an unrelated process on PID reuse or forged state.
   - **Fix:** Open `cloudflared-state.json` with `O_NOFOLLOW` and verify the target PID's command line is `cloudflared` matching this tunnel's UUID or config path before sending `SIGTERM`.

6. **`packages/cli/src/takeover.ts:1477,1483,1484,1492,1494`** — *high* (shared-`/tmp` symlink + unsanitized terminal output): writes child stdout/stderr to the predictable path `join(tmpdir(), "parachute-takeover-check-<pid>.log")`, reads it back via symlink-following `readFileSync`, and appends the raw tail into `problems` without control-character sanitizing.
   - **Fix:** Create the check-run log inside a `mkdtempSync` directory (0700) opened with `O_NOFOLLOW | O_CREAT | O_EXCL`, read it from that descriptor, and sanitize lines before displaying them.

7. **`packages/hub/src/commands/lifecycle.ts:644,747,754,755,809,837`** — *high* (symlink read + unsanitized terminal output): `logs` spawns `tail` on and reads `Bun.file(...).text()` from module and hub log files (following symlinks, buffering the full file) and outputs raw lines with no control-character sanitizing.
   - **Fix:** Open log files with `O_NOFOLLOW | O_NONBLOCK` after rejecting symlinks under the home, read only the bounded tail from that fd, and pass every printed line through a shared terminal sanitizer.

8. **`packages/vault/src/cli.ts:2003`** — *high* (symlink read + unsanitized terminal output): `cmdLogs` spawns `tail -f LOG_PATH ERR_PATH`, following symlinks on both files and streaming raw untrusted bytes directly to the terminal with no control-character sanitizing.
   - **Fix:** Open `LOG_PATH` and `ERR_PATH` safely via descriptor (refusing symlinks/non-regular files under `VAULT_HOME`) and stream lines through `sanitizeLogLine` instead of handing raw paths to `tail`.

9. **`packages/cli/src/upgrade.ts:555,556,581,582,606,607,620,625`** — *high* (fetch redirects + symlink read + unsanitized terminal output): `distTags`, `download`, and `installBundle` omit `redirect: "manual"` and accept any 2xx (`res.ok`); line 620 reads `package.json` from the unpacked bundle via `readFileSync` (following symlinks); line 625 prints unpacked installer stdout/stderr without control-character sanitizing.
   - **Fix:** Use `redirect: "manual"` (or explicitly allowlist trusted HTTPS redirect targets), require HTTP `200`, open `package.json` with `O_NOFOLLOW` + regular-file check, and sanitize installer output lines before printing.

10. **`packages/hub/src/commands/init.ts:665,668`** — *high* (fetch redirect + non-200 on secret retrieval): `defaultFetchBootstrapToken` fetches `/admin/setup` without `redirect: "manual"` and accepts any `res.ok` (200–299) before extracting and printing `body.bootstrapToken`.
    - **Fix:** Pass `redirect: "manual"`, require `res.status === 200`, and verify the response `content-type` is JSON before trusting `bootstrapToken`.

11. **`packages/hub/src/commands/expose-cloudflare.ts:120`** — *high* (symlink write): `defaultCloudflaredSpawner` opens the connector log with `openSync(logFile, "a")` without `O_NOFOLLOW`, allowing a planted symlink to redirect appended `cloudflared` output to an arbitrary file.
    - **Fix:** Open `logFile` with `O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW` (mode `0o600`) and verify `fstatSync(fd).isFile()`.

12. **`packages/hub/src/process-state.ts:46,54,112`** — *high* (symlink read/write on pidfiles): `readPid`, `writePid`, and `processState` read, overwrite, and `statSync` `<svc>/run/<svc>.pid` while following symlinks, letting a planted symlink spoof returned PIDs or overwrite another file.
    - **Fix:** Use `O_NOFOLLOW | O_NONBLOCK` + `fstatSync(fd).isFile()` for reads and temp-file + `O_CREAT | O_EXCL | O_NOFOLLOW` + rename for writes.

13. **`packages/hub/src/operator-token.ts:157,285`, `packages/hub/src/commands/doctor.ts:1054`, `packages/vault/src/mcp-install.ts:213`, `packages/cli/src/bootstrap.ts:221`** — *high* (symlink read on credential): every reader of `<home>/operator.token` uses `readFileSync` or `fs.readFile` without `O_NOFOLLOW` or a regular-file check.
    - **Fix:** Route all `operator.token` reads through one helper that opens with `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` and requires `fstatSync(fd).isFile()`.

14. **`packages/hub/src/push-loopback.ts:26`, `packages/vault/src/push-outbox.ts:48`** — *high* (symlink read on loopback secret): both read `<home>/push-loopback.key` via `readFileSync` without `O_NOFOLLOW` or a regular-file check.
    - **Fix:** Open `push-loopback.key` with `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` and verify `fstatSync(fd).isFile()` before reading.

15. **`packages/vault/src/transcription-status.ts:92,100,110,128,183`** — *high* (symlink read + PID reuse steers bearer token): `discoverRunningVaultUrl` reads `run/ready.json` and `services.json` via `readFileSync` (following symlinks) and trusts `ready.pid` with bare `processAlive(ready.pid)` (no ownership check), allowing a symlink or reused PID to direct `Authorization: Bearer $VAULT_AUTH_TOKEN` (line 183) to another loopback listener.
    - **Fix:** Open `ready.json` and `services.json` with `O_NOFOLLOW` + regular-file check, verify `ready.pid` belongs to this home's Parachute server, and confirm the target `/health` body is vault-shaped before trusting it.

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
