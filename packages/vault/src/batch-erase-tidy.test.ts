// Batch delete over REST, and the tidy that makes an erase reach the file.
//
// An AI export brought in and taken out again left its text in vault.db 102 times over, though every record and version
// was gone: SQLite keeps a deleted row's bytes in free pages, and the search index keeps its words until its segments
// are merged. The contracts (suites/v093/batch-erase.test.ts) see the routes over HTTP; this reads the file's bytes
// and stands in the way of a tidy (an open transaction, another reader, a full disk), which they can't.
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { transactionAsync } from "../core/src/txn.ts";
import { vaultDbPath, writeVaultConfig } from "./config.ts";
import { resetJwksCache, resetRevocationCache } from "./hub-jwt.ts";
import { route } from "./routing.ts";
import { tidyVault, VaultBusyError, NoRoomToTidyError } from "./tidy.ts";
import { clearVaultStoreCache, getVaultStore } from "./vault-store.ts";

setDefaultTimeout(60_000); // hundreds of real writes, on a disk others share

const ENV = ["PARACHUTE_HOME", "PARACHUTE_HUB_ORIGIN", "PARACHUTE_HUB_JWKS_ORIGIN"] as const;
let saved: (string | undefined)[], home: string, origin: string, key: CryptoKey;
let hub: ReturnType<typeof Bun.serve>, store: ReturnType<typeof getVaultStore>;

beforeEach(async () => {
  saved = ENV.map((k) => process.env[k]);
  home = mkdtempSync(join(tmpdir(), "vault-tidy-"));
  process.env.PARACHUTE_HOME = home;
  writeVaultConfig({ name: "tidy", api_keys: [], created_at: new Date().toISOString() });
  store = getVaultStore("tidy");
  const keys = await generateKeyPair("RS256", { extractable: true });
  key = keys.privateKey;
  const jwk = await exportJWK(keys.publicKey);
  hub = Bun.serve({
    port: 0,
    fetch: (req) =>
      new URL(req.url).pathname === "/.well-known/jwks.json"
        ? Response.json({ keys: [{ ...jwk, kid: "tidy", alg: "RS256", use: "sig" }] })
        : Response.json({ generated_at: new Date().toISOString(), jtis: [] }),
  });
  origin = `http://127.0.0.1:${hub.port}`;
  process.env.PARACHUTE_HUB_ORIGIN = origin;
  process.env.PARACHUTE_HUB_JWKS_ORIGIN = origin;
  resetJwksCache();
  resetRevocationCache();
});
afterEach(() => {
  hub.stop(true);
  clearVaultStoreCache();
  rmSync(home, { recursive: true, force: true });
  ENV.forEach((k, i) => (saved[i] === undefined ? delete process.env[k] : (process.env[k] = saved[i])));
  resetJwksCache();
  resetRevocationCache();
});

