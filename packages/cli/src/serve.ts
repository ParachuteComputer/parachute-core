// `parachute-core serve` (and `parachute serve`) with the vault inside this process (PLAN v0.8 §2.1–2.2, lane A2).
//
// One process: the vault (`startVault()`, packages/vault/src/start-vault.ts) on its own port as before (1940 on a
// box), then the hub (`serve()`, packages/hub/src/commands/serve.ts) proxying /vault/* to it over loopback. The vault
// starts when the home has it (its services.json row, as the hub started its child), or when the hub is told to start
// it (the setup wizard). The hub's supervisor holds it as a part of this process instead of a child: start, stop and
// restart (a vault rename or delete, `parachute restart vault`) stop and start it here, as they did the child, and
// every other module is supervised as before.
//
// One shutdown coordinator for every way serve is told to stop: SIGTERM, SIGINT, the vault's stop file
// (`parachute-vault stop`), and a part that fails to start. Its steps, in order, within one deadline:
//   1. let the part being started finish starting (a signal during start-up waits for it, then stops it);
//   2. stop the hub: its children, then its listener, letting the requests it is reading finish (they reach the
//      vault, which is still up); it removes hub-instance.json and closes hub.db (hub commands/serve.ts);
//   3. stop the vault: its listener (requests in flight finish), its mirror managers, hooks and workers, then every
//      vault database, which checkpoints each WAL;
//   4. close every vault database still open, whatever happened above (a stop that ran out of time, a start cut
//      short), and remove run/ready.json;
//   5. exit: 0 for a stop, 75 for a part that failed to start.
// Lane C: `--parent-pid` (parent death is one more way into the same stop) and `--listen`; `serve --embedded` is
// embedded.ts.
//
// The child path (`PARACHUTE_PROCESS_MODEL=child`: the hub starts `parachute-vault serve` as before) stays until the
// Nov 3 decision (PLAN §2.1); then the losing path is deleted.
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { ModuleState, SpawnRequest } from "@openparachute/hub/src/supervisor.ts";
import type { RunningVault, StartVaultOptions } from "@openparachute/vault/src/start-vault.ts";
import type { HubValues } from "@openparachute/vault/src/hub-jwt.ts";
import vaultPkg from "@openparachute/vault/package.json" with { type: "json" };

export type ProcessModel = "in-process" | "child";

/** What this build runs. The candidate build (contracts/harness/build-core-candidate.ts) can change it. */
export const BUILT_PROCESS_MODEL: ProcessModel = "in-process";

export function processModel(env: NodeJS.ProcessEnv = process.env): ProcessModel {
  const v = env.PARACHUTE_PROCESS_MODEL;
  return v === "child" || v === "in-process" ? v : BUILT_PROCESS_MODEL;
}

/** A part failed to start (PLAN §3: exit 75). */
export const EXIT_PART_FAILED = 75;
/** Every stop step together, from the moment the stop is asked for (PLAN §3: exit within 10 s). */
const STOP_DEADLINE_MS = 9_000;
/** What the parts after the hub keep for themselves out of the deadline. The hub gets the rest: a request it is
 *  still reading when the stop comes (a body arriving slowly) has that long to finish. */
const AFTER_HUB_MS = 2_500;
/** Keys the hub reads for itself that the vault's .env could set (see VaultPart.start). */
const HUB_KEYS = ["PORT", "PARACHUTE_BIND_HOST", "PARACHUTE_HUB_ORIGIN", "PARACHUTE_HUB_ORIGINS", "PARACHUTE_HUB_JWKS_ORIGIN"] as const;

interface Part {
  name: string;
  stop: (deadline: number) => Promise<void>;
  /** Last, synchronous: release what must not stay open. `finished`: whether `stop` completed in time. */
  close?: (finished: boolean) => void;
}

class Coordinator {
  private parts: Part[] = [];
  /** Parts whose stop completed in time. */
  private finished = new Set<Part>();
  private stopped = new Set<Part>();
  private step: Promise<unknown> = Promise.resolve();
  private stopping: Promise<never> | null = null;
  /** Set once a stop is asked for: start-up checks it after each part and goes no further. */
  stopAsked = false;

  constructor(private readonly home: string) {}

  add(part: Part): void {
    this.parts.push(part);
  }

  /** A start-up step: a stop asked for meanwhile waits for it (bounded) before stopping the parts. */
  track<T>(starting: Promise<T>): Promise<T> {
    this.step = starting.catch(() => {});
    return starting;
  }

