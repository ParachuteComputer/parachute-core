/**
 * Portable, `workerd`-safe live-subscription fan-out engine (T-700 Pass 2 PR K-4).
 *
 * Holds the shared decision logic — *"does this change reach this subscriber as
 * an `upsert` or a `remove`, and how are `attachment.transcribed` / body-less
 * events shaped?"* — and the transport-agnostic {@link LiveHub} registry behind
 * {@link LiveSink}.
 *
 * Zero Node/Bun built-ins and zero Node/Bun globals (`setImmediate`, `Buffer`,
 * `process`, etc.): the box adapter in `packages/vault/src/subscriptions.ts`
 * supplies hook wiring + macrotask re-read (`setImmediate`), while Parachute
 * Cloud calls these same primitives inside a Durable Object.
 */

import { getGrant, grantState, type DoorGrant } from "../grants.js";
import type {
  AttachmentTranscribedEvent,
  DeletedNoteRef,
  HookEvent,
  NoteHookPayload,
} from "../hooks.js";
import type { LiveMatcher } from "../live-match.js";
import { toNoteIndex } from "../notes.js";
import type { PrivateTagsHost } from "../rest/host.js";
import {
  expandTokenTagScopeNow,
  noteVisibleWithSkillsPin,
  scopeFolders,
  scrubNoteTagsByScope,
} from "../rest/scope.js";
import type { Note, NoteIndex, Store } from "../types.js";
import { WS_CLOSE } from "./query.js";
import { closeLiveSink, sendLiveFrame, wsFrame, type LiveSink } from "./sink.js";

/** Default per-vault concurrent-subscription cap. Over it → 503. */
export const DEFAULT_MAX_SUBSCRIPTIONS_PER_VAULT = 100;

/** Default bound on a single flush-tracking subscription's pending event buffer. */
export const DEFAULT_MAX_BUFFERED_EVENTS = 1000;

/** Per-subscriber decision state (shared between stateful box subs and hibernated Cloud DO subs). */
export interface SubscriberState {
  readonly matcher: LiveMatcher;
  /** Expanded tag-scope allowlist (null = unscoped). Re-read dynamically on each event (scope gap 7). */
  tagScopeAllowed: Set<string> | null;
  /** Raw root-tag allowlist (null = unscoped). */
  readonly tagScopeRaw: string[] | null;
  /** T-641 K2: token's `permissions.skills_pin` (null = unpinned). */
  readonly skillsPin: string | null;
  /** When true (`include_content=false` / `include_body=false`), `upsert` payloads carry lean `NoteIndex`. */
  readonly lean: boolean;
  /**
   * Scope gap 7: ids a narrowed subscriber currently holds (seeded from snapshot
   * or ids-only query, updated on upsert/remove), so a record leaving scope gets
   * a `remove` while a record the subscriber never held stays silent (no id leak).
   * Null for an unscoped + unpinned subscriber.
   */
  readonly held: Set<string> | null;
}

export type LiveDeliveryDecision =
  | { kind: "none" }
  | { kind: "upsert"; event: "upsert"; data: { note: Note | NoteIndex }; frame: string }
  | { kind: "remove"; event: "remove"; data: { id: string }; frame: string };

export type AttachmentTranscribedDecision =
  | { kind: "none" }
  | {
      kind: "attachment.transcribed";
      event: "attachment.transcribed";
      data: AttachmentTranscribedEvent;
      frame: string;
    };

/**
 * Pure per-subscriber fan-out decision for a post-commit note mutation.
 * Updates `sub.held` (when present) to stay in lockstep with what the subscriber
 * holds on the wire, and never mutates `payload`.
 */
export function decideNoteEvent(
  sub: SubscriberState,
  event: HookEvent,
  payload: NoteHookPayload,
  db: Store["db"],
): LiveDeliveryDecision {
  const held = sub.held;

  if (event === "deleted") {
    const ref = payload as DeletedNoteRef;
    const shouldRemove =
      Boolean(held?.has(ref.id)) ||
      noteVisibleWithSkillsPin(
        db,
        { id: ref.id, path: ref.path ?? null, tags: ref.tags ?? [] } as unknown as Note, // no path: none, never read from a row made since
        sub.tagScopeAllowed,
        sub.tagScopeRaw,
        sub.skillsPin,
      );
    held?.delete(ref.id);
    if (!shouldRemove) return { kind: "none" };
    const data = { id: ref.id };
    return { kind: "remove", event: "remove", data, frame: wsFrame("remove", data) };
  }

  const note = payload as Note;
  const inScope = noteVisibleWithSkillsPin(
    db,
    note,
    sub.tagScopeAllowed,
    sub.tagScopeRaw,
    sub.skillsPin,
  );
  const matches = sub.matcher.match(note) && inScope;

  if (matches) {
    // Project to lean NoteIndex when requested (`include_content=false` / `include_body=false`),
    // then scrub `.tags` non-mutatingly to this subscriber's in-scope subset (vault#568).
    const projected = sub.lean ? toNoteIndex(note) : note;
    const scrubbed = scrubNoteTagsByScope(projected, sub.tagScopeAllowed, sub.tagScopeRaw);
    held?.add(note.id);
    const data = { note: scrubbed };
    return { kind: "upsert", event: "upsert", data, frame: wsFrame("upsert", data) };
  }

  if (event === "updated" && (inScope || held?.has(note.id))) {
    // Left the set (predicate no longer true, or tags/hierarchy left scope) while
    // the subscriber could have held it → emit remove{id}. Out-of-scope records
    // never held stay silent (no id leak).
    held?.delete(note.id);
    const data = { id: note.id };
    return { kind: "remove", event: "remove", data, frame: wsFrame("remove", data) };
  }

  return { kind: "none" };
}

