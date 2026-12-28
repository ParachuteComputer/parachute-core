// The home's backup (T-700 F6, backup half of box-backup-restore): `parachute backup now` backs up the whole home into
// `.parachute-backups` beside it (hub.db and each vault.db by VACUUM INTO, the settings, a version 2 manifest), folders
// 0700 and files 0600; `parachute backup status` says why it isn't ok (never, same-disk); the vault's old name runs the
// same backup; `parachute serve` backs a never-backed-up home up at its start, in a child, and a vault admin's
// /vault/<name>/api/health and the root /health report it to an admin, never to a reader or the unauthenticated.
// The restore half: `parachute backup verify` catches a corrupted database byte and a tampered or missing attachment
// file; `parachute restore <snapshot>` refuses while serve runs, then puts the whole home back carrying a revocation made
// since and rescuing the notes changed since, with the live home moved aside; `--vault <name> --as <new>` adds one vault
// beside the live one while serve runs, and serve answers for it; `restore <export.tar> --as <new>` imports an export.
// A vault whose vault.db is deleted (T-700 P0-1, P0-2): serve answers 503 vault_data_missing for it, never an empty
// vault, and the next backup keeps the earlier good snapshot, which still verifies. The restore beside it says how the
// copy takes back the vault's name (`vault rm`, then `vault rename`; R4-P2-01), and those commands do it. Where vaults
// share one folder of attachments (ASSETS_DIR), which refuses that restore, the hints name the whole home's instead.
// A vault whose vault.db is damaged (R3-P1-15, R3-P2-14, R3-P1-16): serve starts and serves the other vaults, answers
// 503 vault_data_unreadable for it, `status` flags it, and `restore <snapshot> --yes` puts it back byte for byte,
// recording it "unreadable, not rescued".
//
// Runs on the candidate (`TMPDIR=/tmp bun run candidate -- suites/lifecycle/box-backup.test.ts`), made-up data only.
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { cli, freePort, newHome, until } from "../candidate-lib.ts";
import { serveInNs } from "./_ns-serve.ts";

const tail = (s: string) => s.trim().slice(-800);

/** A home with one vault and a hub account. */
async function home(label: string) {
  const h = newHome(label);
  const name = `b${randomBytes(3).toString("hex")}`;
  const made = await cli(h, ["create", name, "--no-mirror", "--json"], { vault: true });
  expect(made.code, tail(made.stderr)).toBe(0);
  const user = await cli(h, ["auth", "set-password", "--username", "owner", "--password", `pw-${randomBytes(12).toString("hex")}`]);
  expect(user.code, tail(user.stderr)).toBe(0);
  return { h, name, dir: join(dirname(h), ".parachute-backups") };
}

function modes(dir: string): string[] {
  const bad: string[] = [];
  const walk = (p: string) => {
    const st = lstatSync(p);
    const want = st.isDirectory() ? 0o700 : 0o600;
    if ((st.mode & 0o777) !== want) bad.push(`${p} ${(st.mode & 0o777).toString(8)}`);
    if (st.isDirectory()) for (const n of readdirSync(p)) walk(join(p, n));
  };
  walk(dir);
  return bad;
}

