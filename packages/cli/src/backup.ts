// The home's backup (T-700 F6): one primitive, one folder, one timer.
//
//   parachute backup [now]                 back the whole home up now
//   parachute backup status [--json]       ok | never | stale | failed | off | same-disk, and why
//   parachute backup list [--json]         the snapshots kept
//   parachute backup schedule [off|on|HH:MM]   the daily time the running server backs up (default 03:00)
//
// The folder (`backup.dir`, which must exist; by default `<home>-backups` beside the home, so `~/.parachute` backs up
// to `~/.parachute-backups`; never inside the home; one home per folder; folders 0700, files 0600, as it holds
// password hashes and signing keys):
//
//   files/<vault>/<attachment path>      each attachment copied once (a reflink where the disk can, never a hard link)
//   files/index.json                     "<vault>/<path>" -> { size, mtime_ms, sha256, file }: its current copy
//   snapshots/<ISO time>/manifest.json   version 2: release, schema numbers, a sha256 per file, each vault's
//                                        attachments (path -> sha256) and its released and missing files
//   snapshots/<ISO time>/home/…          hub.db and every vault.db (VACUUM INTO), and the rest of the home but what
//                                        an install brings back, run state, logs and attachments (homeFiles)
//   home.json                            the home this folder belongs to
//   last-backup.json                     the last run: when, how it ended, how big, files missing, same disk
//
// Databases first, then files: the attachment list is read from each copied vault.db, so every file a snapshot names
// was on disk when its database was copied (or is recorded as missing). Retention keeps 7 daily, 4 weekly, 12 monthly
// and 1 yearly snapshot, plus the newest complete one; a file in files/ goes only when no snapshot left and no live database names it, and not at all
// while any snapshot's manifest can't be read.
//
// The schedule: `parachute serve` arms one timer for the next due time (armBackupSchedule). At start, a home whose last
// good backup is missing or older than a day is backed up at once. Each run is a child process (`parachute-core backup
// now --scheduled`), so the server never waits on it. This replaced the vault's tarball backup and its macOS-only
// launchd agent (vault src/backup-health.ts removes it at the server's start).
//
// Encrypted (`backup.encrypt_to`, an age public key; off by default): the snapshot is put together in the home's run/
// folder, so no plain byte of it touches the backup folder, and what lands there is
//
//   snapshots/<ISO time>/manifest.json     version 3: what retention needs to read (vault names, record counts, sha256
//                                          of each encrypted file), never a note, an attachment's name or a setting
//   snapshots/<ISO time>/snapshot.tar.age  the version 2 manifest.json and home/, as above
//   files/<random>.age                     each attachment, encrypted once
//
// Which attachment is which is in the encrypted manifest, and in the home (run/backup-sealed.json) so an unchanged file
// is not encrypted again. Encryption asked for that can't be done (a bad key, no `age`) fails the run: never plain.
//
// Checking a snapshot (`parachute backup verify`) and putting one back (`parachute restore`) are restore.ts.
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  accessSync,
  chmodSync,
  closeSync,
  constants as fsc,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statfsSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { validateVaultName } from "@openparachute/vault/src/vault-name.ts";
import type { RestoreWays } from "@openparachute/hub/src/backup-health.ts";
import { asText, commandName, keepFirst, pathText, shellWord } from "@openparachute/hub/src/shell-word.ts";
import { vaultsMissingData } from "@openparachute/hub/src/vault-data-missing.ts";
import { canonicalAssetPath, confineAssetPath } from "@openparachute/vault/src/asset-paths.ts";
import { parseEnvFile } from "@openparachute/vault/src/env-file.ts";
import core from "../../../package.json" with { type: "json" };
import { isLockBusy, takeFileLock } from "./file-lock.ts";
import { schemaOf } from "./home.ts";
import { encryptFile, findAge, recipientProblem, runTool, SEALED_ARCHIVE, SEALED_NAME, SEALED_VERSION, sealedName, shortKey } from "./backup-age.ts";
import { loadSettings, parse, readText, setSetting, unsetSetting } from "./parachute-yaml.ts";
import { decryptCommand, verifyCommand } from "./restore.ts";

// ── settings ─────────────────────────────────────────────────────────────────────────────────────────────────

export const ENV = { schedule: "PARACHUTE_BACKUP_SCHEDULE", dir: "PARACHUTE_BACKUP_DIR", postHook: "PARACHUTE_BACKUP_POST_HOOK", encryptTo: "PARACHUTE_BACKUP_ENCRYPT_TO" } as const;
export const DEFAULT_TIME = "03:00";
/** How often a scheduled backup is due; stale is older than twice this. */
export const INTERVAL_MS = 24 * 60 * 60 * 1000;
export const RETENTION = { daily: 7, weekly: 4, monthly: 12, yearly: 1 } as const;
/** How long a post_hook may run before it is stopped and the run recorded as failed. */
export const HOOK_TIMEOUT_MS = 6 * 60 * 60 * 1000;

export interface BackupSettings {
  /** "off", or the daily local time as HH:MM. */
  schedule: string;
  /** The backup folder, absolute. */
  dir: string;
  /** Why `dir` can't be used (inside the home, or no safe default); a backup refuses to run while set. */
  dirProblem?: string;
  postHook?: string;
  /** The age public key every backup is encrypted to. */
  encryptTo?: string;
  /** Encryption was asked for and can't be done as set; a backup refuses to run while set, never writing a plain one. */
  encryptProblem?: string;
}

/** HH:MM (24-hour), or null. */
export function parseTime(v: string): { hour: number; minute: number } | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(v.trim());
  if (!m) return null;
  const hour = Number(m[1]);
  const minute = Number(m[2]);
  return hour < 24 && minute < 60 ? { hour, minute } : null;
}

const expand = (p: string) => (p === "~" ? homedir() : p.startsWith("~/") ? join(homedir(), p.slice(2)) : p);
export const inside = (child: string, parent: string) => child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep);

/** A path with its symlinks resolved, as far up as it exists (the rest is joined back on). */
export function real(p: string): string {
  let head = p;
  const rest: string[] = [];
  while (!existsSync(head) && dirname(head) !== head) {
    rest.unshift(basename(head));
    head = dirname(head);
  }
  try {
    return join(realpathSync(head), ...rest);
  } catch {
    return p;
  }
}

/**
 * The settings in force, read fresh each time (the running server's timer sees `parachute backup schedule off`
 * at its next due time): an env var, then parachute.yaml (`backup.schedule`, `backup.dir`, `backup.post_hook`,
 * `backup.encrypt_to`), then the default. A broken parachute.yaml counts as no file, except that one asking for
 * encryption stops the backup.
 */
export function backupSettings(home: string, env: NodeJS.ProcessEnv = process.env): BackupSettings {
  let yaml = new Map<string, string | string[]>();
  let broken: string | undefined;
  try {
    yaml = loadSettings(home);
  } catch (err) {
    broken = errText(err);
  }
  const pick = (key: string, name: string): string | undefined => {
    const e = env[name];
    if (e !== undefined && e !== "") return e;
    const y = yaml.get(key);
    return typeof y === "string" && y !== "" ? y : undefined;
  };
  const rawSchedule = (pick("backup.schedule", ENV.schedule) ?? DEFAULT_TIME).trim().toLowerCase();
  const schedule = rawSchedule === "off" ? "off" : rawSchedule === "on" ? DEFAULT_TIME : parseTime(rawSchedule) ? normTime(rawSchedule) : DEFAULT_TIME;
  const absHome = resolve(home);
  const given = pick("backup.dir", ENV.dir);
  let dir: string;
  let dirProblem: string | undefined;
  if (given) {
    const expanded = expand(given);
    dir = resolve(expanded);
    if (!isAbsolute(expanded)) dirProblem = `backup.dir must be an absolute path (or start with ~/), not "${given}"`;
  } else {
    // Beside the home and named for it: `~/.parachute` backs up to `~/.parachute-backups`, `/srv/p/a` to
    // `/srv/p/a-backups`, so two homes side by side never share one. A home at the top of its disk (a container's
    // /data) has no "beside" that survives the container, so it needs a folder named for it.
    const parent = dirname(absHome);
    dir = join(parent, `${basename(absHome)}-backups`);
    if (parent === dirname(parent)) dirProblem = `the home ${absHome} is at the top of its disk, so there is no safe default; set backup.dir (env ${ENV.dir}) to a second disk or mount`;
  }
  const [rDir, rHome] = [real(dir), real(absHome)];
  const owner = folderOwner(dir, absHome);
  if (dirProblem) {
    // already refused
  } else if (inside(rDir, rHome)) dirProblem = `the backup folder ${dir} is inside the home ${absHome}; a backup there goes with the home. Set backup.dir (env ${ENV.dir}) outside it`;
  else if (inside(rHome, rDir)) dirProblem = `the home ${absHome} is inside the backup folder ${dir}; set backup.dir (env ${ENV.dir}) beside it, not around it`;
  // A folder you chose is never made: missing, it is most likely a disk not mounted, and a backup made in its place
  // would fill the disk the home is on.
  else if (given && !existsSync(dir)) dirProblem = `the backup folder ${dir} does not exist; is its disk mounted? Make the folder, or set backup.dir (env ${ENV.dir}) to one that exists`;
  // One home per folder: another home's retention and sweep would remove this one's snapshots and files.
  else if (owner && !owner.mine) dirProblem = `the backup folder ${dir} is refused: ${owner.who}. Set backup.dir (env ${ENV.dir}) to a folder of this home's own, or, if the folder is this home's, remove ${join(dir, OWNER_FILE)}`;
  const postHook = pick("backup.post_hook", ENV.postHook);
  const encryptTo = pick("backup.encrypt_to", ENV.encryptTo)?.trim();
  const encryptProblem = encryptTo !== undefined ? wrongRecipient(encryptTo) : wantsEncryption(home, broken, env);
  return { schedule, dir, ...(dirProblem ? { dirProblem } : {}), ...(postHook ? { postHook } : {}), ...(encryptProblem ? { encryptProblem } : encryptTo ? { encryptTo } : {}) };
}

/** The look of an age public key, whatever it was set as. */
const AGE_KEY = /^\s*age1[a-z0-9]{20}/i;

const wrongRecipient = (v: string): string | undefined => {
  const p = recipientProblem(v);
  return p ? `backup.encrypt_to (env ${ENV.encryptTo}) ${p}` : undefined;
};

/**
 * No usable `backup.encrypt_to`, yet someone may be asking for one: the variable left empty or misspelt; or in
 * parachute.yaml, a file that can't be read or is broken with the word or an age key in it, a misspelt or misplaced key
 * (`encrypt-to`, `encrypt_to` under another block), or an age key set under some other name. Said, so the backup stops
 * rather than being written plain.
 */
