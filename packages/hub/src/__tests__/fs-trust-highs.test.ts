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
import { writeConfig } from "../cloudflare/config.ts";
import {
  type ConnectorServiceDeps,
  installConnectorService,
  readConnectorServicePid,
  removeConnectorService,
} from "../cloudflare/connector-service.ts";
import {
  CloudflaredLockError,
  CloudflaredStateError,
  type CloudflaredTunnelRecord,
  findTunnelRecord,
  readCloudflaredState,
  withCloudflaredStateLock,
  writeCloudflaredState,
} from "../cloudflare/state.ts";
import { doctor } from "../commands/doctor.ts";
import {
  defaultCloudflaredSpawner,
  defaultProbeAlive,
  exposeCloudflareOff,
  exposeCloudflareUp,
  findConnectorPids,
  matchesCloudflaredArgv,
  readProcessName,
} from "../commands/expose-cloudflare.ts";
import { exposePublicInteractive } from "../commands/expose-interactive.ts";
import { exposePublicAutoPick } from "../commands/expose-public-auto.ts";
import { init } from "../commands/init.ts";
import { logs } from "../commands/lifecycle.ts";
import { cutoverToSupervised } from "../commands/migrate-cutover.ts";
import { followFilesNoFollow, readProcessStartTime, writeFileAtomicNoFollow } from "../fs-trust.ts";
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
            {
              name: "parachute-vault",
              port: 29400,
              paths: ["/vault"],
              health: "/health",
              version: "0.9.1",
            },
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
      writeFileSync(
        outside,
        JSON.stringify({ pid: process.pid, startTime: selfStart, vault_listen: "127.0.0.1:29401" }),
      );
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

  test("#7 lifecycle logs refuses symlinked logs and strips terminal escape sequences", async () => {
    const h = makeDir();
    try {
      const manifestPath = join(h.dir, "services.json");
      writeManifest(
        {
          services: [
            {
              name: "parachute-vault",
              port: 29404,
              paths: ["/vault"],
              health: "/health",
              version: "0.9.1",
            },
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
          ensureHubVersion: async () => ({
            outcome: "match",
            installedVersion: "test",
            messages: [],
          }),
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
      const payload = Buffer.from(
        JSON.stringify({ iss: "http://127.0.0.1:1939", jti: "jti-123" }),
      ).toString("base64url");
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
      const padding = `[other] ${"x".repeat(120)}\n`;
      const repeats = Math.ceil((4.2 * 1024 * 1024) / padding.length);
      writeFileSync(hubLog, `[vault] early line\n${padding.repeat(repeats)}`);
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
});

function makeCfEnv() {
  const h = makeDir("pcli-cf-fst-");
  const configDir = join(h.dir, "parachute");
  const cloudflaredHome = join(h.dir, "cloudflared");
  const manifestPath = join(configDir, "services.json");
  const statePath = join(configDir, "cloudflared-state.json");
  const exposeStatePath = join(configDir, "expose-state.json");
  const configPath = join(configDir, "cloudflared", "custom-tun", "config.yml");
  const logPath = join(configDir, "cloudflared", "custom-tun", "cloudflared.log");
  mkdirSync(configDir, { recursive: true });
  mkdirSync(cloudflaredHome, { recursive: true });
  writeHubPort(1939, configDir);
  writeFileSync(join(cloudflaredHome, "cert.pem"), "---");
  writeFileSync(manifestPath, JSON.stringify({ services: [] }, null, 2));
  return {
    root: h.dir,
    configDir,
    cloudflaredHome,
    manifestPath,
    statePath,
    exposeStatePath,
    configPath,
    logPath,
    cleanup: h.cleanup,
  };
}

function makeCfRecord(overrides: Partial<CloudflaredTunnelRecord> = {}): CloudflaredTunnelRecord {
  return {
    pid: 42420,
    tunnelUuid: "11111111-2222-3333-4444-555555555555",
    tunnelName: "custom-tun",
    hostname: "vault.example.com",
    startedAt: "2026-12-31T00:00:00.000Z",
    configPath: "/tmp/custom-tun/config.yml",
    ...overrides,
  };
}

function makeCfRunner(results: Array<{ code: number; stdout: string; stderr: string }>) {
  const calls: string[][] = [];
  let i = 0;
  return {
    calls,
    runner: async (cmd: readonly string[]) => {
      calls.push([...cmd]);
      const r = results[i++];
      if (!r) throw new Error(`unexpected runner call #${i}: ${cmd.join(" ")}`);
      return r;
    },
  };
}

describe("AUDIT-fs-trust deferred Cloudflare findings (#5, #11, R6/R7)", () => {
  test("#5 Rule 1 & Rule 2: up checks prior + legacy before any mutation or tunnel call, and prints non-circular off hints when both lack startTime", async () => {
    const env = makeCfEnv();
    try {
      const prior = makeCfRecord({
        pid: 41001,
        tunnelName: "custom-tun",
        configPath: env.configPath,
      });
      const legacy = makeCfRecord({
        pid: 41002,
        tunnelName: "parachute",
        tunnelUuid: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
        configPath: join(env.configDir, "cloudflared", "parachute", "config.yml"),
      });
      writeCloudflaredState(
        { version: 2, tunnels: { "custom-tun": prior, parachute: legacy } },
        env.statePath,
      );
      const { runner, calls } = makeCfRunner([
        { code: 0, stdout: "cloudflared 2024.1.0\n", stderr: "" },
      ]);
      const logsOut: string[] = [];
      const kills: number[] = [];
      let spawned = 0;
      let removed = 0;
      let installed = 0;
      const code = await exposeCloudflareUp("vault.example.com", {
        runner,
        spawner: {
          spawn: () => {
            spawned++;
            return 99999;
          },
        },
        alive: (p) => p === 41001 || p === 41002,
        kill: (p) => kills.push(p),
        removeService: () => {
          removed++;
          return { removed: false, messages: [] };
        },
        installService: () => {
          installed++;
          return { outcome: "fallback", messages: [] };
        },
        readStartTime: () => "st-live",
        readCommand: (p) => `proc-${p}`,
        log: (l) => logsOut.push(l),
        manifestPath: env.manifestPath,
        statePath: env.statePath,
        exposeStatePath: env.exposeStatePath,
        configPath: env.configPath,
        logPath: env.logPath,
        cloudflaredHome: env.cloudflaredHome,
        configDir: env.configDir,
        skipHub: true,
        tunnelName: "custom-tun",
      });
      expect(code).toBe(1);
      // Only --version preflight ran — no tunnel list/create/delete/routeDns.
      expect(calls).toEqual([["cloudflared", "--version"]]);
      expect(kills).toEqual([]);
      expect(spawned).toBe(0);
      expect(removed).toBe(0);
      expect(installed).toBe(0);
      expect(existsSync(env.configPath)).toBe(false);
      expect(existsSync(env.exposeStatePath)).toBe(false);
      const out = logsOut.join("\n");
      expect(out).toContain("off --tunnel-name custom-tun --force-pid 41001");
      expect(out).toContain("off --tunnel-name parachute --force-pid 41002");
      expect(out).toContain("proc-41001");
      expect(out).toContain("proc-41002");
      // State kept verbatim.
      expect(readCloudflaredState(env.statePath)?.tunnels["custom-tun"]).toEqual(prior);
      expect(readCloudflaredState(env.statePath)?.tunnels.parachute).toEqual(legacy);
    } finally {
      env.cleanup();
    }
  });

  test("#5 Rule 1: up refuses an unproven orphan before create/delete/routeDns/install/spawn", async () => {
    const env = makeCfEnv();
    try {
      const uuid = "22222222-3333-4444-5555-666666666666";
      writeFileSync(join(env.cloudflaredHome, `${uuid}.json`), "{}");
      const { runner, calls } = makeCfRunner([
        { code: 0, stdout: "cloudflared 2024.1.0\n", stderr: "" },
        { code: 0, stdout: JSON.stringify([{ id: uuid, name: "custom-tun" }]), stderr: "" },
      ]);
      const logsOut: string[] = [];
      let killed = 0;
      let installed = 0;
      let spawned = 0;
      const code = await exposeCloudflareUp("vault.example.com", {
        runner,
        spawner: {
          spawn: () => {
            spawned++;
            return 99999;
          },
        },
        alive: (p) => p === 55111,
        kill: () => killed++,
        connectorPids: () => [55111],
        installService: () => {
          installed++;
          return { outcome: "fallback", messages: [] };
        },
        readCommand: () => "cloudflared tunnel run",
        log: (l) => logsOut.push(l),
        manifestPath: env.manifestPath,
        statePath: env.statePath,
        exposeStatePath: env.exposeStatePath,
        configPath: env.configPath,
        logPath: env.logPath,
        cloudflaredHome: env.cloudflaredHome,
        configDir: env.configDir,
        skipHub: true,
        tunnelName: "custom-tun",
      });
      expect(code).toBe(1);
      expect(calls).toHaveLength(2); // --version + tunnel list only; no route dns
      expect(killed).toBe(0);
      expect(installed).toBe(0);
      expect(spawned).toBe(0);
      expect(existsSync(env.configPath)).toBe(false);
      expect(logsOut.join("\n")).toContain("--tunnel-name custom-tun --force-pid 55111");
    } finally {
      env.cleanup();
    }
  });

  test("#5 R7 Codex-N1: --force-pid never bypasses a stale startTime mismatch for legacy or prior records appearing in connectorPids", async () => {
    const env = makeCfEnv();
    try {
      const uuid = "33333333-4444-5555-6666-777777777777";
      writeFileSync(join(env.cloudflaredHome, `${uuid}.json`), "{}");
      const legacy = makeCfRecord({
        pid: 62001,
        startTime: "st-old",
        tunnelName: "parachute",
        tunnelUuid: "legacy-uuid",
      });
      writeCloudflaredState({ version: 2, tunnels: { parachute: legacy } }, env.statePath);
      const { runner, calls } = makeCfRunner([
        { code: 0, stdout: "cloudflared 2024.1.0\n", stderr: "" },
        { code: 0, stdout: JSON.stringify([{ id: uuid, name: "custom-tun" }]), stderr: "" },
      ]);
      const killed: number[] = [];
      const logsOut: string[] = [];
      const code = await exposeCloudflareUp("vault.example.com", {
        runner,
        spawner: { spawn: () => 99999 },
        alive: (p) => p === 62001,
        kill: (p) => killed.push(p),
        connectorPids: () => [62001],
        readStartTime: () => "st-reused",
        readCommand: () => "cloudflared tunnel run",
        forcePid: 62001,
        log: (l) => logsOut.push(l),
        manifestPath: env.manifestPath,
        statePath: env.statePath,
        exposeStatePath: env.exposeStatePath,
        configPath: env.configPath,
        logPath: env.logPath,
        cloudflaredHome: env.cloudflaredHome,
        configDir: env.configDir,
        skipHub: true,
        tunnelName: "custom-tun",
      });
      expect(code).toBe(1);
      expect(killed).toEqual([]);
      expect(calls).toHaveLength(2);
      expect(logsOut.join("\n")).toContain("start time does not match");
      expect(readCloudflaredState(env.statePath)?.tunnels.parachute).toEqual(legacy);

      // Same check for `prior`.
      const prior = makeCfRecord({
        pid: 62002,
        startTime: "st-old",
        tunnelName: "custom-tun",
        tunnelUuid: uuid,
        configPath: env.configPath,
      });
      writeCloudflaredState({ version: 2, tunnels: { "custom-tun": prior } }, env.statePath);
      const r2 = makeCfRunner([
        { code: 0, stdout: "cloudflared 2024.1.0\n", stderr: "" },
        { code: 0, stdout: JSON.stringify([{ id: uuid, name: "custom-tun" }]), stderr: "" },
      ]);
      const code2 = await exposeCloudflareUp("vault.example.com", {
        runner: r2.runner,
        spawner: { spawn: () => 99999 },
        alive: (p) => p === 62002,
        kill: (p) => killed.push(p),
        connectorPids: () => [62002],
        readStartTime: () => "st-reused",
        forcePid: 62002,
        log: () => {},
        manifestPath: env.manifestPath,
        statePath: env.statePath,
        exposeStatePath: env.exposeStatePath,
        configPath: env.configPath,
        logPath: env.logPath,
        cloudflaredHome: env.cloudflaredHome,
        configDir: env.configDir,
        skipHub: true,
        tunnelName: "custom-tun",
      });
      expect(code2).toBe(1);
      expect(killed).toEqual([]);
      expect(r2.calls).toHaveLength(2);
    } finally {
      env.cleanup();
    }
  });

  test("#5 R7 Codex-N2 & Rule 3: forced legacy record with unreadable pre-removal startTime never signals a live PID after removeService returns removed:true; ESRCH/dead succeeds", async () => {
    const env = makeCfEnv();
    try {
      const rec = makeCfRecord({
        pid: 73001,
        tunnelName: "custom-tun",
        configPath: env.configPath,
      });
      writeCloudflaredState({ version: 2, tunnels: { "custom-tun": rec } }, env.statePath);
      const killed: number[] = [];
      const logsOut: string[] = [];
      const code = await exposeCloudflareOff({
        statePath: env.statePath,
        exposeStatePath: env.exposeStatePath,
        configDir: env.configDir,
        forcePid: 73001,
        alive: (p) => p === 73001,
        kill: (p) => killed.push(p),
        connectorPids: () => [],
        readStartTime: () => undefined,
        removeService: () => ({ removed: true, messages: ["removed unit"] }),
        log: (l) => logsOut.push(l),
      });
      expect(code).toBe(1);
      expect(killed).toEqual([]);
      expect(existsSync(env.statePath)).toBe(true);
      expect(logsOut.join("\n")).toMatch(/may have been reused|pre-removal start time/i);

      // When removeService actually stopped the process (dead afterward), succeeds and clears state.
      let aliveAfter = true;
      const code2 = await exposeCloudflareOff({
        statePath: env.statePath,
        exposeStatePath: env.exposeStatePath,
        configDir: env.configDir,
        forcePid: 73001,
        alive: (p) => p === 73001 && aliveAfter,
        kill: (p) => killed.push(p),
        connectorPids: () => [],
        readStartTime: () => undefined,
        removeService: () => {
          aliveAfter = false;
          return { removed: true, messages: ["removed unit"] };
        },
        log: () => {},
      });
      expect(code2).toBe(0);
      expect(killed).toEqual([]);
      expect(existsSync(env.statePath)).toBe(false);

      // ESRCH on SIGTERM counts as success; EPERM fails and keeps state.
      const verified = makeCfRecord({
        pid: 73002,
        startTime: "st-73002",
        tunnelName: "custom-tun",
        configPath: env.configPath,
      });
      writeCloudflaredState({ version: 2, tunnels: { "custom-tun": verified } }, env.statePath);
      const epermCode = await exposeCloudflareOff({
        statePath: env.statePath,
        exposeStatePath: env.exposeStatePath,
        configDir: env.configDir,
        alive: (p) => p === 73002,
        readStartTime: () => "st-73002",
        kill: () => {
          const e = new Error("Operation not permitted") as NodeJS.ErrnoException;
          e.code = "EPERM";
          throw e;
        },
        connectorPids: () => [],
        removeService: () => ({ removed: false, messages: [] }),
        log: () => {},
      });
      expect(epermCode).toBe(1);
      expect(existsSync(env.statePath)).toBe(true);

      const esrchCode = await exposeCloudflareOff({
        statePath: env.statePath,
        exposeStatePath: env.exposeStatePath,
        configDir: env.configDir,
        alive: (p) => p === 73002,
        readStartTime: () => "st-73002",
        kill: () => {
          const e = new Error("No such process") as NodeJS.ErrnoException;
          e.code = "ESRCH";
          throw e;
        },
        connectorPids: () => [],
        removeService: () => ({ removed: false, messages: [] }),
        log: () => {},
      });
      expect(esrchCode).toBe(0);
      expect(existsSync(env.statePath)).toBe(false);
    } finally {
      env.cleanup();
    }
  });

  test("#5 R7 Codex-N3 & Claude-N1/N2: installed service never spawns duplicate transient connector and never adopts stale or just-signalled PID", async () => {
    const env = makeCfEnv();
    try {
      const uuid = "44444444-5555-6666-7777-888888888888";
      writeFileSync(join(env.cloudflaredHome, `${uuid}.json`), "{}");

      // Case A: readServicePid returns undefined -> NO transient spawn, exit 1.
      let spawned = 0;
      const rA = makeCfRunner([
        { code: 0, stdout: "cloudflared 2024.1.0\n", stderr: "" },
        { code: 0, stdout: JSON.stringify([{ id: uuid, name: "custom-tun" }]), stderr: "" },
        { code: 0, stdout: "", stderr: "" },
      ]);
      const logsA: string[] = [];
      const codeA = await exposeCloudflareUp("vault.example.com", {
        runner: rA.runner,
        spawner: {
          spawn: () => {
            spawned++;
            return 88001;
          },
        },
        alive: () => false,
        kill: () => {},
        connectorPids: () => [],
        installService: () => ({
          outcome: "installed",
          kind: "systemd-user",
          servicePath: "/tmp/x.service",
          messages: [],
        }),
        readServicePid: () => undefined,
        readStartTime: () => "st-svc",
        resolveHost: async () => ["104.16.0.1"],
        sleep: async () => {},
        log: (l) => logsA.push(l),
        manifestPath: env.manifestPath,
        statePath: env.statePath,
        exposeStatePath: env.exposeStatePath,
        configPath: env.configPath,
        logPath: env.logPath,
        cloudflaredHome: env.cloudflaredHome,
        configDir: env.configDir,
        skipHub: true,
        tunnelName: "custom-tun",
      });
      expect(codeA).toBe(1);
      expect(spawned).toBe(0);
      expect(logsA.join("\n")).not.toContain("✓ Cloudflare tunnel up");

      // Case B (Claude N2): just-signalled prior PID 94444 exits on SIGTERM, then reappears via readServicePid -> rejected by signalledPids, no spawn, exit 1.
      const prior = makeCfRecord({
        pid: 94444,
        startTime: "st-94444",
        tunnelName: "custom-tun",
        tunnelUuid: uuid,
        configPath: env.configPath,
      });
      writeCloudflaredState({ version: 2, tunnels: { "custom-tun": prior } }, env.statePath);
      const killed: number[] = [];
      let priorStopped = false;
      const rB = makeCfRunner([
        { code: 0, stdout: "cloudflared 2024.1.0\n", stderr: "" },
        { code: 0, stdout: JSON.stringify([{ id: uuid, name: "custom-tun" }]), stderr: "" },
        { code: 0, stdout: "", stderr: "" },
      ]);
      const codeB = await exposeCloudflareUp("vault.example.com", {
        runner: rB.runner,
        spawner: {
          spawn: () => {
            spawned++;
            return 88002;
          },
        },
        alive: (p) => p === 94444 && !priorStopped,
        kill: (p) => {
          killed.push(p);
          if (p === 94444) priorStopped = true;
        },
        connectorPids: () => [],
        installService: () => {
          priorStopped = false; // Simulate PID 94444 reappearing after install.
          return {
            outcome: "installed",
            kind: "systemd-user",
            servicePath: "/tmp/x.service",
            messages: [],
          };
        },
        readServicePid: () => 94444,
        readStartTime: () => "st-94444",
        resolveHost: async () => ["104.16.0.1"],
        sleep: async () => {},
        log: () => {},
        manifestPath: env.manifestPath,
        statePath: env.statePath,
        exposeStatePath: env.exposeStatePath,
        configPath: env.configPath,
        logPath: env.logPath,
        cloudflaredHome: env.cloudflaredHome,
        configDir: env.configDir,
        skipHub: true,
        tunnelName: "custom-tun",
      });
      expect(killed).toEqual([94444]);
      expect(codeB).toBe(1);
      expect(spawned).toBe(0);

      // Case C (Claude N1): prior was stale (50000 had st-old, now st-live); readServicePid still returns (50000, st-live) -> refused.
      const stalePrior = makeCfRecord({
        pid: 50000,
        startTime: "st-old",
        tunnelName: "custom-tun",
        tunnelUuid: uuid,
        configPath: env.configPath,
      });
      writeCloudflaredState({ version: 2, tunnels: { "custom-tun": stalePrior } }, env.statePath);
      const rC = makeCfRunner([
        { code: 0, stdout: "cloudflared 2024.1.0\n", stderr: "" },
        { code: 0, stdout: JSON.stringify([{ id: uuid, name: "custom-tun" }]), stderr: "" },
        { code: 0, stdout: "", stderr: "" },
      ]);
      const codeC = await exposeCloudflareUp("vault.example.com", {
        runner: rC.runner,
        spawner: {
          spawn: () => {
            spawned++;
            return 88003;
          },
        },
        alive: (p) => p === 50000,
        kill: () => {
          throw new Error("must not kill stale prior");
        },
        connectorPids: () => [],
        installService: () => ({
          outcome: "installed",
          kind: "systemd-user",
          servicePath: "/tmp/x.service",
          messages: [],
        }),
        readServicePid: () => 50000,
        readStartTime: () => "st-live",
        resolveHost: async () => ["104.16.0.1"],
        sleep: async () => {},
        log: () => {},
        manifestPath: env.manifestPath,
        statePath: env.statePath,
        exposeStatePath: env.exposeStatePath,
        configPath: env.configPath,
        logPath: env.logPath,
        cloudflaredHome: env.cloudflaredHome,
        configDir: env.configDir,
        skipHub: true,
        tunnelName: "custom-tun",
      });
      expect(codeC).toBe(1);
      expect(spawned).toBe(0);
    } finally {
      env.cleanup();
    }
  });

  test("#5 R7 Claude-N1: installConnectorService restarts an existing Linux systemd unit and surfaces restart failure", () => {
    const unitPath = "/home/op/.config/systemd/user/parachute-cloudflared-custom-tun.service";
    const files = new Map<string, string>([[unitPath, "[Unit]\n"]]);
    const calls: string[][] = [];
    const res = installConnectorService({
      tunnelName: "custom-tun",
      configPath: "/tmp/config.yml",
      logPath: "/tmp/cf.log",
      deps: {
        platform: "linux",
        getuid: () => 1000,
        homeDir: () => "/home/op",
        userName: () => "op",
        which: (b) => `/usr/bin/${b}`,
        run: (cmd) => {
          calls.push([...cmd]);
          return { code: 0, stdout: "", stderr: "" };
        },
        writeFile: (p, c) => void files.set(p, c),
        removeFile: (p) => void files.delete(p),
        readFile: (p) => files.get(p),
        exists: (p) => files.has(p),
      },
    });
    expect(res.outcome).toBe("installed");
    expect(res.restartFailed).toBeUndefined();
    expect(calls).toContainEqual([
      "systemctl",
      "--user",
      "restart",
      "parachute-cloudflared-custom-tun.service",
    ]);

    const resFail = installConnectorService({
      tunnelName: "custom-tun",
      configPath: "/tmp/config.yml",
      logPath: "/tmp/cf.log",
      deps: {
        platform: "linux",
        getuid: () => 1000,
        homeDir: () => "/home/op",
        userName: () => "op",
        which: (b) => `/usr/bin/${b}`,
        run: (cmd) => {
          if (cmd.includes("restart")) return { code: 1, stdout: "", stderr: "boom" };
          return { code: 0, stdout: "", stderr: "" };
        },
        writeFile: (p, c) => void files.set(p, c),
        removeFile: (p) => void files.delete(p),
        readFile: (p) => files.get(p),
        exists: (p) => files.has(p),
      },
    });
    expect(resFail.restartFailed).toBe(true);
    expect(resFail.messages.join("\n")).toContain("boom");

    // readConnectorServicePid parses Linux MainPID and macOS launchctl print.
    expect(
      readConnectorServicePid({
        tunnelName: "custom-tun",
        deps: {
          platform: "linux",
          getuid: () => 1000,
          homeDir: () => "/home/op",
          userName: () => "op",
          which: () => "/usr/bin/systemctl",
          run: () => ({ code: 0, stdout: "54321\n", stderr: "" }),
          writeFile: () => {},
          removeFile: () => {},
          readFile: () => undefined,
          exists: () => false,
        },
      }),
    ).toBe(54321);
    expect(
      readConnectorServicePid({
        tunnelName: "custom-tun",
        deps: {
          platform: "darwin",
          getuid: () => 501,
          homeDir: () => "/home/op",
          userName: () => "op",
          which: () => "/bin/launchctl",
          run: () => ({ code: 0, stdout: "state = running\n\tpid = 65432\n", stderr: "" }),
          writeFile: () => {},
          removeFile: () => {},
          readFile: () => undefined,
          exists: () => false,
        },
      }),
    ).toBe(65432);
    expect(
      readConnectorServicePid({
        tunnelName: "../bad",
        deps: {
          platform: "linux",
          getuid: () => 1000,
          homeDir: () => "/home/op",
          userName: () => "op",
          which: () => "/usr/bin/systemctl",
          run: () => {
            throw new Error("must not run");
          },
          writeFile: () => {},
          removeFile: () => {},
          readFile: () => undefined,
          exists: () => false,
        },
      }),
    ).toBeUndefined();
  });

  test("#5 R7 Codex-N4: concurrent state update written during provisioning is preserved", async () => {
    const env = makeCfEnv();
    try {
      const uuid = "55555555-6666-7777-8888-999999999999";
      const concurrent = makeCfRecord({
        pid: 77001,
        startTime: "st-conc",
        tunnelName: "other-tun",
        hostname: "other.example.com",
      });
      const { runner } = makeCfRunner([
        { code: 0, stdout: "cloudflared 2024.1.0\n", stderr: "" },
        { code: 0, stdout: "[]", stderr: "" },
        { code: 0, stdout: `Created tunnel custom-tun with id ${uuid}\n`, stderr: "" },
        { code: 0, stdout: "", stderr: "" },
      ]);
      const code = await exposeCloudflareUp("vault.example.com", {
        runner,
        spawner: { spawn: () => 77002 },
        alive: () => false,
        kill: () => {},
        connectorPids: () => [],
        readStartTime: () => "st-77002",
        resolveHost: async () => {
          // Simulate a concurrent `up` for another tunnel finishing before we write state.
          writeCloudflaredState(
            { version: 2, tunnels: { "other-tun": concurrent } },
            env.statePath,
          );
          return ["104.16.0.1"];
        },
        log: () => {},
        manifestPath: env.manifestPath,
        statePath: env.statePath,
        exposeStatePath: env.exposeStatePath,
        configPath: env.configPath,
        logPath: env.logPath,
        cloudflaredHome: env.cloudflaredHome,
        configDir: env.configDir,
        skipHub: true,
        tunnelName: "custom-tun",
      });
      expect(code).toBe(0);
      const st = readCloudflaredState(env.statePath);
      expect(findTunnelRecord(st, "other-tun")).toEqual(concurrent);
      expect(findTunnelRecord(st, "custom-tun")?.startTime).toBe("st-77002");
    } finally {
      env.cleanup();
    }
  });

  test("#5 R7 Claude-N3: off refuses to clear state when a mismatched PID still appears in connectorPids", async () => {
    const env = makeCfEnv();
    try {
      const rec = makeCfRecord({
        pid: 51000,
        startTime: "st-old",
        tunnelName: "custom-tun",
        configPath: env.configPath,
      });
      writeCloudflaredState({ version: 2, tunnels: { "custom-tun": rec } }, env.statePath);
      const killed: number[] = [];
      const code = await exposeCloudflareOff({
        statePath: env.statePath,
        exposeStatePath: env.exposeStatePath,
        configDir: env.configDir,
        alive: (p) => p === 51000,
        readStartTime: () => "st-new",
        connectorPids: () => [51000],
        forcePid: 51000,
        kill: (p) => killed.push(p),
        removeService: () => ({ removed: false, messages: [] }),
        log: () => {},
      });
      expect(code).toBe(1);
      expect(killed).toEqual([]);
      expect(existsSync(env.statePath)).toBe(true);

      // When NOT in connectorPids (reused by unrelated process), clears stale state without signalling.
      const code2 = await exposeCloudflareOff({
        statePath: env.statePath,
        exposeStatePath: env.exposeStatePath,
        configDir: env.configDir,
        alive: (p) => p === 51000,
        readStartTime: () => "st-new",
        connectorPids: () => [],
        kill: (p) => killed.push(p),
        removeService: () => ({ removed: false, messages: [] }),
        log: () => {},
      });
      expect(code2).toBe(0);
      expect(killed).toEqual([]);
      expect(existsSync(env.statePath)).toBe(false);
    } finally {
      env.cleanup();
    }
  });

  test("#5 R7 Claude-N4: failed orphan kill (EPERM) aborts before stopping the working prior connector", async () => {
    const env = makeCfEnv();
    try {
      const uuid = "66666666-7777-8888-9999-000000000000";
      writeFileSync(join(env.cloudflaredHome, `${uuid}.json`), "{}");
      const prior = makeCfRecord({
        pid: 81001,
        startTime: "st-81001",
        tunnelName: "custom-tun",
        tunnelUuid: uuid,
        configPath: env.configPath,
      });
      writeCloudflaredState({ version: 2, tunnels: { "custom-tun": prior } }, env.statePath);
      const { runner } = makeCfRunner([
        { code: 0, stdout: "cloudflared 2024.1.0\n", stderr: "" },
        { code: 0, stdout: JSON.stringify([{ id: uuid, name: "custom-tun" }]), stderr: "" },
        { code: 0, stdout: "", stderr: "" },
      ]);
      const killed: number[] = [];
      const code = await exposeCloudflareUp("vault.example.com", {
        runner,
        spawner: { spawn: () => 81099 },
        alive: (p) => p === 81001 || p === 81002,
        readStartTime: (p) => (p === 81001 ? "st-81001" : "st-81002"),
        connectorPids: () => [81002],
        forcePid: 81002,
        kill: (p) => {
          killed.push(p);
          if (p === 81002) {
            const e = new Error("Operation not permitted") as NodeJS.ErrnoException;
            e.code = "EPERM";
            throw e;
          }
        },
        resolveHost: async () => ["104.16.0.1"],
        log: () => {},
        manifestPath: env.manifestPath,
        statePath: env.statePath,
        exposeStatePath: env.exposeStatePath,
        configPath: env.configPath,
        logPath: env.logPath,
        cloudflaredHome: env.cloudflaredHome,
        configDir: env.configDir,
        skipHub: true,
        tunnelName: "custom-tun",
      });
      expect(code).toBe(1);
      expect(killed).toEqual([81002]); // prior 81001 was NOT stopped
      expect(readCloudflaredState(env.statePath)?.tunnels["custom-tun"]).toEqual(prior);
    } finally {
      env.cleanup();
    }
  });

  test("#11 & Rule 5: connector log refuses symlink/FIFO, state file refuses symlink/oversize and bad tunnelName", () => {
    const env = makeCfEnv();
    try {
      const victim = join(env.root, "victim.txt");
      writeFileSync(victim, "KEEP\n");
      const linkLog = join(env.configDir, "link.log");
      symlinkSync(victim, linkLog);
      expect(() => defaultCloudflaredSpawner.spawn(["true"], linkLog)).toThrow();
      expect(readFileSync(victim, "utf8")).toBe("KEEP\n");

      const fifoLog = join(env.configDir, "fifo.log");
      expect(Bun.spawnSync(["mkfifo", fifoLog]).exitCode).toBe(0);
      expect(() => defaultCloudflaredSpawner.spawn(["true"], fifoLog)).toThrow();

      const outsideState = join(env.root, "outside-state.json");
      writeFileSync(outsideState, JSON.stringify({ version: 2, tunnels: {} }));
      symlinkSync(outsideState, env.statePath);
      expect(() => readCloudflaredState(env.statePath)).toThrow(CloudflaredStateError);
      rmSync(env.statePath);

      writeFileSync(env.statePath, " ".repeat(300 * 1024));
      expect(() => readCloudflaredState(env.statePath)).toThrow(CloudflaredStateError);

      for (const bad of ["../escape", "a/b", "bad..name"]) {
        writeFileSync(
          env.statePath,
          JSON.stringify({ version: 2, tunnels: { [bad]: makeCfRecord({ tunnelName: bad }) } }),
        );
        expect(() => readCloudflaredState(env.statePath)).toThrow(CloudflaredStateError);
        expect(removeConnectorService({ tunnelName: bad }).removed).toBe(false);
      }
    } finally {
      env.cleanup();
    }
  });

  test("Rule 6: orphan sweep uses pgrep -af on Linux, ps with LC_ALL=C TZ=UTC on macOS, exact argv matching, and surfaces EPERM", () => {
    const cfg = "/tmp/my dir/config.yml";
    const uuid = "12345678-1234-1234-1234-1234567890ab";
    expect(
      matchesCloudflaredArgv(
        ["/usr/local/bin/cloudflared", "tunnel", "--config", cfg, "run"],
        uuid,
        cfg,
      ),
    ).toBe(true);
    expect(
      matchesCloudflaredArgv(["cloudflared", "tunnel", `--config=${cfg}`, "run"], uuid, cfg),
    ).toBe(true);
    expect(matchesCloudflaredArgv(["cloudflared", "tunnel", "run", uuid], uuid, cfg)).toBe(true);
    expect(
      matchesCloudflaredArgv(["cloudflared", "tunnel", "--config", `${cfg}.bak`, "run"], uuid, cfg),
    ).toBe(false);
    expect(
      matchesCloudflaredArgv(["cloudflared", "tunnel", "run", `${uuid}-extra`], uuid, cfg),
    ).toBe(false);
    expect(
      matchesCloudflaredArgv(["bash", "-c", `cloudflared tunnel --config "${cfg}" run`], uuid, cfg),
    ).toBe(false);
    expect(matchesCloudflaredArgv(["cloudflared", "tunnel", "info", uuid], uuid, cfg)).toBe(false);
    expect(
      matchesCloudflaredArgv(
        ["cloudflared", "tunnel", "--config", "/other/config.yml", "run", uuid],
        uuid,
        cfg,
      ),
    ).toBe(true);
    expect(
      matchesCloudflaredArgv(
        ["cloudflared", "tunnel", "--config", cfg, "--config", "/other/config.yml", "run"],
        uuid,
        cfg,
      ),
    ).toBe(false);

    const linuxCalls: Array<{ cmd: string; args: string[] }> = [];
    const linuxPids = findConnectorPids(uuid, cfg, {
      platform: "linux",
      spawnSyncImpl: ((cmd: string, args: string[]) => {
        linuxCalls.push({ cmd, args });
        return {
          status: 0,
          stdout: "2222 /usr/local/bin/cloudflared\n3333 /usr/local/bin/cloudflared\n",
          stderr: "",
        };
      }) as unknown as typeof import("node:child_process").spawnSync,
      readCmdline: (pid) =>
        pid === 2222
          ? ["/usr/local/bin/cloudflared", "tunnel", "--config", cfg, "run"]
          : ["/usr/local/bin/cloudflared", "tunnel", "--config", `${cfg}.bak`, "run"],
    });
    expect(linuxCalls).toEqual([{ cmd: "pgrep", args: ["-af", "cloudflared"] }]);
    expect(linuxPids).toEqual([2222]);

    const macCalls: Array<{ cmd: string; args: string[]; env?: NodeJS.ProcessEnv }> = [];
    const macPids = findConnectorPids(uuid, cfg, {
      platform: "darwin",
      env: { LC_ALL: "fr_FR.UTF-8", TZ: "America/Denver" },
      spawnSyncImpl: ((cmd: string, args: string[], opts: { env?: NodeJS.ProcessEnv }) => {
        macCalls.push({ cmd, args, env: opts.env });
        return {
          status: 0,
          stdout: `4444 /usr/local/bin/cloudflared tunnel --config ${cfg} run\n5555 grep ${uuid}\n`,
          stderr: "",
        };
      }) as unknown as typeof import("node:child_process").spawnSync,
    });
    expect(macCalls[0]!.cmd).toBe("ps");
    expect(macCalls[0]!.env?.LC_ALL).toBe("C");
    expect(macCalls[0]!.env?.TZ).toBe("UTC");
    expect(macPids).toEqual([4444]);

    expect(
      defaultProbeAlive(4242, () => {
        const e = new Error("Operation not permitted") as NodeJS.ErrnoException;
        e.code = "EPERM";
        throw e;
      }),
    ).toBe("eperm");
    expect(
      defaultProbeAlive(4242, () => {
        const e = new Error("No such process") as NodeJS.ErrnoException;
        e.code = "ESRCH";
        throw e;
      }),
    ).toBe("dead");
  });

  test("Rule 9 & Claude-N5/N6: --force-pid is forwarded on Cloudflare paths, rejected on Tailscale picker/auto-pick, and allowed on expose public off --skip-provider-check", async () => {
    const h = makeDir("pcli-cf-cli-");
    try {
      // Interactive picker: choosing Tailscale with forcePid rejects instead of dropping.
      let tsCalled = false;
      const intLogs: string[] = [];
      const intCode = await exposePublicInteractive({
        cloudflareOpts: { forcePid: 4242, tunnelName: "my-tun" },
        log: (l) => intLogs.push(l),
        prompt: async () => "1",
        cloudflaredHome: join(h.dir, "cf"),
        lastProviderPath: join(h.dir, "last.json"),
        runner: async (cmd) =>
          cmd[0] === "tailscale" && cmd[1] === "version"
            ? { code: 0, stdout: "1.80.0\n", stderr: "" }
            : cmd[0] === "tailscale"
              ? {
                  code: 0,
                  stdout: JSON.stringify({
                    Self: {
                      DNSName: "box.ts.net.",
                      CapMap: { "https://tailscale.com/cap/funnel": ["*"] },
                    },
                  }),
                  stderr: "",
                }
              : { code: 127, stdout: "", stderr: "" },
        exposePublicImpl: async () => {
          tsCalled = true;
          return 0;
        },
        exposeCloudflareUpImpl: async () => 0,
      });
      expect(intCode).toBe(1);
      expect(tsCalled).toBe(false);
      expect(intLogs.join("\n")).toContain("--force-pid");

      // Auto-pick: only tailnet ready with forcePid rejects instead of dropping.
      const autoLogs: string[] = [];
      const autoCode = await exposePublicAutoPick({
        cloudflareOpts: { forcePid: 4242 },
        log: (l) => autoLogs.push(l),
        detectProvidersImpl: async () => ({
          tailnet: { available: true, loggedIn: true, funnelEnabled: true },
          cloudflare: { available: false, loggedIn: false },
        }),
        exposePublicImpl: async () => {
          tsCalled = true;
          return 0;
        },
        exposeCloudflareUpImpl: async () => 0,
      });
      expect(autoCode).toBe(1);
      expect(tsCalled).toBe(false);
      expect(autoLogs.join("\n")).toContain("--force-pid");

      // CLI flags: Claude N5 (`expose public off --skip-provider-check --force-pid 4242` is NOT rejected).
      const hubCli = resolve(import.meta.dir, "..", "cli.ts");
      const run = async (args: string[]) => {
        const proc = Bun.spawn([process.execPath, hubCli, ...args], {
          stdout: "pipe",
          stderr: "pipe",
          env: { ...process.env, HOME: h.dir, PARACHUTE_HOME: h.dir },
        });
        const [stdout, stderr, code] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
          proc.exited,
        ]);
        return { code, stdout, stderr };
      };
      const offSkip = await run([
        "expose",
        "public",
        "off",
        "--skip-provider-check",
        "--force-pid",
        "4242",
      ]);
      expect(offSkip.code).toBe(0);
      expect(offSkip.stderr).not.toContain("only applies to Cloudflare");

      for (const bad of [
        ["expose", "public", "--tailnet", "--force-pid", "4242"],
        ["expose", "tailnet", "--force-pid", "4242"],
        ["expose", "public", "--skip-provider-check", "--force-pid", "4242"],
        ["expose", "public", "--cloudflare", "--force-pid", "1"],
        ["expose", "public", "--cloudflare", "--force-pid", "abc"],
      ]) {
        const res = await run(bad);
        expect(res.code).toBe(1);
      }
      const help = await run(["expose", "--help"]);
      expect(help.code).toBe(0);
      expect(help.stdout).toContain("--force-pid");
    } finally {
      h.cleanup();
    }
  });

  test("R2 Claude-N1: service-managed connectors use service manager identity across reboot/restart and never receive raw signals", async () => {
    const env = makeCfEnv();
    try {
      const uuid = "77777777-8888-9999-aaaa-bbbbbbbbbbbb";
      writeFileSync(join(env.cloudflaredHome, `${uuid}.json`), "{}");
      // Prior record from before reboot: old PID 74001 has no startTime (or reused PID).
      const prior = makeCfRecord({
        pid: 74001,
        startTime: "st-before-reboot",
        tunnelName: "custom-tun",
        tunnelUuid: uuid,
        configPath: env.configPath,
        serviceManaged: true,
      });
      writeCloudflaredState({ version: 2, tunnels: { "custom-tun": prior } }, env.statePath);

      // Re-expose after reboot: service manager reports restarted PID 74002,
      // which also appears in connectorPids. 74001 is alive as an unrelated process.
      const killed: number[] = [];
      let installCalls = 0;
      const { runner } = makeCfRunner([
        { code: 0, stdout: "cloudflared 2024.1.0\n", stderr: "" },
        { code: 0, stdout: JSON.stringify([{ id: uuid, name: "custom-tun" }]), stderr: "" },
        { code: 0, stdout: "", stderr: "" },
      ]);
      const upCode = await exposeCloudflareUp("vault.example.com", {
        runner,
        spawner: {
          spawn: () => {
            throw new Error("must not spawn transient connector for service-managed unit");
          },
        },
        alive: (p) => p === 74001 || p === 74002,
        readStartTime: (p) => (p === 74001 ? "st-unrelated-after-reboot" : "st-74002"),
        kill: (p) => killed.push(p),
        connectorPids: () => [74002],
        readServicePid: () => 74002,
        installService: () => {
          installCalls++;
          return {
            outcome: "installed",
            kind: "systemd-user",
            servicePath: "/tmp/x.service",
            messages: [],
          };
        },
        resolveHost: async () => ["104.16.0.1"],
        sleep: async () => {},
        log: () => {},
        manifestPath: env.manifestPath,
        statePath: env.statePath,
        exposeStatePath: env.exposeStatePath,
        configPath: env.configPath,
        logPath: env.logPath,
        cloudflaredHome: env.cloudflaredHome,
        configDir: env.configDir,
        skipHub: true,
        tunnelName: "custom-tun",
      });
      expect(upCode).toBe(0);
      expect(installCalls).toBe(1);
      expect(killed).toEqual([]);
      expect(findTunnelRecord(readCloudflaredState(env.statePath), "custom-tun")?.pid).toBe(74002);
      expect(findTunnelRecord(readCloudflaredState(env.statePath), "custom-tun")?.startTime).toBe(
        "st-74002",
      );

      // Off after reboot: service manager stops 74002 cleanly; never sends raw signal.
      let servicePid: number | undefined = 74002;
      let removeCalls = 0;
      const offCode = await exposeCloudflareOff({
        statePath: env.statePath,
        exposeStatePath: env.exposeStatePath,
        configDir: env.configDir,
        alive: (p) => p === servicePid || p === 74001,
        readStartTime: (p) => (p === 74002 ? "st-74002" : "st-unrelated-after-reboot"),
        kill: (p) => killed.push(p),
        connectorPids: () => (servicePid ? [servicePid] : []),
        readServicePid: () => servicePid,
        removeService: () => {
          removeCalls++;
          servicePid = undefined;
          return { removed: true, messages: ["removed"] };
        },
        sleep: async () => {},
        log: () => {},
      });
      expect(offCode).toBe(0);
      expect(removeCalls).toBe(1);
      expect(killed).toEqual([]);
      expect(existsSync(env.statePath)).toBe(false);

      // Off when service manager reports it STILL running after removeService: fails, keeps state, never raw-signals.
      const recStill = makeCfRecord({
        pid: 74001,
        tunnelName: "custom-tun",
        tunnelUuid: uuid,
        configPath: env.configPath,
        serviceManaged: true,
      });
      writeCloudflaredState({ version: 2, tunnels: { "custom-tun": recStill } }, env.statePath);
      const offStill = await exposeCloudflareOff({
        statePath: env.statePath,
        exposeStatePath: env.exposeStatePath,
        configDir: env.configDir,
        alive: (p) => p === 74002,
        readStartTime: () => "st-74002",
        kill: (p) => killed.push(p),
        connectorPids: () => [74002],
        readServicePid: () => 74002,
        removeService: () => ({ removed: true, messages: ["removed"] }),
        sleep: async () => {},
        log: () => {},
      });
      expect(offStill).toBe(1);
      expect(killed).toEqual([]);
      expect(existsSync(env.statePath)).toBe(true);

      // Off with an extra rogue PID (74099) alongside managed PID (74002) refuses only the rogue PID.
      const rogueLogs: string[] = [];
      const offRogue = await exposeCloudflareOff({
        statePath: env.statePath,
        exposeStatePath: env.exposeStatePath,
        configDir: env.configDir,
        alive: (p) => p === 74002 || p === 74099,
        readStartTime: (p) => `st-${p}`,
        readCommand: () => "cloudflared",
        kill: (p) => killed.push(p),
        connectorPids: () => [74002, 74099],
        readServicePid: () => 74002,
        removeService: () => ({ removed: true, messages: [] }),
        sleep: async () => {},
        log: (l) => rogueLogs.push(l),
      });
      expect(offRogue).toBe(1);
      expect(killed).toEqual([]);
      expect(rogueLogs.join("\n")).toContain("74099");
      expect(rogueLogs.join("\n")).not.toContain("PID 74002");

      // Legacy service-managed record migrated on up: stopped via removeService, no raw signal.
      const legacySvc = makeCfRecord({
        pid: 74001,
        tunnelName: "parachute",
        tunnelUuid: "legacy-svc-uuid",
        configPath: join(env.configDir, "cloudflared", "parachute", "config.yml"),
        serviceManaged: true,
      });
      writeCloudflaredState({ version: 2, tunnels: { parachute: legacySvc } }, env.statePath);
      let legacyPid: number | undefined = 74003;
      let legacyRemoved = 0;
      const rLeg = makeCfRunner([
        { code: 0, stdout: "cloudflared 2024.1.0\n", stderr: "" },
        { code: 0, stdout: JSON.stringify([{ id: uuid, name: "custom-tun" }]), stderr: "" },
        { code: 0, stdout: "", stderr: "" },
      ]);
      const legCode = await exposeCloudflareUp("vault.example.com", {
        runner: rLeg.runner,
        spawner: { spawn: () => 74100 },
        alive: (p) => p === legacyPid,
        readStartTime: (p) => `st-${p}`,
        kill: (p) => killed.push(p),
        connectorPids: () => (legacyPid ? [legacyPid] : []),
        readServicePid: ({ tunnelName }) => (tunnelName === "parachute" ? legacyPid : undefined),
        removeService: ({ tunnelName }) => {
          if (tunnelName === "parachute") {
            legacyRemoved++;
            legacyPid = undefined;
            return { removed: true, messages: [] };
          }
          return { removed: false, messages: [] };
        },
        resolveHost: async () => ["104.16.0.1"],
        sleep: async () => {},
        log: () => {},
        manifestPath: env.manifestPath,
        statePath: env.statePath,
        exposeStatePath: env.exposeStatePath,
        configPath: env.configPath,
        logPath: env.logPath,
        cloudflaredHome: env.cloudflaredHome,
        configDir: env.configDir,
        skipHub: true,
        tunnelName: "custom-tun",
      });
      expect(legCode).toBe(0);
      expect(legacyRemoved).toBe(1);
      expect(killed).toEqual([]);
      expect(findTunnelRecord(readCloudflaredState(env.statePath), "parachute")).toBeUndefined();
      expect(findTunnelRecord(readCloudflaredState(env.statePath), "custom-tun")?.pid).toBe(74100);
    } finally {
      env.cleanup();
    }
  });

  test("R2 Codex-N2 & N3: config.yml and connector log refuse symlinked leaf and parent directories before routeDns/spawn", async () => {
    const env = makeCfEnv();
    try {
      const outside = join(env.root, "outside");
      mkdirSync(outside, { recursive: true });
      const victim = join(outside, "victim.txt");
      writeFileSync(victim, "ORIGINAL\n");

      // Case 1: symlink at cloudflared/<tunnel>/config.yml
      const tunDir = join(env.configDir, "cloudflared", "custom-tun");
      mkdirSync(tunDir, { recursive: true });
      symlinkSync(victim, env.configPath);
      expect(() =>
        writeConfig(
          {
            tunnelUuid: "u",
            credentialsFile: "/tmp/c.json",
            hostname: "vault.example.com",
            servicePort: 1939,
          },
          env.configPath,
        ),
      ).toThrow();
      expect(readFileSync(victim, "utf8")).toBe("ORIGINAL\n");

      const uuid = "88888888-9999-aaaa-bbbb-cccccccccccc";
      writeFileSync(join(env.cloudflaredHome, `${uuid}.json`), "{}");
      const r1 = makeCfRunner([
        { code: 0, stdout: "cloudflared 2024.1.0\n", stderr: "" },
        { code: 0, stdout: JSON.stringify([{ id: uuid, name: "custom-tun" }]), stderr: "" },
        { code: 0, stdout: "", stderr: "" },
      ]);
      const upLinkCfg = await exposeCloudflareUp("vault.example.com", {
        runner: r1.runner,
        spawner: { spawn: () => 88101 },
        alive: () => false,
        kill: () => {},
        connectorPids: () => [],
        log: () => {},
        manifestPath: env.manifestPath,
        statePath: env.statePath,
        exposeStatePath: env.exposeStatePath,
        configPath: env.configPath,
        logPath: env.logPath,
        cloudflaredHome: env.cloudflaredHome,
        configDir: env.configDir,
        skipHub: true,
        tunnelName: "custom-tun",
      });
      expect(upLinkCfg).toBe(1);
      expect(r1.calls).toHaveLength(1);
      expect(readFileSync(victim, "utf8")).toBe("ORIGINAL\n");

      // Case 2: symlinked cloudflared/<tunnel> directory blocks both writeConfig and defaultCloudflaredSpawner
      rmSync(tunDir, { recursive: true, force: true });
      symlinkSync(outside, tunDir);
      expect(() =>
        writeConfig(
          {
            tunnelUuid: "u",
            credentialsFile: "/tmp/c.json",
            hostname: "vault.example.com",
            servicePort: 1939,
          },
          env.configPath,
        ),
      ).toThrow();
      expect(existsSync(join(outside, "config.yml"))).toBe(false);
      expect(() => defaultCloudflaredSpawner.spawn(["true"], env.logPath)).toThrow();
      expect(existsSync(join(outside, "cloudflared.log"))).toBe(false);

      const r2 = makeCfRunner([
        { code: 0, stdout: "cloudflared 2024.1.0\n", stderr: "" },
        { code: 0, stdout: JSON.stringify([{ id: uuid, name: "custom-tun" }]), stderr: "" },
        { code: 0, stdout: "", stderr: "" },
      ]);
      const upLinkDir = await exposeCloudflareUp("vault.example.com", {
        runner: r2.runner,
        spawner: { spawn: () => 88102 },
        alive: () => false,
        kill: () => {},
        connectorPids: () => [],
        log: () => {},
        manifestPath: env.manifestPath,
        statePath: env.statePath,
        exposeStatePath: env.exposeStatePath,
        configPath: env.configPath,
        logPath: env.logPath,
        cloudflaredHome: env.cloudflaredHome,
        configDir: env.configDir,
        skipHub: true,
        tunnelName: "custom-tun",
      });
      expect(upLinkDir).toBe(1);
      expect(r2.calls).toHaveLength(1);
      expect(existsSync(join(outside, "config.yml"))).toBe(false);
      expect(existsSync(join(outside, "cloudflared.log"))).toBe(false);
    } finally {
      env.cleanup();
    }
  });

  test("R2 Codex-N4: SIGTERM-ignoring connector is reported still running, keeps state, and prevents duplicate spawn", async () => {
    const env = makeCfEnv();
    try {
      const uuid = "99999999-aaaa-bbbb-cccc-dddddddddddd";
      writeFileSync(join(env.cloudflaredHome, `${uuid}.json`), "{}");
      const rec = makeCfRecord({
        pid: 91001,
        startTime: "st-91001",
        tunnelName: "custom-tun",
        tunnelUuid: uuid,
        configPath: env.configPath,
      });
      writeCloudflaredState({ version: 2, tunnels: { "custom-tun": rec } }, env.statePath);
      writeFileSync(
        env.exposeStatePath,
        JSON.stringify({
          version: 1,
          layer: "public",
          mode: "subdomain",
          canonicalFqdn: "vault.example.com",
          port: 1939,
          funnel: false,
          entries: [],
          hubOrigin: "https://vault.example.com",
        }),
      );

      // off: 91001 ignores SIGTERM (stays alive) -> exit 1, keep state and expose-state.
      const offLogs: string[] = [];
      const offCode = await exposeCloudflareOff({
        statePath: env.statePath,
        exposeStatePath: env.exposeStatePath,
        configDir: env.configDir,
        alive: (p) => p === 91001,
        readStartTime: () => "st-91001",
        kill: () => {},
        connectorPids: () => [],
        removeService: () => ({ removed: false, messages: [] }),
        sleep: async () => {},
        log: (l) => offLogs.push(l),
      });
      expect(offCode).toBe(1);
      expect(existsSync(env.statePath)).toBe(true);
      expect(existsSync(env.exposeStatePath)).toBe(true);
      expect(offLogs.join("\n")).toMatch(/still running/i);
      expect(offLogs.join("\n")).not.toContain("no longer reachable through this machine");

      // up: prior 91001 ignores SIGTERM -> exit 1, no installService, no spawn, state unchanged.
      let spawned = 0;
      let installed = 0;
      const upLogs: string[] = [];
      const { runner } = makeCfRunner([
        { code: 0, stdout: "cloudflared 2024.1.0\n", stderr: "" },
        { code: 0, stdout: JSON.stringify([{ id: uuid, name: "custom-tun" }]), stderr: "" },
        { code: 0, stdout: "", stderr: "" },
      ]);
      const upCode = await exposeCloudflareUp("vault.example.com", {
        runner,
        spawner: {
          spawn: () => {
            spawned++;
            return 91002;
          },
        },
        alive: (p) => p === 91001,
        readStartTime: () => "st-91001",
        kill: () => {},
        connectorPids: () => [],
        installService: () => {
          installed++;
          return { outcome: "fallback", messages: [] };
        },
        resolveHost: async () => ["104.16.0.1"],
        sleep: async () => {},
        log: (l) => upLogs.push(l),
        manifestPath: env.manifestPath,
        statePath: env.statePath,
        exposeStatePath: env.exposeStatePath,
        configPath: env.configPath,
        logPath: env.logPath,
        cloudflaredHome: env.cloudflaredHome,
        configDir: env.configDir,
        skipHub: true,
        tunnelName: "custom-tun",
      });
      expect(upCode).toBe(1);
      expect(installed).toBe(0);
      expect(spawned).toBe(0);
      expect(findTunnelRecord(readCloudflaredState(env.statePath), "custom-tun")).toEqual(rec);
      expect(upLogs.join("\n")).toMatch(/still running/i);
    } finally {
      env.cleanup();
    }
  });

  test("R2 Codex-N5: concurrent replacement of the same tunnel during off preserves the replacement record and expose-state", async () => {
    const env = makeCfEnv();
    try {
      const oldRec = makeCfRecord({
        pid: 92001,
        startTime: "st-old",
        tunnelName: "custom-tun",
        startedAt: "2026-12-31T00:00:00.000Z",
        configPath: env.configPath,
      });
      const newRec = makeCfRecord({
        pid: 92099,
        startTime: "st-new",
        tunnelName: "custom-tun",
        startedAt: "2026-12-31T00:01:00.000Z",
        configPath: env.configPath,
      });
      writeCloudflaredState({ version: 2, tunnels: { "custom-tun": oldRec } }, env.statePath);
      writeFileSync(
        env.exposeStatePath,
        JSON.stringify({
          version: 1,
          layer: "public",
          mode: "subdomain",
          canonicalFqdn: "vault.example.com",
          port: 1939,
          funnel: false,
          entries: [],
          hubOrigin: "https://vault.example.com",
        }),
      );
      let oldAlive = true;
      const logsOut: string[] = [];
      const code = await exposeCloudflareOff({
        statePath: env.statePath,
        exposeStatePath: env.exposeStatePath,
        configDir: env.configDir,
        alive: (p) => p === 92001 && oldAlive,
        readStartTime: (p) => (p === 92001 ? "st-old" : "st-new"),
        kill: () => {
          oldAlive = false;
        },
        connectorPids: () => [],
        removeService: () => {
          // Concurrent `up` replaces the record for the same tunnel name.
          writeCloudflaredState({ version: 2, tunnels: { "custom-tun": newRec } }, env.statePath);
          return { removed: false, messages: [] };
        },
        sleep: async () => {},
        log: (l) => logsOut.push(l),
      });
      expect(code).toBe(1);
      expect(findTunnelRecord(readCloudflaredState(env.statePath), "custom-tun")).toEqual(newRec);
      expect(existsSync(env.exposeStatePath)).toBe(true);
      expect(logsOut.join("\n")).toMatch(/replaced concurrently/i);
    } finally {
      env.cleanup();
    }
  });

  test("R2 Codex-N6: macOS ps parser matches cloudflared only as exact argv[0], never inside wrapper commands", () => {
    const cfg = "/tmp/my dir/config.yml";
    const uuid = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    const pids = findConnectorPids(uuid, cfg, {
      platform: "darwin",
      spawnSyncImpl: (() => ({
        status: 0,
        stdout: [
          `1001 /bin/sh -c /usr/local/bin/cloudflared tunnel --config ${cfg} run`,
          `1002 /usr/bin/env /usr/local/bin/cloudflared tunnel --config ${cfg} run`,
          `1003 sudo /usr/local/bin/cloudflared tunnel run ${uuid}`,
          `1004 /usr/local/bin/cloudflared tunnel --config ${cfg} run`,
        ].join("\n"),
        stderr: "",
      })) as unknown as typeof import("node:child_process").spawnSync,
    });
    expect(pids).toEqual([1004]);
  });

  test("R2 Codex-N7: refusal diagnostics never print argv credentials", async () => {
    const env = makeCfEnv();
    const secret = "SUPER_SECRET_TOKEN_XYZ_987654";
    const proc = Bun.spawn(
      [process.execPath, "-e", "setTimeout(()=>{}, 30000)", "--token", secret],
      {
        stdout: "ignore",
        stderr: "ignore",
      },
    );
    try {
      const rec = makeCfRecord({
        pid: proc.pid,
        tunnelName: "custom-tun",
        configPath: env.configPath,
      });
      writeCloudflaredState({ version: 2, tunnels: { "custom-tun": rec } }, env.statePath);
      const logsOut: string[] = [];
      const code = await exposeCloudflareOff({
        statePath: env.statePath,
        exposeStatePath: env.exposeStatePath,
        configDir: env.configDir,
        connectorPids: () => [],
        removeService: () => ({ removed: false, messages: [] }),
        log: (l) => logsOut.push(l),
      });
      expect(code).toBe(1);
      const out = logsOut.join("\n");
      expect(out).not.toContain(secret);
      expect(out).not.toContain("--token");

      const injLogs: string[] = [];
      const code2 = await exposeCloudflareOff({
        statePath: env.statePath,
        exposeStatePath: env.exposeStatePath,
        configDir: env.configDir,
        alive: (p) => p === 93001,
        readStartTime: () => "st-live",
        readCommand: () => `/usr/local/bin/cloudflared tunnel --token ${secret} run`,
        connectorPids: () => [93001],
        removeService: () => ({ removed: false, messages: [] }),
        log: (l) => injLogs.push(l),
      });
      expect(code2).toBe(1);
      const injOut = injLogs.join("\n");
      expect(injOut).not.toContain(secret);
      expect(injOut).not.toContain("--token");
      expect(injOut).toContain("cloudflared");
    } finally {
      proc.kill("SIGKILL");
      await proc.exited;
      env.cleanup();
    }
  });

  test("R2 Claude-N2: failed PID check after fresh service install rolls back the enabled service", async () => {
    const env = makeCfEnv();
    try {
      const uuid = "bbbbbbbb-cccc-dddd-eeee-ffffffffffff";
      writeFileSync(join(env.cloudflaredHome, `${uuid}.json`), "{}");
      const { runner } = makeCfRunner([
        { code: 0, stdout: "cloudflared 2024.1.0\n", stderr: "" },
        { code: 0, stdout: JSON.stringify([{ id: uuid, name: "custom-tun" }]), stderr: "" },
        { code: 0, stdout: "", stderr: "" },
      ]);
      const removed: string[] = [];
      let spawned = 0;
      const code = await exposeCloudflareUp("vault.example.com", {
        runner,
        spawner: {
          spawn: () => {
            spawned++;
            return 94001;
          },
        },
        alive: () => false,
        kill: () => {},
        connectorPids: () => [],
        installService: () => ({
          outcome: "installed",
          kind: "systemd-user",
          servicePath: "/tmp/x.service",
          messages: [],
        }),
        removeService: ({ tunnelName }) => {
          removed.push(tunnelName);
          return { removed: true, messages: ["rolled back"] };
        },
        readServicePid: () => undefined,
        resolveHost: async () => ["104.16.0.1"],
        sleep: async () => {},
        log: () => {},
        manifestPath: env.manifestPath,
        statePath: env.statePath,
        exposeStatePath: env.exposeStatePath,
        configPath: env.configPath,
        logPath: env.logPath,
        cloudflaredHome: env.cloudflaredHome,
        configDir: env.configDir,
        skipHub: true,
        tunnelName: "custom-tun",
      });
      expect(code).toBe(1);
      expect(spawned).toBe(0);
      expect(removed).toEqual(["custom-tun"]);
      expect(findTunnelRecord(readCloudflaredState(env.statePath), "custom-tun")).toBeUndefined();
    } finally {
      env.cleanup();
    }
  });

  test("R2 Claude-N3: matchesCloudflaredArgv handles global flags before tunnel and explicit UUID alongside --config", () => {
    const cfg = "/tmp/my dir/config.yml";
    const uuid = "12345678-1234-1234-1234-1234567890ab";
    expect(
      matchesCloudflaredArgv(["cloudflared", "--no-autoupdate", "tunnel", "run", uuid], uuid, cfg),
    ).toBe(true);
    expect(
      matchesCloudflaredArgv(
        ["cloudflared", "--loglevel", "info", "tunnel", "--config", cfg, "run"],
        uuid,
        cfg,
      ),
    ).toBe(true);
    expect(
      matchesCloudflaredArgv(["cloudflared", "--config", cfg, "tunnel", "run"], uuid, cfg),
    ).toBe(true);
    expect(
      matchesCloudflaredArgv(
        ["cloudflared", "tunnel", "--config", "/other.yml", "run", uuid],
        uuid,
        cfg,
      ),
    ).toBe(true);
    expect(
      matchesCloudflaredArgv(
        ["cloudflared", "tunnel", "--config", "/other.yml", "run", "other-uuid"],
        uuid,
        cfg,
      ),
    ).toBe(false);
    expect(
      matchesCloudflaredArgv(
        ["cloudflared", "tunnel", "--config", cfg, "run", "other-uuid"],
        uuid,
        cfg,
      ),
    ).toBe(false);
    expect(
      matchesCloudflaredArgv(
        ["cloudflared", "--no-autoupdate", "proxy-dns", "run", uuid],
        uuid,
        cfg,
      ),
    ).toBe(false);
  });

  test("R2 Claude-N4: missing pgrep (ENOENT) on Linux falls back to /proc scan, and mentions procps when /proc fails", () => {
    const cfg = "/tmp/cfg/config.yml";
    const uuid = "12345678-1234-1234-1234-1234567890ab";
    const enoent = Object.assign(new Error("spawn pgrep ENOENT"), { code: "ENOENT" });
    const pids = findConnectorPids(uuid, cfg, {
      platform: "linux",
      spawnSyncImpl: (() => ({
        error: enoent,
        status: null,
        stdout: "",
        stderr: "",
      })) as unknown as typeof import("node:child_process").spawnSync,
      listProcPids: () => [2222, 3333],
      readCmdline: (pid) =>
        pid === 2222
          ? ["/usr/local/bin/cloudflared", "tunnel", "--config", cfg, "run"]
          : ["/usr/bin/node", "server.js"],
    } as Parameters<typeof findConnectorPids>[2]);
    expect(pids).toEqual([2222]);

    expect(() =>
      findConnectorPids(uuid, cfg, {
        platform: "linux",
        spawnSyncImpl: (() => ({
          error: enoent,
          status: null,
          stdout: "",
          stderr: "",
        })) as unknown as typeof import("node:child_process").spawnSync,
        listProcPids: () => {
          throw Object.assign(new Error("permission denied"), { code: "EACCES" });
        },
      }),
    ).toThrow(/procps/i);
  });

  test("R2 extra: grandparent symlink refused for config/log with allowedRoot, fallback refused when prior service still running, and state lock serializes & refuses symlinks", async () => {
    const env = makeCfEnv();
    try {
      const outside = join(env.root, "outside-gp");
      mkdirSync(outside, { recursive: true });
      const cfDir = join(env.configDir, "cloudflared");
      symlinkSync(outside, cfDir);
      expect(() =>
        writeConfig(
          {
            tunnelUuid: "u",
            credentialsFile: "/tmp/c.json",
            hostname: "vault.example.com",
            servicePort: 1939,
          },
          env.configPath,
          { allowedRoot: env.configDir },
        ),
      ).toThrow();
      expect(() =>
        defaultCloudflaredSpawner.spawn(["true"], env.logPath, { allowedRoot: env.configDir }),
      ).toThrow();
      rmSync(cfDir);

      // Service-managed prior + installService fallback while service still runs -> no duplicate spawn.
      const uuid = "cccccccc-dddd-eeee-ffff-000000000001";
      writeFileSync(join(env.cloudflaredHome, `${uuid}.json`), "{}");
      writeCloudflaredState(
        {
          version: 2,
          tunnels: {
            "custom-tun": makeCfRecord({
              pid: 95001,
              tunnelName: "custom-tun",
              tunnelUuid: uuid,
              configPath: env.configPath,
              serviceManaged: true,
            }),
          },
        },
        env.statePath,
      );
      let spawned = 0;
      const rFb = makeCfRunner([
        { code: 0, stdout: "cloudflared 2024.1.0\n", stderr: "" },
        { code: 0, stdout: JSON.stringify([{ id: uuid, name: "custom-tun" }]), stderr: "" },
        { code: 0, stdout: "", stderr: "" },
      ]);
      const fbCode = await exposeCloudflareUp("vault.example.com", {
        runner: rFb.runner,
        spawner: {
          spawn: () => {
            spawned++;
            return 95099;
          },
        },
        alive: (p) => p === 95002,
        readStartTime: () => "st-95002",
        readServicePid: () => 95002,
        connectorPids: () => [95002],
        installService: () => ({ outcome: "fallback", messages: ["systemctl failed"] }),
        resolveHost: async () => ["104.16.0.1"],
        sleep: async () => {},
        log: () => {},
        manifestPath: env.manifestPath,
        statePath: env.statePath,
        exposeStatePath: env.exposeStatePath,
        configPath: env.configPath,
        logPath: env.logPath,
        cloudflaredHome: env.cloudflaredHome,
        configDir: env.configDir,
        skipHub: true,
        tunnelName: "custom-tun",
      });
      expect(fbCode).toBe(1);
      expect(spawned).toBe(0);

      // Lock serializes concurrent critical sections.
      const order: string[] = [];
      await Promise.all([
        withCloudflaredStateLock(
          env.statePath,
          async () => {
            order.push("a-start");
            await Bun.sleep(40);
            order.push("a-end");
          },
          { allowedRoot: env.configDir },
        ),
        (async () => {
          await Bun.sleep(10);
          await withCloudflaredStateLock(
            env.statePath,
            async () => {
              order.push("b-start");
              order.push("b-end");
            },
            { allowedRoot: env.configDir },
          );
        })(),
      ]);
      expect(order).toEqual(["a-start", "a-end", "b-start", "b-end"]);

      // Symlinked lockfile is refused without modifying victim.
      const lockVictim = join(outside, "lock-victim");
      writeFileSync(lockVictim, "SAFE");
      symlinkSync(lockVictim, `${env.statePath}.lock`);
      await expect(
        withCloudflaredStateLock(env.statePath, () => "nope", { allowedRoot: env.configDir }),
      ).rejects.toThrow(CloudflaredLockError);
      expect(readFileSync(lockVictim, "utf8")).toBe("SAFE");
    } finally {
      env.cleanup();
    }
  });

  test("R2 polish: readProcessName macOS env/basename, safeCommand rejects leading '-', failed off preserves expose-state, and fresh restartFailed hint avoids no-op off", async () => {
    const macCalls: Array<{ cmd: string; args: string[]; env?: NodeJS.ProcessEnv }> = [];
    const name = readProcessName(4242, {
      platform: "darwin",
      env: { LC_ALL: "fr_FR.UTF-8", TZ: "America/Denver" },
      spawnSyncImpl: ((cmd: string, args: string[], opts: { env?: NodeJS.ProcessEnv }) => {
        macCalls.push({ cmd, args, env: opts.env });
        return { status: 0, stdout: "/usr/local/bin/cloudflared\n", stderr: "" };
      }) as unknown as typeof import("node:child_process").spawnSync,
    });
    expect(macCalls[0]?.cmd).toBe("ps");
    expect(macCalls[0]?.args).toEqual(["-o", "comm=", "-p", "4242"]);
    expect(macCalls[0]?.env?.LC_ALL).toBe("C");
    expect(macCalls[0]?.env?.TZ).toBe("UTC");
    expect(name).toBe("cloudflared");

    const env = makeCfEnv();
    try {
      const secret = "SECRET_FLAG_VAL_12345";
      const rec = makeCfRecord({
        pid: 96001,
        startTime: "st-96001",
        tunnelName: "custom-tun",
        configPath: env.configPath,
      });
      writeCloudflaredState({ version: 2, tunnels: { "custom-tun": rec } }, env.statePath);
      const dashLogs: string[] = [];
      const dashCode = await exposeCloudflareOff({
        statePath: env.statePath,
        exposeStatePath: env.exposeStatePath,
        configDir: env.configDir,
        alive: (p) => p === 96099,
        readStartTime: () => "st-live",
        readCommand: () => `--token ${secret}`,
        connectorPids: () => [96099],
        removeService: () => ({ removed: false, messages: [] }),
        log: (l) => dashLogs.push(l),
      });
      expect(dashCode).toBe(1);
      expect(dashLogs.join("\n")).not.toContain("--token");
      expect(dashLogs.join("\n")).not.toContain(secret);
      expect(dashLogs.join("\n")).toContain("command unavailable");

      // Failed off must preserve expose-state.json even if cloudflared-state.json vanished mid-teardown.
      writeFileSync(
        env.exposeStatePath,
        JSON.stringify({
          version: 1,
          layer: "public",
          mode: "subdomain",
          canonicalFqdn: "vault.example.com",
          port: 1939,
          funnel: false,
          entries: [],
          hubOrigin: "https://vault.example.com",
        }),
      );
      const failLogs: string[] = [];
      const failCode = await exposeCloudflareOff({
        statePath: env.statePath,
        exposeStatePath: env.exposeStatePath,
        configDir: env.configDir,
        alive: (p) => p === 96001,
        readStartTime: () => "st-96001",
        kill: () => {
          rmSync(env.statePath, { force: true });
          const err = new Error("Operation not permitted") as NodeJS.ErrnoException;
          err.code = "EPERM";
          throw err;
        },
        connectorPids: () => [],
        removeService: () => ({ removed: false, messages: [] }),
        sleep: async () => {},
        log: (l) => failLogs.push(l),
      });
      expect(failCode).toBe(1);
      expect(existsSync(env.exposeStatePath)).toBe(true);

      // Fresh up (no prior record) with restartFailed must not suggest `expose public --cloudflare off`.
      const uuid = "dddddddd-eeee-ffff-0000-111111111111";
      writeFileSync(join(env.cloudflaredHome, `${uuid}.json`), "{}");
      const { runner } = makeCfRunner([
        { code: 0, stdout: "cloudflared 2024.1.0\n", stderr: "" },
        { code: 0, stdout: JSON.stringify([{ id: uuid, name: "custom-tun" }]), stderr: "" },
        { code: 0, stdout: "", stderr: "" },
      ]);
      const rfLogs: string[] = [];
      const rfCode = await exposeCloudflareUp("vault.example.com", {
        runner,
        spawner: { spawn: () => 96100 },
        alive: () => false,
        kill: () => {},
        connectorPids: () => [],
        installService: () => ({
          outcome: "installed",
          kind: "systemd-user",
          servicePath: "/tmp/parachute-cloudflared-custom-tun.service",
          restartFailed: true,
          messages: [],
        }),
        resolveHost: async () => ["104.16.0.1"],
        sleep: async () => {},
        log: (l) => rfLogs.push(l),
        manifestPath: env.manifestPath,
        statePath: env.statePath,
        exposeStatePath: env.exposeStatePath,
        configPath: env.configPath,
        logPath: env.logPath,
        cloudflaredHome: env.cloudflaredHome,
        configDir: env.configDir,
        skipHub: true,
        tunnelName: "custom-tun",
      });
      expect(rfCode).toBe(1);
      expect(rfLogs.join("\n")).not.toContain("expose public --cloudflare off");
      expect(rfLogs.join("\n")).toContain("/tmp/parachute-cloudflared-custom-tun.service");
    } finally {
      env.cleanup();
    }
  });

  // One transient or service-managed tunnel, with the seams each test below varies.
  function seedTunnel(
    env: ReturnType<typeof makeCfEnv>,
    over: Partial<CloudflaredTunnelRecord> = {},
  ) {
    const uuid = "eeeeeeee-0000-1111-2222-333333333333";
    writeFileSync(join(env.cloudflaredHome, `${uuid}.json`), "{}");
    const rec = makeCfRecord({
      pid: 97001,
      startTime: "st-97001",
      tunnelName: "custom-tun",
      tunnelUuid: uuid,
      configPath: env.configPath,
      ...over,
    });
    writeCloudflaredState({ version: 2, tunnels: { "custom-tun": rec } }, env.statePath);
    const logs: string[] = [];
    const { runner, calls } = makeCfRunner([
      { code: 0, stdout: "cloudflared 2024.1.0\n", stderr: "" },
      { code: 0, stdout: JSON.stringify([{ id: uuid, name: "custom-tun" }]), stderr: "" },
      { code: 0, stdout: "", stderr: "" },
    ]);
    const off = {
      statePath: env.statePath,
      exposeStatePath: env.exposeStatePath,
      configDir: env.configDir,
      readStartTime: (p: number) => `st-${p}`,
      connectorPids: () => [] as number[],
      removeService: () => ({ removed: false, messages: [] as string[] }),
      log: (l: string) => logs.push(l),
    };
    const up = {
      ...off,
      runner,
      resolveHost: async () => ["104.16.0.1"],
      manifestPath: env.manifestPath,
      configPath: env.configPath,
      logPath: env.logPath,
      cloudflaredHome: env.cloudflaredHome,
      skipHub: true,
      tunnelName: "custom-tun",
    };
    return { rec, off, up, logs, calls, out: () => logs.join("\n") };
  }

  test("R2 review: a connector that drains for 30s after SIGTERM is waited for, not reported stuck", async () => {
    const env = makeCfEnv();
    try {
      let now = 0;
      let termAt: number | undefined;
      const t = seedTunnel(env);
      const seams = {
        alive: (p: number) => p === 97001 && (termAt === undefined || now < termAt + 30_000),
        kill: () => {
          termAt = now;
        },
        sleep: async (ms: number) => {
          now += ms;
        },
      };
      let spawned = 0;
      const upCode = await exposeCloudflareUp("vault.example.com", {
        ...t.up,
        ...seams,
        spawner: {
          spawn: () => {
            spawned++;
            return 97002;
          },
        },
      });
      expect(upCode).toBe(0);
      expect(spawned).toBe(1);
      expect(t.out()).toContain("finish open requests");

      // launchd can still list the job while it drains after bootout.
      let removedAt: number | undefined;
      const s = seedTunnel(env, { serviceManaged: true });
      const running = () => removedAt === undefined || now < removedAt + 30_000;
      const offCode = await exposeCloudflareOff({
        ...s.off,
        sleep: seams.sleep,
        alive: () => running(),
        readServicePid: () => (running() ? 97001 : undefined),
        removeService: () => {
          removedAt = now;
          return { removed: true, messages: [] };
        },
      });
      expect(offCode).toBe(0);
      expect(existsSync(env.statePath)).toBe(false);
    } finally {
      env.cleanup();
    }
  });

  test("R2 review: an unreachable service manager is unknown, never stopped", async () => {
    const base = {
      getuid: () => 1000,
      homeDir: () => "/home/op",
      userName: () => "op",
      which: (b: string): string | null => `/usr/bin/${b}`,
      writeFile: () => {},
      removeFile: () => {},
      readFile: () => undefined,
      exists: () => false,
    };
    const ask = (platform: NodeJS.Platform, code: number, stdout: string, stderr: string) =>
      readConnectorServicePid({
        tunnelName: "custom-tun",
        deps: { ...base, platform, run: () => ({ code, stdout, stderr }) },
      });
    expect(ask("linux", 1, "", "Failed to connect to bus: No medium found")).toBe("unknown");
    expect(ask("linux", 0, "0\n", "")).toBeUndefined();
    expect(ask("darwin", 113, "", 'Could not find service "x" in domain')).toBeUndefined();
    expect(ask("darwin", 125, "", "Domain does not support specified action")).toBe("unknown");
    expect(
      readConnectorServicePid({
        tunnelName: "custom-tun",
        deps: {
          ...base,
          platform: "linux",
          which: () => null,
          run: () => {
            throw new Error("must not run");
          },
        },
      }),
    ).toBeUndefined();

    const env = makeCfEnv();
    try {
      // Unknown before anything happens: up and off refuse and change nothing.
      const t = seedTunnel(env, { serviceManaged: true });
      let removed = 0;
      const seams = {
        alive: () => false,
        readServicePid: () => "unknown" as const,
        removeService: () => {
          removed++;
          return { removed: true, messages: [] };
        },
        sleep: async () => {},
      };
      expect(await exposeCloudflareOff({ ...t.off, ...seams })).toBe(1);
      expect(
        await exposeCloudflareUp("vault.example.com", {
          ...t.up,
          ...seams,
          spawner: {
            spawn: () => {
              throw new Error("must not spawn");
            },
          },
        }),
      ).toBe(1);
      expect(removed).toBe(0);
      expect(t.calls.some((c) => c.includes("route"))).toBe(false);
      expect(t.out()).toContain("Could not ask the service manager");

      // Unknown only after removal: still not "stopped".
      let gone = false;
      expect(
        await exposeCloudflareOff({
          ...t.off,
          ...seams,
          readServicePid: () => (gone ? "unknown" : undefined),
          removeService: () => {
            gone = true;
            return { removed: true, messages: [] };
          },
        }),
      ).toBe(1);
      expect(findTunnelRecord(readCloudflaredState(env.statePath), "custom-tun")).toEqual(t.rec);
    } finally {
      env.cleanup();
    }
  });

  test("R2 review: failed service refresh asks for the live PID again and removes the old unit before a transient spawn", async () => {
    const env = makeCfEnv();
    try {
      const t = seedTunnel(env, { serviceManaged: true });
      // bootout told the old service to stop, then bootstrap and load both
      // failed while it was still draining.
      let servicePid: number | undefined = 97001;
      let draining = false;
      let polls = 0;
      const order: string[] = [];
      const code = await exposeCloudflareUp("vault.example.com", {
        ...t.up,
        alive: (p) => p === servicePid,
        readServicePid: () => servicePid,
        connectorServiceDeps: { platform: "darwin" } as ConnectorServiceDeps,
        installService: () => {
          draining = true;
          return { outcome: "fallback", messages: [] };
        },
        removeService: () => {
          order.push("remove");
          return { removed: true, messages: [] };
        },
        spawner: {
          spawn: () => {
            order.push("spawn");
            return 97003;
          },
        },
        sleep: async () => {
          if (draining && ++polls === 200) servicePid = undefined;
        },
      });
      expect(code).toBe(0);
      expect(order).toEqual(["remove", "spawn"]);
    } finally {
      env.cleanup();
    }
  });

  test("R2 review: a lock left by a crash is reclaimed; a live or unreadable one fails before anything stops", async () => {
    const env = makeCfEnv();
    const child = spawnSleeper();
    try {
      const t = seedTunnel(env);
      const lock = `${env.statePath}.lock`;
      const quick = { allowedRoot: env.configDir, timeoutMs: 60, pollMs: 5 };

      // Held by a live process: refused, and the lock survives.
      writeFileSync(lock, JSON.stringify({ pid: child.pid, startTime: child.startTime }));
      await expect(withCloudflaredStateLock(env.statePath, () => "no", quick)).rejects.toThrow(
        CloudflaredLockError,
      );
      // No readable holder: refused, naming the file to delete.
      writeFileSync(lock, "");
      await expect(withCloudflaredStateLock(env.statePath, () => "no", quick)).rejects.toThrow(
        lock,
      );
      expect(existsSync(lock)).toBe(true);

      // `up` and `off` hit an unusable lock before they change anything.
      rmSync(lock);
      symlinkSync(join(env.root, "nowhere"), lock);
      const killed: number[] = [];
      await expect(
        exposeCloudflareOff({ ...t.off, alive: () => true, kill: (p) => killed.push(p) }),
      ).rejects.toThrow(CloudflaredLockError);
      await expect(
        exposeCloudflareUp("vault.example.com", {
          ...t.up,
          alive: () => true,
          kill: (p) => killed.push(p),
        }),
      ).rejects.toThrow(CloudflaredLockError);
      expect(killed).toEqual([]);
      expect(t.calls.some((c) => c.includes("route"))).toBe(false);
      rmSync(lock);

      // Reused PID (different start time), then a PID that is gone.
      writeFileSync(lock, JSON.stringify({ pid: child.pid, startTime: "before-the-crash" }));
      expect(await withCloudflaredStateLock(env.statePath, () => "ok", quick)).toBe("ok");
      const gone = Bun.spawn(["true"]);
      await gone.exited;
      writeFileSync(lock, JSON.stringify({ pid: gone.pid, startTime: "1" }));
      expect(await withCloudflaredStateLock(env.statePath, () => "ok", quick)).toBe("ok");
      expect(existsSync(lock)).toBe(false);

      // An error from inside the lock keeps its own type and message.
      await expect(
        withCloudflaredStateLock(
          env.statePath,
          () => {
            throw new RangeError("disk full");
          },
          quick,
        ),
      ).rejects.toThrow(RangeError);
    } finally {
      child.stop();
      env.cleanup();
    }
  });

  test("R2 review: the argv matcher accepts the tunnel name and flags it does not know", () => {
    const cfg = "/tmp/cfg/config.yml";
    const uuid = "12345678-1234-1234-1234-1234567890ab";
    const m = (...args: string[]) =>
      matchesCloudflaredArgv(["cloudflared", ...args], uuid, cfg, "custom-tun");
    expect(m("tunnel", "--config", cfg, "run", "custom-tun")).toBe(true);
    expect(m("tunnel", "run", "custom-tun")).toBe(true);
    expect(m("--autoupdate-freq", "24h", "tunnel", "--config", cfg, "run")).toBe(true);
    expect(m("tunnel", "--new-flag", "v", "--config", cfg, "run", "--other-new", "v")).toBe(true);
    expect(m("tunnel", "run", "--force", "custom-tun")).toBe(true);
    expect(m("tunnel", "run", "custom-tun-2")).toBe(false);
    expect(m("tunnel", "info", "custom-tun")).toBe(false);
  });

  test("R2 review: off clears the public origin when only a pending hostname is left", async () => {
    const env = makeCfEnv();
    try {
      const t = seedTunnel(env);
      writeCloudflaredState(
        { version: 2, tunnels: { "custom-tun": t.rec }, pendingHostname: "next.example.com" },
        env.statePath,
      );
      writeFileSync(env.exposeStatePath, "{}");
      expect(await exposeCloudflareOff({ ...t.off, alive: () => false })).toBe(0);
      expect(existsSync(env.exposeStatePath)).toBe(false);
      expect(readCloudflaredState(env.statePath)?.pendingHostname).toBe("next.example.com");
    } finally {
      env.cleanup();
    }
  });

  test("R2 review: off leaves expose-state.json alone when a Tailscale exposure owns it", async () => {
    const env = makeCfEnv();
    try {
      for (const [layer, funnel] of [
        ["public", true],
        ["tailnet", false],
      ] as const) {
        const t = seedTunnel(env);
        const shared = JSON.stringify({
          version: 1,
          layer,
          mode: "path",
          canonicalFqdn: "box.example.ts.net",
          port: 1939,
          funnel,
          entries: [{ kind: "proxy", mount: "/", target: "http://127.0.0.1:1939", service: "hub" }],
          hubOrigin: "https://box.example.ts.net",
        });
        writeFileSync(env.exposeStatePath, shared);
        expect(await exposeCloudflareOff({ ...t.off, alive: () => false })).toBe(0);
        expect(existsSync(env.statePath)).toBe(false);
        expect(readFileSync(env.exposeStatePath, "utf8")).toBe(shared);
      }
    } finally {
      env.cleanup();
    }
  });

  test("R2 review: service removal works without systemctl, and stops a loaded service whose unit file is gone", () => {
    const unit = "parachute-cloudflared-custom-tun.service";
    const remove = (over: {
      which?: null;
      exists?: boolean;
      state?: string;
      stopCode?: number;
    }) => {
      const calls: string[][] = [];
      const deleted: string[] = [];
      const res = removeConnectorService({
        tunnelName: "custom-tun",
        deps: {
          platform: "linux",
          getuid: () => 1000,
          homeDir: () => "/home/op",
          userName: () => "op",
          which: (b) => (over.which === null ? null : `/usr/bin/${b}`),
          run: (cmd) => {
            if (over.which === null) throw new Error("Executable not found in $PATH");
            calls.push([...cmd]);
            return cmd.includes("stop")
              ? { code: over.stopCode ?? 0, stdout: "", stderr: over.stopCode ? "bus error" : "" }
              : { code: 0, stdout: `${over.state ?? "inactive"}\n`, stderr: "" };
          },
          writeFile: () => {},
          removeFile: (p) => deleted.push(p),
          readFile: () => undefined,
          exists: () => over.exists ?? false,
        },
      });
      return { ...res, calls, deleted };
    };
    // "activating" is a crash-looping unit between restarts: no PID, still coming back.
    const looping = remove({ state: "activating" });
    expect(looping.removed).toBe(true);
    expect(looping.calls.at(-1)).toEqual(["systemctl", "--user", "stop", unit]);

    const refused = remove({ state: "active", stopCode: 1 });
    expect(refused.removed).toBe(false);
    expect(refused.messages.join()).toContain("bus error");

    const idle = remove({});
    expect(idle.removed).toBe(false);
    expect(idle.calls.some((c) => c.includes("stop"))).toBe(false);

    const noTool = remove({ which: null, exists: true });
    expect(noTool.removed).toBe(true);
    expect(noTool.deleted.join()).toContain(unit);
  });

  test("R2 review: `expose public off --tunnel-name A` leaves tunnel B up", async () => {
    const h = makeDir("pcli-cf-named-off-");
    try {
      const statePath = join(h.dir, "cloudflared-state.json");
      const mk = (name: string) =>
        makeCfRecord({
          // Above the kernel's PID limit, so never a live process.
          pid: 0x7ffffff0,
          tunnelName: name,
          configPath: join(h.dir, "cloudflared", name, "config.yml"),
        });
      writeCloudflaredState(
        { version: 2, tunnels: { "tun-a": mk("tun-a"), "tun-b": mk("tun-b") } },
        statePath,
      );
      const proc = Bun.spawn(
        [
          process.execPath,
          resolve(import.meta.dir, "..", "cli.ts"),
          "expose",
          "public",
          "off",
          "--tunnel-name",
          "tun-a",
        ],
        {
          stdout: "pipe",
          stderr: "pipe",
          env: { ...process.env, HOME: h.dir, PARACHUTE_HOME: h.dir },
        },
      );
      expect(await proc.exited).toBe(0);
      expect(Object.keys(readCloudflaredState(statePath)?.tunnels ?? {})).toEqual(["tun-b"]);
    } finally {
      h.cleanup();
    }
  });
});
