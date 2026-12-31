import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { readOperatorToken } from "./mcp-install.ts";
import { vaultPushCredential } from "./push-outbox.ts";
import { discoverRunningVaultUrl, fetchLiveTranscriptionStatus } from "./transcription-status.ts";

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
});
