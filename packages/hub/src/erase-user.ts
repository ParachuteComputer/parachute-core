/**
 * Resumable, verified person-erasure on a self-hosted Parachute box (T-751 Step 6).
 *
 * One code path behind:
 *   - `parachute user erase <username>` (CLI)
 *   - `POST /api/users/:id/erase` (admin API)
 *   - `POST /account/delete` (account-holder self-erase on a multi-person box)
 *
 * Erasure order (resumable via the `erasures(user_id, started_at, step)` marker):
 *   0. Guard (refuse first/sole admin) + write `erasures` marker row (`step = 'started'`).
 *   1. Revoke all sessions and active tokens for the user (`step = 'revoked'`).
 *   2. Delete each solely-owned vault (and any `--also-vault` vaults) through
 *      `deleteVaultWithCascade` (`step = 'vaults_erased'`).
 *   3. One transaction for hub rows: `deleteUser(db, userId, { erase: true, keepAttribution })`
 *      plus defensive cleanup if resuming past user deletion (`step = 'hub_rows_erased'`).
 *   4. Verify every hub table referencing the user is at 0 (noting `attribution_proofs`
 *      when `--keep-attribution` was passed) and confirm every erased vault directory is
 *      gone from disk. Only once verification passes, delete the `erasures` marker row.
 */
import type { Database } from "bun:sqlite";
import { existsSync, lstatSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import {
  type CascadeSummary,
  type DeleteVaultDeps,
  deleteVaultWithCascade,
  listVaultInstanceNames,
} from "./admin-vaults.ts";
import { backupHealth } from "./backup-health.ts";
import { removeChannelVaultsForVault } from "./channel-vaults.ts";
import { CONFIG_DIR } from "./config.ts";
import { rewriteGrantsRemovingVault } from "./grants.ts";
import { ensureErasures, ensureVaultOwners } from "./hub-db.ts";
import { revokeInvitesForVault } from "./invites.ts";
import { emitTokensRevoked, revokeTokensNamingVault } from "./jwt-sign.ts";
import { removeMutesForVault } from "./push-store.ts";
import { removeShareInvitesForVault } from "./share-invites.ts";
import {
  type User,
  countHubAdmins,
  deleteUser,
  getUserById,
  getUserByUsernameCI,
  isFirstAdmin,
  isHubAdmin,
  removeVaultAssignments,
  scrubErasedPersonTokens,
} from "./users.ts";
import { removeVaultCap } from "./vault-caps.ts";
import { VAULT_NAME_CHARSET_RE } from "./vault-name.ts";
import { removeVaultOwner, removeVaultOwnersForUser } from "./vault-owners.ts";
import { removeWordsForVault } from "./vault-words.ts";

export type EraseStep = "started" | "revoked" | "vaults_erased" | "hub_rows_erased";

export interface ErasureMarker {
  user_id: string;
  started_at: string;
  step: EraseStep;
  username: string | null;
  /** Kept so a resume after the account row went can still find invites holding the address. */
  email: string | null;
  vaults: string[];
  keep_attribution: boolean;
}

export interface EraseVaultPlanEntry {
  name: string;
  size_bytes: number;
  exists_on_disk: boolean;
  reason: "sole_owner" | "also_vault";
}

export interface SharedVaultPlanEntry {
  name: string;
  other_members: number;
  /** This person's role on the vault (`null`: no membership row, they only made it). */
  role: string | null;
  /**
   * Why it stays: `shared` (other members), `unowned` (no `vault_owners` row: made before owners were recorded, or by
   * the CLI), or `owned_by_other` (someone else made it). Only an admin's `--also-vault` erases one of these.
   */
  kept_because: "shared" | "unowned" | "owned_by_other";
}

export interface EraseTableCounts {
  users: number;
  sessions: number;
  tokens: number;
  keys: number;
  grants: number;
  grant_generations: number;
  auth_codes: number;
  user_vaults: number;
  vault_words: number;
  share_invites: number;
  invites: number;
  user_pubkeys: number;
  pubkey_challenges: number;
  push_devices: number;
  push_mutes: number;
  vault_owners: number;
  attribution_proofs: number;
}

export interface EraseBackupHint {
  dir: string;
  snapshots: string[];
  prune_hint: string;
}

export interface ErasePlan {
  dry_run: true;
  user: {
    id: string;
    username: string;
    email: string | null;
    hub_role: string;
  };
  vaults_to_erase: EraseVaultPlanEntry[];
  shared_vaults_kept: SharedVaultPlanEntry[];
  counts: EraseTableCounts;
  keep_attribution: boolean;
  external_locations_note: string[];
  shared_vault_content_note: string;
  backups?: EraseBackupHint;
  resuming_from_step?: EraseStep;
}

export interface ErasedVaultVerification {
  name: string;
  dir_gone: boolean;
  manifest_gone: boolean;
  push_mutes_left: number;
  vault_caps_left: number;
  channel_vaults_left: number;
  user_vaults_left: number;
  vault_words_left: number;
  share_invites_left: number;
  cascade?: CascadeSummary;
  warnings?: { step: string; detail: string }[];
}

export interface EraseReceipt {
  dry_run: false;
  verified: boolean;
  user: {
    id: string;
    username: string;
    email: string | null;
  };
  started_at: string;
  completed_at: string;
  resumed_from_step?: EraseStep;
  keep_attribution: boolean;
  attribution_kept: boolean;
  vaults_erased: ErasedVaultVerification[];
  shared_vaults_kept: SharedVaultPlanEntry[];
  remaining_counts: EraseTableCounts;
  leaks: string[];
  external_locations_note: string[];
  shared_vault_content_note: string;
  backups?: EraseBackupHint;
}

export interface EraseGuardResult {
  allowed: boolean;
  code?: "only_admin" | "first_admin_undeletable";
  message?: string;
}

export interface EraseUserOptions {
  /** Additional vault names to erase even if shared with other users. */
  alsoVaults?: readonly string[];
  /** Preserve `attribution_proofs` rows for this subject. Default `false` (remove). */
  keepAttribution?: boolean;
  /** Actor subject recorded on connection teardown / cascade logs. Defaults to target user id. */
  actorSub?: string;
  /**
   * The retype guard of the HTTP routes (`{"confirm": "<username>"}`, like `DELETE /vaults/<name>`): when set, it
   * must equal the person's username or nothing is changed. The CLI asks for the username itself and leaves this out.
   */
  confirm?: string;
}

export interface EraseUserDeps {
  db: Database;
  issuer: string;
  knownIssuers?: readonly string[];
  configDir?: string;
  manifestPath?: string;
  connectionsStorePath?: string;
  agentOrigin?: string | null;
  resolveVaultOrigin?: (vaultName: string) => string | null;
  resolveModuleOrigin?: (short: string) => string | null;
  runCommand?: DeleteVaultDeps["runCommand"];
  fetchImpl?: typeof fetch;
  now?: () => Date;
  /** Override backup directory lookup (tests). */
  backupDir?: string | null;
  /**
   * Tell running vaults about the jtis step 1 revoked. Inside the hub, `emitTokensRevoked` already reaches them; the
   * CLI runs in its own process, so it passes this to push them to the same-box vaults itself. Best-effort.
   */
  notifyRevoked?: (jtis: string[]) => Promise<void>;
  /** Test seam: invoked right after each erase phase updates the `erasures` marker. */
  onStepComplete?: (step: EraseStep) => void | Promise<void>;
}

export class EraseGuardError extends Error {
  readonly code: "only_admin" | "first_admin_undeletable";
  constructor(code: "only_admin" | "first_admin_undeletable", message: string) {
    super(message);
    this.name = "EraseGuardError";
    this.code = code;
  }
}

export class EraseUserNotFoundError extends Error {
  constructor(ref: string) {
    super(`user "${ref}" not found`);
    this.name = "EraseUserNotFoundError";
  }
}

export class EraseAmbiguousTargetError extends Error {
  constructor(ref: string, liveId: string, unfinishedId: string) {
    super(
      `"${ref}" names both a current account (${liveId}) and an unfinished erase of an earlier account (${unfinishedId}); name the one you mean by its id`,
    );
    this.name = "EraseAmbiguousTargetError";
  }
}

export class EraseInProgressError extends Error {
  constructor(userId: string) {
    super(`an erase of ${userId} is already running`);
    this.name = "EraseInProgressError";
  }
}

/** People this process is erasing now: a second request for one of them waits its turn instead of racing it. */
const erasing = new Set<string>();

export class EraseConfirmMismatchError extends Error {
  constructor(username: string) {
    super(`erasing this person requires the body {"confirm": "${username}"} (retype the username)`);
    this.name = "EraseConfirmMismatchError";
  }
}

export class EraseInvalidVaultError extends Error {
  readonly vault: string;
  constructor(vault: string, message: string) {
    super(message);
    this.name = "EraseInvalidVaultError";
    this.vault = vault;
  }
}

const SHARED_VAULT_CONTENT_NOTE =
  "What this person wrote inside other people's vaults belongs to those vaults and is not removed.";

const SNAPSHOT_NAME_RE = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})(\.\d{3})?Z$/;

