// Where the SDK keeps things. Two small key-value stores with the Web Storage shape (sessionStorage for the sign-in
// in flight, localStorage for the door choice, the app's registration and the tokens) and one record cache
// (IndexedDB in a browser). Each can be passed in, so the SDK runs in Bun or Node with the in-memory ones.
import { ConnectError } from "./errors.ts";

export interface KV {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export class MemoryKV implements KV {
  private m = new Map<string, string>();
  getItem(k: string): string | null {
    return this.m.has(k) ? this.m.get(k)! : null;
  }
  setItem(k: string, v: string): void {
    this.m.set(k, String(v));
  }
  removeItem(k: string): void {
    this.m.delete(k);
  }
}

export function readJSON<T>(kv: KV, key: string): T | null {
  const v = kv.getItem(key);
  if (v == null) return null;
  try {
    return JSON.parse(v) as T;
  } catch {
    return null;
  }
}

export function writeJSON(kv: KV, key: string, value: unknown): void {
  kv.setItem(key, JSON.stringify(value));
}

export type StoreName = "records" | "outbox" | "meta";

/** One cache database: three stores of JSON values by string key. */
export interface CacheDB {
  get<T>(store: StoreName, key: string): Promise<T | undefined>;
  put(store: StoreName, key: string, value: unknown): Promise<void>;
  del(store: StoreName, key: string): Promise<void>;
  all<T>(store: StoreName): Promise<[string, T][]>;
  /** Remove every value and the database itself. */
  destroy(): Promise<void>;
  /** True once the connection closed: the database was deleted (here or by another tab's sign-out), or another tab
   *  opened a newer version of it. */
  readonly closed?: boolean;
  /** True when it closed because the database was deleted. */
  readonly deleted?: boolean;
}

/** Opens a cache database by name. */
export type CacheFactory = (name: string) => Promise<CacheDB>;

const memoryDbs = new Map<string, Map<StoreName, Map<string, unknown>>>();

/** An in-memory cache, shared by name within this process (so a "reload" in a test sees the same cache). */
export const memoryCache: CacheFactory = async (name) => {
  let db = memoryDbs.get(name);
  if (!db) memoryDbs.set(name, (db = new Map()));
  return inMemory(db, () => memoryDbs.delete(name));
};

/** An empty cache in memory that nothing else shares and nothing keeps: for a session whose cache was deleted. */
export const scratchCache = (): CacheDB => inMemory(new Map(), () => {});

function inMemory(db: Map<StoreName, Map<string, unknown>>, forget: () => void): CacheDB {
  const store = (s: StoreName) => {
    let m = db.get(s);
    if (!m) db.set(s, (m = new Map()));
    return m;
  };
  const clone = <T>(v: T): T => (v === undefined ? v : (JSON.parse(JSON.stringify(v)) as T));
  return {
    async get<T>(s: StoreName, k: string) {
      return clone(store(s).get(k) as T | undefined);
    },
    async put(s, k, v) {
      store(s).set(k, clone(v));
    },
    async del(s, k) {
      store(s).delete(k);
    },
    async all<T>(s: StoreName) {
      return [...store(s).entries()].map(([k, v]) => [k, clone(v)] as [string, T]);
    },
    async destroy() {
      // Gone for every holder, as with IndexedDB's deleteDatabase.
      db.clear();
      forget();
    },
  };
}

const STORES: StoreName[] = ["records", "outbox", "meta"];

/** IndexedDB, one database per (door, vault, sign-in), with the three stores. */
export function indexedDbCache(idb: IDBFactory): CacheFactory {
  return (name) =>
    new Promise((resolve, reject) => {
      const open = idb.open(name, 1);
      open.onupgradeneeded = () => {
        for (const s of STORES) if (!open.result.objectStoreNames.contains(s)) open.result.createObjectStore(s);
      };
      // A newer build in another tab holds a newer version of it: this page's code is out of date.
      open.onerror = () =>
        reject(open.error?.name === "VersionError" ? new ConnectError("cache_closed", "A newer version of this app holds the cache; reload the page") : open.error);
      // Another tab is deleting it (a sign-out): wait; that tab's connection closes on versionchange.
      open.onblocked = () => {};
      open.onsuccess = () => {
        const db = open.result;
        // Let another tab delete it: a sign-out there mustn't be blocked by this tab's open connection.
        let closed = false;
        let deleted = false;
        db.onversionchange = (e) => ((closed = true), (deleted = e.newVersion === null), db.close());
        // Done when the transaction commits, not when the request succeeds: it can still abort after that (a full
        // disk), and then nothing it wrote is there.
        const req = <T>(s: StoreName, mode: IDBTransactionMode, f: (o: IDBObjectStore) => IDBRequest): Promise<T> =>
          new Promise((res, rej) => {
            const t = db.transaction(s, mode);
            const r = f(t.objectStore(s));
            t.oncomplete = () => res(r.result as T);
            t.onabort = t.onerror = () => rej(t.error ?? r.error);
          });
        resolve({
          get closed() {
            return closed;
          },
          get deleted() {
            return deleted;
          },
          get: (s, k) => req(s, "readonly", (o) => o.get(k)),
          put: (s, k, v) => req(s, "readwrite", (o) => o.put(v, k)),
          del: (s, k) => req(s, "readwrite", (o) => o.delete(k)),
          // Keys and values from one transaction, so a write in between can't pair a key with another's value.
          all<T>(s: StoreName) {
            return new Promise<[string, T][]>((res, rej) => {
              const o = db.transaction(s, "readonly").objectStore(s);
              const keys = o.getAllKeys();
              const values = o.getAll();
              values.onsuccess = () => res(keys.result.map((k, i) => [String(k), values.result[i] as T]));
              keys.onerror = values.onerror = () => rej(keys.error ?? values.error);
            });
          },
          // Resolves once it is deleted. Every connect connection closes on versionchange, so "blocked" means one
          // that won't (another script, a frozen tab): say so rather than wait for ever. Not deleted: not "deleted"
          // either, so the cache is opened again and a second sign-out tries again.
          destroy: () =>
            new Promise<void>((res, rej) => {
              closed = deleted = true;
              db.close();
              const d = idb.deleteDatabase(name);
              const no = (e: unknown) => ((deleted = false), rej(e));
              d.onsuccess = () => res();
              d.onerror = () => no(d.error);
              d.onblocked = () => no(new ConnectError("cache_blocked", "The cache is held open by another tab"));
            }),
        });
      };
    });
}
