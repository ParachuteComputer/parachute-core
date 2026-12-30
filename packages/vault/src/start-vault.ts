import { assertVaultNotPaused, VaultImportPausedError, MirrorRetiredError } from "./mirror-config.ts";
/**
 * Multi-vault HTTP server using Bun.serve().
 *
 * Routes:
 *   GET  /health                           — health check
 *   GET  /vaults                           — list vaults with metadata (authenticated)
 *   GET  /vaults/list                      — list vault names (public; disable via config.discovery)
 *   *    /vault/{name}/mcp                 — scoped MCP (per-vault session)
 *   *    /vault/{name}/oauth/...           — per-vault OAuth flow
 *   *    /vault/{name}/.well-known/...     — per-vault OAuth discovery
 *   *    /vault/{name}/view/...            — auth-aware HTML note view
 *   *    /vault/{name}/api/...             — per-vault REST API
 *
 * The request pipeline lives in ./routing.ts (exported for unit testing).
 *
 * `startVault()` starts all of it and returns `stop()`. Importing this file does nothing (PLAN v0.8 §2.2 item 3):
 * `parachute-core serve` runs the vault inside its own process this way, and `src/server.ts` (the vault on its own,
 * or the hub's vault child) is a few lines around the same call.
 */

import { readVaultConfig, readGlobalConfig, writeGlobalConfig, writeVaultConfig, listVaults, parsePort, resolveVaultPort, ensureConfigDirSync, loadEnvFile, stopSignalPath, bootAutoCreateAllowed } from "./config.ts";
import { existsSync, rmSync } from "fs";
import { migrateVaultKeys } from "./token-store.ts";
import { resolveFirstBootVaultName, reservedNameSquatWarnings } from "./vault-name.ts";
import { vaultUnavailableResponse, vaultDataMissing, VaultDataMissingError, VaultDataUnreadableError, vaultUnreadable, getVaultStore, getVaultNameForStore, getSharedEmbeddingProvider, closeAllStores, resetSharedEmbeddingProvider, evictVaultStore, vaultIdentity, setVaultReplacedHandler, openVaultStores, setNotificationWake } from "./vault-store.ts";
import { startPushOutbox } from "./push-outbox.ts";
import { EmbeddingWorker, registerEmbeddingHook } from "./embedding-worker.ts";
import { startAttachmentTicketSweep, stopAttachmentTicketSweep } from "./attachment-tickets.ts";
import { defaultHookRegistry } from "../core/src/hooks.ts";
import { registerTriggers } from "./triggers.ts";
import { clearLiveTriggers, loadVaultTriggers, unloadVaultTriggers } from "./triggers-api.ts";
import { route } from "./routing.ts";
import { notesDeprecationHeaders } from "../core/src/rest-records.ts";
import { startTranscriptionWorker, registerTranscriptionHook, type TranscriptionWorker } from "./transcription-worker.ts";
import {
  setTranscriptionReadiness,
  setTranscriptionReprobe,
  setTranscriptionWorker,
  type ReadinessSource,
  type RuntimeTranscriptionReadiness,
  type TranscriptionReprobeFn,
  type TranscriptionReprobeResult,
} from "./transcription-registry.ts";
import { assetsDir, MAX_REQUEST_BODY_BYTES } from "./routes.ts";
import { resolveTranscriptionToken } from "./scribe-env.ts";
import { getCachedTranscriptionUrl } from "./scribe-discovery.ts";
import {
  resolveExplicitTranscriptionModel,
  resolveTranscriptionCleanupConfig,
  resolveTranscriptionEngine,
  resolveTranscriptionHttpExtensions,
  resolveTranscriptionModelId,
} from "./transcription/select.ts";
import { HttpTranscriptionProvider } from "./transcription/providers/http.ts";
import { resolveBindHostname } from "./bind.ts";
import { MirrorManager } from "./mirror-manager.ts";
import {
  setMirrorManager,
  setMirrorManagerFactory,
  takeMirrorManager,
  listMirrorManagers,
} from "./mirror-registry.ts";
import { buildMirrorDeps, resolveMirrorVaultName } from "./mirror-deps.ts";
import { migrateLegacyServerWideCredentials } from "./mirror-credentials.ts";
import {
  commentOutLegacyMirrorBlockFile,
  migrateLegacyServerWideConfig,
  readMirrorConfigForVault,
} from "./mirror-config.ts";
import { GLOBAL_CONFIG_PATH } from "./config.ts";
import { selfRegister } from "./self-register.ts";
import { join } from "node:path";
import { TRANSCRIPTION_MODELS, findModel } from "./transcription/models.ts";
import {
  candidateBinDirs,
  checkBinaryArch,
  engineFingerprint,
  managedModelDir,
  resolveCliBinary,
  resolveFfmpeg,
} from "./transcription/resolve-binary.ts";
import { WhisperCppProvider } from "./transcription/providers/whisper-cpp.ts";
import crypto from "node:crypto";
import { createSubscribeWsBinding, isWebSocketUpgrade } from "./ws-server.ts";
import { isTransientHubAuthError, transientHubAuthErrorResponse, warnLegacyGlobalApiKeys } from "./auth.ts";
import { cancelTranscriptionScope, runInTranscriptionScope, type TranscriptionScope } from "./transcription/spawn.ts";
import { HubJwtError, validateHubJwt } from "./hub-jwt.ts";
import pkg from "../package.json" with { type: "json" };

// Register webhook triggers from global config. Replaces the old hardcoded
// tts-hook and transcription-hook with config-driven webhooks. Returns the
// unregister function (a no-op when none are configured).
function registerConfiguredTriggers(): () => void {
  const config = readGlobalConfig();
  if (!config.triggers?.length) {
    console.log("[triggers] no triggers configured in config.yaml");
    return () => {};
  }
  const unregister = registerTriggers(defaultHookRegistry, config.triggers);
  console.log(`[triggers] registered ${config.triggers.length} trigger(s)`);
  return unregister;
}

export interface StartVaultOptions {
  /** The port to listen on. Default: `PORT`, then config.yaml's `port`, then 1940. */
  port?: number;
  /** The address to bind. Default: `resolveBindHostname()` (`VAULT_BIND`, else 127.0.0.1). */
  hostname?: string;
  /**
   * Write this vault's row into services.json (vault#266). `true` (the default, as `parachute-vault serve` always
   * did) on every start; `"after-first-boot"` only when first boot created a vault, so the hub can route to it.
   * `parachute-core serve` passes the latter: core never rewrites services.json otherwise, because the old hub needs
   * it as it is for a rollback (PLAN §2.2 item 3).
   */
  selfRegister?: true | "after-first-boot" | false;
  /** The vault first boot creates, when there are none. Default: `PARACHUTE_VAULT_NAME`. */
  firstBootVaultName?: string;
  /**
   * Create a first vault when there are none (default true). `false` under `serve --embedded`: the host bootstraps
   * the home (PLAN §2.2 item 3, §3).
   */
  firstBoot?: boolean;
  /** Called when `parachute-vault stop` writes the stop file. Default: nothing but the log line. */
  onStopFile?: () => void;
}