function wantsEncryption(home: string, broken: string | undefined, env: NodeJS.ProcessEnv): string | undefined {
  if (env[ENV.encryptTo] !== undefined) return `${ENV.encryptTo} is set and empty; give it an age public key, or unset it for backups that aren't encrypted`;
  const stray = Object.keys(env).find((k) => k.startsWith("PARACHUTE_") && env[k] && (/ENCR?YPT/i.test(k) || AGE_KEY.test(env[k]!)));
  if (stray) return `the variable ${stray} is no setting; the one that encrypts backups is ${ENV.encryptTo}`;
  let text: string;
  try {
    text = readText(home);
  } catch (err) {
    return `parachute.yaml can't be read (${errText(err)}), so whether backups are to be encrypted isn't known`;
  }
  if (broken !== undefined) return /^[^#\n]*(encrypt|\bage1[a-z0-9]{20})/im.test(text) ? `parachute.yaml asks for encrypted backups and can't be read: ${broken}` : undefined;
  const { spans, values } = parse(text);
  const odd = [...spans.keys()].find((k) => /encrypt[^.]*$/i.test(k) && !/^vaults\.[^.]+$/.test(k)) ?? [...values].find(([, { value }]) => [value].flat().some((v) => AGE_KEY.test(v)))?.[0];
  return odd ? `parachute.yaml sets "${odd}", which is no setting; the one that encrypts backups is backup.encrypt_to` : undefined;
}

function normTime(v: string): string {
  const t = parseTime(v)!;
  return `${String(t.hour).padStart(2, "0")}:${String(t.minute).padStart(2, "0")}`;
}

// ── last-backup.json and health ──────────────────────────────────────────────────────────────────────────────

export interface LastBackup {
  at: string;
  finished_at: string;
  result: "ok" | "failed";
  /** The backup folder. */
  destination: string;
  /** The snapshot this run made (its folder name under snapshots/), when it made one. */
  snapshot?: string;
  /** Bytes written by this run: the snapshot plus the files copied into files/. */
  bytes: number;
  files_copied: number;
  files_reused: number;
  files_missing: number;
  files_released: number;
  pruned: number;
  swept: number;
  /** Why the file sweep did not run (a manifest or a live database it could not read). */
  sweep_skipped?: string;
  /** Registered vaults (a vault.yaml) whose vault.db was not there: not in this snapshot. */
  vaults_missing?: string[];
  /** Vaults whose vault.db SQLite refuses (damaged, unreadable): not in this snapshot; the file sweep did not run. */
  vaults_damaged?: string[];
  /** Earlier snapshots retention would have removed, kept because a vault in them is gone or shrank sharply since. */
  held?: Held[];
  /** The backup folder sits on the same disk (device) as the home. */
  same_disk: boolean;
  post_hook?: { exit_code: number | null; error?: string };
  /** The age public key this run encrypted to. */
  encrypted_to?: string;
  /** With `encrypted_to`: the snapshots still in the folder from before, which are not encrypted. */
  plain_snapshots?: number;
  /** This backup, with no key set, is not encrypted, and the folder holds ones that are. */
  encryption_ended?: true;
  /** The last run that ended ok (this one, or carried from before). */
  last_ok_at?: string;
  error?: string;
  /** Another backup into the folder held the lock: this run did nothing and recorded nothing (never written). */
  busy?: true;
}

export const LAST_FILE = "last-backup.json";

/**
 * Whose backups a folder holds: null when it has no home.json (free to claim); `mine: false` names another home, or a
 * home.json that can't be read (never taken over: it may be another home's).
 */
function folderOwner(dir: string, home: string): null | { mine: boolean; who: string } {
  const at = join(dir, OWNER_FILE);
  if (!existsSync(at)) return null;
  const v = (readJson(at) as { home?: unknown } | undefined)?.home;
  if (typeof v !== "string") return { mine: false, who: `${at} can't be read` };
  return { mine: v === real(resolve(home)), who: `it belongs to another home, ${v}` };
}
/** In the backup folder: the home it belongs to (`{ "home": <real path> }`), so a second home is refused there. */
export const OWNER_FILE = "home.json";
/** `parachute backup now`'s exit code when another backup into the folder is running (EX_TEMPFAIL). */
export const EXIT_BUSY = 75;
/** Where the last run is written when the backup folder can't be (a disk not mounted): the home's run/ folder. */
export const LAST_FALLBACK = join("run", LAST_FILE);
/** In the home: the encrypted copy of each attachment as last seen (its names must not lie in the backup folder). */
export const SEALED_INDEX = join("run", "backup-sealed.json");
/** In the home's run/: where an encrypted snapshot is put together (its pid keeps two runs apart), and the lock it holds. */
const STAGE = /^\.backup-stage-\d+$/;
const STAGE_LOCK = ".lock";

const readJson = (path: string): any => {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
};

/** The newer of `<dir>/last-backup.json` and the home's fallback copy. */
export function readLastBackup(home: string, dir: string): LastBackup | undefined {
  // A folder that is another home's holds that home's record, not this one's.
  const owner = folderOwner(dir, home);
  const all = [owner && !owner.mine ? undefined : readJson(join(dir, LAST_FILE)), readJson(join(home, LAST_FALLBACK))].filter(
    (r): r is LastBackup => !!r && typeof r.at === "string" && (r.result === "ok" || r.result === "failed"),
  );
  return all.sort((a, b) => b.at.localeCompare(a.at))[0];
}

export type BackupStatus = "ok" | "never" | "stale" | "failed" | "off" | "same-disk" | "degraded";

export interface BackupHealth {
  status: BackupStatus;
  /** One plain line: what the status means here and what to do. */
  detail: string;
  schedule: string;
  dir: string;
  last_at?: string;
  last_ok_at?: string;
  /** Vaults registered on this home whose vault.db is missing on disk now. */
  vaults_missing?: string[];
  /** Vaults whose vault.db the last backup couldn't read (damaged): its snapshot has no copy of them. */
  vaults_damaged?: string[];
  /** hub.db is gone, and a backup here holds one (a home that never had one has lost nothing). */
  hub_missing?: true;
  /** The age public key backups are encrypted to. */
  encrypt_to?: string;
  /** Human-readable warnings for degraded backup state (e.g. missing or damaged vaults). */
  warnings?: string[];
}

/** Device ids of two paths, or undefined when either can't be read. */
function devOf(path: string): number | undefined {
  try {
    return statSync(path).dev;
  } catch {
    return undefined;
  }
}

/** Whether the backup folder (or the nearest folder above it that exists) is on the home's disk. */
export function sameDisk(home: string, dir: string): boolean {
  let probe = dir;
  while (!existsSync(probe) && dirname(probe) !== probe) probe = dirname(probe);
  const a = devOf(home);
  const b = devOf(probe);
  return a !== undefined && a === b;
}

/**
 * What `restore` would accept for the lost vaults `lost`, by its own check (restore.ts refusesOneVault): each beside the
 * others under a name of its own, or, where one of them (or a lost hub.db) needs the whole home's restore, that one for
 * all: it moves the home aside, and with it any vault restored beside the others first. `dir` holds the snapshots.
 * `forAnyone`: for a vault's 503, answered before the caller is known: nothing of a copy already here.
 */
export function restoreWays(home: string, lost: string[], o: { hubLost?: boolean; forAnyone?: boolean; env?: NodeJS.ProcessEnv; dir?: string; what?: string } = {}): RestoreWays {
  const { refusesOneVault, wholeHome } = restoreHalf();
  const { hubLost = false, env = process.env, what = "it" } = o;
  const whole = wholeHome(home, env);
  if (!lost.length) return { wholeHome: whole, vaults: new Map() };
  const names = recoveredNames(home, lost);
  const invalid = lost.filter((v) => !commandName(v));
  const refused = lost.filter((v) => commandName(v) && refusesOneVault(home, names.get(v)!, env));
  if (!hubLost && !invalid.length && !refused.length) return { wholeHome: whole, vaults: new Map(lost.map((v) => [v, { as: names.get(v)!, after: afterRestore(home, v, names.get(v)!, o.forAnyone) }])) };
  const list = (vs: string[]) => vs.map((v) => asText(v)).join(", ");
  if (hubLost || lost.length > 1) {
    const why = [
      ...(hubLost ? [`hub.db comes back no other way${existsSync(join(home, "hub.db")) ? "; it is damaged, so the restore stops and says when to add `--forget-revocations`" : ""}`] : []),
      ...(refused.length ? [`${list(refused)} can't be restored beside the others, since it wouldn't keep its attachments to itself (ASSETS_DIR, or a link, leads elsewhere)`] : []),
      ...(invalid.length ? [`no command is given for ${list(invalid)} alone, since that isn't a valid vault name`] : []),
    ];
    const all = `one restore of the whole home covers everything lost here (${hubLost ? "hub.db, " : ""}${list(lost)}): \`${whole}\`, once, with Parachute stopped and each one's folder copied aside (${why.join("; ")}). Don't restore one of them alone before it: the copy would go aside with the home as it is now. It puts every other vault back to that snapshot too, so use one that holds them all (\`parachute restore\` lists the vaults in each); a vault it lacks can be restored into a home of its own (docs/BACKUPS.md)`;
    return { wholeHome: whole, vaults: new Map(lost.map((v, i) => [v, { instead: i ? `the one restore of the whole home, given for ${asText(lost[0]!)}, brings ${what} back too` : all }])) };
  }
  const v = lost[0]!;
  const others = `Restoring the whole home puts every other vault back to that snapshot too, so use one that holds ${asText(v)} (\`parachute restore\` lists the vaults in each)`;
  const snapshot = `${shellWord(o.dir ?? backupSettings(home, env).dir)}/snapshots/<snapshot>`;
  const instead = invalid.length
    ? `${asText(v)} isn't a valid vault name, so no command is given for it alone; restoring the whole home (\`${whole}\`, with Parachute stopped) brings ${what} back. ${others}`
    : `a vault restored beside the others here wouldn't keep its attachments to itself (ASSETS_DIR, or a link, leads elsewhere), so restoring the whole home (\`${whole}\`, with Parachute stopped), or the vault into a home of its own (\`env -u ASSETS_DIR PARACHUTE_HOME=<a new folder> parachute restore ${snapshot} --vault ${v} --as ${names.get(v)}\`), brings ${what} back. ${others}`;
  return { wholeHome: whole, vaults: new Map([[v, { instead }]]) };
}

/**
 * R4-P2-01: how the copy `as` takes back the name of `v`, and that keys made for the old vault don't carry over (`vault
 * rm` revokes them; a copy holds none). `vault rm` deletes the old folder, so the step before all of these copies it
 * aside (hub shell-word.ts keepFirst). No path of the home: a vault's 503 says this too.
 */
function afterRestore(home: string, v: string, as: string, forAnyone = false): string {
  // Someone who has restored once and asks again. The copy is named only when its name holds the whole of
  // `v`: a cut one may be another vault's.
  const n = Number(/-recovered-(\d+)$/.exec(as)?.[1] ?? 1) - 1;
  const copies = Array.from({ length: n }, (_, i) => copyName(v, i + 1)).filter((c) => existsSync(join(home, "vault", "data", c, "vault.db")));
  const which = copies.at(-1)?.startsWith(v) ? `If ${copies.at(-1)} is already that copy` : `If a copy of ${v} is here already (look inside: a long name is cut, so another vault's copy can have a name like it)`;
  const again = (use: string) => (copies.length && !forAnyone ? `${which}, don't restore again${use}. ` : "");
  if (!validateVaultName(v).ok) return `${again("")}The copy keeps its own name, since ${v} is a reserved name now. Once it holds what you need, and the old folder is copied aside, remove the lost one: \`parachute vault rm ${v} --yes\`; keys and app connections made for ${v} must then be issued again for the copy`;
  return `${again(": use its name in the steps below")}To give the copy the name ${v}, once the old folder is copied aside: \`parachute vault rm ${v} --yes\` (it deletes that folder), then \`parachute vault rename ${as} ${v} --yes\`; keys and app connections made for ${v} must then be issued again`;
}

/** How to bring back a lost vault, in words: beside the others, or, where that is refused, the ways that aren't. */
export function bringBack(v: string, ways: RestoreWays, what = "it"): string {
  const { as, instead } = ways.vaults.get(v)!;
  return instead ?? `\`parachute restore <snapshot> --vault ${v} --as ${as}\` brings ${what} back`;
}

/** `<v>-recovered`, or `-recovered-<n>`, cut to the 32 characters a name may have. */
const copyName = (v: string, n: number): string => {
  const end = n === 1 ? "-recovered" : `-recovered-${n}`;
  return v.slice(0, 32 - end.length) + end;
};

/**
 * The name to bring each vault back as, beside the others: a free `copyName`. Chosen in one pass over every vault here,
 * each name taken as it is chosen, so no two have the same one (long names that start the same are cut to one), and a
 * vault asked about alone gets the name it has in the whole list.
 */
function recoveredNames(home: string, asked: string[]): Map<string, string> {
  const data = join(home, "vault", "data");
  const here = existsSync(data) ? readdirSync(data) : []; // links that lead nowhere too: restore takes no name in use
  const taken = new Set(here);
  const isCopy = (v: string) => /-recovered(-\d+)?$/.test(v);
  const order = [...new Set([...here.sort((a, b) => Number(isCopy(a)) - Number(isCopy(b)) || (a < b ? -1 : 1)), ...asked])];
  const names = new Map<string, string>();
  for (const v of order.filter(commandName)) {
    let n = 1;
    while (taken.has(copyName(v, n))) n++;
    taken.add(copyName(v, n));
    names.set(v, copyName(v, n));
  }
  return names;
}

/** The name to bring one vault back as. */
export const recoveredName = (home: string, v: string): string => recoveredNames(home, [v]).get(v)!;

/** Whether hub.db is gone from a home with a snapshot that holds one (an encrypted one doesn't say, so it counts). */
function hubMissing(home: string, dir: string): boolean {
  if (existsSync(join(home, "hub.db"))) return false;
  return listSnapshots(dir).reverse().some((n) => {
    const m = readJson(join(dir, "snapshots", n, "manifest.json")) as Manifest | undefined;
    return m?.version === SEALED_VERSION || m?.files?.["hub.db"] !== undefined;
  });
}

/** Whether hub.db is there but damaged: read whole, as doctor does. */
const hubDamaged = (home: string): boolean => existsSync(join(home, "hub.db")) && restoreHalf().integrity(join(home, "hub.db")) !== null;

/** restore.ts, which loads this file: asked for only when needed. */
const restoreHalf = () => require("./restore.ts") as typeof import("./restore.ts");

/**
 * The home's backup health (§5.5): off (no schedule), never, failed (the last run), stale (no good backup for two
 * days), degraded (a registered vault's vault.db is missing on disk, or the last backup found it damaged), same-disk (the backups die
 * with the home's disk: cleared by a folder on another device or a post_hook that copies them off), else ok.
 */
export function backupHealth(home: string, env: NodeJS.ProcessEnv = process.env, now = new Date()): BackupHealth {
  const s = backupSettings(home, env);
  const last = readLastBackup(home, s.dir);
  // A registered vault with no vault.db, as it stands now: a vault restored since the last backup no longer counts.
  // last-backup.json (already this home's, never another's) only says whether the newest snapshot lacks it too.
  const vaultsMissing = vaultsMissingData(home);
  const inSnapshot = new Set(last?.result === "ok" ? (last.vaults_missing ?? []) : []);
  const file = (v: string) => asText(v, `vault/data/${v}/vault.db`);
  // A vault.db the last good backup couldn't read (damaged): as the last run found it, since telling damage needs a
  // read of the whole file; the next backup clears it once the vault reads again.
  // Named until the next backup reads it again (one that is put right is cleared by `parachute backup now`), unless
  // the vault has since gone from the home or lost its vault.db (then it is missing, said above).
  const damaged = last?.result === "ok"
    ? (last.vaults_damaged ?? []).filter((v) => !vaultsMissing.includes(v) && existsSync(join(home, "vault", "data", v, "vault.db")))
    : [];
  const lost = [...vaultsMissing, ...damaged];
  const hubGone = hubMissing(home, s.dir);
  const ways = lost.length ? restoreWays(home, lost, { hubLost: hubGone || hubDamaged(home), env, dir: s.dir }) : null;
  const recover = (v: string) => {
    const { as, after, instead } = ways!.vaults.get(v)!;
    return `${keepFirst(home, v)}. ${as ? `Then run \`parachute restore\` to list snapshots and \`parachute restore <snapshot> --vault ${v} --as ${as}\` to recover. ${after}.` : `Then: \`parachute restore\` lists the snapshots; ${instead}.`}`;
  };
  const warnings = vaultsMissing.map((v) =>
    `vault ${asText(v)}: ${file(v)} is missing${inSnapshot.has(v) ? ", and the newest snapshot has no copy of it" : ""}. ${recover(v)}`);
  for (const v of damaged) {
    warnings.push(
      `vault ${asText(v)}: ${file(v)} is damaged (SQLite can't read it), so the newest snapshot has no copy of it; earlier snapshots holding it are kept. ` +
        `${recover(v)} Once it is put right, \`parachute backup now\`: this holds until the next backup reads the vault again.`,
    );
  }
  const missingMeta = {
    ...(vaultsMissing.length ? { vaults_missing: vaultsMissing } : {}),
    ...(damaged.length ? { vaults_damaged: damaged } : {}),
    ...(hubGone ? { hub_missing: true as const } : {}),
    ...(warnings.length ? { warnings } : {}),
  };
  const base = {
    schedule: s.schedule,
    dir: s.dir,
    ...(s.encryptTo ? { encrypt_to: s.encryptTo } : {}),
    ...(last ? { last_at: last.at } : {}),
    ...(last?.last_ok_at ? { last_ok_at: last.last_ok_at } : {}),
    ...missingMeta,
  };
  if (s.schedule === "off") return { ...base, status: "off", detail: `scheduled backups are off: \`parachute backup schedule on\` turns them on, ${s.encryptProblem ? `and \`parachute backup now\` fails: ${s.encryptProblem}` : "`parachute backup now` runs one"}` };
  if (s.dirProblem ?? s.encryptProblem) return { ...base, status: "failed", detail: (s.dirProblem ?? s.encryptProblem)! };
  if (!last) return { ...base, status: "never", detail: `no backup yet; the server backs up at ${s.schedule} daily and at its start, or run \`parachute backup now\`` };
  if (last.result === "failed") return { ...base, status: "failed", detail: `the backup at ${last.at} failed: ${last.error ?? "unknown error"}` };
  const okAt = Date.parse(last.last_ok_at ?? last.at);
  if (!(now.getTime() - okAt <= 2 * INTERVAL_MS)) return { ...base, status: "stale", detail: `the last good backup is from ${last.last_ok_at ?? last.at}, more than two days ago; is the server running? \`parachute backup now\` runs one` };
  const offDisk = s.postHook ? last.post_hook?.exit_code === 0 : !sameDisk(home, s.dir);
  const why = s.postHook ? "its post_hook did not finish" : `${s.dir} is on the same disk as the home`;
  if (vaultsMissing.length > 0 || damaged.length > 0) {
    // Degraded outranks same-disk, so the same-disk warning rides along rather than being lost.
    const sameDiskWarning = offDisk ? [] : [`${why}: one failing disk loses both (docs/BACKUPS.md)`];
    const lacks = [
      ...(vaultsMissing.length ? [`vault.db is missing for: ${vaultsMissing.map((v) => asText(v)).join(", ")}`] : []),
      ...(damaged.length ? [`vault.db is damaged for: ${damaged.map((v) => asText(v)).join(", ")}`] : []),
    ];
    return {
      ...base,
      warnings: [...warnings, ...sameDiskWarning],
      status: "degraded",
      detail: `backed up at ${last.at}, but ${lacks.join("; ")}; run \`parachute restore\` to recover`,
    };
  }
  if (!offDisk) {
    return { ...base, status: "same-disk", detail: `backed up at ${last.at}, but ${why}: one failing disk loses both. Set backup.dir to another disk, or a backup.post_hook that copies it off (docs/BACKUPS.md)` };
  }
  return { ...base, status: "ok", detail: `backed up at ${last.at}${s.postHook ? " and copied off by its post_hook" : ""}` };
}

