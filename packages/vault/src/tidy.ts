/**
 * Tidy a vault's file (`POST /api/vault/tidy`): build the search index again and rewrite the file, so nothing deleted is
 * left in it. SQLite only marks a deleted row's pages free, and the search index keeps a deleted record's words beside a
 * delete marker, so text that was erased (`erase_history`) can still be read out of `vault.db` with a hex editor.
 *
 * Its own call, never a side effect of a delete: it rewrites the whole file and answers nothing else meanwhile. SQLite
 * runs on the server's one thread, so every vault this server holds waits.
 *
 * Box only. A hosted vault's storage (Durable Objects) has no VACUUM.
 */
import type { Database } from "bun:sqlite";
import { accessSync, constants, statfsSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { afterTxnEnd, txnState } from "../core/src/txn.ts";

/** Something else is using the file. The vault is whole; the caller tries again. */
export class VaultBusyError extends Error {
  constructor() {
    super("something else is using this vault's file (a backup, or another program), so the tidy didn't finish. Nothing is lost; try again in a moment");
    this.name = "VaultBusyError";
  }
}

/** The disk can't hold the copies a rewrite makes. */
export class NoRoomToTidyError extends Error {
  constructor(
    message: string,
    readonly needed: number | null = null,
    readonly free: number | null = null,
  ) {
    super(message);
    this.name = "NoRoomToTidyError";
  }
}

export interface TidyResult {
  bytes_before: number;
  bytes_after: number;
  took_ms: number;
}

/** What is free where `dir` lives, and which disk that is. */
export type DiskRoom = (dir: string) => { device: number; free: number };
const diskRoom: DiskRoom = (dir) => {
  const f = statfsSync(dir);
  return { device: statSync(dir).dev, free: f.bavail * f.bsize };
};

/** Left free on each disk beyond the copies, so other writers don't run out while it runs. */
const SPARE_BYTES = 64 * 1024 * 1024;

/** Where SQLite puts VACUUM's temporary copy (its own order: sqlite.org/tempfiles.html). */
function sqliteTempDir(): string {
  for (const dir of [process.env.SQLITE_TMPDIR, process.env.TMPDIR, "/var/tmp", "/usr/tmp", "/tmp"]) {
    if (!dir) continue;
    try {
      accessSync(dir, constants.W_OK | constants.X_OK);
      if (statSync(dir).isDirectory()) return dir;
    } catch {
      // not there, or not ours to write: SQLite passes it over too
    }
  }
  return ".";
}

const mb = (bytes: number) => `${Math.ceil(bytes / 1024 / 1024)} MB`;

/** VACUUM writes what is live twice: a copy in the temporary folder, then the new file through the log beside the vault. */
function refuseWithoutRoom(db: Database, file: string, room: DiskRoom): void {
  const pragma = (name: string) => Object.values(db.query(`PRAGMA ${name}`).get() as Record<string, number>)[0]!;
  const live = (pragma("page_count") - pragma("freelist_count")) * pragma("page_size");
  const need = new Map<number, { free: number; bytes: number }>();
  for (const dir of [dirname(file), sqliteTempDir()]) {
    const { device, free } = room(dir);
    const at = need.get(device) ?? { free, bytes: SPARE_BYTES };
    at.bytes += live;
    need.set(device, at);
  }
  for (const { free, bytes } of need.values()) {
    if (free < bytes) throw new NoRoomToTidyError(`tidying this vault needs ${mb(bytes)} free for its copies, and ${mb(free)} is free`, bytes, free);
  }
}

/** Every record's rowid, as one number: the search index points at records by rowid. */
function rowidsOf(db: Database): string {
  let h = 0n;
  let after = 0;
  for (;;) {
    const page = db.query("SELECT rowid AS r, id FROM notes WHERE rowid > ? ORDER BY rowid LIMIT 5000").all(after) as { r: number; id: string }[];
    if (page.length === 0) return h.toString();
    h = Bun.hash.wyhash(JSON.stringify(page), h);
    after = page.at(-1)!.r;
  }
}

const sizeOf = (file: string) => [file, `${file}-wal`].reduce((n, f) => n + (statSync(f, { throwIfNoEntry: false })?.size ?? 0), 0);

export async function tidyVault(db: Database, room: DiskRoom = diskRoom): Promise<TidyResult> {
  // Requests share this connection, and a transaction may span another request's awaits (core txn.ts): inside one,
  // VACUUM is refused. From here down nothing awaits, so none can open.
  while (txnState(db).open) await new Promise<void>((resolve) => afterTxnEnd(db, resolve));
  const started = performance.now();
  const file = db.filename;
  const bytes_before = sizeOf(file);
  refuseWithoutRoom(db, file, room);
  let truncated: { busy: number };
  try {
    // Built again, not merged ('optimize'): a merge drops the delete markers, and the words in them, only when it reaches
    // the index's top level, and an index merged a few times before has empty levels above. It then keeps them for good.
    db.run("INSERT INTO notes_fts(notes_fts) VALUES('rebuild')");
    const rowids = rowidsOf(db);
    db.run("VACUUM");
    // SQLite keeps rowids through a VACUUM of a table with an index, as `notes` has, but only promises it for an
    // INTEGER PRIMARY KEY. If they ever move, the search index would answer with the wrong records: build it again.
    if (rowidsOf(db) !== rowids) db.run("INSERT INTO notes_fts(notes_fts) VALUES('rebuild')");
    // The new file is still in the log: until it is copied over the old one, the old one holds the deleted text.
    truncated = db.query("PRAGMA wal_checkpoint(TRUNCATE)").get() as { busy: number };
  } catch (err) {
    const code = (err as { code?: string }).code ?? "";
    if (code.startsWith("SQLITE_FULL")) throw new NoRoomToTidyError("the disk filled up while tidying this vault. Nothing is lost; free some space and try again");
    if (/^SQLITE_(BUSY|LOCKED)/.test(code) || /statements in progress/.test(String(err))) throw new VaultBusyError();
    throw err;
  }
  if (truncated.busy) throw new VaultBusyError();
  return { bytes_before, bytes_after: sizeOf(file), took_ms: Math.round(performance.now() - started) };
}