export interface RunningVault {
  port: number;
  hostname: string;
  /** When the listener came up (ISO). */
  startedAt: string;
  /**
   * Immediately close live WebSockets authenticated by any of `jtis` (4401) and drop the vault's revocation cache
   * (P1-7, in-process same-box revocation hook).
   */
  revokeTokens(jtis: readonly string[]): number;
  /**
   * Stop within `deadline` ms (default 5000): the listener first (requests in flight finish; whatever is still open at
   * 40% of the deadline is closed), then drain the mirror managers, hooks and workers until shortly before the
   * deadline, then close every vault database, which checkpoints its WAL. Safe to call twice.
   */
  stop(opts?: { reason?: string; deadline?: number }): Promise<void>;
}

/** How often a running server looks for vaults made or deleted behind its back (a request that names a vault looks too). */
const VAULT_SYNC_MS = 2_000;

/** Tag schemas from vault.yaml into the database, only those not there yet. Throws what isn't a paused import. */
async function migrateTagSchemasFor(vaultName: string): Promise<void> {
  try {
    const vaultConfig = readVaultConfig(vaultName);
    if (vaultConfig?.tag_schemas && Object.keys(vaultConfig.tag_schemas).length > 0) {
      const store = getVaultStore(vaultName);
      const existingTags = new Set((await store.listTagSchemas()).map((s) => s.tag));
      let migrated = 0;
      for (const [tag, schema] of Object.entries(vaultConfig.tag_schemas)) {
        if (!existingTags.has(tag)) {
          await store.upsertTagSchema(tag, schema);
          migrated++;
        }
      }
      if (migrated > 0) {
        console.log(`[migration] migrated ${migrated} tag schema(s) from vault.yaml to DB for vault "${vaultName}"`);
      } else {
        console.log(`[migration] vault "${vaultName}" has tag_schemas in vault.yaml (already in DB — vault.yaml section can be removed)`);
      }
    }
  } catch (err) {
    if (!(err instanceof VaultImportPausedError)) throw err;
    console.warn(`[history-import] vault "${vaultName}" is paused; skipping tag-schema migration`);
  }
}

/** API keys from config.yaml into the vault's token table (idempotent). Never throws. */
function migrateKeysFor(vaultName: string, globalCfg: ReturnType<typeof readGlobalConfig>): void {
  try {
    const vc = readVaultConfig(vaultName);
    if (!vc) return;
    const store = getVaultStore(vaultName);
    const migrated = migrateVaultKeys(store.db, vc.api_keys, globalCfg.api_keys);
    if (migrated > 0) {
      console.log(`[tokens] migrated ${migrated} API key(s) into vault "${vaultName}"`);
    }
  } catch (err) {
    console.error(`[tokens] migration error for vault "${vaultName}":`, err);
  }
}

/** A vault's persisted runtime triggers, registered vault-scoped. Returns how many; never throws. */
function loadTriggersFor(vaultName: string): number {
  try {
    const n = loadVaultTriggers(vaultName, getVaultStore(vaultName));
    if (n > 0) {
      console.log(`[triggers] loaded ${n} runtime trigger(s) for vault "${vaultName}"`);
    }
    return n;
  } catch (err) {
    console.error(`[triggers] failed to load runtime triggers for vault "${vaultName}":`, err);
    return 0;
  }
}

/**
 * The vaults background work may open: not one whose vault.db is missing (T-700 P0-1) or damaged (R3-P1-15). A worker
 * that met such a vault mid-loop threw out of its whole tick, and the vaults listed after it waited forever.
 */
function servableVaults(): string[] {
  return listVaults().filter((n) => !vaultDataMissing(n) && vaultUnreadable(n) === null);
}

/** What start-up did for each vault, for one that appeared while the server runs. Failures are logged, never thrown. */
async function bootNewVault(name: string, startMirror: (name: string) => void, stillHere: () => boolean): Promise<void> {
  try {
    console.log(`[vaults] "${name}" is new: setting it up (no restart)`);
    getVaultStore(name);
    await migrateTagSchemasFor(name);
    if (!stillHere()) return; // deleted while setting up: nothing more to start
    migrateKeysFor(name, readGlobalConfig());
    loadTriggersFor(name);
    startMirror(name);
  } catch (err) {
    if (err instanceof VaultImportPausedError) return;
    console.error(`[vaults] setting up "${name}" failed:`, err);
  }
}

/** What a deleted vault held in this process: its open database, its triggers, its mirror. */
function forgetVault(name: string, closeSockets: (name: string) => void): void {
  console.log(`[vaults] "${name}" is gone: letting go of it (no restart)`);
  closeSockets(name);
  unloadVaultTriggers(name);
  const mirror = takeMirrorManager(name);
  if (mirror) {
    void mirror.stop().catch((err) => console.warn(`[mirror] stop for deleted vault "${name}" threw (non-fatal): ${(err as Error).message ?? err}`));
  }
  evictVaultStore(name);
}

/**
 * Start the vault. Throws if it can't: a vault database that won't open, a port in use. On a throw, whatever had
 * started is stopped again and every database closed, so the caller can exit cleanly.
 */
