import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { unwireScribeAuth } from "@openparachute/hub/src/auto-wire.ts";
import { parseEnvFile } from "@openparachute/hub/src/env-file.ts";
import { resolveTranscriptionEngine } from "@openparachute/vault/src/transcription/select.ts";
import { migrateScribeRowToHttpEngine } from "./scribe-migration.ts";

let home = "";
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "scribe-mig-"));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const envPath = () => join(home, "vault", ".env");
const vaultEnv = () => parseEnvFile(envPath()).values;
const SCRIBE_ROW = { name: "parachute-scribe", port: 1943, paths: ["/scribe"], health: "/health", version: "0.5.0" };

function writeServices(services: unknown[]): void {
  writeFileSync(join(home, "services.json"), JSON.stringify({ services }, null, 2));
}

function writeVaultEnv(lines: string[]): void {
  mkdirSync(join(home, "vault"), { recursive: true });
  writeFileSync(envPath(), `${lines.join("\n")}\n`);
}

describe("migrateScribeRowToHttpEngine", () => {
  test("no services.json or no scribe row → no-op, writes nothing", () => {
    expect(migrateScribeRowToHttpEngine(home)).toEqual({ migrated: false, reason: "no-scribe-row" });
    writeServices([{ name: "parachute-vault", port: 1940, paths: ["/vault/default"], health: "/health", version: "0.9.0" }]);
    expect(migrateScribeRowToHttpEngine(home)).toEqual({ migrated: false, reason: "no-scribe-row" });
    expect(existsSync(envPath())).toBe(false);
    expect(existsSync(join(home, "parachute.yaml"))).toBe(false);
  });

  test("a scribe box gets engine http + url + token in vault/.env, and a second run is a byte-identical no-op", () => {
    writeServices([SCRIBE_ROW]);
    writeVaultEnv(["# mine", "SCRIBE_URL=http://127.0.0.1:1943", "SCRIBE_AUTH_TOKEN=tok-123", "OTHER=1"]);
    chmodSync(envPath(), 0o600);
    const env: NodeJS.ProcessEnv = {};
    const logs: string[] = [];

    const first = migrateScribeRowToHttpEngine(home, { env, log: (l) => logs.push(l) });
    expect(first).toEqual({
      migrated: true,
      url: "http://127.0.0.1:1943",
      written: ["TRANSCRIPTION_ENGINE", "TRANSCRIPTION_URL", "TRANSCRIPTION_TOKEN"],
    });
    expect(vaultEnv()).toMatchObject({
      TRANSCRIPTION_ENGINE: "http",
      TRANSCRIPTION_URL: "http://127.0.0.1:1943",
      TRANSCRIPTION_TOKEN: "tok-123",
      SCRIBE_URL: "http://127.0.0.1:1943",
      OTHER: "1",
    });
    expect(readFileSync(envPath(), "utf8")).toContain("# mine");
    expect(statSync(envPath()).mode & 0o777).toBe(0o600); // it holds tokens
    expect(env.TRANSCRIPTION_ENGINE).toBe("http");
    expect(env.TRANSCRIPTION_URL).toBe("http://127.0.0.1:1943");
    expect(env.TRANSCRIPTION_TOKEN).toBeUndefined(); // the secret stays in vault/.env, out of the hub's env
    expect(logs.join("\n")).toContain("migrated the parachute-scribe row");
    expect(existsSync(join(home, "parachute.yaml"))).toBe(false);

    const before = readFileSync(envPath(), "utf8");
    expect(migrateScribeRowToHttpEngine(home, { env })).toEqual({ migrated: false, reason: "already-configured" });
    expect(readFileSync(envPath(), "utf8")).toBe(before);
  });

  test("uses SCRIBE_URL from vault/.env, else the row origin, over the loopback port", () => {
    writeServices([{ ...SCRIBE_ROW, origin: "https://scribe.origin.test/" }]);
    expect(migrateScribeRowToHttpEngine(home).url).toBe("https://scribe.origin.test");

    writeVaultEnv(["SCRIBE_URL=http://10.0.0.5:8080/"]);
    expect(migrateScribeRowToHttpEngine(home).url).toBe("http://10.0.0.5:8080");
  });

  test("never overrides an engine the operator chose (vault/.env, or parachute.yaml via the env)", () => {
    writeServices([SCRIBE_ROW]);
    writeVaultEnv(["TRANSCRIPTION_PROVIDER=whisper-cpp"]);
    const before = readFileSync(envPath(), "utf8");
    expect(migrateScribeRowToHttpEngine(home)).toEqual({ migrated: false, reason: "explicit-engine" });
    writeVaultEnv(["TRANSCRIPTION_ENGINE=off"]);
    expect(migrateScribeRowToHttpEngine(home)).toEqual({ migrated: false, reason: "explicit-engine" });

    writeVaultEnv(["X=1"]);
    expect(migrateScribeRowToHttpEngine(home, { env: { TRANSCRIPTION_ENGINE: "local" } })).toEqual({
      migrated: false,
      reason: "explicit-engine",
    });
    expect(readFileSync(envPath(), "utf8")).toBe("X=1\n");
    expect(before).toBe("TRANSCRIPTION_PROVIDER=whisper-cpp\n");
  });

  test("`uninstall scribe` (unwireScribeAuth) takes back what the migration wrote, and only that", () => {
    writeServices([SCRIBE_ROW]);
    writeVaultEnv([
      "SCRIBE_URL=http://127.0.0.1:1943",
      "SCRIBE_AUTH_TOKEN=tok-123",
      "TRANSCRIPTION_PROVIDER=scribe-http",
      "TRANSCRIPTION_MODEL=m1",
    ]);
    expect(migrateScribeRowToHttpEngine(home).migrated).toBe(true);

    const res = unwireScribeAuth({ configDir: home, scribeUrls: ["http://127.0.0.1:1943"] });
    expect(res.removed.sort()).toEqual([
      "SCRIBE_AUTH_TOKEN",
      "SCRIBE_URL",
      "TRANSCRIPTION_ENGINE",
      "TRANSCRIPTION_PROVIDER",
      "TRANSCRIPTION_TOKEN",
      "TRANSCRIPTION_URL",
    ]);
    expect(vaultEnv()).toEqual({ TRANSCRIPTION_MODEL: "m1" });
  });

  test("an http engine the operator pointed elsewhere survives `uninstall scribe`", () => {
    writeVaultEnv([
      "SCRIBE_URL=http://127.0.0.1:1943",
      "TRANSCRIPTION_ENGINE=http",
      "TRANSCRIPTION_URL=https://asr.example.test",
      "TRANSCRIPTION_TOKEN=other",
    ]);
    unwireScribeAuth({ configDir: home, scribeUrls: ["http://127.0.0.1:1943"] });
    expect(vaultEnv()).toEqual({
      TRANSCRIPTION_ENGINE: "http",
      TRANSCRIPTION_URL: "https://asr.example.test",
      TRANSCRIPTION_TOKEN: "other",
    });
  });

  test("a URL chosen in parachute.yaml (in the env) is not pinned under by the scribe's", () => {
    writeServices([SCRIBE_ROW]);
    writeVaultEnv(["X=1"]);
    const env = { TRANSCRIPTION_URL: "https://asr.example.test" };
    const res = migrateScribeRowToHttpEngine(home, { env });
    expect(res.written).toEqual(["TRANSCRIPTION_ENGINE"]);
    expect(res.url).toBe("https://asr.example.test");
    expect(vaultEnv().TRANSCRIPTION_URL).toBeUndefined();

    // Uninstalling the scribe drops the .env engine line, and the vault still resolves http from the yaml URL.
    unwireScribeAuth({ configDir: home });
    expect(vaultEnv()).toEqual({ X: "1" });
    const quiet = { warn: () => {} };
    expect(resolveTranscriptionEngine({ ...vaultEnv(), ...env }, quiet)).toBe("http");

    // A blank URL line is no URL, and a leftover local provider pin keeps http (so the pin isn't swapped for it).
    writeVaultEnv(["TRANSCRIPTION_ENGINE=http", "TRANSCRIPTION_URL=", "SCRIBE_URL=http://127.0.0.1:1943"]);
    unwireScribeAuth({ configDir: home });
    expect(vaultEnv().TRANSCRIPTION_ENGINE).toBeUndefined();
    writeVaultEnv(["TRANSCRIPTION_ENGINE=http", "TRANSCRIPTION_PROVIDER=whisper-cpp", "SCRIBE_URL=http://127.0.0.1:1943"]);
    unwireScribeAuth({ configDir: home });
    expect(vaultEnv().TRANSCRIPTION_ENGINE).toBe("http");
  });

  test("uninstall matches the scribe URL however it was spelled, and never leaves http pointing nowhere", () => {
    writeServices([SCRIBE_ROW]);
    writeVaultEnv(["SCRIBE_URL=http://LOCALHOST:1943/"]);
    migrateScribeRowToHttpEngine(home);
    expect(vaultEnv().TRANSCRIPTION_URL).toBe("http://localhost:1943");
    unwireScribeAuth({ configDir: home });
    expect(vaultEnv()).toEqual({});

    // http pinned with only SCRIBE_URL supplying the URL (e.g. `transcription install --provider http`).
    writeVaultEnv(["TRANSCRIPTION_ENGINE=http", "SCRIBE_URL=http://127.0.0.1:1943", "KEEP=1"]);
    unwireScribeAuth({ configDir: home });
    expect(vaultEnv()).toEqual({ KEEP: "1" });
  });
});
