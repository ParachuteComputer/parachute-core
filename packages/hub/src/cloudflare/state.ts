import { lstatSync } from "node:fs";
import { dirname, join } from "node:path";
import { CONFIG_DIR } from "../config.ts";
import {
  readRegularFileNoFollowResult,
  sanitizeLogLine,
  unlinkNoFollow,
  writeFileAtomicNoFollow,
} from "../fs-trust.ts";
import { withExclusiveLockNoFollow } from "./config.ts";

export const CLOUDFLARED_STATE_PATH = join(CONFIG_DIR, "cloudflared-state.json");
export const CLOUDFLARED_STATE_MAX_READ_BYTES = 1024 * 1024;
export const CLOUDFLARED_STATE_MAX_WRITE_BYTES = 256 * 1024;
export const CLOUDFLARED_STATE_MAX_TUNNEL_NAME_LENGTH = 64;
export const CLOUDFLARED_STATE_MAX_HOSTNAME_LENGTH = 253;
export const CLOUDFLARED_STATE_MAX_TUNNEL_UUID_LENGTH = 128;
export const CLOUDFLARED_STATE_MAX_STARTED_AT_LENGTH = 64;
export const CLOUDFLARED_STATE_MAX_START_TIME_LENGTH = 128;
export const CLOUDFLARED_STATE_MAX_CONFIG_PATH_LENGTH = 4096;

// biome-ignore lint/suspicious/noControlCharactersInRegex: intentionally rejecting ASCII control characters in state strings
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

/**
 * Tunnel-name validation. Conservative shape matching Cloudflare tunnel
 * identifiers — alphanumerics, hyphens, underscores, max 64 chars — rejecting
 * `/`, `\\`, `..`, NUL, and whitespace so names are always safe path segments
 * and systemd/launchd identifiers.
 */
export function isValidTunnelName(name: string): boolean {
  if (name.length === 0 || name.length > CLOUDFLARED_STATE_MAX_TUNNEL_NAME_LENGTH) return false;
  return /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(name);
}

/** A name from the file, safe and short enough to print. */
function shortForLog(name: string): string {
  return sanitizeLogLine(name.slice(0, CLOUDFLARED_STATE_MAX_TUNNEL_NAME_LENGTH));
}

/** True when `value` is a non-empty single-line string within `maxBytes` UTF-8 bytes. */
export function isValidStateString(value: string, maxBytes: number): boolean {
  return (
    value.length > 0 && !CONTROL_CHAR_RE.test(value) && Buffer.byteLength(value, "utf8") <= maxBytes
  );
}

/**
 * Per-tunnel state. The fields that used to live at the top of the file in
 * v1 (#32) — pid, hostname, etc. — now hang off a per-tunnel record so we
 * can track multiple coexisting Cloudflare tunnels on one box.
 */
export interface CloudflaredTunnelRecord {
  pid: number;
  /**
   * Process start-time token captured from `/proc/<pid>/stat` (Linux) or
   * `LC_ALL=C TZ=UTC ps -o lstart=` (macOS) when Parachute learned this PID.
   * Optional so legacy state files keep validating; while a PID is alive,
   * missing `startTime` fails closed on teardown/re-expose (stop the process
   * yourself, then run `off` again).
   */
  startTime?: string;
  tunnelUuid: string;
  tunnelName: string;
  hostname: string;
  /** ISO-8601 start timestamp — debugging only. */
  startedAt: string;
  /** Absolute path to the cloudflared config.yml driving this tunnel. */
  configPath: string;
  /**
   * True when a reboot-persistent OS service (launchd/systemd) owns this
   * connector (0.6.2). Drives the off-path to remove the service (not just
   * SIGTERM the pid — a still-enabled service would otherwise restart the
   * connector it just killed). Optional + defaults false so pre-0.6.2 state
   * files (and the transient-fallback path) validate + read as unmanaged.
   */
  serviceManaged?: boolean;
}

/**
 * v2 (current) — keys tunnels by name so a host can run multiple tunnels.
 *
 * v1 had a single record at top level. `readCloudflaredState` migrates v1
 * files in place: parses the legacy shape, wraps the record under its
 * `tunnelName`, returns v2. The next write commits the migration to disk.
 */