function snapshotDate(name: string): Date | null {
  const m = SNAPSHOT_NAME_RE.exec(name);
  if (!m) return null;
  const d = new Date(`${m[1]}T${m[2]}:${m[3]}:${m[4]}${m[5] ?? ""}Z`);
  return Number.isFinite(d.getTime()) ? d : null;
}

function expandHome(p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/")) return join(homedir(), p.slice(2));
  return p;
}

/**
 * Best-effort read of `backup.dir` from `parachute.yaml` without importing
 * `packages/cli` (hub never depends on cli). Supports both nested YAML
 * (`backup:\n  dir: ...`) and dotted (`backup.dir: ...`).
 */
function readBackupDirFromYaml(homeDir: string): string | undefined {
  const yamlPath = join(homeDir, "parachute.yaml");
  if (!existsSync(yamlPath)) return undefined;
  let text: string;
  try {
    text = readFileSync(yamlPath, "utf8");
  } catch {
    return undefined;
  }
  let inBackup = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "");
    if (!line.trim()) continue;
    const dotted = /^\s*backup\.dir\s*:\s*(.+?)\s*$/.exec(line);
    if (dotted?.[1]) return stripYamlQuotes(dotted[1]);
    if (/^[A-Za-z0-9_-]+\s*:\s*$/.test(line)) {
      inBackup = /^backup\s*:\s*$/.test(line.trim());
      continue;
    }
    if (inBackup) {
      if (!/^\s+/.test(line)) {
        inBackup = false;
        continue;
      }
      const dirMatch = /^\s+dir\s*:\s*(.+?)\s*$/.exec(line);
      if (dirMatch?.[1]) return stripYamlQuotes(dirMatch[1]);
    }
  }
  return undefined;
}

function stripYamlQuotes(v: string): string {
  const s = v.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1);
  }
  return s;
}

/** Resolve the backup directory if configured or present beside the home. */
export function resolveBackupDirForErase(homeDir: string, override?: string | null): string | null {
  if (override !== undefined) return override;
  const fromProbe = backupHealth()?.dir;
  if (fromProbe) return fromProbe;
  const fromEnv = process.env.PARACHUTE_BACKUP_DIR;
  if (fromEnv && fromEnv.trim().length > 0) return resolve(expandHome(fromEnv.trim()));
  const fromYaml = readBackupDirFromYaml(homeDir);
  if (fromYaml && fromYaml.trim().length > 0) return resolve(expandHome(fromYaml.trim()));
  const absHome = resolve(homeDir);
  const parent = dirname(absHome);
  if (parent !== dirname(parent)) {
    const defaultDir = join(parent, `${basename(absHome)}-backups`);
    if (existsSync(join(defaultDir, "snapshots"))) return defaultDir;
  }
  return null;
}

/**
 * List backup snapshots that pre-date `beforeIso` without modifying anything.
 * Returns `undefined` when no backup dir is configured or no snapshots exist.
 */
export function listPreEraseBackupSnapshots(
  homeDir: string,
  beforeIso: string,
  override?: string | null,
): EraseBackupHint | undefined {
  const dir = resolveBackupDirForErase(homeDir, override);
  if (!dir) return undefined;
  const snapshotsRoot = join(dir, "snapshots");
  if (!existsSync(snapshotsRoot)) return undefined;
  const cutoff = Date.parse(beforeIso);
  let names: string[];
  try {
    names = readdirSync(snapshotsRoot)
      .filter((n) => {
        const d = snapshotDate(n);
        if (!d) return false;
        return Number.isNaN(cutoff) || d.getTime() <= cutoff;
      })
      .sort();
  } catch {
    return undefined;
  }
  if (names.length === 0) return undefined;
  return {
    dir,
    snapshots: names,
    prune_hint: `Backups are never modified automatically. To remove pre-erase copies, delete the listed folders under ${snapshotsRoot} and run \`parachute backup now\`.`,
  };
}

