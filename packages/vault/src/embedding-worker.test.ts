import { describe, it, expect, beforeEach } from "bun:test";
import { Database } from "bun:sqlite";
import { SqliteStore } from "../core/src/store.ts";
import { HookRegistry } from "../core/src/hooks.ts";
import { ExternalApiEmbeddingProvider } from "./embedding/external-api.ts";
import { EmbeddingWorker, registerEmbeddingHook } from "./embedding-worker.ts";
import { getNoteVectorRows, upsertNoteVector } from "../core/src/embedding/vectors.ts";
import { DEFAULT_TARGET_CHARS } from "../core/src/embedding/chunker.ts";
import { contentHash } from "../core/src/embedding/staleness.ts";
import type { EmbeddingProvider, EmbedInput, EmbedResult, ProviderAvailability } from "../core/src/embedding/provider.ts";

const MODEL = "test-model";
const silentLogger = { error: () => {} };

class FakeProvider implements EmbeddingProvider {
  readonly name = "fake";
  readonly model = MODEL;
  readonly dims = 4;
  available_ = true;
  reason_: string | undefined;
  calls: string[][] = [];
  failNext = false;

  async embed(input: EmbedInput): Promise<EmbedResult> {
    this.calls.push([...input.texts]);
    if (this.failNext) {
      this.failNext = false;
      throw new Error("simulated provider failure");
    }
    return {
      vectors: input.texts.map((_, i) => new Float32Array([1, 0, 0, i])),
      model: this.model,
      dims: this.dims,
    };
  }

  async available(): Promise<ProviderAvailability> {
    return this.available_ ? { ok: true } : { ok: false, reason: this.reason_ };
  }
}

let db: Database;
let store: SqliteStore;
let provider: FakeProvider;
let worker: EmbeddingWorker;

beforeEach(() => {
  db = new Database(":memory:");
  store = new SqliteStore(db);
  provider = new FakeProvider();
  worker = new EmbeddingWorker({
    provider,
    vaultList: () => ["default"],
    getStore: () => store,
    logger: silentLogger,
  });
});

