import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { writeFileSync, mkdtempSync, mkdirSync, rmSync, symlinkSync } from "fs";
import { join, resolve } from "path";
import { tmpdir } from "os";
import { checkHealth, waitForHealthy, tailFile } from "./health.ts";
import { runSubprocess } from "./test-support/spawn.ts";

const VAULT_HEALTH_BODY = { status: "ok", embeddings: { enabled: false, state: "off" } };
const CLI_PATH = resolve(import.meta.dir, "cli.ts");
const SYSTEMD_PATH = resolve(import.meta.dir, "systemd.ts");
const LAUNCHD_PATH = resolve(import.meta.dir, "launchd.ts");

// ---------------------------------------------------------------------------
// checkHealth — uses a real Bun.serve on a free port so we exercise the
// fetch + abort plumbing rather than mocking it. The three reachable status
// codes (200, non-200, closed) are what the CLI needs to distinguish.
// ---------------------------------------------------------------------------

describe("checkHealth", () => {
  test("returns healthy when /health returns 200", async () => {
    const server = Bun.serve({
      port: 0,
      fetch: () => new Response(JSON.stringify({ status: "ok" })),
    });
    try {
      const res = await checkHealth(server.port);
      expect(res.status).toBe("healthy");
      expect(res.statusCode).toBe(200);
      expect(res.latencyMs).toBeGreaterThanOrEqual(0);
    } finally {
      server.stop(true);
    }
  });

  test("returns unhealthy when /health returns non-2xx", async () => {
    const server = Bun.serve({
      port: 0,
      fetch: () => new Response("bad", { status: 503 }),
    });
    try {
      const res = await checkHealth(server.port);
      expect(res.status).toBe("unhealthy");
      expect(res.statusCode).toBe(503);
    } finally {
      server.stop(true);
    }
  });

  test("returns unhealthy when /health returns a non-200 2xx status", async () => {
    const cases = [
      { status: 201, respond: () => Response.json({ status: "ok", embeddings: { enabled: false } }, { status: 201 }) },
      { status: 202, respond: () => Response.json({ status: "ok", embeddings: { enabled: false } }, { status: 202 }) },
      { status: 204, respond: () => new Response(null, { status: 204 }) },
    ];
    for (const c of cases) {
      const server = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: () => c.respond(),
      });
      try {
        const res = await checkHealth(server.port);
        expect(res.status, `HTTP ${c.status}`).toBe("unhealthy");
        expect(res.statusCode, `HTTP ${c.status}`).toBe(c.status);
        expect(res.vault, `HTTP ${c.status}`).toBeUndefined();
      } finally {
        server.stop(true);
      }
    }
  });

  test("cancels the response body when /health returns a streaming non-200 response", async () => {
    for (const status of [202, 503]) {
      let cancelled = false;
      let streamTimer: ReturnType<typeof setInterval> | undefined;
      let resolveCancelled!: () => void;
      const cancelledPromise = new Promise<void>((resolve) => {
        resolveCancelled = resolve;
      });
      const markCancelled = () => {
        if (streamTimer) {
          clearInterval(streamTimer);
          streamTimer = undefined;
        }
        cancelled = true;
        resolveCancelled();
      };
      const server = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: (req) => {
          req.signal.addEventListener("abort", markCancelled, { once: true });
          const encoder = new TextEncoder();
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode("streaming\n"));
              streamTimer = setInterval(() => {
                try {
                  controller.enqueue(encoder.encode("streaming\n"));
                } catch {
                  if (streamTimer) {
                    clearInterval(streamTimer);
                    streamTimer = undefined;
                  }
                }
              }, 25);
            },
            cancel: markCancelled,
          });
          return new Response(stream, { status });
        },
      });
      try {
        const start = Date.now();
        const res = await checkHealth(server.port, 2000);
        expect(res.status, `HTTP ${status}`).toBe("unhealthy");
        expect(res.statusCode, `HTTP ${status}`).toBe(status);
        expect(res.vault, `HTTP ${status}`).toBeUndefined();
        expect(Date.now() - start, `HTTP ${status}`).toBeLessThan(1000);

        let waitTimer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          cancelledPromise,
          new Promise<void>((resolve) => {
            waitTimer = setTimeout(resolve, 500);
          }),
        ]);
        if (waitTimer) clearTimeout(waitTimer);
        expect(cancelled, `HTTP ${status} stream should be cancelled`).toBe(true);
      } finally {
        if (streamTimer) clearInterval(streamTimer);
        server.stop(true);
      }
    }
  });

  test("returns not-listening when no server is bound", async () => {
    // Bind, capture port, stop — then probe. The OS won't hand the port to
    // another process instantly, so this reliably produces ECONNREFUSED.
    const server = Bun.serve({ port: 0, fetch: () => new Response("ok") });
    const port = server.port;
    server.stop(true);
    const res = await checkHealth(port, 500);
    expect(res.status).toBe("not-listening");
  });

  test("returns error with timeout message when the server hangs longer than timeoutMs", async () => {
    const server = Bun.serve({
      port: 0,
      // Never respond — force the probe to abort.
      fetch: () => new Promise<Response>(() => {}),
    });
    try {
      const res = await checkHealth(server.port, 150);
      expect(res.status).toBe("error");
      expect(res.error).toMatch(/timeout/i);
    } finally {
      server.stop(true);
    }
  });
});