/** External locations this command cannot reach automatically. */
export function buildExternalLocationsNote(
  homeDir: string,
  backupDirOverride?: string | null,
): string[] {
  const backupDir = resolveBackupDirForErase(homeDir, backupDirOverride);
  const notes: string[] = [
    backupDir
      ? `Backups under ${backupDir} (restoring a pre-erase snapshot brings the account back with tokens revoked; prune old snapshots by hand if required).`
      : "Backups under your configured backup destination (restoring a pre-erase snapshot brings the account back with tokens revoked; prune old snapshots by hand if required).",
    "External git mirror paths configured outside the vault directory (internal mirrors inside the vault directory are removed with the vault).",
    process.env.ASSETS_DIR
      ? `ASSETS_DIR override (${process.env.ASSETS_DIR}): attachments stored outside vault/data/<vault>/assets/ are not removed automatically.`
      : "ASSETS_DIR overrides: if set, attachments stored outside vault/data/<vault>/assets/ are not removed automatically.",
  ];
  return notes;
}

/** Sum file sizes recursively under `dir`, skipping symlinks and unreadable entries. */
export function directorySizeBytes(dir: string): number {
  if (!existsSync(dir)) return 0;
  let total = 0;
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(current);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) continue;
    if (st.isFile()) {
      total += st.size;
      continue;
    }
    if (st.isDirectory()) {
      let entries: string[];
      try {
        entries = readdirSync(current);
      } catch {
        continue;
      }
      for (const e of entries) stack.push(join(current, e));
    }
  }
  return total;
}

export function vaultDataDir(homeDir: string, vaultName: string): string {
  // A vault name is one path segment of [a-z0-9_-]; anything else ("..", "a/b") could point the recursive
  // delete in step 2 at the whole data directory or the home, so refuse it here, before any path is built.
  if (!VAULT_NAME_CHARSET_RE.test(vaultName)) {
    throw new EraseInvalidVaultError(vaultName, `"${vaultName}" is not a valid vault name`);
  }
  return join(homeDir, "vault", "data", vaultName);
}

/** Enforce the first/sole admin guard. */
export function checkEraseAllowed(db: Database, userId: string): EraseGuardResult {
  if (isHubAdmin(db, userId) && countHubAdmins(db) <= 1) {
    return {
      allowed: false,
      code: "only_admin",
      message: "this is the box's only admin; remove the box instead",
    };
  }
  if (isFirstAdmin(db, userId)) {
    return {
      allowed: false,
      code: "first_admin_undeletable",
      message: "the first-created admin cannot be erased (would self-lock the hub)",
    };
  }
  return { allowed: true };
}

interface MarkerRow {
  user_id: string;
  started_at: string;
  step: string;
  username: string | null;
  email: string | null;
  vaults_json: string | null;
  keep_attribution: number;
}

function rowToMarker(r: MarkerRow): ErasureMarker {
  let vaults: string[] = [];
  if (r.vaults_json) {
    try {
      const parsed = JSON.parse(r.vaults_json);
      if (Array.isArray(parsed)) {
        vaults = parsed.filter((v): v is string => typeof v === "string");
      }
    } catch {
      vaults = [];
    }
  }
  return {
    user_id: r.user_id,
    started_at: r.started_at,
    step: r.step as EraseStep,
    username: r.username,
    email: r.email,
    vaults,
    keep_attribution: r.keep_attribution === 1,
  };
}

/** Find an in-progress erasure marker by user id or username (case-insensitive). */
export function findErasureMarker(db: Database, ref: string): ErasureMarker | null {
  ensureErasures(db);
  ensureVaultOwners(db);
  const byId = db
    .query<MarkerRow, [string]>(
      "SELECT user_id, started_at, step, username, email, vaults_json, keep_attribution FROM erasures WHERE user_id = ?",
    )
    .get(ref);
  if (byId) return rowToMarker(byId);
  const byName = db
    .query<MarkerRow, [string]>(
      "SELECT user_id, started_at, step, username, email, vaults_json, keep_attribution FROM erasures WHERE username IS NOT NULL AND LOWER(username) = LOWER(?)",
    )
    .get(ref);
  return byName ? rowToMarker(byName) : null;
}

/** Count every hub table that can reference this person. */
export function countUserReferences(
  db: Database,
  target: { userId: string; username: string | null; email: string | null },
): EraseTableCounts {
  const n = (sql: string, ...params: string[]): number =>
    (db.query<{ c: number }, string[]>(sql).get(...params) ?? { c: 0 }).c;

  // Count invites that still carry this user's id, username, or email.
  let invitesCount = n(
    "SELECT COUNT(*) AS c FROM invites WHERE redeemed_user_id = ? OR created_by = ?",
    target.userId,
    target.userId,
  );
  if (target.username) {
    invitesCount += n(
      "SELECT COUNT(*) AS c FROM invites WHERE redeemed_user_id IS NULL AND (created_by IS NULL OR created_by != ?) AND username IS NOT NULL AND LOWER(username) = LOWER(?)",
      target.userId,
      target.username,
    );
  }
  if (target.email) {
    invitesCount += n(
      "SELECT COUNT(*) AS c FROM invites WHERE redeemed_user_id IS NULL AND (created_by IS NULL OR created_by != ?) AND (username IS NULL OR LOWER(username) != LOWER(?)) AND email IS NOT NULL AND LOWER(email) = LOWER(?)",
      target.userId,
      target.username ?? "",
      target.email,
    );
  }

  return {
    users: n("SELECT COUNT(*) AS c FROM users WHERE id = ?", target.userId),
    sessions: n("SELECT COUNT(*) AS c FROM sessions WHERE user_id = ?", target.userId),
    // `revoked_by` names the person on someone else's token row; erase clears it, so it counts here too.
    tokens: n(
      "SELECT COUNT(*) AS c FROM tokens WHERE user_id = ? OR subject = ? OR revoked_by = ?",
      target.userId,
      target.userId,
      target.userId,
    ),
    keys: n(
      "SELECT COUNT(*) AS c FROM keys WHERE owner = ? OR jti IN (SELECT jti FROM tokens WHERE user_id = ? OR subject = ?)",
      target.userId,
      target.userId,
      target.userId,
    ),
    grants: n("SELECT COUNT(*) AS c FROM grants WHERE user_id = ?", target.userId),
    grant_generations: n(
      "SELECT COUNT(*) AS c FROM grant_generations WHERE user_id = ?",
      target.userId,
    ),
    auth_codes: n("SELECT COUNT(*) AS c FROM auth_codes WHERE user_id = ?", target.userId),
    // `granted_by_user_id` names the person on another member's row in a shared vault; erase clears it.
    user_vaults: n(
      "SELECT COUNT(*) AS c FROM user_vaults WHERE user_id = ? OR granted_by_user_id = ?",
      target.userId,
      target.userId,
    ),
    vault_words: n("SELECT COUNT(*) AS c FROM vault_words WHERE user_id = ?", target.userId),
    share_invites: n(
      "SELECT COUNT(*) AS c FROM share_invites WHERE created_by = ? OR redeemed_user_id = ?",
      target.userId,
      target.userId,
    ),
    invites: invitesCount,
    user_pubkeys: n("SELECT COUNT(*) AS c FROM user_pubkeys WHERE user_id = ?", target.userId),
    pubkey_challenges: n(
      "SELECT COUNT(*) AS c FROM pubkey_challenges WHERE user_id = ?",
      target.userId,
    ),
    push_devices: n("SELECT COUNT(*) AS c FROM push_devices WHERE user_id = ?", target.userId),
    push_mutes: n("SELECT COUNT(*) AS c FROM push_mutes WHERE user_id = ?", target.userId),
    vault_owners: n(
      "SELECT COUNT(*) AS c FROM vault_owners WHERE owner_user_id = ?",
      target.userId,
    ),
    attribution_proofs: n(
      "SELECT COUNT(*) AS c FROM attribution_proofs WHERE subject = ?",
      target.userId,
    ),
  };
}

