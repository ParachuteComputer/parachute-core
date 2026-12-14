/**
 * The box's notification outbox (T-668 Phase 2.3): how a `parachute/notification` written in a vault on this box
 * reaches the person's devices.
 *
 *   1. **Enqueue, inside the write.** The store calls `onNotification` inside the record's SQLite transaction
 *      (core store.ts); this module writes the outbox row on the same connection there, so the row commits with the
 *      record or not at all (Gate G7). A row holds ids only; the drain reads the (sealed) record again.
 *   2. **Drain.** On a write (woken right after it commits) and on a timer (so whatever came due while the box was
 *      off goes out after a start), each due row is handed to the hub over loopback
 *      (`POST <hub>/internal/push/deliver`, hub push-routes.ts) with this vault's own credential. The hub seals and
 *      sends to each device.
 *   3. **Retry.** A failed hand-over (or a hub that says `retry`) tries again 1 minute, 5 minutes, 30 minutes and
 *      2 hours later; after the fifth failure, or 24 hours after it came due, the row is dropped.
 *
 * The table is made on first use, never by `initSchema`: a fresh vault's schema (and Cloud's, which shares core)
 * stays byte for byte what it was, and the vault keeps SCHEMA_VERSION 35. A restore clears it (packages/cli
 * restore.ts), so putting a backup back never sends its old notifications again; imports never enqueue (the store
 * calls `onNotification` only for live writes).
 */
import type { Database } from "bun:sqlite";
import { createHmac, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getNote } from "../core/src/notes.ts";
import type { NotificationEvent } from "../core/src/notifications.ts";
import type { SqliteStore } from "../core/src/store.ts";
import { configRoot } from "./config.ts";
import { getJwksOrigin } from "./hub-jwt.ts";

export const OUTBOX_DDL = `
  CREATE TABLE IF NOT EXISTS notification_outbox (
    seq       INTEGER PRIMARY KEY AUTOINCREMENT,
    kind      TEXT NOT NULL CHECK (kind IN ('notice', 'read')),
    note_id   TEXT NOT NULL CHECK (length(note_id) BETWEEN 1 AND 64),
    for_id    TEXT NOT NULL CHECK (length(for_id) BETWEEN 1 AND 128),
    due_ms    INTEGER NOT NULL CHECK (due_ms > 0),
    attempts  INTEGER NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 5),
    next_ms   INTEGER NOT NULL CHECK (next_ms >= due_ms)
  );
  CREATE INDEX IF NOT EXISTS notification_outbox_due  ON notification_outbox (next_ms, seq);
  CREATE INDEX IF NOT EXISTS notification_outbox_note ON notification_outbox (note_id);
`;

/** After the 1st, 2nd, 3rd and 4th failure; the 5th drops the row. */
export const RETRY_DELAYS_MS = [60_000, 5 * 60_000, 30 * 60_000, 2 * 3_600_000] as const;
/** A row this long past due is dropped unsent. */
export const STALE_MS = 24 * 3_600_000;
/** The timer: how often the drain looks for due rows without being woken. */
export const DRAIN_INTERVAL_MS = 30_000;
/** How often expired notifications are purged on a running box. */
export const PURGE_INTERVAL_MS = 3_600_000;

const ready = new WeakSet<Database>();

export function hasOutbox(db: Database): boolean {
  if (ready.has(db)) return true;
  const there = !!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'notification_outbox'").get();
  // Remember only what is committed: a table made inside a write that then rolls back is gone again.
  if (there && !db.inTransaction) ready.add(db);
  return there;
}

/** Make the table if it isn't there (inside the caller's transaction when there is one). */
export function ensureOutbox(db: Database): void {
  if (hasOutbox(db)) return;
  db.exec(OUTBOX_DDL);
  if (!db.inTransaction) ready.add(db);
}

/**
 * The store's `onNotification`: one outbox row, on the store's own connection, in the write's transaction. A throw
 * here rolls the write back (the store's contract), so a notification is never made without its row.
 */
export function enqueueNotification(db: Database, ev: NotificationEvent, now = Date.now()): void {
  ensureOutbox(db);
  let due = now;
  if (ev.kind === "notice") {
    const at = Date.parse(ev.deliverAt);
    if (Number.isFinite(at) && at > now) due = at;
  }
  db.query("INSERT INTO notification_outbox (kind, note_id, for_id, due_ms, next_ms) VALUES (?, ?, ?, ?, ?)").run(
    ev.kind,
    ev.id,
    ev.for,
    due,
    due,
  );
}