// ── the backup ───────────────────────────────────────────────────────────────────────────────────────────────

export class BackupError extends Error {}

/** Snapshot folder names: an ISO time with `-` for `:` (portable to every disk); sorts in time order. */
const SNAPSHOT_NAME = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})(\.\d{3})?Z$/;
export const snapshotName = (d: Date) => d.toISOString().replace(/:/g, "-");
export function snapshotDate(name: string): Date | null {
  const m = SNAPSHOT_NAME.exec(name);
  if (!m) return null;
  const d = new Date(`${m[1]}T${m[2]}:${m[3]}:${m[4]}${m[5] ?? ""}Z`);
  return Number.isFinite(d.getTime()) ? d : null;
}

export interface Manifest {
  /** 2; 3 for an encrypted snapshot, whose `files` is the archive alone and whose attachments go by their encrypted
   *  copy's name and sha256 (`<random>.age` for the path too): the full version 2 manifest is inside the archive. */
  version: 2 | 3;
  /** Version 3: the age public key it is encrypted to. */
  encrypted_to?: string;
  release: string;
  at: string;
  /** The home this snapshot is of. */
  home: string;
  /** Every file under home/, by its path relative to the home: its sha256. */
  files: Record<string, string>;
  /** Each database's schema number. */
  schemas: Record<string, number | null>;
  /** Databases in the home other than hub.db and the vaults', left out (a live database is copied by VACUUM INTO only). */
  left_out?: string[];
  /** Files (and folders, ending in /) of the home that couldn't be read, so this snapshot lacks them; the run failed. */
  unreadable?: string[];
  vaults: Record<
    string,
    {
      /** The vault's attachments by stored path: the content's sha256, and where its copy is under files/
       *  (`<vault>/<path>`, or `<vault>/<path>@<sha256 prefix>` for a file whose content changed since an older
       *  snapshot took its copy: a copy in files/ is never rewritten). */
      attachments: Record<string, { sha256: string; file: string }>;
      /** Paths whose file the vault let go on purpose (kept as a transcript only). */
      released: number;
      /** Paths whose file was not on disk. */
      missing: string[];
      /** How many records (notes) its database held. Absent in snapshots from before T-700 P0-2: read from the copy. */
      records?: number;
    }
  >;
  /** Registered vaults (a vault.yaml) whose vault.db was not there when this ran: not in this snapshot. */
  vaults_missing?: string[];
  /** Vaults whose vault.db SQLite refused when this ran (damaged): not in this snapshot. Earlier copies are held. */
  vaults_damaged?: string[];
}

export interface BackupOptions {
  now?: Date;
  env?: NodeJS.ProcessEnv;
  /** Free bytes on the folder's disk (tests make a full disk). */
  freeBytes?: (path: string) => number;
  /** Where the `age` program is (tests: nowhere). */
  findAge?: (env: NodeJS.ProcessEnv) => string | null;
  say?: (line: string) => void;
}

const FILE_MODE = 0o600;
const DIR_MODE = 0o700;
const mkdir = (p: string) => mkdirSync(p, { recursive: true, mode: DIR_MODE });

export function sha256File(path: string): string {
  const fd = openSync(path, "r");
  try {
    return sha256Fd(fd);
  } finally {
    closeSync(fd);
  }
}

export function sha256Fd(fd: number): string {
  const h = createHash("sha256");
  const buf = Buffer.allocUnsafe(1 << 20);
  for (let n; (n = readSync(fd, buf, 0, buf.length, null)) > 0; ) h.update(buf.subarray(0, n));
  return h.digest("hex");
}