describe("EmbeddingWorker.embedNote", () => {
  it("embeds a fresh note's chunk(s) and writes note_vectors", async () => {
    const note = await store.createNote("hello world", { path: "n" });
    await worker.embedNote(store, note);
    const rows = getNoteVectorRows(db, note.id);
    expect(rows.length).toBe(1);
    expect(rows[0].model).toBe(MODEL);
    expect(provider.calls.length).toBe(1);
  });

  it("a no-op re-embed (identical content) makes ZERO provider calls", async () => {
    const note = await store.createNote("hello world", { path: "n" });
    await worker.embedNote(store, note);
    expect(provider.calls.length).toBe(1);

    await worker.embedNote(store, note); // same content, same model
    expect(provider.calls.length).toBe(1); // unchanged — freshness gate short-circuited
  });

  it("an edited note gets re-embedded (content_hash changed)", async () => {
    let note = await store.createNote("original content", { path: "n" });
    await worker.embedNote(store, note);
    expect(provider.calls.length).toBe(1);

    note = await store.updateNote(note.id, { content: "changed content" });
    await worker.embedNote(store, note);
    expect(provider.calls.length).toBe(2);
    expect(provider.calls[1]).toEqual(["n\n\nchanged content"]);
  });

  it("leaves the chunk stale (no throw) when the provider is unavailable", async () => {
    provider.available_ = false;
    provider.reason_ = "not configured";
    const note = await store.createNote("hello world", { path: "n" });
    await expect(worker.embedNote(store, note)).resolves.toBe(true);
    expect(getNoteVectorRows(db, note.id)).toEqual([]);
    expect(provider.calls.length).toBe(0);
  });

  it("swallows an embed() failure (logs, doesn't throw) — retried on the next call", async () => {
    provider.failNext = true;
    const note = await store.createNote("hello world", { path: "n" });
    await expect(worker.embedNote(store, note)).resolves.toBe(false);
    expect(getNoteVectorRows(db, note.id)).toEqual([]);

    // Next attempt succeeds (failNext was consumed).
    await worker.embedNote(store, note);
    expect(getNoteVectorRows(db, note.id).length).toBe(1);
  });

  it("prunes obsolete chunks when a note shrinks, without needing a provider call", async () => {
    // Force a multi-chunk note via a tiny targetChars indirectly isn't
    // exposed here, so simulate a shrink by manually seeding an extra
    // stale chunk row the current (single-chunk) content no longer covers.
    const note = await store.createNote("short note", { path: "n" });
    await worker.embedNote(store, note);
    expect(getNoteVectorRows(db, note.id).length).toBe(1);

    db.prepare(
      `INSERT INTO note_vectors (note_id, chunk_ix, vector, dims, model, content_hash, embedded_at) VALUES (?, 1, ?, 4, ?, 'stale', ?)`,
    ).run(note.id, new Uint8Array(16), MODEL, new Date().toISOString());
    expect(getNoteVectorRows(db, note.id).length).toBe(2);

    await worker.embedNote(store, note); // content unchanged at ix 0 -> no provider call, but ix 1 gets pruned
    const rows = getNoteVectorRows(db, note.id);
    expect(rows.map((r) => r.chunk_ix)).toEqual([0]);
  });

  it("M1: no-ops (no throw, zero provider calls) when the worker has no provider at all (EMBEDDINGS_ENABLED=false)", async () => {
    const offWorker = new EmbeddingWorker({
      provider: undefined,
      vaultList: () => ["default"],
      getStore: () => store,
      logger: silentLogger,
    });
    const note = await store.createNote("hello world", { path: "n" });
    await expect(offWorker.embedNote(store, note)).resolves.toBe(true);
    expect(getNoteVectorRows(db, note.id)).toEqual([]);
    expect(provider.calls.length).toBe(0); // the shared FakeProvider from beforeEach was never touched
  });

  it("M3: a blank note makes zero provider calls and writes no vector rows", async () => {
    const note = await store.createNote("", { path: "blank" });
    await worker.embedNote(store, note);
    expect(provider.calls.length).toBe(0);
    expect(getNoteVectorRows(db, note.id)).toEqual([]);
  });

  it("M3: a whitespace-only note makes zero provider calls", async () => {
    const note = await store.createNote("   \n\t  ", { path: "whitespace" });
    await worker.embedNote(store, note);
    expect(provider.calls.length).toBe(0);
    expect(getNoteVectorRows(db, note.id)).toEqual([]);
  });

  it("M3: a note that's edited down to blank prunes its old vector rows (no ghost match survives)", async () => {
    const note = await store.createNote("real content", { path: "n" });
    await worker.embedNote(store, note);
    expect(getNoteVectorRows(db, note.id).length).toBe(1);

    const emptied = await store.updateNote(note.id, { content: "" });
    await worker.embedNote(store, emptied);
    expect(getNoteVectorRows(db, note.id)).toEqual([]);
  });
});

