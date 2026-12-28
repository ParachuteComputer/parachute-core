// The home's backup (backup.ts, T-700 F6) on real homes in a temp folder: real SQLite files (WAL, a writer in another
// process while the backup runs), real attachment files, the real disk. Only the free-space reading is faked, to make a
// full disk. Made-up data only.
import { afterAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  armBackupSchedule,
  backupCommand,
  backupHealth,
  backupSettings,
  catchUpDue,
  EXIT_BUSY,
  keepSet,
  listSnapshots,
  nextDue,
  oldBackupArgs,
  prune,
  readLastBackup,
  runBackup,
  snapshotName,
  sweepFiles,
  recoveredName,
} from "./backup.ts";
import { type HomeRestored, sayHomeRestored, verifySnapshot, findSnapshot, listRestorable, restoreCommand, restoreVault } from "./restore.ts";
import { takeFileLock } from "./file-lock.ts";

const root = mkdtempSync(join(tmpdir(), "box-backup-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let seq = 0;

const ATTACHMENTS = `CREATE TABLE notes (id TEXT PRIMARY KEY, content TEXT);
  CREATE TABLE attachments (id TEXT PRIMARY KEY, note_id TEXT NOT NULL, path TEXT NOT NULL, mime_type TEXT NOT NULL, metadata TEXT DEFAULT '{}', created_at TEXT NOT NULL);
  CREATE TABLE schema_version (version INTEGER);
  INSERT INTO schema_version VALUES (35);`;

/** A home beside its own (default) backup folder: hub.db, one vault with notes and attachments, the config files. */
function makeHome(): { home: string; vault: string; dir: string; env: NodeJS.ProcessEnv } {
  const base = join(root, `h${++seq}`);
  const home = join(base, ".parachute");
  const vault = join(home, "vault", "data", "notes");
  mkdirSync(join(vault, "assets", "2026-12-01"), { recursive: true });
  const hub = new Database(join(home, "hub.db"));
  hub.exec("CREATE TABLE users (id TEXT, password_hash TEXT); INSERT INTO users VALUES ('u1', 'made-up-hash');");
  hub.close();
  const db = new Database(join(vault, "vault.db"));
  db.exec("PRAGMA journal_mode = WAL");
  db.exec(ATTACHMENTS);
  db.run("INSERT INTO notes VALUES ('n1', 'a made-up note')");
  const att = (id: string, path: string, meta = "{}") => db.run("INSERT INTO attachments VALUES (?, 'n1', ?, 'image/png', ?, '2026-12-01')", [id, path, meta]);
  att("a1", "2026-12-01/photo.png");
  att("a2", "2026-12-01/voice.webm", JSON.stringify({ file_released: true })); // let go after transcription
  att("a3", "2026-12-01/gone.png"); // its file is missing on disk
  att("a4", "../../../outside.txt"); // would leave the assets folder
  db.close();
  writeFileSync(join(vault, "assets", "2026-12-01", "photo.png"), "made-up image bytes");
  writeFileSync(join(vault, "vault.yaml"), "name: notes\n");
  writeFileSync(join(home, "vault", "config.yaml"), "port: 1940\n");
  writeFileSync(join(home, "vault", ".env"), "SOME_KEY=made-up\n");
  writeFileSync(join(base, "outside.txt"), "never copied");
  return { home, vault, dir: join(base, ".parachute-backups"), env: {} };
}

const day = (n: number) => new Date(Date.UTC(2026, 11, 1 + n, 10, 0, 0));

/** Every path under `dir`, with its mode. */
function modes(dir: string): { path: string; mode: number; dir: boolean }[] {
  const out: { path: string; mode: number; dir: boolean }[] = [];
  const walk = (p: string) => {
    const st = lstatSync(p);
    out.push({ path: p, mode: st.mode & 0o777, dir: st.isDirectory() });
    if (st.isDirectory()) for (const n of readdirSync(p)) walk(join(p, n));
  };
  walk(dir);
  return out;
}

describe("parachute backup: the home, databases first, files once", () => {
  test("a backup under a live writer: valid databases, manifest v2, each attachment copied once, 0700/0600, no hard links", async () => {
    const h = makeHome();
    // A writer in another process keeps committing to the vault while the backup runs (VACUUM INTO under WAL).
    // It first commits 300 rows that stay in the WAL (no checkpoint), says so, then goes on writing.
    const writer = Bun.spawn([process.execPath, "-e", `
      const { Database } = require("bun:sqlite");
      const db = new Database(process.argv[1]);
      db.exec("PRAGMA busy_timeout = 5000; PRAGMA wal_autocheckpoint = 0");
      let i = 0;
      for (; i < 300; i++) db.run("INSERT INTO notes VALUES (?, ?)", ["w" + i, "x".repeat(2000)]);
      console.log("ready");
      const end = Date.now() + 1500;
      while (Date.now() < end) db.run("INSERT INTO notes VALUES (?, ?)", ["w" + i++, "x".repeat(2000)]);
      console.log(i);
    `, join(h.vault, "vault.db")], { stdout: "pipe" });
    const lines = writer.stdout.getReader();
    let said = "";
    while (!said.includes("ready")) said += new TextDecoder().decode((await lines.read()).value);
    expect(statSync(join(h.vault, "vault.db-wal")).size).toBeGreaterThan(300 * 2000); // the rows are in the WAL only
    const r = runBackup(h.home, { now: day(0), env: h.env });
    while (!/\n\d+\n?$/.test(said)) {
      const c = await lines.read();
      if (c.done) break;
      said += new TextDecoder().decode(c.value);
    }
    expect(Number(said.trim().split("\n").pop())).toBeGreaterThan(300);
    expect(r).toMatchObject({ result: "ok", files_copied: 1, files_reused: 0, files_missing: 2, files_released: 1, snapshot: snapshotName(day(0)) });

    const snap = join(h.dir, "snapshots", r.snapshot!);
    for (const rel of ["hub.db", "vault/data/notes/vault.db"]) {
      const db = new Database(join(snap, "home", rel), { readonly: true });
      expect(db.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
      db.close();
    }
    const copy = new Database(join(snap, "home", "vault/data/notes/vault.db"), { readonly: true });
    // Every row committed before the backup began, though only in the WAL, is in the copy (a file copy would lose them).
    expect((copy.query("SELECT COUNT(*) AS n FROM notes").get() as { n: number }).n).toBeGreaterThanOrEqual(301);
    copy.close();
    for (const rel of ["vault/config.yaml", "vault/.env", "vault/data/notes/vault.yaml"]) expect(existsSync(join(snap, "home", rel))).toBe(true);
    expect(existsSync(join(snap, "home", "vault/data/notes/assets"))).toBe(false); // files live in files/, not in a snapshot

    const m = JSON.parse(readFileSync(join(snap, "manifest.json"), "utf8"));
    expect(m).toMatchObject({ version: 2, schemas: { "hub.db": null, "vault/data/notes/vault.db": 35 } });
    expect(Object.keys(m.files).sort()).toEqual(["hub.db", "vault/.env", "vault/config.yaml", "vault/data/notes/vault.db", "vault/data/notes/vault.yaml"]);
    expect(m.vaults.notes.released).toBe(1);
    expect(m.vaults.notes.missing.sort()).toEqual(["../../../outside.txt", "2026-12-01/gone.png"]);
    const kept = join(h.dir, "files", "notes", "2026-12-01", "photo.png");
    expect(readFileSync(kept, "utf8")).toBe("made-up image bytes");
    expect(m.vaults.notes.attachments["2026-12-01/photo.png"]).toEqual({ sha256: new Bun.CryptoHasher("sha256").update("made-up image bytes").digest("hex"), file: "notes/2026-12-01/photo.png" });
    expect(statSync(kept).nlink).toBe(1); // a copy (or a reflink), never a second name for the live file
    expect(statSync(kept).ino).not.toBe(statSync(join(h.vault, "assets", "2026-12-01", "photo.png")).ino);
    expect(existsSync(join(dirname(h.dir), "files"))).toBe(false);

    for (const e of modes(h.dir)) expect({ path: e.path, mode: e.mode }).toEqual({ path: e.path, mode: e.dir ? 0o700 : 0o600 });
    const last = JSON.parse(readFileSync(join(h.dir, "last-backup.json"), "utf8"));
    expect(last).toMatchObject({ result: "ok", destination: h.dir, files_missing: 2, last_ok_at: day(0).toISOString() });

    // The next night: the file is already there at its size, so it is neither copied nor hashed again.
    const before = statSync(kept);
    const index = readFileSync(join(h.dir, "files", "index.json"), "utf8");
    const r2 = runBackup(h.home, { now: day(1), env: h.env });
    expect(r2).toMatchObject({ result: "ok", files_copied: 0, files_reused: 1 });
    expect(statSync(kept).ino).toBe(before.ino);
    expect(statSync(kept).mtimeMs).toBe(before.mtimeMs);
    expect(readFileSync(join(h.dir, "files", "index.json"), "utf8")).toBe(index);
    expect(listSnapshots(h.dir)).toEqual([snapshotName(day(0)), snapshotName(day(1))]);
  });

  test("ASSETS_DIR (env or vault/.env) is where the files are read from", () => {
    const h = makeHome();
    const shared = join(dirname(h.home), "shared-assets");
    mkdirSync(join(shared, "2026-12-01"), { recursive: true });
    writeFileSync(join(shared, "2026-12-01", "photo.png"), "shared bytes");
    rmSync(join(h.vault, "assets"), { recursive: true });
    writeFileSync(join(h.home, "vault", ".env"), `ASSETS_DIR="${shared}"\n`);
    const r = runBackup(h.home, { now: day(0), env: h.env });
    expect(r.files_copied).toBe(1);
    expect(readFileSync(join(h.dir, "files", "notes", "2026-12-01", "photo.png"), "utf8")).toBe("shared bytes");
  });

  test("a full disk: the backup fails loudly, removes nothing, leaves no half snapshot; last-backup.json says failed", () => {
    const h = makeHome();
    expect(runBackup(h.home, { now: day(0), env: h.env }).result).toBe("ok");
    const r = runBackup(h.home, { now: day(1), env: h.env, freeBytes: () => 1000 });
    expect(r.result).toBe("failed");
    expect(r.error).toContain("not enough room");
    expect(listSnapshots(h.dir)).toEqual([snapshotName(day(0))]);
    expect(readdirSync(join(h.dir, "snapshots")).filter((n) => n.startsWith(".partial"))).toEqual([]);
    expect(JSON.parse(readFileSync(join(h.dir, "last-backup.json"), "utf8"))).toMatchObject({ result: "failed", last_ok_at: day(0).toISOString() });
    expect(backupHealth(h.home, h.env, day(1)).status).toBe("failed");
  });

  test("a file whose content changes gets a new copy; the older snapshot's copy is never rewritten", () => {
    const h = makeHome();
    const live = join(h.vault, "assets", "2026-12-01", "photo.png");
    runBackup(h.home, { now: day(0), env: h.env });
    writeFileSync(live, "made-up image bytes, edited"); // a new size
    const r1 = runBackup(h.home, { now: day(1), env: h.env });
    writeFileSync(live, "made-up image bytes, EDITED"); // the same size, a new mtime
    const r2 = runBackup(h.home, { now: day(2), env: h.env });
    expect([r1.files_copied, r2.files_copied]).toEqual([1, 1]);
    const sha = (t: string) => new Bun.CryptoHasher("sha256").update(t).digest("hex");
    for (const [n, text] of [[0, "made-up image bytes"], [1, "made-up image bytes, edited"], [2, "made-up image bytes, EDITED"]] as const) {
      const m = JSON.parse(readFileSync(join(h.dir, "snapshots", snapshotName(day(n)), "manifest.json"), "utf8"));
      const a = m.vaults.notes.attachments["2026-12-01/photo.png"];
      expect(a.sha256).toBe(sha(text));
      expect(readFileSync(join(h.dir, "files", a.file), "utf8")).toBe(text);
    }
  });

  test("a changed file's older copy is swept once no snapshot names it; its current copy stays", () => {
    const h = makeHome();
    const live = join(h.vault, "assets", "2026-12-01", "photo.png");
    runBackup(h.home, { now: day(0), env: h.env });
    writeFileSync(live, "made-up image bytes, edited");
    const r = runBackup(h.home, { now: day(1), env: h.env });
    const cur = JSON.parse(readFileSync(join(h.dir, "snapshots", r.snapshot!, "manifest.json"), "utf8")).vaults.notes.attachments["2026-12-01/photo.png"].file;
    expect(cur).not.toBe("notes/2026-12-01/photo.png");
    prune(h.dir, day(1), { daily: 1, weekly: 0, monthly: 0, yearly: 0 });
    expect(sweepFiles(h.home, h.dir, h.env).removed).toBe(1);
    expect(existsSync(join(h.dir, "files", "notes", "2026-12-01", "photo.png"))).toBe(false);
    expect(readFileSync(join(h.dir, "files", cur), "utf8")).toBe("made-up image bytes, edited");
  });

  test("a second backup while one holds the lock does nothing and records nothing", () => {
    const h = makeHome();
    runBackup(h.home, { now: day(0), env: h.env });
    const before = readFileSync(join(h.dir, "last-backup.json"), "utf8");
    const lock = takeFileLock(join(h.dir, ".lock"), 0);
    try {
      const r = runBackup(h.home, { now: day(1), env: h.env });
      expect(r).toMatchObject({ result: "failed", busy: true, error: expect.stringContaining("another backup") });
      expect(backupCommand(["now", "--scheduled"], h.home, h.env, () => {}, () => {})).toBe(EXIT_BUSY);
    } finally {
      lock.close();
    }
    expect(readFileSync(join(h.dir, "last-backup.json"), "utf8")).toBe(before);
    expect(listSnapshots(h.dir)).toEqual([snapshotName(day(0))]);
    expect(backupHealth(h.home, h.env, day(0)).status).toBe("same-disk");
  });

  test("the home's state beside its databases is in the snapshot; installed software, run state, logs and other databases are not", () => {
    const h = makeHome();
    const put = (rel: string, text = "made-up") => {
      mkdirSync(dirname(join(h.home, rel)), { recursive: true });
      writeFileSync(join(h.home, rel), text);
    };
    for (const rel of ["agent-grants.json", "connections.json", "services.json", "well-known/x.json", "cloudflared/config.yml", "hub/git/repo/HEAD"]) put(rel);
    for (const rel of ["core/runtime/bun", "run/serve.pid", "vault/logs/today.log", "transcription/model.bin", "hub.db-wal", "scribe.db"]) put(rel);
    const r = runBackup(h.home, { now: day(0), env: h.env });
    expect(r.result).toBe("ok");
    const snap = join(h.dir, "snapshots", r.snapshot!);
    const m = JSON.parse(readFileSync(join(snap, "manifest.json"), "utf8"));
    for (const rel of ["agent-grants.json", "connections.json", "services.json", "well-known/x.json", "cloudflared/config.yml", "hub/git/repo/HEAD", "vault/config.yaml", "vault/.env", "vault/data/notes/vault.yaml"]) {
      expect(m.files[rel], rel).toBeString();
      expect(readFileSync(join(snap, "home", rel), "utf8")).toBe(rel.startsWith("vault/") ? readFileSync(join(h.home, rel), "utf8") : "made-up");
    }
    for (const rel of ["core/runtime/bun", "run/serve.pid", "vault/logs/today.log", "transcription/model.bin", "hub.db-wal", "scribe.db", "vault/data/notes/assets/2026-12-01/photo.png"]) {
      expect(existsSync(join(snap, "home", rel)), rel).toBe(false);
    }
    expect(m.left_out).toEqual(["scribe.db"]);
  });

  test("an attachment deleted while the backup runs is recorded missing, and the backup goes on", () => {
    const h = makeHome();
    const live = join(h.vault, "assets", "2026-12-01", "photo.png");
    // Deleted between the listing and the copy: the free-space check runs between them, so it deletes the file.
    let calls = 0;
    const freeBytes = () => {
      if (++calls === 2) rmSync(live);
      return 1e12;
    };
    const r = runBackup(h.home, { now: day(0), env: h.env, freeBytes });
    expect(calls).toBe(2);
    expect(r.result, r.error).toBe("ok");
    const m = JSON.parse(readFileSync(join(h.dir, "snapshots", r.snapshot!, "manifest.json"), "utf8"));
    expect(m.vaults.notes.missing).toContain("2026-12-01/photo.png");
    expect(readdirSync(join(h.dir, "files")).filter((n) => n.startsWith("."))).toEqual([]);
  });

  test.skipIf(process.getuid?.() === 0)("a file or folder the backup can't read: the snapshot is made without it, named, and the run fails", () => {
    const h = makeHome();
    const env = join(h.home, "vault", ".env");
    const locked = join(h.home, "hub", "my state"); // a space in the name, reported whole
    const peek = join(h.home, "hub", "peek"); // can be listed, not searched
    mkdirSync(locked, { recursive: true });
    mkdirSync(peek, { recursive: true });
    writeFileSync(join(locked, "x.json"), "{}");
    writeFileSync(join(peek, "y.json"), "{}");
    writeFileSync(join(peek, "logs"), "a file named like a skipped folder: still reported");
    // Local times, so the two runs share a local day in any time zone.
    const at = (d: number, hh: number, mm = 0) => new Date(2026, 11, 1 + d, hh, mm);
    const first = runBackup(h.home, { now: at(0, 9, 55), env: h.env }); // complete, same day
    expect(first.result).toBe("ok");
    chmodSync(env, 0o000);
    chmodSync(locked, 0o000);
    chmodSync(peek, 0o400);
    let bad = "";
    try {
      const r = runBackup(h.home, { now: at(0, 10), env: h.env });
      bad = r.snapshot!;
      expect(r.result, JSON.stringify(r)).toBe("failed");
      expect(r.error).toContain("can't be read");
      expect(r.error).toContain("vault/.env");
      expect(r.last_ok_at).toBe(first.at); // the last good run, not this one
      const m = JSON.parse(readFileSync(join(h.dir, "snapshots", r.snapshot!, "manifest.json"), "utf8"));
      expect(m.unreadable).toEqual(["hub/my state/", "hub/peek/logs", "hub/peek/y.json", "vault/.env"]);
      expect(r.error).toContain("4 files or folders");
      expect(m.files["hub.db"]).toBeString(); // the rest is backed up
      expect(backupHealth(h.home, h.env, at(0, 10)).status).toBe("failed");
      // The newest complete snapshot always stays, beside the newest.
      expect(listSnapshots(h.dir)).toEqual([first.snapshot!, r.snapshot!]);
    } finally {
      chmodSync(env, 0o600);
      chmodSync(locked, 0o700);
      chmodSync(peek, 0o700);
    }
    // Fixed, and the next day backs up whole: retention is the plain policy again (day 0's newest stands for it).
    const next = runBackup(h.home, { now: at(1, 10), env: h.env });
    expect(next.result, next.error).toBe("ok");
    expect(listSnapshots(h.dir)).toEqual([bad, next.snapshot!]);
  });

  test("a database a crash left mid-write (a hot journal) is recovered and copied", () => {
    const h = makeHome();
    const db = join(h.home, "hub.db");
    const crash = Bun.spawnSync([process.execPath, "-e", `
      const { Database } = require("bun:sqlite");
      const db = new Database(process.argv[1]);
      db.exec("PRAGMA journal_mode = DELETE; PRAGMA cache_size = 1; BEGIN; INSERT INTO users SELECT 'x', randomblob(5000) FROM (WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 2000) SELECT x FROM c)");
      process.kill(process.pid, "SIGKILL");`, db]);
    expect(crash.signalCode).toBe("SIGKILL");
    expect(existsSync(`${db}-journal`)).toBe(true);
    const r = runBackup(h.home, { now: day(0), env: h.env });
    expect(r.result, r.error).toBe("ok");
    const copy = new Database(join(h.dir, "snapshots", r.snapshot!, "home", "hub.db"), { readonly: true });
    expect(copy.query("SELECT count(*) AS n FROM users").get()).toEqual({ n: 1 }); // the half write rolled back
    copy.close();
  });

  test("leftovers of a run cut short (.incoming copy, .tmp files, .partial snapshot) are removed by the next", () => {
    const h = makeHome();
    runBackup(h.home, { now: day(0), env: h.env });
    const left = [join(h.dir, "files", ".incoming-99999"), join(h.dir, "files", "index.json.99999.tmp"), join(h.dir, "last-backup.json.99999.tmp")];
    for (const f of left) writeFileSync(f, "x".repeat(1000));
    mkdirSync(join(h.dir, "snapshots", ".partial-x"));
    writeFileSync(join(h.dir, "notes.tmp"), "someone else's"); // not the backup's: stays
    mkdirSync(join(h.dir, "x.tmp"));
    expect(runBackup(h.home, { now: day(1), env: h.env }).result).toBe("ok");
    for (const f of [...left, join(h.dir, "snapshots", ".partial-x")]) expect(existsSync(f), f).toBe(false);
    expect(existsSync(join(h.dir, "notes.tmp"))).toBe(true);
  });

  test("two homes side by side get a folder each; a folder that holds another home's backups is refused", () => {
    const a = makeHome();
    const b = join(dirname(a.home), "second");
    mkdirSync(b);
    new Database(join(b, "hub.db")).close();
    expect(backupSettings(a.home, {}).dir).toBe(join(dirname(a.home), ".parachute-backups"));
    expect(backupSettings(b, {}).dir).toBe(join(dirname(a.home), "second-backups"));
    expect(runBackup(a.home, { now: day(0), env: {} }).result).toBe("ok");
    const shared = { PARACHUTE_BACKUP_DIR: a.dir };
    const r = runBackup(b, { now: day(1), env: shared });
    expect(r).toMatchObject({ result: "failed", error: expect.stringContaining("belongs to another home") });
    expect(listSnapshots(a.dir)).toEqual([snapshotName(day(0))]);
    expect(backupHealth(b, shared, day(1)).status).toBe("failed");
    expect(readLastBackup(a.home, a.dir)).toMatchObject({ result: "ok" }); // the owner's record stands
    expect(backupHealth(a.home, {}, day(0)).status).toBe("same-disk");
    // A home.json that can't be read is never taken over: it may be another home's.
    writeFileSync(join(a.dir, "home.json"), "{ broken");
    expect(runBackup(b, { now: day(2), env: shared })).toMatchObject({ result: "failed", error: expect.stringContaining("can't be read") });
    expect(readFileSync(join(a.dir, "home.json"), "utf8")).toBe("{ broken");
  });

  test("a chosen folder that doesn't exist (a disk not mounted) is never made", () => {
    const h = makeHome();
    const env = { PARACHUTE_BACKUP_DIR: join(root, `unmounted-${seq}`, "parachute") };
    const r = runBackup(h.home, { now: day(0), env });
    expect(r).toMatchObject({ result: "failed", error: expect.stringContaining("does not exist") });
    expect(existsSync(env.PARACHUTE_BACKUP_DIR)).toBe(false);
    expect(backupHealth(h.home, env, day(0)).status).toBe("failed");
  });

  test("a folder that can't be made: the failure is recorded in the home's run/ instead", () => {
    const h = makeHome();
    const blocker = join(dirname(h.home), "a-file");
    writeFileSync(blocker, "");
    const env = { PARACHUTE_BACKUP_DIR: join(blocker, "backups") };
    expect(runBackup(h.home, { now: day(0), env }).result).toBe("failed");
    expect(JSON.parse(readFileSync(join(h.home, "run", "last-backup.json"), "utf8")).result).toBe("failed");
    expect(backupHealth(h.home, env, day(0)).status).toBe("failed");
  });
});

describe("parachute backup: retention and the file sweep", () => {
  test("keeps 7 daily, 4 weekly, 12 monthly, 1 yearly (local calendar), and always the newest", () => {
    const names: string[] = [];
    for (let i = 0; i < 800; i++) names.push(snapshotName(new Date(Date.UTC(2024, 0, 1 + i, 12))));
    const keep = keepSet(names);
    const sorted = [...names].sort();
    for (const n of sorted.slice(-7)) expect(keep.has(n)).toBe(true);
    expect(keep.size).toBeLessThanOrEqual(7 + 4 + 12 + 1);
    expect(keep.size).toBeGreaterThanOrEqual(12);
    const months = new Set([...keep].map((n) => n.slice(0, 7)));
    expect(months.size).toBeGreaterThanOrEqual(12);
    expect(keepSet(["2026-12-31T12-00-00.000Z"]).size).toBe(1);
    // Three runs a day (a manual one, a catch-up) still keep seven days, the newest of each.
    const busy: string[] = [];
    for (let d = 0; d < 10; d++) for (const hour of [1, 9, 17]) busy.push(snapshotName(new Date(2026, 11, 1 + d, hour)));
    const kept = keepSet(busy, { daily: 7, weekly: 0, monthly: 0, yearly: 0 });
    expect([...kept].sort()).toEqual(busy.filter((_, i) => i % 3 === 2).slice(-7));
    expect(keepSet(["not-a-snapshot", "2026-12-31T12-00-00.000Z"])).toEqual(new Set(["2026-12-31T12-00-00.000Z"]));
  });

  test("a pruned snapshot's file goes only when no snapshot left and no live database names it; an unreadable manifest stops the sweep", () => {
    const h = makeHome();
    // Night 0 backs photo.png up; then the record drops it and a new file comes, and night 1 backs that up.
    runBackup(h.home, { now: day(0), env: h.env });
    const db = new Database(join(h.vault, "vault.db"));
    db.run("DELETE FROM attachments WHERE id = 'a1'");
    db.run("INSERT INTO attachments VALUES ('a5', 'n1', '2026-12-01/new.png', 'image/png', '{}', '2026-12-02')");
    db.close();
    writeFileSync(join(h.vault, "assets", "2026-12-01", "new.png"), "new bytes");
    runBackup(h.home, { now: day(1), env: h.env });
    const old = join(h.dir, "files", "notes", "2026-12-01", "photo.png");
    expect(existsSync(old)).toBe(true); // night 0's snapshot still names it

    // A manifest that can't be read: nothing is swept, even with night 0 gone.
    rmSync(join(h.dir, "snapshots", snapshotName(day(0))), { recursive: true });
    mkdirSync(join(h.dir, "snapshots", "2026-11-01T00-00-00.000Z"));
    writeFileSync(join(h.dir, "snapshots", "2026-11-01T00-00-00.000Z", "manifest.json"), "{ not json");
    expect(sweepFiles(h.home, h.dir, h.env)).toMatchObject({ removed: 0, skipped: expect.stringContaining("2026-11-01") });
    expect(existsSync(old)).toBe(true);

    // With every manifest readable: a file only the live vault names (no snapshot left names it) stays, and the one
    // nobody names goes.
    const liveOnly = join(h.dir, "files", "notes", "2026-12-01", "new.png");
    rmSync(join(h.dir, "snapshots", snapshotName(day(1))), { recursive: true });
    rmSync(join(h.dir, "snapshots", "2026-11-01T00-00-00.000Z"), { recursive: true });
    expect(sweepFiles(h.home, h.dir, h.env)).toEqual({ removed: 1 });
    expect(existsSync(liveOnly)).toBe(true);
    expect(existsSync(old)).toBe(false); // with every manifest readable, the file nobody names goes
    expect(Object.keys(JSON.parse(readFileSync(join(h.dir, "files", "index.json"), "utf8")))).toEqual(["notes/2026-12-01/new.png"]);
  });

  test("weeks of incomplete snapshots never age the last complete one out", () => {
    const dir = join(root, `prune-incomplete-${++seq}`);
    const make = (d: number, unreadable?: string[]) => {
      const name = snapshotName(day(d));
      mkdirSync(join(dir, "snapshots", name), { recursive: true });
      writeFileSync(join(dir, "snapshots", name, "manifest.json"), JSON.stringify({ version: 2, vaults: {}, ...(unreadable ? { unreadable } : {}) }));
      return name;
    };
    const whole = make(0);
    for (let d = 1; d <= 40; d++) make(d, ["vault/.env"]);
    prune(dir, day(40), { daily: 3, weekly: 0, monthly: 0, yearly: 0 });
    expect(listSnapshots(dir)).toEqual([whole, snapshotName(day(38)), snapshotName(day(39)), snapshotName(day(40))]);
  });

  test("prune removes what the policy drops, keeping the newest", () => {
    const dir = join(root, `prune${++seq}`);
    for (let i = 0; i < 20; i++) mkdirSync(join(dir, "snapshots", snapshotName(new Date(Date.UTC(2026, 10, 1 + i, 12)))), { recursive: true });
    mkdirSync(join(dir, "snapshots", "README"), { recursive: true }); // not a snapshot: never touched
    expect(prune(dir, new Date(), { daily: 3, weekly: 0, monthly: 0, yearly: 0 })).toBe(17);
    expect(listSnapshots(dir)).toHaveLength(3);
    expect(existsSync(join(dir, "snapshots", "README"))).toBe(true);
  });
});

describe("parachute backup: health", () => {
  test("never, same-disk, ok with a post_hook, failed when the hook fails, stale, off", () => {
    const h = makeHome();
    expect(backupHealth(h.home, h.env, day(0)).status).toBe("never");
    runBackup(h.home, { now: day(0), env: h.env });
    expect(backupHealth(h.home, h.env, day(0)).status).toBe("same-disk"); // beside the home: one disk
    const marker = join(dirname(h.home), "hook-ran");
    const withHook = { PARACHUTE_BACKUP_POST_HOOK: `echo "$1" > ${marker}` };
    expect(runBackup(h.home, { now: day(1), env: withHook }).result).toBe("ok");
    expect(readFileSync(marker, "utf8").trim()).toBe(join(h.dir, "snapshots", snapshotName(day(1))));
    expect(backupHealth(h.home, withHook, day(1)).status).toBe("ok");
    const failing = { PARACHUTE_BACKUP_POST_HOOK: "exit 3" };
    const r = runBackup(h.home, { now: day(2), env: failing });
    expect(r).toMatchObject({ result: "failed", post_hook: { exit_code: 3 } });
    expect(listSnapshots(h.dir)).toContain(snapshotName(day(2))); // the snapshot itself stays
    expect(backupHealth(h.home, failing, day(2)).status).toBe("failed");
    expect(runBackup(h.home, { now: day(3), env: withHook }).result).toBe("ok");
    expect(backupHealth(h.home, withHook, day(5)).status).toBe("ok");
    expect(backupHealth(h.home, withHook, day(6)).status).toBe("stale");
    expect(backupHealth(h.home, { ...withHook, PARACHUTE_BACKUP_SCHEDULE: "off" }, day(6)).status).toBe("off");
  });

  test("a folder on another device clears same-disk", () => {
    const h = makeHome();
    const other = ["/dev/shm", "/run/user/" + process.getuid?.()].find((p) => existsSync(p) && statSync(p).dev !== statSync(root).dev);
    if (!other) return; // no second filesystem to write to on this machine
    const env = { PARACHUTE_BACKUP_DIR: mkdtempSync(join(other, "parachute-backup-test-")) };
    try {
      expect(runBackup(h.home, { now: day(0), env }).result).toBe("ok");
      expect(backupHealth(h.home, env, day(0)).status).toBe("ok");
    } finally {
      rmSync(env.PARACHUTE_BACKUP_DIR, { recursive: true, force: true });
    }
  });

  test("a home that doesn't exist is not made, nor is its backup folder", () => {
    const home = join(root, `none${++seq}`, ".parachute");
    expect(runBackup(home, { now: day(0), env: {} })).toMatchObject({ result: "failed", error: expect.stringContaining("nothing to back up") });
    expect(existsSync(dirname(home))).toBe(false);
  });

  test("a folder inside the home, or no safe default, is refused", () => {
    const h = makeHome();
    expect(backupSettings(h.home, { PARACHUTE_BACKUP_DIR: join(h.home, "backups") }).dirProblem).toContain("inside the home");
    expect(backupSettings("/data", {}).dirProblem).toContain("top of its disk");
    const r = runBackup(h.home, { now: day(0), env: { PARACHUTE_BACKUP_DIR: join(h.home, "backups") } });
    expect(r.result).toBe("failed");
    expect(existsSync(join(h.home, "backups"))).toBe(false);
  });
});

describe("parachute backup: the schedule and the command", () => {
  test("next due time, catch-up at start, and one child per due run", async () => {
    const at = new Date(2026, 11, 11, 2, 30);
    expect(nextDue(at, "03:00")).toEqual(new Date(2026, 11, 11, 3, 0));
    expect(nextDue(new Date(2026, 11, 11, 3, 0), "03:00")).toEqual(new Date(2026, 11, 12, 3, 0));
    const h = makeHome();
    expect(catchUpDue(h.home, h.env)).toBe(true);
    let spawned = 0;
    const s = armBackupSchedule(h.home, { say: () => {}, env: h.env, spawn: () => (spawned++, { exited: Promise.resolve(0), kill() {} }) });
    await s.stop();
    expect(spawned).toBe(1);
    runBackup(h.home, { env: h.env });
    expect(catchUpDue(h.home, h.env)).toBe(false);
    const s2 = armBackupSchedule(h.home, { say: () => {}, env: h.env, spawn: () => (spawned++, { exited: Promise.resolve(0), kill() {} }) });
    expect(s2.next.getTime()).toBeGreaterThan(Date.now());
    await s2.stop();
    expect(spawned).toBe(1);
  });

  test("a scheduled child that dies before recording anything is recorded as failed", async () => {
    const h = makeHome();
    const done = Promise.withResolvers<void>();
    const s = armBackupSchedule(h.home, {
      say: () => {},
      env: h.env,
      spawn: () => ({ exited: Promise.resolve(5).finally(() => setTimeout(done.resolve, 10)), kill() {} }),
    });
    await done.promise;
    await s.stop();
    expect(backupHealth(h.home, h.env).status).toBe("failed");
    expect(readLastBackup(h.home, h.dir)?.error).toContain("exited 5");
  });

  test("a scheduled child that found another backup running records nothing", async () => {
    const h = makeHome();
    runBackup(h.home, { now: new Date(Date.now() - 3 * 86400000), env: h.env }); // due again
    const before = readFileSync(join(h.dir, "last-backup.json"), "utf8");
    const done = Promise.withResolvers<void>();
    const s = armBackupSchedule(h.home, {
      say: () => {},
      env: h.env,
      spawn: () => ({ exited: Promise.resolve(EXIT_BUSY).finally(() => setTimeout(done.resolve, 10)), kill() {} }),
    });
    await done.promise;
    await s.stop();
    expect(readFileSync(join(h.dir, "last-backup.json"), "utf8")).toBe(before);
  });

  test("schedule off|on|HH:MM writes parachute.yaml; the old vault arguments map onto the new ones", () => {
    const h = makeHome();
    const out: string[] = [];
    expect(backupCommand(["schedule", "off"], h.home, {}, (l) => out.push(l))).toBe(0);
    expect(readFileSync(join(h.home, "parachute.yaml"), "utf8")).toContain(`schedule: "off"`);
    expect(backupSettings(h.home, {}).schedule).toBe("off");
    expect(backupCommand(["schedule", "4:30"], h.home, {}, (l) => out.push(l))).toBe(0);
    expect(backupSettings(h.home, {}).schedule).toBe("04:30");
    expect(backupCommand(["schedule", "on"], h.home, {}, (l) => out.push(l))).toBe(0);
    expect(backupSettings(h.home, {}).schedule).toBe("03:00");
    expect(backupCommand(["schedule", "noon"], h.home, {}, () => {}, () => {})).toBe(2);
    expect(oldBackupArgs([])).toEqual(["now"]);
    expect(oldBackupArgs(["status"])).toEqual(["status"]);
    expect(oldBackupArgs(["--schedule", "manual"])).toEqual(["schedule", "off"]);
    expect(oldBackupArgs(["--schedule", "daily"])).toEqual(["schedule", "on"]);
    expect(oldBackupArgs(["--vault", "default", "--json"])).toEqual(["now", "--json"]); // old cron lines keep working
    expect(oldBackupArgs(["status", "--vault", "default", "--json"])).toEqual(["status", "--json"]);
    expect(oldBackupArgs(["--schedule", "weekly"])).toEqual(["schedule", "on"]);
  });
});

describe("retention never prunes the last good copy of a vault the newest snapshot lost (T-700 P0-2)", () => {
  const at = (d: number, h: number) => new Date(Date.UTC(2026, 11, 1 + d, h, 0, 0));
  const addNotes = (vault: string, n: number) => {
    const db = new Database(join(vault, "vault.db"));
    for (let i = 0; i < n; i++) db.run("INSERT INTO notes VALUES (?, 'made up')", [`m${i}`]);
    db.close();
  };

  test("vault.db deleted, then a backup the same day: the earlier snapshot is kept, verifies, and says why", () => {
    const h = makeHome();
    const good = runBackup(h.home, { now: at(0, 8), env: h.env });
    expect(good.result).toBe("ok");
    const m = JSON.parse(readFileSync(join(h.dir, "snapshots", good.snapshot!, "manifest.json"), "utf8"));
    expect(m.vaults.notes.records).toBe(1);
    rmSync(join(h.vault, "vault.db"));
    const after = runBackup(h.home, { now: at(0, 9), env: h.env }); // same day: retention keeps only this one
    expect(after.result).toBe("ok");
    expect(after.vaults_missing).toEqual(["notes"]);
    expect(listSnapshots(h.dir)).toEqual([good.snapshot!, after.snapshot!]);
    expect(after.held?.map((x) => x.snapshot)).toEqual([good.snapshot!]);
    expect(after.held![0]!.why).toContain("the vault notes is in it");
    expect(verifySnapshot(findSnapshot(h.home, h.env, good.snapshot!)).ok).toBe(true);
    // And the command says so.
    const errs: string[] = [];
    backupCommand(["now"], h.home, { ...h.env }, () => {}, (l) => errs.push(l));
    expect(errs.join("\n")).toContain("vault/data/notes/vault.db is missing");
  });

  test("a sharp shrink (half or more, at least 5 lost) keeps the earlier snapshot; a small one doesn't", () => {
    const h = makeHome();
    addNotes(h.vault, 9); // 10 records
    const ten = runBackup(h.home, { now: at(0, 8), env: h.env });
    const db = new Database(join(h.vault, "vault.db"));
    db.run("DELETE FROM notes WHERE id IN ('m0', 'm1')"); // 8: a small loss
    db.close();
    const eight = runBackup(h.home, { now: at(0, 9), env: h.env });
    expect(eight.held).toBeUndefined();
    expect(listSnapshots(h.dir)).toEqual([eight.snapshot!]); // the earlier one of the day went, as retention says
    const db2 = new Database(join(h.vault, "vault.db"));
    db2.run("DELETE FROM notes WHERE id IN ('m2', 'm3', 'm4', 'm5')"); // 4 of 8: lost half, but only 4
    db2.close();
    const four = runBackup(h.home, { now: at(0, 10), env: h.env });
    expect(four.held).toBeUndefined();
    const db3 = new Database(join(h.vault, "vault.db"));
    db3.run("DELETE FROM notes"); // 0: every record gone
    db3.close();
    const none = runBackup(h.home, { now: at(0, 11), env: h.env });
    expect(none.held?.map((x) => x.snapshot)).toEqual([four.snapshot!]);
    expect(none.held![0]!.why).toContain("is in it (4 records), and has 0");
    expect(ten.snapshot).toBeDefined();
  });

  test("a vault lost over several backups keeps its newest copy and its fullest one", () => {
    const h = makeHome();
    addNotes(h.vault, 99); // 100 records
    const full = runBackup(h.home, { now: at(0, 8), env: h.env });
    const db = new Database(join(h.vault, "vault.db"));
    db.run("DELETE FROM notes WHERE id NOT IN (SELECT id FROM notes ORDER BY id LIMIT 40)"); // 40: a sharp loss
    db.close();
    const partial = runBackup(h.home, { now: at(0, 9), env: h.env });
    const db2 = new Database(join(h.vault, "vault.db"));
    db2.run("DELETE FROM notes"); // 0
    db2.close();
    const last = runBackup(h.home, { now: at(0, 10), env: h.env });
    expect(last.held?.map((x) => x.snapshot).sort()).toEqual([full.snapshot!, partial.snapshot!]);
    expect(listSnapshots(h.dir)).toEqual([full.snapshot!, partial.snapshot!, last.snapshot!]);
  });

  test("a copy as empty as the newest is not held as the latest work", () => {
    const h = makeHome();
    addNotes(h.vault, 9); // 10 records
    const full = runBackup(h.home, { now: at(0, 8), env: h.env });
    const db = new Database(join(h.vault, "vault.db"));
    db.run("DELETE FROM notes"); // 0
    db.close();
    runBackup(h.home, { now: at(1, 8), env: h.env });
    runBackup(h.home, { now: at(2, 8), env: h.env });
    const held: { snapshot: string; why: string }[] = [];
    prune(h.dir, at(2, 8), { daily: 1, weekly: 0, monthly: 0, yearly: 0 }, held);
    expect(held.map((x) => x.snapshot)).toEqual([full.snapshot!]);
    expect(listSnapshots(h.dir)).toEqual([full.snapshot!, snapshotName(at(2, 8))]);
  });

  test("work added between the fullest copy and the loss is kept too", () => {
    const h = makeHome();
    addNotes(h.vault, 99); // 100 records
    const full = runBackup(h.home, { now: at(0, 8), env: h.env });
    const db = new Database(join(h.vault, "vault.db"));
    db.run("DELETE FROM notes WHERE id NOT IN (SELECT id FROM notes ORDER BY id LIMIT 40)"); // 40
    for (let i = 0; i < 20; i++) db.run("INSERT INTO notes VALUES (?, 'made up, new')", [`new${i}`]); // 60: 20 new ones
    db.close();
    const newer = runBackup(h.home, { now: at(1, 8), env: h.env });
    const db2 = new Database(join(h.vault, "vault.db"));
    db2.run("DELETE FROM notes WHERE id LIKE 'new%'"); // 40: the 20 new ones are only in the day-1 snapshot
    db2.close();
    runBackup(h.home, { now: at(2, 8), env: h.env });
    runBackup(h.home, { now: at(3, 8), env: h.env }); // one more backup after the loss: day 2 is as small as the newest
    const held: { snapshot: string; why: string }[] = [];
    prune(h.dir, at(3, 8), { daily: 1, weekly: 0, monthly: 0, yearly: 0 }, held);
    expect(held.map((x) => x.snapshot).sort()).toEqual([full.snapshot!, newer.snapshot!]);
    expect(held.find((x) => x.snapshot === newer.snapshot)!.why).toContain("(60 records)");
    expect(listSnapshots(h.dir)).toEqual([full.snapshot!, newer.snapshot!, snapshotName(at(3, 8))]);
  });

  test("a newest copy that can't be read keeps the last readable one", () => {
    const h = makeHome();
    const good = runBackup(h.home, { now: at(0, 8), env: h.env });
    const bad = runBackup(h.home, { now: at(1, 8), env: h.env }).snapshot!;
    // Damage the newest snapshot's copy: no count in its manifest, and a vault.db that isn't a database.
    const mPath = join(h.dir, "snapshots", bad, "manifest.json");
    const m = JSON.parse(readFileSync(mPath, "utf8"));
    delete m.vaults.notes.records;
    writeFileSync(mPath, JSON.stringify(m));
    const db = join(h.dir, "snapshots", bad, "home", "vault", "data", "notes", "vault.db");
    rmSync(db);
    writeFileSync(db, "not a database, made up");
    const held: { snapshot: string; why: string }[] = [];
    prune(h.dir, at(1, 8), { daily: 1, weekly: 0, monthly: 0, yearly: 0 }, held);
    expect(held.map((x) => x.snapshot)).toEqual([good.snapshot!]);
    expect(held[0]!.why).toContain("can't be read");
  });

  test("a copy that can't be read, newer than the last readable one, is held too", () => {
    const h = makeHome();
    addNotes(h.vault, 9); // 10 records
    const good = runBackup(h.home, { now: at(0, 8), env: h.env });
    const mid = runBackup(h.home, { now: at(1, 8), env: h.env }).snapshot!;
    const mPath = join(h.dir, "snapshots", mid, "manifest.json");
    const m = JSON.parse(readFileSync(mPath, "utf8"));
    delete m.vaults.notes.records;
    writeFileSync(mPath, JSON.stringify(m));
    const db = join(h.dir, "snapshots", mid, "home", "vault", "data", "notes", "vault.db");
    rmSync(db);
    writeFileSync(db, "not a database, made up");
    rmSync(join(h.vault, "vault.db"));
    runBackup(h.home, { now: at(2, 8), env: h.env });
    const held: { snapshot: string; why: string }[] = [];
    prune(h.dir, at(2, 8), { daily: 1, weekly: 0, monthly: 0, yearly: 0 }, held);
    expect(held.map((x) => x.snapshot).sort()).toEqual([good.snapshot!, mid]);
  });

  test("on the first backup after the loss, the copy just before it is the latest work", () => {
    const h = makeHome();
    addNotes(h.vault, 99); // 100 records
    const full = runBackup(h.home, { now: at(0, 8), env: h.env });
    const db = new Database(join(h.vault, "vault.db"));
    db.run("DELETE FROM notes WHERE id NOT IN (SELECT id FROM notes ORDER BY id LIMIT 60)"); // 60
    db.close();
    const newer = runBackup(h.home, { now: at(1, 8), env: h.env });
    const db2 = new Database(join(h.vault, "vault.db"));
    db2.run("DELETE FROM notes"); // 0
    db2.close();
    runBackup(h.home, { now: at(2, 8), env: h.env });
    const held: { snapshot: string; why: string }[] = [];
    prune(h.dir, at(2, 8), { daily: 1, weekly: 0, monthly: 0, yearly: 0 }, held);
    expect(held.map((x) => x.snapshot).sort()).toEqual([full.snapshot!, newer.snapshot!]);
  });

  test("a vault gone from the home entirely (its folder too) is kept 30 days, then lets go", () => {
    const h = makeHome();
    const last = runBackup(h.home, { now: at(0, 8), env: h.env });
    rmSync(h.vault, { recursive: true }); // `vault remove`, or a folder deleted by mistake: the same on disk
    const after = runBackup(h.home, { now: at(0, 9), env: h.env });
    expect(after.vaults_missing).toBeUndefined(); // no vault.yaml: not registered any more
    expect(after.held?.map((x) => x.snapshot)).toEqual([last.snapshot!]);
    expect(after.held![0]!.why).toContain("gone from the home");
    const held: { snapshot: string; why: string }[] = [];
    runBackup(h.home, { now: at(31, 9), env: h.env });
    prune(h.dir, at(31, 9), { daily: 1, weekly: 0, monthly: 0, yearly: 0 }, held);
    expect(held).toEqual([]);
    expect(listSnapshots(h.dir)).toEqual([snapshotName(at(31, 9))]);
  });

  test("a vault missing its data for weeks, then removed: its good copy is still kept, counted from the removal", () => {
    const h = makeHome();
    const good = runBackup(h.home, { now: at(0, 8), env: h.env });
    rmSync(join(h.vault, "vault.db"));
    for (let d = 1; d <= 40; d++) runBackup(h.home, { now: at(d, 8), env: h.env }); // DATA MISSING all along: held
    rmSync(h.vault, { recursive: true }); // then the folder goes too
    const after = runBackup(h.home, { now: at(41, 8), env: h.env });
    expect(after.held?.map((x) => x.snapshot)).toContain(good.snapshot!);
    expect(listSnapshots(h.dir)).toContain(good.snapshot!);
    // Daily backups go on. Retention prunes the snapshots in between, but the 30 days still count from day 41.
    for (let d = 42; d <= 70; d++) runBackup(h.home, { now: at(d, 8), env: h.env });
    expect(listSnapshots(h.dir)).toContain(good.snapshot!);
    const done = runBackup(h.home, { now: at(72, 8), env: h.env });
    expect(done.held).toBeUndefined();
    expect(listSnapshots(h.dir)).not.toContain(good.snapshot!);
  });

  test("a vault removed while backups were off is still held 30 days from the first backup that found it gone", () => {
    const h = makeHome();
    const good = runBackup(h.home, { now: at(0, 8), env: h.env });
    rmSync(h.vault, { recursive: true });
    runBackup(h.home, { now: at(35, 8), env: h.env }); // the box was off for five weeks
    const held: { snapshot: string; why: string }[] = [];
    prune(h.dir, at(35, 8), { daily: 1, weekly: 0, monthly: 0, yearly: 0 }, held); // a policy that keeps only today
    expect(held.map((x) => x.snapshot)).toEqual([good.snapshot!]);
    expect(held[0]!.why).toContain("30 days after it was found gone");
    expect(listSnapshots(h.dir)).toEqual([good.snapshot!, snapshotName(at(35, 8))]);
  });

  test("days of backups without the vault keep one good copy, not every snapshot", () => {
    const h = makeHome();
    const good = runBackup(h.home, { now: at(0, 8), env: h.env });
    rmSync(join(h.vault, "vault.db"));
    for (let d = 1; d <= 6; d++) runBackup(h.home, { now: at(d, 8), env: h.env });
    const held: { snapshot: string; why: string }[] = [];
    prune(h.dir, at(6, 8), { daily: 2, weekly: 0, monthly: 0, yearly: 0 }, held);
    expect(listSnapshots(h.dir)).toEqual([good.snapshot!, snapshotName(at(5, 8)), snapshotName(at(6, 8))]);
    expect(held.map((x) => x.snapshot)).toEqual([good.snapshot!]);
  });

  test("a damaged vault.db beside a healthy vault: the backup completes for the healthy one, degraded, and keeps the damaged one's last good copy", () => {
    const h = makeHome();
    // A second vault, "work", with records and an attachment of its own.
    const work = join(h.home, "vault", "data", "work");
    mkdirSync(join(work, "assets", "2026-12-01"), { recursive: true });
    const wdb = new Database(join(work, "vault.db"));
    wdb.exec(ATTACHMENTS);
    for (let i = 0; i < 300; i++) wdb.run("INSERT INTO notes VALUES (?, ?)", [`w${i}`, "made-up work note ".repeat(20)]);
    wdb.run("INSERT INTO attachments VALUES ('wa1', 'w1', '2026-12-01/plan.pdf', 'application/pdf', '{}', '2026-12-01')");
    wdb.close();
    writeFileSync(join(work, "assets", "2026-12-01", "plan.pdf"), "made-up pdf bytes");
    writeFileSync(join(work, "vault.yaml"), "name: work\n");
    const withHook = { ...h.env, PARACHUTE_BACKUP_POST_HOOK: "true" };
    const good = runBackup(h.home, { now: at(0, 8), env: withHook });
    expect(good.result).toBe("ok");

    // The first 8 KiB of work's vault.db overwritten: SQLite can't open it.
    const fd = require("node:fs").openSync(join(work, "vault.db"), "r+");
    require("node:fs").writeSync(fd, Buffer.alloc(8192, 0x5a), 0, 8192, 0);
    require("node:fs").closeSync(fd);
    const damagedBytes = readFileSync(join(work, "vault.db"));

    // A new note in the healthy vault, so the snapshot is of it as it stands now.
    addNotes(h.vault, 2);
    const after = runBackup(h.home, { now: at(0, 9), env: withHook }); // same day: retention alone keeps only this one
    expect(after.error).toBeUndefined();
    expect(after.result).toBe("ok");
    expect(after.vaults_damaged).toEqual(["work"]);
    expect(after.vaults_missing).toBeUndefined();
    expect(after.sweep_skipped).toContain("work");
    expect(after.swept).toBe(0);
    // The earlier snapshot holding a good copy of work is held, and still verifies.
    expect(listSnapshots(h.dir)).toEqual([good.snapshot!, after.snapshot!]);
    expect(after.held?.map((x) => x.snapshot)).toEqual([good.snapshot!]);
    expect(after.held![0]!.why).toContain("the vault work is in it");
    expect(after.held![0]!.why).toContain("damaged");
    expect(verifySnapshot(findSnapshot(h.home, withHook, good.snapshot!)).ok).toBe(true);
    // The work vault's attachment copy, named only by the held snapshot, is still in files/.
    expect(existsSync(join(h.dir, "files", "work", "2026-12-01", "plan.pdf"))).toBe(true);
    // The new snapshot: the healthy vault and hub.db, no copy of the damaged database; it verifies and restores.
    const m = JSON.parse(readFileSync(join(h.dir, "snapshots", after.snapshot!, "manifest.json"), "utf8"));
    expect(m.vaults_damaged).toEqual(["work"]);
    expect(Object.keys(m.vaults)).toEqual(["notes"]);
    expect(m.vaults.notes.records).toBe(3);
    expect(m.files["hub.db"]).toBeString();
    expect(m.files["vault/data/work/vault.db"]).toBeUndefined();
    expect(m.left_out ?? []).not.toContain("vault/data/work/vault.db");
    const snap = findSnapshot(h.home, withHook, after.snapshot!);
    expect(verifySnapshot(snap).ok).toBe(true);
    const r = restoreVault(h.home, snap, "notes", "notes-recovered", withHook);
    expect(r.restored).toBe(true);
    const back = new Database(join(h.home, "vault", "data", "notes-recovered", "vault.db"), { readonly: true });
    expect((back.query("SELECT count(*) AS n FROM notes").get() as { n: number }).n).toBe(3);
    back.close();
    // The damaged file itself was never touched (read-only), nor replaced by an empty database.
    expect(readFileSync(join(work, "vault.db")).equals(damagedBytes)).toBe(true);
    expect(readLastBackup(h.home, h.dir)?.vaults_damaged).toEqual(["work"]);

    // And `backup now` (at the real time, so the status after it is fresh) warns about it.
    const errs: string[] = [];
    // Exit 1: the snapshot is made and recorded ok, but lacks a vault (`backup now && vault rm` must stop).
    expect(backupCommand(["now"], h.home, withHook, () => {}, (l) => errs.push(l))).toBe(1);
    expect(errs.join("\n")).toContain("vault/data/work/vault.db is damaged");
    expect(errs.join("\n")).toContain("somewhere safe");
    expect(readLastBackup(h.home, h.dir)?.result).toBe("ok");
    // Status: degraded, naming the vault and the restore; exit 1.
    const outLines: string[] = [];
    expect(backupCommand(["status", "--json"], h.home, withHook, (l) => outLines.push(l))).toBe(1);
    const st = JSON.parse(outLines.join("\n"));
    expect(st.status).toBe("degraded");
    expect(st.vaults_damaged).toEqual(["work"]);
    expect(st.warnings.join("\n")).toContain("vault work");
    expect(st.warnings.join("\n")).toContain("parachute restore");

    // `parachute restore` lists what each snapshot lacks (a whole-home restore of one warns from the same list).
    const listed = listRestorable(h.home, withHook).snapshots;
    expect(listed.find((x) => x.name === after.snapshot)?.lacks).toEqual([{ vault: "work", why: "damaged" }]);
    expect(listed.find((x) => x.name === good.snapshot)?.lacks).toBeUndefined();
    const listOut: string[] = [];
    expect(restoreCommand([], h.home, withHook, (l) => listOut.push(l), () => {})).toBe(0);
    expect(listOut.join("\n")).toContain("lacks work (damaged)");

    // Named until a backup reads it again: put right (a database SQLite reads in its place), the next backup clears it.
    appendFileSync(join(work, "vault.db"), "more");
    const st1: string[] = [];
    backupCommand(["status", "--json"], h.home, withHook, (l) => st1.push(l));
    expect(JSON.parse(st1.join("\n")).vaults_damaged).toEqual(["work"]);
    expect(JSON.parse(st1.join("\n")).warnings.join("\n")).toContain("until the next backup reads the vault again");
    new Database(join(work, "good.db")).exec("CREATE TABLE notes (id TEXT)");
    renameSync(join(work, "good.db"), join(work, "vault.db"));
    expect(backupCommand(["now", "--json"], h.home, withHook, () => {}, () => {})).toBe(0);
    const st2: string[] = [];
    backupCommand(["status", "--json"], h.home, withHook, (l) => st2.push(l));
    expect(JSON.parse(st2.join("\n")).vaults_damaged).toBeUndefined();
  }, 60_000); // the restore registers the copy through a child process

  test("a lost vault: status and `backup now` suggest a one-vault restore only where it wouldn't be refused", () => {
    const h = makeHome();
    const shared = join(dirname(h.home), "shared");
    runBackup(h.home, { env: h.env });
    renameSync(join(h.vault, "vault.db"), join(dirname(h.home), "lost.db"));
    const said = (env: NodeJS.ProcessEnv) => ["now", "status"].map((verb) => {
      const lines: string[] = [];
      expect(backupCommand([verb], h.home, env, (s) => lines.push(s), (s) => lines.push(s))).toBe(verb === "now" ? 0 : 1);
      return lines.join("\n");
    });
    for (const text of said({})) expect(text).toContain("`parachute restore <snapshot> --vault notes --as notes-recovered`");
    const refused = () => {
      writeFileSync(join(h.home, "vault", ".env"), `ASSETS_DIR=${shared}\n`);
      return said({});
    };
    for (const text of [...said({ ASSETS_DIR: shared }), ...refused()]) {
      expect(text).toContain("vault/data/notes/vault.db is missing");
      expect(text).not.toContain("`parachute restore <snapshot> --vault");
      expect(text).toContain(`PARACHUTE_HOME=<a new folder> parachute restore ${h.dir}/snapshots/<snapshot> --vault notes --as notes-recovered`);
    }
    // A name it says to restore as is one a vault can have, and free.
    const long = "a-made-up-name-of-32-characters-";
    expect(recoveredName(h.home, long)).toBe("a-made-up-name-of-32-c-recovered");
    mkdirSync(join(h.home, "vault", "data", "notes-recovered"));
    expect(recoveredName(h.home, "notes")).toBe("notes-recovered-2");
    rmdirSync(join(h.home, "vault", "data", "notes-recovered"));
    // A home that is a link: the backups are beside the link, not where it leads.
    const link = join(dirname(h.home), "linked", ".parachute");
    mkdirSync(dirname(link));
    symlinkSync(h.home, link);
    const told: string[] = [];
    sayHomeRestored({ home: h.home, snapshot: "s", lacks: [{ vault: "notes", why: "missing" }] } as unknown as HomeRestored, (s) => told.push(s), { ASSETS_DIR: shared }, link);
    expect(told.join("\n")).toContain(`parachute restore ${dirname(link)}/.parachute-backups/snapshots/<snapshot>`);
    // What it says instead works: with only vault/.env naming the folder, the whole home needs it said.
    for (const text of refused()) expect(text).toContain(`(\`ASSETS_DIR=${shared} parachute restore <snapshot>\`, with Parachute stopped)`);
    for (const text of said({ ASSETS_DIR: shared })) expect(text).toContain("(`parachute restore <snapshot>`, with Parachute stopped)");
    const snap = findSnapshot(h.home, {}, join(h.dir, "snapshots", listSnapshots(h.dir)[0]!));
    const apart = join(dirname(h.home), "apart", ".parachute");
    restoreVault(apart, snap, "notes", "notes-recovered", {});
    expect(existsSync(join(apart, "vault", "data", "notes-recovered", "vault.db"))).toBe(true);
  }, 60_000);

  test("a damaged hub.db, or every vault damaged, still fails the backup loudly", () => {
    const h = makeHome();
    const smash = (p: string) => writeFileSync(p, Buffer.alloc(16384, 0x5a));
    smash(join(h.vault, "vault.db"));
    rmSync(join(h.vault, "vault.db-wal"), { force: true });
    const r = runBackup(h.home, { now: at(0, 8), env: h.env });
    expect(r.result).toBe("failed");
    expect(r.error).toContain("notes");
    expect(listSnapshots(h.dir)).toEqual([]);
    const h2 = makeHome();
    smash(join(h2.home, "hub.db"));
    const r2 = runBackup(h2.home, { now: at(0, 8), env: h2.env });
    expect(r2.result).toBe("failed");
    expect(r2.error).toContain("hub.db");
  });

  test("R2-P2-08: backup status warns and degrades when a vault's vault.db is missing in the newest manifest or live", () => {
    const h = makeHome();
    const withHook = { ...h.env, PARACHUTE_BACKUP_POST_HOOK: "true" };
    // Healthy baseline: backup status is ok, exit 0, no missing vaults.
    expect(runBackup(h.home, { now: new Date(), env: withHook }).result).toBe("ok");
    const okOut: string[] = [];
    expect(backupCommand(["status"], h.home, withHook, (l) => okOut.push(l))).toBe(0);
    expect(okOut.join("\n")).toContain("backup: ok:");
    expect(okOut.join("\n")).not.toContain("WARNING");

    // Delete vault.db and run a backup so the newest manifest records vaults_missing: ["notes"].
    rmSync(join(h.vault, "vault.db"));
    const after = runBackup(h.home, { now: new Date(Date.now() + 1000), env: withHook });
    expect(after.result).toBe("ok");
    expect(after.vaults_missing).toEqual(["notes"]);

    // Human output: warns loudly naming the missing vault and returns non-zero (1).
    const humanOut: string[] = [];
    const humanCode = backupCommand(["status"], h.home, withHook, (l) => humanOut.push(l));
    expect(humanCode).toBe(1);
    const humanText = humanOut.join("\n");
    expect(humanText).toContain("degraded");
    expect(humanText).toContain("notes");
    expect(humanText).toMatch(/WARNING/i);
    expect(humanText).toContain("the newest snapshot has no copy of it");

    // JSON output: includes degraded status, vaults_missing, and warnings, and returns non-zero (1).
    const jsonOut: string[] = [];
    const jsonCode = backupCommand(["status", "--json"], h.home, withHook, (l) => jsonOut.push(l));
    expect(jsonCode).toBe(1);
    const parsed = JSON.parse(jsonOut.join("\n"));
    expect(parsed.status).toBe("degraded");
    expect(parsed.vaults_missing).toEqual(["notes"]);
    expect(Array.isArray(parsed.warnings)).toBe(true);
    expect(parsed.warnings.join("\n")).toContain("notes");

    // Once the vault is back, status is no longer degraded, though the newest snapshot still lacks it.
    writeFileSync(join(h.vault, "vault.db"), "");
    const backOut: string[] = [];
    expect(backupCommand(["status"], h.home, withHook, (l) => backOut.push(l))).toBe(0);
    expect(backOut.join("\n")).not.toContain("WARNING");
  });
});