/** Empty the outbox (a restored or imported vault never sends what was queued in it). No table: nothing to do. */
export function clearOutbox(db: Database): number {
  if (!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'notification_outbox'").get()) return 0;
  return db.query("DELETE FROM notification_outbox").run().changes;
}

// ---------------------------------------------------------------------------------------------------------------------
// The loopback credential (must derive exactly as packages/hub/src/push-loopback.ts)

export const PUSH_LOOPBACK_KEY_FILE = "push-loopback.key";
const LABEL = "parachute-push-loopback-v1\0";

function loopbackSecret(path: string): Buffer {
  const read = () => {
    const b = Buffer.from(readFileSync(path, "utf8").trim(), "base64url");
    if (b.length !== 32) throw new Error(`${path} is not a push loopback key`);
    return b;
  };
  try {
    return read();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  mkdirSync(dirname(path), { recursive: true });
  try {
    writeFileSync(path, `${randomBytes(32).toString("base64url")}\n`, { flag: "wx", mode: 0o600 });
    chmodSync(path, 0o600);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
  }
  return read();
}

export function vaultPushCredential(keyPath: string, vault: string): string {
  return createHmac("sha256", loopbackSecret(keyPath)).update(LABEL + vault).digest("base64url");
}

// ---------------------------------------------------------------------------------------------------------------------
// Drain

interface Row {
  seq: number;
  kind: "notice" | "read";
  note_id: string;
  for_id: string;
  due_ms: number;
  attempts: number;
}

export interface DrainDeps {
  /** The hub's deliver URL. Default `<hub loopback>/internal/push/deliver`. */
  deliverUrl?: string;
  /** Where the home's loopback key is. Default `<PARACHUTE_HOME>/push-loopback.key`. */
  keyPath?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

/** What the hub is handed for one row; null when the record is gone (deleted or expired): nothing to send. */
function eventFor(db: Database, vault: string, row: Row): Record<string, unknown> | null {
  const note = getNote(db, row.note_id);
  if (!note || !note.types?.includes("parachute/notification")) return null;
  const m = (note.metadata ?? {}) as Record<string, unknown>;
  if (m.for !== row.for_id) return null;
  const s = (v: unknown) => (typeof v === "string" ? v : null);
  if (row.kind === "read") {
    return { vault, kind: "read", id: note.id, for: row.for_id, group: s(m.group), ts: Date.parse(s(m.read_at) ?? "") || row.due_ms };
  }
  return {
    vault,
    kind: "notice",
    id: note.id,
    for: row.for_id,
    source: note.createdVia ?? null,
    title: s(m.title),
    // The hub keeps at most 200 characters; send a little over so it cuts, not us.
    body: (note.content ?? "").slice(0, 400),
    target: s(m.target),
    group: s(m.group),
    priority: m.priority === "low" || m.priority === "high" ? m.priority : "normal",
    ts: row.due_ms,
  };
}

/** Back off one row, or drop it after its last try. */
function failed(db: Database, row: Row, now: number): void {
  const attempts = row.attempts + 1;
  const delay = RETRY_DELAYS_MS[attempts - 1];
  if (delay === undefined || now + delay - row.due_ms > STALE_MS) {
    db.query("DELETE FROM notification_outbox WHERE seq = ?").run(row.seq);
    return;
  }
  db.query("UPDATE notification_outbox SET attempts = ?, next_ms = ? WHERE seq = ?").run(attempts, now + delay, row.seq);
}

export interface DrainResult {
  delivered: number;
  dropped: number;
  retrying: number;
}

/** Hand every due row of one vault to the hub. Rows are deleted once the hub has them, or rescheduled. */
export async function drainVault(store: SqliteStore, vault: string, deps: DrainDeps = {}): Promise<DrainResult> {
  const out: DrainResult = { delivered: 0, dropped: 0, retrying: 0 };
  const db = store.db;
  if (!hasOutbox(db)) return out;
  const now = deps.now?.() ?? Date.now();
  const rows = db
    .query<Row, [number]>("SELECT seq, kind, note_id, for_id, due_ms, attempts FROM notification_outbox WHERE next_ms <= ? ORDER BY next_ms, seq LIMIT 100")
    .all(now);
  if (rows.length === 0) return out;
  const url = deps.deliverUrl ?? `${getJwksOrigin()}/internal/push/deliver`;
  let credential: string;
  try {
    credential = vaultPushCredential(deps.keyPath ?? join(configRoot(), PUSH_LOOPBACK_KEY_FILE), vault);
  } catch (e) {
    console.warn(`[push] can't read the push loopback key: ${(e as Error).message}`);
    for (const r of rows) failed(db, r, now);
    out.retrying = rows.length;
    return out;
  }
  for (const row of rows) {
    if (now - row.due_ms > STALE_MS) {
      db.query("DELETE FROM notification_outbox WHERE seq = ?").run(row.seq);
      out.dropped++;
      continue;
    }
    const ev = eventFor(db, vault, row);
    if (!ev) {
      db.query("DELETE FROM notification_outbox WHERE seq = ?").run(row.seq);
      out.dropped++;
      continue;
    }
    let retry = true;
    try {
      const res = await (deps.fetchImpl ?? fetch)(url, {
        method: "POST",
        headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
        body: JSON.stringify(ev),
        signal: AbortSignal.timeout(60_000),
      });
      if (res.status === 200) {
        const summary = (await res.json().catch(() => ({}))) as { retry?: unknown };
        retry = summary.retry === true;
      } else {
        await res.body?.cancel().catch(() => {});
        // A request the hub can never take (400) is dropped; anything else (hub down, restarting) is tried again.
        retry = res.status !== 400;
      }
    } catch {
      retry = true;
    }
    if (retry) {
      failed(db, row, now);
      out.retrying++;
    } else {
      db.query("DELETE FROM notification_outbox WHERE seq = ?").run(row.seq);
      out.delivered++;
    }
  }
  return out;
}

export interface PushOutboxRunner {
  /** Drain this vault soon (after the write that woke it has committed). */
  wake(vault: string): void;
  stop(): void;
}

/**
 * The running server's drain: woken by writes, and on a timer over every open vault that has an outbox; plus the
 * hourly purge of expired notifications (core `purgeExpiredNotifications`) on every open vault.
 */
export function startPushOutbox(opts: {
  openVaults: () => Iterable<[string, SqliteStore]>;
  getStore: (name: string) => SqliteStore | null;
  deps?: DrainDeps;
  intervalMs?: number;
  purgeIntervalMs?: number;
}): PushOutboxRunner {
  const running = new Map<string, Promise<void>>();
  const again = new Set<string>();
  let stopped = false;
  const drain = (vault: string) => {
    if (stopped) return;
    if (running.has(vault)) {
      again.add(vault);
      return;
    }
    const store = opts.getStore(vault);
    if (!store) return;
    const p = drainVault(store, vault, opts.deps)
      .catch((e) => console.warn(`[push] outbox drain for ${vault} failed: ${(e as Error).message ?? e}`))
      .then(() => {
        running.delete(vault);
        if (again.delete(vault)) drain(vault);
      });
    running.set(vault, p);
  };
  const tick = () => {
    for (const [name, store] of opts.openVaults()) if (hasOutbox(store.db)) drain(name);
  };
  const purge = () => {
    for (const [name, store] of opts.openVaults()) {
      try {
        store.purgeExpiredNotifications();
      } catch (e) {
        console.warn(`[push] expired notification purge for ${name} failed: ${(e as Error).message ?? e}`);
      }
    }
  };
  const timer = setInterval(tick, opts.intervalMs ?? DRAIN_INTERVAL_MS);
  timer.unref?.();
  const purgeTimer = setInterval(purge, opts.purgeIntervalMs ?? PURGE_INTERVAL_MS);
  purgeTimer.unref?.();
  // Whatever came due while the box was off goes out now, not a timer period from now.
  const first = setTimeout(tick, 0);
  first.unref?.();
  return {
    wake: (vault) => {
      const t = setTimeout(() => drain(vault), 0);
      t.unref?.();
    },
    stop: () => {
      stopped = true;
      clearInterval(timer);
      clearInterval(purgeTimer);
      clearTimeout(first);
    },
  };
}
