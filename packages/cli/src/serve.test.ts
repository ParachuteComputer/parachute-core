// The in-process vault's environment (serve.ts VaultPart): in one process the environment is the hub's too. What a
// vault child got must hold here, and nothing may stay behind after the vault stops. The vault itself is faked
// (startVault); everything checked is VaultPart's own logic.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { VaultPart } from "./serve.ts";
import type { RunningVault, StartVaultOptions } from "@openparachute/vault/src/start-vault.ts";
import type { HubValues } from "@openparachute/vault/src/hub-jwt.ts";

const KEYS = ["PARACHUTE_OFFLINE", "LIFECYCLE_TEST_TOKEN", "LIFECYCLE_TEST_ONLY_IN_FILE", "PARACHUTE_HUB_ORIGIN"];
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) Reflect.deleteProperty(process.env, k);
    else process.env[k] = saved[k];
  }
});

function part(file: Record<string, string>, opts: { fail?: boolean } = {}) {
  const seen: Record<string, string | undefined>[] = [];
  const values: HubValues[] = [];
  const running: RunningVault = { port: 1, hostname: "127.0.0.1", startedAt: "", revokeTokens: () => 0, stop: async () => {} };
  const p = new VaultPart({
    startVault: async (_: StartVaultOptions) => {
      seen.push(Object.fromEntries(KEYS.map((k) => [k, process.env[k]])));
      if (opts.fail) throw new Error("made-up start failure");
      return running;
    },
    readEnvFile: () => file,
    setHubValues: (v) => void values.push(v),
    isOffline: () => process.env.PARACHUTE_OFFLINE === "1",
    port: () => 1,
    onStopFile: () => {},
  });
  return { p, seen, values };
}

describe("VaultPart: the vault's .env in the hub's process", () => {
  test("the file wins over the environment, as it did for a child, and everything goes back on stop", async () => {
    process.env.LIFECYCLE_TEST_TOKEN = "from-the-hub";
    Reflect.deleteProperty(process.env, "LIFECYCLE_TEST_ONLY_IN_FILE");
    const { p, seen } = part({ LIFECYCLE_TEST_TOKEN: "from-the-file", LIFECYCLE_TEST_ONLY_IN_FILE: "x" });
    await p.start();
    expect(seen[0]!.LIFECYCLE_TEST_TOKEN).toBe("from-the-file");
    expect(seen[0]!.LIFECYCLE_TEST_ONLY_IN_FILE).toBe("x");
    await p.stop(1_000);
    expect(process.env.LIFECYCLE_TEST_TOKEN).toBe("from-the-hub");
    expect("LIFECYCLE_TEST_ONLY_IN_FILE" in process.env).toBe(false);
  });

  test("a failed start puts the environment back too", async () => {
    process.env.LIFECYCLE_TEST_TOKEN = "from-the-hub";
    const { p } = part({ LIFECYCLE_TEST_TOKEN: "from-the-file" }, { fail: true });
    await expect(p.start()).rejects.toThrow("made-up start failure");
    expect(process.env.LIFECYCLE_TEST_TOKEN).toBe("from-the-hub");
  });

  test("offline serve stays offline: the vault's .env can't turn PARACHUTE_OFFLINE off", async () => {
    process.env.PARACHUTE_OFFLINE = "1";
    const { p, seen } = part({ PARACHUTE_OFFLINE: "0" });
    await p.start();
    expect(seen[0]!.PARACHUTE_OFFLINE).toBe("1");
    expect(process.env.PARACHUTE_OFFLINE).toBe("1");
    await p.stop(1_000);
    expect(process.env.PARACHUTE_OFFLINE).toBe("1");
  });

  test("the hub's own keys never take the file's value; the vault gets them as values", async () => {
    process.env.PARACHUTE_HUB_ORIGIN = "http://127.0.0.1:47001";
    const { p, values } = part({ PARACHUTE_HUB_ORIGIN: "https://old.example" });
    await p.start();
    expect(process.env.PARACHUTE_HUB_ORIGIN).toBe("http://127.0.0.1:47001");
    expect(values.at(-1)!.hubOrigin).toBe("https://old.example"); // a child saw its .env over the hub's environment
    p.setHub({ origin: "https://hub.example" });
    expect(values.at(-1)!.hubOrigin).toBe("https://hub.example"); // the hub's issuer over both
    expect(process.env.PARACHUTE_HUB_ORIGIN).toBe("http://127.0.0.1:47001");
  });

  test("in-process auth readers persist across setHub and vault restarts (T-1003)", async () => {
    const { p, values } = part({});
    const revocationFetcher = async () => ({ generated_at: new Date().toISOString(), jtis: [] });
    const jwksFetcher = () => ({ keys: [] });
    p.setInProcessAuth({ revocationFetcher, jwksFetcher });
    expect(values.at(-1)!.revocationFetcher).toBe(revocationFetcher);
    expect(values.at(-1)!.jwksFetcher).toBe(jwksFetcher);

    // Setting issuer or starting/stopping the vault keeps the in-process readers wired.
    p.setHub({ origin: "https://hub.example" });
    expect(values.at(-1)!.revocationFetcher).toBe(revocationFetcher);
    expect(values.at(-1)!.jwksFetcher).toBe(jwksFetcher);

    await p.start();
    expect(values.at(-1)!.revocationFetcher).toBe(revocationFetcher);
    expect(values.at(-1)!.jwksFetcher).toBe(jwksFetcher);
    await p.stop(1_000);
  });
});

