/**
 * Portable, transport-agnostic live-subscription query parser, close codes,
 * snapshot chunk framing, first-message auth parser, and re-auth scope checks
 * (T-700 Pass 2 PR K-4).
 *
 * Pure Web-standard APIs + `core/src/` imports only — zero Node/Bun built-ins
 * so both the self-hosted box (Bun) and Parachute Cloud (Cloudflare Workers /
 * Durable Objects) speak one byte-identical live subscription protocol.
 */

import type { Note, NoteIndex, QueryOpts } from "../types.js";
import { unsupportedSubscriptionReason } from "../live-match.js";
import { json } from "../rest/json.js";
import { parseNotesQueryOpts } from "../rest/parse.js";

/** Per-vault concurrent WS-subscription cap. Enforced at upgrade — over it → 503. */
export const MAX_WS_SUBSCRIPTIONS = 100;

/** A pending (accepted-but-unauthed) socket must send `{type:"auth"}` within this window or close 4408. */
export const WS_AUTH_DEADLINE_MS = 10_000;

/** How often an open socket's token is checked again through the full auth seam (T-700 B2). */
export const WS_REVALIDATE_MS = 10_000;

/** Conservative per-frame byte budget for chunked snapshots — well under the ~1 MiB WS ceiling. */
export const SNAPSHOT_CHUNK_BYTES = 512 * 1024;

/** Secondary snapshot-chunk bound (note count) so many tiny notes still split. */
export const SNAPSHOT_CHUNK_MAX_NOTES = 200;

/**
 * Full-snapshot ceiling (T-700 Pass 2 PR K-4): a `snapshot=full` subscription
 * stops after at most this many matching records and marks its final snapshot
 * frame `{ ..., done: true, truncated: true }` so neither a Box nor a Cloud
 * Durable Object ever OOMs on a huge vault.
 */
export const MAX_FULL_SNAPSHOT_RECORDS = 5_000;

/** Application close codes (3000–4999 app-defined range), surfaced to browser JS identically across doors. */
export const WS_CLOSE = {
  /** Malformed frame / protocol violation / non-auth first message. */
  PROTOCOL: 4400,
  /** Auth failed, token expired, or revoked. */
  UNAUTHORIZED: 4401,
  /** Scope mismatch, or a re-auth that would WIDEN scope or change tag-scope/skills-pin. */
  FORBIDDEN: 4403,
  /** Accepted socket never authed within {@link WS_AUTH_DEADLINE_MS}. */
  AUTH_TIMEOUT: 4408,
  /** The token couldn't be checked right now (the hub's keys or revocation list unreachable): reconnect and retry. */
  UNAVAILABLE: 4503,
} as const;

export type SnapshotMode = "full" | "none";

export interface ValidatedSubscribeQuery {
  queryOpts: QueryOpts;
  includeContent: boolean;
  snapshotNone: boolean;
  snapshotMode: SnapshotMode;
}

/**
 * Validate a subscribe query for the live WS path. Rejects `search` / `near` /
 * `cursor` / `has_links` / date filters with `400 UNSUPPORTED_SUBSCRIPTION_QUERY`,
 * and rejects unknown `snapshot` values with `400 INVALID_QUERY` (`field: "snapshot"`).
 *
 * `include_content` (and its record-door alias `include_body`): defaults to
 * `true` (full notes) for back-compat; passing `false` or `0` opts into the
 * lean `NoteIndex` projection on both snapshot and live upserts.
 */
