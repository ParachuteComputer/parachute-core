import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { readCloudflaredState, writeCloudflaredState } from "../cloudflare/state.ts";
import { doctor } from "../commands/doctor.ts";
import {
  defaultCloudflaredSpawner,
  exposeCloudflareOff,
  exposeCloudflareUp,
} from "../commands/expose-cloudflare.ts";
import { init } from "../commands/init.ts";
import { logs } from "../commands/lifecycle.ts";
import { cutoverToSupervised } from "../commands/migrate-cutover.ts";
import {
  followFilesNoFollow,
  readProcessStartTime,
  writeFileAtomicNoFollow,
} from "../fs-trust.ts";
import { stopHub, writeHubPort } from "../hub-control.ts";
import { readOperatorTokenFile, readOperatorTokenJti } from "../operator-token.ts";
import {
  clearPid,
  ensureLogPath,
  pidPath,
  processState,
  readPid,
  readPidRecord,
  writePid,
} from "../process-state.ts";
import { ensurePushLoopbackSecret, pushLoopbackKeyPath } from "../push-loopback.ts";
import { writeManifest } from "../services-manifest.ts";
import {
  collectSameBoxVaultOrigins,
  notifyLocalVaultsOfRevocation,
} from "../vault-revocation-push.ts";

function makeDir(prefix = "pcli-fst-"): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function spawnSleeper(env: Record<string, string | undefined> = {}): {
  pid: number;
  startTime: string | undefined;
  alive: () => boolean;
  stop: () => void;
} {
  const proc = Bun.spawn(["sleep", "30"], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
    env: { ...process.env, ...env },
  });
  return {
    pid: proc.pid,
    startTime: readProcessStartTime(proc.pid),
    alive: () => proc.exitCode === null,
    stop: () => {
      try {
        proc.kill("SIGKILL");
      } catch {}
    },
  };
}

