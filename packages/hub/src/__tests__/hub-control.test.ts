import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearHubPort, hubPort, hubPortPath, readHubPort, runningHubPort, stopHub, writeHubPort } from "../hub-control.ts";
import { writeHubInstanceFile } from "../hub-instance.ts";
import { pidPath, readPid, writePid } from "../process-state.ts";

interface Harness {
  configDir: string;
  cleanup: () => void;
}

function makeHarness(): Harness {
  const dir = mkdtempSync(join(tmpdir(), "pcli-hub-ctl-"));
  return {
    configDir: dir,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

describe("port persistence helpers", () => {
  test("writeHubPort + readHubPort round-trip", () => {
    const h = makeHarness();
    try {
      writeHubPort(1942, h.configDir);
      expect(readHubPort(h.configDir)).toBe(1942);
      expect(existsSync(hubPortPath(h.configDir))).toBe(true);
      clearHubPort(h.configDir);
      expect(readHubPort(h.configDir)).toBeUndefined();
    } finally {
      h.cleanup();
    }
  });
});

describe("the running hub's port when hub.port isn't written (core serve, T-700 P1-2)", () => {
  test("hub-instance.json names it while its pid lives; a dead pid's record says nothing; PORT, then 1939, after", () => {
    const h = makeHarness();
    try {
      expect(hubPort(h.configDir, {})).toBe(1939);
      expect(hubPort(h.configDir, { PORT: "19391" })).toBe(19391); // parachute.yaml's server.port lands in PORT
      writeHubInstanceFile({ instance: "made-up", pid: process.pid, port: 19392, startedAt: new Date().toISOString() }, { configDir: h.configDir });
      expect(runningHubPort(h.configDir)).toBe(19392);
      expect(hubPort(h.configDir, { PORT: "19391" })).toBe(19392); // the running hub's own record wins
      expect(runningHubPort(h.configDir, () => false)).toBeUndefined(); // its pid gone: a stale record
      expect(readHubPort(h.configDir)).toBeUndefined(); // the issuer's reading is unchanged: hub.port only
      writeHubPort(1942, h.configDir);
      expect(runningHubPort(h.configDir)).toBe(1942); // hub.port, where written, first
    } finally {
      h.cleanup();
    }
  });
});

describe("stopHub", () => {
  test("SIGTERMs running hub, clears pid + port", async () => {
    const h = makeHarness();
    try {
      writePid("hub", 4242, h.configDir, "st-4242");
      writeHubPort(1939, h.configDir);
      let aliveNow = true;
      const signals: NodeJS.Signals[] = [];
      const stopped = await stopHub({
        configDir: h.configDir,
        kill: (_pid, sig) => {
          signals.push(sig as NodeJS.Signals);
          aliveNow = false;
        },
        alive: () => aliveNow,
        readStartTime: (pid) => (pid === 4242 ? "st-4242" : undefined),
        sleep: async () => {},
        now: () => 0,
        pidOnPort: () => undefined,
      });
      expect(stopped).toBe(true);
      expect(signals).toEqual(["SIGTERM"]);
      expect(existsSync(pidPath("hub", h.configDir))).toBe(false);
      expect(readHubPort(h.configDir)).toBeUndefined();
    } finally {
      h.cleanup();
    }
  });

  test("escalates to SIGKILL when SIGTERM doesn't land", async () => {
    const h = makeHarness();
    try {
      writePid("hub", 4242, h.configDir, "st-4242");
      writeHubPort(1939, h.configDir);
      let t = 0;
      const signals: NodeJS.Signals[] = [];
      const stopped = await stopHub({
        configDir: h.configDir,
        kill: (_pid, sig) => {
          signals.push(sig as NodeJS.Signals);
        },
        alive: () => true,
        readStartTime: (pid) => (pid === 4242 ? "st-4242" : undefined),
        sleep: async () => {
          t += 1000;
        },
        now: () => t,
        killWaitMs: 100,
        pollIntervalMs: 10,
        pidOnPort: () => undefined,
      });
      expect(stopped).toBe(true);
      expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
    } finally {
      h.cleanup();
    }
  });

  test("no-op + cleans port file when no pid recorded and port is free", async () => {
    const h = makeHarness();
    try {
      writeHubPort(1939, h.configDir);
      const stopped = await stopHub({
        configDir: h.configDir,
        kill: () => {
          throw new Error("must not be called");
        },
        alive: () => true,
        sleep: async () => {},
        now: () => 0,
        pidOnPort: () => undefined,
      });
      expect(stopped).toBe(false);
      expect(readHubPort(h.configDir)).toBeUndefined();
    } finally {
      h.cleanup();
    }
  });

  test("stale pid (process already gone) + port free clears state without killing", async () => {
    const h = makeHarness();
    try {
      writePid("hub", 77, h.configDir);
      writeHubPort(1939, h.configDir);
      let killCalled = false;
      const stopped = await stopHub({
        configDir: h.configDir,
        kill: () => {
          killCalled = true;
        },
        alive: () => false,
        sleep: async () => {},
        now: () => 0,
        pidOnPort: () => undefined,
      });
      expect(stopped).toBe(false);
      expect(killCalled).toBe(false);
      expect(existsSync(pidPath("hub", h.configDir))).toBe(false);
    } finally {
      h.cleanup();
    }
  });

  // hub#287: orphan-detection paths. The bug shape is "hub.port is missing
  // or stale, but a bun process is still holding 1939, so `parachute stop
  // hub` says 'wasn't running' and the next `parachute start hub` fails
  // with EADDRINUSE." Three variations exercised below.

  test("hub#287: stale hub.port + orphan bound to canonical port → adopts + kills only with matching --force-pid", async () => {
    // Pidfile names a dead process; lsof reveals a *different* PID is the
    // actual orphan holder. Without a recorded startTime, stopHub clears the
    // stale pidfile and refuses to signal the orphan until --force-pid matches.
    const h = makeHarness();
    try {
      writePid("hub", 77, h.configDir);
      writeHubPort(1939, h.configDir);
      const killedPids: number[] = [];
      const log: string[] = [];
      let orphanAlive = true;
      const stopped = await stopHub({
        configDir: h.configDir,
        kill: (pid, _sig) => {
          killedPids.push(pid);
          orphanAlive = false;
        },
        // Stale recorded pid (77) is dead; orphan PID (4242) is alive.
        alive: (pid) => (pid === 77 ? false : orphanAlive),
        forcePid: 4242,
        readStartTime: () => undefined,
        sleep: async () => {},
        now: () => 0,
        pidOnPort: () => 4242,
        log: (l) => log.push(l),
      });
      expect(stopped).toBe(true);
      expect(killedPids).toEqual([4242]);
      expect(existsSync(pidPath("hub", h.configDir))).toBe(false);
      expect(readHubPort(h.configDir)).toBeUndefined();
      const out = log.join("\n");
      expect(out).toMatch(/Detected orphan hub process holding port 1939 \(PID 4242\)/);
      expect(out).toMatch(/✓ orphan hub process \(PID 4242\) stopped/);
    } finally {
      h.cleanup();
    }
  });

  test("hub#287: missing hub.port + orphan bound to canonical port → adopts + kills only with matching --force-pid", async () => {
    const h = makeHarness();
    try {
      const killedPids: number[] = [];
      const log: string[] = [];
      let orphanAlive = true;
      const stopped = await stopHub({
        configDir: h.configDir,
        kill: (pid, _sig) => {
          killedPids.push(pid);
          orphanAlive = false;
        },
        alive: () => orphanAlive,
        forcePid: 9999,
        readStartTime: () => undefined,
        sleep: async () => {},
        now: () => 0,
        pidOnPort: () => 9999,
        log: (l) => log.push(l),
      });
      expect(stopped).toBe(true);
      expect(killedPids).toEqual([9999]);
      expect(log.join("\n")).toMatch(/Detected orphan hub process holding port 1939 \(PID 9999\)/);
    } finally {
      h.cleanup();
    }
  });

  test("hub#287: no orphan reported and no pidfile → genuine no-op", async () => {
    // The "hub really wasn't running" path stays clean — no false orphan
    // adoption when lsof returns nothing.
    const h = makeHarness();
    try {
      const stopped = await stopHub({
        configDir: h.configDir,
        kill: () => {
          throw new Error("must not be called");
        },
        alive: () => true,
        sleep: async () => {},
        now: () => 0,
        pidOnPort: () => undefined,
      });
      expect(stopped).toBe(false);
    } finally {
      h.cleanup();
    }
  });

  test("hub#287: orphan PID reported but already dead → treated as no-op", async () => {
    // Race window: lsof said port was held but the orphan exited before
    // we could signal it. alive() returns false, so we don't try to kill
    // a phantom — clean exit as "wasn't running".
    const h = makeHarness();
    try {
      const stopped = await stopHub({
        configDir: h.configDir,
        kill: () => {
          throw new Error("must not be called");
        },
        alive: () => false,
        sleep: async () => {},
        now: () => 0,
        pidOnPort: () => 1234,
      });
      expect(stopped).toBe(false);
    } finally {
      h.cleanup();
    }
  });
});