describe("a record's name is embedded with its body", () => {
  /** A made-up model that knows one word: a text holding the invoice number points one way, any other text the other. */
  class NumberProvider extends FakeProvider {
    override async embed(input: EmbedInput): Promise<EmbedResult> {
      this.calls.push([...input.texts]);
      return { vectors: input.texts.map((t) => new Float32Array(t.includes("INV-2025-0417") ? [1, 0, 0, 0] : [0, 1, 0, 0])), model: this.model, dims: 4 };
    }
  }
  const askFor = async (p: FakeProvider) => (await new SqliteStore(db, { embeddingProvider: p }).semanticSearch("INV-2025-0417")).notes;
  const workerOn = (p: FakeProvider) => new EmbeddingWorker({ provider: p, vaultList: () => ["default"], getStore: () => store, logger: silentLogger });

  it("a code that is only in the name is found by meaning search", async () => {
    const p = new NumberProvider();
    await store.createNote("Something else entirely.", { path: "Billing/Reminder" });
    const invoice = await store.createNote("Two boxes of stoneware clay, paid by card.", { path: "Billing/INV-2025-0417" });
    await workerOn(p).sweepOnce();
    const [first] = await askFor(p);
    expect(first!.id).toBe(invoice.id);
    expect(first!.similarity).toBeCloseTo(1, 5);
  });

  it("every section of a long record gets the name (the last path segment); a record with no name is embedded as before", async () => {
    const long = Array.from({ length: 3 }, (_, i) => `## Part ${i}\n\n${"words ".repeat(250)}`).join("\n\n");
    await worker.embedNote(store, await store.createNote(long, { path: "Projects/2025/Kiln plan" }));
    expect(provider.calls[0]!.length).toBe(3);
    expect(provider.calls[0]!.every((t, i) => t.startsWith(`Kiln plan\n\n## Part ${i}`))).toBe(true);
    // The name takes its room from the section: together they stay within what a section may be.
    const paras = Array.from({ length: 40 }, () => "x".repeat(98)).join("\n\n");
    await worker.embedNote(store, await store.createNote(paras, { path: "N".repeat(90) }));
    expect(Math.max(...provider.calls[1]!.map((t) => t.length))).toBeLessThanOrEqual(DEFAULT_TARGET_CHARS);
    await worker.embedNote(store, await store.createNote("just a thought"));
    expect(provider.calls[2]).toEqual(["just a thought"]);
  });

  it("a rename embeds again; moving to another folder doesn't; a blank record stays out", async () => {
    const note = await store.createNote("body", { path: "A/First" });
    await worker.embedNote(store, note);
    await worker.embedNote(store, await store.updateNote(note.id, { path: "B/First" }));
    expect(provider.calls.length).toBe(1);
    await worker.embedNote(store, await store.updateNote(note.id, { path: "B/Second" }));
    expect(provider.calls[1]).toEqual(["Second\n\nbody"]);
    await worker.embedNote(store, await store.createNote("  ", { path: "Only a name" }));
    expect(provider.calls.length).toBe(2);
  });

  it("upgrade: a vector made from the body alone keeps answering, the sweep leaves it, and the next save replaces it", async () => {
    const p = new NumberProvider();
    const w = workerOn(p);
    const body = "Two boxes of stoneware clay, paid by card.";
    const note = await store.createNote(body, { path: "Billing/INV-2025-0417" });
    upsertNoteVector(db, note.id, { ix: 0, text: body }, new Float32Array([0, 1, 0, 0]), MODEL, contentHash(body)); // as 0.9.1 wrote it
    expect((await w.sweepOnce()).processed).toBe(0);
    expect((await askFor(p)).map((n) => n.id)).toEqual([note.id]);

    const failing = new FakeProvider();
    failing.failNext = true;
    const edited = await store.updateNote(note.id, { metadata: { paid: true } });
    await workerOn(failing).embedNote(store, edited); // a failed embed keeps the old vector
    expect(getNoteVectorRows(db, note.id).length).toBe(1);
    await w.embedNote(store, edited);
    expect((await askFor(p))[0]!.similarity).toBeCloseTo(1, 5);
    expect(getNoteVectorRows(db, note.id).length).toBe(1);
  });
});

describe("EmbeddingWorker.kick", () => {
  it("resolves the store and embeds", async () => {
    const note = await store.createNote("hello", { path: "n" });
    await worker.kick("default", note);
    expect(getNoteVectorRows(db, note.id).length).toBe(1);
  });
});