// ---------------------------------------------------------------------------
// waitForHealthy — the thing the CLI's `restart` polling depends on.
// ---------------------------------------------------------------------------

describe("waitForHealthy", () => {
  test("resolves on first-try healthy vault response", async () => {
    const server = Bun.serve({ port: 0, fetch: () => Response.json(VAULT_HEALTH_BODY) });
    try {
      const res = await waitForHealthy(server.port, { totalMs: 500, intervalMs: 50 });
      expect(res.status).toBe("healthy");
      expect(res.vault).toBe(true);
    } finally {
      server.stop(true);
    }
  });

  test("accepts vault /health shaped with transcription.status", async () => {
    const server = Bun.serve({
      port: 0,
      fetch: () => Response.json({ status: "ok", transcription: { status: "unavailable" } }),
    });
    try {
      const res = await waitForHealthy(server.port, { totalMs: 500, intervalMs: 50 });
      expect(res.status).toBe("healthy");
      expect(res.vault).toBe(true);
    } finally {
      server.stop(true);
    }
  });

  test("ignores non-vault 200 responses and keeps polling until budget expires", async () => {
    const cases: Array<{ label: string; respond: () => Response }> = [
      { label: "plain text", respond: () => new Response("ok") },
      { label: "html", respond: () => new Response("<html>not a vault</html>", { headers: { "content-type": "text/html" } }) },
      { label: "generic json", respond: () => Response.json({ status: "ok", vaults: [] }) },
    ];
    for (const c of cases) {
      let probes = 0;
      const server = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: () => {
          probes += 1;
          return c.respond();
        },
      });
      try {
        const res = await waitForHealthy(server.port, { totalMs: 300, intervalMs: 50, perProbeTimeoutMs: 150 });
        expect(res.status, c.label).toBe("healthy");
        expect(res.statusCode, c.label).toBe(200);
        expect(res.vault, c.label).toBe(false);
        expect(probes, c.label).toBeGreaterThan(1);
      } finally {
        server.stop(true);
      }
    }
  });

  test("keeps polling past a non-vault 200 until a vault answers", async () => {
    let probes = 0;
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => {
        probes += 1;
        return probes < 3
          ? Response.json({ status: "ok", vaults: [] })
          : Response.json(VAULT_HEALTH_BODY);
      },
    });
    try {
      const res = await waitForHealthy(server.port, { totalMs: 1500, intervalMs: 50, perProbeTimeoutMs: 200 });
      expect(res.status).toBe("healthy");
      expect(res.vault).toBe(true);
      expect(probes).toBeGreaterThanOrEqual(3);
    } finally {
      server.stop(true);
    }
  });

  test("ignores a vault-shaped HTTP 202 response and keeps polling until budget expires", async () => {
    let probes = 0;
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => {
        probes += 1;
        return Response.json({ status: "ok", embeddings: { enabled: false } }, { status: 202 });
      },
    });
    try {
      const res = await waitForHealthy(server.port, { totalMs: 300, intervalMs: 50, perProbeTimeoutMs: 150 });
      expect(res.status).toBe("unhealthy");
      expect(res.statusCode).toBe(202);
      expect(res.vault).toBeUndefined();
      expect(probes).toBeGreaterThan(1);
    } finally {
      server.stop(true);
    }
  });

  test("gives up after totalMs budget when nothing listens", async () => {
    // Grab a port, close it, then wait — should return not-listening promptly
    // after the budget expires.
    const s = Bun.serve({ port: 0, fetch: () => new Response("ok") });
    const port = s.port;
    s.stop(true);

    const start = Date.now();
    const res = await waitForHealthy(port, { totalMs: 400, intervalMs: 100, perProbeTimeoutMs: 100 });
    const elapsed = Date.now() - start;
    expect(res.status).not.toBe("healthy");
    // Polling should respect the total budget — allow slack for scheduling.
    expect(elapsed).toBeLessThan(2000);
  });

  test("eventually succeeds when server comes up mid-poll", async () => {
    // Pick an OS-assigned port, free it so probes start as ECONNREFUSED,
    // then bring a server up on the SAME port partway through the budget.
    // That's the scenario cmdRestart depends on: launchctl has bounced the
    // daemon, early probes hit a closed port, a later probe succeeds.
    const first = Bun.serve({ port: 0, fetch: () => Response.json(VAULT_HEALTH_BODY) });
    const port = first.port;
    first.stop(true);

    let second: ReturnType<typeof Bun.serve> | null = null;
    const serverPromise = new Promise<void>((resolve) => {
      setTimeout(() => {
        // Small retry loop — OSes sometimes need a beat to release the port.
        for (let i = 0; i < 10; i++) {
          try {
            second = Bun.serve({ port, fetch: () => Response.json(VAULT_HEALTH_BODY) });
            break;
          } catch {
            Bun.sleepSync(20);
          }
        }
        resolve();
      }, 250);
    });

    try {
      const pollPromise = waitForHealthy(port, {
        totalMs: 2000,
        intervalMs: 100,
        perProbeTimeoutMs: 200,
      });
      await serverPromise;
      const res = await pollPromise;
      expect(res.status).toBe("healthy");
      expect(res.vault).toBe(true);
    } finally {
      (second as any)?.stop?.(true);
    }
  });

  test("caps per-probe timeout at remaining budget (total wait stays under totalMs + slack)", async () => {
    // Probe against a closed port with an intentionally oversized per-probe
    // timeout. Without the cap, the loop could blow past totalMs waiting
    // for one probe's timeout to fire. With the cap, the total wall time
    // stays close to totalMs.
    const s = Bun.serve({ port: 0, fetch: () => new Response("ok") });
    const port = s.port;
    s.stop(true);

    const start = Date.now();
    const res = await waitForHealthy(port, {
      totalMs: 300,
      intervalMs: 1000,
      perProbeTimeoutMs: 5000,
    });
    const elapsed = Date.now() - start;
    expect(res.status).not.toBe("healthy");
    expect(elapsed).toBeLessThan(1500);
  });
});