describe("parachute backup", () => {
  test("backup now: the whole home beside it, databases by VACUUM INTO, manifest v2, 0700/0600; status says same-disk", async () => {
    const { h, name, dir } = await home("backup-now");
    expect((await cli(h, ["backup", "status", "--json"])).stdout).toContain('"never"');
    const r = await cli(h, ["backup", "now", "--json"]);
    expect(r.code, tail(r.stderr)).toBe(0);
    const out = JSON.parse(r.stdout);
    expect(out).toMatchObject({ result: "ok", destination: dir, same_disk: true });
    const snap = join(dir, "snapshots", out.snapshot);
    const manifest = JSON.parse(readFileSync(join(snap, "manifest.json"), "utf8"));
    expect(manifest.version).toBe(2);
    expect(Object.keys(manifest.files)).toEqual(expect.arrayContaining(["hub.db", `vault/data/${name}/vault.db`, `vault/data/${name}/vault.yaml`]));
    expect(manifest.vaults[name]).toMatchObject({ released: 0, missing: [] });
    for (const rel of ["hub.db", `vault/data/${name}/vault.db`]) {
      const db = new Database(join(snap, "home", rel), { readonly: true });
      expect(db.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
      db.close();
    }
    const users = new Database(join(snap, "home", "hub.db"), { readonly: true });
    expect((users.query("SELECT username FROM users").all() as { username: string }[]).map((u) => u.username)).toContain("owner");
    users.close();
    expect(modes(dir)).toEqual([]);
    expect(existsSync(join(h, ".parachute-backups"))).toBe(false); // never inside the home

    const st = await cli(h, ["backup", "status", "--json"]);
    expect(JSON.parse(st.stdout)).toMatchObject({ status: "same-disk", dir });
    const list = await cli(h, ["backup", "list", "--json"]);
    expect(JSON.parse(list.stdout).snapshots).toEqual([out.snapshot]);

    // The vault's old name runs the same backup, into the same folder.
    const old = await cli(h, ["backup"], { vault: true });
    expect(old.code, tail(old.stderr)).toBe(0);
    // A second run the same day replaces the first (the daily tier keeps a day's newest), so the list moved on.
    const after: string[] = JSON.parse((await cli(h, ["backup", "list", "--json"])).stdout).snapshots;
    expect(after.length).toBeGreaterThanOrEqual(1);
    expect(after).not.toEqual([out.snapshot]);

    // Off is off; `backup status` says so.
    expect((await cli(h, ["backup", "schedule", "off"])).code).toBe(0);
    expect(JSON.parse((await cli(h, ["backup", "status", "--json"])).stdout).status).toBe("off");
  }, 180_000);

  test("a backup folder inside the home is refused, and nothing is written there", async () => {
    const { h } = await home("backup-inside");
    const r = await cli(h, ["backup", "now"], { env: { PARACHUTE_BACKUP_DIR: join(h, "backups") } });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("inside the home");
    expect(existsSync(join(h, "backups"))).toBe(false);
  }, 120_000);

  test("encryption asked for that can't be done (a mistyped key, a misspelt setting) fails, and no backup is written in the clear", async () => {
    const { h, dir } = await home("backup-encrypt");
    const held = () => (existsSync(join(dir, "snapshots")) ? readdirSync(join(dir, "snapshots")) : []);
    const r = await cli(h, ["backup", "now"], { env: { PARACHUTE_BACKUP_ENCRYPT_TO: "age1lvyvwawkr0mcnnnncaghunadrqkmuf9e6507x9y920xxpp866cnql7dp2q" } });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("backup.encrypt_to");
    expect(held()).toEqual([]);
    writeFileSync(join(h, "parachute.yaml"), "backup:\n  encrypt-to: age1lvyvwawkr0mcnnnncaghunadrqkmuf9e6507x9y920xxpp866cnql7dp2z\n");
    expect((await cli(h, ["backup", "now"])).code).toBe(1);
    expect(held()).toEqual([]);
    expect(JSON.parse((await cli(h, ["backup", "status", "--json"])).stdout).status).toBe("failed");
    rmSync(join(h, "parachute.yaml"));
    expect((await cli(h, ["backup", "now"])).code).toBe(0); // not asked for, a plain one as before
  }, 120_000);

  test("serve backs a never-backed-up home up at its start, in a child; an admin's /health reports it, the open one doesn't", async () => {
    const { h, name, dir } = await home("backup-serve");
    const port = await freePort();
    const origin = `http://127.0.0.1:${port}`;
    // Two callers the root /health accepts: a legacy config.yaml key that may only read, and the server-wide operator
    // token (an admin).
    const readKey = `pvk_${randomBytes(16).toString("hex")}`;
    const operator = `op-${randomBytes(16).toString("hex")}`;
    const keyHash = `sha256:${createHash("sha256").update(readKey).digest("hex")}`;
    appendFileSync(join(h, "vault", "config.yaml"), `api_keys:\n  - id: k_reader\n    label: reader\n    scope: read\n    key_hash: ${keyHash}\n    created_at: "2026-12-01T00:00:00.000Z"\n`);
    const s = serveInNs(h, { PORT: String(port), PARACHUTE_BIND_HOST: "127.0.0.1", PARACHUTE_HUB_ORIGIN: origin, VAULT_AUTH_TOKEN: operator });
    try {
      const up = await until(async () => s.proc.exitCode !== null || (await s.ask(`${origin}/health`)).status === 200, 45_000);
      expect(up && s.proc.exitCode === null, tail(s.log())).toBe(true);
      const done = await until(() => existsSync(join(dir, "last-backup.json")), 60_000);
      expect(done, tail(s.log())).toBe(true);
      expect(JSON.parse(readFileSync(join(dir, "last-backup.json"), "utf8")), tail(s.log())).toMatchObject({ result: "ok" });
      // No one ran `backup now`: the server did, at its start. (Its "backing up" line is not checked: the server's
      // stdout to a pipe is flushed late, often after the child's own lines.)

      const open = await s.ask("http://127.0.0.1:1940/health");
      expect(open.status).toBe(200);
      expect(JSON.stringify(open.body)).not.toContain("backup");
      expect(JSON.stringify(open.body)).not.toContain(dir);
      const rootReader = await s.ask("http://127.0.0.1:1940/health", readKey);
      expect(rootReader.status).toBe(200);
      expect(rootReader.body.vaults, JSON.stringify(rootReader.body)).toBeDefined(); // the key was accepted
      expect(rootReader.body.backup).toBeUndefined();
      const rootAdmin = await s.ask("http://127.0.0.1:1940/health", operator);
      expect(rootAdmin.body.backup, JSON.stringify(rootAdmin.body)).toMatchObject({ status: "same-disk" });
      expect(JSON.stringify(rootAdmin.body)).not.toContain(dir);
      // Keys for this hub's own address: the operator token `auth set-password` made names the default one, and the
      // CLI refuses to mint with it for another (T-700 R2), so it is made again for this origin first.
      const rot = await cli(h, ["auth", "rotate-operator"], { env: { PARACHUTE_HUB_ORIGIN: origin } });
      expect(rot.code, tail(rot.stderr)).toBe(0);
      const mint = async (scope: string) => {
        const m = await cli(h, ["keys", "new", `backup-${scope}-${randomBytes(2).toString("hex")}`, "--vault", name, "--can", scope, "--ephemeral"], { env: { PARACHUTE_HUB_ORIGIN: origin } });
        expect(m.code, tail(m.stderr)).toBe(0);
        expect(m.stderr).not.toContain("is now");
        return m.stdout.trim().split("\n").pop()!;
      };
      const reader = await s.ask(`${origin}/vault/${name}/api/health`, await mint("read"));
      expect(reader.status).toBe(200);
      expect(reader.body.backup).toBeUndefined(); // the box's backup is its admins' business
      const admin = await s.ask(`${origin}/vault/${name}/api/health`, await mint("admin"));
      expect(admin.status).toBe(200);
      expect(admin.body.backup, JSON.stringify(admin.body)).toMatchObject({ status: "same-disk" });
      expect(typeof admin.body.backup.last_at).toBe("string");
      expect(JSON.stringify(admin.body)).not.toContain(dir);

      // `parachute status` and `doctor` carry the same verdict.
      const st = await cli(h, ["status"], { env: { PORT: String(port) } });
      expect(st.stdout).toContain("backup: same-disk");
      const doc = await cli(h, ["doctor", "--json"], { env: { PORT: String(port) } });
      expect(doc.stdout).toMatch(/"name":\s*"backup"/);
    } finally {
      await s.stop();
    }
  }, 180_000);
});

// Made-up test data written into the vault the way its own writers leave it (a note row, an attachment row and its
// file); everything after that is the candidate's own commands.
function seed(h: string, vault: string, id: string, content: string, file?: { path: string; bytes: string }) {
  const db = new Database(join(h, "vault", "data", vault, "vault.db"));
  db.run("INSERT OR REPLACE INTO notes (id, content, path, created_at, updated_at) VALUES (?, ?, ?, '2026-12-01T00:00:00.000Z', ?)", [id, content, id, new Date().toISOString()]);
  if (file) db.run("INSERT INTO attachments (id, note_id, path, mime_type, created_at) VALUES (?, ?, ?, 'image/png', '2026-12-01')", [`a-${id}`, id, file.path]);
  db.close();
  if (file) {
    const at = join(h, "vault", "data", vault, "assets", file.path);
    mkdirSync(dirname(at), { recursive: true });
    writeFileSync(at, file.bytes);
  }
}

describe("parachute backup verify and parachute restore", () => {
  test("verify passes a good snapshot and fails a corrupted database byte and a tampered or missing attachment file", async () => {
    const { h, name, dir } = await home("verify");
    seed(h, name, "n1", "a made-up note", { path: "2026-12-01/photo.png", bytes: "made-up image bytes" });
    const b = await cli(h, ["backup", "now", "--json"]);
    expect(b.code, tail(b.stderr)).toBe(0);
    const snap = JSON.parse(b.stdout).snapshot as string;
    const ok = await cli(h, ["backup", "verify", "--json"]);
    expect(ok.code, tail(ok.stderr)).toBe(0);
    expect(JSON.parse(ok.stdout)).toMatchObject({ ok: true, snapshot: snap, databases: 2, attachments: 1 });

    const file = join(dir, "files", name, "2026-12-01", "photo.png");
    writeFileSync(file, "tampered");
    const tampered = await cli(h, ["backup", "verify", snap]);
    expect(tampered.code).toBe(1);
    expect(tampered.stderr).toContain(`files/${name}/2026-12-01/photo.png`);

    const db = join(dir, "snapshots", snap, "home", "vault", "data", name, "vault.db");
    const bytes = readFileSync(db);
    const mid = Math.floor(bytes.length / 2);
    bytes[mid] = bytes[mid]! ^ 0xff;
    writeFileSync(db, bytes);
    const corrupt = await cli(h, ["backup", "verify", snap, "--json"]);
    expect(corrupt.code).toBe(1);
    expect(JSON.parse(corrupt.stdout).problems.map((p: { path: string }) => p.path)).toContain(`vault/data/${name}/vault.db`);
  }, 120_000);

  test("restore: refused while serve runs; one vault beside the live one while it runs; the whole home back once stopped", async () => {
    const { h, name, dir } = await home("restore");
    seed(h, name, "n1", "as backed up", { path: "2026-12-01/photo.png", bytes: "made-up image bytes" });
    const mint = await cli(h, ["keys", "new", "backup-reader", "--vault", name, "--can", "read", "--ephemeral"]);
    expect(mint.code, tail(mint.stderr)).toBe(0);
    const jti = JSON.parse(Buffer.from(mint.stdout.trim().split("\n").pop()!.split(".")[1]!, "base64url").toString()).jti;
    const b = await cli(h, ["backup", "now", "--json"]);
    expect(b.code, tail(b.stderr)).toBe(0);
    const snap = JSON.parse(b.stdout).snapshot as string;
    const list = await cli(h, ["restore", "--json"]);
    expect(JSON.parse(list.stdout).snapshots[0]).toMatchObject({ name: snap, vaults: [name], attachments: 1, manifest_version: 2 });

    // After the snapshot: the token is revoked, the note edited, a note added.
    expect((await cli(h, ["keys", "revoke", "backup-reader", "--break-glass"])).code).toBe(0);
    seed(h, name, "n1", "edited after the snapshot");
    seed(h, name, "n2", "written after the snapshot");

    const port = await freePort();
    const origin = `http://127.0.0.1:${port}`;
    const operator = `op-${randomBytes(16).toString("hex")}`;
    const s = serveInNs(h, { PORT: String(port), PARACHUTE_BIND_HOST: "127.0.0.1", PARACHUTE_HUB_ORIGIN: origin, VAULT_AUTH_TOKEN: operator, PARACHUTE_BACKUP_SCHEDULE: "off" });
    try {
      const up = await until(async () => s.proc.exitCode !== null || (await s.ask(`${origin}/health`)).status === 200, 45_000);
      expect(up && s.proc.exitCode === null, tail(s.log())).toBe(true);
      const refused = await cli(h, ["restore", snap, "--yes"]);
      expect(refused.code, tail(refused.stderr)).toBe(7);
      expect(readdirSync(dirname(h)).filter((n) => n.includes("before-restore"))).toEqual([]);

      // One vault, under a new name, beside the live one: the server serves it, the live vault keeps its edit.
      const one = await cli(h, ["restore", snap, "--vault", name, "--as", `${name}-back`, "--json"]);
      expect(one.code, tail(one.stderr)).toBe(0);
      expect(JSON.parse(one.stdout)).toMatchObject({ restored: true, as: `${name}-back`, attachments: { restored: 1 } });
      expect(readFileSync(join(h, "vault", "data", `${name}-back`, "assets", "2026-12-01", "photo.png"), "utf8")).toBe("made-up image bytes");
      const back = await s.ask(`${origin}/vault/${name}-back/api/notes/n1`, operator);
      expect(back.status, JSON.stringify(back.body)).toBe(200);
      expect(JSON.stringify(back.body)).toContain("as backed up");
      const live = await s.ask(`${origin}/vault/${name}/api/notes/n1`, operator);
      expect(JSON.stringify(live.body)).toContain("edited after the snapshot");
      expect((await cli(h, ["restore", snap, "--vault", name, "--as", `${name}-back`])).code).toBe(1); // the name is taken
    } finally {
      await s.stop();
    }

    // Stopped: the whole home goes back.
    const r = await cli(h, ["restore", snap, "--yes", "--json"]);
    expect(r.code, tail(r.stderr)).toBe(0);
    const out = JSON.parse(r.stdout);
    expect(out).toMatchObject({ restored: true, snapshot: snap, attachments_backed_up: true });
    expect(out.revocations_kept).toBeGreaterThanOrEqual(1);
    expect(r.stderr + r.stdout).not.toContain(jti);
    const hub = new Database(join(h, "hub.db"), { readonly: true });
    expect((hub.query("SELECT revoked_at FROM tokens WHERE jti = ?").get(jti) as { revoked_at: string | null }).revoked_at).not.toBeNull();
    hub.close();
    const v = new Database(join(h, "vault", "data", name, "vault.db"), { readonly: true });
    expect((v.query("SELECT content FROM notes WHERE id = 'n1'").get() as { content: string }).content).toBe("as backed up");
    expect(v.query("SELECT 1 FROM notes WHERE id = 'n2'").get()).toBeNull();
    v.close();
    expect(existsSync(join(h, "vault", "data", `${name}-back`))).toBe(false); // added after the snapshot: in the home moved aside
    expect(readFileSync(join(h, "vault", "data", name, "assets", "2026-12-01", "photo.png"), "utf8")).toBe("made-up image bytes");
    const rescued = JSON.parse(readFileSync(join(out.rescue_dir, `${name}.json`), "utf8"));
    expect(rescued.changed.map((n: { id: string }) => n.id).sort()).toEqual(["n1", "n2"]);
    expect(existsSync(join(out.moved_aside, "vault", "data", `${name}-back`, "vault.db"))).toBe(true);
    expect(lstatSync(h).mode & 0o777).toBe(0o700);
    expect(dir).toBe(join(dirname(h), ".parachute-backups"));
    // The restored home serves again, the snapshot's note from it.
    const s2 = serveInNs(h, { PORT: String(port), PARACHUTE_BIND_HOST: "127.0.0.1", PARACHUTE_HUB_ORIGIN: origin, VAULT_AUTH_TOKEN: operator, PARACHUTE_BACKUP_SCHEDULE: "off" });
    try {
      const up = await until(async () => s2.proc.exitCode !== null || (await s2.ask(`${origin}/health`)).status === 200, 45_000);
      expect(up && s2.proc.exitCode === null, tail(s2.log())).toBe(true);
      const n1 = await s2.ask(`${origin}/vault/${name}/api/notes/n1`, operator);
      expect(n1.status, JSON.stringify(n1.body)).toBe(200);
      expect(JSON.stringify(n1.body)).toContain("as backed up");
    } finally {
      await s2.stop();
    }
  }, 240_000);

  test("restore <export.tar> --as <new-name> imports a portable export into a new vault", async () => {
    const { h, name } = await home("restore-export");
    // The import refuses while a server answers on the home's vault port: the run's own box holds 1940, so a port of its own.
    const cfg = join(h, "vault", "config.yaml");
    writeFileSync(cfg, `${readFileSync(cfg, "utf8").replace(/^port:.*\n?/m, "")}port: ${await freePort()}\n`);
    seed(h, name, "n1", "exported note", { path: "2026-12-01/photo.png", bytes: "made-up image bytes" });
    const folder = join(dirname(h), "export");
    const ex = await cli(h, ["export", folder, "--vault", name], { vault: true });
    expect(ex.code, tail(ex.stderr)).toBe(0);
    const tar = join(dirname(h), "export.tar");
    expect(Bun.spawnSync(["tar", "--format=pax", "-cf", tar, "-C", folder, "."]).exitCode).toBe(0);
    const r = await cli(h, ["restore", tar, "--as", "from-tar"]);
    expect(r.code, tail(r.stderr)).toBe(0);
    expect(r.stdout).toContain("created 1 note");
    const v = new Database(join(h, "vault", "data", "from-tar", "vault.db"), { readonly: true });
    expect((v.query("SELECT content FROM notes WHERE id = 'n1'").get() as { content: string }).content.trim()).toBe("exported note");
    v.close();
    expect((await cli(h, ["restore", tar, "--as", "from-tar"])).code).toBe(1);
  }, 180_000);
});

describe("a vault whose vault.db is deleted (T-700 P0-1, P0-2)", () => {
  test("serve answers 503, never an empty vault; the next backup keeps the earlier good snapshot, and it verifies", async () => {
    const { h, name, dir } = await home("data-missing");
    for (let i = 0; i < 6; i++) seed(h, name, `n${i}`, `made-up note ${i}`);
    const good = await cli(h, ["backup", "now", "--json"]);
    expect(good.code, tail(good.stderr)).toBe(0);
    const goodSnap = JSON.parse(good.stdout).snapshot as string;
    expect(JSON.parse(readFileSync(join(dir, "snapshots", goodSnap, "manifest.json"), "utf8")).vaults[name].records).toBe(6);

    // Stopped (nothing serves yet): the database goes, its folder and vault.yaml stay.
    for (const f of ["vault.db", "vault.db-wal", "vault.db-shm"]) rmSync(join(h, "vault", "data", name, f), { force: true });

    const port = await freePort();
    const origin = `http://127.0.0.1:${port}`;
    const operator = `op-${randomBytes(16).toString("hex")}`;
    const s = serveInNs(h, { PORT: String(port), PARACHUTE_BIND_HOST: "127.0.0.1", PARACHUTE_HUB_ORIGIN: origin, VAULT_AUTH_TOKEN: operator, PARACHUTE_BACKUP_SCHEDULE: "off" });
    try {
      const up = await until(async () => s.proc.exitCode !== null || (await s.ask(`${origin}/health`)).status === 200, 45_000);
      expect(up && s.proc.exitCode === null, tail(s.log())).toBe(true);
      const notes = await s.ask(`${origin}/vault/${name}/api/notes`, operator);
      expect(notes.status, JSON.stringify(notes.body)).toBe(503); // not 200 []
      expect(notes.body).toMatchObject({ error_type: "vault_data_missing", vault: name, missing: `vault/data/${name}/vault.db` });
      expect(JSON.stringify(notes.body)).not.toContain(h); // never the home's absolute path
      expect(notes.body.message).toContain("parachute backup verify");
      expect(notes.body.message).toContain(`parachute restore <snapshot> --vault ${name} --as ${name}-recovered`);
      expect(existsSync(join(h, "vault", "data", name, "vault.db"))).toBe(false); // nothing made in its place
      const st = await cli(h, ["status"], { env: { PORT: String(port) } });
      expect(st.stdout).toContain(`vault ${name}: DATA MISSING`);
      const doc = await cli(h, ["doctor", "--json"], { env: { PORT: String(port) } });
      const check = JSON.parse(doc.stdout).checks.find((c: { name: string }) => c.name === `database:vault:${name}`);
      expect(check, doc.stdout).toMatchObject({ status: "fail", fix: `parachute restore <snapshot> --vault ${name} --as ${name}-recovered` });

      // The next backup (the same day, so retention alone would keep only it): the good snapshot stays, and says why.
      const after = await cli(h, ["backup", "now"]);
      expect(after.code, tail(after.stderr)).toBe(0);
      expect(after.stderr).toContain(`vault/data/${name}/vault.db is missing`);
      expect(after.stderr).toContain(`kept ${goodSnap}`);
      const list: string[] = JSON.parse((await cli(h, ["backup", "list", "--json"])).stdout).snapshots;
      expect(list).toContain(goodSnap);
      const verified = await cli(h, ["backup", "verify", goodSnap, "--json"]);
      expect(verified.code, tail(verified.stderr)).toBe(0);
      expect(JSON.parse(verified.stdout)).toMatchObject({ ok: true, snapshot: goodSnap });
      expect(existsSync(join(h, "vault", "data", name, "vault.db"))).toBe(false);

      // And the way back: the vault from that snapshot, beside, under a new name, served at once.
      const back = await cli(h, ["restore", goodSnap, "--vault", name, "--as", `${name}-recovered`, "--json"]);
      expect(back.code, tail(back.stderr)).toBe(0);
      const n0 = await until(async () => (await s.ask(`${origin}/vault/${name}-recovered/api/notes/n0`, operator)).status === 200, 15_000);
      expect(n0).toBe(true);

      // R4-P2-01: the restore says how the copy takes back the vault's own name, and that its keys must be issued
      // again; the 503 and doctor say it too. Its folder is copied aside first: a backup doesn't copy the attachments
      // of a vault with no vault.db, and `vault rm` deletes them. Run as given, they put the vault back under its name.
      const [copy, ...reclaim]: string[] = JSON.parse(back.stdout).reclaim;
      const folder = join(h, "vault", "data", name);
      expect(copy).toStartWith(`cp -a ${folder} `);
      expect(reclaim).toEqual([`parachute vault rm ${name} --yes`, `parachute vault rename ${name}-recovered ${name} --yes`]);
      expect(notes.body.message).toContain("first copy its folder aside");
      expect(notes.body.message).not.toContain(h); // a 503 names no path of the box
      expect(check.detail).toContain(`cp -a ${folder} `);
      expect(back.stderr + back.stdout).toContain("issue new ones");
      for (const c of reclaim) {
        expect(notes.body.message).toContain(c);
        expect(check.detail).toContain(c);
      }
      // Run beside the hub (in its namespace). This home's operator token was made before serve, for the default
      // address, and serve answers on a test port: rotate it, as the CLI's own refusal says to.
      const rot = await s.cli(["auth", "rotate-operator"]);
      expect(rot.code, tail(rot.stdout + rot.stderr)).toBe(0);
      const photo = join("assets", "2026-12-28", "since.png"); // in no backup
      mkdirSync(join(folder, "assets", "2026-12-28"), { recursive: true });
      writeFileSync(join(folder, photo), "a made-up photo");
      const cp = Bun.spawnSync(["bash", "-c", copy!]);
      expect(cp.exitCode, cp.stderr.toString()).toBe(0);
      for (const c of reclaim) {
        const r = await s.cli(c.split(" ").slice(1));
        expect(r.code, `${c}: ${tail(r.stdout + r.stderr)}`).toBe(0);
      }
      const home = await until(async () => (await s.ask(`${origin}/vault/${name}/api/notes/n0`, operator)).status === 200, 15_000);
      expect(home, tail(s.log())).toBe(true);
      expect((await s.ask(`${origin}/vault/${name}-recovered/api/notes/n0`, operator)).status).not.toBe(200);
      expect(readFileSync(join(copy!.split(" ")[3]!, photo), "utf8")).toBe("a made-up photo");
    } finally {
      await s.stop();
    }
  }, 240_000);

  test("where vaults share one folder of attachments, the 503, status and doctor suggest the whole home, never the one-vault restore it refuses", async () => {
    const { h, name } = await home("data-missing-shared");
    seed(h, name, "n0", "made-up note 0");
    const shared = join(dirname(h), "shared");
    mkdirSync(shared);
    writeFileSync(join(h, "vault", ".env"), `ASSETS_DIR=${shared}\n`);
    const good = await cli(h, ["backup", "now", "--json"]);
    expect(good.code, tail(good.stderr)).toBe(0);
    const snap = JSON.parse(good.stdout).snapshot as string;
    for (const f of ["vault.db", "vault.db-wal", "vault.db-shm"]) rmSync(join(h, "vault", "data", name, f), { force: true });

    const one = `parachute restore <snapshot> --vault ${name} --as ${name}-recovered`;
    expect((await cli(h, ["restore", snap, "--vault", name, "--as", `${name}-recovered`])).code).toBe(1); // refused
    const port = await freePort();
    const origin = `http://127.0.0.1:${port}`;
    const operator = `op-${randomBytes(16).toString("hex")}`;
    const s = serveInNs(h, { PORT: String(port), PARACHUTE_BIND_HOST: "127.0.0.1", PARACHUTE_HUB_ORIGIN: origin, VAULT_AUTH_TOKEN: operator, PARACHUTE_BACKUP_SCHEDULE: "off" });
    let fix: string;
    try {
      const up = await until(async () => s.proc.exitCode !== null || (await s.ask(`${origin}/health`)).status === 200, 45_000);
      expect(up && s.proc.exitCode === null, tail(s.log())).toBe(true);
      const notes = await s.ask(`${origin}/vault/${name}/api/notes`, operator);
      expect(notes.status, JSON.stringify(notes.body)).toBe(503);
      expect(notes.body.message).toContain("`ASSETS_DIR=<its full path> parachute restore <snapshot>`");
      expect(notes.body.message).not.toContain("--vault");
      expect(JSON.stringify(notes.body)).not.toContain(shared); // the folder isn't named to whoever asks
      const st = await cli(h, ["status"], { env: { PORT: String(port) } });
      expect(st.stdout).toContain(`vault ${name}: DATA MISSING`);
      expect(st.stdout).not.toContain(`\`${one}`);
      const doc = await cli(h, ["doctor", "--json"], { env: { PORT: String(port) } });
      fix = JSON.parse(doc.stdout).checks.find((c: { name: string }) => c.name === `database:vault:${name}`).fix;
      expect(fix).toBe(`parachute stop && ASSETS_DIR=${shared} parachute restore <snapshot>`);
    } finally {
      await s.stop();
    }
    // Stopped, the restore it suggests brings the vault back.
    const back = await cli(h, ["restore", snap, "--yes"], { env: { ASSETS_DIR: shared } });
    expect(back.code, tail(back.stderr)).toBe(0);
    expect(existsSync(join(h, "vault", "data", name, "vault.db"))).toBe(true);
  }, 240_000);

  test("the 503 suggests only a restore this home takes: a free name, the whole home where another vault's files lead into it, no odd name in a command", async () => {
    const { h, name } = await home("data-missing-hints");
    const other = `${name}-recovered`; // the first name a restored copy would take
    const linked = `${name}-linked`;
    for (const v of [other, linked]) expect((await cli(h, ["create", v, "--no-mirror", "--json"], { vault: true })).code).toBe(0);
    const odd = "lost;$(id)";
    mkdirSync(join(h, "vault", "data", odd));
    writeFileSync(join(h, "vault", "data", odd, "vault.yaml"), "name: made-up\n");
    const snap = JSON.parse((await cli(h, ["backup", "now", "--json"])).stdout).snapshot as string;
    for (const f of ["vault.db", "vault.db-wal", "vault.db-shm"]) rmSync(join(h, "vault", "data", name, f), { force: true });
    const port = await freePort();
    const origin = `http://127.0.0.1:${port}`;
    const operator = `op-${randomBytes(16).toString("hex")}`;
    const s = serveInNs(h, { PORT: String(port), PARACHUTE_BIND_HOST: "127.0.0.1", PARACHUTE_HUB_ORIGIN: origin, VAULT_AUTH_TOKEN: operator, PARACHUTE_BACKUP_SCHEDULE: "off" });
    try {
      const up = await until(async () => s.proc.exitCode !== null || (await s.ask(`${origin}/health`)).status === 200, 45_000);
      expect(up && s.proc.exitCode === null, tail(s.log())).toBe(true);
      const said = async (v: string) => {
        const r = await s.ask(`${origin}/vault/${v}/api/notes`, operator);
        expect(r.status, JSON.stringify(r.body)).toBe(503);
        expect(JSON.stringify(r.body)).not.toContain(h);
        return r.body.message as string;
      };
      expect(await said(name)).toContain(`parachute restore <snapshot> --vault ${name} --as ${name}-recovered-2`);
      // The hub routes no such name; the server says it at its start.
      const about = s.log().split("\n").find((l) => l.includes(`"${odd}" is registered`)) ?? "";
      expect(about).toContain("`parachute restore <snapshot>`");
      for (const [, cmd] of about.matchAll(/`([^`]*)`/g)) expect(cmd).not.toContain("$(id)");
      // Another vault's assets lead where the restored one's would be: `restore --vault` refuses, so it isn't suggested.
      const assets = join(h, "vault", "data", linked, "assets");
      rmSync(assets, { recursive: true, force: true });
      symlinkSync(join(h, "vault", "data", `${name}-recovered-2`, "assets"), assets);
      expect((await cli(h, ["restore", snap, "--vault", name, "--as", `${name}-recovered-2`])).code).toBe(1);
      const whole = await said(name);
      expect(whole).toContain("`parachute restore <snapshot>`");
      expect(whole).not.toContain("--vault");
    } finally {
      await s.stop();
    }
  }, 240_000);
});

describe("a vault whose vault.db is damaged (R3-P1-15, R3-P2-14, R3-P1-16)", () => {
  test("serve starts and serves the healthy vault, 503 for the damaged one; status flags it; restore --yes puts it back byte for byte", async () => {
    const { h, name, dir } = await home("data-damaged");
    const other = `${name}-ok`;
    const made = await cli(h, ["create", other, "--no-mirror", "--json"], { vault: true });
    expect(made.code, tail(made.stderr)).toBe(0);
    for (let i = 0; i < 4; i++) seed(h, name, `n${i}`, `made-up note ${i}`);
    seed(h, other, "k1", "the healthy vault's note");
    const good = await cli(h, ["backup", "now", "--json"]);
    expect(good.code, tail(good.stderr)).toBe(0);
    const snap = JSON.parse(good.stdout).snapshot as string;
    const snapDb = join(dir, "snapshots", snap, "home", "vault", "data", name, "vault.db");
    const sha = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex");

    // Stopped: the damaged vault's first 8 KiB overwritten (its header and first pages gone).
    const dbPath = join(h, "vault", "data", name, "vault.db");
    for (const f of ["vault.db-wal", "vault.db-shm"]) rmSync(join(h, "vault", "data", name, f), { force: true });
    const bytes = readFileSync(dbPath);
    bytes.fill(0x41, 0, 8192);
    writeFileSync(dbPath, bytes);
    const damagedSha = sha(dbPath);

    // The damaged vault doesn't stop the backup (T-700): the healthy vault, hub.db and the settings are backed up, the
    // damaged one is named and left out, its good snapshot is kept, no file is swept; `backup now` and status exit 1.
    const partial = await cli(h, ["backup", "now", "--json"]);
    expect(partial.code, tail(partial.stderr)).toBe(1); // made and recorded, but not whole: a script stops here
    const pr = JSON.parse(partial.stdout);
    expect(pr).toMatchObject({ result: "ok", vaults_damaged: [name], swept: 0 });
    expect(pr.held.map((x: { snapshot: string }) => x.snapshot)).toContain(snap);
    const pm = JSON.parse(readFileSync(join(dir, "snapshots", pr.snapshot, "manifest.json"), "utf8"));
    expect(Object.keys(pm.vaults)).toEqual([other]);
    expect(pm.vaults_damaged).toEqual([name]);
    expect(pm.files["hub.db"]).toBeDefined();
    expect(sha(dbPath)).toBe(damagedSha); // read only
    const pv = await cli(h, ["backup", "verify", pr.snapshot, "--json"]);
    expect(pv.code, tail(pv.stderr)).toBe(0);
    const pst = await cli(h, ["backup", "status", "--json"]);
    expect(pst.code).toBe(1);
    expect(JSON.parse(pst.stdout)).toMatchObject({ status: "degraded", vaults_damaged: [name] });
    const plist = JSON.parse((await cli(h, ["restore", "--json"])).stdout).snapshots;
    expect(plist.find((x: { name: string }) => x.name === pr.snapshot)?.lacks).toEqual([{ vault: name, why: "damaged" }]);

    const port = await freePort();
    const origin = `http://127.0.0.1:${port}`;
    const operator = `op-${randomBytes(16).toString("hex")}`;
    const s = serveInNs(h, { PORT: String(port), PARACHUTE_BIND_HOST: "127.0.0.1", PARACHUTE_HUB_ORIGIN: origin, VAULT_AUTH_TOKEN: operator, PARACHUTE_BACKUP_SCHEDULE: "off" });
    try {
      const up = await until(async () => s.proc.exitCode !== null || (await s.ask(`${origin}/health`)).status === 200, 45_000);
      expect(up && s.proc.exitCode === null, tail(s.log())).toBe(true); // not exit 75
      const ok = await s.ask(`${origin}/vault/${other}/api/notes/k1`, operator);
      expect(ok.status, JSON.stringify(ok.body)).toBe(200);
      const bad = await s.ask(`${origin}/vault/${name}/api/notes`, operator);
      expect(bad.status, JSON.stringify(bad.body)).toBe(503);
      expect(bad.body).toMatchObject({ error_type: "vault_data_unreadable", vault: name, file: `vault/data/${name}/vault.db` });
      expect(JSON.stringify(bad.body)).not.toContain(h); // never the home's absolute path
      expect(bad.body.message).toContain(`parachute restore <snapshot> --vault ${name} --as ${name}-recovered`);
      expect(bad.body.message).toContain("parachute doctor");
      expect(sha(dbPath)).toBe(damagedSha); // left as it was: nothing made or written in its place
      const st = await cli(h, ["status"], { env: { PORT: String(port) } });
      expect(st.code).not.toBe(0);
      expect(st.stdout).toContain(`vault ${name}: DAMAGED`);
      expect(st.stdout).not.toContain(`vault ${other}: DAMAGED`);
      // The way back while serving: the vault from the snapshot beside the live ones, served at once.
      const beside = await cli(h, ["restore", snap, "--vault", name, "--as", `${name}-recovered`, "--json"]);
      expect(beside.code, tail(beside.stderr)).toBe(0);
      expect(await until(async () => (await s.ask(`${origin}/vault/${name}-recovered/api/notes/n0`, operator)).status === 200, 15_000)).toBe(true);

      // R4-P2-01, damaged: a backup can't read the damaged vault.db (it leaves it out), so the first step copies the
      // folder aside; the 503 says so too. The copy, run as given, keeps the damaged file. (`vault rm` and `vault rename`
      // are run live in the missing-vault test above; here the damaged vault stays for the whole-home restore below.)
      expect(bad.body.message).toContain("first copy its folder aside");
      expect(bad.body.message).not.toContain("backup now");
      const reclaim: string[] = JSON.parse(beside.stdout).reclaim;
      expect(reclaim).toHaveLength(3);
      expect(reclaim[0]).toStartWith(`cp -a ${join(h, "vault", "data", name)} `);
      expect(reclaim.slice(1)).toEqual([`parachute vault rm ${name} --yes`, `parachute vault rename ${name}-recovered ${name} --yes`]);
      const copy = reclaim[0]!.split(" ")[3]!;
      const cp = Bun.spawnSync(["cp", "-a", join(h, "vault", "data", name), copy]);
      expect(cp.exitCode, cp.stderr.toString()).toBe(0);
      expect(sha(join(copy, "vault.db"))).toBe(damagedSha);
    } finally {
      await s.stop();
    }

    // Stopped: the whole home back. The damaged vault can't be rescued: it says so, and the restore goes on.
    const r = await cli(h, ["restore", snap, "--yes", "--json"]);
    expect(r.code, tail(r.stderr)).toBe(0);
    const out = JSON.parse(r.stdout);
    expect(out.not_rescued).toEqual([expect.objectContaining({ vault: name, status: "unreadable, not rescued" })]);
    expect(JSON.parse(readFileSync(join(out.rescue_dir, `${name}.json`), "utf8")).status).toBe("unreadable, not rescued");
    expect(sha(join(out.moved_aside, "vault", "data", name, "vault.db"))).toBe(damagedSha); // the damaged file kept aside
    expect(sha(dbPath)).toBe(sha(snapDb)); // the vault as backed up, byte for byte
    const v = new Database(dbPath, { readonly: true });
    expect((v.query("SELECT count(*) AS n FROM notes WHERE id LIKE 'n%'").get() as { n: number }).n).toBe(4);
    v.close();
  }, 240_000);
});