describe("EmbeddingWorker.sweepOnce", () => {
  it("backfills every note lacking a fresh vector under the active model", async () => {
    const a = await store.createNote("note a", { path: "a" });
    const b = await store.createNote("note b", { path: "b" });
    const result = await worker.sweepOnce();
    expect(result.processed).toBe(2);
    expect(result.vaults).toBe(1);
    expect(getNoteVectorRows(db, a.id).length).toBe(1);
    expect(getNoteVectorRows(db, b.id).length).toBe(1);
  });

  it("a second sweep is a no-op once every note is embedded", async () => {
    await store.createNote("note a", { path: "a" });
    const first = await worker.sweepOnce();
    expect(first.processed).toBe(1);

    provider.calls = [];
    const second = await worker.sweepOnce();
    expect(second.processed).toBe(0); // nothing left pending
    expect(provider.calls.length).toBe(0);
  });

  it("is re-entrant-safe — a sweep already in flight short-circuits a concurrent call", async () => {
    await store.createNote("note a", { path: "a" });
    const p1 = worker.sweepOnce();
    const p2 = worker.sweepOnce(); // should short-circuit to {processed:0, vaults:0} immediately
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r2).toEqual({ processed: 0, vaults: 0 });
    expect(r1.processed).toBe(1);
  });

  it("M1: no-ops immediately when the worker has no provider (off switch)", async () => {
    const offWorker = new EmbeddingWorker({
      provider: undefined,
      vaultList: () => ["default"],
      getStore: () => store,
      logger: silentLogger,
    });
    await store.createNote("note a", { path: "a" });
    const result = await offWorker.sweepOnce();
    expect(result).toEqual({ processed: 0, vaults: 0 });
  });

  it("M3: a mix of blank and real notes only processes the real ones — the sweep never gets stuck re-selecting the blank one", async () => {
    const real = await store.createNote("real content", { path: "real" });
    await store.createNote("", { path: "blank" });
    await store.createNote("   ", { path: "whitespace" });

    const first = await worker.sweepOnce();
    expect(first.processed).toBe(1); // only the real note
    expect(getNoteVectorRows(db, real.id).length).toBe(1);

    // A second pass finds nothing left pending — the blank notes never
    // enter getNotesPendingEmbedding, so they can't loop the sweep forever.
    provider.calls = [];
    const second = await worker.sweepOnce();
    expect(second.processed).toBe(0);
    expect(provider.calls.length).toBe(0);
  });

  it("L4: end-to-end — a blank note present in the vault never leaves a phantom embeddings_pending after the sweep", async () => {
    const real = await store.createNote("real content about something", { path: "real" });
    await store.createNote("", { path: "blank" });

    await worker.sweepOnce(); // embeds `real`; skips `blank` (never a candidate)
    expect(getNoteVectorRows(db, real.id).length).toBe(1);

    // A second store over the SAME db, this one wired with the provider
    // (the shared `store` fixture above intentionally has none — this
    // suite tests the worker's direct DB effects, not semanticSearch) —
    // exercises the real Store.semanticSearch pendingCount path against
    // what the worker actually left behind.
    const searchStore = new SqliteStore(db, { embeddingProvider: provider });
    // Before the L4 fix, semanticSearchNotes' own candidate query counted
    // the blank note as a "pending" candidate forever (it has no vector
    // and never will), so pendingCount would report 1 here, permanently,
    // even after every EMBEDDABLE note in the vault is fully drained.
    const result = await searchStore.semanticSearch("something");
    expect(result.totalCandidates).toBe(1); // only the real note is a candidate
    expect(result.pendingCount).toBe(0);
  });
});

describe("a provider that is failing (an outside server that is down)", () => {
  /** A provider that reports what its last embed did, as external-api does. */
  class OutsideProvider extends FakeProvider {
    down = true;
    last: string | undefined;
    override async embed(input: EmbedInput): Promise<EmbedResult> {
      this.calls.push([...input.texts]);
      this.last = this.down ? "connection refused" : undefined;
      if (this.down) throw new Error("connection refused");
      return { vectors: input.texts.map(() => new Float32Array([1, 0, 0, 0])), model: this.model, dims: 4 };
    }
    async warm(): Promise<ProviderAvailability> {
      try {
        await this.embed({ texts: ["probe"] });
        return { ok: true };
      } catch {
        return { ok: false, reason: this.last };
      }
    }
    failing() {
      return this.last;
    }
  }

  it("the sweep asks it once with a probe, not once per waiting record, and picks up by itself when it is back", async () => {
    const p = new OutsideProvider();
    const w = new EmbeddingWorker({ provider: p, vaultList: () => ["default"], getStore: () => store, logger: silentLogger });
    const a = await store.createNote("one", { path: "a" });
    await store.createNote("two", { path: "b" });
    await p.warm(); // what start() does
    p.calls = [];
    expect((await w.sweepOnce()).processed).toBe(0);
    expect(p.calls).toEqual([["probe"]]);

    p.down = false;
    expect((await w.sweepOnce()).processed).toBe(2);
    expect(p.failing()).toBeUndefined();
    expect(getNoteVectorRows(db, a.id).length).toBe(1);

    await store.createNote("three", { path: "c" });
    await store.createNote("four", { path: "d" });
    p.down = true; // it goes down between sweeps: one record finds out, one word confirms, the rest wait
    p.calls = [];
    expect((await w.sweepOnce()).processed).toBe(0);
    expect(p.calls.length).toBe(2);
    expect(p.calls[1]).toEqual(["probe"]);
    p.down = false;
    expect((await w.sweepOnce()).processed).toBe(2);

    p.calls = [];
    await w.sweepOnce(); // working and nothing waiting: no probe
    expect(p.calls).toEqual([]);
  });

  // With the real client: whatever way one text fails, the records after it are embedded and the server stays ready.
  for (const [how, answer] of [
    ["times out", (init: RequestInit) => new Promise<Response>((_, reject) => init.signal!.addEventListener("abort", () => reject(new Error("aborted"))))],
    ["gets an empty vector", async () => Response.json({ data: [{ index: 0, embedding: [] }] })],
    ["gets a 500", async () => new Response("no", { status: 500 })],
  ] as [string, (init: RequestInit) => Promise<Response>][]) {
    it(`one record whose text ${how} doesn't hold up the records after it`, async () => {
      const p = new ExternalApiEmbeddingProvider({
        url: "http://x/v1",
        model: MODEL,
        timeoutMs: 200,
        fetchImpl: (async (_: unknown, init: RequestInit) => {
          const input = (JSON.parse(String(init.body)) as { input: string[] }).input;
          return input.some((t) => t.includes("bad text")) ? answer(init) : Response.json({ data: input.map((_, index) => ({ index, embedding: [1, 0, 0, 0] })) });
        }) as unknown as typeof fetch,
      });
      const w = new EmbeddingWorker({ provider: p, vaultList: () => ["default"], getStore: () => store, logger: silentLogger });
      const bad = await store.createNote("bad text", { path: "a" });
      const good = [await store.createNote("one", { path: "b" }), await store.createNote("two", { path: "c" })];
      await w.sweepOnce();
      expect(getNoteVectorRows(db, bad.id).length).toBe(0);
      for (const n of good) expect(getNoteVectorRows(db, n.id).length).toBe(1);
      expect(p.failing()).toBeUndefined();
    });
  }
});

