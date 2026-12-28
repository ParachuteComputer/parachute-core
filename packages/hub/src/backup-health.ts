/**
 * The home's backup health, for `parachute status` and `parachute doctor` (T-700 F6, §5.5).
 *
 * The backup itself is core's (packages/cli/src/backup.ts): it knows the settings, the folder and last-backup.json.
 * Core sets the probe before it runs a hub command; the hub on its own (no core) has none, and reports nothing.
 */
export type BackupStatus = "ok" | "never" | "stale" | "failed" | "off" | "same-disk" | "degraded";

export interface BackupHealth {
  status: BackupStatus;
  /** One plain line: what the status means here and what to do. */
  detail: string;
  schedule: string;
  dir: string;
  last_at?: string;
  last_ok_at?: string;
  vaults_missing?: string[];
  /** Vaults whose vault.db the last backup found damaged (left out of its snapshot). */
  vaults_damaged?: string[];
  /** hub.db is gone, and a backup here holds one (a home that never had one has lost nothing). */
  hub_missing?: true;
  warnings?: string[];
}

let probe: (() => BackupHealth) | null = null;

export function setBackupHealthProbe(p: (() => BackupHealth) | null): void {
  probe = p;
}

/** The backup's health, or null when nothing can tell (no core, or the probe failed). */
export function backupHealth(): BackupHealth | null {
  try {
    return probe?.() ?? null;
  } catch {
    return null;
  }
}

/** How one lost vault comes back. */
export interface WayBack {
  /** The name `restore <snapshot> --vault <v> --as` takes; unset when only the whole home's restore will do. */
  as?: string;
  /** With `as`: the steps that follow, for the copy to take back the vault's own name. */
  after?: string;
  /** Without `as`: why, and what works instead. */
  instead?: string;
}

/** The restores that work on this home, as core's `parachute restore` decides (packages/cli/src/restore.ts). */
export interface RestoreWays {
  /** The command that restores the whole home, `<snapshot>` left to fill in. */
  wholeHome: string;
  /** Each lost vault's way back. Decided together: where one needs the whole home's restore, all have that one. */
  vaults: Map<string, WayBack>;
}

type Probe = (lost: string[], hubLost: boolean) => RestoreWays;
let ways: Probe | null = null;

export function setRestoreWaysProbe(p: Probe | null): void {
  ways = p;
}

/** The restores that work here for these lost vaults (and a lost hub.db); null when nothing can tell. */
export function restoreWays(lost: string[], hubLost: boolean): RestoreWays | null {
  try {
    return ways?.(lost, hubLost) ?? null;
  } catch {
    return null;
  }
}