/**
 * Classify a person's vaults. A vault is theirs to erase only if `vault_owners` says they made it and nobody else is
 * a member. Every other vault they belong to is kept, with the reason: admins hold no membership rows, so "they are
 * its only member" can't tell a person's own vault from an admin's vault lent to them; the owner record can.
 */
export function classifyUserVaults(
  db: Database,
  userId: string,
  /** Vaults registered on the box now. When given, an owner row for a vault that isn't (it was removed outside the
   * hub) is left out: it plans no erase of whatever directory carries that name. */
  registered?: ReadonlySet<string>,
): { soleOwned: string[]; shared: SharedVaultPlanEntry[] } {
  const rows = db
    .query<{ vault_name: string; role: string | null; owner: string | null }, [string, string]>(
      `SELECT v.vault_name AS vault_name, uv.role AS role, vo.owner_user_id AS owner
         FROM (SELECT vault_name FROM user_vaults WHERE user_id = ?1
               UNION SELECT vault_name FROM vault_owners WHERE owner_user_id = ?2) v
         LEFT JOIN user_vaults uv ON uv.vault_name = v.vault_name AND uv.user_id = ?1
         LEFT JOIN vault_owners vo ON vo.vault_name = v.vault_name
        ORDER BY v.vault_name ASC`,
    )
    .all(userId, userId);

  const soleOwned: string[] = [];
  const shared: SharedVaultPlanEntry[] = [];
  const countOtherStmt = db.query<{ c: number }, [string, string]>(
    "SELECT COUNT(DISTINCT user_id) AS c FROM user_vaults WHERE vault_name = ? AND user_id != ?",
  );

  for (const { vault_name: v, role, owner } of rows) {
    if (role === null && registered && !registered.has(v)) continue;
    const others = (countOtherStmt.get(v, userId) ?? { c: 0 }).c;
    if (owner === userId && others === 0) {
      soleOwned.push(v);
      continue;
    }
    const kept_because = others > 0 ? "shared" : owner === null ? "unowned" : "owned_by_other";
    shared.push({ name: v, other_members: others, role, kept_because });
  }
  return { soleOwned, shared };
}

function resolveTarget(
  db: Database,
  userRef: string,
): { user: User | null; marker: ErasureMarker | null } {
  const byId = getUserById(db, userRef);
  const user = byId ?? getUserByUsernameCI(db, userRef);
  if (user && !byId) {
    // A name can come back: an erase that stopped after the account row went, then a new account under that name.
    // Which one is meant is not ours to guess; the ids tell them apart.
    const other = findErasureMarker(db, userRef);
    if (other && other.user_id !== user.id) {
      throw new EraseAmbiguousTargetError(userRef, user.id, other.user_id);
    }
  }
  const marker = user ? findErasureMarker(db, user.id) : findErasureMarker(db, userRef);
  return { user, marker };
}

function buildVaultPlanList(
  soleOwned: readonly string[],
  alsoVaults: readonly string[],
  knownVaults: ReadonlySet<string>,
  homeDir: string,
  resumedVaults: readonly string[],
): EraseVaultPlanEntry[] {
  const entries: EraseVaultPlanEntry[] = [];
  const seen = new Set<string>();

  for (const v of soleOwned) {
    if (seen.has(v)) continue;
    seen.add(v);
    const dir = vaultDataDir(homeDir, v);
    entries.push({
      name: v,
      size_bytes: directorySizeBytes(dir),
      exists_on_disk: existsSync(dir),
      reason: "sole_owner",
    });
  }

  for (const raw of alsoVaults) {
    const v = raw.trim();
    if (!v) continue;
    if (seen.has(v)) continue;
    if (!VAULT_NAME_CHARSET_RE.test(v)) {
      throw new EraseInvalidVaultError(v, `--also-vault "${v}" is not a valid vault name`);
    }
    const dir = vaultDataDir(homeDir, v);
    const exists = knownVaults.has(v) || existsSync(dir);
    if (!exists && !resumedVaults.includes(v)) {
      throw new EraseInvalidVaultError(
        v,
        `--also-vault "${v}" is not a registered vault on this hub`,
      );
    }
    seen.add(v);
    entries.push({
      name: v,
      size_bytes: directorySizeBytes(dir),
      exists_on_disk: existsSync(dir),
      reason: "also_vault",
    });
  }

  for (const v of resumedVaults) {
    if (seen.has(v)) continue;
    seen.add(v);
    const dir = vaultDataDir(homeDir, v);
    entries.push({
      name: v,
      size_bytes: directorySizeBytes(dir),
      exists_on_disk: existsSync(dir),
      reason: "sole_owner",
    });
  }

  return entries;
}

/**
 * Build a dry-run erasure plan without changing any database rows or files.
 * Throws `EraseUserNotFoundError`, `EraseGuardError`, or `EraseInvalidVaultError`.
 */
