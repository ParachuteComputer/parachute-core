/**
 * Attachment tickets — bun's runtime-lane implementation (Wave 1).
 *
 * `InProcessAttachmentTicketProvider` is the process-wide (not per-vault)
 * ticket store — a plain `Map` keyed by the 256-bit ticket id, which is
 * already globally unguessable, so there's no need to shard by vault. A
 * daemon restart drops every outstanding ticket: acceptable given the
 * ≤30-minute TTL (a caller mid-upload across a restart just re-mints), and
 * simpler than persisting single-use, short-lived state to disk. Cloud's
 * future mirror persists to the vault's Durable Object instead — see
 * `AttachmentTicketProvider`'s doc comment (`core/src/attachment/tickets.ts`).
 *
 * `handleTicketSpend` is the bare (no auth beyond the ticket itself) HTTP
 * handler `src/routing.ts` dispatches to for `/vault/<name>/tickets/<id>`
 * — BEFORE `authenticateVaultRequest` runs, deliberately: the ticket IS
 * the credential, and a bearer-less shell (curl) must be able to spend it.
 */

import { getGrant, grantState } from "../core/src/grants.ts";
import { hasAppletType, isSkillTags, skillTypeNames } from "../core/src/skills.ts";
import { mkdirSync, writeFileSync, existsSync, readFileSync, statSync, unlinkSync } from "fs";
import { join } from "path";
import type { Attachment, Store } from "../core/src/types.ts";
import type { AttachmentTicket, AttachmentTicketProvider } from "../core/src/attachment/tickets.ts";
import { sanitizeAttachmentExtension, contentTypeForAttachmentPath, sanitizeOriginalName } from "../core/src/attachment/policy.ts";
import { assetsDir, readVaultConfig } from "./config.ts";
import { confineAssetPath } from "./asset-paths.ts";
import {
  decideAttachmentTranscription,
  markNotePendingMarkerUnavailable,
  warnNoTranscriptionProvider,
} from "./auto-transcribe.ts";
import { emitAttachmentTranscribedEvent } from "./transcript-segments.ts";
import { invalidateUsageCache } from "./usage.ts";
import { expandTokenTagScope, noteVisibleWithSkillsPin, noteWithinTagScope } from "./tag-scope.ts";

function json(data: unknown, status = 200): Response {
  return Response.json(data, { status });
}

/**
 * Process-wide, in-memory ticket store (see module doc comment for the
 * restart-drops-tickets tradeoff). `take` deletes unconditionally on
 * lookup — single-use is enforced by the delete itself, not by a separate
 * expiry check; `takeValidTicket` below still checks `expiresAt` after
 * `take` returns, collapsing "expired" into the same null as "spent" /
 * "unknown" so the HTTP layer can give a uniform 404 (no oracle).
 */
// Exported (alongside the shared-singleton accessors below) so
// vault#612's sweep logic can be unit-tested against an ISOLATED instance
// — no risk of a test's reset touching the one process-wide provider every
// OTHER test file's ticket mint/spend flow also shares.
export class InProcessAttachmentTicketProvider implements AttachmentTicketProvider {
  private readonly tickets = new Map<string, AttachmentTicket>();

  async put(ticket: AttachmentTicket): Promise<void> {
    this.tickets.set(ticket.id, ticket);
  }

  async take(id: string): Promise<AttachmentTicket | null> {
    const ticket = this.tickets.get(id);
    if (!ticket) return null;
    this.tickets.delete(id);
    return ticket;
  }

  /**
   * Drop every unspent ticket whose TTL has elapsed (vault#612). `take()`
   * already enforces expiry AT SPEND TIME — a caller can never successfully
   * spend a stale ticket — so this is purely a memory-hygiene backstop: an
   * agent that mints and then abandons the flow (network drop, a curl that
   * never runs) would otherwise leave its ticket in this Map forever. Returns
   * the count dropped, for test assertions / logging.
   */
  sweepExpired(now: number = Date.now()): number {
    let dropped = 0;
    for (const [id, ticket] of this.tickets) {
      if (ticket.expiresAt < now) {
        this.tickets.delete(id);
        dropped++;
      }
    }
    return dropped;
  }