function writeJsonAtomic(path: string, value: unknown): void {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 1)}\n`, { mode: FILE_MODE });
  renameSync(tmp, path);
}

/** Copy one file: a reflink (clonefile on macOS, FICLONE on Linux) where the disk has them, else bytes. Never a link. */
function copyOnce(src: string, dest: string): void {
  copyFileSync(src, dest, fsc.COPYFILE_FICLONE);
  chmodSync(dest, FILE_MODE);
}

/**
 * copyOnce. "gone": the source went away since it was listed (deleted while the backup runs). "unreadable": the source
 * can't be read; the snapshot is still made (one bad file must not stop every backup of the home) and the run ends
 * failed, naming it, since a backup that silently lacks a file it could see is worse than one that says it failed.
 * Anything else (the backup folder can't be written) fails the run at once.
 */
function copyIfThere(src: string, dest: string): "copied" | "gone" | "unreadable" {
  try {
    copyOnce(src, dest);
    return "copied";
  } catch (err) {
    rmSync(dest, { force: true });
    const code = (err as NodeJS.ErrnoException).code;
    if ((code === "ENOENT" || code === "ENOTDIR") && !existsSync(src)) return "gone";
    if (code === "EACCES" || code === "EPERM") {
      try {
        accessSync(src, fsc.R_OK);
      } catch {
        return "unreadable"; // the source: the run goes on and fails at the end, naming it
      }
    }
    throw err; // the backup folder can't be written, or worse: the run fails now
  }
}

/**
 * VACUUM INTO: a consistent copy of a live database, its WAL included, with writers going on. Read-only, so the backup
 * never changes the home (a read-write connection closing last would checkpoint the WAL into it).
 */
function vacuumInto(src: string, dest: string): void {
  const copy = (opts: { readonly: true } | { readwrite: true; create: false }) => {
    const db = new Database(src, opts);
    try {
      db.exec("PRAGMA busy_timeout = 30000");
      db.run("VACUUM INTO ?", [dest]);
    } finally {
      db.close();
    }
  };
  try {
    copy({ readonly: true });
  } catch (err) {
    // A database left mid-write by a crash (a hot journal: SQLITE_READONLY_ROLLBACK) can only be opened by a connection that
    // may recover it. Any other error (busy, a full disk, a broken file) is the error.
    const why = `${(err as { code?: string }).code ?? ""} ${err instanceof Error ? err.message : ""}`;
    if (!/SQLITE_READONLY_(ROLLBACK|RECOVERY|CANTINIT)/.test(why)) throw err;
    rmSync(dest, { force: true });
    try {
      copy({ readwrite: true, create: false });
    } catch (again) {
      throw new Error(`${again instanceof Error ? again.message : String(again)} (opening it to recover it, after: ${err instanceof Error ? err.message : String(err)})`);
    }
  }
  chmodSync(dest, FILE_MODE);
}

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Whether SQLite refused a database as damaged (not a database, malformed), as opposed to busy, a full disk or the like. */
function isDamage(err: unknown): boolean {
  return /SQLITE_(NOTADB|CORRUPT)|file is not a database|database disk image is malformed/i.test(`${(err as { code?: string }).code ?? ""} ${errText(err)}`);
}

/** The vaults of a home: folders under vault/data with a vault.db. */
export function homeVaults(home: string): string[] {
  const data = join(home, "vault", "data");
  try {
    return readdirSync(data)
      .filter((n) => !n.startsWith(".") && existsSync(join(data, n, "vault.db")))
      .sort();
  } catch {
    return [];
  }
}

/** The vault's .env (for ASSETS_DIR), as the vault reads it: one in the home's older place, which it moves here first, included. */
export function envFile(home: string): Record<string, string> {
  try {
    const at = join(home, "vault", ".env");
    return parseEnvFile(readFileSync(existsSync(at) ? at : join(home, ".env"), "utf8"));
  } catch {
    return {};
  }
}

/** Where a vault's attachment files are: ASSETS_DIR (env, then vault/.env) for every vault, else the vault's assets/. */
export function assetsRoot(home: string, vault: string, env: NodeJS.ProcessEnv = process.env): string {
  const shared = env.ASSETS_DIR || envFile(home).ASSETS_DIR;
  return shared ? resolve(shared) : join(home, "vault", "data", vault, "assets");
}

/**
 * What the snapshot leaves out of the home: what the next install brings back (the core runtime, bin, transcription
 * models, bun's cache), run state and logs, attachment files and git mirrors (files/ has the attachments), and
 * databases with their sidecars (hub.db and each vault.db are copied by VACUUM INTO; another database is named in the
 * manifest's left_out, never copied live byte by byte).
 */
const HOME_SKIP_TOP = new Set(["run", "core", "bin", "transcription", ".bun"]);
const HOME_SKIP_DIR = new Set(["node_modules", "logs", ".rename-backups"]);
const isDbFile = (name: string) => /\.(db|sqlite|sqlite3)$/.test(name);
const isSidecar = (name: string) => /\.(db-wal|db-shm|db-journal|sqlite-wal|sqlite-shm|lock|tmp|sock|pid)$/.test(name);

/** An error that says the path is no longer there (removed, or a folder replaced by a file) since it was listed. */
const gone = (err: unknown) => ["ENOENT", "ENOTDIR"].includes((err as NodeJS.ErrnoException).code ?? "");
/** Something the backup couldn't read: its path (a folder's ending in /) and the error's code. */
export interface Unreadable {
  path: string;
  code: string;
}
const codeOf = (err: unknown) => (err as NodeJS.ErrnoException).code ?? "error";
/** The path, with why when it isn't its permissions (a symlink loop, an I/O error), for a message. */
const said = (u: Unreadable) => (u.code === "EACCES" || u.code === "EPERM" ? u.path : `${u.path} (${u.code})`);

/**
 * Every regular file under `dir` (relative paths), skipping what `skip(rel, isDir)` says (a skipped folder with all it
 * holds; `skip` must have no side effects). What can't be read goes to `unreadable`, unless the walk would have left it
 * out whatever it is. Symlinks are not followed.
 */
function filesUnder(dir: string, skip: (rel: string, isDir: boolean) => boolean = () => false, unreadable?: (u: Unreadable) => void): string[] {
  const out: string[] = [];
  const walk = (rel: string) => {
    let names: string[] = [];
    try {
      names = readdirSync(join(dir, rel)).sort();
    } catch (err) {
      // A folder removed (or replaced) since it was listed is nothing; one that can't be read is reported (when asked).
      if (unreadable && !gone(err)) unreadable({ path: rel ? `${rel}/` : "./", code: codeOf(err) }); // the root too
      return;
    }
    for (const n of names) {
      const r = rel ? join(rel, n) : n;
      let st: import("node:fs").Stats | undefined;
      try {
        st = lstatSync(join(dir, r));
      } catch (err) {
        // In a folder that can be listed but not searched: its type is unknown, so it is reported unless the walk would
        // leave it out as a file and as a folder alike.
        if (unreadable && !gone(err) && !(skip(r, false) && skip(r, true))) unreadable({ path: r, code: codeOf(err) });
        continue;
      }
      if (st.isDirectory()) {
        if (!skip(r, true)) walk(r);
      } else if (st.isFile() && !skip(r, false)) out.push(r);
    }
  };
  walk("");
  return out;
}

/** The home's files the snapshot copies as they are (see HOME_SKIP_TOP), and the databases it leaves out. */
export function homeFiles(home: string, env: NodeJS.ProcessEnv, vaultList: string[], unreadable: Unreadable[]): { copy: string[]; leftOut: string[] } {
  const vaults = new Set(vaultList);
  const realHome = real(resolve(home));
  const shared = env.ASSETS_DIR || envFile(home).ASSETS_DIR;
  const sharedAssets = shared ? real(resolve(shared)) : undefined;
  const isDb = (rel: string) => isDbFile(basename(rel));
  const listed = filesUnder(
    home,
    (rel, isDir) => {
      const parts = rel.split(sep);
      const name = parts[parts.length - 1]!;
      if (isDir) {
        if (parts.length === 1 && HOME_SKIP_TOP.has(name)) return true;
        if (HOME_SKIP_DIR.has(name)) return true;
        if (parts.length === 3 && parts[0] === "vault" && parts[1] === "data" && name.startsWith(".restoring-")) return true; // a restore's staging
        if (parts.length === 4 && parts[0] === "vault" && parts[1] === "data" && (name === "assets" || name === "mirror")) return true;
        return sharedAssets !== undefined && join(realHome, rel) === sharedAssets;
      }
      return isSidecar(name);
    },
    (u) => unreadable.push(u),
  );
  // Databases: hub.db and each listed vault's vault.db are copied by VACUUM INTO; any other is named, never copied live.
  const vaultDb = (rel: string) => {
    const parts = rel.split(sep);
    return parts.length === 4 && parts[0] === "vault" && parts[1] === "data" && vaults.has(parts[2]!) && parts[3] === "vault.db";
  };
  return { copy: listed.filter((rel) => !isDb(rel)), leftOut: listed.filter((rel) => isDb(rel) && rel !== "hub.db" && !vaultDb(rel)) };
}

/** How many records (notes) a vault database holds; null when it can't be read. */
export function recordsIn(dbPath: string): number | null {
  try {
    const db = new Database(dbPath, { readonly: true });
    try {
      if (!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'notes'").get()) return 0;
      return (db.query("SELECT count(*) AS n FROM notes").get() as { n: number }).n;
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

/** The attachment paths a vault database names, each with whether every row naming it let its file go. */
function attachmentsIn(dbPath: string): Map<string, boolean> {
  const db = new Database(dbPath, { readonly: true });
  try {
    const has = db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'attachments'").get();
    if (!has) return new Map();
    const rows = db.query("SELECT path, metadata FROM attachments").all() as { path: string; metadata: string | null }[];
    const out = new Map<string, boolean>();
    for (const r of rows) {
      let released = false;
      try {
        released = JSON.parse(r.metadata ?? "{}")?.file_released === true;
      } catch {}
      out.set(r.path, (out.get(r.path) ?? true) && released);
    }
    return out;
  } finally {
    db.close();
  }
}

export type BackupResult = LastBackup;

/**
 * Back the home up into `settings.dir`. Writes last-backup.json either way and returns what it wrote; a failure
 * removes the half-made snapshot and leaves every earlier one as it was.
 */
export function runBackup(home: string, opts: BackupOptions = {}): BackupResult {
  const env = opts.env ?? process.env;
  const s = backupSettings(home, env);
  const now = opts.now ?? new Date();
  const say = opts.say ?? (() => {});
  const started = now.toISOString();
  const prev = readLastBackup(home, s.dir);
  const result: LastBackup = {
    at: started,
    finished_at: started,
    result: "failed",
    destination: s.dir,
    bytes: 0,
    files_copied: 0,
    files_reused: 0,
    files_missing: 0,
    files_released: 0,
    pruned: 0,
    swept: 0,
    same_disk: false,
    ...(prev?.last_ok_at ? { last_ok_at: prev.last_ok_at } : {}),
  };
  let lock: Database | undefined;
  let partial: string | undefined;
  let stage: string | undefined;
  let stageLock: Database | undefined;
  let busy = false;
  let refused = false;
  try {
    if (s.dirProblem) throw new BackupError(s.dirProblem);
    if (s.encryptProblem) throw new BackupError(`${s.encryptProblem}. Nothing was backed up`);
    const seal = s.encryptTo ? { to: s.encryptTo, age: ageFor(s.encryptTo, env, opts.findAge) } : undefined;
    if (!existsSync(join(home, "hub.db")) && homeVaults(home).length === 0) throw new BackupError(`${home} has no hub.db and no vault: nothing to back up`);
    // A folder this makes is 0700; one the person chose and made is left as they made it (what goes in it is 0700/0600).
    mkdir(join(s.dir, "snapshots"));
    mkdir(join(s.dir, "files"));
    try {
      lock = takeFileLock(join(s.dir, ".lock"), 0);
    } catch (err) {
      if (isLockBusy(err)) {
        busy = true; // the backup that holds it records its own outcome; this one changes nothing
        result.busy = true;
        throw new BackupError("another backup into this folder is running; this one did nothing");
      }
      throw err;
    }
    const free = opts.freeBytes ?? ((p: string) => {
      const f = statfsSync(p);
      return f.bavail * f.bsize;
    });
    const roomFor = (need: number, what: string, at = s.dir) => {
      const have = free(at);
      if (have < need * 1.1 + 50e6) throw new BackupError(`not enough room in ${at}: ${what} needs ${mb(need)} and the disk has ${mb(have)} free. Nothing was removed.`);
    };

    // One home per folder, checked again now the lock is held: another home's first run may have claimed it since.
    const owner = folderOwner(s.dir, home);
    if (!owner) writeJsonAtomic(join(s.dir, OWNER_FILE), { home: real(resolve(home)) });
    else if (!owner.mine) {
      refused = true;
      throw new BackupError(`the backup folder ${s.dir} is refused: ${owner.who}. Set backup.dir (env ${ENV.dir}) to a folder of this home's own, or, if the folder is this home's, remove ${join(s.dir, OWNER_FILE)}`);
    }

    // A run cut short (a crash, a full disk, serve stopping) leaves a .partial-* folder, a files/.incoming-* copy and
    // *.tmp files: the lock says none is running now.
    for (const n of readdirSync(join(s.dir, "snapshots"))) if (n.startsWith(".partial-")) rmSync(join(s.dir, "snapshots", n), { recursive: true, force: true });
    const own = [
      [s.dir, /^(last-backup|home)\.json\.\d+\.tmp$/],
      [join(s.dir, "files"), /^(\.incoming-\d+|index\.json\.\d+\.tmp)$/],
    ] as const;
    for (const [d, re] of own) for (const n of readdirSync(d)) if (re.test(n) && lstatSync(join(d, n)).isFile()) rmSync(join(d, n));

    // An encrypted run cut short leaves its plain staging folder in the home's run/. One still running (into another
    // backup folder) holds its lock.
    for (const n of existsSync(join(home, "run")) ? readdirSync(join(home, "run")) : []) {
      if (!STAGE.test(n)) continue;
      try {
        takeFileLock(join(home, "run", n, STAGE_LOCK), 0).close();
      } catch (err) {
        if (isLockBusy(err)) continue;
      }
      rmSync(join(home, "run", n), { recursive: true, force: true });
    }

    // 1. Room for the databases and the home's other files.
    const vaults = homeVaults(home);
    const dbs = [...(existsSync(join(home, "hub.db")) ? ["hub.db"] : []), ...vaults.map((v) => join("vault", "data", v, "vault.db"))];
    const sizeOf = (p: string) => statSync(p, { throwIfNoEntry: false })?.size ?? 0;
    const unreadable: Unreadable[] = [];
    const { copy: small, leftOut } = homeFiles(home, env, vaults, unreadable);
    const need = dbs.reduce((n, rel) => n + sizeOf(join(home, rel)) + sizeOf(join(home, `${rel}-wal`)), 0) + small.reduce((n, rel) => n + sizeOf(join(home, rel)), 0);
    roomFor(need, "the databases and settings");
    // An encrypted one is put together in the home: the copy and its tar, with the archive written beside them. On one
    // disk that is all three at once.
    const oneDisk = seal !== undefined && sameDisk(home, s.dir);
    if (seal) roomFor(need * (oneDisk ? 3 : 2), "putting the encrypted backup together (a copy and its archive, removed again)", home);

    const name = snapshotName(now);
    partial = join(s.dir, "snapshots", `.partial-${name}`);
    // Plain bytes are written in `work` only: the snapshot itself, or for an encrypted one a folder in the home.
    if (seal) {
      stage = join(home, "run", `.backup-stage-${process.pid}`);
      mkdir(stage);
      stageLock = takeFileLock(join(stage, STAGE_LOCK), 0);
    }
    const work = stage ?? partial;
    mkdir(partial);
    const snapHome = join(work, "home");
    mkdir(snapHome);
    const missingData = vaultsMissingData(home);
    const manifest: Manifest = { version: 2, release: core.version, at: started, home: resolve(home), files: {}, schemas: {}, vaults: {}, ...(leftOut.length ? { left_out: leftOut } : {}), ...(missingData.length ? { vaults_missing: missingData } : {}) };
    if (missingData.length) result.vaults_missing = missingData; // `backup now` warns about each

    // 2. Databases first (VACUUM INTO: consistent under live writers), then the small files beside them. A vault.db
    // SQLite refuses as damaged is left out and named (one bad vault must not stop the backup of every other); hub.db
    // refused, or every vault refused, fails the run as before.
    const damaged: string[] = [];
    for (const rel of dbs) {
      const to = join(snapHome, rel);
      mkdir(dirname(to));
      try {
        vacuumInto(join(home, rel), to);
      } catch (err) {
        rmSync(to, { force: true });
        if (rel === "hub.db") throw new BackupError(`hub.db can't be copied (${errText(err)}); nothing was backed up. \`parachute doctor\` checks it; \`parachute restore\` lists the snapshots that hold a good copy`);
        if (!isDamage(err)) throw err;
        const v = rel.split(sep)[2]!;
        damaged.push(v);
        say(`  ${pathText(rel)}: damaged (${errText(err)}), left out`);
        continue;
      }
      manifest.files[rel] = sha256File(to);
      manifest.schemas[rel] = schemaOf(to, stage ?? s.dir) ?? null;
      say(`  ${pathText(rel)}`);
    }
    if (damaged.length) {
      if (damaged.length === vaults.length) throw new BackupError(`no vault can be copied: vault.db is damaged for ${damaged.map((v) => asText(v)).join(", ")}; nothing was backed up. \`parachute doctor\` checks each; \`parachute restore\` lists the snapshots that hold a good copy`);
      manifest.vaults_damaged = damaged;
      result.vaults_damaged = damaged; // `backup now` warns about each
    }
    const copied = vaults.filter((v) => !damaged.includes(v));
    for (const rel of small) {
      const to = join(snapHome, rel);
      mkdir(dirname(to));
      const got = copyIfThere(join(home, rel), to);
      if (got === "unreadable") unreadable.push({ path: rel, code: "EACCES" });
      if (got !== "copied") continue; // removed since the listing, or unreadable
      manifest.files[rel] = sha256File(to);
    }

    // 3. Files: every attachment path the copied databases name, into files/<vault>/ once.
    const indexPath = join(s.dir, "files", "index.json");
    const sealed = seal ? readSealed(home, s.dir, seal.to) : undefined;
    const index: Index = sealed ?? readJson(indexPath) ?? {};
    const saveIndex = () => (seal ? writeSealed(home, s.dir, seal.to, sealed!) : writeJsonAtomic(indexPath, index));
    const plan: { vault: string; path: string; key: string; src: string; size: number; mtime: number }[] = [];
    for (const v of copied) {
      const root = assetsRoot(home, v, env);
      const records = recordsIn(join(snapHome, "vault", "data", v, "vault.db"));
      const entry: Manifest["vaults"][string] = { attachments: {}, released: 0, missing: [], ...(records === null ? {} : { records }) };
      manifest.vaults[v] = entry;
      for (const [stored, released] of attachmentsIn(join(snapHome, "vault", "data", v, "vault.db"))) {
        const path = canonicalAssetPath(root, stored);
        if (!path) {
          entry.missing.push(stored); // a path that would leave the assets folder: never followed
          continue;
        }
        const src = confineAssetPath(root, path)!;
        let st: import("node:fs").Stats | undefined;
        try {
          st = statSync(src);
        } catch (err) {
          if (!gone(err)) {
            unreadable.push({ path: shownPath(home, src), code: codeOf(err) }); // an assets folder that can't be searched
            entry.missing.push(path);
            continue;
          }
        }
        if (!st?.isFile()) {
          if (released) entry.released++;
          else entry.missing.push(path);
          continue;
        }
        if (!confineAssetPath(join(s.dir, "files", v), path)) {
          entry.missing.push(path);
          continue;
        }
        // Copied before, and the live file is the same size and age: its copy stands, unread and unhashed.
        const key = `${v}/${path}`;
        const have = index[key];
        const haveFile = have?.file ?? key;
        if (have && have.size === st.size && have.mtime_ms === st.mtimeMs && statSync(join(s.dir, "files", haveFile), { throwIfNoEntry: false })?.size === (have.sealed?.size ?? st.size)) {
          entry.attachments[path] = { sha256: have.sha256, file: haveFile };
          result.files_reused++;
          continue;
        }
        plan.push({ vault: v, path, key, src, size: st.size, mtime: st.mtimeMs });
      }
      result.files_missing += entry.missing.length;
      result.files_released += entry.released;
    }
    const fresh = plan.reduce((n, p) => n + p.size, 0);
    if (!seal) roomFor(fresh, "the attachment files not yet copied");
    else {
      const largest = plan.reduce((n, p) => Math.max(n, p.size), 0);
      if (oneDisk) roomFor(fresh + Math.max(largest, need * 2), "the attachment files not yet copied, and the encrypted archive");
      else {
        roomFor(fresh + need, "the attachment files not yet copied, and the encrypted archive");
        roomFor(Math.max(largest, need), "encrypting the largest attachment, and the archive", home);
      }
    }
    try {
      for (const p of plan) {
        const tmp = stage ? join(stage, "incoming") : join(s.dir, "files", `.incoming-${process.pid}`);
        const got = copyIfThere(p.src, tmp);
        if (got === "unreadable") {
          unreadable.push({ path: shownPath(home, p.src), code: "EACCES" });
          manifest.vaults[p.vault]!.missing.push(p.path); // in the snapshot's vault entry, so a restore accounts for it
          result.files_missing++;
          continue;
        }
        if (got === "gone") {
          manifest.vaults[p.vault]!.missing.push(p.path); // deleted while the backup ran
          result.files_missing++;
          continue;
        }
        const sha256 = sha256File(tmp);
        if (seal) {
          const out = join(s.dir, "files", `.incoming-${process.pid}`);
          encryptFile(seal.age, seal.to, tmp, out);
          rmSync(tmp);
          const file = sealedName();
          const sealed = { size: statSync(out).size, sha256: sha256File(out) };
          renameSync(out, join(s.dir, "files", file));
          index[p.key] = { size: p.size, mtime_ms: p.mtime, sha256, file, sealed };
          manifest.vaults[p.vault]!.attachments[p.path] = { sha256, file };
          result.files_copied++;
          result.bytes += sealed.size;
          continue;
        }
        const file = placeCopy(s.dir, p.key, tmp, sha256);
        index[p.key] = { size: p.size, mtime_ms: p.mtime, sha256, file };
        manifest.vaults[p.vault]!.attachments[p.path] = { sha256, file };
        if (existsSync(tmp)) rmSync(tmp, { force: true });
        else {
          result.files_copied++;
          result.bytes += p.size;
        }
      }
    } finally {
      saveIndex();
    }

    if (unreadable.length) manifest.unreadable = unreadable.map((u) => u.path);
    writeJsonAtomic(join(work, "manifest.json"), manifest);
    if (seal) {
      // No AppleDouble files (macOS tar), so the archive holds what the manifest names and nothing else.
      const tar = join(work, "snapshot.tar");
      runTool(["tar", "-cf", tar, "-C", work, "manifest.json", "home"], "tar could not pack the snapshot", { ...env, COPYFILE_DISABLE: "1" });
      encryptFile(seal.age, seal.to, tar, join(partial, SEALED_ARCHIVE));
      writeJsonAtomic(join(partial, "manifest.json"), sealedManifest(manifest, seal.to, sha256File(join(partial, SEALED_ARCHIVE)), index));
      rmSync(snapHome, { recursive: true, force: true });
      rmSync(tar);
      result.encrypted_to = seal.to;
    }
    result.bytes += filesUnder(partial).reduce((n, f) => n + statSync(join(partial!, f)).size, 0);
    const final = join(s.dir, "snapshots", name);
    renameSync(partial, final);
    partial = undefined;
    result.snapshot = name;
    say(`Snapshot ${final}`);

    // A snapshot that lacks what it couldn't read: the run fails, naming them.
    const incomplete = unreadable.length
      ? `the snapshot was made (${name}) without ${plural(unreadable.length, "file or folder", "files or folders")} that can't be read (${unreadable.slice(0, 5).map(said).join(", ")}${unreadable.length > 5 ? `, and ${unreadable.length - 5} more` : ""}): check their permissions`
      : undefined;

    // 4. Retention (the newest complete snapshot always stays, and any holding a vault this one lost), then the sweep.
    const held: Held[] = [];
    result.pruned = prune(s.dir, now, RETENTION, held);
    if (held.length) result.held = held; // `backup now` says which and why
    // A damaged vault's files are named only by earlier snapshots and its unreadable database: none is removed.
    const sweep = damaged.length ? { removed: 0, skipped: `the vault${damaged.length > 1 ? "s" : ""} ${damaged.map((v) => asText(v)).join(", ")} can't be read (vault.db damaged)` } : sweepFiles(home, s.dir, env, sealed);
    if (seal) saveIndex(); // the sweep takes out what is gone
    const kept = listSnapshots(s.dir);
    const locked = kept.filter((n) => (readJson(join(s.dir, "snapshots", n, "manifest.json")) as Manifest | undefined)?.version === SEALED_VERSION).length;
    if (seal && locked < kept.length) result.plain_snapshots = kept.length - locked;
    if (!seal && locked) result.encryption_ended = true;
    result.swept = sweep.removed;
    if (sweep.skipped) result.sweep_skipped = sweep.skipped;

    // 5. The post_hook: the way off this disk (restic, rclone, rsync).
    if (s.postHook) {
      // Bounded: a hook stuck on a dead remote must not hold the lock (and so every later backup) for ever.
      const hook = Bun.spawnSync(["sh", "-c", s.postHook, "post_hook", final], {
        env: { ...env, PARACHUTE_BACKUP_SNAPSHOT: final, PARACHUTE_BACKUP_DIR: s.dir, ...(incomplete ? { PARACHUTE_BACKUP_INCOMPLETE: "1" } : {}) },
        stdout: "inherit",
        stderr: "inherit",
        timeout: HOOK_TIMEOUT_MS,
        killSignal: "SIGKILL",
      });
      const timedOut = hook.exitCode === null || hook.signalCode === "SIGKILL";
      result.post_hook = { exit_code: hook.exitCode, ...(timedOut ? { error: `stopped after ${HOOK_TIMEOUT_MS / 3_600_000} h` } : {}) };
      if (hook.exitCode !== 0) throw new BackupError(`${incomplete ? `${incomplete}; and ` : `the snapshot was made (${name}), but `}backup.post_hook ${timedOut ? `did not finish within ${HOOK_TIMEOUT_MS / 3_600_000} h` : `exited ${hook.exitCode}`}`);
    }
    if (incomplete) throw new BackupError(incomplete);
    result.result = "ok";
    result.last_ok_at = started;
  } catch (err) {
    result.error = err instanceof Error ? err.message : String(err);
    if (partial) rmSync(partial, { recursive: true, force: true });
  } finally {
    stageLock?.close();
    if (stage) rmSync(stage, { recursive: true, force: true });
    result.same_disk = sameDisk(home, s.dir);
    result.finished_at = new Date().toISOString();
    if (!busy) writeLast(home, s.dirProblem || refused ? undefined : s.dir, result);
    lock?.close();
  }
  return result;
}

