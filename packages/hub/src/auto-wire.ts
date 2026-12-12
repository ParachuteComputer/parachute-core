import { existsSync } from "node:fs";
import { join } from "node:path";
import { parseEnvFile, removeEnvLine, writeEnvFile } from "./env-file.ts";

/**
 * Legacy scribe `.env` cleanup on `parachute uninstall scribe`.
 *
 * `autoWireScribeAuth` and `selfHealScribeAuth` have been removed (hub#809,
 * T-701 Slice C3). Only `unwireScribeAuth` remains so uninstalling a legacy
 * scribe row still strips the machine-written `SCRIBE_URL` / `SCRIBE_AUTH_TOKEN`
 * lines from `~/.parachute/vault/.env`, plus the canonical `TRANSCRIPTION_*`
 * lines the C3 scribe-row migration copied from them.
 */

export const SCRIBE_AUTH_ENV_KEY = "SCRIBE_AUTH_TOKEN";
export const SCRIBE_URL_ENV_KEY = "SCRIBE_URL";

/** What {@link unwireScribeAuth} actually changed. */
export interface UnwireResult {
  /** Keys removed from vault's .env (empty when there was nothing to remove). */
  readonly removed: string[];
  /** Whether the .env file was rewritten. */
  readonly changed: boolean;
}

/** Compare URLs the way the migration stores them (`new URL` origin + path, no trailing slash). */
function normUrl(raw: string): string {
  try {
    const u = new URL(raw.trim());
    return `${u.origin}${u.pathname.replace(/\/+$/, "")}`;
  } catch {
    return raw.trim().replace(/\/+$/, "");
  }
}
const sameUrl = (a: string, b: string) => normUrl(a) === normUrl(b);

/**
 * Drop the legacy auto-wired scribe keys from vault's `.env` when scribe is
 * uninstalled: `SCRIBE_URL` and `SCRIBE_AUTH_TOKEN`, and the `TRANSCRIPTION_URL`
 * (with `TRANSCRIPTION_ENGINE=http`) and `TRANSCRIPTION_TOKEN` lines when they
 * point at the scribe being removed (`SCRIBE_URL`'s value or one of
 * `scribeUrls`, the removed services.json row's URLs) or carry its token. Never
 * the whole file; a no-op when none are present. An http engine pointed
 * elsewhere is the operator's and stays.
 */
export function unwireScribeAuth(opts: {
  configDir: string;
  scribeUrls?: readonly string[];
  log?: (line: string) => void;
}): UnwireResult {
  const log = opts.log ?? (() => {});
  const vaultEnvPath = join(opts.configDir, "vault", ".env");

  // Vault may not be installed at all — nothing to unwire, not an error.
  if (!existsSync(vaultEnvPath)) return { removed: [], changed: false };

  const parsed = parseEnvFile(vaultEnvPath);
  let lines = parsed.lines;
  const removed: string[] = [];

  const v = parsed.values;
  const keys: string[] = [SCRIBE_URL_ENV_KEY, SCRIBE_AUTH_ENV_KEY];
  const scribeUrls = [...(opts.scribeUrls ?? []), ...(v[SCRIBE_URL_ENV_KEY] ? [v[SCRIBE_URL_ENV_KEY]] : [])];
  const url = v.TRANSCRIPTION_URL;
  const urlIsScribe = url !== undefined && scribeUrls.some((u) => sameUrl(u, url));
  if (urlIsScribe) keys.push("TRANSCRIPTION_URL");
  // http with no URL left in this file (it was the scribe's, or only SCRIBE_URL supplied one) would point nowhere.
  // Dropping it is safe even when parachute.yaml sets transcription.url: with a URL configured, the vault's
  // default engine is http anyway.
  // Not when a legacy provider pin other than scribe-http would take over from it.
  const otherPin = v.TRANSCRIPTION_PROVIDER?.trim() && v.TRANSCRIPTION_PROVIDER.trim().toLowerCase() !== "scribe-http";
  if ((urlIsScribe || !url?.trim()) && !otherPin && v.TRANSCRIPTION_ENGINE?.trim().toLowerCase() === "http") {
    keys.push("TRANSCRIPTION_ENGINE");
  }
  // A legacy `scribe-http` pin names the scribe itself; left behind it resolves to http with no URL.
  if (v.TRANSCRIPTION_PROVIDER?.trim().toLowerCase() === "scribe-http") {
    keys.push("TRANSCRIPTION_PROVIDER");
  }
  const token = v.TRANSCRIPTION_TOKEN;
  if (token !== undefined && v[SCRIBE_AUTH_ENV_KEY] !== undefined && token === v[SCRIBE_AUTH_ENV_KEY]) {
    keys.push("TRANSCRIPTION_TOKEN");
  }
  for (const key of keys) {
    if (v[key] !== undefined) {
      lines = removeEnvLine(lines, key);
      removed.push(key);
    }
  }

  if (removed.length === 0) return { removed: [], changed: false };

  writeEnvFile(vaultEnvPath, lines);
  log(
    `removed ${removed.join(" + ")} from vault .env — the vault resolves its engine from what stays configured ` +
      `(run \`parachute-vault transcription install\` for local).`,
  );
  return { removed, changed: true };
}