export function buildErasePlan(
  userRef: string,
  deps: EraseUserDeps,
  opts: EraseUserOptions = {},
): ErasePlan {
  ensureErasures(deps.db);
  ensureVaultOwners(deps.db);
  const homeDir = deps.configDir ?? CONFIG_DIR;
  const manifestPath = deps.manifestPath ?? join(homeDir, "services.json");
  const nowIso = (deps.now?.() ?? new Date()).toISOString();

  const { user, marker } = resolveTarget(deps.db, userRef);
  if (!user && !marker) throw new EraseUserNotFoundError(userRef);

  if (user) {
    const guard = checkEraseAllowed(deps.db, user.id);
    if (!guard.allowed) throw new EraseGuardError(guard.code!, guard.message!);
  }

  const userId = user?.id ?? marker!.user_id;
  const username = user?.username ?? marker!.username ?? userId;
  const email = user?.email ?? marker?.email ?? null;
  const hubRole = user?.hubRole ?? "user";
  // A resumed erase never drops attribution a first run chose to keep: deleting proofs can't be undone.
  const keepAttribution = (opts.keepAttribution ?? false) || (marker?.keep_attribution ?? false);

  const { soleOwned, shared } = user
    ? classifyUserVaults(deps.db, user.id, listVaultInstanceNames(manifestPath))
    : { soleOwned: [] as string[], shared: [] as SharedVaultPlanEntry[] };
  const knownVaults = listVaultInstanceNames(manifestPath);
  const alsoVaults = opts.alsoVaults ?? [];
  const vaultsToErase = buildVaultPlanList(
    soleOwned,
    alsoVaults,
    knownVaults,
    homeDir,
    marker?.vaults ?? [],
  );
  const erasingNames = new Set(vaultsToErase.map((v) => v.name));
  const sharedKept = shared.filter((s) => !erasingNames.has(s.name));

  const counts = countUserReferences(deps.db, { userId, username, email });
  const backups = listPreEraseBackupSnapshots(
    homeDir,
    marker?.started_at ?? nowIso,
    deps.backupDir,
  );

  return {
    dry_run: true,
    user: { id: userId, username, email, hub_role: hubRole },
    vaults_to_erase: vaultsToErase,
    shared_vaults_kept: sharedKept,
    counts,
    keep_attribution: keepAttribution,
    external_locations_note: buildExternalLocationsNote(homeDir, deps.backupDir),
    shared_vault_content_note: SHARED_VAULT_CONTENT_NOTE,
    ...(backups ? { backups } : {}),
    ...(marker ? { resuming_from_step: marker.step } : {}),
  };
}

/** Verify zero leftovers in hub.db and confirm erased vault directories are gone from disk. */
export function verifyUserErased(
  db: Database,
  params: {
    userId: string;
    username: string | null;
    email: string | null;
    erasedVaults: readonly string[];
    keepAttribution: boolean;
    configDir: string;
    manifestPath: string;
    vaultResults?: ReadonlyMap<
      string,
      { cascade?: CascadeSummary; warnings?: { step: string; detail: string }[] }
    >;
  },
): {
  verified: boolean;
  remaining_counts: EraseTableCounts;
  vaults_erased: ErasedVaultVerification[];
  leaks: string[];
} {
  const remaining = countUserReferences(db, {
    userId: params.userId,
    username: params.username,
    email: params.email,
  });

  const leaks: string[] = [];
  const tableChecks: [keyof EraseTableCounts, boolean][] = [
    ["users", true],
    ["sessions", true],
    ["tokens", true],
    ["keys", true],
    ["grants", true],
    ["grant_generations", true],
    ["auth_codes", true],
    ["user_vaults", true],
    ["vault_words", true],
    ["share_invites", true],
    ["invites", true],
    ["user_pubkeys", true],
    ["pubkey_challenges", true],
    ["push_devices", true],
    ["push_mutes", true],
    ["vault_owners", true],
    ["attribution_proofs", !params.keepAttribution],
  ];

  for (const [table, mustBeZero] of tableChecks) {
    if (mustBeZero && remaining[table] > 0) {
      leaks.push(`${table}: ${remaining[table]} row(s) remaining`);
    }
  }

  const manifestVaults = listVaultInstanceNames(params.manifestPath);
  const n = (sql: string, param: string): number =>
    (db.query<{ c: number }, [string]>(sql).get(param) ?? { c: 0 }).c;

  const vaults_erased: ErasedVaultVerification[] = [];
  for (const vaultName of params.erasedVaults) {
    const dir = vaultDataDir(params.configDir, vaultName);
    const dirGone = !existsSync(dir);
    const manifestGone = !manifestVaults.has(vaultName);
    const pushMutesLeft = n("SELECT COUNT(*) AS c FROM push_mutes WHERE vault_id = ?", vaultName);
    const vaultCapsLeft = n("SELECT COUNT(*) AS c FROM vault_caps WHERE vault_name = ?", vaultName);
    const channelVaultsLeft = n(
      "SELECT COUNT(*) AS c FROM channel_vaults WHERE vault = ?",
      vaultName,
    );
    const userVaultsLeft = n(
      "SELECT COUNT(*) AS c FROM user_vaults WHERE vault_name = ?",
      vaultName,
    );
    const vaultWordsLeft = n(
      "SELECT COUNT(*) AS c FROM vault_words WHERE vault_name = ?",
      vaultName,
    );
    const shareInvitesLeft = n(
      "SELECT COUNT(*) AS c FROM share_invites WHERE vault_name = ?",
      vaultName,
    );

    if (!dirGone) leaks.push(`vault "${vaultName}": directory still exists at ${dir}`);
    if (!manifestGone) leaks.push(`vault "${vaultName}": still registered in services.json`);
    if (pushMutesLeft > 0)
      leaks.push(`vault "${vaultName}": ${pushMutesLeft} push_mutes row(s) remaining`);
    if (vaultCapsLeft > 0)
      leaks.push(`vault "${vaultName}": ${vaultCapsLeft} vault_caps row(s) remaining`);
    if (channelVaultsLeft > 0)
      leaks.push(`vault "${vaultName}": ${channelVaultsLeft} channel_vaults row(s) remaining`);
    if (userVaultsLeft > 0)
      leaks.push(`vault "${vaultName}": ${userVaultsLeft} user_vaults row(s) remaining`);
    if (vaultWordsLeft > 0)
      leaks.push(`vault "${vaultName}": ${vaultWordsLeft} vault_words row(s) remaining`);
    if (shareInvitesLeft > 0)
      leaks.push(`vault "${vaultName}": ${shareInvitesLeft} share_invites row(s) remaining`);

    const meta = params.vaultResults?.get(vaultName);
    vaults_erased.push({
      name: vaultName,
      dir_gone: dirGone,
      manifest_gone: manifestGone,
      push_mutes_left: pushMutesLeft,
      vault_caps_left: vaultCapsLeft,
      channel_vaults_left: channelVaultsLeft,
      user_vaults_left: userVaultsLeft,
      vault_words_left: vaultWordsLeft,
      share_invites_left: shareInvitesLeft,
      ...(meta?.cascade ? { cascade: meta.cascade } : {}),
      ...(meta?.warnings && meta.warnings.length > 0 ? { warnings: meta.warnings } : {}),
    });
  }

  return {
    verified: leaks.length === 0,
    remaining_counts: remaining,
    vaults_erased,
    leaks,
  };
}