/** files/index.json: `<vault>/<path>` -> the copy of its current content (size and mtime as last seen, to skip it). */
type Index = Record<string, { size: number; mtime_ms?: number; sha256: string; file?: string; /** The encrypted copy itself. */ sealed?: { size: number; sha256: string } }>;

/** In the home, by backup folder: what each file's encrypted copy there is, and the key they were made for. */
type SealedIndex = { folders?: Record<string, { encrypted_to: string; files: Index }> };

/**
 * The index of the encrypted copies in `dir`: of the entries (this folder's first) the one most of whose files are
 * there, so a folder that moved finds its own. Disks taking turns at one path share its entry: each swap encrypts the
 * files again. Made for another key than `to`, its entries lose their time, so each file is encrypted again; one whose
 * file is gone from the home keeps its old copy (sweepFiles).
 */
function readSealed(home: string, dir: string, to?: string): Index {
  const folders = (readJson(join(home, SEALED_INDEX)) as SealedIndex | undefined)?.folders ?? {};
  const there = new Set(existsSync(join(dir, "files")) ? readdirSync(join(dir, "files")) : []);
  let best: { encrypted_to: string; files: Index } | undefined;
  let most = 0;
  for (const v of [folders[real(dir)], ...Object.values(folders)]) {
    const n = Object.values(v?.files ?? {}).filter((e) => there.has(e.file ?? "")).length;
    if (n > most) [best, most] = [v, n];
  }
  if (!best) return {};
  if (to !== undefined && best.encrypted_to !== to) for (const e of Object.values(best.files)) delete e.mtime_ms;
  return best.files;
}