export async function startVault(opts: StartVaultOptions = {}): Promise<RunningVault> {
  // Everything started so far, in order; undone in reverse by stop() or a failed start.
  const undo: Array<() => void | Promise<void>> = [];
  let transcriptionWorker: TranscriptionWorker | null = null;
  let embeddingWorker: EmbeddingWorker | null = null;
  let server: ReturnType<typeof Bun.serve> | null = null;
  let stopTimer: ReturnType<typeof setInterval> | null = null;
  /** Mirror managers still starting (initial export): stop waits for them, so none subscribes after it. */
  const mirrorStarts: Promise<unknown>[] = [];
  /** Stands up a vault's mirror manager when its config is enabled (set when the mirror block of start-up runs). */
  let startMirrorFor: (name: string) => void = () => {};
  let stopping: Promise<void> | null = null;

  const stop = (stopOpts: { reason?: string; deadline?: number } = {}): Promise<void> =>
    (stopping ??= (async () => {
      const deadline = stopOpts.deadline ?? 5_000;
      const t0 = Date.now();
      if (stopTimer) clearInterval(stopTimer);
      console.log(`\n[${stopOpts.reason ?? "stop"}] vault shutting down; in-flight hooks: ${defaultHookRegistry.inFlightCount}`);
      // Stop taking requests first and let the ones in flight finish (bounded), then drain what they set off.
      if (server) {
        const s = server;
        const graceful = s.stop(false).then(() => true, () => true);
        const inTime = await Promise.race([graceful, Bun.sleep(deadline * 0.4).then(() => false)]);
        if (!inTime) {
          console.warn("[shutdown] requests still open at the deadline; closing them");
          await s.stop(true);
        }
      }
      // Graceful shutdown — best-effort drain of in-flight note-mutation hooks.
      //
      // Order matters under the event-driven mirror shape (vault#382):
      //   1. Every MirrorManager.stop() runs FIRST (vault#400: drain ALL per-vault
      //      managers, not just one) so they unsubscribe from hooks cleanly +
      //      cancel their debounce timers. Otherwise the registry drain below
      //      would wait on a manager's hook handler that just queued itself after
      //      a final mutation.
      //   2. Then drain hooks + stop the transcription worker in parallel —
      //      neither depends on the other.
      //
      // The whole thing races what is left of the deadline so a stuck handler
      // doesn't hang shutdown indefinitely.
      // Every mirror manager this vault started is told to stop now, before any wait: a manager still in its start
      // sees that and never subscribes or arms a timer afterwards (MirrorManager's generation). The workers and the
      // ticket sweep stop here too, so nothing below that outlives the deadline can touch a vault started after
      // this one in the same process; what the race leaves running only waits on these instances.
      const mirrorStops = listMirrorManagers().map((m) =>
        m.stop().catch((err) =>
          console.warn(`[mirror] stop threw during shutdown (non-fatal): ${(err as Error).message ?? err}`),
        ),
      );
      const transcriptionStop = transcriptionWorker?.stop() ?? Promise.resolve();
      embeddingWorker?.stop();
      const embeddingDrain = embeddingWorker?.drain() ?? Promise.resolve();
      stopAttachmentTicketSweep();
      try {
        await Promise.race([
          (async () => {
            // Mirror stops first — each unsubscribes + cancels its debounce,
            // within its internal soft-settle timeout (250ms); a start still
            // running finishes (and sees it was stopped) before its stop does.
            await Promise.allSettled(mirrorStarts);
            await Promise.all(mirrorStops);
            // Then drain hooks, the transcription worker and an embedding sweep in flight, in parallel.
            await Promise.all([defaultHookRegistry.drain(), transcriptionStop, embeddingDrain]);
          })(),
          // What is left of the deadline, keeping a moment for the databases.
          Bun.sleep(Math.max(100, deadline - (Date.now() - t0) - 300)),
        ]);
      } catch (err) {
        console.error("[shutdown] drain error:", err);
      }
      for (const fn of undo.reverse()) {
        try {
          await fn();
        } catch (err) {
          console.warn("[shutdown] cleanup step failed (non-fatal):", err);
        }
      }
      // Last: every vault database this process opened. Closing the last connection checkpoints the WAL. The
      // embedding setting is read again on the next start, as a new process read it.
      closeAllStores(true);
      resetSharedEmbeddingProvider();
    })());

  try {
    // Load .env before anything reads process.env so transcription and auth
    // settings in ~/.parachute/vault/.env are visible to startup checks.
    ensureConfigDirSync();
    loadEnvFile();

    undo.push(registerConfiguredTriggers());

    // Resolve the transcription engine (`local` | `http` | `off`, honoring
    // `TRANSCRIPTION_ENGINE` and legacy `TRANSCRIPTION_PROVIDER`).
    const providerName = resolveTranscriptionEngine();

    // Shared worker wiring: the event-driven `attachment:created` hot path + the
    // REST-retry registry. Same for whichever engine the worker was built with.
    const wireTranscriptionWorker = (
      worker: TranscriptionWorker,
      readiness?: ReadinessSource,
      reprobe?: TranscriptionReprobeFn | null,
    ): void => {
      undo.push(registerTranscriptionHook(
        defaultHookRegistry,
        worker,
        (store) => getVaultNameForStore(store as never),
      ));
      setTranscriptionWorker(worker, providerName, readiness, reprobe);
      undo.push(() => setTranscriptionWorker(null));
    };

    // Fields the worker needs regardless of engine (queue/retention/context/cleanup).
    const cleanupConfig = resolveTranscriptionCleanupConfig();
    if (!cleanupConfig && process.env.TRANSCRIPTION_CLEANUP_URL?.trim()) {
      console.warn("[transcribe] TRANSCRIPTION_CLEANUP_URL is not an http(s) URL; transcript cleanup stays off");
    }
    const commonWorkerOpts = {
      vaultList: () => servableVaults(),
      getStore: (name: string) => getVaultStore(name),
      resolveAssetsDir: (vault: string) => assetsDir(vault),
      getAudioRetention: (vault: string) => readVaultConfig(vault)?.audio_retention ?? "keep",
      getContextPredicates: (vault: string) => readVaultConfig(vault)?.transcription?.context,
      getTranscriptionDiarize: (vault: string) => readVaultConfig(vault)?.transcription?.diarize,
      ...(cleanupConfig ? { cleanup: cleanupConfig } : {}),
    };

    if (providerName === "off") {
      setTranscriptionReadiness({
        status: "unavailable",
        provider: "off",
        code: "missing_provider",
        reason: "Transcription is turned off (transcription.engine=off).",
        fixCommand: "parachute config set transcription.engine local",
      });
      undo.push(() => setTranscriptionReadiness(null));
      console.log("[transcribe] engine is off (transcription.engine=off)");
    } else if (providerName === "local") {
      // Local whisper.cpp CLIs (`parakeet-cli` / `whisper-cli`).
      // Binaries are resolved through the ladder in `resolve-binary.ts` rather
      // than PATH alone, because a launchd-supervised vault does not inherit a
      // login shell's PATH.
      const model = findModel(resolveTranscriptionModelId());
      if (!model) {
        const msg =
          `TRANSCRIPTION_MODEL="${resolveTranscriptionModelId()}" is not a known model — ` +
          `valid ids: ${TRANSCRIPTION_MODELS.map((m) => m.id).join(", ")}`;
        setTranscriptionReadiness({
          status: "unavailable",
          provider: "local",
          code: "missing_provider",
          reason: msg,
          fixCommand: "parachute-vault transcription install",
        });
        undo.push(() => setTranscriptionReadiness(null));
        console.warn(`[transcribe] ${msg}`);
      } else {
        const binPath = resolveCliBinary(model.engine);
        const modelPath = join(managedModelDir(), model.filename);
        const ffmpegPath = resolveFfmpeg();
        const archCheck = binPath ? checkBinaryArch(binPath) : null;

        const makeLocalReadiness = (wp: WhisperCppProvider): (() => RuntimeTranscriptionReadiness) => () => {
          const st = wp.getProbeState();
          if (st.status === "starting") {
            return {
              status: "starting",
              provider: "local",
              reason: "local transcription engine is starting up (boot probe in progress)",
            };
          }
          if (st.status === "engine_broken") {
            return {
              status: "engine_broken",
              provider: "local",
              reason: st.reason,
              fixCommand: st.fixCommand,
              fingerprint: st.fingerprint,
            };
          }
          return { status: "ready", provider: "local" };
        };

        // A retry's re-probe runs a subprocess in the request; stop() kills it (P1-9).
        const reprobeScope: TranscriptionScope = { cancelled: false };
        undo.push(() => cancelTranscriptionScope(reprobeScope));

        const makeProviderReprobe = (wp: WhisperCppProvider): TranscriptionReprobeFn => async () => {
          const res = await runInTranscriptionScope(reprobeScope, () => wp.reprobeIfChanged());
          if (!res.ok) {
            return {
              ok: false,
              code: "engine_broken",
              reason: res.reason,
              fixCommand: res.fixCommand,
            };
          }
          const avail = await wp.available();
          if (!avail.ok) {
            return {
              ok: false,
              code: avail.code === "engine_broken" ? "engine_broken" : "missing_provider",
              reason: avail.reason ?? "local transcription engine is not ready",
              fixCommand: avail.fixCommand ?? "parachute setup transcription",
            };
          }
          return { ok: true };
        };

        if (archCheck && !archCheck.ok) {
          // Wrong-architecture or corrupt binary on disk: fail honestly at boot
          // without ever spawning it or advertising readiness.
          let latchedFingerprint = engineFingerprint(binPath, modelPath);
          let latchedReason = archCheck.reason;
          let latchedFix = archCheck.fixCommand;
          setTranscriptionReadiness({
            status: "engine_broken",
            provider: "local",
            reason: latchedReason,
            fixCommand: latchedFix,
            // The files as they were found broken; a status read compares
            // against it to tell "still broken" from "changed since".
            fingerprint: latchedFingerprint,
          });
          undo.push(() => setTranscriptionReadiness(null));
          let reprobeInflight: Promise<TranscriptionReprobeResult> | null = null;
          setTranscriptionReprobe(() => {
            if (reprobeInflight) return reprobeInflight;
            const run = (async (): Promise<TranscriptionReprobeResult> => {
              const nextBin = resolveCliBinary(model.engine);
              const currentFp = engineFingerprint(nextBin, modelPath);
              if (currentFp === latchedFingerprint) {
                return { ok: false, code: "engine_broken", reason: latchedReason, fixCommand: latchedFix };
              }
              // Taken away rather than replaced: nothing to probe, and not broken either. The latch stays on the old
              // files, so the next retry after an install probes the new ones.
              const haveModel = existsSync(modelPath);
              if (!nextBin || !haveModel) {
                return {
                  ok: false,
                  code: "missing_provider",
                  reason: `Missing: ${[nextBin ? null : "the transcription engine binary", haveModel ? null : "the model"].filter(Boolean).join(" and ")}.`,
                  fixCommand: "parachute-vault transcription install",
                };
              }
              const nextFfmpeg = resolveFfmpeg();
              const candidate = new WhisperCppProvider({
                binPath: nextBin,
                engine: model.engine,
                modelId: model.id,
                modelPath,
                ffmpegPath: nextFfmpeg,
                resolveBinPath: () => resolveCliBinary(model.engine),
              });
              const probeRes = await runInTranscriptionScope(reprobeScope, () => candidate.startBootProbe());
              // Stopped while the probe ran (stop() killed it): latch nothing, start nothing; undo already ran.
              if (stopping) {
                return { ok: false, code: "missing_provider", reason: "Parachute is stopping." };
              }
              if (!probeRes.ok) {
                latchedFingerprint = currentFp;
                latchedReason = probeRes.reason;
                latchedFix = probeRes.fixCommand;
                setTranscriptionReadiness({
                  status: "engine_broken",
                  provider: "local",
                  reason: latchedReason,
                  fixCommand: latchedFix,
                  fingerprint: latchedFingerprint,
                });
                return { ok: false, code: "engine_broken", reason: latchedReason, fixCommand: latchedFix };
              }
              const avail = await candidate.available();
              if (stopping) {
                return { ok: false, code: "missing_provider", reason: "Parachute is stopping." };
              }
              if (!avail.ok) {
                // Latch these files too, so the next retry doesn't probe them again.
                latchedFingerprint = currentFp;
                latchedReason = avail.reason ?? "local transcription engine is not ready";
                latchedFix = avail.fixCommand ?? "parachute setup transcription";
                setTranscriptionReadiness({
                  status: "engine_broken",
                  provider: "local",
                  reason: latchedReason,
                  fixCommand: latchedFix,
                  fingerprint: latchedFingerprint,
                });
                return {
                  ok: false,
                  code: avail.code === "engine_broken" ? "engine_broken" : "missing_provider",
                  reason: latchedReason,
                  fixCommand: latchedFix,
                };
              }
              // Probe passed after operator replaced the binary/model on disk:
              // stand up the worker live and clear `engine_broken`.
              transcriptionWorker = startTranscriptionWorker({
                ...commonWorkerOpts,
                provider: candidate,
              });
              wireTranscriptionWorker(transcriptionWorker, makeLocalReadiness(candidate), makeProviderReprobe(candidate));
              console.log(`[transcribe] retry re-probe passed → local ready (${model.label}, ${nextBin})`);
              return { ok: true };
            })().finally(() => {
              reprobeInflight = null;
            });
            reprobeInflight = run;
            return run;
          });
          undo.push(() => setTranscriptionReprobe(null));
          console.warn(`[transcribe] engine_broken: ${archCheck.reason}`);
        } else if (binPath && existsSync(modelPath)) {
          const whisperProvider = new WhisperCppProvider({
            binPath,
            engine: model.engine,
            modelId: model.id,
            modelPath,
            ffmpegPath,
            resolveBinPath: () => resolveCliBinary(model.engine),
          });
          transcriptionWorker = startTranscriptionWorker({
            ...commonWorkerOpts,
            provider: whisperProvider,
            runBootProbe: true,
            onBootProbeSettled: (res) => {
              if (res.ok && res.unproven) {
                console.warn(`[transcribe] boot probe inconclusive (${res.unproven}); local engine will be judged at first use`);
              } else if (res.ok) {
                console.log(`[transcribe] boot probe passed → local ready (${model.label}, ${binPath})`);
              } else {
                console.warn(`[transcribe] engine_broken (boot probe failed): ${res.reason}`);
              }
            },
          });
          wireTranscriptionWorker(
            transcriptionWorker,
            makeLocalReadiness(whisperProvider),
            makeProviderReprobe(whisperProvider),
          );
          console.log(`[transcribe] worker started → local (${model.label}, ${binPath}); running boot probe`);
          if (!ffmpegPath) {
            console.warn(
              "[transcribe] ffmpeg was not found — audio still has to be transcoded to 16 kHz mono " +
                "WAV, so transcription will fail until it's installed (`brew install ffmpeg` / `apt install ffmpeg`).",
            );
          }
        } else {
          // Say WHICH piece is missing and where we looked.
          const missing = [
            binPath ? null : `the ${model.engine === "whisper" ? "whisper-cli" : "parakeet-cli"} binary`,
            existsSync(modelPath) ? null : `the model (${model.label}, ${model.sizeMb} MB)`,
          ].filter(Boolean);
          const reason =
            `transcription.engine=local but ${missing.join(" and ")} ` +
            `${missing.length > 1 ? "are" : "is"} missing — run \`parachute-vault transcription install\`.`;
          setTranscriptionReadiness({
            status: "unavailable",
            provider: "local",
            code: "missing_provider",
            reason,
            fixCommand: "parachute-vault transcription install",
          });
          undo.push(() => setTranscriptionReadiness(null));
          console.warn(
            `[transcribe] ${reason} ` +
              `Searched for binaries in: ${candidateBinDirs().slice(0, 4).join(", ")}…`,
          );
        }
      }
    } else {
      // `http` engine — OpenAI-compatible HTTP transcription server.
      // URL resolution: TRANSCRIPTION_URL → legacy SCRIBE_URL → services.json
      // `parachute-scribe`. Token: TRANSCRIPTION_TOKEN → legacy SCRIBE_AUTH_TOKEN.
      const httpUrl = getCachedTranscriptionUrl();
      if (httpUrl) {
        const httpProvider = new HttpTranscriptionProvider({
          url: httpUrl,
          token: resolveTranscriptionToken(),
          model: resolveExplicitTranscriptionModel(),
          httpExtensions: resolveTranscriptionHttpExtensions(),
        });
        transcriptionWorker = startTranscriptionWorker({
          ...commonWorkerOpts,
          provider: httpProvider,
        });
        wireTranscriptionWorker(transcriptionWorker);
        console.log(`[transcribe] worker started → http (${httpUrl})`);
      } else {
        setTranscriptionReadiness({
          status: "unavailable",
          provider: "http",
          code: "missing_provider",
          reason:
            `Engine "${providerName}" has no reachable backend (set transcription.url or TRANSCRIPTION_URL).`,
          fixCommand: "parachute config set transcription.url <url>",
        });
        undo.push(() => setTranscriptionReadiness(null));
        console.warn(
          "[transcribe] NO transcription endpoint is configured — audio attachments " +
            "will be accepted but never transcribed. " +
            `Engine resolved to "${providerName}". Set transcription.url (or TRANSCRIPTION_URL), ` +
            "switch to local transcription with `parachute-vault transcription install`, " +
            "or set `transcription.engine: off` / `auto_transcribe.enabled: false`.",
        );
      }
    }

    // Embedding worker (semantic search MVP — EXPERIMENTAL). Semantic search
    // is OPT-IN as of 0.7.3 (Aaron-ratified): `getSharedEmbeddingProvider()`
    // returns `undefined` unless the operator enabled it (env override
    // `EMBEDDINGS_ENABLED=true`, or the persisted `embeddings_enabled` setting
    // — see `vault-store.ts`). With no provider the worker is constructed +
    // started but every path no-ops immediately (no embed-on-write hook work,
    // no backfill sweep, no ~270MB model download). Once enabled, the event
    // hook embeds on every note create/update (a no-op edit makes zero
    // provider calls — see `embedding-worker.ts`) and the sweep drains the
    // backfill for pre-existing notes.
    embeddingWorker = new EmbeddingWorker({
      provider: getSharedEmbeddingProvider(),
      vaultList: () => servableVaults(),
      getStore: (name: string) => getVaultStore(name),
    });
    undo.push(registerEmbeddingHook(defaultHookRegistry, embeddingWorker, (store) => getVaultNameForStore(store as never)));
    embeddingWorker.start();
    const startedEmbeddings = embeddingWorker;
    undo.push(() => startedEmbeddings.stop());

    // Attachment-ticket sweep (vault#612) — drops expired-unspent tickets from
    // the in-process store so an abandoned mint (an agent that never curls)
    // doesn't sit in memory forever. See src/attachment-tickets.ts.
    startAttachmentTicketSweep();
    undo.push(() => stopAttachmentTicketSweep());

    if (process.env.VAULT_AUTH_TOKEN?.trim()) {
      console.log("[auth] VAULT_AUTH_TOKEN set — server-wide operator bearer active");
    }

    // Legacy GLOBAL api_keys warning (security review — multi-user hardening).
    // Surfaced at boot so the operator rotates/removes cross-vault credentials
    // before multi-user sharing. Warning only — never touches the keys. The
    // logic lives in auth.ts (import-safe + unit-tested); see warnLegacyGlobalApiKeys.
    warnLegacyGlobalApiKeys(readGlobalConfig().api_keys);

    const createdOnFirstBoot =
      opts.firstBoot === false ? false : await firstBootCreate(opts.firstBootVaultName ?? process.env.PARACHUTE_VAULT_NAME);

    // Loud boot warning for vaults squatting a shadowed reserved name (B2 of the
    // 2026-06-09 hub-module-boundary migration). A vault named `admin`/`new`/
    // `assets` (created before the names were reserved) has its entire
    // `/vault/<name>/*` data plane shadowed by reserved hub/daemon routes — warn
    // with the recovery procedure rather than silently serving nothing.
    for (const warning of reservedNameSquatWarnings(listVaults())) {
      console.warn(warning);
    }

    // Every vault's database opens now, or the vault doesn't start (PLAN §2.2: a part that fails to start stops the
    // program, non-zero). Before this, a database that wouldn't open was logged below and served as 500s. A vault
    // paused for a history import stays closed, as the routes keep it.
    // A registered vault whose vault.db is gone (T-700 P0-1) is the exception: it is never made again empty. The
    // others start; it is served as 503 vault_data_missing, and `parachute status` and `doctor` name it.
    const dataMissing = new Set(listVaults().filter(vaultDataMissing));
    for (const vaultName of dataMissing) {
      const e = new VaultDataMissingError(vaultName);
      console.error(`[vault] ERROR: ${e.message} (${e.path})`);
    }
    // A vault.db that is there but damaged (R3-P1-15) is the other exception: one bad file must not take every
    // healthy vault, the hub and MCP down with it. It is left as it is and served as 503 vault_data_unreadable,
    // naming the restore; `parachute status` and `doctor` flag it too.
    const unreadableAtBoot = new Set<string>();
    const openVaults = () => listVaults().filter((n) => !dataMissing.has(n) && !unreadableAtBoot.has(n));
    for (const vaultName of openVaults()) {
      try {
        getVaultStore(vaultName);
      } catch (err) {
        if (err instanceof VaultImportPausedError) continue;
        if (err instanceof VaultDataUnreadableError) {
          unreadableAtBoot.add(vaultName);
          console.error(`[vault] ERROR: ${err.message}`);
          continue;
        }
        throw new Error(`vault "${vaultName}" could not open its database: ${(err as Error).message ?? err}`);
      }
    }

    // Migrate tag schemas from vault.yaml → DB for each vault.
    // Only inserts schemas that don't already exist in the DB (safe across restarts).
    for (const vaultName of openVaults()) await migrateTagSchemasFor(vaultName);

    // Migrate existing API keys from config.yaml → per-vault token tables (idempotent)
    {
      const globalCfg = readGlobalConfig();
      for (const vaultName of openVaults()) migrateKeysFor(vaultName, globalCfg);
    }

    // Load persisted runtime triggers for each vault and register them
    // vault-scoped on the shared hook registry (frictionless-channel-setup PR 1).
    // Runs alongside the config.yaml trigger registration above; config.yaml
    // triggers stay global, these fire only for their own vault. Survives
    // restart — the `triggers` table is the source of truth. Per-vault failure
    // is isolated so one bad vault can't block the others.
    {
      let totalTriggers = 0;
      for (const vaultName of openVaults()) totalTriggers += loadTriggersFor(vaultName);
      if (totalTriggers === 0) {
        console.log("[triggers] no persisted runtime triggers");
      }
      undo.push(() => clearLiveTriggers());
    }

    const port = opts.port ?? resolveVaultPort({ env: process.env });
    if (opts.port === undefined && process.env.PORT?.trim() && parsePort(process.env.PORT) === undefined) {
      console.warn(`[config] PORT=${JSON.stringify(process.env.PORT)} is not a port from 1 to 65535; using ${port}`);
    }
    const hostname = opts.hostname ?? resolveBindHostname();

    // ---------------------------------------------------------------------------
    // Mirror lifecycle — per-vault (vault#400).
    //
    // Before vault#400 the server stood up a SINGLE mirror manager bound to the
    // mirror-owning vault (default/first), and every mirror route resolved to it
    // — so every vault's mirror page showed the default vault's config + git
    // remote. Now each vault gets its OWN config (`data/<vault>/mirror-config.yaml`)
    // + its OWN manager. Boot:
    //
    //   1. Migrate the legacy SERVER-WIDE credentials file (vault#399) + the
    //      legacy server-wide `mirror:` config block (vault#400) to the
    //      mirror-owning vault (default/first). Other vaults start unconfigured.
    //   2. Install the lazy-build factory so routes can stand up a manager for
    //      any vault on first request (handles a vault configured at runtime
    //      without a restart).
    //   3. Iterate ALL vaults; for each whose per-vault config has
    //      `enabled: true`, build + register + start its manager. Per-vault
    //      failure is logged + isolated — one vault's mirror error never breaks
    //      another vault's mirror or the vault server's serving path.
    // ---------------------------------------------------------------------------
    {
      // Canonicalized in `mirror-deps.ts:resolveMirrorVaultName` — the binding
      // rule (default_vault → first listed vault → null) lives in exactly one
      // place. Post-vault#400 it's only used for migration attribution.
      const mirrorVaultName = resolveMirrorVaultName(listVaults);

      // vault#399: migrate the legacy SERVER-WIDE credentials file to the
      // per-vault layout, attributed to the mirror-owning vault. Idempotent +
      // safe (no-op when no legacy file / already migrated; legacy file renamed
      // `.bak`, never deleted). Runs even with no vaults (no-op).
      try {
        migrateLegacyServerWideCredentials(mirrorVaultName);
      } catch (err) {
        console.warn(
          `[mirror] legacy credential migration failed (non-fatal): ${(err as Error).message ?? err}`,
        );
      }

      // vault#400: migrate the legacy server-wide `mirror:` CONFIG block from
      // config.yaml to the mirror-owning vault's per-vault config file. The
      // legacy block is commented out in place (preserved for reference), never
      // silently dropped. Idempotent: no-op when no block / target already
      // configured. (#399 already moved credentials — we do NOT re-migrate them.)
      try {
        migrateLegacyServerWideConfig(
          readGlobalConfig().mirror,
          mirrorVaultName,
          () => commentOutLegacyMirrorBlockFile(GLOBAL_CONFIG_PATH),
        );
      } catch (err) {
        console.warn(
          `[mirror] legacy config migration failed (non-fatal): ${(err as Error).message ?? err}`,
        );
      }

      // Install the lazy-build factory so routes can stand up a per-vault manager
      // on demand (a vault configured at runtime works without a restart).
      setMirrorManagerFactory((name) => new MirrorManager(buildMirrorDeps(name)));
      undo.push(() => {
        setMirrorManagerFactory(null);
        for (const name of listVaults()) setMirrorManager(name, null);
      });

      // Stand up every vault whose per-vault config is enabled. Don't block
      // server startup on slow initial exports — kick each off in the background.
      const vaults = openVaults();
      if (listVaults().length === 0) {
        console.log("[mirror] no vaults yet — managers stand up when a vault is made");
      }
      startMirrorFor = (name) => {
        let cfg;
        try {
          cfg = readMirrorConfigForVault(name);
        } catch (err) {
          console.warn(`[mirror] could not read config for vault "${name}" (skipping): ${(err as Error).message ?? err}`);
          return;
        }
        if (!cfg?.enabled) return; // unconfigured / disabled → no manager work
        try {
          const mgr = new MirrorManager(buildMirrorDeps(name));
          setMirrorManager(name, mgr);
          const starting = mgr
            .start()
            .then((status) => {
              if (!status.enabled && status.last_error) {
                console.warn(`[mirror] vault "${name}" startup error: ${status.last_error}`);
              }
            })
            .catch((err) => {
              console.warn(`[mirror] vault "${name}" startup threw: ${(err as Error).message ?? err}`);
            });
          mirrorStarts.push(starting);
        } catch (err) {
          // Isolated per-vault: one vault's failure never touches others.
          console.warn(`[mirror] vault "${name}" manager construction failed: ${(err as Error).message ?? err}`);
        }
      };
      for (const name of vaults) startMirrorFor(name);
    }

    // Vaults made or deleted while this server runs (a person's `parachute-vault create`, the hub's POST and DELETE
    // /vaults): the filesystem is the registry, so each is noticed on the next request that names a vault, or within
    // a few seconds. A new vault gets what boot gave the others (its migrations, its triggers, its mirror); a deleted
    // one lets go of its open database, triggers and mirror, so the same name made again starts empty. No restart.
    // Each vault is known by its identity (its database file's device, inode and birth time), so a delete and a
    // make again under one name between two looks is still seen: forget the old, then set up the new.
    const known = new Map<string, string | null>(listVaults().map((n) => [n, vaultIdentity(n)]));
    const syncVaults = (now: string[] = listVaults()): void => {
      const present = new Set(now);
      for (const name of [...known.keys()]) {
        const id = present.has(name) ? vaultIdentity(name) : null;
        if (present.has(name) && (id === null || known.get(name) === null || id === known.get(name))) {
          if (known.get(name) === null && id !== null) known.set(name, id);
          // Its vault.db missing at boot and put back since: set it up as boot would have (triggers, mirror).
          if (id !== null && dataMissing.delete(name)) void bootNewVault(name, startMirrorFor, () => known.has(name));
          // Its vault.db damaged at boot and repaired in place since (the file changed): set it up as boot would have.
          if (unreadableAtBoot.has(name) && vaultUnreadable(name) === null) {
            // Opened now: still damaged, it is marked again (and stays here for the next change); else set it up.
            let readable = true;
            try { getVaultStore(name); } catch (err) { if (err instanceof VaultDataUnreadableError) readable = false; }
            if (readable) {
              unreadableAtBoot.delete(name);
              void bootNewVault(name, startMirrorFor, () => known.has(name));
            }
          }
          continue;
        }
        known.delete(name);
        dataMissing.delete(name); // gone: whatever comes under this name later is a new vault
        unreadableAtBoot.delete(name);
        forgetVault(name, (n) => subscribeWs.closeVault(n));
      }
      for (const name of present) {
        if (known.has(name)) continue;
        // Its vault.yaml written, its vault.db not yet (a first boot mid-way): set up at a later look, once it is.
        if (vaultIdentity(name) === null) continue;
        dataMissing.delete(name);
        known.set(name, vaultIdentity(name));
        void bootNewVault(name, startMirrorFor, () => known.has(name));
      }
    };
    // A store opened for a vault whose files were replaced (any door: root /mcp, a worker): forget the old vault's
    // triggers, mirror and sockets before the new store is handed out, then set the new vault up.
    setVaultReplacedHandler((name) => {
      known.delete(name);
      dataMissing.delete(name);
      unreadableAtBoot.delete(name);
      forgetVault(name, (n) => subscribeWs.closeVault(n));
      known.set(name, null);
      void Promise.resolve().then(() => {
        if (!listVaults().includes(name)) { known.delete(name); return; }
        known.set(name, vaultIdentity(name));
        return bootNewVault(name, startMirrorFor, () => known.has(name));
      });
    });
    undo.push(() => setVaultReplacedHandler(null));

    // T-668 Phase 2.3: the notification outbox drain (push-outbox.ts) — woken by each notification write, and on a
    // timer for what came due while the box was off; plus the hourly purge of expired notifications.
    const pushOutbox = startPushOutbox({
      openVaults: () => openVaultStores(),
      getStore: (name) => {
        try {
          return getVaultStore(name);
        } catch {
          return null;
        }
      },
    });
    setNotificationWake((name) => pushOutbox.wake(name));
    undo.push(() => {
      setNotificationWake(null);
      pushOutbox.stop();
    });
    const syncTimer = setInterval(() => syncVaults(), VAULT_SYNC_MS);
    syncTimer.unref?.();
    undo.push(() => clearInterval(syncTimer));

    // Live-query WebSocket binding (WS-hibernation migration Phase 3). Same
    // subscription contract as the SSE route, WebSocket transport. Handlers +
    // upgrade decision live in ws-server.ts; the per-vault WS cap is closure state
    // there. Advertised via `"websocket": true` in `.parachute/module.json` so the
    // hub ws-bridge admits the upgrade.
    const subscribeWs = createSubscribeWsBinding();

    server = Bun.serve({
      port,
      hostname,
      idleTimeout: 120, // seconds — webhook triggers can take a while
      // vault#588 FIX 2 — explicit transport-level body-size ceiling. Without
      // this, Bun's *default* maxRequestBodySize (128MB) is the only backstop
      // for a chunked request with no Content-Length header (the app-level JSON
      // cap in parseJsonBody's post-parse branch still buffers the full body
      // first). MAX_REQUEST_BODY_BYTES is MAX_UPLOAD_BYTES (100MB) + headroom —
      // see its doc comment in routes.ts for the reconciliation with the
      // /upload and JSON-body app-level caps.
      maxRequestBodySize: MAX_REQUEST_BODY_BYTES,
      websocket: subscribeWs.handlers,
      async fetch(req, server) {
        const url = new URL(req.url);
        const path = url.pathname;

        const corsHeaders = {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
          // The Mcp-* request headers are what a browser MCP client sends after it has connected
          // (`Mcp-Protocol-Version` on every call; `Mcp-Method` and `Mcp-Name` from the 2026 revision). Without them
          // here the browser's preflight fails and a web app can list tools on Parachute Cloud but not on a box.
          // The same list as cloud's vault worker; the door contracts compare the two (suites/door/rest.test.ts).
          "Access-Control-Allow-Headers": "Content-Type, Authorization, X-API-Key, Mcp-Session-Id, Mcp-Protocol-Version, Mcp-Method, Mcp-Name",
          // Expose response headers a BROWSER-based MCP client (e.g. claude.ai) must
          // read cross-origin: `WWW-Authenticate` carries the RFC 9728 auth challenge
          // (the `resource_metadata` PRM URL) the client follows to discover the auth
          // server — without exposing it, the browser's fetch() can't see it and the
          // OAuth flow never starts ("Couldn't register with the sign-in service").
          // `Mcp-Session-Id` is the streamable-HTTP MCP session the client echoes
          // back. (Claude Code is a CLI → no CORS → unaffected. The hub already
          // exposes WWW-Authenticate; this matches it on the resource server.)
          "Access-Control-Expose-Headers": "WWW-Authenticate, Mcp-Session-Id, Deprecation, Link, X-Parachute-Warnings",
        };
        // Every /api/notes answer, success or error, says the route is leaving (SPEC §5.1; gone at 1.0):
        // `Deprecation: true` and a `Link` to its /api/records successor (added to any Link the route set). A browser
        // app can read both (Expose-Headers above).
        const leaving = notesDeprecationHeaders(path);
        const said = (r: Response): Response => {
          if (leaving) {
            r.headers.set("Deprecation", leaving.Deprecation);
            r.headers.append("Link", leaving.Link);
          }
          return r;
        };

        if (req.method === "OPTIONS") {
          return new Response(null, { status: 204, headers: corsHeaders });
        }

        // Same-box immediate revocation push (P1-7): loopback-only, authenticated by VAULT_AUTH_TOKEN or a
        // hub-signed JWT carrying `parachute:revocations:push`. Immediately closes every live WS authenticated by the
        // revoked jti(s) and drops the vault's revocation cache without waiting for the periodic B2 sweep.
        if (path === "/internal/revocations") {
          if (req.method !== "POST") {
            return Response.json({ error: "method_not_allowed" }, { status: 405, headers: { allow: "POST" } });
          }
          const peer = server.requestIP(req)?.address ?? "";
          if (peer !== "127.0.0.1" && peer !== "::1" && peer !== "::ffff:127.0.0.1") {
            return Response.json({ error: "forbidden", message: "loopback only" }, { status: 403 });
          }
          const authHeader = req.headers.get("authorization");
          const bearer = authHeader && /^Bearer\s+/i.test(authHeader) ? authHeader.replace(/^Bearer\s+/i, "").trim() : "";
          if (!bearer) {
            return Response.json({ error: "unauthorized" }, { status: 401 });
          }
          const envToken = process.env.VAULT_AUTH_TOKEN?.trim() ?? "";
          let authorized = false;
          if (envToken.length > 0) {
            const a = Buffer.from(bearer, "utf8");
            const b = Buffer.from(envToken, "utf8");
            if (a.length === b.length && crypto.timingSafeEqual(a, b)) authorized = true;
          }
          if (!authorized) {
            try {
              const claims = await validateHubJwt(bearer);
              // The hub's push-only scope (hub vault-revocation-push.ts REVOCATION_PUSH_SCOPE): good for this route only.
              if (!claims.scopes.includes("parachute:revocations:push")) {
                return Response.json({ error: "insufficient_scope" }, { status: 403 });
              }
              authorized = true;
            } catch (err) {
              if (err instanceof HubJwtError && isTransientHubAuthError(err)) {
                return transientHubAuthErrorResponse(err);
              }
              return Response.json({ error: "unauthorized" }, { status: 401 });
            }
          }
          let body: unknown;
          try {
            body = await req.json();
          } catch {
            return Response.json({ error: "invalid_request", message: "body must be JSON" }, { status: 400 });
          }
          const rawJtis = (body && typeof body === "object" && "jtis" in body) ? (body as { jtis: unknown }).jtis : undefined;
          if (!Array.isArray(rawJtis) || rawJtis.length > 1000) {
            return Response.json({ error: "invalid_request", message: "jtis must be an array (max 1000)" }, { status: 400 });
          }
          const jtis = rawJtis.filter((j): j is string => typeof j === "string" && j.length > 0 && j.length <= 256);
          const closed = subscribeWs.revokeTokens(jtis);
          return Response.json({ ok: true, revoked: jtis.length, closed }, { status: 200 });
        }

        // Refuse before WS upgrade and before any route can open/maintain a paused DB.
        const vaultSegment = /^\/vault\/([^/]+)/.exec(path)?.[1];
        const vaultsNow = vaultSegment ? listVaults() : null;
        if (vaultsNow) syncVaults(vaultsNow);
        if (vaultSegment && vaultsNow!.includes(vaultSegment)) {
          try { assertVaultNotPaused(vaultSegment); }
          catch (err) {
            if (!(err instanceof VaultImportPausedError)) throw err;
            return said(Response.json({ error_type: err.error_type, message: err.message }, { status: 503, headers: corsHeaders }));
          }
          // Its database gone (T-700 P0-1): every door answers 503 naming it, before any route could make it again empty.
          if (vaultDataMissing(vaultSegment)) return said(vaultUnavailableResponse(new VaultDataMissingError(vaultSegment), corsHeaders)!);
          // Its database damaged (R3-P1-15): 503 naming the restore, until the file changes.
          const damaged = vaultUnreadable(vaultSegment);
          if (damaged) return said(vaultUnavailableResponse(damaged, corsHeaders)!);
        }

        // Live-query WebSocket upgrade — detected BEFORE the fetch pipeline because
        // WS upgrades don't traverse `route()`. Non-upgrade requests (incl. a
        // straggler non-WS GET /subscribe, which now gets a 410 Gone in routing.ts —
        // the SSE transport was removed in Phase 5) fall straight through unchanged.
        if (isWebSocketUpgrade(req)) {
          const verdict = subscribeWs.tryUpgrade(req, server, path);
          if (verdict.kind === "upgraded") return undefined; // Bun owns the socket now
          if (verdict.kind === "response") {
            for (const [k, v] of Object.entries(corsHeaders)) {
              verdict.response.headers.set(k, v);
            }
            return verdict.response;
          }
          // "pass" → not a subscribe WS upgrade; fall through to the pipeline.
        }

        try {
          const start = Date.now();
          const response = await route(req, path);
          const ms = Date.now() - start;
          console.log(`${req.method} ${path} ${response.status} ${ms}ms`);
          for (const [k, v] of Object.entries(corsHeaders)) {
            response.headers.set(k, v);
          }
          return said(response);
        } catch (err) {
          if (err instanceof VaultImportPausedError || err instanceof MirrorRetiredError) {
            return said(Response.json({ error_type: err.error_type, message: err.message }, { status: err.status, headers: corsHeaders }));
          }
          const unavailable = vaultUnavailableResponse(err, corsHeaders);
          if (unavailable) return said(unavailable);
          console.error(`[${req.method} ${path}]`, err);
          return said(Response.json(
            { error: "Internal server error" },
            { status: 500, headers: corsHeaders },
          ));
        }
      },
    });
    const startedAt = new Date().toISOString();

    console.log(`Parachute Vault server listening on http://${hostname}:${server.port}`);

    // vault#266 — self-register manifest + installDir into services.json so
    // hub's discovery / admin SPA can find vault without a `parachute install
    // vault` round-trip. Idempotent (re-runs produce the same row when nothing
    // changed); never throws (boot must not fail on bookkeeping). The merge-
    // preserving `upsertService` ensures any hub-stamped fields on the row
    // survive — see self-register.ts header for the v0.6 vs v0.7 design note.
    // Runs after the bind: a serve that fails on a taken port must not leave that
    // port on the row, which is where the hub looks for the vault.
    if (opts.selfRegister !== false && ((opts.selfRegister ?? true) === true || createdOnFirstBoot)) {
      selfRegister({ version: pkg.version, port: server.port });
    }

    // Filesystem-sentinel shutdown: `parachute-vault stop` writes
    // `~/.parachute/vault/stop.signal`; we poll for it and stop when it
    // appears. Useful when no signal channel is available — Docker exec, foreground
    // runs without a TTY, scripts that can't manage PIDs. Any stale sentinel is
    // removed before we start polling so a previous `stop` can't pre-empt this boot.
    const STOP_POLL_MS = 500;
    try {
      if (existsSync(stopSignalPath())) rmSync(stopSignalPath(), { force: true });
    } catch (err) {
      console.warn("[stop-signal] could not clear stale sentinel:", err);
    }
    stopTimer = setInterval(() => {
      if (!existsSync(stopSignalPath())) return;
      try {
        rmSync(stopSignalPath(), { force: true });
      } catch (err) {
        console.warn("[stop-signal] could not remove sentinel:", err);
      }
      console.log("[stop-signal] stop file seen");
      opts.onStopFile?.();
    }, STOP_POLL_MS);
    stopTimer.unref();

    return { port: server.port ?? port, hostname, startedAt, revokeTokens: subscribeWs.revokeTokens, stop };
  } catch (err) {
    await stop({ reason: "start failed" });
    throw err;
  }
}

