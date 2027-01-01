/**
 * The credential a vault on this box uses to hand the hub a notification to push (T-668 Phase 2.3).
 *
 * One secret per home, `<PARACHUTE_HOME>/push-loopback.key` (32 random bytes, mode 0600), made by whichever of the hub
 * or the vault needs it first. A vault never sends the secret itself: it sends HMAC-SHA256(secret, vault name), a
 * credential good for that one vault only, so a credential that leaks can't speak for another vault. The hub
 * recomputes it for the vault the request names. The vault side is packages/vault/src/push-outbox.ts, which derives
 * the same way; push-loopback.test.ts and the end-to-end test hold the two together.
 *
 * The route also answers only on loopback (request-layer.ts), so the credential never travels off the box.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { readRegularFileNoFollowResult } from "./fs-trust.ts";

export const PUSH_LOOPBACK_KEY_FILE = "push-loopback.key";
const LABEL = "parachute-push-loopback-v1\0";

export function pushLoopbackKeyPath(configDir: string): string {
  return join(configDir, PUSH_LOOPBACK_KEY_FILE);
}

/** The home's loopback secret: read it, or make it (exclusive create, so two first starts agree on one). */
export function ensurePushLoopbackSecret(path: string): Buffer {
  const read = (): Buffer => {
    const res = readRegularFileNoFollowResult(path, { maxBytes: 4096 });
    if (!res.ok) {
      const err = new Error(res.message) as NodeJS.ErrnoException;
      err.code = res.code;
      throw err;
    }
    const b = Buffer.from(res.content.trim(), "base64url");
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

export function vaultPushCredential(secret: Buffer, vault: string): string {
  return createHmac("sha256", secret).update(LABEL + vault).digest("base64url");
}

export function checkVaultPushCredential(secret: Buffer, vault: string, presented: string): boolean {
  const want = Buffer.from(vaultPushCredential(secret, vault));
  const got = Buffer.from(presented);
  return got.length === want.length && timingSafeEqual(got, want);
}
