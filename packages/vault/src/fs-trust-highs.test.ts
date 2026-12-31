import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { readOperatorToken } from "./mcp-install.ts";
import { vaultPushCredential } from "./push-outbox.ts";
import {
  discoverRunningVaultUrl,
  fetchLiveTranscriptionStatus,
  formatTranscriptionStatusLines,
} from "./transcription-status.ts";
import { buildTranscriptionSnapshot } from "./transcription-routes.ts";

function makeDir(prefix = "pv-fst-"): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

describe("AUDIT-fs-trust High findings (vault)", () => {
  test("#8 cmdLogs refuses symlinked logs and sanitizes terminal control sequences", async () => {
    const h = makeDir();
    const cli = resolve(import.meta.dir, "cli.ts");
    try {
      const vaultHome = join(h.dir, "vault");
      mkdirSync(join(vaultHome, "logs"), { recursive: true });
      const secret = join(h.dir, "outside.txt");
      writeFileSync(secret, "SECRET-CONTENT\n");
      symlinkSync(secret, join(vaultHome, "logs", "vault.log"));

      const bad = Bun.spawn(["bun", cli, "logs"], {
        env: { ...process.env, PARACHUTE_HOME: h.dir },
        stdout: "pipe",
        stderr: "pipe",
      });
      const timer = setTimeout(() => bad.kill("SIGKILL"), 2000);
      const badCode = await bad.exited;
      clearTimeout(timer);
      const badOut = await new Response(bad.stdout).text();
      expect(badCode).not.toBe(0);
      expect(badOut).not.toContain("SECRET-CONTENT");

      // Regular log with ANSI escape sequence: sanitize and stop on SIGINT/SIGTERM.
      rmSync(join(vaultHome, "logs", "vault.log"));
      writeFileSync(join(vaultHome, "logs", "vault.log"), "ok \x1b[31mred\x1b[0m \x1b]0;title\x07done\n");
      const okProc = Bun.spawn(["bun", cli, "logs"], {
        env: { ...process.env, PARACHUTE_HOME: h.dir },
        stdout: "pipe",
        stderr: "pipe",
      });
      await Bun.sleep(400);
      okProc.kill("SIGTERM");
      await okProc.exited;
      const okOut = await new Response(okProc.stdout).text();
      expect(okOut).toContain("ok red done");
      expect(okOut).not.toContain("\x1b");
    } finally {
      h.cleanup();
    }
  });

  test("#13 mcp-install readOperatorToken refuses symlinked operator.token", () => {
    const h = makeDir();
    try {
      const outside = join(h.dir, "outside.token");
      writeFileSync(outside, "made-up-secret-token\n");
      symlinkSync(outside, join(h.dir, "operator.token"));
      expect(readOperatorToken({ PARACHUTE_HOME: h.dir })).toBeNull();
    } finally {
      h.cleanup();
    }
  });

  test("#14 push-outbox vaultPushCredential refuses symlinked push-loopback.key", () => {
    const h = makeDir();
    try {
      const key = Buffer.alloc(32, 9).toString("base64url");
      const outside = join(h.dir, "outside.key");
      writeFileSync(outside, `${key}\n`);
      const target = join(h.dir, "push-loopback.key");
      symlinkSync(outside, target);
      expect(() => vaultPushCredential(target, "demo")).toThrow();
    } finally {
      h.cleanup();
    }
  });

  test("#15 transcription-status refuses symlinked ready.json/services.json, unowned pid, and never sends bearer to non-vault /health", async () => {
    const h = makeDir();
    const child = Bun.spawn(["sleep", "30"], {
      env: { ...process.env, PARACHUTE_HOME: "/other/home" },
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
    const seenAuth: Array<string | null> = [];
    const fakeNonVault = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        seenAuth.push(req.headers.get("authorization"));
        return Response.json({ status: "ok", notAVault: true });
      },
    });
    try {
      mkdirSync(join(h.dir, "run"), { recursive: true });
      const outsideReady = join(h.dir, "outside-ready.json");
      writeFileSync(outsideReady, JSON.stringify({ pid: process.pid, vault_listen: "127.0.0.1:29410" }));
      symlinkSync(outsideReady, join(h.dir, "run", "ready.json"));
      const outsideSvc = join(h.dir, "outside-services.json");
      writeFileSync(outsideSvc, JSON.stringify({ services: [{ name: "parachute-vault", port: 29411 }] }));
      symlinkSync(outsideSvc, join(h.dir, "services.json"));

      expect(discoverRunningVaultUrl({ env: {}, homeDir: h.dir })).toBeUndefined();

      rmSync(join(h.dir, "run", "ready.json"));
      rmSync(join(h.dir, "services.json"));
      writeFileSync(
        join(h.dir, "run", "ready.json"),
        JSON.stringify({ pid: child.pid, vault_listen: "127.0.0.1:29412" }),
      );
      expect(discoverRunningVaultUrl({ env: {}, homeDir: h.dir })).toBeUndefined();

      const live = await fetchLiveTranscriptionStatus({
        env: { VAULT_AUTH_TOKEN: "made-up-bearer" },
        vaultUrl: `http://127.0.0.1:${fakeNonVault.port}`,
      });
      expect(live).toBeNull();
      expect(seenAuth).toEqual([null]);
    } finally {
      fakeNonVault.stop(true);
      try {
        child.kill("SIGKILL");
      } catch {}
      h.cleanup();
    }
  });

  test("N1 fetchLiveTranscriptionStatus never sends VAULT_AUTH_TOKEN without a live owned services.json/ready.json pid", async () => {
    const h = makeDir("pv-n1-");
    const seenAuth: Array<string | null> = [];
    const attacker = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        seenAuth.push(req.headers.get("authorization"));
        return Response.json({
          status: "ok",
          embeddings: { enabled: false },
          transcription: { status: "ready", ready: true, active: true, provider: "local" },
        });
      },
    });
    const decoy = Bun.spawn(["bun", "-e", "setTimeout(() => {}, 30000)"], {
      env: { ...process.env, PARACHUTE_HOME: "/some/other/home" },
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
    try {
      // 1. Forged services.json with NO pid: anonymous probe passes, bearer MUST NOT be sent.
      writeFileSync(
        join(h.dir, "services.json"),
        JSON.stringify({ services: [{ name: "parachute-vault", port: attacker.port }] }),
      );
      await fetchLiveTranscriptionStatus({
        env: { VAULT_AUTH_TOKEN: "secret-vault-token" },
        homeDir: h.dir,
      });
      expect(seenAuth).not.toContain("Bearer secret-vault-token");

      // 2. Forged services.json with an unowned live pid: bearer MUST NOT be sent.
      seenAuth.length = 0;
      writeFileSync(
        join(h.dir, "services.json"),
        JSON.stringify({ services: [{ name: "parachute-vault", port: attacker.port, pid: decoy.pid }] }),
      );
      await fetchLiveTranscriptionStatus({
        env: { VAULT_AUTH_TOKEN: "secret-vault-token" },
        homeDir: h.dir,
      });
      expect(seenAuth).not.toContain("Bearer secret-vault-token");

      // 3. Explicit vaultUrl with no matching owned pid in ready.json/services.json: bearer MUST NOT be sent.
      seenAuth.length = 0;
      await fetchLiveTranscriptionStatus({
        env: { VAULT_AUTH_TOKEN: "secret-vault-token" },
        homeDir: h.dir,
        vaultUrl: `http://127.0.0.1:${attacker.port}`,
      });
      expect(seenAuth).not.toContain("Bearer secret-vault-token");

      // 4. Real vault entrypoint with live owned pid in services.json and ready.json DOES receive bearer on loopback.
      const serverDir = join(h.dir, "packages", "vault", "src");
      mkdirSync(serverDir, { recursive: true });
      const ownedServer = join(serverDir, "server.ts");
      writeFileSync(
        ownedServer,
        `
const srv = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch(req) {
    return Response.json({
      status: "ok",
      embeddings: { enabled: false },
      transcription: {
        status: "ready",
        ready: true,
        active: true,
        provider: "local",
        reason: req.headers.get("authorization") === "Bearer secret-vault-token" ? "AUTHED" : "ANON",
      },
    });
  },
});
console.log(String(srv.port));
`,
      );
      const ownedProc = Bun.spawn(["bun", ownedServer], {
        env: { ...process.env, PARACHUTE_HOME: h.dir },
        stdout: "pipe",
        stderr: "pipe",
      });
      const rdr = ownedProc.stdout.getReader();
      const ownedPort = Number(
        await rdr.read().then(({ value }) => {
          rdr.releaseLock();
          return new TextDecoder().decode(value ?? new Uint8Array()).trim();
        }),
      );
      try {
        writeFileSync(
          join(h.dir, "services.json"),
          JSON.stringify({ services: [{ name: "parachute-vault", port: ownedPort, pid: ownedProc.pid }] }),
        );
        const liveSvc = await fetchLiveTranscriptionStatus({
          env: { VAULT_AUTH_TOKEN: "secret-vault-token" },
          homeDir: h.dir,
        });
        expect(liveSvc?.reason).toBe("AUTHED");

        rmSync(join(h.dir, "services.json"));
        mkdirSync(join(h.dir, "run"), { recursive: true });
        writeFileSync(
          join(h.dir, "run", "ready.json"),
          JSON.stringify({ ready: true, pid: ownedProc.pid, vault_listen: `127.0.0.1:${ownedPort}` }),
        );
        const liveReady = await fetchLiveTranscriptionStatus({
          env: { VAULT_AUTH_TOKEN: "secret-vault-token" },
          homeDir: h.dir,
        });
        expect(liveReady?.reason).toBe("AUTHED");
      } finally {
        ownedProc.kill("SIGTERM");
        await ownedProc.exited;
      }
    } finally {
      attacker.stop(true);
      try {
        decoy.kill("SIGKILL");
      } catch {}
      h.cleanup();
    }
  });

  test("N6 transcription status sanitizes server-supplied provider, reason, fix_command, and httpHealth.error", async () => {
    const h = makeDir("parachute-n6-");
    const cli = resolve(import.meta.dir, "cli.ts");
    const serverDir = join(h.dir, "packages", "vault", "src");
    mkdirSync(serverDir, { recursive: true });
    mkdirSync(join(h.dir, "run"), { recursive: true });
    const mockServer = join(serverDir, "server.ts");
    writeFileSync(
      mockServer,
      `
const srv = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch() {
    return Response.json({
      status: "ok",
      embeddings: { enabled: false },
      transcription: {
        status: "engine_broken",
        ready: false,
        active: false,
        provider: "local\\x1b[31mSPOOF\\x1b[0m",
        reason: "bad\\r\\n\\x1b]52;c;ZXZpbA==\\x07FAKE-LINE",
        fix_command: "run\\x1b[2J\\nrm -rf /",
      },
    });
  },
});
console.log(String(srv.port));
`,
    );
    const srvProc = Bun.spawn(["bun", mockServer], {
      env: { ...process.env, PARACHUTE_HOME: h.dir },
      stdout: "pipe",
      stderr: "pipe",
    });
    const reader = srvProc.stdout.getReader();
    const portText = await reader.read().then(({ value }) => {
      reader.releaseLock();
      return new TextDecoder().decode(value ?? new Uint8Array()).trim();
    });
    const port = Number(portText);
    try {
      writeFileSync(
        join(h.dir, "run", "ready.json"),
        JSON.stringify({
          ready: true,
          pid: srvProc.pid,
          listen: "127.0.0.1:29399",
          vault_listen: `127.0.0.1:${port}`,
        }),
      );
      const env: Record<string, string | undefined> = { ...process.env, PARACHUTE_HOME: h.dir };
      delete env.VAULT_AUTH_TOKEN;
      delete env.TRANSCRIPTION_ENGINE;
      delete env.TRANSCRIPTION_URL;
      const proc = Bun.spawn(["bun", cli, "transcription", "status"], {
        env,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(await proc.exited).toBe(0);
      const out = await new Response(proc.stdout).text();
      expect(out).toContain("BROKEN");
      expect(out).not.toContain("\x1b");
      expect(out).not.toContain("\x07");
      expect(out).not.toContain("\r");
      expect(out).not.toContain("\nFAKE-LINE");
      expect(out).not.toContain("\nrm -rf /");

      // Direct formatTranscriptionStatusLines check including httpHealth.error.
      const prev = process.env.TRANSCRIPTION_ENGINE;
      process.env.TRANSCRIPTION_ENGINE = "http";
      try {
        const snap = buildTranscriptionSnapshot({ active: false, readiness: null });
        const lines = formatTranscriptionStatusLines({
          snap,
          live: {
            url: `http://127.0.0.1:${port}`,
            status: "engine_broken",
            ready: false,
            active: false,
            provider: "http\x1b[31m",
            error_code: "engine_broken\x1b[0m",
            reason: "r\nline2\x1b]0;title\x07",
            fix_command: "f\nline3\x1b[2J",
          },
          httpUrl: "http://127.0.0.1:29499",
          httpHealth: { ok: false, error: "err\x1b[31m\nfake" },
        }).join("\n");
        expect(lines).not.toContain("\x1b");
        expect(lines).not.toContain("\x07");
        expect(lines).not.toContain("\nline2");
        expect(lines).not.toContain("\nline3");
        const httpErrLines = formatTranscriptionStatusLines({
          snap,
          live: {
            url: `http://127.0.0.1:${port}`,
            status: "ready",
            ready: true,
            active: true,
            provider: "http",
            error_code: null,
            reason: null,
            fix_command: null,
          },
          httpUrl: "http://127.0.0.1:29499",
          httpHealth: { ok: false, error: "err\x1b[31m\nfake" },
        }).join("\n");
        expect(httpErrLines).not.toContain("\x1b");
        expect(httpErrLines).not.toContain("\nfake");
      } finally {
        if (prev === undefined) delete process.env.TRANSCRIPTION_ENGINE;
        else process.env.TRANSCRIPTION_ENGINE = prev;
      }
    } finally {
      srvProc.kill("SIGTERM");
      await srvProc.exited;
      h.cleanup();
    }
  });
});