function writeSealed(home: string, dir: string, to: string, files: Index): void {
  const folders = (readJson(join(home, SEALED_INDEX)) as SealedIndex | undefined)?.folders ?? {};
  writeJsonAtomic(join(home, SEALED_INDEX), { folders: { ...folders, [real(dir)]: { encrypted_to: to, files } } });
}

/** The `age` program, once it has taken this key (an old age doesn't know the post-quantum kind); else why not. */
function ageFor(to: string, env: NodeJS.ProcessEnv, find: (env: NodeJS.ProcessEnv) => string | null = findAge): string {
  const age = find(env);
  if (!age) throw new BackupError("backup.encrypt_to is set and the `age` program isn't on this machine's PATH, so nothing was backed up (never unencrypted). Install it (apt, dnf, pacman or brew install age; https://age-encryption.org), then `parachute backup now`");
  try {
    runTool([age, "-r", to, "/dev/null"], `${age} refused the key ${shortKey(to)}`);
  } catch (err) {
    throw new BackupError(`${errText(err)}. Nothing was backed up (never unencrypted); an age before 1.3 doesn't know the longer age1pq1 keys`);
  }
  return age;
}

/** What an encrypted snapshot says in the open: what retention and the sweep read, and the encrypted files' sha256. */
function sealedManifest(m: Manifest, to: string, archive: string, index: Index): Manifest {
  const { vaults, unreadable, left_out: _named, ...rest } = m;
  const open = (v: string, e: Manifest["vaults"][string]): Manifest["vaults"][string] => ({
    ...e,
    missing: [], // names: inside
    attachments: Object.fromEntries(Object.entries(e.attachments).map(([path, a]) => [a.file, { sha256: index[`${v}/${path}`]!.sealed!.sha256, file: a.file }])),
  });
  return {
    ...rest,
    version: SEALED_VERSION,
    encrypted_to: to,
    files: { [SEALED_ARCHIVE]: archive },
    schemas: {},
    vaults: Object.fromEntries(Object.entries(vaults).map(([v, e]) => [v, open(v, e)])),
    ...(unreadable ? { unreadable: unreadable.map(() => "(named inside)") } : {}),
  };
}

/** A manifest retention and the sweep can read: a plain snapshot's (2) or an encrypted one's (3). */
const known = (m: Manifest | undefined): m is Manifest => (m?.version === 2 || m?.version === SEALED_VERSION) && typeof m.vaults === "object" && m.vaults !== null;

/**
 * Put a fresh copy (`tmp`, content `sha256`) of the file `key` (`<vault>/<path>`) in files/, never over a copy another
 * snapshot names: at `<key>` when that is free, else at `<key>@<sha256 prefix>`. A place already holding these bytes is
 * used as it is (`tmp` is left for the caller to remove). Returns the place, relative to files/.
 */
function placeCopy(dir: string, key: string, tmp: string, sha256: string): string {
  for (const file of [key, `${key}@${sha256.slice(0, 16)}`, `${key}@${sha256}`]) {
    const at = join(dir, "files", file);
    if (!inside(at, join(dir, "files") + sep)) continue;
    if (!existsSync(at)) {
      mkdir(dirname(at));
      renameSync(tmp, at);
      return file;
    }
    if (sha256File(at) === sha256) return file;
  }
  throw new BackupError(`no place in files/ for a new copy of ${key}`);
}

/** A path as the backup names it: relative to the home when inside it, else as it is (ASSETS_DIR). */
function shownPath(home: string, p: string): string {
  const h = resolve(home) + sep;
  return p.startsWith(h) ? p.slice(h.length) : p;
}

/** "1 file", "2 files". */
function plural(count: number, noun: string, nouns = `${noun}s`): string {
  return `${count} ${count === 1 ? noun : nouns}`;
}

function mb(n: number): string {
  return n > 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n >= 1e6 ? `${Math.round(n / 1e6)} MB` : `${Math.max(1, Math.round(n / 1e3))} kB`;
}

/** Record a run that failed before runBackup could record it (the scheduled child died or was refused). */
export function recordFailure(home: string, dir: string, at: string, error: string, prev = readLastBackup(home, dir), refused = false): void {
  writeLast(home, refused ? undefined : dir, {
    at,
    finished_at: new Date().toISOString(),
    result: "failed",
    destination: dir,
    bytes: 0,
    files_copied: 0,
    files_reused: 0,
    files_missing: 0,
    files_released: 0,
    pruned: 0,
    swept: 0,
    same_disk: sameDisk(home, dir),
    ...(prev?.last_ok_at ? { last_ok_at: prev.last_ok_at } : {}),
    error,
  });
}

/**
 * last-backup.json in the backup folder; where that can't be written (the disk is gone), or the folder was refused (it
 * may be another home's, whose record this must not overwrite; `dir` undefined), in the home's run/.
 */
function writeLast(home: string, dir: string | undefined, r: LastBackup): void {
  try {
    if (!dir || !existsSync(dir)) throw new Error("no folder");
    writeJsonAtomic(join(dir, LAST_FILE), r);
    rmSync(join(home, LAST_FALLBACK), { force: true });
  } catch {
    if (!existsSync(home)) return; // never makes a home to say there was nothing to back up
    try {
      mkdir(join(home, "run"));
      writeJsonAtomic(join(home, LAST_FALLBACK), r);
    } catch {}
  }
}

// ── retention and the file sweep ─────────────────────────────────────────────────────────────────────────────

export interface Policy {
  daily: number;
  weekly: number;
  monthly: number;
  yearly: number;
}

const ymd = (d: Date) => new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit" }).format(d);

/** ISO week (local calendar): `YYYY-Www`. */
function isoWeek(d: Date): string {
  const [y, m, day] = ymd(d).split("-").map(Number) as [number, number, number];
  const t = new Date(Date.UTC(y, m - 1, day));
  t.setUTCDate(t.getUTCDate() - ((t.getUTCDay() + 6) % 7) + 3); // the Thursday of its week
  const jan4 = new Date(Date.UTC(t.getUTCFullYear(), 0, 4));
  const week = 1 + Math.round(((t.getTime() - jan4.getTime()) / 86400000 - 3 + ((jan4.getUTCDay() + 6) % 7)) / 7);
  return `${t.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

/**
 * The snapshots a policy keeps: the newest of each of the newest `daily` days, `weekly` ISO weeks, `monthly` months and
 * `yearly` years (local calendar), so extra runs in a day (a manual one, a catch-up) don't push older days out.
 * `names` in any order.
 */
export function keepSet(names: string[], policy: Policy = RETENTION): Set<string> {
  const entries = names
    .map((name) => ({ name, date: snapshotDate(name) }))
    .filter((e): e is { name: string; date: Date } => e.date !== null)
    .sort((a, b) => a.name.localeCompare(b.name));
  const keep = new Set<string>();
  const tier = (key: (d: Date) => string, n: number) => {
    if (n <= 0) return;
    const newest = new Map<string, string>();
    for (const e of entries) newest.set(key(e.date), e.name);
    for (const k of [...newest.keys()].sort().reverse().slice(0, n)) keep.add(newest.get(k)!);
  };
  tier(ymd, policy.daily);
  tier(isoWeek, policy.weekly);
  tier((d) => ymd(d).slice(0, 7), policy.monthly);
  tier((d) => ymd(d).slice(0, 4), policy.yearly);
  return keep;
}

/** The snapshot folders in a backup folder, oldest first. */
export function listSnapshots(dir: string): string[] {
  try {
    return readdirSync(join(dir, "snapshots"))
      .filter((n) => snapshotDate(n) !== null)
      .sort();
  } catch {
    return [];
  }
}

/** A snapshot retention would have removed, kept: what it holds that the newest snapshot lost. */
export interface Held {
  snapshot: string;
  why: string;
}

/**
 * A sharp loss (T-700 P0-2): a vault with records that has none now, or has lost at least half of them and at least
 * SHRINK_MIN_LOST. For a vault the newest one lost this way, prune keeps the latest and the fullest earlier copies: the
 * newest may be of a home whose vault.db was deleted or emptied, and the earlier ones are then the only good copies.
 */
export const SHRINK_MIN_LOST = 5;

/** Each vault in a snapshot with its record count (null: unknown), from its manifest, else its copied database. */
function vaultRecords(dir: string, name: string): { counts: Map<string, number | null>; missing: Set<string>; damaged: Set<string> } | null {
  const m = readJson(join(dir, "snapshots", name, "manifest.json")) as Manifest | undefined;
  if (!known(m)) return null;
  const counts = new Map<string, number | null>();
  for (const [v, e] of Object.entries(m.vaults)) {
    counts.set(v, typeof e?.records === "number" ? e.records : recordsIn(join(dir, "snapshots", name, "home", "vault", "data", v, "vault.db")));
  }
  // A damaged vault is still in the home: for retention it counts as missing (held until a backup holds it again).
  const damaged = new Set<string>(Array.isArray(m.vaults_damaged) ? m.vaults_damaged : []);
  return { counts, missing: new Set([...(Array.isArray(m.vaults_missing) ? m.vaults_missing : []), ...damaged]), damaged };
}

/** How long a vault gone from the home entirely (its folder too) keeps a snapshot: its removal may have been a mistake. */
export const VANISHED_GRACE_DAYS = 30;

/**
 * Each vault `older` holds that `newest` lost: one whose vault.db was missing at `newest` (`vaults_missing`), one that
 * is gone from the home entirely (its folder deleted, or vault/data unreadable: `vanished`, held only for
 * VANISHED_GRACE_DAYS, as a vault removed on purpose looks the same), or one it holds sharply fewer records of.
 */
export function lossSince(dir: string, older: string, newest: string): { vault: string; records: number | null; vanished: boolean; why: string; reason: string }[] {
  const was = vaultRecords(dir, older);
  const now = vaultRecords(dir, newest);
  if (!was || !now) return [];
  const lost: { vault: string; records: number | null; vanished: boolean; why: string; reason: string }[] = [];
  for (const [v, before] of was.counts) {
    const had = before ? ` (${plural(before, "record")})` : "";
    if (!now.counts.has(v)) {
      if (before === 0) continue; // a vault that held nothing loses nothing
      const vanished = !now.missing.has(v);
      const reason = vanished ? `and gone from the home at ${newest}` : now.damaged.has(v) ? `and its vault.db was damaged at ${newest}` : `and its vault.db was missing at ${newest}`;
      lost.push({ vault: v, records: before, vanished, why: `the vault ${asText(v)} is in it${had}, ${reason}`, reason });
      continue;
    }
    const after = now.counts.get(v);
    if (before == null) continue;
    if (after == null) {
      // The newest copy can't be read (a damaged vault.db): treated like a missing one.
      if (before === 0) continue;
      const reason = `and its records can't be read in ${newest}`;
      lost.push({ vault: v, records: before, vanished: false, why: `the vault ${asText(v)} is in it${had}, ${reason}`, reason });
      continue;
    }
    if (before > 0 && (after === 0 || (before - after >= SHRINK_MIN_LOST && after * 2 <= before))) {
      const reason = `and has ${after} in ${newest}`;
      lost.push({ vault: v, records: before, vanished: false, why: `the vault ${asText(v)} is in it${had}, ${reason}`, reason });
    }
  }
  return lost;
}

/**
 * Remove the snapshots the retention policy doesn't keep; the newest, and the newest complete, are always kept. So are,
 * for each vault the newest lost (lossSince), the newest earlier snapshot holding more of it than the newest and the
 * one holding most of its records, when the policy doesn't keep them anyway (each pushed to `held`). Returns how many went.
 */
