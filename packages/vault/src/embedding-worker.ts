/**
 * Embed-on-write worker (semantic search MVP — EXPERIMENTAL).
 *
 * Event-driven happy path + a sweep safety net — structurally the same
 * shape as `transcription-worker.ts`, simplified (no retry/backoff state
 * machine; a failed embed just leaves the chunk stale for the next edit
 * or sweep pass to retry):
 *
 *   - **Event path (hot):** a note create/update dispatches the
 *     `HookRegistry`'s "created"/"updated" event. `registerEmbeddingHook`
 *     calls `worker.kick(vault, note)`, which chunks the note
 *     (`chunkNoteForEmbedding`: its name with each section), diffs against existing `note_vectors` rows
 *     (`planStaleness`), prunes anything obsolete (the note shrank, or the
 *     model changed), and embeds ONLY the stale chunks. A no-op edit
 *     (identical content, same model) makes ZERO provider calls — the
 *     freshness gate short-circuits before the network/CPU work.
 *   - **Sweep path (backfill + safety net):** every `sweepIntervalMs`,
 *     walks each vault's notes lacking a fresh vector for the active
 *     model (`getNotesPendingEmbedding`) and embeds them. This is what
 *     actually drains the v27 migration's implicit backfill (the
 *     migration itself does no embedding — see `schema.ts`'s
 *     `migrateToV27` doc comment) and catches anything a dropped hook
 *     dispatch or a mid-backfill restart left behind.
 *
 * Records of a type the person hides are never embedded: the event path
 * returns before the provider, and each sweep first drops vectors such
 * records still have (core/src/embedding/vectors.ts). A type shown again
 * needs no signal: its records have no vectors, so the next sweep embeds
 * them.
 *
 * Concurrency: the event path rides `HookRegistry`'s own
 * `HOOK_CONCURRENCY` cap for free (the handler IS the capped unit of
 * work). The sweep processes its candidate list SEQUENTIALLY — simple,
 * safe, and matches the real per-note embed latency the P0 eval measured
 * (roughly 1–5 notes/sec depending on model); a bulk backfill of a few
 * thousand notes finishes in minutes, not hours, and never spawns
 * unbounded parallel provider calls.
 */

import type { Store, Note } from "../core/src/types.ts";
import type { HookRegistry, NoteHookPayload } from "../core/src/hooks.ts";
import { isNoEmbedNote } from "../core/src/notifications.ts";
import type { EmbeddingProvider } from "../core/src/embedding/provider.ts";
import { chunkNoteForEmbedding } from "../core/src/embedding/chunker.ts";
import { planStaleness, contentHash } from "../core/src/embedding/staleness.ts";
import { getNoteVectorRows, deleteObsoleteVectorRows, dropHiddenTypeVectors, dropNoteVectors, mayHaveVectors, upsertNoteVector, getNotesPendingEmbedding } from "../core/src/embedding/vectors.ts";
import { normalize } from "../core/src/embedding/vector-codec.ts";

/** Mirrors transcription-worker's safety-net cadence. */
const DEFAULT_SWEEP_MS = 30_000;

export interface EmbeddingWorkerOpts {
  /**
   * `undefined` when `EMBEDDINGS_ENABLED=false` (the off switch — see
   * `src/embedding/select.ts`). The worker is still constructed and
   * started either way (simpler wiring in `server.ts`, always one
   * lifecycle to manage) — `embedNote`/`sweepOnce` just no-op when there's
   * no provider to invoke, which is the entire "drain no-ops" contract.
   */
  provider: EmbeddingProvider | undefined;
  /** Every vault name currently open (mirrors the transcription worker's `vaultList`). */
  vaultList: () => string[];
  /** Resolve (or open) a vault's `Store` by name. */
  getStore: (name: string) => Store;
  /** Sweep cadence (ms). Default 30s. */
  sweepIntervalMs?: number;
  logger?: { error: (...args: unknown[]) => void; log?: (...args: unknown[]) => void };
}

export class EmbeddingWorker {
  private readonly provider: EmbeddingProvider | undefined;
  private readonly vaultList: () => string[];
  private readonly getStore: (name: string) => Store;
  private readonly sweepIntervalMs: number;
  private readonly logger: { error: (...args: unknown[]) => void; log?: (...args: unknown[]) => void };
  private timer: ReturnType<typeof setInterval> | null = null;
  private sweeping = false;
  /** Set by stop(): a sweep or an embed in flight writes nothing more and opens no further vault (a vault stopping
   *  inside a longer-lived process closes its stores right after). Cleared by start(). */
  private stopped = false;
  private currentSweep: Promise<unknown> = Promise.resolve();

