// One-time, idempotent migration for boxes that still have a `parachute-scribe`
// row in `$PARACHUTE_HOME/services.json` (T-701 Slice C3, §5.1).
//
// Writes the canonical `http` engine keys into `$PARACHUTE_HOME/vault/.env`:
//   TRANSCRIPTION_ENGINE=http, TRANSCRIPTION_URL=<scribe url>, and
//   TRANSCRIPTION_TOKEN=<SCRIBE_AUTH_TOKEN> when the box had one.
//
// Why vault/.env and not parachute.yaml: every vault-side writer of these keys
// (`parachute-vault transcription install`, PUT /transcription, the admin UI)
// writes vault/.env, and parachute.yaml is applied to the environment first, so
// a migrated yaml value would silently beat every later switch the operator
// makes. Writing where the other writers write keeps one source.
//
// Safety / idempotency:
//   - No `parachute-scribe` row → no-op (never creates vault/.env).
//   - vault/.env (or parachute.yaml, via the env) already names an engine that
//     isn't http → respected, never overwritten.
//   - Keys already present are never overwritten; legacy SCRIBE_* lines are
//     left in place (read as fallbacks for one release; `uninstall scribe`
//     removes both sets).
//   - Re-running after migration is a byte-identical no-op.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseEnvFile, upsertEnvLine, writeEnvFile } from "@openparachute/hub/src/env-file.ts";
import { checkValue } from "./parachute-yaml.ts";

export interface ScribeMigrationResult {
  migrated: boolean;
  reason?: "no-scribe-row" | "no-url" | "explicit-engine" | "already-configured";
  url?: string;
  written?: string[];
}

interface ScribeRow {
  name?: unknown;
  port?: unknown;
  origin?: unknown;
}

function findScribeRow(home: string): ScribeRow | undefined {
  const path = join(home, "services.json");
  if (!existsSync(path)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as { services?: unknown };
    if (!Array.isArray(parsed?.services)) return undefined;
    return parsed.services.find(
      (s): s is ScribeRow => Boolean(s && typeof s === "object" && (s as ScribeRow).name === "parachute-scribe"),
    );
  } catch {
    return undefined;
  }
}

function resolveScribeRowUrl(row: ScribeRow, vaultEnv: Record<string, string>): string | undefined {
  const candidates: string[] = [];
  if (vaultEnv.TRANSCRIPTION_URL?.trim()) candidates.push(vaultEnv.TRANSCRIPTION_URL.trim());
  if (vaultEnv.SCRIBE_URL?.trim()) candidates.push(vaultEnv.SCRIBE_URL.trim());
  if (typeof row.origin === "string" && row.origin.trim()) candidates.push(row.origin.trim());
  if (typeof row.port === "number" && Number.isInteger(row.port) && row.port >= 1 && row.port <= 65535) {
    candidates.push(`http://127.0.0.1:${row.port}`);
  }
  for (const raw of candidates) {
    try {
      return checkValue("transcription.url", raw) as string;
    } catch {
      // Try next candidate.
    }
  }
  return undefined;
}

function engineOf(raw: string | undefined): string | undefined {
  const v = raw?.trim().toLowerCase();
  if (!v) return undefined;
  if (v === "scribe-http") return "http";
  if (v === "whisper-cpp") return "local";
  return v;
}

/**
 * Migrate a legacy `parachute-scribe` row in `services.json` into the
 * canonical `http` engine keys in `vault/.env`.
 *
 * `opts.env` is the process environment the vault will start with: an engine
 * pinned there (env var or parachute.yaml `transcription.engine`, applied
 * before this runs) that isn't `http` means the operator chose something else,
 * so nothing is written; a URL set there is left alone. When the migration
 * writes, it also fills the unset engine and URL (never the token) in
 * `opts.env` so this process sees them without a second restart.
 */
export function migrateScribeRowToHttpEngine(
  home: string,
  opts: { env?: NodeJS.ProcessEnv; log?: (line: string) => void } = {},
): ScribeMigrationResult {
  const log = opts.log ?? (() => {});
  const row = findScribeRow(home);
  if (!row) return { migrated: false, reason: "no-scribe-row" };

  const envPath = join(home, "vault", ".env");
  const parsed = parseEnvFile(envPath);
  const vaultEnv = parsed.values;

  const pinned =
    engineOf(opts.env?.TRANSCRIPTION_ENGINE) ??
    engineOf(vaultEnv.TRANSCRIPTION_ENGINE) ??
    engineOf(opts.env?.TRANSCRIPTION_PROVIDER) ??
    engineOf(vaultEnv.TRANSCRIPTION_PROVIDER);
  if (pinned !== undefined && pinned !== "http") return { migrated: false, reason: "explicit-engine" };

  const url = resolveScribeRowUrl(row, vaultEnv);
  if (!url) return { migrated: false, reason: "no-url" };

  const want: [string, string][] = [
    ["TRANSCRIPTION_ENGINE", "http"],
    ["TRANSCRIPTION_URL", url],
  ];
  const token = vaultEnv.SCRIBE_AUTH_TOKEN?.trim();
  if (token) want.push(["TRANSCRIPTION_TOKEN", token]);

  let lines = parsed.lines;
  const written: string[] = [];
  for (const [key, value] of want) {
    if (vaultEnv[key]?.trim()) continue;
    // A URL already chosen in parachute.yaml or the env is the operator's; don't pin the scribe's under it.
    if (key === "TRANSCRIPTION_URL" && opts.env?.TRANSCRIPTION_URL?.trim()) continue;
    lines = upsertEnvLine(lines, key, value);
    written.push(key);
  }
  if (written.length === 0) return { migrated: false, reason: "already-configured" };

  writeEnvFile(envPath, lines);
  if (opts.env) {
    // Not the token: a secret, and the vault reads it from vault/.env itself when it starts.
    for (const [key, value] of want) {
      if (key !== "TRANSCRIPTION_TOKEN" && written.includes(key) && !opts.env[key]?.trim()) opts.env[key] = value;
    }
  }
  const inEffect = written.includes("TRANSCRIPTION_URL") ? url : (opts.env?.TRANSCRIPTION_URL?.trim() || vaultEnv.TRANSCRIPTION_URL?.trim() || url);
  log(`migrated the parachute-scribe row to the http transcription engine (${written.join(", ")} in vault/.env, url ${inEffect})`);
  return { migrated: true, url: inEffect, written };
}
