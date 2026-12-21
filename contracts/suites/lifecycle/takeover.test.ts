// First-run takeover: v0.8 moving onto a machine where the old hub and vault already run (a box being
// cut over). The 10-27 requirement (PLAN §8.0; lane E).
//
// `parachute-core takeover [--home <dir>] [--dry-run] [--yes] [--json]` finds an existing Parachute home and the old
// programs (installed or running), says what it found in plain words, and with --yes: backs up the home, pauses the
// old services, starts on the same data (no data conversion), checks every answer, and keeps the old programs
// installed but off. `takeover --rollback` goes back. Exit codes: 0 done; 2 flags; 7 an old process still holds the
// data (names its pid; nothing changed); 8 a check failed after start (it rolled itself back). `parachute-core serve`
// on a home with the old programs present and no takeover record refuses with exit 7 and says to run takeover.
//
// Each test builds a person's machine (_takeover-lib.ts): the stock 0.7 programs laid out as `bun add -g` does, a
// fake systemctl (an outside system) with an enabled, running parachute-hub.service and a leftover, disabled
// parachute-vault.service (a box can have both unit files), and a stock home made by those old programs. The
// takeover must pause only the units that are active or enabled.
//
// The stock home's vaults are at schema 32 and this core's is 35 (T-643, T-655), so opening the home migrates them, and an
// older engine refuses a migrated vault: the takeover reports the migration, and going back is restoring the backup
// ("restore-backup"; T-643 spec §8.4: "This ends 'going back … is code-only' … Backup first; restore is the way
// back"). So the rollback here exports every note changed under core, then puts the backup back. The code-only
// rollback (a home at core's own schema) has no stock home to show it here any more. Exit 8 (a failed post-start
// check) has no black-box trigger here either.
//
// Green since lane E (packages/cli/src/takeover.ts). The setup test proves the old install and stock home are real
// (the old `parachute` from the fake global install serves the notes). The fake systemctl runs every unit it is
// asked to start (ExecStart with Environment, drop-ins and environment files), so the machine is as a person has it:
// parachute-hub.service runs the old programs on the home. The takeover pauses a unit only on evidence (its process
// has this home's data open), and after a takeover the tests talk to the v0.8 parachute-core.service runs.
import { afterEach, describe, expect, test } from "bun:test";
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { decodeJwt, importPKCS8, SignJWT } from "jose";
import { until } from "../candidate-lib.ts";
import { rest, safeFetch } from "../lib.ts";
import {
  OLD_UNITS,
  core,
  dbHolders,
  fileHashes,
  findFiles,
  holders,
  json,
  makeStockHome,
  must,
  newMachine,
  oldStock,
  readNotes,
  requireCore,
  schemaOf,
  coreUnit,
  serving,
  startOldBox,
  oldInstallHash,
  treeHash,
  type Machine,
  type StockHome,
} from "./_takeover-lib.ts";

const HUB_UNIT = "parachute-hub.service";
const VAULT_UNIT = "parachute-vault.service";

let machines: Machine[] = [];
afterEach(async () => {
  for (const m of machines) await m.dispose();
  machines = [];
});

/**
 * A machine with the old programs, both old units, and a stock home with made-up notes, as a person has it:
 * parachute-hub.service runs the old programs (the fake systemctl runs it), parachute-vault.service is off.
 */
async function oldMachine(
  label: string,
  unitEnv?: (m: Machine) => Record<string, string>,
  managerPathFirst?: (user: string) => string,
): Promise<{ m: Machine; s: StockHome; noteCount: number }> {
  const m = await newMachine(label, { units: OLD_UNITS, managerPathFirst });
  machines.push(m);
  const s = await makeStockHome(m, { unitEnv: unitEnv?.(m) });
  // Every note in the vault (vault create seeds a few welcome notes of its own), read through the old hub unit.
  const all = await readNotes(s.origin, s.vaultName, s.readPass);
  must(all.status === 200 && all.notes.length >= s.notes.length, `setup: the old box listed ${all.status} / ${all.notes.length} notes`);
  return { m, s, noteCount: all.notes.length };
}

/**
 * What must not change: the home, the old global install, the npm prefix, the old unit files and unit states.
 * With `live`, an old box is running, and its own writes to its open SQLite files (`*.db`, `-wal`, `-shm`) are
 * not counted: those files must still be there, and every other file must be byte-identical.
 */
async function snapshot(m: Machine, live = false) {
  const home = live
    ? JSON.stringify([...fileHashes(m.home)].map(([p, h]) => [p, /\.db(-wal|-shm)?$/.test(p) ? "live sqlite file" : h]))
    : await treeHash(m.home);
  return {
    home,
    oldInstall: await oldInstallHash(m),
    npm: await treeHash(m.npmPrefix),
    unitFiles: Object.fromEntries(m.units.map((u) => [u, readFileSync(join(m.unitDir, u), "utf8")])),
    unitStates: Object.fromEntries(m.units.map((u) => [u, m.unit(u)])),
  };
}

function vaultDb(m: Machine, s: StockHome): string {
  const dbs = findFiles(m.home, "vault.db").filter((p) => p.includes(`/${s.vaultName}/`));
  must(dbs.length === 1, `setup: expected one vault.db for ${s.vaultName}, found ${dbs.length}`);
  return dbs[0]!;
}

function hubDb(m: Machine): string {
  const dbs = findFiles(m.home, "hub.db");
  must(dbs.length === 1, `setup: expected one hub.db in the home, found ${dbs.length}`);
  return dbs[0]!;
}

const MUTATING = /\b(start|stop|restart|enable|disable|mask|kill)\b/;

/** systemctl calls since `from` that change something, for `unit`. */
function changesTo(m: Machine, unit: string, from: number): string[] {
  const base = unit.replace(/\.service$/, "");
  return m.systemctlCalls().slice(from).filter((c) => MUTATING.test(c) && new RegExp(`\\b${base}(\\.service)?\\b`).test(c));
}

/** What a box's old unit carries besides the home's settings: ~/.bun/bin first on PATH, and BUN_INSTALL. */
const boxUnitEnv = (m: Machine) => ({ PATH: `${m.bunDir}/bin:/usr/local/bin:/usr/bin:/bin`, BUN_INSTALL: m.bunDir });

/**
 * What `systemd-run --user` gives a takeover: the user manager's PATH (as on one box, 10-29), with the fake
 * systemctl where systemctl lives, and no BUN_INSTALL (empty: the machine's env() can't unset it). No ~/.bun/bin.
 */
const managerEnv = (m: Machine) => ({ PATH: `${join(m.user, ".fake", "bin")}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`, BUN_INSTALL: "" });

const SCRIBE_ROW = { name: "parachute-scribe", port: 1943, paths: ["/scribe"], health: "/health", version: "0.5.0", stripPrefix: true };

/**
 * A stand-in for scribe as `bun add -g` installs it: a Bun script in ~/.bun/bin (so it needs `bun` on PATH too) that
 * answers /health on the port its supervisor gives it.
 */
function standInScribe(m: Machine): void {
  writeFileSync(
    join(m.bunDir, "bin", "parachute-scribe"),
    `#!/usr/bin/env bun\nBun.serve({ hostname: "127.0.0.1", port: Number(process.env.PORT || 1943), fetch: () => Response.json({ status: "ok" }) });\nsetInterval(() => {}, 1e9);\n`,
    { mode: 0o755 },
  );
}