/**
 * Defensive hub-row cleanup for resuming past Step 3 when the `users` row is
 * already gone (e.g., crash between commit and verification, or leftovers from
 * an older non-erase delete). Runs inside one transaction.
 */
function cleanupOrphanedHubRows(
  db: Database,
  target: {
    userId: string;
    username: string | null;
    email: string | null;
    keepAttribution: boolean;
    nowIso: string;
  },
): void {
  db.transaction(() => {
    scrubErasedPersonTokens(db, target.userId, target.nowIso);
    db.prepare("DELETE FROM sessions WHERE user_id = ?").run(target.userId);
    db.prepare("DELETE FROM grants WHERE user_id = ?").run(target.userId);
    db.prepare("DELETE FROM auth_codes WHERE user_id = ?").run(target.userId);
    db.prepare("DELETE FROM grant_generations WHERE user_id = ?").run(target.userId);
    db.prepare("DELETE FROM vault_words WHERE user_id = ?").run(target.userId);
    db.prepare("DELETE FROM share_invites WHERE created_by = ? OR redeemed_user_id = ?").run(
      target.userId,
      target.userId,
    );
    db.prepare(
      "UPDATE invites SET email = NULL, username = NULL, redeemed_user_id = NULL WHERE redeemed_user_id = ?",
    ).run(target.userId);
    if (target.username) {
      db.prepare(
        "UPDATE invites SET username = NULL WHERE username IS NOT NULL AND LOWER(username) = LOWER(?) AND (redeemed_user_id IS NULL OR redeemed_user_id = ?)",
      ).run(target.username, target.userId);
    }
    if (target.email) {
      db.prepare(
        "UPDATE invites SET email = NULL WHERE email IS NOT NULL AND LOWER(email) = LOWER(?) AND redeemed_user_id IS NULL",
      ).run(target.email);
    }
    db.prepare("UPDATE invites SET created_by = NULL WHERE created_by = ?").run(target.userId);
    db.prepare("DELETE FROM push_devices WHERE user_id = ?").run(target.userId);
    db.prepare("DELETE FROM push_mutes WHERE user_id = ?").run(target.userId);
    removeVaultOwnersForUser(db, target.userId);
    db.prepare("DELETE FROM user_pubkeys WHERE user_id = ?").run(target.userId);
    db.prepare("DELETE FROM pubkey_challenges WHERE user_id = ?").run(target.userId);
    if (!target.keepAttribution) {
      db.prepare("DELETE FROM attribution_proofs WHERE subject = ?").run(target.userId);
    }
    db.prepare("DELETE FROM user_vaults WHERE user_id = ?").run(target.userId);
    db.prepare("UPDATE user_vaults SET granted_by_user_id = NULL WHERE granted_by_user_id = ?").run(
      target.userId,
    );
  })();
}

function updateMarkerStep(db: Database, userId: string, step: EraseStep): void {
  db.prepare("UPDATE erasures SET step = ? WHERE user_id = ?").run(step, userId);
}

/**
 * Execute the 4-step resumable person erasure and return the verified purge receipt.
 * Throws `EraseUserNotFoundError`, `EraseGuardError`, or `EraseInvalidVaultError`
 * before mutating anything. If a step fails mid-erase, the `erasures` marker stays
 * at the last completed step so re-running resumes cleanly.
 */
export async function eraseUser(
  userRef: string,
  deps: EraseUserDeps,
  opts: EraseUserOptions = {},
): Promise<EraseReceipt> {
  ensureErasures(deps.db);
  ensureVaultOwners(deps.db);
  const { user, marker } = resolveTarget(deps.db, userRef);
  const key = user?.id ?? marker?.user_id ?? userRef;
  if (erasing.has(key)) throw new EraseInProgressError(key);
  erasing.add(key);
  try {
    return await eraseUserUnlocked(userRef, deps, opts);
  } finally {
    erasing.delete(key);
  }
}

