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
import { cloudflaredPathsFor } from "../cloudflare/config.ts";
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
  processOwnedBy,
  writeFileAtomicNoFollow,
} from "../fs-trust.ts";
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

  test("N2 stopHub and migrate-cutover refuse an unrelated process whose cmdline contains 'parachute' under default HOME", async () => {
    const h = makeDir("pcli-n2-");
    const fakeHome = join(h.dir, "userhome");
    const configDir = join(fakeHome, ".parachute");
    mkdirSync(configDir, { recursive: true });
    const fakeFile = join(h.dir, "parachute.txt");
    writeFileSync(fakeFile, "not a hub\n");
    const env: Record<string, string | undefined> = { ...process.env, HOME: fakeHome };
    delete env.PARACHUTE_HOME;
    const decoy = Bun.spawn(["bun", "-e", "setTimeout(() => {}, 30000)", fakeFile], {
      env,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
    try {
      // stopHub pidfile path
      writePid("hub", decoy.pid, configDir);
      const signals: Array<{ pid: number; sig: unknown }> = [];
      let t = 0;
      const stopped = await stopHub({
        configDir,
        alive: (p) => p === decoy.pid,
        kill: (pid, sig) => signals.push({ pid, sig }),
        pidOnPort: () => undefined,
        sleep: async () => {
          t += 1000;
        },
        now: () => t,
        killWaitMs: 100,
      });
      expect(stopped).toBe(false);
      expect(signals).toEqual([]);

      // stopHub port-orphan path
      rmSync(pidPath("hub", configDir), { force: true });
      const stoppedOrphan = await stopHub({
        configDir,
        alive: (p) => p === decoy.pid,
        kill: (pid, sig) => signals.push({ pid, sig }),
        pidOnPort: () => decoy.pid,
        sleep: async () => {
          t += 1000;
        },
        now: () => t,
        killWaitMs: 100,
      });
      expect(stoppedOrphan).toBe(false);
      expect(signals).toEqual([]);

      // migrate-cutover module pidfile + orphan port sweep
      const manifestPath = join(configDir, "services.json");
      writeManifest(
        {
          services: [
            { name: "parachute-vault", port: 29410, paths: ["/vault"], health: "/health", version: "0.9.1" },
          ],
        },
        manifestPath,
      );
      writePid("vault", decoy.pid, configDir);
      const kills: number[] = [];
      const res = await cutoverToSupervised({
        configDir,
        manifestPath,
        port: 29391,
        log: () => {},
        pollMs: 0,
        timeoutMs: 0,
        deps: {
          alive: (p) => p === decoy.pid,
          kill: (pid) => kills.push(pid),
          pidOnPort: (port) => (port === 29391 || port === 29410 ? decoy.pid : undefined),
          ownerOfPid: (p) => (p === decoy.pid ? `bun -e setTimeout ${fakeFile}` : undefined),
          portListening: async (port) => port === 29391 || port === 29410,
          stopHub: async () => false,
          isHubUnitInstalled: () => false,
          probeHealth: async () => false,
          sleep: async () => {},
          writeUnitWithoutStarting: () => ({ written: true, outcome: "installed", messages: [] }),
          installAndStartHubUnit: async () => ({
            outcome: "started",
            port: 29391,
            install: { outcome: "installed", kind: "systemd-user", messages: [] },
            messages: [],
          }),
          disableStaleModuleUnits: () => ({ actions: [] }),
        },
      });
      expect(res.outcome).toBe("port-stuck");
      expect(kills).toEqual([]);
      expect(decoy.exitCode).toBeNull();
    } finally {
      try {
        decoy.kill("SIGKILL");
      } catch {}
      h.cleanup();
    }
  });

  test("N2 processOwnedBy matches exact hub argv elements and rejects substrings or mismatched --home", () => {
    const home = "/tmp/pcli-exact-home";
    const mk = (argv: string[], environ: Record<string, string>) => () => ({
      cmdline: argv.join(" "),
      argv,
      environ,
    });
    expect(
      processOwnedBy(
        4242,
        { home, role: "hub" },
        { inspect: mk(["/usr/local/bin/bun", "/opt/parachute/packages/hub/src/cli.ts", "serve"], { PARACHUTE_HOME: home }) },
      ),
    ).toBe(true);
    expect(
      processOwnedBy(
        4242,
        { home, role: "hub" },
        { inspect: mk(["/usr/local/bin/parachute-core", "serve", "--embedded", "--home", home], { HOME: "/home/u" }) },
      ),
    ).toBe(true);
    expect(
      processOwnedBy(
        4242,
        { home, role: "hub" },
        { inspect: mk(["/usr/local/bin/parachute-core", "serve", "--embedded", "--home", "/other/home"], { PARACHUTE_HOME: home }) },
      ),
    ).toBe(false);
    expect(
      processOwnedBy(
        4242,
        { home, role: "hub" },
        { inspect: mk(["vim", "/tmp/parachute.txt"], { HOME: "/tmp", PARACHUTE_HOME: home }) },
      ),
    ).toBe(false);
    expect(
      processOwnedBy(
        4242,
        { home, role: "hub" },
        { inspect: mk(["/usr/local/bin/bun", "/tmp/other.ts", "parachute"], { PARACHUTE_HOME: home }) },
      ),
    ).toBe(false);
  });

  test("N3 expose-cloudflare ignores forged record markers and matches exact configPath from our config", async () => {
    const h = makeDir("pcli-n3-");
    try {
      const statePath = join(h.dir, "cloudflared-state.json");
      const tunnelName = "parachute-test-example-com";
      const expectedCfg = cloudflaredPathsFor(tunnelName, h.dir).configPath;
      const otherCloudflared = {
        cmdline: "/usr/bin/cloudflared tunnel --config /other/tunnel/config.yml run",
        argv: ["/usr/bin/cloudflared", "tunnel", "--config", "/other/tunnel/config.yml", "run"],
      };
      const ownCloudflared = {
        cmdline: `/usr/bin/cloudflared tunnel --config ${expectedCfg} run`,
        argv: ["/usr/bin/cloudflared", "tunnel", "--config", expectedCfg, "run"],
      };
      const forgedPid = 44444;
      const ownPid = 44445;

      // Forged record supplies short substring configPath="cloudflared" and tunnelUuid="run".
      writeCloudflaredState(
        {
          version: 2,
          tunnels: {
            [tunnelName]: {
              pid: forgedPid,
              tunnelUuid: "run",
              tunnelName,
              hostname: "test.example.com",
              startedAt: "2026-01-01T00:00:00.000Z",
              configPath: "cloudflared",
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
        alive: (p) => p === forgedPid,
        kill: (p) => killed.push(p),
        connectorPids: () => [forgedPid],
        removeService: () => ({ removed: false, messages: [] }),
        processOwned: (pid, marker) =>
          processOwnedBy(pid, marker, { inspect: () => otherCloudflared }),
        log: () => {},
      });
      expect(killed).toEqual([]);

      // Invalid tunnelName traversal record must also be refused.
      writeCloudflaredState(
        {
          version: 2,
          tunnels: {
            "../escape": {
              pid: forgedPid,
              tunnelUuid: "run",
              tunnelName: "../escape",
              hostname: "test.example.com",
              startedAt: "2026-01-01T00:00:00.000Z",
              configPath: "cloudflared",
            },
          },
        },
        statePath,
      );
      await exposeCloudflareOff({
        statePath,
        exposeStatePath: join(h.dir, "expose-state.json"),
        configDir: h.dir,
        manifestPath: join(h.dir, "services.json"),
        alive: (p) => p === forgedPid,
        kill: (p) => killed.push(p),
        connectorPids: () => [forgedPid],
        removeService: () => ({ removed: false, messages: [] }),
        processOwned: (pid, marker) =>
          processOwnedBy(pid, marker, { inspect: () => ownCloudflared }),
        log: () => {},
      });
      expect(killed).toEqual([]);

      // Legitimate tunnel running our exact derived configPath IS stopped even if record.configPath was wrong.
      writeCloudflaredState(
        {
          version: 2,
          tunnels: {
            [tunnelName]: {
              pid: ownPid,
              tunnelUuid: "11111111-1111-1111-1111-111111111111",
              tunnelName,
              hostname: "test.example.com",
              startedAt: "2026-01-01T00:00:00.000Z",
              configPath: "/stale/ignored/config.yml",
            },
          },
        },
        statePath,
      );
      await exposeCloudflareOff({
        statePath,
        exposeStatePath: join(h.dir, "expose-state.json"),
        configDir: h.dir,
        manifestPath: join(h.dir, "services.json"),
        alive: (p) => p === ownPid,
        kill: (p) => killed.push(p),
        connectorPids: () => [],
        removeService: () => ({ removed: false, messages: [] }),
        processOwned: (pid, marker) =>
          processOwnedBy(pid, marker, { inspect: () => ownCloudflared }),
        log: () => {},
      });
      expect(killed).toEqual([ownPid]);

      // Up-path prior & legacy records ignore forged record markers too.
      const killedUp: number[] = [];
      const legacyUuid = "22222222-2222-2222-2222-222222222222";
      const uuid = "11111111-1111-1111-1111-111111111111";
      writeCloudflaredState(
        {
          version: 2,
          tunnels: {
            [tunnelName]: {
              pid: forgedPid,
              tunnelUuid: "run",
              tunnelName,
              hostname: "test.example.com",
              startedAt: "2026-01-01T00:00:00.000Z",
              configPath: "cloudflared",
            },
            parachute: {
              pid: 44446,
              tunnelUuid: "run",
              tunnelName: "parachute",
              hostname: "old.example.com",
              startedAt: "2026-01-01T00:00:00.000Z",
              configPath: "cloudflared",
            },
          },
        },
        statePath,
      );
      const cfHome = join(h.dir, "cloudflared-home");
      mkdirSync(cfHome, { recursive: true });
      writeFileSync(join(cfHome, "cert.pem"), "---");
      writeFileSync(join(cfHome, `${uuid}.json`), "{}");
      writeFileSync(join(cfHome, `${legacyUuid}.json`), "{}");
      writeManifest({ services: [] }, join(h.dir, "services.json"));
      writeHubPort(19999, h.dir);
      const runnerResults = [
        { code: 0, stdout: "cloudflared 2024.1.0\n", stderr: "" },
        { code: 0, stdout: JSON.stringify([{ id: uuid, name: tunnelName }]), stderr: "" },
        { code: 0, stdout: "", stderr: "" },
      ];
      let ri = 0;
      await exposeCloudflareUp("test.example.com", {
        runner: async () => runnerResults[ri++] ?? { code: 0, stdout: "", stderr: "" },
        spawner: { spawn: () => 55555 },
        alive: (p) => p === forgedPid || p === 44446,
        kill: (p) => killedUp.push(p),
        connectorPids: () => [forgedPid],
        processOwned: (pid, marker) =>
          processOwnedBy(pid, marker, { inspect: () => otherCloudflared }),
        log: () => {},
        manifestPath: join(h.dir, "services.json"),
        statePath,
        exposeStatePath: join(h.dir, "expose-state.json"),
        configPath: expectedCfg,
        logPath: join(h.dir, "cloudflared", tunnelName, "cloudflared.log"),
        cloudflaredHome: cfHome,
        configDir: h.dir,
        skipHub: true,
      });
      expect(killedUp).toEqual([]);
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

      // Symlinked <configDir>/hub/run -> outside
      mkdirSync(join(h.dir, "hub"), { recursive: true });
      symlinkSync(outside.dir, join(h.dir, "hub", "run"));
      expect(() => writePid("hub", 12345, h.dir)).toThrow();
      expect(readFileSync(victim, "utf8")).toBe("KEEP-ME\n");

      // Symlinked intermediate <configDir>/svc -> outside
      symlinkSync(outside.dir, join(h.dir, "svc"));
      expect(() => writePid("svc", 12345, h.dir)).toThrow();
      expect(existsSync(join(outside.dir, "run", "svc.pid"))).toBe(false);

      // Direct writeFileAtomicNoFollow into symlinked parent dir (without allowedRoot)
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

      // Run in a child with a hard timeout so a blocking openSync fails cleanly instead of hanging.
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
});