  /** Test-only visibility into how many tickets are currently held. */
  size(): number {
    return this.tickets.size;
  }
}

let sharedProvider: InProcessAttachmentTicketProvider | undefined;

/** The one shared ticket provider for this process (see class doc comment above). */
export function getSharedAttachmentTicketProvider(): AttachmentTicketProvider {
  if (!sharedProvider) sharedProvider = new InProcessAttachmentTicketProvider();
  return sharedProvider;
}

/** Test-only: force a fresh provider so ticket state doesn't leak between test files. */
export function resetSharedAttachmentTicketProviderForTests(): void {
  sharedProvider = undefined;
}

/** Test-only: how many tickets the shared provider currently holds (0 if never created). */
export function sharedAttachmentTicketCountForTests(): number {
  return sharedProvider?.size() ?? 0;
}

/**
 * Drop every expired-unspent ticket from the shared provider (vault#612). A
 * no-op (returns 0) before the shared provider has ever been created — the
 * periodic sweep below calls this unconditionally, so this must tolerate
 * running before the first mint.
 */
export function sweepExpiredAttachmentTickets(now: number = Date.now()): number {
  return sharedProvider?.sweepExpired(now) ?? 0;
}

/**
 * Sweep cadence (vault#612) — same cadence family as `EmbeddingWorker`'s
 * default sweep interval (`src/embedding-worker.ts`'s `DEFAULT_SWEEP_MS`).
 * Tickets are short-TTL (10-30 min, `computeTicketTtlMs`) and low-volume, so
 * a 30s sweep is comfortably frequent without being wasteful.
 */
const TICKET_SWEEP_INTERVAL_MS = 30_000;

let sweepTimer: ReturnType<typeof setInterval> | null = null;

/**
 * Start the periodic expired-ticket sweep. No-op if already started. Mirrors
 * `EmbeddingWorker.start()`'s shape (`.unref()` so the timer never keeps the
 * process alive on its own — `server.ts`'s graceful-shutdown path still
 * calls `stopAttachmentTicketSweep()` explicitly for a clean stop, same as
 * `embeddingWorker.stop()`).
 */
export function startAttachmentTicketSweep(intervalMs: number = TICKET_SWEEP_INTERVAL_MS): void {
  if (sweepTimer) return;
  sweepTimer = setInterval(() => {
    sweepExpiredAttachmentTickets();
  }, intervalMs);
  sweepTimer.unref?.();
}

/** Stop the periodic expired-ticket sweep. */
export function stopAttachmentTicketSweep(): void {
  if (sweepTimer) {
    clearInterval(sweepTimer);
    sweepTimer = null;
  }
}

/**
 * Take + validate a ticket against the URL's vault name and the spend
 * route's expected kind (a GET must not spend an upload ticket, etc.).
 * Collapses spent / expired / unknown / wrong-vault / wrong-kind into the
 * SAME `null` — the uniform-404 no-oracle posture the design calls for
 * (an adversary probing an unguessable URL learns nothing about WHY it
 * failed).
 */
async function takeValidTicket(
  provider: AttachmentTicketProvider,
  id: string,
  vaultName: string,
  kind: AttachmentTicket["kind"],
): Promise<AttachmentTicket | null> {
  const ticket = await provider.take(id);
  if (!ticket) return null;
  if (ticket.kind !== kind || ticket.vaultName !== vaultName || ticket.expiresAt < Date.now()) {
    return null;
  }
  return ticket;
}

/**
 * Scope gap 7: a ticket minted by a tag-scoped session is spent only while its
 * note is still inside that scope, as the scope is at spend time (the note may
 * have been retagged, its tag re-parented, or made private since the mint).
 * Otherwise the spend answers the same 404 as an unknown ticket. A ticket
 * minted without a scope is unaffected.
 */