export function prune(dir: string, _now = new Date(), policy: Policy = RETENTION, held: Held[] = []): number {
  const all = listSnapshots(dir);
  const keep = keepSet(all, policy);
  if (all.length) keep.add(all[all.length - 1]!);
  // And the newest complete one: snapshots made without files they couldn't read (a permission problem left for weeks)
  // never age the last whole snapshot out. A manifest that can't be read doesn't count as complete.
  const complete = [...all].reverse().find((n) => {
    const m = readJson(join(dir, "snapshots", n, "manifest.json")) as Manifest | undefined;
    return known(m) && !m.unreadable?.length;
  });
  if (complete) keep.add(complete);
  // For each lost vault, two copies at most: the newest earlier snapshot holding more of it than the newest does (the
  // latest work) and the one holding most of its records (100 then 40 then 0 keeps the 100 too).
  const newest = all[all.length - 1];
  if (newest) {
    const newestAt = snapshotDate(newest)!.getTime();
    const lost = new Map<string, { reason: string; vanished: boolean }>();
    const latest = new Map<string, string>();
    const unreadable = new Map<string, string>(); // the newest copy that can't be counted, when newer than `latest`
    const fullest = new Map<string, { snapshot: string; records: number | null }>();
    const records = new Map<string, Map<string, number | null>>(); // snapshot → vault → its records
    // A vanished vault: the last snapshot listing it (held or missing) and the first after it that doesn't, when it
    // was found gone. Both are pinned while it is held, so its 30 days count from the removal and don't slide.
    const lastSeen = new Map<string, string>();
    const foundGone = new Map<string, string>();
    const newestRecords = vaultRecords(dir, newest);
    let later = newest;
    for (const name of [...all].reverse()) {
      if (name === newest) continue;
      const r = vaultRecords(dir, name);
      if (r) records.set(name, r.counts);
      for (const v of [...(r?.counts.keys() ?? []), ...(r?.missing ?? [])]) {
        if (!lastSeen.has(v)) (lastSeen.set(v, name), foundGone.set(v, later));
      }
      for (const [v, n] of r?.counts ?? []) {
        // The latest work: the newest copy with more records than the newest snapshot has (one as empty adds nothing).
        // Counts only: a copy with as many records as the newest, but different ones, isn't told apart. An unreadable
        // copy newer than that is held too (it may hold newer work); an unreadable newest counts as empty.
        if (!latest.has(v) && n != null && n > (newestRecords?.counts.get(v) ?? 0)) latest.set(v, name);
        if (!latest.has(v) && !unreadable.has(v) && n == null) unreadable.set(v, name);
        const f = fullest.get(v);
        if (!f || (n ?? -1) > (f.records ?? -1)) fullest.set(v, { snapshot: name, records: n });
      }
      for (const l of lossSince(dir, name, newest)) if (!lost.has(l.vault)) lost.set(l.vault, { reason: l.reason, vanished: l.vanished });
      later = name;
    }
    const whys = new Map<string, Set<string>>();
    const hold = (snap: string | undefined, why: string) => {
      if (snap && snap !== newest) whys.set(snap, (whys.get(snap) ?? new Set()).add(why));
    };
    const grace = VANISHED_GRACE_DAYS * 86_400_000;
    for (const [v, l] of lost) {
      // Gone from the home entirely looks the same as removed on purpose: held 30 days from when it was found gone.
      const gone = foundGone.get(v);
      if (l.vanished && (!gone || newestAt - snapshotDate(gone)!.getTime() > grace)) continue;
      const reason = l.vanished ? `and gone from the home at ${gone}` : l.reason;
      const until = l.vanished ? `kept until ${VANISHED_GRACE_DAYS} days after it was found gone` : "kept until a backup holds the vault whole again";
      for (const snap of new Set([latest.get(v), unreadable.get(v), fullest.get(v)?.snapshot])) {
        if (!snap) continue;
        const n = records.get(snap)?.get(v);
        hold(snap, `the vault ${asText(v)} is in it${n ? ` (${plural(n, "record")})` : ""}, ${reason} (${until})`);
      }
      if (l.vanished) {
        hold(lastSeen.get(v), `the last snapshot listing the vault ${asText(v)}, which was gone from the home at ${gone} (kept while the snapshots holding it are)`);
        hold(gone, `when the vault ${asText(v)} was found gone from the home (its ${VANISHED_GRACE_DAYS} days count from here)`);
      }
    }
    for (const [name, why] of whys) {
      if (keep.has(name)) continue;
      keep.add(name);
      held.push({ snapshot: name, why: [...why].join("; ") });
    }
  }
  let n = 0;
  for (const name of all) {
    if (keep.has(name)) continue;
    rmSync(join(dir, "snapshots", name), { recursive: true, force: true });
    n++;
  }
  return n;
}

/**
 * Remove each file in files/ that no snapshot left and no live database names. Refuses (removes nothing) when any
 * snapshot's manifest or any live vault database can't be read: a file it can't prove unneeded stays. `sealed`: the
 * index of encrypted copies, when backups are encrypted: the live vaults' current copies are those, and a plain copy
 * goes once no snapshot names it. But a copy of a file missing from the home, plain or encrypted, may be the last one:
 * it stays while a live vault names it.
 */
export function sweepFiles(home: string, dir: string, env: NodeJS.ProcessEnv = process.env, sealed?: Index): { removed: number; skipped?: string } {
  const named = new Set<string>();
  for (const snap of listSnapshots(dir)) {
    const m = readJson(join(dir, "snapshots", snap, "manifest.json")) as Manifest | undefined;
    if (!known(m)) return { removed: 0, skipped: `snapshots/${snap}/manifest.json can't be read` };
    for (const [v, e] of Object.entries(m.vaults)) for (const [p, a] of Object.entries(e.attachments ?? {})) named.add(a?.file ?? `${v}/${p}`);
  }
  const filesDir = join(dir, "files");
  const indexPath = join(filesDir, "index.json");
  const index: Index = readJson(indexPath) ?? {};
  const encrypted = sealed ?? readSealed(home, dir);
  let lost = false; // a file is missing from the home and the index knows no encrypted copy of it
  for (const v of homeVaults(home)) {
    const root = assetsRoot(home, v, env);
    let paths: Map<string, boolean>;
    try {
      paths = attachmentsIn(join(home, "vault", "data", v, "vault.db"));
    } catch (err) {
      return { removed: 0, skipped: `the live vault ${asText(v)} can't be read (${err instanceof Error ? err.message : String(err)})` };
    }
    // The live vault names a path: its current copy stays (the path's own place, should the index not know it).
    for (const [p, released] of paths) {
      const c = canonicalAssetPath(root, p);
      if (!c) continue;
      const key = `${v}/${c}`;
      const src = confineAssetPath(root, c);
      const missing = !released && !(src && existsSync(src)); // a released file was let go on purpose
      if (!sealed || missing) named.add(index[key]?.file ?? key);
      const copy = encrypted[key]?.file;
      if (copy && (sealed || missing)) named.add(copy);
      if (missing && !copy) lost = true;
    }
  }
  // Then any encrypted copy the index can't place may be its last one (the index goes with a home restored from a
  // snapshot): those stay.
  if (lost) for (const n of readdirSync(join(dir, "files"))) if (SEALED_NAME.test(n)) named.add(n);
  let removed = 0;
  for (const rel of filesUnder(filesDir, (rel) => !rel.includes(sep) && (rel === "index.json" || rel.startsWith(".")))) {
    const file = rel.split(sep).join("/");
    if (named.has(file)) continue;
    unlinkSync(join(filesDir, rel));
    removed++;
    // Empty folders left behind go too, up to files/<vault>.
    for (let d = dirname(join(filesDir, rel)); inside(d, filesDir) && d !== filesDir; d = dirname(d)) {
      try {
        rmdirSync(d);
      } catch {
        break;
      }
    }
  }
  for (const ix of sealed ? [index, sealed] : [index]) for (const [key, e] of Object.entries(ix)) if (!existsSync(join(filesDir, e.file ?? key))) delete ix[key];
  if (sealed && !Object.keys(index).length) rmSync(indexPath, { force: true }); // it names files: gone with the last plain one
  else if (existsSync(filesDir)) writeJsonAtomic(indexPath, index);
  return { removed };
}

// ── the schedule ─────────────────────────────────────────────────────────────────────────────────────────────

/** The next local time at `HH:MM` strictly after `now`. */
export function nextDue(now: Date, time: string): Date {
  const t = parseTime(time) ?? parseTime(DEFAULT_TIME)!;
  const d = new Date(now);
  d.setHours(t.hour, t.minute, 0, 0);
  if (d.getTime() <= now.getTime()) d.setDate(d.getDate() + 1);
  return d;
}

/** Whether a scheduled backup is due now: on, and no good backup in the last interval. */
export function catchUpDue(home: string, env: NodeJS.ProcessEnv = process.env, now = new Date()): boolean {
  const s = backupSettings(home, env);
  if (s.schedule === "off") return false;
  const last = readLastBackup(home, s.dir);
  const ok = last?.last_ok_at ? Date.parse(last.last_ok_at) : Number.NaN;
  return !(now.getTime() - ok < INTERVAL_MS);
}

const CORE_ENTRY = fileURLToPath(new URL("./parachute-core.ts", import.meta.url));

/** A running backup: the spawned `parachute-core backup now`. */
export interface Child {
  exited: Promise<number>;
  kill(signal?: number | NodeJS.Signals): void;
}

export interface Schedule {
  /** When the timer fires next. */
  next: Date;
  /** End the timer, and a backup under way (waiting up to 2 s for it to go). */
  stop(): Promise<void>;
}

/**
 * The server's one backup timer. At start: a home due a backup gets one now. Then one timer for the next due time;
 * when it fires it reads the settings again (a schedule turned off since is skipped) and arms the next. Each backup
 * is a child process, so requests never wait on it; one at a time. `stop` ends the timer and a backup under way.
 */
export function armBackupSchedule(home: string, opts: { say?: (s: string) => void; spawn?: () => Child; env?: NodeJS.ProcessEnv } = {}): Schedule {
  const env = opts.env ?? process.env;
  const say = opts.say ?? ((s: string) => console.log(`parachute serve: ${s}`));
  let running: Child | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const spawn =
    opts.spawn ??
    (() =>
      Bun.spawn([process.execPath, CORE_ENTRY, "backup", "now", "--scheduled"], {
        env,
        stdout: "inherit",
        stderr: "inherit",
      }));
  const run = (why: string) => {
    if (running || stopped) return;
    say(`backing up (${why})`);
    const startedAt = new Date().toISOString();
    const child = spawn();
    running = child;
    void child.exited.then(
      (code) => {
        if (running === child) running = null;
        // A child that stopped before recording anything (refused by a check, killed) is recorded here, so health says
        // failed rather than never or stale.
        if (code === 0 || code === EXIT_BUSY || stopped) return; // busy: the backup that holds the lock records itself
        const settings = backupSettings(home, env);
        const last = readLastBackup(home, settings.dir);
        if (last && last.at >= startedAt) return;
        say(`the backup exited ${code} without recording a result`);
        recordFailure(home, settings.dir, startedAt, `the scheduled backup exited ${code} before it finished; run \`parachute backup now\` to see why`, last, !!settings.dirProblem);
      },
      () => {
        if (running === child) running = null;
      },
    );
  };
  const sched: Schedule = {
    next: new Date(),
    // Serve is stopping: no new backup, and one under way stops too (its half snapshot is removed by the next run),
    // so nothing of this server holds the home once it has stopped.
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      const child = running;
      if (!child) return;
      child.kill("SIGTERM");
      await Promise.race([child.exited, Bun.sleep(2_000)]);
    },
  };
  let fired = 0;
  const arm = () => {
    if (stopped) return;
    const s = backupSettings(home, env);
    // Off still arms the daily check, at the default time: `backup schedule on` then takes effect within a day. The next
    // time is counted from a minute past the last one that fired, so a clock stepped back can't fire the same 03:00 twice.
    sched.next = nextDue(new Date(Math.max(Date.now(), fired + 60_000)), s.schedule === "off" ? DEFAULT_TIME : s.schedule);
    timer = setTimeout(() => {
      fired = sched.next.getTime();
      if (backupSettings(home, env).schedule !== "off") run("scheduled");
      arm();
    }, Math.max(1000, sched.next.getTime() - Date.now()));
    timer.unref?.();
  };
  if (catchUpDue(home, env)) run(readLastBackup(home, backupSettings(home, env).dir) ? "the last good backup is over a day old" : "no backup yet");
  arm();
  return sched;
}

