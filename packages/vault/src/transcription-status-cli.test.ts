/**
 * `transcription status` — that it reports the ACTIVE provider honestly.
 *
 * Found live: a box with a working whisper-cpp install (binary, model, and
 * ffmpeg all present, transcribing fine) was told
 *
 *   ⚠ provider is whisper-cpp but no runnable whisper-cpp install was found —
 *     transcription is offline until one is available
 *
 * The command predates whisper-cpp (vault#635) and never grew a branch for it,
 * so the `activeRunnable` disjunction simply omitted it and could only ever
 * evaluate false. A status command that reports working software as broken is
 * worse than no status command — it sends someone to re-install a 400 MB model
 * to fix nothing.
 *
 * The fix shares `buildTranscriptionSnapshot` with the admin SPA's page, so
 * these tests pin the property that actually prevents recurrence: the CLI and
 * the UI answer "is transcription working" from ONE implementation.
 */

import { describe, expect, test, afterEach } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, chmodSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";
import { buildTranscriptionSnapshot } from "./transcription-routes.ts";
import { DEFAULT_MODEL_ID, findModel } from "./transcription/models.ts";
import { setTranscriptionReadiness } from "./transcription-registry.ts";
import { route } from "./routing.ts";
import {
  discoverRunningVaultUrl,
  fetchLiveTranscriptionStatus,
  formatTranscriptionStatusLines,
} from "./transcription-status.ts";
import { TRANSCRIPTION_PROVIDERS } from "./transcription/select.ts";

describe("every provider the CLI can resolve is one status knows about", () => {
  test("the provider list has no member without a readiness story", () => {
    // The regression in one assertion: whisper-cpp was resolvable as the active
    // provider while nothing computed its readiness. Any future provider added
    // to TRANSCRIPTION_PROVIDERS has to be handled too.
    const handled = new Set([
      "local",
      "http",
      "off",
    ]);
    for (const p of TRANSCRIPTION_PROVIDERS) {
      expect(handled.has(p)).toBe(true);
    }
  });
});

describe("the snapshot is the single source of truth", () => {
  test("readiness comes back as a decidable boolean with a reason when false", () => {
    const snap = buildTranscriptionSnapshot({
      active: false,
      resolveBinaryImpl: () => undefined,
      resolveFfmpegImpl: () => undefined,
      existsImpl: () => false,
    });
    expect(typeof snap.ready).toBe("boolean");
    expect(snap.ready).toBe(false);
    // A false readiness must always carry something actionable, or the CLI has
    // nothing honest to print.
    expect(snap.reason).toBeTruthy();
    expect(snap.fix_command).toBeTruthy();
  });

  test("a fully-present whisper-cpp install reports ready, with paths to print", () => {
    const prev = process.env.TRANSCRIPTION_PROVIDER;
    process.env.TRANSCRIPTION_PROVIDER = "whisper-cpp";
    try {
      const snap = buildTranscriptionSnapshot({
        active: true,
        resolveBinaryImpl: () => "/opt/homebrew/bin/parakeet-cli",
        resolveFfmpegImpl: () => "/opt/homebrew/bin/ffmpeg",
        existsImpl: () => true,
      });
      expect(snap.provider).toBe("local");
      expect(snap.ready).toBe(true);
      expect(snap.reason).toBeNull();
      // These are exactly what the CLI prints — a ready snapshot must carry
      // them or the output degrades to "yes" with no evidence.
      expect(snap.binary.path).toBe("/opt/homebrew/bin/parakeet-cli");
      expect(snap.ffmpeg.path).toBe("/opt/homebrew/bin/ffmpeg");
      expect(snap.model?.installed).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.TRANSCRIPTION_PROVIDER;
      else process.env.TRANSCRIPTION_PROVIDER = prev;
    }
  });

  test("a missing binary still reports WHERE it looked — the launchd trap", () => {
    // What makes "NOT FOUND" actionable on macOS, where the binary is often
    // installed but invisible to a launchd-supervised vault.
    const snap = buildTranscriptionSnapshot({
      active: false,
      resolveBinaryImpl: () => undefined,
      resolveFfmpegImpl: () => "/usr/bin/ffmpeg",
      existsImpl: () => true,
    });
    expect(snap.binary.path).toBeNull();
    expect(snap.binary.searched.length).toBeGreaterThan(0);
  });
});

