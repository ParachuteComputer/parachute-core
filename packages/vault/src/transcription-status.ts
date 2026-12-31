/**
 * Live-server discovery and formatting for `parachute-vault transcription status`
 * (P1-8).
 *
 * Previously `transcription status` only inspected files on disk and printed
 * `"ready"` even when the running vault had latched `engine_broken` (e.g. a
 * boot-probe crash) and was refusing every memo.
 *
 * When a running vault for this `PARACHUTE_HOME` is reachable (via
 * `<home>/run/ready.json`'s `vault_listen`, or `<home>/services.json`'s `parachute-vault` row), we query `GET /health` for
 * the live runtime transcription state and surface it alongside the local
 * disk check. When no server is running, we fall back cleanly to the local
 * check.
 */

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parsePort } from "./config.ts";
import {
  fetchLocal,
  processOwnedBy,
  processOwnsLoopbackPort,
  readRegularFileNoFollow,
  sanitizeForTerminal,
  type ProcessOwnerMarker,
} from "./fs-trust.ts";
import type { TranscriptionSnapshot } from "./transcription-routes.ts";
import { TRANSCRIPTION_MODELS } from "./transcription/models.ts";
import { httpBaseUrl, type HttpHealthResult } from "./transcription/providers/http.ts";

export interface LiveTranscriptionHealth {
  /** Base URL of the running vault that answered `/health`. */
  url: string;
  status: "ready" | "starting" | "engine_broken" | "unavailable";
  ready: boolean;
  active: boolean;
  provider: string;
  error_code: string | null;
  reason: string | null;
  fix_command: string | null;
  restart_required?: boolean;
}

export interface DiscoverVaultUrlOpts {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  existsImpl?: (path: string) => boolean;
  readFileImpl?: (path: string, encoding: "utf8") => string;
  processOwnedImpl?: (pid: number, marker: ProcessOwnerMarker) => boolean;
  pidOwnsPortImpl?: (
    pid: number,
    port: number,
    opts?: { host?: string; home?: string; allowEmbeddedVaultChild?: boolean },
  ) => boolean;
}

function isLoopback(origin: string): boolean {
  try {
    const host = new URL(origin).hostname;
    return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host) || host === "localhost" || host === "[::1]";
  } catch {
    return false;
  }
}

function normalizeHttpOrigin(raw: string): string | undefined {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return undefined;
  const origin = /^https?:\/\//i.test(trimmed)
    ? trimmed
    : /^[A-Za-z0-9.\-:\[\]]+:\d{1,5}$/.test(trimmed)
      ? `http://${trimmed}`
      : undefined;
  // A port above 65535 makes no URL.
  return origin && URL.canParse(origin) ? origin : undefined;
}