/**
 * First-boot vault creation — ONLY when PARACHUTE_VAULT_NAME is explicitly
 * set in the environment (or passed in). (#478 Part 2) Returns true when it
 * created a vault.
 *
 * The hub setup wizard and `parachute init --vault-name <name>` both spawn
 * the vault server with PARACHUTE_VAULT_NAME=<operator-chosen-name>; that
 * env var is the load-bearing signal that an external orchestrator has
 * decided what the first vault should be called. With the env var unset the
 * server boots with zero vaults and stays that way — no silent "default"
 * — so a fresh install without a wizard can't accidentally squash an
 * explicit later `parachute-vault create <name>` call.
 *
 * Gated on the `auto_create: false` marker (2026-06-09 hub-module-boundary
 * migration): `parachute-vault remove` writes it when the operator deletes
 * their LAST vault, so an explicit empty-the-server action isn't silently
 * undone by a resurrection with fresh credentials on the next boot. Fresh
 * installs have no config.yaml — no marker — so the env-var-driven path
 * still works on a clean box.
 */
export async function firstBootCreate(requestedName: string | undefined): Promise<boolean> {
  if (listVaults().length > 0) return false;
  const globalConfig = readGlobalConfig();
  if (!bootAutoCreateAllowed(globalConfig)) {
    console.log(
      '[vault first-boot] auto-create disabled (auto_create: false in config.yaml — the last vault was removed deliberately). Create one with: parachute-vault create <name>',
    );
  } else if (!globalConfig.default_vault) {
    const firstBoot = resolveFirstBootVaultName(requestedName);
    if (firstBoot.source === "env") {
      // PARACHUTE_VAULT_NAME explicitly set + valid — create the named vault.
      console.log(`[vault first-boot] PARACHUTE_VAULT_NAME=${firstBoot.name} — creating vault`);
      const vaultName = firstBoot.name;
      // No key (0.9.1, T-446): first boot used to mint a write-level `pvk_` key into vault.yaml AND config.yaml and
      // print it here. The way in is the account (sign in, OAuth, named keys) on a box, and VAULT_AUTH_TOKEN or a
      // hub-signed token on a standalone vault, the same as for `parachute-vault create`.
      writeVaultConfig({ name: vaultName, api_keys: [], created_at: new Date().toISOString() });
      globalConfig.default_vault = vaultName;
      writeGlobalConfig(globalConfig);
      console.log(
        `Auto-created vault "${vaultName}" (no API key is made: sign in on the hub and connect with OAuth or a named key, or set VAULT_AUTH_TOKEN on a vault without a hub)`,
      );
      // Touch the store so the vault's SQLite DB + schema are initialized.
      // New vaults start empty (T-476): no starter notes or tags are seeded by
      // default; packs remain opt-in via `add-pack`. Unlike createVault() in cli.ts
      // (database first, vault.yaml last, T-601), first boot writes vault.yaml first; vaultMadeHere covers
      // the gap in this process.
      getVaultStore(vaultName);
      return true;
    } else if (firstBoot.source === "env-invalid") {
      // PARACHUTE_VAULT_NAME was set but failed validation — do NOT silently
      // fall back to "default". Log the problem and stay empty so the operator
      // sees the misconfiguration instead of a phantom vault.
      console.warn(
        `[vault first-boot] PARACHUTE_VAULT_NAME=${JSON.stringify(firstBoot.rawValue)} is invalid (${firstBoot.reason}) — server starting with zero vaults. Fix the env var, or create one via the admin wizard, parachute init --vault-name <name>, or parachute-vault create <name>.`,
      );
    } else {
      // PARACHUTE_VAULT_NAME unset — stay empty. No silent "default".
      console.log(
        '[vault first-boot] no vaults and PARACHUTE_VAULT_NAME unset — staying empty. Create one via the admin wizard, parachute init --vault-name <name>, or parachute-vault create <name>.',
      );
    }
  } else {
    // Stale config: default_vault is set but no vault DB exists on disk, so
    // first-boot create is skipped. Without a log line the server would boot
    // empty and silent here, which is confusing. (#478 Part 2)
    console.warn(
      '[vault first-boot] config.yaml has default_vault set but no vaults exist on disk — skipping first-boot create. Create one with: parachute-vault create <name>',
    );
  }
  return false;
}
