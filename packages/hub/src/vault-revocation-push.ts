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
  processOwnedBy,
  processOwnsLoopbackPort,
  readRegularFileNoFollow,
  type ProcessOwnerMarker,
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
 * Collect distinct loopback ports of every vault running on this box:
 *   1. `services.json` vault entries (`isVaultEntry`)
 *   2. `embeddedVaultPort` (when the hub runs under `serve --embedded`)
 *   3. `run/ready.json`'s `vault_listen` port (for CLI revocations against an
 *      embedded home whose `services.json` carries no vault row)
 */
export function collectSameBoxVaultPorts(opts: {
  manifestPath?: string;
  configDir?: string;
  embeddedVaultPort?: number;
  excludePort?: number;
  ownerCheck?: (pid: number, marker: ProcessOwnerMarker) => boolean;
  portOwnerCheck?: (
    pid: number,
    port: number,
    opts?: { host?: string; home?: string; allowEmbeddedVaultChild?: boolean },
  ) => boolean;
}): number[] {
  const ports = new Set<number>();
  if (opts.manifestPath) {
    try {
      for (const entry of readManifestLenient(opts.manifestPath).services) {
        if (isVaultEntry(entry) && Number.isInteger(entry.port) && entry.port > 0) {
          ports.add(entry.port);
        }
      }
    } catch {
      // Unreadable manifest — fall through to other sources.
    }
  }
  if (
    opts.embeddedVaultPort !== undefined &&
    Number.isInteger(opts.embeddedVaultPort) &&
    opts.embeddedVaultPort > 0
  ) {
    ports.add(opts.embeddedVaultPort);
  }
  if (opts.configDir) {
    const readyPath = join(opts.configDir, "run", "ready.json");
    const raw = readRegularFileNoFollow(readyPath, { maxBytes: 64 * 1024 });
    if (raw !== null) {
      try {
        const parsed = JSON.parse(raw) as { pid?: unknown; vault_listen?: unknown };
        const ownerCheck = opts.ownerCheck ?? processOwnedBy;
        const portOwnerCheck = opts.portOwnerCheck ?? processOwnsLoopbackPort;
        const pidOwned =
          typeof parsed.pid === "number" &&
          Number.isSafeInteger(parsed.pid) &&
          parsed.pid > 1 &&
          (ownerCheck(parsed.pid, { home: opts.configDir, role: "vault" }) ||
            ownerCheck(parsed.pid, { home: opts.configDir, role: "hub", argvTokens: ["--embedded"] }));
        if (pidOwned && typeof parsed.vault_listen === "string") {
          const trimmed = parsed.vault_listen.trim();
          const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
          if (isLoopbackUrl(candidate)) {
            const u = new URL(candidate);
            const p = u.port ? Number(u.port) : 0;
            if (
              Number.isInteger(p) &&
              p > 0 &&
              p <= 65535 &&
              portOwnerCheck(parsed.pid as number, p, {
                host: u.hostname,
                home: opts.configDir,
                allowEmbeddedVaultChild: true,
              })
            ) {
              ports.add(p);
            }
          }
        }
      } catch {
        // Stale or partial ready.json — ignore.
      }
    }
  }
  if (opts.excludePort !== undefined) ports.delete(opts.excludePort);
  return [...ports];
}

/**
 * Push revoked jtis to every same-box vault listening on `127.0.0.1:<port>`.
 * Authenticated with a {@link signRevocationPushToken} bearer. Never throws.
 */
export async function notifyLocalVaultsOfRevocation(opts: {
  jtis: readonly string[];
  ports: readonly number[];
  getBearer: () => Promise<string | null>;
  timeoutMs?: number;
}): Promise<void> {
  const jtis = [...new Set(opts.jtis.filter((j) => typeof j === "string" && j.length > 0))];
  const ports = [...new Set(opts.ports.filter((p) => Number.isInteger(p) && p > 0))];
  if (jtis.length === 0 || ports.length === 0) return;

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
    ports.flatMap((port) =>
      bodies.map(async (body) => {
        await fetchLocal(`http://127.0.0.1:${port}/internal/revocations`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${bearer}`,
          },
          body,
          signal: AbortSignal.timeout(timeoutMs),
          validate: (b) => Boolean(b && typeof b === "object" && (b as { ok?: unknown }).ok === true),
        });
      }),
    ),
  );
}
