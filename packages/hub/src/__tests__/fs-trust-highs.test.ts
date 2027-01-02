import { FFIType, dlopen } from "bun:ffi";
import { describe, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  closeSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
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
  listTunnelRecords,
  readCloudflaredState,
  withCloudflaredStateLock,
  writeCloudflaredState,
  writePendingHostname,
} from "../cloudflare/state.ts";
import { doctor } from "../commands/doctor.ts";
import {
  defaultCloudflaredSpawner,
  defaultProbeAlive,
  exposeCloudflareOff,
  exposeCloudflareUp,
  findConnectorPids,
  matchesCloudflaredArgv,
  readProcessArgv,
  readProcessName,
  startTimeDigits,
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

/** What a spawner returns for a fake PID. */
function fakeConnector(pid: number) {
  return { pid, stop: async () => {} };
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
            return fakeConnector(99999);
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
        readStartTime: () => "900001",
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
      expect(out).toContain("PID 41001");
      expect(out).toContain("PID 41002");
      expect(out).toContain("proc-41001");
      expect(out).toContain("proc-41002");
      expect(out).toMatch(/stop it yourself/i);
      expect(out).not.toContain("--force-pid");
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
            return fakeConnector(99999);
          },
        },
        alive: (p) => p === 55111,
        readStartTime: (p) => String(p),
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
        startTime: "900002",
        tunnelName: "parachute",
        tunnelUuid: "0000aaaa-0000-0000-0000-000000000002",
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
        spawner: { spawn: () => fakeConnector(99999) },
        alive: (p) => p === 62001,
        kill: (p) => killed.push(p),
        connectorPids: () => [62001],
        readStartTime: () => "900003",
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
        startTime: "900002",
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
        spawner: { spawn: () => fakeConnector(99999) },
        alive: (p) => p === 62002,
        kill: (p) => killed.push(p),
        connectorPids: () => [62002],
        readStartTime: () => "900003",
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

  test("#5 R7 Codex-N2 & Rule 3: untimed live record refuses before removeService; dead PID clears; ESRCH succeeds and EPERM fails", async () => {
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
      let removedService = 0;
      const code = await exposeCloudflareOff({
        statePath: env.statePath,
        exposeStatePath: env.exposeStatePath,
        configDir: env.configDir,
        forcePid: 73001,
        alive: (p) => p === 73001,
        kill: (p) => killed.push(p),
        connectorPids: () => [],
        readStartTime: () => undefined,
        removeService: () => {
          removedService++;
          return { removed: true, messages: ["removed unit"] };
        },
        log: (l) => logsOut.push(l),
      });
      expect(code).toBe(1);
      expect(killed).toEqual([]);
      expect(removedService).toBe(0);
      expect(existsSync(env.statePath)).toBe(true);
      expect(logsOut.join("\n")).toMatch(/no start time is recorded/i);
      expect(logsOut.join("\n")).toMatch(/stop it yourself/i);

      // Once the operator stops the process, off treats the dead PID as exited and clears state.
      const code2 = await exposeCloudflareOff({
        statePath: env.statePath,
        exposeStatePath: env.exposeStatePath,
        configDir: env.configDir,
        alive: () => false,
        kill: (p) => killed.push(p),
        connectorPids: () => [],
        readStartTime: () => undefined,
        removeService: () => ({ removed: true, messages: ["removed unit"] }),
        log: () => {},
      });
      expect(code2).toBe(0);
      expect(killed).toEqual([]);
      expect(existsSync(env.statePath)).toBe(false);

      // ESRCH on SIGTERM counts as success; EPERM fails and keeps state.
      const verified = makeCfRecord({
        pid: 73002,
        startTime: "73002",
        tunnelName: "custom-tun",
        configPath: env.configPath,
      });
      writeCloudflaredState({ version: 2, tunnels: { "custom-tun": verified } }, env.statePath);
      const epermCode = await exposeCloudflareOff({
        statePath: env.statePath,
        exposeStatePath: env.exposeStatePath,
        configDir: env.configDir,
        alive: (p) => p === 73002,
        readStartTime: () => "73002",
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
        readStartTime: () => "73002",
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
            return fakeConnector(88001);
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
        readStartTime: () => "900004",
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
        startTime: "94444",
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
            return fakeConnector(88002);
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
        readStartTime: () => "94444",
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
        startTime: "900002",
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
            return fakeConnector(88003);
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
        readStartTime: () => "900001",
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
      writeFileSync(join(env.cloudflaredHome, `${uuid}.json`), "{}"); // written by `tunnel create`
      const concurrent = makeCfRecord({
        pid: 77001,
        startTime: "900005",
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
        spawner: { spawn: () => fakeConnector(77002) },
        alive: () => false,
        kill: () => {},
        connectorPids: () => [],
        readStartTime: () => "77002",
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
      expect(findTunnelRecord(st, "custom-tun")?.startTime).toBe("77002");
    } finally {
      env.cleanup();
    }
  });

  test("#5 R7 Claude-N3: off refuses to clear state when a mismatched PID still appears in connectorPids", async () => {
    const env = makeCfEnv();
    try {
      const rec = makeCfRecord({
        pid: 51000,
        startTime: "900002",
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
        readStartTime: () => "900006",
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
        readStartTime: () => "900006",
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
        startTime: "81001",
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
        spawner: { spawn: () => fakeConnector(81099) },
        alive: (p) => p === 81001 || p === 81002,
        readStartTime: (p) => (p === 81001 ? "81001" : "81002"),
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

      writeFileSync(env.statePath, " ".repeat(1100 * 1024));
      expect(() => readCloudflaredState(env.statePath)).toThrow(/EFBIG|exceeds/);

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
        startTime: "900007",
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
        readStartTime: (p) => (p === 74001 ? "900008" : "74002"),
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
        "74002",
      );

      // Off after reboot: service manager stops 74002 cleanly; never sends raw signal.
      let servicePid: number | undefined = 74002;
      let removeCalls = 0;
      const offCode = await exposeCloudflareOff({
        statePath: env.statePath,
        exposeStatePath: env.exposeStatePath,
        configDir: env.configDir,
        alive: (p) => p === servicePid || p === 74001,
        readStartTime: (p) => (p === 74002 ? "74002" : "900008"),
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
        readStartTime: () => "74002",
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
        readStartTime: (p) => String(p),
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
        tunnelUuid: "0000aaaa-0000-0000-0000-000000000005",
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
        spawner: { spawn: () => fakeConnector(74100) },
        alive: (p) => p === legacyPid,
        readStartTime: (p) => String(p),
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
            tunnelUuid: "0000aaaa-0000-0000-0000-000000000006",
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
        spawner: { spawn: () => fakeConnector(88101) },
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
            tunnelUuid: "0000aaaa-0000-0000-0000-000000000006",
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
        spawner: { spawn: () => fakeConnector(88102) },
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
        startTime: "91001",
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
        readStartTime: () => "91001",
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
            return fakeConnector(91002);
          },
        },
        alive: (p) => p === 91001,
        readStartTime: () => "91001",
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
        startTime: "900002",
        tunnelName: "custom-tun",
        startedAt: "2026-12-31T00:00:00.000Z",
        configPath: env.configPath,
      });
      const newRec = makeCfRecord({
        pid: 92099,
        startTime: "900006",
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
        readStartTime: (p) => (p === 92001 ? "900002" : "900006"),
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
        readStartTime: () => "900001",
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
            return fakeConnector(94001);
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
            tunnelUuid: "0000aaaa-0000-0000-0000-000000000006",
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
            return fakeConnector(95099);
          },
        },
        alive: (p) => p === 95002,
        readStartTime: () => "95002",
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
      rmSync(`${env.statePath}.lock`, { force: true });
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
        startTime: "96001",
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
        readStartTime: () => "900001",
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
        readStartTime: () => "96001",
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
        spawner: { spawn: () => fakeConnector(96100) },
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
      startTime: "97001",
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
      readStartTime: (p: number) => String(p),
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

  /** `up` options with a fresh runner, whose replies are used up by each run. */
  function seedRunner(t: ReturnType<typeof seedTunnel>) {
    const { runner, calls } = makeCfRunner([
      { code: 0, stdout: "cloudflared 2024.1.0\n", stderr: "" },
      {
        code: 0,
        stdout: JSON.stringify([{ id: t.rec.tunnelUuid, name: t.rec.tunnelName }]),
        stderr: "",
      },
      { code: 0, stdout: "", stderr: "" },
    ]);
    return { ...t.up, runner, calls };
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
            return fakeConnector(97002);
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

  test("R2 review: a service manager that fails to answer is never read as stopped", async () => {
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
    ).toBe("unknown");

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
      expect(t.out()).toContain("Could not confirm with the service manager");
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
            return fakeConnector(97003);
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

  test("R2 review: a lock left by a crash is reclaimed; a held or symlinked one fails before anything stops", async () => {
    const env = makeCfEnv();
    const libName = process.platform === "darwin" ? "libSystem.B.dylib" : "libc.so.6";
    const flockLib = dlopen(libName, {
      flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    });
    try {
      const t = seedTunnel(env);
      const lock = `${env.statePath}.lock`;
      const quick = { allowedRoot: env.configDir, timeoutMs: 60, pollMs: 5 };

      // Held via flock by another open fd: refused, naming the lock file, and the lock survives.
      writeFileSync(lock, "");
      const heldFd = openSync(lock, "r+");
      try {
        expect(flockLib.symbols.flock(heldFd, 2 | 4)).toBe(0);
        await expect(withCloudflaredStateLock(env.statePath, () => "no", quick)).rejects.toThrow(
          CloudflaredLockError,
        );
        await expect(withCloudflaredStateLock(env.statePath, () => "no", quick)).rejects.toThrow(
          lock,
        );
      } finally {
        flockLib.symbols.flock(heldFd, 8);
        closeSync(heldFd);
      }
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

      // Leftover unheld .lock file (empty or stale JSON from a crash) is immediately acquirable.
      writeFileSync(lock, JSON.stringify({ pid: 999999, startTime: "before-the-crash" }));
      expect(await withCloudflaredStateLock(env.statePath, () => "ok", quick)).toBe("ok");
      writeFileSync(lock, "");
      expect(await withCloudflaredStateLock(env.statePath, () => "ok", quick)).toBe("ok");
      expect(existsSync(lock)).toBe(true);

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
      env.cleanup();
    }
  });

  test("R2 review: the argv matcher accepts the tunnel name, known value flags, and --flag=value forms", () => {
    const cfg = "/tmp/cfg/config.yml";
    const uuid = "12345678-1234-1234-1234-1234567890ab";
    const m = (...args: string[]) =>
      matchesCloudflaredArgv(["cloudflared", ...args], uuid, cfg, "custom-tun");
    expect(m("tunnel", "--config", cfg, "run", "custom-tun")).toBe(true);
    expect(m("tunnel", "run", "custom-tun")).toBe(true);
    expect(m("--autoupdate-freq", "24h", "tunnel", "--config", cfg, "run")).toBe(true);
    expect(m("tunnel", "--new-flag=v", "--config", cfg, "run", "--other-new=v")).toBe(true);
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

  test("R3 Codex-N1: state lock uses flock without unlinking, releases on crash, and serializes concurrent processes", async () => {
    const env = makeCfEnv();
    const stateModule = resolve(import.meta.dir, "..", "cloudflare", "state.ts");
    const libName = process.platform === "darwin" ? "libSystem.B.dylib" : "libc.so.6";
    const flockLib = dlopen(libName, {
      flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    });
    const LOCK_EX = 2;
    const LOCK_NB = 4;
    const LOCK_UN = 8;

    try {
      const lock = `${env.statePath}.lock`;
      const quick = { allowedRoot: env.configDir, timeoutMs: 80, pollMs: 5 };

      // Empty leftover .lock file (e.g. crash before write) must not deadlock, and its inode must stay put.
      writeFileSync(lock, "");
      const initialIno = statSync(lock).ino;
      let probeBlocked = false;
      await withCloudflaredStateLock(
        env.statePath,
        () => {
          const probeFd = openSync(lock, "r+");
          try {
            const rc = flockLib.symbols.flock(probeFd, LOCK_EX | LOCK_NB);
            probeBlocked = rc !== 0;
            if (rc === 0) flockLib.symbols.flock(probeFd, LOCK_UN);
          } finally {
            closeSync(probeFd);
          }
        },
        quick,
      );
      expect(probeBlocked).toBe(true);
      expect(statSync(lock).ino).toBe(initialIno);

      // A live child holding the lock blocks the parent; SIGKILL releases it automatically via kernel flock.
      const childEnv = { ...process.env, HOME: env.root, PARACHUTE_HOME: env.configDir };
      const holder = Bun.spawn(
        [
          process.execPath,
          "-e",
          `import { withCloudflaredStateLock } from ${JSON.stringify(stateModule)};
           await withCloudflaredStateLock(${JSON.stringify(env.statePath)}, async () => {
             console.log("LOCKED");
             await Bun.sleep(30000);
           }, { allowedRoot: ${JSON.stringify(env.configDir)} });`,
        ],
        { stdout: "pipe", stderr: "pipe", env: childEnv },
      );
      try {
        const reader = holder.stdout.getReader();
        const chunk = await reader.read();
        reader.releaseLock();
        expect(new TextDecoder().decode(chunk.value)).toContain("LOCKED");

        await expect(withCloudflaredStateLock(env.statePath, () => "no", quick)).rejects.toThrow(
          CloudflaredLockError,
        );
        expect(statSync(lock).ino).toBe(initialIno);
      } finally {
        holder.kill("SIGKILL");
        await holder.exited;
      }

      // Immediately acquirable after SIGKILL with no stale-lock unlink race.
      expect(await withCloudflaredStateLock(env.statePath, () => "reclaimed", quick)).toBe(
        "reclaimed",
      );
      expect(statSync(lock).ino).toBe(initialIno);

      // Four concurrent processes racing over a leftover lock never overlap in the critical section.
      const tracePath = join(env.root, "lock-trace.log");
      writeFileSync(tracePath, "");
      const workers = Array.from({ length: 4 }, (_, idx) =>
        Bun.spawn(
          [
            process.execPath,
            "-e",
            `import { appendFileSync } from "node:fs";
             import { withCloudflaredStateLock } from ${JSON.stringify(stateModule)};
             await withCloudflaredStateLock(${JSON.stringify(env.statePath)}, async () => {
               appendFileSync(${JSON.stringify(tracePath)}, "enter:${idx}\\n");
               await Bun.sleep(25);
               appendFileSync(${JSON.stringify(tracePath)}, "leave:${idx}\\n");
             }, { allowedRoot: ${JSON.stringify(env.configDir)}, timeoutMs: 5000, pollMs: 5 });`,
          ],
          { stdout: "pipe", stderr: "pipe", env: childEnv },
        ),
      );
      const codes = await Promise.all(workers.map((w) => w.exited));
      expect(codes).toEqual([0, 0, 0, 0]);
      const events = readFileSync(tracePath, "utf8").trim().split("\n");
      expect(events).toHaveLength(8);
      for (let i = 0; i < events.length; i += 2) {
        const enterId = events[i]?.replace("enter:", "");
        const leaveId = events[i + 1]?.replace("leave:", "");
        expect(events[i]).toMatch(/^enter:\d+$/);
        expect(events[i + 1]).toBe(`leave:${enterId}`);
        expect(leaveId).toBe(enterId);
      }
    } finally {
      env.cleanup();
    }
  });

  test("R3 Codex-N2: failed launchd refresh still verifies the previously observed PID stopped before transient fallback", async () => {
    const env = makeCfEnv();
    try {
      const t = seedTunnel(env, { serviceManaged: true });
      // Case A: bootout stops launchctl from reporting the job, but PID 97001 stays alive past drain.
      let servicePid: number | undefined = 97001;
      let spawned = 0;
      const failCode = await exposeCloudflareUp("vault.example.com", {
        ...t.up,
        alive: (p) => p === 97001,
        readServicePid: () => servicePid,
        connectorServiceDeps: { platform: "darwin" } as ConnectorServiceDeps,
        installService: () => {
          servicePid = undefined;
          return { outcome: "fallback", messages: [] };
        },
        removeService: () => ({ removed: false, messages: [] }),
        spawner: {
          spawn: () => {
            spawned++;
            return fakeConnector(97009);
          },
        },
        sleep: async () => {},
      });
      expect(failCode).toBe(1);
      expect(spawned).toBe(0);
      expect(findTunnelRecord(readCloudflaredState(env.statePath), "custom-tun")).toEqual(t.rec);
      expect(t.out()).toContain("97001");

      // Case B: launchctl stops reporting the job immediately, and PID 97001 exits mid-drain → succeeds.
      const t2 = seedTunnel(env, { serviceManaged: true });
      let servicePid2: number | undefined = 97001;
      let draining = false;
      let drainPolls = 0;
      let alive97001 = true;
      let spawned2 = 0;
      const okCode = await exposeCloudflareUp("vault.example.com", {
        ...t2.up,
        alive: (p) => p === 97001 && alive97001,
        readServicePid: () => servicePid2,
        connectorServiceDeps: { platform: "darwin" } as ConnectorServiceDeps,
        installService: () => {
          servicePid2 = undefined;
          draining = true;
          return { outcome: "fallback", messages: [] };
        },
        removeService: () => ({ removed: false, messages: [] }),
        spawner: {
          spawn: () => {
            spawned2++;
            return fakeConnector(97010);
          },
        },
        sleep: async () => {
          if (draining && ++drainPolls === 50) alive97001 = false;
        },
      });
      expect(okCode).toBe(0);
      expect(spawned2).toBe(1);
      expect(drainPolls).toBeGreaterThanOrEqual(50);

      // Case C: preflight saw no service PID, install fell back, and an unknown-PID connector still runs.
      const t3 = seedTunnel(env, { serviceManaged: true });
      let postInstall = false;
      let spawned3 = 0;
      const unknownPidCode = await exposeCloudflareUp("vault.example.com", {
        ...t3.up,
        alive: (p) => p === 97012,
        readServicePid: () => undefined,
        connectorPids: () => (postInstall ? [97012] : []),
        connectorServiceDeps: { platform: "darwin" } as ConnectorServiceDeps,
        installService: () => {
          postInstall = true;
          return { outcome: "fallback", messages: [] };
        },
        removeService: () => ({ removed: false, messages: [] }),
        spawner: {
          spawn: () => {
            spawned3++;
            return fakeConnector(97013);
          },
        },
        sleep: async () => {},
      });
      expect(unknownPidCode).toBe(1);
      expect(spawned3).toBe(0);
      expect(findTunnelRecord(readCloudflaredState(env.statePath), "custom-tun")).toEqual(t3.rec);
      expect(t3.out()).toContain("97012");
    } finally {
      env.cleanup();
    }
  });

  test("R3 Codex-N3: failed stop of an activating systemd unit with MainPID=0 keeps state in off and blocks transient fallback in up", async () => {
    const env = makeCfEnv();
    try {
      const activatingFailingDeps: ConnectorServiceDeps = {
        platform: "linux",
        getuid: () => 1000,
        homeDir: () => "/home/op",
        userName: () => "op",
        which: (b) => (b === "systemctl" || b === "cloudflared" ? `/usr/bin/${b}` : null),
        run: (cmd) => {
          if (cmd.includes("MainPID")) return { code: 0, stdout: "0\n", stderr: "" };
          if (cmd.includes("ActiveState")) return { code: 0, stdout: "activating\n", stderr: "" };
          if (cmd.includes("stop")) return { code: 1, stdout: "", stderr: "bus error" };
          return { code: 0, stdout: "", stderr: "" };
        },
        writeFile: () => {},
        removeFile: () => {},
        readFile: () => undefined,
        exists: () => false,
      };

      // Case A: off must keep cloudflared-state.json and expose-state.json and exit 1.
      const tOff = seedTunnel(env, { serviceManaged: true });
      writeFileSync(env.exposeStatePath, '{"version":1}');
      const offCode = await exposeCloudflareOff({
        ...tOff.off,
        alive: () => false,
        connectorServiceDeps: activatingFailingDeps,
        removeService: (args) => removeConnectorService({ ...args, deps: activatingFailingDeps }),
        readServicePid: (args) => readConnectorServicePid({ ...args, deps: activatingFailingDeps }),
        sleep: async () => {},
      });
      expect(offCode).toBe(1);
      expect(findTunnelRecord(readCloudflaredState(env.statePath), "custom-tun")).toEqual(tOff.rec);
      expect(existsSync(env.exposeStatePath)).toBe(true);
      expect(tOff.out()).toContain("bus error");

      // Case B: up failed-refresh fallback must not spawn a duplicate transient connector.
      const tUp = seedTunnel(env, { serviceManaged: true });
      let spawned = 0;
      const upCode = await exposeCloudflareUp("vault.example.com", {
        ...tUp.up,
        alive: () => false,
        connectorServiceDeps: activatingFailingDeps,
        installService: () => ({ outcome: "fallback", messages: ["enable failed"] }),
        removeService: (args) => removeConnectorService({ ...args, deps: activatingFailingDeps }),
        readServicePid: (args) => readConnectorServicePid({ ...args, deps: activatingFailingDeps }),
        spawner: {
          spawn: () => {
            spawned++;
            return fakeConnector(97011);
          },
        },
        sleep: async () => {},
      });
      expect(upCode).toBe(1);
      expect(spawned).toBe(0);
      expect(findTunnelRecord(readCloudflaredState(env.statePath), "custom-tun")).toEqual(tUp.rec);
    } finally {
      env.cleanup();
    }
  });

  test("R3 Codex-N4: argv matcher does not swallow another tunnel's positional name as an unknown flag value", () => {
    const sharedCfg = "/tmp/shared.yml";
    const uuid = "12345678-1234-1234-1234-1234567890ab";
    const m = (...args: string[]) =>
      matchesCloudflaredArgv(["cloudflared", ...args], uuid, sharedCfg, "custom-tun");

    // Unknown or boolean flags must never swallow another tunnel's positional name.
    expect(m("tunnel", "--config", sharedCfg, "run", "--force", "other-tun")).toBe(false);
    expect(m("tunnel", "--config", sharedCfg, "run", "--unknown-flag", "other-tun")).toBe(false);
    expect(m("tunnel", "--config", sharedCfg, "run", "--force", "custom-tun")).toBe(true);
    // Known value flags and --flag=value forms still work.
    expect(m("--autoupdate-freq", "24h", "tunnel", "--config", sharedCfg, "run")).toBe(true);
    expect(m("tunnel", "--unknown=v", "--config", sharedCfg, "run", "--other=v")).toBe(true);
  });

  test("R3 Codex-N5: off reads expose-state.json with O_NOFOLLOW and a size cap so symlinks, FIFOs, and oversize files cannot hang or suppress cleanup", async () => {
    const env = makeCfEnv();
    try {
      const outside = join(env.root, "outside");
      mkdirSync(outside, { recursive: true });
      const vaultEnvDir = join(env.configDir, "vault");
      mkdirSync(vaultEnvDir, { recursive: true });
      const vaultEnvPath = join(vaultEnvDir, ".env");

      const validTailscaleState = JSON.stringify({
        version: 1,
        layer: "public",
        mode: "path",
        canonicalFqdn: "box.example.ts.net",
        port: 1939,
        funnel: true,
        entries: [{ kind: "proxy", mount: "/", target: "http://127.0.0.1:1939", service: "hub" }],
        hubOrigin: "https://box.example.ts.net",
      });

      // Case A: symlink at expose-state.json pointing to valid Tailscale state must NOT suppress cleanup.
      const t1 = seedTunnel(env);
      const outsideTsState = join(outside, "tailscale-expose-state.json");
      writeFileSync(outsideTsState, validTailscaleState);
      symlinkSync(outsideTsState, env.exposeStatePath);
      writeFileSync(vaultEnvPath, "PARACHUTE_HUB_ORIGIN=https://vault.example.com\nOTHER=1\n");
      expect(await exposeCloudflareOff({ ...t1.off, alive: () => false })).toBe(0);
      expect(existsSync(env.statePath)).toBe(false);
      expect(() => lstatSync(env.exposeStatePath)).toThrow();
      expect(readFileSync(outsideTsState, "utf8")).toBe(validTailscaleState);
      expect(readFileSync(vaultEnvPath, "utf8")).not.toContain("PARACHUTE_HUB_ORIGIN");

      // Case B: oversize (>256 KiB) valid Tailscale JSON at expose-state.json is refused and cleared.
      const t2 = seedTunnel(env);
      writeFileSync(env.exposeStatePath, `${validTailscaleState}${" ".repeat(260 * 1024)}`);
      writeFileSync(vaultEnvPath, "PARACHUTE_HUB_ORIGIN=https://vault.example.com\n");
      expect(await exposeCloudflareOff({ ...t2.off, alive: () => false })).toBe(0);
      expect(existsSync(env.exposeStatePath)).toBe(false);
      expect(readFileSync(vaultEnvPath, "utf8")).not.toContain("PARACHUTE_HUB_ORIGIN");

      // Case C: symlink at expose-state.json pointing to a FIFO must not hang teardown.
      const fifoPath = join(outside, "hang.fifo");
      const mk = spawnSync("mkfifo", [fifoPath]);
      if (mk.status === 0) {
        const t3 = seedTunnel(env);
        symlinkSync(fifoPath, env.exposeStatePath);
        writeFileSync(vaultEnvPath, "PARACHUTE_HUB_ORIGIN=https://vault.example.com\n");
        expect(await exposeCloudflareOff({ ...t3.off, alive: () => false })).toBe(0);
        expect(() => lstatSync(env.exposeStatePath)).toThrow();
        expect(existsSync(fifoPath)).toBe(true);
        expect(readFileSync(vaultEnvPath, "utf8")).not.toContain("PARACHUTE_HUB_ORIGIN");

        // Case D: direct FIFO at expose-state.json must not hang teardown either.
        const t4 = seedTunnel(env);
        const mk2 = spawnSync("mkfifo", [env.exposeStatePath]);
        if (mk2.status === 0) {
          writeFileSync(vaultEnvPath, "PARACHUTE_HUB_ORIGIN=https://vault.example.com\n");
          expect(await exposeCloudflareOff({ ...t4.off, alive: () => false })).toBe(0);
          expect(() => lstatSync(env.exposeStatePath)).toThrow();
          expect(readFileSync(vaultEnvPath, "utf8")).not.toContain("PARACHUTE_HUB_ORIGIN");
        }
      }
    } finally {
      env.cleanup();
    }
  });

  test("R3 review: value flags outside the common ones, and single-dash flags, do not hide a connector", () => {
    const cfg = "/tmp/cfg/config.yml";
    const m = (...args: string[]) =>
      matchesCloudflaredArgv(["cloudflared", ...args], "uuid", cfg, "custom-tun");
    expect(m("tunnel", "--edge", "1.2.3.4:7844", "--config", cfg, "run")).toBe(true);
    expect(m("tunnel", "--config", cfg, "run", "--proxy-connection-timeout", "90s")).toBe(true);
    expect(m("tunnel", "--cacert", "/tmp/ca.pem", "run", "custom-tun")).toBe(true);
    expect(m("tunnel", "-config", cfg, "run")).toBe(true);
    expect(m("tunnel", `-config=${cfg}`, "run")).toBe(true);
    expect(m("tunnel", "run", "-p", "quic", "custom-tun")).toBe(true);
    expect(m("tunnel", "-config", "/tmp/other.yml", "run")).toBe(false);
  });

  test("R3 review: a launchd job that stays loaded and will not boot out is a failed removal", () => {
    const remove = (printed: string, bootoutCode: number, hasFile: boolean, printCode = 0) =>
      removeConnectorService({
        tunnelName: "custom-tun",
        deps: {
          platform: "darwin",
          getuid: () => 501,
          homeDir: () => "/Users/op",
          userName: () => "op",
          which: (b) => `/bin/${b}`,
          run: (cmd) =>
            cmd.includes("print")
              ? { code: printCode, stdout: printed, stderr: "" }
              : { code: bootoutCode, stdout: "", stderr: "bootout said no" },
          writeFile: () => {},
          removeFile: () => {},
          readFile: () => undefined,
          exists: () => hasFile,
        },
      });
    const waiting = "state = spawn scheduled\n";
    const failed = remove(waiting, 5, true);
    expect(failed.failed).toBe(true);
    expect(failed.messages.join("\n")).toContain("bootout said no");
    expect(remove(waiting, 0, true).failed).toBeUndefined();
    expect(remove("\tpid = 97001\n", 5, true).failed).toBe(true);
    // Gone, then a check that could not be made.
    expect(remove("", 0, true, 113).failed).toBeUndefined();
    expect(remove("", 0, true, 125).failed).toBe(true);
    // Still stopping: the caller waits for the PID instead.
    expect(remove("\tpid = 97001\n", 36, true).failed).toBeUndefined();
    expect(remove("\tpid = 97001\n", 36, false).failed).toBeUndefined();
    expect(remove("\tpid = 97001\n", 5, false).failed).toBe(true);
  });

  test.skipIf(process.platform !== "linux")(
    "R3 review: the state lock's descriptor is close-on-exec, so a connector can't inherit the lock",
    async () => {
      const env = makeCfEnv();
      try {
        const lock = `${env.statePath}.lock`;
        const flags = await withCloudflaredStateLock(
          env.statePath,
          () => {
            const ino = statSync(lock).ino;
            for (const fd of readdirSync("/proc/self/fd")) {
              const st = statSync(`/proc/self/fd/${fd}`, { throwIfNoEntry: false });
              if (st?.ino !== ino) continue;
              const info = readFileSync(`/proc/self/fdinfo/${fd}`, "utf8");
              return Number.parseInt(/^flags:\s*(\d+)/m.exec(info)?.[1] ?? "0", 8);
            }
            return 0;
          },
          { allowedRoot: env.configDir },
        );
        expect(flags & 0x80000).toBe(0x80000);
      } finally {
        env.cleanup();
      }
    },
  );

  test("R3 review: a lock file created with a bad mode is repaired, not left to block every later run", async () => {
    const env = makeCfEnv();
    const old = process.umask(0o777);
    try {
      const opts = { allowedRoot: env.configDir };
      expect(await withCloudflaredStateLock(env.statePath, () => "a", opts)).toBe("a");
      process.umask(old);
      expect(await withCloudflaredStateLock(env.statePath, () => "b", opts)).toBe("b");
      expect(statSync(`${env.statePath}.lock`).mode & 0o777).toBe(0o600);
    } finally {
      process.umask(old);
      env.cleanup();
    }
  });

  test("R3 review: a stray connector beside the legacy tunnel stops up before DNS changes; --force-pid clears it", async () => {
    const env = makeCfEnv();
    try {
      for (const [forcePid, serviceManaged] of [
        [undefined, true],
        [undefined, false],
        [97021, true],
      ] as const) {
        const t = seedTunnel(env);
        const legacy = makeCfRecord({
          pid: 97020,
          startTime: "97020",
          tunnelName: "parachute",
          tunnelUuid: "0000aaaa-0000-0000-0000-000000000002",
          configPath: join(env.configDir, "legacy.yml"),
          hostname: "vault.example.com",
          ...(serviceManaged ? { serviceManaged } : {}),
        });
        writeCloudflaredState({ version: 2, tunnels: { parachute: legacy } }, env.statePath);
        // Without a service, the recorded connector has already exited.
        const live = new Set(serviceManaged ? [97020, 97021] : [97021]);
        const removed: string[] = [];
        const code = await exposeCloudflareUp("vault.example.com", {
          ...t.up,
          alive: (p) => live.has(p),
          kill: (p) => live.delete(p),
          readServicePid: (a) =>
            a.tunnelName === "parachute" && live.has(97020) ? 97020 : undefined,
          connectorPids: (uuid) =>
            uuid === "0000aaaa-0000-0000-0000-000000000002" ? [...live] : [],
          removeService: (a) => {
            removed.push(a.tunnelName);
            live.delete(97020);
            return { removed: true, messages: [] };
          },
          installService: () => ({ outcome: "fallback", messages: [] }),
          spawner: { spawn: () => fakeConnector(97022) },
          sleep: async () => {},
          ...(forcePid !== undefined ? { forcePid } : {}),
        });
        if (forcePid === undefined) {
          expect(code).toBe(1);
          expect(t.out()).toContain("--force-pid 97021");
          expect(t.calls.some((c) => c.includes("route"))).toBe(false);
          expect(removed).toEqual([]);
        } else {
          expect(t.out()).toContain("Stopped orphan cloudflared connector (pid 97021)");
          expect(code).toBe(0);
          expect(live.size).toBe(0);
        }
      }
    } finally {
      env.cleanup();
    }
  });

  test("R3 review: a failed refresh waits for both the first and the later service PID to drain", async () => {
    const env = makeCfEnv();
    try {
      const t = seedTunnel(env, { serviceManaged: true });
      const reports = [97001, 97030, 97030];
      let installed = false;
      let polls = 0;
      let spawned = 0;
      const live = (p: number) => p === 97001 && polls < 40;
      const code = await exposeCloudflareUp("vault.example.com", {
        ...t.up,
        alive: live,
        readServicePid: () => (installed ? reports.splice(1, 1)[0] : 97001),
        connectorPids: () => (live(97001) ? [97001] : []),
        connectorServiceDeps: { platform: "darwin" } as ConnectorServiceDeps,
        installService: () => {
          installed = true;
          return { outcome: "fallback", messages: [] };
        },
        spawner: {
          spawn: () => {
            spawned++;
            return fakeConnector(97031);
          },
        },
        sleep: async () => {
          if (installed) polls++;
        },
      });
      expect(t.out()).not.toContain("still running");
      expect(code).toBe(0);
      expect(spawned).toBe(1);
      expect(polls).toBeGreaterThanOrEqual(40);
    } finally {
      env.cleanup();
    }
  });

  test("R3 review: off says so and exits 1 when expose-state.json can't be deleted", async () => {
    const env = makeCfEnv();
    try {
      const t = seedTunnel(env);
      mkdirSync(env.exposeStatePath);
      expect(await exposeCloudflareOff({ ...t.off, alive: () => false })).toBe(1);
      expect(t.out()).toContain(`Could not delete ${env.exposeStatePath}`);
    } finally {
      env.cleanup();
    }
  });

  test("R4 Codex-N1: state lock creates with O_CREAT|O_EXCL at 0600, never chmods an existing lock, and refuses hard-linked, non-regular, or foreign-owned locks", async () => {
    const env = makeCfEnv();
    const lock = `${env.statePath}.lock`;
    const opts = { allowedRoot: env.configDir, timeoutMs: 80, pollMs: 5 };
    try {
      // Case A: hard link at lock path to an unrelated executable must be refused without changing its mode.
      const victim = join(env.root, "victim-exe");
      writeFileSync(victim, "#!/bin/sh\necho hi\n");
      chmodSync(victim, 0o755);
      linkSync(victim, lock);
      await expect(withCloudflaredStateLock(env.statePath, () => "nope", opts)).rejects.toThrow(
        CloudflaredLockError,
      );
      expect(statSync(victim).mode & 0o777).toBe(0o755);
      rmSync(lock);

      // Case B: existing single-link regular file owned by us is not chmodded.
      writeFileSync(lock, "");
      chmodSync(lock, 0o644);
      expect(await withCloudflaredStateLock(env.statePath, () => "existing", opts)).toBe(
        "existing",
      );
      expect(statSync(lock).mode & 0o777).toBe(0o644);
      rmSync(lock);

      // Case C: newly created lock is created with mode 0600.
      expect(await withCloudflaredStateLock(env.statePath, () => "created", opts)).toBe("created");
      expect(statSync(lock).mode & 0o777).toBe(0o600);
      rmSync(lock);

      // Case D: non-regular FIFO at lock path is refused without hanging.
      const mk = spawnSync("mkfifo", [lock]);
      if (mk.status === 0) {
        await expect(withCloudflaredStateLock(env.statePath, () => "nope", opts)).rejects.toThrow(
          CloudflaredLockError,
        );
        rmSync(lock);
      }

      // Case E: existing lock not owned by our uid is refused, not repaired.
      writeFileSync(lock, "");
      chmodSync(lock, 0o644);
      const origGetuid = process.getuid;
      if (typeof origGetuid === "function") {
        const fakeUid = origGetuid() + 1;
        Object.defineProperty(process, "getuid", { value: () => fakeUid, configurable: true });
        try {
          await expect(withCloudflaredStateLock(env.statePath, () => "nope", opts)).rejects.toThrow(
            CloudflaredLockError,
          );
        } finally {
          Object.defineProperty(process, "getuid", { value: origGetuid, configurable: true });
        }
        expect(statSync(lock).mode & 0o777).toBe(0o644);
      }
    } finally {
      env.cleanup();
    }
  });

  test("R4 Codex-N2: state lock aborts with an error if the lock path is unlinked or replaced while held", async () => {
    const env = makeCfEnv();
    const lock = `${env.statePath}.lock`;
    const opts = { allowedRoot: env.configDir, timeoutMs: 80, pollMs: 5 };
    try {
      // Case A: unlinked during fn().
      await expect(
        withCloudflaredStateLock(
          env.statePath,
          () => {
            rmSync(lock);
            return "done";
          },
          opts,
        ),
      ).rejects.toThrow(CloudflaredLockError);

      // Case B: unlinked and replaced with a new inode during fn().
      await expect(
        withCloudflaredStateLock(
          env.statePath,
          () => {
            rmSync(lock);
            writeFileSync(lock, "");
            return "done";
          },
          opts,
        ),
      ).rejects.toThrow(CloudflaredLockError);
    } finally {
      env.cleanup();
    }
  });

  test("R4 N2/N3: off clears the vault origin under the state lock, so losing the lock there fails the command", async () => {
    const env = makeCfEnv();
    try {
      const t = seedTunnel(env);
      const vaultEnvPath = join(env.configDir, "vault", ".env");
      mkdirSync(dirname(vaultEnvPath), { recursive: true });
      writeFileSync(vaultEnvPath, "PARACHUTE_HUB_ORIGIN=https://vault.example.com\n");
      await expect(
        exposeCloudflareOff({
          ...t.off,
          alive: () => false,
          log: (l) => {
            if (l.includes("cleared PARACHUTE_HUB_ORIGIN")) rmSync(`${env.statePath}.lock`);
          },
        }),
      ).rejects.toThrow("while held");
      expect(readFileSync(vaultEnvPath, "utf8")).not.toContain("PARACHUTE_HUB_ORIGIN");
    } finally {
      env.cleanup();
    }
  });

  test("R4 review: up that loses the state lock while saving aborts without touching vault's origin; up that can't take it names the running connector", async () => {
    // `now()` runs just before the locked write; its value is serialized inside it.
    const env = makeCfEnv();
    const lock = `${env.statePath}.lock`;
    try {
      const vaultEnvPath = join(env.configDir, "vault", ".env");
      mkdirSync(dirname(vaultEnvPath), { recursive: true });
      const at = "2027-01-01T00:00:00.000Z";
      const upOpts = (t: ReturnType<typeof seedTunnel>) => ({
        ...t.up,
        alive: () => false,
        installService: () => ({ outcome: "fallback" as const, messages: [] }),
        spawner: { spawn: () => fakeConnector(97022) },
        sleep: async () => {},
        supervisor: {
          driveModuleOp: async () => ({ status: 200, body: {} }),
          openDb: () => ({ close() {} }) as unknown as import("bun:sqlite").Database,
          selfHealOperatorTokenIssuer: async () => ({ kind: "fresh" as const }),
          ensureHubVersion: async () => ({
            outcome: "match" as const,
            installedVersion: "test",
            messages: [],
          }),
        },
      });

      const t1 = seedTunnel(env);
      writeFileSync(
        env.manifestPath,
        JSON.stringify({
          services: [
            {
              name: "parachute-vault",
              port: 1940,
              paths: ["/vault/default"],
              health: "/health",
              version: "0.0.0",
            },
          ],
        }),
      );
      const droppedInside = {
        toISOString: () => ({
          toJSON: () => {
            rmSync(lock, { force: true });
            return at;
          },
        }),
      } as unknown as Date;
      await expect(
        exposeCloudflareUp("vault.example.com", { ...upOpts(t1), now: () => droppedInside }),
      ).rejects.toThrow("while held");
      expect(existsSync(vaultEnvPath)).toBe(false);

      const t2 = seedTunnel(env);
      const refused = () => {
        rmSync(lock, { force: true });
        writeFileSync(join(env.root, "other"), "");
        linkSync(join(env.root, "other"), lock);
        return new Date(at);
      };
      await expect(
        exposeCloudflareUp("vault.example.com", { ...upOpts(t2), now: refused }),
      ).rejects.toThrow(CloudflaredLockError);
      expect(t2.out()).toContain("The connector (pid 97022) is running");
      expect(t2.out()).toContain("--force-pid 97022");
    } finally {
      env.cleanup();
    }
  });

  test("R4 review: off keeps the tunnel record when vault's origin can't be cleared, so a re-run finishes", async () => {
    const env = makeCfEnv();
    try {
      const t = seedTunnel(env);
      const vaultEnvPath = join(env.configDir, "vault", ".env");
      mkdirSync(vaultEnvPath, { recursive: true });
      await expect(exposeCloudflareOff({ ...t.off, alive: () => false })).rejects.toThrow();
      expect(listTunnelRecords(readCloudflaredState(env.statePath))).toHaveLength(1);
      rmSync(vaultEnvPath, { recursive: true });
      writeFileSync(vaultEnvPath, "PARACHUTE_HUB_ORIGIN=https://vault.example.com\n");
      expect(await exposeCloudflareOff({ ...t.off, alive: () => false })).toBe(0);
      expect(listTunnelRecords(readCloudflaredState(env.statePath))).toHaveLength(0);
      expect(readFileSync(vaultEnvPath, "utf8")).not.toContain("PARACHUTE_HUB_ORIGIN");
    } finally {
      env.cleanup();
    }
  });

  test("R4 review: off never signals a live untimed record even with --force-pid, and clears once the PID is dead", async () => {
    for (const readable of [true, false]) {
      const env = makeCfEnv();
      try {
        const t = seedTunnel(env, { startTime: undefined });
        const killed: number[] = [];
        let alive = true;
        const off = {
          ...t.off,
          forcePid: 97001,
          alive: () => alive,
          readStartTime: () => (readable ? "900009" : undefined),
          kill: (p: number) => {
            killed.push(p);
          },
          sleep: async () => {},
        };
        expect(await exposeCloudflareOff(off)).toBe(1);
        expect(killed).toEqual([]);
        expect(existsSync(env.statePath)).toBe(true);
        // Once the operator stops the process, off treats the dead PID as exited.
        alive = false;
        expect(await exposeCloudflareOff({ ...off, forcePid: undefined })).toBe(0);
        expect(killed).toEqual([]);
        expect(existsSync(env.statePath)).toBe(false);
      } finally {
        env.cleanup();
      }
    }
  });

  test("R4 review: off on a dead untimed record keeps state on failed cleanup, never signals on PID reuse, and fails cleanly in a read-only dir", async () => {
    const env = makeCfEnv();
    const stateDir = join(env.configDir, "state");
    try {
      const t = seedTunnel(env, { startTime: undefined });
      let reused = false;
      const off = {
        ...t.off,
        forcePid: 97001,
        alive: () => reused,
        readStartTime: () => (reused ? "900010" : undefined),
        kill: () => {
          throw new Error("must not signal a reused PID");
        },
        sleep: async () => {},
      };
      mkdirSync(env.exposeStatePath);
      expect(await exposeCloudflareOff(off)).toBe(1);
      rmSync(env.exposeStatePath, { recursive: true });
      // After PID reuse, retry refuses without signalling the unrelated process.
      reused = true;
      expect(await exposeCloudflareOff(off)).toBe(1);
      // Once dead again, off clears the record.
      reused = false;
      expect(await exposeCloudflareOff({ ...off, forcePid: undefined })).toBe(0);

      if (process.getuid?.() === 0) return;
      reused = false;
      const vaultEnvPath = join(env.configDir, "vault", ".env");
      mkdirSync(dirname(vaultEnvPath), { recursive: true });
      writeFileSync(vaultEnvPath, "PARACHUTE_HUB_ORIGIN=https://vault.example.com\n");
      const second = makeCfRecord({
        pid: 97002,
        startTime: "97002",
        tunnelName: "other-tun",
        configPath: join(env.configDir, "other.yml"),
      });
      seedTunnel(env, { startTime: undefined });
      writeCloudflaredState(
        {
          version: 2,
          tunnels: {
            "custom-tun": findTunnelRecord(readCloudflaredState(env.statePath), "custom-tun")!,
            "other-tun": second,
          },
        },
        env.statePath,
      );
      mkdirSync(stateDir);
      const statePath = join(stateDir, "cloudflared-state.json");
      const original = readFileSync(env.statePath, "utf8");
      writeFileSync(statePath, original);
      writeFileSync(`${statePath}.lock`, "");
      writeFileSync(env.exposeStatePath, "{}");
      chmodSync(stateDir, 0o500);
      // Temp-file-then-rename fails in a read-only dir: throws and leaves old files intact.
      await expect(
        exposeCloudflareOff({ ...off, statePath, tunnelName: "custom-tun" }),
      ).rejects.toThrow();
      expect(readFileSync(statePath, "utf8")).toBe(original);
      expect(existsSync(env.exposeStatePath)).toBe(true);
      expect(readFileSync(vaultEnvPath, "utf8")).toContain("PARACHUTE_HUB_ORIGIN");
    } finally {
      if (existsSync(stateDir)) chmodSync(stateDir, 0o700);
      env.cleanup();
    }
  });

  test("R4 review: up refuses when the prior PID is reused by a legacy-tunnel connector while stopping", async () => {
    const env = makeCfEnv();
    try {
      const t = seedTunnel(env, { pid: 97031, startTime: "900002" });
      const prior = findTunnelRecord(readCloudflaredState(env.statePath), "custom-tun")!;
      const legacy = makeCfRecord({
        pid: 97030,
        startTime: "97030",
        tunnelName: "parachute",
        tunnelUuid: "0000aaaa-0000-0000-0000-000000000002",
        configPath: join(env.configDir, "legacy.yml"),
        hostname: "vault.example.com",
      });
      const before = { version: 2 as const, tunnels: { parachute: legacy, "custom-tun": prior } };
      writeCloudflaredState(before, env.statePath);
      let routed = false;
      const code = await exposeCloudflareUp("vault.example.com", {
        ...t.up,
        alive: (p) => p === 97031,
        readStartTime: () => (routed ? "900003" : "900002"),
        resolveHost: async () => {
          routed = true;
          return ["104.16.0.1"];
        },
        kill: () => {
          throw new Error("must not signal a reused PID");
        },
        connectorPids: (uuid) =>
          routed && uuid === "0000aaaa-0000-0000-0000-000000000002" ? [97031] : [],
        installService: () => {
          throw new Error("must not install");
        },
        sleep: async () => {},
      });
      expect(code).toBe(1);
      expect(t.out()).toContain("prior PID 97031 changed start time");
      expect(readCloudflaredState(env.statePath)?.tunnels).toEqual(before.tunnels);
    } finally {
      env.cleanup();
    }
  });

  test("R4 Codex-N3: off keeps vault PARACHUTE_HUB_ORIGIN when expose-state.json cannot be deleted", async () => {
    const env = makeCfEnv();
    const roDir = join(env.configDir, "ro-expose");
    try {
      const vaultEnvDir = join(env.configDir, "vault");
      mkdirSync(vaultEnvDir, { recursive: true });
      const vaultEnvPath = join(vaultEnvDir, ".env");

      // Case A: directory at expose-state.json prevents unlink.
      const t1 = seedTunnel(env);
      mkdirSync(env.exposeStatePath);
      writeFileSync(vaultEnvPath, "PARACHUTE_HUB_ORIGIN=https://vault.example.com\nOTHER=1\n");
      expect(await exposeCloudflareOff({ ...t1.off, alive: () => false })).toBe(1);
      expect(readFileSync(vaultEnvPath, "utf8")).toContain(
        "PARACHUTE_HUB_ORIGIN=https://vault.example.com",
      );
      // The tunnel record stays, so a re-run after the cause is fixed finishes the job.
      expect(listTunnelRecords(readCloudflaredState(env.statePath))).toHaveLength(1);
      rmSync(env.exposeStatePath, { recursive: true });
      expect(await exposeCloudflareOff({ ...t1.off, alive: () => false })).toBe(0);
      expect(listTunnelRecords(readCloudflaredState(env.statePath))).toHaveLength(0);
      expect(readFileSync(vaultEnvPath, "utf8")).toBe("OTHER=1\n");

      // Case B: readable Cloudflare expose-state.json inside a read-only parent directory (unlink EACCES).
      if (typeof process.getuid === "function" && process.getuid() !== 0) {
        const t2 = seedTunnel(env);
        mkdirSync(roDir, { recursive: true });
        const roExposePath = join(roDir, "expose-state.json");
        writeFileSync(
          roExposePath,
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
        chmodSync(roDir, 0o500);
        writeFileSync(vaultEnvPath, "PARACHUTE_HUB_ORIGIN=https://vault.example.com\nOTHER=1\n");
        expect(
          await exposeCloudflareOff({
            ...t2.off,
            exposeStatePath: roExposePath,
            alive: () => false,
          }),
        ).toBe(1);
        expect(existsSync(roExposePath)).toBe(true);
        expect(readFileSync(vaultEnvPath, "utf8")).toContain(
          "PARACHUTE_HUB_ORIGIN=https://vault.example.com",
        );
      }
    } finally {
      if (existsSync(roDir)) chmodSync(roDir, 0o700);
      env.cleanup();
    }
  });

  test("R4 Claude-N1: up refuses when a forced legacy orphan PID changes start time and is reused by another legacy connector", async () => {
    const env = makeCfEnv();
    try {
      const t = seedTunnel(env);
      const legacy = makeCfRecord({
        pid: 97020,
        startTime: "97020",
        tunnelName: "parachute",
        tunnelUuid: "0000aaaa-0000-0000-0000-000000000002",
        configPath: join(env.configDir, "legacy.yml"),
        hostname: "vault.example.com",
      });
      writeCloudflaredState({ version: 2, tunnels: { parachute: legacy } }, env.statePath);

      let startReads = 0;
      let spawned = 0;
      const code = await exposeCloudflareUp("vault.example.com", {
        ...t.up,
        forcePid: 97021,
        alive: (p) => p === 97021,
        readStartTime: (p) => {
          if (p !== 97021) return String(p);
          // First read in preflight sees "900002"; stop-phase check sees reused PID "900003".
          return ++startReads === 1 ? "900002" : "900003";
        },
        kill: () => {
          throw new Error("must not signal a reused PID");
        },
        connectorPids: (uuid) => (uuid === "0000aaaa-0000-0000-0000-000000000002" ? [97021] : []),
        installService: () => ({ outcome: "fallback", messages: [] }),
        spawner: {
          spawn: () => {
            spawned++;
            return fakeConnector(97022);
          },
        },
        sleep: async () => {},
      });
      expect(code).toBe(1);
      expect(spawned).toBe(0);
      expect(t.out()).toContain("changed start time");
      expect(findTunnelRecord(readCloudflaredState(env.statePath), "parachute")).toEqual(legacy);
    } finally {
      env.cleanup();
    }
  });

  test("R5 Codex-N3: up that loses the state lock aborts without persisting hubOrigin or restarting vault", async () => {
    const env = makeCfEnv();
    const lock = `${env.statePath}.lock`;
    try {
      const vaultEnvPath = join(env.configDir, "vault", ".env");
      mkdirSync(dirname(vaultEnvPath), { recursive: true });
      writeFileSync(
        env.manifestPath,
        JSON.stringify({
          services: [
            {
              name: "parachute-vault",
              port: 1940,
              paths: ["/vault/default"],
              health: "/health",
              version: "0.0.0",
            },
          ],
        }),
      );

      for (const otherVaultEnv of [
        "OTHER=1\n",
        "PARACHUTE_HUB_ORIGIN=https://other.example.com\n",
      ]) {
        const t = seedTunnel(env);
        writeFileSync(vaultEnvPath, otherVaultEnv);
        let restartCalls = 0;
        const droppedInside = {
          toISOString: () => ({
            toJSON: () => {
              rmSync(lock, { force: true });
              return "2027-01-01T00:00:00.000Z";
            },
          }),
        } as unknown as Date;

        await expect(
          exposeCloudflareUp("vault.example.com", {
            ...t.up,
            alive: () => false,
            installService: () => ({ outcome: "fallback" as const, messages: [] }),
            spawner: { spawn: () => fakeConnector(97022) },
            sleep: async () => {},
            now: () => droppedInside,
            supervisor: {
              driveModuleOp: async () => {
                restartCalls++;
                return { status: 200, body: {} };
              },
              openDb: () => ({ close() {} }) as unknown as import("bun:sqlite").Database,
              selfHealOperatorTokenIssuer: async () => ({ kind: "fresh" as const }),
              ensureHubVersion: async () => ({
                outcome: "match" as const,
                installedVersion: "test",
                messages: [],
              }),
            },
          }),
        ).rejects.toThrow("while held");
        expect(t.out()).toContain("nothing was changed in vault");

        expect(readFileSync(vaultEnvPath, "utf8")).toBe(otherVaultEnv);
        expect(restartCalls).toBe(0);
      }
    } finally {
      env.cleanup();
    }
  });

  test("R6 Codex-N2: state writes are temp-file-then-rename only; a read-only dir fails cleanly and leaves the old file intact", () => {
    if (process.getuid?.() === 0) return;
    const env = makeCfEnv();
    const stateDir = join(env.configDir, "state-ro-r6");
    const statePath = join(stateDir, "cloudflared-state.json");
    try {
      const t = seedTunnel(env);
      const original = readFileSync(env.statePath, "utf8");
      mkdirSync(stateDir);
      writeFileSync(statePath, original);
      chmodSync(stateDir, 0o500);

      expect(() =>
        writeCloudflaredState(
          { version: 2, tunnels: { "custom-tun": { ...t.rec, pid: 99999 } } },
          statePath,
        ),
      ).toThrow();
      expect(readFileSync(statePath, "utf8")).toBe(original);
    } finally {
      if (existsSync(stateDir)) chmodSync(stateDir, 0o700);
      env.cleanup();
    }
  });

  test("R6 review: the CLI doesn't call an oversized state file malformed or say to just delete it", () => {
    const env = makeCfEnv();
    try {
      writeFileSync(
        join(env.configDir, "cloudflared-state.json"),
        JSON.stringify({
          version: 2,
          tunnels: {},
          pendingHostname: "b".repeat(1024 * 1024),
        }).replace(
          "{}",
          JSON.stringify({ "custom-tun": makeCfRecord({ tunnelName: "custom-tun" }) }),
        ),
      );
      const res = Bun.spawnSync(
        [
          process.execPath,
          join(import.meta.dir, "..", "cli.ts"),
          "expose",
          "public",
          "off",
          "--cloudflare",
        ],
        { env: { ...process.env, HOME: env.root, PARACHUTE_HOME: env.configDir } },
      );
      const err = res.stderr.toString();
      expect(res.exitCode).toBe(1);
      expect(err).toContain("too large");
      expect(err).not.toContain("malformed");
      expect(err).toContain(`Delete ${join(env.configDir, "cloudflared-state.json")}`);
    } finally {
      env.cleanup();
    }
  });

  test("R6 review: the state lock is held during SIGTERM, aborts if lost right before SIGTERM, and is free while draining", async () => {
    for (const loss of [false, "unlinked", "replaced"] as const) {
      const env = makeCfEnv();
      const lock = `${env.statePath}.lock`;
      try {
        const t = seedTunnel(env);
        let killed = false;
        let drained = false;
        let probes = 0;
        let lockAtKill: Promise<string> | undefined;
        const during: string[] = [];
        const code = await exposeCloudflareOff({
          ...t.off,
          alive: () => {
            if (++probes === 3 && loss) {
              rmSync(lock);
              if (loss === "replaced") writeFileSync(lock, "");
            }
            return !drained;
          },
          readStartTime: () => "97001",
          kill: () => {
            killed = true;
            lockAtKill = withCloudflaredStateLock(env.statePath, () => "acquired", {
              allowedRoot: env.configDir,
              timeoutMs: 0,
              pollMs: 1,
            }).catch((err) => (err instanceof CloudflaredLockError ? "locked" : `other:${err}`));
          },
          sleep: async () => {
            expect(killed).toBe(true);
            during.push(
              await withCloudflaredStateLock(env.statePath, () => "acquired", {
                allowedRoot: env.configDir,
                timeoutMs: 0,
              }).catch(() => "locked"),
            );
            drained = true;
          },
        });
        if (loss) {
          expect(code).toBe(1);
          expect(killed).toBe(false);
          expect(t.out()).toContain("Did not signal PID 97001");
        } else {
          expect(code).toBe(0);
          expect(killed).toBe(true);
          expect(await lockAtKill).toBe("locked");
          expect(during).toEqual(["acquired"]);
        }
      } finally {
        env.cleanup();
      }
    }
  });

  test("R6 Codex-N3: read limit is 1 MiB (exact boundary) and an oversized field is refused before off stops anything", async () => {
    const env = makeCfEnv();
    try {
      const READ_LIMIT = 1024 * 1024;

      // Exact read boundary: 1 MiB whitespace-padded valid state succeeds; 1 MiB + 1 throws EFBIG.
      const smallJson = JSON.stringify({
        version: 2,
        tunnels: { "custom-tun": makeCfRecord({ tunnelName: "custom-tun" }) },
      });
      writeFileSync(env.statePath, `${smallJson}${" ".repeat(READ_LIMIT - smallJson.length)}`);
      expect(readFileSync(env.statePath).length).toBe(READ_LIMIT);
      expect(findTunnelRecord(readCloudflaredState(env.statePath), "custom-tun")?.pid).toBe(42420);

      writeFileSync(env.statePath, `${smallJson}${" ".repeat(READ_LIMIT - smallJson.length + 1)}`);
      expect(readFileSync(env.statePath).length).toBe(READ_LIMIT + 1);
      expect(() => readCloudflaredState(env.statePath)).toThrow(CloudflaredStateError);

      // An oversized hand-made state (e.g. 300 KiB hostname) is refused up front before off stops anything.
      const t2 = seedTunnel(env);
      const big = { ...t2.rec, hostname: "h".repeat(300 * 1024) };
      const bigText = JSON.stringify({ version: 2, tunnels: { "custom-tun": big } });
      writeFileSync(env.statePath, bigText);
      await expect(exposeCloudflareOff({ ...t2.off, alive: () => false })).rejects.toThrow(
        CloudflaredStateError,
      );
      expect(readFileSync(env.statePath, "utf8")).toBe(bigText);
    } finally {
      env.cleanup();
    }
  });

  test("R7 Codex-N1: untimed record never signals on --force-pid (including after failed write + PID reuse); dead PID clears on off", async () => {
    // Case A (Codex N1 exact repro): dead untimed record in a read-only dir fails cleanly;
    // restoring write access after PID reuse + retrying with --force-pid must refuse and never signal.
    if (process.getuid?.() !== 0) {
      const env = makeCfEnv();
      const stateDir = join(env.configDir, "state-r7-n1");
      const statePath = join(stateDir, "cloudflared-state.json");
      try {
        const t = seedTunnel(env, { startTime: undefined });
        mkdirSync(stateDir);
        const original = readFileSync(env.statePath, "utf8");
        writeFileSync(statePath, original);
        writeFileSync(`${statePath}.lock`, "");
        chmodSync(stateDir, 0o500);

        let reused = false;
        const killed: number[] = [];
        const offOpts = {
          ...t.off,
          statePath,
          forcePid: 97001,
          alive: () => reused,
          readStartTime: () => (reused ? "900010" : undefined),
          kill: (p: number) => {
            killed.push(p);
          },
          sleep: async () => {},
        };

        let firstFailed = false;
        try {
          firstFailed = (await exposeCloudflareOff(offOpts)) !== 0;
        } catch {
          firstFailed = true;
        }
        expect(firstFailed).toBe(true);
        expect(killed).toEqual([]);
        expect(readFileSync(statePath, "utf8")).toBe(original);

        chmodSync(stateDir, 0o700);
        reused = true;
        expect(await exposeCloudflareOff(offOpts)).toBe(1);
        expect(killed).toEqual([]);
        expect(t.out()).toMatch(/stop it yourself/i);
        expect(t.out()).not.toContain("--force-pid 97001");
        expect(readFileSync(statePath, "utf8")).toBe(original);

        // Once the process is dead, off treats it as exited and clears the state.
        reused = false;
        expect(await exposeCloudflareOff({ ...offOpts, forcePid: undefined })).toBe(0);
        expect(killed).toEqual([]);
        expect(existsSync(statePath)).toBe(false);
      } finally {
        if (existsSync(stateDir)) chmodSync(stateDir, 0o700);
        env.cleanup();
      }
    }

    // Case B: live untimed record refuses on both off and up with --force-pid,
    // whether live start time is readable or unreadable, leaving state untouched.
    for (const liveStart of ["900001", undefined] as const) {
      for (const verb of ["off", "up"] as const) {
        const env = makeCfEnv();
        try {
          const t = seedTunnel(env, { startTime: undefined });
          const original = readFileSync(env.statePath, "utf8");
          const killed: number[] = [];
          const run = seedRunner(t);
          const seams = {
            forcePid: 97001,
            alive: (p: number) => p === 97001,
            readStartTime: () => liveStart,
            kill: (p: number) => {
              killed.push(p);
            },
            removeService: () => {
              throw new Error("must not remove service before refusing untimed record");
            },
            sleep: async () => {},
          };
          const code =
            verb === "off"
              ? await exposeCloudflareOff({ ...t.off, ...seams })
              : await exposeCloudflareUp("vault.example.com", { ...run, ...seams });
          expect(code).toBe(1);
          expect(killed).toEqual([]);
          expect(run.calls.some((c) => c.includes("route"))).toBe(false);
          expect(readFileSync(env.statePath, "utf8")).toBe(original);
          expect(t.out()).toMatch(/stop it yourself/i);
          expect(t.out()).not.toContain("--force-pid 97001");
          // The PID may be another program's by now: say how to get unstuck without killing it.
          expect(t.out()).toContain("restart that program so it gets a new one");
          // A bare `off` would tear down every other tunnel too.
          expect(t.out()).not.toContain("--cloudflare off");
        } finally {
          env.cleanup();
        }
      }
    }
  });

  test("R7 Codex-N2: --force-pid on an orphan requires a readable start time, re-checked after lock acquisition immediately before SIGTERM", async () => {
    // Case A: unreadable start time on an orphan is refused on off and up even with --force-pid.
    for (const verb of ["off", "up"] as const) {
      const env = makeCfEnv();
      try {
        const t = seedTunnel(env);
        const killed: number[] = [];
        const run = seedRunner(t);
        const seams = {
          forcePid: 97050,
          alive: (p: number) => p === 97050,
          readStartTime: (p: number) => (p === 97050 ? undefined : String(p)),
          connectorPids: () => [97050],
          kill: (p: number) => {
            killed.push(p);
          },
          sleep: async () => {},
        };
        const code =
          verb === "off"
            ? await exposeCloudflareOff({ ...t.off, ...seams })
            : await exposeCloudflareUp("vault.example.com", { ...run, ...seams });
        expect(code).toBe(1);
        expect(killed).toEqual([]);
        expect(run.calls.some((c) => c.includes("route"))).toBe(false);
        expect(t.out()).toMatch(/stop it yourself/i);
      } finally {
        env.cleanup();
      }
    }

    // Case B: real lock contention + PID reuse (Codex N2 exact repro):
    // while waiting for the state lock, the orphan exits and an unrelated process reuses its PID
    // with a different readable start time; re-check under the lock refuses and sends no SIGTERM.
    for (const verb of ["off", "up"] as const) {
      const env = makeCfEnv();
      let contenderDone: Promise<void> | undefined;
      let releaseTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        const t = seedTunnel(env);
        const killed: number[] = [];
        let currentStart = "900011";
        let contenderHeld = false;
        const holdLockDuringStop = () => {
          if (contenderDone) return;
          contenderDone = withCloudflaredStateLock(
            env.statePath,
            async () => {
              contenderHeld = true;
              await new Promise<void>((resolve) => {
                releaseTimer = setTimeout(() => {
                  // Simulate original process exiting and another process reusing PID 97050 during lock wait.
                  currentStart = "900012";
                  resolve();
                }, 40);
              });
            },
            { allowedRoot: env.configDir },
          );
        };
        let livenessCalls = 0;
        const seams = {
          forcePid: 97050,
          alive: (p: number) => {
            if (p !== 97050) return false;
            if (++livenessCalls === 2) holdLockDuringStop();
            return true;
          },
          readStartTime: (p: number) => (p === 97050 ? currentStart : String(p)),
          connectorPids: () => [97050],
          kill: (p: number) => {
            killed.push(p);
          },
          sleep: async () => {},
        };
        const code =
          verb === "off"
            ? await exposeCloudflareOff({ ...t.off, ...seams })
            : await exposeCloudflareUp("vault.example.com", { ...seedRunner(t), ...seams });
        expect(contenderHeld).toBe(true);
        expect(code).toBe(1);
        expect(killed).toEqual([]);
        expect(t.out()).toContain("start time does not match");
      } finally {
        if (releaseTimer) clearTimeout(releaseTimer);
        if (contenderDone) await contenderDone.catch(() => {});
        env.cleanup();
      }
    }

    // Case C: when the orphan's start time still matches, SIGTERM runs WITH the state lock held
    // and the lock is released before the drain wait.
    for (const verb of ["off", "up"] as const) {
      const env = makeCfEnv();
      try {
        const t = seedTunnel(env);
        const killed: number[] = [];
        let lockAtKill: Promise<string> | undefined;
        let drained = false;
        const lockDuringDrain: string[] = [];
        const seams = {
          forcePid: 97050,
          alive: (p: number) => p === 97050 && !drained,
          readStartTime: (p: number) => String(p),
          connectorPids: () => (drained ? [] : [97050]),
          kill: (p: number) => {
            killed.push(p);
            lockAtKill = withCloudflaredStateLock(env.statePath, () => "acquired", {
              allowedRoot: env.configDir,
              timeoutMs: 0,
              pollMs: 1,
            }).catch((err) => (err instanceof CloudflaredLockError ? "locked" : `other:${err}`));
          },
          sleep: async () => {
            lockDuringDrain.push(
              await withCloudflaredStateLock(env.statePath, () => "acquired", {
                allowedRoot: env.configDir,
                timeoutMs: 0,
                pollMs: 1,
              }).catch(() => "locked"),
            );
            drained = true;
          },
        };
        const code =
          verb === "off"
            ? await exposeCloudflareOff({ ...t.off, ...seams })
            : await exposeCloudflareUp("vault.example.com", {
                ...seedRunner(t),
                ...seams,
                installService: () => ({ outcome: "fallback" as const, messages: [] }),
                spawner: { spawn: () => fakeConnector(97099) },
              });
        expect(code).toBe(0);
        expect(killed).toEqual([97050]);
        expect(await lockAtKill).toBe("locked");
        expect(lockDuringDrain).toEqual(["acquired"]);
      } finally {
        env.cleanup();
      }
    }
  });

  test("R7 Codex-N3 (updated in R8): re-expose among many tunnels succeeds, and oversized hand-made files refuse before touching services or files", async () => {
    const env = makeCfEnv();
    try {
      // Case A: re-exposing one of many tunnels succeeds (there is no cap on their number).
      const t = seedTunnel(env);
      const fullTunnels: Record<string, CloudflaredTunnelRecord> = { "custom-tun": t.rec };
      for (let i = 1; i < 40; i++) {
        const name = `tun-${String(i).padStart(2, "0")}`;
        fullTunnels[name] = makeCfRecord({
          tunnelName: name,
          configPath: join(env.configDir, `${name}.yml`),
        });
      }
      writeCloudflaredState({ version: 2, tunnels: fullTunnels }, env.statePath);
      expect(
        await exposeCloudflareUp("vault.example.com", {
          ...seedRunner(t),
          alive: () => false,
          installService: () => ({ outcome: "fallback" as const, messages: [] }),
          spawner: { spawn: () => fakeConnector(97099) },
          sleep: async () => {},
        }),
      ).toBe(0);
      expect(findTunnelRecord(readCloudflaredState(env.statePath), "custom-tun")?.pid).toBe(97099);

      // Case B: hand-made state with an oversized tunnel hostname refuses at the start of off
      // before calling removeService or modifying any files.
      const bigA = makeCfRecord({
        pid: 97101,
        startTime: "97101",
        tunnelName: "tun-a",
        hostname: "a".repeat(270 * 1024),
        configPath: join(env.configDir, "a.yml"),
        serviceManaged: true,
      });
      const smallB = makeCfRecord({
        pid: 97102,
        startTime: "97102",
        tunnelName: "tun-b",
        hostname: "b.example.com",
        configPath: join(env.configDir, "b.yml"),
      });
      const twoText = JSON.stringify({ version: 2, tunnels: { "tun-a": bigA, "tun-b": smallB } });
      writeFileSync(env.statePath, twoText);
      let removeCalled = false;
      await expect(
        exposeCloudflareOff({
          ...t.off,
          tunnelName: undefined,
          alive: () => false,
          removeService: () => {
            removeCalled = true;
            return { removed: false, messages: [] };
          },
          readServicePid: () => undefined,
          sleep: async () => {},
        }),
      ).rejects.toThrow(CloudflaredStateError);
      expect(removeCalled).toBe(false);
      expect(readFileSync(env.statePath, "utf8")).toBe(twoText);

      // Case C: hand-made state with an oversized pendingHostname refuses at the start of off
      // before removing services, deleting expose-state.json, or clearing vault/.env.
      const vaultEnvPath = join(env.configDir, "vault", ".env");
      mkdirSync(dirname(vaultEnvPath), { recursive: true });
      writeFileSync(vaultEnvPath, "PARACHUTE_HUB_ORIGIN=https://vault.example.com\n");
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
      const pendingText = JSON.stringify({
        version: 2,
        tunnels: { "custom-tun": t.rec },
        pendingHostname: "b".repeat(300 * 1024),
      });
      writeFileSync(env.statePath, pendingText);
      await expect(
        exposeCloudflareOff({ ...t.off, alive: () => false, sleep: async () => {} }),
      ).rejects.toThrow(CloudflaredStateError);
      expect(readFileSync(env.statePath, "utf8")).toBe(pendingText);
      expect(existsSync(env.exposeStatePath)).toBe(true);
      expect(readFileSync(vaultEnvPath, "utf8")).toContain("PARACHUTE_HUB_ORIGIN");
    } finally {
      env.cleanup();
    }
  });

  test("R8 Codex-N1 & N3: field bounds prevent oversized state at source, and oversized hand-made files fail before DNS, services, or signals", async () => {
    const env = makeCfEnv();
    try {
      const base = makeCfRecord({ tunnelName: "custom-tun", configPath: env.configPath });

      // Part A: every written/read string field has one strict format (R9), which bounds it.
      const longHost = `${"a".repeat(61)}.`.repeat(4) + "b".repeat(5);
      expect(longHost.length).toBe(253);
      const maxValid = {
        version: 2 as const,
        tunnels: {
          "custom-tun": {
            ...base,
            hostname: longHost,
            tunnelUuid: "01234567-89ab-cdef-0123-456789abcdef",
            startedAt: "2026-12-31T23:59:59.999Z",
            startTime: "9".repeat(20),
            configPath: `/${"p".repeat(4095)}`,
          },
        },
        pendingHostname: longHost,
      };
      writeCloudflaredState(maxValid, env.statePath);
      expect(readCloudflaredState(env.statePath)).toEqual(maxValid);

      const bad: Record<string, string[]> = {
        // A 254-character hostname made of valid labels, then bad characters and shapes.
        hostname: [
          `${longHost}b`,
          "vault",
          "-a.example.com",
          "a..example.com",
          "a_b.example.com",
          'a".example.com',
          "a\\.example.com",
          "a\n.example.com",
          "\u009b2J.example.com",
        ],
        tunnelUuid: [
          "../other",
          "01234567-89AB-CDEF-0123-456789ABCDEF",
          "0123456789abcdef0123456789abcdef",
          "01234567-89ab-cdef-0123-456789abcdef0",
          "01234567-89ab-cdef-0123-456789abcdef\n",
          '"'.repeat(36),
        ],
        startedAt: ["yesterday", "2026-12-31", "2026-12-31T23:59:59.999Z\n"],
        startTime: ["9".repeat(21), "", "12a", "-1", "1.5", "jeu. 31 déc. 20:26:08 2026", '"1"'],
        configPath: [`/${"p".repeat(4096)}`, "/a\n/b", "/a\u009b2J"],
      };
      const badStates = Object.entries(bad).flatMap(([key, values]) =>
        values.map((value) => ({
          label: `${key} ${JSON.stringify(value).slice(0, 60)}`,
          state: { version: 2, tunnels: { "custom-tun": { ...base, [key]: value } } } as Record<
            string,
            unknown
          >,
        })),
      );
      for (const value of bad.hostname!) {
        badStates.push({
          label: `pendingHostname ${JSON.stringify(value).slice(0, 60)}`,
          state: { version: 2, tunnels: { "custom-tun": base }, pendingHostname: value },
        });
      }
      for (const { label, state } of badStates) {
        expect(() => writeCloudflaredState(state as never, env.statePath), label).toThrow(
          CloudflaredStateError,
        );
        writeFileSync(env.statePath, JSON.stringify(state));
        expect(() => readCloudflaredState(env.statePath), label).toThrow(CloudflaredStateError);
      }
      // A name from the file is cut short and cleaned before it is printed.
      const badName = `\x1b[31m${"n".repeat(5000)}`;
      writeFileSync(
        env.statePath,
        JSON.stringify({ version: 2, tunnels: { [badName]: { ...base, tunnelName: badName } } }),
      );
      let nameError = "";
      try {
        readCloudflaredState(env.statePath);
      } catch (err) {
        nameError = String(err);
      }
      expect(nameError).toContain("tunnelName must be alphanumeric");
      expect(nameError).not.toContain("\x1b");
      expect(nameError.length).toBeLessThan(1000);
      // A built-in object property isn't a saved tunnel.
      expect(findTunnelRecord({ version: 2, tunnels: {} }, "constructor")).toBeUndefined();

      // writePendingHostname refuses an oversized hostname without corrupting valid state.
      writeCloudflaredState({ version: 2, tunnels: { "custom-tun": base } }, env.statePath);
      writePendingHostname("p".repeat(254), env.statePath);
      expect(readCloudflaredState(env.statePath)?.pendingHostname).toBeUndefined();

      // Part B: up refuses at the start when its record wouldn't fit under 256 KiB.
      const WRITE_LIMIT = 256 * 1024;
      const full: Record<string, CloudflaredTunnelRecord> = {};
      const sizeOf = () =>
        Buffer.byteLength(`${JSON.stringify({ version: 2, tunnels: full }, null, 2)}\n`, "utf8");
      for (let i = 0; sizeOf() < WRITE_LIMIT - 4600; i++) {
        full[`tun-${i}`] = {
          ...base,
          tunnelName: `tun-${i}`,
          configPath: `/${"p".repeat(4095)}`,
        };
      }
      const filler = { ...base, tunnelName: "filler", configPath: "/" };
      full.filler = filler;
      filler.configPath = `/${"p".repeat(WRITE_LIMIT - sizeOf() - 100)}`;
      expect(sizeOf()).toBe(WRITE_LIMIT - 100);
      // Exact write boundary: 256 KiB saves; one byte more throws and keeps the file.
      const roomy = filler.configPath;
      filler.configPath = `${roomy}${"p".repeat(100)}`;
      writeCloudflaredState({ version: 2, tunnels: full }, env.statePath);
      expect(readFileSync(env.statePath).length).toBe(WRITE_LIMIT);
      expect(listTunnelRecords(readCloudflaredState(env.statePath)).length).toBeGreaterThan(50);
      filler.configPath += "p";
      expect(() => writeCloudflaredState({ version: 2, tunnels: full }, env.statePath)).toThrow(
        /too large/,
      );
      expect(readFileSync(env.statePath).length).toBe(WRITE_LIMIT);
      filler.configPath = roomy;
      const tCap = seedTunnel(env);
      writeCloudflaredState({ version: 2, tunnels: full }, env.statePath);
      const capText = readFileSync(env.statePath, "utf8");
      const capRun = seedRunner(tCap);
      let capTouched = false;
      const capUp = {
        ...capRun,
        alive: () => false,
        installService: () => {
          capTouched = true;
          return { outcome: "fallback" as const, messages: [] };
        },
        sleep: async () => {},
      };
      await expect(
        exposeCloudflareUp("new.example.com", { ...capUp, tunnelName: "one-more" }),
      ).rejects.toThrow(/too large/);
      expect(capTouched).toBe(false);
      expect(capRun.calls.some((c) => c.includes("list") || c.includes("route"))).toBe(false);
      expect(readFileSync(env.statePath, "utf8")).toBe(capText);

      // up with oversized configPath (> 4096 bytes made of valid-length segments) refuses before DNS, services, or spawn.
      const tCfg = seedTunnel(env);
      const cfgRun = seedRunner(tCfg);
      const longConfigPath = join(
        env.configDir,
        ...Array.from({ length: 220 }, () => "segment-0123456789"),
        "config.yml",
      );
      expect(Buffer.byteLength(longConfigPath, "utf8")).toBeGreaterThan(4096);
      const cfgCode = await exposeCloudflareUp("vault.example.com", {
        ...cfgRun,
        configPath: longConfigPath,
        alive: () => false,
        installService: () => {
          throw new Error("must not install on oversized configPath");
        },
        sleep: async () => {},
      });
      expect(cfgCode).toBe(1);
      expect(cfgRun.calls.some((c) => c.includes("route"))).toBe(false);
      expect(tCfg.out()).toContain("config path is invalid or too large");

      // up with oversized tunnelUuid returned by cloudflared refuses before routeDns/writeConfig/spawn.
      const tUuid = seedTunnel(env);
      const uuidCalls: string[] = [];
      const uuidCode = await exposeCloudflareUp("vault.example.com", {
        ...tUuid.up,
        runner: async (cmd) => {
          uuidCalls.push(cmd.join(" "));
          if (cmd.includes("--version"))
            return { code: 0, stdout: "cloudflared 2026.1.0", stderr: "" };
          if (cmd.includes("list")) {
            return {
              code: 0,
              stdout: JSON.stringify([{ id: "u".repeat(129), name: "custom-tun" }]),
              stderr: "",
            };
          }
          return { code: 0, stdout: "", stderr: "" };
        },
        alive: () => false,
        installService: () => {
          throw new Error("must not install on oversized tunnelUuid");
        },
        sleep: async () => {},
      });
      expect(uuidCode).toBe(1);
      expect(
        uuidCalls.some((c) => c.includes("delete") || c.includes("create") || c.includes("route")),
      ).toBe(false);
      expect(tUuid.out()).toContain("a tunnel ID that isn't a lowercase UUID");

      // Part C (Codex N1 exact repro): up on a hand-made file with 300 KiB pendingHostname refuses
      // at the start before DNS, services, signals, or spawn, and names repair/remove.
      const tUp = seedTunnel(env);
      const upRun = seedRunner(tUp);
      const bigPending = JSON.stringify({
        version: 2,
        tunnels: { "custom-tun": tUp.rec },
        pendingHostname: "b".repeat(300 * 1024),
      });
      writeFileSync(env.statePath, bigPending);
      let upMutated = false;
      await expect(
        exposeCloudflareUp("vault.example.com", {
          ...upRun,
          alive: () => true,
          readStartTime: () => "97001",
          kill: () => {
            upMutated = true;
          },
          removeService: () => {
            upMutated = true;
            return { removed: true, messages: [] };
          },
          installService: () => {
            upMutated = true;
            return { outcome: "fallback", messages: [] };
          },
          spawner: {
            spawn: () => {
              upMutated = true;
              return fakeConnector(97099);
            },
          },
          sleep: async () => {},
        }),
      ).rejects.toThrow(/repair or remove/);
      expect(upMutated).toBe(false);
      expect(upRun.calls.some((c) => c.includes("route"))).toBe(false);
      expect(readFileSync(env.statePath, "utf8")).toBe(bigPending);

      // Part D (Codex N3 & Claude N3 exact repro): off on a hand-made file with a live timed tunnel
      // and a 300 KiB pendingHostname refuses at the start BEFORE removeService, SIGTERM,
      // expose-state.json deletion, or vault/.env cleanup.
      const tOff = seedTunnel(env);
      const vaultEnvPath = join(env.configDir, "vault", ".env");
      mkdirSync(dirname(vaultEnvPath), { recursive: true });
      writeFileSync(vaultEnvPath, "PARACHUTE_HUB_ORIGIN=https://vault.example.com\n");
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
      writeFileSync(env.statePath, bigPending);
      const offKilled: number[] = [];
      let offRemovedService = false;
      await expect(
        exposeCloudflareOff({
          ...tOff.off,
          alive: (p) => p === 97001,
          readStartTime: () => "97001",
          kill: (p) => {
            offKilled.push(p);
          },
          removeService: () => {
            offRemovedService = true;
            return { removed: true, messages: [] };
          },
          sleep: async () => {},
        }),
      ).rejects.toThrow(/repair or remove/);
      expect(offKilled).toEqual([]);
      expect(offRemovedService).toBe(false);
      expect(readFileSync(env.statePath, "utf8")).toBe(bigPending);
      expect(existsSync(env.exposeStatePath)).toBe(true);
      expect(readFileSync(vaultEnvPath, "utf8")).toContain("PARACHUTE_HUB_ORIGIN");
    } finally {
      env.cleanup();
    }
  });

  test("R8 Codex-N2 & Claude-N1: locked SIGTERM path re-reads state and never signals a PID concurrently recorded by another invocation", async () => {
    // Case A (Claude N1 & Codex N2 exact repro): off --force-pid X sees X as unrecorded; while
    // waiting for the lock, a concurrent up saves X for the same tunnel. off must NOT signal X,
    // must keep the new record/expose-state/vault/.env, and a plain re-run stops the recorded entry.
    {
      const env = makeCfEnv();
      let contenderDone: Promise<void> | undefined;
      let releaseTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        const t = seedTunnel(env, { pid: 97001, startTime: "97001" });
        const vaultEnvPath = join(env.configDir, "vault", ".env");
        mkdirSync(dirname(vaultEnvPath), { recursive: true });
        writeFileSync(vaultEnvPath, "PARACHUTE_HUB_ORIGIN=https://vault.example.com\n");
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
        const concurrentRecord = makeCfRecord({
          pid: 97050,
          startTime: "97050",
          tunnelName: "custom-tun",
          configPath: env.configPath,
          startedAt: "2027-01-01T00:01:00.000Z",
        });
        const killed: number[] = [];
        let contenderRan = false;
        let probes = 0;
        const holdLockAndRecord = () => {
          if (contenderDone) return;
          contenderDone = withCloudflaredStateLock(
            env.statePath,
            async () => {
              contenderRan = true;
              await new Promise<void>((resolve) => {
                releaseTimer = setTimeout(() => {
                  writeCloudflaredState(
                    { version: 2, tunnels: { "custom-tun": concurrentRecord } },
                    env.statePath,
                  );
                  resolve();
                }, 40);
              });
            },
            { allowedRoot: env.configDir },
          );
        };
        const code = await exposeCloudflareOff({
          ...t.off,
          forcePid: 97050,
          alive: (p) => {
            if (p !== 97050) return false;
            if (++probes === 2) holdLockAndRecord();
            return true;
          },
          readStartTime: (p) => String(p),
          connectorPids: () => [97050],
          kill: (p) => {
            killed.push(p);
          },
          sleep: async () => {},
        });
        expect(contenderRan).toBe(true);
        expect(code).toBe(1);
        expect(killed).toEqual([]);
        expect(t.out()).toContain('recorded it for tunnel "custom-tun"');
        expect(findTunnelRecord(readCloudflaredState(env.statePath), "custom-tun")).toEqual(
          concurrentRecord,
        );
        expect(existsSync(env.exposeStatePath)).toBe(true);
        expect(readFileSync(vaultEnvPath, "utf8")).toContain("PARACHUTE_HUB_ORIGIN");

        // Acting on the recorded entry without --force-pid stops it cleanly.
        let running = true;
        const code2 = await exposeCloudflareOff({
          ...t.off,
          alive: (p) => p === 97050 && running,
          readStartTime: (p) => String(p),
          connectorPids: () => (running ? [97050] : []),
          kill: (p) => {
            killed.push(p);
            if (p === 97050) running = false;
          },
          sleep: async () => {},
        });
        expect(code2).toBe(0);
        expect(killed).toEqual([97050]);
        expect(existsSync(env.statePath)).toBe(false);
      } finally {
        if (releaseTimer) clearTimeout(releaseTimer);
        if (contenderDone) await contenderDone.catch(() => {});
        env.cleanup();
      }
    }

    // Case B (Codex N2 repro on up): up --force-pid X sees X as unrecorded; while waiting for the
    // lock, a concurrent up records X under another tunnel. up must NOT signal X, must NOT spawn,
    // and must preserve the newly recorded tunnel.
    {
      const env = makeCfEnv();
      let contenderDone: Promise<void> | undefined;
      let releaseTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        const t = seedTunnel(env, { pid: 97001, startTime: "97001" });
        const otherRecord = makeCfRecord({
          pid: 97050,
          startTime: "97050",
          tunnelName: "other-tun",
          hostname: "other.example.com",
          configPath: join(env.configDir, "other.yml"),
        });
        const killed: number[] = [];
        let spawned = 0;
        let contenderRan = false;
        let probes = 0;
        const holdLockAndRecord = () => {
          if (contenderDone) return;
          contenderDone = withCloudflaredStateLock(
            env.statePath,
            async () => {
              contenderRan = true;
              await new Promise<void>((resolve) => {
                releaseTimer = setTimeout(() => {
                  const cur = readCloudflaredState(env.statePath);
                  writeCloudflaredState(
                    {
                      version: 2,
                      tunnels: { ...(cur?.tunnels ?? {}), "other-tun": otherRecord },
                    },
                    env.statePath,
                  );
                  resolve();
                }, 40);
              });
            },
            { allowedRoot: env.configDir },
          );
        };
        const code = await exposeCloudflareUp("vault.example.com", {
          ...seedRunner(t),
          forcePid: 97050,
          alive: (p) => {
            if (p !== 97050) return false;
            if (++probes === 2) holdLockAndRecord();
            return true;
          },
          readStartTime: (p) => String(p),
          connectorPids: () => [97050],
          kill: (p) => {
            killed.push(p);
          },
          installService: () => ({ outcome: "fallback" as const, messages: [] }),
          spawner: {
            spawn: () => {
              spawned++;
              return fakeConnector(97099);
            },
          },
          sleep: async () => {},
        });
        expect(contenderRan).toBe(true);
        expect(code).toBe(1);
        expect(killed).toEqual([]);
        expect(spawned).toBe(0);
        expect(t.out()).toContain('recorded it for tunnel "other-tun"');
        expect(findTunnelRecord(readCloudflaredState(env.statePath), "other-tun")).toEqual(
          otherRecord,
        );
      } finally {
        if (releaseTimer) clearTimeout(releaseTimer);
        if (contenderDone) await contenderDone.catch(() => {});
        env.cleanup();
      }
    }

    // Case C: stopping a recorded connector whose record was concurrently replaced before SIGTERM
    // must NOT signal and must keep the updated record.
    {
      const env = makeCfEnv();
      let contenderDone: Promise<void> | undefined;
      let releaseTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        const t = seedTunnel(env, { pid: 97001, startTime: "97001" });
        const replaced = {
          ...t.rec,
          serviceManaged: true as const,
          startedAt: "2027-01-01T00:02:00.000Z",
        };
        const killed: number[] = [];
        let contenderRan = false;
        let probes = 0;
        const holdLockAndReplace = () => {
          if (contenderDone) return;
          contenderDone = withCloudflaredStateLock(
            env.statePath,
            async () => {
              contenderRan = true;
              await new Promise<void>((resolve) => {
                releaseTimer = setTimeout(() => {
                  writeCloudflaredState(
                    { version: 2, tunnels: { "custom-tun": replaced } },
                    env.statePath,
                  );
                  resolve();
                }, 40);
              });
            },
            { allowedRoot: env.configDir },
          );
        };
        const code = await exposeCloudflareOff({
          ...t.off,
          alive: (p) => {
            if (p !== 97001) return false;
            if (++probes === 2) holdLockAndReplace();
            return true;
          },
          readStartTime: () => "97001",
          kill: (p) => {
            killed.push(p);
          },
          sleep: async () => {},
        });
        expect(contenderRan).toBe(true);
        expect(code).toBe(1);
        expect(killed).toEqual([]);
        expect(findTunnelRecord(readCloudflaredState(env.statePath), "custom-tun")).toEqual(
          replaced,
        );
      } finally {
        if (releaseTimer) clearTimeout(releaseTimer);
        if (contenderDone) await contenderDone.catch(() => {});
        env.cleanup();
      }
    }

    // Case D: preflight refuses --force-pid when the PID is already recorded by another tunnel
    // before touching DNS or services.
    {
      const env = makeCfEnv();
      try {
        const t = seedTunnel(env, { pid: 97001, startTime: "97001" });
        const otherRecord = makeCfRecord({
          pid: 97050,
          startTime: "97050",
          tunnelName: "other-tun",
          hostname: "other.example.com",
          configPath: join(env.configDir, "other.yml"),
        });
        writeCloudflaredState(
          { version: 2, tunnels: { "custom-tun": t.rec, "other-tun": otherRecord } },
          env.statePath,
        );
        const run = seedRunner(t);
        const killed: number[] = [];
        const code = await exposeCloudflareUp("vault.example.com", {
          ...run,
          forcePid: 97050,
          alive: (p) => p === 97050,
          readStartTime: (p) => String(p),
          connectorPids: () => [97050],
          kill: (p) => {
            killed.push(p);
          },
          sleep: async () => {},
        });
        expect(code).toBe(1);
        expect(killed).toEqual([]);
        expect(run.calls.some((c) => c.includes("route"))).toBe(false);
        expect(t.out()).toContain('recorded for tunnel "other-tun"');
      } finally {
        env.cleanup();
      }
    }
  });

  test("R8 review: off for all tunnels never skips a connector because another tunnel's service record names its PID", async () => {
    // tun-a's unrecorded connector runs as PID 97050. tun-b's service record names
    // the same PID, but its service manager reports nothing running.
    for (const savedStart of ["97050", "900013"]) {
      const env = makeCfEnv();
      try {
        const t = seedTunnel(env);
        const a = makeCfRecord({ pid: 97001, startTime: "97001", tunnelName: "tun-a" });
        const b = makeCfRecord({
          pid: 97050,
          startTime: savedStart,
          tunnelName: "tun-b",
          tunnelUuid: "bbbbbbbb-0000-1111-2222-333333333333",
          configPath: join(env.configDir, "b.yml"),
          serviceManaged: true,
        });
        writeCloudflaredState({ version: 2, tunnels: { "tun-a": a, "tun-b": b } }, env.statePath);
        const before = readFileSync(env.statePath, "utf8");
        const code = await exposeCloudflareOff({
          ...t.off,
          tunnelName: undefined,
          alive: (p) => p === 97050,
          connectorPids: (uuid) => (uuid === a.tunnelUuid ? [97050] : []),
          readServicePid: () => undefined,
          kill: () => {
            throw new Error("must not signal");
          },
          sleep: async () => {},
        });
        expect(code).toBe(1);
        // A different saved start time means tun-b's PID was reused, so tun-b
        // doesn't own it and --force-pid is offered for tun-a.
        expect(t.out()).toContain(
          savedStart === "97050"
            ? 'recorded for tunnel "tun-b"'
            : "--tunnel-name tun-a --force-pid 97050",
        );
        expect(readFileSync(env.statePath, "utf8")).toBe(before);
      } finally {
        env.cleanup();
      }
    }
  });

  test("R8 review: off for all tunnels keeps a tunnel's record while a connector shared with another tunnel still runs", async () => {
    for (const [exits, service, reused] of [
      [true, false, false],
      [false, false, false],
      [true, true, false],
      [true, false, true],
    ]) {
      const env = makeCfEnv();
      try {
        const t = seedTunnel(env);
        // Both records use one config file, so each sweep finds both connectors.
        const a = makeCfRecord({
          pid: 97001,
          startTime: "97001",
          tunnelName: "tun-a",
          ...(service ? { serviceManaged: true as const } : {}),
        });
        const b = makeCfRecord({ pid: 97050, startTime: "97050", tunnelName: "tun-b" });
        writeCloudflaredState({ version: 2, tunnels: { "tun-a": a, "tun-b": b } }, env.statePath);
        const running = new Set([97001, 97050]);
        const killed = new Set<number>();
        const opts = {
          ...t.off,
          alive: (p: number) => running.has(p),
          // `reused`: a new connector takes tun-b's PID as soon as the old one exits.
          readStartTime: (p: number) => (killed.has(p) ? "900006" : String(p)),
          connectorPids: () => [...running],
          readServicePid: () => (service && running.has(97001) ? 97001 : undefined),
          removeService: ({ tunnelName }: { tunnelName: string }) => {
            const removed = Boolean(service) && tunnelName === "tun-a" && running.delete(97001);
            return { removed, messages: [] as string[] };
          },
          kill: (p: number) => {
            if (reused && p === 97050) killed.add(p);
            else if (p === 97001 || exits) running.delete(p);
          },
          sleep: async () => {},
        };
        expect(await exposeCloudflareOff({ ...opts, tunnelName: "tun-a" })).toBe(1);
        expect(running.size).toBe(2);
        expect(t.out()).toContain(
          "Stop every tunnel together with `parachute expose public --cloudflare off`",
        );
        t.logs.length = 0;

        const code = await exposeCloudflareOff({ ...opts, tunnelName: undefined });
        const gone = exits && !reused;
        expect(code).toBe(gone ? 0 : 1);
        if (gone) {
          expect(existsSync(env.statePath)).toBe(false);
        } else {
          expect(listTunnelRecords(readCloudflaredState(env.statePath))).toHaveLength(2);
          expect(t.out()).toContain('PID 97050 may still serve tunnel "tun-a"');
          expect(t.out()).not.toContain("no longer reachable");
        }
      } finally {
        env.cleanup();
      }
    }
  });

  test("R9 Codex-N3: an unreadable start time is never retried; the new connector is stopped through its handle and up fails", async () => {
    const env = makeCfEnv();
    try {
      const t = seedTunnel(env);
      const before = readFileSync(env.statePath, "utf8");
      let reads = 0;
      let stops = 0;
      const signals: number[] = [];
      const code = await exposeCloudflareUp("vault.example.com", {
        ...seedRunner(t),
        alive: (p) => p === 97088,
        // By the second read another process would have the PID.
        readStartTime: (p) => (p === 97088 && ++reads > 1 ? "900010" : undefined),
        kill: (p) => {
          signals.push(p);
        },
        installService: () => ({ outcome: "fallback" as const, messages: [] }),
        spawner: {
          spawn: () => ({
            pid: 97088,
            stop: async () => {
              stops++;
            },
          }),
        },
        sleep: async () => {
          throw new Error("must not wait");
        },
      });
      expect(code).toBe(1);
      expect(reads).toBe(1);
      expect(stops).toBe(1);
      expect(signals).toEqual([]);
      expect(readFileSync(env.statePath, "utf8")).toBe(before);
      expect(existsSync(env.exposeStatePath)).toBe(false);
      expect(t.out()).toContain("Could not read the start time");
      expect(t.out()).toContain("not being served from this machine");
    } finally {
      env.cleanup();
    }
  });

  test("R9 Codex-N3: the real spawner's stop() ends the process it started", async () => {
    const env = makeCfEnv();
    try {
      const child = defaultCloudflaredSpawner.spawn(["sleep", "300"], env.logPath, {
        allowedRoot: env.configDir,
      });
      expect(defaultProbeAlive(child.pid)).toBe("alive");
      expect(readProcessStartTime(child.pid)).toBeDefined();
      await child.stop();
      expect(defaultProbeAlive(child.pid)).toBe("dead");
      await child.stop(); // already gone: nothing to signal
    } finally {
      env.cleanup();
    }
  });

  test("R9 Codex-N1: a tunnel ID that isn't a canonical UUID never reaches a path", async () => {
    for (const id of [
      "../other",
      "EEEEEEEE-0000-1111-2222-333333333333",
      "eeeeeeee" + "0000111122223333" + "33333333",
      "eeeeeeee-0000-1111-2222-333333333333/../../other",
    ]) {
      const env = makeCfEnv();
      try {
        const t = seedTunnel(env);
        // An unrelated JSON file that the joined path would reach.
        writeFileSync(join(env.root, "other.json"), "{}");
        const { runner, calls } = makeCfRunner([
          { code: 0, stdout: "cloudflared 2024.1.0\n", stderr: "" },
          { code: 0, stdout: JSON.stringify([{ id, name: "custom-tun" }]), stderr: "" },
        ]);
        const code = await exposeCloudflareUp("vault.example.com", {
          ...t.up,
          runner,
          alive: () => false,
          spawner: {
            spawn: () => {
              throw new Error("must not spawn");
            },
          },
        });
        expect(code, id).toBe(1);
        expect(calls).toHaveLength(2);
        expect(existsSync(env.configPath)).toBe(false);
        expect(t.out()).toContain("isn't a lowercase UUID");
      } finally {
        env.cleanup();
      }
    }
  });

  test("R9 Codex-N1: the credentials file must be a regular file, for a reused and a newly created tunnel", async () => {
    const uuid = "eeeeeeee-0000-1111-2222-333333333333";
    for (const created of [false, true]) {
      for (const kind of ["symlink", "dangling", "directory", "missing"] as const) {
        if (kind === "missing" && !created) continue; // recreated instead (#593)
        const env = makeCfEnv();
        try {
          const t = seedTunnel(env);
          const creds = join(env.cloudflaredHome, `${uuid}.json`);
          rmSync(creds);
          const elsewhere = join(env.root, "elsewhere.json");
          if (kind !== "dangling") writeFileSync(elsewhere, "{}");
          if (kind === "directory") mkdirSync(creds);
          else if (kind !== "missing") symlinkSync(elsewhere, creds);
          const { runner, calls } = makeCfRunner([
            { code: 0, stdout: "cloudflared 2024.1.0\n", stderr: "" },
            {
              code: 0,
              stdout: JSON.stringify(created ? [] : [{ id: uuid, name: "custom-tun" }]),
              stderr: "",
            },
            ...(created
              ? [{ code: 0, stdout: `Created tunnel custom-tun with id ${uuid}\n`, stderr: "" }]
              : []),
          ]);
          const code = await exposeCloudflareUp("vault.example.com", {
            ...t.up,
            runner,
            alive: () => false,
          });
          expect(code, `${kind} created=${created}`).toBe(1);
          // Refused before a delete, a DNS route or a config write.
          expect(calls).toHaveLength(created ? 3 : 2);
          expect(existsSync(env.configPath)).toBe(false);
          expect(t.out()).toContain(
            kind === "missing" ? "didn't write its credentials" : "must be a regular file",
          );
        } finally {
          env.cleanup();
        }
      }
    }
  });

  test("R9 Codex-N2: a recorded connector isn't signalled once another tunnel's record owns its PID", async () => {
    for (const verb of ["off", "up"] as const) {
      for (const when of ["before the run", "under the lock"] as const) {
        for (const otherStart of ["97001", undefined, "900002"]) {
          const env = makeCfEnv();
          try {
            const t = seedTunnel(env);
            const other = makeCfRecord({
              pid: 97001,
              startTime: otherStart,
              tunnelName: "other-tun",
              hostname: "other.example.com",
              configPath: join(env.configDir, "other.yml"),
            });
            const both = {
              version: 2 as const,
              tunnels: { "custom-tun": t.rec, "other-tun": other },
            };
            if (when === "before the run") writeCloudflaredState(both, env.statePath);
            let running = true;
            let probes = 0;
            const killed: number[] = [];
            const removed: string[] = [];
            const run = seedRunner(t);
            const seams = {
              alive: (p: number) => {
                if (p !== 97001 || !running) return false;
                // The first probe is the preflight; the other `up` saves after it.
                if (++probes === 2 && when === "under the lock") {
                  writeCloudflaredState(both, env.statePath);
                }
                return true;
              },
              kill: (p: number) => {
                killed.push(p);
                running = false;
              },
              removeService: ({ tunnelName }: { tunnelName: string }) => {
                removed.push(tunnelName);
                return { removed: false, messages: [] as string[] };
              },
              sleep: async () => {},
            };
            const code =
              verb === "off"
                ? await exposeCloudflareOff({ ...t.off, ...seams, tunnelName: "custom-tun" })
                : await exposeCloudflareUp("vault.example.com", {
                    ...run,
                    ...seams,
                    spawner: { spawn: () => fakeConnector(97002) },
                  });
            const label = `${verb}, ${when}, other start ${otherStart}`;
            if (otherStart === "900002") {
              // That record's process is gone and its PID was reused: it owns nothing.
              expect(code, label).toBe(0);
              expect(killed, label).toEqual([97001]);
              continue;
            }
            expect(code, label).toBe(1);
            expect(killed, label).toEqual([]);
            expect(t.out(), label).toContain('also recorded for tunnel "other-tun"');
            expect(readCloudflaredState(env.statePath), label).toEqual(both);
            if (when === "before the run") {
              expect(removed, label).toEqual([]);
              expect(run.calls.some((c) => c.includes("route"))).toBe(false);
            }

            // The refusal names `off` for every tunnel, which does stop it, unless
            // the other record can't be proven; then it says to stop it by hand.
            const byHand = otherStart === undefined;
            expect(t.out().includes("stop it yourself"), label).toBe(byHand);
            expect(t.out().includes("Stop every tunnel together"), label).toBe(!byHand);
            if (byHand) continue;
            expect(
              await exposeCloudflareOff({ ...t.off, ...seams, tunnelName: undefined }),
              label,
            ).toBe(0);
            expect(killed, label).toEqual([97001]);
            expect(existsSync(env.statePath), label).toBe(false);
          } finally {
            env.cleanup();
          }
        }
      }
    }
  });

  test("R9 Codex-N2: up stops a connector that only its own two records share", async () => {
    const env = makeCfEnv();
    try {
      const t = seedTunnel(env);
      // `up` is replacing both the tunnel's record and the old shared one.
      const legacy = makeCfRecord({ pid: 97001, startTime: "97001", tunnelName: "parachute" });
      writeCloudflaredState(
        { version: 2, tunnels: { "custom-tun": t.rec, parachute: legacy } },
        env.statePath,
      );
      const killed: number[] = [];
      const code = await exposeCloudflareUp("vault.example.com", {
        ...seedRunner(t),
        alive: (p) => p === 97001 && killed.length === 0,
        kill: (p) => {
          killed.push(p);
        },
        spawner: { spawn: () => fakeConnector(97002) },
        sleep: async () => {},
      });
      expect(code).toBe(0);
      expect(killed).toEqual([97001]);
      expect(Object.keys(readCloudflaredState(env.statePath)!.tunnels)).toEqual(["custom-tun"]);
    } finally {
      env.cleanup();
    }
  });

  test("R9 Codex-N4: the size check covers the longest values up can save, to the byte", async () => {
    const env = makeCfEnv();
    try {
      const t = seedTunnel(env);
      const longest = {
        ...t.rec,
        pid: 0x7fffffff,
        startTime: "9".repeat(20),
        startedAt: "2026-12-31T00:00:00.000Z",
        serviceManaged: true as const,
      };
      const tunnels: Record<string, CloudflaredTunnelRecord> = {};
      const size = (withOwn: boolean) =>
        Buffer.byteLength(
          `${JSON.stringify({ version: 2, tunnels: withOwn ? { ...tunnels, "custom-tun": longest } : tunnels }, null, 2)}\n`,
        );
      const LIMIT = 256 * 1024;
      const big = (name: string, n: number) =>
        makeCfRecord({ tunnelName: name, configPath: `/${"p".repeat(n)}` });
      for (let i = 0; size(true) < LIMIT - 5000; i++) tunnels[`tun-${i}`] = big(`tun-${i}`, 4095);
      tunnels.filler = big("filler", 0);
      tunnels.filler = big("filler", LIMIT - size(true));
      expect(size(true)).toBe(LIMIT);

      for (const extra of [0, 1]) {
        tunnels.filler.configPath += "p".repeat(extra);
        writeCloudflaredState({ version: 2, tunnels }, env.statePath);
        const run = seedRunner(t);
        const up = exposeCloudflareUp("vault.example.com", {
          ...run,
          now: () => new Date("2026-12-31T00:00:00.000Z"),
          alive: (p) => p === 0x7fffffff,
          readStartTime: () => "9".repeat(20),
          installService: () => ({ outcome: "installed" as const, messages: [] }),
          readServicePid: () => 0x7fffffff,
          verifyConnection: async () => true,
          sleep: async () => {},
        });
        if (extra === 0) {
          expect(await up).toBe(0);
          expect(readFileSync(env.statePath).length).toBe(LIMIT);
        } else {
          await expect(up).rejects.toThrow(/too large/);
          expect(run.calls.some((c) => c.includes("list"))).toBe(false);
        }
      }
    } finally {
      env.cleanup();
    }
  });

  test("R9 Codex-N4: a macOS start time is saved and compared as digits", async () => {
    expect(startTimeDigits("Thu Dec 31 20:26:08 2026")).toBe(
      String(Date.UTC(2026, 11, 31, 20, 26, 8) / 1000),
    );
    expect(startTimeDigits("Fri Jan  1 00:00:00 2027")).toBe(String(Date.UTC(2027, 0, 1) / 1000));
    expect(startTimeDigits("123456")).toBe("123456");
    for (const bad of [undefined, "", "unknown", "1e5", "jeu. 31 déc. 20:26:08 2026", "1\n"]) {
      expect(startTimeDigits(bad)).toBeUndefined();
    }

    const env = makeCfEnv();
    try {
      const t = seedTunnel(env);
      const lstart = "Thu Dec 31 20:26:08 2026";
      let running = false;
      const seams = {
        alive: (p: number) => p === 97002 && running,
        readStartTime: () => lstart,
        kill: () => {
          running = false;
        },
        sleep: async () => {},
      };
      const code = await exposeCloudflareUp("vault.example.com", {
        ...seedRunner(t),
        ...seams,
        spawner: {
          spawn: () => {
            running = true;
            return fakeConnector(97002);
          },
        },
      });
      expect(code).toBe(0);
      expect(findTunnelRecord(readCloudflaredState(env.statePath), "custom-tun")?.startTime).toBe(
        startTimeDigits(lstart),
      );
      expect(await exposeCloudflareOff({ ...t.off, ...seams })).toBe(0);
      expect(running).toBe(false);
    } finally {
      env.cleanup();
    }
  });

  test("R9 Claude-N1: text from the state file is cut short and cleaned in every error", () => {
    const env = makeCfEnv();
    try {
      const evil = "\x1b]0;x\x07\x1b[2J\u009b2J\u202e";
      const base = makeCfRecord();
      const files: Record<string, string> = {
        version: JSON.stringify({ version: `${evil}${"v".repeat(500_000)}` }),
        "version object": JSON.stringify({ version: { toString: evil } }),
        "no version": "{}",
        "not JSON": `${evil}${"x".repeat(500_000)}`,
        "bare word": `{"version": ${"x".repeat(500_000)}\u009b2J}`,
      };
      for (const key of ["hostname", "tunnelUuid", "startTime", "startedAt", "configPath"]) {
        files[key] = JSON.stringify({
          version: 2,
          tunnels: { "custom-tun": { ...base, [key]: `${evil}${"y".repeat(500_000)}` } },
        });
      }
      files.key = JSON.stringify({ version: 2, tunnels: { [evil]: base } });
      files.tunnelName = JSON.stringify({
        version: 2,
        tunnels: { "custom-tun": { ...base, tunnelName: `${evil}${"z".repeat(500_000)}` } },
      });
      for (const [label, text] of Object.entries(files)) {
        writeFileSync(env.statePath, text);
        let message = "";
        try {
          readCloudflaredState(env.statePath);
        } catch (err) {
          expect(err, label).toBeInstanceOf(CloudflaredStateError);
          message = (err as Error).message;
        }
        expect(message, label).toContain(env.statePath);
        expect(message, label).not.toMatch(/[\p{Cc}\p{Cf}]/u);
        expect(message.length, label).toBeLessThan(600);
      }
    } finally {
      env.cleanup();
    }
  });

  test("R10 Codex-N1: a record saved with the raw macOS start time still works for up and off, and is never written back raw", async () => {
    const raw = "Thu Dec 31 20:26:08 2026";
    for (const verb of ["up", "off"] as const) {
      for (const live of [raw, "Thu Dec 31 20:26:09 2026"]) {
        const env = makeCfEnv();
        try {
          const t = seedTunnel(env);
          const state = {
            version: 2 as const,
            tunnels: { "custom-tun": { ...t.rec, startTime: raw } },
          };
          expect(() => writeCloudflaredState(state, env.statePath)).toThrow(/startTime/);
          writeFileSync(env.statePath, JSON.stringify(state));
          const killed: number[] = [];
          const seams = {
            alive: (p: number) => p === 97001 && killed.length === 0,
            readStartTime: () => live,
            kill: (p: number) => {
              killed.push(p);
            },
            sleep: async () => {},
          };
          const code =
            verb === "off"
              ? await exposeCloudflareOff({ ...t.off, ...seams })
              : await exposeCloudflareUp("vault.example.com", {
                  ...seedRunner(t),
                  ...seams,
                  spawner: { spawn: () => fakeConnector(97002) },
                });
          expect(code, `${verb} ${live}`).toBe(0);
          // A PID reused one second later is another process.
          expect(killed, `${verb} ${live}`).toEqual(live === raw ? [97001] : []);
          if (verb === "off") expect(existsSync(env.statePath)).toBe(false);
          else expect(readFileSync(env.statePath, "utf8")).not.toContain("Dec 31");
        } finally {
          env.cleanup();
        }
      }
    }
  });

  test("R10 Codex-N2: a recorded process that isn't this tunnel's cloudflared is never signalled", async () => {
    const other = "/tmp/other/config.yml";
    for (const verb of ["up", "off"] as const) {
      for (const when of ["before the run", "under the lock"] as const) {
        for (const argv of [
          undefined,
          ["/usr/bin/postgres", "-D", "/srv/db"],
          ["vim", "cloudflared", "tunnel", "run", "custom-tun"],
          ["cloudflared", "tunnel", "--config", other, "run"],
          ["cloudflared", "tunnel", "run", "other-tun"],
        ]) {
          const env = makeCfEnv();
          try {
            const t = seedTunnel(env);
            const before = readFileSync(env.statePath, "utf8");
            const ours = ["cloudflared", "tunnel", "--config", env.configPath, "run"];
            let reads = 0;
            const run = seedRunner(t);
            const removed: string[] = [];
            const seams = {
              alive: (p: number) => p === 97001,
              readArgv: () => (++reads === 1 && when === "under the lock" ? ours : argv),
              kill: () => {
                throw new Error("must not signal");
              },
              removeService: ({ tunnelName }: { tunnelName: string }) => {
                removed.push(tunnelName);
                return { removed: false, messages: [] as string[] };
              },
              sleep: async () => {},
            };
            const code =
              verb === "off"
                ? await exposeCloudflareOff({ ...t.off, ...seams })
                : await exposeCloudflareUp("vault.example.com", {
                    ...run,
                    ...seams,
                    spawner: {
                      spawn: () => {
                        throw new Error("must not spawn");
                      },
                    },
                  });
            const label = `${verb}, ${when}, ${argv?.join(" ")}`;
            expect(code, label).toBe(1);
            expect(t.out(), label).toContain(
              argv
                ? "isn't a cloudflared connector for tunnel"
                : "its command line could not be read",
            );
            expect(t.out(), label).not.toContain("/srv/db");
            expect(readFileSync(env.statePath, "utf8"), label).toBe(before);
            if (when === "before the run") {
              expect(removed, label).toEqual([]);
              expect(
                run.calls.some((c) => c.includes("route")),
                label,
              ).toBe(false);
            }
          } finally {
            env.cleanup();
          }
        }
      }
    }
  });

  test("R10 Codex-N2: an orphan whose PID changed hands after the sweep isn't signalled by --force-pid", async () => {
    for (const verb of ["up", "off"] as const) {
      const env = makeCfEnv();
      try {
        const t = seedTunnel(env);
        const code =
          verb === "off"
            ? await exposeCloudflareOff({
                ...t.off,
                forcePid: 97060,
                alive: (p) => p === 97060,
                connectorPids: () => [97060],
                readArgv: () => ["sshd"],
                kill: () => {
                  throw new Error("must not signal");
                },
              })
            : await exposeCloudflareUp("vault.example.com", {
                ...seedRunner(t),
                spawner: { spawn: () => fakeConnector(97002) },
                forcePid: 97060,
                alive: (p) => p === 97060,
                connectorPids: () => [97060],
                readArgv: () => ["sshd"],
                kill: () => {
                  throw new Error("must not signal");
                },
              });
        expect(code, verb).toBe(1);
        expect(t.out(), verb).toContain("isn't a cloudflared connector for tunnel");
      } finally {
        env.cleanup();
      }
    }
  });

  test("R10 Codex-N2: with real processes, off stops a connector and leaves an unrelated program running", async () => {
    for (const ours of [true, false]) {
      const env = makeCfEnv();
      // `sh` runs the script file named "tunnel" in its directory, so the process has
      // a connector's exact argv. `read` blocks on the open stdin without a child.
      writeFileSync(join(env.root, "tunnel"), "read line\n");
      const child = Bun.spawn(
        ["/bin/sh", "tunnel", "--config", ours ? env.configPath : "/tmp/other.yml", "run"],
        { argv0: "cloudflared", cwd: env.root, stdin: "pipe", stdout: "ignore", stderr: "ignore" },
      );
      try {
        // Wait out the moment between fork and exec.
        while (readProcessArgv(child.pid, env.configPath)?.[0] !== "cloudflared")
          await Bun.sleep(5);
        const t = seedTunnel(env, {
          pid: child.pid,
          startTime: startTimeDigits(readProcessStartTime(child.pid)),
        });
        const { readStartTime: _fake, ...off } = t.off;
        expect(await exposeCloudflareOff(off)).toBe(ours ? 0 : 1);
        expect(defaultProbeAlive(child.pid)).toBe(ours ? "dead" : "alive");
        expect(existsSync(env.statePath)).toBe(!ours);
      } finally {
        child.kill("SIGKILL");
        await child.exited;
        env.cleanup();
      }
    }
  });

  test("R10 Codex-N2: on macOS the argv comes from an untruncated ps line, spaces in the config path kept", () => {
    const configPath = "/Users/a b/.parachute/cloudflared/t/config.yml";
    const calls: string[][] = [];
    const argv = readProcessArgv(4242, configPath, {
      platform: "darwin",
      spawnSyncImpl: ((cmd: string, args: string[]) => {
        calls.push([cmd, ...args]);
        return {
          status: 0,
          stdout: `/opt/homebrew/bin/cloudflared tunnel --config ${configPath} run\n`,
        };
      }) as unknown as typeof spawnSync,
    });
    expect(calls).toEqual([["ps", "-ww", "-o", "args=", "-p", "4242"]]);
    expect(argv).toEqual([
      "/opt/homebrew/bin/cloudflared",
      "tunnel",
      "--config",
      configPath,
      "run",
    ]);
    const gone = (() => ({ status: 1, stdout: "" })) as unknown as typeof spawnSync;
    expect(
      readProcessArgv(4242, configPath, { platform: "darwin", spawnSyncImpl: gone }),
    ).toBeUndefined();
  });

  test("R10 Codex-N3: a linked cloudflared home is resolved once, and the config names the resolved file", async () => {
    const env = makeCfEnv();
    try {
      const t = seedTunnel(env);
      const link = join(env.root, "linked-home");
      symlinkSync(env.cloudflaredHome, link);
      const elsewhere = join(env.root, "elsewhere");
      mkdirSync(elsewhere);
      const run = seedRunner(t);
      const code = await exposeCloudflareUp("vault.example.com", {
        ...run,
        runner: async (cmd) => {
          // The link is re-pointed after the check, during the DNS step.
          if (cmd.includes("route")) {
            rmSync(link);
            symlinkSync(elsewhere, link);
          }
          return run.runner(cmd);
        },
        cloudflaredHome: link,
        alive: () => false,
        kill: () => {},
        spawner: { spawn: () => fakeConnector(97002) },
      });
      expect(code).toBe(0);
      const config = readFileSync(env.configPath, "utf8");
      expect(config).toContain(join(realpathSync(env.cloudflaredHome), `${t.rec.tunnelUuid}.json`));
      expect(config).not.toContain("linked-home");

      // A linked file is still refused, wherever it points.
      const creds = join(env.cloudflaredHome, `${t.rec.tunnelUuid}.json`);
      rmSync(creds);
      writeFileSync(join(env.cloudflaredHome, "real.json"), "{}");
      symlinkSync(join(env.cloudflaredHome, "real.json"), creds);
      expect(
        await exposeCloudflareUp("vault.example.com", {
          ...seedRunner(t),
          alive: () => false,
          spawner: { spawn: () => fakeConnector(97002) },
        }),
      ).toBe(1);
      expect(t.out()).toContain("must be a regular file");
    } finally {
      env.cleanup();
    }
  });

  test("R10 review: a shared-PID refusal names the bare off only when that would stop the process", async () => {
    for (const ownerServed of [true, false]) {
      const env = makeCfEnv();
      try {
        const t = seedTunnel(env);
        const other = {
          ...t.rec,
          tunnelName: "other-tun",
          ...(ownerServed ? {} : { configPath: join(env.configDir, "other.yml") }),
        };
        writeCloudflaredState(
          { version: 2, tunnels: { "custom-tun": t.rec, "other-tun": other } },
          env.statePath,
        );
        let running = true;
        const seams = {
          ...t.off,
          alive: (p: number) => p === 97001 && running,
          readArgv: () => ["cloudflared", "tunnel", "--config", env.configPath, "run"],
          kill: () => {
            running = false;
          },
          sleep: async () => {},
        };
        expect(await exposeCloudflareOff({ ...seams, tunnelName: "custom-tun" })).toBe(1);
        expect(running).toBe(true);
        expect(t.out().includes("Stop every tunnel together")).toBe(ownerServed);
        expect(t.out().includes("stop it yourself")).toBe(!ownerServed);
        expect(await exposeCloudflareOff(seams)).toBe(ownerServed ? 0 : 1);
        expect(running).toBe(!ownerServed);
      } finally {
        env.cleanup();
      }
    }
  });

  /** A transient record and one more that share a PID, a start time and a config file. */
  function seedShared(env: ReturnType<typeof makeCfEnv>, names: [string, string], managed: string) {
    const t = seedTunnel(env);
    const tunnels = Object.fromEntries(
      names.map((tunnelName) => [
        tunnelName,
        { ...t.rec, tunnelName, ...(tunnelName === managed ? { serviceManaged: true } : {}) },
      ]),
    );
    writeCloudflaredState({ version: 2, tunnels }, env.statePath);
    return t;
  }

  test("R10 Gemini-N1: a bare off stops a service's connector through its service, never by a signal for another record", async () => {
    for (const removalFails of [false, true]) {
      const env = makeCfEnv();
      try {
        const t = seedShared(env, ["tun-a", "tun-b"], "tun-b");
        let running = true;
        const removed: string[] = [];
        const code = await exposeCloudflareOff({
          ...t.off,
          alive: (p) => p === 97001 && running,
          readServicePid: ({ tunnelName }) =>
            tunnelName === "tun-b" && running ? 97001 : undefined,
          removeService: ({ tunnelName }) => {
            removed.push(tunnelName);
            if (tunnelName !== "tun-b") return { removed: false, messages: [] };
            if (removalFails) return { removed: false, failed: true, messages: [] };
            running = false;
            return { removed: true, messages: [] };
          },
          kill: () => {
            throw new Error("must not signal a service's connector");
          },
          sleep: async () => {},
        });
        expect(code).toBe(removalFails ? 1 : 0);
        expect(removed).toEqual(removalFails ? ["tun-b"] : ["tun-b", "tun-a"]);
        expect(existsSync(env.statePath)).toBe(removalFails);
        if (removalFails) {
          expect(listTunnelRecords(readCloudflaredState(env.statePath))).toHaveLength(2);
          expect(t.out()).toContain('recorded for tunnel "tun-b", which could not be stopped');
        }
      } finally {
        env.cleanup();
      }
    }
  });

  test("R10 Gemini-N1: a bare off never signals the connector of a tunnel it just failed to stop", async () => {
    const env = makeCfEnv();
    try {
      const t = seedShared(env, ["tun-a", "tun-b"], "");
      const code = await exposeCloudflareOff({
        ...t.off,
        alive: (p) => p === 97001,
        removeService: ({ tunnelName }) => ({
          removed: false,
          failed: tunnelName === "tun-a",
          messages: [],
        }),
        kill: () => {
          throw new Error("must not signal");
        },
        sleep: async () => {},
      });
      expect(code).toBe(1);
      expect(listTunnelRecords(readCloudflaredState(env.statePath))).toHaveLength(2);
      expect(t.out()).toContain('recorded for tunnel "tun-a", which could not be stopped');
    } finally {
      env.cleanup();
    }
  });

  test("R10 Gemini-N2: up refuses, before DNS, to signal the old shared record's PID while this tunnel's service owns it", async () => {
    for (const servicePid of [97001, 97005]) {
      const env = makeCfEnv();
      try {
        const t = seedShared(env, ["custom-tun", "parachute"], "custom-tun");
        const before = readFileSync(env.statePath, "utf8");
        const run = seedRunner(t);
        const killed: number[] = [];
        const code = await exposeCloudflareUp("vault.example.com", {
          ...run,
          alive: (p) => p === 97005 || (p === 97001 && killed.length === 0),
          readServicePid: ({ tunnelName }) =>
            tunnelName === "custom-tun" ? servicePid : undefined,
          kill: (p) => {
            killed.push(p);
          },
          installService: () => ({ outcome: "installed" as const, messages: [] }),
          verifyConnection: async () => true,
          sleep: async () => {},
        });
        if (servicePid === 97001) {
          expect(code).toBe(1);
          expect(killed).toEqual([]);
          expect(run.calls.some((c) => c.includes("route"))).toBe(false);
          expect(readFileSync(env.statePath, "utf8")).toBe(before);
          expect(t.out()).toContain("Stop every tunnel together with");
        } else {
          // The service moved to another PID, so only the old shared record owns this one.
          expect(code).toBe(0);
          expect(killed).toEqual([97001]);
        }
      } finally {
        env.cleanup();
      }
    }
  });

  test("R11 Codex-N1 & Gemini-N1: up refuses, before DNS, a PID this tunnel's restarted service now runs", async () => {
    // Saved PID out of date, or the same PID with an out-of-date start time.
    for (const saved of [{ pid: 97001 }, { pid: 97005, startTime: "100" }]) {
      const env = makeCfEnv();
      try {
        const t = seedTunnel(env);
        const own = { ...t.rec, startTime: "97001", serviceManaged: true, ...saved };
        const old = { ...t.rec, tunnelName: "parachute", pid: 97005, startTime: "97005" };
        writeCloudflaredState(
          { version: 2, tunnels: { "custom-tun": own, parachute: old } },
          env.statePath,
        );
        const before = readFileSync(env.statePath, "utf8");
        const run = seedRunner(t);
        const code = await exposeCloudflareUp("vault.example.com", {
          ...run,
          alive: (p) => p === 97005,
          readServicePid: ({ tunnelName }) => (tunnelName === "custom-tun" ? 97005 : undefined),
          kill: () => {
            throw new Error("must not signal a service's connector");
          },
          sleep: async () => {},
        });
        expect(code).toBe(1);
        expect(run.calls.some((c) => c.includes("route"))).toBe(false);
        expect(readFileSync(env.statePath, "utf8")).toBe(before);
        expect(t.out()).toContain("Stop every tunnel together with");
      } finally {
        env.cleanup();
      }
    }
  });

  test("R11: up lets the old shared tunnel's service stop its connector, though this tunnel's record names the PID", async () => {
    const env = makeCfEnv();
    try {
      const t = seedTunnel(env, { pid: 97005, startTime: "97005" });
      const old = { ...t.rec, tunnelName: "parachute", pid: 97001, serviceManaged: true };
      writeCloudflaredState(
        { version: 2, tunnels: { "custom-tun": t.rec, parachute: old } },
        env.statePath,
      );
      let running = true;
      const code = await exposeCloudflareUp("vault.example.com", {
        ...seedRunner(t),
        alive: (p) => p === 97005 && running,
        readServicePid: ({ tunnelName }) =>
          tunnelName === "parachute" && running ? 97005 : undefined,
        removeService: ({ tunnelName }) => {
          if (tunnelName === "parachute") running = false;
          return { removed: true, messages: [] };
        },
        kill: () => {
          throw new Error("must not signal a service's connector");
        },
        spawner: { spawn: () => fakeConnector(97002) },
        sleep: async () => {},
      });
      expect(code).toBe(0);
      expect(listTunnelRecords(readCloudflaredState(env.statePath)).map((x) => x.pid)).toEqual([
        97002,
      ]);
    } finally {
      env.cleanup();
    }
  });

  /** tun-b's service was saved with one PID and has since restarted onto 97005, which tun-a also names. */
  function seedRestarted(
    env: ReturnType<typeof makeCfEnv>,
    saved: Partial<CloudflaredTunnelRecord> = {},
  ) {
    const t = seedTunnel(env);
    const a = { ...t.rec, tunnelName: "tun-a", pid: 97005, startTime: "97005" };
    const b = { ...t.rec, tunnelName: "tun-b", serviceManaged: true, ...saved };
    writeCloudflaredState({ version: 2, tunnels: { "tun-a": a, "tun-b": b } }, env.statePath);
    return t;
  }

  test("R11 Codex-N2 & Gemini-N2: a bare off never signals a restarted service's connector, whether or not its removal worked", async () => {
    for (const saved of [{}, { pid: 97005, startTime: "100" }]) {
      for (const removal of ["works", "fails", "leaves the process running"] as const) {
        const env = makeCfEnv();
        try {
          const t = seedRestarted(env, saved);
          const label = `${JSON.stringify(saved)}, removal ${removal}`;
          let removedB = false;
          const code = await exposeCloudflareOff({
            ...t.off,
            alive: (p) => p === 97005 && !(removedB && removal === "works"),
            readServicePid: ({ tunnelName }) =>
              tunnelName === "tun-b" && !removedB ? 97005 : undefined,
            removeService: ({ tunnelName }) => {
              if (tunnelName !== "tun-b") return { removed: false, messages: [] };
              if (removal === "fails") return { removed: false, failed: true, messages: [] };
              removedB = true;
              return { removed: true, messages: [] };
            },
            kill: () => {
              throw new Error(`must not signal a service's connector (${label})`);
            },
            sleep: async () => {},
          });
          expect(code, label).toBe(removal === "works" ? 0 : 1);
          expect(existsSync(env.statePath), label).toBe(removal !== "works");
          if (removal !== "works") {
            expect(listTunnelRecords(readCloudflaredState(env.statePath)), label).toHaveLength(2);
            expect(t.out(), label).toContain(
              'recorded for tunnel "tun-b", which could not be stopped',
            );
          }
        } finally {
          env.cleanup();
        }
      }
    }
  });

  test("R11: off for one tunnel refuses a PID that another tunnel's service runs, or may run", async () => {
    // The read that first sees the restart: the check before the run, the one before this
    // tunnel's teardown, or the one under the lock.
    for (const firstSeen of [1, 2, 3]) {
      for (const live of [97005, "unknown"] as const) {
        const env = makeCfEnv();
        try {
          const t = seedRestarted(env);
          const label = `${live}, seen at read ${firstSeen}`;
          const before = readFileSync(env.statePath, "utf8");
          const removed: string[] = [];
          let reads = 0;
          const code = await exposeCloudflareOff({
            ...t.off,
            tunnelName: "tun-a",
            alive: (p) => p === 97005,
            readServicePid: () => (++reads < firstSeen ? 97001 : live),
            removeService: ({ tunnelName }) => {
              removed.push(tunnelName);
              return { removed: false, messages: [] };
            },
            kill: () => {
              throw new Error(`must not signal a service's connector (${label})`);
            },
            sleep: async () => {},
          });
          expect(code, label).toBe(1);
          expect(removed, label).toEqual(firstSeen < 3 ? [] : ["tun-a"]);
          expect(readFileSync(env.statePath, "utf8"), label).toBe(before);
          expect(t.out(), label).toContain(
            live === 97005
              ? 'recorded for tunnel "tun-b". Stop every tunnel together'
              : 'no clear answer about the connector for tunnel "tun-b"',
          );
        } finally {
          env.cleanup();
        }
      }
    }
  });

  test("R11: --force-pid never signals another tunnel's restarted service as an orphan", async () => {
    for (const verb of ["up", "off"] as const) {
      const env = makeCfEnv();
      try {
        const t = seedTunnel(env, { pid: 97009, startTime: "97009" });
        const b = { ...t.rec, tunnelName: "tun-b", pid: 97001, serviceManaged: true };
        writeCloudflaredState(
          { version: 2, tunnels: { "custom-tun": t.rec, "tun-b": b } },
          env.statePath,
        );
        const run = seedRunner(t);
        const seams = {
          alive: (p: number) => p === 97005,
          connectorPids: () => [97005],
          readServicePid: ({ tunnelName }: { tunnelName: string }) =>
            tunnelName === "tun-b" ? 97005 : undefined,
          kill: () => {
            throw new Error("must not signal a service's connector");
          },
          forcePid: 97005,
          sleep: async () => {},
        };
        const code =
          verb === "up"
            ? await exposeCloudflareUp("vault.example.com", { ...run, ...seams })
            : await exposeCloudflareOff({ ...t.off, ...seams, tunnelName: "custom-tun" });
        expect(code, verb).toBe(1);
        expect(run.calls.some((c) => c.includes("route"))).toBe(false);
        expect(t.out(), verb).toContain('it is recorded for tunnel "tun-b"');
      } finally {
        env.cleanup();
      }
    }
  });

  test("R11 Codex-N3: a cloudflared home that resolves to a path with a control character is refused before anything changes", async () => {
    for (const char of ["\n", "\r", "\t", "\x7f", "\x85", "\u2028"]) {
      for (const tunnel of ["ready", "without credentials", "not created yet"] as const) {
        const env = makeCfEnv();
        try {
          const t = seedTunnel(env);
          const label = `${JSON.stringify(char)}, tunnel ${tunnel}`;
          const real = join(env.root, `cf${char}home`);
          renameSync(env.cloudflaredHome, real);
          symlinkSync(real, env.cloudflaredHome);
          if (tunnel !== "ready") rmSync(join(real, `${t.rec.tunnelUuid}.json`));
          const calls: string[][] = [];
          const code = await exposeCloudflareUp("vault.example.com", {
            ...t.up,
            runner: async (cmd) => {
              calls.push([...cmd]);
              return {
                code: 0,
                stdout:
                  cmd.includes("list") && tunnel !== "not created yet"
                    ? JSON.stringify([{ id: t.rec.tunnelUuid, name: "custom-tun" }])
                    : "[]",
                stderr: "",
              };
            },
            alive: () => false,
            kill: () => {},
            spawner: { spawn: () => fakeConnector(97002) },
          });
          expect(code, label).toBe(1);
          expect(
            calls.filter((c) => c.some((a) => ["create", "delete", "route"].includes(a))),
            label,
          ).toEqual([]);
          expect(existsSync(env.configPath), label).toBe(false);
          expect(t.out(), label).toContain("control character");
          expect(t.out(), label).not.toContain(real);
        } finally {
          env.cleanup();
        }
      }
    }
  });

  test("R11 Codex-N3: a cloudflared home re-pointed mid-run to a path with a control character is refused before DNS", async () => {
    const env = makeCfEnv();
    try {
      const t = seedTunnel(env);
      const bad = join(env.root, "cf\nhome");
      mkdirSync(bad);
      writeFileSync(join(bad, `${t.rec.tunnelUuid}.json`), "{}");
      const link = join(env.root, "linked-home");
      symlinkSync(env.cloudflaredHome, link);
      const run = seedRunner(t);
      const code = await exposeCloudflareUp("vault.example.com", {
        ...run,
        runner: async (cmd) => {
          if (cmd.includes("list")) {
            rmSync(link);
            symlinkSync(bad, link);
          }
          return run.runner(cmd);
        },
        cloudflaredHome: link,
        alive: () => false,
        kill: () => {},
        spawner: { spawn: () => fakeConnector(97002) },
      });
      expect(code).toBe(1);
      expect(run.calls.some((c) => c.includes("route"))).toBe(false);
    } finally {
      env.cleanup();
    }
  });

  test("R11 review: a stuck service manager reads as unknown before other commands give up on the state lock", () => {
    const env = makeCfEnv();
    try {
      const bin = join(env.root, "bin");
      mkdirSync(bin);
      for (const tool of ["systemctl", "launchctl"]) {
        writeFileSync(join(bin, tool), "#!/bin/sh\nexec sleep 20\n", { mode: 0o755 });
      }
      const mod = resolve(import.meta.dir, "../cloudflare/connector-service.ts");
      const code = `import { readConnectorServicePid } from ${JSON.stringify(mod)};
const t = performance.now();
const pid = readConnectorServicePid({ tunnelName: "custom-tun" });
const ms = performance.now() - t;
const short = readConnectorServicePid({ tunnelName: "custom-tun", timeoutMs: 200.5 });
console.log(JSON.stringify({ pid, ms, short, shortMs: performance.now() - t - ms }));`;
      const res = spawnSync(process.execPath, ["-e", code], {
        encoding: "utf8",
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      });
      const out = JSON.parse(res.stdout);
      expect(out.pid).toBe("unknown");
      expect(out.ms).toBeLessThan(5000);
      // Less time left in the ownership check's budget: it waits only that long.
      expect(out.short).toBe("unknown");
      expect(out.shortMs).toBeLessThan(3000);
    } finally {
      env.cleanup();
    }
  }, 15_000);

  test("R12: before a signal, anything unknown, unreadable, timed out or missing refuses", async () => {
    type Seams = Parameters<typeof exposeCloudflareOff>[0] & object;
    const PID = 97005;
    const serviceDeps = (platform: NodeJS.Platform, missing: boolean, run: () => never) => ({
      platform,
      getuid: () => 1000,
      homeDir: () => "/home/op",
      userName: () => "op",
      which: (b: string) => (missing ? null : `/usr/bin/${b}`),
      run,
      writeFile: () => {},
      removeFile: () => {},
      readFile: () => undefined,
      exists: () => false,
    });
    const noRun = (): never => {
      throw new Error("no answer");
    };
    // `locked`: the state lock is taken. `asked`: the last service query under it has answered.
    type Phase = { locked: boolean; asked: boolean };
    const cases: Record<
      string,
      (at: Phase, ours: string[]) => { seams: Seams; says: string; sharesConfig?: true }
    > = {
      "service manager gives no clear answer, and the command line isn't its tunnel's": () => ({
        seams: {
          readServicePid: () => "unknown",
        },
        says: 'no clear answer about the connector for tunnel "tun-b"',
      }),
      ...Object.fromEntries(
        (["linux", "darwin"] as const).flatMap((platform) =>
          [true, false].map((missing) => [
            `${platform} service manager ${missing ? "not installed" : "not answering"}`,
            () => ({
              seams: {
                readServicePid: (a: { tunnelName: string }) =>
                  readConnectorServicePid({ ...a, deps: serviceDeps(platform, missing, noRun) }),
              },
              says: 'no clear answer about the connector for tunnel "tun-b"',
              sharesConfig: true as const,
            }),
          ]),
        ),
      ),
      "command line unreadable": () => ({
        seams: { readArgv: () => undefined },
        says: "its command line could not be read",
      }),
      "command line unreadable after the service queries": (at, ours) => ({
        seams: { readArgv: () => (at.asked ? undefined : ours) },
        says: "its command line could not be read",
      }),
      "start time unreadable": () => ({
        seams: { readStartTime: () => undefined },
        says: "its start time could not be read",
      }),
      "start time unreadable under the lock": (at) => ({
        seams: { readStartTime: () => (at.locked ? undefined : String(PID)) },
        says: "its start time could not be read",
      }),
      "start time unreadable after the service queries": (at) => ({
        seams: { readStartTime: () => (at.asked ? undefined : String(PID)) },
        says: "its start time could not be read",
      }),
      "PID reused by another matching connector during the service queries": (at) => ({
        seams: { readStartTime: () => (at.asked ? "97999" : String(PID)) },
        says: "changed start time",
      }),
    };
    for (const [label, make] of Object.entries(cases)) {
      const env = makeCfEnv();
      try {
        const at: Phase = { locked: false, asked: false };
        const ours = ["cloudflared", "tunnel", "--config", env.configPath, "run"];
        const { seams, says, sharesConfig } = make(at, ours);
        const t = seedRestarted(
          env,
          sharesConfig ? {} : { configPath: join(env.configDir, "b.yml") },
        );
        const before = readFileSync(env.statePath, "utf8");
        const readServicePid = seams.readServicePid ?? (() => 97001);
        const code = await exposeCloudflareOff({
          ...t.off,
          tunnelName: "tun-a",
          alive: (p) => p === PID,
          connectorPids: () => [PID],
          readArgv: () => ours,
          ...seams,
          readServicePid: (a) => {
            at.asked = at.locked;
            return readServicePid(a);
          },
          removeService: () => {
            at.locked = true;
            return { removed: false, messages: [] };
          },
          kill: () => {
            throw new Error(`must not signal (${label})`);
          },
          sleep: async () => {},
        });
        expect(code, label).toBe(1);
        expect(t.out(), label).toContain(says);
        expect(t.out(), label).not.toContain("must not signal");
        expect(readFileSync(env.statePath, "utf8"), label).toBe(before);
      } finally {
        env.cleanup();
      }
    }
  });

  test("R12: the last reads before a signal are the command line, then the start time", async () => {
    const env = makeCfEnv();
    try {
      const t = seedRestarted(env, { configPath: join(env.configDir, "b.yml") });
      const ours = ["cloudflared", "tunnel", "--config", env.configPath, "run"];
      const steps: string[] = [];
      let running = true;
      const code = await exposeCloudflareOff({
        ...t.off,
        tunnelName: "tun-a",
        alive: (p) => p === 97005 && running,
        readServicePid: () => {
          steps.push("service");
          return 97001;
        },
        readArgv: () => {
          steps.push("argv");
          return ours;
        },
        readStartTime: (p) => {
          steps.push("start");
          return String(p);
        },
        kill: () => {
          steps.push("kill");
          running = false;
        },
        sleep: async () => {},
      });
      expect(code).toBe(0);
      const kill = steps.indexOf("kill");
      expect(steps.slice(kill - 3, kill + 1)).toEqual(["service", "argv", "start", "kill"]);
    } finally {
      env.cleanup();
    }
  });

  test("R12: off refuses a service-managed tunnel when the service manager is missing, and says how to get out", async () => {
    const env = makeCfEnv();
    try {
      const t = seedTunnel(env, { serviceManaged: true });
      writeFileSync(env.exposeStatePath, "{}");
      const before = readFileSync(env.statePath, "utf8");
      const seams = { ...t.off, alive: () => false, readServicePid: () => "unknown" as const };
      const code = await exposeCloudflareOff({
        ...seams,
        removeService: () => {
          throw new Error("must not touch the service");
        },
      });
      expect(code).toBe(1);
      expect(t.out()).toContain(`set the tunnel's "serviceManaged" to false in ${env.statePath}`);
      expect(readFileSync(env.statePath, "utf8")).toBe(before);
      // Following that advice lets off finish, public address included.
      writeFileSync(
        env.statePath,
        before.replace('"serviceManaged": true', '"serviceManaged": false'),
      );
      expect(await exposeCloudflareOff(seams)).toBe(0);
      expect(existsSync(env.statePath)).toBe(false);
      expect(existsSync(env.exposeStatePath)).toBe(false);
    } finally {
      env.cleanup();
    }
  });

  test("R12 Codex-N2: launchctl output that doesn't say whether the job runs is unknown, never stopped", () => {
    const ask = (platform: NodeJS.Platform, stdout: string) =>
      readConnectorServicePid({
        tunnelName: "custom-tun",
        deps: {
          platform,
          getuid: () => 501,
          homeDir: () => "/home/op",
          userName: () => "op",
          which: (b) => `/usr/bin/${b}`,
          run: () => ({ code: 0, stdout, stderr: "" }),
          writeFile: () => {},
          removeFile: () => {},
          readFile: () => undefined,
          exists: () => false,
        },
      });
    for (const [platform, stdout, want] of [
      ["darwin", "\tstate = not running\n", undefined],
      ["darwin", "\tstate = spawn scheduled\n", undefined],
      ["darwin", "\tstate = waiting\n", undefined],
      ["darwin", "\tstate = spawn failed\n", undefined],
      ["darwin", "\tstate = exited\n", undefined],
      ["darwin", "\tstate = running\n", "unknown"],
      ["darwin", "\tstate = SIGTERMed\n", "unknown"],
      ["darwin", "", "unknown"],
      ["darwin", "\tstate = running\n\tpid = 99999999999\n", "unknown"],
      ["darwin", "\tstate = running\n\tpid = 4242\n", 4242],
      // A PID field that is there but isn't a PID: the stopped state doesn't settle it.
      ["darwin", "\tstate = waiting\n\tpid = -1\n", "unknown"],
      ["darwin", "\tpid = -1\n\tstate = not running\n", "unknown"],
      ["darwin", "\tstate = waiting\n\tpid = 0\n", "unknown"],
      ["darwin", "\tstate = waiting\n\tpid = (none)\n", "unknown"],
      ["darwin", "\tstate = waiting\n\tpid = 0x1F\n", "unknown"],
      ["darwin", "\tstate = waiting\n\tpid = 42 43\n", "unknown"],
      ["darwin", "\tpid = \n\tstate = waiting\n", "unknown"],
      // Not the PID field.
      ["darwin", "\tpid-local endpoints = {\n\t}\n\tstate = waiting\n", undefined],
      ["linux", "0\n", undefined],
      ["linux", "99999999999\n", "unknown"],
      ["linux", "", "unknown"],
    ] as const) {
      expect(ask(platform, stdout), `${platform} ${JSON.stringify(stdout)}`).toBe(want);
    }
  });

  test("R13 N1: a state lock lost during the last checks before a signal refuses the signal", async () => {
    for (const during of ["argv", "start time"] as const) {
      for (const how of ["removed", "replaced"] as const) {
        const env = makeCfEnv();
        try {
          const label = `${how} during the ${during} query`;
          const t = seedRestarted(env, { configPath: join(env.configDir, "b.yml") });
          const before = readFileSync(env.statePath, "utf8");
          const lock = `${env.statePath}.lock`;
          let locked = false;
          let asked = false;
          let lost = false;
          let signalled = false;
          const loseLock = (step: string) => {
            if (!asked || lost || step !== during) return;
            lost = true;
            // Hold on to the inode, so the replacement can't get the same number.
            renameSync(lock, `${lock}.old`);
            if (how === "replaced") writeFileSync(lock, "", { mode: 0o600 });
          };
          const code = await exposeCloudflareOff({
            ...t.off,
            tunnelName: "tun-a",
            alive: (p) => p === 97005 && !signalled,
            readServicePid: () => {
              asked = locked;
              return 97001;
            },
            readArgv: () => {
              loseLock("argv");
              return ["cloudflared", "tunnel", "--config", env.configPath, "run"];
            },
            readStartTime: (p) => {
              loseLock("start time");
              return String(p);
            },
            // The last step before the lock is taken.
            removeService: () => {
              locked = true;
              return { removed: false, messages: [] };
            },
            kill: () => {
              signalled = true;
            },
            sleep: async () => {},
          });
          expect(lost, label).toBe(true);
          expect(signalled, label).toBe(false);
          expect(code, label).toBe(1);
          expect(t.out(), label).toContain("Did not signal PID 97005");
          expect(t.out(), label).toContain(`was ${how} while held`);
          expect(readFileSync(env.statePath, "utf8"), label).toBe(before);
        } finally {
          env.cleanup();
        }
      }
    }
  });

  /** tun-a, a transient connector at PID 97001, and a service-managed record for each other name. */
  function seedServices(env: ReturnType<typeof makeCfEnv>, names: readonly string[]) {
    const t = seedTunnel(env);
    const services = names.map((tunnelName) => ({
      ...t.rec,
      tunnelName,
      pid: 97009,
      // Not the config the process runs, so its command line fits only tun-a.
      configPath: join(env.configDir, `${tunnelName}.yml`),
      serviceManaged: true,
    }));
    const records = [{ ...t.rec, tunnelName: "tun-a" }, ...services];
    writeCloudflaredState(
      { version: 2, tunnels: Object.fromEntries(records.map((rec) => [rec.tunnelName, rec])) },
      env.statePath,
    );
    return t;
  }

  /** Ask the real `readConnectorServicePid`, in its own process, with `script` as the service tool. */
  function askServiceTool(platform: "linux" | "darwin", script: string, timeoutMs: number) {
    const env = makeCfEnv();
    try {
      const bin = join(env.root, "bin");
      mkdirSync(bin);
      const tool = platform === "linux" ? "systemctl" : "launchctl";
      writeFileSync(join(bin, tool), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
      const mod = resolve(import.meta.dir, "../cloudflare/connector-service.ts");
      const code = `import { defaultServiceDeps, readConnectorServicePid } from ${JSON.stringify(mod)};
defaultServiceDeps.platform = ${JSON.stringify(platform)};
const t = performance.now();
const pid = readConnectorServicePid({ tunnelName: "custom-tun", timeoutMs: ${timeoutMs} });
console.log(JSON.stringify({ pid: pid ?? "stopped", ms: performance.now() - t }));`;
      const res = spawnSync(process.execPath, ["-e", code], {
        encoding: "utf8",
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      });
      return JSON.parse(res.stdout) as { pid: number | string; ms: number };
    } finally {
      env.cleanup();
    }
  }

  test("R15 N1: a service query that timed out or was killed is unknown, whatever it printed or returned", () => {
    // The stub answers and exits, but a child keeps its output open until the time limit.
    const late = (answer: string, code: number) => `${answer}\nsleep 3 &\nexit ${code}`;
    const notFound = "echo 'Could not find service' >&2";
    const rows: Array<["linux" | "darwin", string, number, string | number]> = [
      // Answers in time, to show that the stubs work.
      ["linux", "echo 0", 4000, "stopped"],
      ["darwin", `${notFound}; exit 113`, 4000, "stopped"],
      // The reported case: prints "0", then exits 0 when it is told to stop.
      ["linux", "trap 'exit 0' TERM\necho 0\nwhile :; do sleep 0.05; done", 500, "unknown"],
      ["linux", late("echo 0", 0), 500, "unknown"],
      ["linux", late("echo 97001", 0), 500, "unknown"],
      ["darwin", late("echo 'state = not running'", 0), 500, "unknown"],
      ["darwin", late(notFound, 113), 500, "unknown"],
      // Killed by a signal before the time limit.
      ["darwin", `${notFound}; kill -KILL $$`, 4000, "unknown"],
      ["linux", "echo 0; kill -TERM $$", 4000, "unknown"],
    ];
    for (const [platform, script, timeoutMs, want] of rows) {
      const label = `${platform}: ${script}`;
      expect({ label, pid: askServiceTool(platform, script, timeoutMs).pid }).toEqual({
        label,
        pid: want,
      });
    }
  }, 30_000);

  test("R15 N2: a service query that ignores SIGTERM still ends at its time limit", () => {
    const out = askServiceTool("linux", "trap '' TERM\necho 0\nexec sleep 6", 300);
    expect(out.pid).toBe("unknown");
    expect(out.ms).toBeGreaterThanOrEqual(290);
    expect(out.ms).toBeLessThan(3000);
  }, 30_000);

  test("R14 N1: one service query that fails never hides which service runs the PID", async () => {
    type Answer = { code: number; stdout: string; stderr?: string } | "throws";
    const answers: Record<"linux" | "darwin", Record<string, Answer>> = {
      linux: {
        "times out": { code: 1, stdout: "" },
        "fails for this unit": { code: 1, stdout: "", stderr: "Unit is masked." },
        "is unclear": { code: 0, stdout: "MainPID" },
        "can't run": "throws",
      },
      darwin: {
        "times out": { code: 1, stdout: "" },
        "is unclear": { code: 0, stdout: "\tstate = SIGTERMed\n" },
      },
    };
    for (const platform of ["linux", "darwin"] as const) {
      for (const [how, answer] of Object.entries(answers[platform])) {
        for (const tunC of ["runs the PID", "stopped"] as const) {
          // The failure is there from the start, or only once the state lock is held.
          for (const from of ["the start", "the lock"] as const) {
            const env = makeCfEnv();
            try {
              const label = `${platform}: tun-b ${how} from ${from}, tun-c ${tunC}`;
              const t = seedServices(env, ["tun-b", "tun-c"]);
              const before = readFileSync(env.statePath, "utf8");
              let locked = false;
              const stopped = platform === "linux" ? "0\n" : "\tstate = not running\n";
              const runs = platform === "linux" ? "97001\n" : "\tstate = running\n\tpid = 97001\n";
              const code = await exposeCloudflareOff({
                ...t.off,
                tunnelName: "tun-a",
                alive: (p) => p === 97001,
                readArgv: () => ["cloudflared", "tunnel", "--config", env.configPath, "run"],
                readServicePid: ({ tunnelName }) =>
                  readConnectorServicePid({
                    tunnelName,
                    deps: {
                      platform,
                      getuid: () => 501,
                      homeDir: () => "/home/op",
                      userName: () => "op",
                      which: (b) => `/usr/bin/${b}`,
                      run: (cmd) => {
                        const failing = from === "the start" || locked;
                        if (cmd.some((a) => a.includes("tun-b"))) {
                          if (!failing) return { code: 0, stdout: stopped, stderr: "" };
                          if (answer === "throws") throw new Error("spawn failed");
                          return { stderr: "", ...answer };
                        }
                        const live = tunC === "runs the PID" && failing;
                        return { code: 0, stdout: live ? runs : stopped, stderr: "" };
                      },
                      writeFile: () => {},
                      removeFile: () => {},
                      readFile: () => undefined,
                      exists: () => false,
                    },
                  }),
                // The last step before the lock is taken.
                removeService: () => {
                  locked = true;
                  return { removed: false, messages: [] };
                },
                kill: () => {
                  throw new Error("must not signal");
                },
                sleep: async () => {},
              });
              expect(code, label).toBe(1);
              expect(locked, label).toBe(from === "the lock");
              expect(t.out(), label).not.toContain("must not signal");
              expect(t.out(), label).toContain(
                tunC === "stopped"
                  ? 'no clear answer about the connector for tunnel "tun-b"'
                  : 'recorded for tunnel "tun-c"',
              );
              expect(readFileSync(env.statePath, "utf8"), label).toBe(before);
            } finally {
              env.cleanup();
            }
          }
        }
      }
    }
  });

  test("R14: an unclear service also refuses a --force-pid orphan, in up and off", async () => {
    for (const verb of ["up", "off", "off, unclear only under the lock"] as const) {
      const env = makeCfEnv();
      try {
        const t = seedTunnel(env, { pid: 97009, startTime: "97009" });
        const b = {
          ...t.rec,
          tunnelName: "tun-b",
          configPath: join(env.configDir, "b.yml"),
          serviceManaged: true,
        };
        writeCloudflaredState(
          { version: 2, tunnels: { "custom-tun": t.rec, "tun-b": b } },
          env.statePath,
        );
        const run = seedRunner(t);
        let unclear = !verb.includes("under the lock");
        const seams = {
          alive: (p: number) => p === 97005,
          connectorPids: () => [97005],
          readArgv: () => ["cloudflared", "tunnel", "--config", env.configPath, "run"],
          readServicePid: ({ tunnelName }: { tunnelName: string }) =>
            tunnelName === "tun-b" && unclear ? ("unknown" as const) : undefined,
          removeService: () => {
            unclear = true;
            return { removed: false, messages: [] };
          },
          kill: () => {
            throw new Error("must not signal");
          },
          forcePid: 97005,
          sleep: async () => {},
        };
        const code =
          verb === "up"
            ? await exposeCloudflareUp("vault.example.com", { ...run, ...seams })
            : await exposeCloudflareOff({ ...t.off, ...seams, tunnelName: "custom-tun" });
        expect(code, verb).toBe(1);
        expect(run.calls.some((c) => c.includes("route"))).toBe(false);
        expect(t.out(), verb).toContain('no clear answer about the connector for tunnel "tun-b"');
      } finally {
        env.cleanup();
      }
    }
  });

  test("R14: up refuses a recorded connector before DNS when another service is unclear", async () => {
    const env = makeCfEnv();
    try {
      const t = seedTunnel(env);
      const b = {
        ...t.rec,
        tunnelName: "tun-b",
        pid: 97009,
        configPath: join(env.configDir, "b.yml"),
        serviceManaged: true,
      };
      writeCloudflaredState(
        { version: 2, tunnels: { "custom-tun": t.rec, "tun-b": b } },
        env.statePath,
      );
      const run = seedRunner(t);
      const code = await exposeCloudflareUp("vault.example.com", {
        ...run,
        alive: (p) => p === 97001,
        readArgv: () => ["cloudflared", "tunnel", "--config", env.configPath, "run"],
        readServicePid: ({ tunnelName }) => (tunnelName === "tun-b" ? "unknown" : undefined),
        kill: () => {
          throw new Error("must not signal");
        },
        sleep: async () => {},
      });
      expect(code).toBe(1);
      expect(run.calls.some((c) => c.includes("route"))).toBe(false);
      expect(t.out()).toContain('no clear answer about the connector for tunnel "tun-b"');
    } finally {
      env.cleanup();
    }
  });

  test("R14: a bare off asks about a service until it has stopped it, and after that only if its record changed", async () => {
    for (const removal of ["works", "works, then recorded anew", "fails"] as const) {
      const env = makeCfEnv();
      try {
        const t = seedServices(env, ["tun-b"]);
        let removed = false;
        let readsAfter = 0;
        let running = true;
        const code = await exposeCloudflareOff({
          ...t.off,
          alive: (p) => p === 97001 && running,
          readArgv: () => ["cloudflared", "tunnel", "--config", env.configPath, "run"],
          // After the removal it confirms the stop once, if it worked, then gives no answer.
          readServicePid: () => {
            if (!removed) return undefined;
            if (removal === "fails" || ++readsAfter > 1) return "unknown";
            if (removal !== "works") {
              const state = readCloudflaredState(env.statePath);
              const b = findTunnelRecord(state, "tun-b");
              if (!state || !b) throw new Error("tun-b is not recorded");
              const tunnels = { ...state.tunnels, "tun-b": { ...b, pid: 97010 } };
              writeCloudflaredState({ ...state, tunnels }, env.statePath);
            }
            return undefined;
          },
          removeService: ({ tunnelName }) => {
            if (tunnelName !== "tun-b") return { removed: false, messages: [] };
            removed = true;
            return removal === "fails"
              ? { removed: false, failed: true, messages: [] }
              : { removed: true, messages: [] };
          },
          kill: () => {
            running = false;
          },
          sleep: async () => {},
        });
        expect(running, removal).toBe(removal !== "works");
        expect(code, removal).toBe(removal === "works" ? 0 : 1);
        if (removal === "works") {
          expect(existsSync(env.statePath)).toBe(false);
        } else {
          expect(t.out()).toContain('no clear answer about the connector for tunnel "tun-b"');
          expect(listTunnelRecords(readCloudflaredState(env.statePath))).toHaveLength(2);
        }
      } finally {
        env.cleanup();
      }
    }
  });

  test("R14: off --force-pid doesn't ask about the tunnel's own service again once it has stopped it", async () => {
    const env = makeCfEnv();
    try {
      const t = seedTunnel(env, { serviceManaged: true, pid: 97009 });
      let running = true;
      let removed = false;
      let readsAfter = 0;
      const code = await exposeCloudflareOff({
        ...t.off,
        forcePid: 97005,
        alive: (p) => p === 97005 && running,
        connectorPids: () => (running ? [97005] : []),
        readArgv: () => ["cloudflared", "tunnel", "--config", env.configPath, "run"],
        readServicePid: () => (removed && ++readsAfter > 1 ? "unknown" : undefined),
        removeService: () => {
          removed = true;
          return { removed: true, messages: [] };
        },
        kill: () => {
          running = false;
        },
        sleep: async () => {},
      });
      expect(running).toBe(false);
      expect(code).toBe(0);
    } finally {
      env.cleanup();
    }
  });

  test("R14: up doesn't ask about the legacy service again once it has stopped it", async () => {
    const env = makeCfEnv();
    try {
      const t = seedTunnel(env);
      const legacy = {
        ...t.rec,
        tunnelName: "parachute",
        pid: 97009,
        configPath: join(env.configDir, "legacy.yml"),
        serviceManaged: true,
      };
      writeCloudflaredState(
        { version: 2, tunnels: { "custom-tun": t.rec, parachute: legacy } },
        env.statePath,
      );
      const run = seedRunner(t);
      let running = true;
      let removed = false;
      let readsAfter = 0;
      const code = await exposeCloudflareUp("vault.example.com", {
        ...run,
        alive: (p) => (p === 97001 && running) || p === 97002,
        readArgv: (_pid, configPath) => ["cloudflared", "tunnel", "--config", configPath, "run"],
        readServicePid: ({ tunnelName }) =>
          tunnelName === "parachute" && removed && ++readsAfter > 1 ? "unknown" : undefined,
        removeService: () => {
          removed = true;
          return { removed: true, messages: [] };
        },
        kill: () => {
          running = false;
        },
        spawner: { spawn: () => fakeConnector(97002) },
        sleep: async () => {},
      });
      expect(t.out()).not.toContain("no clear answer");
      expect(running).toBe(false);
      expect(code).toBe(0);
    } finally {
      env.cleanup();
    }
  });

  test("R14: one ownership check asks about services for 4 s at most, less than others wait for the lock", async () => {
    // Each answers "stopped", so only the time they take can refuse.
    for (const [each, wantAsked, wantCode] of [
      [1500, ["tun-b", "tun-c", "tun-d"], 1],
      [700, ["tun-b", "tun-c", "tun-d", "tun-e", "tun-f"], 0],
    ] as const) {
      const env = makeCfEnv();
      let now = 1000;
      const clock = spyOn(performance, "now").mockImplementation(() => now);
      try {
        const t = seedServices(env, ["tun-b", "tun-c", "tun-d", "tun-e", "tun-f"]);
        let locked = false;
        let running = true;
        const asked: string[] = [];
        const allowed: (number | undefined)[] = [];
        const code = await exposeCloudflareOff({
          ...t.off,
          tunnelName: "tun-a",
          alive: (p) => p === 97001 && running,
          readArgv: () => ["cloudflared", "tunnel", "--config", env.configPath, "run"],
          readServicePid: ({ tunnelName, timeoutMs }) => {
            if (!locked) return undefined;
            asked.push(tunnelName);
            allowed.push(timeoutMs);
            now += each;
            return undefined;
          },
          removeService: () => {
            locked = true;
            return { removed: false, messages: [] };
          },
          kill: () => {
            running = false;
          },
          sleep: async () => {},
        });
        expect(asked).toEqual([...wantAsked]);
        expect(allowed).toEqual(wantAsked.map((_, i) => 4000 - i * each));
        expect(code).toBe(wantCode);
        expect(running).toBe(wantCode === 1);
        if (wantCode === 1) {
          expect(t.out()).toContain('no clear answer about the connector for tunnel "tun-e"');
        }
      } finally {
        clock.mockRestore();
        env.cleanup();
      }
    }
  });

  test("R14 Gemini-N1: a connector that exits just before its start time is read counts as stopped, before anything changes", async () => {
    for (const verb of ["up", "off"] as const) {
      for (const which of ["recorded", "orphan"] as const) {
        const env = makeCfEnv();
        try {
          const label = `${verb}, ${which}`;
          const t = seedTunnel(env);
          const run = seedRunner(t);
          const pid = which === "recorded" ? t.rec.pid : 97005;
          let exited = false;
          const seams = {
            alive: (p: number) => (p === pid && !exited) || (verb === "up" && p === 97002),
            connectorPids: () => (which === "orphan" && !exited ? [pid] : []),
            readStartTime: (p: number) => {
              if (p !== pid) return String(p);
              exited = true;
              return undefined;
            },
            kill: () => {
              throw new Error("must not signal an exited connector");
            },
            sleep: async () => {},
          };
          const code =
            verb === "up"
              ? await exposeCloudflareUp("vault.example.com", {
                  ...run,
                  ...seams,
                  spawner: { spawn: () => fakeConnector(97002) },
                })
              : await exposeCloudflareOff({ ...t.off, ...seams });
          expect(exited, label).toBe(true);
          expect(t.out(), label).not.toContain("start time could not be read");
          expect(code, label).toBe(0);
        } finally {
          env.cleanup();
        }
      }
    }
  });

  test("R13 Gemini-N3: a connector that exits just before its start time is read under the lock counts as stopped", async () => {
    // The first start-time read under the lock, or the last one before the signal.
    for (const last of [false, true]) {
      const env = makeCfEnv();
      try {
        const t = seedTunnel(env);
        const b = {
          ...t.rec,
          tunnelName: "tun-b",
          pid: 97009,
          configPath: join(env.configDir, "b.yml"),
          serviceManaged: true,
        };
        writeCloudflaredState(
          { version: 2, tunnels: { "custom-tun": t.rec, "tun-b": b } },
          env.statePath,
        );
        let locked = false;
        let asked = false;
        let running = true;
        const code = await exposeCloudflareOff({
          ...t.off,
          tunnelName: "custom-tun",
          alive: (p) => p === 97001 && running,
          readArgv: () => ["cloudflared", "tunnel", "--config", env.configPath, "run"],
          readServicePid: () => {
            asked = locked;
            return 97009;
          },
          readStartTime: (p) => {
            if (last ? asked : locked) running = false;
            return running ? String(p) : undefined;
          },
          removeService: () => {
            locked = true;
            return { removed: false, messages: [] };
          },
          kill: () => {
            throw new Error("must not signal an exited connector");
          },
          sleep: async () => {},
        });
        expect(running).toBe(false);
        expect(code, `last read: ${last}`).toBe(0);
        expect(t.out()).not.toContain("start time could not be read");
        expect(
          listTunnelRecords(readCloudflaredState(env.statePath)).map((rec) => rec.tunnelName),
        ).toEqual(["tun-b"]);
      } finally {
        env.cleanup();
      }
    }
  });
});
