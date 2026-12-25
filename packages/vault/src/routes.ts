/**
 * REST API route handlers for the multi-vault server.
 *
 * The five core REST handler groups (`handleNotes`, `handleTags`, `handleFindPath`,
 * `handleVault`, and `records-rest.ts`) live in `packages/vault/core/src/rest/`
 * (T-700 Pass 2 K-1b) and are wrapped here through `createBoxDoorHost` so all
 * existing box callers and tests keep their exact exported signatures.
 *
 * Host-side routes (`handleUnresolvedWikilinks`, `handleDoctor`, `handleViewNote`,
 * `handleRetryTranscription`, `handleStorage`, `handleDeletedNotes`,
 * `handleWriters`, `handleSkills`, `handleHistoryCompact`) remain here until
 * Phase 3.
 */

import { join, extname } from "path";
import { existsSync, mkdirSync, statSync, writeFileSync } from "fs";
import type { Attachment, Note, Store } from "../core/src/types.ts";
import type { DiarizeHint } from "../core/src/transcription/provider.ts";
import {
  isDerivedAttachment,
  type ValidatedTranscriptWriteback,
} from "../core/src/transcription/segments.ts";
import {
  listUnresolvedWikilinks,
  listZeroVisibleAmbiguousAsUnresolved,
  listResolvedToInvisibleAsUnresolved,
  readRows,
} from "../core/src/wikilinks.ts";
import { linkTextKey, WIKILINK_RELATIONSHIP } from "../core/src/link-schema.ts";
import { onlyEscaped } from "../core/src/link-rewrites.ts";
import { getNote } from "../core/src/notes.ts";
import {
  BLOCKED_ATTACHMENT_EXTENSIONS,
  ATTACHMENT_MIME_TYPES,
  sanitizeOriginalName,
} from "../core/src/attachment/policy.ts";
import { hasAppletType, isSkillTags, skillTypeNames, type SkillAuthority } from "../core/src/skills.ts";
import { buildSkillsSnapshot, SKILLS_PIN_NONE } from "../core/src/skills-rev.ts";
import {
  NO_TAG_SCOPE,
  NO_WRITE_CTX,
  type RetryTranscriptionOptions,
  type TagScopeCtx,
  type WriteCtx,
} from "../core/src/rest/host.ts";
import {
  json,
  jsonWithWarnings,
  MAX_JSON_BODY_BYTES,
  payloadTooLargeResponse,
  parseJsonBody,
} from "../core/src/rest/json.ts";
import { parseExpandParam, parseNotesQueryOpts } from "../core/src/rest/parse.ts";
import {
  ambiguityVisibilityFor,
  ambiguousPathResponse,
  conflictResponse,
  noteIdIsSkill,
  resolveNote,
  skillsAreHidden,
  skillsWithheldResponse,
} from "../core/src/rest/helpers.ts";
import { handleNotes as handleNotesCore } from "../core/src/rest/notes.ts";
import { handleTags as handleTagsCore, TYPES_SPACE_REQUESTS } from "../core/src/rest/tags.ts";
import { handleFindPath as handleFindPathCore } from "../core/src/rest/find-path.ts";
import { handleAppletCheck as handleAppletCheckCore } from "../core/src/rest/applets.ts";
import { handleVault as handleVaultCore, descriptionNeedsAdmin } from "../core/src/rest/vault.ts";
import type { AuthResult } from "./auth.ts";
import { assetsDir } from "./config.ts";
import { confineAssetPath } from "./asset-paths.ts";
import { invalidateUsageCache } from "./usage.ts";
import type { TranscriptionCapability } from "./transcription/capability.ts";
import type { EmbeddingCapability } from "./embedding/capability.ts";
import {
  doctorScopeWithSkillsPin,
  noteVisibleWithSkillsPin,
  tagScopedVaultWideForbidden,
} from "./tag-scope.ts";
import { createBoxDoorHost, type VaultConfigLike } from "./box-door-host.ts";
import { applyTranscriptWriteback, markersFor } from "./transcript-segments.ts";
import { transcriptPathFor } from "./transcript-note.ts";
import { NoRoomToTidyError, tidyVault, VaultBusyError } from "./tidy.ts";
import { getVaultNameForStore } from "./vault-store.ts";
import { escapeHtml, renderMarkdown, type WikilinkHref } from "./view-markdown.ts";

// Re-export portable REST primitives and helpers moved to `core/src/rest/`
// (T-700 Pass 2 K-1a / K-1b) so existing box callers and tests stay untouched.
export {
  NO_TAG_SCOPE,
  NO_WRITE_CTX,
  type TagScopeCtx,
  type WriteCtx,
  json,
  jsonWithWarnings,
  MAX_JSON_BODY_BYTES,
  payloadTooLargeResponse,
  parseJsonBody,
  parseExpandParam,
  parseNotesQueryOpts,
  ambiguityVisibilityFor,
  TYPES_SPACE_REQUESTS,
  descriptionNeedsAdmin,
};

// Re-export `assetsDir` (now defined in config.ts) so the existing callers
// that import it from this module — mirror-deps, mirror-routes, server,
// triggers, cli — keep working unchanged.
export { assetsDir };

// HEAD and validators for one record: core/src/http-validators.ts (one copy with the cloud door).
export { headOf, withValidators } from "../core/src/http-validators.ts";

// ---------------------------------------------------------------------------
// Core REST handlers — thin box wrappers delegating via createBoxDoorHost
// ---------------------------------------------------------------------------

export async function handleNotes(
  req: Request,
  store: Store,
  subpath: string,
  vault?: string,
  tagScope: TagScopeCtx = NO_TAG_SCOPE,
  writeCtx: WriteCtx = NO_WRITE_CTX,
): Promise<Response> {
  const host = createBoxDoorHost(store, {
    vault,
    retryTranscription: handleRetryTranscription,
    writeTranscript: handleWriteTranscript,
  });
  return handleNotesCore(req, subpath, { store, host, tagScope, writeCtx });
}

export async function handleTags(
  req: Request,
  store: Store,
  subpath = "",
  tagScope: TagScopeCtx = NO_TAG_SCOPE,
  writeCtx: WriteCtx = NO_WRITE_CTX,
): Promise<Response> {
  const host = createBoxDoorHost(store);
  return handleTagsCore(req, subpath, { store, host, tagScope, writeCtx });
}

export async function handleFindPath(
  req: Request,
  store: Store,
  tagScope: TagScopeCtx = NO_TAG_SCOPE,
): Promise<Response> {
  return handleFindPathCore(req, { store, tagScope });
}

/** `POST /api/applets/check` (T-721): an applet checked as the app would run it; read-only. */
export async function handleAppletCheck(
  req: Request,
  store: Store,
  tagScope: TagScopeCtx = NO_TAG_SCOPE,
): Promise<Response> {
  return handleAppletCheckCore(req, { store, tagScope });
}

export async function handleVault(
  req: Request,
  store: Store,
  vaultConfig: VaultConfigLike,
  persist?: () => void,
  resolveCapability?: () => Promise<TranscriptionCapability>,
  tagScope: TagScopeCtx = NO_TAG_SCOPE,
  resolveEmbeddingCap?: () => Promise<EmbeddingCapability>,
  descriptionForbidden: ((what?: string) => Response) | null = (what) =>
    descriptionNeedsAdmin(vaultConfig.name, [], what),
  lastExport: { last_export_at: string | null; last_export_by: string | null } | null = null,
  who: { member?: boolean; grant?: string | null } = {},
): Promise<Response> {
  const host = createBoxDoorHost(store, {
    vault: vaultConfig.name,
    vaultConfig,
    persist,
    resolveCapability,
    resolveEmbeddingCap,
    lastExport,
  });
  return handleVaultCore(req, { store, host, tagScope, writeCtx: NO_WRITE_CTX }, { descriptionForbidden, grantId: who.grant ?? null });
}