// ---------------------------------------------------------------------------
// cmdRestart — refuses a non-vault HTTP 200 on the vault port
// ---------------------------------------------------------------------------

describe("cmdRestart", () => {
  async function runRestartAt(home: string, port: number, setup?: (home: string) => void) {
    mkdirSync(join(home, "vault"), { recursive: true });
    writeFileSync(join(home, "vault", "config.yaml"), `port: ${port}\n`);
    setup?.(home);
    // Stub only the OS daemon manager hooks inside a child process so restart's
    // real polling and exit checks run without touching launchd/systemd.
    const script = `
      import { mock } from "bun:test";
      mock.module(${JSON.stringify(SYSTEMD_PATH)}, () => ({
        generateUnit: () => "",
        installSystemdService: async () => ({ serverPath: "" }),
        uninstallSystemdService: async () => {},
        restartSystemdService: async () => {},
        isSystemdAvailable: () => true,
        isServiceActive: async () => true,
      }));
      mock.module(${JSON.stringify(LAUNCHD_PATH)}, () => ({
        generatePlist: () => "",
        installAgent: async () => ({ serverPath: "" }),
        uninstallAgent: async () => {},
        isAgentLoaded: async () => true,
        restartAgent: async () => {},
      }));
      process.argv = ["bun", ${JSON.stringify(CLI_PATH)}, "restart"];
      await import(${JSON.stringify(CLI_PATH)});
    `;
    return await runSubprocess({
      cmd: ["bun", "-e", script],
      env: { HOME: home, PARACHUTE_HOME: home, PORT: undefined },
    });
  }

  async function runRestart(port: number, setup?: (home: string) => void) {
    const home = mkdtempSync(join(tmpdir(), "vault-restart-health-"));
    try {
      return await runRestartAt(home, port, setup);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }

  test("fails when an unrelated server answers 200 on /health", async () => {
    let probes = 0;
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => {
        probes += 1;
        return Response.json({ status: "ok", vaults: [] });
      },
    });
    try {
      const res = await runRestart(server.port);
      expect(res.exitCode).toBe(1);
      expect(res.stdout).not.toContain("Vault is healthy");
      expect(res.stderr).toContain("responding but not a vault");
      expect(res.stderr).toContain(`port ${server.port}`);
      expect(res.stderr).not.toContain("status: healthy");
      expect(probes).toBeGreaterThan(1);
    } finally {
      server.stop(true);
    }
  }, 25_000);

  test("fails when a vault-shaped /health answers HTTP 202", async () => {
    let probes = 0;
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => {
        probes += 1;
        return Response.json({ status: "ok", embeddings: { enabled: false } }, { status: 202 });
      },
    });
    try {
      const res = await runRestart(server.port);
      expect(res.exitCode).toBe(1);
      expect(res.stdout).not.toContain("Vault is healthy");
      expect(res.stderr).toContain("status: unhealthy");
      expect(probes).toBeGreaterThan(1);
    } finally {
      server.stop(true);
    }
  }, 25_000);

  test("succeeds when a vault-shaped /health answers 200", async () => {
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => Response.json(VAULT_HEALTH_BODY),
    });
    try {
      const res = await runRestart(server.port);
      expect(res.exitCode, `stderr: ${res.stderr}`).toBe(0);
      expect(res.stdout).toContain(`Vault is healthy at http://127.0.0.1:${server.port}`);
    } finally {
      server.stop(true);
    }
  }, 15_000);

  test("refuses to follow a vault.err symlink on failure", async () => {
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => Response.json({ status: "ok", vaults: [] }),
    });
    try {
      const secret = "SYNTHETIC-SECRET-DO-NOT-PRINT";
      const res = await runRestart(server.port, (home) => {
        const target = join(home, "secret.txt");
        const logsDir = join(home, "vault", "logs");
        writeFileSync(target, `${secret}\n`);
        mkdirSync(logsDir, { recursive: true });
        symlinkSync(target, join(logsDir, "vault.err"));
      });
      expect(res.exitCode).toBe(1);
      expect(res.stdout).not.toContain(secret);
      expect(res.stderr).not.toContain(secret);
      expect(res.stdout).toContain("refusing to read symlink");
    } finally {
      server.stop(true);
    }
  }, 25_000);

  test("refuses to follow a vault/logs symlink pointing outside vault home", async () => {
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => Response.json({ status: "ok", vaults: [] }),
    });
    const outside = mkdtempSync(join(tmpdir(), "vault-restart-outside-"));
    try {
      const secret = "SYNTHETIC-OUTSIDE-SECRET-DO-NOT-PRINT";
      writeFileSync(join(outside, "vault.err"), `${secret}\n`);
      const res = await runRestart(server.port, (home) => {
        symlinkSync(outside, join(home, "vault", "logs"));
      });
      expect(res.exitCode).toBe(1);
      expect(res.stdout).not.toContain(secret);
      expect(res.stderr).not.toContain(secret);
      expect(res.stdout).toContain("refusing to read");
    } finally {
      rmSync(outside, { recursive: true, force: true });
      server.stop(true);
    }
  }, 25_000);

  test("sanitizes terminal escape and control characters from PARACHUTE_HOME in failure output", async () => {
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => Response.json({ status: "ok", vaults: [] }),
    });
    const base = mkdtempSync(join(tmpdir(), "vault-restart-evil-home-"));
    try {
      const evilHome = join(base, "home\x1b[31m\x1b]0;fake-title\x07\x9b32m\u202e\nforged-line");
      mkdirSync(evilHome, { recursive: true });
      const res = await runRestartAt(evilHome, server.port);
      expect(res.exitCode).toBe(1);
      const marker = "Recent errors from ";
      const idx = res.stdout.indexOf(marker);
      expect(idx).toBeGreaterThanOrEqual(0);
      const tailSection = res.stdout.slice(idx);
      expect(tailSection).toContain("(no log file at ");
      expect(tailSection).not.toContain("0;fake-title");
      expect(tailSection).not.toContain("[31m");
      expect(tailSection).not.toContain("32m");
      expect(tailSection.trim().split("\n")).toHaveLength(2);
      for (const printedLine of tailSection.split("\n")) {
        expect(printedLine).not.toMatch(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u);
      }
      for (const printedLine of res.stderr.split("\n")) {
        expect(printedLine).not.toMatch(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u);
      }
    } finally {
      rmSync(base, { recursive: true, force: true });
      server.stop(true);
    }
  }, 25_000);

  test("strips terminal escape and control characters from vault.err output", async () => {
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => Response.json({ status: "ok", vaults: [] }),
    });
    try {
      const lines = [
        "\x1b[31mred error\x1b[0m\x1b[2J",
        "\x1b]52;c;ZXZpbA==\x07after-osc",
        "\x1b]8;;https://example.invalid\x1b\\link\x1b]8;;\x1b\\",
        "\x9b32mgreen\x9b0m \x9d0;fake-title\x9cafter-c1",
        "\x1bP1+q544e\x1b\\after-dcs",
        "\x1bc\x1b(Bctrl\x00\x07\x08\r\x7f\u202e\u2028end",
        "trunc\x1b[31",
        "plain error message",
      ];
      const res = await runRestart(server.port, (home) => {
        const logsDir = join(home, "vault", "logs");
        mkdirSync(logsDir, { recursive: true });
        writeFileSync(join(logsDir, "vault.err"), lines.join("\n") + "\n");
      });
      expect(res.exitCode).toBe(1);
      const marker = "Recent errors from ";
      const idx = res.stdout.indexOf(marker);
      expect(idx).toBeGreaterThanOrEqual(0);
      const tailSection = res.stdout.slice(idx).split("\n").slice(1).join("\n");
      expect(tailSection).toContain("red error");
      expect(tailSection).toContain("after-osc");
      expect(tailSection).toContain("link");
      expect(tailSection).toContain("green after-c1");
      expect(tailSection).toContain("after-dcs");
      expect(tailSection).toContain("ctrlend");
      expect(tailSection).toContain("    trunc\n");
      expect(tailSection).toContain("plain error message");
      expect(tailSection).not.toContain("ZXZpbA==");
      expect(tailSection).not.toContain("https://example.invalid");
      expect(tailSection).not.toContain("52;c;");
      expect(tailSection).not.toContain("1+q544e");
      expect(tailSection).not.toContain("0;fake-title");
      expect(tailSection).not.toContain("[31m");
      expect(tailSection).not.toContain("[2J");
      expect(tailSection).not.toContain("32m");
      expect(tailSection).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u202e\u2028]/);
      for (const printedLine of tailSection.split("\n")) {
        expect(printedLine).not.toMatch(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u);
      }
    } finally {
      server.stop(true);
    }
  }, 25_000);
});