describe("loadVaultPortResolver: !row fallback matches selfRegister", () => {
  const SERVE = resolve(import.meta.dir, "serve.ts");

  async function resolvePortInChild(home: string, opts: { requested?: number; envPort?: string } = {}): Promise<number> {
    const manifestPath = join(home, "services.json");
    const env: Record<string, string | undefined> = { ...process.env, HOME: home, PARACHUTE_HOME: home };
    if (opts.envPort === undefined) delete env.PORT;
    else env.PORT = opts.envPort;
    const reqArg = opts.requested === undefined ? "undefined" : String(opts.requested);
    const proc = Bun.spawn({
      cmd: [
        "bun",
        "-e",
        `import { loadVaultPortResolver } from ${JSON.stringify(SERVE)};
         const resolve = await loadVaultPortResolver(${JSON.stringify(manifestPath)}, () => {});
         console.log(resolve(${reqArg}));`,
      ],
      env: env as Record<string, string>,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (code !== 0) throw new Error(`child exited ${code}: ${err}`);
    return Number(out.trim());
  }

  test("without a services.json row, uses vault/.env PORT before config.yaml, ignores shell PORT, and falls back to 1940", async () => {
    const home = mkdtempSync(join(tmpdir(), "serve-port-fallback-"));
    try {
      mkdirSync(join(home, "vault"), { recursive: true });
      writeFileSync(join(home, "vault", "config.yaml"), "port: 2999\n");
      writeFileSync(join(home, "vault", ".env"), "PORT=2456\n");

      // vault/.env PORT wins over config.yaml and shell PORT.
      expect(await resolvePortInChild(home, { envPort: "3333" })).toBe(2456);
      // Explicit requested port still wins.
      expect(await resolvePortInChild(home, { requested: 4567, envPort: "3333" })).toBe(4567);

      // Without vault/.env, config.yaml wins over shell PORT.
      rmSync(join(home, "vault", ".env"));
      expect(await resolvePortInChild(home, { envPort: "3333" })).toBe(2999);

      // Malformed config.yaml port falls back to DEFAULT_PORT (1940).
      writeFileSync(join(home, "vault", "config.yaml"), "port: 0\n");
      expect(await resolvePortInChild(home, { envPort: "3333" })).toBe(1940);

      // Malformed vault/.env PORT falls through to config.yaml.
      writeFileSync(join(home, "vault", ".env"), "PORT=notaport\n");
      writeFileSync(join(home, "vault", "config.yaml"), "port: 2998\n");
      expect(await resolvePortInChild(home)).toBe(2998);

      // With a services.json row, existing reconcilePortToCanonical behaviour is kept.
      writeFileSync(join(home, "vault", ".env"), "PORT=2456\n");
      writeFileSync(
        join(home, "services.json"),
        JSON.stringify({ services: [{ name: "parachute-vault", port: 2477, paths: ["/vault/default"], health: "/vault/default/health", version: "0.0.1" }] }),
      );
      expect(await resolvePortInChild(home)).toBe(1940);
      const manifest = JSON.parse(readFileSync(join(home, "services.json"), "utf8")) as { services: Array<{ name: string; port: number }> };
      expect(manifest.services.find((s) => s.name === "parachute-vault")?.port).toBe(1940);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