export interface CloudflaredState {
  version: 2;
  tunnels: Record<string, CloudflaredTunnelRecord>;
  /**
   * A hostname the operator typed in the interactive Cloudflare flow that
   * hasn't been routed yet (hub#567). Persisted as soon as it validates so a
   * mid-chain failure (cloudflared missing, login, tunnel/DNS error) doesn't
   * discard it — the next interactive run pre-fills the hostname prompt with
   * it. Cleared once routing succeeds (the tunnel record then carries the live
   * hostname). Optional + free-floating from the per-tunnel records.
   */
  pendingHostname?: string;
}

export class CloudflaredStateError extends Error {
  override name = "CloudflaredStateError";
}

/** The state lock could not be taken. The state file itself is fine. */
export class CloudflaredLockError extends Error {
  override name = "CloudflaredLockError";
}

function requireString(r: Record<string, unknown>, key: string, path: string): string {
  const v = r[key];
  if (typeof v !== "string" || v.length === 0) {
    throw new CloudflaredStateError(`${path}: ${key} must be a non-empty string`);
  }
  return v;
}

function requireBoundedString(
  r: Record<string, unknown>,
  key: string,
  maxBytes: number,
  recordPath: string,
  filePath: string,
): string {
  const v = requireString(r, key, recordPath);
  if (CONTROL_CHAR_RE.test(v)) {
    throw new CloudflaredStateError(
      `${recordPath}: ${key} must be a single-line string without control characters; repair or remove ${filePath} after stopping any running connectors`,
    );
  }
  const bytes = Buffer.byteLength(v, "utf8");
  if (bytes > maxBytes) {
    throw new CloudflaredStateError(
      `${recordPath}: ${key} is too large (${bytes} bytes, limit ${maxBytes}); repair or remove ${filePath} after stopping any running connectors`,
    );
  }
  return v;
}

function requirePositiveInt(r: Record<string, unknown>, key: string, path: string): number {
  const v = r[key];
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v <= 0 || v > 0x7fffffff) {
    throw new CloudflaredStateError(`${path}: ${key} must be a positive integer`);
  }
  return v;
}

function validateRecord(
  raw: unknown,
  recordPath: string,
  filePath: string,
): CloudflaredTunnelRecord {
  if (!raw || typeof raw !== "object") {
    throw new CloudflaredStateError(`${recordPath}: tunnel record must be an object`);
  }
  const r = raw as Record<string, unknown>;
  const tunnelName = requireString(r, "tunnelName", recordPath);
  if (!isValidTunnelName(tunnelName)) {
    throw new CloudflaredStateError(
      `${recordPath}: tunnelName must be alphanumeric with -/_ (got "${shortForLog(tunnelName)}"); repair or remove ${filePath} after stopping any running connectors`,
    );
  }
  const record: CloudflaredTunnelRecord = {
    pid: requirePositiveInt(r, "pid", recordPath),
    tunnelUuid: requireBoundedString(
      r,
      "tunnelUuid",
      CLOUDFLARED_STATE_MAX_TUNNEL_UUID_LENGTH,
      recordPath,
      filePath,
    ),
    tunnelName,
    hostname: requireBoundedString(
      r,
      "hostname",
      CLOUDFLARED_STATE_MAX_HOSTNAME_LENGTH,
      recordPath,
      filePath,
    ),
    startedAt: requireBoundedString(
      r,
      "startedAt",
      CLOUDFLARED_STATE_MAX_STARTED_AT_LENGTH,
      recordPath,
      filePath,
    ),
    configPath: requireBoundedString(
      r,
      "configPath",
      CLOUDFLARED_STATE_MAX_CONFIG_PATH_LENGTH,
      recordPath,
      filePath,
    ),
  };
  if (r.startTime !== undefined) {
    if (
      typeof r.startTime !== "string" ||
      r.startTime.length === 0 ||
      CONTROL_CHAR_RE.test(r.startTime)
    ) {
      throw new CloudflaredStateError(
        `${recordPath}: startTime must be a non-empty single-line string`,
      );
    }
    const bytes = Buffer.byteLength(r.startTime, "utf8");
    if (bytes > CLOUDFLARED_STATE_MAX_START_TIME_LENGTH) {
      throw new CloudflaredStateError(
        `${recordPath}: startTime is too large (${bytes} bytes, limit ${CLOUDFLARED_STATE_MAX_START_TIME_LENGTH}); repair or remove ${filePath} after stopping any running connectors`,
      );
    }
    record.startTime = r.startTime;
  }
  // Optional — present from 0.6.2 onward. A non-boolean (or absent) value
  // reads as unmanaged so legacy state files keep validating.
  if (r.serviceManaged === true) record.serviceManaged = true;
  return record;
}