export function validateWsSubscribeQuery(
  url: URL,
): { error: Response } | ValidatedSubscribeQuery {
  if (url.searchParams.get("search")) {
    return {
      error: json(
        {
          error:
            "search (full-text) is not supported for live subscriptions — FTS can't be evaluated against a single changed note. Drop `search` or poll GET /notes?search=.",
          code: "UNSUPPORTED_SUBSCRIPTION_QUERY",
        },
        400,
      ),
    };
  }
  if (url.searchParams.get("near[note_id]")) {
    return {
      error: json(
        {
          error:
            "near (graph neighborhood) is not supported for live subscriptions — BFS can't be evaluated against a single changed note. Drop `near` or poll GET /notes?near[note_id]=.",
          code: "UNSUPPORTED_SUBSCRIPTION_QUERY",
        },
        400,
      ),
    };
  }

  const parsed = parseNotesQueryOpts(url);
  if (parsed.error) return { error: parsed.error };
  const queryOpts = parsed.queryOpts!;

  const unsupported = unsupportedSubscriptionReason(queryOpts);
  if (unsupported) {
    return { error: json({ error: unsupported, code: "UNSUPPORTED_SUBSCRIPTION_QUERY" }, 400) };
  }

  // Default TRUE (full) — the live protocol has always shipped full notes;
  // a subscriber opts into the lean shape with `include_content=false` (or `include_body=false`).
  const rawIncludeContent =
    url.searchParams.get("include_content") ?? url.searchParams.get("include_body");
  const includeContent =
    rawIncludeContent === null ? true : rawIncludeContent === "true" || rawIncludeContent === "1";

  // `snapshot` (T-700 F11): omitted or `full` sends the snapshot; `none` sends
  // no snapshot, only changes after subscribe. Anything else is refused so a
  // typo can't silently mean "full".
  const rawSnapshot = url.searchParams.get("snapshot");
  if (rawSnapshot !== null && rawSnapshot !== "full" && rawSnapshot !== "none") {
    return {
      error: json(
        {
          error: `\`snapshot\` must be "full" or "none", got ${JSON.stringify(rawSnapshot)}`,
          error_type: "invalid_query",
          code: "INVALID_QUERY",
          field: "snapshot",
          got: rawSnapshot,
          hint: "pass snapshot=none to skip the snapshot, or omit it (snapshot=full) for the snapshot first",
        },
        400,
      ),
    };
  }
  const snapshotMode: SnapshotMode = rawSnapshot === "none" ? "none" : "full";
  return {
    queryOpts,
    includeContent,
    snapshotNone: snapshotMode === "none",
    snapshotMode,
  };
}

/** Alias for {@link validateWsSubscribeQuery}. */
export const parseSubscribeQuery = validateWsSubscribeQuery;

/** 503 body for the per-vault WS-subscription cap. */
export function subscriptionCapResponse(): Response {
  return json(
    {
      error:
        "subscription cap reached for this vault — too many concurrent live subscriptions. Retry shortly or close idle streams.",
      code: "SUBSCRIPTION_CAP_REACHED",
    },
    503,
  );
}

/** Reconstruct a URL carrying `q` (the raw stored query string incl. leading `?`). */
export function urlFromQuery(q: string): URL {
  const u = new URL("https://ws.local/vault/_/api/subscribe");
  u.search = q ?? "";
  return u;
}

export interface BuildSnapshotFramesOptions {
  /**
   * Maximum records to include in a full snapshot. Defaults to
   * {@link MAX_FULL_SNAPSHOT_RECORDS} (5,000). When `notes.length > maxRecords`,
   * framing stops at `maxRecords` and marks the final frame `truncated: true`.
   */
  maxRecords?: number;
  /**
   * Explicitly mark the final frame `{ ..., done: true, truncated: true }` when
   * the caller already detected truncation at query time (e.g. queried `limit + 1`).
   */
  truncated?: boolean;
}

/**
 * Frame a snapshot into one or more `{type:"snapshot", notes, done}` messages,
 * each under the WS message ceiling. ALWAYS emits at least one frame (an empty
 * set → a single `done:true` frame).
 *
 * Enforces {@link MAX_FULL_SNAPSHOT_RECORDS} (or `opts.maxRecords`): when the
 * snapshot exceeds the ceiling (or `opts.truncated` is true), framing stops at
 * the cap and the final frame carries `truncated: true` alongside `done: true`.
 * When not truncated, `truncated` is omitted so non-truncated frames remain
 * byte-identical to the established contract.
 */