describe("what `transcription status` must not claim", () => {
  test("readiness never depends on the in-process worker registry", () => {
    // A one-shot CLI process has no transcription worker — `active` is
    // structurally false there. Keying the headline off it would print
    // "ready, but the worker isn't running yet" on every healthy box, which is
    // the same class of lie the command was just fixed for.
    const installed = {
      resolveBinaryImpl: () => "/opt/homebrew/bin/parakeet-cli",
      resolveFfmpegImpl: () => "/opt/homebrew/bin/ffmpeg",
      existsImpl: () => true,
    };
    const prev = process.env.TRANSCRIPTION_PROVIDER;
    process.env.TRANSCRIPTION_PROVIDER = "whisper-cpp";
    try {
      // `ready` is identical whether or not a worker happens to be live; only
      // `active` differs. The CLI reports the former.
      const withWorker = buildTranscriptionSnapshot({ ...installed, active: true });
      const without = buildTranscriptionSnapshot({ ...installed, active: false });
      expect(withWorker.ready).toBe(true);
      expect(without.ready).toBe(true);
      expect(without.active).toBe(false);
    } finally {
      if (prev === undefined) delete process.env.TRANSCRIPTION_PROVIDER;
      else process.env.TRANSCRIPTION_PROVIDER = prev;
    }
  });
});

/**
 * The command must report the CONFIG FILE, not its own process environment.
 *
 * Found live (UniOps, 2026-08-02): a box whose `.env` said `whisper-cpp` was
 * told `scribe-http` — the retired service — while `status` was the very tool
 * being used to diagnose why transcription was dead. Same class as the bug at
 * the top of this file: the daemon loads `~/.parachute/vault/.env` at boot
 * (`server.ts` → `loadEnvFile()`), a one-shot CLI process never did, and every
 * resolver underneath reads `process.env`.
 *
 * These spawn the real CLI because that is where the defect lived — the
 * resolvers were always correct when handed the right env; nothing but a
 * process boundary reproduces it. No in-test `Bun.serve` is involved, so
 * `Bun.spawnSync` is fine here (CLAUDE.md, "Subprocess tests + Bun.serve").
 *
 * Each case sets a value that DIFFERS from the fallback. A test using a value
 * the fallback happens to produce would pass without the fix — which is
 * precisely how this shipped: on an unconfigured box the default agrees with
 * the file, so the command looked right until someone changed something.
 */
describe("`transcription status` reads ~/.parachute/vault/.env", () => {
  const CLI = resolve(import.meta.dir, "cli.ts");
  const homes: string[] = [];

  afterEach(() => {
    for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
  });

  /** A temp PARACHUTE_HOME whose `vault/.env` holds exactly these lines. */
  function homeWithEnv(lines: string[]): string {
    const home = mkdtempSync(join(tmpdir(), "pv-transcription-env-"));
    homes.push(home);
    mkdirSync(join(home, "vault"), { recursive: true });
    writeFileSync(join(home, "vault", ".env"), `${lines.join("\n")}\n`);
    return home;
  }

  /** Run `transcription status` with the file's values ONLY on disk. */
  function status(home: string): string {
    // Strip the inherited values so the child cannot pass by reading the
    // parent's environment — the file is the only source in play.
    const env: Record<string, string | undefined> = { ...process.env, PARACHUTE_HOME: home };
    for (const k of [
      "TRANSCRIPTION_ENGINE",
      "TRANSCRIPTION_PROVIDER",
      "TRANSCRIPTION_MODEL",
      "TRANSCRIPTION_URL",
      "WHISPER_CPP_BIN_DIR",
      "SCRIBE_URL",
      "PARACHUTE_HUB_ORIGIN",
    ]) {
      delete env[k];
    }
    const proc = Bun.spawnSync({
      cmd: ["bun", CLI, "transcription", "status"],
      stdout: "pipe",
      stderr: "pipe",
      env,
    });
    return new TextDecoder().decode(proc.stdout);
  }

  test("the engine comes from the file, not the fallback default", () => {
    const out = status(homeWithEnv(["TRANSCRIPTION_PROVIDER=scribe-http", "SCRIBE_URL=http://127.0.0.1:1943"]));
    expect(out).toContain("http");
    expect(out).not.toContain("(local)");
  });

  test("the model comes from the file", () => {
    const out = status(homeWithEnv(["TRANSCRIPTION_PROVIDER=whisper-cpp", "TRANSCRIPTION_MODEL=whisper-tiny.en"]));
    expect(out).toContain("Whisper Tiny (English)");
    expect(out).not.toContain("Parakeet TDT 0.6b v3");
  });

  test("a binary-dir override in the file is honored — the false 'not found'", () => {
    // The sharpest symptom: an installed, working binary reported missing
    // because the `.env` override naming its directory never reached the
    // resolver. This is the `runnable: no` line UniOps flagged as suspect.
    const home = homeWithEnv([]);
    const bin = join(home, "fakebin");
    mkdirSync(bin, { recursive: true });
    const exe = join(bin, "parakeet-cli");
    writeFileSync(exe, "#!/bin/sh\nexit 0\n");
    chmodSync(exe, 0o755);
    writeFileSync(
      join(home, "vault", ".env"),
      `TRANSCRIPTION_PROVIDER=whisper-cpp\nWHISPER_CPP_BIN_DIR=${bin}\n`,
    );
    const out = status(home);
    expect(out).toContain(exe);
    expect(out).not.toContain("parakeet-cli   not found");
  });

  for (const removed of ["transcribe-cpp", "parakeet-mlx", "onnx-asr"]) {
    test(`transcription install --provider ${removed} fails cleanly naming supported providers`, () => {
      const home = homeWithEnv([]);
      const proc = Bun.spawnSync({
        cmd: ["bun", CLI, "transcription", "install", "--provider", removed],
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, PARACHUTE_HOME: home },
      });
      expect(proc.exitCode).toBe(1);
      const err = new TextDecoder().decode(proc.stderr);
      expect(err).toContain(removed);
      expect(err).toContain("removed");
      expect(err).toContain("local");
      expect(err).toContain("http");
    });
  }
});

