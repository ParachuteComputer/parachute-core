/**
 * The hub as a push sender (T-668 Phase 2.3): where devices, mutes and the VAPID signing key live in hub.db.
 *
 * Not a numbered migration, for the same reason as `keys` and `vault_words` (hub-db.ts): the tables are additive, an
 * older hub ignores them, and hub.db keeps schema 24 so the 0.8 takeover's code-only rollback still opens it. Created
 * at every open of hub.db, idempotently (`ensurePush`, called from `migrate`).
 *
 *   push_devices       one push subscription of one person's device; an endpoint never moves between people
 *   push_mutes         a person's "don't push from this vault" (source '') or "from this source in this vault"
 *   push_signing_keys  the hub's VAPID P-256 keys; at most two live (the newest signs, the older still verifies a
 *                      registration made against it while devices move over)
 */
import type { Database } from "bun:sqlite";
import { b64urlDecode, b64urlEncode, generateP256, type P256KeyPair } from "./push-crypto.ts";

export const PUSH_DEVICE_TTL_MS = 60 * 24 * 60 * 60 * 1000;
export const MAX_PUSH_DEVICES_PER_USER = 16;

export const PUSH_PLATFORMS = ["web", "android", "ios", "macos", "linux", "windows"] as const;
export type PushPlatform = (typeof PUSH_PLATFORMS)[number];
export const PUSH_DETAILS = ["none", "sender", "preview"] as const;
export type PushDetail = (typeof PUSH_DETAILS)[number];

