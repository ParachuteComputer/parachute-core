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
import { join } from "node:path";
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
import { stopHub, writeHubPort } from "../hub-control.ts";
import { readOperatorTokenFile, readOperatorTokenJti } from "../operator-token.ts";
import { ensureLogPath, pidPath, processState, readPid, writePid } from "../process-state.ts";
import { ensurePushLoopbackSecret, pushLoopbackKeyPath } from "../push-loopback.ts";
import { writeManifest } from "../services-manifest.ts";
import {
  collectSameBoxVaultPorts,
  notifyLocalVaultsOfRevocation,
} from "../vault-revocation-push.ts";

function makeDir(prefix = "pcli-fst-"): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function spawnSleeper(env: Record<string, string | undefined> = {}): {
  pid: number;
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
    alive: () => proc.exitCode === null,
    stop: () => {
      try {
        proc.kill("SIGKILL");
      } catch {}
    },
  };
}

describe("AUDIT-fs-trust High findings (hub)", () => {
  test("#1 stopHub refuses to kill an unrelated process referenced by pidfile or lsof port", async () => {
    const h = makeDir();
    const child = spawnSleeper({ PARACHUTE_HOME: "/some/other/home" });
    try {
      writePid("hub", child.pid, h.dir);
      const signals: Array<{ pid: number; sig: unknown }> = [];
      let t1 = 0;
      const stoppedPid = await stopHub({
        configDir: h.dir,
        alive: (p) => p === child.pid,
        kill: (pid, sig) => signals.push({ pid, sig }),
        pidOnPort: () => undefined,
        sleep: async () => {
          t1 += 1000;
        },
        now: () => t1,
        killWaitMs: 100,
      });
      expect(stoppedPid).toBe(false);
      expect(signals).toEqual([]);
      expect(child.alive()).toBe(true);

      // Port-lookup orphan case.
      rmSync(pidPath("hub", h.dir), { force: true });
      let t2 = 0;
      const stoppedOrphan = await stopHub({
        configDir: h.dir,
        alive: (p) => p === child.pid,
        kill: (pid, sig) => signals.push({ pid, sig }),
        pidOnPort: () => child.pid,
        sleep: async () => {
          t2 += 1000;
        },
        now: () => t2,
        killWaitMs: 100,
      });
      expect(stoppedOrphan).toBe(false);
      expect(signals).toEqual([]);
      expect(child.alive()).toBe(true);
    } finally {
      child.stop();
      h.cleanup();
    }
  });

  test("#2 & #3 migrate-cutover refuses to kill an unrelated module pidfile or unattributable hub port orphan", async () => {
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
      writePid("vault", child.pid, h.dir);
      const kills: number[] = [];
      const res = await cutoverToSupervised({
        configDir: h.dir,
        manifestPath,
        port: 29390,
        log: () => {},
        pollMs: 0,
        timeoutMs: 0,
        deps: {
          alive: (p) => p === child.pid,
          kill: (pid) => kills.push(pid),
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
      expect(child.alive()).toBe(true);
    } finally {
      child.stop();
      h.cleanup();
    }
  });

  test("#4 vault-revocation-push refuses symlinked/unowned/non-loopback ready.json and follows no redirects or non-200", async () => {
    const h = makeDir();
    const child = spawnSleeper({ PARACHUTE_HOME: "/other/home" });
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
    let status201Srv: ReturnType<typeof Bun.serve> | undefined;
    try {
      mkdirSync(join(h.dir, "run"), { recursive: true });
      const outside = join(h.dir, "outside-ready.json");
      writeFileSync(outside, JSON.stringify({ pid: process.pid, vault_listen: "127.0.0.1:29401" }));
      symlinkSync(outside, join(h.dir, "run", "ready.json"));
      expect(collectSameBoxVaultPorts({ configDir: h.dir })).toEqual([]);

      rmSync(join(h.dir, "run", "ready.json"));
      writeFileSync(
        join(h.dir, "run", "ready.json"),
        JSON.stringify({ pid: child.pid, vault_listen: "127.0.0.1:29402" }),
      );
      expect(collectSameBoxVaultPorts({ configDir: h.dir })).toEqual([]);

      writeFileSync(
        join(h.dir, "run", "ready.json"),
        JSON.stringify({ pid: process.pid, vault_listen: "http://example.com:29403" }),
      );
      expect(collectSameBoxVaultPorts({ configDir: h.dir })).toEqual([]);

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
        ports: [redirectSrv.port as number],
        getBearer: async () => "secret-push-bearer",
      });
      expect(hitTarget).toBe(false);
    } finally {
      redirectSrv?.stop(true);
      status201Srv?.stop(true);
      targetSrv.stop(true);
      child.stop();
      h.cleanup();
    }
  });

  test("#5 cloudflared state refuses symlink; expose-cloudflare refuses to kill unowned pids", async () => {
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

      // Regular state file pointing at an unrelated live process.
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
      await exposeCloudflareOff({
        statePath,
        exposeStatePath: join(h.dir, "expose-state.json"),
        configDir: h.dir,
        manifestPath: join(h.dir, "services.json"),
        alive: (p) => p === child.pid,
        kill: (p) => killed.push(p),
        connectorPids: () => [child.pid],
        removeService: () => ({ removed: false, messages: [] }),
        log: () => {},
      });
      expect(killed).toEqual([]);

      // Up-path orphan sweep also refuses unowned PID.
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

  test("#12 process-state readPid, writePid, and processState refuse symlinks and non-regular files", () => {
    const h = makeDir();
    try {
      const realPidFile = join(h.dir, "real.pid");
      writeFileSync(realPidFile, `${process.pid}\n`);
      const p = pidPath("hub", h.dir);
      mkdirSync(join(h.dir, "hub", "run"), { recursive: true });
      symlinkSync(realPidFile, p);

      expect(readPid("hub", h.dir)).toBeUndefined();
      expect(processState("hub", h.dir, () => true).status).toBe("unknown");

      // writePid replaces via atomic temp+rename rather than overwriting the symlink target.
      writePid("hub", 12345, h.dir);
      expect(readFileSync(realPidFile, "utf8")).toBe(`${process.pid}\n`);
      expect(readPid("hub", h.dir)).toBe(12345);
      expect(existsSync(p)).toBe(true);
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

      // Doctor should not read/trust the symlinked operator.token issuer.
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
});