describe("P1-8 — `transcription status` reflects running server's live state", () => {
  const CLI = resolve(import.meta.dir, "cli.ts");
  const homes: string[] = [];

  afterEach(() => {
    setTranscriptionReadiness(null);
    for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
  });

  test("discoverRunningVaultUrl checks run/ready.json, then services.json", () => {
    const home = mkdtempSync(join(tmpdir(), "pv-discover-"));
    homes.push(home);

    expect(discoverRunningVaultUrl({ env: {}, homeDir: home })).toBeUndefined();

    // services.json fallback
    writeFileSync(
      join(home, "services.json"),
      JSON.stringify({ services: [{ name: "parachute-vault", port: 1945 }] }),
    );
    expect(discoverRunningVaultUrl({ env: {}, homeDir: home })).toBe("http://127.0.0.1:1945");

    // A non-loopback origin is never followed (the request can carry VAULT_AUTH_TOKEN); the port is.
    writeFileSync(
      join(home, "services.json"),
      JSON.stringify({ services: [{ name: "parachute-vault", origin: "https://vault.example.com", port: 1945 }] }),
    );
    expect(discoverRunningVaultUrl({ env: {}, homeDir: home })).toBe("http://127.0.0.1:1945");

    // run/ready.json wins over services.json only with matching (pid, startTime).
    const readStart = (pid: number) => (pid === process.pid ? "st-self" : undefined);
    mkdirSync(join(home, "run"), { recursive: true });
    writeFileSync(
      join(home, "run", "ready.json"),
      JSON.stringify({ ready: true, pid: process.pid, startTime: "st-self", listen: "127.0.0.1:1939", vault_listen: "127.0.0.1:2940" }),
    );
    expect(discoverRunningVaultUrl({ env: {}, homeDir: home, readStartTimeImpl: readStart })).toBe("http://127.0.0.1:2940");

    // N2: missing, string, null, zero, negative, non-integer pid or missing startTime is rejected and falls through to services.json.
    for (const badRecord of [
      { ready: true, listen: "127.0.0.1:1939", vault_listen: "127.0.0.1:2940" },
      { ready: true, pid: process.pid, listen: "127.0.0.1:1939", vault_listen: "127.0.0.1:2940" },
      { ready: true, pid: String(process.pid), startTime: "st-self", vault_listen: "127.0.0.1:2940" },
      { ready: true, pid: null, startTime: "st-self", vault_listen: "127.0.0.1:2940" },
      { ready: true, pid: 0, startTime: "st-self", vault_listen: "127.0.0.1:2940" },
      { ready: true, pid: -1, startTime: "st-self", vault_listen: "127.0.0.1:2940" },
      { ready: true, pid: 1.5, startTime: "st-self", vault_listen: "127.0.0.1:2940" },
    ]) {
      writeFileSync(join(home, "run", "ready.json"), JSON.stringify(badRecord));
      expect(discoverRunningVaultUrl({ env: {}, homeDir: home, readStartTimeImpl: readStart })).toBe("http://127.0.0.1:1945");
    }

    // N1: vault_listen must be an exact loopback http origin with a port; wildcards, non-loopback, https, missing port, or userinfo are rejected.
    for (const badListen of [
      "http://example.com/private?x=",
      "http://example.com:2940/private?x=",
      "192.168.1.5:2940",
      "0.0.0.0:2940",
      "http://0.0.0.0:2940/private?x=1",
      "[::]:2940",
      "http://[::]:2940/private?x=1",
      "https://127.0.0.1:2940",
      "http://127.0.0.1",
      "http://127.0.0.1/health",
      "http://user:pass@127.0.0.1:2940",
      "http://127.0.0.1:2940@example.com",
      "http://127.0.0.1:0",
      "http://127.0.0.1:99999",
    ]) {
      writeFileSync(
        join(home, "run", "ready.json"),
        JSON.stringify({ ready: true, pid: process.pid, startTime: "st-self", vault_listen: badListen }),
      );
      expect(discoverRunningVaultUrl({ env: {}, homeDir: home, readStartTimeImpl: readStart })).toBe("http://127.0.0.1:1945");
    }

    // Exact recorded loopback addresses keep their hostname verbatim (no wildcard inference); path/query/hash are ignored.
    for (const [listen, expected] of [
      ["http://[::1]:2940/private?x=1", "http://[::1]:2940"],
      ["http://127.0.0.1:2940/private?x=1#frag", "http://127.0.0.1:2940"],
      ["127.0.0.1:2940/private?x=1", "http://127.0.0.1:2940"],
      ["http://localhost:2940/private?x=1", "http://localhost:2940"],
      ["http://127.0.0.1:80/private?x=1", "http://127.0.0.1:80"],
    ] as const) {
      writeFileSync(
        join(home, "run", "ready.json"),
        JSON.stringify({ ready: true, pid: process.pid, startTime: "st-self", vault_listen: listen }),
      );
      expect(discoverRunningVaultUrl({ env: {}, homeDir: home, readStartTimeImpl: readStart })).toBe(expected);
    }

    // A ready.json whose pid is gone (unclean stop) is skipped for services.json.
    const deadPid = Bun.spawnSync(["true"]).pid;
    writeFileSync(
      join(home, "run", "ready.json"),
      JSON.stringify({ ready: true, pid: deadPid, startTime: "st-dead", vault_listen: "127.0.0.1:2940" }),
    );
    expect(discoverRunningVaultUrl({ env: {}, homeDir: home, readStartTimeImpl: readStart })).toBe("http://127.0.0.1:1945");
    writeFileSync(
      join(home, "run", "ready.json"),
      JSON.stringify({ ready: true, pid: process.pid, startTime: "st-self", vault_listen: "127.0.0.1:2940" }),
    );

    // An embedded home is found only through a live ready.json with matching (pid, startTime) and exact loopback vault_listen.
    writeFileSync(join(home, "embedded.json"), "{}");
    rmSync(join(home, "run", "ready.json"));
    expect(discoverRunningVaultUrl({ env: {}, homeDir: home, readStartTimeImpl: readStart })).toBeUndefined();
    writeFileSync(
      join(home, "run", "ready.json"),
      JSON.stringify({ ready: true, pid: String(process.pid), startTime: "st-self", vault_listen: "127.0.0.1:2940" }),
    );
    expect(discoverRunningVaultUrl({ env: {}, homeDir: home, readStartTimeImpl: readStart })).toBeUndefined();
    writeFileSync(
      join(home, "run", "ready.json"),
      JSON.stringify({ ready: true, startTime: "st-self", vault_listen: "127.0.0.1:2940" }),
    );
    expect(discoverRunningVaultUrl({ env: {}, homeDir: home, readStartTimeImpl: readStart })).toBeUndefined();
    writeFileSync(
      join(home, "run", "ready.json"),
      JSON.stringify({ ready: true, pid: process.pid, startTime: "st-self", vault_listen: "http://example.com/private?x=" }),
    );
    expect(discoverRunningVaultUrl({ env: {}, homeDir: home, readStartTimeImpl: readStart })).toBeUndefined();
    rmSync(join(home, "embedded.json"));
    writeFileSync(
      join(home, "run", "ready.json"),
      JSON.stringify({ ready: true, pid: process.pid, startTime: "st-self", vault_listen: "127.0.0.1:2940" }),
    );

  });

  test("fetchLiveTranscriptionStatus sends VAULT_AUTH_TOKEN only to a loopback server with matching (pid, startTime)", async () => {
    const home = mkdtempSync(join(tmpdir(), "pv-auth-"));
    homes.push(home);
    mkdirSync(join(home, "run"), { recursive: true });
    const readStart = (pid: number) => (pid === process.pid ? "st-self" : undefined);
    const seen: Array<string | null> = [];
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      seen.push(new Headers(init.headers).get("authorization"));
      return Response.json({ status: "ok", transcription: { status: "ready", ready: true, active: true, provider: "local" } });
    }) as unknown as typeof fetch;
    const env = { VAULT_AUTH_TOKEN: "made-up-token" };

    // No ready.json / services.json pid: never sends bearer even on loopback.
    await fetchLiveTranscriptionStatus({ env, homeDir: home, vaultUrl: "http://127.0.0.1:2940", fetchImpl, readStartTimeImpl: readStart });
    expect(seen).toEqual([null]);

    // services.json without pid: never sends bearer.
    seen.length = 0;
    writeFileSync(
      join(home, "services.json"),
      JSON.stringify({ services: [{ name: "parachute-vault", port: 2940 }] }),
    );
    await fetchLiveTranscriptionStatus({ env, homeDir: home, fetchImpl, readStartTimeImpl: readStart });
    expect(seen).toEqual([null]);

    // services.json with mismatched startTime: never sends bearer.
    seen.length = 0;
    writeFileSync(
      join(home, "services.json"),
      JSON.stringify({ services: [{ name: "parachute-vault", port: 2940, pid: process.pid, startTime: "st-other" }] }),
    );
    await fetchLiveTranscriptionStatus({ env, homeDir: home, fetchImpl, readStartTimeImpl: readStart });
    expect(seen).toEqual([null]);

    // services.json with matching (pid, startTime): probes anonymously first, then sends bearer on loopback only.
    seen.length = 0;
    writeFileSync(
      join(home, "services.json"),
      JSON.stringify({ services: [{ name: "parachute-vault", port: 2940, pid: process.pid, startTime: "st-self" }] }),
    );
    await fetchLiveTranscriptionStatus({ env, homeDir: home, vaultUrl: "http://127.0.0.1:2940", fetchImpl, readStartTimeImpl: readStart });
    await fetchLiveTranscriptionStatus({ env, homeDir: home, vaultUrl: "http://192.168.1.5:2940", fetchImpl, readStartTimeImpl: readStart });
    expect(seen).toEqual([null, "Bearer made-up-token", null]);

    // ready.json with mismatched startTime: never discovered and never sends bearer.
    seen.length = 0;
    rmSync(join(home, "services.json"));
    writeFileSync(
      join(home, "run", "ready.json"),
      JSON.stringify({ ready: true, pid: process.pid, startTime: "st-other", listen: "127.0.0.1:1939", vault_listen: "127.0.0.1:2940" }),
    );
    await fetchLiveTranscriptionStatus({ env, homeDir: home, fetchImpl, readStartTimeImpl: readStart });
    expect(seen).toEqual([]);

    // ready.json with matching (pid, startTime): probes anonymously first, then sends bearer.
    seen.length = 0;
    writeFileSync(
      join(home, "run", "ready.json"),
      JSON.stringify({ ready: true, pid: process.pid, startTime: "st-self", listen: "127.0.0.1:1939", vault_listen: "127.0.0.1:2940" }),
    );
    await fetchLiveTranscriptionStatus({ env, homeDir: home, fetchImpl, readStartTimeImpl: readStart });
    expect(seen).toEqual([null, "Bearer made-up-token"]);
  });

  test("formatTranscriptionStatusLines surfaces live engine_broken even when local files look ready on disk", () => {
    const prev = process.env.TRANSCRIPTION_ENGINE;
    process.env.TRANSCRIPTION_ENGINE = "local";
    try {
      const diskReadySnap = buildTranscriptionSnapshot({
        active: false,
        resolveBinaryImpl: () => "/opt/homebrew/bin/parakeet-cli",
        resolveFfmpegImpl: () => "/opt/homebrew/bin/ffmpeg",
        existsImpl: () => true,
        readiness: null,
      });
      expect(diskReadySnap.ready).toBe(true);

      const lines = formatTranscriptionStatusLines({
        snap: diskReadySnap,
        live: {
          url: "http://127.0.0.1:1940",
          status: "engine_broken",
          ready: false,
          active: false,
          provider: "local",
          error_code: "engine_broken",
          reason: "parakeet-cli failed startup probe (exit 132): Illegal instruction — run `parachute setup transcription` to repair.",
          fix_command: "parachute setup transcription",
        },
      });
      const out = lines.join("\n");
      expect(out).toContain("BROKEN (local, engine_broken)");
      expect(out).toContain("live server: http://127.0.0.1:1940");
      expect(out).toContain("Illegal instruction");
      expect(out).toContain("parachute setup transcription");
      expect(out).not.toContain("Transcription: ready");
    } finally {
      if (prev === undefined) delete process.env.TRANSCRIPTION_ENGINE;
      else process.env.TRANSCRIPTION_ENGINE = prev;
    }
  });

  test("formatTranscriptionStatusLines trusts a live http engine even when this shell has no transcription URL", () => {
    const prev = process.env.TRANSCRIPTION_ENGINE;
    process.env.TRANSCRIPTION_ENGINE = "http";
    try {
      const snap = buildTranscriptionSnapshot({ active: false, readiness: null });
      const live = {
        url: "http://127.0.0.1:1940",
        status: "ready" as const,
        ready: true,
        active: true,
        provider: "http",
        error_code: null,
        reason: null,
        fix_command: null,
      };
      const out = formatTranscriptionStatusLines({ snap, live, httpUrl: undefined, httpHealth: null }).join("\n");
      expect(out).toContain("Transcription: ready (http) [live server: http://127.0.0.1:1940, active]");
      expect(out).not.toContain("NOT configured");
    } finally {
      if (prev === undefined) delete process.env.TRANSCRIPTION_ENGINE;
      else process.env.TRANSCRIPTION_ENGINE = prev;
    }
  });

  test("end-to-end CLI subprocess: queries running vault via run/ready.json and surfaces latched engine_broken (not fake 'ready')", async () => {
    const home = mkdtempSync(join(tmpdir(), "pv-live-status-"));
    homes.push(home);

    // Create a valid-looking script binary, ffmpeg, and model file on disk so a
    // disk-only check would falsely print "Transcription: ready (local)".
    const binDir = join(home, "fakebin");
    const modelDir = join(home, "transcription", "models");
    mkdirSync(binDir, { recursive: true });
    mkdirSync(modelDir, { recursive: true });
    mkdirSync(join(home, "vault"), { recursive: true });
    mkdirSync(join(home, "run"), { recursive: true });

    const binPath = join(binDir, "parakeet-cli");
    const ffmpegPath = join(binDir, "ffmpeg");
    writeFileSync(binPath, "#!/bin/sh\nexit 0\n");
    writeFileSync(ffmpegPath, "#!/bin/sh\nexit 0\n");
    chmodSync(binPath, 0o755);
    chmodSync(ffmpegPath, 0o755);
    const defaultModel = findModel(DEFAULT_MODEL_ID)!;
    writeFileSync(join(modelDir, defaultModel.filename), "fake-model");
    writeFileSync(
      join(home, "vault", ".env"),
      `TRANSCRIPTION_ENGINE=local\nWHISPER_CPP_BIN_DIR=${binDir}\n`,
    );

    // Run a lightweight server script at a real vault server entrypoint path with matching PARACHUTE_HOME
    // (real exact-argv ownership check via /proc/<pid> in the spawned CLI subprocess).
    const mockServerDir = join(home, "packages", "vault", "src");
    mkdirSync(mockServerDir, { recursive: true });
    const mockServerScript = join(mockServerDir, "server.ts");
    writeFileSync(
      mockServerScript,
      `
import { route } from ${JSON.stringify(resolve(import.meta.dir, "routing.ts"))};
import { setTranscriptionReadiness } from ${JSON.stringify(resolve(import.meta.dir, "transcription-registry.ts"))};
setTranscriptionReadiness({
  status: "engine_broken",
  provider: "local",
  reason: "parakeet-cli failed startup probe (exit 134): ggml assert failed — run \`parachute setup transcription\` to repair.",
  fixCommand: "parachute setup transcription",
});
const srv = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => route(req, new URL(req.url).pathname) });
console.log(String(srv.port));
`,
    );
    const srvProc = Bun.spawn(["bun", mockServerScript], {
      env: { ...process.env, PARACHUTE_HOME: home },
      stdout: "pipe",
      stderr: "pipe",
    });
    const srvPortText = await new Promise<string>((resolvePort) => {
      const reader = srvProc.stdout.getReader();
      reader.read().then(({ value }) => {
        reader.releaseLock();
        resolvePort(new TextDecoder().decode(value ?? new Uint8Array()).trim());
      });
    });
    const srvPort = Number(srvPortText);

    try {
      // Publish run/ready.json pointing at our live server process with matching (pid, startTime).
      const { readProcessStartTime } = await import("./fs-trust.ts");
      const startTime = readProcessStartTime(srvProc.pid);
      writeFileSync(
        join(home, "run", "ready.json"),
        JSON.stringify({
          ready: true,
          pid: srvProc.pid,
          startTime,
          listen: "127.0.0.1:1939",
          vault_listen: `127.0.0.1:${srvPort}`,
        }),
      );

      // Direct helper check too.
      const live = await fetchLiveTranscriptionStatus({ env: {}, homeDir: home });
      expect(live).not.toBeNull();
      expect(live!.status).toBe("engine_broken");
      // Anonymous: the state and the fix, not the reason (it can name paths and a crash's stderr).
      expect(live!.reason).toBeNull();
      expect(live!.fix_command).toBe("parachute setup transcription");

      // Spawn the real CLI asynchronously (so parent Bun.serve stays responsive).
      const env: Record<string, string | undefined> = { ...process.env, PARACHUTE_HOME: home };
      for (const k of [
        "TRANSCRIPTION_ENGINE",
        "TRANSCRIPTION_PROVIDER",
        "TRANSCRIPTION_MODEL",
        "TRANSCRIPTION_URL",
        "WHISPER_CPP_BIN_DIR",
        "SCRIBE_URL",
      ]) {
        delete env[k];
      }
      const proc = Bun.spawn({
        cmd: ["bun", CLI, "transcription", "status"],
        stdout: "pipe",
        stderr: "pipe",
        env,
      });
      const exitCode = await proc.exited;
      const out = await new Response(proc.stdout).text();

      expect(exitCode).toBe(0);
      expect(out).toContain("BROKEN (local, engine_broken)");
      expect(out).toContain("`parachute logs` has the reason");
      expect(out).toContain("fix:  parachute setup transcription");
      expect(out).toContain(`live server: http://127.0.0.1:${srvPort}`);
      expect(out).not.toContain("Transcription: ready");
    } finally {
      srvProc.kill("SIGTERM");
      await srvProc.exited;
    }

    // Once the server is stopped, the CLI falls back cleanly to the local file check.
    const envStopped: Record<string, string | undefined> = { ...process.env, PARACHUTE_HOME: home };
    for (const k of [
      "TRANSCRIPTION_ENGINE",
      "TRANSCRIPTION_PROVIDER",
      "TRANSCRIPTION_MODEL",
      "TRANSCRIPTION_URL",
      "WHISPER_CPP_BIN_DIR",
      "SCRIBE_URL",
    ]) {
      delete envStopped[k];
    }
    const procStopped = Bun.spawn({
      cmd: ["bun", CLI, "transcription", "status"],
      stdout: "pipe",
      stderr: "pipe",
      env: envStopped,
    });
    expect(await procStopped.exited).toBe(0);
    const outStopped = await new Response(procStopped.stdout).text();
    expect(outStopped).toContain("Transcription: ready (local)");
    expect(outStopped).not.toContain("live server:");
  });
});