// ---------------------------------------------------------------------------
// tailFile
// ---------------------------------------------------------------------------

describe("tailFile", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "vault-tail-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("returns last n lines of a multi-line file", () => {
    const p = join(dir, "err.log");
    const lines = Array.from({ length: 50 }, (_, i) => `line ${i + 1}`);
    writeFileSync(p, lines.join("\n") + "\n");
    const tail = tailFile(p, 5);
    expect(tail).toBe("line 46\nline 47\nline 48\nline 49\nline 50");
  });

  test("returns all lines when n exceeds file length", () => {
    const p = join(dir, "err.log");
    writeFileSync(p, "one\ntwo\nthree\n");
    expect(tailFile(p, 100)).toBe("one\ntwo\nthree");
  });

  test("returns null when file doesn't exist", () => {
    expect(tailFile(join(dir, "nope.log"), 10)).toBeNull();
  });

  test("returns empty string for empty file", () => {
    const p = join(dir, "empty.log");
    writeFileSync(p, "");
    expect(tailFile(p, 10)).toBe("");
  });

  test("handles file without trailing newline", () => {
    const p = join(dir, "no-trailing.log");
    writeFileSync(p, "a\nb\nc");
    expect(tailFile(p, 2)).toBe("b\nc");
  });

  test("refuses to follow a symlink", () => {
    const target = join(dir, "secret.txt");
    const link = join(dir, "vault.err");
    writeFileSync(target, "SYNTHETIC-SECRET\n");
    symlinkSync(target, link);
    expect(tailFile(link, 10)).toBeNull();
  });

  test("refuses to follow a symlinked parent directory outside vault home", () => {
    const home = join(dir, "home");
    const vault = join(home, "vault");
    // Prefix-colliding sibling catches naive startsWith(root) bugs.
    const outside = join(home, "vault-other");
    mkdirSync(vault, { recursive: true });
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "vault.err"), "SYNTHETIC-OUTSIDE-SECRET\n");
    symlinkSync(outside, join(vault, "logs"));
    expect(tailFile(join(vault, "logs", "vault.err"), 10)).toBeNull();
    expect(tailFile(join(vault, "logs", "vault.err"), 10, vault)).toBeNull();
  });

  test("reads a regular log file inside allowedRoot", () => {
    const vault = join(dir, "vault");
    const logs = join(vault, "logs");
    mkdirSync(logs, { recursive: true });
    const errPath = join(logs, "vault.err");
    writeFileSync(errPath, "first\nsecond\n");
    expect(tailFile(errPath, 10, vault)).toBe("first\nsecond");
  });

  test("refuses when logs directory is swapped for a symlink between check and open", () => {
    const vault = join(dir, "vault");
    const logs = join(vault, "logs");
    const outside = join(dir, "vault-other");
    mkdirSync(logs, { recursive: true });
    mkdirSync(outside, { recursive: true });
    const errPath = join(logs, "vault.err");
    writeFileSync(errPath, "legit\n");
    writeFileSync(join(outside, "vault.err"), "SYNTHETIC-OUTSIDE-SECRET\n");
    const result = tailFile(errPath, 10, vault, {
      beforeOpen: () => {
        rmSync(logs, { recursive: true, force: true });
        symlinkSync(outside, logs);
      },
    });
    expect(result).toBeNull();
  });

  test("refuses when logs directory is swapped for an intra-vault symlink", () => {
    const vault = join(dir, "vault");
    const logs = join(vault, "logs");
    const other = join(vault, "other");
    mkdirSync(logs, { recursive: true });
    mkdirSync(other, { recursive: true });
    const errPath = join(logs, "vault.err");
    writeFileSync(errPath, "legit\n");
    writeFileSync(join(other, "vault.err"), "SYNTHETIC-OTHER-DATA\n");
    const result = tailFile(errPath, 10, vault, {
      beforeOpen: () => {
        rmSync(logs, { recursive: true, force: true });
        symlinkSync(other, logs);
      },
    });
    expect(result).toBeNull();
  });

  test("refuses when vault.err is swapped for a symlink between check and open", () => {
    const vault = join(dir, "vault");
    const logs = join(vault, "logs");
    const target = join(dir, "secret.txt");
    mkdirSync(logs, { recursive: true });
    const errPath = join(logs, "vault.err");
    writeFileSync(errPath, "legit\n");
    writeFileSync(target, "SYNTHETIC-SECRET\n");
    const result = tailFile(errPath, 10, vault, {
      beforeOpen: () => {
        rmSync(errPath, { force: true });
        symlinkSync(target, errPath);
      },
    });
    expect(result).toBeNull();
  });

  test("refuses a directory path", () => {
    const vault = join(dir, "vault");
    const logs = join(vault, "logs");
    mkdirSync(logs, { recursive: true });
    expect(tailFile(logs, 10, vault)).toBeNull();
  });

  test("reads a regular log file when allowedRoot goes through a symlink", () => {
    const realBase = join(dir, "real");
    const linkBase = join(dir, "link");
    const logs = join(realBase, "vault", "logs");
    mkdirSync(logs, { recursive: true });
    writeFileSync(join(logs, "vault.err"), "one\ntwo\n");
    symlinkSync(realBase, linkBase);
    expect(tailFile(join(linkBase, "vault", "logs", "vault.err"), 10, join(linkBase, "vault"))).toBe("one\ntwo");
    expect(tailFile(join(realBase, "vault", "logs", "vault.err"), 10, join(linkBase, "vault"))).toBe("one\ntwo");
  });

  test("reads a regular log file when TMPDIR-like outer directory is also a symlink", () => {
    const actualOuter = join(dir, "actual-home");
    const linkedOuter = join(dir, "linked-home");
    const realBase = join(actualOuter, "real");
    const linkBase = join(linkedOuter, "link");
    const logs = join(realBase, "vault", "logs");
    mkdirSync(logs, { recursive: true });
    writeFileSync(join(logs, "vault.err"), "one\ntwo\n");
    symlinkSync(actualOuter, linkedOuter);
    symlinkSync(join(linkedOuter, "real"), linkBase);
    const linkedRoot = join(linkBase, "vault");
    // Mirrors /home/uni -> /home/agi when both path and allowedRoot sit under the symlinked outer dir.
    expect(tailFile(join(linkBase, "vault", "logs", "vault.err"), 10, linkedRoot)).toBe("one\ntwo");
    expect(tailFile(join(linkedOuter, "real", "vault", "logs", "vault.err"), 10, linkedRoot)).toBe("one\ntwo");
    expect(tailFile(join(realBase, "vault", "logs", "vault.err"), 10, linkedRoot)).toBe("one\ntwo");
  });

  test("refuses symlinked logs dir even when allowedRoot goes through a symlink", () => {
    const realBase = join(dir, "real");
    const linkBase = join(dir, "link");
    const vault = join(realBase, "vault");
    const outside = join(dir, "outside");
    mkdirSync(vault, { recursive: true });
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "vault.err"), "SYNTHETIC-OUTSIDE-SECRET\n");
    symlinkSync(realBase, linkBase);
    symlinkSync(outside, join(vault, "logs"));
    expect(tailFile(join(linkBase, "vault", "logs", "vault.err"), 10, join(linkBase, "vault"))).toBeNull();
  });

  test("refuses self-loop symlink below root when both path and allowedRoot go through symlinks", () => {
    const realVault = join(dir, "real-vault");
    const link1 = join(dir, "link1");
    const link2 = join(dir, "link2");
    mkdirSync(join(realVault, "logs"), { recursive: true });
    writeFileSync(join(realVault, "logs", "vault.err"), "legit\n");
    symlinkSync(realVault, link1);
    symlinkSync(realVault, link2);
    symlinkSync(realVault, join(realVault, "self"));
    expect(tailFile(join(link2, "self", "logs", "vault.err"), 10, link1)).toBeNull();
  });

  test("preserves filesystem resolution semantics when allowedRoot contains link/..", () => {
    const base = join(dir, "base");
    const outside = join(dir, "outside");
    mkdirSync(join(base, "logs"), { recursive: true });
    mkdirSync(join(outside, "child"), { recursive: true });
    mkdirSync(join(outside, "logs"), { recursive: true });
    writeFileSync(join(base, "logs", "vault.err"), "WRONG-BASE\n");
    writeFileSync(join(outside, "logs", "vault.err"), "RIGHT-OUTSIDE\n");
    symlinkSync(join(outside, "child"), join(base, "link"));
    // Literal string so path.join() doesn't collapse `link/..` before tailFile sees it.
    const allowedRoot = `${base}/link/..`;
    expect(tailFile(join(base, "logs", "vault.err"), 10, allowedRoot)).toBeNull();
    expect(tailFile(`${base}/link/../logs/vault.err`, 10, allowedRoot)).toBe("RIGHT-OUTSIDE");
    expect(tailFile(join(outside, "logs", "vault.err"), 10, allowedRoot)).toBe("RIGHT-OUTSIDE");
    expect(tailFile(`${base}/link/../logs/../logs/vault.err`, 10, allowedRoot)).toBeNull();
  });

  test("refuses .. traversal below allowedRoot", () => {
    const vault = join(dir, "vault");
    mkdirSync(join(vault, "logs"), { recursive: true });
    writeFileSync(join(vault, "logs", "vault.err"), "one\n");
    expect(tailFile(`${vault}/logs/../logs/vault.err`, 10, vault)).toBeNull();
  });

  test("refuses .. and . segments when allowedRoot is omitted", () => {
    const x = join(dir, "x");
    const outside = join(dir, "outside");
    mkdirSync(x, { recursive: true });
    mkdirSync(join(outside, "logs"), { recursive: true });
    writeFileSync(join(outside, "logs", "vault.err"), "SYNTHETIC-OUTSIDE-SECRET\n");
    symlinkSync(join(outside, "logs"), join(x, "logs"));
    // Literal strings so path.join() doesn't collapse `..` or `.` before tailFile sees them.
    expect(tailFile(`${x}/logs/../logs/vault.err`, 10)).toBeNull();
    const real = join(dir, "real");
    mkdirSync(join(real, "logs"), { recursive: true });
    writeFileSync(join(real, "logs", "vault.err"), "one\n");
    expect(tailFile(`${real}/logs/../logs/vault.err`, 10)).toBeNull();
    expect(tailFile(`${real}/./logs/vault.err`, 10)).toBeNull();
  });
});
