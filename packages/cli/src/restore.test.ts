// `parachute backup verify` and `parachute restore` (restore.ts, T-700 F6 restore half) on real homes in a temp folder:
// each home is made by the real program (`vault create`, `auth set-password`, `auth mint-token`, `auth revoke-token`),
// backed up by the real backup, and restored for real. Notes and attachment rows go in by SQL on the vault's own schema.
// Made-up data only.
import { afterAll, describe, expect, setSystemTime, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { backupCommand, restoreWays, runBackup } from "./backup.ts";
import { snapshot as upgradeBackup } from "./release.ts";
import { addWhole, copyChecked, findSnapshot, renamedVaultYaml, restoreCommand, restorePortable, restoreVault, untar, verifySnapshot } from "./restore.ts";
import { OUTBOX_DDL } from "@openparachute/vault/core/src/notification-outbox.ts";

const root = mkdtempSync(join(tmpdir(), "box-restore-"));
afterAll(() => rmSync(root, { recursive: true, force: true }), 60_000);
const CORE = join(import.meta.dir, "parachute-core.ts");
let seq = 0;

function core(home: string, args: string[]): { code: number; stdout: string; stderr: string } {
  const r = Bun.spawnSync([process.execPath, CORE, ...args], { env: { ...process.env, PARACHUTE_HOME: home, HOME: join(dirname(home), "user") }, stdout: "pipe", stderr: "pipe" });
  return { code: r.exitCode ?? 1, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
}

function note(home: string, vault: string, id: string, content: string, path = id): void {
  const db = new Database(join(home, "vault", "data", vault, "vault.db"));
  db.run("INSERT OR REPLACE INTO notes (id, content, path, created_at, updated_at) VALUES (?, ?, ?, '2026-12-01T00:00:00.000Z', ?)", [id, content, path, new Date().toISOString()]);
  db.close();
}

function attach(home: string, vault: string, noteId: string, path: string, bytes: string): void {
  const db = new Database(join(home, "vault", "data", vault, "vault.db"));
  db.run("INSERT INTO attachments (id, note_id, path, mime_type, created_at) VALUES (?, ?, ?, 'image/png', '2026-12-01')", [`a-${path}`, noteId, path]);
  db.close();
  const at = join(home, "vault", "data", vault, "assets", path);
  mkdirSync(dirname(at), { recursive: true });
  writeFileSync(at, bytes);
}

/** A real home: one vault with a note and an attachment, an account, a live token. Backed up once. */
function makeHome() {
  const base = join(root, `h${++seq}`);
  const home = join(base, ".parachute");
  mkdirSync(base, { recursive: true });
  const made = core(home, ["vault", "create", "journal", "--no-mirror", "--json"]);
  expect(made.code, made.stderr).toBe(0);
  // A port of its own: the vault's import refuses while a server answers on the home's port (1940 may be a real box's).
  const cfg = join(home, "vault", "config.yaml");
  writeFileSync(cfg, `${readFileSync(cfg, "utf8").replace(/^port:.*\n?/m, "")}port: ${20000 + Math.floor(Math.random() * 20000)}\n`);
  expect(core(home, ["auth", "set-password", "--username", "owner", "--password", "pw-made-up-123456"]).code).toBe(0);
  note(home, "journal", "n1", "first made-up note");
  attach(home, "journal", "n1", "2026-12-01/photo.png", "made-up image bytes");
  const mint = core(home, ["auth", "mint-token", "--scope", "vault:journal:read", "--ephemeral"]);
  expect(mint.code, mint.stderr).toBe(0);
  const token = mint.stdout.trim().split("\n").pop()!;
  const jti = JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString()).jti as string;
  const b = runBackup(home, { env: {} });
  expect(b.result, b.error).toBe("ok");
  return { base, home, dir: join(base, ".parachute-backups"), snapshot: b.snapshot!, jti };
}

const run = (fn: (out: (s: string) => void, err: (s: string) => void) => number) => {
  const out: string[] = [];
  const err: string[] = [];
  const code = fn((s) => out.push(s), (s) => err.push(s));
  return { code, out: out.join("\n"), err: err.join("\n") };
};

describe("parachute backup verify", () => {
  test("a good snapshot passes; a corrupted database byte and a tampered or missing attachment file each fail it, named", () => {
    const h = makeHome();
    const ok = run((o, e) => backupCommand(["verify", "--json"], h.home, {}, o, e));
    expect(ok.code, ok.err).toBe(0);
    expect(JSON.parse(ok.out)).toMatchObject({ ok: true, snapshot: h.snapshot, databases: 2, attachments: 1, problems: [] });

    // One byte of the vault's database, flipped in the middle of a page.
    const dbPath = join(h.dir, "snapshots", h.snapshot, "home", "vault", "data", "journal", "vault.db");
    const bytes = readFileSync(dbPath);
    const mid = Math.floor(bytes.length / 2);
    bytes[mid] = bytes[mid]! ^ 0xff;
    chmodSync(dbPath, 0o600);
    writeFileSync(dbPath, bytes);
    const bad = run((o, e) => backupCommand(["verify", h.snapshot, "--json"], h.home, {}, o, e));
    expect(bad.code).toBe(1);
    const v = JSON.parse(bad.out);
    expect(v.ok).toBe(false);
    expect(v.problems.map((p: { path: string }) => p.path)).toContain("vault/data/journal/vault.db");

    // A fresh backup, then its attachment copy tampered with, then removed.
    const h2 = makeHome();
    const snap = findSnapshot(h2.home, {}, h2.snapshot);
    const file = join(h2.dir, "files", "journal", "2026-12-01", "photo.png");
    writeFileSync(file, "other bytes");
    expect(verifySnapshot(snap).problems).toEqual([{ path: "files/journal/2026-12-01/photo.png", problem: expect.stringContaining("sha256") }]);
    rmSync(file);
    const gone = run((o, e) => backupCommand(["verify"], h2.home, {}, o, e));
    expect(gone.code).toBe(1);
    expect(gone.err).toContain("files/journal/2026-12-01/photo.png: missing");
  }, 60_000);
});

describe("parachute restore", () => {
  test("no arguments lists the snapshots: when, size, vaults, attachment files, manifest version", () => {
    const h = makeHome();
    const r = run((o, e) => restoreCommand(["--json"], h.home, {}, o, e));
    expect(r.code, r.err).toBe(0);
    const l = JSON.parse(r.out);
    expect(l.snapshots).toEqual([expect.objectContaining({ name: h.snapshot, vaults: ["journal"], attachments: 1, attachments_absent: 0, manifest_version: 2, complete: true })]);
    expect(l.snapshots[0].bytes).toBeGreaterThan(0);
  }, 60_000);

  test("the whole home: revocations since carried forward, notes since rescued, the old home moved aside, databases and files back", async () => {
    const h = makeHome();
    // After the snapshot: the token is revoked, a note is edited and one added, a vault file changed.
    const revoked = core(h.home, ["auth", "revoke-token", h.jti, "--break-glass"]);
    expect(revoked.code, revoked.stderr).toBe(0);
    note(h.home, "journal", "n1", "edited after the snapshot");
    note(h.home, "journal", "n2", "written after the snapshot");
    writeFileSync(join(h.home, "vault", "data", "journal", "assets", "2026-12-01", "photo.png"), "changed after");

    // Without --yes and no one to ask: refused, nothing changed.
    const asked = run((o, e) => restoreCommand([h.snapshot], h.home, {}, o, e, () => null));
    expect(asked.code).toBe(2);
    expect(readdirSync(h.base).filter((n) => n.includes("before-restore"))).toEqual([]);

    // While something holds the home's databases: refused (exit 7), nothing changed.
    const holder = Bun.spawn([process.execPath, "-e", `const { Database } = require("bun:sqlite"); const db = new Database(process.argv[1]); db.query("SELECT 1").get(); console.log("ready"); setInterval(() => {}, 1000);`, join(h.home, "hub.db")], { stdout: "pipe" });
    try {
      await holder.stdout.getReader().read();
      const held = run((o, e) => restoreCommand([h.snapshot, "--yes"], h.home, {}, o, e));
      expect(held.code).toBe(7);
      expect(held.err).toContain("holds this home's data");
      expect(readdirSync(h.base).filter((n) => n.includes("before-restore") || n.includes("restoring"))).toEqual([]);
    } finally {
      holder.kill();
      await holder.exited;
    }

    const r = run((o, e) => restoreCommand([h.snapshot, "--yes", "--json"], h.home, {}, o, e));
    expect(r.code, r.err).toBe(0);
    const out = JSON.parse(r.out);
    expect(out).toMatchObject({ restored: true, snapshot: h.snapshot, attachments_backed_up: true, attachments: { restored: 1 } });
    expect(out.revocations_kept).toBeGreaterThanOrEqual(1);

    // The revocation made after the snapshot is in the restored hub.db.
    const hub = new Database(join(h.home, "hub.db"), { readonly: true });
    expect((hub.query("SELECT revoked_at FROM tokens WHERE jti = ?").get(h.jti) as { revoked_at: string | null }).revoked_at).not.toBeNull();
    expect((hub.query("SELECT username FROM users").all() as { username: string }[]).map((u) => u.username)).toContain("owner");
    hub.close();
    // The vault is the snapshot's: the edit and the new note are gone from it, and its file is the snapshot's.
    const v = new Database(join(h.home, "vault", "data", "journal", "vault.db"), { readonly: true });
    expect((v.query("SELECT content FROM notes WHERE id = 'n1'").get() as { content: string }).content).toBe("first made-up note");
    expect(v.query("SELECT 1 FROM notes WHERE id = 'n2'").get()).toBeNull();
    expect((v.query("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check).toBe("ok");
    v.close();
    expect(readFileSync(join(h.home, "vault", "data", "journal", "assets", "2026-12-01", "photo.png"), "utf8")).toBe("made-up image bytes");
    // What was edited since is rescued, beside the home.
    const rescued = JSON.parse(readFileSync(join(out.rescue_dir, "journal.json"), "utf8"));
    expect(rescued.changed.map((n: { id: string; content: string }) => [n.id, n.content]).sort()).toEqual([["n1", "edited after the snapshot"], ["n2", "written after the snapshot"]]);
    // restoreHome resolves symlinks in home (e.g. when tmpdir() is behind one).
    expect(dirname(out.rescue_dir)).toBe(realpathSync(h.base));
    // The live home moved aside whole, never deleted; the restored home is 0700 and its files 0600.
    expect(readFileSync(join(out.moved_aside, "vault", "data", "journal", "assets", "2026-12-01", "photo.png"), "utf8")).toBe("changed after");
    expect(existsSync(join(out.moved_aside, "hub.db"))).toBe(true);
    expect(statSync(h.home).mode & 0o777).toBe(0o700);
    expect(statSync(join(h.home, "hub.db")).mode & 0o777).toBe(0o600);
    expect(readdirSync(h.base).filter((n) => n.includes("restoring"))).toEqual([]);
  }, 120_000);

  test("an older (pre-v2) snapshot, databases only: they come back, the live settings and attachment files stay, and it says so", () => {
    const h = makeHome();
    const old = join(h.base, "parachute-upgrade", "0.8-to-test");
    upgradeBackup(h.home, old, "0.8"); // the upgrade's own database backup: manifest without a version, no files/
    note(h.home, "journal", "n3", "after the old backup");
    const r = run((o, e) => restoreCommand([old, "--yes"], h.home, {}, o, e));
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain("Attachment files were not backed up in it");
    const v = new Database(join(h.home, "vault", "data", "journal", "vault.db"), { readonly: true });
    expect(v.query("SELECT 1 FROM notes WHERE id = 'n3'").get()).toBeNull();
    expect(v.query("SELECT 1 FROM notes WHERE id = 'n1'").get()).not.toBeNull();
    v.close();
    expect(readFileSync(join(h.home, "vault", "data", "journal", "assets", "2026-12-01", "photo.png"), "utf8")).toBe("made-up image bytes");
    expect(readFileSync(join(h.home, "vault", "data", "journal", "vault.yaml"), "utf8")).toContain("name: journal");
    expect(existsSync(join(h.home, "vault", "config.yaml"))).toBe(true);
    // One vault from it too: its database under a new name, and it says the files weren't in the snapshot.
    const one = run((o, e) => restoreCommand([old, "--vault", "journal", "--as", "journal-old"], h.home, {}, o, e));
    expect(one.code, one.err).toBe(0);
    expect(one.out).toContain("were not backed up in it");
    expect(readFileSync(join(h.home, "vault", "data", "journal-old", "vault.yaml"), "utf8")).toMatch(/^name: journal-old$/m);
  }, 60_000);

  test("an older snapshot that skipped a database (unreadable then): the live one is kept, not lost", () => {
    const h = makeHome();
    expect(core(h.home, ["vault", "create", "other", "--no-mirror", "--json"]).code).toBe(0);
    note(h.home, "other", "o1", "only live");
    const old = join(h.base, "parachute-upgrade", "skipped");
    upgradeBackup(h.home, old, "0.8", ["vault/data/other/vault.db"]);
    const r = run((o, e) => restoreCommand([old, "--yes", "--json"], h.home, {}, o, e));
    expect(r.code, r.err).toBe(0);
    const v = new Database(join(h.home, "vault", "data", "other", "vault.db"), { readonly: true });
    expect((v.query("SELECT content FROM notes WHERE id = 'o1'").get() as { content: string }).content).toBe("only live");
    v.close();
    expect(readFileSync(join(h.home, "vault", "data", "other", "vault.yaml"), "utf8")).toContain("name: other");
  }, 60_000);

  test("an older snapshot that skipped a vault in an older folder (vaults/<name>): the live one is carried whole", () => {
    const h = makeHome();
    mkdirSync(join(h.home, "vaults", "legacy"), { recursive: true });
    const src = new Database(join(h.home, "vault", "data", "journal", "vault.db"), { readonly: true });
    src.run("VACUUM INTO ?", [join(h.home, "vaults", "legacy", "vault.db")]);
    src.close();
    writeFileSync(join(h.home, "vaults", "legacy", "vault.yaml"), "name: legacy\n");
    const old = join(h.base, "parachute-upgrade", "legacy");
    upgradeBackup(h.home, old, "0.8", ["vaults/legacy/vault.db"]);
    mkdirSync(join(h.home, "vaults", "bare"));
    // A vault folder that is a link to another disk is carried too.
    mkdirSync(join(h.base, "elsewhere"));
    writeFileSync(join(h.base, "elsewhere", "vault.yaml"), "name: linked\n");
    symlinkSync(join(h.base, "elsewhere"), join(h.home, "vaults", "linked"));
    symlinkSync(join(h.base, "unmounted"), join(h.home, "vaults", "dangling")); // its disk isn't mounted
    symlinkSync("loop", join(h.home, "vaults", "loop")); // a link that can't be followed: must not hide the others
    writeFileSync(join(h.home, "vaults", "bare", "vault.yaml"), "name: bare\n");
    const r = run((o, e) => restoreCommand([old, "--yes", "--json"], h.home, {}, o, e));
    expect(r.code, r.err).toBe(0);
    expect(existsSync(join(h.home, "vaults", "legacy", "vault.db"))).toBe(true);
    expect(readFileSync(join(h.home, "vaults", "legacy", "vault.yaml"), "utf8")).toBe("name: legacy\n");
    // Carried whole, its notes are not counted as changed since the snapshot; a vault folder with no database goes too.
    expect(JSON.parse(r.out).rescued_notes).toBe(0);
    expect(readFileSync(join(h.home, "vaults", "bare", "vault.yaml"), "utf8")).toBe("name: bare\n");
    expect(readFileSync(join(h.home, "vaults", "linked", "vault.yaml"), "utf8")).toBe("name: linked\n");
    expect(lstatSync(join(h.home, "vaults", "dangling")).isSymbolicLink()).toBe(true);
    expect(lstatSync(join(h.home, "vaults", "loop")).isSymbolicLink()).toBe(true);
  }, 60_000);

  test("an older snapshot keeps a vault in another folder than the home now does: refused, nothing changed", () => {
    const h = makeHome();
    const old = join(h.base, "parachute-upgrade", "moved");
    mkdirSync(join(old, "home", "vaults", "journal"), { recursive: true });
    const src = new Database(join(h.home, "vault", "data", "journal", "vault.db"), { readonly: true });
    src.run("VACUUM INTO ?", [join(old, "home", "vaults", "journal", "vault.db")]);
    src.close();
    const hash = new Bun.CryptoHasher("sha256").update(readFileSync(join(old, "home", "vaults", "journal", "vault.db"))).digest("hex");
    writeFileSync(join(old, "manifest.json"), JSON.stringify({ from: "0.8", files: { "vaults/journal/vault.db": hash }, schemas: {} }));
    const r = run((o, e) => restoreCommand([old, "--yes"], h.home, {}, o, e));
    expect(r.code).toBe(1);
    expect(r.err).toContain("two copies");
    expect(existsSync(join(h.home, "vaults"))).toBe(false);
    expect(readdirSync(h.base).filter((n) => n.includes("restoring") || n.includes("before-restore") || n.includes("restore-rescue"))).toEqual([]);
  }, 60_000);

  test.skipIf(process.getuid?.() === 0)("a restore that fails mid-swap puts back everything it carried; nothing is lost", () => {
    const h = makeHome();
    for (const d of ["core", "transcription"]) {
      mkdirSync(join(h.home, d, "x"), { recursive: true });
      writeFileSync(join(h.home, d, "x", "file"), `${d} bytes`);
    }
    // A folder without write permission can't be moved to another parent (its ".." can't be updated): the carry of
    // core/ succeeds, then transcription/ fails, after core/ is already in the staged copy.
    chmodSync(join(h.home, "transcription"), 0o500);
    try {
      const r = run((o, e) => restoreCommand([h.snapshot, "--yes"], h.home, {}, o, e));
      expect(r.code).toBe(1);
    } finally {
      chmodSync(join(h.home, "transcription"), 0o700);
    }
    expect(readFileSync(join(h.home, "core", "x", "file"), "utf8")).toBe("core bytes");
    expect(readFileSync(join(h.home, "transcription", "x", "file"), "utf8")).toBe("transcription bytes");
    expect(existsSync(join(h.home, "hub.db"))).toBe(true);
    expect(readdirSync(h.base).filter((n) => n.includes("restoring") || n.includes("before-restore") || n.includes("restore-rescue"))).toEqual([]);
  }, 60_000);

  test("a manifest path that leaves the snapshot is a fault, and nothing is written outside", () => {
    const h = makeHome();
    const m = join(h.dir, "snapshots", h.snapshot, "manifest.json");
    const manifest = JSON.parse(readFileSync(m, "utf8"));
    writeFileSync(join(h.dir, "snapshots", h.snapshot, "planted"), "payload"); // where ../planted from home/ is
    manifest.files["../planted"] = new Bun.CryptoHasher("sha256").update("payload").digest("hex");
    chmodSync(m, 0o600);
    writeFileSync(m, JSON.stringify(manifest));
    const v = run((o, e) => backupCommand(["verify", h.snapshot, "--json"], h.home, {}, o, e));
    expect(v.code).toBe(1);
    expect(JSON.parse(v.out).problems).toContainEqual({ path: "../planted", problem: expect.stringContaining("leaves") });
    const r = run((o, e) => restoreCommand([h.snapshot, "--yes"], h.home, {}, o, e));
    expect(r.code).toBe(1);
    expect(existsSync(join(h.base, "planted"))).toBe(false);
    // One vault: a path inside the snapshot's home/ that leaves the vault's folder. verify refuses it as restore does
    // (T-700 P1-3: before, verify passed it and only the restore refused it).
    delete manifest.files["../planted"];
    writeFileSync(join(h.dir, "snapshots", h.snapshot, "home", "x"), "payload");
    manifest.files["vault/data/journal/../../../x"] = new Bun.CryptoHasher("sha256").update("payload").digest("hex");
    writeFileSync(m, JSON.stringify(manifest));
    const v2 = run((o, e) => backupCommand(["verify", h.snapshot, "--json"], h.home, {}, o, e));
    expect(v2.code).toBe(1);
    expect(JSON.parse(v2.out).problems).toContainEqual({ path: "vault/data/journal/../../../x", problem: expect.stringContaining("leaves") });
    const one = run((o, e) => restoreCommand([h.snapshot, "--vault", "journal", "--as", "journal-x"], h.home, {}, o, e));
    expect(one.code).toBe(1);
    expect(one.err).toContain("leaves");
    expect(existsSync(join(h.home, "x"))).toBe(false);
    expect(existsSync(join(h.home, "vault", "data", "journal-x"))).toBe(false);
  }, 60_000);

  test("an attachment whose place would leave the vault's assets folder: verify refuses it, as restore does (T-700 P1-3)", () => {
    const h = makeHome();
    const m = join(h.dir, "snapshots", h.snapshot, "manifest.json");
    const manifest = JSON.parse(readFileSync(m, "utf8"));
    const good = manifest.vaults.journal.attachments["2026-12-01/photo.png"];
    manifest.vaults.journal.attachments["../../../../escaped.png"] = good; // its copy in files/ is real and checks out
    writeFileSync(m, JSON.stringify(manifest));
    const v = run((o, e) => backupCommand(["verify", h.snapshot, "--json"], h.home, {}, o, e));
    expect(v.code).toBe(1);
    expect(JSON.parse(v.out).problems).toContainEqual({ path: "journal/../../../../escaped.png", problem: expect.stringContaining("leaves the vault's assets folder") });
    const r = run((o, e) => restoreCommand([h.snapshot, "--vault", "journal", "--as", "journal-y"], h.home, {}, o, e));
    expect(r.code).toBe(1);
    expect(existsSync(join(h.home, "vault", "data", "journal-y"))).toBe(false);
    // A backslash is an ordinary character in a file name: a place holding one is no fault.
    delete manifest.vaults.journal.attachments["../../../../escaped.png"];
    manifest.vaults.journal.attachments["2026-12-01/back\\slash.png"] = good;
    writeFileSync(m, JSON.stringify(manifest));
    const bs = run((o, e) => backupCommand(["verify", h.snapshot, "--json"], h.home, {}, o, e));
    expect(bs.code, bs.out).toBe(0);
    delete manifest.vaults.journal.attachments["2026-12-01/back\\slash.png"];
    // A vault named by a path, in the vaults block: refused too.
    delete manifest.vaults.journal.attachments["../../../../escaped.png"];
    manifest.vaults[".."] = { attachments: {}, released: 0, missing: [] };
    writeFileSync(m, JSON.stringify(manifest));
    const n = run((o, e) => backupCommand(["verify", h.snapshot, "--json"], h.home, {}, o, e));
    expect(n.code).toBe(1);
    expect(JSON.parse(n.out).problems).toContainEqual({ path: "vaults...", problem: expect.stringContaining("is a path, not a name") });
  }, 60_000);

  test("vault.yaml under a new name: the text kept but the name and api_keys; checked by the vault's own reader", () => {
    const yaml = [
      "name: journal",
      "description: >", // folded: the vault doesn't model it, so it is kept as written
      "  hello",
      'created_at: "2026-12-01T00:00:00.000Z"',
      "# a comment",
      "private_tags:",
      "  - secret",
      "future_setting: on",
      "api_keys:",
      "  - id: k1",
      "    label: Work: laptop",
      "    scope: read",
      "    key_hash: sha256:made-up",
      "# inside the block",
      "",
      "  - id: k2",
      "    key_hash: sha256:also-made-up",
      '"quoted": 1',
      "",
    ].join("\n");
    const out = renamedVaultYaml(yaml, "journal-back");
    expect(out).toBe('name: journal-back\ndescription: >\n  hello\ncreated_at: "2026-12-01T00:00:00.000Z"\n# a comment\nprivate_tags:\n  - secret\nfuture_setting: on\n"quoted": 1\n');
    // A flow list is no key to the vault (it reads `- id:` blocks only); it goes all the same.
    expect(renamedVaultYaml("name: a\ncreated_at: \"t\"\napi_keys: [{id: k1, key_hash: h}]\nother: 1\n", "b")).toBe("name: b\ncreated_at: \"t\"\nother: 1\n");
    // A key block the vault would read outside api_keys: refused, never written into the copy.
    expect(() => renamedVaultYaml("name: a\nother:\n  - id: k9\n    key_hash: sha256:x\n", "b")).toThrow(/a key would stay/);
    // No vault.yaml at all (an older snapshot): a fresh one with the new name and a creation time that stays put.
    expect(renamedVaultYaml("", "x")).toMatch(/^name: x\ncreated_at: "\d{4}-/);
    // A flow list over several lines is refused, whatever is quoted inside it.
    expect(() => renamedVaultYaml('name: a\ncreated_at: "t"\napi_keys: [\n  {id: k1, label: "team #1"}, {id: k2, key_hash: h}\n]\nother: 1\n', "b")).toThrow(/api_keys in a form/);
    expect(() => renamedVaultYaml('name: a\ncreated_at: "t"\napi_keys:\n  [\n  {id: k1}\n]\nother: 1\n', "b")).toThrow(/flow list/);
    // Comments after the block stay, but a commented-out key goes whole; a stray line ending the block is refused.
    expect(renamedVaultYaml('name: a\ncreated_at: "t"\napi_keys:\n  - id: k1\n    key_hash: h\n#  - id: old\n#    label: laptop\n#    key_hash: sha256:x\nsearch:\n  auto_hybrid: true\n', "b")).toBe('name: b\ncreated_at: "t"\nsearch:\n  auto_hybrid: true\n');
    expect(renamedVaultYaml('name: a\ncreated_at: "t"\napi_keys: []\n\n# Search\nsearch:\n  auto_hybrid: true\n# backup:\n#   every: 1d\n', "b")).toBe('name: b\ncreated_at: "t"\n\n# Search\nsearch:\n  auto_hybrid: true\n# backup:\n#   every: 1d\n');
    expect(() => renamedVaultYaml("name: a\napi_keys:\n  - {id: k1,\n    key_hash: h\n}\nother: 1\n", "b")).toThrow(/api_keys in a form/);
    expect(() => renamedVaultYaml('name: a\ncreated_at: "t"\napi_keys:\n  - {id: k1,\nkey_hash: h}\nother: 1\n', "b")).toThrow(/a key would stay/);
    // No key at all, however written, is fine.
    for (const none of ["[]  # none", "null", "~"]) expect(renamedVaultYaml(`name: a\ncreated_at: "t"\napi_keys: ${none}\nother: 1\n`, "b")).toBe('name: b\ncreated_at: "t"\nother: 1\n');
    // Block form: trailing comments stay, a stray line after them is refused, prose that names key_hash is fine.
    expect(renamedVaultYaml('name: a\ncreated_at: "t"\ndescription: |\n  Never paste a key_hash here.\napi_keys:\n  - id: k1\n    key_hash: h\n# keys are stored as key_hash only\n\n# Search\nsearch:\n  auto_hybrid: true\n', "b")).toBe('name: b\ncreated_at: "t"\ndescription: |\n  Never paste a key_hash here.\n\n# Search\nsearch:\n  auto_hybrid: true\n');
    expect(() => renamedVaultYaml("name: a\napi_keys:\n  - {id: k1,\n    label: x\n\n}\nother: 1\n", "b")).toThrow(/api_keys in a form/);
    // An empty created_at is stamped; one over several lines, twice, or one the vault can't read back, is refused.
    expect(renamedVaultYaml("name: a\nother: 1\ncreated_at:\n", "b")).toMatch(/^name: b\nother: 1\ncreated_at: "\d{4}-/);
    expect(() => renamedVaultYaml('name: a\ncreated_at:\nother: 1\ncreated_at: "x"\n', "b")).toThrow(/twice/);
    expect(renamedVaultYaml("name: a\ncreated_at: # made\n  # note\nother: 1\n", "b")).toMatch(/^name: b\ncreated_at: "\d{4}-[^"]*" # made\n  # note\nother: 1\n$/);
    // Prose, a longer name or a URL that holds key_hash isn't a key.
    const prose = 'name: a\ncreated_at: "t"\ndescription: "Never paste a key_hash: value here"\n# keys are stored as key_hash: sha256 only\nother: "https://x.example/h?key_hash=1"\nprevious_key_hash: x\n';
    expect(renamedVaultYaml(prose, "b")).toBe(prose.replace("name: a", "name: b"));
    // A key_hash field, quoted or commented out, never reaches the copy: refused, or dropped with the block.
    expect(() => renamedVaultYaml('name: a\ncreated_at: "t"\napi_keys:\n  - {id: k1,\n"key_hash": h}\nother: 1\n', "b")).toThrow(/a key would stay/);
    for (const tail of ["#   'key_hash': x\n", "# ? key_hash\n#  : x\n", "# ?\n#   key_hash\n# : sha256:x\n"]) {
      expect(renamedVaultYaml(`name: a\ncreated_at: "t"\napi_keys:\n  - id: k1\n${tail}other: 1\n`, "b")).toBe('name: b\ncreated_at: "t"\nother: 1\n');
    }
    expect(() => renamedVaultYaml('name: a\ncreated_at:\n\n  "2020-01-01T00:00:00Z"\nother: 1\n', "b")).toThrow(/created_at/);
    expect(() => renamedVaultYaml('name: a\ncreated_at: ""\nother: 1\n', "b")).toThrow(/created_at/);
    expect(renamedVaultYaml('name: a\r\ncreated_at: "t"\r\ndescription: |\r\n  one\r\n  two\r\n', "b")).toBe('name: b\ncreated_at: "t"\ndescription: |\n  one\n  two\n');
    expect(renamedVaultYaml('---\ncreated_at: "t"\ndescription: hi\n', "b")).toBe('---\nname: b\ncreated_at: "t"\ndescription: hi\n');
  });

  test("T-668 2.3: a restored vault never sends the notifications queued when the snapshot was taken", () => {
    const h = makeHome();
    const live = join(h.home, "vault", "data", "journal", "vault.db");
    const db = new Database(live);
    db.exec(OUTBOX_DDL);
    db.run("INSERT INTO notification_outbox (kind, note_id, for_id, due_ms, next_ms) VALUES ('notice', 'n1', 'u1', 1, 1)");
    db.close();
    const b = runBackup(h.home, { env: {} });
    expect(b.result, b.error).toBe("ok");
    const queued = (file: string) => {
      const d = new Database(file, { readonly: true });
      try {
        return (d.query("SELECT COUNT(*) AS n FROM notification_outbox").get() as { n: number }).n;
      } finally {
        d.close();
      }
    };
    expect(queued(live)).toBe(1);

    const one = run((o, e) => restoreCommand([b.snapshot!, "--vault", "journal", "--as", "journal-back"], h.home, {}, o, e));
    expect(one.code, one.err).toBe(0);
    expect(queued(join(h.home, "vault", "data", "journal-back", "vault.db"))).toBe(0);

    const whole = run((o, e) => restoreCommand([b.snapshot!, "--yes"], h.home, {}, o, e));
    expect(whole.code, whole.err).toBe(0);
    expect(queued(live)).toBe(0);
  }, 60_000);

  test("one vault beside the live ones, under a new name: its notes and files, the live vault untouched; an existing name is refused", () => {
    const h = makeHome();
    note(h.home, "journal", "n1", "live edit, kept");
    const liveDb = readFileSync(join(h.home, "vault", "data", "journal", "vault.db"));
    const r = run((o, e) => restoreCommand([h.snapshot, "--vault", "journal", "--as", "journal-back", "--json"], h.home, {}, o, e));
    expect(r.code, r.err).toBe(0);
    expect(JSON.parse(r.out)).toMatchObject({ restored: true, vault: "journal", as: "journal-back", attachments: { restored: 1 } });
    // R4-P2-01: how the copy takes back the vault's own name, and that keys made for it must be issued again.
    const reclaim: string[] = JSON.parse(r.out).reclaim;
    // restoreVault resolves symlinks in home (e.g. when tmpdir() is behind one).
    expect(reclaim[0]).toStartWith(`cp -a ${join(realpathSync(h.home), "vault", "data", "journal")} `);
    expect(reclaim.slice(1)).toEqual(["parachute backup now", "parachute vault rm journal --yes", "parachute vault rename journal-back journal --yes"]);
    expect(r.err + r.out).toContain("`parachute vault rm journal --yes`, then `parachute vault rename journal-back journal --yes`");
    expect(r.err + r.out).toContain("issue new ones");
    const back = join(h.home, "vault", "data", "journal-back");
    const v = new Database(join(back, "vault.db"), { readonly: true });
    expect((v.query("SELECT content FROM notes WHERE id = 'n1'").get() as { content: string }).content).toBe("first made-up note");
    v.close();
    expect(readFileSync(join(back, "assets", "2026-12-01", "photo.png"), "utf8")).toBe("made-up image bytes");
    expect(readFileSync(join(back, "vault.yaml"), "utf8")).toMatch(/^name: journal-back$/m);
    expect(readFileSync(join(h.home, "vault", "data", "journal", "vault.db")).equals(liveDb)).toBe(true);
    // Registered as `vault create` registers one: the hub routes /vault/<name> by services.json.
    expect(readFileSync(join(h.home, "services.json"), "utf8")).toContain("/vault/journal-back");
    // The vault's own program lists it.
    expect(core(h.home, ["vault", "list"]).stdout).toContain("journal-back");

    const again = run((o, e) => restoreCommand([h.snapshot, "--vault", "journal", "--as", "journal-back"], h.home, {}, o, e));
    expect(again.code).toBe(1);
    expect(again.err).toContain("already exists");
    const none = run((o, e) => restoreCommand([h.snapshot, "--vault", "nope", "--as", "other"], h.home, {}, o, e));
    expect(none.code).toBe(1);
    expect(none.err).toContain("has no vault nope");
    expect(existsSync(join(h.home, "vault", "data", "other"))).toBe(false);
  }, 60_000);

  // R4-P2-01: the reclaim steps keep what the old folder holds before `vault rm`. A backup can't read a damaged
  // vault.db (one bad page anywhere stops VACUUM INTO, and the backup leaves the vault out), so the first step copies the folder aside instead.
  test("one vault beside a live one with a bad page: its folder is copied aside first, never left to a backup that leaves it out", () => {
    const h = makeHome();
    const live = join(h.home, "vault", "data", "journal", "vault.db");
    const db = new Database(live);
    db.run("BEGIN");
    for (let i = 0; i < 400; i++) db.run("INSERT INTO notes (id, content, created_at, updated_at) VALUES (?, ?, '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')", [`bulk${i}`, "made up ".repeat(60)]);
    db.run("COMMIT");
    db.run("PRAGMA wal_checkpoint(TRUNCATE)");
    const pageSize = (db.query("PRAGMA page_size").get() as { page_size: number }).page_size;
    db.close();
    // One page well inside the file overwritten: the header and schema still read, quick_check doesn't.
    const bytes = readFileSync(live);
    expect(bytes.length).toBeGreaterThan(pageSize * 40);
    bytes.fill(0x41, pageSize * 30, pageSize * 31);
    writeFileSync(live, bytes);
    const check = new Database(live, { readonly: true });
    expect((check.query("PRAGMA quick_check").all() as { quick_check: string }[])[0]!.quick_check).not.toBe("ok"); // a full read finds it
    check.close();
    const r = run((o, e) => restoreCommand([h.snapshot, "--vault", "journal", "--as", "journal-back", "--json"], h.home, {}, o, e));
    expect(r.code, r.err).toBe(0);
    const first: string[] = JSON.parse(r.out).reclaim;
    // restoreVault resolves symlinks in home (e.g. when tmpdir() is behind one).
    expect(first[0]).toStartWith(`cp -a ${join(realpathSync(h.home), "vault", "data", "journal")} `);
    expect(first.slice(1)).toEqual(["parachute vault rm journal --yes", "parachute vault rename journal-back journal --yes"]);
    // A damaged header SQLite refuses outright: the same.
    bytes.fill(0x41, 0, 100);
    writeFileSync(live, bytes);
    const again = run((o, e) => restoreCommand([h.snapshot, "--vault", "journal", "--as", "journal-back2", "--json"], h.home, {}, o, e));
    expect(again.code, again.err).toBe(0);
    const reclaim: string[] = JSON.parse(again.out).reclaim;
    expect(reclaim[0]).toStartWith(`cp -a ${join(realpathSync(h.home), "vault", "data", "journal")} `);
    expect(reclaim.slice(1)).toEqual(["parachute vault rm journal --yes", "parachute vault rename journal-back2 journal --yes"]);
  }, 60_000);

  test("a portable export (a tar) into a new vault, with the import's report", () => {
    const h = makeHome();
    // `vault export` writes a folder; the door's download is the same folder as a tar (pax headers for long names).
    const folder = join(h.base, "journal-export");
    const f = core(h.home, ["vault", "export", folder, "--vault", "journal"]);
    expect(f.code, f.stderr).toBe(0);
    const tar = join(h.base, "notes.tar");
    expect(Bun.spawnSync(["tar", "--format=pax", "-cf", tar, "-C", folder, "."]).exitCode).toBe(0);
    const r = run((o, e) => restoreCommand([tar, "--as", "from-export", "--json"], h.home, { ...process.env, HOME: join(h.base, "user") }, o, e));
    expect(r.code, r.err).toBe(0);
    const v = new Database(join(h.home, "vault", "data", "from-export", "vault.db"), { readonly: true });
    expect((v.query("SELECT content FROM notes WHERE id = 'n1'").get() as { content: string } | null)?.content.trim()).toBe("first made-up note");
    v.close();
    expect(r.err).toContain("created 1 note"); // the import's own report
    // The folder itself restores too, under another name.
    const r2 = run((o, e) => restoreCommand([folder, "--as", "from-folder"], h.home, { ...process.env, HOME: join(h.base, "user") }, o, e));
    expect(r2.code, r2.err).toBe(0);
    expect(existsSync(join(h.home, "vault", "data", "from-folder", "vault.db"))).toBe(true);
    const taken = run((o, e) => restoreCommand([tar, "--as", "from-export"], h.home, {}, o, e));
    expect(taken.code).toBe(1);
    expect(taken.err).toContain("already exists");
  }, 120_000);

  test("an export this program can't read, or a file that isn't a tar, leaves no vault and says why in words (T-700 P1-5)", () => {
    const h = makeHome();
    const env = { ...process.env, HOME: join(h.base, "user") };
    const vaults = () => readdirSync(join(h.home, "vault", "data")).filter((n) => !n.startsWith(".")).sort();
    const before = vaults();
    // A newer format: refused before any vault is made, with the formats this program reads; no source, no stack.
    const folder = join(h.base, "newer-export");
    mkdirSync(join(folder, ".parachute"), { recursive: true });
    writeFileSync(join(folder, ".parachute", "vault.yaml"), "export_format_version: 99\n");
    writeFileSync(join(folder, "a.md"), "---\nid: made-up\n---\nmade up\n");
    const tar = join(h.base, "newer.tar");
    expect(Bun.spawnSync(["tar", "-cf", tar, "-C", folder, "."]).exitCode).toBe(0);
    for (const src of [tar, folder]) {
      const r = run((o, e) => restoreCommand([src, "--as", "newer"], h.home, env, o, e));
      expect(r.code).toBe(1);
      expect(r.err).toContain("this export is format 99; this program reads 1, 2, 3 and 4");
      expect(r.err).not.toMatch(/\d+ \| |\bat \w+ \(|portable-md\.ts/); // no source lines, no stack frames
      expect(vaults()).toEqual(before);
    }
    // Not a tar at all: refused as that, its bytes never echoed.
    const junk = join(h.base, "junk.tar");
    writeFileSync(junk, Buffer.from(Array.from({ length: 3000 }, (_, i) => (i * 7919 + 13) % 256)));
    const j = run((o, e) => restoreCommand([junk, "--as", "junk"], h.home, env, o, e));
    expect(j.code).toBe(1);
    expect(j.err).toContain("is not a tar archive (or it is damaged); nothing was changed");
    expect(j.err).not.toMatch(/[\x00-\x08\x0e-\x1f\x7f-\x9f\ufffd]/);
    expect(vaults()).toEqual(before);
  }, 120_000);

  test("an archive entry that would leave its folder, or a link, is refused", () => {
    const dir = mkdtempSync(join(root, "tar-"));
    const evil = join(dir, "evil.tar");
    mkdirSync(join(dir, "src"));
    writeFileSync(join(dir, "src", "a"), "x");
    expect(Bun.spawnSync(["tar", "-cf", evil, "-C", join(dir, "src"), "--transform", "s,^,../../,", "a"]).exitCode).toBe(0);
    expect(() => untar(evil, join(dir, "out"))).toThrow(/would leave/);
    Bun.spawnSync(["ln", "-s", "/etc/passwd", join(dir, "src", "link")]);
    const linked = join(dir, "link.tar");
    expect(Bun.spawnSync(["tar", "-cf", linked, "-C", join(dir, "src"), "link"]).exitCode).toBe(0);
    expect(() => untar(linked, join(dir, "out2"))).toThrow(/not a file or folder/);
  });

  test("Format 4 link_scopes and link.scope survive restore into a fresh home, without colliding on the same home", () => {
    const h = makeHome();
    const env = { ...process.env, HOME: join(h.base, "user") };
    const scope = 'view:{"tags":["work"],"pin":null}';
    const dbPath = join(h.home, "vault", "data", "journal", "vault.db");
    const db = new Database(dbPath);
    // Record vault_id + a body link row and direct link row carrying Format 4 scope metadata.
    const exportedId = "11111111-2222-4333-8444-555555555555";
    db.exec("CREATE TABLE IF NOT EXISTS vault_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    db.prepare("INSERT OR REPLACE INTO vault_meta (key, value) VALUES ('vault_id', ?)").run(exportedId);
    db.run("INSERT OR REPLACE INTO notes (id, content, path, created_at, updated_at) VALUES ('n-scoped', 'See [[Target/Later]].', 'Work/Scoped', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')");
    db.run("INSERT INTO links (source_id, via, relationship, written, text_key, state, target_id, was_id, scope, bound_at, metadata, created_at) VALUES ('n-scoped', 'body', 'wikilink', 'Target/Later', 'target/later', 'missing', NULL, NULL, ?, NULL, '{}', '2026-12-01T00:00:00.000Z')", [scope]);
    db.run("INSERT INTO links (source_id, via, relationship, written, text_key, state, target_id, was_id, scope, bound_at, metadata, created_at) VALUES ('n-scoped', 'direct', 'cites', 'Other/Later', 'other/later', 'missing', NULL, NULL, ?, NULL, '{}', '2026-12-01T00:00:00.000Z')", [scope]);
    db.close();

    const folder = join(h.base, "v4-export");
    const exp = core(h.home, ["vault", "export", folder, "--vault", "journal"]);
    expect(exp.code, exp.stderr).toBe(0);
    expect(readFileSync(join(folder, ".parachute", "vault.yaml"), "utf8")).toContain(`vault_id: ${exportedId}`);
    const tar = join(h.base, "v4.tar");
    expect(Bun.spawnSync(["tar", "--format=pax", "-cf", tar, "-C", folder, "."]).exitCode).toBe(0);

    // 1. Fresh home (no vault holds exportedId): vault_id is adopted and both direct + body link scopes survive.
    const freshBase = join(root, `h${++seq}`);
    const freshHome = join(freshBase, ".parachute");
    mkdirSync(join(freshHome, "vault"), { recursive: true });
    writeFileSync(join(freshHome, "vault", "config.yaml"), `port: ${20000 + Math.floor(Math.random() * 20000)}\n`);
    const freshEnv = { ...process.env, HOME: join(freshBase, "user") };
    const restored = run((o, e) => restoreCommand([tar, "--as", "restored", "--json"], freshHome, freshEnv, o, e));
    expect(restored.code, restored.err).toBe(0);
    const rv = new Database(join(freshHome, "vault", "data", "restored", "vault.db"), { readonly: true });
    expect((rv.query("SELECT value FROM vault_meta WHERE key = 'vault_id'").get() as { value: string } | null)?.value).toBe(exportedId);
    const rLinks = rv.query("SELECT via, relationship, written, scope FROM links WHERE source_id = 'n-scoped' ORDER BY via, written").all() as { via: string; relationship: string; written: string; scope: string | null }[];
    rv.close();
    expect(rLinks).toEqual([
      { via: "body", relationship: "wikilink", written: "Target/Later", scope },
      { via: "direct", relationship: "cites", written: "Other/Later", scope },
    ]);

    // 2. Same home (journal already holds exportedId): restore succeeds without colliding or carrying scopes.
    const sibling = run((o, e) => restoreCommand([tar, "--as", "journal-copy", "--json"], h.home, env, o, e));
    expect(sibling.code, sibling.err).toBe(0);
    expect(sibling.err).toContain("already has this export's vault id; restoring without it");
    const sv = new Database(join(h.home, "vault", "data", "journal-copy", "vault.db"), { readonly: true });
    const hasMeta = sv.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'vault_meta'").get();
    const siblingId = hasMeta ? (sv.query("SELECT value FROM vault_meta WHERE key = 'vault_id'").get() as { value: string } | null)?.value ?? null : null;
    const sLinks = sv.query("SELECT via, written, scope FROM links WHERE source_id = 'n-scoped' ORDER BY via, written").all() as { via: string; written: string; scope: string | null }[];
    sv.close();
    expect(siblingId).not.toBe(exportedId);
    expect(sLinks).toEqual([
      { via: "body", written: "Target/Later", scope: null },
      { via: "direct", written: "Other/Later", scope: null },
    ]);
  }, 120_000);

  test("a restore takes only the vault id it checked, one restore at a time, and reads a busy vault beside the home", () => {
    const h = makeHome();
    const [checked, held] = ["11111111-2222-4333-8444-777777777777", "11111111-2222-4333-8444-888888888888"];
    const setId = (path: string, id: string) => {
      const db = new Database(path);
      db.exec("CREATE TABLE IF NOT EXISTS vault_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
      db.prepare("INSERT OR REPLACE INTO vault_meta (key, value) VALUES ('vault_id', ?)").run(id);
      return db;
    };
    const journal = join(h.home, "vault", "data", "journal", "vault.db");
    setId(journal, checked).close();
    const folder = join(h.base, "export");
    const exp = core(h.home, ["vault", "export", folder, "--vault", "journal"]);
    expect(exp.code, exp.stderr).toBe(0);
    const yamlPath = join(folder, ".parachute", "vault.yaml");
    const yaml = readFileSync(yamlPath, "utf8");
    expect(yaml).toContain(`vault_id: ${checked}`);
    // journal now holds another id and is being written to: its last change is in its WAL, which stays open here
    const busy = setId(journal, "11111111-2222-4333-8444-999999999999");
    busy.exec("PRAGMA journal_mode = WAL");
    busy.prepare("UPDATE vault_meta SET value = ? WHERE key = 'vault_id'").run(held);
    const env = { ...process.env, HOME: join(h.base, "user") };
    const idOf = (name: string) => {
      const db = new Database(join(h.home, "vault", "data", name, "vault.db"), { readonly: true });
      const id = (db.query("SELECT value FROM vault_meta WHERE key = 'vault_id'").get() as { value: string } | null)?.value;
      db.close();
      return id;
    };
    const snap = findSnapshot(h.home, env, runBackup(h.home, { env }).snapshot!);
    const tmp = process.env.TMPDIR;
    try {
      // the export's id changes to journal's once it has been checked: not taken, and no vault stays behind
      const swap = (s: string) => {
        if (s.startsWith("Importing ")) writeFileSync(yamlPath, yaml.replace(checked, held));
      };
      expect(() => restorePortable(h.home, folder, "swapped", env, swap)).toThrow("Nothing was changed");
      expect(existsSync(join(h.home, "vault", "data", "swapped"))).toBe(false);
      // nor when it goes away: the restore said the vault takes it back
      const drop = (s: string) => {
        if (s.startsWith("Importing ")) writeFileSync(yamlPath, yaml.replace(`vault_id: ${checked}\n`, ""));
      };
      writeFileSync(yamlPath, yaml);
      expect(() => restorePortable(h.home, folder, "dropped", env, drop)).toThrow("Nothing was changed");
      writeFileSync(yamlPath, yaml);

      // an export that isn't there, or isn't one, leaves nothing: not even a home
      const none = join(h.base, "no-home");
      mkdirSync(join(h.base, "not-an-export"));
      for (const src of ["no-such-export", "not-an-export"]) expect(() => restorePortable(none, join(h.base, src), "x", env)).toThrow();
      expect(existsSync(none)).toBe(false);

      // a second restore of the same export while the first is between its check and its import: refused, no vault made.
      // The system's temp folder is of no use here, so journal is read in a scratch folder beside the home.
      process.env.TMPDIR = join(h.base, "no-such-folder");
      let second: unknown;
      const both = (s: string) => {
        if (!s.startsWith("Importing ")) return;
        try {
          restorePortable(h.home, folder, "second", env);
        } catch (e) {
          second = e;
        }
        // one vault out of a snapshot brings its id along too, so it waits its turn as well
        expect(() => restoreVault(h.home, snap, "journal", "third", env)).toThrow("another restore is running on this home");
      };
      restorePortable(h.home, folder, "first", env, both);
      expect(String(second)).toContain("another restore is running on this home");
      expect(existsSync(join(h.home, "vault", "data", "second"))).toBe(false);
      expect(idOf("first")).toBe(checked);
    } finally {
      if (tmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = tmp;
      busy.close();
    }
  }, 120_000);

  /** An export of a home's journal, saying it is another vault's when `id` is given (so a restore takes the id back). */
  const exportJournal = (h: { base: string; home: string }, id?: string) => {
    const folder = join(h.base, `export-${++seq}`);
    const exp = core(h.home, ["vault", "export", folder, "--vault", "journal"]);
    expect(exp.code, exp.stderr).toBe(0);
    const yamlPath = join(folder, ".parachute", "vault.yaml");
    if (id) writeFileSync(yamlPath, readFileSync(yamlPath, "utf8").replace(/^vault_id: .*$/m, `vault_id: ${id}`));
    return { folder, yamlPath, yaml: readFileSync(yamlPath, "utf8") };
  };
  const OTHER_ID = "11111111-2222-4333-8444-555555555555";
  /** Every name in vault/data, the hidden ones too: a restore's staging that stayed behind shows here. */
  const dataOf = (home: string) => readdirSync(join(home, "vault", "data")).sort();

  test("an export is imported out of sight: the vault is there whole or not at all, and a failed import leaves nothing", () => {
    const h = makeHome();
    const env = { ...process.env, HOME: join(h.base, "user") };
    const before = dataOf(h.home);
    const config = () => readFileSync(join(h.home, "vault", "config.yaml"), "utf8");
    const was = config();
    for (const id of [undefined, OTHER_ID]) {
      const { folder, yamlPath, yaml } = exportJournal(h, id);
      let seen: string[] | undefined;
      let listed = "";
      const during = (s: string) => {
        if (!s.startsWith("Importing ")) return;
        seen = dataOf(h.home).filter((n) => !n.startsWith("."));
        listed = core(h.home, ["vault", "list"]).stdout;
        writeFileSync(yamlPath, yaml.replace(/^export_format_version: .*$/m, "export_format_version: 99"));
      };
      expect(() => restorePortable(h.home, folder, "private", env, during)).toThrow("Nothing was changed");
      expect(seen).toEqual(before);
      expect(listed).not.toContain("private");
      expect(dataOf(h.home)).toEqual(before);
      expect(config()).toBe(was);

      // the same export, whole: published, registered, with nothing of its staging left in it or beside it
      writeFileSync(yamlPath, yaml);
      const name = id ? "with-id" : "without-id";
      let done: string[] = [];
      let copied: string[] = [];
      // the import's report comes when the whole vault is in its staging folder, before it is moved into place
      restorePortable(h.home, folder, name, env, (s) => {
        if (!s.trim().startsWith("created ")) return;
        done = dataOf(h.home);
        copied = Object.keys(findSnapshot(h.home, env, runBackup(h.home, { env }).snapshot!).manifest.files);
      });
      expect(done.filter((n) => !n.startsWith("."))).toEqual(before);
      expect(done.filter((n) => n.startsWith(`.restoring-${name}-`)).length).toBe(1);
      expect(copied).toContain("vault/data/journal/vault.db");
      expect(copied.filter((rel) => rel.includes(".restoring-"))).toEqual([]); // no backup takes a restore's staging
      before.push(name);
      before.sort();
      expect(dataOf(h.home)).toEqual(before);
      const dir = join(h.home, "vault", "data", name);
      expect(Bun.spawnSync(["grep", "-rlF", ".restoring-", dir]).stdout.toString()).toBe("");
      expect(statSync(dir).mode & 0o077).toBe(0);
      expect(readFileSync(join(h.home, "services.json"), "utf8")).toContain(`/vault/${name}`);
      const db = new Database(join(dir, "vault.db"), { readonly: true });
      expect(db.query("SELECT count(*) AS n FROM notes").get()).toEqual({ n: 1 });
      db.close();
      expect(readFileSync(join(dir, "assets", "2026-12-01", "photo.png"), "utf8")).toBe("made-up image bytes");
    }
  }, 120_000);

  test("whatever takes the new vault's name while an export is imported is kept as it is, whether the import works or fails", () => {
    const h = makeHome();
    const env = { ...process.env, HOME: join(h.base, "user") };
    const at = (name: string) => join(h.home, "vault", "data", name);
    let writer: Database | undefined;
    const takers: [string, (dir: string) => void, (dir: string) => void][] = [
      ["committed", (dir) => {
        mkdirSync(dir);
        const db = new Database(join(dir, "vault.db"));
        db.run("CREATE TABLE theirs (v TEXT)");
        db.run("INSERT INTO theirs VALUES ('theirs')");
        db.close();
      }, (dir) => {
        const db = new Database(join(dir, "vault.db"), { readonly: true });
        expect(db.query("SELECT v FROM theirs").all()).toEqual([{ v: "theirs" }]);
        db.close();
      }],
      ["writing", (dir) => {
        mkdirSync(dir);
        writer = new Database(join(dir, "vault.db"));
        writer.exec("BEGIN IMMEDIATE; CREATE TABLE theirs (v TEXT)");
      }, (dir) => {
        writer!.exec("COMMIT");
        writer!.close();
        expect(statSync(join(dir, "vault.db")).size).toBeGreaterThan(0);
      }],
      ["empty", (dir) => mkdirSync(dir), (dir) => expect(readdirSync(dir)).toEqual([])],
      ["link", (dir) => symlinkSync(join(h.base, "no-such-disk"), dir), (dir) => expect(lstatSync(dir).isSymbolicLink()).toBe(true)],
    ];
    for (const fails of [false, true]) {
      for (const [kind, take, kept] of takers) {
        const { folder, yamlPath, yaml } = exportJournal(h, OTHER_ID);
        const name = `${kind}-${fails ? "fails" : "works"}`;
        const during = (s: string) => {
          if (!s.startsWith("Importing ")) return;
          take(at(name));
          if (fails) writeFileSync(yamlPath, yaml.replace(/^export_format_version: .*$/m, "export_format_version: 99"));
        };
        expect(() => restorePortable(h.home, folder, name, env, during), name).toThrow(fails ? "the import stopped" : "appeared while this ran");
        kept(at(name));
        expect(dataOf(h.home).filter((n) => n.startsWith(".restoring-")), name).toEqual([]);
      }
    }
  }, 240_000);

  test("an export isn't restored into a home a newer Parachute wrote, or while another command holds the home", () => {
    const h = makeHome();
    const env = { ...process.env, HOME: join(h.base, "user") };
    const { folder } = exportJournal(h);
    const before = dataOf(h.home);
    // another command, still running when the import is done: `vault rename`, say, holds this lock shared
    let other: Database | undefined;
    const during = (s: string) => {
      if (!s.startsWith("Importing ")) return;
      other = new Database(join(h.home, "run", "release.lock"));
      other.exec("BEGIN");
      other.query("SELECT count(*) FROM sqlite_master").get();
    };
    expect(() => restorePortable(h.home, folder, "beside", env, during)).toThrow("another parachute command is running on this home");
    other!.close();
    expect(dataOf(h.home)).toEqual(before);

    const db = new Database(join(h.home, "vault", "data", "journal", "vault.db"));
    db.run("INSERT INTO schema_version (version, applied_at) VALUES (9999, '2026-12-01')");
    db.close();
    expect(() => restorePortable(h.home, folder, "newer", env)).toThrow("written by a newer Parachute");
    expect(dataOf(h.home)).toEqual(before);
  }, 120_000);

  test("on a home that keeps its vaults in an older folder, a restored vault joins them: none is hidden, whether it works or fails", () => {
    for (const older of ["vaults", "vault/vaults"]) {
      const h = makeHome();
      const env = { ...process.env, HOME: join(h.base, "user") };
      const { folder, yamlPath, yaml } = exportJournal(h);
      const snap = findSnapshot(h.home, env, h.snapshot);
      const listed = () => core(h.home, ["vault", "list"]).stdout;
      const back = () => renameSync(join(h.home, "vault", "data"), join(h.home, older));
      back();
      const stop = (s: string) => {
        if (s.startsWith("Importing ")) writeFileSync(yamlPath, yaml.replace(/^export_format_version: .*$/m, "export_format_version: 99"));
      };
      expect(() => restorePortable(h.home, folder, "fresh", env, stop), older).toThrow("Nothing was changed");
      expect(listed(), older).toContain("journal");
      writeFileSync(yamlPath, yaml);
      back();
      for (const restore of [() => restorePortable(h.home, folder, "journal", env), () => restoreVault(h.home, snap, "journal", "journal", env)]) {
        expect(restore, older).toThrow("a vault named journal already exists");
      }
      expect(existsSync(join(h.home, "vault", "data")), older).toBe(false); // refused before anything was moved
      restorePortable(h.home, folder, "fresh", env);
      expect(listed(), older).toContain("journal");
      expect(listed(), older).toContain("fresh");
      expect(readFileSync(join(h.home, "vault", "config.yaml"), "utf8"), older).toContain("default_vault: journal");
      back();
      restoreVault(h.home, snap, "journal", "copy", env);
      for (const v of ["journal", "fresh", "copy"]) expect(listed(), older).toContain(v);
    }
  }, 240_000);

  /** The shared-ASSETS_DIR tests restore both ways: from an export, and one vault out of a snapshot. */
  const bothWays = (h: { base: string; home: string }, env: NodeJS.ProcessEnv) => {
    const { folder } = exportJournal(h, OTHER_ID);
    const snap = findSnapshot(h.home, {}, runBackup(h.home, { env: {} }).snapshot!);
    return [
      ["export", (as: string) => restorePortable(h.home, folder, as, env)],
      ["snapshot", (as: string) => restoreVault(h.home, snap, "journal", as, env)],
    ] as const;
  };
  /** What a vault's own server would hand out for an attachment row of the restored vault. */
  const served = (h: { base: string; home: string }, vault: string, env: NodeJS.ProcessEnv) => {
    const script = `const c = require("@openparachute/vault/src/config.ts"); c.loadEnvFile();
      const { confineAssetPath } = require("@openparachute/vault/src/asset-paths.ts");
      const db = new (require("bun:sqlite").Database)(c.vaultDbPath("${vault}"), { readonly: true });
      const { readFileSync } = require("node:fs");
      console.log(JSON.stringify(db.query("SELECT path FROM attachments ORDER BY path").all().map((a) => readFileSync(confineAssetPath(c.assetsDir("${vault}"), a.path), "utf8"))));`;
    const r = Bun.spawnSync([process.execPath, "-e", script], { cwd: import.meta.dir, env: { ...env, PARACHUTE_HOME: h.home }, stdout: "pipe", stderr: "pipe" });
    expect(r.exitCode, r.stderr.toString()).toBe(0);
    return JSON.parse(r.stdout.toString()) as string[];
  };

  test("one vault, or an export, isn't restored where its attachments would share a folder with another vault's", () => {
    const h = makeHome();
    const base = { ...process.env, HOME: join(h.base, "user") } as NodeJS.ProcessEnv;
    delete base.ASSETS_DIR;
    const data = join(h.home, "vault", "data");
    const shared = join(h.base, "shared");
    mkdirSync(join(shared, "2026-12-01"), { recursive: true });
    writeFileSync(join(shared, "2026-12-01", "photo.png"), "made-up image bytes"); // the same bytes, and still not used
    const { folder } = exportJournal(h, OTHER_ID);
    const snap = findSnapshot(h.home, {}, h.snapshot);
    const refused = (env: NodeJS.ProcessEnv, says: RegExp, home = h.home) => {
      const before = existsSync(home) ? dataOf(home) : [];
      for (const [way, restore] of [["export", () => restorePortable(home, folder, "fresh", env)], ["snapshot", () => restoreVault(home, snap, "journal", "fresh", env)]] as const) {
        expect(restore, way).toThrow(says);
        expect(restore, way).toThrow(/Nothing was changed.*parachute restore <snapshot>.*PARACHUTE_HOME/s); // what to do instead
        expect(existsSync(home) ? dataOf(home) : [], way).toEqual(before);
      }
    };
    refused({ ...base, ASSETS_DIR: shared }, /ASSETS_DIR is .*shared.*outside the vault's own folder/);
    refused({ ...base, ASSETS_DIR: shared }, /outside the vault's own folder/, join(h.base, "other", ".parachute")); // with no vault there yet, too
    refused({ ...base, ASSETS_DIR: join(data, "fresh", "files") }, /the vault journal/); // ASSETS_DIR is one folder for every vault
    refused({ ...base, ASSETS_DIR: join(data, "fresh") }, /outside the vault's own folder/, join(h.base, "other", ".parachute")); // among its own files
    for (const ASSETS_DIR of ["files", ""]) refused({ ...base, ASSETS_DIR }, /ASSETS_DIR.*full path/);
    writeFileSync(join(h.home, "vault", ".env"), `ASSETS_DIR=${shared}\n`);
    refused(base, /outside the vault's own folder/);
    rmSync(join(h.home, "vault", ".env"));
    // Another vault's assets/ that leads into the restored vault's, there or not yet.
    mkdirSync(join(data, "other"));
    symlinkSync(join("..", "fresh", "assets"), join(data, "other", "assets"));
    refused(base, /the vault other/);
    rmSync(join(data, "other"), { recursive: true });
    expect(readdirSync(shared, { recursive: true }).sort()).toEqual(["2026-12-01", "2026-12-01/photo.png"]);

    // The way out it names: a home of its own.
    const apart = { base: h.base, home: join(h.base, "apart", ".parachute") };
    restoreVault(apart.home, snap, "journal", "fresh", base);
    expect(served(apart, "fresh", base)).toEqual(["made-up image bytes"]);
    for (const [way, restore] of bothWays(h, base)) {
      restore(way); // and here, without ASSETS_DIR
      expect(served(h, way, base), way).toEqual(["made-up image bytes"]);
    }
  }, 240_000);

  test("a restored vault's attachments are where its server reads them: ASSETS_DIR inside it, or vault/ on another disk", () => {
    const h = makeHome();
    const base = { ...process.env, HOME: join(h.base, "user") } as NodeJS.ProcessEnv;
    delete base.ASSETS_DIR;
    const long = `2026-12-01/${"n".repeat(240)}.png`;
    attach(h.home, "journal", "n1", long, "made-up long-named bytes");
    attach(h.home, "journal", "n1", "2026-12-01/./other.png", "made-up other bytes"); // one file, spelled another way
    const { folder } = exportJournal(h, OTHER_ID);
    const snap = findSnapshot(h.home, {}, runBackup(h.home, { env: {} }).snapshot!);
    const all = ["made-up other bytes", "made-up long-named bytes", "made-up image bytes"];
    const into = [(home: string, as: string, env: NodeJS.ProcessEnv) => void restorePortable(home, folder, as, env), (home: string, as: string, env: NodeJS.ProcessEnv) => void restoreVault(home, snap, "journal", as, env)];
    for (const [i, restore] of into.entries()) {
      for (const [kind, at] of [["files", "files"], ["nested", "assets/deep"], ["linked", "files"]] as const) {
        const alone = { base: h.base, home: join(h.base, `alone-${kind}-${i}`, ".parachute") };
        mkdirSync(alone.home, { recursive: true });
        symlinkSync(alone.home, `${alone.home}-link`);
        const env = { ...base, ASSETS_DIR: join(kind === "linked" ? `${alone.home}-link` : alone.home, "vault", "data", "fresh", at) };
        restore(alone.home, "fresh", env);
        expect(served(alone, "fresh", env), kind).toEqual(all);
      }
    }
    // vault/, or vault/data, on another disk behind a link; and records whose attachments no file can be at.
    const data = join(h.home, "vault", "data");
    const db = new Database(join(data, "journal", "vault.db"));
    for (const [i, path] of ["2026-12-01", "2026-12-01/photo.png/x", `2026-12-01/${"n".repeat(300)}`].entries()) {
      db.run("INSERT INTO attachments (id, note_id, path, mime_type, created_at) VALUES (?, 'n1', ?, 'image/png', '2026-12-01')", [`odd-${i}`, path]);
    }
    db.close();
    for (const [kind, at] of [["data", data], ["vault", join(h.home, "vault")]] as const) {
      renameSync(at, join(h.base, `disk-${kind}`));
      symlinkSync(join(h.base, `disk-${kind}`), at);
      for (const [way, restore] of bothWays(h, base)) {
        restore(`on-${kind}-${way}`);
        expect(readFileSync(join(data, `on-${kind}-${way}`, "assets", "2026-12-01", "photo.png"), "utf8"), way).toBe("made-up image bytes");
      }
    }
  }, 400_000);

  /** A home whose vaults keep their attachments in one folder outside it, backed up from there. */
  const sharing = () => {
    const h = makeHome();
    const shared = join(h.base, "shared");
    renameSync(join(h.home, "vault", "data", "journal", "assets"), shared);
    const env = { ...process.env, HOME: join(h.base, "user"), ASSETS_DIR: shared } as NodeJS.ProcessEnv;
    const b = runBackup(h.home, { env });
    expect(b.files_missing, b.error).toBe(0);
    return { ...h, shared, photo: join(shared, "2026-12-01", "photo.png"), env, whole: () => run((o, e) => restoreCommand([b.snapshot!, "--yes"], h.home, env, o, e)) };
  };
  /** Nothing of a whole-home restore is there: no home moved aside, no staged copy, no rescue. */
  const untouched = (h: { base: string; home: string }) => {
    expect(readdirSync(h.base).filter((n) => /restor/.test(n))).toEqual([]);
    expect(existsSync(join(h.home, "vault", "data", "journal", "vault.db"))).toBe(true);
  };

  test("the whole home, with a shared ASSETS_DIR: a different file there stops it, named; the same is used, a missing one added", () => {
    const h = sharing();
    writeFileSync(h.photo, "somebody else's bytes");
    const r = h.whole();
    expect(r.code).toBe(1);
    // restoreHome resolves symlinks in the shared ASSETS_DIR (e.g. when tmpdir() is behind one).
    expect(r.err).toContain(`${realpathSync(h.photo)} is there already, with other content`);
    expect(r.err).toContain("Nothing was changed");
    expect(readFileSync(h.photo, "utf8")).toBe("somebody else's bytes");
    untouched(h);
    writeFileSync(h.photo, "made-up image bytes");
    const same = h.whole();
    expect(same.code, same.err).toBe(0);
    expect(same.out).toContain("1 already in the shared assets folder");
    rmSync(h.shared, { recursive: true });
    const added = h.whole();
    expect(added.code, added.err).toBe(0);
    expect(added.out).toContain("1 attachment file put back");
    expect(readFileSync(h.photo, "utf8")).toBe("made-up image bytes");
    expect(readdirSync(dirname(h.photo))).toEqual(["photo.png"]);
  }, 120_000);

  test("the whole home, with a shared ASSETS_DIR: nothing is read or written through a link below it, which may be a link itself", () => {
    const h = sharing();
    const outside = join(h.base, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "photo.png"), "made-up image bytes");
    for (const lay of [
      () => symlinkSync(outside, dirname(h.photo)),
      () => (mkdirSync(dirname(h.photo)), symlinkSync(join(outside, "photo.png"), h.photo)),
      () => (mkdirSync(dirname(h.photo)), symlinkSync(join(outside, "new.png"), h.photo)),
    ]) {
      rmSync(dirname(h.photo), { recursive: true, force: true });
      lay();
      const r = h.whole();
      expect(r.code).toBe(1);
      expect(r.err).toMatch(/is a link.*Nothing was changed/s);
      expect(readdirSync(outside)).toEqual(["photo.png"]);
      untouched(h);
    }
    rmSync(dirname(h.photo), { recursive: true, force: true });
    renameSync(h.shared, join(h.base, "disk"));
    symlinkSync(join(h.base, "disk"), h.shared);
    const r = h.whole();
    expect(r.code, r.err).toBe(0);
    expect(readFileSync(h.photo, "utf8")).toBe("made-up image bytes");
  }, 120_000);

  test("the whole home, with one assets folder inside it for two vaults: both come back, by whatever name ASSETS_DIR says it", () => {
    const h = makeHome();
    expect(core(h.home, ["vault", "create", "second", "--no-mirror", "--json"]).code).toBe(0);
    note(h.home, "second", "n1", "made-up note");
    const inside = join(h.home, "vault", "files");
    symlinkSync(h.home, join(h.base, "home-link"));
    for (const v of ["journal", "second"]) {
      const db = new Database(join(h.home, "vault", "data", v, "vault.db"));
      db.run("INSERT INTO attachments (id, note_id, path, mime_type, created_at) VALUES ('both', 'n1', '2026-12-02/both.png', 'image/png', '2026-12-02')");
      db.close();
    }
    mkdirSync(join(inside, "2026-12-02"), { recursive: true });
    writeFileSync(join(inside, "2026-12-02", "both.png"), "made-up bytes of both");
    for (const ASSETS_DIR of [inside, join(h.base, "home-link", "vault", "files")]) {
      const env = { ...process.env, HOME: join(h.base, "user"), ASSETS_DIR };
      const b = runBackup(h.home, { env });
      const r = run((o, e) => restoreCommand([b.snapshot!, "--yes"], h.home, env, o, e));
      expect(r.code, r.err).toBe(0);
      expect(readFileSync(join(inside, "2026-12-02", "both.png"), "utf8"), ASSETS_DIR).toBe("made-up bytes of both");
    }
  }, 120_000);

  test("a file is made only where there is none: one that came meanwhile, or a link, is left as it is", () => {
    const dir = join(root, `exclusive-${++seq}`);
    mkdirSync(dir);
    const src = join(dir, "src");
    writeFileSync(src, "made-up bytes");
    const sha = createHash("sha256").update("made-up bytes").digest("hex");
    writeFileSync(join(dir, "taken"), "came meanwhile");
    symlinkSync(join(dir, "nowhere"), join(dir, "link"));
    const noLinks = () => {
      throw Object.assign(new Error("EPERM: no hard links on this disk"), { code: "EPERM" });
    };
    const makers = {
      copyChecked,
      addWhole: (...a: [string, string, string, string, string]) => addWhole(".restoring-x-", ...a),
      "addWhole without hard links": (...a: [string, string, string, string, string]) => addWhole(".restoring-x-", ...a, noLinks),
    };
    for (const [how, make] of Object.entries(makers)) {
      for (const name of ["taken", "link"]) expect(() => make(dir, src, join(dir, name), sha, name), how).toThrow("EEXIST");
      expect(() => make(dir, join(dir, "link"), join(dir, "from-link"), sha, "from-link"), how).toThrow("is a link");
      expect(() => make(dir, src, join(dir, "bad"), "0".repeat(64), "bad"), how).toThrow("doesn't match");
      make(dir, src, join(dir, "new"), sha, "new");
      expect(statSync(join(dir, "new")).mode & 0o777).toBe(0o600);
      expect(readFileSync(join(dir, "new"), "utf8")).toBe("made-up bytes");
      expect(readdirSync(dir).sort(), how).toEqual(["link", "new", "src", "taken"]);
      rmSync(join(dir, "new"));
    }
    expect(readFileSync(join(dir, "taken"), "utf8")).toBe("came meanwhile");
  });

  test("a file is copied from what was opened and checked: one put in its place meanwhile is never read", async () => {
    const dir = join(root, `swapped-${++seq}`);
    mkdirSync(dir);
    const src = join(dir, "src");
    writeFileSync(join(dir, "good"), "made-up bytes");
    writeFileSync(join(dir, "outside"), "not the backup's");
    copyFileSync(join(dir, "good"), src);
    // A program that keeps putting the file, then a link, in its place.
    const swapper = Bun.spawn([process.execPath, "-e", `const fs = require("fs"); const d = process.argv[1]; console.log("on");
      for (;;) { fs.symlinkSync(d + "/outside", d + "/l"); fs.renameSync(d + "/l", d + "/src"); fs.linkSync(d + "/good", d + "/g"); fs.renameSync(d + "/g", d + "/src"); try { fs.unlinkSync(d + "/g"); } catch {} }`, dir], { stdout: "pipe" });
    try {
      await swapper.stdout.getReader().read();
      const sha = createHash("sha256").update("made-up bytes").digest("hex");
      const said = new Set<string>();
      for (let i = 0; i < 5000; i++) {
        try {
          copyChecked(dir, src, join(dir, "copy"), sha, "src");
          said.add("copied");
        } catch (e) {
          said.add(/doesn't match/.test(String(e)) ? "read the other file" : "refused");
        }
        rmSync(join(dir, "copy"), { force: true });
      }
      expect([...said].sort()).toEqual(["copied", "refused"]);
    } finally {
      swapper.kill();
      await swapper.exited;
    }
  }, 60_000);

  test("the whole home, with a shared ASSETS_DIR: one killed while it copies leaves no partial file by its name, and the next run finishes", async () => {
    const h = sharing();
    const day = join(h.shared, "2026-12-09");
    const db = new Database(join(h.home, "vault", "data", "journal", "vault.db"));
    db.run("INSERT INTO attachments (id, note_id, path, mime_type, created_at) VALUES ('big', 'n1', '2026-12-09/big.bin', 'image/png', '2026-12-09')");
    db.close();
    mkdirSync(day);
    const bytes = Buffer.alloc(200 << 20, 7);
    writeFileSync(join(day, "big.bin"), bytes);
    const b = runBackup(h.home, { env: h.env });
    rmSync(day, { recursive: true });
    const args = [process.execPath, CORE, "restore", b.snapshot!, "--yes"];
    const env = { ...h.env, PARACHUTE_HOME: h.home };
    const one = Bun.spawn(args, { env, stdout: "ignore", stderr: "ignore" });
    while (one.exitCode === null && !(existsSync(day) && readdirSync(day).length)) await Bun.sleep(1);
    one.kill("SIGKILL");
    await one.exited;
    expect(one.signalCode).toBe("SIGKILL");
    expect(existsSync(join(day, "big.bin"))).toBe(false);
    expect(readdirSync(day)).toHaveLength(1); // what it was writing
    writeFileSync(join(day, ".restoring-somebody-elses"), "left alone");
    const two = Bun.spawnSync(args, { env, stdout: "pipe", stderr: "pipe" });
    expect(two.exitCode, two.stderr.toString()).toBe(0);
    expect(readdirSync(day).sort()).toEqual([".restoring-somebody-elses", "big.bin"]);
    expect(readFileSync(join(day, "big.bin")).equals(bytes)).toBe(true);
  }, 120_000);

  test("the whole home: a snapshot's own vault/.env can't send its attachments out of the home, unless the environment says so", () => {
    const h = makeHome();
    const base = { ...process.env, HOME: join(h.base, "user") } as NodeJS.ProcessEnv;
    delete base.ASSETS_DIR;
    const outside = join(h.base, "outside");
    const backed = (set: string) => {
      writeFileSync(join(h.home, "vault", ".env"), `${set}\n`);
      return runBackup(h.home, { env: {} }).snapshot!;
    };
    renameSync(join(h.home, "vault", "data", "journal", "assets"), outside);
    const whole = (snap: string, env: NodeJS.ProcessEnv) => run((o, e) => restoreCommand([snap, "--yes"], h.home, env, o, e));
    for (const set of [`ASSETS_DIR=${outside}`, `ASSETS_DIR = "${outside}" `, `ASSETS_DIR=${join(h.home, "..", "outside")}`, "ASSETS_DIR=files", "ASSETS_DIR=", `ASSETS_DIR=/any\r/..${outside}`]) {
      const snap = backed(set);
      const kept = join(h.base, "kept");
      renameSync(outside, kept);
      rmSync(join(h.home, "vault", ".env")); // the snapshot's own, not the home's
      const r = whole(snap, base);
      expect(r.code, set).toBe(1);
      expect(r.err, set).toMatch(/vault\/\.env sets ASSETS_DIR to .*isn't a full path inside the home.*Nothing was changed.*ASSETS_DIR=/s);
      expect(existsSync(outside), set).toBe(false);
      untouched(h);
      if (/^ASSETS_DIR ?= ?"?\//.test(set) && !set.includes("\r")) {
        // The command it says to run works, for a snapshot named by its path too.
        const path = join(h.base, "copy", "snapshots", snap);
        cpSync(join(h.dir, "snapshots", snap), path, { recursive: true });
        cpSync(join(h.dir, "files"), join(h.base, "copy", "files"), { recursive: true });
        const [, dir, arg] = /: ASSETS_DIR=(\S+) parachute restore (\S+)\s*$/.exec(whole(path, base).err)!;
        expect([dir, arg]).toEqual([outside, path]);
        expect(r.err).toMatch(new RegExp(`parachute restore ${snap}\\s*$`));
        const said = whole(snap, { ...base, ASSETS_DIR: dir });
        expect(said.code, said.err).toBe(0);
        expect(readFileSync(join(outside, "2026-12-01", "photo.png"), "utf8")).toBe("made-up image bytes");
        for (const n of readdirSync(h.base)) if (/before-restore|rescue/.test(n)) rmSync(join(h.base, n), { recursive: true });
        rmSync(outside, { recursive: true });
      }
      renameSync(kept, outside);
    }
    // One in the home's older place, which the vault moves to vault/.env when it first runs.
    writeFileSync(join(h.home, ".env"), `ASSETS_DIR=${outside}\n`);
    const old = runBackup(h.home, { env: {} }).snapshot!;
    rmSync(join(h.home, ".env"));
    const o = whole(old, base);
    expect(o.code, o.out).toBe(1);
    expect(o.err).toContain("isn't a full path inside the home");
    // Inside the home it is the snapshot's to say.
    renameSync(outside, join(h.home, "vault", "files"));
    const r = whole(backed(`ASSETS_DIR=${join(h.home, "vault", "files")}`), base);
    expect(r.code, r.err).toBe(0);
    expect(readFileSync(join(h.home, "vault", "files", "2026-12-01", "photo.png"), "utf8")).toBe("made-up image bytes");
  }, 120_000);

  test("run in a folder of the backup, a restore takes no setting from a .env there, and runs nothing a bunfig.toml there names", () => {
    const h = makeHome();
    const outside = join(h.base, "outside");
    const ran = join(h.base, "ran");
    writeFileSync(join(h.home, "vault", ".env"), `ASSETS_DIR=${outside}\n`);
    renameSync(join(h.home, "vault", "data", "journal", "assets"), outside);
    const snap = join(h.dir, "snapshots", runBackup(h.home, { env: {} }).snapshot!);
    rmSync(outside, { recursive: true });
    writeFileSync(join(h.dir, ".env"), `ASSETS_DIR=${outside}\n`);
    writeFileSync(join(h.dir, "preload.ts"), `require("node:fs").appendFileSync(${JSON.stringify(ran)}, "x");\n`);
    writeFileSync(join(h.dir, "bunfig.toml"), 'preload = ["./preload.ts"]\n');
    const env = { ...process.env, HOME: join(h.base, "user"), PARACHUTE_HOME: h.home } as NodeJS.ProcessEnv;
    delete env.ASSETS_DIR;
    const cli = (...args: string[]) => {
      const r = Bun.spawnSync([join(dirname(CORE), "..", "bin", "parachute"), ...args], { cwd: h.dir, env, stdout: "pipe", stderr: "pipe" });
      return { code: r.exitCode, err: r.stderr.toString() };
    };
    const r = cli("restore", snap, "--yes");
    expect(r.code, r.err).toBe(1);
    expect(r.err).toContain("isn't a full path inside the home");
    expect(existsSync(outside)).toBe(false);
    untouched(h);
    expect(cli("backup", "verify", snap).code).toBe(0);
    // An export runs the vault's own commands too.
    rmSync(join(h.home, "vault", ".env"));
    const folder = join(h.base, "export");
    expect(core(h.home, ["vault", "export", folder, "--vault", "journal"]).code).toBe(0);
    const p = cli("restore", folder, "--as", "again");
    expect(p.code, p.err).toBe(0);
    expect(existsSync(ran)).toBe(false);
  }, 120_000);

  test("one vault out of a snapshot: beside its original it gets an id of its own and no key's view of a link; without it, it keeps both", () => {
    const h = makeHome();
    const env = { ...process.env, HOME: join(h.base, "user") } as NodeJS.ProcessEnv;
    delete env.ASSETS_DIR;
    const id = "11111111-2222-4333-8444-666666666666";
    const scope = 'view:{"tags":["work"],"pin":null}';
    const live = (fn: (db: Database) => void) => {
      const db = new Database(join(h.home, "vault", "data", "journal", "vault.db"));
      fn(db);
      db.close();
    };
    const says = (home: string, name: string) => {
      const db = new Database(join(home, "vault", "data", name, "vault.db"), { readonly: true });
      const r = {
        id: (db.query("SELECT value FROM vault_meta WHERE key = 'vault_id'").get() as { value: string } | null)?.value,
        links: db.query("SELECT written, state, target_id AS target, scope FROM links ORDER BY written").all(),
      };
      db.close();
      return r;
    };
    // A narrow key's link to a record it couldn't see waits, though the record is there.
    note(h.home, "journal", "hidden", "made-up", "Hidden/Plan");
    live((db) => {
      db.exec("CREATE TABLE IF NOT EXISTS vault_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
      for (const [words, key] of [["Hidden/Plan", "hidden/plan"], ["Not/There", "not/there"]]) {
        db.run("INSERT INTO links (source_id, via, relationship, written, text_key, state, target_id, was_id, scope, bound_at, metadata, created_at) VALUES ('n1', 'direct', 'cites', ?, ?, 'missing', NULL, NULL, ?, NULL, '{}', '2026-12-01')", [words!, key!, scope]);
      }
    });
    const waiting = [{ written: "Hidden/Plan", state: "missing", target: null, scope }, { written: "Not/There", state: "missing", target: null, scope }];
    const plain = [{ written: "Hidden/Plan", state: "bound", target: "hidden", scope: null }, { written: "Not/There", state: "missing", target: null, scope: null }];
    for (const has of [false, true]) { // a vault has an id only once something asked for it
      if (has) live((db) => db.prepare("INSERT INTO vault_meta (key, value) VALUES ('vault_id', ?)").run(id));
      const snap = findSnapshot(h.home, {}, runBackup(h.home, { env: {} }).snapshot!);
      const said: string[] = [];
      restoreVault(h.home, snap, "journal", `beside-${has}`, env, (s) => said.push(s));
      const beside = says(h.home, `beside-${has}`);
      expect(beside.id).toMatch(/^[0-9a-f-]{36}$/);
      expect(beside.id).not.toBe(id);
      expect(beside.links).toEqual(plain);
      expect(said.join("\n")).toContain("no longer held to that key's view");
      expect(says(h.home, "journal").links).toEqual(waiting);
      if (!has) { // renamed since: with no id to look for, any vault here may be the one it came from
        const [was, now] = ["journal", "diary"].map((n) => join(h.home, "vault", "data", n));
        renameSync(was!, now!);
        restoreVault(h.home, snap, "journal", "beside-renamed", env, (s) => said.push(s));
        renameSync(now!, was!);
        expect(says(h.home, "beside-renamed").links).toEqual(plain);
      }
      const alone = join(h.base, `alone-${has}`, ".parachute");
      restoreVault(alone, snap, "journal", "back", env);
      expect(says(alone, "back")).toEqual({ id: has ? id : undefined, links: waiting });
    }
  }, 120_000);

  test("a lost vault, where vaults share ASSETS_DIR: doctor and status suggest the whole home, and doctor's fix, run as given, works", () => {
    const base = { ...process.env, PORT: "1" } as NodeJS.ProcessEnv; // no hub of this machine's is asked
    delete base.ASSETS_DIR;
    for (const where of ["environment", "vault/.env"]) {
      const h = makeHome();
      const shared = join(h.base, "shared files");
      mkdirSync(join(shared, "2026-12-01"), { recursive: true });
      copyFileSync(join(h.home, "vault", "data", "journal", "assets", "2026-12-01", "photo.png"), join(shared, "2026-12-01", "photo.png"));
      const env = { ...base, HOME: join(h.base, "user"), PARACHUTE_HOME: h.home, PATH: `${join(import.meta.dir, "..", "bin")}:${process.env.PATH}` } as NodeJS.ProcessEnv;
      if (where === "environment") env.ASSETS_DIR = shared;
      else writeFileSync(join(h.home, "vault", ".env"), `ASSETS_DIR="${shared}"\n`);
      const snap = runBackup(h.home, { env: where === "environment" ? { ASSETS_DIR: shared } : {} });
      expect(snap.result, snap.error).toBe("ok");
      const db = join(h.home, "vault", "data", "journal", "vault.db");
      for (const f of ["", "-wal", "-shm"]) rmSync(db + f, { force: true });
      const run = (cmd: string) => {
        const r = Bun.spawnSync(["bash", "-c", cmd], { env, stdout: "pipe", stderr: "pipe" });
        return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
      };
      expect(run(`parachute restore ${snap.snapshot} --vault journal --as journal-recovered`).err, where).toContain("ASSETS_DIR is"); // refused
      const status = run("parachute status").out;
      expect(status, where).toContain("vault journal: DATA MISSING");
      expect(status, where).toContain("restoring the whole home");
      const checks = JSON.parse(run("parachute doctor --json").out).checks as { name: string; detail: string; fix?: string }[];
      const fixes = ["database:vault:journal", "backup"].map((n) => checks.find((c) => c.name === n)!.fix!);
      const inHome = `(\`env -u ASSETS_DIR PARACHUTE_HOME=<a new folder> `; // the one place the vault may go alone
      for (const text of [status, JSON.stringify(checks)]) expect(text.split(inHome).join("").includes("`parachute restore <snapshot> --vault"), where).toBe(false);
      expect(new Set(fixes).size, where).toBe(1);
      expect(fixes[0], where).toStartWith("parachute stop && ");
      // Nothing serves this home, so `parachute stop` has nothing to stop; the rest runs as printed.
      const back = run(fixes[0]!.replace("parachute stop && ", "").replace("<snapshot>", snap.snapshot!) + " --yes"); // it asks first
      expect(back.code, `${where}: ${fixes[0]}\n${back.err}`).toBe(0);
      expect(existsSync(db), where).toBe(true);
    }
  }, 240_000);

  /** A home whose vaults have lost their vault.db, and what status, doctor and `backup status` say of them, run from bash. */
  function lost(h: ReturnType<typeof makeHome>, vaults: string[], extra: Record<string, string> = {}) {
    const env = { ...process.env, PORT: "1", HOME: join(h.base, "user"), PARACHUTE_HOME: h.home, PATH: `${join(import.meta.dir, "..", "bin")}:${process.env.PATH}`, ...extra } as NodeJS.ProcessEnv;
    if (!extra.ASSETS_DIR) delete env.ASSETS_DIR;
    for (const v of vaults) for (const f of ["", "-wal", "-shm"]) rmSync(join(h.home, "vault", "data", v, "vault.db") + f, { force: true });
    const run = (cmd: string) => {
      const r = Bun.spawnSync(["bash", "-c", cmd], { env, cwd: h.base, stdout: "pipe", stderr: "pipe" });
      return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
    };
    const checks = JSON.parse(run("parachute doctor --json").out).checks as { name: string; detail: string; fix?: string }[];
    const texts = [run("parachute status").out, run("parachute backup status").out, run("parachute doctor").out, run("parachute backup now").err];
    return { run, texts, said: texts.join("\n"), checks, fix: (v: string) => checks.find((c) => c.name === `database:vault:${v}`)!.fix! };
  }

  test("a lost vault with a long name, or whose `-recovered` is taken: the name doctor suggests is one restore takes, and its steps work", () => {
    const h = makeHome();
    const long = "a-made-up-name-of-28-letters";
    for (const v of [long, "journal-recovered"]) expect(core(h.home, ["vault", "create", v, "--no-mirror", "--json"]).code).toBe(0);
    const snap = runBackup(h.home, { env: {} }).snapshot!;
    const { run, fix, said, checks } = lost(h, [long, "journal"]);
    expect(fix(long)).toBe(`parachute restore <snapshot> --vault ${long} --as a-made-up-name-of-28-l-recovered`);
    expect(fix("journal")).toBe("parachute restore <snapshot> --vault journal --as journal-recovered-2");
    for (const [v, as] of [[long, "a-made-up-name-of-28-l-recovered"], ["journal", "journal-recovered-2"]] as const) {
      for (const text of [said, checks.find((c) => c.name === `database:vault:${v}`)!.detail]) expect(text).toContain(`parachute vault rename ${as} ${v} --yes`);
      const r = run(fix(v).replace("<snapshot>", snap));
      expect(r.code, r.err).toBe(0);
    }
    // Asked again before the copy has taken its name back: it says a copy is there already.
    for (const text of [run("parachute status").out, run("parachute backup status").out]) {
      expect(text).toContain("If journal-recovered-2 is already that copy, don't restore again: use its name in the steps below");
    }
  }, 240_000);

  test("two lost vaults whose long names start the same: doctor's fix for both, run as given, brings back both", () => {
    const h = makeHome();
    const names = ["a-made-up-name-of-28-letters", "a-made-up-name-of-28-lookalike"];
    for (const v of names) {
      expect(core(h.home, ["vault", "create", v, "--no-mirror", "--json"]).code).toBe(0);
      note(h.home, v, "n1", `made-up note of ${v}`); // a backup keeps the snapshot of a lost vault that held something
    }
    const snap = runBackup(h.home, { env: {} }).snapshot!;
    const { run, checks } = lost(h, names);
    const fix = checks.find((c) => c.name === "backup")!.fix!;
    const r = run(`set -e; ${fix.replaceAll("<snapshot>", snap)}`);
    expect(r.code, `${fix}\n${r.err}`).toBe(0);
    // Asked again: neither vault is told that a copy, maybe the other's, is its own.
    const again = run("parachute status").out;
    expect(again.match(/If a copy of a-made-up-name-of-28-\w+ is here already \(look inside/g)).toHaveLength(2);
    expect(again).not.toContain("is already that copy");
    // Nor when the other is gone, with its copy still under the copy's name.
    rmSync(join(h.home, "vault", "data", names[0]!), { recursive: true });
    expect(run("parachute status").out).not.toContain("is already that copy");
  }, 240_000);

  test("a photo added to a lost or damaged vault since its last snapshot survives every step doctor, or the restore, prints", () => {
    for (const how of ["lost", "damaged"]) for (const steps of ["doctor", "restore"]) {
      const h = makeHome();
      expect(core(h.home, ["vault", "create", "well", "--no-mirror", "--json"]).code).toBe(0); // a backup needs one it can copy
      const snap = runBackup(h.home, { env: {} }).snapshot!;
      const photo = join("assets", "2026-12-28", "since.png");
      mkdirSync(join(h.home, "vault", "data", "journal", "assets", "2026-12-28"), { recursive: true });
      writeFileSync(join(h.home, "vault", "data", "journal", photo), "a made-up photo");
      if (how === "damaged") for (const f of ["", "-wal", "-shm"]) f ? rmSync(join(h.home, "vault", "data", "journal", "vault.db") + f, { force: true }) : writeFileSync(join(h.home, "vault", "data", "journal", "vault.db"), "not a database ".repeat(600));
      if (how === "damaged") runBackup(h.home, { env: {} }); // finds it: `backup status` names it from then on
      const { run, texts, checks, fix } = lost(h, how === "lost" ? ["journal"] : []);
      const copy = `cp -a ${join(h.home, "vault", "data", "journal")} `;
      for (const text of texts) {
        const at = text.indexOf(copy);
        expect(at, `${how}: ${text}`).toBeGreaterThan(-1);
        expect(at, text).toBeLessThan(text.indexOf("--vault journal --as")); // before the restore
        expect(text).not.toContain("it keeps what its folder still holds");
      }
      const detail = checks.find((c) => c.name === "database:vault:journal")!.detail;
      const printed = [...detail.matchAll(/`((?:cp -a|parachute restore <|parachute vault) ?[^`]*)`/g)].map((m) => m[1]!.replace("<snapshot>", snap));
      expect(printed).toHaveLength(4); // copy, restore, rm, rename
      let cmds = printed;
      if (steps === "restore") {
        const r = run(`${fix("journal").replace("<snapshot>", snap)} --json`);
        expect(r.code, r.err).toBe(0);
        cmds = JSON.parse(r.out).reclaim;
      }
      expect(cmds.at(-1)).toBe("parachute vault rename journal-recovered journal --yes");
      for (const c of cmds.slice(0, -1)) {
        // This home's hub.db holds made-up keys, so `vault rm` runs as the hub runs it, without asking the hub first, and
        // the rename, which asks it too, is left out (box-backup.test.ts, in contracts/, runs both whole).
        const r = run(c.replace("parachute vault rm", `${process.execPath} ${join(import.meta.dir, "..", "..", "vault", "src", "cli.ts")} rm`));
        expect(r.code, `${how}, ${steps}: ${c}\n${r.err}`).toBe(0);
      }
      const kept = readdirSync(h.base).filter((n) => n.startsWith("journal-kept-"));
      expect(kept, `${how}, ${steps}`).toHaveLength(1);
      expect(readFileSync(join(h.base, kept[0]!, photo), "utf8")).toBe("a made-up photo");
      expect(existsSync(join(h.home, "vault", "data", "journal"))).toBe(false); // `vault rm` deleted what was copied
      expect(existsSync(join(h.home, "vault", "data", "journal-recovered", "vault.db"))).toBe(true);
    }
  }, 240_000);

  test("a photo in a vault whose database was emptied survives the steps the restore prints: no backup lists it", () => {
    const h = makeHome();
    const dir = join(h.home, "vault", "data", "journal");
    for (const f of ["", "-wal", "-shm"]) rmSync(join(dir, "vault.db") + f, { force: true });
    writeFileSync(join(dir, "vault.db"), ""); // SQLite reads an empty file as a whole, empty database
    writeFileSync(join(dir, "assets", "since.png"), "a made-up photo");
    const { run } = lost(h, []);
    const r = run(`parachute restore ${h.snapshot} --vault journal --as journal-back --json`);
    expect(r.code, r.err).toBe(0);
    const reclaim: string[] = JSON.parse(r.out).reclaim;
    for (const c of reclaim.slice(0, reclaim.findIndex((c) => c.startsWith("parachute vault rm")))) expect(run(c).code, c).toBe(0);
    rmSync(dir, { recursive: true }); // what `vault rm` does
    const left = (d: string): string[] => readdirSync(d, { recursive: true, withFileTypes: true }).filter((e) => e.name === "since.png").map((e) => e.parentPath);
    expect(left(h.base).map((p) => readFileSync(join(p, "since.png"), "utf8"))).toContain("a made-up photo");
  }, 240_000);

  test("two lost vaults whose long names start the same, where the copy's first name is taken: each gets a name of its own", () => {
    const h = makeHome();
    const names = ["a-made-up-name-of-28-letters", "a-made-up-name-of-28-lookalike"];
    for (const v of [...names, "a-made-up-name-of-28-l-recovered"]) {
      expect(core(h.home, ["vault", "create", v, "--no-mirror", "--json"]).code).toBe(0);
      note(h.home, v, "n1", `made-up note of ${v}`);
    }
    const snap = runBackup(h.home, { env: {} }).snapshot!;
    const { run, checks, fix } = lost(h, names);
    expect(new Set(names.map((v) => /--as (\S+)/.exec(fix(v))![1])).size).toBe(2);
    const all = checks.find((c) => c.name === "backup")!.fix!;
    const r = run(`set -e; ${all.replaceAll("<snapshot>", snap)}`);
    expect(r.code, `${all}\n${r.err}`).toBe(0);
  }, 240_000);

  test("two lost vaults, one of which needs the whole home (or a lost hub.db, which does): that one restore is offered, once, and brings back all", () => {
    for (const other of ["vault", "hub.db"]) {
      const h = makeHome();
      for (const v of ["alpha", "beta", "other"]) {
        expect(core(h.home, ["vault", "create", v, "--no-mirror", "--json"]).code).toBe(0);
        note(h.home, v, "n1", `made-up note of ${v}`);
      }
      const snap = runBackup(h.home, { env: {} }).snapshot!;
      if (other === "vault") {
        const assets = join(h.home, "vault", "data", "other", "assets");
        rmSync(assets, { recursive: true, force: true });
        symlinkSync(join(h.home, "vault", "data", "beta-recovered", "assets"), assets);
      } else for (const f of ["", "-wal", "-shm"]) rmSync(join(h.home, "hub.db") + f, { force: true });
      const { run, texts, checks } = lost(h, ["alpha", "beta"]);
      const fixes = checks.filter((c) => c.fix?.includes("parachute restore")).map((c) => c.fix!);
      expect(fixes.length).toBeGreaterThanOrEqual(other === "vault" ? 3 : 4);
      expect([...new Set(fixes)], other).toEqual(["parachute stop && parachute restore <snapshot>"]);
      const [status, backup, doctor, now] = texts as [string, string, string, string];
      expect(doctor.split("fix: parachute stop && parachute restore <snapshot>\n").length - 1, doctor).toBe(1);
      // After every folder is said to be copied aside.
      expect(doctor.indexOf("fix: parachute stop &&"), doctor).toBeGreaterThan(doctor.lastIndexOf("`cp -a "));
      for (const text of [status, backup, doctor, now]) {
        expect(text, other).toContain("ne restore of the whole home covers everything lost here (");
        expect(text, other).toContain(other === "vault" ? "alpha, beta)" : "hub.db, alpha, beta)");
        expect(text.split("covers everything lost here").length - 1, text).toBe(1);
        expect(text).not.toContain("--vault alpha");
        expect(text).not.toContain("--vault beta");
      }
      const r = run(`${fixes[0]!.replace("parachute stop && ", "").replace("<snapshot>", snap)} --yes`);
      expect(r.code, r.err).toBe(0);
      for (const v of ["alpha", "beta"]) expect(existsSync(join(h.home, "vault", "data", v, "vault.db")), v).toBe(true);
      expect(existsSync(join(h.home, "hub.db"))).toBe(true);
    }
  }, 240_000);

  test("what core gives a vault's 503 says nothing of a copy already here (a caller not yet known would learn its name)", () => {
    const h = makeHome();
    expect(core(h.home, ["vault", "create", "journal-recovered", "--no-mirror", "--json"]).code).toBe(0);
    const after = (o: object) => restoreWays(h.home, ["journal"], { env: {}, ...o }).vaults.get("journal")!.after!;
    expect(after({})).toContain("If journal-recovered is already that copy");
    expect(after({ forAnyone: true })).not.toMatch(/journal-recovered\b(?!-2)|already/);
  });

  test("a damaged hub.db and a lost vault: the one restore offered says it needs --forget-revocations, and brings both back with it", () => {
    const h = makeHome();
    note(h.home, "journal", "n1", "made-up note");
    const snap = runBackup(h.home, { env: {} }).snapshot!;
    for (const f of ["-wal", "-shm"]) rmSync(join(h.home, "hub.db") + f, { force: true });
    writeFileSync(join(h.home, "hub.db"), "not a database ".repeat(600));
    const { run, texts, checks, fix } = lost(h, ["journal"]);
    for (const text of texts.slice(0, 3)) expect(text).toContain("add `--forget-revocations`");
    expect(checks.find((c) => c.name === "database:hub")!.detail).toContain("work again");
    const cmd = `${fix("journal").replace("parachute stop && ", "").replace("<snapshot>", snap)} --yes`;
    expect(run(cmd).err).toContain("add --forget-revocations"); // it stops, as said
    const r = run(`${cmd} --forget-revocations`);
    expect(r.code, r.err).toBe(0);
    expect(existsSync(join(h.home, "vault", "data", "journal", "vault.db"))).toBe(true);
  }, 240_000);

  test("a lost vault in a home that never had a hub.db: nothing says hub.db is lost, and the vault comes back alone", () => {
    const h = makeHome();
    for (const f of ["", "-wal", "-shm"]) rmSync(join(h.home, "hub.db") + f, { force: true });
    rmSync(h.dir, { recursive: true, force: true });
    expect(runBackup(h.home, { env: {} }).result).toBe("ok");
    const { said, checks, fix } = lost(h, ["journal"]);
    expect(checks.find((c) => c.name === "database:hub")!.detail).toContain("no hub.db yet");
    expect(fix("journal")).toBe("parachute restore <snapshot> --vault journal --as journal-recovered");
    expect(said).not.toContain("restore of the whole home");
  }, 240_000);

  test("a lost vault whose name is reserved now: no step removes it for a rename that would be refused", () => {
    const h = makeHome();
    mkdirSync(join(h.home, "vault", "data", "notes"));
    writeFileSync(join(h.home, "vault", "data", "notes", "vault.yaml"), "name: notes\n");
    const { said, fix } = lost(h, []);
    expect(fix("notes")).toBe("parachute restore <snapshot> --vault notes --as notes-recovered");
    expect(said).toContain("The copy keeps its own name, since notes is a reserved name now. Once it holds what you need, and the old folder is copied aside, remove the lost one");
    expect(said).not.toContain("vault rename");
  }, 240_000);

  test("a folder of a vault named as a shell command is shown as text, and no command suggested holds it", () => {
    const h = makeHome();
    const names = ["lost; touch injected; #", "$(touch injected)", "it's `touch injected`", "-rf", "Work", "two\nfix: touch injected"];
    for (const n of names) {
      mkdirSync(join(h.home, "vault", "data", n));
      writeFileSync(join(h.home, "vault", "data", n, "vault.yaml"), "name: made-up\n");
      // Half of them damaged rather than lost: doctor's history check meets those too.
      if (names.indexOf(n) % 2) writeFileSync(join(h.home, "vault", "data", n, "vault.db"), "not a database ".repeat(600));
    }
    const { run, texts, fix, checks } = lost(h, []);
    for (const n of names) expect(fix(n), n).toBe("parachute stop && parachute restore <snapshot>");
    // Every command the four print, between backticks or after `fix:`, holds none of the names.
    for (const text of texts) {
      expect(text).toContain('"lost; touch injected; #"');
      expect(text).not.toContain("\nfix: touch");
      const plain = names.reduce((t, n) => t.replaceAll(JSON.stringify(n), "NAME"), text);
      for (const cmd of [...plain.matchAll(/`([^`]*)`|^ *fix: (.*)/gm)].map((m) => m[1] ?? m[2]!)) expect(cmd).not.toMatch(/injected|--vault (-rf|Work)/);
    }
    // Pasted whole, with only the snapshot filled in, doctor's fixes run nothing but Parachute.
    for (const c of checks) if (c.name.startsWith("history-state:") && !/^[a-z]+$/.test(c.name.slice(14))) expect(c.fix, c.name).toBeUndefined();
    for (const c of checks) if (c.fix && c.name.startsWith("database:")) run(c.fix.replace("parachute stop && ", "").replace("<snapshot>", "none"));
    expect(existsSync(join(h.base, "injected"))).toBe(false);
  }, 240_000);

  test("a lost vault, with no ASSETS_DIR, where another vault's assets lead into the restored one's: only the whole home is suggested", () => {
    const h = makeHome();
    expect(core(h.home, ["vault", "create", "other", "--no-mirror", "--json"]).code).toBe(0);
    const snap = runBackup(h.home, { env: {} }).snapshot!;
    const assets = join(h.home, "vault", "data", "other", "assets");
    rmSync(assets, { recursive: true, force: true });
    symlinkSync(join(h.home, "vault", "data", "journal-recovered", "assets"), assets);
    const { run, said, texts, fix } = lost(h, ["journal"]);
    for (const text of texts) expect(text).toContain("puts every other vault back to that snapshot too, so use one that holds journal");
    expect(run(`parachute restore ${snap} --vault journal --as journal-recovered`).err).toContain("the vault other reads its attachments in");
    expect(fix("journal")).toBe("parachute stop && parachute restore <snapshot>");
    expect(said).not.toContain("`parachute restore <snapshot> --vault");
    expect(said).not.toContain("vaults here share one folder");
    const r = run(`parachute restore ${snap} --yes`);
    expect(r.code, r.err).toBe(0);
    expect(existsSync(join(h.home, "vault", "data", "journal", "vault.db"))).toBe(true);
  }, 240_000);

  test("a snapshot is read without following a link in it, and only from regular files: verify says so, both restores stop", () => {
    const h = makeHome();
    const env = { ...process.env, HOME: join(h.base, "user"), PARACHUTE_HOME: h.home } as NodeJS.ProcessEnv;
    delete env.ASSETS_DIR;
    const outside = join(h.base, "outside");
    const day = join(h.dir, "files", "journal", "2026-12-01");
    const home = join(h.dir, "snapshots", h.snapshot, "home");
    const db = join(home, "vault", "data", "journal", "vault.db");
    // A program of its own, with a time limit: reading a FIFO waits for a writer that never comes.
    const cli = (...args: string[]) => {
      const r = Bun.spawnSync([process.execPath, CORE, ...args], { env, stdout: "pipe", stderr: "pipe", timeout: 20_000 });
      return { code: r.exitCode, err: r.stderr.toString() };
    };
    const swap = (at: string, put: (kept: string) => void, says: RegExp) => {
      renameSync(at, outside); // the very bytes the manifest names, but not in the backup
      put(outside);
      for (const args of [["backup", "verify", h.snapshot], ["restore", h.snapshot, "--vault", "journal", "--as", "copy"], ["restore", h.snapshot, "--yes"]]) {
        const r = cli(...args);
        expect(r.code, `${at} ${args.join(" ")} ${r.err}`).toBe(1);
        expect(r.err).toMatch(says);
      }
      untouched(h);
      expect(dataOf(h.home)).toEqual(["journal"]);
      rmSync(at);
      renameSync(outside, at);
    };
    const link = (at: string) => (kept: string) => symlinkSync(kept, at);
    const fifo = (at: string) => () => void expect(Bun.spawnSync(["mkfifo", at]).exitCode).toBe(0);
    swap(join(day, "photo.png"), link(join(day, "photo.png")), /is a link/);
    swap(day, link(day), /is a link/);
    swap(join(h.dir, "files"), link(join(h.dir, "files")), /is a link/);
    swap(db, link(db), /is a link/);
    swap(home, link(home), /is a link/);
    swap(join(day, "photo.png"), fifo(join(day, "photo.png")), /isn't a regular file/);
    swap(db, fifo(db), /isn't a regular file/);
    const manifest = join(home, "..", "manifest.json");
    swap(manifest, fifo(manifest), /manifest.json can't be read/);
    expect(cli("backup", "verify", h.snapshot).code).toBe(0);
    // The backup folder itself may be behind a link (a disk).
    renameSync(h.dir, join(h.base, "backup-disk"));
    symlinkSync(join(h.base, "backup-disk"), h.dir);
    expect(cli("restore", h.snapshot, "--vault", "journal", "--as", "copy")).toMatchObject({ code: 0 });
  }, 240_000);

  // A real full disk: a small tmpfs, in a user namespace of the test's own. Not every machine allows one.
  const smallDisk = process.platform === "linux" && Bun.spawnSync(["unshare", "-rm", "true"]).exitCode === 0;
  test.skipIf(!smallDisk)("the whole home: a file that doesn't fit in a shared ASSETS_DIR leaves nothing there, and says what was added before it", () => {
    const h = sharing();
    const db = new Database(join(h.home, "vault", "data", "journal", "vault.db"));
    db.run("INSERT INTO attachments (id, note_id, path, mime_type, created_at) VALUES ('big', 'n1', '2026-12-09/big.bin', 'image/png', '2026-12-09')");
    db.close();
    mkdirSync(join(h.shared, "2026-12-09"));
    writeFileSync(join(h.shared, "2026-12-09", "big.bin"), "x".repeat(8 << 20));
    const b = runBackup(h.home, { env: h.env });
    const one = `'${process.execPath}' '${CORE}' restore ${b.snapshot} --yes; echo "exit $?"; find '${h.shared}' -type f`;
    const r = Bun.spawnSync(["unshare", "-rm", "bash", "-c", `mount -t tmpfs -o size=2m none '${h.shared}'\n${one}\n${one}`], { env: { ...h.env, PARACHUTE_HOME: h.home }, stdout: "pipe", stderr: "pipe" });
    const said = r.stdout.toString().split("\n").filter((l) => l.startsWith("exit ") || l.startsWith(h.shared));
    expect(said, r.stderr.toString()).toEqual(["exit 1", h.photo, "exit 1", h.photo]);
    expect(r.stderr.toString()).toMatch(/2026-12-09\/big\.bin can't be put in its place: ENOSPC.*1 attachment file added .* stays there; nothing else was changed/s);
    untouched(h);
  }, 120_000);

  test("one vault out of a snapshot is staged in a folder of its own: one already at a likely name is left alone", () => {
    const h = makeHome();
    const env = { ...process.env, HOME: join(h.base, "user") };
    const now = new Date();
    setSystemTime(now); // the clock stands still, so a name made from the time can be told beforehand
    try {
      const theirs = join(h.home, "vault", "data", `.restoring-copy-${now.toISOString().replace(/[:.]/g, "-")}`);
      mkdirSync(theirs);
      writeFileSync(join(theirs, "kept.txt"), "theirs");
      restoreVault(h.home, findSnapshot(h.home, env, h.snapshot), "journal", "copy", env);
      expect(readFileSync(join(theirs, "kept.txt"), "utf8")).toBe("theirs");
      expect(existsSync(join(h.home, "vault", "data", "copy", "vault.db"))).toBe(true);
    } finally {
      setSystemTime();
    }
  }, 60_000);

  test("`vault import --expect-vault-id` never wipes a vault that isn't new", () => {
    const h = makeHome();
    const { folder } = exportJournal(h, OTHER_ID);
    rmSync(join(h.home, "services.json"), { force: true }); // its row names the default port, which a real box may answer
    note(h.home, "journal", "since", "written since");
    const r = core(h.home, ["vault", "import", folder, "--vault", "journal", "--blow-away", "--yes", "--expect-vault-id", OTHER_ID]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("isn't new and empty");
    const db = new Database(join(h.home, "vault", "data", "journal", "vault.db"), { readonly: true });
    expect(db.query("SELECT id FROM notes ORDER BY id").all()).toEqual([{ id: "n1" }, { id: "since" }]);
    db.close();
  }, 60_000);

  test("an export whose vault.yaml is a link out of it, or no file, is refused before anything is read or made", () => {
    const h = makeHome();
    const folder = join(h.base, "export");
    const exp = core(h.home, ["vault", "export", folder, "--vault", "journal"]);
    expect(exp.code, exp.stderr).toBe(0);
    rmSync(join(h.home, "services.json"), { force: true }); // journal's row there names the default port, which a real box may answer
    const side = join(folder, ".parachute");
    const yamlPath = join(side, "vault.yaml");
    const outside = join(h.base, "outside.yaml");
    copyFileSync(yamlPath, outside);
    const refused = (how: string) => {
      // both the restore and the vault's own import; in a child that is stopped, since a read of a pipe never ends
      for (const args of [["restore", folder, "--as", "linked"], ["vault", "import", folder, "--vault", "journal"]]) {
        const r = Bun.spawnSync([process.execPath, CORE, ...args], { env: { ...process.env, PARACHUTE_HOME: h.home, HOME: join(h.base, "user") }, stdout: "pipe", stderr: "pipe", timeout: 20_000 });
        const said = `${r.stdout}${r.stderr}`;
        expect(r.exitCode, `${how}, ${args[0]}: ${said}`).toBe(1);
        expect(said, how).toContain("not a file inside the export");
      }
      expect(existsSync(join(h.home, "vault", "data", "linked")), how).toBe(false);
    };
    // a folder whose `.parachute` is a plain file is no export, and still imports as a folder of notes
    const notes = join(h.base, "notes");
    mkdirSync(notes);
    writeFileSync(join(notes, ".parachute"), "not a folder");
    writeFileSync(join(notes, "a.md"), "a made-up note");
    const plain = core(h.home, ["vault", "import", notes, "--vault", "journal"]);
    expect(plain.code, plain.stderr).toBe(0);

    rmSync(yamlPath);
    symlinkSync(outside, yamlPath);
    refused("a link to a file outside");
    rmSync(yamlPath);
    symlinkSync(join(h.base, "no-such-disk", "vault.yaml"), yamlPath);
    refused("a link to nowhere");

    if (process.platform !== "win32") {
      const pipe = join(h.base, "pipe");
      expect(Bun.spawnSync(["mkfifo", pipe]).exitCode).toBe(0);
      rmSync(yamlPath);
      symlinkSync(pipe, yamlPath);
      refused("a link to a pipe");
      rmSync(yamlPath);
      expect(Bun.spawnSync(["mkfifo", yamlPath]).exitCode).toBe(0);
      refused("a pipe");
    }

    // the whole sidecar behind a link out of the export
    rmSync(yamlPath);
    copyFileSync(outside, yamlPath);
    renameSync(side, join(h.base, "side"));
    symlinkSync(join(h.base, "side"), side);
    refused("a linked .parachute");
    renameSync(join(h.base, "side"), join(h.base, "side-gone"));
    refused("a .parachute linked to nowhere");
  }, 240_000);

  test("Format 4 restore takes the export's vault id only when it can tell no vault here has it, and only a real id", () => {
    const h = makeHome();
    const scope = 'view:{"tags":["work"],"pin":null}';
    const db = new Database(join(h.home, "vault", "data", "journal", "vault.db"));
    const exportedId = "11111111-2222-4333-8444-666666666666";
    db.exec("CREATE TABLE IF NOT EXISTS vault_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    db.prepare("INSERT OR REPLACE INTO vault_meta (key, value) VALUES ('vault_id', ?)").run(exportedId);
    db.run("INSERT OR REPLACE INTO notes (id, content, path, created_at, updated_at) VALUES ('n-scoped', 'x', 'Work/Scoped', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')");
    db.run("INSERT INTO links (source_id, via, relationship, written, text_key, state, target_id, was_id, scope, bound_at, metadata, created_at) VALUES ('n-scoped', 'direct', 'cites', 'Other/Later', 'other/later', 'missing', NULL, NULL, ?, NULL, '{}', '2026-12-01T00:00:00.000Z')", [scope]);
    db.close();
    const folder = join(h.base, "v4-export");
    const exp = core(h.home, ["vault", "export", folder, "--vault", "journal"]);
    expect(exp.code, exp.stderr).toBe(0);
    const yamlPath = join(folder, ".parachute", "vault.yaml");
    const yaml = readFileSync(yamlPath, "utf8");
    expect(yaml).toContain(`vault_id: ${exportedId}`);

    /** A fresh home with one vault folder `other` set up by `prepare`; restore the export into it as `back`. */
    const restoreBeside = (prepare: (data: string) => void, src = folder) => {
      const base = join(root, `h${++seq}`);
      const home = join(base, ".parachute");
      const data = join(home, "vault", "data");
      mkdirSync(data, { recursive: true });
      writeFileSync(join(home, "vault", "config.yaml"), `port: ${20000 + Math.floor(Math.random() * 20000)}\n`);
      prepare(data);
      const r = run((o, e) => restoreCommand([src, "--as", "back", "--json"], home, { ...process.env, HOME: join(base, "user") }, o, e));
      expect(r.code, r.err).toBe(0);
      const rv = new Database(join(data, "back", "vault.db"), { readonly: true });
      const hasMeta = rv.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'vault_meta'").get();
      const id = hasMeta ? ((rv.query("SELECT value FROM vault_meta WHERE key = 'vault_id'").get() as { value: string } | null)?.value ?? null) : null;
      const scopes = (rv.query("SELECT scope FROM links WHERE source_id = 'n-scoped'").all() as { scope: string | null }[]).map((l) => l.scope);
      rv.close();
      return { err: r.err, id, scopes };
    };

    // a vault here whose database won't open: it might hold the id, so the restore doesn't take it
    const unreadable = restoreBeside((data) => {
      mkdirSync(join(data, "other"));
      writeFileSync(join(data, "other", "vault.db"), "not a database, but not empty either");
    });
    expect(unreadable.err).toContain("the vault other on this home couldn't be read");
    expect(unreadable.id).not.toBe(exportedId);
    expect(unreadable.scopes).toEqual([null]);

    // a vault here whose database is missing: the same
    const missing = restoreBeside((data) => {
      mkdirSync(join(data, "other"));
      writeFileSync(join(data, "other", "vault.yaml"), "name: other\n");
    });
    expect(missing.err).toContain("the vault other on this home couldn't be read");
    expect(missing.id).not.toBe(exportedId);

    // a vault folder this user can't list (no permission): the same, not taken for an empty folder (root lists
    // anything, and Windows ignores the mode, so there it isn't tested)
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      let sealedDir = "";
      const sealed = restoreBeside((data) => {
        sealedDir = join(data, "other");
        mkdirSync(sealedDir);
        writeFileSync(join(sealedDir, "vault.yaml"), "name: other\n");
        chmodSync(sealedDir, 0o000);
      });
      chmodSync(sealedDir, 0o755); // so the run's temp folder can be removed
      expect(sealed.err).toContain("the vault other on this home couldn't be read");
      expect(sealed.id).not.toBe(exportedId);
    }

    // a folder vaults have lived in that can't be listed, or whose entries can't be looked at: it may hold one with the id
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      for (const mode of [0o000, 0o600]) {
        let older = "";
        const closed = restoreBeside((data) => {
          older = join(data, "..", "..", "vaults");
          mkdirSync(join(older, "old"), { recursive: true });
          copyFileSync(join(h.home, "vault", "data", "journal", "vault.db"), join(older, "old", "vault.db"));
          chmodSync(older, mode);
        });
        chmodSync(older, 0o755);
        expect(closed.err, `mode ${mode.toString(8)}`).toContain("on this home couldn't be read");
        expect(closed.id).not.toBe(exportedId);
      }
    }

    // a vault here behind a link to a disk that isn't mounted: the same
    const dangling = restoreBeside((data) => symlinkSync(join(root, "no-such-disk"), join(data, "other")));
    expect(dangling.err).toContain("the vault other on this home couldn't be read");
    expect(dangling.id).not.toBe(exportedId);

    // a vault here whose vault.db is a link to a database elsewhere, its id only in the WAL, which SQLite keeps beside
    // that database and not beside the link: it holds the id
    let far: Database | undefined;
    const linked = restoreBeside((data) => {
      const disk = join(root, `disk${++seq}`);
      mkdirSync(disk);
      far = new Database(join(disk, "far.db"));
      far.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE vault_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL); PRAGMA wal_checkpoint(TRUNCATE)");
      far.run("INSERT INTO vault_meta (key, value) VALUES ('vault_id', ?)", [exportedId]);
      mkdirSync(join(data, "other"));
      symlinkSync(join(disk, "far.db"), join(data, "other", "vault.db"));
    });
    far!.close();
    expect(linked.err).toContain("the vault other on this home already has this export's vault id");
    expect(linked.id).not.toBe(exportedId);

    // the whole older folder of vaults behind such a link, or what holds it: the vaults in it can't be seen, so any of
    // them may hold the id. (`vaults` a link to a folder here with no vault in it is looked into, and holds none.)
    for (const where of ["vaults", "vault/vaults"]) {
      const away = restoreBeside((data) => symlinkSync(join(root, "no-such-disk", "vaults"), join(data, "..", "..", where)));
      expect(away.err, where).toContain(`the folder ${where} on this home couldn't be read`);
      expect(away.id, where).not.toBe(exportedId);
    }
    const looked = restoreBeside((data) => {
      mkdirSync(join(data, "..", "..", "..", "disk"));
      symlinkSync(join(data, "..", "..", "..", "disk"), join(data, "..", "..", "vaults"));
    });
    expect(looked.id).toBe(exportedId);

    // a vault here that can be read and holds another id: the restore takes the export's, and its link scopes
    // (beside it a stray folder that is no vault: no vault.yaml, no vault.db, so nothing to check)
    const clear = restoreBeside((data) => {
      mkdirSync(join(data, "stray"));
      mkdirSync(join(data, "other"));
      const o = new Database(join(data, "other", "vault.db"));
      o.exec("CREATE TABLE vault_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
      o.run("INSERT INTO vault_meta (key, value) VALUES ('vault_id', '99999999-2222-4333-8444-666666666666')");
      o.close();
    });
    expect(clear.err).toContain("takes the export's vault id back");
    // the import's wipe of the empty new vault is the import's own word, not shown as this restore's
    expect(clear.err).not.toContain("BLOW-AWAY");
    expect(clear.id).toBe(exportedId);
    expect(clear.scopes).toEqual([scope]);

    // an id written by hand: not taken, said so, and the restore still succeeds
    writeFileSync(yamlPath, yaml.replace(`vault_id: ${exportedId}`, "vault_id: ../../journal"));
    const tampered = restoreBeside(() => {});
    expect(tampered.err).toContain("this export's vault id isn't one Parachute makes");
    expect(tampered.id).not.toBe("../../journal");
    expect(tampered.scopes).toEqual([null]);

    // a link scope that names no view this vault knows: taken back as written, and the restore doesn't fail on it
    writeFileSync(yamlPath, yaml);
    const scoped = join(folder, "Work", "Scoped.md");
    writeFileSync(scoped, readFileSync(scoped, "utf8").replaceAll(scope, "not-a-view{"));
    const odd = restoreBeside(() => {});
    expect(odd.id).toBe(exportedId);
    expect(odd.scopes).toEqual(["not-a-view{"]);
  }, 180_000);
});