async function eraseUserUnlocked(
  userRef: string,
  deps: EraseUserDeps,
  opts: EraseUserOptions,
): Promise<EraseReceipt> {
  ensureErasures(deps.db);
  ensureVaultOwners(deps.db);
  const homeDir = deps.configDir ?? CONFIG_DIR;
  const manifestPath = deps.manifestPath ?? join(homeDir, "services.json");
  const connectionsStorePath = deps.connectionsStorePath ?? join(homeDir, "connections.json");
  const nowFn = deps.now ?? (() => new Date());

  const { user, marker } = resolveTarget(deps.db, userRef);
  if (!user && !marker) throw new EraseUserNotFoundError(userRef);

  if (user) {
    const guard = checkEraseAllowed(deps.db, user.id);
    if (!guard.allowed) throw new EraseGuardError(guard.code!, guard.message!);
  }

  const userId = user?.id ?? marker!.user_id;
  const username = user?.username ?? marker!.username ?? userId;
  const email = user?.email ?? marker?.email ?? null;
  // A resumed erase never drops attribution a first run chose to keep: deleting proofs can't be undone.
  const keepAttribution = (opts.keepAttribution ?? false) || (marker?.keep_attribution ?? false);
  if (opts.confirm !== undefined && opts.confirm !== username) {
    throw new EraseConfirmMismatchError(username);
  }
  const startedAt = marker?.started_at ?? nowFn().toISOString();
  const resumedFromStep = marker?.step;

  const { soleOwned, shared } = user
    ? classifyUserVaults(deps.db, user.id, listVaultInstanceNames(manifestPath))
    : { soleOwned: [] as string[], shared: [] as SharedVaultPlanEntry[] };
  const knownVaults = listVaultInstanceNames(manifestPath);
  const vaultsPlan = buildVaultPlanList(
    soleOwned,
    opts.alsoVaults ?? [],
    knownVaults,
    homeDir,
    marker?.vaults ?? [],
  );
  const vaultNames = vaultsPlan.map((v) => v.name);
  const erasingSet = new Set(vaultNames);
  const sharedKept = shared.filter((s) => !erasingSet.has(s.name));

  // Step 0: Write or update the `erasures` marker row first.
  if (!marker) {
    // The claim on this person: another process (the CLI beside the hub) that got here first wins, and this one stops.
    const claimed = deps.db
      .prepare(
        `INSERT INTO erasures (user_id, started_at, step, username, email, vaults_json, keep_attribution)
         VALUES (?, ?, 'started', ?, ?, ?, ?) ON CONFLICT (user_id) DO NOTHING`,
      )
      .run(userId, startedAt, username, email, JSON.stringify(vaultNames), keepAttribution ? 1 : 0);
    if (claimed.changes === 0) throw new EraseInProgressError(userId);
  } else {
    deps.db
      .prepare(
        "UPDATE erasures SET vaults_json = ?, keep_attribution = ?, username = COALESCE(username, ?) WHERE user_id = ?",
      )
      .run(JSON.stringify(vaultNames), keepAttribution ? 1 : 0, username, userId);
  }
  await deps.onStepComplete?.("started");

  // Step 1: Revoke all sessions and active tokens so nothing new can write.
  {
    const stamp = nowFn().toISOString();
    let revokedJtis: string[] = [];
    deps.db.transaction(() => {
      deps.db.prepare("DELETE FROM sessions WHERE user_id = ?").run(userId);
      revokedJtis = deps.db
        .query<{ jti: string }, [string, string, string]>(
          "UPDATE tokens SET revoked_at = ? WHERE (user_id = ? OR subject = ?) AND revoked_at IS NULL RETURNING jti",
        )
        .all(stamp, userId, userId)
        .map((r) => r.jti);
      updateMarkerStep(deps.db, userId, "revoked");
    })();
    if (revokedJtis.length > 0) {
      emitTokensRevoked(deps.db, revokedJtis);
      if (deps.notifyRevoked) {
        try {
          await deps.notifyRevoked(revokedJtis);
        } catch {
          // Best-effort: the rows say revoked, and the revocation list vaults poll carries them anyway.
        }
      }
    }
  }
  await deps.onStepComplete?.("revoked");

  // Step 2: Delete each solely-owned vault (and any --also-vault vaults) through
  // the existing vault deletion cascade.
  const vaultResults = new Map<
    string,
    { cascade?: CascadeSummary; warnings?: { step: string; detail: string }[] }
  >();
  const deleteVaultDeps: DeleteVaultDeps = {
    db: deps.db,
    issuer: deps.issuer,
    ...(deps.knownIssuers ? { knownIssuers: deps.knownIssuers } : {}),
    manifestPath,
    connectionsStorePath,
    agentOrigin: deps.agentOrigin ?? null,
    resolveVaultOrigin: deps.resolveVaultOrigin ?? (() => null),
    ...(deps.resolveModuleOrigin ? { resolveModuleOrigin: deps.resolveModuleOrigin } : {}),
    ...(deps.runCommand ? { runCommand: deps.runCommand } : {}),
    ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
    ...(deps.now ? { now: deps.now } : {}),
  };
  const actorSub = opts.actorSub ?? userId;

  for (const vaultName of vaultNames) {
    const currentlyRegistered = listVaultInstanceNames(manifestPath).has(vaultName);
    if (currentlyRegistered) {
      const res = await deleteVaultWithCascade(vaultName, actorSub, deleteVaultDeps);
      if (!res.ok) {
        throw new Error(`failed to delete vault "${vaultName}": ${res.message}`);
      }
      vaultResults.set(vaultName, { cascade: res.cascade, warnings: res.warnings });
      // The vault CLI removed the directory, but a running vault server can still be letting go of the vault and
      // has, rarely, left the directory back on disk (seen once in ~9 full door-suite runs). The vault is
      // unregistered now, so nothing here is served: remove what is there. Verification below still checks.
      const dir = vaultDataDir(homeDir, vaultName);
      if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
    } else {
      // Already unregistered (e.g., resuming after a crash mid-step 2, or an
      // orphaned directory): ensure hub cascade tables and directory are clean.
      const stamp = nowFn();
      revokeTokensNamingVault(deps.db, vaultName, stamp);
      rewriteGrantsRemovingVault(deps.db, vaultName);
      removeVaultAssignments(deps.db, vaultName);
      revokeInvitesForVault(deps.db, vaultName, stamp);
      removeShareInvitesForVault(deps.db, vaultName);
      removeWordsForVault(deps.db, vaultName);
      removeVaultCap(deps.db, vaultName);
      removeChannelVaultsForVault(deps.db, vaultName);
      removeMutesForVault(deps.db, vaultName);
      removeVaultOwner(deps.db, vaultName);
      const dir = vaultDataDir(homeDir, vaultName);
      if (existsSync(dir)) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  }
  updateMarkerStep(deps.db, userId, "vaults_erased");
  await deps.onStepComplete?.("vaults_erased");

  // Step 3: One transaction for hub rows.
  if (getUserById(deps.db, userId)) {
    deleteUser(deps.db, userId, {
      erase: true,
      keepAttribution,
      now: nowFn,
    });
    updateMarkerStep(deps.db, userId, "hub_rows_erased");
  } else {
    cleanupOrphanedHubRows(deps.db, {
      userId,
      username,
      email,
      keepAttribution,
      nowIso: nowFn().toISOString(),
    });
    updateMarkerStep(deps.db, userId, "hub_rows_erased");
  }
  await deps.onStepComplete?.("hub_rows_erased");

  // Step 4: Verify zero leftovers and remove the `erasures` marker row once verified.
  const verification = verifyUserErased(deps.db, {
    userId,
    username,
    email,
    erasedVaults: vaultNames,
    keepAttribution,
    configDir: homeDir,
    manifestPath,
    vaultResults,
  });

  if (verification.verified) {
    deps.db.prepare("DELETE FROM erasures WHERE user_id = ?").run(userId);
  }

  const completedAt = nowFn().toISOString();
  const backups = listPreEraseBackupSnapshots(homeDir, startedAt, deps.backupDir);

  return {
    dry_run: false,
    verified: verification.verified,
    user: { id: userId, username, email },
    started_at: startedAt,
    completed_at: completedAt,
    ...(resumedFromStep ? { resumed_from_step: resumedFromStep } : {}),
    keep_attribution: keepAttribution,
    attribution_kept: keepAttribution && verification.remaining_counts.attribution_proofs > 0,
    vaults_erased: verification.vaults_erased,
    shared_vaults_kept: sharedKept,
    remaining_counts: verification.remaining_counts,
    leaks: verification.leaks,
    external_locations_note: buildExternalLocationsNote(homeDir, deps.backupDir),
    shared_vault_content_note: SHARED_VAULT_CONTENT_NOTE,
    ...(backups ? { backups } : {}),
  };
}

// ---------------------------------------------------------------------------
// Human-readable CLI formatters
// ---------------------------------------------------------------------------

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
}