function assertWithinWriteLimit(state: CloudflaredState, path: string): void {
  const bytes = Buffer.byteLength(`${JSON.stringify(state, null, 2)}\n`, "utf8");
  if (bytes > CLOUDFLARED_STATE_MAX_WRITE_BYTES) {
    throw new CloudflaredStateError(
      `refusing to use ${path}: the saved state is too large (${bytes} bytes, limit ${CLOUDFLARED_STATE_MAX_WRITE_BYTES}); repair or remove ${path} after stopping any running connectors`,
    );
  }
}

function validate(raw: unknown, path: string): CloudflaredState {
  if (!raw || typeof raw !== "object") {
    throw new CloudflaredStateError(`${path}: root must be an object`);
  }
  const r = raw as Record<string, unknown>;
  // hub#567: an optional top-level `pendingHostname` (a typed-but-not-yet-routed
  // hostname). Non-string / empty values read as absent so older state files
  // keep validating; oversized or control-char strings are refused up front.
  let pendingHostname: string | undefined;
  if (typeof r.pendingHostname === "string" && r.pendingHostname.length > 0) {
    if (CONTROL_CHAR_RE.test(r.pendingHostname)) {
      throw new CloudflaredStateError(
        `${path}: pendingHostname must be a single-line string without control characters; repair or remove ${path} after stopping any running connectors`,
      );
    }
    const bytes = Buffer.byteLength(r.pendingHostname, "utf8");
    if (bytes > CLOUDFLARED_STATE_MAX_HOSTNAME_LENGTH) {
      throw new CloudflaredStateError(
        `${path}: pendingHostname is too large (${bytes} bytes, limit ${CLOUDFLARED_STATE_MAX_HOSTNAME_LENGTH}); repair or remove ${path} after stopping any running connectors`,
      );
    }
    pendingHostname = r.pendingHostname;
  }
  const withPending = (state: CloudflaredState): CloudflaredState =>
    pendingHostname ? { ...state, pendingHostname } : state;

  if (r.version === 1) {
    // v1 — single record at top level. Migrate by wrapping it under its
    // tunnelName. Disk isn't rewritten until the next write.
    const record = validateRecord(r, path, path);
    const state = withPending({ version: 2, tunnels: { [record.tunnelName]: record } });
    assertWithinWriteLimit(state, path);
    return state;
  }
  if (r.version !== 2) {
    throw new CloudflaredStateError(`${path}: unsupported version ${String(r.version)}`);
  }
  if (!r.tunnels || typeof r.tunnels !== "object") {
    throw new CloudflaredStateError(`${path}: tunnels must be an object`);
  }
  const entries = Object.entries(r.tunnels as Record<string, unknown>);
  const tunnels: Record<string, CloudflaredTunnelRecord> = {};
  for (const [key, val] of entries) {
    const record = validateRecord(val, `${path}.tunnels.${shortForLog(key)}`, path);
    if (record.tunnelName !== key) {
      throw new CloudflaredStateError(
        `${path}: tunnels.${shortForLog(key)}.tunnelName must equal its key (got "${record.tunnelName}")`,
      );
    }
    tunnels[key] = record;
  }
  const state = withPending({ version: 2, tunnels });
  assertWithinWriteLimit(state, path);
  return state;
}

export interface CloudflaredStateFsOpts {
  allowedRoot?: string;
}

export interface CloudflaredStateLockOpts extends CloudflaredStateFsOpts {
  timeoutMs?: number;
  pollMs?: number;
  createParent?: boolean;
}