async function ticketNoteInScope(store: Store, ticket: AttachmentTicket, noteId: string): Promise<boolean> {
  // minted under a grant: spent only while it is still in force (ended, or past its date: as an unknown ticket)
  let folders: string[] | null = null;
  if (ticket.grant) {
    const db = (store as { db?: Parameters<typeof getGrant>[0] }).db;
    let g: ReturnType<typeof getGrant> = null;
    try {
      g = db ? getGrant(db, ticket.grant) : null;
    } catch (err) {
      // a row that can't be read is served to nobody
      console.warn(`[tickets] grant ${ticket.grant} could not be read in ${ticket.vaultName}: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!g || grantState(g) !== "in_force") return false;
    folders = g.paths;
  }
  if (folders && !ticket.scopedTags) return false; // folders go with types: without them this isn't that grant's ticket
  if (!ticket.scopedTags && !ticket.skillsPin) return true;
  const note = await store.getNote(noteId);
  if (!note) return false;
  const allowed = ticket.scopedTags ? await expandTokenTagScope(store, ticket.scopedTags, folders) : null;
  return noteVisibleWithSkillsPin(store.db, note, allowed, ticket.scopedTags ?? null, ticket.skillsPin ?? null);
}

function ticketNotFound(): Response {
  return json(
    {
      error: "Not found",
      error_type: "not_found",
      how_to:
        "tickets are single-use and short-lived — mint a new one with request-attachment-upload / request-attachment-download",
    },
    404,
  );
}

/**
 * Dispatch a ticket spend request for `/vault/<name>/tickets/<id>`. PUT or
 * POST spends an upload ticket (the mint tool advertises PUT; POST is
 * accepted too for runtimes/proxies that rewrite methods); GET spends a
 * download ticket. Any other method, or a method that doesn't match the
 * ticket's own kind, collapses to the same 404 `takeValidTicket` uses —
 * no oracle on which kind a given id was minted for.
 */
export async function handleTicketSpend(
  req: Request,
  ticketId: string,
  vaultName: string,
  store: Store,
): Promise<Response> {
  const provider = getSharedAttachmentTicketProvider();

  if (req.method === "PUT" || req.method === "POST") {
    return handleUploadSpend(req, ticketId, vaultName, store, provider);
  }
  if (req.method === "GET") {
    return handleDownloadSpend(ticketId, vaultName, store, provider);
  }
  return ticketNotFound();
}

async function handleUploadSpend(
  req: Request,
  ticketId: string,
  vaultName: string,
  store: Store,
  provider: AttachmentTicketProvider,
): Promise<Response> {
  const ticket = await takeValidTicket(provider, ticketId, vaultName, "upload");
  if (!ticket || !ticket.noteId || !ticket.filename || !ticket.mimeType) return ticketNotFound();
  if (!(await ticketNoteInScope(store, ticket, ticket.noteId))) return ticketNotFound();

  // Declared size at mint IS the enforced cap here — tighter than the flat
  // REST ceiling, per the ticket's own promise (`max_bytes` in the mint
  // response). A mint that declared no size (T-684 0.4) carries the flat
  // 100 MiB cap as its size (`sizeUndeclared`); the attachment then records
  // the size that arrived. A ticket somehow minted with no size fails closed
  // (0 bytes allowed) rather than falling back to the flat cap.
  const declaredMax = ticket.sizeBytes ?? 0;
  const overCap = ticket.sizeUndeclared
    ? { error: `Upload exceeds the ${declaredMax} byte upload limit`, how_to: "the file is over the 100 MiB upload cap: split it or store it elsewhere" }
    : { error: `Upload exceeds the ticket's declared size (${declaredMax} bytes)`, how_to: "mint a new ticket with an accurate size_bytes" };

  const contentLengthHeader = req.headers.get("content-length");
  if (contentLengthHeader) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > declaredMax) {
      return json(
        {
          error: overCap.error,
          error_type: "file_too_large",
          limit: declaredMax,
          got: declared,
          how_to: overCap.how_to,
        },
        413,
      );
    }
  }

  const buffer = Buffer.from(await req.arrayBuffer());
  if (buffer.length > declaredMax) {
    return json(
      {
        error: overCap.error,
        error_type: "file_too_large",
        limit: declaredMax,
        got: buffer.length,
        how_to: overCap.how_to,
      },
      413,
    );
  }

  let attachment: Attachment;
  try {
    attachment = await storeTicketUpload(ticket, buffer, vaultName, store);
  } catch (e: any) {
    if (e && e.code === "SKILL_NEEDS_ADMIN") {
      return json({ error: "Forbidden", error_type: "skill_needs_admin", message: e.message, hint: e.hint }, 403);
    }
    if (e && e.code === "APPLET_NEEDS_ADMIN") {
      return json({ error: "Forbidden", error_type: "applet_needs_admin", message: e.message, hint: e.hint }, 403);
    }
    throw e;
  }

  // Ticket mint + register in one shot (vs REST's two-step upload-then-
  // attach) — the spend response is the attachment row itself, so the
  // runtime can hand the id straight back to the model.
  return json(attachment, 201);
}

async function handleDownloadSpend(
  ticketId: string,
  vaultName: string,
  store: Store,
  provider: AttachmentTicketProvider,
): Promise<Response> {
  const ticket = await takeValidTicket(provider, ticketId, vaultName, "download");
  if (!ticket || !ticket.attachmentId) return ticketNotFound();

  // The row can vanish between mint and spend (rare — a delete racing a
  // slow curl); fold that into the same uniform 404 rather than a 500.
  const attachment = await store.getAttachment(ticket.attachmentId);
  if (!attachment) return ticketNotFound();
  if (!(await ticketNoteInScope(store, ticket, attachment.noteId))) return ticketNotFound();

  const filePath = confineAssetPath(assetsDir(vaultName), attachment.path);
  if (!filePath || !existsSync(filePath)) {
    return json(
      {
        error: "Not found",
        error_type: "attachment_binary_missing",
        how_to: "the attachment row exists but its bytes are gone — this ticket can't be re-spent",
      },
      404,
    );
  }

  const stat = statSync(filePath);
  const fileBuffer = readFileSync(filePath);
  // TOCTOU barrier (T-641 K2): re-verify visibility AFTER reading bytes from disk.
  if (ticket.skillsPin && !(await ticketNoteInScope(store, ticket, attachment.noteId))) {
    return ticketNotFound();
  }
  return new Response(fileBuffer, {
    status: 200,
    headers: {
      "Content-Type": contentTypeForAttachmentPath(attachment.path),
      "Content-Length": String(stat.size),
      // Same defense-in-depth as the existing GET /storage/<path> byte-serve
      // (src/routes.ts) — never let a browser MIME-sniff a stored asset into
      // an active type.
      "X-Content-Type-Options": "nosniff",
    },
  });
}

/**
 * Store an upload's bytes on its note: the assets dir and the attachment row, with the transcription decision.
 * The one writer for a spent upload ticket and for `add-attachment`, whose bytes come in the MCP call (T-476), so the
 * two can't diverge. The caller has already checked the ticket (or the call): its note, scope and size.
 */
export async function storeTicketUpload(
  ticket: AttachmentTicket,
  bytes: Uint8Array,
  vaultName: string,
  store: Store,
): Promise<Attachment> {
  const noteId = ticket.noteId!;
  const originalName = ticket.filename!;
  const mimeType = ticket.mimeType!;
  // Same on-disk write discipline as REST's POST /storage/upload
  // (src/routes.ts) — server-generated path, never caller-controlled.
  const ext = sanitizeAttachmentExtension(originalName);
  const date = new Date().toISOString().split("T")[0]!;
  const dir = join(assetsDir(vaultName), date);
  mkdirSync(dir, { recursive: true });
  const filename = `${Date.now()}-${crypto.randomUUID()}${ext}`;
  writeFileSync(join(dir, filename), bytes);
  const relativePath = `${date}/${filename}`;

  invalidateUsageCache(vaultName);

  // Mirrors the REST POST /notes/:id/attachments transcribe decision
  // exactly (src/routes.ts): explicit opt-in (`transcribe: true` at mint)
  // overrides the auto-transcribe policy toggle, and BOTH explicit and auto
  // paths enforce three-answer engine readiness (`ready` / `starting` /
  // `unavailable` | `engine_broken`) so uploads never sit in "Transcript
  // pending" forever when transcription is absent or broken (T-701 B12).
  const explicitOptIn = ticket.transcribe === true;
  // NO explicit-opt-out branch here, deliberately — unlike the REST attach
  // route this path CANNOT express one today. `generateMcpTools` mints the
  // ticket with `transcribe: params.transcribe === true` (core/src/mcp.ts), so
  // a caller who says nothing and a caller who says `false` both arrive as
  // `false`. Reading `false` as an opt-out would disable auto-transcribe for
  // every ticket that didn't opt in. Making this path symmetric means keeping
  // the tri-state at mint first, a change to the MCP tool contract.
  const perVaultEnabled = readVaultConfig(vaultName)?.auto_transcribe?.enabled;
  const decision = decideAttachmentTranscription({
    mimeType,
    transcribe: explicitOptIn ? true : undefined,
    perVaultEnabled,
  });
  const skillAuthority = ticket.skillAuthority ?? "caller-may-not";
  // The name it came with is for display only: its last segment, cleaned (T-700); never a path.
  const shownName = sanitizeOriginalName(originalName);
  const attMeta: Record<string, unknown> = {
    ...(shownName ? { original_name: shownName } : {}),
    size: bytes.length,
  };
  const diarizeMeta =
    ticket.diarize === true
      ? { transcribe_diarize: "wanted" as const }
      : ticket.diarize === false
        ? { transcribe_diarize: "off" as const }
        : ticket.diarize === "auto"
          ? { transcribe_diarize: "auto" as const }
        : {};
  if (decision.action === "enqueue") {
    attMeta.transcribe_status = "pending";
    attMeta.transcribe_requested_at = new Date().toISOString();
    attMeta.transcribe_origin = decision.origin;
    Object.assign(attMeta, diarizeMeta);
    if (skillAuthority === "caller-may") attMeta.transcribe_skill_authority = "caller-may";
    // Per-segment slots (voice W2) — already validated at mint (the ticket
    // only carries `segmentIndex` when it passed the integer->=0 check), so
    // just thread it through onto the attachment row's metadata.
    if (ticket.segmentIndex !== undefined) {
      attMeta.segment_index = ticket.segmentIndex;
    }
  } else if (decision.action === "fail") {
    attMeta.transcribe_status = "failed";
    attMeta.transcribe_error_code = decision.code;
    attMeta.transcribe_error = decision.reason;
    attMeta.transcribe_requested_at = new Date().toISOString();
    attMeta.transcribe_origin = decision.origin;
    Object.assign(attMeta, diarizeMeta);
    if (ticket.segmentIndex !== undefined) {
      attMeta.segment_index = ticket.segmentIndex;
    }
    warnNoTranscriptionProvider(undefined, decision.reason);
  }

  let attachment: Attachment;
  try {
    attachment = await store.addAttachment(noteId, relativePath, mimeType, attMeta, { skillAuthority });
  } catch (err) {
    try { unlinkSync(join(dir, filename)); } catch {}
    throw err;
  }

  if (decision.action === "enqueue" && decision.origin === "legacy") {
    const note = await store.getNote(noteId);
    if (note) {
      const noteMeta = (note.metadata as Record<string, unknown> | undefined) ?? {};
      if (noteMeta.transcribe_stub !== true) {
        await store.updateNote(noteId, {
          metadata: { ...noteMeta, transcribe_stub: true },
          skipUpdatedAt: true,
          skillAuthority,
        });
      }
    }
  } else if (decision.action === "fail" && decision.origin === "legacy") {
    const note = await store.getNote(noteId);
    if (note && !isSkillTags(note.tags, skillTypeNames(store.db)) && !hasAppletType(note.tags)) {
      await markNotePendingMarkerUnavailable(store, note, ticket.segmentIndex);
    }
  }
  if (decision.action === "fail") {
    await emitAttachmentTranscribedEvent({
      store,
      vault: vaultName,
      attachment,
      meta: attMeta,
      status: "failed",
      source: "attach",
    });
  }

  return attachment;
}
