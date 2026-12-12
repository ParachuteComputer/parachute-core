/**
 * R3-P1-01 / R3-P1-02: a PATCH that changes a record's body and, in the same call, removes a tag or a type is one
 * write to the outside. It fires ONE `updated` event, after every part of it committed, carrying the final note.
 *
 * Before the fix the handler ran `updateNote`, then `tagNote`, then `untagNote` as separate commits and the event
 * fired after the first, carrying the note with its old tags and the new body. A live subscriber watching the
 * removed tag (or a typed key watching the removed type) got an `upsert` with the new body and never a `remove`.
 *
 * The event is observed through the hook registry's own `when` predicate, which it calls synchronously at dispatch
 * with the dispatched payload (before any handler's re-read), and fed to the shared live fan-out (`live/fanout.ts`),
 * as Cloud's subscriptions do.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { SqliteStore } from "../store.js";
import { buildLiveMatcher, LiveHub, type LiveSink } from "../live/index.js";
import { handleNotes, NO_TAG_SCOPE, NO_WRITE_CTX, type RestContext } from "./index.js";
import type { Note } from "../types.js";
import { generateMcpTools } from "../mcp.js";
import { transactionAsync } from "../txn.js";

let db: Database;
let store: SqliteStore;
let ctx: RestContext;

beforeEach(() => {
  db = new Database(":memory:");
  store = new SqliteStore(db);
  ctx = {
    store,
    host: { vaultName: "v", privateTags: () => ({ state: "none" }), publishedTag: () => "publish" },
    tagScope: NO_TAG_SCOPE,
    writeCtx: NO_WRITE_CTX,
  };
});
afterEach(() => db.close());

function sink() {
  const frames: Array<Record<string, unknown>> = [];
  const s: LiveSink = { send: (f) => (frames.push(JSON.parse(f)), true), close: () => {} };
  return { sink: s, frames };
}

/** Every `updated` payload as dispatched, each also fanned out to `hub` at that moment. */
function watch(hub: LiveHub): Array<{ tags: string[]; content: string; dbTags: string[] }> {
  const seen: Array<{ tags: string[]; content: string; dbTags: string[] }> = [];
  store.hooks.onNote({
    name: "test:dispatch",
    event: "updated",
    when: (payload) => {
      const n = payload as Note;
      const row = db.query("SELECT tag_name FROM note_tags WHERE note_id = ?").all(n.id) as { tag_name: string }[];
      seen.push({ tags: [...(n.tags ?? [])].sort(), content: n.content, dbTags: row.map((r) => r.tag_name).sort() });
      hub.dispatchNoteEvent("updated", n, store, { vaultName: "v", privateTags: [] });
      return false;
    },
  });
  return seen;
}