export async function withCloudflaredStateLock<T>(
  path: string,
  fn: (lock: { assertHeld: () => void }) => T | Promise<T>,
  opts: CloudflaredStateLockOpts = {},
): Promise<T> {
  let fnThrew = false;
  let fnErr: unknown;
  try {
    return await withExclusiveLockNoFollow(
      `${path}.lock`,
      async (lock) => {
        try {
          return await fn(lock);
        } catch (err) {
          fnThrew = true;
          fnErr = err;
          throw err;
        }
      },
      opts,
    );
  } catch (err) {
    // An error from `fn` is not a lock problem; let it through unchanged.
    if (fnThrew && err === fnErr) throw err;
    throw new CloudflaredLockError(err instanceof Error ? err.message : String(err));
  }
}

export function sameTunnelRecord(
  a: CloudflaredTunnelRecord | undefined,
  b: CloudflaredTunnelRecord,
): boolean {
  return (
    a !== undefined &&
    a.pid === b.pid &&
    a.startTime === b.startTime &&
    a.tunnelUuid === b.tunnelUuid &&
    a.tunnelName === b.tunnelName &&
    a.hostname === b.hostname &&
    a.startedAt === b.startedAt &&
    a.configPath === b.configPath &&
    Boolean(a.serviceManaged) === Boolean(b.serviceManaged)
  );
}

function isMissingRegularPath(path: string): boolean {
  try {
    lstatSync(path);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
  }
}