export function ensurePush(db: Database): void {
  const has = (name: string) => !!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
  if (has("push_devices") && has("push_mutes") && has("push_signing_keys")) return;
  db.transaction(() => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS push_devices (
        id            TEXT PRIMARY KEY CHECK (length(id) = 22),
        user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        platform      TEXT NOT NULL CHECK (platform IN ('web', 'android', 'ios', 'macos', 'linux', 'windows')),
        label         TEXT NOT NULL CHECK (length(label) BETWEEN 1 AND 80),
        endpoint      TEXT NOT NULL UNIQUE
                        CHECK (length(endpoint) <= 1024 AND endpoint LIKE 'https://%'),
        p256dh        TEXT NOT NULL CHECK (length(p256dh) = 87),
        auth          TEXT NOT NULL CHECK (length(auth) = 22),
        key_id        TEXT NOT NULL CHECK (length(key_id) BETWEEN 1 AND 16),
        visible_only  INTEGER NOT NULL DEFAULT 0 CHECK (visible_only IN (0, 1)),
        detail        TEXT NOT NULL DEFAULT 'preview' CHECK (detail IN ('none', 'sender', 'preview')),
        client_id     TEXT NOT NULL,
        created_at    INTEGER NOT NULL,
        renewed_at    INTEGER NOT NULL,
        expires_at    INTEGER NOT NULL CHECK (expires_at > renewed_at),
        last_ok_at    INTEGER,
        fail_count    INTEGER NOT NULL DEFAULT 0 CHECK (fail_count >= 0),
        quiet_until   INTEGER CHECK (quiet_until IS NULL OR quiet_until > 0)
      );
      CREATE INDEX IF NOT EXISTS push_devices_by_user   ON push_devices (user_id, expires_at);
      CREATE INDEX IF NOT EXISTS push_devices_by_expiry ON push_devices (expires_at);

      CREATE TABLE IF NOT EXISTS push_mutes (
        user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        vault_id    TEXT NOT NULL,
        source      TEXT NOT NULL DEFAULT '' CHECK (length(source) <= 96),
        created_at  INTEGER NOT NULL,
        PRIMARY KEY (user_id, vault_id, source)
      ) WITHOUT ROWID;

      CREATE TABLE IF NOT EXISTS push_signing_keys (
        key_id       TEXT PRIMARY KEY CHECK (length(key_id) BETWEEN 1 AND 16),
        public_key   TEXT NOT NULL CHECK (length(public_key) = 87),
        private_key  TEXT NOT NULL CHECK (length(private_key) = 43),
        created_at   INTEGER NOT NULL,
        retired_at   INTEGER
      );
    `);
  }).immediate();
}

// ---------------------------------------------------------------------------------------------------------------------
// VAPID signing keys

export interface PushSigningKey extends P256KeyPair {
  keyId: string;
  createdAt: number;
}

interface KeyRow {
  key_id: string;
  public_key: string;
  private_key: string;
  created_at: number;
}

function rowToKey(r: KeyRow): PushSigningKey {
  return { keyId: r.key_id, publicKey: b64urlDecode(r.public_key)!, privateKey: b64urlDecode(r.private_key)!, createdAt: r.created_at };
}

/** The live keys, newest first (at most two). */
export function livePushKeys(db: Database): PushSigningKey[] {
  return db
    .query<KeyRow, []>("SELECT key_id, public_key, private_key, created_at FROM push_signing_keys WHERE retired_at IS NULL ORDER BY created_at DESC, key_id DESC")
    .all()
    .map(rowToKey);
}

export function livePushKey(db: Database, keyId: string): PushSigningKey | null {
  const r = db
    .query<KeyRow, [string]>("SELECT key_id, public_key, private_key, created_at FROM push_signing_keys WHERE key_id = ? AND retired_at IS NULL")
    .get(keyId);
  return r ? rowToKey(r) : null;
}

async function newKey(db: Database, now: number): Promise<PushSigningKey> {
  const kp = await generateP256();
  const keyId = b64urlEncode(crypto.getRandomValues(new Uint8Array(9))); // 12 chars
  db.query("INSERT INTO push_signing_keys (key_id, public_key, private_key, created_at) VALUES (?, ?, ?, ?)").run(
    keyId,
    b64urlEncode(kp.publicKey),
    b64urlEncode(kp.privateKey),
    now,
  );
  return { keyId, ...kp, createdAt: now };
}

/** The key that signs new registrations: the newest live one, made on first use. */
export async function currentPushKey(db: Database, now = Date.now()): Promise<PushSigningKey> {
  const live = livePushKeys(db);
  if (live[0]) return live[0];
  // Two first requests at once: the second insert gets a different random id; both are live and the newest wins.
  return newKey(db, now);
}

/** Make a new signing key; the previous one stays live (devices registered with it keep working), older ones retire. */
export async function rotatePushKey(db: Database, now = Date.now()): Promise<PushSigningKey> {
  const k = await newKey(db, now);
  const live = livePushKeys(db);
  for (const old of live.slice(2)) db.query("UPDATE push_signing_keys SET retired_at = ? WHERE key_id = ?").run(now, old.keyId);
  return k;
}

// ---------------------------------------------------------------------------------------------------------------------
// Devices

export interface PushDevice {
  id: string;
  user_id: string;
  platform: PushPlatform;
  label: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  key_id: string;
  visible_only: number;
  detail: PushDetail;
  client_id: string;
  created_at: number;
  renewed_at: number;
  expires_at: number;
  last_ok_at: number | null;
  fail_count: number;
  quiet_until: number | null;
}

/** What a device list shows its owner: never the subscription secrets or the endpoint. */
export function publicDevice(d: PushDevice) {
  return {
    id: d.id,
    platform: d.platform,
    label: d.label,
    detail: d.detail,
    visible_only: d.visible_only === 1,
    key_id: d.key_id,
    created_at: d.created_at,
    renewed_at: d.renewed_at,
    expires_at: d.expires_at,
    last_ok_at: d.last_ok_at,
    fail_count: d.fail_count,
    quiet_until: d.quiet_until,
  };
}

export function getDevice(db: Database, id: string): PushDevice | null {
  return db.query<PushDevice, [string]>("SELECT * FROM push_devices WHERE id = ?").get(id) ?? null;
}

/** A person's devices that haven't expired. */
export function listDevices(db: Database, userId: string, now = Date.now()): PushDevice[] {
  return db
    .query<PushDevice, [string, number]>("SELECT * FROM push_devices WHERE user_id = ? AND expires_at > ? ORDER BY created_at, id")
    .all(userId, now);
}

export interface DeviceInput {
  endpoint: string;
  p256dh: string;
  auth: string;
  key_id: string;
  platform: PushPlatform;
  label: string;
  visible_only: boolean;
  detail: PushDetail;
  client_id: string;
}

export type RegisterResult =
  | { ok: true; created: boolean; id: string; expires_at: number }
  | { ok: false; code: "endpoint_in_use" | "push_device_limit" };

/**
 * Register or renew a device. An endpoint already this person's is renewed in place (keys, label, detail and key
 * id updated; the failure count and quiet time cleared). An endpoint another person holds is refused: an endpoint
 * never moves between people. A 17th live device is refused. One IMMEDIATE transaction, so two registrations at once
 * can't both pass the count.
 */
export function registerDevice(db: Database, userId: string, d: DeviceInput, now = Date.now()): RegisterResult {
  return db.transaction((): RegisterResult => {
    const expires = now + PUSH_DEVICE_TTL_MS;
    let existing = db.query<PushDevice, [string]>("SELECT * FROM push_devices WHERE endpoint = ?").get(d.endpoint);
    // An expired row holds nothing: whoever had it, the endpoint is free (a shared browser handed to someone else).
    if (existing && existing.expires_at <= now) {
      db.query("DELETE FROM push_devices WHERE id = ?").run(existing.id);
      existing = null;
    }
    if (existing) {
      if (existing.user_id !== userId) return { ok: false, code: "endpoint_in_use" };
      db.query(
        `UPDATE push_devices SET p256dh = ?, auth = ?, key_id = ?, platform = ?, label = ?, visible_only = ?, detail = ?,
           client_id = ?, renewed_at = ?, expires_at = ?, fail_count = 0, quiet_until = NULL WHERE id = ?`,
      ).run(d.p256dh, d.auth, d.key_id, d.platform, d.label, d.visible_only ? 1 : 0, d.detail, d.client_id, now, expires, existing.id);
      return { ok: true, created: false, id: existing.id, expires_at: expires };
    }
    // Expired rows don't count against the limit; they go now.
    db.query("DELETE FROM push_devices WHERE user_id = ? AND expires_at <= ?").run(userId, now);
    const count = (db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM push_devices WHERE user_id = ?").get(userId)?.n ?? 0);
    if (count >= MAX_PUSH_DEVICES_PER_USER) return { ok: false, code: "push_device_limit" };
    const id = b64urlEncode(crypto.getRandomValues(new Uint8Array(16))); // 22 chars
    db.query(
      `INSERT INTO push_devices (id, user_id, platform, label, endpoint, p256dh, auth, key_id, visible_only, detail, client_id,
         created_at, renewed_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, userId, d.platform, d.label, d.endpoint, d.p256dh, d.auth, d.key_id, d.visible_only ? 1 : 0, d.detail, d.client_id, now, now, expires);
    return { ok: true, created: true, id, expires_at: expires };
  }).immediate();
}

