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

      // Up-path records startTime for newly spawned connector and refuses unrecorded/mismatched prior PIDs.
      const cfHome = join(h.dir, "cloudflared");
      mkdirSync(cfHome, { recursive: true });
      writeFileSync(join(cfHome, "cert.pem"), "---");
      writeFileSync(join(cfHome, `${uuid}.json`), "{}");
      writeManifest({ services: [] }, join(h.dir, "services.json"));
      writeHubPort(19999, h.dir);
      const runnerResults = [
        { code: 0, stdout: "cloudflared 2024.1.0\n", stderr: "" },
        { code: 0, stdout: JSON.stringify([{ id: uuid, name: "parachute-test-example-com" }]), stderr: "" },
        { code: 0, stdout: "", stderr: "" },
      ];
      let ri = 0;
      await exposeCloudflareUp("test.example.com", {
        runner: async () => runnerResults[ri++] ?? { code: 0, stdout: "", stderr: "" },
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
});