export function readCloudflaredState(
  path: string = CLOUDFLARED_STATE_PATH,
  opts: CloudflaredStateFsOpts = {},
): CloudflaredState | undefined {
  const res = readRegularFileNoFollowResult(path, {
    maxBytes: CLOUDFLARED_STATE_MAX_READ_BYTES,
    ...(opts.allowedRoot !== undefined ? { allowedRoot: opts.allowedRoot } : {}),
  });
  if (!res.ok) {
    if (res.code === "ENOENT" || (res.code === "EOPENAT" && isMissingRegularPath(path))) {
      return undefined;
    }
    const repair =
      res.code === "EFBIG"
        ? `; file is too large — repair or remove ${path} after stopping any running connectors`
        : "";
    throw new CloudflaredStateError(
      `refusing to read ${path}: ${res.message} (${res.code})${repair}`,
    );
  }
  let raw: unknown;
  try {
    raw = JSON.parse(res.content);
  } catch (err) {
    throw new CloudflaredStateError(
      `failed to parse ${path}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return validate(raw, path);
}

/** The file's text; validates every field bound and refuses anything over the 256 KiB write limit. */
export function serializeCloudflaredState(state: CloudflaredState, path: string): string {
  const content = `${JSON.stringify(state, null, 2)}\n`;
  const bytes = Buffer.byteLength(content, "utf8");
  if (bytes > CLOUDFLARED_STATE_MAX_WRITE_BYTES) {
    throw new CloudflaredStateError(
      `refusing to update ${path}: the saved state would be too large (${bytes} bytes, limit ${CLOUDFLARED_STATE_MAX_WRITE_BYTES}); repair or remove ${path} after stopping any running connectors`,
    );
  }
  validate(JSON.parse(content), path);
  return content;
}

export function writeCloudflaredState(
  state: CloudflaredState,
  path: string = CLOUDFLARED_STATE_PATH,
  opts: CloudflaredStateFsOpts = {},
): void {
  writeFileAtomicNoFollow(
    path,
    serializeCloudflaredState(state, path),
    0o600,
    opts.allowedRoot !== undefined ? { allowedRoot: opts.allowedRoot } : {},
  );
}

export function clearCloudflaredState(
  path: string = CLOUDFLARED_STATE_PATH,
  opts: CloudflaredStateFsOpts = {},
): void {
  if (
    !unlinkNoFollow(path, { allowedRoot: opts.allowedRoot ?? dirname(path) }) &&
    !isMissingRegularPath(path)
  ) {
    throw new CloudflaredStateError(`could not remove ${path}`);
  }
}

/** Look up a tunnel record by name. */
export function findTunnelRecord(
  state: CloudflaredState | undefined,
  tunnelName: string,
): CloudflaredTunnelRecord | undefined {
  return state && Object.hasOwn(state.tunnels, tunnelName) ? state.tunnels[tunnelName] : undefined;
}

/** Pure: insert/replace the record in state under its tunnelName. */
export function withTunnelRecord(
  state: CloudflaredState | undefined,
  record: CloudflaredTunnelRecord,
): CloudflaredState {
  const tunnels = { ...(state?.tunnels ?? {}), [record.tunnelName]: record };
  // Preserve any pending hostname (hub#567); the caller clears it explicitly
  // via `clearPendingHostname` once routing fully succeeds.
  return state?.pendingHostname
    ? { version: 2, tunnels, pendingHostname: state.pendingHostname }
    : { version: 2, tunnels };
}

/**
 * Pure: set the pending (typed-but-not-routed) hostname on the state (hub#567).
 * Seeds an empty v2 state when none exists yet.
 */
export function withPendingHostname(
  state: CloudflaredState | undefined,
  hostname: string,
): CloudflaredState {
  return { version: 2, tunnels: state?.tunnels ?? {}, pendingHostname: hostname };
}

/**
 * Pure: drop the pending hostname (hub#567). Returns undefined when the result
 * would carry no tunnels either, so the caller can `clearCloudflaredState`
 * rather than write an empty file.
 */
export function withoutPendingHostname(
  state: CloudflaredState | undefined,
): CloudflaredState | undefined {
  if (!state) return undefined;
  if (Object.keys(state.tunnels).length === 0) return undefined;
  return { version: 2, tunnels: state.tunnels };
}

/**
 * Read the pending hostname from the on-disk state (hub#567). Returns undefined
 * when there's no state file or no pending hostname. Swallows read/parse errors
 * (a corrupt state file must not abort the prompt — we just don't pre-fill).
 */
export function readPendingHostname(path: string = CLOUDFLARED_STATE_PATH): string | undefined {
  try {
    return readCloudflaredState(path)?.pendingHostname;
  } catch {
    return undefined;
  }
}

/**
 * Persist a typed-but-not-yet-routed hostname (hub#567), preserving existing
 * tunnel records. Best-effort: a write failure must not abort the expose flow.
 */
export function writePendingHostname(
  hostname: string,
  path: string = CLOUDFLARED_STATE_PATH,
): void {
  try {
    const state = readCloudflaredState(path);
    writeCloudflaredState(withPendingHostname(state, hostname), path);
  } catch {
    // Non-fatal — persistence is a convenience, not a correctness requirement.
  }
}

/**
 * Clear the pending hostname once routing succeeds (hub#567). If no tunnel
 * records remain, removes the state file entirely. Best-effort.
 */
export function clearPendingHostname(path: string = CLOUDFLARED_STATE_PATH): void {
  try {
    const state = readCloudflaredState(path);
    if (!state?.pendingHostname) return;
    const next = withoutPendingHostname(state);
    if (next) writeCloudflaredState(next, path);
    else clearCloudflaredState(path);
  } catch {
    // Non-fatal.
  }
}

/**
 * Pure: drop the named tunnel from state. Returns undefined when NO tunnels AND
 * no pending hostname remain, so callers can `clearCloudflaredState` instead of
 * writing an empty file. A pending hostname (hub#567) is carried forward — both
 * when other tunnels survive and when it's the only thing left — so removing a
 * tunnel never discards a typed-but-not-routed hostname awaiting retry.
 */
export function withoutTunnelRecord(
  state: CloudflaredState | undefined,
  tunnelName: string,
): CloudflaredState | undefined {
  if (!state) return undefined;
  const { [tunnelName]: _dropped, ...rest } = state.tunnels;
  if (Object.keys(rest).length === 0 && !state.pendingHostname) return undefined;
  return state.pendingHostname
    ? { version: 2, tunnels: rest, pendingHostname: state.pendingHostname }
    : { version: 2, tunnels: rest };
}

/** All tunnel records, in name-sorted order so output is deterministic. */
export function listTunnelRecords(state: CloudflaredState | undefined): CloudflaredTunnelRecord[] {
  if (!state) return [];
  return Object.keys(state.tunnels)
    .sort()
    .map((k) => state.tunnels[k]) as CloudflaredTunnelRecord[];
}