/**
 * Pure per-subscriber fan-out decision for an `attachment.transcribed` event
 * (T-701 C6 §4.3). Body-less event: delivered whenever the owning note is in
 * scope and matches the subscriber's query predicate.
 */
export function decideAttachmentTranscribed(
  sub: SubscriberState,
  payload: AttachmentTranscribedEvent,
  note: Note,
  db: Store["db"],
): AttachmentTranscribedDecision {
  const inScope = noteVisibleWithSkillsPin(
    db,
    note,
    sub.tagScopeAllowed,
    sub.tagScopeRaw,
    sub.skillsPin,
  );
  if (inScope && sub.matcher.match(note)) {
    return {
      kind: "attachment.transcribed",
      event: "attachment.transcribed",
      data: payload,
      frame: wsFrame("attachment.transcribed", payload),
    };
  }
  return { kind: "none" };
}

export interface LiveSubscriptionHandle {
  /** Decrement the pending-frame counter when a frame flushes to the wire. */
  flushed: () => void;
  /** Unregister + close. Idempotent. */
  close: (code?: number, reason?: string) => void;
}

export interface RegisterLiveSubscriptionArgs {
  vaultName: string;
  matcher: LiveMatcher;
  tagScopeAllowed: Set<string> | null;
  tagScopeRaw: string[] | null;
  sink: LiveSink;
  /** Ids the initial snapshot or ids-only seed holds (tracked only for narrowed subs). */
  heldIds?: Iterable<string>;
  maxBuffered?: number;
  /** Opt into lean `NoteIndex` upsert payloads (`include_content=false` / `include_body=false`). */
  lean?: boolean;
  /** Track unflushed frames (backpressure cap); WS passes false. */
  tracksFlush?: boolean;
  /** Count against `maxPerVault` cap; WS passes false when capping at upgrade. */
  countsTowardCap?: boolean;
  /** Token grant id, when under one (ending the grant closes the socket). */
  grant?: string | null;
  /** T-641 K2: token `permissions.skills_pin`, when pinned. */
  skillsPin?: string | null;
}

interface LiveSubscription extends SubscriberState {
  readonly vaultName: string;
  readonly sink: LiveSink;
  readonly tracksFlush: boolean;
  readonly countsTowardCap: boolean;
  buffered: number;
  readonly maxBuffered: number;
  closed: boolean;
  readonly grant: string | null;
}

export interface DispatchContext {
  vaultName: string;
  /** Host `private_tags` provider or explicit list for dynamic tag-scope refresh (scope gap 7). */
  privateTags: PrivateTagsHost | readonly string[];
}

/**
 * Transport-agnostic, `workerd`-safe registry of active live subscriptions over
 * {@link LiveSink}. Handles per-vault caps, grant enforcement, dynamic tag-scope
 * refresh, note fan-out, and `attachment.transcribed` fan-out.
 */
export class LiveHub {
  private subs = new Set<LiveSubscription>();
  private perVaultCount = new Map<string, number>();
  private readonly maxPerVault: number;

  constructor(opts: { maxPerVault?: number } = {}) {
    this.maxPerVault = opts.maxPerVault ?? DEFAULT_MAX_SUBSCRIPTIONS_PER_VAULT;
  }

  countForVault(vaultName: string): number {
    return this.perVaultCount.get(vaultName) ?? 0;
  }

  get maxSubscriptionsPerVault(): number {
    return this.maxPerVault;
  }

  hasCapacity(vaultName: string): boolean {
    return this.countForVault(vaultName) < this.maxPerVault;
  }

  get size(): number {
    return this.subs.size;
  }

  register(args: RegisterLiveSubscriptionArgs): LiveSubscriptionHandle | null {
    const countsTowardCap = args.countsTowardCap ?? true;
    const current = this.countForVault(args.vaultName);
    if (countsTowardCap && current >= this.maxPerVault) return null;

    const sub: LiveSubscription = {
      vaultName: args.vaultName,
      matcher: args.matcher,
      tagScopeAllowed: args.tagScopeAllowed,
      tagScopeRaw: args.tagScopeRaw,
      sink: args.sink,
      held: args.tagScopeRaw === null && !args.skillsPin ? null : new Set(args.heldIds ?? []),
      lean: args.lean ?? false,
      tracksFlush: args.tracksFlush ?? true,
      countsTowardCap,
      buffered: 0,
      maxBuffered: args.maxBuffered ?? DEFAULT_MAX_BUFFERED_EVENTS,
      closed: false,
      grant: args.grant ?? null,
      skillsPin: args.skillsPin ?? null,
    };
    this.subs.add(sub);
    if (countsTowardCap) this.perVaultCount.set(args.vaultName, current + 1);

    return {
      flushed: () => {
        if (sub.buffered > 0) sub.buffered--;
      },
      close: (code?: number, reason?: string) => this.remove(sub, code, reason),
    };
  }

