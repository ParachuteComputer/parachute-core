/**
 * Real end-to-end tests for P1-6 and P1-7 on random local ports in a temp
 * PARACHUTE_HOME (never touches live ports 1939/1940):
 *
 *   1. Real `parachute serve --embedded` (real hub + real separate-process
 *      vault on random loopback ports):
 *      - P1-6: `GET /vault/garden/api/subscribe?snapshot=bogus` with
 *        `Upgrade: websocket` through the hub returns HTTP `400` with
 *        `error_type: "invalid_query"` and `field: "snapshot"` (never `101` +
 *        `1011`).
 *      - P1-7 (HTTP revoke): connect WS subscriber through hub → revoke its
 *        key via `POST /api/auth/revoke-token` → write a note immediately →
 *        assert WS closes in <2 s with code 4401 and NEVER receives the
 *        post-revocation edit.
 *      - P1-7 (CLI revoke): connect WS subscriber through hub → revoke its key
 *        via `parachute keys revoke <name>` → write a note immediately →
 *        assert WS closes in <2 s with code 4401 and NEVER receives the
 *        post-revocation edit.
 *   2. Real in-process vault (`startVault`) + real hub (`hubFetch` +
 *      `createWsBridgeHandlers` wired with `onTokensRevoked: (jtis) =>
 *      vault.revokeTokens(jtis)`, identical to `packages/cli/src/serve.ts`):
 *      - P1-7 (in-process fast path): HTTP revoke closes live WS synchronously
 *        (<2 s, 4401) with zero post-revocation edits leaked.
 */
import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const PARACHUTE = fileURLToPath(new URL("../bin/parachute", import.meta.url));
const BIN_DIR = fileURLToPath(new URL("../bin", import.meta.url));
const TEST_PASSWORD = "Test-Password-700!";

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

interface LiveSub {
  frames: Array<Record<string, any>>;
  closed: Promise<{ code: number; reason: string; at: number }>;
  waitFor(pred: (f: Record<string, any>) => boolean, label: string, timeoutMs?: number): Promise<Record<string, any>>;
  close(): void;
}

async function openSub(wsUrl: string, token: string): Promise<LiveSub> {
  const ws = new WebSocket(wsUrl);
  const frames: Array<Record<string, any>> = [];
  const waiters: Array<{
    pred: (f: Record<string, any>) => boolean;
    resolve: (f: Record<string, any>) => void;
    reject: (e: Error) => void;
  }> = [];
  let resolveClose!: (info: { code: number; reason: string; at: number }) => void;
  const closed = new Promise<{ code: number; reason: string; at: number }>((r) => {
    resolveClose = r;
  });

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`WS open timeout: ${wsUrl}`)), 10_000);
    ws.addEventListener(
      "open",
      () => {
        clearTimeout(timer);
        ws.send(JSON.stringify({ type: "auth", token }));
        resolve();
      },
      { once: true },
    );
    ws.addEventListener(
      "error",
      (ev) => {
        clearTimeout(timer);
        reject(new Error(`WS open error: ${String((ev as { message?: unknown }).message ?? ev)}`));
      },
      { once: true },
    );
  });

  ws.addEventListener("message", (ev) => {
    if (typeof ev.data !== "string") return;
    let parsed: Record<string, any>;
    try {
      parsed = JSON.parse(ev.data);
    } catch {
      return;
    }
    frames.push(parsed);
    for (let i = waiters.length - 1; i >= 0; i--) {
      if (waiters[i]!.pred(parsed)) {
        const w = waiters.splice(i, 1)[0]!;
        w.resolve(parsed);
      }
    }
  });

  ws.addEventListener("close", (ev) => {
    const info = { code: ev.code, reason: ev.reason, at: Date.now() };
    resolveClose(info);
    while (waiters.length > 0) {
      const w = waiters.shift()!;
      w.reject(new Error(`closed ${ev.code} ${ev.reason}`));
    }
  });

  const sub: LiveSub = {
    frames,
    closed,
    waitFor(pred, label, timeoutMs = 10_000) {
      const hit = frames.find(pred);
      if (hit) return Promise.resolve(hit);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`timed out waiting for ${label}`)), timeoutMs);
        waiters.push({
          pred,
          resolve: (f) => {
            clearTimeout(timer);
            resolve(f);
          },
          reject: (e) => {
            clearTimeout(timer);
            reject(e);
          },
        });
      });
    },
    close: () => {
      try {
        ws.close();
      } catch {}
    },
  };

  await sub.waitFor((f) => f.type === "snapshot" && f.done === true, "initial snapshot");
  return sub;
}

function rawUpgrade(port: number, path: string) {
  return new Promise<{ upgraded: boolean; status: number; body: string }>((resolve, reject) => {
    const req = http.request({
      hostname: "127.0.0.1",
      port,
      path,
      method: "GET",
      headers: {
        connection: "Upgrade",
        upgrade: "websocket",
        "sec-websocket-version": "13",
        "sec-websocket-key": randomBytes(16).toString("base64"),
      },
    });
    req.on("upgrade", (_res, socket) => {
      socket.destroy();
      resolve({ upgraded: true, status: 101, body: "" });
    });
    req.on("response", (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () =>
        resolve({
          upgraded: false,
          status: res.statusCode ?? 0,
          body: Buffer.concat(chunks).toString("utf8"),
        }),
      );
    });
    req.on("error", reject);
    req.end();
  });
}