  constructor(opts: EmbeddingWorkerOpts) {
    this.provider = opts.provider;
    this.vaultList = opts.vaultList;
    this.getStore = opts.getStore;
    this.sweepIntervalMs = opts.sweepIntervalMs ?? DEFAULT_SWEEP_MS;
    this.logger = opts.logger ?? console;
  }

  /**
   * (Re-)embed one note's stale chunks. Cheap-first: chunking + the
   * staleness diff are pure CPU, no provider call; obsolete-row pruning is
   * a plain DELETE. Only when at least one chunk is genuinely stale does
   * this reach the provider — and if the provider reports itself
   * unavailable, this returns without erroring (the chunk stays stale;
   * the next edit or sweep pass retries once a provider is configured).
   *
   * No provider at all (`EMBEDDINGS_ENABLED=false`) → no-op, immediately —
   * the drain contract's off switch (see `EmbeddingWorkerOpts.provider`).
   *
   * Empty-content chunks (a blank note, or a note whose content is only
   * whitespace) are left out by `chunkNoteForEmbedding` before the plan reaches
   * the provider — an empty chunk is never meaningfully embeddable, and
   * without this filter a blank note would re-enter `getNotesPendingEmbedding`
   * every sweep forever (nothing to write makes it "pending" again next
   * pass), hammering a provider that may reject empty input outright.
   *
   * Resolves false only when the provider was asked and failed.
   */
  async embedNote(store: Store, note: Note): Promise<boolean> {
    if (!this.provider) return true; // off switch — see EmbeddingWorkerOpts.provider
    if (typeof note.content !== "string") return true;
    const db = store.db;
    // A type the person hides gets no vectors: no call, so an import of thousands doesn't hold the queue (HookRegistry's
    // cap) that live updates and the mirror share. Any it had go now, not at the next sweep: shown again before that,
    // the record would keep vectors of its old text and count as done.
    if (!mayHaveVectors(db, note.id)) {
      dropNoteVectors(db, note.id);
      return true;
    }
    const chunks = chunkNoteForEmbedding({ path: note.path, content: note.content });
    const existing = getNoteVectorRows(db, note.id);
    const plan = planStaleness(existing, chunks, this.provider.model);

    // Cheap sync write — prunes ghost chunks from a shrunk note or a model
    // change BEFORE any embed call, so a concurrent semantic search never
    // ranks against stale content. See core/src/embedding/staleness.ts.
    // An empty note's chunks were just filtered to [] above, so this also
    // prunes any leftover rows from before the note went empty.
    deleteObsoleteVectorRows(db, note.id, plan.obsoleteIxs);

    if (plan.stale.length === 0) return true; // no-op edit (or nothing embeddable) — zero provider calls

    const avail = await this.provider.available();
    if (!avail.ok || this.stopped) return true; // not configured/ready — leave stale, retried later

    try {
      const { vectors } = await this.provider.embed({ texts: plan.stale.map((c) => c.text) });
      if (this.stopped) return true; // stopped while the provider worked: its store may be closed now
      if (!mayHaveVectors(db, note.id)) return true; // deleted, or its type hidden, meanwhile
      for (let i = 0; i < plan.stale.length; i++) {
        const chunk = plan.stale[i]!;
        const vector = vectors[i];
        if (!vector) continue; // defensive: provider returned fewer vectors than requested
        upsertNoteVector(db, note.id, chunk, normalize(vector), this.provider.model, contentHash(chunk.text));
      }
    } catch (err) {
      this.logger.error(`[embedding] embed failed for note ${note.id}:`, err);
      // Leave stale. A record with no vector is retried by the sweep; one that has vectors keeps them, and is
      // retried when it is next saved.
      return false;
    }
    return true;
  }

  /** Event-path entry point — called from the registered `onNote` hook. */
  async kick(vaultName: string, note: Note): Promise<void> {
    if (this.stopped) return;
    const store = this.getStore(vaultName);
    await this.embedNote(store, note);
  }

