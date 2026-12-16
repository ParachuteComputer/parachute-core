/**
 * Portable JSON response and request-body parsing helpers for the REST layer
 * (moved from `packages/vault/src/routes.ts` in T-700 Pass 2 K-1a).
 *
 * Pure Web APIs only (`Response.json`, `TextDecoder`, `ReadableStream`) — zero
 * Node/Bun imports or globals so the same helpers run on both Bun (box) and
 * Cloudflare `workerd`.
 */

import type { QueryWarning } from "../query-warnings.js";
import { DOCS_ORIGIN, withRestErrorDocs, type DocsContext } from "../docs-tool.js";
import { PARACHUTE_VERSION } from "../version.js";

/**
 * Where REST error `docs` links point. A door registers its own (the box: `boxDocs()`, which honours
 * PARACHUTE_DOCS_URL and the config's `docs.base_url`, `off` included), so REST errors, MCP refusals and the
 * `GET /api` brief name the same pages. Unregistered: parachute.computer for this version.
 */
let restDocs: () => DocsContext | null = () => ({ origin: DOCS_ORIGIN, version: PARACHUTE_VERSION });

export function setRestDocs(resolve: () => DocsContext | null): void {
  restDocs = resolve;
}

/** The docs context REST errors use (see {@link setRestDocs}). */
export function currentRestDocs(): DocsContext | null {
  return restDocs();
}

/** A JSON answer; an error (status >= 400) with an `error_type` also carries `docs`, the page with its fix. */
export function json(data: unknown, status = 200): Response {
  const payload = status >= 400 ? withRestErrorDocs(data, restDocs()) : data;
  return Response.json(payload, { status });
}

/**
 * Merge additional `QueryWarning`s into an existing `Response`'s `X-Parachute-Warnings` header
 * (creating the header when absent, preserving any existing warnings when present).
 * Returns `res` untouched when `warnings` is empty.
 */
export function appendWarningsHeader(res: Response, warnings: readonly QueryWarning[]): Response {
  if (warnings.length === 0) return res;
  let existing: unknown[] = [];
  const raw = res.headers.get("X-Parachute-Warnings");
  if (raw) {
    try {
      const parsed = JSON.parse(decodeURIComponent(raw));
      if (Array.isArray(parsed)) existing = parsed;
    } catch {
      // Malformed header — replace cleanly rather than dropping new warnings.
    }
  }
  const merged = [...existing, ...warnings];
  const encoded = encodeURIComponent(JSON.stringify(merged));
  try {
    res.headers.set("X-Parachute-Warnings", encoded);
    return res;
  } catch {
    const headers = new Headers(res.headers);
    headers.set("X-Parachute-Warnings", encoded);
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  }
}


/**
 * `json(...)` plus the `X-Parachute-Warnings` response header (vault#550) —
 * `encodeURIComponent(JSON.stringify(warnings))`, set only when `warnings`
 * is non-empty. Percent-encoded because HTTP header VALUES are
 * Latin1/ASCII-only (the Fetch spec's ByteString requirement) while warning
 * `message` text uses this codebase's normal house style (em dashes,
 * curly-free but occasionally non-ASCII punctuation) — a raw
 * `JSON.stringify` throws `TypeError: invalid header value` the first time
 * a message isn't 7-bit-clean. Decode with `decodeURIComponent` then
 * `JSON.parse`. Exists so bare-array responses (`GET /notes` without a
 * cursor) can carry warnings WITHOUT changing their wire shape — a code
 * consumer doing `for (const note of await res.json())` keeps working
 * unmodified, while a consumer that cares can read the header. Envelope
 * shapes (`{notes, next_cursor}`, `{nodes, edges}`) get the header too for
 * uniform discoverability; callers that want warnings INLINE in an
 * envelope should also spread them into the response body before calling
 * this (see the cursor-envelope call sites in `handleNotesInner`).
 */
export function jsonWithWarnings(data: unknown, warnings: QueryWarning[], status = 200): Response {
  const res = json(data, status);
  if (warnings.length > 0) {
    res.headers.set("X-Parachute-Warnings", encodeURIComponent(JSON.stringify(warnings)));
  }
  return res;
}

/**
 * Sane upper bound on a mutating-route JSON request body (LB7c). Without
 * this, a giant field (most commonly a note's `content`) sails straight
 * through `req.json()` and into wikilink parsing + the store write with no
 * gate at all — reproduced at 50MB `content` -> 201 Created, RSS 92MB ->
 * 663MB (memory-DoS via a single request). 10MB is generous for
 * hand-authored or transcribed note content (multiple hours of dense
 * transcript) while bounding the failure mode. Mirrors `/upload`'s
 * `MAX_UPLOAD_BYTES` file-size gate for the JSON-body transport.
 */
export const MAX_JSON_BODY_BYTES = 10 * 1024 * 1024;

export function payloadTooLargeResponse(bytes: number): Response {
  return json(
    {
      error: `Request body too large (${(bytes / 1024 / 1024).toFixed(1)}MB). Max: ${Math.round(MAX_JSON_BODY_BYTES / 1024 / 1024)}MB`,
      error_type: "payload_too_large",
      limit: MAX_JSON_BODY_BYTES,
      got: bytes,
    },
    413,
  );
}

