/**
 * Integration test for vault#323: `parachute-vault import` refuses to run
 * when a daemon is bound to the configured port. The import opens its
 * own bun:sqlite connection; concurrent writers would otherwise trip
 * SQLITE_BUSY mid-replay and leave a partially-imported vault.
 *
 * Pre-flights checkHealth(port) before any DB write; "healthy" or
 * "unhealthy" (port bound, any HTTP response) means the daemon owns the
 * writer lock, so we exit 1 with a clear error pointing at
 * `parachute stop vault`.
 */

import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { resolve } from "path";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { runSubprocess } from "./test-support/spawn.ts";

const CLI = resolve(import.meta.dir, "cli.ts");

// Async spawn — the daemon-busy probe inside the CLI fetches the test
// process's stub server, so the parent event loop must keep servicing
// requests while the child runs. `Bun.spawnSync` blocks the event loop and
// the in-test server can't answer, which makes every probe time out into
// the "not listening" branch (vault#324). `runSubprocess` is the shared
// safe primitive (vault#325 Part 1) — see src/test-support/spawn.ts.
async function runCli(
  args: string[],
  env: Record<string, string>,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return runSubprocess({ cmd: ["bun", CLI, ...args], env });
}

let home: string;
let srcDir: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "import-daemon-busy-"));
  srcDir = mkdtempSync(join(tmpdir(), "import-daemon-busy-src-"));
  // Minimal portable-md export shape so autodetect picks the portable path.
  mkdirSync(join(srcDir, ".parachute"), { recursive: true });
  writeFileSync(
    join(srcDir, ".parachute", "vault.yaml"),
    "name: default\nexport_format_version: 1\n",
  );
  // Minimal vault tree so the "vault not found" guard doesn't short-circuit.
  // PARACHUTE_HOME → <root>/vault/{config.yaml, data/<name>/vault.yaml}.
  mkdirSync(join(home, "vault", "data", "default"), { recursive: true });
  writeFileSync(
    join(home, "vault", "data", "default", "vault.yaml"),
    "name: default\n",
  );
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  rmSync(srcDir, { recursive: true, force: true });
});

