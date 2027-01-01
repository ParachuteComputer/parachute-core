/**
 * End-to-end and CLI integration tests for unified vault-port (`resolveVaultPort`)
 * and hub-port (`resolveHubPort`) resolution across commands and the daemon.
 *
 * Covers:
 * - `doctor` / `url` / `serve` agreement on valid and malformed `PORT` values
 * - `status`, `config`, `init`, `create`, `mcp-config`, `mcp-install`, `import`,
 *   `stop`, and `history-import` honoring `PORT` from env / `.env`
 * - `init` wizard URL honoring `PARACHUTE_HUB_PORT` and `parachute.yaml` `server.port`
 * - Real `serve` on a non-default `PORT` in a temp HOME, verified via `status`,
 *   `doctor`, `url`, `services.json`, and `stop`
 */

import { describe, test, expect } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join, resolve } from "path";
import { runSubprocess } from "./test-support/spawn.ts";
import { probeVaultPorts } from "./health.ts";
import { runHistoryImport } from "./history-import.ts";

const CLI = resolve(import.meta.dir, "cli.ts");
const SERVER = resolve(import.meta.dir, "server.ts");

function freePort(): number {
  const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("ok") });
  const port = probe.port!;
  probe.stop(true);
  return port;
}

describe("doctor / url / serve agreement on malformed PORT", () => {
  for (const badPort of ["abc", "0", "   ", "1940foo", "1940.5", "-1", "65536"]) {
    test(`url and doctor fall back to config.yaml port when PORT=${JSON.stringify(badPort)}`, async () => {
      const home = mkdtempSync(join(tmpdir(), "vault-bad-port-"));
      try {
        mkdirSync(join(home, "vault"), { recursive: true });
        writeFileSync(join(home, "vault", "config.yaml"), "port: 4321\n");

        const urlRes = await runSubprocess({
          cmd: ["bun", CLI, "url"],
          env: { PARACHUTE_HOME: home, HOME: home, PORT: badPort },
        });
        expect(urlRes.exitCode).toBe(0);
        expect(urlRes.stdout.trim()).toBe("http://127.0.0.1:4321");

        const docRes = await runSubprocess({
          cmd: ["bun", CLI, "doctor"],
          env: { PARACHUTE_HOME: home, HOME: home, PORT: badPort },
        });
        expect(docRes.stdout).toContain("port 4321 availability");
        expect(docRes.stdout).not.toContain("NaN");
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    });
  }
});

describe("CLI commands honor PORT override via resolveVaultPort()", () => {
  test("status probes PORT from vault/.env instead of config.yaml and ignores shell PORT", async () => {
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => Response.json({ status: "ok", vaults: ["default"], embeddings: { enabled: false, state: "off" } }),
    });
    const home = mkdtempSync(join(tmpdir(), "vault-status-port-"));
    try {
      const unusedPort = freePort();
      mkdirSync(join(home, "vault"), { recursive: true });
      writeFileSync(join(home, "vault", "config.yaml"), `port: ${unusedPort}\n`);

      // 1. Shell PORT is ignored when no ready.json or services.json exists.
      const envRes = await runSubprocess({
        cmd: ["bun", CLI, "status"],
        env: { PARACHUTE_HOME: home, HOME: home, PORT: String(server.port) },
      });
      expect(envRes.exitCode).toBe(0);
      expect(envRes.stdout).toContain(`port ${unusedPort}`);
      expect(envRes.stdout).not.toContain(`http://127.0.0.1:${server.port}`);

      // 2. PORT via vault/.env is honored as savedVaultPort().
      writeFileSync(join(home, "vault", ".env"), `PORT=${server.port}\n`);
      const fileRes = await runSubprocess({
        cmd: ["bun", CLI, "status"],
        env: { PARACHUTE_HOME: home, HOME: home, PORT: undefined },
      });
      expect(fileRes.exitCode).toBe(0);
      expect(fileRes.stdout).toContain(`http://127.0.0.1:${server.port}`);
      expect(fileRes.stdout).toContain("healthy");
    } finally {
      server.stop(true);
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("config displays resolved PORT from env/.env", async () => {
    const home = mkdtempSync(join(tmpdir(), "vault-config-port-"));
    try {
      mkdirSync(join(home, "vault"), { recursive: true });
      writeFileSync(join(home, "vault", "config.yaml"), "port: 1940\n");
      writeFileSync(join(home, "vault", ".env"), "PORT=2456\n");

      const res = await runSubprocess({
        cmd: ["bun", CLI, "config"],
        env: { PARACHUTE_HOME: home, HOME: home, PORT: undefined },
      });
      expect(res.exitCode).toBe(0);
      expect(res.stdout).toContain("Port:       2456");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("init honors pre-set PORT in .env, output, connector URL, and services.json", async () => {
    const sandbox = mkdtempSync(join(tmpdir(), "vault-init-port-"));
    try {
      const parachuteHome = join(sandbox, ".parachute");
      const res = await runSubprocess({
        cmd: ["bun", CLI, "init", "--no-autostart", "--no-token", "--vault-name", "altport"],
        env: {
          HOME: sandbox,
          PARACHUTE_HOME: parachuteHome,
          PORT: "2468",
          PARACHUTE_HUB_ORIGIN: undefined,
          PARACHUTE_HUB_PORT: undefined,
        },
      });
      expect(res.exitCode).toBe(0);
      expect(res.stdout).toContain("Listening on http://127.0.0.1:2468");
      expect(res.stdout).toContain("http://127.0.0.1:2468/vault/altport/mcp");

      const envText = readFileSync(join(parachuteHome, "vault", ".env"), "utf-8");
      expect(envText).toContain("PORT=2468");

      const services = JSON.parse(readFileSync(join(parachuteHome, "services.json"), "utf-8")) as {
        services: Array<{ name: string; port: number }>;
      };
      const row = services.services.find((s) => s.name === "parachute-vault");
      expect(row?.port).toBe(2468);
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

  test("create, mcp-config, and mcp-install --dry-run honor PORT from vault/.env", async () => {
    const sandbox = mkdtempSync(join(tmpdir(), "vault-cmds-port-"));
    try {
      const parachuteHome = join(sandbox, ".parachute");
      mkdirSync(join(parachuteHome, "vault"), { recursive: true });
      writeFileSync(join(parachuteHome, "vault", "config.yaml"), "port: 1940\n");
      writeFileSync(join(parachuteHome, "vault", ".env"), "PORT=2477\n");

      const createRes = await runSubprocess({
        cmd: ["bun", CLI, "create", "journal"],
        env: {
          HOME: sandbox,
          PARACHUTE_HOME: parachuteHome,
          PORT: undefined,
          PARACHUTE_HUB_ORIGIN: undefined,
          PARACHUTE_HUB_PORT: "59399",
        },
      });
      expect(createRes.exitCode).toBe(0);
      expect(createRes.stdout).toContain("http://127.0.0.1:2477/vault/journal/mcp");

      const mcpCfgRes = await runSubprocess({
        cmd: ["bun", CLI, "mcp-config", "journal", "--token", "tok-123"],
        env: {
          HOME: sandbox,
          PARACHUTE_HOME: parachuteHome,
          PORT: undefined,
          PARACHUTE_HUB_ORIGIN: undefined,
        },
      });
      expect(mcpCfgRes.exitCode).toBe(0);
      const parsed = JSON.parse(mcpCfgRes.stdout) as {
        mcpServers: Record<string, { url: string }>;
      };
      expect(parsed.mcpServers["parachute-vault-journal"]?.url).toBe(
        "http://127.0.0.1:2477/vault/journal/mcp",
      );

      const installDryRes = await runSubprocess({
        cmd: ["bun", CLI, "mcp-install", "--vault", "journal", "--token", "tok-123", "--dry-run"],
        env: {
          HOME: sandbox,
          PARACHUTE_HOME: parachuteHome,
          PORT: undefined,
          PARACHUTE_HUB_ORIGIN: undefined,
        },
      });
      expect(installDryRes.exitCode).toBe(0);
      expect(installDryRes.stdout).toContain("http://127.0.0.1:2477/vault/journal/mcp");
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

  test("import daemon-busy guard honors PORT from vault/.env", async () => {
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => Response.json({ status: "ok" }),
    });
    const home = mkdtempSync(join(tmpdir(), "vault-import-port-"));
    const srcDir = mkdtempSync(join(tmpdir(), "vault-import-src-"));
    try {
      mkdirSync(join(srcDir, ".parachute"), { recursive: true });
      writeFileSync(join(srcDir, ".parachute", "vault.yaml"), "name: default\nexport_format_version: 1\n");
      mkdirSync(join(home, "vault", "data", "default"), { recursive: true });
      writeFileSync(join(home, "vault", "data", "default", "vault.yaml"), "name: default\n");
      writeFileSync(join(home, "vault", "config.yaml"), `port: ${freePort()}\n`);
      writeFileSync(join(home, "vault", ".env"), `PORT=${server.port}\n`);

      const res = await runSubprocess({
        cmd: ["bun", CLI, "import", srcDir, "--vault", "default", "--yes"],
        env: { PARACHUTE_HOME: home, HOME: home, PORT: undefined },
      });
      expect(res.exitCode).toBe(1);
      expect(res.stderr).toContain(`vault daemon is running on port ${server.port}`);
    } finally {
      server.stop(true);
      rmSync(home, { recursive: true, force: true });
      rmSync(srcDir, { recursive: true, force: true });
    }
  });

  test("stop honors PORT from vault/.env and writes stop.signal", async () => {
    const home = mkdtempSync(join(tmpdir(), "vault-stop-port-"));
    let server: ReturnType<typeof Bun.serve> | null = null;
    const stopFile = join(home, "vault", "stop.signal");
    let stopped = false;
    server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => {
        if (existsSync(stopFile) && !stopped) {
          stopped = true;
          queueMicrotask(() => server?.stop(true));
        }
        return Response.json({ status: "ok" });
      },
    });
    try {
      mkdirSync(join(home, "vault"), { recursive: true });
      writeFileSync(join(home, "vault", "config.yaml"), `port: ${freePort()}\n`);
      writeFileSync(join(home, "vault", ".env"), `PORT=${server.port}\n`);

      const res = await runSubprocess({
        cmd: ["bun", CLI, "stop"],
        env: { PARACHUTE_HOME: home, HOME: home, PORT: undefined },
      });
      expect(res.exitCode).toBe(0);
      expect(res.stdout).toContain("Stop signal written:");
      expect(existsSync(stopFile)).toBe(true);
    } finally {
      server.stop(true);
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("history-import offline guard honors PORT from vault/.env", async () => {
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => Response.json({ status: "ok" }),
    });
    const origHome = process.env.PARACHUTE_HOME;
    const origPort = process.env.PORT;
    const home = mkdtempSync(join(tmpdir(), "vault-hist-port-"));
    try {
      mkdirSync(join(home, "vault", "data", "default"), { recursive: true });
      writeFileSync(join(home, "vault", "data", "default", "vault.yaml"), "name: default\n");
      writeFileSync(join(home, "vault", "config.yaml"), `port: ${freePort()}\n`);
      writeFileSync(join(home, "vault", ".env"), `PORT=${server.port}\n`);
      process.env.PARACHUTE_HOME = home;
      delete process.env.PORT;

      await expect(
        runHistoryImport(["prepare", "--vault", "default"]),
      ).rejects.toThrow(/Stop the vault daemon before history import/);
    } finally {
      server.stop(true);
      if (origHome === undefined) delete process.env.PARACHUTE_HOME;
      else process.env.PARACHUTE_HOME = origHome;
      if (origPort === undefined) delete process.env.PORT;
      else process.env.PORT = origPort;
      rmSync(home, { recursive: true, force: true });
    }
  });
});

// Hub containers export PORT=1939 for the HUB's own listener, and the hub spawns
// `parachute-vault create|remove|rename` with its env inherited.
describe("the hub's PORT, inherited by a vault CLI child, is not the vault's port", () => {
  function hubHome(): { home: string; row: () => number | undefined } {
    const home = mkdtempSync(join(tmpdir(), "vault-hub-env-port-"));
    mkdirSync(join(home, "vault"), { recursive: true });
    writeFileSync(join(home, "vault", "config.yaml"), "port: 2477\n");
    writeFileSync(join(home, "vault", ".env"), "PORT=2477\n");
    return {
      home,
      row: () =>
        (JSON.parse(readFileSync(join(home, "services.json"), "utf-8")) as {
          services: Array<{ name: string; port: number }>;
        }).services.find((s) => s.name === "parachute-vault")?.port,
    };
  }

  // 59399 = the hub's known port; 8080 = a host-injected PORT vault can't recognise.
  for (const hubEnvPort of ["59399", "8080"]) {
    test(`create under PORT=${hubEnvPort} keeps the vault's own port in services.json`, async () => {
      const { home, row } = hubHome();
      try {
        const res = await runSubprocess({
          cmd: ["bun", CLI, "create", "journal", "--json", "--no-mirror"],
          env: { HOME: home, PARACHUTE_HOME: home, PORT: hubEnvPort, PARACHUTE_HUB_PORT: "59399" },
        });
        expect(res.exitCode).toBe(0);
        expect(row()).toBe(2477);
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    });
  }

  test("create keeps the port the daemon registered", async () => {
    const { home, row } = hubHome();
    try {
      writeFileSync(
        join(home, "services.json"),
        JSON.stringify({ services: [{ name: "parachute-vault", port: 10000, paths: ["/vault/x"], health: "/vault/x/health", version: "0.0.1" }] }),
      );
      const res = await runSubprocess({
        cmd: ["bun", CLI, "create", "journal", "--json", "--no-mirror"],
        env: { HOME: home, PARACHUTE_HOME: home, PORT: undefined, PARACHUTE_HUB_PORT: "59399" },
      });
      expect(res.exitCode).toBe(0);
      expect(row()).toBe(10000);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("url ignores an inherited PORT that is the hub's, but honors it when vault/.env says so", async () => {
    const { home } = hubHome();
    const url = async () =>
      (await runSubprocess({
        cmd: ["bun", CLI, "url"],
        env: { HOME: home, PARACHUTE_HOME: home, PORT: "59399", PARACHUTE_HUB_PORT: "59399" },
      })).stdout.trim();
    try {
      expect(await url()).toBe("http://127.0.0.1:2477");
      writeFileSync(join(home, "vault", ".env"), "PORT=59399\n");
      expect(await url()).toBe("http://127.0.0.1:59399");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  // A host (Render) injects its own PORT; only the running hub's record says it is the hub's.
  for (const [file, text, beside] of [
    ["hub-instance.json", `{"pid":${process.pid},"port":8080}`],
    ["hub/run/hub.port", "8080\n", ["hub/run/hub.pid", `${process.pid}\n`]],
    ["run/ready.json", `{"pid":${process.pid},"listen":"0.0.0.0:8080"}`],
    ["parachute.yaml", "server:\n  port: 8080\n"],
  ] as Array<[string, string, [string, string]?]>) {
    test(`an inherited PORT that ${file} says is the hub's is not the vault's`, async () => {
      const { home } = hubHome();
      try {
        mkdirSync(dirname(join(home, file)), { recursive: true });
        writeFileSync(join(home, file), text);
        if (beside) writeFileSync(join(home, beside[0]), beside[1]);
        const env = { HOME: home, PARACHUTE_HOME: home, PORT: "8080", PARACHUTE_HUB_PORT: "59399", PARACHUTE_HUB_ORIGIN: undefined };
        const url = await runSubprocess({ cmd: ["bun", CLI, "url"], env });
        expect(url.stdout.trim()).toBe("http://127.0.0.1:2477");
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    });
  }

  test("a record a stopped hub left doesn't claim a PORT the vault now uses", async () => {
    const { home } = hubHome();
    const gone = Bun.spawn({ cmd: ["true"] });
    await gone.exited;
    try {
      mkdirSync(join(home, "run"));
      writeFileSync(join(home, "hub-instance.json"), JSON.stringify({ pid: gone.pid, port: 8080 }));
      writeFileSync(join(home, "run", "ready.json"), JSON.stringify({ pid: gone.pid, listen: "127.0.0.1:8081" }));
      mkdirSync(join(home, "hub", "run"), { recursive: true });
      writeFileSync(join(home, "hub", "run", "hub.port"), "8082\n");
      writeFileSync(join(home, "hub", "run", "hub.pid"), `${gone.pid}\n`);
      for (const PORT of ["8080", "8081", "8082"]) {
        const url = await runSubprocess({ cmd: ["bun", CLI, "url"], env: { HOME: home, PARACHUTE_HOME: home, PORT, PARACHUTE_HUB_PORT: "59399" } });
        expect(url.stdout.trim()).toBe(`http://127.0.0.1:${PORT}`);
      }
      // The hub writes its pid before its port, so a port with no pid beside it is a leftover too.
      rmSync(join(home, "hub", "run", "hub.pid"));
      const url = await runSubprocess({ cmd: ["bun", CLI, "url"], env: { HOME: home, PARACHUTE_HOME: home, PORT: "8082", PARACHUTE_HUB_PORT: "59399" } });
      expect(url.stdout.trim()).toBe("http://127.0.0.1:8082");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("first-run init seeds vault/.env with the vault's port, not the hub's", async () => {
    const home = mkdtempSync(join(tmpdir(), "vault-hub-init-port-"));
    try {
      const res = await runSubprocess({
        cmd: ["bun", CLI, "init", "--no-autostart", "--no-token", "--vault-name", "journal"],
        env: { HOME: home, PARACHUTE_HOME: home, PORT: "59399", PARACHUTE_HUB_PORT: "59399" },
      });
      expect(res.exitCode).toBe(0);
      expect(readFileSync(join(home, "vault", ".env"), "utf-8")).toContain("PORT=1940");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

// The daemon under launchd/systemd binds vault/.env's port and never sees the shell's.
test("an unrelated PORT in the shell does not hide a running daemon from import, history-import and stop", async () => {
  const home = mkdtempSync(join(tmpdir(), "vault-ambient-port-"));
  const stopFile = join(home, "vault", "stop.signal");
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => {
      if (existsSync(stopFile)) queueMicrotask(() => server.stop(true));
      return Response.json({ status: "ok" });
    },
  });
  try {
    mkdirSync(join(home, "vault", "data", "default"), { recursive: true });
    writeFileSync(join(home, "vault", "data", "default", "vault.yaml"), "name: default\n");
    writeFileSync(join(home, "vault", ".env"), `PORT=${server.port}\n`);
    const run = (...args: string[]) =>
      runSubprocess({
        cmd: ["bun", CLI, ...args],
        env: { PARACHUTE_HOME: home, HOME: home, PORT: String(freePort()), PARACHUTE_HUB_PORT: "59399" },
      });

    const imp = await run("import", home, "--vault", "default", "--yes");
    expect(imp.exitCode).toBe(1);
    expect(imp.stderr).toContain(`vault daemon is running on port ${server.port}`);

    const hist = await run("history-import", "prepare", "--vault", "default");
    expect(hist.stderr).toContain("Stop the vault daemon before history import");

    const stop = await run("stop");
    expect(stop.stdout).toContain("Vault stopped");
  } finally {
    server.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
}, 20_000);

test("finding the vault's port leaves this process's environment alone", async () => {
  const home = mkdtempSync(join(tmpdir(), "vault-pure-port-"));
  const daemon = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json({ status: "ok" }) });
  const was = { HOME: process.env.PARACHUTE_HOME, PORT: process.env.PORT };
  try {
    mkdirSync(join(home, "vault"), { recursive: true });
    // As a vault/.env that names another home would: a later vaultDir() must still be in the home that was probed.
    writeFileSync(join(home, "vault", ".env"), `PORT=${daemon.port}\nVAULT_PORT_TEST_LEAK=/elsewhere\n`);
    process.env.PARACHUTE_HOME = home;
    delete process.env.PORT;
    expect((await probeVaultPorts()).map((p) => p.port)).toEqual([String(daemon.port)]);
    expect(process.env.PORT).toBeUndefined();
    expect(process.env.VAULT_PORT_TEST_LEAK).toBeUndefined();
  } finally {
    daemon.stop(true);
    delete process.env.VAULT_PORT_TEST_LEAK;
    process.env.PARACHUTE_HOME = was.HOME;
    if (was.PORT === undefined) delete process.env.PORT;
    else process.env.PORT = was.PORT;
    rmSync(home, { recursive: true, force: true });
  }
});

test("stop and status follow a vault/.env that names another home, as the daemon does", async () => {
  const a = mkdtempSync(join(tmpdir(), "vault-home-a-"));
  const b = mkdtempSync(join(tmpdir(), "vault-home-b-"));
  const port = freePort();
  mkdirSync(join(a, ".parachute", "vault"), { recursive: true });
  writeFileSync(join(a, ".parachute", "vault", ".env"), `PORT=${port}\nPARACHUTE_HOME=${b}\n`);
  mkdirSync(join(b, "vault", "data", "inb"), { recursive: true });
  writeFileSync(join(b, "vault", "data", "inb", "vault.yaml"), "name: inb\n");
  writeFileSync(join(b, "vault", "config.yaml"), `port: ${freePort()}\n`); // else `stop` also asks 1940
  // Without NODE_ENV=test an unset PARACHUTE_HOME is HOME/.parachute, which is `a`'s.
  const env = { HOME: a, PARACHUTE_HOME: undefined, NODE_ENV: undefined, PORT: undefined, PARACHUTE_HUB_PORT: "59399" };
  const full: Record<string, string | undefined> = { ...process.env, ...env };
  const proc = Bun.spawn({ cmd: ["bun", SERVER], env: full, stdout: "ignore", stderr: "ignore" });
  try {
    expect(await waitForHealth(port)).toBe(true);
    expect((await runSubprocess({ cmd: ["bun", CLI, "status"], env })).stdout).toMatch(/Vaults: +1\n +inb/);
    expect((await runSubprocess({ cmd: ["bun", CLI, "stop"], env })).stdout).toContain("Vault stopped");
  } finally {
    proc.kill();
    await proc.exited;
    rmSync(a, { recursive: true, force: true });
    rmSync(b, { recursive: true, force: true });
  }
}, 20_000);

describe("a server on the shell's PORT is this vault only if it answers as one", () => {
  for (const status of [200, 401, 404, 500]) {
    test(`with the vault stopped, an unrelated ${status} stops neither import nor writes a stop signal`, async () => {
      const home = mkdtempSync(join(tmpdir(), "vault-unrelated-"));
      const other = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json({ status: "ok" }, { status }) });
      const env = { HOME: home, PARACHUTE_HOME: home, PORT: String(other.port), PARACHUTE_HUB_PORT: "59399" };
      try {
        mkdirSync(join(home, "vault", "data", "default"), { recursive: true });
        writeFileSync(join(home, "vault", "data", "default", "vault.yaml"), "name: default\n");
        writeFileSync(join(home, "vault", ".env"), `PORT=${freePort()}\n`);
        const stop = await runSubprocess({ cmd: ["bun", CLI, "stop"], env });
        expect(stop.stdout).toContain("Vault is not running");
        expect(existsSync(join(home, "vault", "stop.signal"))).toBe(false);
        const imp = await runSubprocess({ cmd: ["bun", CLI, "import", home, "--vault", "default", "--dry-run"], env });
        expect(imp.stderr).not.toContain("vault daemon is running");
      } finally {
        other.stop(true);
        rmSync(home, { recursive: true, force: true });
      }
    });
  }

  test("a server there that doesn't answer in time may be a busy vault: it is kept as undecided", async () => {
    const home = mkdtempSync(join(tmpdir(), "vault-slow-"));
    const slow = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Promise<Response>(() => {}) });
    try {
      mkdirSync(join(home, "vault", "data", "default"), { recursive: true });
      writeFileSync(join(home, "vault", "data", "default", "vault.yaml"), "name: default\n");
      writeFileSync(join(home, "vault", ".env"), `PORT=${freePort()}\n`);
      const env = { HOME: home, PARACHUTE_HOME: home, PORT: String(slow.port), PARACHUTE_HUB_PORT: "59399" };
      const hist = await runSubprocess({ cmd: ["bun", CLI, "history-import", "prepare", "--vault", "default"], env });
      expect(hist.stderr).toContain("Stop the vault daemon before history import");
      const imp = await runSubprocess({ cmd: ["bun", CLI, "import", home, "--vault", "default", "--yes"], env });
      expect(imp.exitCode).toBe(1);
      expect(imp.stderr).toContain(`port ${slow.port} is in use`);
    } finally {
      slow.stop(true);
      rmSync(home, { recursive: true, force: true });
    }
  }, 15_000);

  for (const [then, second] of [
    ["503", () => new Response("busy", { status: 503 })],
    ["no answer", () => new Promise<Response>(() => {})],
  ] as const) {
    test(`a vault there that answers once and then ${then} still stops import`, async () => {
      const home = mkdtempSync(join(tmpdir(), "vault-once-"));
      let asked = 0;
      const busy = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: () => (++asked === 1 ? Response.json({ status: "ok", embeddings: { enabled: false, state: "off" } }) : second()),
      });
      try {
        mkdirSync(join(home, "vault", "data", "default"), { recursive: true });
        writeFileSync(join(home, "vault", "data", "default", "vault.yaml"), "name: default\n");
        writeFileSync(join(home, "vault", ".env"), `PORT=${freePort()}\n`);
        const env = { HOME: home, PARACHUTE_HOME: home, PORT: String(busy.port), PARACHUTE_HUB_PORT: "59399" };
        for (let i = 0; i < 2; i++) {
          const imp = await runSubprocess({ cmd: ["bun", CLI, "import", home, "--vault", "default", "--yes"], env });
          expect(imp.exitCode).toBe(1);
          expect(imp.stderr).toContain(i === 0 ? `vault daemon is running on port ${busy.port}` : `port ${busy.port} is in use`);
        }
      } finally {
        busy.stop(true);
        rmSync(home, { recursive: true, force: true });
      }
    }, 15_000);
  }

  test("a redirect there is not followed", async () => {
    const home = mkdtempSync(join(tmpdir(), "vault-redirect-"));
    let reached = 0;
    const elsewhere = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => (reached++, Response.json({ status: "ok" })) });
    const other = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.redirect(`http://127.0.0.1:${elsewhere.port}/health`) });
    try {
      mkdirSync(join(home, "vault"), { recursive: true });
      writeFileSync(join(home, "vault", ".env"), `PORT=${freePort()}\n`);
      const env = { HOME: home, PARACHUTE_HOME: home, PORT: String(other.port), PARACHUTE_HUB_PORT: "59399" };
      const stop = await runSubprocess({ cmd: ["bun", CLI, "stop"], env });
      expect(stop.stdout).toContain("Vault is not running");
      expect(reached).toBe(0);
    } finally {
      other.stop(true);
      elsewhere.stop(true);
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("a real vault there, which no file names any more, still stops import", async () => {
    const home = mkdtempSync(join(tmpdir(), "vault-unregistered-"));
    const port = freePort();
    const env = { HOME: home, PARACHUTE_HOME: home, PORT: String(port), PARACHUTE_HUB_PORT: "59399" };
    mkdirSync(join(home, "vault", "data", "default"), { recursive: true });
    writeFileSync(join(home, "vault", "data", "default", "vault.yaml"), "name: default\n");
    writeFileSync(join(home, "vault", "config.yaml"), `port: ${freePort()}\n`);
    const proc = Bun.spawn({ cmd: ["bun", SERVER], env: { ...process.env, ...env }, stdout: "ignore", stderr: "ignore" });
    try {
      expect(await waitForHealth(port)).toBe(true);
      rmSync(join(home, "services.json"));
      const imp = await runSubprocess({ cmd: ["bun", CLI, "import", home, "--vault", "default", "--yes"], env });
      expect(imp.stderr).toContain(`vault daemon is running on port ${port}`);
    } finally {
      proc.kill();
      await proc.exited;
      rmSync(home, { recursive: true, force: true });
    }
  }, 20_000);
});

for (const [how, takesSignal, answer] of [
  ["answering", false, () => Response.json({ status: "ok", embeddings: { enabled: false, state: "off" } })],
  ["too busy to answer", false, () => new Promise<Response>(() => {})],
  ["slow to close after taking the signal", true, () => Response.json({ status: "ok", embeddings: { enabled: false, state: "off" } })],
] as Array<[string, boolean, () => Response | Promise<Response>]>) test(`stop doesn't take another server's exit for the vault's, ${how}`, async () => {
  const home = mkdtempSync(join(tmpdir(), "vault-two-up-"));
  const stopFile = join(home, "vault", "stop.signal");
  // The vault on its registered port never stops; the server on the saved port goes once the signal is written.
  const vault = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => answer() });
  const other = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json({ status: "ok" }) });
  const watch = setInterval(() => {
    if (!existsSync(stopFile)) return;
    other.stop(true);
    if (takesSignal) rmSync(stopFile, { force: true });
  }, 50);
  try {
    mkdirSync(join(home, "vault"), { recursive: true });
    writeFileSync(join(home, "vault", ".env"), `PORT=${other.port}\n`);
    writeFileSync(
      join(home, "services.json"),
      JSON.stringify({ services: [{ name: "parachute-vault", port: vault.port, paths: ["/vault/x"], health: "/vault/x/health", version: "0.0.1" }] }),
    );
    const stop = await runSubprocess({ cmd: ["bun", CLI, "stop"], env: { HOME: home, PARACHUTE_HOME: home, PORT: undefined, PARACHUTE_HUB_PORT: "59399" } });
    expect(stop.stdout).not.toContain("Vault stopped");
    expect(stop.exitCode).toBe(1);
  } finally {
    clearInterval(watch);
    vault.stop(true);
    other.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
}, 20_000);

test("a ready.json with an impossible port doesn't hide the daemon on the saved port", async () => {
  const home = mkdtempSync(join(tmpdir(), "vault-bad-ready-"));
  const daemon = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json({ status: "ok" }) });
  try {
    mkdirSync(join(home, "vault", "data", "default"), { recursive: true });
    mkdirSync(join(home, "run"));
    writeFileSync(join(home, "vault", "data", "default", "vault.yaml"), "name: default\n");
    writeFileSync(join(home, "vault", ".env"), `PORT=${daemon.port}\n`);
    const env = { HOME: home, PARACHUTE_HOME: home, PORT: undefined, PARACHUTE_HUB_PORT: "59399" };
    for (const vault_listen of ["127.0.0.1:99999", "http://127.0.0.1:99999"]) {
      writeFileSync(join(home, "run", "ready.json"), JSON.stringify({ pid: process.pid, vault_listen }));
      const imp = await runSubprocess({ cmd: ["bun", CLI, "import", home, "--vault", "default", "--yes"], env });
      expect(imp.stderr).toContain(`vault daemon is running on port ${daemon.port}`);
    }
  } finally {
    daemon.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
});

async function waitForHealth(port: number): Promise<boolean> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) return true;
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  return false;
}

describe("serve registers only the port it bound", () => {
  const registered = (home: string) =>
    (JSON.parse(readFileSync(join(home, "services.json"), "utf-8")) as {
      services: Array<{ name: string; port: number }>;
    }).services.find((s) => s.name === "parachute-vault")?.port;

  test("a malformed PORT falls to vault/.env's before config.yaml's, for url and serve alike", async () => {
    const home = mkdtempSync(join(tmpdir(), "vault-bad-env-port-"));
    const port = freePort();
    mkdirSync(join(home, "vault"), { recursive: true });
    writeFileSync(join(home, "vault", ".env"), `PORT=${port}\n`);
    writeFileSync(join(home, "vault", "config.yaml"), `port: ${freePort()}\n`);
    const env = { ...process.env, HOME: home, PARACHUTE_HOME: home, PORT: "abc", PARACHUTE_HUB_PORT: "59399" };
    const proc = Bun.spawn({ cmd: ["bun", SERVER], env, stdout: "ignore", stderr: "ignore" });
    try {
      expect((await runSubprocess({ cmd: ["bun", CLI, "url"], env })).stdout.trim()).toBe(`http://127.0.0.1:${port}`);
      expect(await waitForHealth(port)).toBe(true);
    } finally {
      proc.kill();
      await proc.exited;
      rmSync(home, { recursive: true, force: true });
    }
  }, 20_000);

  test("a malformed PORT binds the config.yaml port; a later serve on a taken port leaves the row alone", async () => {
    const home = mkdtempSync(join(tmpdir(), "vault-serve-bind-"));
    const port = freePort();
    const taken = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("other", { status: 404 }) });
    mkdirSync(join(home, "vault"), { recursive: true });
    writeFileSync(join(home, "vault", "config.yaml"), `port: ${port}\n`);
    const env = { ...process.env, HOME: home, PARACHUTE_HOME: home, PARACHUTE_HUB_PORT: "59399" };
    const proc = Bun.spawn({ cmd: ["bun", SERVER], env: { ...env, PORT: "1940foo" }, stdout: "ignore", stderr: "pipe" });
    const log = new Response(proc.stderr).text();
    try {
      expect(await waitForHealth(port)).toBe(true);
      expect(registered(home)).toBe(port);

      // An unrelated server on the shell's PORT doesn't distract `stop`.
      const stop = await runSubprocess({ cmd: ["bun", CLI, "stop"], env: { ...env, PORT: String(taken.port) } });
      expect(stop.stdout).toContain("Vault stopped");
      expect(stop.exitCode).toBe(0);
      await proc.exited;
      // With the vault down, that server is not taken for it.
      const again = await runSubprocess({ cmd: ["bun", CLI, "stop"], env: { ...env, PORT: String(taken.port) } });
      expect(again.stdout).toContain("Vault is not running");
      expect(await log).toContain(`PORT="1940foo" is not a port from 1 to 65535; using ${port}`);

      const failed = await runSubprocess({ cmd: ["bun", SERVER], env: { ...env, PORT: String(taken.port) } });
      expect(failed.exitCode).not.toBe(0);
      expect(registered(home)).toBe(port);
    } finally {
      proc.kill();
      await proc.exited;
      taken.stop(true);
      rmSync(home, { recursive: true, force: true });
    }
  }, 30_000);

  test("import refuses while a daemon runs on the registered port, even if no setting names it", async () => {
    const home = mkdtempSync(join(tmpdir(), "vault-row-port-"));
    const daemon = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json({ status: "ok" }) });
    try {
      mkdirSync(join(home, "vault", "data", "default"), { recursive: true });
      writeFileSync(join(home, "vault", "data", "default", "vault.yaml"), "name: default\n");
      writeFileSync(join(home, "vault", ".env"), `PORT=${freePort()}\n`);
      writeFileSync(
        join(home, "services.json"),
        JSON.stringify({ services: [{ name: "parachute-vault", port: daemon.port, paths: ["/vault/default"], health: "/vault/default/health", version: "0.0.1" }] }),
      );
      const res = await runSubprocess({
        cmd: ["bun", CLI, "import", home, "--vault", "default", "--yes"],
        env: { HOME: home, PARACHUTE_HOME: home, PORT: undefined, PARACHUTE_HUB_PORT: "59399" },
      });
      expect(res.exitCode).toBe(1);
      expect(res.stderr).toContain(`vault daemon is running on port ${daemon.port}`);
    } finally {
      daemon.stop(true);
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("re-running init repairs a stale row from the saved port", async () => {
    const home = mkdtempSync(join(tmpdir(), "vault-init-repair-"));
    const env = { HOME: home, PARACHUTE_HOME: home, PORT: undefined, PARACHUTE_HUB_PORT: "59399" };
    const init = (PORT?: string) =>
      runSubprocess({ cmd: ["bun", CLI, "init", "--no-autostart", "--no-token", "--vault-name", "journal"], env: { ...env, PORT } });
    try {
      expect((await init()).exitCode).toBe(0);
      writeFileSync(join(home, "vault", ".env"), "PORT=2478\n");
      // ...and an unrelated PORT in this shell changes neither the row nor the address it prints.
      const again = await init("3000");
      expect(again.exitCode).toBe(0);
      expect(again.stdout).toContain("Listening on http://127.0.0.1:2478");
      expect(again.stdout).not.toContain(":3000");
      expect(registered(home)).toBe(2478);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("hub port resolution in init wizard URL", () => {
  test("init reads server.port from parachute.yaml when PARACHUTE_HUB_PORT is unset", async () => {
    const sandbox = mkdtempSync(join(tmpdir(), "vault-hub-yaml-"));
    try {
      const parachuteHome = join(sandbox, ".parachute");
      mkdirSync(parachuteHome, { recursive: true });
      writeFileSync(
        join(parachuteHome, "parachute.yaml"),
        "server:\n  host: 127.0.0.1\n  port: 2939\n",
      );

      const res = await runSubprocess({
        cmd: ["bun", CLI, "init", "--no-autostart", "--no-token", "--vault-name", "hubyaml"],
        env: {
          HOME: sandbox,
          PARACHUTE_HOME: parachuteHome,
          PARACHUTE_HUB_ORIGIN: undefined,
          PARACHUTE_HUB_PORT: undefined,
        },
      });
      expect(res.exitCode).toBe(0);
      expect(res.stdout).toContain("http://127.0.0.1:2939/admin/setup");
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

  test("PARACHUTE_HUB_PORT in vault/.env counts too, before parachute.yaml", async () => {
    const home = mkdtempSync(join(tmpdir(), "vault-hub-dotenv-"));
    try {
      mkdirSync(join(home, "vault"));
      writeFileSync(join(home, "vault", ".env"), "PARACHUTE_HUB_PORT=3940\n");
      writeFileSync(join(home, "parachute.yaml"), "server:\n  port: 2939\n");
      const res = await runSubprocess({
        cmd: ["bun", CLI, "init", "--no-autostart", "--no-token", "--vault-name", "hubdotenv"],
        env: { HOME: home, PARACHUTE_HOME: home, PARACHUTE_HUB_ORIGIN: undefined, PARACHUTE_HUB_PORT: undefined },
      });
      expect(res.stdout).toContain("http://127.0.0.1:3940/admin/setup");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("PARACHUTE_HUB_PORT overrides parachute.yaml server.port in init wizard URL", async () => {
    const sandbox = mkdtempSync(join(tmpdir(), "vault-hub-env-"));
    try {
      const parachuteHome = join(sandbox, ".parachute");
      mkdirSync(parachuteHome, { recursive: true });
      writeFileSync(join(parachuteHome, "parachute.yaml"), "server:\n  port: 2939\n");

      const res = await runSubprocess({
        cmd: ["bun", CLI, "init", "--no-autostart", "--no-token", "--vault-name", "hubenv"],
        env: {
          HOME: sandbox,
          PARACHUTE_HOME: parachuteHome,
          PARACHUTE_HUB_ORIGIN: undefined,
          PARACHUTE_HUB_PORT: "3939",
        },
      });
      expect(res.exitCode).toBe(0);
      expect(res.stdout).toContain("http://127.0.0.1:3939/admin/setup");
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });
});

describe("real serve + status + doctor + stop on alternate PORT in temp HOME", () => {
  test("serve binds alternate PORT and status, doctor, url, services.json, and stop agree", async () => {
    const tempHome = mkdtempSync(join(tmpdir(), "vault-e2e-altport-"));
    const altPort = freePort();
    // Explicitly unset PARACHUTE_HOME and NODE_ENV so every process resolves
    // state strictly under tempHome/.parachute (real user behavior).
    const baseEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined) baseEnv[k] = v;
    }
    delete baseEnv.PARACHUTE_HOME;
    delete baseEnv.NODE_ENV;
    delete baseEnv.PARACHUTE_HUB_ORIGIN;
    delete baseEnv.PARACHUTE_HUB_PORT;
    baseEnv.HOME = tempHome;
    baseEnv.PORT = String(altPort);
    // A saved port, or `stop` would also ask 1940, where this machine's own vault may be.
    mkdirSync(join(tempHome, ".parachute", "vault"), { recursive: true });
    writeFileSync(join(tempHome, ".parachute", "vault", "config.yaml"), `port: ${freePort()}\n`);

    const proc = Bun.spawn({
      cmd: ["bun", SERVER],
      env: baseEnv,
      stdout: "pipe",
      stderr: "pipe",
    });

    try {
      expect(await waitForHealth(altPort)).toBe(true);

      // services.json must advertise altPort, not 1940.
      const servicesPath = join(tempHome, ".parachute", "services.json");
      const services = JSON.parse(readFileSync(servicesPath, "utf-8")) as {
        services: Array<{ name: string; port: number }>;
      };
      const row = services.services.find((s) => s.name === "parachute-vault");
      expect(row?.port).toBe(altPort);

      // status reports altPort healthy.
      const statusRes = await runSubprocess({
        cmd: ["bun", CLI, "status"],
        env: { HOME: tempHome, PARACHUTE_HOME: undefined, NODE_ENV: undefined, PORT: String(altPort) },
      });
      expect(statusRes.exitCode).toBe(0);
      expect(statusRes.stdout).toContain(`http://127.0.0.1:${altPort}`);
      expect(statusRes.stdout).toContain("healthy");

      // doctor reports altPort (and sees our daemon holding it when lsof/ss is present).
      const doctorRes = await runSubprocess({
        cmd: ["bun", CLI, "doctor"],
        env: { HOME: tempHome, PARACHUTE_HOME: undefined, NODE_ENV: undefined, PORT: String(altPort) },
      });
      expect(doctorRes.stdout).toContain(`port ${altPort} availability`);

      // url reports altPort.
      const urlRes = await runSubprocess({
        cmd: ["bun", CLI, "url"],
        env: { HOME: tempHome, PARACHUTE_HOME: undefined, NODE_ENV: undefined, PORT: String(altPort) },
      });
      expect(urlRes.exitCode).toBe(0);
      expect(urlRes.stdout.trim()).toBe(`http://127.0.0.1:${altPort}`);

      // stop finds the daemon on altPort and shuts it down cleanly.
      const stopRes = await runSubprocess({
        cmd: ["bun", CLI, "stop"],
        env: { HOME: tempHome, PARACHUTE_HOME: undefined, NODE_ENV: undefined, PORT: String(altPort) },
      });
      expect(stopRes.exitCode).toBe(0);
      expect(stopRes.stdout).toContain("Vault stopped");
    } finally {
      try { proc.kill(); } catch {}
      await proc.exited.catch(() => {});
      rmSync(tempHome, { recursive: true, force: true });
    }
  }, 20_000);
});

describe("status follows live ready.json, then services.json, then savedVaultPort()", () => {
  const PARACHUTE_BIN = resolve(import.meta.dir, "../../cli/bin/parachute");
  const PARACHUTE_VAULT_BIN = resolve(import.meta.dir, "../../cli/bin/parachute-vault");

  const vaultHealthBody = { status: "ok", vaults: [], embeddings: { enabled: false, state: "off" } };

  test("live ready.json beats services.json, vault/.env, config.yaml, and shell PORT; dead pid falls through to services.json", async () => {
    const readyServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => Response.json(vaultHealthBody),
    });
    const rowServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => Response.json(vaultHealthBody),
    });
    const envServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => Response.json(vaultHealthBody),
    });
    const home = mkdtempSync(join(tmpdir(), "vault-status-order-"));
    const dead = Bun.spawn({ cmd: ["true"] });
    await dead.exited;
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
      mkdirSync(join(home, "vault"), { recursive: true });
      mkdirSync(join(home, "run"), { recursive: true });
      writeFileSync(join(home, "vault", "config.yaml"), `port: ${freePort()}\n`);
      writeFileSync(join(home, "vault", ".env"), `PORT=${envServer.port}\n`);
      writeFileSync(
        join(home, "services.json"),
        JSON.stringify({
          services: [
            {
              name: "parachute-vault",
              port: rowServer.port,
              paths: ["/vault/default"],
              health: "/vault/default/health",
              version: "0.0.1",
            },
          ],
        }),
      );
      const env = { HOME: home, PARACHUTE_HOME: home, PORT: String(freePort()), PARACHUTE_HUB_PORT: String(freePort()) };

      // Live ready.json with matching (pid, startTime) on exact loopback wins over services.json and vault/.env.
      const { readProcessStartTime } = await import("./fs-trust.ts");
      const startTime = readProcessStartTime(stubProc.pid);
      writeFileSync(
        join(home, "run", "ready.json"),
        JSON.stringify({ pid: stubProc.pid, startTime, vault_listen: `127.0.0.1:${readyServer.port}` }),
      );
      const liveRes = await runSubprocess({ cmd: ["bun", CLI, "status"], env });
      expect(liveRes.exitCode).toBe(0);
      expect(liveRes.stdout).toContain(`healthy — http://127.0.0.1:${readyServer.port}`);

      // Stale ready.json (dead pid) is skipped for services.json, which still beats vault/.env and shell PORT.
      writeFileSync(
        join(home, "run", "ready.json"),
        JSON.stringify({ pid: dead.pid, vault_listen: `127.0.0.1:${readyServer.port}` }),
      );
      const staleRes = await runSubprocess({ cmd: ["bun", CLI, "status"], env });
      expect(staleRes.exitCode).toBe(0);
      expect(staleRes.stdout).toContain(`healthy — http://127.0.0.1:${rowServer.port}`);
      expect(staleRes.stdout).not.toContain(`:${readyServer.port}`);
      expect(staleRes.stdout).not.toContain(`:${envServer.port}`);
    } finally {
      stubProc.kill("SIGKILL");
      await stubProc.exited;
      readyServer.stop(true);
      rowServer.stop(true);
      envServer.stop(true);
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("embedded home with no live ready.json probes neither services.json nor vault/.env", async () => {
    const otherServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => Response.json({ status: "ok", vaults: [] }),
    });
    const home = mkdtempSync(join(tmpdir(), "vault-status-embedded-"));
    try {
      mkdirSync(join(home, "vault"), { recursive: true });
      writeFileSync(join(home, "embedded.json"), JSON.stringify({ issuer: `http://127.0.0.1:${freePort()}`, accepted_issuers: [] }));
      writeFileSync(join(home, "vault", ".env"), `PORT=${otherServer.port}\n`);
      writeFileSync(
        join(home, "services.json"),
        JSON.stringify({
          services: [
            {
              name: "parachute-vault",
              port: otherServer.port,
              paths: ["/vault/default"],
              health: "/vault/default/health",
              version: "0.0.1",
            },
          ],
        }),
      );
      const res = await runSubprocess({
        cmd: ["bun", CLI, "status"],
        env: { HOME: home, PARACHUTE_HOME: home, PORT: String(otherServer.port) },
      });
      expect(res.exitCode).toBe(0);
      expect(res.stdout).toContain("no running vault recorded in run/ready.json");
      expect(res.stdout).not.toContain(`:${otherServer.port}`);
    } finally {
      otherServer.stop(true);
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("parachute status, parachute vault status, and parachute-vault status report the same services.json port when vault/.env differs", async () => {
    const rowServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => Response.json(vaultHealthBody),
    });
    const home = mkdtempSync(join(tmpdir(), "vault-status-agree-"));
    const envOnlyPort = freePort();
    const hubPort = freePort();
    try {
      mkdirSync(join(home, "vault"), { recursive: true });
      writeFileSync(join(home, "parachute.yaml"), `server:\n  port: ${hubPort}\n`);
      writeFileSync(join(home, "vault", ".env"), `PORT=${envOnlyPort}\n`);
      writeFileSync(
        join(home, "vault", "config.yaml"),
        `port: ${freePort()}\n`,
      );
      writeFileSync(
        join(home, "services.json"),
        JSON.stringify({
          services: [
            {
              name: "parachute-vault",
              port: rowServer.port,
              paths: ["/vault/default"],
              health: "/vault/default/health",
              version: "0.0.1",
            },
          ],
        }),
      );
      const env = { HOME: home, PARACHUTE_HOME: home, PORT: undefined, PARACHUTE_HUB_PORT: String(hubPort) };

      const hubStatus = await runSubprocess({ cmd: [PARACHUTE_BIN, "status"], env });
      const vaultSubStatus = await runSubprocess({ cmd: [PARACHUTE_BIN, "vault", "status"], env });
      const vaultBinStatus = await runSubprocess({ cmd: [PARACHUTE_VAULT_BIN, "status"], env });

      expect(hubStatus.exitCode).toBe(0);
      expect(hubStatus.stdout).toMatch(new RegExp(`parachute-vault\\s+${rowServer.port}\\b`));
      expect(vaultSubStatus.exitCode).toBe(0);
      expect(vaultSubStatus.stdout).toContain(`healthy — http://127.0.0.1:${rowServer.port}`);
      expect(vaultSubStatus.stdout).not.toContain(`:${envOnlyPort}`);
      expect(vaultBinStatus.exitCode).toBe(0);
      expect(vaultBinStatus.stdout).toContain(`healthy — http://127.0.0.1:${rowServer.port}`);
      expect(vaultBinStatus.stdout).not.toContain(`:${envOnlyPort}`);
    } finally {
      rowServer.stop(true);
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("status ignores non-loopback or non-http vault_listen and strips path/query on loopback", async () => {
    const seen: string[] = [];
    const readyServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (req) => {
        const u = new URL(req.url);
        seen.push(`${u.pathname}${u.search}`);
        return Response.json(vaultHealthBody);
      },
    });
    const rowServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => Response.json(vaultHealthBody),
    });
    const home = mkdtempSync(join(tmpdir(), "vault-status-listen-"));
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
      mkdirSync(join(home, "vault"), { recursive: true });
      mkdirSync(join(home, "run"), { recursive: true });
      writeFileSync(join(home, "vault", "config.yaml"), `port: ${freePort()}\n`);
      writeFileSync(
        join(home, "services.json"),
        JSON.stringify({
          services: [
            {
              name: "parachute-vault",
              port: rowServer.port,
              paths: ["/vault/default"],
              health: "/vault/default/health",
              version: "0.0.1",
            },
          ],
        }),
      );
      const env = { HOME: home, PARACHUTE_HOME: home, PORT: undefined, PARACHUTE_HUB_PORT: String(freePort()) };

      // Loopback http origin with path and query strips path/query and probes /health.
      const { readProcessStartTime } = await import("./fs-trust.ts");
      const startTime = readProcessStartTime(stubProc.pid);
      writeFileSync(
        join(home, "run", "ready.json"),
        JSON.stringify({ pid: stubProc.pid, startTime, vault_listen: `http://127.0.0.1:${readyServer.port}/private?x=1` }),
      );
      const stripped = await runSubprocess({ cmd: ["bun", CLI, "status"], env });
      expect(stripped.exitCode).toBe(0);
      expect(stripped.stdout).toContain(`healthy — http://127.0.0.1:${readyServer.port}`);
      expect(seen).toEqual(["/health"]);

      // Non-loopback or non-http vault_listen is ignored and falls through to services.json.
      for (const badListen of [
        "http://example.com/private?x=",
        `https://127.0.0.1:${readyServer.port}`,
        "http://127.0.0.1",
      ]) {
        writeFileSync(
          join(home, "run", "ready.json"),
          JSON.stringify({ pid: stubProc.pid, vault_listen: badListen }),
        );
        const fallback = await runSubprocess({ cmd: ["bun", CLI, "status"], env });
        expect(fallback.exitCode).toBe(0);
        expect(fallback.stdout).toContain(`healthy — http://127.0.0.1:${rowServer.port}`);
        expect(fallback.stdout).not.toContain("example.com");
      }
      expect(seen).toEqual(["/health"]);
    } finally {
      stubProc.kill("SIGKILL");
      await stubProc.exited;
      readyServer.stop(true);
      rowServer.stop(true);
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("status ignores ready.json with missing or non-numeric pid in standalone and embedded homes", async () => {
    const staleServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => Response.json(vaultHealthBody),
    });
    const rowServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => Response.json(vaultHealthBody),
    });
    const home = mkdtempSync(join(tmpdir(), "vault-status-bad-pid-"));
    try {
      mkdirSync(join(home, "vault"), { recursive: true });
      mkdirSync(join(home, "run"), { recursive: true });
      writeFileSync(join(home, "vault", "config.yaml"), `port: ${freePort()}\n`);
      writeFileSync(
        join(home, "services.json"),
        JSON.stringify({
          services: [
            {
              name: "parachute-vault",
              port: rowServer.port,
              paths: ["/vault/default"],
              health: "/vault/default/health",
              version: "0.0.1",
            },
          ],
        }),
      );
      const env = { HOME: home, PARACHUTE_HOME: home, PORT: undefined, PARACHUTE_HUB_PORT: String(freePort()) };

      for (const badRecord of [
        { vault_listen: `127.0.0.1:${staleServer.port}` },
        { pid: String(process.pid), vault_listen: `127.0.0.1:${staleServer.port}` },
        { pid: 0, vault_listen: `127.0.0.1:${staleServer.port}` },
      ]) {
        writeFileSync(join(home, "run", "ready.json"), JSON.stringify(badRecord));
        const res = await runSubprocess({ cmd: ["bun", CLI, "status"], env });
        expect(res.exitCode).toBe(0);
        expect(res.stdout).toContain(`healthy — http://127.0.0.1:${rowServer.port}`);
        expect(res.stdout).not.toContain(`:${staleServer.port}`);
      }

      // Embedded home isolation holds when ready.json has a missing or string pid.
      writeFileSync(join(home, "embedded.json"), JSON.stringify({ issuer: `http://127.0.0.1:${freePort()}`, accepted_issuers: [] }));
      for (const badRecord of [
        { vault_listen: `127.0.0.1:${staleServer.port}` },
        { pid: String(process.pid), vault_listen: `127.0.0.1:${staleServer.port}` },
      ]) {
        writeFileSync(join(home, "run", "ready.json"), JSON.stringify(badRecord));
        const res = await runSubprocess({ cmd: ["bun", CLI, "status"], env });
        expect(res.exitCode).toBe(0);
        expect(res.stdout).toContain("no running vault recorded in run/ready.json");
        expect(res.stdout).not.toContain(`:${staleServer.port}`);
        expect(res.stdout).not.toContain(`:${rowServer.port}`);
      }
    } finally {
      staleServer.stop(true);
      rowServer.stop(true);
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("status does not report healthy when /health returns 200 without vault health fields", async () => {
    const htmlServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => new Response("<html>not a vault</html>", { headers: { "content-type": "text/html" } }),
    });
    const genericJsonServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => Response.json({ status: "ok", vaults: [] }),
    });
    const home = mkdtempSync(join(tmpdir(), "vault-status-not-vault-"));
    try {
      mkdirSync(join(home, "vault"), { recursive: true });
      writeFileSync(join(home, "vault", "config.yaml"), `port: ${freePort()}\n`);
      const env = { HOME: home, PARACHUTE_HOME: home, PORT: undefined, PARACHUTE_HUB_PORT: String(freePort()) };

      for (const port of [htmlServer.port, genericJsonServer.port]) {
        writeFileSync(
          join(home, "services.json"),
          JSON.stringify({
            services: [
              {
                name: "parachute-vault",
                port,
                paths: ["/vault/default"],
                health: "/vault/default/health",
                version: "0.0.1",
              },
            ],
          }),
        );
        const res = await runSubprocess({ cmd: ["bun", CLI, "status"], env });
        expect(res.exitCode).toBe(0);
        expect(res.stdout).toContain(`not a vault`);
        expect(res.stdout).toContain(`port ${port}`);
        expect(res.stdout).not.toContain("healthy");
      }
    } finally {
      htmlServer.stop(true);
      genericJsonServer.stop(true);
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("embedded home isolation (F-05) with probeVaultPorts", () => {
  test("an embedded home ignores vault/.env and ambient PORT when checking if a daemon runs", async () => {
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => Response.json({ status: "ok" }),
    });
    const home = mkdtempSync(join(tmpdir(), "vault-embedded-port-"));
    try {
      mkdirSync(join(home, "vault"), { recursive: true });
      writeFileSync(join(home, "embedded.json"), JSON.stringify({ issuer: "http://127.0.0.1:1939", accepted_issuers: [] }));
      writeFileSync(join(home, "vault", ".env"), `PORT=${server.port}\n`);
      writeFileSync(
        join(home, "services.json"),
        JSON.stringify({ services: [{ name: "parachute-vault", port: server.port, paths: ["/vault/default"], health: "/vault/default/health", version: "0.0.1" }] }),
      );
      const stopRes = await runSubprocess({
        cmd: ["bun", CLI, "stop"],
        env: { HOME: home, PARACHUTE_HOME: home, PORT: String(server.port) },
      });
      expect(stopRes.exitCode).toBe(0);
      expect(stopRes.stdout).toContain("Vault is not running");
    } finally {
      server.stop(true);
      rmSync(home, { recursive: true, force: true });
    }
  });
});