async function post(path: string, body: unknown, verb = "admin", scopedTags?: string[]) {
  const token = await new SignJWT({ scope: `vault:tidy:${verb}`, client_id: "t", ...(scopedTags ? { permissions: { scoped_tags: scopedTags } } : {}) })
    .setProtectedHeader({ alg: "RS256", kid: "tidy" })
    .setIssuer(origin).setSubject("tester").setAudience("vault.tidy").setIssuedAt().setExpirationTime("5m").setJti(crypto.randomUUID())
    .sign(key);
  const full = `/vault/tidy/api${path}`;
  const res = await route(
    new Request(`http://localhost${full}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    full.split("?")[0]!,
  );
  return { status: res.status, body: (await res.json()) as any };
}

/** How many times the word is in the vault's files, whatever its case (the search index keeps words in lower case). */
function onDisk(word: string): number {
  const db = vaultDbPath("tidy");
  return [db, `${db}-wal`]
    .filter(existsSync)
    .reduce((n, f) => n + readFileSync(f).toString("latin1").toLowerCase().split(word.toLowerCase()).length - 1, 0);
}
const note = (path: string, content: string, tags: string[] = []) => store.createNote(content, { path, tags }).then((n) => n.id);
const there = async (id: string) => (await store.getNote(id)) !== null;

describe("POST /api/records/delete", () => {
  test("deletes a list, keeps its history, and answers in record words", async () => {
    const ids = [await note("A/one", "made up one"), await note("A/two", "made up two")];
    const r = await post("/records/delete", { ids: [ids[0], "A/two"] }, "write");
    expect(r).toEqual({ status: 200, body: { deleted: 2, results: ids.map((id) => ({ deleted: true, id })) } });
    expect(await store.countNoteVersions(ids[0]!)).toBeGreaterThan(0);
  });

  test("a list naming a record that isn't there deletes nothing and names it", async () => {
    const id = await note("A/one", "made up");
    const r = await post("/records/delete", { ids: [id, "A/nope", "A/none"] });
    expect(r.status).toBe(404);
    expect(r.body).toMatchObject({ error_type: "not_found", field: "ids", missing: ["A/nope", "A/none"] });
    expect(r.body.error).toStartWith("Record not found");
    expect(await there(id)).toBe(true);
  });

  test("takes 500 and refuses 501, an empty list, a wrong shape, and a misspelt or misplaced option, deleting nothing", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 500; i++) ids.push(await note(`B/${i}`, `made up ${i}`));
    const over = await post("/records/delete", { ids: [...ids, "B/500"] });
    expect(over.status).toBe(413);
    expect(over.body).toMatchObject({ error_type: "batch_too_large", limit: 500 });
    for (const body of [{}, { ids: [] }, { ids: ids[0] }, { ids: [ids[0], 7] }, { ids, erase_history: "true" }, { ids, erase: true }, [ids[0]]]) {
      expect((await post("/records/delete", body)).status).toBe(400);
    }
    // In the query it would be passed over, and the history the caller meant to erase would stay.
    expect((await post("/records/delete?erase_history=true", { ids })).status).toBe(400);
    expect((await store.listDeletedNotes()).total).toBe(0);
    expect((await post("/records/delete", { ids })).body.deleted).toBe(500);
  });

  test("erasing needs admin, takes only an exact name, and leaves no version", async () => {
    const id = await note("A/One", "# Title\nmade up");
    for (const [ids, verb, status] of [[[id], "write", 403], [["a/one"], "admin", 404], [["Title"], "admin", 404]] as const) {
      const r = await post("/records/delete", { ids, erase_history: true }, verb);
      expect(r.status).toBe(status);
      expect(await there(id)).toBe(true);
    }
    expect((await post("/records/delete", { ids: [id] }, "read")).status).toBe(403);
    const r = await post("/records/delete", { ids: [id], erase_history: true });
    expect(r.status).toBe(200);
    expect(r.body.results[0]).toMatchObject({ deleted: true, id, history_erased: { versions_deleted: expect.any(Number) } });
    expect(await store.countNoteVersions(id)).toBe(0);
  });

  test("a key held to a tag can't name what it can't see, nor what a deleted record left", async () => {
    const mine = await note("A/mine", "made up", ["work"]);
    const other = await note("A/other", "made up", ["home"]);
    const gone = await note("A/gone", "made up", ["work"]);
    await store.deleteNote(gone, { skillAuthority: "caller-may" });
    for (const erase_history of [false, true]) {
      for (const unseen of [other, "A/other", gone]) {
        const r = await post("/records/delete", { ids: [mine, unseen], erase_history }, "admin", ["work"]);
        expect(r.status).toBe(404);
        expect(r.body.missing).toEqual([unseen]);
      }
    }
    expect([await there(mine), await there(other)]).toEqual([true, true]);
    expect(await store.countNoteVersions(gone)).toBeGreaterThan(0);
    // The whole vault's admin may: the way to erase what an earlier plain delete left.
    expect((await post("/records/delete", { ids: [gone], erase_history: true })).status).toBe(200);
    expect(await store.countNoteVersions(gone)).toBe(0);
  });

  test("a failure part way says what was done", async () => {
    const ids = [await note("A/one", "made up"), await note("A/two", "made up"), await note("A/three", "made up")];
    store.db.run(`CREATE TEMP TRIGGER stop_two BEFORE DELETE ON notes WHEN old.id = '${ids[1]}' BEGIN SELECT RAISE(ABORT, 'made up failure'); END`);
    const r = await post("/records/delete", { ids });
    expect(r.status).toBe(500);
    expect(r.body).toMatchObject({ error_type: "partial_failure", done: [ids[0]], failed: ids[1] });
    expect(await Promise.all(ids.map(there))).toEqual([false, true, true]);
  });
});

describe("POST /api/vault/tidy", () => {
  /** Enough records that the search index holds several segments and deletes leave free pages, with gaps between them. */
  async function eraseHalf() {
    const erased: string[] = [];
    for (let i = 0; i < 60; i++) {
      const body = i % 2 ? `made up and kept wombat${i} ` : `made up and erased Zebrafinch gone${i} `;
      const id = await note(`T/${i % 2 ? "kept" : "Zebrafinch"}-${i}`, body.repeat(60), ["work"]);
      await store.updateNote(id, { append: ` edited ${i % 2 ? "" : "zebrafinch"}` });
      if (i % 2 === 0) erased.push(id);
    }
    expect((await post("/records/delete", { ids: erased, erase_history: true })).body.deleted).toBe(30);
  }

  test("erased text is in the file until the tidy, and gone after it; search still finds the right records", async () => {
    await eraseHalf();
    expect(onDisk("zebrafinch")).toBeGreaterThan(0);
    const r = await post("/vault/tidy", undefined);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true });
    expect(r.body.bytes_after).toBeLessThan(r.body.bytes_before);
    expect(onDisk("zebrafinch")).toBe(0);
    expect(onDisk("wombat")).toBeGreaterThan(0);
    for (const i of [1, 31, 59]) {
      expect((await store.searchNotes(`wombat${i}`)).map((n) => n.path)).toEqual([`T/kept-${i}`]);
    }
    expect(store.db.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
    store.db.run("INSERT INTO notes_fts(notes_fts, rank) VALUES('integrity-check', 1)");
    // Written after, found after.
    await note("T/new", "made up platypus");
    expect(await store.searchNotes("platypus")).toHaveLength(1);
  });

  test("a vault tidied before, then given an import bigger than itself, still loses every erased word", async () => {
    // Merging the search index instead of building it again kept these words however often it ran: each merge left an
    // empty level on top, and a merge that doesn't reach the top keeps the words of what was deleted.
    const words = (w: string, n: number) => Array.from({ length: n }, (_, i) => w + (i * 7919).toString(36)).join(" ");
    await note("base", words("base", 3000));
    for (let i = 0; i < 4; i++) {
      await note(`small-${i}`, `made up ${i}`);
      await tidyVault(store.db);
    }
    const id = await note("Import/1", words("zebrafinch", 9000));
    await post("/records/delete", { ids: [id], erase_history: true });
    expect((await post("/vault/tidy", undefined)).status).toBe(200);
    expect(onDisk("zebrafinch")).toBe(0);
  });

  test("needs a whole vault's admin key", async () => {
    expect((await post("/vault/tidy", undefined, "write")).status).toBe(403);
    expect((await post("/vault/tidy", undefined, "admin", ["work"])).status).toBe(404);
  });

  test("waits for a transaction another request has open, and loses none of it", async () => {
    let finish!: () => void;
    const held = new Promise<void>((r) => (finish = r));
    const write = transactionAsync(store.db, async () => {
      await note("T/first", "made up");
      await held;
      await note("T/second", "made up");
    });
    const tidy = tidyVault(store.db);
    let done = false;
    void tidy.then(() => (done = true));
    await Bun.sleep(20);
    expect(done).toBe(false);
    finish();
    await write;
    expect((await tidy).bytes_after).toBeGreaterThan(0);
    expect((await store.getNoteByPath("T/first")) && (await store.getNoteByPath("T/second"))).toBeTruthy();
  });

  test("while something else reads the file it says busy, not done", async () => {
    await eraseHalf();
    store.db.run("PRAGMA busy_timeout = 50");
    const reader = new Database(vaultDbPath("tidy"), { readonly: true });
    reader.run("BEGIN");
    reader.query("SELECT count(*) FROM notes").get();
    try {
      const r = await post("/vault/tidy", undefined);
      expect(r.status).toBe(503);
      expect(r.body.error_type).toBe("vault_busy");
      expect(onDisk("zebrafinch")).toBeGreaterThan(0);
    } finally {
      reader.close();
    }
    expect((await post("/vault/tidy", undefined)).status).toBe(200);
    expect(onDisk("zebrafinch")).toBe(0);
  });

  test("a write from another program is waited for or answered busy, never a crash", async () => {
    store.db.run("PRAGMA busy_timeout = 50");
    const writer = new Database(vaultDbPath("tidy"));
    writer.run("BEGIN IMMEDIATE");
    try {
      await expect(tidyVault(store.db)).rejects.toBeInstanceOf(VaultBusyError);
    } finally {
      writer.close();
    }
  });

  test("without room for the copies it refuses before it touches the file", async () => {
    await eraseHalf();
    const before = onDisk("zebrafinch");
    const err = await tidyVault(store.db, () => ({ device: 1, free: 1000 })).catch((e) => e);
    expect(err).toBeInstanceOf(NoRoomToTidyError);
    expect(err.message).toContain("free");
    expect(onDisk("zebrafinch")).toBe(before);
  });
});
