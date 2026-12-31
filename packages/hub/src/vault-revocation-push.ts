/**
 * Immediate same-box revocation push (P1-7).
 *
 * When a key, session, or grant is revoked on the hub (via HTTP or CLI), the
 * hub's key door immediately blocks future REST requests, and this helper
 * notifies every vault running on the same box (`127.0.0.1:<port>`) via
 * `POST /internal/revocations` so live WebSockets authenticated by the revoked
 * jti(s) close immediately (<1 s) instead of waiting up to ~60-70 s for the
 * periodic B2 revocation sweep.
 *
 * Best-effort by design: unreachable / remote vaults silently fall back to the
 * periodic B2 revocation sweep, and a push failure never fails a revocation.
 */
import type { Database } from "bun:sqlite";
import { join } from "node:path";
import {
  fetchLocal,
  isLoopbackUrl,
  matchesProcessIdentity,
  parseExactLoopbackOrigin,
  readProcessStartTime,
  readRegularFileNoFollow,
  type ReadStartTimeFn,
} from "./fs-trust.ts";
import { signAccessToken } from "./jwt-sign.ts";
import { readManifestLenient } from "./services-manifest.ts";
import { isVaultEntry } from "./well-known.ts";

const DEFAULT_PUSH_TIMEOUT_MS = 1_500;

/**
 * The one scope a push bearer carries. The hub's API grants nothing for it (every hub route asks for a named
 * `parachute:host:*` scope) and no vault route but `/internal/revocations` accepts it, so a push that lands on some
 * other process holding a stale vault port hands over nothing usable.
 */
export const REVOCATION_PUSH_SCOPE = "parachute:revocations:push";

/** A 60 s bearer for `/internal/revocations`, good for nothing else. */
export async function signRevocationPushToken(db: Database, issuer: string): Promise<string> {
  const signed = await signAccessToken(db, {
    sub: "hub-internal",
    clientId: "hub-internal",
    scopes: [REVOCATION_PUSH_SCOPE],
    issuer,
    audience: "parachute-vault-revocations",
    ttlSeconds: 60,
  });
  return signed.token;
}
/** The vault's `/internal/revocations` takes at most this many jtis per body (start-vault.ts). */
export const MAX_JTIS_PER_PUSH = 1000;

/**
 * Collect distinct exact loopback origins of every vault running on this box:
 *   1. `services.json` vault entries (`isVaultEntry`) -> `http://127.0.0.1:<port>`
 *   2. `embeddedVaultPort` -> `http://127.0.0.1:<port>` (embedded binds 127.0.0.1)
 *   3. `run/ready.json`'s exact recorded `vault_listen` origin (no wildcard
 *      inference), accepted only when `(pid, startTime)` matches the live process
 */
export function collectSameBoxVaultOrigins(opts: {
  manifestPath?: string;
  configDir?: string;
  embeddedVaultPort?: number;
  excludePort?: number;
  readStartTime?: ReadStartTimeFn;
}): string[] {
  const origins = new Set<string>();
  const addOrigin = (origin: string) => {
    if (!isLoopbackUrl(origin)) return;
    if (opts.excludePort !== undefined) {
      try {
        const u = new URL(origin);
        const p = u.port ? Number(u.port) : u.protocol === "https:" ? 443 : 80;
        if (p === opts.excludePort) return;
      } catch {
        return;
      }
    }
    origins.add(origin);
  };
  if (opts.manifestPath) {
    try {
      for (const entry of readManifestLenient(opts.manifestPath).services) {
        if (isVaultEntry(entry) && Number.isInteger(entry.port) && entry.port > 0 && entry.port <= 65535) {
          addOrigin(`http://127.0.0.1:${entry.port}`);
        }
      }
    } catch {
      // Unreadable manifest — fall through to other sources.
    }
  }
  if (
    opts.embeddedVaultPort !== undefined &&
    Number.isInteger(opts.embeddedVaultPort) &&
    opts.embeddedVaultPort > 0 &&
    opts.embeddedVaultPort <= 65535
  ) {
    addOrigin(`http://127.0.0.1:${opts.embeddedVaultPort}`);
  }
  if (opts.configDir) {
    const readyPath = join(opts.configDir, "run", "ready.json");
    const raw = readRegularFileNoFollow(readyPath, { maxBytes: 64 * 1024 });
    if (raw !== null) {
      try {
        const parsed = JSON.parse(raw) as { pid?: unknown; startTime?: unknown; vault_listen?: unknown };
        const readStartTime = opts.readStartTime ?? readProcessStartTime;
        const okIdentity =
          typeof parsed.pid === "number" &&
          typeof parsed.startTime === "string" &&
          matchesProcessIdentity({ pid: parsed.pid, startTime: parsed.startTime }, readStartTime);
        if (okIdentity && typeof parsed.vault_listen === "string") {
          const exact = parseExactLoopbackOrigin(parsed.vault_listen);
          if (exact) addOrigin(exact);
        }
      } catch {
        // Stale or partial ready.json — ignore.
      }
    }
  }
  return [...origins];
}

export function collectSameBoxVaultPorts(opts: {
  manifestPath?: string;
  configDir?: string;
  embeddedVaultPort?: number;
  excludePort?: number;
  readStartTime?: ReadStartTimeFn;
}): number[] {
  const ports = new Set<number>();
  for (const origin of collectSameBoxVaultOrigins(opts)) {
    try {
      const u = new URL(origin);
      const p = u.port ? Number(u.port) : u.protocol === "https:" ? 443 : 80;
      if (Number.isInteger(p) && p > 0 && p <= 65535) ports.add(p);
    } catch {}
  }
  return [...ports];
}

/**
 * Push revoked jtis to every same-box vault at its exact recorded loopback
 * origin. Authenticated with a {@link signRevocationPushToken} bearer. Never throws.
 */
export async function notifyLocalVaultsOfRevocation(opts: {
  jtis: readonly string[];
  origins?: readonly string[];
  ports?: readonly number[];
  getBearer: () => Promise<string | null>;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<void> {
  const jtis = [...new Set(opts.jtis.filter((j) => typeof j === "string" && j.length > 0))];
  const targets = new Set<string>();
  for (const o of opts.origins ?? []) {
    if (isLoopbackUrl(o)) targets.add(o.replace(/\/+$/, ""));
  }
  for (const p of opts.ports ?? []) {
    if (Number.isInteger(p) && p > 0 && p <= 65535) targets.add(`http://127.0.0.1:${p}`);
  }
  if (jtis.length === 0 || targets.size === 0) return;

  let bearer: string | null = null;
  try {
    bearer = await opts.getBearer();
  } catch {
    return;
  }
  if (!bearer) return;

  const timeoutMs = opts.timeoutMs ?? DEFAULT_PUSH_TIMEOUT_MS;
  // A password reset or user delete can revoke more rows than one body takes: send them in batches.
  const bodies: string[] = [];
  for (let i = 0; i < jtis.length; i += MAX_JTIS_PER_PUSH) {
    bodies.push(JSON.stringify({ jtis: jtis.slice(i, i + MAX_JTIS_PER_PUSH) }));
  }
  await Promise.all(
    [...targets].flatMap((origin) =>
      bodies.map(async (body) => {
        await fetchLocal(`${origin}/internal/revocations`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${bearer}`,
          },
          body,
          signal: AbortSignal.timeout(timeoutMs),
          ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
          validate: (b) => Boolean(b && typeof b === "object" && (b as { ok?: unknown }).ok === true),
        });
      }),
    ),
  );
}