// ---------------------------------------------------------------------------
// Unresolved wikilinks — REST-only (admin/maintenance)
// ---------------------------------------------------------------------------

export function handleUnresolvedWikilinks(
  req: Request,
  store: Store,
  tagScope: TagScopeCtx = NO_TAG_SCOPE,
): Response {
  const url = new URL(req.url);
  const limitStr = url.searchParams.get("limit");
  const limit = limitStr ? parseInt(limitStr, 10) : 50;
  const db = store.db;
  const narrow = tagScope.raw !== null || Boolean(tagScope.skillsPin);
  const result = listUnresolvedWikilinks(db, limit, { narrow });

  // Unscoped and unpinned token → return as-is (unchanged behavior).
  if (!narrow) return Response.json(result);

  // Tag-scope confidentiality (security review): each unresolved row carries
  // a `source_id` (+ `source_path`) plus the raw `target_path` wikilink
  // string. For a tag-scoped token, surface ONLY rows whose SOURCE note is
  // within the token's tag scope — otherwise we'd leak out-of-scope note IDs
  // and the wikilink target strings those notes contain. Filter the page and
  // recompute `count` from the filtered set so the aggregate total of
  // out-of-scope rows doesn't leak either. (T-641 K2: a skills_pin's withheld
  // skills count as out of scope too.)
  const inScope = (row: { source_id: string }): boolean => {
    const note = getNote(db, row.source_id);
    return note !== null && noteVisibleWithSkillsPin(db, note, tagScope.allowed, tagScope.raw, tagScope.skillsPin);
  };
  const filtered = result.unresolved.filter(inScope);

  // vault#239: a reference whose only candidates are OUT OF SCOPE is broken
  // in this reader's sub-vault, but its row stays `ambiguous`
  // until the last of those candidates is deleted. Reporting it only after
  // that deletion makes this listing a timing oracle for a cross-scope naming
  // collision — the same one `getAmbiguousLinksForNotes` narrows away on the
  // note surfaces. Fold those rows in so the answer is stable across the
  // delete. Deduped against the base listing by (source, relationship,
  // target); the two tables are disjoint by construction, so this only
  // guards against a stale row.
  const seen = new Set(filtered.map((r) => `${r.source_id}\u0000${r.relationship}\u0000${r.target_path.toLowerCase()}`));
  const visible = ambiguityVisibilityFor(db, tagScope)!;
  const collapsed = [
    ...listZeroVisibleAmbiguousAsUnresolved(db, visible, limit),
    ...listResolvedToInvisibleAsUnresolved(db, visible, limit),
  ].filter((row) => {
    const key = `${row.source_id}\u0000${row.relationship}\u0000${row.target_path.toLowerCase()}`;
    if (!inScope(row) || seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  const merged = [...filtered, ...collapsed].slice(0, limit);
  return Response.json({ unresolved: merged, count: merged.length });
}

// ---------------------------------------------------------------------------
// Doctor — GET /api/doctor (vault#552, admin-gated in routing.ts)
// ---------------------------------------------------------------------------

/**
 * `GET /vault/{name}/api/doctor` — read-only taxonomy/metadata integrity
 * scan. Method + `vault:admin` scope are already enforced by the caller
 * (`src/routing.ts`, dispatched before the generic read/write gate — same
 * shape as `/api/triggers`); this handler just runs the scan with the
 * caller's tag-scope allowlist. See `core/src/doctor.ts` for the finding
 * catalog.
 */
export async function handleDoctor(
  req: Request,
  store: Store,
  tagScope: TagScopeCtx = NO_TAG_SCOPE,
  opts: { assets?: boolean } = {},
): Promise<Response> {
  const q = new URL(req.url).searchParams;
  if (q.has("deep") && !["true", "false"].includes(q.get("deep")!)) return json({ error: "deep must be true or false" }, 400);
  const deep = q.get("deep") === "true";
  // A skills pin reads no history (TagScopeCtx.noHistory), so it gets no history audit either.
  if (deep && (tagScope.allowed !== null || Boolean(tagScope.skillsPin))) return json({ error: "deep history audit requires an unrestricted session" }, 403);
  const after = q.get("history_after") ?? undefined;
  const maxBlobs = q.has("history_max_blobs") ? Number(q.get("history_max_blobs")) : undefined;
  const budgetMs = q.has("history_budget_ms") ? Number(q.get("history_budget_ms")) : undefined;
  if ((after !== undefined && !/^[a-f0-9]{64}$/.test(after)) ||
      (maxBlobs !== undefined && (!Number.isInteger(maxBlobs) || maxBlobs < 1 || maxBlobs > 500)) ||
      (budgetMs !== undefined && (!Number.isInteger(budgetMs) || budgetMs < 1 || budgetMs > 1000))) return json({ error: "invalid history audit bounds or cursor" }, 400);
  const scope = doctorScopeWithSkillsPin(store.db, tagScope.allowed, tagScope.raw, tagScope.skillsPin);
  const report = await store.doctor({ allowedTags: scope?.allowedTags ?? null, ...(scope ? { noteTagsInScope: scope.noteTagsInScope } : {}), deep, assets: opts.assets === true, history_after: after, history_max_blobs: maxBlobs, history_budget_ms: budgetMs });
  return json(report);
}

// ---------------------------------------------------------------------------
// Published notes — public, no-auth HTML rendering
// ---------------------------------------------------------------------------

/**
 * Where the `[[wikilinks]]` in `note` lead on its page: the records the vault itself linked them to, and only those
 * `canSee` admits. A hidden record and a missing one look the same.
 *
 * A name written only with a table's pipe, `[[Garden/Tools\|Spade]]`, that leads nowhere this way is looked up here, by
 * path, else last part, among what `canSee` admits: a record not saved since such links were read has no row for it, and
 * one the vault finds ambiguous may be one record to this reader. In one pass over the paths however many there are,
 * since anyone may ask for the page.
 */
function viewWikilinks(store: Store, note: Note, canSee: (note: Note) => boolean): WikilinkHref {
  const vault = getVaultNameForStore(store);
  const hrefOf = (id: string) => {
    const linked = getNote(store.db, id);
    return linked && canSee(linked) ? `/vault/${vault}/view/${encodeURIComponent(id)}` : null;
  };
  const read = () => {
    const rows = readRows(store.db, note.id, "body", WIKILINK_RELATIONSHIP);
    const targets = new Map(rows.map((row) => [row.text_key, row.target_id ? hrefOf(row.target_id) : null]));
    const escaped = new Map<string, { exact: string[]; lastPart: string[] }>();
    for (const name of onlyEscaped(note.content)) if (!targets.get(name)) escaped.set(name, { exact: [], lastPart: [] });
    if (escaped.size === 0) return targets;
    for (const { id, path } of store.db.prepare("SELECT id, path FROM notes WHERE path IS NOT NULL").all() as { id: string; path: string }[]) {
      const name = path.toLowerCase();
      for (let at = 0; ; ) {
        const found = escaped.get(name.slice(at))?.[at === 0 ? "exact" : "lastPart"];
        const href = found && found.length < 2 ? hrefOf(id) : null; // two is already ambiguous
        if (href) found!.push(href);
        const slash = name.indexOf("/", at);
        if (slash === -1) break;
        at = slash + 1;
      }
    }
    for (const [key, { exact, lastPart }] of escaped) {
      const hits = exact.length > 0 ? exact : lastPart;
      targets.set(key, hits.length === 1 ? hits[0]! : null);
    }
    return targets;
  };
  let targets: ReturnType<typeof read> | undefined;
  return (target) => (vault ? (targets ??= read()).get(linkTextKey(target)) ?? null : null);
}

function isNotePublished(note: { tags?: string[]; metadata?: unknown }, publishedTag: string = "publish"): boolean {
  if (note.tags?.includes(publishedTag)) return true;
  const meta = note.metadata as Record<string, unknown> | undefined;
  if (meta?.published === true) return true;
  return false;
}

/**
 * GET /view/:idOrPath — serve a note as clean HTML.
 * Supports ID or path resolution.
 */
export async function handleViewNote(
  store: Store,
  idOrPath: string,
  options: { authenticated?: boolean; publishedTag?: string; visible?: (note: Note) => boolean } = {},
): Promise<Response> {
  const { publishedTag = "publish", visible } = options;
  const canSee = (n: Note) => isNotePublished(n, publishedTag) || ((options.authenticated ?? false) && (!visible || visible(n)));
  let note: Note | null;
  try {
    // Ambiguity resolves among the notes this reader may see (published, or
    // readable by its pass), so a hidden note's id never appears in a 409.
    note = await resolveNote(store, idOrPath, canSee);
  } catch (e: any) {
    // vault#331 N1 — surface AmbiguousPathError as 409. The HTML view
    // route doesn't otherwise return JSON, but the structured body is
    // the right shape for the API contract; a human reader hitting
    // this URL gets the JSON inline (rare — the bare path form is
    // mostly an API consumer's mistake).
    const ambig = ambiguousPathResponse(e);
    if (ambig) return ambig;
    throw e;
  }
  if (!note) {
    return new Response("Not Found", { status: 404, headers: { "Content-Type": "text/plain" } });
  }
  // A tag-scoped reader sees an unpublished note only inside its tags (G1).
  const authenticated = (options.authenticated ?? false) && (!visible || visible(note));
  if (!authenticated && !isNotePublished(note, publishedTag)) {
    return new Response("Not Found", { status: 404, headers: { "Content-Type": "text/plain" } });
  }

  const title = note.path?.split("/").pop()?.replace(/\.[^.]+$/, "") ?? note.id;
  const rendered = renderMarkdown(note.content, viewWikilinks(store, note, canSee));
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
  body {
    max-width: 42rem;
    margin: 2rem auto;
    padding: 0 1rem;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif;
    line-height: 1.6;
    color: #1a1a1a;
  }
  pre {
    background: #f5f5f5;
    padding: 1rem;
    border-radius: 4px;
    overflow-x: auto;
  }
  code {
    font-size: 0.9em;
    background: #f5f5f5;
    padding: 0.15em 0.3em;
    border-radius: 3px;
  }
  pre code {
    background: none;
    padding: 0;
  }
  a { color: #0066cc; }
  h1, h2, h3, h4, h5, h6 { margin-top: 1.5em; margin-bottom: 0.5em; }
  ul { padding-left: 1.5em; }
  li.task { list-style: none; margin-left: -1.5em; }
  li.task input {
    appearance: none; display: inline-grid; place-content: center; width: 1em; height: 1em; margin: 0 0.25em 0.2em 0;
    vertical-align: text-bottom; border: 1.5px solid; border-radius: 3px; color: inherit; font-size: 1em;
  }
  li.task input:checked { background: currentColor; }
  li.task input:checked::before { content: "\\2713"; color: #fff; font: bold 0.8em/1 sans-serif; }
  .table { overflow-x: auto; margin: 1em 0; }
  table { border-collapse: collapse; }
  th, td { border: 1px solid #767676; padding: 0.35em 0.75em; text-align: left; vertical-align: top; }
  th { background: #f5f5f5; }
  .callout { display: flex; gap: 0.75em; margin: 1em 0; padding: 0.75em 1em; border-left: 4px solid #767676; border-radius: 4px; background: #f5f5f5; }
  .callout div { min-width: 0; overflow-wrap: anywhere; }
  .callout p { margin: 0 0 0.5em; }
  .callout p:last-child { margin-bottom: 0; }
  @media (prefers-color-scheme: dark) {
    body { background: #1a1a1a; color: #e0e0e0; }
    pre, code, th, .callout { background: #2a2a2a; }
    a { color: #66b3ff; }
    li.task input:checked::before { color: #1a1a1a; }
  }
</style>
</head>
<body>
${rendered}
</body>
</html>`;

  return new Response(html, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": "default-src 'self'; script-src 'none'; style-src 'unsafe-inline'",
    },
  });
}

// ---------------------------------------------------------------------------
// Retry transcription (vault#353 design Q5)
// ---------------------------------------------------------------------------

/**
 * P1-9: verify the transcription engine before accepting a retry.
 *
 * When the engine is latched `engine_broken`, first run the registered
 * re-probe callback (which checks whether binary/model files on disk changed
 * since latching and automatically re-runs the 1-second silence probe). If
 * the re-probe passes, `engine_broken` clears and the retry proceeds normally
 * (`null`). If the engine is still broken, unchanged, or unavailable on a
 * running server, refuse cleanly with `409` instead of falsely returning
 * `202 queued`.
 */
async function ensureRetryEngineReady(): Promise<Response | null> {
  const {
    getTranscriptionReadiness,
    getTranscriptionReprobe,
  } = await import("./transcription-registry.ts");
  const readiness = getTranscriptionReadiness();

  if (readiness?.status === "engine_broken") {
    const reprobe = getTranscriptionReprobe();
    if (reprobe) {
      const res = await reprobe();
      if (res.ok) return null;
      return json(
        {
          error: res.code,
          error_type: res.code,
          code: res.code,
          message: `${res.reason} Fix the transcription engine or restart Parachute, then retry.`,
          ...(res.fixCommand ? { fix_command: res.fixCommand } : {}),
          hint: res.fixCommand
            ? `run \`${res.fixCommand}\` or restart Parachute, then retry`
            : "fix the transcription engine or restart Parachute, then retry",
        },
        409,
      );
    }
    return json(
      {
        error: "engine_broken",
        error_type: "engine_broken",
        code: "engine_broken",
        message: `${readiness.reason} Fix the transcription engine or restart Parachute, then retry.`,
        fix_command: readiness.fixCommand,
        hint: `run \`${readiness.fixCommand}\` or restart Parachute, then retry`,
      },
      409,
    );
  }

  if (readiness?.status === "unavailable") {
    const code = readiness.code;
    return json(
      {
        error: code,
        error_type: code,
        code,
        message: `${readiness.reason} Fix or configure transcription and restart Parachute, then retry.`,
        ...(readiness.fixCommand ? { fix_command: readiness.fixCommand } : {}),
        hint: readiness.fixCommand
          ? `run \`${readiness.fixCommand}\` and restart Parachute, then retry`
          : "configure a transcription engine and restart Parachute, then retry",
      },
      409,
    );
  }

  // Even without an explicit runtime readiness state, refuse if disk header
  // inspection detects a wrong-architecture or corrupt binary.
  if (readiness === null) {
    const { buildTranscriptionSnapshot } = await import("./transcription-routes.ts");
    const snap = buildTranscriptionSnapshot();
    if (snap.status === "engine_broken") {
      return json(
        {
          error: "engine_broken",
          error_type: "engine_broken",
          code: "engine_broken",
          message: `${snap.reason ?? "Transcription engine is broken."} Fix the transcription engine or restart Parachute, then retry.`,
          ...(snap.fix_command ? { fix_command: snap.fix_command } : {}),
          hint: snap.fix_command
            ? `run \`${snap.fix_command}\` or restart Parachute, then retry`
            : "fix the transcription engine or restart Parachute, then retry",
        },
        409,
      );
    }
  }

  return null;
}

function isTranscribableAttachment(att: Attachment): boolean {
  if (isDerivedAttachment(att)) return false;
  return /^(audio|video)\//i.test(att.mimeType);
}

function segmentIndexOf(meta: Record<string, unknown> | undefined): number | undefined {
  const raw = meta?.segment_index;
  return typeof raw === "number" && Number.isInteger(raw) && raw >= 0 ? raw : undefined;
}

function noteHasTranscriptionMarker(content: string, segmentIndex: number | undefined): boolean {
  const { pending, unavailable, incomplete } = markersFor(segmentIndex);
  return content.includes(pending) || content.includes(unavailable) || content.includes(incomplete);
}

/**
 * A queued row the worker may be running now. A `pending` row waiting out a transient failure's backoff
 * (`transcribe_backoff_until` in the future) is not in flight: a retry re-arms it at once and clears the backoff.
 */
function isAttachmentInFlight(meta: Record<string, unknown> | undefined): boolean {
  const status = meta?.transcribe_status;
  if (status === "processing") return true;
  if (status !== "pending") return false;
  const until = Date.parse(String(meta?.transcribe_backoff_until ?? ""));
  return !(Number.isFinite(until) && until > Date.now());
}

function buildQueuedAttachmentMeta(
  currentMeta: Record<string, unknown>,
  origin: "auto" | "legacy",
  skillAuthority: SkillAuthority,
  diarizeHint?: DiarizeHint,
): Record<string, unknown> {
  const attMeta: Record<string, unknown> = { ...currentMeta };
  attMeta.transcribe_status = "pending";
  attMeta.transcribe_requested_at = new Date().toISOString();
  attMeta.transcribe_origin = origin;
  // Preserve stored `transcribe_diarize` unless explicitly overridden on this request.
  if (diarizeHint === true) attMeta.transcribe_diarize = "wanted";
  else if (diarizeHint === false) attMeta.transcribe_diarize = "off";
  else if (diarizeHint === "auto") attMeta.transcribe_diarize = "auto";
  // T-641: the run this retry starts carries the retrying caller's standing, never an earlier uploader's.
  if (skillAuthority === "caller-may") attMeta.transcribe_skill_authority = "caller-may";
  else delete attMeta.transcribe_skill_authority;
  delete attMeta.transcribe_backoff_until;
  delete attMeta.transcribe_error;
  delete attMeta.transcribe_error_code;
  delete attMeta.transcribe_attempts;
  delete attMeta.transcribe_progress;
  // `transcribe_partial` and `transcript` stay until the retry succeeds, so a failed retry keeps the words so far.
  return attMeta;
}

/**
 * Re-arm `transcribe_stub: true` on an in-body voice memo under optimistic
 * concurrency (vault#435). Returns `null` on success or a 404/409 Response on
 * missing note / double concurrent conflict.
 */
async function restampTranscribeStub(
  store: Store,
  note: Note,
  skillAuthority: SkillAuthority,
): Promise<Response | null> {
  const restampStub = (current: Note): Record<string, unknown> => ({
    ...((current.metadata as Record<string, unknown> | undefined) ?? {}),
    transcribe_stub: true,
  });
  try {
    try {
      await store.updateNote(note.id, {
        metadata: restampStub(note),
        skipUpdatedAt: true,
        if_updated_at: note.updatedAt,
        skillAuthority,
      });
    } catch (err: any) {
      if (!err || err.code !== "CONFLICT") throw err;
      // Conflict — re-read, re-apply the stub re-stamp, retry once.
      const fresh = await store.getNote(note.id);
      if (!fresh) {
        return json(
          { error: "note_missing", error_type: "not_found", message: "Target note disappeared during retry." },
          404,
        );
      }
      await store.updateNote(fresh.id, {
        metadata: restampStub(fresh),
        skipUpdatedAt: true,
        if_updated_at: fresh.updatedAt,
        skillAuthority,
      });
    }
  } catch (err: any) {
    if (err && err.code === "CONFLICT") {
      return json(
        {
          error_type: "conflict",
          error: "conflict",
          note_id: note.id,
          current_updated_at: err.current_updated_at ?? null,
          your_updated_at: err.expected_updated_at,
          // Mirror the standard PATCH 409 shape — both `your_updated_at` and
          // `expected_updated_at` carry the same value for back-compat.
          expected_updated_at: err.expected_updated_at,
          message:
            "Note was modified concurrently while arming the retry; re-fetch and try again.",
          hint: "re-fetch the note and retry the retry-transcription call",
        },
        409,
      );
    }
    throw err;
  }
  return null;
}

/**
 * Queue a single specific attachment on `note` for on-demand transcription or
 * retry (T-701 C7 / B21). Works whether the attachment previously failed, was
 * never requested for transcription, or is being re-requested.
 */
async function handleRetrySpecificAttachment(
  store: Store,
  note: Note,
  vault: string,
  skillAuthority: SkillAuthority,
  attachmentId: string,
  diarizeHint?: DiarizeHint,
): Promise<Response> {
  const attachment = await store.getAttachment(attachmentId);
  if (!attachment || attachment.noteId !== note.id) {
    return json(
      {
        error: "Attachment not found on this note",
        error_type: "not_found",
        attachment_id: attachmentId,
      },
      404,
    );
  }
  if (!isTranscribableAttachment(attachment)) {
    return json(
      {
        error: "Attachment is not transcribable audio or video media",
        error_type: "invalid_query",
        field: "attachment_id",
        attachment_id: attachment.id,
      },
      400,
    );
  }
  const currentMeta = (attachment.metadata as Record<string, unknown> | undefined) ?? {};
  if (isAttachmentInFlight(currentMeta)) {
    return json(
      {
        error: "transcription_pending",
        error_type: "transcription_pending",
        attachment_id: attachment.id,
        message: "Attachment is already queued or being transcribed.",
      },
      409,
    );
  }

  const assetsRoot = assetsDir(vault);
  const audioFilePath = confineAssetPath(assetsRoot, attachment.path);
  if (!audioFilePath || !existsSync(audioFilePath)) {
    return json(
      {
        error: "audio_missing",
        error_type: "audio_missing",
        attachment_id: attachment.id,
        message: `Original audio file at "${attachment.path}" no longer exists on disk.`,
      },
      404,
    );
  }

  const engineRefusal = await ensureRetryEngineReady();
  if (engineRefusal) return engineRefusal;

  // Preserve an existing auto-origin sidecar transcript note if one already
  // exists; otherwise stay on `"legacy"` and only arm `transcribe_stub` when
  // the note actually carries a pending/unavailable/incomplete marker for this
  // attachment — plain notes get the transcript on the attachment itself
  // without inventing a fake sidecar note or corrupting the note body.
  const sibling =
    currentMeta.transcribe_origin === "auto"
      ? await store.getNoteByPath(transcriptPathFor(attachment.path))
      : null;
  const origin: "auto" | "legacy" = sibling !== null ? "auto" : "legacy";

  // Re-arm the stub BEFORE queuing: if it hits a double conflict, the row is still not pending, so the caller's
  // retry (as the 409 tells them) can succeed.
  const isProtectedBody = isSkillTags(note.tags, skillTypeNames(store.db)) || hasAppletType(note.tags);
  const segIdx = segmentIndexOf(currentMeta);
  if (origin === "legacy" && !isProtectedBody && noteHasTranscriptionMarker(note.content, segIdx)) {
    const stubErr = await restampTranscribeStub(store, note, skillAuthority);
    if (stubErr) return stubErr;
  }

  const attMeta = buildQueuedAttachmentMeta(currentMeta, origin, skillAuthority, diarizeHint);
  await store.setAttachmentMetadata(attachment.id, attMeta, { skillAuthority });

  const { getTranscriptionWorker } = await import("./transcription-registry.ts");
  const worker = getTranscriptionWorker();
  if (worker) {
    const fresh = (await store.getAttachment(attachment.id)) ?? attachment;
    void worker.kick(vault, fresh);
  }

  return json(
    {
      status: "queued",
      attachment_id: attachment.id,
      attachment_path: attachment.path,
      attachment_ids: [attachment.id],
      queued: 1,
      // The note the caller targeted (and can see); a sidecar transcript note may sit outside their tag scope.
      transcript_note_id: note.id,
      worker: worker ? "kicked" : "sweep-only",
    },
    202,
  );
}

/**
 * Re-enqueue audio attachment(s) for transcription (vault#353 design Q5,
 * finding F, T-701 C7 / B21).
 *
 * Three shapes:
 *   - **Per-attachment (`options.attachmentId`):** queue that single audio/video
 *     attachment on `note` whether it failed, was never transcribed, or is
 *     being re-requested. Plain notes without a marker keep their body intact
 *     and receive the transcript on the attachment itself.
 *   - **Auto-flow sidecar (`transcript_status` frontmatter):** target is a
 *     `<audio>.transcript.md` note with `transcript_status: "failed"`; locates
 *     the audio via `transcript_attachment_id` and preserves `transcribe_origin:
 *     "auto"`.
 *   - **Note-level retry (no `transcript_status`, no `attachment_id`):** re-queues
 *     **every** failed transcribable attachment on the note (B21 parity) and
 *     re-arms `transcribe_stub` when the note carries an in-body marker.
 */
async function handleRetryTranscription(
  store: Store,
  note: Note,
  vault: string,
  skillAuthority: SkillAuthority,
  options?: RetryTranscriptionOptions,
): Promise<Response> {
  if (options?.attachmentId !== undefined) {
    return handleRetrySpecificAttachment(
      store,
      note,
      vault,
      skillAuthority,
      options.attachmentId,
      options.diarize,
    );
  }

  const meta = (note.metadata as Record<string, unknown> | undefined) ?? {};

  // Legacy in-body memo / multi-attachment note: no `transcript_status` frontmatter.
  if (typeof meta.transcript_status !== "string") {
    return handleRetryLegacyInBody(store, note, vault, skillAuthority, options?.diarize);
  }

  if (meta.transcript_status !== "failed") {
    return json(
      {
        error: "not_failed",
        error_type: "not_failed",
        message: `Transcript note status is "${meta.transcript_status}" — only failed transcripts can be retried.`,
        transcript_status: meta.transcript_status,
      },
      400,
    );
  }
  const attachmentId = typeof meta.transcript_attachment_id === "string"
    ? meta.transcript_attachment_id
    : undefined;
  if (!attachmentId) {
    return json(
      {
        error: "missing_attachment_id",
        error_type: "missing_attachment_id",
        message: "Transcript note has no `transcript_attachment_id` — can't locate the original audio.",
      },
      400,
    );
  }
  const attachment = await store.getAttachment(attachmentId);
  if (!attachment) {
    return json(
      {
        error: "attachment_missing",
        error_type: "attachment_missing",
        message: `Original audio attachment ${attachmentId} no longer exists in the vault.`,
      },
      404,
    );
  }
  const currentMeta = (attachment.metadata as Record<string, unknown> | undefined) ?? {};
  if (isAttachmentInFlight(currentMeta)) {
    return json(
      {
        error: "transcription_pending",
        error_type: "transcription_pending",
        attachment_id: attachment.id,
        message: "Attachment is already queued or being transcribed.",
      },
      409,
    );
  }
  // Audio file existence + safety: defense-in-depth against a bad attachment
  // row pointing outside the vault assets dir. Same guard as the worker.
  const assetsRoot = assetsDir(vault);
  const audioFilePath = confineAssetPath(assetsRoot, attachment.path);
  if (!audioFilePath || !existsSync(audioFilePath)) {
    return json(
      {
        error: "audio_missing",
        error_type: "audio_missing",
        message: `Original audio file at "${attachment.path}" no longer exists on disk.`,
      },
      404,
    );
  }

  const engineRefusal = await ensureRetryEngineReady();
  if (engineRefusal) return engineRefusal;

  // Reset transcribe_status. Worker reads this row, sees "pending", processes
  // it. Preserve `transcribe_origin: "auto"` so the worker materializes the
  // transcript note (overwriting this failed note in place).
  const attMeta = buildQueuedAttachmentMeta(currentMeta, "auto", skillAuthority, options?.diarize);
  await store.setAttachmentMetadata(attachment.id, attMeta, { skillAuthority });

  const { getTranscriptionWorker } = await import("./transcription-registry.ts");
  const worker = getTranscriptionWorker();
  if (worker) {
    const fresh = (await store.getAttachment(attachment.id)) ?? attachment;
    void worker.kick(vault, fresh);
  }

  return json(
    {
      status: "queued",
      attachment_id: attachment.id,
      attachment_path: attachment.path,
      attachment_ids: [attachment.id],
      queued: 1,
      transcript_note_id: note.id,
      worker: worker ? "kicked" : "sweep-only",
    },
    202,
  );
}

async function handleWriteTranscript(
  store: Store,
  note: Note,
  attachment: Attachment,
  vault: string,
  payload: ValidatedTranscriptWriteback,
  skillAuthority: SkillAuthority,
  inScope: (note: Note | null) => boolean,
): Promise<Response> {
  const updated = await applyTranscriptWriteback({
    inScope,
    store,
    vault,
    assetsRoot: assetsDir(vault),
    note,
    attachment,
    payload,
    skillAuthority,
  });
  return json(updated);
}

/**
 * Note-level retry path for in-body voice memos and multi-attachment notes
 * (finding F + T-701 C7 / B21). Re-queues **every** failed transcribable
 * attachment on `note` whose audio file still exists on disk (returning 404
 * `audio_missing` if none of the failed attachments have files on disk).
 */
async function handleRetryLegacyInBody(
  store: Store,
  note: Note,
  vault: string,
  skillAuthority: SkillAuthority,
  diarizeHint?: DiarizeHint,
): Promise<Response> {
  const attachments = await store.getAttachments(note.id);
  const failedAttachments = attachments.filter((a) => {
    if (!isTranscribableAttachment(a)) return false;
    const m = (a.metadata as Record<string, unknown> | undefined) ?? {};
    return m.transcribe_status === "failed";
  });
  if (failedAttachments.length === 0) {
    return json(
      {
        error: "no_failed_attachment",
        error_type: "no_failed_attachment",
        message:
          "Target note is not a transcript note and has no audio attachment with a failed transcription to retry.",
      },
      400,
    );
  }

  // Audio file existence + safety: defense-in-depth against a bad attachment
  // row pointing outside the vault assets dir. Same guard as the worker.
  const assetsRoot = assetsDir(vault);
  const runnable: Attachment[] = [];
  const missingAudio: Attachment[] = [];
  for (const att of failedAttachments) {
    const audioFilePath = confineAssetPath(assetsRoot, att.path);
    if (audioFilePath && existsSync(audioFilePath)) {
      runnable.push(att);
    } else {
      missingAudio.push(att);
    }
  }
  if (runnable.length === 0) {
    const missing = missingAudio[0] ?? failedAttachments[0]!;
    return json(
      {
        error: "audio_missing",
        error_type: "audio_missing",
        message: `Original audio file at "${missing.path}" no longer exists on disk.`,
      },
      404,
    );
  }

  const engineRefusal = await ensureRetryEngineReady();
  if (engineRefusal) return engineRefusal;

  let shouldRestampStub = false;
  const planned: Array<{ att: Attachment; meta: Record<string, unknown> }> = [];
  for (const att of runnable) {
    const currentMeta = (att.metadata as Record<string, unknown> | undefined) ?? {};
    const sibling =
      currentMeta.transcribe_origin === "auto"
        ? await store.getNoteByPath(transcriptPathFor(att.path))
        : null;
    const origin: "auto" | "legacy" = sibling !== null ? "auto" : "legacy";
    planned.push({ att, meta: buildQueuedAttachmentMeta(currentMeta, origin, skillAuthority, diarizeHint) });
    if (origin === "legacy" && noteHasTranscriptionMarker(note.content, segmentIndexOf(currentMeta))) {
      shouldRestampStub = true;
    }
  }

  // Re-arm the stub once on the note when an in-body marker is present and the note is not a skill (T-641: a
  // skill's body never takes a transcript). Done BEFORE queuing, so a double-conflict 409 leaves the rows failed and
  // the caller's retry can succeed.
  const isProtectedBody = isSkillTags(note.tags, skillTypeNames(store.db)) || hasAppletType(note.tags);
  if (shouldRestampStub && !isProtectedBody) {
    const stubErr = await restampTranscribeStub(store, note, skillAuthority);
    if (stubErr) return stubErr;
  }
  for (const { att, meta } of planned) {
    await store.setAttachmentMetadata(att.id, meta, { skillAuthority });
  }

  const { getTranscriptionWorker } = await import("./transcription-registry.ts");
  const worker = getTranscriptionWorker();
  if (worker) {
    for (const att of runnable) {
      const fresh = (await store.getAttachment(att.id)) ?? att;
      void worker.kick(vault, fresh);
    }
  }

  const first = runnable[0]!;
  return json(
    {
      status: "queued",
      attachment_id: first.id,
      attachment_path: first.path,
      attachment_ids: runnable.map((a) => a.id),
      queued: runnable.length,
      // Failed rows left out because their audio is gone from disk (only present when there are any).
      ...(missingAudio.length > 0
        ? { skipped: missingAudio.map((a) => ({ attachment_id: a.id, reason: "audio_missing" })) }
        : {}),
      transcript_note_id: note.id,
      worker: worker ? "kicked" : "sweep-only",
    },
    202,
  );
}

// ---------------------------------------------------------------------------
// Storage (file upload/serve) — kept as-is, Daily needs it
//
// `assetsDir` moved to config.ts (next to the other path helpers) to break the
// usage.ts↔routes.ts import cycle; it's re-exported from this module's top so
// existing importers are unaffected.
// ---------------------------------------------------------------------------

export const MAX_UPLOAD_BYTES = 100 * 1024 * 1024; // 100MB

/**
 * Transport-level `Bun.serve` `maxRequestBodySize` ceiling (vault#588 FIX 2).
 *
 * The app-level caps above (`MAX_JSON_BODY_BYTES` 10MB, `MAX_UPLOAD_BYTES`
 * 100MB) only run AFTER the transport has already buffered the body: the
 * `Content-Length` pre-check in `parseJsonBody` short-circuits early, but a
 * chunked request with no `Content-Length` header falls through to the
 * post-parse backstop — which still means Bun buffered the whole thing into
 * memory first. Bun's *default* `maxRequestBodySize` (128MB) happened to sit
 * above `MAX_UPLOAD_BYTES` and so never bit in practice, but it was never
 * actually configured — an accident of the default, not a deliberate
 * ceiling wired to this codebase's own limits.
 *
 * Set explicitly here so the ceiling is legible and reconciled: it MUST be
 * >= `MAX_UPLOAD_BYTES` (a legitimate max-size attachment upload must not be
 * rejected at the transport layer before `/upload`'s own 100MB check ever
 * runs) with headroom for multipart overhead (boundary delimiters, per-part
 * headers — a few hundred bytes in practice, but the 20MB margin is
 * generous rather than exact). `MAX_JSON_BODY_BYTES` (10MB) is well under
 * `MAX_UPLOAD_BYTES`, so it never drives this number.
 */
export const MAX_REQUEST_BODY_BYTES = MAX_UPLOAD_BYTES + 20 * 1024 * 1024; // 120MB

// Storage upload policy (extension blocklist + MIME lookup) now lives in
// core/src/attachment/policy.ts — the canonical source shared with the
// attachment-ticket mint/spend path (vault attachment-tickets design,
// "shared BLOCKED_EXTENSIONS"), so a blocked extension can never diverge
// between REST and tickets. See that module's doc comment for the full
// same-origin-XSS rationale and the MIME curation invariant.
const BLOCKED_EXTENSIONS = BLOCKED_ATTACHMENT_EXTENSIONS;
const MIME_TYPES = ATTACHMENT_MIME_TYPES;

/**
 * Parse a single-range `Range: bytes=a-b` header (RFC 7233 §2.1 — single
 * range only, attachments-for-agents design D9, the REST twin of MCP's
 * `content_offset`). Returns `null` — this function's own contract is
 * "serve the full response, unranged" — for a missing header, a
 * MALFORMED value, an unrecognized unit, a multi-range list
 * (`bytes=0-10,20-30` — ignored, not an error, per D9), or a range this
 * file can't satisfy (a `start` past EOF). `start`/`end` are both
 * INCLUSIVE byte offsets; `end` is clamped to `total - 1` when the
 * request left it open (`bytes=500-`) or asked past EOF.
 *
 * IMPORTANT — this `null` contract is NOT the last word for an
 * unsatisfiable (syntactically-valid but out-of-bounds) range on a real
 * `Bun.serve()` deployment. Live-verified against an actual socket (not
 * the in-process `handleStorage()` call the test suite uses): when the
 * response body is a `Bun.file()` — which `handleStorage`'s full-response
 * branch below always hands back — Bun's OWN runtime transparently
 * reinterprets the incoming request's `Range` header a second time and,
 * for an out-of-bounds range, overrides our 200 with a native
 * **416 Range Not Satisfiable**, regardless of what this function or
 * `handleStorage` returned. That's RFC 7233-correct and is being KEPT,
 * not fought — so in practice, `null` from an out-of-bounds `start`
 * still results in a 200 from `handleStorage`'s own logic, but the byte
 * that actually reaches a real client for that specific case is a 416
 * courtesy of Bun itself. MALFORMED and multi-range headers are NOT
 * range-shaped at all, so Bun's native layer doesn't touch them — those
 * two cases genuinely serve the full 200, in-process harness and real
 * socket alike.
 */
export function parseByteRangeHeader(header: string | null, total: number): { start: number; end: number } | null {
  if (!header || total <= 0) return null;
  const match = header.match(/^bytes=(\d*)-(\d*)$/);
  if (!match) return null; // malformed, unrecognized unit, or a multi-range list
  const [, startRaw, endRaw] = match;
  if (startRaw === "" && endRaw === "") return null;

  if (startRaw === "") {
    // Suffix range: last N bytes (`bytes=-500`).
    const suffixLength = Number(endRaw);
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) return null;
    return { start: Math.max(0, total - suffixLength), end: total - 1 };
  }

  const start = Number(startRaw);
  if (!Number.isSafeInteger(start) || start < 0 || start >= total) return null;
  const end = endRaw === "" ? total - 1 : Math.min(Number(endRaw), total - 1);
  if (!Number.isSafeInteger(end) || end < start) return null;
  return { start, end };
}

export async function handleStorage(
  req: Request,
  path: string,
  vault: string,
  store: Store,
  tagScope: TagScopeCtx = NO_TAG_SCOPE,
): Promise<Response> {
  const assets = assetsDir(vault);

  if (req.method === "POST" && path === "/upload") {
    // vault#588 FIX 1 — `req.formData()` throws on a malformed/non-multipart
    // body (bad boundary, truncated body, wrong Content-Type entirely). Left
    // uncaught, that throw escapes to server.ts's generic top-level catch: a
    // 500 with no `error_type` — the multipart-transport analog of the
    // `req.json()` gap LB7 fixed for the JSON routes (`parseJsonBody` above).
    // Catch it here and return the same `invalid_request` taxonomy entry
    // LB7b uses for "syntactically-parseable-transport but wrong/unusable
    // shape" (see docs/HTTP_API.md's error-taxonomy table) rather than
    // minting a new `invalid_form` type for what's ultimately the same bucket.
    // Typed off `req.formData()`'s own return, not the DOM lib `FormData`
    // global — `req: Request` resolves through undici's ambient types here,
    // whose `FormData` isn't structurally assignable to lib.dom's.
    let form: Awaited<ReturnType<typeof req.formData>>;
    try {
      form = await req.formData();
    } catch {
      return json(
        {
          error: "Request body must be valid multipart/form-data",
          error_type: "invalid_request",
          hint: "expected a multipart/form-data body with a `file` field",
        },
        400,
      );
    }
    const file = form.get("file");
    if (!(file instanceof File)) {
      return json({ error: "file is required", error_type: "missing_required_field", field: "file" }, 400);
    }
    if (file.size > MAX_UPLOAD_BYTES) {
      return json(
        {
          error: `File too large (${Math.round(file.size / 1024 / 1024)}MB). Max: 100MB`,
          error_type: "file_too_large",
          limit: MAX_UPLOAD_BYTES,
          got: file.size,
        },
        413,
      );
    }
    // Strip trailing dots/whitespace before extracting the extension so a
    // `evil.html.` / `evil.svg ` can't slip past the blocklist
    // (extname("evil.html.") === "."). The blocklist is belt-and-suspenders;
    // anything that still gets through serves as octet-stream + nosniff anyway.
    const ext = extname(file.name.replace(/[.\s]+$/, "")).toLowerCase();
    if (BLOCKED_EXTENSIONS.has(ext)) {
      // Active-content types only — blocked because they execute as script when
      // served same-origin from /storage/ (see BLOCKED_EXTENSIONS). Everything
      // else (incl. unknown/arbitrary files) is accepted and served as a
      // download (octet-stream + nosniff).
      return json(
        {
          error: `File type ${ext} not allowed (active/executable content)`,
          error_type: "blocked_upload_extension",
          extension: ext,
        },
        400,
      );
    }

    const date = new Date().toISOString().split("T")[0]!;
    const dir = join(assets, date);
    mkdirSync(dir, { recursive: true });

    const filename = `${Date.now()}-${crypto.randomUUID()}${ext}`;
    const filePath = join(dir, filename);
    const buffer = Buffer.from(await file.arrayBuffer());
    writeFileSync(filePath, buffer);

    const relativePath = `${date}/${filename}`;
    const mimeType = MIME_TYPES[ext] ?? "application/octet-stream";

    // Invalidate the usage dir-walk cache for this vault — the new attachment
    // changed the assets-directory footprint, so the next /.parachute/usage
    // read must re-walk rather than report a stale (smaller) number. Without
    // this hook the cache's 60s TTL would briefly under-report after an
    // upload. (usage.ts:invalidateUsageCache is a no-op-cheap map delete.)
    invalidateUsageCache(vault);

    // The name it came with, cleaned (T-700), for the caller to pass on as the attach's `original_name`: the stored
    // path is the vault's own and keeps nothing of it.
    const originalName = sanitizeOriginalName(file.name);
    return json({ path: relativePath, size: buffer.length, mimeType, ...(originalName ? { original_name: originalName } : {}) }, 201);
  }

  // Decode percent-encoding BEFORE matching. `path` arrives from
  // `url.pathname`, which (per WHATWG) keeps an encoded `%2F` slash literal —
  // so a caller requesting `/api/storage/<date>%2F<file>` would never satisfy
  // the literal-slash match below and would fall through to the 404. Decoding
  // first accepts both the literal-slash and `%2F`-encoded forms, and yields
  // the literal-slash path that the DB stores (`${date}/${filename}`) so the
  // tag-scope reverse-lookup matches. This intentionally diverges from the
  // single-note routes, which decode their *first* segment only and therefore
  // REQUIRE `%2F` for slashes-in-an-id — a trap-grade asymmetry we accept here
  // because storage paths are always multi-segment date/file pairs.
  //
  // Guard-safety (verified): the traversal guard below operates on the
  // resolved filesystem path (confineAssetPath), so a decoded `..` is still
  // caught → 403. Decode is idempotent for today's unencoded callers
  // (filenames are `<Date.now()>-<uuid>.<ext>` — no stray `%`). A malformed
  // `%` (e.g. `2026%2`) throws → 404, consistent with the no-existence-oracle
  // stance (and an improvement over the prior catch-all 500).
  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(path);
  } catch {
    return json({ error: "Not found", error_type: "not_found" }, 404);
  }

  const fileMatch = decodedPath.match(/^\/([^/]+)\/(.+)$/);
  if (req.method === "GET" && fileMatch) {
    const reqPath = `${fileMatch[1]}/${fileMatch[2]}`;
    // T-684 0.5: strictly inside the assets folder (`root + sep`), so `assets-evil/` next to `assets/` is outside.
    const filePath = confineAssetPath(assets, reqPath);

    if (!filePath) {
      return json({ error: "Invalid path", error_type: "invalid_path" }, 403);
    }
    if (!existsSync(filePath)) {
      return json({ error: "Not found", error_type: "not_found" }, 404);
    }

    // Tag-scope gate (C0 adversarial-audit finding). The note-keyed
    // attachment surfaces (GET /notes/:id?include_attachments, GET
    // /notes/:id/attachments, query results) are all gated behind
    // `noteWithinTagScope`, but this raw byte-serve endpoint historically
    // shipped bytes purely by filesystem path with only a path-traversal
    // guard — so a tag-scoped token (scoped to e.g. ["work"]) could fetch
    // an out-of-scope note's attachment bytes directly if it learned the
    // storage path. Path secrecy (the 122-bit UUID in the filename) is NOT
    // an access control. When the token is tag-scoped, reverse-lookup the
    // requested path → owning attachment row(s) → note_id, and serve only
    // if at least one owning note is within scope. Unscoped tokens
    // (tagScope.raw === null) keep the prior behavior verbatim.
    //
    // 404 (not 403) on out-of-scope / no-owning-row, matching the
    // note-level surfaces — don't create an existence oracle that confirms
    // "this path exists but you can't see it."
    if (tagScope.raw !== null || Boolean(tagScope.skillsPin)) {
      const rows = await store.getAttachmentsByPath(reqPath);
      const owningVisible = async (): Promise<boolean> => {
        for (const att of rows) {
          const note = await store.getNote(att.noteId);
          if (note && noteVisibleWithSkillsPin(store.db, note, tagScope.allowed, tagScope.raw, tagScope.skillsPin)) {
            return true;
          }
        }
        return false;
      };
      if (!(await owningVisible())) {
        return json({ error: "Not found", error_type: "not_found" }, 404);
      }
      // TOCTOU barrier for skills_pin: when a skill record owns the file, read the requested bytes into memory and
      // re-verify visibility AFTER the read, so a concurrent skill edit landing during disk I/O cannot slip skill
      // attachment bytes into the response. Any other file streams as below.
      const skillOwned = Boolean(tagScope.skillsPin) && rows.some((att) => noteIdIsSkill(store.db, att.noteId));
      if (skillOwned) {
        const stat = statSync(filePath);
        const ext = extname(filePath).toLowerCase();
        const contentType = MIME_TYPES[ext] ?? "application/octet-stream";
        const total = stat.size;
        const bunFile = Bun.file(filePath);
        const range = parseByteRangeHeader(req.headers.get("range"), total);
        const buf = range ? await bunFile.slice(range.start, range.end + 1).arrayBuffer() : await bunFile.arrayBuffer();
        if (!(await owningVisible())) {
          return json({ error: "Not found", error_type: "not_found" }, 404);
        }
        if (range) {
          const { start, end } = range;
          return new Response(buf, {
            status: 206,
            headers: {
              "Content-Type": contentType,
              "Content-Length": String(end - start + 1),
              "Content-Range": `bytes ${start}-${end}/${total}`,
              "Accept-Ranges": "bytes",
              "X-Content-Type-Options": "nosniff",
            },
          });
        }
        return new Response(buf, {
          headers: {
            "Content-Type": contentType,
            "Content-Length": String(total),
            "Accept-Ranges": "bytes",
            "X-Content-Type-Options": "nosniff",
          },
        });
      }
    }

    const stat = statSync(filePath);
    const ext = extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] ?? "application/octet-stream";
    const total = stat.size;

    // vault attachments-for-agents design (D9) — the REST twin of MCP's
    // `content_offset`. `Bun.file(filePath)` resolves lazily: `.slice()`
    // creates a bounded view and only the requested bytes are actually read
    // on `.arrayBuffer()`/streaming, replacing the prior whole-file
    // `readFileSync` (a standing memory smell on a large attachment, e.g. a
    // 90 MB video) on BOTH the ranged and full-file paths below.
    const bunFile = Bun.file(filePath);
    const range = parseByteRangeHeader(req.headers.get("range"), total);

    if (range) {
      const { start, end } = range; // inclusive
      return new Response(bunFile.slice(start, end + 1), {
        status: 206,
        headers: {
          "Content-Type": contentType,
          "Content-Length": String(end - start + 1),
          "Content-Range": `bytes ${start}-${end}/${total}`,
          "Accept-Ranges": "bytes",
          // Defense-in-depth: never let a browser MIME-sniff a stored asset
          // into an active type — see the full-response branch below.
          "X-Content-Type-Options": "nosniff",
        },
      });
    }

    return new Response(bunFile, {
      headers: {
        "Content-Type": contentType,
        "Content-Length": String(total),
        "Accept-Ranges": "bytes",
        // Defense-in-depth: never let a browser MIME-sniff a stored asset into
        // an active type (e.g. an octet-stream body sniffed as text/html).
        // Combined with the upload blocklist (no .svg/.html) this closes the
        // same-origin XSS surface for served attachments. Mirrors routing.ts's
        // SPA-asset stance.
        "X-Content-Type-Options": "nosniff",
      },
    });
  }

  return json({ error: "Not found", error_type: "not_found" }, 404);
}

// applySchemaDefaults lives in core/src/mcp.ts (vault#553) — REST used to
// carry a byte-identical duplicate; importing it means REST and MCP can
// never drift on this behavior again, and the cloud runtime (which imports
// core directly) inherits it without any handler-side code.

function removeWikilinkBrackets(content: string, targetPath: string): string {
  const escaped = targetPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  content = content.replace(new RegExp(`\\[\\[${escaped}\\|([^\\]]+)\\]\\]`, "gi"), "$1");
  content = content.replace(new RegExp(`\\[\\[${escaped}(#[^\\]]+)?\\]\\]`, "gi"), `${targetPath}$1`);
  return content;
}

/**
 * GET /api/history/deleted — deleted notes that still have history, newest deletion first (T-412). Unscoped passes
 * with write (T-476; the gate is routing.ts): a deleted note has no tags left to check a tag scope against, so a
 * scoped pass gets the same 404 as /history/compact. `limit` (default 100, max 1000) and `offset`.
 */
export async function handleDeletedNotes(req: Request, store: Store, tagScope: TagScopeCtx = NO_TAG_SCOPE): Promise<Response> {
  if (tagScope.raw !== null || skillsAreHidden(store.db, tagScope)) return json({ error: "Not found", error_type: "not_found" }, 404);
  const url = new URL(req.url);
  const num = (name: string, dflt: number) => {
    const raw = url.searchParams.get(name);
    if (raw === null) return dflt;
    return /^\d+$/.test(raw) ? Number(raw) : NaN;
  };
  const limit = num("limit", 100);
  const offset = num("offset", 0);
  if (!Number.isSafeInteger(limit) || !Number.isSafeInteger(offset) || limit > 1000) {
    return json({ error: "limit (0-1000) and offset must be whole numbers", error_type: "invalid_request" }, 400);
  }
  return json(await store.listDeletedNotes({ limit, offset }));
}

/**
 * GET /api/writers — who wrote, in words (T-476 picks; core key-names.ts): each key this vault has a plain name or
 * kind for, `{writers: [{via, name, kind, seen_at}]}`, the most recent writer first (`seen_at` moves once an hour).
 * Keys that wrote records (create, update, delete); one that only made tags, links or attachments is not listed.
 * Read scope. A tag-scoped pass gets an empty list: it reads no history either (T-685).
 */
export async function handleWriters(_req: Request, store: Store, tagScope: TagScopeCtx = NO_TAG_SCOPE): Promise<Response> {
  if (tagScope.raw !== null) return json({ writers: [] });
  return json({ writers: await store.listKeyNames() });
}

/**
 * `GET /api/skills` (T-641 K2): atomic snapshot `{ rev, skills: [{ id, path, name, hash, fields, body, links,
 * updated_at, last_updated_by }] }` so a client cannot display one revision and pin another.
 *
 * - Read-level endpoint (`routing.ts` checks `vault:read`).
 * - Refused (403 `tag_scope_violation`) for any tag-limited key (`scoped_tags !== null`).
 * - Refused (403 `skills_withheld`, `withheld: true`) for any token carrying a `skills_pin` of `"none"` or one
 *   that does not match the snapshot's atomic `rev` — zero bytes of skill text, zero live `rev` leaked.
 */
export function handleSkills(req: Request, store: Store, auth: Pick<AuthResult, "scoped_tags" | "skills_pin">): Response {
  if (req.method !== "GET") {
    return json({ error: "Method not allowed", error_type: "method_not_allowed" }, 405);
  }
  if (auth.scoped_tags !== null) {
    return tagScopedVaultWideForbidden(auth.scoped_tags);
  }
  const snapshot = buildSkillsSnapshot(store.db);
  if (auth.skills_pin) {
    if (auth.skills_pin === SKILLS_PIN_NONE || auth.skills_pin !== snapshot.rev) {
      return skillsWithheldResponse();
    }
  }
  return Response.json(snapshot, {
    status: 200,
    headers: { "Cache-Control": "no-store" },
  });
}

/** POST /api/vault/tidy — unscoped administrators; the vault answers nothing else until it is done (tidy.ts). */
export async function handleTidy(store: Store, tagScope: TagScopeCtx = NO_TAG_SCOPE): Promise<Response> {
  if (tagScope.raw !== null) return json({ error: "Not found", error_type: "not_found" }, 404);
  try {
    return json({ ok: true, ...(await tidyVault(store.db)) });
  } catch (err) {
    if (err instanceof VaultBusyError) return Response.json({ error: err.message, error_type: "vault_busy" }, { status: 503, headers: { "Retry-After": "5" } });
    if (err instanceof NoRoomToTidyError) {
      return json({ error: err.message, error_type: "insufficient_storage", ...(err.needed !== null ? { needed_bytes: err.needed, free_bytes: err.free } : {}) }, 507);
    }
    throw err;
  }
}

/** POST /api/history/compact — unscoped administrators; absent bounds are unbounded. */
export async function handleHistoryCompact(req: Request, store: Store, tagScope: TagScopeCtx = NO_TAG_SCOPE): Promise<Response> {
  if (tagScope.raw !== null)
    return json({ error: "Not found", error_type: "not_found" }, 404);
  const declared = Number(req.headers.get("content-length"));
  if (declared > MAX_JSON_BODY_BYTES)
    return payloadTooLargeResponse(declared);
  let body: Record<string, unknown>;
  try {
    const raw = await req.text();
    if (new TextEncoder().encode(raw).length > MAX_JSON_BODY_BYTES)
      return payloadTooLargeResponse(new TextEncoder().encode(raw).length);
    const parsed = raw.trim() ? JSON.parse(raw) : {};
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      throw new Error("object required");
    body = parsed;
  }
  catch {
    return json({ error: "Invalid compaction request", error_type: "invalid_request" }, 400);
  }
  if ((body.note_id !== undefined && (typeof body.note_id !== "string" || body.note_id.length === 0)) ||
    [body.budget_ms, body.max_notes].some(v => v !== undefined && (typeof v !== "number" || !Number.isInteger(v) || v < 1)))
    return json({ error: "Invalid compaction request", error_type: "invalid_request" }, 400);
  try {
    return json(store.compactHistory({ noteId: body.note_id as string | undefined, budgetMs: body.budget_ms as number | undefined ?? null, maxNotes: body.max_notes as number | undefined ?? null }));
  }
  catch (err) {
    const conflict = conflictResponse(err);
    if (conflict)
      return conflict;
    return json({ error: "Compaction failed", error_type: "compaction_failed", message: err instanceof Error ? err.message : String(err) }, 500);
  }
}