/** Devices past their expiry go (a 2xx keeps a working one alive; one that stopped working simply runs out). */
export function purgeExpiredDevices(db: Database, now = Date.now()): number {
  return db.query("DELETE FROM push_devices WHERE expires_at <= ?").run(now).changes;
}

export function deleteDevice(db: Database, userId: string, id: string): boolean {
  return db.query("DELETE FROM push_devices WHERE id = ? AND user_id = ?").run(id, userId).changes > 0;
}

/** After a 2xx: the device works. Its life runs at least 60 days on from now. */
export function markDeviceOk(db: Database, id: string, now = Date.now()): void {
  db.query(
    "UPDATE push_devices SET last_ok_at = ?, expires_at = MAX(expires_at, ?), fail_count = 0, quiet_until = NULL WHERE id = ?",
  ).run(now, now + PUSH_DEVICE_TTL_MS, id);
}

export function markDeviceFailed(db: Database, id: string): void {
  db.query("UPDATE push_devices SET fail_count = fail_count + 1 WHERE id = ?").run(id);
}

export function quietDevice(db: Database, id: string, until: number): void {
  db.query("UPDATE push_devices SET quiet_until = ? WHERE id = ?").run(until, id);
}

export function removeDevice(db: Database, id: string): void {
  db.query("DELETE FROM push_devices WHERE id = ?").run(id);
}

// ---------------------------------------------------------------------------------------------------------------------
// Mutes

export function setMute(db: Database, userId: string, vault: string, source: string, now = Date.now()): void {
  db.query("INSERT OR IGNORE INTO push_mutes (user_id, vault_id, source, created_at) VALUES (?, ?, ?, ?)").run(userId, vault, source, now);
}

export function clearMute(db: Database, userId: string, vault: string, source: string): boolean {
  return db.query("DELETE FROM push_mutes WHERE user_id = ? AND vault_id = ? AND source = ?").run(userId, vault, source).changes > 0;
}

export function listMutes(db: Database, userId: string): { vault: string; source: string; created_at: number }[] {
  return db
    .query<{ vault: string; source: string; created_at: number }, [string]>(
      "SELECT vault_id AS vault, source, created_at FROM push_mutes WHERE user_id = ? ORDER BY vault_id, source",
    )
    .all(userId);
}

/** Whether `userId` muted the whole vault, or this source in it. */
export function isMuted(db: Database, userId: string, vault: string, source: string): boolean {
  return !!db
    .query("SELECT 1 FROM push_mutes WHERE user_id = ? AND vault_id = ? AND (source = '' OR source = ?)")
    .get(userId, vault, source);
}

/** Vault-delete cascade step (T-751): drop every `push_mutes` row naming the deleted vault. */
export function removeMutesForVault(db: Database, vaultName: string): number {
  return Number(db.prepare("DELETE FROM push_mutes WHERE vault_id = ?").run(vaultName).changes);
}