function keptReason(s: SharedVaultPlanEntry): string {
  if (s.kept_because === "shared") return `${s.other_members} other member(s)`;
  if (s.kept_because === "unowned") return "unowned: no record of who made it";
  return "made by someone else";
}

export function formatErasePlan(plan: ErasePlan): string {
  const lines: string[] = [];
  lines.push(`Erase plan for "${plan.user.username}" (${plan.user.id}) [dry-run]:`);
  if (plan.resuming_from_step) {
    lines.push(`  Resuming incomplete erasure from step: ${plan.resuming_from_step}`);
  }
  lines.push("");

  lines.push("Vaults to erase:");
  if (plan.vaults_to_erase.length === 0) {
    lines.push("  (none)");
  } else {
    for (const v of plan.vaults_to_erase) {
      const tag = v.reason === "also_vault" ? "--also-vault" : "solely owned";
      const size = v.exists_on_disk ? formatBytes(v.size_bytes) : "not on disk";
      lines.push(`  - ${v.name} (${tag}, ${size})`);
    }
  }

  lines.push("");
  lines.push("Vaults kept (only this person's membership row removed):");
  if (plan.shared_vaults_kept.length === 0) {
    lines.push("  (none)");
  } else {
    for (const s of plan.shared_vaults_kept) {
      lines.push(`  - ${s.name} (${keptReason(s)}; pass --also-vault ${s.name} to erase it too)`);
    }
  }

  lines.push("");
  lines.push("Hub records to remove:");
  lines.push(`  sessions:           ${plan.counts.sessions}`);
  lines.push(`  tokens:             ${plan.counts.tokens}`);
  lines.push(`  keys:               ${plan.counts.keys}`);
  lines.push(`  grants:             ${plan.counts.grants}`);
  lines.push(`  grant_generations:  ${plan.counts.grant_generations}`);
  lines.push(`  auth_codes:         ${plan.counts.auth_codes}`);
  lines.push(`  user_vaults:        ${plan.counts.user_vaults}`);
  lines.push(`  vault_words:        ${plan.counts.vault_words}`);
  lines.push(`  share_invites:      ${plan.counts.share_invites}`);
  lines.push(`  invites (scrub):    ${plan.counts.invites}`);
  lines.push(`  user_pubkeys:       ${plan.counts.user_pubkeys}`);
  lines.push(`  pubkey_challenges:  ${plan.counts.pubkey_challenges}`);
  lines.push(`  push_devices:       ${plan.counts.push_devices}`);
  lines.push(`  push_mutes:         ${plan.counts.push_mutes}`);
  lines.push(`  vault_owners:       ${plan.counts.vault_owners}`);
  lines.push(
    `  attribution_proofs: ${plan.counts.attribution_proofs}${plan.keep_attribution ? " (KEPT via --keep-attribution)" : ""}`,
  );

  lines.push("");
  lines.push(`Note: ${plan.shared_vault_content_note}`);
  lines.push("External locations not modified automatically:");
  for (const note of plan.external_locations_note) {
    lines.push(`  - ${note}`);
  }

  if (plan.backups && plan.backups.snapshots.length > 0) {
    lines.push("");
    lines.push(`Pre-erase backup snapshots in ${plan.backups.dir}:`);
    for (const s of plan.backups.snapshots) lines.push(`  - ${s}`);
    lines.push(`  ${plan.backups.prune_hint}`);
  }

  return lines.join("\n");
}

export function formatEraseReceipt(receipt: EraseReceipt): string {
  const lines: string[] = [];
  const status = receipt.verified ? "VERIFIED (zero leftovers)" : "INCOMPLETE (leftovers found)";
  lines.push(`Erase receipt for "${receipt.user.username}" (${receipt.user.id}): ${status}`);
  if (receipt.resumed_from_step) {
    lines.push(`  Resumed from step: ${receipt.resumed_from_step}`);
  }
  lines.push("");

  lines.push("Erased vaults:");
  if (receipt.vaults_erased.length === 0) {
    lines.push("  (none)");
  } else {
    for (const v of receipt.vaults_erased) {
      const disk = v.dir_gone ? "dir gone" : "DIR STILL PRESENT";
      const reg = v.manifest_gone ? "unregistered" : "STILL REGISTERED";
      lines.push(`  - ${v.name}: ${disk}, ${reg}`);
    }
  }

  if (receipt.shared_vaults_kept.length > 0) {
    lines.push("");
    lines.push("Vaults kept:");
    for (const s of receipt.shared_vaults_kept) {
      lines.push(`  - ${s.name} (${keptReason(s)})`);
    }
  }

  lines.push("");
  lines.push("Remaining hub table counts (expected 0):");
  const c = receipt.remaining_counts;
  lines.push(`  users:              ${c.users}`);
  lines.push(`  sessions:           ${c.sessions}`);
  lines.push(`  tokens:             ${c.tokens}`);
  lines.push(`  keys:               ${c.keys}`);
  lines.push(`  grants:             ${c.grants}`);
  lines.push(`  grant_generations:  ${c.grant_generations}`);
  lines.push(`  auth_codes:         ${c.auth_codes}`);
  lines.push(`  user_vaults:        ${c.user_vaults}`);
  lines.push(`  vault_words:        ${c.vault_words}`);
  lines.push(`  share_invites:      ${c.share_invites}`);
  lines.push(`  invites:            ${c.invites}`);
  lines.push(`  user_pubkeys:       ${c.user_pubkeys}`);
  lines.push(`  pubkey_challenges:  ${c.pubkey_challenges}`);
  lines.push(`  push_devices:       ${c.push_devices}`);
  lines.push(`  push_mutes:         ${c.push_mutes}`);
  lines.push(`  vault_owners:       ${c.vault_owners}`);
  lines.push(
    `  attribution_proofs: ${c.attribution_proofs}${receipt.keep_attribution ? " (kept via --keep-attribution)" : ""}`,
  );

  if (receipt.leaks.length > 0) {
    lines.push("");
    lines.push("Verification failures:");
    for (const leak of receipt.leaks) lines.push(`  - ${leak}`);
  }

  lines.push("");
  lines.push(`Note: ${receipt.shared_vault_content_note}`);

  if (receipt.backups && receipt.backups.snapshots.length > 0) {
    lines.push("");
    lines.push(`Pre-erase backup snapshots in ${receipt.backups.dir}:`);
    for (const s of receipt.backups.snapshots) lines.push(`  - ${s}`);
    lines.push(`  ${receipt.backups.prune_hint}`);
  }

  return lines.join("\n");
}
