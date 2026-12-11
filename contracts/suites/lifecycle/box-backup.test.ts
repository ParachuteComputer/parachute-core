// The home's backup (T-700 F6, backup half of box-backup-restore): `parachute backup now` backs up the whole home into
// `.parachute-backups` beside it (hub.db and each vault.db by VACUUM INTO, the settings, a version 2 manifest), folders
// 0700 and files 0600; `parachute backup status` says why it isn't ok (never, same-disk); the vault's old name runs the
// same backup; `parachute serve` backs a never-backed-up home up at its start, in a child, and a vault admin's
// /vault/<name>/api/health and the root /health report it to an admin, never to a reader or the unauthenticated. Restore and verify are PR 1D.
//
// Runs on the candidate (`TMPDIR=/tmp bun run candidate -- suites/lifecycle/box-backup.test.ts`), made-up data only.
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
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
      const mint = async (scope: string) => {
        const m = await cli(h, ["auth", "mint-token", "--scope", `vault:${name}:${scope}`, "--ephemeral"], { env: { PARACHUTE_HUB_ORIGIN: origin } });
        expect(m.code, tail(m.stderr)).toBe(0);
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