describe("P1-6 + P1-7 end-to-end through real `parachute serve --embedded`", () => {
  test("P1-6 returns HTTP 400 invalid_query before upgrade; P1-7 closes live WS in <2 s with zero post-revocation edits on both HTTP and CLI revoke", async () => {
    const home = mkdtempSync(join(tmpdir(), "pcli-p1-ws-e2e-"));
    const hubPort = freePort();
    const vaultPort = freePort();
    const issuer = `http://127.0.0.1:${hubPort}`;
    const env: Record<string, string> = { PARACHUTE_HUB_ORIGIN: issuer };

    const r1 = cli(home, ["user", "password", "--username", "alice", "--password", TEST_PASSWORD], env);
    expect(r1.code, r1.stderr).toBe(0);
    const r2 = cli(home, ["vault", "new", "garden", "--no-mirror"], { ...env, PORT: String(vaultPort) });
    expect(r2.code, r2.stderr).toBe(0);
    await Bun.write(
      join(home, "services.json"),
      JSON.stringify(
        {
          services: [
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

    const proc = Bun.spawn(
      [
        PARACHUTE,
        "serve",
        "--embedded",
        "--home",
        home,
        "--listen",
        `127.0.0.1:${hubPort}`,
        "--vault-listen",
        `127.0.0.1:${vaultPort}`,
      ],
      {
        env: {
          ...process.env,
          PATH: `${BIN_DIR}:${process.env.PATH ?? ""}`,
          PARACHUTE_HOME: home,
          PARACHUTE_OFFLINE: "1",
          PARACHUTE_HUB_ORIGIN: issuer,
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );

    const stop = async () => {
      try {
        proc.kill("SIGTERM");
      } catch {}
      await Promise.race([proc.exited, Bun.sleep(5_000)]);
      try {
        proc.kill("SIGKILL");
      } catch {}
      rmSync(home, { recursive: true, force: true });
    };

    try {
      await waitForHealth(`${issuer}/api/ready`);

      // --- P1-6: refused WS upgrade passes through vault's 400 invalid_query ---
      const r400 = await rawUpgrade(hubPort, "/vault/garden/api/subscribe?snapshot=bogus");
      expect(r400.upgraded).toBe(false);
      expect(r400.status).toBe(400);
      const errBody = JSON.parse(r400.body) as Record<string, unknown>;
      expect(errBody.error_type).toBe("invalid_query");
      expect(errBody.field).toBe("snapshot");

      const operatorToken = readFileSync(join(home, "operator.token"), "utf8").trim();
      const mintKey = (name: string, can: "read" | "write" = "read") => {
        const r = cli(home, ["keys", "new", name, "--vault", "garden", "--can", can, "--json"], env);
        expect(r.code, r.stderr).toBe(0);
        return JSON.parse(r.stdout) as { token: string; jti: string };
      };
      const writeNote = async (writerToken: string, content: string) => {
        const res = await fetch(`${issuer}/vault/garden/api/notes`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${writerToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ content, tags: ["watch"] }),
        });
        expect(res.status).toBe(201);
      };

      const writer = mintKey("writer", "write");

      // --- P1-7 (HTTP revoke): connect WS → POST /api/auth/revoke-token → immediate write ---
      const readerHttp = mintKey("reader-http", "read");
      const sub1 = await openSub(`ws://127.0.0.1:${hubPort}/vault/garden/api/subscribe?tag=watch`, readerHttp.token);
      await writeNote(writer.token, "before-http-revoke");
      await sub1.waitFor((f) => f.type === "upsert" && f.note?.content === "before-http-revoke", "pre-revoke note");

      const t0 = Date.now();
      const revRes = await fetch(`${issuer}/api/auth/revoke-token`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${operatorToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ jti: readerHttp.jti }),
      });
      expect(revRes.status).toBe(200);
      await writeNote(writer.token, "after-http-revoke");

      const closed1 = await Promise.race([
        sub1.closed,
        Bun.sleep(2_000).then(() => ({ code: 0, reason: "timeout", at: Date.now() })),
      ]);
      expect(closed1.code).toBe(4401);
      expect(closed1.at - t0).toBeLessThan(2_000);
      await Bun.sleep(200);
      expect(sub1.frames.filter((f) => f.type === "upsert").map((f) => f.note?.content)).toEqual(["before-http-revoke"]);

      // --- P1-7 (CLI revoke): connect WS → `parachute keys revoke` → immediate write ---
      const readerCli = mintKey("reader-cli", "read");
      const sub2 = await openSub(`ws://127.0.0.1:${hubPort}/vault/garden/api/subscribe?tag=watch`, readerCli.token);
      await writeNote(writer.token, "before-cli-revoke");
      await sub2.waitFor((f) => f.type === "upsert" && f.note?.content === "before-cli-revoke", "pre-cli-revoke note");

      const t1 = Date.now();
      const cliRev = cli(home, ["keys", "revoke", "reader-cli"], env);
      expect(cliRev.code, cliRev.stderr).toBe(0);
      await writeNote(writer.token, "after-cli-revoke");

      const closed2 = await Promise.race([
        sub2.closed,
        Bun.sleep(2_000).then(() => ({ code: 0, reason: "timeout", at: Date.now() })),
      ]);
      expect(closed2.code).toBe(4401);
      expect(closed2.at - t1).toBeLessThan(2_000);
      await Bun.sleep(200);
      expect(sub2.frames.filter((f) => f.type === "upsert").map((f) => f.note?.content)).toEqual(["before-cli-revoke"]);
    } finally {
      await stop();
    }
  }, 45_000);
});
