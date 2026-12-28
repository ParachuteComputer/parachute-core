// Checking and putting back the home's backups (T-700 F6, the restore half; backup.ts is the backup half).
//
//   parachute backup verify [<snapshot>] [--json]     every file against the manifest's sha256, PRAGMA integrity_check on
//                                                     every database, every attachment in files/ re-hashed; exit 1 on any fault
//   parachute backup decrypt <snapshot> --identity <key file> --to <folder>
//                                                     an encrypted snapshot (backup-age.ts), opened where its private key
//                                                     is, into a plain backup folder that verify and restore read
//   parachute restore [--json]                         the snapshots there are: when, how big, which vaults, how many files
//   parachute restore <snapshot> [--yes] [--forget-revocations] [--json]
//                                                     the whole home, put back beside the live one and swapped in
//   parachute restore <snapshot> --vault <name> --as <new-name>    one vault, beside the live ones, under a new name
//   parachute restore <export.tar | folder> --as <new-name>        a portable export (formats 1–4), into a new vault
//
// The whole-home restore never deletes anything. With the server stopped (refused, exit 7, while anything holds the
// home's databases), it:
//   1. checks the snapshot (as `backup verify`), then stages it beside the home (`.<home>.restoring-<time>`): each
//      file copied and checked against its sha256, each database's PRAGMA integrity_check, each attachment from files/;
//   2. carries every revocation made since the snapshot from the live hub.db into the staged one (release.ts
//      keepRevocations, the rollback's), so nothing revoked since works again; a live hub.db that can't say what was
//      revoked stops it, unless --forget-revocations;
//   3. exports every note changed since the snapshot (takeover.ts exportChanged) to `<home>-restore-rescue-<time>/`;
//   4. moves the installed program (core/, bin/, transcription/, .bun/) into the staged home, moves the live home aside
//      to `<home>.before-restore-<time>`, and renames the staged home into its place.
// A snapshot from before manifest version 2 (an upgrade's database backup) holds only databases: the live home's other
// files, its attachment files and any database it doesn't hold are carried into the restored home, and it says so.
//
// One vault (`--vault <name> --as <new-name>`) is added beside the live ones and touches nothing else, so it may run
// while the server does: the vault's files are staged in vault/data/.restoring-<new-name>-<random>, checked, and renamed
// to vault/data/<new-name>. It has a new name, no vault-local credentials (the copy's token rows and api_keys are
// dropped), no triggers and no git mirror; only the box's admins reach it until it is shared.
//
// A portable export (`--as <new-name>`) is imported by the vault's own commands into a vault in a staging home, in such
// a folder too, and that vault is moved into place the same way, with the server stopped.
import { Database } from "bun:sqlite";
import { dlopen, FFIType, ptr } from "bun:ffi";
import {
  chmodSync,
  closeSync,
  constants as fsc,
  copyFileSync,
  existsSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { confineAssetPath } from "@openparachute/vault/src/asset-paths.ts";
import { asText, commandName, shellWord } from "@openparachute/hub/src/shell-word.ts";
import { validateVaultName } from "@openparachute/vault/src/vault-name.ts";
import vaultPkg from "@openparachute/vault/package.json" with { type: "json" };
import { readExportFormat, readExportManifest, readExportVaultId } from "@openparachute/vault/core/src/portable-md.ts";
import { newVaultIdentity, storedVaultId, VAULT_ID_SHAPE } from "@openparachute/vault/core/src/vault-id.ts";
import { clearOutbox } from "@openparachute/vault/core/src/notification-outbox.ts";
import { assetsRoot, backupSettings, bringBack, envFile, homeFiles, homeVaults, inside, listSnapshots, type Manifest, real, sha256Fd, sha256File, snapshotDate, type Unreadable } from "./backup.ts";
import { findAge, readIdentity, runTool, SEALED_ARCHIVE, SEALED_VERSION } from "./backup-age.ts";
import { isLockBusy, takeFileLock } from "./file-lock.ts";
import { databases, readDatabase } from "./home.ts";
import { EXIT, Exit, keepRevocations, type KeptRevocations, type NotCarried, servedBy, SourceUnusable, withReleaseLock } from "./release.ts";
import { exportChanged, holders } from "./takeover.ts";

const FILE_MODE = 0o600;
const DIR_MODE = 0o700;
const mkdir = (p: string) => mkdirSync(p, { recursive: true, mode: DIR_MODE });
const stamp = () => new Date().toISOString().replace(/[:.]/g, "-");
/** A snapshot's manifest, or undefined: never through a link, or from anything but a regular file. */
const readManifest = (snapshot: string): any => {
  let fd: number | undefined;
  try {
    fd = openPlain(snapshot, join(snapshot, "manifest.json"));
    return JSON.parse(readFileSync(fd, "utf8"));
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
};
const readJson = (path: string): any => {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
};
/** What the installed program brings back, so a restore moves it into the restored home as it is (backup.ts HOME_SKIP_TOP). */
const INSTALLED = ["core", "bin", "transcription", ".bun"];
/** Whether a path is there, a link that leads nowhere included (existsSync follows links). */
function there(p: string): boolean {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

/** The folders vaults are in, or have been. */
const VAULT_PARENTS = ["vault/data", "vaults", "vault/vaults"];

/** Every vault folder of a home, in any layout (`vault/data/<name>`, `vaults/<name>`, `vault/vaults/<name>`).
 *  `unread` hears of each place that is there and can't be looked at. */
function vaultFolders(home: string, unread: (rel: string) => void = () => {}): string[] {
  return VAULT_PARENTS.flatMap((folder) => {
    try {
      // A folder, or any link (a vault on another disk, mounted or not): every name but a one-vault restore's own
      // staging and plain files. Each entry on its own, so one that can't be read never hides the others.
      return readdirSync(join(home, folder))
        .filter((n) => {
          if (n.startsWith(".restoring-")) return false;
          const p = join(home, folder, n);
          let link = false;
          try {
            const st = lstatSync(p);
            if (st.isDirectory()) return true;
            link = st.isSymbolicLink();
          } catch (e) {
            if (!gone(e)) unread(`${folder}/${n}`);
            return false; // gone since it was listed
          }
          if (!link) return false;
          try {
            return statSync(p).isDirectory(); // a link to a file is no vault
          } catch {
            return true; // a link that leads nowhere now (a disk not mounted): carried as the link
          }
        })
        .map((n) => `${folder}/${n}`);
    } catch (e) {
      // Not there. But a link that leads nowhere now (the folder of vaults, or what holds it, on a disk not mounted)
      // is there, and can't be looked into.
      if (!gone(e) || leadsNowhere(home, folder)) unread(folder);
      return [];
    }
  });
}

/** Whether `rel`, or a folder on the way to it from `home`, is a link that leads nowhere. */
function leadsNowhere(home: string, rel: string): boolean {
  const parts = rel.split("/");
  return parts.some((_, i) => {
    const p = join(home, ...parts.slice(0, i + 1));
    return there(p) && !existsSync(p);
  });
}

/** Nothing is there, as opposed to something that can't be read. */
const gone = (e: unknown) => ["ENOENT", "ENOTDIR"].includes(String((e as { code?: unknown } | null)?.code));

/** A vault's database, or any file of a vault, in any of the folders vaults have lived in (home.ts VAULT_FOLDERS). */
const VAULT_DB = /^(vault\/data|vaults|vault\/vaults)\/([^/]+)\/vault\.db$/;
const VAULT_FILE = /^(vault\/data|vaults|vault\/vaults)\/([^/]+)\//;
/** A vault's own files a copy under a new name doesn't take: its git mirror's settings and state. */
const VAULT_SKIP = new Set(["mirror-config.yaml", "history-mirror-state.json", "history-import-recovery.json", "history-import.lock"]);

// ── finding a snapshot ───────────────────────────────────────────────────────────────────────────────────────

/** An upgrade's database backup (release.ts snapshot): no version, databases only. */
interface OldManifest {
  at?: string;
  files: Record<string, string>;
  schemas?: Record<string, number | null>;
}

export interface Snapshot {
  /** Its name: the folder's. */
  name: string;
  /** How to name it to `parachute restore` again: its name, or its path when that is how it was named. */
  asked: string;
  /** The snapshot folder (manifest.json and home/). */
  path: string;
  /** The backup folder whose files/ holds its attachments (a version 2 snapshot under <dir>/snapshots/). */
  dir?: string;
  manifest: Manifest | OldManifest;
  /** Version 2 and later: the attachments are in files/. Older: databases only. */
  v2: boolean;
  /** Version 3: encrypted. It can be checked, and restored once `backup decrypt` has opened it. */
  sealed?: true;
}

export class RestoreError extends Exit {}

/** A snapshot by name in the home's backup folder, or by path; the newest when none is named. */
export function findSnapshot(home: string, env: NodeJS.ProcessEnv, arg?: string): Snapshot {
  const s = backupSettings(home, env);
  let path: string;
  let name: string;
  let byPath = false;
  if (arg === undefined) {
    const all = listSnapshots(s.dir);
    if (!all.length) throw new RestoreError(EXIT.failed, `no snapshots in ${s.dir}; set backup.dir (env PARACHUTE_BACKUP_DIR) to the folder that holds them`);
    name = all[all.length - 1]!;
    path = join(s.dir, "snapshots", name);
  } else if (snapshotDate(arg) && existsSync(join(s.dir, "snapshots", arg, "manifest.json"))) {
    name = arg;
    path = join(s.dir, "snapshots", arg);
  } else if (existsSync(join(resolve(arg), "manifest.json"))) {
    path = resolve(arg);
    name = basename(path);
    byPath = true;
  } else {
    throw new RestoreError(EXIT.failed, `no snapshot ${arg} in ${join(s.dir, "snapshots")}, and ${resolve(arg)} has no manifest.json; \`parachute restore\` lists the snapshots`);
  }
  const manifest = readManifest(path);
  if (!manifest || typeof manifest.files !== "object" || manifest.files === null) throw new RestoreError(EXIT.failed, `${join(path, "manifest.json")} can't be read`);
  const sealed = manifest.version === SEALED_VERSION;
  const v2 = manifest.version === 2 || sealed;
  const dir = v2 && basename(dirname(path)) === "snapshots" ? dirname(dirname(path)) : undefined;
  return { name, asked: byPath ? path : name, path, manifest, v2, ...(sealed ? { sealed } : {}), ...(dir ? { dir } : {}) };
}

/** A restore reads a plain snapshot; an encrypted one is opened first, where its key is. */
function mustBeOpen(snap: Snapshot): void {
  if (snap.sealed) throw new RestoreError(EXIT.failed, `the snapshot ${snap.name} is encrypted. Where its private key is, run \`parachute backup decrypt ${shellWord(snap.path)} --identity <key file> --to <new folder>\`, then restore <new folder>/snapshots/${shellWord(snap.name)}. Nothing was changed.`);
}

// ── backup verify ────────────────────────────────────────────────────────────────────────────────────────────

export interface Problem {
  /** Relative to the snapshot's home (a file, a database) or to files/ (an attachment). */
  path: string;
  problem: string;
}

export interface Verified {
  snapshot: string;
  ok: boolean;
  files: number;
  databases: number;
  attachments: number;
  /** False for a snapshot from before manifest version 2: it holds no attachment files. */
  attachments_backed_up: boolean;
  problems: Problem[];
}

const isDb = (rel: string) => rel === "hub.db" || /(^|\/)vault\.db$/.test(rel);

/** PRAGMA integrity_check, read-only (nothing is written beside the file): null when ok, else what it says. */
function integrity(path: string): string | null {
  try {
    const rows = readDatabase(path, (db) => db.query("PRAGMA integrity_check").all() as { integrity_check: string }[]);
    const said = rows.map((r) => r.integrity_check);
    return said.length === 1 && said[0] === "ok" ? null : said.slice(0, 3).join("; ");
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

/** A vault's folder name as a manifest may give it: one plain name, never a path. */
const plainName = (v: string) => v !== "" && v !== "." && v !== ".." && !/[/\\\0]/.test(v);

/**
 * A path as the backup writes one: relative, `/` between parts, no empty, `.` or `..` part, no NUL. Any other spelling
 * could lead out of the folder it is read against (the home, a vault's folder, its assets, files/), so it is refused.
 * A backslash is an ordinary character in a file name, as the backup keeps it (Windows is not a platform Parachute runs on).
 */
const canonical = (rel: unknown): boolean =>
  typeof rel === "string" && rel !== "" && !rel.includes("\0") && rel.split("/").every((p) => p !== "" && p !== "." && p !== "..");

/**
 * Every path in a manifest a restore would refuse to follow (T-700 P1-3), read once over the whole manifest, so
 * `backup verify` refuses what `restore` does (and restore runs it first, through verifySnapshot): a file whose path
 * could leave the home or its vault's folder, a vault named by a path, an attachment's copy that could leave files/
 * or its place that could leave the vault's assets folder. The restore checks each path again where it writes it.
 */
export function manifestPathProblems(manifest: Manifest | OldManifest): Problem[] {
  const out: Problem[] = [];
  const leaves = (rel: unknown) => !canonical(rel);
  for (const rel of Object.keys(manifest.files)) {
    if (leaves(rel)) out.push({ path: rel, problem: "its path leaves the snapshot's home/: refused" });
    const v = /^(?:vault\/data|vaults|vault\/vaults)\/([^/]+)\//.exec(rel)?.[1];
    if (v !== undefined && !plainName(v)) out.push({ path: rel, problem: `the vault name ${JSON.stringify(v)} is a path, not a name: refused` });
  }
  if ([2, SEALED_VERSION].includes((manifest as Manifest).version)) {
    for (const [vault, entry] of Object.entries((manifest as Manifest).vaults ?? {})) {
      if (!plainName(vault)) out.push({ path: `vaults.${vault}`, problem: `the vault name ${JSON.stringify(vault)} is a path, not a name: refused` });
      for (const [path, a] of Object.entries(entry?.attachments ?? {})) {
        if (leaves(path)) out.push({ path: `${vault}/${path}`, problem: "the attachment's place leaves the vault's assets folder: refused" });
        if (leaves(a?.file)) out.push({ path: `files/${a?.file}`, problem: `its place leaves files/ (${vault}/${path}): refused` });
      }
    }
  }
  return out;
}

/**
 * Open `path` to read it, looked at one step at a time from `top` down: a link on the way is refused, never followed
 * (`top` may itself be behind one), and so is anything but a regular file (a FIFO would wait for ever).
 */
function openPlain(top: string, path: string): number {
  let at = top;
  for (const step of relative(top, path).split(sep)) {
    at = join(at, step);
    if (lstatSync(at).isSymbolicLink()) throw new Error(`${at} is a link, which isn't followed; put what it leads to in its place`);
  }
  if (!lstatSync(path).isFile()) throw new Error(`${path} isn't a regular file`);
  const fd = openSync(path, fsc.O_RDONLY | fsc.O_NOFOLLOW | fsc.O_NONBLOCK);
  if (fstatSync(fd).isFile()) return fd;
  closeSync(fd); // it was put there meanwhile
  throw new Error(`${path} isn't a regular file`);
}

/** The sha256 of a snapshot's file (openPlain), or why it can't be read. */
function plainSha256(top: string, path: string): { sha256: string } | { why: string } {
  let fd: number | undefined;
  try {
    fd = openPlain(top, path);
    return { sha256: sha256Fd(fd) };
  } catch (e) {
    return { why: gone(e) ? "missing" : e instanceof Error ? e.message : String(e) };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Check one snapshot: `only` limits it to the files under one prefix and one vault's attachments. */
export function verifySnapshot(snap: Snapshot, only?: { prefix: string; vault: string }): Verified {
  const out: Verified = { snapshot: snap.name, ok: true, files: 0, databases: 0, attachments: 0, attachments_backed_up: snap.v2, problems: [] };
  const problem = (path: string, why: string) => out.problems.push({ path, problem: why });
  // Every path first, over the whole manifest: one that leads out of its folder makes the whole snapshot untrusted.
  out.problems.push(...manifestPathProblems(snap.manifest));
  for (const [rel, hash] of Object.entries(snap.manifest.files)) {
    if (only && !rel.startsWith(only.prefix)) continue;
    out.files++;
    const at = confineAssetPath(snap.sealed ? snap.path : join(snap.path, "home"), rel);
    if (!at) continue; // named above
    const found = plainSha256(snap.path, at);
    if ("why" in found) {
      problem(rel, found.why);
      continue;
    }
    if (found.sha256 !== hash) problem(rel, "its sha256 doesn't match the manifest (changed or corrupted)");
    if (isDb(rel)) {
      out.databases++;
      const bad = integrity(at);
      if (bad) problem(rel, `PRAGMA integrity_check: ${bad}`);
    }
  }
  if (snap.v2) {
    const m = snap.manifest as Manifest;
    for (const [vault, entry] of Object.entries(m.vaults ?? {})) {
      if (only && vault !== only.vault) continue;
      for (const [path, a] of Object.entries(entry.attachments ?? {})) {
        out.attachments++;
        const shown = `files/${a.file}`;
        if (!snap.dir) {
          problem(shown, `the snapshot is not in a backup folder's snapshots/, so its files/ can't be found (${vault}/${path})`);
          continue;
        }
        const at = confineAssetPath(join(snap.dir, "files"), a.file);
        if (!at) continue; // named above
        const found = plainSha256(snap.dir, at);
        if ("why" in found) problem(shown, `${found.why} (${vault}/${path})`);
        else if (found.sha256 !== a.sha256) problem(shown, `its sha256 doesn't match the manifest (${vault}/${path}: changed or corrupted)`);
      }
    }
  }
  out.ok = out.problems.length === 0;
  return out;
}

export function verifyCommand(args: string[], home: string, env: NodeJS.ProcessEnv, out: (s: string) => void, err: (s: string) => void): number {
  const unknownFlag = args.find((a) => a.startsWith("-") && a !== "--json");
  if (unknownFlag) {
    err(`parachute backup verify: unknown flag "${unknownFlag}"\nusage: parachute backup verify [<snapshot>] [--json]`);
    return EXIT.usage;
  }
  const positionals = args.filter((a) => !a.startsWith("-"));
  if (positionals.length > 1) {
    err(`parachute backup verify: unexpected argument "${positionals[1]}"\nusage: parachute backup verify [<snapshot>] [--json]`);
    return EXIT.usage;
  }
  const json = args.includes("--json");
  const name = positionals[0];
  let snap: Snapshot;
  try {
    snap = findSnapshot(home, env, name);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (json) out(JSON.stringify({ ok: false, error: msg }, null, 1));
    else err(`parachute backup verify: ${msg}`);
    return EXIT.failed;
  }
  const v = verifySnapshot(snap);
  if (json) out(JSON.stringify(v, null, 1));
  else {
    const what = `${v.files} files (${v.databases} databases) and ${v.attachments} attachment files`;
    if (v.ok && snap.sealed) out(`${snap.name}: ok: encrypted; its archive and ${v.attachments} attachment file${v.attachments === 1 ? "" : "s"} are as they were written. What is inside is checked by \`parachute backup decrypt\`, with its key`);
    else if (v.ok) out(`${snap.name}: ok: ${what} match the manifest; every database passes PRAGMA integrity_check`);
    else {
      err(`${snap.name}: ${v.problems.length} problem${v.problems.length === 1 ? "" : "s"} in ${what}:`);
      for (const p of v.problems) err(`  ${p.path}: ${p.problem}`);
    }
    if (!v.attachments_backed_up) out("  this snapshot is from before manifest version 2: it holds the databases only, no attachment files");
  }
  return v.ok ? EXIT.ok : EXIT.failed;
}

// ── backup decrypt ───────────────────────────────────────────────────────────────────────────────────────────

const DECRYPT_USAGE = "usage: parachute backup decrypt <snapshot> --identity <key file> --to <folder>";

/**
 * Open an encrypted snapshot into `to`, a new folder laid out as a plain backup folder: snapshots/<name>/ and the
 * attachments it names under files/. Checked on the way in (each encrypted file's sha256) and out (as `backup verify`).
 * A failure leaves nothing decrypted behind. Returns the opened snapshot's folder.
 */
export function decryptSnapshot(snap: Snapshot, identity: string, to: string, env: NodeJS.ProcessEnv = process.env): { path: string; checked: Verified } {
  if (!snap.sealed) throw new RestoreError(EXIT.failed, `the snapshot ${snap.name} is not encrypted; restore it as it is`);
  const age = findAge(env);
  if (!age) throw new RestoreError(EXIT.failed, "the `age` program isn't on this machine's PATH; install it (https://age-encryption.org) and run this again");
  if (!existsSync(identity)) throw new RestoreError(EXIT.failed, `no key file at ${identity}`);
  if (existsSync(to)) throw new RestoreError(EXIT.failed, `${to} is there already; name a new folder. If it is what an interrupted decrypt left, it is not encrypted: delete it`);
  const whole = verifySnapshot(snap);
  if (!whole.ok) throw new RestoreError(EXIT.failed, `the encrypted snapshot is damaged (${whole.problems.slice(0, 3).map((p) => `${p.path}: ${p.problem}`).join("; ")}); nothing was decrypted`);
  const key = readIdentity(age, identity, env);
  const open = (src: string, dest: string) => runTool([age, "-d", "-i", "-", "-o", dest, "--", src], `age could not decrypt ${basename(src)}`, env, key);
  mkdir(to);
  try {
    const path = join(to, "snapshots", snap.name);
    mkdir(path);
    const tar = join(to, "snapshot.tar");
    open(join(snap.path, SEALED_ARCHIVE), tar);
    runTool(["tar", "-xof", tar, "-C", path], "tar could not unpack the snapshot", env);
    rmSync(tar);
    const manifest = readJson(join(path, "manifest.json")) as Manifest | undefined;
    if (manifest?.version !== 2) throw new RestoreError(EXIT.failed, "the archive holds no manifest this version can read");
    const bad = manifestPathProblems(manifest);
    if (bad.length) throw new RestoreError(EXIT.failed, `${bad[0]!.path}: ${bad[0]!.problem}`);
    for (const [vault, entry] of Object.entries(manifest.vaults)) {
      for (const [rel, a] of Object.entries(entry.attachments)) {
        const file = `${vault}/${rel}`;
        const dest = under(join(to, "files"), file);
        mkdir(dirname(dest));
        open(under(join(snap.dir!, "files"), a.file), dest);
        chmodSync(dest, FILE_MODE);
        a.file = file;
      }
    }
    writeFileSync(join(path, "manifest.json"), `${JSON.stringify(manifest, null, 1)}\n`, { mode: FILE_MODE });
    const checked = verifySnapshot({ name: snap.name, asked: snap.name, path, dir: to, manifest, v2: true });
    if (!checked.ok) throw new RestoreError(EXIT.failed, `what came out doesn't match its manifest (${checked.problems.slice(0, 3).map((p) => `${p.path}: ${p.problem}`).join("; ")})`);
    return { path, checked };
  } catch (err) {
    rmSync(to, { recursive: true, force: true });
    throw err;
  }
}

/** `parachute backup decrypt …`. Exit 0 done, 1 failed (nothing decrypted is left), 2 usage. */
export function decryptCommand(args: string[], home: string, env: NodeJS.ProcessEnv, out: (s: string) => void, err: (s: string) => void): number {
  const identity = flag(args, "--identity");
  const to = flag(args, "--to");
  const rest = args.filter((a, i) => !/^--(identity|to)(=|$)/.test(a) && !["--identity", "--to"].includes(args[i - 1] ?? ""));
  if (!identity.value || !to.value || rest.length !== 1 || rest[0]!.startsWith("-")) {
    err(`parachute backup decrypt: name the snapshot, its private key's file and a new folder\n${DECRYPT_USAGE}`);
    return EXIT.usage;
  }
  try {
    const { path, checked } = decryptSnapshot(findSnapshot(home, env, rest[0]), resolve(identity.value), resolve(to.value), env);
    out(`Decrypted ${rest[0]}: ${checked.files} files (${checked.databases} databases) and ${checked.attachments} attachment files, all as backed up.`);
    out(`Restore it with \`parachute restore ${shellWord(path)}\`. ${resolve(to.value)} is not encrypted: delete it when you are done.`);
    return EXIT.ok;
  } catch (e) {
    err(`parachute backup decrypt: ${e instanceof Error ? e.message : String(e)}`);
    return e instanceof Exit ? e.code : EXIT.failed;
  }
}

// ── restore: list ────────────────────────────────────────────────────────────────────────────────────────────

export interface Listed {
  name: string;
  at: string | null;
  bytes: number;
  vaults: string[];
  attachments: number;
  /** Attachment files named by the manifest that files/ no longer has. */
  attachments_absent: number;
  manifest_version: number;
  complete: boolean;
  /** Encrypted: `parachute backup decrypt` opens it, with its key. */
  encrypted?: true;
  /** Vaults the home had when this ran that it holds no copy of: their vault.db was missing or damaged (T-700). */
  lacks?: Lacking[];
}

/** A vault a snapshot has no copy of, and why. */
export interface Lacking {
  vault: string;
  why: "missing" | "damaged";
}

/** The vaults a snapshot's manifest says it lacks (`vaults_missing`, `vaults_damaged`). */
function lacking(m: Partial<Manifest> | undefined): Lacking[] {
  const list = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
  return [...list(m?.vaults_missing).map((vault) => ({ vault, why: "missing" as const })), ...list(m?.vaults_damaged).map((vault) => ({ vault, why: "damaged" as const }))];
}

function treeBytes(dir: string): number {
  let n = 0;
  const walk = (p: string) => {
    for (const name of readdirSync(p, { withFileTypes: true })) {
      const at = join(p, name.name);
      if (name.isDirectory()) walk(at);
      else if (name.isFile()) n += statSync(at).size;
    }
  };
  try {
    walk(dir);
  } catch {}
  return n;
}

export function listRestorable(home: string, env: NodeJS.ProcessEnv): { dir: string; snapshots: Listed[] } {
  const dir = backupSettings(home, env).dir;
  const snapshots: Listed[] = [];
  for (const name of listSnapshots(dir).reverse()) {
    const m = readManifest(join(dir, "snapshots", name)) as Manifest | undefined;
    let bytes = treeBytes(join(dir, "snapshots", name));
    let attachments = 0;
    let absent = 0;
    for (const e of Object.values(m?.vaults ?? {})) {
      for (const a of Object.values(e.attachments ?? {})) {
        attachments++;
        const st = statSync(join(dir, "files", a.file), { throwIfNoEntry: false });
        if (st) bytes += st.size;
        else absent++;
      }
    }
    const sealed = m?.version === SEALED_VERSION;
    const vaults = sealed ? Object.keys(m.vaults ?? {}).sort() : Object.keys(m?.files ?? {}).flatMap((rel) => /^vault\/data\/([^/]+)\/vault\.db$/.exec(rel)?.[1] ?? []).sort();
    const lacks = lacking(m);
    snapshots.push({ name, at: m?.at ?? null, bytes, vaults, attachments, attachments_absent: absent, manifest_version: m?.version ?? 1, complete: !!m && !m.unreadable?.length, ...(sealed ? { encrypted: true as const } : {}), ...(lacks.length ? { lacks } : {}) });
  }
  return { dir, snapshots };
}

function mb(n: number): string {
  return n > 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n >= 1e6 ? `${Math.round(n / 1e6)} MB` : `${Math.max(1, Math.round(n / 1e3))} kB`;
}

// ── staging ──────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Copy one file of the backup, below `top`, to a file this makes at `dest`, 0600: EEXIST when anything is there, a link
 * too. It is read once, from the file openPlain opened and checked, and must be what the manifest says (`sha256`). One
 * that can't be written whole goes again. `sync`: on the disk before this returns.
 */
export function copyChecked(top: string, src: string, dest: string, sha256: string, shown: string, sync = false): void {
  const from = openPlain(top, src);
  try {
    mkdir(dirname(dest));
    const to = openSync(dest, "wx", FILE_MODE);
    try {
      const h = createHash("sha256");
      const buf = Buffer.allocUnsafe(1 << 20);
      for (let n; (n = readSync(from, buf, 0, buf.length, null)) > 0; ) {
        h.update(buf.subarray(0, n));
        for (let off = 0; off < n; ) off += writeSync(to, buf, off, n - off);
      }
      if (h.digest("hex") !== sha256) throw new Error(`${shown} doesn't match its manifest after copying`);
      if (sync) fsyncSync(to); // a disk may say only now that it is full
    } catch (e) {
      const [made, now] = [fstatSync(to), lstatSync(dest, { throwIfNoEntry: false })];
      if (now?.ino === made.ino && now.dev === made.dev) rmSync(dest);
      throw e;
    } finally {
      closeSync(to);
    }
  } finally {
    closeSync(from);
  }
}

/** The start of the names a restore of `home` gives the files it is still writing in a shared folder (clearLeftovers). */
const partMark = (home: string) => `.restoring-${createHash("sha256").update(home).digest("hex").slice(0, 16)}-`;
const UUID_END = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/**
 * Copy one file into a folder others use: written whole under a name of its own (`mark` and a random part), and only
 * then given its name, never over anything there (EEXIST). So nothing ever reads half of it, however this ends.
 */
export function addWhole(mark: string, top: string, src: string, dest: string, sha256: string, shown: string, link: typeof linkSync = linkSync): void {
  const part = join(dirname(dest), `${mark}${randomUUID()}`);
  copyChecked(top, src, part, sha256, shown, true);
  try {
    try {
      link(part, dest);
    } catch (e) {
      if ((e as { code?: unknown }).code === "EEXIST") throw e;
      renameNew(part, dest, why(e)); // a disk without hard links
    }
  } finally {
    rmSync(part, { force: true });
  }
}

/** Rename, but never over anything: EEXIST when `to` is there (renameat2 RENAME_NOREPLACE; renamex_np RENAME_EXCL on macOS). */
function renameNew(from: string, to: string, first: string): void {
  const [a, b] = [Buffer.from(`${from}\0`), Buffer.from(`${to}\0`)];
  let failed: boolean;
  try {
    if (process.platform === "darwin") {
      const lib = dlopen("libSystem.B.dylib", { renamex_np: { args: [FFIType.ptr, FFIType.ptr, FFIType.u32], returns: FFIType.i32 } });
      failed = lib.symbols.renamex_np(ptr(a), ptr(b), 4) !== 0;
    } else {
      const lib = dlopen("libc.so.6", { renameat2: { args: [FFIType.i32, FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 } });
      failed = lib.symbols.renameat2(-100, ptr(a), -100, ptr(b), 1) !== 0; // -100: AT_FDCWD
    }
  } catch {
    failed = true;
  }
  if (!failed) return;
  if (there(to)) throw Object.assign(new Error(`EEXIST: ${to} is there already`), { code: "EEXIST" });
  throw new Error(`this disk has no way to add a file without risking another's (${first})`);
}

/** Delete what an interrupted restore of this home was still writing in `dir` (addWhole): files with its mark only. */
function clearLeftovers(dir: string, mark: string): void {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (e) {
    if (gone(e)) return;
    throw e;
  }
  for (const n of names) if (n.startsWith(mark) && UUID_END.test(n.slice(mark.length)) && lstatSync(join(dir, n)).isFile()) rmSync(join(dir, n));
}

/** Attachment files a whole-home restore put back. */
interface FilesBack {
  restored: number;
  /** Already in an assets folder several vaults share (ASSETS_DIR), with the same bytes. */
  already: number;
}

/** One attachment file to put back: from `src`, below `from`, to `dest`, below `top`. */
interface Place {
  /** `<vault>/<path>` */
  as: string;
  from: string;
  src: string;
  sha256: string;
  top: string;
  dest: string;
}

/** Where one vault's attachments of a snapshot go, each at its own path below `top`. */
function placesOf(snap: Snapshot, vault: string, top: string): Place[] {
  if (!snap.dir) return [];
  const from = snap.dir;
  return Object.entries((snap.manifest as Manifest).vaults?.[vault]?.attachments ?? {}).map(([path, a]) => {
    const src = confineAssetPath(join(from, "files"), a.file);
    const dest = confineAssetPath(top, path);
    if (!src || !dest) throw new RestoreError(EXIT.failed, `the attachment ${vault}/${path} would leave its folder. Nothing was changed.`);
    return { as: `${vault}/${path}`, from, src, sha256: a.sha256, top, dest };
  });
}

const cantPlace = (p: Place, why: string) => new Error(`the attachment ${p.as} can't be put in its place: ${why}`);
const why = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * Put one attachment file in its place, made there with `make` only where nothing is. A file with the same bytes is left
 * and used; anything else there stops the restore.
 */
function place(p: Place, make: (top: string, src: string, dest: string, sha256: string, shown: string) => void, got: FilesBack): void {
  try {
    let found = lookAt(p, true);
    if (found === "none") {
      try {
        make(p.from, p.src, p.dest, p.sha256, p.as);
        got.restored++;
        return;
      } catch (e) {
        if ((e as { code?: unknown }).code !== "EEXIST") throw e;
        found = lookAt(p); // it came meanwhile
      }
    }
    if (found !== "same") throw new Error(`${p.dest} is there already, with other content`);
    got.already++;
  } catch (e) {
    throw cantPlace(p, why(e));
  }
}

/**
 * What is at a place, looked at one step at a time from `top` down and never through a link, which is refused: nothing, a
 * file of its bytes, or something else. `make` makes the folders on the way.
 */
function lookAt({ top, dest, sha256 }: Place, make = false): "none" | "same" | "other" {
  if (make) mkdir(top);
  let at = top;
  for (const step of relative(top, dirname(dest)).split(sep).filter(Boolean)) {
    at = join(at, step);
    if (make && !there(at)) mkdirSync(at, { recursive: true, mode: DIR_MODE });
    if (!there(at)) return "none";
    const st = lstatSync(at);
    if (st.isSymbolicLink()) throw new Error(`${at} is a link, which isn't followed; put what it leads to in its place`);
    if (!st.isDirectory()) throw new Error(`${at} isn't a folder`);
  }
  try {
    const st = lstatSync(dest);
    if (!st.isSymbolicLink() && !st.isFile()) return "other";
  } catch (e) {
    if (gone(e)) return "none";
    throw e;
  }
  const found = plainSha256(top, dest);
  if ("why" in found) throw new Error(found.why);
  return found.sha256 === sha256 ? "same" : "other";
}

/** Where `path` leads through links, one that leads to a place not there yet included (`real` stops at it). */
function leadsTo(path: string, hops = 40): string {
  const at = real(resolve(path));
  const parts = at.split(sep);
  for (let i = 1; hops && i <= parts.length; i++) {
    const p = parts.slice(0, i).join(sep) || sep;
    if (!there(p)) break;
    if (lstatSync(p).isSymbolicLink()) return leadsTo(join(resolve(dirname(p), readlinkSync(p)), ...parts.slice(i)), hops - 1);
  }
  return at;
}

/** Where the vault `name` reads its attachment files: the vault's own answer, in the environment its server loads. */
function assetsOf(home: string, name: string, env: NodeJS.ProcessEnv): string {
  return withHome(home, () => {
    const vc = require("@openparachute/vault/src/config.ts") as typeof import("@openparachute/vault/src/config.ts");
    const server = { ...env };
    vc.loadEnvFile(server);
    return vc.assetsDir(name, server);
  });
}

/** Where a folder is in the first of `homes` it is in, by its own name or (in the last) through a link; undefined in none. */
function placeIn(root: string, ...homes: string[]): string | undefined {
  return [...homes.map((h) => relative(h, root)), relative(homes.at(-1)!, real(root))].find((r) => r !== ".." && !r.startsWith(`..${sep}`));
}

/** Whether an ASSETS_DIR that a home's own vault/.env sets is a full path inside it. */
const staysIn = (set: string, ...homes: string[]) => isAbsolute(set) && placeIn(resolve(set), ...homes) !== undefined;

/** `ASSETS_DIR=<folder> parachute restore <snapshot>`, to type: the folder is left to fill in where it can't be told. */
const saying = (set: string, snapshot: string) =>
  `ASSETS_DIR=${isAbsolute(set) && !/\p{C}|\p{Zl}|\p{Zp}/u.test(set) ? shellWord(resolve(set)) : "<its full path>"} parachute restore ${snapshot}`;

/** The command that restores a whole snapshot of this home: with its ASSETS_DIR said, where only its vault/.env does. */
export function wholeHome(home: string, env: NodeJS.ProcessEnv): string {
  const set = envFile(home).ASSETS_DIR;
  return set === undefined || env.ASSETS_DIR || staysIn(set, home) ? "parachute restore <snapshot>" : saying(set, "<snapshot>");
}

/**
 * The folder, inside the folder of the vault `name`, that the vault will read its attachments in, for a restore of that
 * one vault. Refused when it isn't the vault's alone (ASSETS_DIR outside the vault, or another vault reading there): the
 * two would show each other's files, and one releasing its file would delete the other's.
 */
function ownAssets(home: string, name: string, env: NodeJS.ProcessEnv): string {
  const refuse = (what: string) =>
    new RestoreError(EXIT.failed, `${what}. Nothing was changed. Restore the whole home (\`${wholeHome(home, env)}\`), or restore this vault into a home where ASSETS_DIR isn't set (PARACHUTE_HOME=<a new folder>).`);
  const set = assetsOf(home, name, env);
  const own = join(home, "vault", "data", name);
  if (!isAbsolute(set)) throw refuse(`ASSETS_DIR is ${set ? `"${set}"` : "set to nothing"}, not a full path, so where ${name} would read its attachments depends on the folder the server starts in`);
  const [at, vault] = [leadsTo(set), leadsTo(own)];
  if (at === vault || !inside(at, vault)) throw refuse(`${set === join(own, "assets") ? "" : "ASSETS_DIR is "}${set}, outside the vault's own folder: ${name} would share its attachment files with whatever else keeps some there`);
  let unread: string | undefined;
  const others = vaultFolders(home, (rel) => (unread ??= rel)).map((rel) => basename(rel));
  if (unread !== undefined) others.push(basename(unread));
  const other = others.find((o) => {
    const theirs = leadsTo(assetsOf(home, o, env));
    return o !== name && (inside(theirs, at) || inside(at, theirs));
  });
  if (other !== undefined) throw refuse(`the vault ${other} reads its attachments in ${set} too, so ${name} would share its files`);
  return relative(vault, at);
}

/** Whether a restore of one vault, as `name`, would be refused on this home as it is set up (ownAssets). */
export function refusesOneVault(home: string, name: string, env: NodeJS.ProcessEnv): boolean {
  try {
    ownAssets(home, name, env);
    return false;
  } catch {
    return true;
  }
}

/** Just before the vault appears: a vault, or an ASSETS_DIR, that came while this ran may have made its folder shared. */
function stillOwn(home: string, name: string, env: NodeJS.ProcessEnv, was: string): void {
  if (ownAssets(home, name, env) !== was) throw new RestoreError(EXIT.failed, "ASSETS_DIR changed while this ran; run it again. Nothing was changed.");
}

/** `rel` under `root`, or a refusal: a manifest path never leads out of the folder it names a file in. */
function under(root: string, rel: string): string {
  const at = confineAssetPath(root, rel);
  if (!at) throw new RestoreError(EXIT.failed, `the manifest names ${rel}, which leaves ${root}; nothing was changed`);
  return at;
}

/**
 * Empty `notification_outbox` (made on first use by the vault's push outbox, vault core notification-outbox.ts) in
 * every staged vault.db that is a plain file of the staged home: restoring a backup must never push its old
 * notifications again. A vault without the table is left as it is.
 */
export function clearStagedOutboxes(staged: string): number {
  let cleared = 0;
  for (const dir of vaultFolders(staged)) {
    const file = join(staged, dir, "vault.db");
    try {
      if (!lstatSync(file).isFile()) continue;
    } catch {
      continue;
    }
    const db = new Database(file);
    try {
      cleared += clearOutbox(db);
    } finally {
      db.close();
    }
  }
  return cleared;
}

function checkDatabases(root: string, rels: string[]): void {
  for (const rel of rels.filter(isDb)) {
    const bad = integrity(join(root, rel));
    if (bad) throw new RestoreError(EXIT.failed, `the staged ${rel} fails PRAGMA integrity_check (${bad}); nothing was changed`);
  }
}

// ── restore: the whole home ──────────────────────────────────────────────────────────────────────────────────

export interface HomeRestored {
  restored: true;
  snapshot: string;
  home: string;
  /** Where the live home went (null when there was none). */
  moved_aside: string | null;
  rescue_dir: string | null;
  rescued_notes: number;
  /** Vaults the snapshot has no copy of (missing or damaged when it ran): their live folders went aside with the home. */
  lacks?: Lacking[];
  /** Live vaults whose database couldn't be read (R3-P1-16): "unreadable, not rescued", the reason; the restore went on. */
  not_rescued?: { vault: string; status: "unreadable, not rescued"; reason: string }[];
  revocations_kept: number | null;
  revocations_kept_by_kind?: KeptRevocations;
  not_carried?: NotCarried;
  attachments_backed_up: boolean;
  attachments: FilesBack;
}

export function restoreHome(home: string, snap: Snapshot, opts: { env: NodeJS.ProcessEnv; forget?: boolean; say?: (s: string) => void }): HomeRestored {
  const say = opts.say ?? (() => {});
  const env = opts.env;
  mustBeOpen(snap);
  // A home that is a symlink (to a data disk) is restored where its data is: the link keeps pointing at it.
  home = real(resolve(home));
  const live = existsSync(home);
  if (live) {
    const held = holders(home);
    if (held.length) throw new RestoreError(EXIT.held, `something holds this home's data: ${held.map((h) => `pid ${h.pid} (${h.cmd.slice(0, 80)})`).join(", ")}. Nothing was changed. Stop Parachute (parachute stop, or its unit), then run this again.`);
  }
  const v = verifySnapshot(snap);
  if (!v.ok) throw new RestoreError(EXIT.failed, `the snapshot ${snap.name} doesn't check out (${v.problems.slice(0, 3).map((p) => `${p.path}: ${p.problem}`).join("; ")}${v.problems.length > 3 ? `; and ${v.problems.length - 3} more` : ""}); nothing was changed. \`parachute backup verify ${shellWord(snap.name)}\` says all; restore another snapshot`);
  const run = () => restoreHomeLocked(home, snap, live, env, !!opts.forget, say);
  // Under the release lock: serve and every command on the home hold it shared, so this can't run beside one.
  return live ? withReleaseLock(home, run, 3_000, "a parachute command is running on this home (serve, or another); stop it (parachute stop, or its unit), then run this again") : run();
}

function restoreHomeLocked(home: string, snap: Snapshot, live: boolean, env: NodeJS.ProcessEnv, forget: boolean, say: (s: string) => void): HomeRestored {
  const parent = dirname(home);
  const base = basename(home);
  const t = stamp();
  const staged = join(parent, `.${base}.restoring-${t}`);
  mkdir(parent);
  mkdirSync(staged, { mode: DIR_MODE });
  const got: FilesBack = { restored: 0, already: 0 };
  const shared: Place[] = []; // into an assets folder outside the home, which other things may use
  const added: FilesBack = { restored: 0, already: 0 }; // of those
  const aside = join(parent, `${base}.before-restore-${t}`);
  const carried: string[] = [];
  let asideDone = false;
  const lacks = lacking(snap.manifest as Partial<Manifest>);
  const out: HomeRestored = { restored: true, snapshot: snap.name, home, moved_aside: null, rescue_dir: null, rescued_notes: 0, revocations_kept: null, attachments_backed_up: snap.v2, attachments: got, ...(lacks.length ? { lacks } : {}) };
  try {
    // 1. Stage. A version 2 snapshot is the whole home; an older one is its databases, over the live home's other files.
    const dbVaults = Object.keys(snap.manifest.files).flatMap((rel) => /^vault\/data\/([^/]+)\/vault\.db$/.exec(rel)?.[1] ?? []);
    // An older snapshot: the live vault folders (any layout) whose database it doesn't hold are carried whole (step 4).
    const notHeld = !snap.v2 && live ? vaultFolders(home).filter((dir) => !(`${dir}/vault.db` in snap.manifest.files)) : [];
    if (!snap.v2 && live) {
      // A vault the snapshot holds in another folder than the home does now (an older layout, which the vault moves on
      // open), or that the home has in two folders: restoring would leave two copies. Refused before anything is written.
      const now = new Map<string, Set<string>>();
      for (const rel of databases(home, { hub: 0, vault: 0 }).map((d) => d.rel.split(sep).join("/"))) {
        const m = VAULT_DB.exec(rel);
        if (m) now.set(m[2]!, (now.get(m[2]!) ?? new Set()).add(m[1]!));
      }
      const moved = Object.keys(snap.manifest.files).flatMap((rel) => {
        const m = VAULT_DB.exec(rel);
        const live = m ? now.get(m[2]!) : undefined;
        return m && live && [...live].some((f) => f !== m[1]) ? [`${m[2]} (the snapshot: ${m[1]}/, the home: ${[...live].map((f) => `${f}/`).join(" and ")})`] : [];
      });
      if (moved.length) throw new RestoreError(EXIT.failed, `this older snapshot and the home keep ${moved.join(", ")} in different folders; restoring would leave two copies. Nothing was changed.`);
      const unreadable: Unreadable[] = [];
      const { copy } = homeFiles(home, env, homeVaults(home), unreadable);
      for (const rel of copy) {
        const m = VAULT_FILE.exec(rel.split(sep).join("/"));
        // A vault the snapshot doesn't have (in this folder): not half brought back; carried whole below.
        if (m && !(`${m[1]}/${m[2]}/vault.db` in snap.manifest.files)) continue;
        if (rel.split(sep).join("/") in snap.manifest.files) continue; // the snapshot's own comes below
        mkdir(dirname(join(staged, rel)));
        copyFileSync(join(home, rel), join(staged, rel), fsc.COPYFILE_FICLONE);
        chmodSync(join(staged, rel), FILE_MODE);
      }
    }
    for (const [rel, hash] of Object.entries(snap.manifest.files)) copyChecked(snap.path, under(join(snap.path, "home"), rel), under(staged, rel), hash, rel);
    checkDatabases(staged, Object.keys(snap.manifest.files));
    // T-668 Phase 2.3: a restored vault never sends the notifications that were queued when the snapshot was taken.
    clearStagedOutboxes(staged);
    // A snapshot may come from elsewhere: where outside the home files go is for the environment to say, not for it.
    const set = snap.v2 || ["vault/.env", ".env"].some((f) => f in snap.manifest.files) ? envFile(staged).ASSETS_DIR : undefined;
    if (set !== undefined && !env.ASSETS_DIR && !staysIn(set, staged, home)) {
      throw new RestoreError(EXIT.failed, `the snapshot's vault/.env sets ASSETS_DIR to ${set ? JSON.stringify(set) : "nothing"}, which isn't a full path inside the home, and a restore writes there only if you say so. Nothing was changed. If your attachments are kept there, run this again with it set yourself: ${saying(set, shellWord(snap.asked))}`);
    }
    // Where each vault reads its files once restored: the restored settings say (vault/.env's ASSETS_DIR), or the env.
    if (snap.v2) {
      for (const vault of dbVaults) {
        const root = resolve(assetsRoot(staged, vault, env));
        // Inside the home: staged with it. Else a shared folder: looked at now, all of it before the first is written,
        // and written last (step 3b), so little can fail after that.
        const rel = placeIn(root, staged, home);
        if (rel !== undefined) for (const p of placesOf(snap, vault, join(staged, rel))) place(p, copyChecked, got);
        else shared.push(...placesOf(snap, vault, real(root)));
      }
      for (const p of shared) {
        let found: ReturnType<typeof lookAt>;
        try {
          found = lookAt(p);
        } catch (e) {
          throw cantPlace(p, why(e));
        }
        if (found === "other") throw cantPlace(p, `${p.dest} is there already, with other content`);
      }
    }
    say(`Staged ${snap.name} beside the home and checked it: ${Object.keys(snap.manifest.files).length} files, ${got.restored + shared.length} attachment files`);

    // 2. Revocations made since the snapshot, from the live hub.db.
    if (existsSync(join(staged, "hub.db"))) {
      if (!live || !existsSync(join(home, "hub.db"))) say("No live hub.db: there is nothing revoked since the snapshot to carry over.");
      else if (forget) say("--forget-revocations: the snapshot's hub.db goes back as it was. Whatever was revoked since the snapshot works again; revoke it again.");
      else {
        const notCarried: NotCarried = { accounts_back: [], access_changed: [] };
        let kept: KeptRevocations;
        try {
          kept = keepRevocations(join(staged, "hub.db"), [join(home, "hub.db")], parent, notCarried);
        } catch (err) {
          if (!(err instanceof SourceUnusable)) throw err;
          throw new RestoreError(EXIT.failed, `the live hub.db ${err.why}, so what was revoked since the snapshot can't be carried over. Nothing was changed. To restore anyway, knowing that keys, sessions and apps revoked since the snapshot will work again, add --forget-revocations.`);
        }
        out.revocations_kept = Object.values(kept).reduce((a, b) => a + b, 0);
        out.revocations_kept_by_kind = kept;
        out.not_carried = notCarried;
      }
    }

    // 3. Every note changed since the snapshot, exported beside the home before anything moves.
    if (live) {
      out.rescue_dir = join(parent, `${base}-restore-rescue-${t}`);
      // A vault carried whole (step 4) comes back as it is: none of its notes need rescuing.
      // A live vault.db that can't be read (R3-P1-16) is recorded "unreadable, not rescued" and the restore goes on:
      // putting a damaged vault back is what this is for. The damaged file goes aside with the live home (step 4).
      const unreadable: { vault: string; reason: string }[] = [];
      out.rescued_notes = exportChanged(home, staged, out.rescue_dir, notHeld.map((dir) => join(dir, "vault.db")), unreadable);
      if (unreadable.length) out.not_rescued = unreadable.map((u) => ({ vault: u.vault, status: "unreadable, not rescued" as const, reason: u.reason }));
    }

    // 3b. The attachments kept in a shared folder: only what is missing there.
    const mark = partMark(home);
    for (const dir of new Set(shared.map((p) => dirname(p.dest)))) clearLeftovers(dir, mark);
    for (const p of shared) place(p, (...file) => addWhole(mark, ...file), added);

    // 4. The swap: the installed program goes along, the live home moves aside (never deleted), the staged one in.
    if (live) {
      const carry = [...INSTALLED];
      if (!snap.v2) {
        // An older snapshot holds only databases: the live attachment files go along (each vault's assets/, or a shared
        // ASSETS_DIR inside the home), and so does every live database it doesn't list (one its backup skipped as
        // unreadable, a vault it doesn't have), as the rollback leaves them in place.
        for (const v of dbVaults) {
          const root = real(resolve(assetsRoot(home, v, env)));
          if (inside(root, home) && root !== home) carry.push(relative(home, root));
          carry.push(join("vault", "data", v, "mirror")); // its git mirror: the backup never held it
        }
        if (!("hub.db" in snap.manifest.files)) carry.push("hub.db", "hub.db-wal", "hub.db-shm");
        carry.push(...notHeld);
      }
      for (const rel of new Set(carry)) {
        if (!there(join(home, rel)) || there(join(staged, rel))) continue;
        mkdir(dirname(join(staged, rel)));
        renameSync(join(home, rel), join(staged, rel));
        carried.push(rel);
      }
      renameSync(home, aside);
      asideDone = true;
      out.moved_aside = aside;
    }
    chmodSync(staged, DIR_MODE);
    renameSync(staged, home);
    got.restored += added.restored;
    got.already += added.already;
  } catch (e) {
    const back = putBack(e, { home, staged, aside, asideDone, carried, live, rescue: out.rescue_dir });
    const n = added.restored;
    const stay = n ? ` ${n} attachment file${n === 1 ? "" : "s"} added to the shared assets folder before it stay${n === 1 ? "s" : ""} there` : "";
    if (!n && back instanceof RestoreError) throw back; // it says how things are
    const undone = back === e; // everything is back as it was
    throw new RestoreError(back instanceof Exit ? back.code : EXIT.failed, `${why(back).replace(/\.$/, "")}.${stay}${undone ? (n ? "; nothing else was changed." : " Nothing was changed.") : stay && "."}`);
  }
  return out;
}

/**
 * A restore that failed: undo what it moved (the live home back in place, what was carried into the staged copy back
 * into it), then drop the staged copy, but only once all of that is back. Returns the error to throw: the first one,
 * or, when putting back failed too, one that says where everything is.
 */
function putBack(err: unknown, w: { home: string; staged: string; aside: string; asideDone: boolean; carried: string[]; live: boolean; rescue: string | null }): unknown {
  const failures: string[] = [];
  const attempt = (fn: () => void) => {
    try {
      fn();
    } catch (e) {
      failures.push(e instanceof Error ? e.message : String(e));
    }
  };
  if (w.asideDone && !existsSync(w.home)) attempt(() => renameSync(w.aside, w.home));
  if (w.live && existsSync(w.home)) {
    for (const rel of [...w.carried].reverse()) {
      if (there(join(w.staged, rel)) && !there(join(w.home, rel))) attempt(() => renameSync(join(w.staged, rel), join(w.home, rel)));
    }
  }
  const allBack = !failures.length && (!w.live || (existsSync(w.home) && w.carried.every((rel) => !there(join(w.staged, rel)))));
  const first = err instanceof Error ? err.message : String(err);
  if (allBack) {
    // The home is back as it was. The staged copy goes, then the rescue export (a copy of the live notes, back in place).
    const left: string[] = [];
    for (const p of [w.staged, ...(w.rescue ? [w.rescue] : [])]) {
      try {
        rmSync(p, { recursive: true, force: true });
      } catch (e) {
        left.push(`${p} (${e instanceof Error ? e.message : String(e)})`);
      }
    }
    if (!left.length) return err;
    return new RestoreError(err instanceof Exit ? err.code : EXIT.failed, `${first}. The home is back as it was; remove by hand what could not be removed: ${left.join(", ")}.`);
  }
  return new RestoreError(EXIT.failed, `${first}; putting the home back failed too (${failures.join("; ") || "something carried is still in the staged copy"}). Nothing was deleted: the live home is ${existsSync(w.home) ? `at ${w.home}` : `in ${w.aside}`}, and the staged copy, with what was carried into it (${w.carried.join(", ") || "nothing"}), is in ${w.staged}.${w.rescue ? ` The notes changed since the snapshot are exported in ${w.rescue}.` : ""} Move ${existsSync(w.home) ? `those back into ${w.home}` : `${w.aside} back to ${w.home}`} by hand.`);
}

/** What a whole-home restore says: what came back, what was kept, and what the revocations do and don't cover. */
/** `home`: the home as it was named; `r.home` is where a link to it leads, and the default backup folder is beside the link. */
export function sayHomeRestored(r: HomeRestored, say: (s: string) => void, env: NodeJS.ProcessEnv = process.env, home = r.home): void {
  say(`Restored ${r.home} from ${r.snapshot}.`);
  if (r.moved_aside) say(`  The home as it was is in ${r.moved_aside} (nothing was deleted).`);
  if (r.rescue_dir) say(`  ${r.rescued_notes} note${r.rescued_notes === 1 ? "" : "s"} changed since the snapshot exported to ${r.rescue_dir}. Attachment files added since are in the home as it was.`);
  for (const u of r.not_rescued ?? []) say(`  Vault ${asText(u.vault)}: its live database was unreadable, not rescued (${u.reason}); the damaged file is in the home as it was.`);
  for (const l of r.lacks ?? []) say(`  WARNING: ${r.snapshot} has no copy of the vault ${asText(l.vault)} (its vault.db was ${l.why} when it ran)${r.moved_aside ? `; its folder as it was is in ${r.moved_aside}` : ""}. \`parachute restore\` lists the snapshots; ${bringBack(home, l.vault, env, undefined, "an earlier copy")}.`);
  if (!r.attachments_backed_up) say("  This snapshot is from before manifest version 2: it held the databases only. Attachment files were not backed up in it; the live ones were kept.");
  else say(`  ${r.attachments.restored} attachment file${r.attachments.restored === 1 ? "" : "s"} put back${r.attachments.already ? `, ${r.attachments.already} already in the shared assets folder` : ""}.`);
  if (r.revocations_kept !== null) {
    const kinds = Object.entries(r.revocations_kept_by_kind ?? {}).filter(([, v]) => v > 0).map(([k, v]) => `${v} ${k.replace("_", " ")}`);
    say(`  Security: kept ${r.revocations_kept} revocation${r.revocations_kept === 1 ? "" : "s"} made since the snapshot${kinds.length ? ` (${kinds.join(", ")})` : ""}. No token, session, app or signing key revoked since works again, and tokens minted since are revoked.`);
    say("  Not carried over: an account deleted since the snapshot is back (its tokens stay revoked), and an account's role and vaults are the snapshot's again.");
    if (r.not_carried?.accounts_back.length) say(`    Back, though deleted since (delete again): ${r.not_carried.accounts_back.join(", ")}`);
    if (r.not_carried?.access_changed.length) say(`    Role or vaults as in the snapshot (set again): ${r.not_carried.access_changed.join(", ")}`);
  }
  say("  Start Parachute again (its unit, or `parachute serve`).");
}

// ── restore: one vault beside the live ones ──────────────────────────────────────────────────────────────────

export interface VaultRestored {
  restored: true;
  snapshot: string;
  vault: string;
  as: string;
  path: string;
  attachments_backed_up: boolean;
  attachments: { restored: number };
  /** The two commands that give the copy the vault's own name, replacing it (R4-P2-01). */
  reclaim: string[];
}

/** The new name, checked: valid, and no vault (or folder) has it. */
function newVaultName(home: string, as: string | undefined): string {
  if (!as) throw new RestoreError(EXIT.usage, "--as <new-name> is required: the restored vault goes beside the live ones under a name of its own");
  const v = validateVaultName(as);
  if (!v.ok) throw new RestoreError(EXIT.usage, v.error);
  // in the older folders too, while they are the home's (stagingFolder)
  const parents = existsSync(join(home, "vault", "data")) ? ["vault/data"] : VAULT_PARENTS;
  if (parents.some((p) => there(join(home, p, v.name)))) throw new RestoreError(EXIT.failed, `a vault named ${v.name} already exists; choose another name for --as. Nothing was changed.`);
  return v.name;
}

const TOP_LEVEL = /^(---|\.\.\.|[^\s#\-[\]{}][^:]*:)/; // a line that can follow the api_keys block
// key_hash as a field: at a line's start (past `#`, `-`, `?`) or after `{`/`,` in a flow, quoted or not. Prose that
// names it elsewhere on a line isn't one.
const KEY_FIELD = /^[#\s-]*(\?\s*)?["']?key_hash["']?\s*(:|$)|[{,]\s*["']?key_hash["']?\s*:/m;

/**
 * vault.yaml under a new name, without the copy's own api_keys (it starts with no vault-local credentials). The text is
 * kept as it is (comments, settings this release doesn't know) but for the name line and the api_keys block. Then the
 * vault's own reader (readVaultConfig) checks the result: it must find no key, and every other setting as in the
 * original. Where it doesn't, the restore is refused rather than write a vault.yaml that keeps a key or loses a setting.
 * The check runs in a scratch home inside `home`'s vault/data (private to it), or the temp folder when no home is given.
 * Blank lines and comments inside the api_keys block go with it; those after its last item stay, unless one of them
 * names key_hash (a commented-out key, in whatever form). Any key_hash field left in the result refuses the restore.
 */
export function renamedVaultYaml(raw: string, name: string, home?: string): string {
  const refuse = (why: string) =>
    new RestoreError(EXIT.failed, `the snapshot's vault.yaml is laid out in a way this restore can't rename safely (${why}); nothing was changed. Restore the whole home, or copy the vault folder from the snapshot by hand.`);
  const text = raw.replace(/\r\n/g, "\n"); // compared and written with \n line endings
  const stamp = `created_at: "${new Date().toISOString()}"`; // a file without one gets it, so it stays put
  if (!text.trim()) return `name: ${name}\n${stamp}\n`;
  const lines = text.split("\n");
  const indented = (l: string) => /^\s+\S/.test(l) || /^-(\s|$)/.test(l);
  const quiet = (l: string) => !l.trim() || /^#/.test(l); // a blank line or a comment at column 0
  const out: string[] = [];
  let inKeys = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (inKeys) {
      if (indented(line)) {
        if (/^\s*[[{]/.test(line)) throw refuse("api_keys as a flow list over several lines");
        continue;
      }
      if (quiet(line)) {
        // Blank lines and comments: the block's when more of it follows. After its last item they stay, unless
        // they hold a commented-out key.
        let j = i + 1;
        while (j < lines.length && quiet(lines[j]!)) j++;
        if (j < lines.length && indented(lines[j]!)) continue;
        if (j < lines.length && !TOP_LEVEL.test(lines[j]!)) throw refuse("api_keys in a form it doesn't read");
        // Through the comment group (to a blank line) that names key_hash, the lines go; the rest stays.
        let last = lines.slice(i, j).findLastIndex((l) => /key_hash/.test(l));
        if (last >= 0) {
          while (i + last + 1 < j && lines[i + last + 1]!.trim()) last++;
          i += last;
          continue;
        }
      } else if (!TOP_LEVEL.test(line)) throw refuse("api_keys in a form it doesn't read");
      inKeys = false;
    }
    if (/^api_keys:/.test(line)) {
      // The vault writes a block list; a flow list is taken only whole on its one line.
      if (!/^api_keys:\s*(\[.*\]|null|~)?\s*(#.*)?$/.test(line)) throw refuse("api_keys in a form it doesn't read");
      inKeys = /^api_keys:\s*(#.*)?$/.test(line); // a block follows; the one-line forms are whole
      continue;
    }
    out.push(/^name:/.test(line) ? `name: ${name}` : line);
  }
  if (!out.some((l) => /^name:/.test(l))) out.splice(out[0] === "---" ? 1 : 0, 0, `name: ${name}`);
  // created_at: kept as written and checked below; stamped when missing or empty, so it stays put.
  const ats = out.flatMap((l, i) => (/^created_at:/.test(l) ? [i] : []));
  if (ats.length > 1) throw refuse("it has created_at twice");
  let hasAt = ats.length === 1;
  if (hasAt && !/^created_at:[ \t]*[^\s#]/.test(out[ats[0]!]!)) {
    const next = out.slice(ats[0]! + 1).find((l) => l.trim() && !l.trim().startsWith("#"));
    if (next !== undefined && indented(next)) throw refuse("its created_at runs over several lines");
    out[ats[0]!] = stamp + (/\s#.*$/.exec(out[ats[0]!]!)?.[0] ?? "");
    hasAt = false;
  }
  if (!hasAt && ats.length === 0) out.splice(out.findIndex((l) => /^name:/.test(l)) + 1, 0, stamp);
  const edited = `${out.join("\n").replace(/\n+$/, "")}\n`;
  if (KEY_FIELD.test(edited)) throw refuse("a key would stay in the copy"); // whatever the layout, no key leaves with it

  const was$ = process.env.PARACHUTE_HOME;
  const scratch = mkdtempSync(join(home ? join(home, "vault", "data") : tmpdir(), ".restoring-yaml-"));
  try {
    // The vault's config fixes some paths when it first loads, so that is with the real home; it refuses to load
    // in a test run without one, so the scratch home stands in only when there is none.
    process.env.PARACHUTE_HOME = home ?? was$ ?? scratch;
    const vc = require("@openparachute/vault/src/config.ts") as typeof import("@openparachute/vault/src/config.ts");
    process.env.PARACHUTE_HOME = scratch;
    const read = (folder: string, body: string) => {
      mkdir(vc.vaultDir(folder));
      writeFileSync(vc.vaultConfigPath(folder), body, { mode: FILE_MODE });
      const c = vc.readVaultConfig(folder);
      if (!c) throw new RestoreError(EXIT.failed, "the snapshot's vault.yaml can't be read; nothing was changed");
      return c as unknown as Record<string, unknown>;
    };
    const was = read("before", text);
    const now = read("after", edited);
    if (((now.api_keys as unknown[] | undefined)?.length ?? 0) > 0) throw refuse("a key would stay in the copy");
    // A created_at the vault can't read back from the file is made up on each read: it wouldn't stay put.
    if (hasAt && !(typeof was.created_at === "string" && was.created_at.trim() && text.includes(was.created_at) && was.created_at === now.created_at)) throw refuse("its created_at can't be read");
    const rest = (c: Record<string, unknown>) => {
      const { name: _n, api_keys: _k, created_at: _c, ...r } = c;
      return r;
    };
    if (!Bun.deepEquals(rest(was), rest(now))) throw refuse("a setting would change");
    return edited;
  } finally {
    if (was$ === undefined) delete process.env.PARACHUTE_HOME;
    else process.env.PARACHUTE_HOME = was$;
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** Bringing one vault back, one at a time per home (a portable export, or one out of a snapshot, which keeps its id):
 *  no other restore can bring in the id a portable restore has just looked for. */
const RESTORE_LOCK = join("run", "restore.lock");
function takeRestoreLock(home: string): Database {
  mkdirSync(join(home, "run"), { recursive: true, mode: 0o700 });
  try {
    // its own lock, not the release lock: the vault commands a restore runs hold that one shared
    return takeFileLock(join(home, RESTORE_LOCK), 0);
  } catch (e) {
    if (isLockBusy(e)) throw new RestoreError(EXIT.held, "another restore is running on this home; run this again when it has finished. Nothing was changed.");
    throw e;
  }
}

/**
 * A staging folder this restore alone made, for the vault `name`: beside the vaults, so moving it into place is one
 * rename; under a hidden name nothing can guess (mkdtemp makes it, or fails), which no list of vaults shows.
 */
function stagingFolder(home: string, name: string): string {
  const data = join(home, "vault", "data");
  // A home that still keeps its vaults in an older folder has them moved to vault/data first, as `vault create` does:
  // the vault does that only while there is no vault/data, so making it here would hide them.
  withHome(home, () => (require("@openparachute/vault/src/config.ts") as typeof import("@openparachute/vault/src/config.ts")).ensureConfigDirSync());
  mkdir(data);
  return mkdtempSync(join(data, `.restoring-${name}-`));
}

/**
 * Move a staged vault into place, whole, if its name is still free. `mkdir` takes the name, or fails when anything has it
 * (a link to nowhere too); the rename then replaces that folder only while it is empty, so nothing that came is lost.
 */
function publishVault(staged: string, home: string, name: string): void {
  const final = join(home, "vault", "data", name);
  const taken = (e: unknown) => ["EEXIST", "ENOTEMPTY", "ENOTDIR"].includes(String((e as { code?: unknown } | null)?.code));
  try {
    mkdirSync(final, { mode: DIR_MODE });
    try {
      renameSync(staged, final);
    } catch (e) {
      if (!taken(e)) rmdirSync(final);
      throw e;
    }
  } catch (e) {
    if (taken(e)) throw new RestoreError(EXIT.failed, `a vault or folder named ${name} appeared while this ran, and was left alone; choose another name for --as. Nothing was changed.`);
    throw new RestoreError(EXIT.failed, `the restored vault couldn't be moved into place (${why(e)}). Nothing was changed.`);
  }
}

export function restoreVault(home: string, snap: Snapshot, vault: string, asName: string | undefined, env: NodeJS.ProcessEnv, say: (s: string) => void = () => {}): VaultRestored {
  home = real(resolve(home));
  const name = newVaultName(home, asName);
  const assets = ownAssets(home, name, env);
  const prefix = `vault/data/${vault}/`;
  if (!snap.manifest.files[`${prefix}vault.db`]) {
    const has = Object.keys(snap.manifest.files).flatMap((rel) => /^vault\/data\/([^/]+)\/vault\.db$/.exec(rel)?.[1] ?? []);
    throw new RestoreError(EXIT.failed, `the snapshot ${snap.name} has no vault ${asText(vault)}${has.length ? ` (it has ${has.map((v) => asText(v)).join(", ")})` : ""}`);
  }
  const v = verifySnapshot(snap, { prefix, vault });
  if (!v.ok) throw new RestoreError(EXIT.failed, `the snapshot's ${asText(vault)} doesn't check out (${v.problems.slice(0, 3).map((p) => `${p.path}: ${p.problem}`).join("; ")}); nothing was changed`);
  const lock = takeRestoreLock(home);
  let staged: string | undefined;
  const got: FilesBack = { restored: 0, already: 0 };
  try {
    staged = stagingFolder(home, name);
    for (const [rel, hash] of Object.entries(snap.manifest.files)) {
      if (!rel.startsWith(prefix)) continue;
      const sub = rel.slice(prefix.length);
      if (VAULT_SKIP.has(sub)) continue;
      copyChecked(snap.path, under(join(snap.path, "home"), rel), under(staged, sub), hash, rel);
    }
    const yaml = join(staged, "vault.yaml");
    writeFileSync(yaml, renamedVaultYaml(existsSync(yaml) ? readFileSync(yaml, "utf8") : "", name, home), { mode: FILE_MODE });
    // A fresh registration: the copy keeps none of the old vault's own credential rows (they name the old vault).
    const db = new Database(join(staged, "vault.db"));
    try {
      // Beside the vault it came from it is another vault: an id of its own, and none of that vault's keys' views.
      const id = storedVaultId(db);
      // With no id to look for, any vault here may be that one, renamed or not.
      const others = vaultFolders(home).map((rel) => basename(rel));
      const beside = id !== null || others.length > 0;
      if (beside && !takesIdBack(home, id, id !== null, "snapshot", say, others.includes(vault) ? vault : others[0])) newVaultIdentity(db);
      // Its triggers too: a copy must not fire the live vault's webhooks.
      // And its notification outbox (T-668 Phase 2.3): a copy never sends the old vault's queued pushes.
      for (const table of ["tokens", "oauth_codes", "mcp_mint_ledger", "triggers", "notification_outbox"]) {
        if (db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)) db.run(`DELETE FROM ${table}`);
      }
    } finally {
      db.close();
    }
    for (const s of ["-wal", "-shm"]) rmSync(join(staged, `vault.db${s}`), { force: true });
    checkDatabases(staged, ["vault.db"]);
    for (const p of placesOf(snap, vault, join(staged, assets))) place(p, copyChecked, got);
    stillOwn(home, name, env, assets);
    publishVault(staged, home, name);
  } catch (e) {
    throw e instanceof Exit ? e : new RestoreError(EXIT.failed, `${why(e)}. Nothing was changed.`);
  } finally {
    if (staged) rmSync(staged, { recursive: true, force: true }); // gone already when it was published
    lock.close();
  }
  // Registered as `vault create` registers a vault: its path in services.json, which the hub routes /vault/<name> by.
  const registered = register(home);
  say(`Restored ${asText(vault)} from ${snap.name} as a new vault, ${name} (${got.restored} attachment file${got.restored === 1 ? "" : "s"}). The vault ${asText(vault)} was not touched.`);
  if (!snap.v2) say("  This snapshot is from before manifest version 2: it held the database only, so the vault's attachment files were not backed up in it.");
  say(`  ${name} has no git mirror, no triggers and no vault-local keys; the box's admins reach it at /vault/${name}. Share it like any vault.`);
  if (registered) say(`  It isn't in services.json yet (${registered}); the next start of Parachute registers it.`);
  // R4-P2-01: the way back to the vault's own name, when the copy is to replace it (a lost or damaged vault). Before
  // `vault rm` deletes the old folder, what it still holds (files added since the snapshot, its settings) is kept: by a
  // backup, or, when SQLite refuses its vault.db (a backup leaves it out as damaged), by a copy beside the home; a bad page the
  // cheap check can't see is named as the fallback. With no vault of that name left, the rename alone.
  const reclaim = reclaimSteps(home, vault, name);
  const live = reclaim.length > 1;
  if (!reclaim.length) say(`  Its old name, ${asText(vault)}, isn't one a vault can be given now, so it keeps the name ${name}.`);
  else say(`  To ${live ? `replace ${vault} with it and ` : ""}give it the name ${vault}: ${reclaim.map((c) => `\`${c}\``).join(", then ")}.`);
  if (live && reclaim[0] === "parachute backup now") say(`  If the backup exits 1 saying ${vault}'s vault.db is damaged (it is then not in the snapshot), copy its folder aside instead: \`${copyAside(home, vault)}\`.`);
  if (live) say(`  Keys and app connections made for ${vault} stop working when it is removed; issue new ones for it after the rename.`);
  return { restored: true, snapshot: snap.name, vault, as: name, path: join(home, "vault", "data", name), attachments_backed_up: snap.v2, attachments: { restored: got.restored }, reclaim };
}

/** The commands that give the restored copy `name` the vault's own name, replacing the vault (R4-P2-01); none for a name no vault can be given (now). */
function reclaimSteps(home: string, vault: string, name: string): string[] {
  if (!commandName(vault) || !validateVaultName(vault).ok) return [];
  const rename = `parachute vault rename ${name} ${vault} --yes`;
  const dir = join(home, "vault", "data", vault);
  if (!existsSync(dir) && !listedInServices(home, vault)) return [rename];
  const keep = existsSync(join(dir, "vault.db")) && refusedDb(join(dir, "vault.db"))
    ? copyAside(home, vault)
    : "parachute backup now";
  return [keep, `parachute vault rm ${vault} --yes`, rename];
}

/** Copy a damaged vault's folder beside the home, which a backup can't copy (it leaves a damaged vault.db out). */
const copyAside = (home: string, vault: string) =>
  `cp -a ${shellWord(join(home, "vault", "data", vault))} ${shellWord(join(dirname(home), `${vault}-damaged-${stamp()}`))}`;

/**
 * Whether SQLite refuses a database outright (SQLITE_NOTADB / SQLITE_CORRUPT on opening and reading its schema): a
 * damaged header. Cheap on purpose, no full scan of a live vault. A bad page further in shows only when the backup
 * reads it, so the restore's words say what to do then. A busy or read-only-recovery open is not damage.
 */
function refusedDb(path: string): boolean {
  try {
    const db = new Database(path, { readonly: true });
    try {
      db.query("SELECT count(*) FROM sqlite_master").get();
      return false;
    } finally {
      db.close();
    }
  } catch (err) {
    return /SQLITE_(NOTADB|CORRUPT)/.test(`${(err as { code?: string }).code ?? ""} ${err instanceof Error ? err.message : ""}`);
  }
}

/** Whether services.json still routes /vault/<vault> (the hub refuses a rename onto a name it lists). */
function listedInServices(home: string, vault: string): boolean {
  try {
    const m = JSON.parse(readFileSync(join(home, "services.json"), "utf8")) as { services?: { paths?: unknown }[] };
    return (m.services ?? []).some((svc) => Array.isArray(svc.paths) && svc.paths.includes(`/vault/${vault}`));
  } catch {
    return false;
  }
}

/** The home's vaults into services.json (the vault's own selfRegister, as `vault create` runs it): null, or why not.
 *  `made` becomes the default vault when the home has none, as a vault made by `vault create` does. */
function register(home: string, made?: string): string | null {
  return withHome(home, () => {
    try {
      // Loaded here, not at the top: the vault's config refuses to load in a test run with no PARACHUTE_HOME set.
      const { selfRegister } = require("@openparachute/vault/src/self-register.ts") as typeof import("@openparachute/vault/src/self-register.ts");
      if (made) {
        const vc = require("@openparachute/vault/src/config.ts") as typeof import("@openparachute/vault/src/config.ts");
        const config = vc.readGlobalConfig();
        if (!config.default_vault || !vc.listVaults().includes(config.default_vault)) vc.writeGlobalConfig({ ...config, default_vault: made });
      }
      const r = selfRegister({ version: vaultPkg.version, log: () => {}, warn: () => {} });
      return r.status === "registered" ? null : r.reason;
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  });
}

/** Run `fn` with the vault's config reading `home`: it takes its home from PARACHUTE_HOME, per call. */
function withHome<T>(home: string, fn: () => T): T {
  const was = process.env.PARACHUTE_HOME;
  process.env.PARACHUTE_HOME = home;
  try {
    return fn();
  } finally {
    if (was === undefined) delete process.env.PARACHUTE_HOME;
    else process.env.PARACHUTE_HOME = was;
  }
}

// ── restore: a portable export into a new vault ──────────────────────────────────────────────────────────────

const CORE_ENTRY = fileURLToPath(new URL("./parachute-core.ts", import.meta.url));

/**
 * Unpack a ustar archive (the export's own: regular files, folders, PAX and GNU long names) into `dest`. Anything else
 * (a link, a device) or a name that would leave `dest` is refused, so an archive can't write outside it.
 */
export function untar(file: string, dest: string): number {
  const fd = openSync(file, "r");
  const block = Buffer.alloc(512);
  let pos = 0;
  let files = 0;
  let longName: string | undefined;
  const read = (n: number) => {
    const b = Buffer.alloc(n);
    let got = 0;
    while (got < n) {
      const r = readSync(fd, b, got, n - got, pos + got);
      if (r <= 0) throw new RestoreError(EXIT.failed, `${file} ends mid-entry: not a whole tar archive`);
      got += r;
    }
    pos += n;
    return b;
  };
  const str = (b: Buffer, off: number, len: number) => {
    const s = b.subarray(off, off + len);
    const end = s.indexOf(0);
    return s.subarray(0, end < 0 ? len : end).toString("utf8");
  };
  try {
    for (;;) {
      if (readSync(fd, block, 0, 512, pos) < 512) break;
      pos += 512;
      if (block.every((x) => x === 0)) break;
      // The header's own checksum (the sum of its bytes, the checksum field read as spaces): a file that isn't a tar
      // archive, or a damaged one, is refused as that, never read as entries (T-700 P1-5).
      const stated = Number.parseInt(str(block, 148, 8).trim(), 8);
      // POSIX: the unsigned sum, or the signed one some older writers made (they differ on bytes >= 0x80).
      let sum = 0;
      let signed = 0;
      for (let i = 0; i < 512; i++) {
        const b = i >= 148 && i < 156 ? 0x20 : block[i]!;
        sum += b;
        signed += b >= 0x80 ? b - 0x100 : b;
      }
      if (!Number.isFinite(stated) || (stated !== sum && stated !== signed)) throw new RestoreError(EXIT.failed, `${file} is not a tar archive (or it is damaged); nothing was changed`);
      const size = Number.parseInt(str(block, 124, 12).trim() || "0", 8);
      const type = String.fromCharCode(block[156] || 0x30);
      const body = () => {
        const b = read(Math.ceil(size / 512) * 512);
        return b.subarray(0, size);
      };
      if (type === "x" || type === "L") {
        const b = body().toString("utf8");
        if (type === "L") longName = b.replace(/\0+$/, "");
        else for (const rec of b.split("\n")) {
          const m = /^\d+ path=(.*)$/.exec(rec);
          if (m) longName = m[1];
        }
        continue;
      }
      if (type === "g") {
        body();
        continue;
      }
      const prefix = str(block, 345, 155);
      const name = longName ?? (prefix ? `${prefix}/${str(block, 0, 100)}` : str(block, 0, 100));
      longName = undefined;
      const at = confineAssetPath(dest, name);
      if (!at && name.replace(/\/+$/, "") !== "" && name !== "./") throw new RestoreError(EXIT.failed, `${file}: the entry ${JSON.stringify(name)} would leave the folder it unpacks into; refused`);
      if (type === "5") {
        if (at) mkdir(at);
        continue;
      }
      if (type !== "0" && type !== "\0" && type !== "7") throw new RestoreError(EXIT.failed, `${file}: the entry ${JSON.stringify(name)} is not a file or folder (type ${JSON.stringify(type)}); refused`);
      mkdir(dirname(at!));
      writeFileSync(at!, body(), { mode: FILE_MODE });
      files++;
    }
  } finally {
    closeSync(fd);
  }
  return files;
}

/** Whether a folder has a `.parachute/vault.yaml`, one that will be refused (a link out of it, a pipe) included. */
function isExport(dir: string): boolean {
  try {
    return readExportManifest(dir) !== null;
  } catch {
    return true;
  }
}

/** The folder in `dir` that is a portable export (`.parachute/vault.yaml`): `dir` itself, or its one subfolder. */
function exportRoot(dir: string): string | null {
  if (isExport(dir)) return dir;
  const subs = readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory());
  if (subs.length === 1 && isExport(join(dir, subs[0]!.name))) return join(dir, subs[0]!.name);
  return null;
}

/**
 * Run one of the vault's own commands in a child (its own checks, its own report). Bun takes settings from a .env, and
 * programs to run from a bunfig.toml, in the folder it starts in: that may be the backup's, so neither is read (as in bin/parachute).
 */
function vaultCommand(home: string, args: string[], env: NodeJS.ProcessEnv): { code: number; stdout: string; stderr: string } {
  const r = Bun.spawnSync([process.execPath, "--no-env-file", "--config=/dev/null", CORE_ENTRY, "vault", ...args], { env: { ...env, PARACHUTE_HOME: home }, stdout: "pipe", stderr: "pipe" });
  return { code: r.exitCode ?? 1, stdout: r.stdout?.toString() ?? "", stderr: r.stderr?.toString() ?? "" };
}

/**
 * Whether a vault already on `home` holds `id` (T-1137): `{held: <vault>}` when one does, `{unread: <what>}` when one
 * can't be read to tell (a database that won't open or is missing, a link to a disk not mounted, a folder of vaults that
 * can't be listed), else null. A restore takes the
 * export's id only on null, so two vaults on one home never share an id because one of them couldn't be checked.
 */
function vaultHoldingId(home: string, id: string): { held: string } | { unread: string } | null {
  let unread: string | null = null;
  for (const rel of vaultFolders(home, (place) => (unread ??= VAULT_PARENTS.includes(place) ? `the folder ${place}` : `the vault ${asText(basename(place))}`))) {
    const folder = join(home, rel);
    const dbPath = join(folder, "vault.db");
    try {
      if (!statSync(folder).isDirectory()) continue;
    } catch {
      unread ??= `the vault ${asText(basename(rel))}`; // a link that leads nowhere now: a vault we can't see
      continue;
    }
    // what the folder holds, read for certain: a folder that can't be listed might be a vault holding the id
    let names: string[];
    try {
      names = readdirSync(folder);
    } catch {
      unread ??= `the vault ${asText(basename(rel))}`;
      continue;
    }
    if (!names.includes("vault.db")) {
      // a vault (it has its vault.yaml) whose database is missing can't be checked either; a folder with neither is
      // no vault (as the vault's own listVaults reads it) and holds no id
      if (names.includes("vault.yaml")) unread ??= `the vault ${asText(basename(rel))}`;
      continue;
    }
    try {
      const held = readDatabase(dbPath, (db) => {
        if (!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'vault_meta'").get()) return null;
        return (db.query("SELECT value FROM vault_meta WHERE key = 'vault_id'").get() as { value: string } | null)?.value ?? null;
      }, dirname(home));
      if (typeof held === "string" && held.toLowerCase() === id.toLowerCase()) return { held: basename(rel) };
    } catch {
      unread ??= `the vault ${asText(basename(rel))}`;
    }
  }
  return unread === null ? null : { unread };
}

/**
 * Whether a vault being restored beside others, from an export or a snapshot (`source`), takes back the id it was saved
 * with: no when a vault here has it, or may (vaultHoldingId), or it isn't one a vault makes. Then its links lose the
 * views of the keys that wrote them, which are the other vault's keys, and this says so. `original`: the vault's name,
 * or another's here, when what was saved has no id to look for.
 */
function takesIdBack(home: string, id: string | null, declared: boolean, source: "export" | "snapshot", say: (s: string) => void, original?: string): boolean {
  const ok = id !== null && VAULT_ID_SHAPE.test(id);
  const clash = ok ? vaultHoldingId(home, id) : null;
  if (ok && !clash) return true;
  const without = "restoring without it, so links written by a narrow key are no longer held to that key's view.";
  if (clash && "held" in clash) say(`  Note: the vault ${asText(clash.held)} on this home already has this ${source}'s vault id; ${without}`);
  else if (clash) say(`  Note: ${clash.unread} on this home couldn't be read to check that no vault here already has this ${source}'s vault id; ${without}`);
  else if (declared) say(`  Note: this ${source}'s vault id isn't one Parachute makes; ${without}`);
  else if (original) say(`  Note: the vault ${asText(original)} is on this home, and the ${source} has no vault id to tell whether it came from that one; links written by a narrow key are no longer held to that key's view.`);
  return false;
}

/**
 * What the vault's commands need to know in a staging home: the home's own choices about a new vault, and that no server
 * is to be looked for (`embedded.json`: such a home names its server itself, and this one has none). No secret is copied.
 */
function writeStagingHome(home: string, stage: string): void {
  let config = "";
  try {
    config = readFileSync(join(home, "vault", "config.yaml"), "utf8");
  } catch (e) {
    if (!gone(e)) throw e;
  }
  mkdir(join(stage, "vault"));
  const lines = config.split("\n").filter((l) => /^(default_mirror|embeddings_enabled):/.test(l));
  writeFileSync(join(stage, "vault", "config.yaml"), lines.map((l) => `${l}\n`).join(""), { mode: FILE_MODE });
  writeFileSync(join(stage, "embedded.json"), "{}\n", { mode: FILE_MODE });
}

export function restorePortable(home: string, src: string, asName: string | undefined, env: NodeJS.ProcessEnv, say: (s: string) => void = () => {}): { restored: true; from: string; as: string; import_exit: number } {
  home = real(resolve(home));
  const name = newVaultName(home, asName);
  const assets = ownAssets(home, name, env);
  const served = existsSync(home) ? servedBy(home) : [];
  if (served.length) throw new RestoreError(EXIT.held, `a Parachute server is running on this home (pid ${served.map((h) => h.pid).join(", ")}); an export is restored with it stopped. Stop it (parachute stop, or its unit), then run this again. Nothing was changed.`);
  const from = resolve(src);
  let scratch: string | undefined;
  let stage: string | undefined;
  let lock: Database | undefined;
  try {
    let dir: string | null;
    if (statSync(from).isDirectory()) dir = exportRoot(from);
    else {
      scratch = mkdtempSync(join(tmpdir(), "parachute-restore-"));
      untar(from, scratch);
      dir = exportRoot(scratch);
    }
    if (!dir) throw new RestoreError(EXIT.failed, `${from} is not a Parachute export: it has no .parachute/vault.yaml. Nothing was changed.`);
    // Its format, before the vault is made (T-700 P1-5): one this program can't read leaves nothing behind.
    // Read as the import will read it: never through a link out of the export, or from a pipe.
    let vaultYaml: string;
    try {
      vaultYaml = readExportManifest(dir) ?? "";
    } catch (e) {
      throw new RestoreError(EXIT.failed, `${from}: ${e instanceof Error ? e.message : String(e)}. Nothing was changed.`);
    }
    const fmt = readExportFormat(vaultYaml);
    if ("problem" in fmt) throw new RestoreError(EXIT.failed, `${from}: ${fmt.problem} Nothing was changed.`);
    lock = takeRestoreLock(home);
    // The checks every vault command makes on the home (data from a newer Parachute, a home rolled back, the backup when
    // a new release first opens it), made by one: what follows runs its commands on a staging home, and none on this one.
    const checked = vaultCommand(home, ["list"], env);
    if (checked.code !== 0) throw new RestoreError(EXIT.failed, `${checked.stderr.trim().slice(-500)}\nNothing was restored.`);
    // Format 4 carries vault_id so scoped link views (`link.scope` / `link_scopes`) survive a restore into a fresh
    // vault (`importPortableVault` adopts vault_id only with `--blow-away`). Skip adoption if another vault on this
    // home already holds that id so two sibling vaults never share identity or key-scoped views.
    // An id that isn't one a vault makes (a UUID) reads as none: the restore goes on without it (readExportVaultId).
    const exportedVaultId = fmt.format >= 4 ? readExportVaultId(vaultYaml) : null;
    const declaresId = fmt.format >= 4 && /^vault_id:/m.test(vaultYaml);
    say(`Importing ${from} as the new vault ${name}:`);
    const adoptVaultId = takesIdBack(home, exportedVaultId, declaresId, "export", say);
    if (adoptVaultId) say(`  The new vault takes the export's vault id back, as a restore of that vault.`);
    // The vault is made and filled in a staging home of its own, which nothing else knows of, and only then moved into
    // this one. So nothing else can write to it before it is whole, and one that fails is deleted with its staging home.
    stage = stagingFolder(home, name);
    writeStagingHome(home, stage);
    // Its files too: where the vault will read them once it is in place.
    const stageEnv = { ...env, ASSETS_DIR: join(stage, "vault", "data", name, assets) };
    const stopped = (what: string, r: { code: number; stderr: string }) =>
      new RestoreError(EXIT.failed, `${what} stopped (exit ${r.code})${r.stderr.trim() ? `: ${r.stderr.trim().slice(-500)}` : ""}. Nothing was changed.`);
    const made = vaultCommand(stage, ["create", name, "--json"], stageEnv);
    if (made.code !== 0) throw stopped(`making the vault ${name}`, made);
    // Taking the id back is the import's restore into a new vault (`--blow-away`, which wipes nothing here). The id is
    // named, so the import, which reads the export again, stops if it no longer says the id checked above.
    const importArgs = ["import", dir, "--vault", name, ...(adoptVaultId ? ["--blow-away", "--yes", "--expect-vault-id", exportedVaultId!] : [])];
    const imported = vaultCommand(stage, importArgs, stageEnv);
    // The import's own report (what it created, and every record it held or skipped, and why), line by line.
    for (const line of `${imported.stdout}${imported.stderr}`.split("\n")) {
      const shown = adoptVaultId ? line.replace(" (BLOW-AWAY)", "") : line; // the import's word for it, not this restore's
      if (shown.trim()) say(`  ${shown}`);
    }
    if (imported.code !== 0) throw stopped("the import", { code: imported.code, stderr: "" });
    const staged = join(stage, "vault", "data", name);
    const db = new Database(join(staged, "vault.db"));
    try {
      db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } finally {
      db.close();
    }
    checkDatabases(staged, ["vault.db"]);
    // Under the release lock, which every command on the home holds (but on a host-managed home): none is making, renaming or removing a vault.
    withReleaseLock(home, () => {
      stillOwn(home, name, env, assets);
      publishVault(staged, home, name);
      const problem = register(home, name);
      if (problem) say(`  It isn't in services.json yet (${problem}); the next start of Parachute registers it.`);
    }, 10_000, "another parachute command is running on this home (serve, or another); stop it or let it finish, then run this again. Nothing was changed.");
    say(`Restored ${from} as the vault ${name}.`);
    return { restored: true, from, as: name, import_exit: 0 };
  } finally {
    if (stage) rmSync(stage, { recursive: true, force: true });
    lock?.close();
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  }
}

// ── parachute restore ────────────────────────────────────────────────────────────────────────────────────────

export const RESTORE_USAGE = [
  "usage: parachute restore [--json]                         the snapshots in the backup folder",
  "       parachute restore <snapshot> [--yes] [--forget-revocations] [--json]",
  "                                                         the whole home (server stopped); the live home moves aside",
  "       parachute restore <snapshot> --vault <name> --as <new-name>   one vault, beside the live ones",
  "       parachute restore <export.tar | folder> --as <new-name>      a portable export, into a new vault",
  "",
  "<snapshot> is a name from `parachute restore` or a snapshot folder's path. Check one first: `parachute backup verify`.",
  "See docs/BACKUPS.md.",
].join("\n");

function flag(args: string[], name: string): { value?: string; missing: boolean } {
  const i = args.indexOf(name);
  if (i < 0) {
    const eq = args.find((a) => a.startsWith(`${name}=`));
    return eq ? { value: eq.slice(name.length + 1), missing: false } : { missing: false };
  }
  const v = args[i + 1];
  return v === undefined || v.startsWith("-") ? { missing: true } : { value: v, missing: false };
}

/** `parachute restore …`. Exit 0 done, 1 failed (nothing changed), 2 usage, 7 a server or command holds the home. */
export function restoreCommand(args: string[], home: string, env: NodeJS.ProcessEnv = process.env, out = console.log, err = console.error, ask: (q: string) => string | null = (q) => prompt(q)): number {
  const json = args.includes("--json");
  const yes = args.includes("--yes") || args.includes("-y");
  const forget = args.includes("--forget-revocations");
  const vault = flag(args, "--vault");
  const as = flag(args, "--as");
  const known = new Set(["--json", "--yes", "-y", "--forget-revocations", "--vault", "--as"]);
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--vault" || a === "--as") i++;
    else if (a.startsWith("--vault=") || a.startsWith("--as=")) continue;
    else if (a.startsWith("-")) {
      if (a === "--help" || a === "-h") {
        out(RESTORE_USAGE);
        return EXIT.ok;
      }
      if (!known.has(a)) {
        err(`parachute restore: unknown argument ${a}\n${RESTORE_USAGE}`);
        return EXIT.usage;
      }
    } else positional.push(a);
  }
  const say = (s: string) => (json ? err(s) : out(s));
  const fail = (e: unknown): number => {
    const code = e instanceof Exit ? e.code : EXIT.failed;
    const msg = e instanceof Error ? e.message : String(e);
    err(`parachute restore: ${msg}`);
    if (json) out(JSON.stringify({ restored: false, error: msg, exit: code }));
    return code;
  };
  if (vault.missing || as.missing) return fail(new RestoreError(EXIT.usage, `${vault.missing ? "--vault" : "--as"} needs a value\n${RESTORE_USAGE}`));
  if (positional.length > 1) return fail(new RestoreError(EXIT.usage, `one snapshot or export at a time\n${RESTORE_USAGE}`));
  const target = positional[0];
  try {
    if (target === undefined) {
      if (vault.value || as.value) throw new RestoreError(EXIT.usage, `name the snapshot (or export) to restore from\n${RESTORE_USAGE}`);
      const l = listRestorable(home, env);
      if (json) out(JSON.stringify(l, null, 1));
      else if (!l.snapshots.length) out(`No snapshots in ${l.dir}`);
      else {
        out(`Snapshots in ${l.dir}, newest first:`);
        for (const s of l.snapshots) {
          const files = s.manifest_version < 2 ? "databases only" : `${s.attachments} attachment file${s.attachments === 1 ? "" : "s"}${s.attachments_absent ? ` (${s.attachments_absent} missing from files/)` : ""}`;
          const lacks = s.lacks?.length ? `; lacks ${s.lacks.map((l) => `${asText(l.vault)} (${l.why})`).join(", ")}` : "";
          out(`  ${s.name}  ${mb(s.bytes).padStart(7)}  vaults: ${s.vaults.map((v) => asText(v)).join(", ") || "none"}; ${files}; manifest v${s.manifest_version}${s.encrypted ? "; encrypted" : ""}${s.complete ? "" : "; incomplete"}${lacks}`);
        }
      }
      return EXIT.ok;
    }
    // A portable export: a .tar file, or a folder with .parachute/vault.yaml.
    const path = resolve(target);
    const portable = existsSync(path) && !existsSync(join(path, "manifest.json")) && (statSync(path).isFile() || isExport(path));
    if (portable) {
      if (vault.value) throw new RestoreError(EXIT.usage, "--vault is for a snapshot; an export is one vault already: give it --as <new-name>");
      const r = restorePortable(home, target, as.value, env, say);
      if (json) out(JSON.stringify(r));
      return EXIT.ok;
    }
    const snap = findSnapshot(home, env, target);
    mustBeOpen(snap);
    if (vault.value || as.value) {
      if (!vault.value) throw new RestoreError(EXIT.usage, "--as goes with --vault <name> for a snapshot: which of its vaults to restore");
      const r = restoreVault(home, snap, vault.value, as.value, env, say);
      if (json) out(JSON.stringify(r));
      return EXIT.ok;
    }
    if (!yes) {
      if (!process.stdin.isTTY) throw new RestoreError(EXIT.usage, `restoring ${snap.name} replaces the whole home (the live one moves aside); add --yes to go ahead`);
      const lacks = lacking(snap.manifest as Partial<Manifest>);
      const without = lacks.length ? ` It has no copy of ${lacks.map((l) => `${asText(l.vault)} (${l.why} when it ran)`).join(", ")}.` : "";
      const answer = ask(`Put the whole home back as it was at ${snap.manifest.at ?? snap.name}? The live home moves aside and notes changed since are exported first.${without} [y/N]`);
      if (!/^y(es)?$/i.test((answer ?? "").trim())) throw new RestoreError(EXIT.usage, "not confirmed; nothing was changed");
    }
    const r = restoreHome(home, snap, { env, forget, say });
    if (json) out(JSON.stringify(r));
    else sayHomeRestored(r, out, env, home);
    return EXIT.ok;
  } catch (e) {
    return fail(e);
  }
}