describe("import daemon-busy guard (vault#323)", () => {
  test("refuses with clear error + exit 1 when a server is bound to the configured port", async () => {
    // Stand up a stub server that responds on /health so checkHealth
    // returns either `healthy` or `unhealthy` — both signal that the
    // port is owned by something. Either case triggers the guard.
    // Bind to 127.0.0.1 explicitly so the subprocess's checkHealth
    // (which probes 127.0.0.1:<port>) hits the same interface.
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => new Response(JSON.stringify({ status: "ok" })),
    });
    try {
      mkdirSync(join(home, "vault"), { recursive: true });
      writeFileSync(join(home, "vault", "config.yaml"), `port: ${server.port}\n`);
      const res = await runCli(
        ["import", srcDir, "--vault", "default", "--yes"],
        { PARACHUTE_HOME: home },
      );
      expect(res.exitCode).toBe(1);
      expect(res.stderr).toMatch(/vault daemon is running on port/);
      expect(res.stderr).toMatch(/parachute stop/);
    } finally {
      server.stop(true);
    }
  });

  test("proceeds past the guard when nothing is listening on the configured port", async () => {
    // Pick a port nothing's bound to. The daemon-busy message must NOT
    // surface — that's the regression we're pinning.
    const freePort = 1; // privileged, nothing should be listening here from this process
    mkdirSync(join(home, "vault"), { recursive: true });
    writeFileSync(join(home, "vault", "config.yaml"), `port: ${freePort}\n`);
    const res = await runCli(
      ["import", srcDir, "--vault", "default", "--yes"],
      { PARACHUTE_HOME: home },
    );
    expect(res.stderr).not.toMatch(/vault daemon is running on port/);
  });

  test("F-05: an embedded PARACHUTE_HOME (no port: in config.yaml) never probes the default port 1940", async () => {
    const { vaultOriginsForHome } = await import("./health.ts");
    const { Database } = await import("bun:sqlite");
    const { initSchema } = await import("../core/src/schema.ts");
    const db = new Database(join(home, "vault", "data", "default", "vault.db"));
    initSchema(db);
    db.close();

    // A standalone home omitting `port:` listens on the default port, so that is the port to probe
    mkdirSync(join(home, "vault"), { recursive: true });
    writeFileSync(join(home, "vault", "config.yaml"), "host: 127.0.0.1\n");
    expect(vaultOriginsForHome(home, undefined)).toEqual(["http://127.0.0.1:1940"]);
    // A stale services.json row does not hide the configured port: both are probed
    writeFileSync(join(home, "services.json"), JSON.stringify({ services: [{ name: "parachute-vault", port: 1940 }] }));
    expect(vaultOriginsForHome(home, 2040)).toEqual(["http://127.0.0.1:1940", "http://127.0.0.1:2040"]);
    rmSync(join(home, "services.json"));
    // Spawn a lightweight stub process whose cmdline + PARACHUTE_HOME match this home.
    const stubDir = join(home, "packages", "vault", "src");
    mkdirSync(stubDir, { recursive: true });
    const stubScript = join(stubDir, "server.ts");
    writeFileSync(stubScript, "setTimeout(() => {}, 30_000);\n");
    const stubProc = Bun.spawn(["bun", stubScript], {
      env: { ...process.env, PARACHUTE_HOME: home },
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
    try {
      // A standalone home with a live ready.json (matching pid + startTime) probes it and its own ports (the pid may have been reused)
      const { readProcessStartTime } = await import("./fs-trust.ts");
      const startTime = readProcessStartTime(stubProc.pid);
      mkdirSync(join(home, "run"), { recursive: true });
      writeFileSync(join(home, "run", "ready.json"), JSON.stringify({ vault_listen: "127.0.0.1:2041", pid: stubProc.pid, startTime }));
      writeFileSync(join(home, "services.json"), JSON.stringify({ services: [{ name: "parachute-vault", port: 2042 }] }));
      expect(vaultOriginsForHome(home, 2043)).toEqual(["http://127.0.0.1:2041", "http://127.0.0.1:2042", "http://127.0.0.1:2043"]);
      // ...an embedded one only its ready.json
      writeFileSync(join(home, "embedded.json"), "{}");
      expect(vaultOriginsForHome(home, 2043)).toEqual(["http://127.0.0.1:2041"]);
      rmSync(join(home, "embedded.json"));
      rmSync(join(home, "services.json"));
      rmSync(join(home, "run"), { recursive: true });
    } finally {
      stubProc.kill("SIGKILL");
      await stubProc.exited;
    }

    // Embedded home (`bootstrap --embedded` writes embedded.json and omits port:) -> never probes services.json or 1940
    writeFileSync(join(home, "embedded.json"), JSON.stringify({ issuer: "http://127.0.0.1:1939", accepted_issuers: [] }));
    writeFileSync(join(home, "services.json"), JSON.stringify({ services: [{ name: "parachute-vault", port: 1940 }] }));
    expect(vaultOriginsForHome(home, 1940)).toEqual([]);

    // And the real CLI import succeeds end-to-end without hitting any host daemon on port 1940
    const res = await runCli(
      ["import", srcDir, "--vault", "default", "--yes"],
      { PARACHUTE_HOME: home },
    );
    expect(res.exitCode, `stderr: ${res.stderr}`).toBe(0);
    expect(res.stderr).not.toMatch(/vault daemon is running on port/);
  });

  test("F-05: detects a live daemon for THIS PARACHUTE_HOME via run/ready.json and ignores stale ready.json with dead pid", async () => {
    const { Database } = await import("bun:sqlite");
    const { initSchema } = await import("../core/src/schema.ts");
    const db = new Database(join(home, "vault", "data", "default", "vault.db"));
    initSchema(db);
    db.close();

    const stubDir = join(home, "packages", "vault", "src");
    mkdirSync(stubDir, { recursive: true });
    const stubScript = join(stubDir, "server.ts");
    writeFileSync(stubScript, "setTimeout(() => {}, 30_000);\n");
    const stubProc = Bun.spawn(["bun", stubScript], {
      env: { ...process.env, PARACHUTE_HOME: home },
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => new Response(JSON.stringify({ status: "ok" })),
    });
    try {
      writeFileSync(join(home, "embedded.json"), JSON.stringify({ issuer: "http://127.0.0.1:1939", accepted_issuers: [] }));
      mkdirSync(join(home, "run"), { recursive: true });
      // Live matching (pid, startTime) + server.port -> refuses import
      const { readProcessStartTime } = await import("./fs-trust.ts");
      const startTime = readProcessStartTime(stubProc.pid);
      writeFileSync(
        join(home, "run", "ready.json"),
        JSON.stringify({ vault_listen: `127.0.0.1:${server.port}`, pid: stubProc.pid, startTime }),
      );
      const liveRes = await runCli(
        ["import", srcDir, "--vault", "default", "--yes"],
        { PARACHUTE_HOME: home },
      );
      expect(liveRes.exitCode).toBe(1);
      expect(liveRes.stderr).toContain(`vault daemon is running on port ${server.port}`);

      // Stale ready.json with dead pid -> ignored, import succeeds
      writeFileSync(
        join(home, "run", "ready.json"),
        JSON.stringify({ vault_listen: `127.0.0.1:${server.port}`, pid: 99999999 }),
      );
      const staleRes = await runCli(
        ["import", srcDir, "--vault", "default", "--yes"],
        { PARACHUTE_HOME: home },
      );
      expect(staleRes.exitCode, `stderr: ${staleRes.stderr}`).toBe(0);
      expect(staleRes.stderr).not.toMatch(/vault daemon is running on port/);
    } finally {
      stubProc.kill("SIGKILL");
      await stubProc.exited;
      server.stop(true);
    }
  });

  test("N1: embedded home with live ready.json missing or mismatched startTime refuses import, history-import, and stop", async () => {
    const { vaultOriginsForHome, probeVaultPorts } = await import("./health.ts");
    const { runHistoryImport } = await import("./history-import.ts");
    const { Database } = await import("bun:sqlite");
    const { initSchema } = await import("../core/src/schema.ts");
    const db = new Database(join(home, "vault", "data", "default", "vault.db"));
    initSchema(db);
    db.close();

    const stubProc = Bun.spawn(["sleep", "30"], {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => new Response(JSON.stringify({ status: "ok" })),
    });
    const closedProbe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("ok") });
    const closedPort = closedProbe.port!;
    closedProbe.stop(true);

    const prevHome = process.env.PARACHUTE_HOME;
    process.env.PARACHUTE_HOME = home;
    try {
      writeFileSync(join(home, "embedded.json"), JSON.stringify({ issuer: "http://127.0.0.1:1939", accepted_issuers: [] }));
      mkdirSync(join(home, "run"), { recursive: true });

      for (const rec of [
        { vault_listen: `127.0.0.1:${server.port}`, pid: stubProc.pid },
        { vault_listen: `127.0.0.1:${server.port}`, pid: stubProc.pid, startTime: "wrong-start" },
      ]) {
        writeFileSync(join(home, "run", "ready.json"), JSON.stringify(rec));
        expect(vaultOriginsForHome(home, 1940)).toEqual([`http://127.0.0.1:${server.port}`]);
        expect((await probeVaultPorts()).length).toBeGreaterThan(0);

        const impRes = await runCli(
          ["import", srcDir, "--vault", "default", "--yes"],
          { PARACHUTE_HOME: home },
        );
        expect(impRes.exitCode).toBe(1);
        expect(impRes.stderr).toContain(`vault daemon is running on port ${server.port}`);

        await expect(
          runHistoryImport(["prepare", "--vault", "default", "--source", srcDir, "--through", "HEAD", "--output", join(home, "m1.json")]),
        ).rejects.toThrow(/Stop the vault daemon/i);
      }

      // Even when vault_listen is not listening, an unproven live pid never reads as stopped.
      for (const rec of [
        { vault_listen: `127.0.0.1:${closedPort}`, pid: stubProc.pid },
        { vault_listen: `127.0.0.1:${closedPort}`, pid: stubProc.pid, startTime: "wrong-start" },
      ]) {
        writeFileSync(join(home, "run", "ready.json"), JSON.stringify(rec));
        const probes = await probeVaultPorts();
        expect(probes.length).toBeGreaterThan(0);

        const impRes = await runCli(
          ["import", srcDir, "--vault", "default", "--yes"],
          { PARACHUTE_HOME: home },
        );
        expect(impRes.exitCode).toBe(1);
        expect(impRes.stderr).toMatch(/start time|unverified|cannot prove/i);

        await expect(
          runHistoryImport(["prepare", "--vault", "default", "--source", srcDir, "--through", "HEAD", "--output", join(home, "m2.json")]),
        ).rejects.toThrow(/start time|Stop the vault daemon/i);

        const stopRes = await runCli(["stop"], { PARACHUTE_HOME: home });
        expect(stopRes.exitCode).toBe(1);
        expect(stopRes.stderr).toMatch(/start time|Cannot confirm/i);
        expect(stopRes.stdout).not.toContain("Vault is not running");
      }
    } finally {
      if (prevHome === undefined) delete process.env.PARACHUTE_HOME;
      else process.env.PARACHUTE_HOME = prevHome;
      stubProc.kill("SIGKILL");
      await stubProc.exited;
      server.stop(true);
    }
  });

  test("R6 Codex-N4 & Claude-N7: unverified live ready.json whose /health times out is reported once as unverified and cmdStop exits 1", async () => {
    const { probeVaultPorts } = await import("./health.ts");
    const stubProc = Bun.spawn(["sleep", "30"], {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
    const hanging = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => new Promise<Response>(() => {}),
    });
    const prevHome = process.env.PARACHUTE_HOME;
    process.env.PARACHUTE_HOME = home;
    try {
      writeFileSync(join(home, "embedded.json"), JSON.stringify({ issuer: "http://127.0.0.1:1939", accepted_issuers: [] }));
      mkdirSync(join(home, "run"), { recursive: true });
      const origin = `http://127.0.0.1:${hanging.port}`;

      for (const rec of [
        { vault_listen: `127.0.0.1:${hanging.port}`, pid: stubProc.pid },
        { vault_listen: `127.0.0.1:${hanging.port}`, pid: stubProc.pid, startTime: "wrong-start" },
      ]) {
        writeFileSync(join(home, "run", "ready.json"), JSON.stringify(rec));
        const probes = await probeVaultPorts();
        const matching = probes.filter((p) => p.origin === origin);
        expect(matching).toHaveLength(1);
        expect(matching[0]!.unverifiedPid).toBe(true);
        expect(matching[0]!.health.status).toBe("error");
        expect(matching[0]!.health.error).toMatch(/start time/i);
        expect(matching[0]!.health.error).toMatch(/timeout/i);

        const stopRes = await runCli(["stop"], { PARACHUTE_HOME: home });
        expect(stopRes.exitCode).toBe(1);
        expect(stopRes.stderr).toMatch(/Cannot confirm whether vault is stopped/i);
        expect(stopRes.stdout).not.toContain("Vault is not running");
      }
    } finally {
      if (prevHome === undefined) delete process.env.PARACHUTE_HOME;
      else process.env.PARACHUTE_HOME = prevHome;
      stubProc.kill("SIGKILL");
      await stubProc.exited;
      hanging.stop(true);
    }
  }, 15_000);

  test("R6 Claude-N6: standalone home puts saved/registered port before an unverified ready.json origin", async () => {
    const { vaultOriginsForHome, probeVaultPorts } = await import("./health.ts");
    const stubProc = Bun.spawn(["sleep", "30"], {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
    const stalePortServer = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("ok") });
    const stalePort = stalePortServer.port!;
    stalePortServer.stop(true);
    const prevHome = process.env.PARACHUTE_HOME;
    process.env.PARACHUTE_HOME = home;
    try {
      mkdirSync(join(home, "run"), { recursive: true });
      mkdirSync(join(home, "vault"), { recursive: true });
      writeFileSync(join(home, "vault", "config.yaml"), "port: 2045\n");
      writeFileSync(join(home, "services.json"), JSON.stringify({ services: [{ name: "parachute-vault", port: 2044 }] }));
      writeFileSync(
        join(home, "run", "ready.json"),
        JSON.stringify({ vault_listen: `127.0.0.1:${stalePort}`, pid: stubProc.pid, startTime: "wrong-start" }),
      );
      expect(vaultOriginsForHome(home, 2045)).toEqual([
        "http://127.0.0.1:2044",
        "http://127.0.0.1:2045",
        `http://127.0.0.1:${stalePort}`,
      ]);
      // Safety probe still catches the unverified ready.json origin.
      const probes = await probeVaultPorts();
      expect(probes.some((p) => p.origin === `http://127.0.0.1:${stalePort}` && p.unverifiedPid === true)).toBe(true);
    } finally {
      if (prevHome === undefined) delete process.env.PARACHUTE_HOME;
      else process.env.PARACHUTE_HOME = prevHome;
      stubProc.kill("SIGKILL");
      await stubProc.exited;
    }
  });
});
