/**
 * The vault's side of the home's backup (T-700 F6). The backup is core's (packages/cli/src/backup.ts); this is
 * what the vault needs of it:
 *
 *   - which restore a 503 for a lost database may suggest (`restoreWays`): core runs the restore's own check;
 *   - the backup's health for an authenticated `/health` (status and time only, never a path). `parachute serve`
 *     sets the probe; a vault on its own has none and says nothing about backups;
 *   - the clean-up of the macOS launchd agent the vault's old `backup --schedule` installed (retired with
 *     backup-launchd.ts): `parachute serve` runs it at its start, `parachute-vault uninstall` too.
 */
import { existsSync, rmSync } from "fs";
import { homedir } from "os";
import { join } from "path";

export type BackupStatus = "ok" | "never" | "stale" | "failed" | "off" | "same-disk" | "degraded";

let probe: (() => { status: BackupStatus; last_at?: string }) | null = null;

export function setBackupHealthProbe(p: (() => { status: BackupStatus; last_at?: string }) | null): void {
  probe = p;
}

/** What an authenticated `/health` says of the backup: its status and when it last ran. Null with no probe. */
export function backupHealthForHttp(): { status: BackupStatus; last_at: string | null } | null {
  try {
    const h = probe?.();
    return h ? { status: h.status, last_at: h.last_at ?? null } : null;
  } catch {
    return null;
  }
}

/** What core says of the vault: `as`, the name that restore takes, and `after`, the steps then; neither when it refuses. */
export interface RestoreWays {
  as?: string;
  after?: string;
}

let ways: ((vault: string) => RestoreWays) | null = null;

/** Core's answer to "would `parachute restore <snapshot> --vault` take this vault back here?" (packages/cli/src/backup.ts). */
export function setRestoreWaysProbe(p: ((vault: string) => RestoreWays) | null): void {
  ways = p;
}

/** Core's answer; null when nothing can tell (a vault without core). */
export function restoreWays(vault: string): RestoreWays | null {
  try {
    return ways?.(vault) ?? null;
  } catch {
    return null;
  }
}

/** The retired agent's launchd label (the old backup-launchd.ts). */
export const RETIRED_BACKUP_LABEL = "computer.parachute.vault.backup";

/** On macOS: unload and remove the old launchd backup agent, if it is there. Returns whether it was. */
export function retireLaunchdBackupAgent(say: (s: string) => void = () => {}, home = homedir()): boolean {
  if (process.platform !== "darwin") return false;
  const plist = join(home, "Library", "LaunchAgents", `${RETIRED_BACKUP_LABEL}.plist`);
  if (!existsSync(plist)) return false;
  try {
    Bun.spawnSync(["launchctl", "unload", plist], { stdout: "ignore", stderr: "ignore" });
  } catch {}
  rmSync(plist, { force: true });
  say(`removed the old launchd backup agent (${plist}); the server backs the home up on its own schedule now`);
  return true;
}