// ── parachute backup ─────────────────────────────────────────────────────────────────────────────────────────

const USAGE = [
  "usage: parachute backup [now]              back the whole home up now",
  "       parachute backup status [--json]    is it backed up: ok, never, stale, failed, off, same-disk or degraded",
  "       parachute backup list [--json]      the snapshots kept",
  "       parachute backup verify [<snapshot>] [--json]   check a snapshot (default the newest): hashes, integrity, files",
  "       parachute backup decrypt <snapshot> --identity <key file> --to <folder>   open an encrypted one, where its key is",
  "       parachute backup schedule [off|on|HH:MM]   when the running server backs up (default daily 03:00)",
  "",
  "Settings (parachute.yaml, or env): backup.dir (PARACHUTE_BACKUP_DIR), backup.schedule (PARACHUTE_BACKUP_SCHEDULE),",
  "backup.post_hook (PARACHUTE_BACKUP_POST_HOOK), backup.encrypt_to (PARACHUTE_BACKUP_ENCRYPT_TO, an age public key). Restore with `parachute restore`. See docs/BACKUPS.md.",
].join("\n");

/** Old `parachute-vault backup` arguments, in today's words. */
export function oldBackupArgs(args: string[]): string[] {
  if (args[0] === "status") return ["status", ...args.slice(1).filter((a) => a === "--json")];
  const i = args.indexOf("--schedule");
  if (i >= 0) {
    const v = args[i + 1];
    // One schedule now, daily: the old hourly and weekly become it (CHANGELOG), manual is off.
    return ["schedule", v === "manual" ? "off" : v === "daily" || v === "hourly" || v === "weekly" ? "on" : (v ?? "")];
  }
  // The old command ignored arguments it didn't know (`--vault <name>` in old cron lines); keep doing so here, so a
  // scheduled backup doesn't stop now that `backup now` refuses unknown flags.
  return ["now", ...args.filter((a) => NOW_FLAGS.has(a))];
}

const NOW_FLAGS = new Set(["--json", "--scheduled", "--help", "-h"]);
const JSON_ONLY_FLAGS = new Set(["--json", "--help", "-h"]);
const HELP_ONLY_FLAGS = new Set(["--help", "-h"]);

/** `parachute backup …`. Returns the exit code: 0 ok, 1 the backup failed (or `verify` found a fault), 2 usage, 75 another backup is running. */
export function backupCommand(args: string[], home: string, env: NodeJS.ProcessEnv = process.env, out = console.log, err = console.error): number {
  let verb: string;
  let rest: string[];
  if (args.length === 0) {
    verb = "now";
    rest = [];
  } else if (args[0] === "help" || args[0] === "--help" || args[0] === "-h") {
    out(USAGE);
    return 0;
  } else if (args[0]!.startsWith("-")) {
    // Allow `parachute backup --json` / `--scheduled` as shorthand for `now`, while rejecting unknown flags cleanly.
    const unknown = args.find((a) => !NOW_FLAGS.has(a));
    if (unknown) {
      err(`parachute backup: unknown ${unknown.startsWith("-") ? "flag" : "argument"} "${unknown}"\n${USAGE}`);
      return 2;
    }
    verb = "now";
    rest = args;
  } else {
    [verb, ...rest] = args as [string, ...string[]];
  }
  const json = rest.includes("--json");
  if (verb === "now") {
    if (rest.includes("--help") || rest.includes("-h")) {
      out(USAGE);
      return 0;
    }
    const unknown = rest.find((a) => !NOW_FLAGS.has(a));
    if (unknown) {
      err(`parachute backup now: unknown ${unknown.startsWith("-") ? "flag" : "argument"} "${unknown}"\n${USAGE}`);
      return 2;
    }
    const scheduled = rest.includes("--scheduled");
    const s = backupSettings(home, env);
    if (!scheduled && !json) out(`Backing up ${home} to ${s.dir}`);
    const r = runBackup(home, { env, say: json || scheduled ? undefined : (l) => out(l) });
    if (json) out(JSON.stringify(r, null, 1));
    else if (r.result === "ok") {
      out(`Backed up: ${r.snapshot} (${mb(r.bytes)} written; ${plural(r.files_copied, "file")} copied, ${r.files_reused} already there${r.files_missing ? `, ${r.files_missing} missing on disk` : ""}${r.pruned ? `; ${plural(r.pruned, "old snapshot")} removed` : ""})`);
      if (r.encrypted_to) out(`Encrypted to ${shortKey(r.encrypted_to)}. Only its private key opens it.`);
      if (r.encryption_ended) err(`parachute backup: WARNING: ${ENDED}`);
      if (r.plain_snapshots) err(`parachute backup: WARNING: ${plainLeft(r.plain_snapshots)}`);
      if (r.sweep_skipped) err(`parachute backup: no file was removed from files/: ${r.sweep_skipped}`);
      const lost = [...(r.vaults_missing ?? []), ...(r.vaults_damaged ?? [])];
      const ways = restoreWays(home, lost, { hubLost: lost.length > 0 && (hubMissing(home, s.dir) || hubDamaged(home)), env, dir: s.dir });
      for (const v of r.vaults_missing ?? []) err(`parachute backup: WARNING: the vault ${asText(v)} is registered but ${asText(v, `vault/data/${v}/vault.db`)} is missing, so it is not in this snapshot. Earlier snapshots holding it are kept. ${keepFirst(home, v)}. Then: \`parachute restore\` lists them; ${bringBack(v, ways)}.`);
      for (const v of r.vaults_damaged ?? []) err(`parachute backup: WARNING: ${asText(v, `vault/data/${v}/vault.db`)} is damaged (SQLite can't read it), so the vault ${asText(v)} is not in this snapshot; every other vault is. Earlier snapshots holding it are kept, and no file was removed from files/. ${keepFirst(home, v)}. Then: \`parachute restore\` lists them; ${bringBack(v, ways)}. Once it is put right, \`parachute backup now\` again.`);
      for (const h of r.held ?? []) err(`parachute backup: WARNING: kept ${h.snapshot}: ${h.why}`);
      const h = backupHealth(home, env);
      if (h.status === "same-disk") err(`parachute backup: ${h.detail}`);
      // Degraded outranks same-disk; its warnings carry the same-disk one (the missing vaults are printed above).
      if (h.status === "degraded") for (const w of h.warnings ?? []) if (!w.startsWith("vault ")) err(`parachute backup: WARNING: ${w}`);
    } else err(`parachute backup: failed: ${r.error}`);
    // A snapshot that left a damaged vault out is made and recorded, but the exit says it isn't whole (1, as `backup
    // status` says degraded): a script's `parachute backup now && parachute vault rm <v>` must stop there, since the
    // backup holds nothing of that vault's folder since its last good copy.
    if (r.result === "ok" && r.vaults_damaged?.length) {
      if (!json) err(`parachute backup: exit 1: the snapshot lacks ${r.vaults_damaged.map((v) => asText(v)).join(", ")} (damaged); copy ${r.vaults_damaged.map((v) => asText(v, `vault/data/${v}`)).join(", ")} somewhere safe before removing anything`);
      return 1;
    }
    return r.result === "ok" ? 0 : r.busy ? EXIT_BUSY : 1;
  }
  if (verb === "status") {
    if (rest.includes("--help") || rest.includes("-h")) {
      out(USAGE);
      return 0;
    }
    const unknown = rest.find((a) => !JSON_ONLY_FLAGS.has(a));
    if (unknown) {
      err(`parachute backup status: unknown ${unknown.startsWith("-") ? "flag" : "argument"} "${unknown}"\n${USAGE}`);
      return 2;
    }
    const h = backupHealth(home, env);
    if (json) out(JSON.stringify(h, null, 1));
    else {
      out(`backup: ${h.status}: ${h.detail}`);
      out(`  folder:   ${h.dir}`);
      out(`  schedule: ${h.schedule === "off" ? "off" : `daily at ${h.schedule}`}`);
      if (h.encrypt_to) out(`  encrypted to: ${shortKey(h.encrypt_to)}`);
      const plain = h.encrypt_to ? readLastBackup(home, h.dir)?.plain_snapshots : undefined;
      if (plain) out(`  WARNING: ${plainLeft(plain)}`);
      if (readLastBackup(home, h.dir)?.encryption_ended) out(`  WARNING: ${ENDED}`);
      for (const w of h.warnings ?? []) out(`  WARNING: ${w}`);
      const legacy = legacyVaultBackup(home);
      if (legacy) out(`  note: ${legacy}`);
    }
    return h.vaults_missing?.length || h.vaults_damaged?.length ? 1 : 0;
  }
  if (verb === "list") {
    if (rest.includes("--help") || rest.includes("-h")) {
      out(USAGE);
      return 0;
    }
    const unknown = rest.find((a) => !JSON_ONLY_FLAGS.has(a));
    if (unknown) {
      err(`parachute backup list: unknown ${unknown.startsWith("-") ? "flag" : "argument"} "${unknown}"\n${USAGE}`);
      return 2;
    }
    const s = backupSettings(home, env);
    const names = listSnapshots(s.dir);
    if (json) {
      out(JSON.stringify({ dir: s.dir, snapshots: names }, null, 1));
      return 0;
    }
    if (!names.length) out(`No snapshots in ${s.dir}`);
    for (const n of names) out(`  ${n}`);
    return 0;
  }
  if (verb === "verify") {
    if (rest.includes("--help") || rest.includes("-h")) {
      out(USAGE);
      return 0;
    }
    return verifyCommand(rest, home, env, out, err);
  }
  if (verb === "decrypt") {
    if (rest.includes("--help") || rest.includes("-h")) {
      out(USAGE);
      return 0;
    }
    return decryptCommand(rest, home, env, out, err);
  }
  if (verb === "schedule") {
    if (rest.includes("--help") || rest.includes("-h")) {
      out(USAGE);
      return 0;
    }
    const unknownFlag = rest.find((a) => a.startsWith("-") && !HELP_ONLY_FLAGS.has(a));
    if (unknownFlag) {
      err(`parachute backup schedule: unknown flag "${unknownFlag}"\n${USAGE}`);
      return 2;
    }
    const positionals = rest.filter((a) => !a.startsWith("-"));
    if (positionals.length > 1) {
      err(`parachute backup schedule: unexpected argument "${positionals[1]}"\n${USAGE}`);
      return 2;
    }
    const v = (positionals[0] ?? "").trim().toLowerCase();
    if (!v) {
      const s = backupSettings(home, env);
      out(s.schedule === "off" ? "off" : `daily at ${s.schedule}`);
      return 0;
    }
    if (v === "on") unsetSetting(home, "backup.schedule");
    else if (v === "off" || parseTime(v)) setSetting(home, "backup.schedule", v === "off" ? "off" : normTime(v));
    else {
      err(`parachute backup schedule: "${v}" is not off, on or a time such as 03:00`);
      return 2;
    }
    const s = backupSettings(home, env);
    if (env[ENV.schedule]) out(`note: ${ENV.schedule}=${env[ENV.schedule]} is set and wins over parachute.yaml`);
    out(s.schedule === "off" ? "Scheduled backups: off. `parachute backup now` still runs one." : `Scheduled backups: daily at ${s.schedule}. A running server uses the new time after its next due backup, or at its next start.`);
    return 0;
  }
  err(`parachute backup: unknown command "${verb}"\n${USAGE}`);
  return 2;
}

const ENDED = "the last backup is not encrypted, and older ones in this folder are: no backup.encrypt_to was set for it. If only the service has the key (an env var), set it in parachute.yaml, so every backup reads it. Meant? This is said until the last encrypted snapshot is gone";
const plainLeft = (n: number) =>
  `${plural(n, "snapshot")} in this folder from before backup.encrypt_to ${n === 1 ? "is" : "are"} not encrypted. Retention removes them in time; to be rid of them now, delete their folders under snapshots/ and run \`parachute backup now\` (\`parachute restore\` says which)`;

/** The vault's old backup settings (config.yaml `backup:` destinations), which nothing reads any more. */
function legacyVaultBackup(home: string): string | null {
  try {
    const text = readFileSync(join(home, "vault", "config.yaml"), "utf8");
    if (/^backup:\s*$/m.test(text) && /^\s+destinations:\s*$/m.test(text) && /^\s+-\s*kind:/m.test(text)) {
      return "vault/config.yaml still names backup destinations; they are no longer used. To copy backups there, set backup.post_hook (docs/BACKUPS.md)";
    }
  } catch {}
  return null;
}
