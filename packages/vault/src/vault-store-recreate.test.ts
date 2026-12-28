/**
 * A vault deleted and made again under the same name while the server runs (0.9.3, T-463): the open handle to the
 * old database file must not serve the new vault. The running server also lets go of a deleted vault's triggers.
 */
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdirSync, rmSync } from "fs";
import { basename, join } from "path";
import { tmpdir } from "os";
import { getVaultStore, evictVaultStore, clearVaultStoreCache, VaultBeingMadeError, VaultDataMissingError, VaultDataUnreadableError, vaultUnavailableResponse } from "./vault-store.ts";
import { copyFileSync, readdirSync, readFileSync, writeFileSync } from "fs";
import { existsSync } from "fs";
import { writeVaultConfig } from "./config.ts";
import { vaultDir, vaultDbPath } from "./config.ts";
import { setRestoreWaysProbe } from "./backup-health.ts";
import { openVaultDb } from "./db.ts";

let home: string;
let prev: string | undefined;
let prevAssets: string | undefined;

beforeEach(() => {
  home = join(tmpdir(), `vault-recreate-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(join(home, "vault", "data"), { recursive: true });
  prev = process.env.PARACHUTE_HOME;
  process.env.PARACHUTE_HOME = home;
  prevAssets = process.env.ASSETS_DIR;
  delete process.env.ASSETS_DIR;
  setRestoreWaysProbe((v) => ({ as: `${v}-recovered`, after: "Made-up steps after it" })); // core, on a home where restore takes that name
  clearVaultStoreCache();
});

afterEach(() => {
  setRestoreWaysProbe(null);
  if (prev === undefined) delete process.env.PARACHUTE_HOME;
  else process.env.PARACHUTE_HOME = prev;
  if (prevAssets === undefined) delete process.env.ASSETS_DIR;
  else process.env.ASSETS_DIR = prevAssets;
  clearVaultStoreCache();
  rmSync(home, { recursive: true, force: true });
});

describe("getVaultStore after the vault's files are replaced", () => {
  test("the same name made again opens the new database, not the deleted one", async () => {
    const old = getVaultStore("again");
    await old.createNote("made-up: the heron counted nine pebbles", { path: "a" });
    expect((await old.queryNotes({})).length).toBe(1);

    // Deleted, then made again (the CLI's create): a new database file at the same path, then its vault.yaml.
    rmSync(vaultDir("again"), { recursive: true, force: true });
    openVaultDb("again").close();
    // T-601: the create writes vault.yaml last, so until it does the new database is still being made.
    let caught: unknown;
    try { getVaultStore("again"); } catch (err) { caught = err; }
    expect(caught).toBeInstanceOf(VaultBeingMadeError);
    writeVaultConfig({ name: "again", api_keys: [], created_at: new Date().toISOString() } as never);
    const fresh = getVaultStore("again");
    expect(fresh).not.toBe(old);
    expect((await fresh.queryNotes({})).length).toBe(0);
    // The same file again: the cached store is kept.
    expect(getVaultStore("again")).toBe(fresh);
  });

  test("evictVaultStore closes the handle and the next call opens a new one", () => {
    const first = getVaultStore("gone");
    evictVaultStore("gone");
    expect(() => first.db.query("select 1").get()).toThrow();
    expect(getVaultStore("gone")).not.toBe(first);
  });
});

describe("a vault being made over an old one", () => {
  test("getVaultStore throws a typed error that is served as 503 with Retry-After: 1", async () => {
    getVaultStore("making"); // cached handle
    // Settings file there, database gone: the CLI's create is between its two steps.
    rmSync(vaultDir("making"), { recursive: true, force: true });
    writeVaultConfig({ name: "making", api_keys: [], created_at: new Date().toISOString() } as never);
    let caught: unknown;
    try { getVaultStore("making"); } catch (err) { caught = err; }
    expect(caught).toBeInstanceOf(VaultBeingMadeError);
    const res = vaultUnavailableResponse(caught, { "X-Test": "1" })!;
    expect(res.status).toBe(503);
    expect(res.headers.get("Retry-After")).toBe("1");
    expect(res.headers.get("X-Test")).toBe("1");
    expect(((await res.json()) as { error_type: string }).error_type).toBe("vault_being_made");
    expect(vaultUnavailableResponse(new Error("boom"))).toBeNull();
  });
});

describe("a registered vault whose vault.db is gone (T-700 P0-1)", () => {
  test("is never made again empty: getVaultStore throws vault_data_missing, served as 503 naming the file", async () => {
    writeVaultConfig({ name: "lost", api_keys: [], created_at: new Date().toISOString() } as never);
    getVaultStore("lost"); // made the way `vault new` makes it: its vault.yaml, then its database
    clearVaultStoreCache(); // a restart: nothing cached
    rmSync(vaultDbPath("lost"));
    let caught: unknown;
    try { getVaultStore("lost"); } catch (err) { caught = err; }
    expect(caught).toBeInstanceOf(VaultDataMissingError);
    expect(existsSync(vaultDbPath("lost"))).toBe(false); // no empty database in its place
    const res = vaultUnavailableResponse(caught)!;
    expect(res.status).toBe(503);
    const body = (await res.json()) as { error_type: string; message: string; missing: string };
    expect(body.error_type).toBe("vault_data_missing");
    expect(body.missing).toBe("vault/data/lost/vault.db"); // never the home's absolute path
    expect(JSON.stringify(body)).not.toContain(vaultDbPath("lost"));
    expect(body.message).toContain("parachute backup verify");
    expect(body.message).toContain("parachute restore <snapshot> --vault lost --as lost-recovered");
    expect(body.message).toContain("Made-up steps after it"); // core's words (its own tests hold them)
  });

  test("the process making a vault (it wrote the first vault.yaml) still creates its vault.db", () => {
    writeVaultConfig({ name: "fresh", api_keys: [], created_at: new Date().toISOString() } as never);
    getVaultStore("fresh");
    expect(existsSync(vaultDbPath("fresh"))).toBe(true);
  });
});

describe("a registered vault whose vault.db is damaged (R3-P1-15)", () => {
  test("is never opened again or replaced: served as 503 naming the restore, until the file changes", async () => {
    writeVaultConfig({ name: "hurt", api_keys: [], created_at: new Date().toISOString() } as never);
    const store = getVaultStore("hurt");
    await store.createNote("made-up: kept", { path: "kept" });
    store.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    clearVaultStoreCache(); // a restart
    const good = join(tmpdir(), `hurt-good-${process.pid}.db`);
    copyFileSync(vaultDbPath("hurt"), good);
    const bytes = readFileSync(vaultDbPath("hurt"));
    bytes.fill(0x41, 0, 8192);
    writeFileSync(vaultDbPath("hurt"), bytes);

    let caught: unknown;
    try { getVaultStore("hurt"); } catch (err) { caught = err; }
    expect(caught).toBeInstanceOf(VaultDataUnreadableError);
    expect(readFileSync(vaultDbPath("hurt")).equals(bytes)).toBe(true); // left exactly as it was
    // Marked: the next call doesn't touch the file again.
    expect(() => getVaultStore("hurt")).toThrow(VaultDataUnreadableError);
    const res = vaultUnavailableResponse(caught)!;
    expect(res.status).toBe(503);
    const body = (await res.json()) as { error_type: string; message: string; file: string; hint: string };
    expect(body.error_type).toBe("vault_data_unreadable");
    expect(body.file).toBe("vault/data/hurt/vault.db");
    expect(JSON.stringify(body)).not.toContain(vaultDbPath("hurt"));
    expect(body.hint).toBe("parachute restore <snapshot> --vault hurt --as hurt-recovered");
    expect(body.message).toContain("Made-up steps after it");

    // Put back (the file changes): opened again, the note there.
    copyFileSync(good, vaultDbPath("hurt"));
    rmSync(good);
    expect((await getVaultStore("hurt").queryNotes({})).map((n) => n.path)).toEqual(["kept"]);
  });
});

describe("the way back core says is refused, or can't be asked about", () => {
  const said = async (err: Error) => (await vaultUnavailableResponse(err)!.json()) as { message: string; hint?: string };
  const both = async (lost = "lost", hurt = "hurt") => [await said(new VaultDataMissingError(lost)), await said(new VaultDataUnreadableError(hurt, "made-up reason"))];

  test("refused: the 503s suggest the whole home, never the one vault, and don't name the folder of a shared ASSETS_DIR", async () => {
    setRestoreWaysProbe(() => ({}));
    const shared = join(home, "made-up-shared");
    const plain = "parachute restore <snapshot>";
    const cases: [string, () => void, string][] = [
      ["ASSETS_DIR in the environment", () => { process.env.ASSETS_DIR = shared; }, `ASSETS_DIR=<its full path> ${plain}`],
      ["ASSETS_DIR in vault/.env", () => writeFileSync(join(home, "vault", ".env"), `ASSETS_DIR=${shared}\n`), `ASSETS_DIR=<its full path> ${plain}`],
      ["no ASSETS_DIR: another vault's assets link here", () => {}, plain],
    ];
    for (const [where, set, whole] of cases) {
      set();
      const bodies = await both();
      for (const body of bodies) {
        const text = JSON.stringify(body);
        expect(body.message, where).toContain(`\`${whole}\``);
        expect(body.message, where).toContain("every other vault goes back to that snapshot too");
        expect(text, where).not.toContain("--vault");
        expect(text, where).not.toContain("-recovered");
        expect(text, where).not.toContain(home); // answered before a caller is known: never a path of the box
      }
      expect(bodies[1]!.hint, where).toBe(`parachute stop && ${whole}`);
      delete process.env.ASSETS_DIR;
      rmSync(join(home, "vault", ".env"), { force: true });
    }
  });

  test("the folder is copied aside before the restore, by a command that names no path of the box and works as printed", async () => {
    const user = join(home, "user");
    mkdirSync(join(home, "vault", "data", "lost", "assets"), { recursive: true });
    mkdirSync(user);
    writeFileSync(join(home, "vault", "data", "lost", "assets", "since.png"), "a made-up photo");
    for (const probe of [null, () => ({}), (v: string) => ({ as: `${v}-recovered`, after: "Made-up steps after it" })]) {
      setRestoreWaysProbe(probe);
      for (const body of await both("lost", "lost")) {
        const copy = /`(cp -a [^`]*)`/.exec(body.message)![1]!;
        expect(body.message.indexOf(copy)).toBeLessThan(body.message.indexOf("restore the whole home") + 1 || body.message.indexOf("restore it beside"));
        expect(body.message).toContain("If more than one vault is lost, or you restored this one already, run `parachute doctor`");
        expect(copy).not.toContain(home);
        const r = Bun.spawnSync(["bash", "-c", copy], { env: { PATH: process.env.PATH, HOME: user, PARACHUTE_HOME: home } });
        expect(r.exitCode, r.stderr.toString()).toBe(0);
        const beside = join(home, "..");
        const kept = readdirSync(beside).filter((n) => n.startsWith(`${basename(home)}-lost-kept-`));
        expect(kept).toHaveLength(1);
        expect(readFileSync(join(beside, kept[0]!, "assets", "since.png"), "utf8")).toBe("a made-up photo");
        rmSync(join(beside, kept[0]!), { recursive: true });
      }
    }
    // A home at the top of its disk (a container's volume) has nothing beside it that lasts: the copy stays in it.
    process.env.PARACHUTE_HOME = "/made-up-data";
    expect((await both())[0]!.message).toContain('"${PARACHUTE_HOME:-$HOME/.parachute}/lost-kept-');
  });

  test("with no core to ask: both ways, and why", async () => {
    setRestoreWaysProbe(null);
    for (const body of await both()) {
      expect(body.message).toContain("restore the whole home: `parachute restore <snapshot>`");
      expect(body.message).toMatch(/share one folder of attachments \(ASSETS_DIR\), which refuses it.*`parachute restore <snapshot> --vault (lost|hurt) --as <new-name>`/);
    }
  });

  test("a name no command can take is text only, even if core names a copy", async () => {
    const odd = "lost;`id`;$(id)";
    for (const body of await both(odd, odd)) {
      for (const [, cmd] of body.message.matchAll(/`([^`]*)`/g)) expect(cmd).not.toContain("id");
      expect(body.hint ?? "").not.toContain("id");
      expect(body.message).toContain("$(id)");
    }
  });
});