function normalizeVaultListen(raw: string): string | undefined {
  const trimmed = raw.trim();
  const match = /^(?:http:\/\/)?(\[[^\]]+\]|[A-Za-z0-9.-]+):(\d+)(?:[/?#]|$)/i.exec(trimmed);
  if (!match) return undefined;
  const port = parsePort(match[2]);
  if (!port) return undefined;
  const candidate = `http://${match[1]}:${port}`;
  if (!URL.canParse(candidate)) return undefined;
  const hostname = new URL(candidate).hostname;
  if (hostname === "0.0.0.0" || hostname === "[::]") {
    return `http://127.0.0.1:${port}`;
  }
  if (!isLoopback(candidate)) return undefined;
  return `http://${hostname}:${port}`;
}

/**
 * Resolve the running vault's HTTP base URL for this `PARACHUTE_HOME`, or
 * `undefined` if no URL/ready file/service manifest entry exists.
 *
 * Precedence:
 *   1. `<home>/run/ready.json` (loopback http `vault_listen` with a port, path/query ignored, while its numeric pid lives)
 *   2. `<home>/services.json` (`name === "parachute-vault"`), except in an embedded home
 */
interface DiscoveredVaultTarget {
  url: string;
  /** True only when `ready.json` or `services.json` carried a live pid owned by this home. */
  pidVerified: boolean;
}

function discoverRunningVaultTarget(opts: DiscoverVaultUrlOpts = {}): DiscoveredVaultTarget | undefined {
  const env = opts.env ?? process.env;
  const exists = opts.existsImpl ?? existsSync;
  const readSafe = (p: string): string | null => {
    if (opts.readFileImpl) {
      if (!exists(p)) return null;
      return opts.readFileImpl(p, "utf8");
    }
    if (opts.existsImpl && !exists(p)) return null;
    return readRegularFileNoFollow(p, { maxBytes: 256 * 1024 });
  };
  const processOwned = opts.processOwnedImpl ?? processOwnedBy;
  const pidOwnsPort = opts.pidOwnsPortImpl ?? processOwnsLoopbackPort;

  const home = opts.homeDir ?? env.PARACHUTE_HOME ?? join(homedir(), ".parachute");
  const vaultMarker: ProcessOwnerMarker = { home, role: "vault" };
  const embeddedHubMarker: ProcessOwnerMarker = { home, role: "hub", argvTokens: ["--embedded"] };

  const verifyUrlPort = (
    pid: number,
    url: string,
    allowEmbeddedVaultChild: boolean,
  ): boolean => {
    try {
      const u = new URL(url);
      const port = u.port ? Number(u.port) : u.protocol === "https:" ? 443 : 80;
      if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
      return pidOwnsPort(pid, port, { host: u.hostname, home, allowEmbeddedVaultChild });
    } catch {
      return false;
    }
  };

  // 1. Embedded/unified serve publishes `run/ready.json` with `vault_listen`.
  const readyPath = join(home, "run", "ready.json");
  const readyRaw = readSafe(readyPath);
  if (readyRaw !== null) {
    try {
      const ready = JSON.parse(readyRaw) as {
        vault_listen?: unknown;
        pid?: unknown;
      };
      // A ready.json counts only with a live owned vault or `serve --embedded` pid and a loopback http vault_listen with a port.
      if (
        typeof ready.vault_listen === "string" &&
        typeof ready.pid === "number" &&
        Number.isSafeInteger(ready.pid) &&
        ready.pid > 1 &&
        (processOwned(ready.pid, vaultMarker) || processOwned(ready.pid, embeddedHubMarker))
      ) {
        const url = normalizeVaultListen(ready.vault_listen);
        if (url) {
          const pidVerified = verifyUrlPort(ready.pid, url, true);
          return { url, pidVerified };
        }
      }
    } catch {
      // Malformed or racing ready.json — fall through to services.json.
    }
  }

  // An embedded home (`serve --embedded`) publishes its ports only in ready.json, gone when it stops; its services.json
  // row doesn't name the port it listened on, so following it could reach another home's vault.
  if (exists(join(home, "embedded.json"))) return undefined;

  // 2. Standalone vault self-registers in `services.json`.
  const servicesPath = join(home, "services.json");
  const servicesRaw = readSafe(servicesPath);
  if (servicesRaw !== null) {
    try {
      const manifest = JSON.parse(servicesRaw) as {
        services?: Array<{ name?: unknown; origin?: unknown; port?: unknown; pid?: unknown }>;
      };
      const entry = Array.isArray(manifest.services)
        ? manifest.services.find((s) => s && s.name === "parachute-vault")
        : undefined;
      if (entry) {
        const pidOwned =
          typeof entry.pid === "number" &&
          Number.isSafeInteger(entry.pid) &&
          entry.pid > 1 &&
          processOwned(entry.pid, vaultMarker);
        // Only a loopback origin: a row's origin can be anything, and its port is what this home's vault listens on.
        if (typeof entry.origin === "string" && entry.origin.trim()) {
          const url = normalizeHttpOrigin(entry.origin);
          if (url && isLoopback(url)) {
            const pidVerified = pidOwned && verifyUrlPort(entry.pid as number, url, false);
            return { url, pidVerified };
          }
        }
        if (typeof entry.port === "number" && Number.isInteger(entry.port) && entry.port > 0 && entry.port <= 65535) {
          const url = `http://127.0.0.1:${entry.port}`;
          const pidVerified = pidOwned && verifyUrlPort(entry.pid as number, url, false);
          return { url, pidVerified };
        }
      }
    } catch {
      // Unreadable manifest — treat as no server discovered.
    }
  }

  return undefined;
}

export function discoverRunningVaultUrl(opts: DiscoverVaultUrlOpts = {}): string | undefined {
  return discoverRunningVaultTarget(opts)?.url;
}

export interface FetchLiveTranscriptionOpts extends DiscoverVaultUrlOpts {
  /** Override the vault base URL instead of discovering it from disk/env. */
  vaultUrl?: string;
  /** Per-request timeout in ms (default 1500). */
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

const VALID_STATUSES = new Set(["ready", "starting", "engine_broken", "unavailable"]);

/**
 * Query a running vault's `GET /health` endpoint for live transcription
 * readiness. Returns `null` when no server is discovered, the server is not
 * running/reachable, or `/health` does not include a `transcription` section.
 */
function isVaultHealthBody(body: unknown): body is {
  status: string;
  embeddings?: { enabled?: unknown };
  transcription?: {
    status?: unknown;
    ready?: unknown;
    active?: unknown;
    provider?: unknown;
    error_code?: unknown;
    reason?: unknown;
    fix_command?: unknown;
    restart_required?: unknown;
  };
} {
  if (!body || typeof body !== "object") return false;
  const b = body as Record<string, unknown>;
  const tx = b.transcription as Record<string, unknown> | undefined;
  const emb = b.embeddings as Record<string, unknown> | undefined;
  const vaultShaped =
    b.status === "ok" &&
    (typeof emb?.enabled === "boolean" ||
      (typeof tx?.status === "string" && VALID_STATUSES.has(tx.status)));
  return vaultShaped;
}

function toLiveHealth(vaultUrl: string, body: unknown): LiveTranscriptionHealth | null {
  const tx = (body as { transcription?: Record<string, unknown> } | null)?.transcription;
  if (!tx || typeof tx !== "object" || typeof tx.status !== "string" || !VALID_STATUSES.has(tx.status)) {
    return null;
  }
  return {
    url: sanitizeForTerminal(vaultUrl),
    status: tx.status as LiveTranscriptionHealth["status"],
    ready: tx.ready === true,
    active: tx.active === true,
    provider: typeof tx.provider === "string" ? sanitizeForTerminal(tx.provider) : "local",
    error_code: typeof tx.error_code === "string" ? sanitizeForTerminal(tx.error_code) : null,
    reason: typeof tx.reason === "string" ? sanitizeForTerminal(tx.reason) : null,
    fix_command: typeof tx.fix_command === "string" ? sanitizeForTerminal(tx.fix_command) : null,
    ...(typeof tx.restart_required === "boolean" ? { restart_required: tx.restart_required } : {}),
  };
}

export async function fetchLiveTranscriptionStatus(
  opts: FetchLiveTranscriptionOpts = {},
): Promise<LiveTranscriptionHealth | null> {
  const env = opts.env ?? process.env;
  const discovered = discoverRunningVaultTarget(opts);
  const vaultUrl = opts.vaultUrl ? normalizeHttpOrigin(opts.vaultUrl) : discovered?.url;
  if (!vaultUrl) return null;

  // Send VAULT_AUTH_TOKEN only to a loopback vault whose ready.json/services.json
  // pid is live and owned by this home (and matches vaultUrl when overridden).
  const canSendToken = Boolean(
    discovered?.pidVerified &&
      isLoopback(vaultUrl) &&
      (!opts.vaultUrl || new URL(discovered.url).origin === new URL(vaultUrl).origin),
  );

  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 1_500;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    // 1. Always probe anonymously first (loopback: fetchLocal enforces loopback + manual redirect + 200 + vault shape).
    const anonResult = isLoopback(vaultUrl)
      ? await fetchLocal(`${vaultUrl}/health`, {
          fetchImpl,
          signal: controller.signal,
          validate: isVaultHealthBody,
        })
      : null;

    if (anonResult !== null) {
      if (!anonResult.ok) return null;
      const authToken = env.VAULT_AUTH_TOKEN?.trim();
      if (authToken && canSendToken) {
        // Send the bearer only after verifying both owning pid and vault-shaped anonymous /health.
        const authed = await fetchLocal(`${vaultUrl}/health`, {
          fetchImpl,
          headers: { Authorization: `Bearer ${authToken}` },
          signal: controller.signal,
          validate: isVaultHealthBody,
        });
        if (authed.ok) {
          const parsed = toLiveHealth(vaultUrl, authed.body);
          if (parsed) return parsed;
        }
      }
      return toLiveHealth(vaultUrl, anonResult.body);
    }

    // Off-loopback explicit vaultUrl: never send VAULT_AUTH_TOKEN; keep manual redirect + strict 200.
    const resp = await fetchImpl(`${vaultUrl}/health`, {
      method: "GET",
      redirect: "manual",
      signal: controller.signal,
    });
    if (resp.status !== 200) {
      await resp.body?.cancel().catch(() => {});
      return null;
    }
    const body = await resp.json();
    if (!isVaultHealthBody(body)) return null;
    return toLiveHealth(vaultUrl, body);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export interface FormatTranscriptionStatusOpts {
  snap: TranscriptionSnapshot;
  live: LiveTranscriptionHealth | null;
  httpUrl?: string;
  httpHealth?: HttpHealthResult | null;
}

/**
 * Render `parachute-vault transcription status` output lines from the local
 * disk snapshot and (when reachable) the running server's live state.
 */
export function formatTranscriptionStatusLines(opts: FormatTranscriptionStatusOpts): string[] {
  const { snap, live, httpUrl, httpHealth } = opts;
  const lines: string[] = [];
  const active = sanitizeForTerminal(live?.provider ?? snap.provider);
  const liveUrl = live ? sanitizeForTerminal(live.url) : "";
  const liveReason = live?.reason ? sanitizeForTerminal(live.reason) : null;
  const liveFix = live?.fix_command ? sanitizeForTerminal(live.fix_command) : null;
  const snapReason = snap.reason ? sanitizeForTerminal(snap.reason) : null;
  const snapFix = snap.fix_command ? sanitizeForTerminal(snap.fix_command) : null;
  const safeHttpUrl = httpUrl ? sanitizeForTerminal(httpUrl) : undefined;
  const safeHttpBase = httpUrl ? sanitizeForTerminal(httpBaseUrl(httpUrl)) : undefined;
  const safeHttpError = httpHealth?.error ? sanitizeForTerminal(httpHealth.error) : undefined;

  if (live) {
    if (live.status === "engine_broken") {
      lines.push(`Transcription: BROKEN (${active}, engine_broken) [live server: ${liveUrl}]`);
      const reason = liveReason ?? snapReason;
      const fix = liveFix ?? snapFix;
      // Without an admin pass (VAULT_AUTH_TOKEN) the server gives the state, not the reason.
      lines.push(reason ? `  ${reason}` : "  The running server's engine check failed; `parachute logs` has the reason.");
      if (fix) lines.push(`  fix:  ${fix}`);
      if (snap.provider === "local") {
        if (snap.ready) {
          lines.push("  local files:   present on disk (running server latched engine_broken)");
        } else if (snapReason && snapReason !== reason) {
          lines.push(`  local files:   ${snapReason}`);
        }
      }
    } else if (live.status === "starting") {
      lines.push(`Transcription: starting (${active}) [live server: ${liveUrl}]`);
      if (liveReason) lines.push(`  ${liveReason}`);
    } else if (active === "off") {
      lines.push(`Transcription: off [live server: ${liveUrl}]`);
      lines.push("  Enable with `parachute config set transcription.engine local` or `parachute-vault transcription install`.");
      return lines;
    } else if (active === "http") {
      // The running server's word comes first: its URL may be set where this shell can't see it (a service unit).
      if (live.ready && live.active && !safeHttpUrl) {
        lines.push(`Transcription: ready (${active}) [live server: ${liveUrl}, active]`);
      } else if (!safeHttpUrl) {
        lines.push(`Transcription: NOT configured (${active}) [live server: ${liveUrl}]`);
        lines.push("  No transcription URL configured. Set transcription.url or TRANSCRIPTION_URL.");
      } else if (live.ready && live.active) {
        if (!httpHealth || httpHealth.ok) {
          lines.push(`Transcription: ready (${active} → ${safeHttpUrl}) [live server: ${liveUrl}, active]`);
        } else if (httpHealth.status === 401 || httpHealth.status === 403) {
          lines.push(`Transcription: refused (${active} → ${safeHttpUrl}) [live server: ${liveUrl}]`);
          lines.push(`  GET ${safeHttpBase}/health answered HTTP ${httpHealth.status}: check TRANSCRIPTION_TOKEN.`);
        } else if (httpHealth.status !== undefined && httpHealth.status < 500) {
          lines.push(`Transcription: reachable (${active} → ${safeHttpUrl}) [live server: ${liveUrl}, active]`);
          lines.push(`  GET ${safeHttpBase}/health answered HTTP ${httpHealth.status}; transcription goes to /v1/audio/transcriptions.`);
        } else {
          lines.push(`Transcription: ${httpHealth.status !== undefined ? "unhealthy" : "unreachable"} (${active} → ${safeHttpUrl}) [live server: ${liveUrl}]`);
          if (safeHttpError) lines.push(`  GET ${safeHttpBase}/health failed: ${safeHttpError}`);
        }
      } else {
        lines.push(`Transcription: NOT running (${active} → ${safeHttpUrl}) [live server: ${liveUrl}]`);
        const reason = liveReason ?? snapReason;
        const fix = liveFix ?? snapFix;
        if (reason) lines.push(`  ${reason}`);
        if (fix) lines.push(`  fix:  ${fix}`);
      }
      lines.push(`\nModels for local (--model): ${TRANSCRIPTION_MODELS.map((m) => m.id).join(", ")}`);
      return lines;
    } else if (live.ready && live.active) {
      lines.push(`Transcription: ready (${active}) [live server: ${liveUrl}, active]`);
    } else {
      lines.push(`Transcription: NOT running (${active}) [live server: ${liveUrl}]`);
      const reason =
        liveReason ??
        snapReason ??
        (snap.ready && !live.active
          ? "Local files are present on disk, but the running server has no active transcription worker. Restart Parachute to apply."
          : null);
      const fix =
        liveFix ??
        snapFix ??
        (snap.ready && !live.active ? "parachute restart" : null);
      if (reason) lines.push(`  ${reason}`);
      if (fix) lines.push(`  fix:  ${fix}`);
    }
  } else {
    // No running server reachable — local file / HTTP endpoint check.
    if (active === "http") {
      if (!safeHttpUrl) {
        lines.push(`Transcription: NOT configured (${active})`);
        lines.push("  No transcription URL configured. Set transcription.url or TRANSCRIPTION_URL.");
      } else if (httpHealth?.ok) {
        lines.push(`Transcription: ready (${active} → ${safeHttpUrl})`);
      } else if (httpHealth?.status === 401 || httpHealth?.status === 403) {
        lines.push(`Transcription: refused (${active} → ${safeHttpUrl})`);
        lines.push(`  GET ${safeHttpBase}/health answered HTTP ${httpHealth.status}: check TRANSCRIPTION_TOKEN.`);
      } else if (httpHealth?.status !== undefined && httpHealth.status < 500) {
        lines.push(`Transcription: reachable (${active} → ${safeHttpUrl})`);
        lines.push(`  GET ${safeHttpBase}/health answered HTTP ${httpHealth.status}; transcription goes to /v1/audio/transcriptions.`);
      } else {
        lines.push(`Transcription: ${httpHealth?.status !== undefined ? "unhealthy" : "unreachable"} (${active} → ${safeHttpUrl})`);
        if (safeHttpError) lines.push(`  GET ${safeHttpBase}/health failed: ${safeHttpError}`);
      }
      lines.push(`\nModels for local (--model): ${TRANSCRIPTION_MODELS.map((m) => m.id).join(", ")}`);
      return lines;
    }

    if (active === "off") {
      lines.push("Transcription: off");
      lines.push("  Enable with `parachute config set transcription.engine local` or `parachute-vault transcription install`.");
      return lines;
    }

    if (snap.ready) {
      lines.push(`Transcription: ready (${active})`);
    } else if (snap.status === "engine_broken") {
      lines.push(`Transcription: BROKEN (${active}, engine_broken)`);
      if (snapReason) lines.push(`  ${snapReason}`);
      if (snapFix) lines.push(`  fix:  ${snapFix}`);
    } else {
      lines.push(`Transcription: NOT running (${active})`);
      if (snapReason) lines.push(`  ${snapReason}`);
      if (snapFix) lines.push(`  fix:  ${snapFix}`);
    }
  }

  // Local binary/ffmpeg/model details when local engine is configured.
  if (snap.provider === "local") {
    lines.push("");
    lines.push(`  ${snap.binary.name.padEnd(14)} ${snap.binary.path ?? "not found"}`);
    lines.push(`  ${"ffmpeg".padEnd(14)} ${snap.ffmpeg.path ?? "not found"}`);
    if (snap.model) {
      lines.push(
        `  ${"model".padEnd(14)} ${snap.model.label} (${snap.model.size_mb} MB, ${snap.model.installed ? "downloaded" : "not downloaded"})`,
      );
    } else {
      lines.push(`  ${"model".padEnd(14)} ${snap.model_id} — not in the catalog`);
    }
    if (!snap.binary.path) {
      lines.push(`  searched:      ${snap.binary.searched.join(", ")}`);
      lines.push("  (installed elsewhere? set WHISPER_CPP_BIN_DIR to that directory)");
    }
  }

  lines.push(`\nModels for local (--model): ${TRANSCRIPTION_MODELS.map((m) => m.id).join(", ")}`);
  return lines;
}