  /** Stop every part, the hub first, and exit with `code`. Safe to call more than once. */
  stop(reason: string, code = 0): Promise<never> {
    if (this.stopping) return this.stopping;
    this.stopAsked = true;
    const t0 = Date.now();
    const left = () => STOP_DEADLINE_MS - (Date.now() - t0);
    console.log(`parachute serve: stopping (${reason})`);
    // The deadline holds even if a step hangs.
    setTimeout(() => {
      console.error(`parachute serve: not stopped within ${STOP_DEADLINE_MS / 1000} s; exiting anyway`);
      this.closeAll();
      process.exit(code === 0 ? 1 : code);
    }, STOP_DEADLINE_MS + 500);
    this.stopping = (async (): Promise<never> => {
      await Promise.race([this.step, Bun.sleep(left() - AFTER_HUB_MS)]);
      await this.stopParts(left);
      // A part still starting when the wait above ran out (the hub booting its modules: the supervisor refuses new
      // starts from now on, so that ends soon) is stopped once it has started, if there is time.
      await Promise.race([this.step, Bun.sleep(Math.max(0, left() - 1_500))]);
      await this.stopParts(left);
      const complete = this.parts.every((p) => this.finished.has(p));
      this.closeAll();
      console.log(`parachute serve: stopped in ${Date.now() - t0} ms${complete ? "" : " (a part did not finish stopping in time)"}`);
      process.exit(code === 0 && !complete ? 1 : code);
    })();
    return this.stopping;
  }