describe("registerEmbeddingHook", () => {
  it("kicks the worker on note created/updated via the HookRegistry", async () => {
    const hooks = new HookRegistry({ concurrency: 4, logger: silentLogger });
    const hookedStore = new SqliteStore(db, { hooks });
    registerEmbeddingHook(hooks, worker, () => "default", silentLogger);

    const note = await hookedStore.createNote("hooked content", { path: "n" });
    // Let the microtask-deferred dispatch + handler run.
    await Promise.resolve();
    await Promise.resolve();
    await hooks.drain();

    expect(getNoteVectorRows(db, note.id).length).toBe(1);
  });

  it("T-668: never kicks the worker for a notification (embed: false)", async () => {
    const hooks = new HookRegistry({ concurrency: 4, logger: silentLogger });
    const hookedStore = new SqliteStore(db, { hooks });
    registerEmbeddingHook(hooks, worker, () => "default", silentLogger);

    const note = await hookedStore.createNote("Water the ferns on the porch", {
      types: ["parachute/notification"],
      metadata: { title: "Plants" },
      via: "key:reminders",
      skillAuthority: "caller-may-not",
      standing: { person: "alice", via: "key:reminders" },
    });
    const plain = await hookedStore.createNote("an ordinary note", { path: "plain", skillAuthority: "caller-may" });
    await Promise.resolve();
    await Promise.resolve();
    await hooks.drain();

    expect(getNoteVectorRows(db, note.id).length).toBe(0);
    expect(getNoteVectorRows(db, plain.id).length).toBe(1);
  });

  it("logs (doesn't throw) when the vault can't be resolved", async () => {
    const hooks = new HookRegistry({ concurrency: 4, logger: silentLogger });
    const hookedStore = new SqliteStore(db, { hooks });
    let loggedError: unknown;
    registerEmbeddingHook(hooks, worker, () => undefined, { error: (msg) => { loggedError = msg; } });

    await hookedStore.createNote("content", { path: "n" });
    await Promise.resolve();
    await Promise.resolve();
    await hooks.drain();

    expect(loggedError).toBeTruthy();
  });

  it("M1: a note create/update through the hook is a harmless no-op when the worker has no provider", async () => {
    const offWorker = new EmbeddingWorker({
      provider: undefined,
      vaultList: () => ["default"],
      getStore: () => store,
      logger: silentLogger,
    });
    const hooks = new HookRegistry({ concurrency: 4, logger: silentLogger });
    const hookedStore = new SqliteStore(db, { hooks });
    registerEmbeddingHook(hooks, offWorker, () => "default", silentLogger);

    const note = await hookedStore.createNote("hooked content", { path: "n" });
    await Promise.resolve();
    await Promise.resolve();
    await hooks.drain();

    expect(getNoteVectorRows(db, note.id)).toEqual([]);
  });
});

