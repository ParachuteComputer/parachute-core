import { assertVaultNotPaused } from "./mirror-config.ts";
/**
 * Vault store management — opens and caches per-vault SQLite stores.
 *
 * BunStore is an alias for SqliteStore from core. They share the same
 * implementation to avoid duplicating wikilink hooks and other behavior.
 */

import { assetsDir, configRoot, readEnvFile, readVaultConfig, vaultDbPath, vaultConfigPath, vaultMadeHere, vaultDbMade } from "./config.ts";
import { listAssetFiles, releaseAssetIfUnheld } from "./asset-paths.ts";
import { restoreWays } from "./backup-health.ts";
import { commandName } from "./vault-name.ts";
import { invalidateUsageCache } from "./usage.ts";
import { SqliteStore } from "../core/src/store.ts";
import { defaultHookRegistry } from "../core/src/hooks.ts";
import type { Store } from "../core/src/types.ts";
import type { EmbeddingProvider } from "../core/src/embedding/provider.ts";
import { buildEmbeddingProvider } from "./embedding/select.ts";
import { readGlobalConfig } from "./config.ts";
import { openVaultDb } from "./db.ts";
import { installLinkScopeResolver } from "./link-scope.ts";
import { existsSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { enqueueNotification } from "../core/src/notification-outbox.ts";

/**
 * The honest hint `semanticSearch` surfaces when semantic search is OFF
 * (the 0.7.3 opt-in default). Points the operator at both the env override
 * and the persisted settings toggle — see `src/embedding/select.ts`.
 */
export const EMBEDDINGS_DISABLED_REASON =
  "semantic search is off — it is opt-in as of 0.7.3; enable it with EMBEDDINGS_ENABLED=true, or set embeddings_enabled: true in ~/.parachute/vault/config.yaml, then restart the vault";

export { SqliteStore as BunStore };
export { defaultHookRegistry };

/** Cache of open vault stores. */
const stores = new Map<string, SqliteStore>();

/** Reverse lookup: store instance → vault name. Used by hooks that need to
 *  resolve the vault's assets directory from the store handle. */
const storeToVault = new WeakMap<SqliteStore, string>();

/**
 * The one shared `EmbeddingProvider` instance for this process (semantic
 * search MVP, EXPERIMENTAL). Unlike `defaultTranscriptionProvider()`
 * (resolved fresh per call — transcription providers are cheap stateless
 * wrappers), this is memoized deliberately: the bundled floor tier
 * (`onnx-transformers.ts`) lazy-loads a ~34MB ONNX model on first use, and
 * every vault this server hosts should share that ONE loaded model rather
 * than each vault's `Store` triggering its own separate load. Resolved
 * from `process.env` on first access (so `.env` loaded via
 * `loadEnvFile()` in `server.ts` is visible) and reused for every
 * subsequent vault opened this process.
 *
 * `undefined` is a legitimate, cacheable resolution — semantic search is
 * OFF by default (opt-in as of 0.7.3), so the common case is "no provider,"
 * not "not resolved yet." A separate `resolved` flag (rather than null-
 * checking the provider itself) distinguishes the two, so a disabled vault
 * doesn't re-run `buildEmbeddingProvider()` on every call.
 *
 * Resolution threads the persisted `embeddings_enabled` config.yaml setting
 * in as the default, with the `EMBEDDINGS_ENABLED` env var as the override
 * (see `select.ts`'s `resolveEmbeddingsEnabled`). Because it's memoized at
 * first access, flipping the setting takes effect on the next server start.
 */
let sharedEmbeddingProvider: EmbeddingProvider | undefined;
let sharedEmbeddingProviderResolved = false;

/** The shared embedding provider (see `sharedEmbeddingProvider`'s doc comment). `undefined` when semantic search is off (the opt-in default). */
export function getSharedEmbeddingProvider(): EmbeddingProvider | undefined {
  if (!sharedEmbeddingProviderResolved) {
    sharedEmbeddingProvider = buildEmbeddingProvider(process.env, {
      persistedEnabled: readGlobalConfig().embeddings_enabled,
    });
    sharedEmbeddingProviderResolved = true;
  }
  return sharedEmbeddingProvider;
}

/**
 * Whether semantic search is LIVE in this running process right now — i.e.
 * the boot-resolved shared provider is present. This is the honest
 * "currently active" signal the admin settings surface reports, distinct
 * from the *persisted* `embeddings_enabled` setting: because the provider
 * is memoized at boot (into every open store + the embedding worker),
 * flipping the persisted setting does NOT change this until the next
 * server restart. The admin toggle compares this against the freshly
 * resolved effective state to tell the operator when a restart is pending
 * (see `src/embeddings-routes.ts`).
 */
export function isSharedEmbeddingProviderActive(): boolean {
  return getSharedEmbeddingProvider() !== undefined;
}

/**
 * Force a fresh provider on the next `getSharedEmbeddingProvider()` call: a vault stopping inside a longer-lived
 * process (`parachute-core serve`), so its next start reads the setting again as a new process did.
 */
export function resetSharedEmbeddingProvider(): void {
  sharedEmbeddingProvider = undefined;
  sharedEmbeddingProviderResolved = false;
}

/** Test-only: force a fresh provider on the next `getSharedEmbeddingProvider()` call. */
export function resetSharedEmbeddingProviderForTests(): void {
  resetSharedEmbeddingProvider();
}

/** The database file's inode when each cached store was opened: a file deleted and made again under one name is a different vault. */
const storeFile = new Map<string, string>();

/** Who this vault's database file is: device, inode and birth time. A deleted and re-made vault differs even if the filesystem reuses the inode. Null when there is no file. */
export function vaultIdentity(name: string): string | null {
  try {
    const st = statSync(vaultDbPath(name));
    return `${st.dev}:${st.ino}:${st.birthtimeMs}`;
  } catch {
    return null;
  }
}

/** T-668 Phase 2.3: the running server's outbox drain, woken after a notification's write commits (push-outbox.ts). */
let notificationWake: ((name: string) => void) | null = null;
export function setNotificationWake(fn: ((name: string) => void) | null): void {
  notificationWake = fn;
}

/** Every vault store open in this process, by name. */
export function openVaultStores(): [string, SqliteStore][] {
  return [...stores.entries()];
}

let replacedHandler: ((name: string) => void) | null = null;

/**
 * The running server's cleanup for a vault whose files were replaced (triggers, mirror, sockets of the old one).
 * `getVaultStore` calls it before handing out the new store, so every door that opens a store is covered.
 */
export function setVaultReplacedHandler(fn: ((name: string) => void) | null): void {
  replacedHandler = fn;
}

/** Close and forget a vault's cached store (the vault was deleted). The files are not touched. */
export function evictVaultStore(name: string): void {
  const store = stores.get(name);
  stores.delete(name);
  storeFile.delete(name);
  if (!store) return;
  try { store.db.close(); } catch {}
}

/** A vault is being made over an old one right now; the caller should retry in a moment (served as 503 + Retry-After). */
export class VaultBeingMadeError extends Error {
  readonly error_type = "vault_being_made";
  readonly status = 503;
  readonly retryAfterSeconds = 1;
  constructor(name: string) {
    super(`vault "${name}" is being made; try again in a moment`);
    this.name = "VaultBeingMadeError";
  }
}

/** Text in quotes, on one line, with no control characters, nor the backtick a message puts round commands. */
const quoted = (s: string) => JSON.stringify(s).replace(/[`\p{C}\p{Zl}\p{Zp}]/gu, (c) => `\\u{${c.codePointAt(0)!.toString(16)}}`);
/** A path that holds the vault's name, as text: quoted unless the name is a plain one. */
const named = (vault: string, path: string) => (commandName(vault) ? path : quoted(path));

/** Whether what is beside the home is on another disk, or the root: gone with a container (hub shell-word.ts topOfDisk). */
function topOfDisk(): boolean {
  const home = resolve(configRoot());
  const parent = dirname(home);
  try {
    return parent === dirname(parent) || statSync(home).dev !== statSync(parent).dev;
  } catch {
    return true;
  }
}

/**
 * How a lost vault comes back: `command`, and `how` in words (a phrase that ends its sentence). Beside the others only
 * when core says `restore` takes that; both ways, and why, when there is no core to ask. The folder of a shared
 * ASSETS_DIR is left to fill in: a 503 goes to callers not yet known, so it names no path.
 */
function wayBack(vault: string): { command: string; how: string } {
  const named = commandName(vault);
  // A backup copies attachments by the vault's database, and `vault rm` deletes the folder: so its folder is copied first.
  const first = `first copy its folder aside, since a backup doesn't copy the attachments of a vault whose database is lost or damaged${named ? `: \`cp -a "\${PARACHUTE_HOME:-$HOME/.parachute}/vault/data/${vault}" "\${PARACHUTE_HOME:-$HOME/.parachute}${topOfDisk() ? "/" : "-"}${vault}-kept-${new Date().toISOString().slice(0, 19).replace(/[-:]/g, "")}"\`` : ""}. Then`;
  const more = "If more than one vault is lost, or you restored this one already, run `parachute doctor` first and do what it says.";
  const ways = restoreWays(vault);
  if (named && ways?.as) {
    const command = `parachute restore <snapshot> --vault ${vault} --as ${ways.as}`;
    return { command, how: `${first} restore it beside the others while Parachute runs: \`${command}\`. ${ways.after}. ${more}` };
  }
  // An ASSETS_DIR in vault/.env has to be said to the restore; one in the environment is the server's, maybe not the shell's.
  const sayDir = readEnvFile().ASSETS_DIR !== undefined || !!process.env.ASSETS_DIR;
  const whole = `${sayDir ? "ASSETS_DIR=<its full path> " : ""}parachute restore <snapshot>`;
  const why = !named
    ? "Its name isn't a valid vault name, so no command is given for it alone."
    : ways
      ? "A vault restored beside the others here wouldn't keep its attachments to itself (ASSETS_DIR, or a link, leads elsewhere), so that is refused; docs/BACKUPS.md says how to restore just this one into a home of its own."
      : `Or, unless the vaults here share one folder of attachments (ASSETS_DIR), which refuses it, restore just this one beside the others: \`parachute restore <snapshot> --vault ${vault} --as <new-name>\`.`;
  return {
    command: `parachute stop && ${whole}`,
    how: `${first} stop Parachute and restore the whole home: \`${whole}\`, with a snapshot that holds this vault (every other vault goes back to that snapshot too). ${why} ${more}`,
  };
}

/**
 * A registered vault (its vault.yaml is there) whose vault.db is not on disk (T-700 P0-1). Opening it would make an
 * empty database in its place, and everything that follows (the mirror, a backup, an app syncing) would take the
 * empty one for the truth. So it is never opened: served as 503 until its database is put back.
 */
export class VaultDataMissingError extends Error {
  readonly error_type = "vault_data_missing";
  readonly status = 503;
  /** The file, absolute: for the server's log, never an HTTP answer. */
  readonly path: string;
  /** The file relative to the home (`vault/data/<name>/vault.db`): what an answer names. */
  readonly missing: string;
  constructor(readonly vault: string) {
    const missing = `vault/data/${vault}/vault.db`;
    super(
      `vault ${quoted(vault)} is registered but its database (${named(vault, missing)} in the Parachute home) is missing; nothing was created in its place. ` +
        `Check the backups (\`parachute backup verify\`; \`parachute restore\` lists the snapshots), then ` +
        `put vault.db back and restart Parachute, or ${wayBack(vault).how}`,
    );
    this.name = "VaultDataMissingError";
    this.path = vaultDbPath(vault);
    this.missing = missing;
  }
}

/**
 * A registered vault whose vault.db is there but can't be read as a database (R3-P1-15): overwritten, truncated,
 * corrupted. It isn't opened again and nothing is made in its place; the other vaults, the hub and MCP serve as
 * usual, and this one answers 503 naming it and the way back until its file changes (a restore, a file put back).
 */
export class VaultDataUnreadableError extends Error {
  readonly error_type = "vault_data_unreadable";
  readonly status = 503;
  /** The file relative to the home: what an answer names (never the absolute path). */
  readonly file: string;
  /** The restore to run. */
  readonly hint: string;
  constructor(readonly vault: string, readonly reason: string) {
    const back = wayBack(vault);
    const file = `vault/data/${vault}/vault.db`;
    super(
      `vault ${quoted(vault)} can't be read: its database (${named(vault, file)} in the Parachute home) is damaged (${reason}). ` +
        `The other vaults are unaffected. \`parachute doctor\` checks every vault. ` +
        `To bring it back from a snapshot (\`parachute restore\` lists them), ${back.how}`,
    );
    this.name = "VaultDataUnreadableError";
    this.file = file;
    this.hint = back.command;
  }
}

/** SQLite's own words for a file that isn't (or is no longer) a readable database. */
export function isUnreadableDbError(err: unknown): boolean {
  const code = (err as { code?: unknown })?.code;
  if (code === "SQLITE_NOTADB" || code === "SQLITE_CORRUPT" || (typeof code === "string" && code.startsWith("SQLITE_CORRUPT"))) return true;
  const msg = String((err as { message?: unknown })?.message ?? "");
  return /file is not a database|database disk image is malformed/i.test(msg);
}

/** Vaults found unreadable, each with the file's identity and time then: a changed file is tried again. */
const unreadable = new Map<string, { at: string; reason: string }>();

function fileStamp(name: string): string {
  try {
    const st = statSync(vaultDbPath(name));
    return `${st.dev}:${st.ino}:${st.birthtimeMs}:${st.mtimeMs}:${st.size}`;
  } catch {
    return "gone";
  }
}

/** Mark a vault unreadable (boot, or the first open that met the damage). */
export function markVaultUnreadable(name: string, err: unknown): VaultDataUnreadableError {
  const reason = String((err as { message?: unknown })?.message ?? err);
  unreadable.set(name, { at: fileStamp(name), reason });
  return new VaultDataUnreadableError(name, reason);
}

/** The error for a vault still unreadable, or null (never marked, or its file has changed since: try it again). */
export function vaultUnreadable(name: string): VaultDataUnreadableError | null {
  const mark = unreadable.get(name);
  if (!mark) return null;
  if (mark.at !== fileStamp(name)) {
    unreadable.delete(name);
    return null;
  }
  return new VaultDataUnreadableError(name, mark.reason);
}

/**
 * Whether a registered vault (vault.yaml there) has lost its database (vault.db not there). A vault this process is
 * making (it wrote the first vault.yaml: first boot) hasn't: its database is made next. `vault new` makes the database
 * first and writes vault.yaml last (T-601), so it never needs this.
 */
export function vaultDataMissing(name: string): boolean {
  return existsSync(vaultConfigPath(name)) && !existsSync(vaultDbPath(name)) && !vaultMadeHere(name);
}

/**
 * The answer for a vault that can't be served right now, or null for any other error: a vault being made (503,
 * `Retry-After: 1`) or one whose database is missing (503, naming the file and the way back).
 */
export function vaultUnavailableResponse(err: unknown, headers: Record<string, string> = {}): Response | null {
  if (err instanceof VaultBeingMadeError) {
    return Response.json(
      { error_type: err.error_type, message: err.message },
      { status: err.status, headers: { ...headers, "Retry-After": String(err.retryAfterSeconds) } },
    );
  }
  if (err instanceof VaultDataMissingError) {
    // The home's own layout only, never its absolute path: the check runs before a caller is authenticated.
    return Response.json({ error_type: err.error_type, message: err.message, vault: err.vault, missing: err.missing }, { status: err.status, headers });
  }
  if (err instanceof VaultDataUnreadableError) {
    return Response.json(
      { error_type: err.error_type, message: err.message, vault: err.vault, file: err.file, hint: err.hint },
      { status: err.status, headers },
    );
  }
  return null;
}

/**
 * Get the store for a vault, opening its database. Only the process making a vault creates its vault.db; a registered
 * vault whose vault.db is gone throws {@link VaultDataMissingError}.
 */
export function getVaultStore(name: string): SqliteStore {
  assertVaultNotPaused(name);
  let store = stores.get(name);
  if (store) {
    // The vault was deleted and made again under this name while the old handle stayed open: forget the old one.
    const now = vaultIdentity(name);
    if (now !== null && now !== storeFile.get(name)) {
      evictVaultStore(name);
      replacedHandler?.(name);
      // New database, no vault.yaml yet: `vault new` is still making it (it publishes vault.yaml last, T-601).
      // Don't open it mid-initSchema.
      if (!existsSync(vaultConfigPath(name))) throw new VaultBeingMadeError(name);
      store = undefined;
    } else if (now === null && existsSync(vaultConfigPath(name))) {
      // Settings file there, database not yet: a vault is being made over the old one. Never serve the old handle.
      evictVaultStore(name);
      replacedHandler?.(name);
      throw new VaultBeingMadeError(name);
    }
  }
  if (!store) {
    if (vaultDataMissing(name)) throw new VaultDataMissingError(name);
    const damaged = vaultUnreadable(name);
    if (damaged) throw damaged;
    let db: ReturnType<typeof openVaultDb>;
    try {
      db = openVaultDb(name);
    } catch (err) {
      if (!isUnreadableDbError(err)) throw err;
      throw markVaultUnreadable(name, err);
    }
    vaultDbMade(name);
    // Share the process-wide hook registry so features can register
    // handlers once at startup and have them fire for every vault. Same
    // for the embedding provider (see `getSharedEmbeddingProvider`'s doc
    // comment) — every vault's semantic search resolves the SAME provider
    // instance. `embeddingDisabledReason` is only ever set here (core can't
    // read env/config itself — see `Store.embeddingDisabledReason`'s doc
    // comment), so `semanticSearch`'s no-provider hint can name the opt-in
    // toggle instead of generic provider-setup instructions. Derived from
    // provider-absence directly, so the hint is present exactly when (and
    // because) semantic search is off — no second read of the resolution.
    const embeddingProvider = getSharedEmbeddingProvider();
    try {
      store = new SqliteStore(db, {
        history: readVaultConfig(name)?.history,
        hooks: defaultHookRegistry,
        embeddingProvider,
        embeddingDisabledReason: embeddingProvider ? undefined : EMBEDDINGS_DISABLED_REASON,
        // T-684 0.2: an attachment file goes when the last row referencing it does (a record's delete included).
        releaseAttachmentFile: (path) => {
          if (releaseAssetIfUnheld(db, assetsDir(name), path)) invalidateUsageCache(name);
        },
        // T-685: let `doctor({ deep: true })` scan `assets/` for unreferenced orphan files. Not when ASSETS_DIR puts
        // every vault's files in one folder: this vault's rows can't tell another vault's files from orphans.
        listAssetFiles: (max: number) => (process.env.ASSETS_DIR ? [] : listAssetFiles(assetsDir(name), max)),
        // T-668 Phase 2.3 (Gate G7): the outbox row is written on this connection inside the record's transaction,
        // then the drain is woken; its timer runs after the transaction has committed (or rolled back, leaving no row).
        onNotification: (event) => {
          enqueueNotification(db, event);
          notificationWake?.(name);
        },
      });
    } catch (err) {
      // A damaged file (R3-P1-15): close the handle, leave the file as it is, and serve this vault as 503 from now on.
      if (!isUnreadableDbError(err)) throw err;
      try { db.close(); } catch {}
      throw markVaultUnreadable(name, err);
    }
    stores.set(name, store);
    // T-655 Phase 2 (D1): a narrow writer's waiting links heal only onto records its view can see.
    installLinkScopeResolver(store);
    const ino = vaultIdentity(name);
    if (ino !== null) storeFile.set(name, ino);
    storeToVault.set(store, name);
    // T-668: notifications past their expires_at go before the history sweep (their history goes 30 days on).
    try { store.purgeExpiredNotifications(); }
    catch (error) { console.warn(`[vault] expired notification purge failed for ${name}:`, error); }
    try { store.sweepDeletedHistory(); }
    catch (error) { console.warn(`[vault] deleted history sweep failed for ${name}:`, error); }
    try {
      // Synchronous like the sweep: bounds are checked between notes, so one
      // note may overshoot. Cached opens do not repeat this maintenance pass.
      const summary = store.compactHistory();
      // Only a vault that dropped versions, or still has records over a type's cap, says so.
      const capped = summary.versions_dropped > 0 || summary.remaining_over_limit > 0 ? `; dropped ${summary.versions_dropped} old version(s), ${summary.remaining_over_limit} record(s) still over their type's cap` : "";
      if (capped || summary.notes_scanned > 0 || summary.remaining_candidates > 0) console.error(`[vault] history compaction for ${name}: scanned ${summary.notes_scanned}, compacted ${summary.notes_compacted}, failed ${summary.notes_failed}, deltified ${summary.blobs_deltified}, ${summary.bytes_before}->${summary.bytes_after} bytes in ${summary.duration_ms}ms (stopped_by ${summary.stopped_by}, ${summary.remaining_candidates} candidate(s) remaining)${capped}`);
    } catch (error) { console.warn(`[vault] history compaction failed for ${name}:`, error); }

  }
  return store;
}

/**
 * Look up the vault name for a previously-opened store. Accepts the `Store`
 * interface (not just the concrete `SqliteStore`) so hook handlers — which
 * receive `Store` from the dispatcher — can resolve the vault. The WeakMap is
 * keyed on the concrete instance the dispatcher passes through unchanged, so
 * the lookup still hits.
 */
export function getVaultNameForStore(store: Store): string | undefined {
  return storeToVault.get(store as SqliteStore);
}

/**
 * Close all open stores. When `silent` is true, swallow errors from
 * `db.close()` — used by test cleanup where the underlying DB files may
 * already be gone.
 */
export function closeAllStores(silent = false): void {
  for (const [, store] of stores) {
    if (silent) {
      try { store.db.close(); } catch {}
    } else {
      store.db.close();
    }
  }
  stores.clear();
  storeFile.clear();
}

/**
 * Test-only: close and clear all cached stores. Used between tests that
 * swap `PARACHUTE_HOME` out from under the cache, which would otherwise
 * hold handles to DBs whose files no longer exist.
 */
export function clearVaultStoreCache(): void {
  closeAllStores(true);
}