async function patch(id: string, body: Record<string, unknown>): Promise<Response> {
  return handleNotes(
    new Request(`http://localhost/api/notes/${id}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...body, force: true }) }),
    `/${id}`,
    ctx,
  );
}

describe("a PATCH that leaves a subscriber's scope fires one event, after it all committed", () => {
  test("body + removing the watched tag: one `updated` with the final tags; the subscriber gets remove, never the new body", async () => {
    const note = await store.createNote("the old words", { tags: ["alpha", "beta"], skillAuthority: "caller-may" });
    const hub = new LiveHub();
    const watcher = sink();
    hub.register({ vaultName: "v", matcher: await buildLiveMatcher(store, { tags: ["alpha"] }), tagScopeAllowed: null, tagScopeRaw: null, sink: watcher.sink, tracksFlush: false, countsTowardCap: false });
    const seen = watch(hub);

    const res = await patch(note.id, { content: "the new words", tags: { remove: ["alpha"] } });
    expect(res.status).toBe(200);
    await Bun.sleep(5);

    expect(seen).toEqual([{ tags: ["beta"], content: "the new words", dbTags: ["beta"] }]);
    expect(watcher.frames.map((f) => f.type)).toEqual(["remove"]);
    expect(JSON.stringify(watcher.frames)).not.toContain("the new words");
  });

  test("body + retyping out of a typed scope: the scoped subscriber that held it gets remove, never the new body", async () => {
    const note = await store.createNote("the old memo", { tags: ["memo"], skillAuthority: "caller-may" });
    const hub = new LiveHub();
    const watcher = sink();
    // A typed key over `memo`, subscribed with snapshot=none: it holds the record's id.
    hub.register({ vaultName: "v", matcher: await buildLiveMatcher(store, {}), tagScopeAllowed: new Set(["memo"]), tagScopeRaw: ["memo"], heldIds: [note.id], sink: watcher.sink, tracksFlush: false, countsTowardCap: false });
    const seen = watch(hub);

    const res = await patch(note.id, { content: "the ledger's words", types: { add: ["ledger"], remove: ["memo"] } });
    expect(res.status).toBe(200);
    await Bun.sleep(5);

    expect(seen.length).toBe(1);
    expect(seen[0]!.tags).not.toContain("memo");
    expect(seen[0]!.tags).toContain("ledger");
    expect(watcher.frames.map((f) => f.type)).toEqual(["remove"]);
    expect(JSON.stringify(watcher.frames)).not.toContain("the ledger's words");
  });

  test("MCP update-note, body + removing the watched tag: the same single event and remove", async () => {
    const note = await store.createNote("the old words", { tags: ["alpha", "beta"], skillAuthority: "caller-may" });
    const hub = new LiveHub();
    const watcher = sink();
    hub.register({ vaultName: "v", matcher: await buildLiveMatcher(store, { tags: ["alpha"] }), tagScopeAllowed: null, tagScopeRaw: null, sink: watcher.sink, tracksFlush: false, countsTowardCap: false });
    const seen = watch(hub);

    const update = generateMcpTools(store).find((t) => t.name === "update-note")!;
    await update.execute({ id: note.id, content: "the new words", tags: { remove: ["alpha"] }, force: true });
    await Bun.sleep(5);

    expect(seen).toEqual([{ tags: ["beta"], content: "the new words", dbTags: ["beta"] }]);
    expect(watcher.frames.map((f) => f.type)).toEqual(["remove"]);
  });

  test("the hold is per note: another note's update during it is announced at once; the held note gets one event, final", async () => {
    const a = await store.createNote("a", { tags: ["alpha"], skillAuthority: "caller-may" });
    const b = await store.createNote("b", { skillAuthority: "caller-may" });
    const order: string[] = [];
    store.hooks.onNote({ name: "test:order", event: "updated", when: (n) => (order.push((n as Note).content), false) });
    await store.holdUpdated([a.id], async () => {
      await store.updateNote(a.id, { content: "a1", skillAuthority: "caller-may" });
      await store.updateNote(b.id, { content: "b1", skillAuthority: "caller-may" });
      expect(order).toEqual(["b1"]); // b at once; a waits
      await store.updateNote(a.id, { content: "a2", skillAuthority: "caller-may" });
    });
    expect(order).toEqual(["b1", "a2"]); // a once, final
  });

  test("a hold that ends inside another request's transaction still announces its note, even if that one rolls back", async () => {
    const a = await store.createNote("a", { skillAuthority: "caller-may" });
    const seen: string[] = [];
    store.hooks.onNote({ name: "test:lost", event: "updated", when: (n) => (seen.push((n as Note).content), false) });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const held = store.holdUpdated([a.id], async () => {
      await store.updateNote(a.id, { content: "a1", skillAuthority: "caller-may" });
      await gate;
    });
    // Another request's transaction is open when the hold ends, then rolls back.
    await expect(transactionAsync(db, async () => {
      release();
      await held;
      throw new Error("the other request fails");
    })).rejects.toThrow("the other request fails");
    expect(seen).toEqual(["a1"]);
  });
  test("a hold that ends inside another request's transaction waits for it: never its uncommitted writes, never dropped", async () => {
    for (const other of ["update", "delete"] as const) {
      const a = await store.createNote("a", { skillAuthority: "caller-may" });
      const seen: string[] = [];
      store.hooks.onNote({ name: `test:phantom-${other}`, event: "updated", when: (n) => ((n as Note).id === a.id && seen.push((n as Note).content), false) });
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const held = store.holdUpdated([a.id], async () => {
        await store.updateNote(a.id, { content: "a1", skillAuthority: "caller-may" });
        await gate;
      });
      await expect(transactionAsync(db, async () => {
        if (other === "update") await store.updateNote(a.id, { content: "phantom", skillAuthority: "caller-may" });
        else await store.deleteNote(a.id);
        release();
        await held;
        expect(seen).toEqual([]); // nothing announced while the other transaction is open
        throw new Error("the other request fails");
      })).rejects.toThrow("the other request fails");
      expect(seen).toEqual(["a1"]);
    }
  });
  test("a hold that ends inside another request's transaction that commits: one event, the committed note", async () => {
    for (const other of ["none", "update", "delete"] as const) {
      const a = await store.createNote("a", { skillAuthority: "caller-may" });
      const seen: string[] = [];
      store.hooks.onNote({ name: `test:commit-${other}`, event: "updated", when: (n) => ((n as Note).id === a.id && seen.push((n as Note).content), false) });
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const held = store.holdUpdated([a.id], async () => {
        await store.updateNote(a.id, { content: "a1", skillAuthority: "caller-may" });
        await gate;
      });
      await transactionAsync(db, async () => {
        if (other === "update") await store.updateNote(a.id, { content: "a2", skillAuthority: "caller-may" });
        if (other === "delete") await store.deleteNote(a.id);
        release();
        await held;
      });
      expect(seen).toEqual(other === "none" ? ["a1"] : other === "update" ? ["a2"] : []);
    }
  });

  test("a waiting release does not fire into a hold opened on the same note meanwhile", async () => {
    const a = await store.createNote("a", { skillAuthority: "caller-may" });
    const seen: string[] = [];
    store.hooks.onNote({ name: "test:rehold", event: "updated", when: (n) => (seen.push((n as Note).content), false) });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const first = store.holdUpdated([a.id], async () => {
      await store.updateNote(a.id, { content: "a1", skillAuthority: "caller-may" });
      await gate;
    });
    let finish!: () => void;
    const gate2 = new Promise<void>((r) => (finish = r));
    let second!: Promise<void>;
    await transactionAsync(db, async () => {
      release();
      await first;
      second = store.holdUpdated([a.id], async () => {
        await gate2;
      });
    });
    expect(seen).toEqual([]); // the second hold is still open
    finish();
    await second;
    expect(seen).toEqual(["a1"]);
  });
});