  /**
   * One backfill/safety-net pass across every open vault. Returns counts
   * for caller logging. Re-entrancy guarded (`sweeping`) — a slow pass
   * (a big vault, a slow provider) never overlaps with the next timer tick.
   * No provider at all → no-op immediately (same off switch as `embedNote`).
   *
   * L1 (reviewer): no per-note lock between this sweep and a concurrent
   * `embedNote` triggered by the event-path hook for the SAME note — by
   * design, matching `HookRegistry`'s own documented "no per-note
   * serialization, last write wins" contract. Worst case is a transient
   * window where a stored vector reflects a slightly-stale version; it
   * self-heals on the NEXT edit (or the next sweep pass), since
   * `planStaleness` re-diffs against the note's CURRENT content_hash every
   * time, never trusting a prior run's result.
   */
  async sweepOnce(): Promise<{ processed: number; vaults: number }> {
    if (!this.provider) return { processed: 0, vaults: 0 }; // off switch
    if (this.sweeping || this.stopped) return { processed: 0, vaults: 0 };
    this.sweeping = true;
    const sweep = this.sweepVaults(this.provider);
    this.currentSweep = sweep.catch(() => {});
    try {
      return await sweep;
    } finally {
      this.sweeping = false;
    }
  }

  private async sweepVaults(provider: EmbeddingProvider): Promise<{ processed: number; vaults: number }> {
    let processed = 0;
    const vaults = this.vaultList();
    // An outside server that was down: ask it once, with one word, before trying every waiting record. This is also how
    // /health learns that it is back when nobody writes or searches.
    if (provider.failing?.() !== undefined && provider.warm) {
      if (!(await provider.warm()).ok) return { processed, vaults: vaults.length };
      this.logger.log?.(`[embedding] ${provider.name} (${provider.model}) is answering again`);
    }
    for (const vaultName of vaults) {
      if (this.stopped) break;
      const store = this.getStore(vaultName);
      dropHiddenTypeVectors(store.db);
      const pending = getNotesPendingEmbedding(store.db, provider.model);
      for (const row of pending) {
        if (this.stopped) break;
        const note = await store.getNote(row.id);
        if (!note) continue; // deleted between the scan and now
        // A failed embed is either this record's text or the server: one word tells. If the server is down, the rest
        // wait for the next sweep; if not, they don't wait for this record.
        const embedded = await this.embedNote(store, note);
        if (!embedded && !this.stopped && provider.warm && !(await provider.warm()).ok) return { processed, vaults: vaults.length };
        processed++;
      }
    }
    return { processed, vaults: vaults.length };
  }

  /**
   * Start the recurring sweep. No-op if already started. A provider that loads a model, or asks an outside server, does
   * it once now (in the background), so one that can't is said once, loudly, at start, and /health says "failing"
   * before any note is written (T-418), rather than one quiet log line per note.
   */
  start(): void {
    this.stopped = false;
    if (this.timer) return;
    const provider = this.provider;
    if (provider?.warm) {
      void provider.warm().then((r) => {
        if (r.ok) this.logger.log?.(`[embedding] semantic search is on: ${provider.name} (${provider.model}) is ready`);
        else this.logger.error(`[embedding] semantic search is on, but ${provider.name} (${provider.model}) can't embed: ${r.reason}. No note gets an embedding until this is fixed; /health says embeddings "failing".`);
      });
    }
    this.timer = setInterval(() => {
      void this.sweepOnce().catch((err) => this.logger.error("[embedding] sweep failed:", err));
    }, this.sweepIntervalMs);
    this.timer.unref?.();
  }

  /** Stop the recurring sweep; a sweep or embed in flight writes nothing more (see `stopped`). */
  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** Resolves when the sweep in flight, if any, has ended. */
  drain(): Promise<void> {
    return this.currentSweep.then(() => {});
  }
}

/**
 * Register the embed-on-write hook. No `when` predicate (unlike
 * `registerTranscriptionHook`'s `transcribe_status === "pending"` check)
 * — a `NoteHook` predicate only receives the note payload, not the store,
 * so it has no way to cheaply consult `note_vectors`. Instead every
 * create/update dispatches the handler, and `embedNote`'s OWN
 * content-hash diff (checked first, before any provider call) is what
 * makes a no-op edit cost nothing — the same end result, just checked one
 * layer in. `HookRegistry`'s concurrency cap still bounds how many of
 * these run at once.
 */
export function registerEmbeddingHook(
  registry: HookRegistry,
  worker: EmbeddingWorker,
  resolveVault: (store: Store) => string | undefined,
  logger: { error: (...args: unknown[]) => void } = console,
): () => void {
  return registry.onNote({
    name: "embedding-on-write",
    event: ["created", "updated"],
    // A record whose built-in type says `embed: false` (T-668: a notification) is never queued.
    when: (payload: NoteHookPayload) => !isNoEmbedNote(payload as Note),
    handler: async (payload: NoteHookPayload, store: Store) => {
      const vault = resolveVault(store);
      if (!vault) {
        logger.error(
          `[embedding] could not resolve vault for note ${(payload as Note).id}; sweep will pick it up`,
        );
        return;
      }
      await worker.kick(vault, payload as Note);
    },
  });
}