export function buildSnapshotFrames(
  notes: Array<Note | NoteIndex>,
  opts: BuildSnapshotFramesOptions = {},
): string[] {
  const maxRecords = Math.max(0, opts.maxRecords ?? MAX_FULL_SNAPSHOT_RECORDS);
  const cappedByLength = notes.length > maxRecords;
  const slice = cappedByLength ? notes.slice(0, maxRecords) : notes;
  const truncated = Boolean(opts.truncated || cappedByLength);

  const frames: string[] = [];
  const enc = new TextEncoder();
  let batch: Array<Note | NoteIndex> = [];
  let batchBytes = 0;
  for (const note of slice) {
    const noteBytes = enc.encode(JSON.stringify(note)).byteLength + 1; // +1 ~ comma
    if (
      batch.length > 0 &&
      (batchBytes + noteBytes > SNAPSHOT_CHUNK_BYTES || batch.length >= SNAPSHOT_CHUNK_MAX_NOTES)
    ) {
      frames.push(JSON.stringify({ type: "snapshot", notes: batch, done: false }));
      batch = [];
      batchBytes = 0;
    }
    batch.push(note);
    batchBytes += noteBytes;
  }
  frames.push(
    JSON.stringify(
      truncated
        ? { type: "snapshot", notes: batch, done: true, truncated: true }
        : { type: "snapshot", notes: batch, done: true },
    ),
  );
  return frames;
}

/**
 * The one frame a `snapshot=none` subscription gets in place of the snapshot:
 * `{type:"snapshot", mode:"none", notes:[], done:true}`, sent once the
 * subscription is live.
 */
export const SNAPSHOT_NONE_FRAME = JSON.stringify({
  type: "snapshot",
  mode: "none",
  notes: [],
  done: true,
});

/** A parsed client message (auth / re-auth / other / malformed). */
export type ParsedClientMessage =
  | { kind: "auth"; token: string }
  | { kind: "other"; type: string | undefined }
  | { kind: "malformed" };

/** Parse a client WS message (literal `ping` is handled before this). */
export function parseClientMessage(message: string | ArrayBuffer | Uint8Array): ParsedClientMessage {
  let text: string;
  if (typeof message === "string") text = message;
  else {
    try {
      text = new TextDecoder().decode(message);
    } catch {
      return { kind: "malformed" };
    }
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { kind: "malformed" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { kind: "malformed" };
  const obj = parsed as Record<string, unknown>;
  if (obj.type === "auth") {
    if (typeof obj.token !== "string" || obj.token.length === 0) return { kind: "malformed" };
    return { kind: "auth", token: obj.token };
  }
  return { kind: "other", type: typeof obj.type === "string" ? obj.type : undefined };
}

type LiveVaultVerb = "read" | "write" | "admin";
const VERB_RANK: Record<LiveVaultVerb, number> = { read: 0, write: 1, admin: 2 };

function decomposeVaultScope(scope: string): { vault: string | null; verb: LiveVaultVerb } | null {
  const parts = scope.split(":");
  if (parts.length === 2 && parts[0] === "vault") {
    const v = parts[1];
    if (v === "read" || v === "write" || v === "admin") return { vault: null, verb: v };
  }
  if (parts.length === 3 && parts[0] === "vault" && parts[1]!.length > 0) {
    const v = parts[2];
    if (v === "read" || v === "write" || v === "admin") return { vault: parts[1]!, verb: v };
  }
  return null;
}

/**
 * The highest verb a scope set grants for `vaultName` (0/1/2, or -1 for none).
 * Re-auth on an open socket may narrow-or-equal the granted verb, never widen (→ 4403).
 */
export function vaultVerbRank(scopes: readonly string[], vaultName: string): number {
  let best = -1;
  for (const s of scopes) {
    const d = decomposeVaultScope(s);
    if (!d) continue;
    if (d.vault !== null && d.vault !== vaultName) continue;
    const r = VERB_RANK[d.verb];
    if (r > best) best = r;
  }
  return best;
}

/**
 * True iff two tag-scope allowlists (`scoped_tags`) are the SAME restriction —
 * both unscoped (`null`), or the same set of root tags (order/dupe-insensitive).
 */
export function sameTagScope(a: string[] | null, b: string[] | null): boolean {
  if (a === null && b === null) return true;
  if (a === null || b === null) return false;
  const sa = [...new Set(a)].sort();
  const sb = [...new Set(b)].sort();
  return sa.length === sb.length && sa.every((v, i) => v === sb[i]);
}
