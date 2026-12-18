/**
 * End-to-end test for T-1003: in-process `parachute serve` verifies hub JWTs
 * and enforces revocations directly from hub.db without making loopback HTTP
 * requests to `/.well-known/jwks.json` or `/.well-known/parachute-revocation.json`.
 *
 * Strategy (black-box against the real `parachute serve` program in a temp
 * PARACHUTE_HOME on random ports):
 *   - Point `PARACHUTE_HUB_JWKS_ORIGIN` at a local trap HTTP server that records
 *     every request and answers 503.
 *   - In standalone/HTTP mode, the vault would fetch both JWKS and revocations
 *     from `PARACHUTE_HUB_JWKS_ORIGIN` (hitting the trap and failing).
 *   - In in-process `parachute serve` mode, the vault must verify valid tokens
 *     (200) and reject revoked tokens (401) strictly in-process with ZERO hits
 *     to the trap server — both when `PARACHUTE_HUB_ORIGIN` is set and when it
 *     is unset (`hub.result.issuer === undefined`).
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const PARACHUTE = fileURLToPath(new URL("../bin/parachute", import.meta.url));
const BIN_DIR = fileURLToPath(new URL("../bin", import.meta.url));
const TEST_PASSWORD = "Test-Password-1003!";

function freePort(): number {
  const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") });
  const p = s.port as number;
  s.stop(true);
  return p;
}

function cli(home: string, args: string[], envExtra: Record<string, string> = {}) {
  const r = Bun.spawnSync([PARACHUTE, ...args], {
    env: {
      ...process.env,
      PATH: `${BIN_DIR}:${process.env.PATH ?? ""}`,
      PARACHUTE_HOME: home,
      PARACHUTE_OFFLINE: "1",
      ...envExtra,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    code: r.exitCode,
    stdout: r.stdout.toString(),
    stderr: r.stderr.toString(),
  };
}

async function waitForHealth(url: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(1_000) });
      if (r.ok) return;
    } catch {}
    await Bun.sleep(100);
  }
  throw new Error(`timed out waiting for ${url}`);
}

describe("T-1003: in-process `parachute serve` auth reads revocations and JWKS without loopback HTTP", () => {
  for (const explicitOrigin of [true, false]) {
    test(`valid token 200 + revoked token 401 with zero HTTP calls to JWKS/revocations (explicitOrigin=${explicitOrigin})`, async () => {
      const home = mkdtempSync(join(tmpdir(), "pcli-t1003-inproc-"));
      const hubPort = freePort();
      const vaultPort = freePort();
      const hubOrigin = `http://127.0.0.1:${hubPort}`;

      const trapHits: string[] = [];
      const trap = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch(req) {
          trapHits.push(new URL(req.url).pathname);
          return new Response("trap: loopback HTTP should not be used in-process", { status: 503 });
        },
      });
      const trapOrigin = `http://127.0.0.1:${trap.port}`;

      // Setup CLI commands sign operator.token for hubOrigin; `serve` itself only gets PARACHUTE_HUB_ORIGIN when
      // explicitOrigin=true so explicitOrigin=false exercises the `hub.result.issuer === undefined` boot path.
      const baseEnv: Record<string, string> = {
        PORT: String(hubPort),
        PARACHUTE_HUB_ORIGIN: hubOrigin,
      };

      const r1 = cli(home, ["user", "password", "--username", "alice", "--password", TEST_PASSWORD], baseEnv);
      expect(r1.code, r1.stderr).toBe(0);
      const r2 = cli(home, ["vault", "new", "garden", "--no-mirror"], {
        ...baseEnv,
        PORT: String(vaultPort),
      });
      expect(r2.code, r2.stderr).toBe(0);
      await Bun.write(
        join(home, "services.json"),
        JSON.stringify(
          {
            services: [
              // Hold canonical 1940 in the manifest so reconcilePortToCanonical keeps parachute-vault on the
              // random test port and never touches live port 1940.
              { name: "test-port-hold", port: 1940, paths: [], health: "/health", version: "0.0.0" },
              {
                name: "parachute-vault",
                port: vaultPort,
                paths: ["/vault/garden", "/vault/admin", "/.well-known/oauth-protected-resource"],
                health: "/health",
                version: "0.9.1",
                websocket: true,
              },
            ],
          },
          null,
          2,
        ),
      );
      if (!explicitOrigin) {
        // Leave PARACHUTE_HUB_ORIGIN unset on serve (so hub.result.issuer is undefined) while letting the
        // vault accept the test hub's random-port issuer via vault/.env PARACHUTE_HUB_ORIGINS.
        await Bun.write(join(home, "vault", ".env"), `PARACHUTE_HUB_ORIGINS=${hubOrigin}\n`);
      }

      // Build clean env without any inherited PARACHUTE_HUB_ORIGIN when explicitOrigin=false
      const spawnEnv: Record<string, string> = {};
      for (const [k, v] of Object.entries(process.env)) {
        if (v !== undefined) spawnEnv[k] = v;
      }
      delete spawnEnv.PARACHUTE_HUB_ORIGIN;
      delete spawnEnv.PARACHUTE_HUB_ORIGINS;
      Object.assign(spawnEnv, {
        PATH: `${BIN_DIR}:${process.env.PATH ?? ""}`,
        PARACHUTE_HOME: home,
        PARACHUTE_OFFLINE: "1",
        PARACHUTE_HUB_JWKS_ORIGIN: trapOrigin,
        ...(explicitOrigin ? { PARACHUTE_HUB_ORIGIN: hubOrigin } : {}),
      });

      const proc = Bun.spawn([PARACHUTE, "serve", "--listen", `127.0.0.1:${hubPort}`], {
        env: spawnEnv,
        stdout: "pipe",
        stderr: "pipe",
      });

      const stop = async () => {
        try {
          proc.kill("SIGTERM");
        } catch {}
        await Promise.race([proc.exited, Bun.sleep(5_000)]);
        try {
          proc.kill("SIGKILL");
        } catch {}
        trap.stop(true);
        rmSync(home, { recursive: true, force: true });
      };

      try {
        await waitForHealth(`${hubOrigin}/health`);
        await waitForHealth(`http://127.0.0.1:${vaultPort}/health`);

        // Mint a real hub JWT against the running hub (with explicit iss=hubOrigin so it matches even when
        // PARACHUTE_HUB_ORIGIN was not set on serve).
        const operatorToken = readFileSync(join(home, "operator.token"), "utf8").trim();
        const mintRes = await fetch(`${hubOrigin}/api/auth/mint-token`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${operatorToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            scope: "vault:garden:read",
            audience: "vault.garden",
            label: "inproc-test",
          }),
        });
        expect(mintRes.status).toBe(200);
        const minted = (await mintRes.json()) as { token: string; jti: string };
        expect(minted.token).toBeString();
        expect(minted.jti).toBeString();

        // Verify through the vault directly on its port.
        const notesBefore = await fetch(`http://127.0.0.1:${vaultPort}/vault/garden/api/notes`, {
          headers: { authorization: `Bearer ${minted.token}` },
        });
        expect(notesBefore.status, await notesBefore.clone().text()).toBe(200);
        expect(trapHits).toEqual([]);

        // Revoke the token via the hub API (triggers onTokensRevoked → resetRevocationCache).
        const revRes = await fetch(`${hubOrigin}/api/auth/revoke-token`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${operatorToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ jti: minted.jti }),
        });
        expect(revRes.status).toBe(200);

        // Immediately after revocation, the vault must re-read revocations in-process and reject with 401
        // WITHOUT touching the trap server.
        const notesAfter = await fetch(`http://127.0.0.1:${vaultPort}/vault/garden/api/notes`, {
          headers: { authorization: `Bearer ${minted.token}` },
        });
        expect(notesAfter.status).toBe(401);
        const errBody = (await notesAfter.json()) as { message: string };
        expect(errBody.message).toBe("token has been revoked");
        expect(trapHits).toEqual([]);
      } finally {
        await stop();
      }
    }, 45_000);
  }
});
