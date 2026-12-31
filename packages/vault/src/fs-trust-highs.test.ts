import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { readOperatorToken } from "./mcp-install.ts";
import { vaultPushCredential } from "./push-outbox.ts";
import {
  discoverRunningVaultUrl,
  fetchLiveTranscriptionStatus,
  formatTranscriptionStatusLines,
} from "./transcription-status.ts";
import {
  matchesProcessIdentity,
  parseExactLoopbackOrigin,
  parsePidRecord,
  parseProcStatStartTime,
  readProcessStartTime,
} from "./fs-trust.ts";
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

  test("R4 process identity helpers parse /proc/<pid>/stat field 22, pid records, and exact loopback origins", () => {
    // comm contains spaces and nested parentheses; field 22 is index 19 after ')'.
    const fakeStat = "42 (my (weird) proc) S 1 42 42 0 -1 4194304 100 0 0 0 1 2 0 0 20 0 1 0 987654321 1000 50";
    expect(parseProcStatStartTime(fakeStat)).toBe("987654321");
    expect(parseProcStatStartTime("42 (no-close S 1 2 3")).toBeUndefined();
    expect(parseProcStatStartTime("42 (short) S 1 2 3")).toBeUndefined();

    if (process.platform === "linux") {
      const selfRaw = readFileSync(`/proc/${process.pid}/stat`, "utf8");
      const selfStart = readProcessStartTime(process.pid);
      expect(selfStart).toMatch(/^\d+$/);
      expect(selfStart).toBe(parseProcStatStartTime(selfRaw));
    }

    expect(matchesProcessIdentity({ pid: 42, startTime: "100" }, () => "100")).toBe(true);
    expect(matchesProcessIdentity({ pid: 42, startTime: "100" }, () => "101")).toBe(false);
    expect(matchesProcessIdentity({ pid: 42 }, () => "100")).toBe(false);
    expect(matchesProcessIdentity({ pid: 42, startTime: "" }, () => "")).toBe(false);
    expect(matchesProcessIdentity({ pid: 42, startTime: "100" }, () => undefined)).toBe(false);
    expect(matchesProcessIdentity({ pid: 1, startTime: "100" }, () => "100")).toBe(false);

    expect(parsePidRecord("12345\n")).toEqual({ pid: 12345 });
    expect(parsePidRecord(JSON.stringify({ pid: 12345, startTime: "555" }))).toEqual({ pid: 12345, startTime: "555" });
    expect(parsePidRecord(JSON.stringify({ pid: 12345 }))).toEqual({ pid: 12345 });
    expect(parsePidRecord(JSON.stringify({ pid: 12345, startTime: 555 }))).toBeUndefined();
    expect(parsePidRecord(JSON.stringify({ pid: 12345, startTime: "" }))).toBeUndefined();
    expect(parsePidRecord("not-a-pid")).toBeUndefined();

    expect(parseExactLoopbackOrigin("127.0.0.1:2940")).toBe("http://127.0.0.1:2940");
    expect(parseExactLoopbackOrigin("http://127.0.0.2:2940/path?x=1")).toBe("http://127.0.0.2:2940");
    expect(parseExactLoopbackOrigin("[::1]:2940")).toBe("http://[::1]:2940");
    expect(parseExactLoopbackOrigin("http://[::1]:2940/health")).toBe("http://[::1]:2940");
    expect(parseExactLoopbackOrigin("http://localhost:2940/x")).toBe("http://localhost:2940");
    expect(parseExactLoopbackOrigin("http://127.0.0.1:80/x")).toBe("http://127.0.0.1:80");
    // No wildcard or non-loopback inference.
    expect(parseExactLoopbackOrigin("0.0.0.0:2940")).toBeNull();
    expect(parseExactLoopbackOrigin("[::]:2940")).toBeNull();
    expect(parseExactLoopbackOrigin("http://0.0.0.0:2940")).toBeNull();
    expect(parseExactLoopbackOrigin("http://[::]:2940")).toBeNull();
    expect(parseExactLoopbackOrigin("https://127.0.0.1:2940")).toBeNull();
    expect(parseExactLoopbackOrigin("http://user:pass@127.0.0.1:2940")).toBeNull();
    expect(parseExactLoopbackOrigin("http://127.0.0.1:2940@example.com")).toBeNull();
    expect(parseExactLoopbackOrigin("http://127.0.0.1")).toBeNull();
    expect(parseExactLoopbackOrigin("http://example.com:2940")).toBeNull();
  });

  test("#15 & R4 transcription-status trusts only matching (pid, startTime) on exact recorded loopback address and refuses symlinks/non-vault /health", async () => {
    const h = makeDir();
    const seenAuth: Array<string | null> = [];
    const fakeNonVault = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        seenAuth.push(req.headers.get("authorization"));
        return Response.json({ status: "ok", notAVault: true });
      },
    });
    const fakeVault = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        seenAuth.push(req.headers.get("authorization"));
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
    const selfStart = readProcessStartTime(process.pid) ?? "live-start";
    try {
      mkdirSync(join(h.dir, "run"), { recursive: true });
      const outsideReady = join(h.dir, "outside-ready.json");
      writeFileSync(outsideReady, JSON.stringify({ pid: process.pid, startTime: selfStart, vault_listen: `127.0.0.1:${fakeVault.port}` }));
      symlinkSync(outsideReady, join(h.dir, "run", "ready.json"));
      const outsideSvc = join(h.dir, "outside-services.json");
      writeFileSync(outsideSvc, JSON.stringify({ services: [{ name: "parachute-vault", port: fakeVault.port, pid: process.pid, startTime: selfStart }] }));
      symlinkSync(outsideSvc, join(h.dir, "services.json"));

      expect(discoverRunningVaultUrl({ env: {}, homeDir: h.dir })).toBeUndefined();

      // Legacy ready.json with no startTime is refused.
      rmSync(join(h.dir, "run", "ready.json"));
      rmSync(join(h.dir, "services.json"));
      writeFileSync(
        join(h.dir, "run", "ready.json"),
        JSON.stringify({ pid: process.pid, vault_listen: `127.0.0.1:${fakeVault.port}` }),
      );
      expect(discoverRunningVaultUrl({ env: {}, homeDir: h.dir })).toBeUndefined();

      // Mismatched startTime is refused.
      writeFileSync(
        join(h.dir, "run", "ready.json"),
        JSON.stringify({ pid: process.pid, startTime: "wrong-start", vault_listen: `127.0.0.1:${fakeVault.port}` }),
      );
      expect(discoverRunningVaultUrl({ env: {}, homeDir: h.dir })).toBeUndefined();

      // Wildcard vault_listen is refused (no wildcard / IPv6 inference).
      for (const wild of [`0.0.0.0:${fakeVault.port}`, `[::]:${fakeVault.port}`]) {
        writeFileSync(
          join(h.dir, "run", "ready.json"),
          JSON.stringify({ pid: process.pid, startTime: selfStart, vault_listen: wild }),
        );
        expect(discoverRunningVaultUrl({ env: {}, homeDir: h.dir })).toBeUndefined();
      }

      // Non-vault /health never receives bearer.
      seenAuth.length = 0;
      const nonVaultLive = await fetchLiveTranscriptionStatus({
        env: { VAULT_AUTH_TOKEN: "made-up-bearer" },
        homeDir: h.dir,
        vaultUrl: `http://127.0.0.1:${fakeNonVault.port}`,
      });
      expect(nonVaultLive).toBeNull();
      expect(seenAuth).toEqual([null]);

      // services.json without startTime never receives bearer.
      seenAuth.length = 0;
      rmSync(join(h.dir, "run", "ready.json"));
      writeFileSync(
        join(h.dir, "services.json"),
        JSON.stringify({ services: [{ name: "parachute-vault", port: fakeVault.port, pid: process.pid }] }),
      );
      await fetchLiveTranscriptionStatus({ env: { VAULT_AUTH_TOKEN: "secret-vault-token" }, homeDir: h.dir });
      expect(seenAuth).toEqual([null]);

      // services.json with mismatched startTime never receives bearer.
      seenAuth.length = 0;
      writeFileSync(
        join(h.dir, "services.json"),
        JSON.stringify({ services: [{ name: "parachute-vault", port: fakeVault.port, pid: process.pid, startTime: "wrong" }] }),
      );
      await fetchLiveTranscriptionStatus({ env: { VAULT_AUTH_TOKEN: "secret-vault-token" }, homeDir: h.dir });
      expect(seenAuth).toEqual([null]);

      // services.json with exact matching (pid, startTime) DOES receive bearer after anonymous /health probe.
      seenAuth.length = 0;
      writeFileSync(
        join(h.dir, "services.json"),
        JSON.stringify({ services: [{ name: "parachute-vault", port: fakeVault.port, pid: process.pid, startTime: selfStart }] }),
      );
      const liveSvc = await fetchLiveTranscriptionStatus({ env: { VAULT_AUTH_TOKEN: "secret-vault-token" }, homeDir: h.dir });
      expect(liveSvc?.reason).toBe("AUTHED");
      expect(seenAuth).toEqual([null, "Bearer secret-vault-token"]);

      // ready.json with exact matching (pid, startTime) DOES receive bearer on exact recorded address.
      seenAuth.length = 0;
      rmSync(join(h.dir, "services.json"));
      writeFileSync(
        join(h.dir, "run", "ready.json"),
        JSON.stringify({ ready: true, pid: process.pid, startTime: selfStart, vault_listen: `127.0.0.1:${fakeVault.port}` }),
      );
      const liveReady = await fetchLiveTranscriptionStatus({ env: { VAULT_AUTH_TOKEN: "secret-vault-token" }, homeDir: h.dir });
      expect(liveReady?.reason).toBe("AUTHED");
      expect(seenAuth).toEqual([null, "Bearer secret-vault-token"]);

      // Exact recorded address mismatch: ready.json recorded [::1]:port, override targets 127.0.0.1:port -> no bearer!
      const seenUrls: string[] = [];
      const mockFetch = (async (url: string, init: RequestInit) => {
        seenUrls.push(`${url} ${new Headers(init.headers).get("authorization") ?? "ANON"}`);
        return Response.json({
          status: "ok",
          embeddings: { enabled: false },
          transcription: { status: "ready", ready: true, active: true, provider: "local" },
        });
      }) as unknown as typeof fetch;
      writeFileSync(
        join(h.dir, "run", "ready.json"),
        JSON.stringify({ ready: true, pid: process.pid, startTime: selfStart, vault_listen: `[::1]:${fakeVault.port}` }),
      );
      await fetchLiveTranscriptionStatus({
        env: { VAULT_AUTH_TOKEN: "secret-vault-token" },
        homeDir: h.dir,
        vaultUrl: `http://127.0.0.1:${fakeVault.port}`,
        fetchImpl: mockFetch,
      });
      expect(seenUrls).toEqual([`http://127.0.0.1:${fakeVault.port}/health ANON`]);
    } finally {
      fakeNonVault.stop(true);
      fakeVault.stop(true);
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
      const startTime = readProcessStartTime(srvProc.pid);
      expect(startTime).toBeTruthy();
      writeFileSync(
        join(h.dir, "run", "ready.json"),
        JSON.stringify({
          ready: true,
          pid: srvProc.pid,
          startTime,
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
