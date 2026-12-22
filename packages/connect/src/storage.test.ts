import { describe, expect, test } from "bun:test";
import { indexedDbCache } from "./storage.ts";
import { signedIn } from "./testing.ts";

const T = "dev.example.natal/chart";

/** Just enough IndexedDB to show when it says yes: a request succeeds before its transaction commits, and a
 *  transaction can still abort after that (a full disk, say), undoing its writes. `deleteDatabase` can be blocked
 *  for a while, or fail. */
function fakeIdb(o: { abort?: (store: string, mode: string) => boolean; del?: "fails" | "blocked" } = {}) {
  const data = new Map<string, Map<unknown, unknown>>();
  let release = () => {};
  const db = {
    objectStoreNames: { contains: (s: string) => data.has(s) },
    createObjectStore: (s: string) => data.set(s, new Map()),
    close() {},
    onversionchange: null,
    transaction(s: string, mode: string) {
      const m = data.get(s)!;
      const before = new Map(m);
      let open = 0;
      const tx: any = { error: null };
      const req = (f: () => unknown) => {
        const r: any = {};
        open++;
        queueMicrotask(() => {
          r.result = f();
          r.onsuccess?.();
          if (--open) return;
          setTimeout(() => {
            if (!o.abort?.(s, mode)) return tx.oncomplete?.();
            m.clear();
            for (const [k, v] of before) m.set(k, v);
            tx.error = new Error("QuotaExceededError");
            tx.onabort?.();
          });
        });
        return r;
      };
      tx.objectStore = () => ({
        get: (k: unknown) => req(() => m.get(k)),
        put: (v: unknown, k: unknown) => req(() => (m.set(k, structuredClone(v)), k)),
        delete: (k: unknown) => req(() => void m.delete(k)),
        getAll: () => req(() => [...m.values()]),
        getAllKeys: () => req(() => [...m.keys()]),
      });
      return tx;
    },
  };
  const factory = {
    open() {
      const r: any = { result: db };
      setTimeout(() => (data.size || r.onupgradeneeded?.(), r.onsuccess?.()));
      return r;
    },
    deleteDatabase() {
      const r: any = {};
      setTimeout(() => {
        // Fails once. Blocked: still pending, and done once the holder lets go (`release`).
        if (o.del === "fails") return (o.del = undefined), (r.error = new Error("UnknownError")), r.onerror?.();
        const go = () => (data.clear(), r.onsuccess?.());
        if (o.del === "blocked") return (release = go), r.onblocked?.();
        go();
      });
      return r;
    },
  };
  return { idb: factory as unknown as IDBFactory, data, release: () => release() };
}

describe("the IndexedDB cache", () => {
  test("a write that aborts after its request succeeded is a failed write (Astra P4)", async () => {
    let armed = true;
    const { idb } = fakeIdb({ abort: (s, mode) => s === "outbox" && mode === "readwrite" && armed && !(armed = false) });
    const db = await indexedDbCache(idb)("x");
    await db.put("records", "a", { n: 1 });
    await expect(db.put("outbox", "k", { op: "create" })).rejects.toThrow("QuotaExceededError");
    expect(await db.all("outbox")).toEqual([]);
  });

  test("a change whose outbox entry doesn't commit is refused, and isn't left in the cache as pending (Astra P4)", async () => {
    let armed = true;
    const { idb } = fakeIdb({ abort: (s, mode) => s === "outbox" && mode === "readwrite" && armed && !(armed = false) });
    const { session, door } = await signedIn({ idb });
    const charts = session.records(T);
    await expect(charts.create({ fields: { place: "Lisbon" } })).rejects.toThrow("QuotaExceededError");
    expect(await charts.list()).toEqual([]);
    expect(door.records.size).toBe(0);
  });

  test("sign-out says so when the cache couldn't be deleted, the cache stays usable, and signing out again deletes it (Astra P7)", async () => {
    const { idb, data } = fakeIdb({ del: "fails" });
    const { session } = await signedIn({ idb });
    const charts = session.records(T);
    await charts.create({ fields: { n: 1 } });
    await expect(session.signOut()).rejects.toThrow("UnknownError");
    expect(await charts.list()).toHaveLength(1);
    await session.signOut();
    expect(data.size).toBe(0);
  });

  test("a sign-out another tab's connection holds up says so; the deletion still goes ahead, and nothing reads or reopens the old cache meanwhile (Astra P7)", async () => {
    const { idb, data, release } = fakeIdb({ del: "blocked" });
    const { session } = await signedIn({ idb });
    const charts = session.records(T);
    await charts.create({ fields: { n: 1 } });
    await expect(session.signOut()).rejects.toMatchObject({ code: "cache_blocked" });
    expect(await charts.list()).toEqual([]);
    await session.signOut(); // nothing more to do here: the deletion is already asked for
    expect(data.size).toBeGreaterThan(0);
    release(); // the other tab lets go
    expect(data.size).toBe(0);
  });

  test("an edit made right after a create whose outbox write failed is refused too, not told pending and dropped later (Astra P4)", async () => {
    let armed = true;
    const { idb } = fakeIdb({ abort: (s, mode) => s === "outbox" && mode === "readwrite" && armed && !(armed = false) });
    const { session, door } = await signedIn({ idb });
    const charts = session.records(T);
    const id = "01J0000000000000000000000Q";
    const made = charts.create({ id, fields: { n: 1 } });
    const edit = charts.update(id, { fields: { n: 2 } });
    await expect(made).rejects.toThrow("QuotaExceededError");
    await expect(edit).rejects.toMatchObject({ code: "not_found" });
    await session.flush();
    expect([await charts.list(), (await session.queued()).size, door.records.size]).toEqual([[], 0, 0]);
  });
});