describe("AUDIT-fs-trust High findings (hub)", () => {
  test("#1 & R4 stopHub enforces (pid, startTime), refuses legacy/unrecorded pids unless --force-pid matches, and re-checks before SIGKILL", async () => {
    const h = makeDir();
    const child = spawnSleeper({ PARACHUTE_HOME: "/some/other/home" });
    try {
      // Legacy plain-integer pidfile (no startTime) -> refused with plain message naming pid, command, and --force-pid.
      mkdirSync(join(h.dir, "hub", "run"), { recursive: true });
      writeFileSync(pidPath("hub", h.dir), `${child.pid}\n`);
      const signals: Array<{ pid: number; sig: unknown }> = [];
      const out: string[] = [];
      const stoppedLegacy = await stopHub({
        configDir: h.dir,
        alive: (p) => p === child.pid,
        kill: (pid, sig) => signals.push({ pid, sig }),
        pidOnPort: () => undefined,
        readCommand: () => "sleep 30",
        sleep: async () => {},
        now: () => 0,
        log: (l) => out.push(l),
      });
      expect(stoppedLegacy).toBe(false);
      expect(signals).toEqual([]);
      expect(out.join("\n")).toContain(String(child.pid));
      expect(out.join("\n")).toContain("sleep 30");
      expect(out.join("\n")).toContain(`--force-pid ${child.pid}`);
      expect(child.alive()).toBe(true);

      // Mismatched startTime -> refused even when forcePid matches (proves PID reuse).
      out.length = 0;
      writePid("hub", child.pid, h.dir, "wrong-start");
      const stoppedMismatch = await stopHub({
        configDir: h.dir,
        alive: (p) => p === child.pid,
        kill: (pid, sig) => signals.push({ pid, sig }),
        pidOnPort: () => undefined,
        forcePid: child.pid,
        readCommand: () => "sleep 30",
        sleep: async () => {},
        now: () => 0,
        log: (l) => out.push(l),
      });
      expect(stoppedMismatch).toBe(false);
      expect(signals).toEqual([]);
      expect(out.join("\n")).toContain("start time does not match");

      // Matching (pid, startTime) sends SIGTERM; if live startTime changes before SIGKILL, skips SIGKILL.
      let t = 0;
      let reads = 0;
      writePid("hub", child.pid, h.dir, "st-1");
      const skippedKill = await stopHub({
        configDir: h.dir,
        alive: (p) => p === child.pid,
        kill: (pid, sig) => signals.push({ pid, sig }),
        readStartTime: () => (++reads === 1 ? "st-1" : "st-2"),
        pidOnPort: () => undefined,
        sleep: async () => {
          t += 1000;
        },
        now: () => t,
        killWaitMs: 100,
      });
      expect(skippedKill).toBe(false);
      expect(signals).toEqual([{ pid: child.pid, sig: "SIGTERM" }]);

      // Port-lookup orphan with no forcePid -> refused with plain message; matching forcePid stops it.
      signals.length = 0;
      out.length = 0;
      rmSync(pidPath("hub", h.dir), { force: true });
      const stoppedOrphan = await stopHub({
        configDir: h.dir,
        alive: (p) => p === child.pid,
        kill: (pid, sig) => signals.push({ pid, sig }),
        pidOnPort: () => child.pid,
        readCommand: () => "other-server --port 1939",
        sleep: async () => {},
        now: () => 0,
        log: (l) => out.push(l),
      });
      expect(stoppedOrphan).toBe(false);
      expect(signals).toEqual([]);
      expect(out.join("\n")).toContain("other-server --port 1939");
      expect(out.join("\n")).toContain(`--force-pid ${child.pid}`);

      let orphanAlive = true;
      const forcedOrphan = await stopHub({
        configDir: h.dir,
        alive: (p) => p === child.pid && orphanAlive,
        kill: (pid, sig) => {
          signals.push({ pid, sig });
          orphanAlive = false;
        },
        pidOnPort: () => child.pid,
        forcePid: child.pid,
        sleep: async () => {},
        now: () => 0,
      });
      expect(forcedOrphan).toBe(true);
      expect(signals).toEqual([{ pid: child.pid, sig: "SIGTERM" }]);
      expect(child.alive()).toBe(true);
    } finally {
      child.stop();
      h.cleanup();
    }
  });

  test("#2, #3 & R4 migrate-cutover refuses legacy pidfiles and unrecorded port orphans unless --force-pid matches, and re-checks startTime before SIGKILL", async () => {
    const h = makeDir();
    const child = spawnSleeper({ PARACHUTE_HOME: "/unrelated/home" });
    try {
      const manifestPath = join(h.dir, "services.json");
      writeManifest(
        {
          services: [
            { name: "parachute-vault", port: 29400, paths: ["/vault"], health: "/health", version: "0.9.1" },
          ],
        },
        manifestPath,
      );
      // Legacy plain-integer module pidfile (no startTime) + unrecorded hub port orphan.
      mkdirSync(join(h.dir, "vault", "run"), { recursive: true });
      writeFileSync(pidPath("vault", h.dir), `${child.pid}\n`);
      const kills: Array<{ pid: number; sig: unknown }> = [];
      const logsOut: string[] = [];
      const res = await cutoverToSupervised({
        configDir: h.dir,
        manifestPath,
        port: 29390,
        log: (l) => logsOut.push(l),
        pollMs: 0,
        timeoutMs: 0,
        deps: {
          alive: (p) => p === child.pid,
          kill: (pid, sig) => kills.push({ pid, sig }),
          pidOnPort: (port) => (port === 29390 ? child.pid : undefined),
          ownerOfPid: (p) => (p === child.pid ? "sleep 30" : undefined),
          portListening: async (port) => port === 29390,
          stopHub: async () => false,
          isHubUnitInstalled: () => false,
          probeHealth: async () => false,
          sleep: async () => {},
          writeUnitWithoutStarting: () => ({ written: true, outcome: "installed", messages: [] }),
          installAndStartHubUnit: async () => ({
            outcome: "started",
            port: 29390,
            install: { outcome: "installed", kind: "systemd-user", messages: [] },
            messages: [],
          }),
          disableStaleModuleUnits: () => ({ actions: [] }),
        },
      });
      expect(res.outcome).toBe("port-stuck");
      expect(kills).toEqual([]);
      expect(logsOut.join("\n")).toContain(`--force-pid ${child.pid}`);
      expect(logsOut.join("\n")).toContain("sleep 30");
      expect(child.alive()).toBe(true);

      // Matching startTime on SIGTERM, changed startTime before SIGKILL -> skips SIGKILL.
      writePid("vault", child.pid, h.dir, "st-a");
      let reads = 0;
      let startedChanged = false;
      const resChanged = await cutoverToSupervised({
        configDir: h.dir,
        manifestPath,
        port: 29390,
        log: () => {},
        pollMs: 0,
        timeoutMs: 0,
        deps: {
          alive: (p) => p === child.pid,
          kill: (pid, sig) => kills.push({ pid, sig }),
          readStartTime: () => (++reads === 1 ? "st-a" : "st-b"),
          pidOnPort: () => undefined,
          ownerOfPid: () => undefined,
          portListening: async () => false,
          stopHub: async () => false,
          isHubUnitInstalled: () => false,
          probeHealth: async () => startedChanged,
          sleep: async () => {},
          writeUnitWithoutStarting: () => ({ written: true, outcome: "installed", messages: [] }),
          installAndStartHubUnit: async () => {
            startedChanged = true;
            return {
              outcome: "started",
              port: 29390,
              install: { outcome: "installed", kind: "systemd-user", messages: [] },
              messages: [],
            };
          },
          disableStaleModuleUnits: () => ({ actions: [] }),
        },
      });
      expect(resChanged.outcome).toBe("migrated");
      expect(kills).toEqual([{ pid: child.pid, sig: "SIGTERM" }]);

      // Explicit forcePid authorizes stopping that exact unrecorded PID.
      kills.length = 0;
      rmSync(pidPath("vault", h.dir), { force: true });
      let orphanAlive = true;
      let startedForced = false;
      const resForced = await cutoverToSupervised({
        configDir: h.dir,
        manifestPath,
        port: 29390,
        forcePid: child.pid,
        log: () => {},
        pollMs: 0,
        timeoutMs: 0,
        deps: {
          alive: (p) => p === child.pid && orphanAlive,
          kill: (pid, sig) => {
            kills.push({ pid, sig });
            orphanAlive = false;
          },
          pidOnPort: (port) => (port === 29390 ? child.pid : undefined),
          ownerOfPid: () => "sleep 30",
          portListening: async (port) => port === 29390 && orphanAlive,
          stopHub: async () => false,
          isHubUnitInstalled: () => false,
          probeHealth: async () => startedForced,
          sleep: async () => {},
          writeUnitWithoutStarting: () => ({ written: true, outcome: "installed", messages: [] }),
          installAndStartHubUnit: async () => {
            startedForced = true;
            return {
              outcome: "started",
              port: 29390,
              install: { outcome: "installed", kind: "systemd-user", messages: [] },
              messages: [],
            };
          },
          disableStaleModuleUnits: () => ({ actions: [] }),
        },
      });
      expect(resForced.outcome).toBe("migrated");
      expect(kills).toEqual([{ pid: child.pid, sig: "SIGTERM" }]);

      // CLI rejects invalid --force-pid values cleanly.
      const hubCli = resolve(import.meta.dir, "..", "cli.ts");
      for (const badArgs of [
        ["migrate", "--to-supervised", "--force-pid", "abc"],
        ["migrate", "--to-supervised", "--force-pid", "1"],
        ["migrate", "--to-supervised", "--force-pid"],
      ]) {
        const proc = Bun.spawn(["bun", hubCli, ...badArgs], { stdout: "pipe", stderr: "pipe" });
        expect(await proc.exited).not.toBe(0);
      }
    } finally {
      child.stop();
      h.cleanup();
    }
  });

  test("#4 & R4 Codex-N4: vault-revocation-push checks (pid, startTime), refuses symlinks/wildcards/redirects, and posts to exact recorded origin", async () => {
    const h = makeDir();
    let hitTarget = false;
    const targetSrv = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch() {
        hitTarget = true;
        return Response.json({ ok: true });
      },
    });
    let redirectSrv: ReturnType<typeof Bun.serve> | undefined;
    const selfStart = readProcessStartTime(process.pid) ?? "live-start";
    try {
      mkdirSync(join(h.dir, "run"), { recursive: true });
      const outside = join(h.dir, "outside-ready.json");
      writeFileSync(outside, JSON.stringify({ pid: process.pid, startTime: selfStart, vault_listen: "127.0.0.1:29401" }));
      symlinkSync(outside, join(h.dir, "run", "ready.json"));
      expect(collectSameBoxVaultOrigins({ configDir: h.dir })).toEqual([]);

      rmSync(join(h.dir, "run", "ready.json"));
      // Missing startTime -> refused.
      writeFileSync(
        join(h.dir, "run", "ready.json"),
        JSON.stringify({ pid: process.pid, vault_listen: "127.0.0.1:29402" }),
      );
      expect(collectSameBoxVaultOrigins({ configDir: h.dir })).toEqual([]);

      // Mismatched startTime -> refused.
      writeFileSync(
        join(h.dir, "run", "ready.json"),
        JSON.stringify({ pid: process.pid, startTime: "wrong", vault_listen: "127.0.0.1:29402" }),
      );
      expect(collectSameBoxVaultOrigins({ configDir: h.dir })).toEqual([]);

      // Wildcard / non-loopback -> refused.
      for (const bad of ["0.0.0.0:29402", "[::]:29402", "http://example.com:29403"]) {
        writeFileSync(
          join(h.dir, "run", "ready.json"),
          JSON.stringify({ pid: process.pid, startTime: selfStart, vault_listen: bad }),
        );
        expect(collectSameBoxVaultOrigins({ configDir: h.dir })).toEqual([]);
      }

      // Exact recorded [::1] and 127.0.0.2 addresses are preserved and targeted verbatim (Codex N4).
      writeFileSync(
        join(h.dir, "run", "ready.json"),
        JSON.stringify({ pid: process.pid, startTime: selfStart, vault_listen: "[::1]:29404" }),
      );
      const originsV6 = collectSameBoxVaultOrigins({ configDir: h.dir });
      expect(originsV6).toEqual(["http://[::1]:29404"]);

      const postedUrls: string[] = [];
      await notifyLocalVaultsOfRevocation({
        jtis: ["j1"],
        origins: originsV6,
        getBearer: async () => "secret-push-bearer",
        fetchImpl: (async (url: string) => {
          postedUrls.push(url);
          return Response.json({ ok: true });
        }) as unknown as typeof fetch,
      });
      expect(postedUrls).toEqual(["http://[::1]:29404/internal/revocations"]);

      writeFileSync(
        join(h.dir, "run", "ready.json"),
        JSON.stringify({ pid: process.pid, startTime: selfStart, vault_listen: "127.0.0.2:29405" }),
      );
      const originsAltLoop = collectSameBoxVaultOrigins({ configDir: h.dir });
      expect(originsAltLoop).toEqual(["http://127.0.0.2:29405"]);

      postedUrls.length = 0;
      await notifyLocalVaultsOfRevocation({
        jtis: ["j1"],
        origins: originsAltLoop,
        getBearer: async () => "secret-push-bearer",
        fetchImpl: (async (url: string) => {
          postedUrls.push(url);
          return Response.json({ ok: true });
        }) as unknown as typeof fetch,
      });
      expect(postedUrls).toEqual(["http://127.0.0.2:29405/internal/revocations"]);

      redirectSrv = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch() {
          return new Response(null, {
            status: 302,
            headers: { location: `http://127.0.0.1:${targetSrv.port}/internal/revocations` },
          });
        },
      });
      await notifyLocalVaultsOfRevocation({
        jtis: ["j1"],
        origins: [`http://127.0.0.1:${redirectSrv.port}`],
        getBearer: async () => "secret-push-bearer",
      });
      expect(hitTarget).toBe(false);
    } finally {
      redirectSrv?.stop(true);
      targetSrv.stop(true);
      h.cleanup();
    }
  });

  test("#5 & R4 cloudflared state refuses symlink, records startTime on spawn, and refuses unrecorded/mismatched pids unless --force-pid matches", async () => {
    const h = makeDir();
    const child = spawnSleeper();
    try {
      const outside = join(h.dir, "outside-state.json");
      const uuid = "11111111-1111-1111-1111-111111111111";
      const cfgPath = join(h.dir, "cf", "config.yml");
      const statePath = join(h.dir, "cloudflared-state.json");
      writeCloudflaredState(
        {
          version: 2,
          tunnels: {
            "parachute-test-example-com": {
              pid: child.pid,
              tunnelUuid: uuid,
              tunnelName: "parachute-test-example-com",
              hostname: "test.example.com",
              startedAt: "2026-01-01T00:00:00.000Z",
              configPath: cfgPath,
            },
          },
        },
        outside,
      );
      symlinkSync(outside, statePath);
      expect(() => readCloudflaredState(statePath)).toThrow();

      // Legacy state record (no startTime) -> off refuses to signal and prints --force-pid hint.
      rmSync(statePath);
      writeCloudflaredState(
        {
          version: 2,
          tunnels: {
            "parachute-test-example-com": {
              pid: child.pid,
              tunnelUuid: uuid,
              tunnelName: "parachute-test-example-com",
              hostname: "test.example.com",
              startedAt: "2026-01-01T00:00:00.000Z",
              configPath: cfgPath,
            },
          },
        },
        statePath,
      );
      const killed: number[] = [];
      const offLogs: string[] = [];
      await exposeCloudflareOff({
        statePath,
        exposeStatePath: join(h.dir, "expose-state.json"),
        configDir: h.dir,
        manifestPath: join(h.dir, "services.json"),
        alive: (p) => p === child.pid,
        kill: (p) => killed.push(p),
        readCommand: () => "sleep 30",
        connectorPids: () => [child.pid],
        removeService: () => ({ removed: false, messages: [] }),
        log: (l) => offLogs.push(l),
      });
      expect(killed).toEqual([]);
      expect(offLogs.join("\n")).toContain(`--force-pid ${child.pid}`);
      expect(offLogs.join("\n")).toContain("sleep 30");

      // Up-path refuses to replace a live legacy prior record (keeps state, returns 1).
      const cfHome = join(h.dir, "cloudflared");
      mkdirSync(cfHome, { recursive: true });
      writeFileSync(join(cfHome, "cert.pem"), "---");
      writeFileSync(join(cfHome, `${uuid}.json`), "{}");
      writeManifest({ services: [] }, join(h.dir, "services.json"));
      writeHubPort(19999, h.dir);
      const makeRunner = () => {
        const runnerResults = [
          { code: 0, stdout: "cloudflared 2024.1.0\n", stderr: "" },
          { code: 0, stdout: JSON.stringify([{ id: uuid, name: "parachute-test-example-com" }]), stderr: "" },
          { code: 0, stdout: "", stderr: "" },
        ];
        let ri = 0;
        return async () => runnerResults[ri++] ?? { code: 0, stdout: "", stderr: "" };
      };
      const refusedUp = await exposeCloudflareUp("test.example.com", {
        runner: makeRunner(),
        spawner: { spawn: () => 55555 },
        alive: (p) => p === child.pid,
        readStartTime: (p) => (p === 55555 ? "spawned-start-55555" : child.startTime),
        kill: (p) => killed.push(p),
        connectorPids: () => [child.pid],
        log: () => {},
        manifestPath: join(h.dir, "services.json"),
        statePath,
        exposeStatePath: join(h.dir, "expose-state.json"),
        configPath: cfgPath,
        logPath: join(h.dir, "cf", "cloudflared.log"),
        cloudflaredHome: cfHome,
        configDir: h.dir,
        skipHub: true,
      });
      expect(refusedUp).toBe(1);
      expect(killed).toEqual([]);
      expect(child.alive()).toBe(true);
      expect(readCloudflaredState(statePath)?.tunnels["parachute-test-example-com"]?.pid).toBe(child.pid);

      // With no prior record, up-path records startTime for newly spawned connector and refuses unrecorded orphan PIDs.
      rmSync(statePath);
      await exposeCloudflareUp("test.example.com", {
        runner: makeRunner(),
        spawner: { spawn: () => 55555 },
        alive: (p) => p === child.pid,
        readStartTime: (p) => (p === 55555 ? "spawned-start-55555" : child.startTime),
        kill: (p) => killed.push(p),
        connectorPids: () => [child.pid],
        log: () => {},
        manifestPath: join(h.dir, "services.json"),
        statePath,
        exposeStatePath: join(h.dir, "expose-state.json"),
        configPath: cfgPath,
        logPath: join(h.dir, "cf", "cloudflared.log"),
        cloudflaredHome: cfHome,
        configDir: h.dir,
        skipHub: true,
      });
      expect(killed).toEqual([]);
      expect(child.alive()).toBe(true);
      const saved = readCloudflaredState(statePath)?.tunnels["parachute-test-example-com"];
      expect(saved?.pid).toBe(55555);
      expect(saved?.startTime).toBe("spawned-start-55555");

      // Matching (pid, startTime) on off DOES signal 55555; mismatched startTime refuses.
      await exposeCloudflareOff({
        statePath,
        exposeStatePath: join(h.dir, "expose-state.json"),
        configDir: h.dir,
        manifestPath: join(h.dir, "services.json"),
        alive: (p) => p === 55555,
        readStartTime: () => "wrong-start",
        kill: (p) => killed.push(p),
        connectorPids: () => [],
        removeService: () => ({ removed: false, messages: [] }),
        log: () => {},
      });
      expect(killed).toEqual([]);

      writeCloudflaredState({ version: 2, tunnels: { "parachute-test-example-com": saved! } }, statePath);
      await exposeCloudflareOff({
        statePath,
        exposeStatePath: join(h.dir, "expose-state.json"),
        configDir: h.dir,
        manifestPath: join(h.dir, "services.json"),
        alive: (p) => p === 55555,
        readStartTime: (p) => (p === 55555 ? "spawned-start-55555" : undefined),
        kill: (p) => killed.push(p),
        connectorPids: () => [],
        removeService: () => ({ removed: false, messages: [] }),
        log: () => {},
      });
      expect(killed).toEqual([55555]);
    } finally {
      child.stop();
      h.cleanup();
    }
  });

  test("#7 lifecycle logs refuses symlinked logs and strips terminal escape sequences", async () => {
    const h = makeDir();
    try {
      const manifestPath = join(h.dir, "services.json");
      writeManifest(
        {
          services: [
            { name: "parachute-vault", port: 29404, paths: ["/vault"], health: "/health", version: "0.9.1" },
          ],
        },
        manifestPath,
      );
      const secret = join(h.dir, "outside-secret.txt");
      writeFileSync(secret, "TOP-SECRET\n");
      const hubLog = ensureLogPath("hub", h.dir);
      symlinkSync(secret, hubLog);

      const out: string[] = [];
      const code = await logs("hub", {
        configDir: h.dir,
        manifestPath,
        log: (l) => out.push(l),
      });
      expect(code).not.toBe(0);
      expect(out.join("\n")).not.toContain("TOP-SECRET");

      rmSync(hubLog);
      writeFileSync(hubLog, "[vault] hello \x1b[31mred\x1b[0m \x1b]52;c;ZXZpbA==\x07world\n");
      const cleanOut: string[] = [];
      const cleanCode = await logs("vault", {
        configDir: h.dir,
        manifestPath,
        log: (l) => cleanOut.push(l),
      });
      expect(cleanCode).toBe(0);
      expect(cleanOut).toEqual(["hello red world"]);
      expect(cleanOut.join("\n")).not.toContain("\x1b");
    } finally {
      h.cleanup();
    }
  });

  test("#10 init bootstrap token fetch refuses 302 redirect, 201, and non-JSON content-type", async () => {
    const target = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch() {
        return Response.json({ bootstrapToken: "redirected-evil-token" });
      },
    });
    const fakeRedirect = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch() {
        return new Response(null, {
          status: 302,
          headers: { location: `http://127.0.0.1:${target.port}/admin/setup` },
        });
      },
    });
    const fake201 = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch() {
        return Response.json({ bootstrapToken: "status-201-token" }, { status: 201 });
      },
    });
    const fakeText = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch() {
        return new Response(JSON.stringify({ bootstrapToken: "plain-text-token" }), {
          status: 200,
          headers: { "content-type": "text/plain" },
        });
      },
    });
    const h = makeDir();
    try {
      const manifestPath = join(h.dir, "services.json");
      writeManifest({ services: [] }, manifestPath);
      for (const [port, forbidden] of [
        [fakeRedirect.port as number, "redirected-evil-token"],
        [fake201.port as number, "status-201-token"],
        [fakeText.port as number, "plain-text-token"],
      ] as const) {
        writeHubPort(port, h.dir);
        const lines: string[] = [];
        await init({
          configDir: h.dir,
          manifestPath,
          alive: () => false,
          ensureHub: async () => ({ pid: 0, port, started: false }),
          ensureHubVersion: async () => ({ outcome: "match", installedVersion: "test", messages: [] }),
          installVaultModuleImpl: async () => 0,
          installAppModuleImpl: async () => 0,
          readExposeStateFn: () => ({
            version: 1,
            layer: "public",
            mode: "subdomain",
            canonicalFqdn: "box.example.com",
            port: 443,
            funnel: false,
            entries: [],
            hubOrigin: "https://box.example.com",
          }),
          isTty: false,
          platform: "linux",
          log: (l) => lines.push(l),
        });
        expect(lines.join("\n")).not.toContain(forbidden);
      }
    } finally {
      target.stop(true);
      fakeRedirect.stop(true);
      fake201.stop(true);
      fakeText.stop(true);
      h.cleanup();
    }
  });

  test("#11 defaultCloudflaredSpawner refuses to append through a symlinked log file", () => {
    const h = makeDir();
    try {
      const victim = join(h.dir, "victim.txt");
      writeFileSync(victim, "ORIGINAL\n");
      const logFile = join(h.dir, "cloudflared.log");
      symlinkSync(victim, logFile);
      expect(() => defaultCloudflaredSpawner.spawn(["true"], logFile)).toThrow();
      expect(readFileSync(victim, "utf8")).toBe("ORIGINAL\n");
    } finally {
      h.cleanup();
    }
  });

  test("#12 & R4 process-state writes {pid, startTime}, reads legacy plain pidfiles, and refuses symlinks", () => {
    const h = makeDir();
    try {
      const realPidFile = join(h.dir, "real.pid");
      writeFileSync(realPidFile, `${process.pid}\n`);
      const p = pidPath("hub", h.dir);
      mkdirSync(join(h.dir, "hub", "run"), { recursive: true });
      symlinkSync(realPidFile, p);

      expect(readPid("hub", h.dir)).toBeUndefined();
      expect(readPidRecord("hub", h.dir)).toBeUndefined();
      expect(processState("hub", h.dir, () => true).status).toBe("unknown");

      // writePid replaces via atomic temp+rename rather than overwriting the symlink target.
      writePid("hub", process.pid, h.dir);
      expect(readFileSync(realPidFile, "utf8")).toBe(`${process.pid}\n`);
      const rec = readPidRecord("hub", h.dir);
      expect(rec?.pid).toBe(process.pid);
      if (process.platform === "linux") {
        expect(rec?.startTime).toBe(readProcessStartTime(process.pid));
      }
      expect(readPid("hub", h.dir)).toBe(process.pid);
      expect(existsSync(p)).toBe(true);

      // Legacy plain integer pidfile still reads pid with undefined startTime.
      writeFileSync(p, "4242\n");
      expect(readPidRecord("hub", h.dir)).toEqual({ pid: 4242 });
      expect(readPid("hub", h.dir)).toBe(4242);
    } finally {
      h.cleanup();
    }
  });

  test("#13 hub operator.token readers refuse symlinks", async () => {
    const h = makeDir();
    try {
      const outside = join(h.dir, "outside.token");
      const payload = Buffer.from(JSON.stringify({ iss: "http://127.0.0.1:1939", jti: "jti-123" })).toString("base64url");
      const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
      writeFileSync(outside, `${header}.${payload}.\n`);
      chmodSync(outside, 0o600);
      symlinkSync(outside, join(h.dir, "operator.token"));

      expect(readOperatorTokenJti(h.dir)).toBeNull();
      await expect(readOperatorTokenFile(h.dir)).rejects.toThrow();

      const out: string[] = [];
      await doctor({
        configDir: h.dir,
        manifestPath: join(h.dir, "services.json"),
        print: (l: string) => out.push(l),
        deps: {
          probeHubHealth: async () => false,
          probeModuleHealth: async () => false,
          probePublicHealth: async () => false,
          queryHubUnitState: () => ({ state: "inactive" }),
          which: () => null,
          probeLoopbackInstance: async () => ({ reachable: false }),
        },
      });
      expect(out.join("\n")).toContain("refusing to read operator.token");
      expect(out.join("\n")).not.toContain("jti-123");
      expect(out.join("\n")).not.toContain("operator.token issuer (http://127.0.0.1:1939) matches");
    } finally {
      h.cleanup();
    }
  });

  test("#14 ensurePushLoopbackSecret refuses symlinked push-loopback.key", () => {
    const h = makeDir();
    try {
      const key = Buffer.alloc(32, 7).toString("base64url");
      const outside = join(h.dir, "outside.key");
      writeFileSync(outside, `${key}\n`);
      const target = pushLoopbackKeyPath(h.dir);
      symlinkSync(outside, target);
      expect(() => ensurePushLoopbackSecret(target)).toThrow();
    } finally {
      h.cleanup();
    }
  });

  test("N4 writePid and writeFileAtomicNoFollow refuse symlinked parent or intermediate directories", () => {
    const h = makeDir("pcli-n4-");
    const outside = makeDir("pcli-n4-out-");
    try {
      const victim = join(outside.dir, "hub.pid");
      writeFileSync(victim, "KEEP-ME\n");

      mkdirSync(join(h.dir, "hub"), { recursive: true });
      symlinkSync(outside.dir, join(h.dir, "hub", "run"));
      expect(() => writePid("hub", 12345, h.dir)).toThrow();
      expect(readFileSync(victim, "utf8")).toBe("KEEP-ME\n");

      symlinkSync(outside.dir, join(h.dir, "svc"));
      expect(() => writePid("svc", 12345, h.dir)).toThrow();
      expect(existsSync(join(outside.dir, "run", "svc.pid"))).toBe(false);

      const directTarget = join(h.dir, "hub", "run", "hub.pid");
      expect(() => writeFileAtomicNoFollow(directTarget, "evil\n", 0o600)).toThrow();
      expect(readFileSync(victim, "utf8")).toBe("KEEP-ME\n");
    } finally {
      outside.cleanup();
      h.cleanup();
    }
  });

  test("N5 openAppendRegularNoFollow refuses a FIFO without blocking", async () => {
    const h = makeDir("pcli-n5-");
    try {
      const fifo = join(h.dir, "cloudflared.log");
      const mk = Bun.spawnSync(["mkfifo", fifo]);
      expect(mk.exitCode).toBe(0);

      const fsTrustPath = resolve(import.meta.dir, "..", "fs-trust.ts");
      const proc = Bun.spawn(
        [
          "bun",
          "-e",
          `import { openAppendRegularNoFollow } from ${JSON.stringify(fsTrustPath)};
           try { openAppendRegularNoFollow(${JSON.stringify(fifo)}, 0o600); console.log("OPENED"); }
           catch (e) { console.log("THREW:" + (e && e.code ? e.code : String(e))); }`,
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        try {
          proc.kill("SIGKILL");
        } catch {}
      }, 1500);
      await proc.exited;
      clearTimeout(timer);
      const out = await new Response(proc.stdout).text();
      expect(timedOut).toBe(false);
      expect(out.trim()).toMatch(/^THREW:(ENXIO|ENOTFILE)$/);
    } finally {
      h.cleanup();
    }
  });

  test("N7 followFilesNoFollow caps carry buffer for continuous bytes without newlines", async () => {
    const h = makeDir("pcli-n7-");
    try {
      const logFile = join(h.dir, "app.log");
      writeFileSync(logFile, "");
      const ac = new AbortController();
      const emitted: string[] = [];
      const done = followFilesNoFollow([logFile], {
        allowedRoot: h.dir,
        lines: 0,
        pollMs: 15,
        signal: ac.signal,
        write: (line) => emitted.push(line),
      });
      await Bun.sleep(40);
      const totalBytes = 200 * 1024;
      writeFileSync(logFile, "a".repeat(totalBytes));
      await Bun.sleep(120);
      ac.abort();
      expect(await done).toBe(0);
      expect(emitted.length).toBeGreaterThanOrEqual(3);
      for (const chunk of emitted) {
        expect(chunk.length).toBeLessThanOrEqual(64 * 1024);
      }
      expect(emitted.join("").length).toBeGreaterThanOrEqual(192 * 1024);
    } finally {
      h.cleanup();
    }
  });

  test("R3 Codex-N5: clearPid refuses symlinked hub/run directory and leaves external hub.pid untouched", () => {
    const h = makeDir("pcli-r3-xn5-");
    const outside = makeDir("pcli-r3-xn5-out-");
    try {
      const victim = join(outside.dir, "hub.pid");
      writeFileSync(victim, "99999\n");
      mkdirSync(join(h.dir, "hub"), { recursive: true });
      symlinkSync(outside.dir, join(h.dir, "hub", "run"));
      clearPid("hub", h.dir);
      expect(existsSync(victim)).toBe(true);
      expect(readFileSync(victim, "utf8")).toBe("99999\n");
    } finally {
      outside.cleanup();
      h.cleanup();
    }
  });

  test("R3 Claude-N4: parachute logs notes when hub log search hits the 4 MB tail limit", async () => {
    const h = makeDir("pcli-r3-cn4-");
    try {
      const hubLog = ensureLogPath("hub", h.dir);
      const padding = "[other] " + "x".repeat(120) + "\n";
      const repeats = Math.ceil((4.2 * 1024 * 1024) / padding.length);
      writeFileSync(hubLog, "[vault] early line\n" + padding.repeat(repeats));
      const lines: string[] = [];
      const code = await logs("vault", {
        configDir: h.dir,
        manifestPath: join(h.dir, "services.json"),
        log: (l) => lines.push(l),
        alive: () => false,
      });
      expect(code).toBe(0);
      const out = lines.join("\n");
      expect(out).toMatch(/last 4 MB|50000 lines|50,000 lines/i);
    } finally {
      h.cleanup();
    }
  });

  test("R3 Claude-N5: followFilesNoFollow keeps separate UTF-8 decoders per file", async () => {
    const h = makeDir("pcli-r3-cn5-");
    try {
      const a = join(h.dir, "a.log");
      const b = join(h.dir, "b.log");
      writeFileSync(a, "");
      writeFileSync(b, "");
      const ac = new AbortController();
      const emitted: string[] = [];
      const done = followFilesNoFollow([a, b], {
        allowedRoot: h.dir,
        lines: 0,
        pollMs: 15,
        signal: ac.signal,
        write: (line) => emitted.push(line),
      });
      await Bun.sleep(40);
      const euro = Buffer.from("€", "utf8");
      const { appendFileSync } = await import("node:fs");
      appendFileSync(a, euro.subarray(0, 1));
      await Bun.sleep(40);
      appendFileSync(b, "from-b\n");
      await Bun.sleep(40);
      appendFileSync(a, Buffer.concat([euro.subarray(1), Buffer.from("\n")]));
      await Bun.sleep(60);
      ac.abort();
      expect(await done).toBe(0);
      expect(emitted).toEqual(["from-b", "€"]);
    } finally {
      h.cleanup();
    }
  });

  test("N2 exposeCloudflareOff keeps state, expose-state, and service on record or orphan refusal and exits 1", async () => {
    const h = makeDir("pcli-r5-n2-");
    const child = spawnSleeper();
    try {
      const uuid = "22222222-2222-2222-2222-222222222222";
      const tunnelName = "parachute-n2-example-com";
      const statePath = join(h.dir, "cloudflared-state.json");
      const exposeStatePath = join(h.dir, "expose-state.json");
      const cfgPath = join(h.dir, "cf", "config.yml");
      const seedExpose = () =>
        writeFileSync(
          exposeStatePath,
          JSON.stringify({
            version: 1,
            layer: "public",
            mode: "subdomain",
            canonicalFqdn: "n2.example.com",
            port: 29391,
            funnel: false,
            entries: [],
            hubOrigin: "https://n2.example.com",
          }),
        );

      // 1. Legacy record without startTime -> refuses, keeps record & expose-state, skips removeService, exits 1.
      writeCloudflaredState(
        {
          version: 2,
          tunnels: {
            [tunnelName]: {
              pid: child.pid,
              tunnelUuid: uuid,
              tunnelName,
              hostname: "n2.example.com",
              startedAt: "2026-01-01T00:00:00.000Z",
              configPath: cfgPath,
            },
          },
        },
        statePath,
      );
      seedExpose();
      const killed: number[] = [];
      const removed: string[] = [];
      const logsOut: string[] = [];
      const code1 = await exposeCloudflareOff({
        statePath,
        exposeStatePath,
        configDir: h.dir,
        manifestPath: join(h.dir, "services.json"),
        alive: (p) => p === child.pid,
        kill: (p) => killed.push(p),
        readCommand: () => "sleep 30",
        connectorPids: () => [],
        removeService: (a) => {
          removed.push(a.tunnelName);
          return { removed: false, messages: [] };
        },
        log: (l) => logsOut.push(l),
      });
      expect(code1).toBe(1);
      expect(killed).toEqual([]);
      expect(removed).toEqual([]);
      expect(logsOut.join("\n")).not.toContain("no longer reachable");
      expect(logsOut.join("\n")).toContain(`--tunnel-name ${tunnelName} --force-pid ${child.pid}`);
      expect(readCloudflaredState(statePath)?.tunnels[tunnelName]?.pid).toBe(child.pid);
      expect(existsSync(exposeStatePath)).toBe(true);

      // 2. Retry with --force-pid succeeds now because the record was kept.
      const code1Retry = await exposeCloudflareOff({
        statePath,
        exposeStatePath,
        configDir: h.dir,
        manifestPath: join(h.dir, "services.json"),
        tunnelName,
        forcePid: child.pid,
        alive: (p) => p === child.pid,
        kill: (p) => killed.push(p),
        connectorPids: () => [],
        removeService: () => ({ removed: false, messages: [] }),
        log: () => {},
      });
      expect(code1Retry).toBe(0);
      expect(killed).toEqual([child.pid]);
      expect(existsSync(statePath)).toBe(false);
      expect(existsSync(exposeStatePath)).toBe(false);

      // 3. Orphan refusal after stopping recorded PID -> still keeps record & expose-state and exits 1.
      killed.length = 0;
      logsOut.length = 0;
      writeCloudflaredState(
        {
          version: 2,
          tunnels: {
            [tunnelName]: {
              pid: 55555,
              startTime: "st-55555",
              tunnelUuid: uuid,
              tunnelName,
              hostname: "n2.example.com",
              startedAt: "2026-01-01T00:00:00.000Z",
              configPath: cfgPath,
            },
          },
        },
        statePath,
      );
      seedExpose();
      const codeOrphan = await exposeCloudflareOff({
        statePath,
        exposeStatePath,
        configDir: h.dir,
        manifestPath: join(h.dir, "services.json"),
        alive: (p) => p === 55555 || p === 66666,
        readStartTime: (p) => (p === 55555 ? "st-55555" : undefined),
        kill: (p) => killed.push(p),
        readCommand: () => "cloudflared tunnel run",
        connectorPids: () => [55555, 66666],
        removeService: () => ({ removed: false, messages: [] }),
        log: (l) => logsOut.push(l),
      });
      expect(codeOrphan).toBe(1);
      expect(killed).toEqual([55555]);
      expect(logsOut.join("\n")).not.toContain("no longer reachable");
      expect(logsOut.join("\n")).toContain(`--tunnel-name ${tunnelName} --force-pid 66666`);
      expect(readCloudflaredState(statePath)?.tunnels[tunnelName]?.pid).toBe(55555);
      expect(existsSync(exposeStatePath)).toBe(true);
    } finally {
      child.stop();
      h.cleanup();
    }
  });

  test("N3 exposeCloudflareUp keeps legacy shared-tunnel record and stops migration when legacy PID lacks startTime", async () => {
    const h = makeDir("pcli-r5-n3-");
    try {
      const legacyUuid = "33333333-3333-3333-3333-333333333333";
      const newUuid = "44444444-4444-4444-4444-444444444444";
      const statePath = join(h.dir, "cloudflared-state.json");
      const exposeStatePath = join(h.dir, "expose-state.json");
      const cfgPath = join(h.dir, "cf", "config.yml");
      const cfHome = join(h.dir, "cloudflared");
      mkdirSync(cfHome, { recursive: true });
      writeFileSync(join(cfHome, "cert.pem"), "---");
      writeFileSync(join(cfHome, `${newUuid}.json`), "{}");
      writeManifest({ services: [] }, join(h.dir, "services.json"));
      writeHubPort(19998, h.dir);

      writeCloudflaredState(
        {
          version: 2,
          tunnels: {
            parachute: {
              pid: 70001,
              tunnelUuid: legacyUuid,
              tunnelName: "parachute",
              hostname: "legacy.example.com",
              startedAt: "2026-01-01T00:00:00.000Z",
              configPath: join(h.dir, "legacy", "config.yml"),
            },
          },
        },
        statePath,
      );

      const makeRunner = () => {
        const res = [
          { code: 0, stdout: "cloudflared 2024.1.0\n", stderr: "" },
          { code: 0, stdout: JSON.stringify([{ id: newUuid, name: "parachute-n3-example-com" }]), stderr: "" },
          { code: 0, stdout: "", stderr: "" },
        ];
        let i = 0;
        return async () => res[i++] ?? { code: 0, stdout: "", stderr: "" };
      };

      const killed: number[] = [];
      const removed: string[] = [];
      const spawned: string[][] = [];
      const logsOut: string[] = [];
      const code1 = await exposeCloudflareUp("n3.example.com", {
        runner: makeRunner(),
        spawner: {
          spawn: (cmd) => {
            spawned.push(cmd);
            return 70100;
          },
        },
        alive: (p) => p === 70001,
        readStartTime: (p) => (p === 70100 ? "st-70100" : undefined),
        readCommand: () => "cloudflared tunnel run",
        kill: (p) => killed.push(p),
        connectorPids: () => [],
        removeService: (a) => {
          removed.push(a.tunnelName);
          return { removed: false, messages: [] };
        },
        log: (l) => logsOut.push(l),
        manifestPath: join(h.dir, "services.json"),
        statePath,
        exposeStatePath,
        configPath: cfgPath,
        logPath: join(h.dir, "cf", "cloudflared.log"),
        cloudflaredHome: cfHome,
        configDir: h.dir,
        skipHub: true,
      });

      expect(code1).toBe(1);
      expect(killed).toEqual([]);
      expect(removed).toEqual([]);
      expect(spawned).toEqual([]);
      expect(existsSync(cfgPath)).toBe(false);
      expect(existsSync(exposeStatePath)).toBe(false);
      expect(readCloudflaredState(statePath)?.tunnels.parachute?.pid).toBe(70001);
      expect(logsOut.join("\n")).toContain("--force-pid 70001");

      // Retrying with --force-pid 70001 stops legacy, drops legacy record, and migrates.
      const code2 = await exposeCloudflareUp("n3.example.com", {
        runner: makeRunner(),
        spawner: {
          spawn: (cmd) => {
            spawned.push(cmd);
            return 70100;
          },
        },
        forcePid: 70001,
        alive: (p) => p === 70001,
        readStartTime: (p) => (p === 70100 ? "st-70100" : undefined),
        kill: (p) => killed.push(p),
        connectorPids: () => [],
        removeService: (a) => {
          removed.push(a.tunnelName);
          return { removed: false, messages: [] };
        },
        log: () => {},
        manifestPath: join(h.dir, "services.json"),
        statePath,
        exposeStatePath,
        configPath: cfgPath,
        logPath: join(h.dir, "cf", "cloudflared.log"),
        cloudflaredHome: cfHome,
        configDir: h.dir,
        skipHub: true,
      });
      expect(code2).toBe(0);
      expect(removed).toEqual(["parachute"]);
      expect(killed).toEqual([70001]);
      expect(readCloudflaredState(statePath)?.tunnels.parachute).toBeUndefined();
      expect(readCloudflaredState(statePath)?.tunnels["parachute-n3-example-com"]?.pid).toBe(70100);
    } finally {
      h.cleanup();
    }
  });

  test("N4 macOS readProcessStartTime invokes ps with LC_ALL=C and TZ=UTC", () => {
    const calls: Array<{ cmd: string; args: string[]; env: NodeJS.ProcessEnv | undefined }> = [];
    const out = readProcessStartTime(4242, {
      platform: "darwin",
      env: {
        PATH: "/usr/bin:/bin",
        LC_ALL: "fr_FR.UTF-8",
        LC_TIME: "de_DE.UTF-8",
        LANG: "de_DE.UTF-8",
        TZ: "America/Denver",
      },
      spawnSyncImpl: ((cmd: string, args: string[], opts: { env?: NodeJS.ProcessEnv }) => {
        calls.push({ cmd, args, env: opts.env });
        return { status: 0, stdout: "Thu Dec 31 20:26:08 2026\n" };
      }) as unknown as typeof import("node:child_process").spawnSync,
    });
    expect(out).toBe("Thu Dec 31 20:26:08 2026");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.cmd).toBe("ps");
    expect(calls[0]!.args).toEqual(["-o", "lstart=", "-p", "4242"]);
    expect(calls[0]!.env?.LC_ALL).toBe("C");
    expect(calls[0]!.env?.TZ).toBe("UTC");
  });

  test("N5 exposeCloudflareUp records startTime for service-managed connector so re-expose restarts it", async () => {
    const h = makeDir("pcli-r5-n5-");
    try {
      const uuid = "55555555-5555-5555-5555-555555555555";
      const tunnelName = "parachute-n5-example-com";
      const statePath = join(h.dir, "cloudflared-state.json");
      const exposeStatePath = join(h.dir, "expose-state.json");
      const cfgPath = join(h.dir, "cf", "config.yml");
      const cfHome = join(h.dir, "cloudflared");
      mkdirSync(cfHome, { recursive: true });
      writeFileSync(join(cfHome, "cert.pem"), "---");
      writeFileSync(join(cfHome, `${uuid}.json`), "{}");
      writeManifest({ services: [] }, join(h.dir, "services.json"));
      writeHubPort(19997, h.dir);

      const makeRunner = () => {
        const res = [
          { code: 0, stdout: "cloudflared 2024.1.0\n", stderr: "" },
          { code: 0, stdout: JSON.stringify([{ id: uuid, name: tunnelName }]), stderr: "" },
          { code: 0, stdout: "", stderr: "" },
        ];
        let i = 0;
        return async () => res[i++] ?? { code: 0, stdout: "", stderr: "" };
      };
      const killed: number[] = [];
      const common = {
        tunnelName,
        spawner: { spawn: () => 99999 },
        alive: (p: number) => p === 93333,
        readStartTime: (p: number) => (p === 93333 ? "st-93333" : undefined),
        readServicePid: () => 93333,
        kill: (p: number) => killed.push(p),
        connectorPids: () => [],
        installService: () => ({ outcome: "installed" as const, kind: "systemd-user" as const, servicePath: "/x.service", messages: [] }),
        log: () => {},
        manifestPath: join(h.dir, "services.json"),
        statePath,
        exposeStatePath,
        configPath: cfgPath,
        logPath: join(h.dir, "cf", "cloudflared.log"),
        cloudflaredHome: cfHome,
        configDir: h.dir,
        skipHub: true,
      };

      expect(await exposeCloudflareUp("n5a.example.com", { ...common, runner: makeRunner() })).toBe(0);
      const rec = readCloudflaredState(statePath)?.tunnels[tunnelName];
      expect(rec?.pid).toBe(93333);
      expect(rec?.startTime).toBe("st-93333");
      expect(rec?.serviceManaged).toBe(true);

      // Re-expose with same --tunnel-name and changed hostname stops the old managed connector.
      expect(await exposeCloudflareUp("n5b.example.com", { ...common, runner: makeRunner() })).toBe(0);
      expect(killed).toEqual([93333]);
    } finally {
      h.cleanup();
    }
  });

  test("N6 & N7 hub cli forwards --force-pid on auto-detect off and TTY --cloudflare without --domain, rejects on tailnet, and fixes expose --help", async () => {
    const h = makeDir("pcli-r5-n6-");
    const child = spawnSleeper();
    const emptyBin = join(h.dir, "empty-bin");
    mkdirSync(emptyBin, { recursive: true });
    try {
      const { exposeHelp } = await import("../help.ts");
      const help = exposeHelp();
      expect(help).toMatch(/The apex must be a zone on\s+your Cloudflare account\./);
      expect(help).toMatch(/--force-pid <pid>\s+authorize signalling a legacy\/orphan cloudflared PID/);

      // 1. `expose public off --force-pid <child.pid>` (auto-detects Cloudflare) forwards --force-pid.
      const statePath = join(h.dir, "cloudflared-state.json");
      writeCloudflaredState(
        {
          version: 2,
          tunnels: {
            "parachute-n6-example-com": {
              pid: child.pid,
              tunnelUuid: "66666666-6666-6666-6666-666666666666",
              tunnelName: "parachute-n6-example-com",
              hostname: "n6.example.com",
              startedAt: "2026-01-01T00:00:00.000Z",
              configPath: join(h.dir, "cf", "config.yml"),
            },
          },
        },
        statePath,
      );
      const hubCli = resolve(import.meta.dir, "..", "cli.ts");
      const offProc = Bun.spawn(
        [process.execPath, hubCli, "expose", "public", "off", "--force-pid", String(child.pid)],
        {
          env: { ...process.env, HOME: h.dir, PARACHUTE_HOME: h.dir, PATH: emptyBin },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const offCode = await offProc.exited;
      const offOut = await new Response(offProc.stdout).text();
      expect(offCode).toBe(0);
      expect(offOut).toContain("Tore down Cloudflare Tunnel");
      expect(existsSync(statePath)).toBe(false);

      // 2. `expose public --cloudflare --tunnel-name custom --force-pid 4242` (missing --domain in TTY) forwards forcePid & tunnelName.
      const interactiveMod = resolve(import.meta.dir, "..", "commands", "expose-interactive.ts");
      const probeScript = join(h.dir, "tty-probe.ts");
      writeFileSync(
        probeScript,
        `
import { mock } from "bun:test";
Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
mock.module(${JSON.stringify(interactiveMod)}, () => ({
  exposePublicInteractive: async (opts: unknown) => {
    console.log("CAPTURED:" + JSON.stringify(opts));
    return 0;
  },
}));
`,
      );
      const ttyProc = Bun.spawn(
        ["bun", "--preload", probeScript, hubCli, "expose", "public", "--cloudflare", "--tunnel-name", "custom", "--force-pid", "4242"],
        { env: { ...process.env, HOME: h.dir, PARACHUTE_HOME: h.dir }, stdout: "pipe", stderr: "pipe" },
      );
      expect(await ttyProc.exited).toBe(0);
      const ttyOut = await new Response(ttyProc.stdout).text();
      const line = ttyOut.split("\n").find((l) => l.startsWith("CAPTURED:"));
      expect(line).toBeDefined();
      const captured = JSON.parse(line!.slice("CAPTURED:".length)) as {
        cloudflareOpts?: { forcePid?: number; tunnelName?: string };
      };
      expect(captured.cloudflareOpts?.forcePid).toBe(4242);
      expect(captured.cloudflareOpts?.tunnelName).toBe("custom");

      // 3. `expose public --tailnet --force-pid 4242` rejects cleanly instead of silently dropping.
      const tailProc = Bun.spawn(
        ["bun", hubCli, "expose", "public", "--tailnet", "--force-pid", "4242"],
        { env: { ...process.env, HOME: h.dir, PARACHUTE_HOME: h.dir }, stdout: "pipe", stderr: "pipe" },
      );
      expect(await tailProc.exited).toBe(1);
      expect(await new Response(tailProc.stderr).text()).toContain("--force-pid");
    } finally {
      child.stop();
      h.cleanup();
    }
  });

  test("R6 Codex-N1 never adopts a refused orphan from connectorPids after installService; only uses verified readServicePid", async () => {
    const h = makeDir("pcli-r6-n1-");
    try {
      const uuid = "77777777-7777-7777-7777-777777777777";
      const tunnelName = "parachute-r6n1-example-com";
      const statePath = join(h.dir, "cloudflared-state.json");
      const exposeStatePath = join(h.dir, "expose-state.json");
      const cfgPath = join(h.dir, "cf", "config.yml");
      const cfHome = join(h.dir, "cloudflared");
      mkdirSync(cfHome, { recursive: true });
      writeFileSync(join(cfHome, "cert.pem"), "---");
      writeFileSync(join(cfHome, `${uuid}.json`), "{}");
      writeManifest({ services: [] }, join(h.dir, "services.json"));
      writeHubPort(19996, h.dir);

      const makeRunner = () => {
        const res = [
          { code: 0, stdout: "cloudflared 2024.1.0\n", stderr: "" },
          { code: 0, stdout: JSON.stringify([{ id: uuid, name: tunnelName }]), stderr: "" },
          { code: 0, stdout: "", stderr: "" },
        ];
        let i = 0;
        return async () => res[i++] ?? { code: 0, stdout: "", stderr: "" };
      };
      const installed = () => ({
        outcome: "installed" as const,
        kind: "systemd-user" as const,
        servicePath: "/x.service",
        messages: [],
      });

      // 1. Orphan 93333 refused in sweep must NOT become recorded managed pid when no readServicePid is available.
      const killed1: number[] = [];
      const code1 = await exposeCloudflareUp("r6n1.example.com", {
        tunnelName,
        runner: makeRunner(),
        spawner: { spawn: () => 99100 },
        alive: (p) => p === 93333 || p === 99100,
        readStartTime: (p) => (p === 93333 ? "st-93333" : p === 99100 ? "st-99100" : undefined),
        kill: (p) => killed1.push(p),
        connectorPids: () => [93333],
        installService: installed,
        log: () => {},
        manifestPath: join(h.dir, "services.json"),
        statePath,
        exposeStatePath,
        configPath: cfgPath,
        logPath: join(h.dir, "cf", "cloudflared.log"),
        cloudflaredHome: cfHome,
        configDir: h.dir,
        skipHub: true,
      });
      expect(code1).toBe(0);
      expect(killed1).toEqual([]);
      expect(readCloudflaredState(statePath)?.tunnels[tunnelName]?.pid).not.toBe(93333);

      // 2. Even if readServicePid echoes the refused orphan 93333, never adopt it.
      rmSync(statePath);
      const code2 = await exposeCloudflareUp("r6n1.example.com", {
        tunnelName,
        runner: makeRunner(),
        spawner: { spawn: () => 99200 },
        alive: (p) => p === 93333 || p === 99200,
        readStartTime: (p) => (p === 93333 ? "st-93333" : p === 99200 ? "st-99200" : undefined),
        kill: () => {},
        connectorPids: () => [93333],
        installService: installed,
        readServicePid: () => 93333,
        log: () => {},
        manifestPath: join(h.dir, "services.json"),
        statePath,
        exposeStatePath,
        configPath: cfgPath,
        logPath: join(h.dir, "cf", "cloudflared.log"),
        cloudflaredHome: cfHome,
        configDir: h.dir,
        skipHub: true,
      } as Parameters<typeof exposeCloudflareUp>[1]);
      expect(code2).toBe(0);
      expect(readCloudflaredState(statePath)?.tunnels[tunnelName]?.pid).toBe(99200);

      // 3. Real connectorServiceDeps query (systemd show MainPID) returns a non-refused pid 94444 whose startTime is recorded and stopped on re-expose.
      rmSync(statePath);
      const svcCalls: string[][] = [];
      const killed3: number[] = [];
      const code3 = await exposeCloudflareUp("r6n1.example.com", {
        tunnelName,
        runner: makeRunner(),
        spawner: { spawn: () => 99300 },
        alive: (p) => p === 93333 || p === 94444,
        readStartTime: (p) => (p === 93333 ? "st-93333" : p === 94444 ? "st-94444" : undefined),
        kill: (p) => killed3.push(p),
        connectorPids: () => [93333],
        connectorServiceDeps: {
          platform: "linux",
          getuid: () => 1000,
          homeDir: () => h.dir,
          userName: () => "op",
          which: () => "/usr/bin/fake",
          run: (cmd) => {
            svcCalls.push([...cmd]);
            if (cmd[0] === "systemctl" && cmd.includes("show")) {
              return { code: 0, stdout: "94444\n", stderr: "" };
            }
            return { code: 0, stdout: "", stderr: "" };
          },
          writeFile: () => {},
          removeFile: () => {},
          readFile: () => undefined,
          exists: () => false,
        },
        log: () => {},
        manifestPath: join(h.dir, "services.json"),
        statePath,
        exposeStatePath,
        configPath: cfgPath,
        logPath: join(h.dir, "cf", "cloudflared.log"),
        cloudflaredHome: cfHome,
        configDir: h.dir,
        skipHub: true,
      });
      expect(code3).toBe(0);
      expect(svcCalls.some((c) => c[0] === "systemctl" && c.includes("show") && c.includes("MainPID"))).toBe(true);
      const rec3 = readCloudflaredState(statePath)?.tunnels[tunnelName];
      expect(rec3?.pid).toBe(94444);
      expect(rec3?.startTime).toBe("st-94444");
      expect(rec3?.serviceManaged).toBe(true);

      // Re-expose stops 94444 (service-owned) and never kills refused orphan 93333.
      const code4 = await exposeCloudflareUp("r6n1b.example.com", {
        tunnelName,
        runner: makeRunner(),
        spawner: { spawn: () => 99400 },
        alive: (p) => p === 93333 || p === 94444,
        readStartTime: (p) => (p === 93333 ? "st-93333" : p === 94444 ? "st-94444" : undefined),
        kill: (p) => killed3.push(p),
        connectorPids: () => [93333],
        installService: installed,
        readServicePid: () => 94444,
        log: () => {},
        manifestPath: join(h.dir, "services.json"),
        statePath,
        exposeStatePath,
        configPath: cfgPath,
        logPath: join(h.dir, "cf", "cloudflared.log"),
        cloudflaredHome: cfHome,
        configDir: h.dir,
        skipHub: true,
      } as Parameters<typeof exposeCloudflareUp>[1]);
      expect(code4).toBe(0);
      expect(killed3).toEqual([94444]);
    } finally {
      h.cleanup();
    }
  });

  test("R6 Codex-N2 & Claude-N1 re-reads liveness and identity after removeService and treats ESRCH as stopped", async () => {
    const h = makeDir("pcli-r6-n2-");
    try {
      const uuid = "88888888-8888-8888-8888-888888888888";
      const tunnelName = "parachute-r6n2-example-com";
      const statePath = join(h.dir, "cloudflared-state.json");
      const exposeStatePath = join(h.dir, "expose-state.json");
      const cfgPath = join(h.dir, "cf", "config.yml");
      const cfHome = join(h.dir, "cloudflared");
      mkdirSync(cfHome, { recursive: true });
      writeFileSync(join(cfHome, "cert.pem"), "---");
      writeFileSync(join(cfHome, `${uuid}.json`), "{}");
      writeManifest({ services: [] }, join(h.dir, "services.json"));
      writeHubPort(19995, h.dir);

      const seedState = (name: string, pid: number, startTime?: string, serviceManaged = true) => {
        writeCloudflaredState(
          {
            version: 2,
            tunnels: {
              [name]: {
                pid,
                ...(startTime ? { startTime } : {}),
                tunnelUuid: uuid,
                tunnelName: name,
                hostname: "r6n2.example.com",
                startedAt: "2026-01-01T00:00:00.000Z",
                configPath: cfgPath,
                ...(serviceManaged ? { serviceManaged: true } : {}),
              },
            },
          },
          statePath,
        );
        writeFileSync(
          exposeStatePath,
          JSON.stringify({
            version: 1,
            layer: "public",
            mode: "subdomain",
            canonicalFqdn: "r6n2.example.com",
            port: 19995,
            funnel: false,
            entries: [],
            hubOrigin: "https://r6n2.example.com",
          }),
        );
      };

      // 1. removeService stops the PID synchronously (systemctl disable --now) -> kill is never called, exits 0, clears state.
      let alive1 = true;
      const killed1: number[] = [];
      seedState(tunnelName, 81001, "st-81001");
      const code1 = await exposeCloudflareOff({
        statePath,
        exposeStatePath,
        configDir: h.dir,
        manifestPath: join(h.dir, "services.json"),
        alive: (p) => p === 81001 && alive1,
        readStartTime: (p) => (p === 81001 && alive1 ? "st-81001" : undefined),
        kill: (p) => {
          killed1.push(p);
          const err = new Error("kill ESRCH") as NodeJS.ErrnoException;
          err.code = "ESRCH";
          throw err;
        },
        connectorPids: () => [],
        removeService: () => {
          alive1 = false;
          return { removed: true, messages: ["Removed systemd unit."] };
        },
        log: () => {},
      });
      expect(code1).toBe(0);
      expect(killed1).toEqual([]);
      expect(existsSync(statePath)).toBe(false);
      expect(existsSync(exposeStatePath)).toBe(false);

      // 2. PID dies right between alive() and kill() -> ESRCH is treated as success, exits 0, clears state.
      seedState(tunnelName, 81002, "st-81002");
      const code2 = await exposeCloudflareOff({
        statePath,
        exposeStatePath,
        configDir: h.dir,
        manifestPath: join(h.dir, "services.json"),
        alive: (p) => p === 81002,
        readStartTime: (p) => (p === 81002 ? "st-81002" : undefined),
        kill: () => {
          const err = new Error("kill ESRCH") as NodeJS.ErrnoException;
          err.code = "ESRCH";
          throw err;
        },
        connectorPids: () => [],
        removeService: () => ({ removed: true, messages: [] }),
        log: () => {},
      });
      expect(code2).toBe(0);
      expect(existsSync(statePath)).toBe(false);
      expect(existsSync(exposeStatePath)).toBe(false);

      // 3. PID is reused during removeService -> startTime changed, kill is NOT called, exits 0, clears state.
      let start3 = "st-81003-old";
      const killed3: number[] = [];
      seedState(tunnelName, 81003, "st-81003-old");
      const code3 = await exposeCloudflareOff({
        statePath,
        exposeStatePath,
        configDir: h.dir,
        manifestPath: join(h.dir, "services.json"),
        alive: (p) => p === 81003,
        readStartTime: (p) => (p === 81003 ? start3 : undefined),
        readCommand: () => "unrelated-proc",
        kill: (p) => killed3.push(p),
        connectorPids: () => [],
        removeService: () => {
          start3 = "st-81003-reused";
          return { removed: true, messages: [] };
        },
        log: () => {},
      });
      expect(code3).toBe(0);
      expect(killed3).toEqual([]);
      expect(existsSync(statePath)).toBe(false);

      // 4. Non-ESRCH kill error (EPERM) still fails with exit 1 and keeps state.
      seedState(tunnelName, 81004, "st-81004");
      const code4 = await exposeCloudflareOff({
        statePath,
        exposeStatePath,
        configDir: h.dir,
        manifestPath: join(h.dir, "services.json"),
        alive: (p) => p === 81004,
        readStartTime: (p) => (p === 81004 ? "st-81004" : undefined),
        kill: () => {
          const err = new Error("kill EPERM") as NodeJS.ErrnoException;
          err.code = "EPERM";
          throw err;
        },
        connectorPids: () => [],
        removeService: () => ({ removed: false, messages: [] }),
        log: () => {},
      });
      expect(code4).toBe(1);
      expect(readCloudflaredState(statePath)?.tunnels[tunnelName]?.pid).toBe(81004);

      // 5. Legacy migration in exposeCloudflareUp re-checks startTime after removeService and never kills a reused PID (even with --force-pid).
      let legacyStart = "st-81005-old";
      const killed5: number[] = [];
      seedState("parachute", 81005, undefined, true);
      const makeRunner = () => {
        const res = [
          { code: 0, stdout: "cloudflared 2024.1.0\n", stderr: "" },
          { code: 0, stdout: JSON.stringify([{ id: uuid, name: tunnelName }]), stderr: "" },
          { code: 0, stdout: "", stderr: "" },
        ];
        let i = 0;
        return async () => res[i++] ?? { code: 0, stdout: "", stderr: "" };
      };
      const code5 = await exposeCloudflareUp("r6n2.example.com", {
        runner: makeRunner(),
        spawner: { spawn: () => 81200 },
        forcePid: 81005,
        alive: (p) => p === 81005 || p === 81200,
        readStartTime: (p) => (p === 81005 ? legacyStart : p === 81200 ? "st-81200" : undefined),
        readCommand: () => "unrelated-proc",
        kill: (p) => killed5.push(p),
        connectorPids: () => [],
        removeService: () => {
          legacyStart = "st-81005-reused";
          return { removed: true, messages: [] };
        },
        log: () => {},
        manifestPath: join(h.dir, "services.json"),
        statePath,
        exposeStatePath,
        configPath: cfgPath,
        logPath: join(h.dir, "cf", "cloudflared.log"),
        cloudflaredHome: cfHome,
        configDir: h.dir,
        skipHub: true,
      });
      expect(code5).toBe(0);
      expect(killed5).toEqual([]);
      expect(readCloudflaredState(statePath)?.tunnels.parachute).toBeUndefined();
      expect(readCloudflaredState(statePath)?.tunnels[tunnelName]?.pid).toBe(81200);
    } finally {
      h.cleanup();
    }
  });

  test("R6 Codex-N3 & Claude-N3/N4/N5 refuses before DNS/tunnel mutations, keeps custom --tunnel-name, and breaks prior+legacy --force-pid circle", async () => {
    const h = makeDir("pcli-r6-n3-");
    try {
      const legacyUuid = "99999999-9999-9999-9999-999999999999";
      const customUuid = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
      const statePath = join(h.dir, "cloudflared-state.json");
      const exposeStatePath = join(h.dir, "expose-state.json");
      const cfgPath = join(h.dir, "cf", "config.yml");
      const cfHome = join(h.dir, "cloudflared");
      mkdirSync(cfHome, { recursive: true });
      writeFileSync(join(cfHome, "cert.pem"), "---");
      writeFileSync(join(cfHome, `${customUuid}.json`), "{}");
      writeManifest({ services: [] }, join(h.dir, "services.json"));
      writeHubPort(19994, h.dir);

      writeCloudflaredState(
        {
          version: 2,
          tunnels: {
            custom: {
              pid: 82001,
              tunnelUuid: customUuid,
              tunnelName: "custom",
              hostname: "r6n3.example.com",
              startedAt: "2026-01-01T00:00:00.000Z",
              configPath: cfgPath,
            },
            parachute: {
              pid: 82002,
              tunnelUuid: legacyUuid,
              tunnelName: "parachute",
              hostname: "legacy.example.com",
              startedAt: "2026-01-01T00:00:00.000Z",
              configPath: join(h.dir, "legacy", "config.yml"),
            },
          },
        },
        statePath,
      );

      const commands: string[][] = [];
      const logsOut: string[] = [];
      const code = await exposeCloudflareUp("r6n3.example.com", {
        tunnelName: "custom",
        runner: async (cmd) => {
          commands.push([...cmd]);
          if (cmd[1] === "--version") return { code: 0, stdout: "cloudflared 2024.1.0\n", stderr: "" };
          throw new Error(`Unexpected cloudflared mutation before refusal: ${cmd.join(" ")}`);
        },
        spawner: { spawn: () => 82100 },
        alive: (p) => p === 82001 || p === 82002,
        readStartTime: () => undefined,
        readCommand: () => "cloudflared tunnel run",
        kill: () => {},
        connectorPids: () => [],
        log: (l) => logsOut.push(l),
        manifestPath: join(h.dir, "services.json"),
        statePath,
        exposeStatePath,
        configPath: cfgPath,
        logPath: join(h.dir, "cf", "cloudflared.log"),
        cloudflaredHome: cfHome,
        configDir: h.dir,
        skipHub: true,
      });
      expect(code).toBe(1);
      // Only `cloudflared --version` ran — no tunnel list/create/delete and no route dns.
      expect(commands).toHaveLength(1);
      expect(commands[0]?.[1]).toBe("--version");
      const text = logsOut.join("\n");
      expect(text).toContain("off --tunnel-name custom --force-pid 82001");
      expect(text).toContain("off --tunnel-name parachute --force-pid 82002");

      // Single custom prior refusal preserves --tunnel-name custom in the up-path hint.
      commands.length = 0;
      logsOut.length = 0;
      const codeSingle = await exposeCloudflareUp("r6n3.example.com", {
        tunnelName: "custom",
        runner: async (cmd) => {
          commands.push([...cmd]);
          if (cmd[1] === "--version") return { code: 0, stdout: "cloudflared 2024.1.0\n", stderr: "" };
          throw new Error(`Unexpected cloudflared call: ${cmd.join(" ")}`);
        },
        forcePid: 82002,
        spawner: { spawn: () => 82100 },
        alive: (p) => p === 82001 || p === 82002,
        readStartTime: () => undefined,
        readCommand: () => "cloudflared tunnel run",
        kill: () => {},
        connectorPids: () => [],
        log: (l) => logsOut.push(l),
        manifestPath: join(h.dir, "services.json"),
        statePath,
        exposeStatePath,
        configPath: cfgPath,
        logPath: join(h.dir, "cf", "cloudflared.log"),
        cloudflaredHome: cfHome,
        configDir: h.dir,
        skipHub: true,
      });
      expect(codeSingle).toBe(1);
      expect(commands).toHaveLength(1);
      expect(logsOut.join("\n")).toContain("--domain r6n3.example.com --tunnel-name custom --force-pid 82001");
      expect(logsOut.join("\n")).toContain("off --tunnel-name custom --force-pid 82001");
    } finally {
      h.cleanup();
    }
  });

  test("R6 Claude-N2 treats mismatched startTime as stale without signalling on both off and up", async () => {
    const h = makeDir("pcli-r6-cn2-");
    try {
      const uuid = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
      const tunnelName = "parachute-r6cn2-example-com";
      const statePath = join(h.dir, "cloudflared-state.json");
      const exposeStatePath = join(h.dir, "expose-state.json");
      const cfgPath = join(h.dir, "cf", "config.yml");
      const cfHome = join(h.dir, "cloudflared");
      mkdirSync(cfHome, { recursive: true });
      writeFileSync(join(cfHome, "cert.pem"), "---");
      writeFileSync(join(cfHome, `${uuid}.json`), "{}");
      writeManifest({ services: [] }, join(h.dir, "services.json"));
      writeHubPort(19993, h.dir);

      writeCloudflaredState(
        {
          version: 2,
          tunnels: {
            [tunnelName]: {
              pid: 83001,
              startTime: "st-recorded",
              tunnelUuid: uuid,
              tunnelName,
              hostname: "r6cn2.example.com",
              startedAt: "2026-01-01T00:00:00.000Z",
              configPath: cfgPath,
            },
          },
        },
        statePath,
      );

      // 1. off treats mismatched startTime as stale without signalling (even with matching forcePid), clears state, exits 0.
      const killedOff: number[] = [];
      const codeOff = await exposeCloudflareOff({
        statePath,
        exposeStatePath,
        configDir: h.dir,
        manifestPath: join(h.dir, "services.json"),
        forcePid: 83001,
        alive: (p) => p === 83001,
        readStartTime: () => "st-reused",
        readCommand: () => "unrelated",
        kill: (p) => killedOff.push(p),
        connectorPids: () => [],
        removeService: () => ({ removed: false, messages: [] }),
        log: () => {},
      });
      expect(codeOff).toBe(0);
      expect(killedOff).toEqual([]);
      expect(existsSync(statePath)).toBe(false);

      // 2. up treats mismatched startTime as stale without signalling, replaces record, exits 0.
      writeCloudflaredState(
        {
          version: 2,
          tunnels: {
            [tunnelName]: {
              pid: 83002,
              startTime: "st-recorded",
              tunnelUuid: uuid,
              tunnelName,
              hostname: "r6cn2.example.com",
              startedAt: "2026-01-01T00:00:00.000Z",
              configPath: cfgPath,
            },
          },
        },
        statePath,
      );
      const killedUp: number[] = [];
      const codeUp = await exposeCloudflareUp("r6cn2.example.com", {
        runner: async (cmd) => {
          if (cmd[1] === "--version") return { code: 0, stdout: "cloudflared 2024.1.0\n", stderr: "" };
          if (cmd[1] === "tunnel" && cmd[2] === "list") {
            return { code: 0, stdout: JSON.stringify([{ id: uuid, name: tunnelName }]), stderr: "" };
          }
          return { code: 0, stdout: "", stderr: "" };
        },
        spawner: { spawn: () => 83100 },
        alive: (p) => p === 83002 || p === 83100,
        readStartTime: (p) => (p === 83002 ? "st-reused" : p === 83100 ? "st-83100" : undefined),
        readCommand: () => "unrelated",
        kill: (p) => killedUp.push(p),
        connectorPids: () => [],
        log: () => {},
        manifestPath: join(h.dir, "services.json"),
        statePath,
        exposeStatePath,
        configPath: cfgPath,
        logPath: join(h.dir, "cf", "cloudflared.log"),
        cloudflaredHome: cfHome,
        configDir: h.dir,
        skipHub: true,
      });
      expect(codeUp).toBe(0);
      expect(killedUp).toEqual([]);
      expect(readCloudflaredState(statePath)?.tunnels[tunnelName]?.pid).toBe(83100);

      // 3. Unreadable startTime while still alive still refuses cleanly (exits 1, keeps state).
      writeCloudflaredState(
        {
          version: 2,
          tunnels: {
            [tunnelName]: {
              pid: 83003,
              startTime: "st-recorded",
              tunnelUuid: uuid,
              tunnelName,
              hostname: "r6cn2.example.com",
              startedAt: "2026-01-01T00:00:00.000Z",
              configPath: cfgPath,
            },
          },
        },
        statePath,
      );
      const codeUnreadable = await exposeCloudflareOff({
        statePath,
        exposeStatePath,
        configDir: h.dir,
        manifestPath: join(h.dir, "services.json"),
        alive: (p) => p === 83003,
        readStartTime: () => undefined,
        readCommand: () => "cloudflared tunnel run",
        kill: () => {},
        connectorPids: () => [],
        removeService: () => ({ removed: false, messages: [] }),
        log: () => {},
      });
      expect(codeUnreadable).toBe(1);
      expect(readCloudflaredState(statePath)?.tunnels[tunnelName]?.pid).toBe(83003);
    } finally {
      h.cleanup();
    }
  });

  test("R6 Claude-N8 rejects --force-pid on Tailscale skip-provider-check and auto-pick paths", async () => {
    const h = makeDir("pcli-r6-cn8-");
    try {
      const hubCli = resolve(import.meta.dir, "..", "cli.ts");
      const skipProc = Bun.spawn(
        ["bun", hubCli, "expose", "public", "--skip-provider-check", "--force-pid", "4242"],
        { env: { ...process.env, HOME: h.dir, PARACHUTE_HOME: h.dir }, stdout: "pipe", stderr: "pipe" },
      );
      expect(await skipProc.exited).toBe(1);
      expect(await new Response(skipProc.stderr).text()).toContain("--force-pid");

      const { exposePublicAutoPick } = await import("../commands/expose-public-auto.ts");
      let calledTailscale = false;
      const logsOut: string[] = [];
      const code = await exposePublicAutoPick({
        cloudflareOpts: { forcePid: 4242 },
        detectProvidersImpl: async () => ({
          tailnet: { available: true, loggedIn: true, funnelEnabled: true },
          cloudflare: { available: false, loggedIn: false },
        }),
        exposePublicImpl: async () => {
          calledTailscale = true;
          return 0;
        },
        log: (l) => logsOut.push(l),
      });
      expect(code).toBe(1);
      expect(calledTailscale).toBe(false);
      expect(logsOut.join("\n")).toContain("--force-pid");
    } finally {
      h.cleanup();
    }
  });
});
