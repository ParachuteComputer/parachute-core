// Encrypted backups (`backup.encrypt_to`, backup-age.ts) on real homes, with the real `age`: what lands in the backup
// folder holds nothing readable, and what its key opens is the backup. CI installs age; without it the runs that need it
// are skipped here, and fail there. Made-up data and keys made for the run.
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { backupCommand, backupHealth, backupSettings, listSnapshots, prune, runBackup, SEALED_INDEX, snapshotName, sweepFiles } from "./backup.ts";
import { recipientProblem } from "./backup-age.ts";
import { checkValue } from "./parachute-yaml.ts";
import { findSnapshot, listRestorable, restoreCommand, verifySnapshot } from "./restore.ts";

setDefaultTimeout(60_000); // each run starts age and tar several times
const root = mkdtempSync(join(tmpdir(), "backup-age-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const age = Bun.which("age");
if (!age && process.env.CI) throw new Error("CI must have age (contracts.yml installs it): these tests prove a backup can be opened again");
const withAge = test.skipIf(!age);

/** A key pair made for this run: its file, and its public key. */
function key(name: string): { file: string; to: string } {
  const file = join(root, `${name}.txt`);
  Bun.spawnSync(["age-keygen", "-o", file]);
  return { file, to: Bun.spawnSync(["age-keygen", "-y", file]).stdout.toString().trim() };
}
const mine = age ? key("mine") : { file: "", to: "" };
/** A real X25519 public key nobody here holds the private half of (age-keygen's own help text). */
const PUBLIC = "age1lvyvwawkr0mcnnnncaghunadrqkmuf9e6507x9y920xxpp866cnql7dp2z";

let seq = 0;
const SECRETS = ["the made-up secret note", "made-up-hash", "made-up image bytes", "SOME_KEY=made-up", "photo of the letter"];
function makeHome(): { home: string; dir: string; photo: string } {
  const base = join(root, `h${++seq}`);
  const home = join(base, ".parachute");
  const vault = join(home, "vault", "data", "notes");
  mkdirSync(join(vault, "assets", "d"), { recursive: true });
  const hub = new Database(join(home, "hub.db"));
  hub.exec("CREATE TABLE users (id TEXT, password_hash TEXT); INSERT INTO users VALUES ('u1', 'made-up-hash');");
  hub.close();
  const db = new Database(join(vault, "vault.db"));
  db.exec(`CREATE TABLE notes (id TEXT PRIMARY KEY, content TEXT);
    CREATE TABLE attachments (id TEXT PRIMARY KEY, note_id TEXT, path TEXT NOT NULL, mime_type TEXT, metadata TEXT DEFAULT '{}', created_at TEXT);
    CREATE TABLE schema_version (version INTEGER); INSERT INTO schema_version VALUES (35);
    INSERT INTO notes VALUES ('n1', 'the made-up secret note');
    INSERT INTO attachments (id, note_id, path) VALUES ('a1', 'n1', 'd/photo of the letter.png');`);
  db.close();
  const photo = join(vault, "assets", "d", "photo of the letter.png");
  writeFileSync(photo, "made-up image bytes");
  writeFileSync(join(vault, "vault.yaml"), "name: notes\n");
  writeFileSync(join(home, "vault", ".env"), "SOME_KEY=made-up\n");
  return { home, dir: join(base, ".parachute-backups"), photo };
}
const day = (n: number) => new Date(Date.UTC(2026, 11, 1 + n, 10));
const yaml = (home: string, text: string) => writeFileSync(join(home, "parachute.yaml"), text);

/** Every file under `dir`, relative. */
function files(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return (readdirSync(dir, { recursive: true }) as string[]).filter((f) => statSync(join(dir, f)).isFile()).sort();
}
/** The secrets that can be read in a folder: in a file's bytes or in its name. */
const readable = (dir: string) => SECRETS.filter((s) => files(dir).some((f) => f.includes(s) || readFileSync(join(dir, f)).includes(s)));
const stages = (home: string) => (existsSync(join(home, "run")) ? readdirSync(join(home, "run")).filter((n) => n.includes("stage")) : []);
function run(args: string[], home: string, env: NodeJS.ProcessEnv = {}, cmd: typeof backupCommand = backupCommand) {
  const lines: string[] = [];
  const say = (l: string) => void lines.push(l);
  return { code: cmd(args, home, { PATH: process.env.PATH, ...env }, say as typeof console.log, say as typeof console.error), said: lines.join("\n") };
}

describe("encryption asked for that can't be done never becomes a plain backup", () => {
  test.each([
    ["a mistyped key", `backup:\n  encrypt_to: ${PUBLIC.slice(0, -1)}q\n`],
    ["no key", "backup:\n  encrypt_to:\n"],
    ["two keys", `backup:\n  encrypt_to: [${PUBLIC}, ${PUBLIC}]\n`],
    ["a misspelt setting", `backup:\n  encrypt-to: ${PUBLIC}\n`],
    ["the setting under another block", `backup:\n  schedule: \"04:30\"\nserver:\n  encrypt_to: ${PUBLIC}\n`],
    ["a misspelt block", `backups:\n  encrypt_to: ${PUBLIC}\n`],
    ["a misspelt setting in a file broken by it", `backup:\n\tencypt_to: ${PUBLIC}\n`],
    ["the key under some other name", `# encrypt_to\nbackup:\n  age_recipient: ${PUBLIC}\n`],
    ["a file broken elsewhere", `backup:\n  encrypt_to: ${PUBLIC}\n\tdir: /x\n`],
  ])("%s: the run fails and writes nothing; status says failed", (_what, text) => {
    const h = makeHome();
    yaml(h.home, text);
    const r = runBackup(h.home, { now: day(0), env: {} });
    expect(r.result).toBe("failed");
    expect(r.error).toMatch(/encrypt/);
    expect(files(h.dir)).toEqual([]);
    expect(backupHealth(h.home, {}, day(0))).toMatchObject({ status: "failed", detail: expect.stringContaining("encrypt") });
  });

  test.each([
    ["misspelt", { PARACHUTE_BACKUP_ENCRYPTTO: PUBLIC }],
    ["under another name", { PARACHUTE_BACKUP_AGE_RECIPIENT: PUBLIC }],
    ["left empty", { PARACHUTE_BACKUP_ENCRYPT_TO: "" }],
  ])("the variable %s: the run fails and writes nothing", (_what, env) => {
    const h = makeHome();
    expect(runBackup(h.home, { now: day(0), env })).toMatchObject({ result: "failed", error: expect.stringContaining("PARACHUTE_BACKUP_ENCRYPT_TO") });
    expect(files(h.dir)).toEqual([]);
  });

  test("a vault named after encryption asks for none", () => {
    const h = makeHome();
    yaml(h.home, "vaults:\n  encrypted:\n    description: made up\n");
    expect(runBackup(h.home, { now: day(0), env: {} }).result).toBe("ok");
  });

  test("no age program: the run fails, says so, and writes nothing", () => {
    const h = makeHome();
    const r = runBackup(h.home, { now: day(0), env: { PARACHUTE_BACKUP_ENCRYPT_TO: PUBLIC }, findAge: () => null });
    expect(r.result).toBe("failed");
    expect(r.error).toContain("`age` program");
    expect(files(h.dir)).toEqual([]);
  });

  withAge("an age that fails part way: no snapshot, nothing readable, nothing left behind", () => {
    const h = makeHome();
    const bad = join(root, "bad-age");
    // takes the key, then dies on the archive
    writeFileSync(bad, `#!/bin/sh\ncase "$*" in *snapshot.tar*) echo "no space" >&2; exit 1;; esac\nexec ${age} "$@"\n`, { mode: 0o755 });
    const r = runBackup(h.home, { now: day(0), env: { PARACHUTE_BACKUP_ENCRYPT_TO: mine.to }, findAge: () => bad });
    expect(r).toMatchObject({ result: "failed", error: expect.stringContaining("no space") });
    expect(listSnapshots(h.dir)).toEqual([]);
    expect(readable(h.dir)).toEqual([]);
    expect(stages(h.home)).toEqual([]);
  });

  test("a private key is refused where a public one goes, and never repeated", () => {
    const secret = "AGE-SECRET-KEY-1QQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQ";
    expect(() => checkValue("backup.encrypt_to", secret)).toThrow("private key");
    const problem = backupSettings(makeHome().home, { PARACHUTE_BACKUP_ENCRYPT_TO: secret }).encryptProblem!;
    expect(problem).toContain("private key");
    expect(problem).not.toContain("QQQQ");
    expect(recipientProblem(PUBLIC)).toBeNull();
  });
});

test("not set, a backup is as it was: plain, manifest version 2, a broken parachute.yaml no obstacle", () => {
  const h = makeHome();
  yaml(h.home, "backup:\n\tdir: /x\n");
  const r = runBackup(h.home, { now: day(0), env: {} });
  expect(r.result).toBe("ok");
  expect(r.encrypted_to).toBeUndefined();
  expect(JSON.parse(readFileSync(join(h.dir, "snapshots", r.snapshot!, "manifest.json"), "utf8")).version).toBe(2);
  expect(readable(h.dir)).toEqual(SECRETS);
});

describe("encrypted", () => {
  withAge("nothing in the folder can be read; the key opens it; what comes out restores as the home it was", () => {
    const h = makeHome();
    yaml(h.home, `backup:\n  encrypt_to: ${mine.to}\n`);
    const made = run(["now"], h.home);
    expect(made.code, made.said).toBe(0);
    expect(made.said).toContain("Encrypted to age1");
    const [name] = listSnapshots(h.dir) as [string];
    const snap = join(h.dir, "snapshots", name);
    expect(files(snap)).toEqual(["manifest.json", "snapshot.tar.age"]);
    expect(readable(h.dir)).toEqual([]);
    expect(stages(h.home)).toEqual([]);
    for (const f of files(h.dir)) if (f !== ".lock") expect([f, statSync(join(h.dir, f)).mode & 0o777]).toEqual([f, 0o600]);

    // On the box, with no key: it can be checked and listed, not restored.
    expect(run(["verify"], h.home)).toMatchObject({ code: 0, said: expect.stringContaining("encrypted") });
    expect(listRestorable(h.home, {}).snapshots[0]).toMatchObject({ encrypted: true, vaults: ["notes"], attachments: 1, attachments_absent: 0, complete: true });
    const refused = run([name, "--yes"], h.home, {}, restoreCommand);
    expect(refused.code).toBe(1);
    expect(refused.said).toContain("backup decrypt");
    expect(existsSync(join(h.home, "hub.db"))).toBe(true);

    // Another key opens nothing, and leaves nothing.
    const to = join(root, `open-${seq}`);
    expect(run(["decrypt", name, "--identity", key(`other-${seq}`).file, "--to", to], h.home).code).toBe(1);
    expect(existsSync(to)).toBe(false);

    const opened = run(["decrypt", name, "--identity", mine.file, "--to", to], h.home);
    expect(opened.code, opened.said).toBe(0);
    expect(readable(to)).toEqual(SECRETS);
    expect(verifySnapshot(findSnapshot(h.home, {}, join(to, "snapshots", name)))).toMatchObject({ ok: true, databases: 2, attachments: 1 });

    // The disk is gone: the opened snapshot puts the home back.
    rmSync(h.home, { recursive: true });
    const back = run([join(to, "snapshots", name), "--yes"], h.home, {}, restoreCommand);
    expect(back.code, back.said).toBe(0);
    const db = new Database(join(h.home, "vault", "data", "notes", "vault.db"), { readonly: true });
    expect(db.query("SELECT content FROM notes").get()).toEqual({ content: "the made-up secret note" });
    db.close();
    expect(readFileSync(h.photo, "utf8")).toBe("made-up image bytes");
  });

  withAge("age and tar alone open the archive (docs/BACKUPS.md)", () => {
    const h = makeHome();
    const r = runBackup(h.home, { now: day(0), env: { PARACHUTE_BACKUP_ENCRYPT_TO: mine.to } });
    const to = join(root, `by-hand-${seq}`);
    mkdirSync(to);
    const sh = Bun.spawnSync(["sh", "-c", `age -d -i "$1" "$2" | tar -x -C "$3"`, "sh", mine.file, join(h.dir, "snapshots", r.snapshot!, "snapshot.tar.age"), to]);
    expect(sh.exitCode).toBe(0);
    expect(readFileSync(join(to, "home", "vault", ".env"), "utf8")).toBe("SOME_KEY=made-up\n");
  });

  withAge("an attachment is encrypted once, again when it changes or the key does, and its old copy goes with its snapshot", () => {
    const h = makeHome();
    const env = { PARACHUTE_BACKUP_ENCRYPT_TO: mine.to };
    const kept = () => files(join(h.dir, "files"));
    expect(runBackup(h.home, { now: day(0), env })).toMatchObject({ result: "ok", files_copied: 1 });
    const first = kept();
    expect(runBackup(h.home, { now: day(1), env })).toMatchObject({ files_copied: 0, files_reused: 1 });
    expect(kept()).toEqual(first);
    writeFileSync(h.photo, "made-up image bytes, edited");
    expect(runBackup(h.home, { now: day(2), env })).toMatchObject({ files_copied: 1 });
    expect(kept().length).toBe(2);
    expect(runBackup(h.home, { now: day(3), env: { PARACHUTE_BACKUP_ENCRYPT_TO: key(`next-${seq}`).to } })).toMatchObject({ files_copied: 1 });
    expect(kept().length).toBe(3);
    prune(h.dir, day(3), { daily: 1, weekly: 0, monthly: 0, yearly: 0 });
    const [sealed] = Object.values<{ files: Record<string, { file: string; size: number; sha256: string }> }>(JSON.parse(readFileSync(join(h.home, SEALED_INDEX), "utf8")).folders);
    const index = sealed!.files;
    expect(sweepFiles(h.home, h.dir, env, index)).toEqual({ removed: 2 });
    expect(kept()).toEqual([Object.values(index)[0]!.file]);
  });

  withAge("turned on over plain backups: it says those stay plain, and once they go so do their files and names", () => {
    const h = makeHome();
    expect(runBackup(h.home, { now: day(0), env: {} }).result).toBe("ok");
    const on = run(["now"], h.home, { PARACHUTE_BACKUP_ENCRYPT_TO: mine.to });
    expect(on.said).toContain("1 snapshot in this folder from before backup.encrypt_to is not encrypted");
    expect(run(["status"], h.home, { PARACHUTE_BACKUP_ENCRYPT_TO: mine.to }).said).toContain("not encrypted");
    expect(readable(h.dir)).toEqual(SECRETS);
    rmSync(join(h.dir, "snapshots", snapshotName(day(0))), { recursive: true });
    expect(run(["now"], h.home, { PARACHUTE_BACKUP_ENCRYPT_TO: mine.to }).said).not.toContain("not encrypted");
    expect(readable(h.dir)).toEqual([]);
  });

  withAge("an attachment gone from the home keeps its only copy when encryption is turned on, its key changes, or it is turned off", () => {
    const h = makeHome();
    const h2 = makeHome();
    const drop = (x: typeof h) => {
      rmSync(x.photo);
      for (const n of listSnapshots(x.dir)) rmSync(join(x.dir, "snapshots", n), { recursive: true });
    };
    const to = (k: string) => ({ PARACHUTE_BACKUP_ENCRYPT_TO: k });
    runBackup(h.home, { now: day(0), env: {} });
    drop(h);
    expect(runBackup(h.home, { now: day(1), env: to(mine.to) })).toMatchObject({ result: "ok", files_missing: 1, swept: 0 });
    expect(readFileSync(join(h.dir, "files", "notes", "d", "photo of the letter.png"), "utf8")).toBe("made-up image bytes");

    runBackup(h2.home, { now: day(0), env: to(mine.to) });
    const [only] = files(join(h2.dir, "files"));
    drop(h2);
    renameSync(h2.dir, `${h2.dir}-moved`); // the folder moved to another disk
    h2.dir = `${h2.dir}-moved`;
    yaml(h2.home, `backup:\n  dir: ${h2.dir}\n`);
    expect(runBackup(h2.home, { now: day(1), env: to(key(`later-${seq}`).to) })).toMatchObject({ result: "ok", swept: 0 });
    expect(runBackup(h2.home, { now: day(2), env: {} })).toMatchObject({ result: "ok", swept: 0 });
    expect(files(join(h2.dir, "files"))).toContain(only!);
    expect(run(["now"], h2.home, to(mine.to)).said).not.toContain("no backup.encrypt_to was set");
    expect(run(["now"], h2.home).said).toContain("no backup.encrypt_to was set");
    expect(run(["status"], h2.home).said).toContain("no backup.encrypt_to was set");
  });

  withAge("a home whose index is lost (a restored one) keeps the copies it can't place while an attachment is missing", () => {
    const h = makeHome();
    const env = { PARACHUTE_BACKUP_ENCRYPT_TO: mine.to };
    runBackup(h.home, { now: day(0), env });
    const [only] = files(join(h.dir, "files"));
    rmSync(h.photo);
    rmSync(join(h.home, "run"), { recursive: true });
    for (const n of listSnapshots(h.dir)) rmSync(join(h.dir, "snapshots", n), { recursive: true });
    for (const d of [1, 2]) expect(runBackup(h.home, { now: day(d), env })).toMatchObject({ result: "ok", swept: 0 });
    expect(files(join(h.dir, "files"))).toEqual([only!]);
    writeFileSync(h.photo, "made-up image bytes"); // found again: nothing is missing, so the stray copy goes
    expect(runBackup(h.home, { now: day(3), env })).toMatchObject({ files_copied: 1, swept: 1 });
  });

  withAge("two backup folders in turn: each keeps its own copies, encrypted once", () => {
    const h = makeHome();
    const usb = join(root, `usb-${seq}`);
    mkdirSync(usb);
    const env = { PARACHUTE_BACKUP_ENCRYPT_TO: mine.to };
    const copied = [h.dir, usb, h.dir, usb].map((dir, i) => runBackup(h.home, { now: day(i), env: { ...env, ...(dir === usb ? { PARACHUTE_BACKUP_DIR: usb } : {}) } }).files_copied);
    expect(copied).toEqual([1, 1, 0, 0]);
    // the two disks swapped at one mount point: still each its own
    renameSync(h.dir, `${usb}-x`);
    renameSync(usb, h.dir);
    expect(runBackup(h.home, { now: day(5), env })).toMatchObject({ files_copied: 0, files_reused: 1 });
  });

  withAge("room is checked for all it holds at once: the copy, its tar and the archive on one disk", () => {
    const h = makeHome();
    const db = new Database(join(h.home, "hub.db"));
    db.exec("CREATE TABLE big (b BLOB); INSERT INTO big VALUES (randomblob(100000000));");
    db.close();
    const env = { PARACHUTE_BACKUP_ENCRYPT_TO: mine.to };
    expect(runBackup(h.home, { now: day(0), env, freeBytes: () => 300e6 })).toMatchObject({ result: "failed", error: expect.stringContaining("not enough room") });
    expect(runBackup(h.home, { now: day(0), env: {}, freeBytes: () => 300e6 }).result).toBe("ok");
  });

  withAge("a plain staging folder left by a killed run goes, whatever process has its number now", () => {
    const h = makeHome();
    const left = join(h.home, "run", `.backup-stage-${process.ppid}`);
    mkdirSync(left, { recursive: true });
    writeFileSync(join(left, "snapshot.tar"), "the made-up secret note");
    expect(runBackup(h.home, { now: day(0), env: { PARACHUTE_BACKUP_ENCRYPT_TO: mine.to } }).result).toBe("ok");
    expect(stages(h.home)).toEqual([]);
  });

  withAge("the post_hook gets the encrypted snapshot to copy away; a damaged copy is found without the key", () => {
    const h = makeHome();
    const away = join(root, `away-${seq}`);
    const r = runBackup(h.home, { now: day(0), env: { PATH: process.env.PATH, PARACHUTE_BACKUP_ENCRYPT_TO: mine.to, PARACHUTE_BACKUP_POST_HOOK: `cp -r "$PARACHUTE_BACKUP_DIR" "${away}" && test -f "$1/snapshot.tar.age"` } });
    expect(r).toMatchObject({ result: "ok", post_hook: { exit_code: 0 } });
    expect(readable(away)).toEqual([]);
    const env = { PARACHUTE_BACKUP_DIR: away };
    expect(run(["verify"], h.home, env).code).toBe(0);
    const [photo] = readdirSync(join(away, "files")).filter((f) => f.endsWith(".age"));
    writeFileSync(join(away, "files", photo!), "x");
    expect(run(["verify"], h.home, env)).toMatchObject({ code: 1, said: expect.stringContaining(basename(photo!)) });
  });
});