/**
 * Single choke point for every mutating route that reads a JSON request
 * body (LB7 — door asymmetry fix). Three failure modes, all returning a
 * clean 400/413 instead of falling through to server.ts's generic
 * `{ error: "Internal server error" }` 500-with-no-`error_type` (LB7a), or
 * silently succeeding on a wrong-shape body (LB7b — `null` used to throw a
 * TypeError deep in the handler; `42`/`[]` used to sail through property
 * access as `undefined` and create a blank note/no-op update):
 *
 *   1. **Oversize** — `Content-Length` over {@link MAX_JSON_BODY_BYTES}
 *      rejects BEFORE reading the body (the cheap fast path). Otherwise the
 *      body stream is read chunk-by-chunk with a byte counter and cancelled as
 *      soon as accumulated bytes exceed {@link MAX_JSON_BODY_BYTES}, so a
 *      body read through this helper with an absent, chunked, or forged
 *      `Content-Length` is never buffered past the cap (T-700 Pass 2 K-2).
 *      Routes that read the body themselves (`req.text()`/`req.json()`)
 *      are not covered.
 *   2. **Malformed JSON** — `JSON.parse` throws (or the body is empty /
 *      unreadable); caught here rather than propagating to the top-level
 *      handler.
 *   3. **Wrong shape** — valid JSON, but not a plain object (`null`, an
 *      array, or a bare primitive). Gated by `requireObject` (default
 *      `true`); every current caller wants this — the parameter exists so a
 *      future non-object-bodied route doesn't have to bypass the helper
 *      entirely to opt out.
 *
 * Callers: check `.ok` and return `.response` on failure; `.body` is the
 * parsed JSON value (still `any` — this validates SHAPE, not the specific
 * fields a given route requires, which callers keep checking themselves).
 */
export async function parseJsonBody(
  req: Request,
  opts?: { requireObject?: boolean },
): Promise<{ ok: true; body: any } | { ok: false; response: Response }> {
  return parseJsonBodyInternal(req, { requireObject: opts?.requireObject ?? true, allowEmpty: false });
}

/**
 * Same bounded-stream JSON parser as {@link parseJsonBody}, except an absent or
 * empty/whitespace-only body resolves to `{ ok: true, body: {} }` instead of
 * `400 invalid_json`. Used by endpoints whose JSON body is optional (such as
 * `POST /notes/:id/retry-transcription`, where callers may POST with no body,
 * `{}` or `{ attachment_id }`). Malformed JSON, non-object JSON, and oversize
 * bodies still return the standard 400/413 refusals.
 */
export async function parseOptionalJsonBody(
  req: Request,
  opts?: { requireObject?: boolean },
): Promise<{ ok: true; body: any } | { ok: false; response: Response }> {
  return parseJsonBodyInternal(req, { requireObject: opts?.requireObject ?? true, allowEmpty: true });
}

async function parseJsonBodyInternal(
  req: Request,
  opts: { requireObject: boolean; allowEmpty: boolean },
): Promise<{ ok: true; body: any } | { ok: false; response: Response }> {
  const contentLengthHeader = req.headers.get("content-length");
  if (contentLengthHeader) {
    const declaredBytes = Number(contentLengthHeader);
    if (Number.isFinite(declaredBytes) && declaredBytes > MAX_JSON_BODY_BYTES) {
      return { ok: false, response: payloadTooLargeResponse(declaredBytes) };
    }
  }

  if (!req.body) {
    if (opts.allowEmpty) return { ok: true, body: {} };
    return { ok: false, response: json({ error: "Invalid JSON body", error_type: "invalid_json" }, 400) };
  }

  const reader = (() => {
    try {
      return req.body.getReader();
    } catch {
      return null;
    }
  })();
  if (!reader) {
    return { ok: false, response: json({ error: "Invalid JSON body", error_type: "invalid_json" }, 400) };
  }

  const decoder = new TextDecoder();
  let text = "";
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      totalBytes += value.byteLength;
      if (totalBytes > MAX_JSON_BODY_BYTES) {
        await reader.cancel().catch(() => {});
        return { ok: false, response: payloadTooLargeResponse(totalBytes) };
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
  } catch {
    await reader.cancel().catch(() => {});
    return { ok: false, response: json({ error: "Invalid JSON body", error_type: "invalid_json" }, 400) };
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Lock may already be released after cancellation.
    }
  }

  if (opts.allowEmpty && text.trim() === "") {
    return { ok: true, body: {} };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, response: json({ error: "Invalid JSON body", error_type: "invalid_json" }, 400) };
  }

  if (opts.requireObject && (parsed === null || typeof parsed !== "object" || Array.isArray(parsed))) {
    // The body PARSED as JSON but is the wrong SHAPE (a primitive/array/null,
    // not an object) — a `invalid_request` per the taxonomy (parallel to
    // `/tags/merge`'s `sources`/`target` shape errors). `invalid_json` is
    // reserved for a genuine parse failure (the branch above).
    return {
      ok: false,
      response: json(
        {
          error: "Request body must be a JSON object",
          error_type: "invalid_request",
          hint: `expected a JSON object body — got ${parsed === null ? "null" : Array.isArray(parsed) ? "an array" : typeof parsed}`,
        },
        400,
      ),
    };
  }

  return { ok: true, body: parsed };
}