/** Add module rows to the home's services.json, as their installs register them. */
function register(m: Machine, rows: object[]): void {
  const file = join(m.home, "services.json");
  const doc = JSON.parse(readFileSync(file, "utf8"));
  doc.services.push(...rows);
  writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`);
}

describe("takeover: setup", () => {
  test("setup works: the old global install is laid out as bun -g does and serves the stock home's notes", async () => {
    const stock = await oldStock();
    const { m, s, noteCount } = await oldMachine("tk-setup");
    // `parachute` on the person's PATH is the old hub from the global install, and so is the vault it starts.
    const which = await m.run(["sh", "-c", "command -v parachute; command -v parachute-vault; parachute --version"]);
    expect(which.stdout.trim().split("\n")).toEqual([join(m.user, ".bun/bin/parachute"), join(m.user, ".bun/bin/parachute-vault"), stock.hubVersion]);
    // The old hub unit runs the old programs on the home (the vault its child).
    {
      const db = vaultDb(m, s);
      const held = holders(db);
      expect(held.length).toBe(1);
      expect(held[0]!.cmd).toContain(join(m.user, ".bun/bin/parachute-vault"));
      // The made-up notes, through the old hub, with the read pass the old hub minted.
      const got = await readNotes(s.origin, s.vaultName, s.readPass);
      expect(got.status).toBe(200);
      expect(got.notes.length).toBe(noteCount);
      for (const n of s.notes) expect(got.notes.find((x) => x.id === n.id)?.content).toBe(n.content);
      // A running old box changes nothing in the home but its open SQLite files, so the refusal test can compare
      // the rest of the home while it runs.
      const a = await snapshot(m, true);
      await Bun.sleep(1500);
      expect(await snapshot(m, true)).toEqual(a);
    }
    expect(schemaOf(vaultDb(m, s))).toBeGreaterThan(0);
    expect(schemaOf(hubDb(m))).toBeGreaterThan(0);
    // The fake systemctl answers like systemd does.
    const st = await m.run(["systemctl", "--user", "is-active", HUB_UNIT]);
    expect([st.code, st.stdout.trim()]).toEqual([0, "active"]);
    const vs = await m.run(["systemctl", "--user", "is-enabled", VAULT_UNIT]);
    expect([vs.code, vs.stdout.trim()]).toEqual([1, "disabled"]);
  }, 120_000);
});

describe("takeover", () => {
  test("detection: --dry-run --json reports the old hub and vault, both units, the vaults with note counts and schemas, the vault's migration, a rollback that restores the backup", async () => {
    const stock = await oldStock();
    const { m, s, noteCount } = await oldMachine("tk-detect");
    const vaultSchema = schemaOf(vaultDb(m, s));
    const hubSchema = schemaOf(hubDb(m));
    const r = await core(m, ["takeover", "--home", m.home, "--dry-run", "--json"]);
    must(r.code === 0, `takeover --dry-run --json exited ${r.code}: ${r.stderr.slice(-600)}`);
    const rep = json(r, "takeover --dry-run --json");
    expect(rep.home).toBe(m.home);
    expect(rep.old.hub.version).toBe(stock.hubVersion);
    expect(rep.old.vault.version).toBe(stock.vaultVersion);
    expect(String(rep.old.hub.path).startsWith(join(m.user, ".bun/"))).toBe(true);
    expect(String(rep.old.vault.path).startsWith(join(m.user, ".bun/"))).toBe(true);
    const unit = (n: string) => (rep.units as any[]).find((u) => u.name === n || u.name === n.replace(/\.service$/, ""));
    // The running hub unit has this home's data open, so it is the one to pause; the leftover vault unit isn't.
    expect(unit(HUB_UNIT)).toMatchObject({ manager: "systemd", active: true, enabled: true, old: true });
    expect(unit(VAULT_UNIT)).toMatchObject({ manager: "systemd", active: false, enabled: false, old: false });
    expect((rep.running as any[]).length).toBeGreaterThan(0);
    for (const h of rep.running as any[]) expect(h.unit).toBe(HUB_UNIT);
    expect(rep.vaults).toEqual([{ name: s.vaultName, notes: noteCount, schema: vaultSchema }]);
    expect(rep.hub_schema).toBe(hubSchema);
    // The stock vault is below core's schema (32 < 35, T-643, T-655): opening it migrates the vault, not the hub, and an older
    // engine can't open it after, so going back is restoring the backup.
    expect(vaultSchema).toBeLessThan(35);
    expect(rep.migrations).toEqual([`vault ${s.vaultName}: schema ${vaultSchema} → 35`]);
    expect(rep.rollback).toBe("restore-backup");
    expect(Array.isArray(rep.plan) && rep.plan.length > 0).toBe(true);
  }, 120_000);

  test("a dry run changes nothing and says in plain words what it found", async () => {
    const { m, s, noteCount } = await oldMachine("tk-dry");
    const old = await oldStock();
    const before = await snapshot(m, true);
    const calls = m.systemctlCalls().length;
    const r = await core(m, ["takeover", "--home", m.home, "--dry-run"]);
    must(r.code === 0, `takeover --dry-run exited ${r.code}: ${r.stderr.slice(-600)}`);
    const text = r.stdout + r.stderr;
    for (const want of [old.hubVersion, old.vaultVersion, HUB_UNIT, VAULT_UNIT, s.vaultName]) expect(text).toContain(want);
    expect(text).toMatch(new RegExp(`\\b${noteCount} notes\\b`));
    // The migration, by name, and that going back means restoring the backup (not just starting the old programs).
    expect(text).toContain(`vault ${s.vaultName}: schema ${schemaOf(vaultDb(m, s))} → 35`);
    expect(text).toMatch(/restor\w* the backup/i);
    expect(text).not.toMatch(/nothing is converted/i);
    expect(await snapshot(m, true)).toEqual(before);
    expect(m.systemctlCalls().slice(calls).filter((c) => MUTATING.test(c))).toEqual([]);
    expect(existsSync(join(m.user, "parachute-takeover"))).toBe(false);
  }, 120_000);

  test("an unknown flag exits 2 and changes nothing", async () => {
    const { m } = await oldMachine("tk-flags");
    const before = await snapshot(m, true);
    const r = await core(m, ["takeover", "--home", m.home, "--yes", "--no-such-flag"]);
    must(r.code === 2, `takeover with an unknown flag exited ${r.code}, want 2: ${r.stderr.slice(-600)}`);
    expect(await snapshot(m, true)).toEqual(before);
  }, 120_000);

  test("serve refuses a home the old programs still own: exit 7, and it says to run takeover", async () => {
    const { m, s } = await oldMachine("tk-serve7");
    const before = await snapshot(m, true);
    const r = await m.run([requireCore(m.info), "serve"], { env: s.serveEnv, timeoutMs: 30_000 });
    must(r.code !== 137, "serve started on a home the old programs still own (still running after 30 s)");
    must(r.code === 7, `serve on a home the old programs still own exited ${r.code}, want 7: ${r.stderr.slice(-600)}`);
    expect(r.stdout + r.stderr).toMatch(/parachute-core takeover/);
    expect(await snapshot(m, true)).toEqual(before);
  }, 120_000);

  test("takeover backs up the home first: every file in a sha256 manifest, the databases holding the notes as before", async () => {
    const { m, s } = await oldMachine("tk-backup");
    // The old hub runs, so its open databases change as it stops (a checkpoint): every other file is compared by
    // its bytes, the databases by what they hold.
    const pre = fileHashes(m.home);
    const ids = (await readNotes(s.origin, s.vaultName, s.readPass)).notes.map((n) => n.id).sort();
    const r = await core(m, ["takeover", "--home", m.home, "--yes", "--json"]);
    must(r.code === 0, `takeover --yes exited ${r.code}: ${r.stderr.slice(-600)}`);
    const rep = json(r, "takeover --yes --json");
    const backup = String(rep.backup);
    expect(backup.startsWith(join(m.user, "parachute-takeover") + "/")).toBe(true);
    const manifest = readManifest(backup);
    for (const [path, sha] of pre) {
      if (path === "hub-instance.json") continue; // the running old hub's own run file, gone once it stops
      if (/\.db(-wal|-shm)?$/.test(path)) {
        if (path.endsWith(".db")) expect({ path, inManifest: manifest.has(path) }).toEqual({ path, inManifest: true });
        continue;
      }
      expect({ path, sha: manifest.get(path) }).toEqual({ path, sha });
    }
    // The backup holds those bytes: each manifest hash is the hash of some file in the backup folder.
    const byHash = new Map([...fileHashes(backup)].map(([p, h]) => [h, join(backup, p)]));
    for (const [path, sha] of manifest) expect({ path, inBackup: byHash.has(sha) }).toEqual({ path, inBackup: true });
    // And the backed-up vault database holds exactly the notes the old hub served.
    const rel = [...manifest.keys()].find((p) => p.endsWith(`/${s.vaultName}/vault.db`))!;
    const copy = byHash.get(manifest.get(rel)!)!;
    expect(notesIn(copy)).toEqual(ids);
  }, 120_000);

  test("takeover refuses while an old process holds the database: exit 7 names its pid, and nothing changes", async () => {
    const { m, s } = await oldMachine("tk-held");
    // The old programs, started by hand instead of by their unit (which is stopped, still enabled).
    await (await serving(m, s, HUB_UNIT)).stop();
    const box = await startOldBox(m, s);
    const held = holders(vaultDb(m, s));
    must(held.length === 1, `setup: expected the old vault to hold vault.db, got ${JSON.stringify(held)}`);
    const pid = held[0]!.pid;
    const before = await snapshot(m, true);
    const calls = m.systemctlCalls().length;
    const r = await core(m, ["takeover", "--home", m.home, "--yes", "--json"]);
    must(r.code === 7, `takeover while an old process holds the data exited ${r.code}, want 7: ${r.stderr.slice(-600)}`);
    expect(r.stdout + r.stderr).toMatch(new RegExp(`\\b${pid}\\b`));
    // Refused before anything: no old unit was stopped or disabled (and started again) on the way.
    expect(m.systemctlCalls().slice(calls).filter((c) => MUTATING.test(c))).toEqual([]);
    // Nothing changed: the home, the old install, the unit files, the units end as they were; no backup folder.
    expect(await snapshot(m, true)).toEqual(before);
    expect(existsSync(join(m.user, "parachute-takeover"))).toBe(false);
    // The old box is still the one serving.
    expect(box.proc.exitCode).toBe(null);
    expect((await readNotes(s.origin, s.vaultName, s.readPass)).status).toBe(200);
  }, 120_000);

  test("after takeover: old units stopped and disabled, old install untouched, core serves the same notes, an old pass verifies, the vault migrated after its backup", async () => {
    const { m, s } = await oldMachine("tk-after");
    const notesBefore = (await readNotes(s.origin, s.vaultName, s.readPass)).notes;
    const vaultSchema = schemaOf(vaultDb(m, s));
    const hubSchema = schemaOf(hubDb(m));
    const before = await snapshot(m, true);
    const calls = m.systemctlCalls().length;

    const r = await core(m, ["takeover", "--home", m.home, "--yes", "--json"]);
    must(r.code === 0, `takeover --yes exited ${r.code}: ${r.stderr.slice(-600)}`);

    // The old hub unit is paused and won't come back at boot; the leftover vault unit (off, disabled) is left alone.
    expect(m.unit(HUB_UNIT)).toEqual({ active: false, enabled: false });
    expect(changesTo(m, HUB_UNIT, calls).length).toBeGreaterThan(0);
    expect(m.unit(VAULT_UNIT)).toEqual({ active: false, enabled: false });
    expect(changesTo(m, VAULT_UNIT, calls)).toEqual([]);
    // The old programs stay installed, byte for byte, and so do their unit files.
    const after = await snapshot(m, true);
    expect(after.oldInstall).toBe(before.oldInstall);
    expect(after.npm).toBe(before.npm);
    expect(after.unitFiles).toEqual(before.unitFiles);

    const c = await coreUnit(m, s);
    try {
      const got = await readNotes(s.origin, s.vaultName, s.readPass); // minted by the old hub before takeover
      expect(got.status).toBe(200);
      expect(got.notes).toEqual(notesBefore);
    } finally {
      await c.stop();
    }
    // The vault is at core's schema now (T-643, T-655: 32 → 35); the hub's number didn't move. The backup, taken before
    // core first opened the home, holds the vault at the schema the old programs open.
    expect(schemaOf(vaultDb(m, s))).toBe(35);
    expect(schemaOf(hubDb(m))).toBe(hubSchema);
    const backup = String(json(r, "takeover --yes --json").backup);
    const manifest = readManifest(backup);
    const byHash = new Map([...fileHashes(backup)].map(([p, h]) => [h, join(backup, p)]));
    const rel = [...manifest.keys()].find((p) => p.endsWith(`/${s.vaultName}/vault.db`))!;
    expect(schemaOf(byHash.get(manifest.get(rel)!)!)).toBe(vaultSchema);
  }, 120_000);

  test("once paused, the old hub unit can't start again: not while the takeover runs, not by hand, not in an upgrade's gap while core is stopped (#127)", async () => {
    // On one box (#127) the paused hub unit (Restart=always) was started again and, while core was stopped for an
    // upgrade, took the port and ran the 0.7 hub on the live home. A paused unit must not start until a rollback.
    const { m, s } = await oldMachine("tk-fenced");
    // From the moment it is paused: while the takeover backs up and checks v0.8 on the home, the old hub can't start.
    const run = m.spawn([requireCore(m.info), "takeover", "--home", m.home, "--yes", "--json"]);
    const checking = await until(() => dbHolders(m.home).some((h) => h.cmd.includes("--listen")), 90_000, 50);
    must(checking, `setup: the takeover's check run never opened the data:\n${run.log().slice(-1500)}`);
    expect((await m.run(["systemctl", "--user", "start", HUB_UNIT])).code).not.toBe(0);
    must((await run.proc.exited) === 0, `takeover --yes exited ${run.proc.exitCode}: ${run.log().slice(-600)}`);
    await (await coreUnit(m, s)).stop(); // the upgrade's gap: core stopped, nothing holds the home

    const start = await m.run(["systemctl", "--user", "start", HUB_UNIT]);
    expect(start.code).not.toBe(0);
    const restart = await m.run(["systemctl", "--user", "restart", HUB_UNIT]);
    expect(restart.code).not.toBe(0);
    expect(m.unit(HUB_UNIT)).toEqual({ active: false, enabled: false });
    expect(dbHolders(m.home)).toEqual([]);
    // Core itself still starts, and serves the home.
    must((await m.run(["systemctl", "--user", "start", "parachute-core.service"])).code === 0, "starting parachute-core.service failed");
    const c = await coreUnit(m, s);
    try {
      expect((await readNotes(s.origin, s.vaultName, s.readPass)).status).toBe(200);
    } finally {
      await c.stop();
    }
  }, 120_000);

  test("a home taken over before #127 (its old hub unit stopped but still startable) is fixed when core starts: the old hub is stopped and can't start again; doctor warns until then", async () => {
    const { m, s } = await oldMachine("tk-leftover");
    const dropIns = join(m.unitDir, `${HUB_UNIT}.d`);
    const had = new Set(existsSync(dropIns) ? readdirSync(dropIns) : []);
    const r = await core(m, ["takeover", "--home", m.home, "--yes", "--json"]);
    must(r.code === 0, `takeover --yes exited ${r.code}: ${r.stderr.slice(-600)}`);
    await (await coreUnit(m, s)).stop();
    // What an older takeover left: whatever this one added beside the old unit's file is taken away again.
    for (const f of existsSync(dropIns) ? readdirSync(dropIns) : []) if (!had.has(f)) unlinkSync(join(dropIns, f));
    must((await m.run(["systemctl", "--user", "daemon-reload"])).code === 0, "setup: daemon-reload failed");

    const doctor = async () => json(await core(m, ["doctor", "--json"]), "doctor --json").checks.find((c: { name: string }) => c.name === "old-units");
    const warned = await doctor();
    expect(warned?.status).toBe("warn");
    expect(warned?.detail).toContain(HUB_UNIT);
    expect(warned?.fix).toBeTruthy();

    // The incident: the old hub started in the gap and serves the home with the 0.7 programs.
    must((await m.run(["systemctl", "--user", "start", HUB_UNIT])).code === 0, "setup: the unfenced old hub unit didn't start");
    await serving(m, s, HUB_UNIT);
    const oldPids = dbHolders(m.home).map((h) => h.pid);
    expect(oldPids.length).toBeGreaterThan(0);

    // Core starts (the upgrade's last step): it stops the old hub, keeps it from starting again, and serves the home.
    must((await m.run(["systemctl", "--user", "start", "parachute-core.service"])).code === 0, "starting parachute-core.service failed");
    // The old hub answers at the same origin until core has stopped it: wait for that first.
    expect(await until(() => !m.unit(HUB_UNIT).active, 60_000, 200)).toBe(true);
    const c = await coreUnit(m, s);
    try {
      expect(dbHolders(m.home).filter((h) => oldPids.includes(h.pid))).toEqual([]);
      expect((await readNotes(s.origin, s.vaultName, s.readPass)).status).toBe(200);
      expect((await doctor())?.status).toBe("pass");
    } finally {
      await c.stop();
    }
    expect((await m.run(["systemctl", "--user", "start", HUB_UNIT])).code).not.toBe(0);
    expect(dbHolders(m.home)).toEqual([]);
    // And the way back still works: rollback puts the old hub back on, running.
    const back = await core(m, ["takeover", "--home", m.home, "--rollback", "--yes", "--json"]);
    must(back.code === 0, `rollback exited ${back.code}: ${back.stderr.slice(-600)}`);
    expect(m.unit(HUB_UNIT)).toEqual({ active: true, enabled: true });
    await serving(m, s, HUB_UNIT);
  }, 240_000);

  test("the old units keep ~/.parachute only: core serves another home of its own on the same machine", async () => {
    const { m, s } = await oldMachine("tk-other");
    // The old hub unit (stopped here only to free the ports; its unit file stays) keeps ~/.parachute.
    await (await serving(m, s, HUB_UNIT)).stop();
    const other = join(m.user, "other-home");
    const env = { ...s.serveEnv, PARACHUTE_HOME: other };
    const made = await core(m, ["vault", "create", "elsewhere", "--no-mirror", "--json"], env);
    must(made.code === 0, `setup: parachute-core vault create on another home exited ${made.code}: ${made.stderr.slice(-400)}`);
    const box = m.spawn([requireCore(m.info), "serve"], { env });
    try {
      const up = await until(async () => box.proc.exitCode !== null || holders(join(other, "vault", "data", "elsewhere", "vault.db")).length > 0, 60_000);
      must(up && box.proc.exitCode === null, `serve on a home the old units don't keep exited ${box.proc.exitCode}: ${box.log().slice(-600)}`);
    } finally {
      await box.stop();
    }
  }, 120_000);

  test("a home with a link out of it is refused before anything changes: the backup couldn't copy it as it is", async () => {
    const { m } = await oldMachine("tk-link");
    // The snapshot helper hashes trees and refuses links, so it is taken without the link, and the link is checked
    // and removed before comparing.
    const before = await snapshot(m, true);
    const link = join(m.home, "linked-out");
    symlinkSync(join(m.user, "elsewhere"), link);
    const calls = m.systemctlCalls().length;
    const r = await core(m, ["takeover", "--home", m.home, "--yes", "--json"]);
    must(r.code !== 0, "takeover went ahead on a home with a link out of it");
    expect(r.stderr).toContain("linked-out");
    expect(readlinkSync(link)).toBe(join(m.user, "elsewhere"));
    unlinkSync(link);
    expect(await snapshot(m, true)).toEqual(before);
    expect(m.systemctlCalls().slice(calls).filter((c) => MUTATING.test(c))).toEqual([]);
    expect(existsSync(join(m.user, "parachute-takeover"))).toBe(false);
  }, 120_000);

  test("a home whose links stay inside it (a library's version links) is taken over: the backup keeps each link as a link", async () => {
    // Found by a rehearsal (lane H): a real home has transcription/bin/libggml.so -> libggml.so.0 -> libggml.so.0.15.1
    // and the like, and takeover refused the whole home for them.
    const { m } = await oldMachine("tk-inlinks");
    const bin = join(m.home, "transcription", "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "libmadeup.so.0.15.1"), "made-up library bytes");
    symlinkSync("libmadeup.so.0.15.1", join(bin, "libmadeup.so.0"));
    symlinkSync("libmadeup.so.0", join(bin, "libmadeup.so"));
    const r = await core(m, ["takeover", "--home", m.home, "--yes", "--json"]);
    must(r.code === 0, `takeover --yes on a home with links inside it exited ${r.code}: ${r.stderr.slice(-600)}`);
    const backup = String(json(r, "takeover --yes --json").backup);
    for (const home of [m.home, join(backup, "home")]) {
      expect(readlinkSync(join(home, "transcription", "bin", "libmadeup.so"))).toBe("libmadeup.so.0");
      expect(readlinkSync(join(home, "transcription", "bin", "libmadeup.so.0"))).toBe("libmadeup.so.0.15.1");
      expect(readFileSync(join(home, "transcription", "bin", "libmadeup.so"), "utf8")).toBe("made-up library bytes");
    }
    expect(m.unit(HUB_UNIT)).toEqual({ active: false, enabled: false });
  }, 120_000);

  test("takeover doesn't need a usable operator token: one issued under the box's old name is left alone, and the takeover succeeds", async () => {
    // Found by a rehearsal (lane H): a box's operator.token (and every script pass) carries the box's old hostname as
    // its issuer, which the old hub's server accepts through its unit's RENDER_EXTERNAL_URL but `auth mint-token`
    // doesn't. The takeover's check minted its read passes with that command, so every vault check failed (exit 8).
    const { m } = await oldMachine("tk-oldop");
    const opFile = join(m.home, "operator.token");
    const hub = new Database(hubDb(m), { readonly: true });
    const key = hub.query("SELECT kid, private_key_pem FROM signing_keys WHERE retired_at IS NULL").get() as { kid: string; private_key_pem: string };
    hub.close();
    const claims = decodeJwt(readFileSync(opFile, "utf8").trim());
    const renamed = await new SignJWT({ ...claims, iss: "https://box-old-name.example-tailnet.test" })
      .setProtectedHeader({ alg: "RS256", kid: key.kid })
      .sign(await importPKCS8(key.private_key_pem, "RS256"));
    writeFileSync(opFile, `${renamed}\n`, { mode: 0o600 });
    const r = await core(m, ["takeover", "--home", m.home, "--yes", "--json"]);
    must(r.code === 0, `takeover --yes with an operator token from the old name exited ${r.code}: ${r.stderr.slice(-600)}`);
    expect(readFileSync(opFile, "utf8")).toBe(`${renamed}\n`);
    expect(m.unit(HUB_UNIT)).toEqual({ active: false, enabled: false });
  }, 120_000);

  test("a takeover cut off during its check run (an ssh drop) is put back and finished by running takeover again", async () => {
    // Found by a rehearsal (lane H): cut off after pausing the old hub, a takeover left nothing serving the home,
    // and running it again "succeeded" with no unit to hand over to and nothing for --rollback to put back.
    const { m, s } = await oldMachine("tk-cut");
    const run = m.spawn([requireCore(m.info), "takeover", "--home", m.home, "--yes", "--json"]);
    const checking = await until(() => dbHolders(m.home).some((h) => h.cmd.includes("--listen")), 90_000, 50);
    must(checking, `setup: the takeover's check run never opened the data:\n${run.log().slice(-1500)}`);
    // The session drops: the takeover and its check run die together, mid-check.
    const cut = [
      ...readdirSync("/proc").filter((p) => /^\d+$/.test(p)).filter((p) => {
        try {
          const cmd = readFileSync(`/proc/${p}/cmdline`, "utf8");
          return cmd.includes("takeover") && cmd.includes(m.home);
        } catch {
          return false;
        }
      }).map(Number),
      ...dbHolders(m.home).filter((h) => h.cmd.includes("--listen")).map((h) => h.pid),
    ];
    for (const pid of cut) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
    await run.stop("SIGKILL");
    must(await until(() => dbHolders(m.home).length === 0, 15_000, 100), "setup: the cut-off check run still holds the data");
    expect(m.unit(HUB_UNIT)).toEqual({ active: false, enabled: false }); // what the cut left: nothing serves the home
    // The dry run says the paused unit is put back, paused again and handed over, not "nothing to pause".
    const dry = json(await core(m, ["takeover", "--home", m.home, "--dry-run", "--json"]), "takeover --dry-run --json");
    expect(dry.plan[0]).toContain(`put ${HUB_UNIT} back`);
    expect(dry.plan).toContain("run it from now on as parachute-core.service");
    // What a cut-off check run's modules leave (a rehearsal: an orphaned module holding its port, so the next check
    // run's couldn't start): processes carrying the check run's mark. This home's are stopped; another's not.
    const idle = [process.execPath, "-e", "Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } }); await Bun.sleep(600000)"];
    const orphan = m.spawn(idle, { env: { PARACHUTE_TAKEOVER_CHECK: "1", PARACHUTE_HOME: m.home } });
    const stranger = m.spawn(idle, { env: { PARACHUTE_TAKEOVER_CHECK: "1", PARACHUTE_HOME: join(m.user, "another-home") } });

    const again = await core(m, ["takeover", "--home", m.home, "--yes", "--json"]);
    must(again.code === 0, `takeover after the cut exited ${again.code}: ${again.stderr.slice(-800)}`);
    expect(again.stderr).toContain("was interrupted");
    // Stopped by a signal: Bun then reports signalCode, and exitCode stays null.
    const ended = (p: typeof orphan) => p.proc.exitCode !== null || p.proc.signalCode !== null;
    expect(await until(() => ended(orphan), 10_000, 100)).toBe(true);
    expect(ended(stranger)).toBe(false);
    await stranger.stop();
    const record = JSON.parse(readFileSync(join(m.home, "takeover.json"), "utf8"));
    expect({ state: record.state, paused: record.paused.map((u: { name: string }) => u.name), core_unit: record.core_unit }).toEqual({ state: "taken-over", paused: [HUB_UNIT], core_unit: "parachute-core.service" });
    const c = await coreUnit(m, s);
    try {
      expect((await readNotes(s.origin, s.vaultName, s.readPass)).status).toBe(200);
    } finally {
      await c.stop();
    }
    const back = await core(m, ["takeover", "--home", m.home, "--rollback", "--yes", "--json"]);
    must(back.code === 0, `rollback after the finished takeover exited ${back.code}: ${back.stderr.slice(-600)}`);
    expect(m.unit(HUB_UNIT)).toEqual({ active: true, enabled: true });
  }, 240_000);

  test("one takeover of a home at a time: a second one started while the first runs refuses with exit 7 and changes nothing", async () => {
    // Codex's review of the rehearsal fixes (lane H): two takeovers could both pass detection, then both pause, back
    // up and check the same home, and one could stop the other's check run.
    const { m } = await oldMachine("tk-twice");
    const first = m.spawn([requireCore(m.info), "takeover", "--home", m.home, "--yes", "--json"]);
    const started = await until(() => {
      try {
        return JSON.parse(readFileSync(join(m.home, "takeover.json"), "utf8")).state === "taking-over";
      } catch {
        return false;
      }
    }, 90_000, 20);
    must(started, `setup: the first takeover never recorded its start:\n${first.log().slice(-1500)}`);
    const backups = () => (existsSync(join(m.user, "parachute-takeover")) ? readdirSync(join(m.user, "parachute-takeover")).length : 0);
    const before = backups();
    // The second reaches the same home through a link to it: the same lock all the same.
    const alias = join(m.user, "home-link");
    symlinkSync(m.home, alias);
    const second = await core(m, ["takeover", "--home", alias, "--yes", "--json"]);
    expect(second.code).toBe(7);
    // Refused by the lock, before it reads anything (the record's pid check is only a second line).
    expect(second.stderr).toContain("another takeover or rollback of");
    expect(backups()).toBe(before);
    const code = await first.proc.exited;
    must(code === 0, `the first takeover exited ${code}: ${first.log().slice(-1200)}`);
    expect(JSON.parse(readFileSync(join(m.home, "takeover.json"), "utf8")).state).toBe("taken-over");
    expect(m.unit(HUB_UNIT)).toEqual({ active: false, enabled: false });
  }, 240_000);

  test("a restore cut off between its two renames (no home, the restored copy beside it) is finished by --rollback", async () => {
    // Codex's review of the rehearsal fixes (lane H): restore() moves the home aside, then the restored copy in; a cut
    // between the two left no home at all, and neither takeover nor --rollback found anything to finish.
    const { m, s } = await oldMachine("tk-swap");
    await (await serving(m, s, HUB_UNIT)).stop();
    must((await m.run(["systemctl", "--user", "disable", HUB_UNIT])).code === 0, "setup: disabling the old hub unit failed");
    const staged = `${m.home}.restoring-cut`;
    cpSync(m.home, staged, { recursive: true });
    const now = new Date().toISOString();
    const record = {
      state: "taking-over", stage: "checking", at: now, version: "made-up", home: m.home, backup: "", rollback: "code-only", migrations: [],
      paused: [{ name: HUB_UNIT, manager: "systemd", active: true, enabled: true }], core_unit: null, issuer: s.origin,
      restored_at: now, moved_aside: `${m.home}.after-takeover-cut`,
    };
    writeFileSync(join(staged, "takeover.json"), JSON.stringify(record));
    // The person reaches the home through a link to it, which the cut leaves dangling.
    const link = join(m.user, "home-link");
    symlinkSync(m.home, link);
    renameSync(m.home, `${m.home}.after-takeover-cut`);
    const dry = await core(m, ["takeover", "--home", link, "--dry-run"]);
    expect(dry.code).toBe(1);
    expect(dry.stderr).toContain("--rollback --yes` finishes it");
    const back = await core(m, ["takeover", "--home", link, "--rollback", "--yes", "--json"]);
    must(back.code === 0, `--rollback after a cut-off restore exited ${back.code}: ${back.stderr.slice(-800)}`);
    expect(back.stderr).toContain("was cut off before the restored copy took its place");
    expect(existsSync(staged)).toBe(false);
    expect(existsSync(join(m.home, "takeover.json"))).toBe(false);
    expect(m.unit(HUB_UNIT)).toEqual({ active: true, enabled: true });
    const c = await serving(m, s, HUB_UNIT);
    try {
      expect((await readNotes(s.origin, s.vaultName, s.readPass)).status).toBe(200);
    } finally {
      await c.stop();
    }
  }, 240_000);

  test("putting a cut-off takeover back keeps its record until the old unit has the data open again", async () => {
    // Codex's review of the rehearsal fixes (lane H): systemd accepting a start doesn't mean the old hub serves; if
    // the record went first, a unit that then failed left paused data and nothing for --rollback to finish.
    const { m, s } = await oldMachine("tk-stuck");
    const run = m.spawn([requireCore(m.info), "takeover", "--home", m.home, "--yes", "--json"]);
    must(await until(() => dbHolders(m.home).some((h) => h.cmd.includes("--listen")), 90_000, 50), `setup: no check run:\n${run.log().slice(-1500)}`);
    // Only this machine's: the takeover run on this home, and the check run holding this home's data.
    const checkRuns = dbHolders(m.home).filter((h) => h.cmd.includes("--listen")).map((h) => h.pid);
    for (const p of readdirSync("/proc").filter((x) => /^\d+$/.test(x))) {
      try {
        const cmd = readFileSync(`/proc/${p}/cmdline`, "utf8");
        if ((cmd.includes("takeover") && cmd.includes(m.home)) || checkRuns.includes(Number(p))) process.kill(Number(p), "SIGKILL");
      } catch {}
    }
    await run.stop("SIGKILL");
    must(await until(() => dbHolders(m.home).length === 0, 15_000, 100), "setup: the cut-off check run still holds the data");
    // The old hub's unit now starts something that never opens the home (as a unit that fails after starting would).
    const unitFile = join(m.unitDir, HUB_UNIT);
    const text = readFileSync(unitFile, "utf8");
    writeFileSync(unitFile, text.replace(/^ExecStart=.*$/m, "ExecStart=/bin/sleep 600"));
    const stuck = await m.run([requireCore(m.info), "takeover", "--home", m.home, "--yes", "--json"], { timeoutMs: 200_000 });
    expect(stuck.code).not.toBe(0);
    expect(stuck.stderr).toContain("the record stays");
    expect(JSON.parse(readFileSync(join(m.home, "takeover.json"), "utf8")).state).toBe("taking-over");
    // Fixed, --rollback finishes the put-back.
    await m.run(["systemctl", "--user", "stop", HUB_UNIT]);
    writeFileSync(unitFile, text);
    const back = await m.run([requireCore(m.info), "takeover", "--home", m.home, "--rollback", "--yes", "--json"], { timeoutMs: 200_000 });
    must(back.code === 0, `--rollback after fixing the unit exited ${back.code}: ${back.stderr.slice(-800)}`);
    expect(existsSync(join(m.home, "takeover.json"))).toBe(false);
    expect(m.unit(HUB_UNIT)).toEqual({ active: true, enabled: true });
    await serving(m, s, HUB_UNIT);
  }, 400_000);

  test("takeover and rollback through a link to the home act on the real folder and leave the link as it was", async () => {
    // Codex's review of the rehearsal fixes (lane H): a restore through a link to the home would replace the link,
    // and the old units, which name the real folder, would reopen the data the restore was meant to replace.
    const { m, s } = await oldMachine("tk-homelink");
    const link = join(m.user, "home-link");
    symlinkSync(m.home, link);
    const r = await core(m, ["takeover", "--home", link, "--yes", "--json"]);
    must(r.code === 0, `takeover through a link to the home exited ${r.code}: ${r.stderr.slice(-600)}`);
    const record = JSON.parse(readFileSync(join(m.home, "takeover.json"), "utf8"));
    expect(record.home).toBe(realpathSync(m.home));
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    await (await coreUnit(m, s)).stop();
    const back = await core(m, ["takeover", "--home", link, "--rollback", "--yes", "--json"]);
    must(back.code === 0, `rollback through the link exited ${back.code}: ${back.stderr.slice(-600)}`);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readlinkSync(link)).toBe(m.home);
    expect(m.unit(HUB_UNIT)).toEqual({ active: true, enabled: true });
  }, 240_000);

  test("takeover from a shell that still has the old box's settings (its port, origin and key source) checks v0.8 against itself and succeeds", async () => {
    // Found by lane E's walkthrough: a check run that took the shell's PARACHUTE_HUB_JWKS_ORIGIN fetched keys from
    // the old box's address, where nothing listens once it is paused, and every vault answered 401. Since T-1003 the
    // vault inside serve reads its hub's keys in-process, so only the child build still fetches them (the
    // check-run-trusts-the-shell mutant runs on that build).
    const { m, s } = await oldMachine("tk-shell");
    const r = await core(m, ["takeover", "--home", m.home, "--yes", "--json"], s.serveEnv);
    must(r.code === 0, `takeover --yes from the old box's environment exited ${r.code}: ${r.stderr.slice(-600)}`);
    expect(m.unit(HUB_UNIT)).toEqual({ active: false, enabled: false });
    const c = await coreUnit(m, s);
    try {
      expect((await readNotes(s.origin, s.vaultName, s.readPass)).status).toBe(200);
    } finally {
      await c.stop();
    }
  }, 120_000);

  test("takeover under the user manager's PATH (systemd-run --user) checks v0.8 with the old unit's PATH and BUN_INSTALL: a module whose program is only there starts, and the takeover succeeds", async () => {
    // Found on a box (10-29): `takeover --yes` ran under `systemd-run --user`, so it had the user manager's
    // PATH (no ~/.bun/bin) and no BUN_INSTALL. Its check run took that environment, v0.8 couldn't find the registered
    // scribe's program, /api/ready stayed false, and after 90 s the takeover put everything back (exit 8). The old
    // unit's PATH has ~/.bun/bin, and parachute-core.service would have carried it over.
    const { m, s } = await oldMachine("tk-unitenv", boxUnitEnv);
    standInScribe(m);
    register(m, [SCRIBE_ROW]);
    // The old hub as the box runs it: restarted with scribe registered (its unit's PATH finds the program).
    await m.run(["systemctl", "--user", "restart", HUB_UNIT]);
    await serving(m, s, HUB_UNIT);
    // Long enough to see a failed check's own exit 8 (its 90 s wait, then the restore), not the harness's kill.
    const r = await m.run([requireCore(m.info), "takeover", "--home", m.home, "--yes", "--json"], { env: managerEnv(m), timeoutMs: 200_000 });
    must(r.code === 0, `takeover --yes under the user manager's PATH exited ${r.code}: ${r.stderr.slice(-800)}`);
    expect(r.stderr).toContain(`with ${HUB_UNIT}'s environment`);
    expect(readFileSync(join(m.unitDir, "parachute-core.service"), "utf8")).toContain(`Environment="PATH=${boxUnitEnv(m).PATH}"`);
    // parachute-core.service, with that same environment, has scribe up too: ready, and scribe answers through it.
    const c = await coreUnit(m, s);
    try {
      const ready = await until(async () => {
        const res = await safeFetch(`${s.origin}/api/ready`, { headers: { accept: "application/json" } });
        return res.status === 200 && (await res.json().catch(() => ({})))?.ready === true;
      }, 60_000, 250);
      expect(ready).toBe(true);
      expect((await safeFetch(`${s.origin}/scribe/health`)).status).toBe(200);
    } finally {
      await c.stop();
    }
  }, 300_000);

  test("the dry run warns when a registered module's program isn't on the PATH v0.8 will run with (the old unit's), and only then", async () => {
    // Scribe's program is on the old unit's PATH (not the caller's): no warning. Surface's is nowhere: a warning.
    const { m } = await oldMachine("tk-unfound", boxUnitEnv);
    standInScribe(m);
    register(m, [SCRIBE_ROW, { name: "parachute-surface", port: 1946, paths: ["/surface"], health: "/surface/healthz", version: "0.1.0" }]);
    const before = await snapshot(m, true);
    const calls = m.systemctlCalls().length;
    const dry = await core(m, ["takeover", "--home", m.home, "--dry-run"], managerEnv(m));
    must(dry.code === 0, `takeover --dry-run exited ${dry.code}: ${dry.stderr.slice(-600)}`);
    expect(dry.stdout).toContain(`Warning: v0.8 won't find \`parachute-surface\` (parachute-surface) on the PATH it will run with (${HUB_UNIT}'s)`);
    expect(dry.stdout).not.toContain("`parachute-scribe`");
    const j = json(await core(m, ["takeover", "--home", m.home, "--dry-run", "--json"], managerEnv(m)), "takeover --dry-run --json");
    expect(j.unfound).toEqual([{ name: "parachute-surface", command: "parachute-surface" }]);
    expect(m.systemctlCalls().slice(calls).filter((c) => MUTATING.test(c))).toEqual([]);
    expect(await snapshot(m, true)).toEqual(before);
  }, 120_000);

  test("a unit with no PATH of its own runs with the user manager's: the dry run looks modules' programs up there, not on the caller's PATH", async () => {
    // The other way round from that box: run from a shell whose PATH has the program, for a unit that will
    // run with the manager's PATH, which hasn't. The check would pass and parachute-core.service couldn't start it.
    // And a program only in a manager PATH folder with a space in its name (systemd prints that PATH as $'…') is found.
    const { m } = await oldMachine("tk-mgrpath", undefined, (user) => join(user, "my tools", "bin"));
    const shellBin = join(m.user, "shell-bin");
    const toolsBin = join(m.user, "my tools", "bin");
    for (const [dir, prog] of [[shellBin, "parachute-surface"], [toolsBin, "parachute-scribe"]] as const) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, prog), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    }
    register(m, [SCRIBE_ROW, { name: "parachute-surface", port: 1946, paths: ["/surface"], health: "/surface/healthz", version: "0.1.0" }]);
    const dry = await core(m, ["takeover", "--home", m.home, "--dry-run", "--json"], { PATH: `${shellBin}:${m.env().PATH}` });
    expect(json(dry, "takeover --dry-run --json").unfound).toEqual([{ name: "parachute-surface", command: "parachute-surface" }]);
    expect(dry.stderr).toContain(`Warning: v0.8 won't find \`parachute-surface\` (parachute-surface) on the PATH it will run with (${HUB_UNIT}'s)`);
  }, 120_000);

  test("when parachute-core.service can't serve (its port is taken), takeover puts everything back and exits 8", async () => {
    const { m, s } = await oldMachine("tk-unitfail");
    // Something else on the machine takes the hub's port as soon as the old hub lets go of it, so the unit's v0.8
    // can't bind it. The check run (on a free port) passes; only the hand-over to the unit fails.
    const squatter = m.spawn([process.execPath, "-e", `for (;;) { try { Bun.listen({ hostname: "127.0.0.1", port: ${s.port}, socket: { data() {} } }); break; } catch { await Bun.sleep(20); } } await Bun.sleep(600000)`]);
    try {
      const r = await m.run([requireCore(m.info), "takeover", "--home", m.home, "--yes", "--json"], { timeoutMs: 240_000 });
      must(r.code === 8, `takeover with a unit that can't serve exited ${r.code}, want 8: ${r.stderr.slice(-600)}`);
      expect(r.stderr).toContain("parachute-core.service");
      // The old hub unit is back on, v0.8's unit is off, and there is no takeover record.
      expect(m.unit(HUB_UNIT)).toEqual({ active: true, enabled: true });
      expect(m.unit(VAULT_UNIT)).toEqual({ active: false, enabled: false });
      expect(m.unit("parachute-core.service")).toEqual({ active: false, enabled: false });
      expect(existsSync(join(m.home, "takeover.json"))).toBe(false);
    } finally {
      await squatter.stop();
    }
    // The old programs, as their unit runs them again (restarted now the port is free), serve the notes as before.
    await m.run(["systemctl", "--user", "restart", HUB_UNIT]);
    await serving(m, s, HUB_UNIT);
    const got = await readNotes(s.origin, s.vaultName, s.readPass);
    expect(got.status).toBe(200);
    for (const n of s.notes) expect(got.notes.find((x) => x.id === n.id)?.content).toBe(n.content);
  }, 180_000);

  test("a unit whose environment file names another home is left alone, even when a drop-in's Environment= names this one (systemd's precedence)", async () => {
    const { m } = await oldMachine("tk-envfile");
    // systemd.exec(5): variables from EnvironmentFile= override Environment=, whatever the order of the lines.
    const envFile = join(m.user, "hub.env");
    writeFileSync(envFile, `PARACHUTE_HOME=${join(m.user, "another-home")}\n`);
    const unit = join(m.unitDir, HUB_UNIT);
    writeFileSync(unit, readFileSync(unit, "utf8").replace("[Service]\n", `[Service]\nEnvironmentFile=${envFile}\n`));
    mkdirSync(`${unit}.d`, { recursive: true });
    writeFileSync(join(`${unit}.d`, "home.conf"), `[Service]\nEnvironment=PARACHUTE_HOME=${m.home}\n`);
    await m.run(["systemctl", "--user", "restart", HUB_UNIT]); // now serving the other home, as systemd would run it
    await Bun.sleep(3000);
    const calls = m.systemctlCalls().length;
    const r = await core(m, ["takeover", "--home", m.home, "--dry-run", "--json"]);
    must(r.code === 0, `takeover --dry-run exited ${r.code}: ${r.stderr.slice(-600)}`);
    const hub = (json(r, "takeover --dry-run --json").units as any[]).find((u) => u.name === HUB_UNIT);
    expect(hub?.old).toBe(false);
    const y = await core(m, ["takeover", "--home", m.home, "--yes", "--json"]);
    expect(changesTo(m, HUB_UNIT, calls)).toEqual([]);
    expect(m.unit(HUB_UNIT)).toEqual({ active: true, enabled: true });
    void y;
  }, 180_000);

  test("a unit whose quoted home has a space in it is read whole: one that serves '<this home> other' is left alone", async () => {
    const { m } = await oldMachine("tk-quoted");
    const unit = join(m.unitDir, HUB_UNIT);
    mkdirSync(`${unit}.d`, { recursive: true });
    writeFileSync(join(`${unit}.d`, "home.conf"), `[Service]\nEnvironment="PARACHUTE_HOME=${m.home} other"\n`);
    await m.run(["systemctl", "--user", "restart", HUB_UNIT]); // now serving '<this home> other'
    await Bun.sleep(3000);
    const calls = m.systemctlCalls().length;
    const r = await core(m, ["takeover", "--home", m.home, "--dry-run", "--json"]);
    must(r.code === 0, `takeover --dry-run exited ${r.code}: ${r.stderr.slice(-600)}`);
    const hub = (json(r, "takeover --dry-run --json").units as any[]).find((u) => u.name === HUB_UNIT);
    expect(hub?.old).toBe(false);
    await core(m, ["takeover", "--home", m.home, "--yes", "--json"]);
    expect(changesTo(m, HUB_UNIT, calls)).toEqual([]);
    expect(m.unit(HUB_UNIT)).toEqual({ active: true, enabled: true });
  }, 180_000);

  test("an old unit that is enabled but not running can't be seen serving any home: refused before anything changes", async () => {
    const { m, s } = await oldMachine("tk-unseen");
    await (await serving(m, s, HUB_UNIT)).stop(); // stopped, still enabled: what it serves can't be seen
    const before = await snapshot(m);
    const calls = m.systemctlCalls().length;
    const r = await core(m, ["takeover", "--home", m.home, "--yes", "--json"]);
    must(r.code !== 0, "takeover went ahead with an enabled old unit it couldn't see");
    expect(r.stderr).toContain(HUB_UNIT);
    expect(await snapshot(m)).toEqual(before);
    expect(m.systemctlCalls().slice(calls).filter((c) => MUTATING.test(c))).toEqual([]);
    expect(existsSync(join(m.user, "parachute-takeover"))).toBe(false);
  }, 120_000);

  test("a drop-in that makes parachute-core.service reach another unit (Also=) stops the hand-over: exit 8, everything back, that unit untouched", async () => {
    const { m, s } = await oldMachine("tk-also");
    // A drop-in left on the core unit's name; enabling or disabling it would also enable or disable the vault unit.
    const dir = join(m.unitDir, "parachute-core.service.d");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "also.conf"), `[Install]\nAlso=${VAULT_UNIT}\n`);
    const calls = m.systemctlCalls().length;
    const r = await m.run([requireCore(m.info), "takeover", "--home", m.home, "--yes", "--json"], { timeoutMs: 240_000 });
    must(r.code === 8, `takeover with a core unit that reaches ${VAULT_UNIT} exited ${r.code}, want 8: ${r.stderr.slice(-600)}`);
    expect(r.stderr).toContain(VAULT_UNIT);
    expect(changesTo(m, VAULT_UNIT, calls)).toEqual([]);
    expect(m.systemctlCalls().slice(calls).filter((c) => /\benable\b.*parachute-core/.test(c))).toEqual([]);
    expect(m.unit(HUB_UNIT)).toEqual({ active: true, enabled: true });
    expect(existsSync(join(m.home, "takeover.json"))).toBe(false);
    await serving(m, s, HUB_UNIT);
  }, 300_000);

  test("a parachute-core.service that serves another home is never replaced: refused before anything changes", async () => {
    const { m } = await oldMachine("tk-coreunit");
    const theirs = join(m.unitDir, "parachute-core.service");
    const text = `[Service]\nExecStart=/opt/elsewhere/bin/parachute-core serve\nEnvironment=PARACHUTE_HOME=${join(m.user, "another-home")}\n`;
    writeFileSync(theirs, text);
    const before = await snapshot(m, true);
    const calls = m.systemctlCalls().length;
    const r = await core(m, ["takeover", "--home", m.home, "--yes", "--json"]);
    must(r.code !== 0, "takeover went ahead and replaced another home's parachute-core.service");
    expect(r.stderr).toContain("parachute-core.service");
    expect(readFileSync(theirs, "utf8")).toBe(text);
    expect(await snapshot(m, true)).toEqual(before);
    expect(m.systemctlCalls().slice(calls).filter((c) => MUTATING.test(c))).toEqual([]);
    expect(existsSync(join(m.user, "parachute-takeover"))).toBe(false);
  }, 120_000);

  test("rollback: the backup goes back, a note written under core is exported first, and the old programs read and update the home", async () => {
    const { m, s } = await oldMachine("tk-rollback");
    const before = await snapshot(m, true);
    const vaultSchema = schemaOf(vaultDb(m, s));
    const t = await core(m, ["takeover", "--home", m.home, "--yes", "--json"]);
    must(t.code === 0, `takeover --yes exited ${t.code}: ${t.stderr.slice(-600)}`);
    const backup = String(json(t, "takeover --yes --json").backup);

    // Written to the v0.8 the unit runs; the rollback is what stops it.
    await coreUnit(m, s);
    const made = await rest(`${s.origin}/vault/${s.vaultName}`, s.writePass).post("/notes", {
      path: "garden/written-under-core",
      content: "Planted garlic in October; mulch after the first frost.",
      tags: ["made-up"],
    });
    expect(made.status).toBe(201);
    const written = { id: made.body.id, updatedAt: made.body.updatedAt };

    const calls = m.systemctlCalls().length;
    const r = await core(m, ["takeover", "--rollback", "--yes", "--json"]);
    must(r.code === 0, `takeover --rollback --yes exited ${r.code}: ${r.stderr.slice(-600)}`);
    // Core migrated the vault (32 → 35, T-643, T-655), which the old programs can't open: the rollback restores the backup,
    // after exporting every note changed since, so the note written under core is kept beside it.
    const out = json(r, "takeover --rollback --yes --json");
    expect(out).toMatchObject({ rolled_back: true, rollback: "restore-backup" });
    expect(out.exported_notes).toBeGreaterThanOrEqual(1);
    expect(schemaOf(vaultDb(m, s))).toBe(vaultSchema);
    const exports = readdirSync(backup).filter((n) => n.startsWith("changed-since-takeover-"));
    expect(exports.length).toBe(1);
    const changed = readdirSync(join(backup, exports[0]!)).flatMap((f) => JSON.parse(readFileSync(join(backup, exports[0]!, f), "utf8")).changed as any[]);
    expect(changed.find((n) => n.id === written.id)).toMatchObject({ content: "Planted garlic in October; mulch after the first frost.", tags: expect.arrayContaining(["made-up"]) });
    // The old hub unit is back on and enabled; the leftover vault unit stays as it was.
    expect(m.unit(HUB_UNIT)).toEqual({ active: true, enabled: true });
    expect(changesTo(m, HUB_UNIT, calls).length).toBeGreaterThan(0);
    expect(m.unit(VAULT_UNIT)).toEqual({ active: false, enabled: false });
    expect((await snapshot(m, true)).oldInstall).toBe(before.oldInstall);

    // Nothing of the takeover is left beside the old unit: stopped by hand, it starts again by hand (#127).
    must((await m.run(["systemctl", "--user", "stop", HUB_UNIT])).code === 0, "stopping the old hub unit failed");
    expect((await m.run(["systemctl", "--user", "start", HUB_UNIT])).code).toBe(0);
    expect(m.unit(HUB_UNIT)).toEqual({ active: true, enabled: true });
    // The old programs, as their unit runs them again, on the restored home: every note as it was, the one written
    // under core only in the export, and a note reads and updates.
    await serving(m, s, HUB_UNIT);
    {
      const api = rest(`${s.origin}/vault/${s.vaultName}`, s.writePass);
      expect((await api.get(`/notes/${written.id}`)).status).toBe(404);
      for (const n of s.notes) expect((await api.get(`/notes/${n.id}`)).body.content).toBe(n.content);
      const first = s.notes[0]!;
      const got = await api.get(`/notes/${first.id}`);
      expect(got.status).toBe(200);
      const up = await api.patch(`/notes/${first.id}`, { content: "Garlic mulched.", if_updated_at: got.body.updatedAt });
      expect(up.status).toBe(200);
      expect((await api.get(`/notes/${first.id}`)).body.content).toBe("Garlic mulched.");
    }
  }, 120_000);
});

/** The note ids in a vault database file (a backup copy, read from a scratch copy of it). */
function notesIn(db: string): string[] {
  const d = new Database(db, { readonly: true });
  try {
    return (d.query("SELECT id FROM notes ORDER BY id").all() as { id: string }[]).map((r) => r.id);
  } finally {
    d.close();
  }
}

/**
 * The backup's manifest: `<backup>/manifest.json`, a sha256 per file with paths relative to the home. Accepts
 * {files: {path: sha}}, {files: [{path, sha256}]}, [{path, sha256}] or {path: sha}.
 */
function readManifest(backup: string): Map<string, string> {
  const file = join(backup, "manifest.json");
  must(existsSync(file), `no manifest.json in the backup folder (it has: ${existsSync(backup) ? readdirSync(backup).join(", ") : "no folder"})`);
  const raw = JSON.parse(readFileSync(file, "utf8"));
  const body = raw.files ?? raw;
  const out = new Map<string, string>();
  if (Array.isArray(body)) for (const e of body) out.set(String(e.path).replace(/^\.\//, ""), e.sha256);
  else for (const [k, v] of Object.entries(body)) out.set(k.replace(/^\.\//, ""), String(v));
  return out;
}