  /** Stop every part not stopped yet: the hub first (requests it is reading still reach the vault), then the rest,
   *  last added first. */
  private async stopParts(left: () => number): Promise<void> {
    const order = [...this.parts]
      .filter((p) => !this.stopped.has(p))
      .reverse()
      .sort((a, b) => Number(b.name === "hub") - Number(a.name === "hub"));
    for (const part of order) {
      this.stopped.add(part);
      const budget = Math.max(500, part.name === "hub" ? left() - AFTER_HUB_MS : left());
      try {
        const done = await Promise.race([part.stop(budget).then(() => true), Bun.sleep(budget).then(() => false)]);
        if (done) this.finished.add(part);
        else console.error(`parachute serve: the ${part.name} did not stop within ${budget} ms`);
      } catch (err) {
        console.error(`parachute serve: stopping the ${part.name} failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  private closeAll(): void {
    for (const part of this.parts) {
      try {
        part.close?.(this.finished.has(part));
      } catch {}
    }
    this.removeRunFiles();
    // The hub's stop removes its instance file; this covers only a hub whose stop never finished, or never ran
    // because a stop came while the hub was still starting. When the hub's stop finished, leave cleanup to it.
    const hubFinished = this.parts.some((p) => p.name === "hub" && this.finished.has(p));
    if (!hubFinished) {
      const instance = join(this.home, "hub-instance.json");
      try {
        if (JSON.parse(readFileSync(instance, "utf8")).pid === process.pid) rmSync(instance, { force: true });
      } catch {}
    }
  }

  /** run/ready.json. */
  removeRunFiles(): void {
    rmSync(join(this.home, "run", "ready.json"), { force: true });
  }
}

/**
 * The vault as a part of this process. Its start, stop and restart run one at a time, so a supervisor call and a
 * stop never overlap, and a second start while one runs is a no-op.
 */
export class VaultPart {
  running: RunningVault | null = null;
  /** True once stopped on request (the hub's `stop vault`): reported as stopped, as a child would be. */
  stoppedOnRequest = false;
  /** When a start asked for by the hub failed: reported as crashed until a start succeeds, as a child would be. */
  failedAt: string | null = null;
  /** The hub's issuer and accepted origins for the vault, once the hub has them. */
  private hub: HubValues = {};
  /** Direct in-process readers for the hub's revocations and JWKS, wired once the hub opens hub.db (T-1003). */
  private inProcessAuth: Pick<HubValues, "revocationFetcher" | "jwksFetcher"> = {};
  /** Hub-read keys as the vault's .env file has them (a child read them over the hub's environment). */
  private fromEnvFile: Partial<Record<(typeof HUB_KEYS)[number], string>> = {};
  /** What the environment held, before this vault's start, for each key its .env set: put back when it stops or
   *  fails to start, so the next start reads the file as it is then (a changed or removed setting), as a new child
   *  process did. */
  private replaced = new Map<string, string | undefined>();
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly deps: {
      startVault: (opts: StartVaultOptions) => Promise<RunningVault>;
      readEnvFile: () => Record<string, string>;
      setHubValues: (v: HubValues) => void;
      isOffline: () => boolean;
      port: (requested?: number) => number;
      onStopFile: () => void;
    },
  ) {}

  private op<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.queue.then(fn, fn);
    this.queue = p.catch(() => {});
    return p;
  }

  start(opts: { port?: number; firstBootVaultName?: string } = {}): Promise<void> {
    return this.op(async () => {
      if (this.running) return;
      // The vault's .env fills unset environment keys when it starts. In one process that environment is the hub's
      // too, so the keys the hub reads for itself go back to what they were; the vault gets them as values instead.
      const before = Object.fromEntries(HUB_KEYS.map((k) => [k, process.env[k]]));
      const file = this.deps.readEnvFile();
      this.fromEnvFile = Object.fromEntries(HUB_KEYS.filter((k) => file[k] !== undefined).map((k) => [k, file[k]]));
      // A child got the vault's .env over the hub's environment (hub serve-boot.ts buildModuleSpawnRequest): the file
      // wins. The same here, for every key but the hub's own (above) and the home.
      for (const [k, v] of Object.entries(file)) {
        if ((HUB_KEYS as readonly string[]).includes(k) || k === "PARACHUTE_HOME") continue;
        // Offline serve stays offline: the hub's supervisor sets PARACHUTE_OFFLINE=1 over a child's .env (lane B,
        // hub supervisor.ts), and here the environment is the hub's own too.
        if (k === "PARACHUTE_OFFLINE" && this.deps.isOffline()) continue;
        if (!this.replaced.has(k)) this.replaced.set(k, process.env[k]);
        process.env[k] = v;
      }
      try {
        this.running = await this.deps.startVault({
          port: this.deps.port(opts.port),
          selfRegister: "after-first-boot",
          ...(opts.firstBootVaultName !== undefined ? { firstBootVaultName: opts.firstBootVaultName } : {}),
          onStopFile: this.deps.onStopFile,
        });
        this.stoppedOnRequest = false;
        this.failedAt = null;
      } catch (err) {
        this.failedAt = new Date().toISOString();
        this.restoreEnv();
        throw err;
      } finally {
        for (const k of HUB_KEYS) {
          if (process.env[k] === before[k]) continue;
          if (before[k] === undefined) delete process.env[k];
          else process.env[k] = before[k];
        }
        this.giveHubValues();
      }
    });
  }

  stop(deadline: number, opts: { onRequest?: boolean } = {}): Promise<void> {
    return this.op(async () => {
      const v = this.running;
      if (!v) return;
      this.running = null;
      if (opts.onRequest) this.stoppedOnRequest = true;
      await v.stop({ reason: opts.onRequest ? "stop requested by the hub" : "serve stopping", deadline });
      this.restoreEnv();
    });
  }

  private restoreEnv(): void {
    for (const [k, previous] of this.replaced) {
      if (previous === undefined) delete process.env[k];
      else process.env[k] = previous;
    }
    this.replaced.clear();
  }

  /**
   * The hub's issuer and the origins it answers on, as a hub gave its vault child (hub serve-boot.ts
   * buildModuleSpawnRequest, api-modules-ops.ts), or as a start or restart request from the hub carries them.
   */
  setHub(values: { origin?: string; origins?: string }): void {
    this.hub = {
      ...(values.origin ? { hubOrigin: values.origin } : {}),
      ...(values.origins ? { hubOrigins: values.origins } : {}),
    };
    this.giveHubValues();
  }

  /**
   * Wire direct in-process readers for the embedded hub's revocation list and JWKS so this vault never makes
   * loopback HTTP calls to its own hub on the same single-threaded event loop (T-1003). Persists across
   * `setHub(...)`, `start()`, and `restart()`.
   */
  setInProcessAuth(auth: Pick<HubValues, "revocationFetcher" | "jwksFetcher">): void {
    this.inProcessAuth = {
      ...(auth.revocationFetcher ? { revocationFetcher: auth.revocationFetcher } : {}),
      ...(auth.jwksFetcher ? { jwksFetcher: auth.jwksFetcher } : {}),
    };
    this.giveHubValues();
  }

  /**
   * What a vault child saw (supervisor.ts spawn env, then the child's own .env load): the hub's environment, the
   * vault's .env file over it, the hub's issuer and origins over both. Given as values (vault hub-jwt.ts), never
   * written into this process's environment, which is the hub's too.
   */
  private giveHubValues(): void {
    const env = (k: (typeof HUB_KEYS)[number]) => this.fromEnvFile[k] ?? process.env[k];
    const values: HubValues = {};
    const origin = this.hub.hubOrigin ?? env("PARACHUTE_HUB_ORIGIN");
    if (origin) values.hubOrigin = origin;
    const origins = this.hub.hubOrigins ?? env("PARACHUTE_HUB_ORIGINS");
    if (origins) values.hubOrigins = origins;
    const jwks = env("PARACHUTE_HUB_JWKS_ORIGIN");
    if (jwks) values.jwksOrigin = jwks;
    if (this.inProcessAuth.revocationFetcher) values.revocationFetcher = this.inProcessAuth.revocationFetcher;
    if (this.inProcessAuth.jwksFetcher) values.jwksFetcher = this.inProcessAuth.jwksFetcher;
    this.deps.setHubValues(values);
  }
}

function serveUsage(): void {
  console.error("usage: parachute serve [--listen <host>:<port>] [--parent-pid <pid>]");
}

/** `--listen <host>:<port>` (a bare port keeps PARACHUTE_BIND_HOST) and `--parent-pid <pid>` (lane C, PLAN §2.3, §3). */
async function serveFlags(args: string[]): Promise<{ listen?: { host?: string; port: number }; parentPid?: number }> {
  const { parseListen } = await import("@openparachute/hub/src/commands/serve.ts");
  const out: { listen?: { host?: string; port: number }; parentPid?: number } = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    const eq = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const flag = eq > 0 ? arg.slice(0, eq) : arg;
    const value = eq > 0 ? arg.slice(eq + 1) : args[i + 1];
    if (flag === "--listen") {
      const listen = parseListen(value);
      if (!listen) {
        console.error(`parachute serve: --listen needs <host>:<port>, got ${JSON.stringify(value ?? "")}`);
        serveUsage();
        process.exit(2);
      }
      out.listen = listen;
    } else if (flag === "--parent-pid") {
      if (!/^\d+$/.test(value ?? "") || Number(value) <= 0) {
        console.error(`parachute serve: --parent-pid needs a process id, got ${JSON.stringify(value ?? "")}`);
        serveUsage();
        process.exit(2);
      }
      out.parentPid = Number(value);
    } else {
      console.error(`parachute serve: unexpected argument "${arg}"`);
      serveUsage();
      process.exit(1);
    }
    if (eq < 0) i++;
  }
  return out;
}

/**
 * Load the vault's port resolver for `serveInProcess`: what the hub asked for, else the services.json row's
 * (snapped back to 1940 if it drifted, as the hub does for a child), else `savedVaultPort()` (`vault/.env` PORT,
 * `config.yaml`'s, 1940).
 */
export async function loadVaultPortResolver(
  manifestPath: string,
  log: (line: string) => void = console.log,
): Promise<(requested?: number) => number> {
  const { readManifestLenient } = await import("@openparachute/hub/src/services-manifest.ts");
  const { reconcilePortToCanonical } = await import("@openparachute/hub/src/commands/serve-boot.ts");
  const { savedVaultPort } = await import("@openparachute/vault/src/config.ts");
  return (requested) => {
    if (requested) return requested;
    const row = readManifestLenient(manifestPath).services.find((s) => s.name === "parachute-vault");
    return row ? reconcilePortToCanonical(row, manifestPath, log).port : savedVaultPort();
  };
}

/** `serve` with the vault in this process. Runs until stopped; never returns. */
export async function serveInProcess(args: string[]): Promise<never> {
  if (args[0] === "--help" || args[0] === "-h" || args[0] === "help") {
    const { serveHelp } = await import("@openparachute/hub/src/help.ts");
    console.log(serveHelp());
    process.exit(0);
  }
  const flags = await serveFlags(args);

  // The hub and the vault each find the home from PARACHUTE_HOME when their config modules load.
  const { CONFIG_DIR, SERVICES_MANIFEST_PATH } = await import("@openparachute/hub/src/config.ts");
  const coordinator = new Coordinator(CONFIG_DIR);
  // Handlers first: a signal at any moment from here on is a stop, never a kill.
  process.on("SIGTERM", () => void coordinator.stop("SIGTERM"));
  process.on("SIGINT", () => void coordinator.stop("SIGINT"));
  // A ready.json from a run that was killed says nothing about this one (PLAN §3).
  coordinator.removeRunFiles();
  // Parent death (lane C, PLAN §3): with --parent-pid, its exit is one more way into the same stop.
  if (flags.parentPid !== undefined) {
    const { watchParentPid } = await import("@openparachute/hub/src/commands/serve.ts");
    watchParentPid(flags.parentPid, () => void coordinator.stop(`parent ${flags.parentPid} exited`));
  }

  const fail = (part: string, err: unknown): Promise<never> => {
    console.error(`parachute serve: the ${part} failed to start: ${err instanceof Error ? err.message : String(err)}`);
    return coordinator.stop(`the ${part} failed to start`, EXIT_PART_FAILED);
  };

  const { readManifestLenient } = await import("@openparachute/hub/src/services-manifest.ts");
  const { readEnvFile } = await import("@openparachute/vault/src/config.ts");
  const vaultPort = await loadVaultPortResolver(SERVICES_MANIFEST_PATH, console.log);
  const { startVault, firstBootCreate } = await import("@openparachute/vault/src/start-vault.ts");
  const { closeAllStores } = await import("@openparachute/vault/src/vault-store.ts");
  const { selfRegister } = await import("@openparachute/vault/src/self-register.ts");
  const { setHubValues } = await import("@openparachute/vault/src/hub-jwt.ts");
  // T-476: the vault gives links into the app on the hub's own origin when the hub serves the app at its front page.
  const { setAppAtRootProbe } = await import("@openparachute/vault/src/app-address.ts");
  const { parachuteAppAtRoot } = await import("@openparachute/hub/src/root-serve.ts");
  setAppAtRootProbe(parachuteAppAtRoot);
  const { buildHubOriginsEnvValue } = await import("@openparachute/hub/src/vault-hub-origin-env.ts");
  const vaultRow = () => readManifestLenient(SERVICES_MANIFEST_PATH).services.find((s) => s.name === "parachute-vault");

  const { isOffline } = await import("@openparachute/hub/src/offline.ts");
  const vault = new VaultPart({
    startVault,
    readEnvFile,
    setHubValues,
    isOffline: () => isOffline(),
    // The port the hub proxies to: what it asked for, else the services.json row's (snapped back to 1940 if it
    // drifted, as the hub does for a child), else savedVaultPort() (vault/.env PORT, config.yaml's, 1940).
    port: vaultPort,
    onStopFile: () => void coordinator.stop("the stop file"),
  });
  coordinator.add({ name: "vault", stop: (deadline) => vault.stop(deadline), close: () => closeAllStores(true) });

  // 1. The vault, if this home has one, before the hub: a vault that can't start stops serve before the hub ever
  //    binds, and the hub never proxies to a vault not yet up.
  if (vaultRow()) {
    try {
      await coordinator.track(vault.start());
    } catch (err) {
      return fail("vault", err);
    }
    if (coordinator.stopAsked) return coordinator.stop("stopped during start-up");
  }

  // 2. The hub. Its supervisor holds the vault as a part of this process instead of a child.
  const { Supervisor } = await import("@openparachute/hub/src/supervisor.ts");
  let hubStopping = false;
  const vaultState = (): ModuleState | undefined => {
    if (vault.running) return { short: "vault", status: "running", pid: process.pid, startedAt: vault.running.startedAt, restartsInWindow: 0 };
    if (vault.failedAt) return { short: "vault", status: "crashed", restartsInWindow: 0, lastCrashAt: vault.failedAt, lastExitCode: EXIT_PART_FAILED };
    if (vault.stoppedOnRequest) return { short: "vault", status: "stopped", restartsInWindow: 0 };
    return undefined;
  };
  const crashed = (err: unknown): ModuleState => {
    console.error(`[supervisor] vault failed to start: ${err instanceof Error ? err.message : String(err)}`);
    return vaultState()!;
  };
  const requestedPort = (req?: SpawnRequest): number | undefined => {
    const n = Number(req?.env?.PORT);
    return Number.isInteger(n) && n > 0 ? n : undefined;
  };
  const issuerOf = (req?: SpawnRequest) => ({ origin: req?.env?.PARACHUTE_HUB_ORIGIN, origins: req?.env?.PARACHUTE_HUB_ORIGINS });
  class InProcessSupervisor extends Supervisor {
    override async start(req: SpawnRequest): Promise<ModuleState> {
      // Serve is stopping: nothing new starts (the hub's module boot ends at once, so its stop can run).
      if (coordinator.stopAsked) return { short: req.short, status: "stopped", restartsInWindow: 0 };
      if (req.short !== "vault") return super.start(req);
      // The setup wizard's first vault passes the name it asked for.
      const name = req.env?.PARACHUTE_VAULT_NAME;
      if (vault.running) {
        if (name !== undefined && (await firstBootCreate(name))) selfRegister({ version: vaultPkg.version });
        return vaultState()!;
      }
      // A vault installed while serve runs, or started again after a stop: it starts now, in this process. A failure
      // is this module's, as a child's crash was; serve keeps running.
      try {
        if (req.env?.PARACHUTE_HUB_ORIGIN) vault.setHub(issuerOf(req));
        await vault.start({ port: requestedPort(req), firstBootVaultName: name });
      } catch (err) {
        return crashed(err);
      }
      return vaultState()!;
    }
    // When serve itself stops, the coordinator stops the vault after the hub, so the hub's own stop leaves it alone.
    override async stop(short: string): Promise<ModuleState | undefined> {
      if (short !== "vault" || !vaultState()) return super.stop(short);
      if (!hubStopping) await vault.stop(4_000, { onRequest: true });
      return vaultState();
    }
    override async restart(short: string, nextReq?: SpawnRequest): Promise<ModuleState | undefined> {
      if (coordinator.stopAsked) return this.get(short);
      if (short !== "vault" || !vaultState()) return super.restart(short, nextReq);
      const port = requestedPort(nextReq) ?? vault.running?.port;
      await vault.stop(4_000, { onRequest: true });
      try {
        if (nextReq?.env?.PARACHUTE_HUB_ORIGIN) vault.setHub(issuerOf(nextReq));
        await vault.start({ port });
        // As the child's boot did: the services.json row follows the vaults there are now (a rename or a delete).
        selfRegister({ version: vaultPkg.version });
      } catch (err) {
        return crashed(err);
      }
      return vaultState();
    }
    override list(): ModuleState[] {
      const v = vaultState();
      return v ? [...super.list().filter((m) => m.short !== "vault"), v] : super.list();
    }
    override get(short: string): ModuleState | undefined {
      return short === "vault" ? (vaultState() ?? super.get(short)) : super.get(short);
    }
  }

  const { serve } = await import("@openparachute/hub/src/commands/serve.ts");
  try {
    // Children get 2 s after SIGTERM before SIGKILL (0.7: 5 s), so the hub's whole stop fits in its share of the
    // coordinator's deadline (children at once, then its listener, bounded at 2 s).
    const hub = await coordinator.track(
      serve({
        supervisor: new InProcessSupervisor({ killTimeoutMs: 2_000 }),
        onTokensRevoked: (jtis) => {
          vault.running?.revokeTokens(jtis);
        },
        inProcessVaultPort: () => vault.running?.port,
        onInProcessAuthReady: (auth) => {
          vault.setInProcessAuth({
            revocationFetcher: async () => auth.readRevocations(),
            jwksFetcher: () => auth.readJwks(),
          });
        },
        ...(flags.listen ? { port: flags.listen.port, ...(flags.listen.host !== undefined ? { hostname: flags.listen.host } : {}) } : {}),
      }),
    );
    coordinator.add({
      name: "hub",
      stop: async (deadline) => {
        hubStopping = true;
        await hub.stop({ deadline });
      },
    });
    // 3. What the hub gives a vault child: its issuer and the origins it answers on. The vault reads them when it
    //    checks a pass, so they apply from here on.
    const issuer = hub.result.issuer;
    if (issuer) vault.setHub({ origin: issuer, origins: buildHubOriginsEnvValue(CONFIG_DIR, issuer) });
  } catch (err) {
    return fail("hub", err);
  }
  if (coordinator.stopAsked) return coordinator.stop("stopped during start-up");

  // 4. The home's backup (T-700 F6, backup.ts): one timer, each run a child process. The old macOS launchd agent goes;
  //    an authenticated /health and `parachute status` report how the backup stands.
  const { armBackupSchedule, backupHealth } = await import("./backup.ts");
  const { retireLaunchdBackupAgent, setBackupHealthProbe } = await import("@openparachute/vault/src/backup-health.ts");
  retireLaunchdBackupAgent((s) => console.log(`parachute serve: ${s}`));
  setBackupHealthProbe(() => backupHealth(CONFIG_DIR));
  const backups = armBackupSchedule(CONFIG_DIR);
  coordinator.add({ name: "backup timer", stop: () => backups.stop() });

  // The listeners keep the process alive until the coordinator exits it.
  return new Promise<never>(() => {});
}