describe("EmbeddingWorker.stop with a sweep in flight", () => {
  // A vault stopping inside a longer-lived process (`parachute-core serve`) closes its stores after stop(). A sweep
  // still waiting on the provider must not then write, nor open the next vault's store.
  it("stop() ends the sweep: no write after it, no further vault opened, drain() waits for it", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    class SlowProvider extends FakeProvider {
      override async embed(input: EmbedInput): Promise<EmbedResult> {
        await gate;
        return super.embed(input);
      }
    }
    const slow = new SlowProvider();
    const other = new SqliteStore(new Database(":memory:"));
    const opened: string[] = [];
    const w = new EmbeddingWorker({
      provider: slow,
      vaultList: () => ["first", "second"],
      getStore: (name) => (opened.push(name), name === "first" ? store : other),
      logger: silentLogger,
    });
    const first = await store.createNote("made-up note one", { path: "a" });
    await other.createNote("made-up note two", { path: "b" });

    const sweep = w.sweepOnce();
    await Bun.sleep(20); // the sweep is now waiting on the provider for the first vault's note
    w.stop();
    release();
    await w.drain();
    await sweep;

    expect(getNoteVectorRows(db, first.id)).toEqual([]);
    expect(opened).toEqual(["first"]);
  });
});

describe("types the person hides are not embedded", () => {
  it("a bulk import of a hidden type never reaches the provider, so a visible record isn't kept waiting", async () => {
    const hooks = new HookRegistry({ concurrency: 2, logger: silentLogger });
    store = new SqliteStore(db, { hooks });
    await store.upsertTagRecord("ai-chat", { kind: "type", hidden: true });
    registerEmbeddingHook(hooks, worker, () => "default", silentLogger);
    for (let i = 0; i < 50; i++) await store.createNote(`made-up talk ${i}`, { path: `Chats/${i}`, types: ["ai-chat"] });
    const note = await store.createNote("a plain note", { path: "n" });
    await hooks.drain();
    expect(provider.calls.length).toBe(1);
    expect(provider.calls[0]![0]).toContain("a plain note");
    expect(await worker.sweepOnce()).toEqual({ processed: 0, vaults: 1 });
    expect(getNoteVectorRows(db, note.id).length).toBe(1);
  });

  it("a type hidden while its record is being embedded leaves no vector behind", async () => {
    await store.upsertTagRecord("ai-chat", { kind: "type" });
    const chat = await store.createNote("made-up talk", { path: "c", types: ["ai-chat"] });
    const embed = provider.embed.bind(provider);
    provider.embed = async (input) => {
      await store.upsertTagRecord("ai-chat", { hidden: true });
      return embed(input);
    };
    expect(await worker.embedNote(store, chat)).toBe(true);
    expect(getNoteVectorRows(db, chat.id)).toEqual([]);
  });

  it("a record edited while its type is hidden, then shown again before a sweep, is embedded as it reads now", async () => {
    await store.upsertTagRecord("ai-chat", { kind: "type", hidden: true });
    const note = await store.createNote("the old words", { path: "n" });
    await worker.embedNote(store, note);
    await store.typeNote(note.id, ["ai-chat"], { skillAuthority: "caller-may" });
    await worker.embedNote(store, await store.updateNote(note.id, { content: "the new words" }));
    await store.upsertTagRecord("ai-chat", { hidden: false });
    expect((await worker.sweepOnce()).processed).toBe(1);
    expect(provider.calls.at(-1)![0]).toContain("the new words");
  });

  it("a sweep drops the vectors of a type hidden before, or of a record given a hidden type, and embeds them once it is shown", async () => {
    await store.upsertTagRecord("ai-chat", { kind: "type", hidden: true });
    const note = await store.createNote("a note that becomes a chat", { path: "n" });
    await worker.embedNote(store, note);
    expect(getNoteVectorRows(db, note.id).length).toBe(1);
    await store.typeNote(note.id, ["ai-chat"], { skillAuthority: "caller-may" });
    await worker.sweepOnce();
    expect(getNoteVectorRows(db, note.id)).toEqual([]);

    await store.upsertTagRecord("ai-chat", { hidden: false });
    expect((await worker.sweepOnce()).processed).toBe(1);
    expect(getNoteVectorRows(db, note.id).length).toBe(1);
  });
});