  /** Close every subscription under an ended grant in `vaultName`. */
  closeGrant(vaultName: string, grant: string): number {
    let n = 0;
    for (const sub of [...this.subs]) {
      if (sub.vaultName === vaultName && sub.grant === grant) {
        this.remove(sub, WS_CLOSE.UNAUTHORIZED, "grant ended");
        n++;
      }
    }
    return n;
  }

  private remove(sub: LiveSubscription, code?: number, reason?: string): void {
    if (sub.closed) return;
    sub.closed = true;
    this.subs.delete(sub);
    if (sub.countsTowardCap) {
      const n = this.perVaultCount.get(sub.vaultName) ?? 0;
      if (n <= 1) this.perVaultCount.delete(sub.vaultName);
      else this.perVaultCount.set(sub.vaultName, n - 1);
    }
    closeLiveSink(sub.sink, code, reason);
  }

  private emitFrame(sub: LiveSubscription, frame: string): void {
    if (sub.closed) return;
    if (sub.tracksFlush && sub.buffered >= sub.maxBuffered) {
      this.remove(sub);
      return;
    }
    if (!sendLiveFrame(sub.sink, frame)) {
      this.remove(sub);
      return;
    }
    if (sub.tracksFlush) sub.buffered++;
  }

  /**
   * The open subscriptions on `ctx.vaultName` an event may reach, each checked
   * first: a sub under an ended grant closes 4401 and is skipped, and a scoped
   * sub's allowlist is re-expanded now (scope gap 7). Grants and scopes are read
   * once per event however many subs share them.
   */
  private *liveSubsFor(store: Store, ctx: DispatchContext): Generator<LiveSubscription> {
    const scopes = new Map<string, Set<string> | null>();
    const grants = new Map<string, DoorGrant | null>();
    for (const sub of [...this.subs]) {
      if (sub.closed) continue;
      if (sub.vaultName !== ctx.vaultName) continue;
      if (sub.grant !== null) {
        if (!grants.has(sub.grant)) grants.set(sub.grant, grantInForce(store, sub.grant));
        if (grants.get(sub.grant) === null) {
          this.remove(sub, WS_CLOSE.UNAUTHORIZED, "grant ended");
          continue;
        }
      }
      if (sub.tagScopeRaw !== null) {
        // a grant's folders are read from its own row, with its state: a subscription can't miss them. With no grant to
        // read, it keeps those it was opened with
        const folders = sub.grant === null ? scopeFolders(sub.tagScopeAllowed) : (grants.get(sub.grant)?.paths ?? null);
        const key = JSON.stringify([sub.tagScopeRaw, folders]);
        if (!scopes.has(key)) {
          scopes.set(key, expandTokenTagScopeNow(store, sub.tagScopeRaw, folders, ctx.privateTags));
        }
        sub.tagScopeAllowed = scopes.get(key)!;
      }
      yield sub;
    }
  }

  /** Fan out a post-commit note mutation (`created` / `updated` / `deleted`) to matching subscribers. */
  dispatchNoteEvent(
    event: HookEvent,
    payload: NoteHookPayload,
    store: Store,
    ctx: DispatchContext,
  ): void {
    if (this.subs.size === 0) return;

    for (const sub of this.liveSubsFor(store, ctx)) {
      const decision = decideNoteEvent(sub, event, payload, store.db);
      if (decision.kind !== "none") {
        this.emitFrame(sub, decision.frame);
      }
    }
  }

  /**
   * Fan out an `attachment.transcribed` event (T-701 C6 §4.3) to every live
   * subscriber on `ctx.vaultName` whose grant, scope, and query filter cover the
   * owning note.
   */
  async dispatchAttachmentTranscribed(
    payload: AttachmentTranscribedEvent,
    store: Store,
    ctx: DispatchContext,
  ): Promise<void> {
    if (this.subs.size === 0) return;

    const note = await store.getNote(payload.note_id);
    if (!note) return;

    for (const sub of this.liveSubsFor(store, ctx)) {
      const decision = decideAttachmentTranscribed(sub, payload, note, store.db);
      if (decision.kind !== "none") {
        this.emitFrame(sub, decision.frame);
      }
    }
  }

  /** Close all active subscriptions. */
  closeAll(code?: number, reason?: string): void {
    for (const sub of [...this.subs]) {
      this.remove(sub, code, reason);
    }
  }
}

/** The grant while it is in force; null once it isn't, or can't be read. */
function grantInForce(store: Store, id: string): DoorGrant | null {
  const db = (store as { db?: Parameters<typeof getGrant>[0] }).db;
  if (!db) return null;
  try {
    const g = getGrant(db, id);
    return g && grantState(g) === "in_force" ? g : null;
  } catch {
    return null;
  }
}
