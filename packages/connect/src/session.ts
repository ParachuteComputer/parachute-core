// A signed-in session: authorised calls to the vault, the record collections (§5.4), and the end of access.
import { ConnectError, EndedError } from "./errors.ts";
import { scratchCache, type CacheDB, type CacheFactory } from "./storage.ts";
import { claimsOf, form, who, type Grant, type TokenKeeper } from "./tokens.ts";
import { ulid } from "./ulid.ts";
import { tryLock, withLock, type LockManagerLike } from "./lock.ts";

/** One record as the app sees it. `body` and `fields` use the record words (the socket's note words are mapped). */
export interface ParachuteRecord {
  id: string;
  path?: string;
  body?: string;
  fields: Record<string, unknown>;
  tags: string[];
  types?: string[];
  createdAt?: string;
  updatedAt?: string;
  /** A local change the vault hasn't confirmed yet. */
  pending?: boolean;
}

/** A partial change. A field set to null is removed (RFC 7386, as the vault takes it). */
export interface Patch {
  body?: string;
  fields?: Record<string, unknown>;
  /** All the tags it should have afterwards: one left out is taken off. The record's types stay. */
  tags?: string[];
}

export interface Conflict {
  id: string;
  /** The local change to the fields (and body, tags) the vault also changed. */
  local: Patch;
  server: ParachuteRecord;
  /** The names that both changed: field names, and "body" / "tags" when those did. */
  fields: string[];
}

/** Decide two edits to the same thing: return what to write over the vault's, or null to keep the vault's. */
export type ConflictHandler = (c: Conflict) => Patch | null | undefined | Promise<Patch | null | undefined>;

export interface UpdateResult {
  record: ParachuteRecord;
  /** What of the local change was not written (the vault's value was kept). Null when all of it was. */
  rejected: Patch | null;
}

/** What this sign-in may do, as far as it says. Never a guess: what nothing says is "unknown" or null. */
export interface Reach {
  /** The highest the granted scope names for this vault. */
  level: "read" | "write" | "admin" | "unknown";
  /** The types a limited key is held to, "all" when it isn't, "unknown" when the key doesn't say. */
  types: string[] | "all" | "unknown";
  /** false: a member of someone else's vault. null: can't tell. */
  owner: boolean | null;
  /** Can it read applets. null: can't tell. */
  applets: boolean | null;
}

export interface WebSocketLike {
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  // Loose on purpose, so the platform's own WebSocket (DOM, Bun, Node) fits as it is.
  onopen: ((ev: any) => any) | null;
  onmessage: ((ev: any) => any) | null;
  onclose: ((ev: any) => any) | null;
  onerror: ((ev: any) => any) | null;
}

interface Entry {
  rec: ParachuteRecord;
  /** The record as the vault last said it was: what `if_updated_at` and conflict checks are made against. */
  server: ParachuteRecord | null;
  /** A newer vault copy heard while a local change was queued: kept apart so it isn't the base, and used on revert. */
  next?: ParachuteRecord;
}

interface OutboxItem {
  op: "create" | "update" | "remove";
  id: string;
  data?: Record<string, unknown> | Patch;
  /** An update of the tags: the ones the app or the vault's copy had when it was made. */
  saw?: string[];
  /** Set once a clash is settled (`data` is then what was decided): the vault's copy it was settled against, and what
   *  of the change isn't to be written. */
  base?: ParachuteRecord;
  rejected?: Patch | null;
  /** A create that has been sent at least once. */
  tried?: boolean;
}

interface Waiter {
  resolve(v: unknown): void;
  reject(e: unknown): void;
  /** Set when the change is left to this page's running flush, or its clash is settled: what to resolve with if it
   *  can't go now. */
  offline?: () => unknown;
}

/** A vault request taking longer than this counts as offline, so a hung connection doesn't hold the outbox. */
const TIMEOUT_MS = 30_000;

const PAGE = 500;

/** Outbox keys sort in the order changes were made, even within one millisecond and across reloads. */
let seq = 0;
// The random tail keeps two tabs (one IndexedDB) from making the same key in the same millisecond.
const outboxKey = () => `${String(Date.now()).padStart(15, "0")}.${String(++seq).padStart(9, "0")}.${ulid().slice(10)}`;

/** Replies that mean "not now": busy, or a proxy in front of a vault that is down. A 500 is a refusal, so one change
 *  the vault always fails can't hold up the queue behind it. */
const TRANSIENT = [429, 502, 503, 504];

/** Worth trying again later: the vault or door couldn't be reached, or said not now. The change stays queued. */
function retryable(e: unknown): boolean {
  // refresh_failed: the door, not the vault, had trouble renewing the token (an OAuth refusal ends the session);
  // the change itself wasn't refused, so it waits.
  if (!(e instanceof ConnectError) || e instanceof EndedError) return false;
  return ["offline", "unreachable", "refresh_failed"].includes(e.code) || TRANSIENT.includes(e.status ?? 0);
}

/** Throw "offline" for a reply that says try later, so the change stays queued. */
function later(r: Reply): void {
  if (TRANSIENT.includes(r.status)) throw new ConnectError("offline", `The vault answered ${r.status}; will retry`, r.status, r.body);
}

/** A vault reply. */
interface Reply {
  status: number;
  body: any;
}

export class Session {
  readonly vault: { name: string; url: string };
  readonly door: string;
  private grant: Grant;
  private db: Promise<CacheDB> | null = null;
  /** The cache was deleted (signed out here or in another tab): reads and writes use `scratch`, in memory. */
  private gone = false;
  private scratch: CacheDB | null = null;
  /** The cache's name: one per sign-in (issuer, vault, person), shared by every session of it. */
  private name: string;
  /** Why the last flush stopped with changes still queued (offline, a busy vault, a door that won't renew), or
   *  null once a flush has sent everything. Queued changes wait, and go out by themselves. */
  lastError: ConnectError | null = null;
  /** A flush waiting for the outbox lock, so changes queued while another flush ran go out after it. */
  private next: Promise<void> | null = null;
  /** This session is sending the outbox now; `asking` while it waits on onConflict. */
  private draining = false;
  asking = false;
  private waiters = new Map<string, Waiter>();
  private collections = new Set<Collection>();
  private onlineHook = () => void this.flush().catch(() => {});

  constructor(
    private o: {
      keeper: TokenKeeper;
      locks?: LockManagerLike | null;
      fetch: typeof fetch;
      WebSocket?: new (url: string) => WebSocketLike;
      cache: CacheFactory;
      onConflict?: ConflictHandler;
    },
  ) {
    const g = o.keeper.bind();
    if (!g) throw new EndedError("signed_out");
    this.grant = g;
    this.vault = { name: g.vault, url: g.vaultUrl };
    this.door = g.door;
    this.name = `parachute-connect:${g.issuer}|${g.vault}|${g.sub}`;
    o.keeper.onEnded(() => this.close());
    (globalThis as { addEventListener?: (t: string, f: () => void) => void }).addEventListener?.("online", this.onlineHook);
  }

  /** True once access has ended, or storage holds another sign-in (another tab's): the cache can still be read;
   *  nothing can be written. A session never comes back; resume() gives a new one. */
  get ended(): boolean {
    return this.o.keeper.isEnded;
  }

  /** Called once when access ends: the grant was ended, a refresh was refused, or the app signed out. */
  onEnded(cb: (reason: string) => void): () => void {
    return this.o.keeper.onEnded(cb);
  }

  /** Revoke the refresh token at the door (where it offers that), clear the tokens and, unless kept, the cache. */
  async signOut(opts: { keepCache?: boolean } = {}): Promise<void> {
    // Only this session's own sign-in, with its latest tokens; an ended session has nothing left to revoke, and
    // storage may hold a newer sign-in by now, which isn't this session's to end.
    const k = this.o.keeper;
    const g = k.check();
    if (g?.revocationEndpoint && g.refresh) {
      await this.o
        .fetch(g.revocationEndpoint, form({ token: g.refresh, token_type_hint: "refresh_token", client_id: g.clientId }))
        .catch(() => {});
    }
    if (g) k.end("signed_out");
    if (!opts.keepCache && !this.gone && !this.heldElsewhere()) {
      const db = (this.db ??= this.o.cache(this.name));
      // From now on reads find an empty cache in memory, and nothing makes the database again.
      this.gone = true;
      this.db = null;
      try {
        await (await db).destroy();
      } catch (e) {
        // Not deleted: keep using it, and a second signOut() tries again. Blocked: it will be, so it stays gone.
        if ((e as ConnectError | undefined)?.code != "cache_blocked") (this.gone = false), (this.db ??= db);
        throw e;
      }
    }
  }

  /** This session has ended, but storage holds the same person's sign-in to the same vault: a newer session (this
   *  tab's or another's) uses the same cache. */
  private heldElsewhere(): boolean {
    const stored = this.o.keeper.grant;
    const own = this.o.keeper.own;
    return !!stored && !!own && who(stored) === who(own);
  }

  /** Stop live updates (the session stays usable). */
  close(): void {
    for (const c of this.collections) c.stopLive();
    (globalThis as { removeEventListener?: (t: string, f: () => void) => void }).removeEventListener?.("online", this.onlineHook);
  }

  /** One kind of record, optionally under a folder: `session.records("dev.example.app/chart", { pathPrefix: "Charts/" })`. */
  records(type: string, opts: { pathPrefix?: string } = {}): Collection {
    const c = new Collection(this, type, opts.pathPrefix);
    this.collections.add(c);
    return c;
  }

  /** What was granted, read from the scope and the access token. The vault decides; this is for the app's words. */
  reach(): Reach {
    const { access, scope, vault } = this.o.keeper.own!;
    const { sub, member, permissions: p } = claimsOf(access) as { sub?: unknown; member?: unknown; permissions?: { scoped_tags?: string[]; grant?: unknown } };
    const types = p?.scoped_tags?.length ? p.scoped_tags : sub && !p?.grant ? "all" : "unknown";
    const named = scope.replaceAll(`vault:${vault}:`, "vault:").split(" ");
    return {
      level: (["admin", "write", "read"] as const).find((l) => named.includes(`vault:${l}`)) ?? "unknown",
      types,
      owner: [member].flat().some((m) => m === true || m === vault) ? false : null,
      applets: Array.isArray(types) ? types.includes("parachute/applet") : types === "all" || null,
    };
  }

  /** An authorised call to the vault: renews the token before expiry and once on a 401; ends access when refused. */
  async fetch(path: string, init: RequestInit = {}): Promise<Response> {
    const k = this.o.keeper;
    const send = async (token: string) => {
      const headers = new Headers(init.headers);
      headers.set("authorization", `Bearer ${token}`);
      try {
        const signal = init.signal ?? (AbortSignal as { timeout?: (ms: number) => AbortSignal }).timeout?.(TIMEOUT_MS);
        return await this.o.fetch(this.vault.url + path, { ...init, headers, signal });
      } catch (e) {
        throw new ConnectError("offline", `Couldn't reach the vault: ${(e as Error).message}`);
      }
    };
    // access() ends this session (and tells its listeners) if storage no longer holds its sign-in.
    let token = await k.access();
    let r = await send(token);
    if (r.status !== 401) return r;
    // Ended, unless another tab has renewed or signed in again since this token went out: then try theirs.
    if ((await errorOf(r)) === "grant_ended" && (k.grant?.access ?? token) === token) throw k.end("grant_ended");
    token = await k.refresh(token);
    r = await send(token);
    // A token fresh from the door and still refused: the door or the vault has ended it.
    if (r.status === 401) throw k.end((await errorOf(r)) ?? "unauthorized");
    return r;
  }

  /** JSON in, JSON out. */
  async api(method: string, path: string, body?: unknown): Promise<Reply> {
    const r = await this.fetch(path, {
      method,
      headers: body === undefined ? {} : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await r.text();
    let parsed: unknown = text;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {}
    return { status: r.status, body: parsed };
  }

  /** The cache for this door, vault and sign-in. */
  async cache(): Promise<CacheDB> {
    for (let tries = 0; ; tries++) {
      // Deleted by this sign-out or another tab's: an empty cache in memory, so nothing goes back on disk.
      if (this.gone) return (this.scratch ??= scratchCache());
      let p = this.db;
      if (!p) {
        const opening = (p = this.db = this.o.cache(this.name));
        opening.catch(() => this.db === opening && (this.db = null)); // a failed open is tried again next time
      }
      const db = await p;
      if (this.gone) continue; // signed out while this waited
      if (!db.closed) return db;
      if (this.db === p) this.db = null;
      // Closed by another tab. Deleted by their sign-out: so is this session's. Otherwise (a newer version, or the
      // same person signed in again there): open it again, once.
      // A cache that doesn't say why it closed counts as deleted: nothing goes back on disk by mistake.
      if ((db.deleted ?? true) && this.ended) this.gone = true;
      else if (tries) throw new ConnectError("cache_closed", "The cache was closed by another tab; reload the page");
    }
  }

  socket(url: string): WebSocketLike {
    const WS = this.o.WebSocket ?? (globalThis as { WebSocket?: new (url: string) => WebSocketLike }).WebSocket;
    if (!WS) throw new ConnectError("no_websocket", "No WebSocket here: pass one to connect()");
    return new WS(url);
  }

  get keeper(): TokenKeeper {
    return this.o.keeper;
  }

  get onConflict(): ConflictHandler | undefined {
    return this.o.onConflict;
  }

  /** Queue a change and send the queue. Resolves with the vault's copy, or with the local one (pending) when it
   *  can't go now: offline, or another flush (this page's or another tab's) is sending the queue and will send it.
   *  `show` puts the change in the cache first, in the same turn: nothing finds it in one and not yet in the other. */
  enqueue<T>(item: OutboxItem, offline: () => T, show?: (db: CacheDB) => Promise<void>): Promise<T> {
    if (this.ended) return Promise.reject(new EndedError("ended"));
    const key = outboxKey();
    const done = new Promise<T>((resolve, reject) => this.waiters.set(key, { resolve: resolve as (v: unknown) => void, reject }));
    void this.turn(async () => {
      const db = await this.cache();
      const was = await db.get<Entry>("records", item.id);
      await show?.(db);
      // Not queued (the outbox write failed): put back what `show` changed, in the same turn, before the next change.
      await db.put("outbox", key, item).catch(async (e) => {
        await (was ? db.put("records", item.id, was) : db.del("records", item.id));
        this.changed();
        throw e;
      });
    })
      .then(() => this.tryFlush())
      .then(() => {
        const w = this.waiters.get(key);
        if (!w) return;
        // This page's flush is running: it sends the change and answers (unless the change came from its onConflict,
        // which it is waiting on).
        if (this.draining && !this.asking) return void (w.offline ??= offline);
        // Still queued: offline, or in another tab's flush. The change stays in the outbox until it goes.
        this.waiters.delete(key);
        w.resolve(offline());
      }, (e) => this.settle(key, e, true));
    return done;
  }

  /** Send what is queued, in order, one at a time, until it is empty or a change can't reach the vault. One flush
   *  per sign-in at a time, across this page's sessions and the app's tabs (a Web Lock), and each change is read
   *  from the outbox just before it goes, so none goes twice. This waits for the lock; writes don't (tryFlush). */
  flush(): Promise<void> {
    return withLock(`${this.name}:outbox`, () => this.drain(), this.o.locks);
  }

  /** Flush now if no one else is; otherwise leave it to them, and to one flush queued after them. Never waits on
   *  another flush, so a stalled tab can't hold up this one's writes, and a write made from onConflict can't
   *  deadlock the flush that called it. */
  async tryFlush(): Promise<void> {
    if (await tryLock(`${this.name}:outbox`, () => this.drain(), this.o.locks)) return;
    // Cleared once it holds the lock: a change queued after that point gets a flush of its own.
    if (this.next) return;
    const p: Promise<void> = withLock(`${this.name}:outbox`, () => ((this.next = null), this.drain()), this.o.locks)
      .catch(() => {})
      .finally(() => this.next === p && (this.next = null));
    this.next = p;
  }

  private async drain(): Promise<void> {
    this.draining = true;
    try {
      const db = await this.cache();
      for (;;) {
        const batch = await outbox(db);
        if (!batch.length) return void (this.lastError = null);
        for (const [key] of batch) {
          if (this.ended) return;
          // Read again just before it goes: another tab's flush may have sent it since.
          const item = await db.get<OutboxItem>("outbox", key);
          if (!item) continue;
          const c = this.collectionFor();
          try {
            const result = await c.send(item, key);
            await db.del("outbox", key);
            this.settle(key, result, false);
          } catch (e) {
            if (retryable(e)) return void (this.lastError = e as ConnectError);
            // A newer session of this sign-in shares the cache (and its outbox): it sends the change, so leave it.
            if (e instanceof EndedError && this.heldElsewhere()) return;
            await db.del("outbox", key);
            await c.revert(item);
            this.settle(key, e, true);
            if (e instanceof EndedError) return;
          }
        }
      }
    } finally {
      this.draining = false;
      // After any frame being handled, which may have found a change still queued.
      this.inOrder(() => this.recheck());
      // Changes left to this flush that it didn't get to: pending, as offline.
      for (const [key, w] of this.waiters) if (w.offline) this.waiters.delete(key), w.resolve(w.offline());
    }
  }

  /** Ids with a change still queued. */
  async queued(): Promise<Set<string>> {
    const db = await this.cache();
    return new Set((await db.all<OutboxItem>("outbox")).map(([, i]) => i.id));
  }

  /** A clash is settled: keep the decision in the outbox, in place of the change it settles, so that is what goes if
   *  the vault can't be reached now. */
  async decide(key: string, item: OutboxItem, now: ParachuteRecord): Promise<void> {
    await (await this.cache()).put("outbox", key, item);
    const w = this.waiters.get(key);
    if (w) w.offline = () => ({ record: { ...applyPatch(now, item.data as Patch), pending: true }, rejected: item.rejected });
  }

  private settle(key: string, v: unknown, failed: boolean): void {
    const w = this.waiters.get(key);
    if (!w) return;
    this.waiters.delete(key);
    failed ? w.reject(v) : w.resolve(v);
  }

  /** Sends queued changes: any collection's, including ones queued before a reload, when none is open yet. */
  private writer: Collection | null = null;
  private collectionFor(): Collection {
    return (this.writer ??= new Collection(this, ""));
  }

  private last: Promise<unknown> = Promise.resolve();
  /** What reads the cache and then writes it, one at a time: live frames (across this session's sockets), new changes,
   *  the vault's answers. Never wait for the vault in here. */
  turn<T>(f: () => Promise<T>): Promise<T> {
    const p = this.last.then(f);
    this.last = p.catch(() => {});
    return p;
  }
  inOrder(f: () => Promise<void>): void {
    this.turn(f).catch(() => {});
  }

  /** Ids a live `remove` came for that couldn't be settled then: a local change was queued, or the read failed. */
  readonly unsure = new Set<string>();

  /** Read those again, after each flush (so at each sync too), but for the ones still queued. */
  private async recheck(): Promise<void> {
    if (!this.unsure.size) return;
    const queued = await this.queued();
    for (const id of [...this.unsure]) if (!queued.has(id) && this.unsure.delete(id)) void this.collectionFor().reread(id);
  }

  /** Whether an open live line covers this record. */
  watches(r: ParachuteRecord): boolean {
    return [...this.collections].some((c) => c.covers(r));
  }

  /** Tell every collection a record changed. */
  changed(): void {
    for (const c of this.collections) c.emit();
  }
}

async function errorOf(r: Response): Promise<string | undefined> {
  try {
    const b = (await r.clone().json()) as { error?: unknown };
    return typeof b.error === "string" ? b.error : undefined;
  } catch {
    return undefined;
  }
}

/** The vault's record (or the socket's note, whose `tags` name its types too) in the record words. */
export function normalize(raw: any): ParachuteRecord {
  const r: ParachuteRecord = {
    id: raw.id,
    path: raw.path,
    body: raw.body ?? raw.content,
    fields: raw.fields ?? raw.metadata ?? {},
    tags: (raw.tags ?? []).filter((t: string) => !raw.types?.includes(t)),
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
  };
  if (raw.types) r.types = raw.types;
  if (r.body === undefined) delete r.body;
  return r;
}

/** Whether the cached copy `a` is newer than `b`. */
const newer = (a: ParachuteRecord | null | undefined, b: ParachuteRecord) => !!(a?.updatedAt && b.updatedAt && Date.parse(a.updatedAt) > Date.parse(b.updatedAt));

const fold = (path: string) => path.replace(/[A-Z]/g, (c) => c.toLowerCase());

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** Tag names as the vault stores them: without a leading "#", and no blank ones. */
const tagNames = (l: string[]) => l.map((t) => t.replace(/^[#\s]+/, "").trim()).filter(Boolean);

/** What the vault must change for an app that `saw` some tags and wants `to`, given the record as it is `now`. As
 *  `{add, remove}`, which is all the vault takes on a PATCH. A tag there that the app never saw stays, and so do the
 *  types. */
function tagOps(saw: string[], now: ParachuteRecord, to: string[]): { add: string[]; remove: string[] } {
  const was = tagNames(saw);
  const want = tagNames(to);
  return {
    add: want.filter((t) => ![...now.tags, ...(now.types ?? [])].includes(t)),
    remove: now.tags.filter((t) => was.includes(t) && !want.includes(t)),
  };
}

export function applyPatch(rec: ParachuteRecord, p: Patch): ParachuteRecord {
  const next: ParachuteRecord = { ...rec, fields: { ...rec.fields } };
  if (p.body !== undefined) next.body = p.body;
  if (p.tags) next.tags = [...p.tags];
  for (const [k, v] of Object.entries(p.fields ?? {})) v === null ? delete next.fields[k] : (next.fields[k] = v);
  return next;
}

/** Split a local patch by what the vault changed between `base` and `now`: the part to send, and the clashes. */
export function splitConflict(base: ParachuteRecord, now: ParachuteRecord, p: Patch, saw = base.tags): { free: Patch; clash: Patch; names: string[] } {
  const free: Patch = {};
  const clash: Patch = {};
  const names: string[] = [];
  // What the vault already holds is done, not a clash: the same change sent twice (two tabs) asks nobody.
  for (const [k, v] of Object.entries(p.fields ?? {})) {
    if (v === null ? (now.fields[k] ?? null) === null : same(now.fields[k], v)) continue;
    const theirs = !same(base.fields[k], now.fields[k]);
    const t = theirs ? (clash.fields ??= {}) : (free.fields ??= {});
    t[k] = v;
    if (theirs) names.push(k);
  }
  if (p.body !== undefined && p.body !== now.body) {
    if (base.body !== now.body) (clash.body = p.body), names.push("body");
    else free.body = p.body;
  }
  // Done when nothing is left to add or remove, unless someone added a tag since `base` that the list doesn't have.
  const want = tagNames(p.tags ?? []);
  if (p.tags && (Object.values(tagOps(saw, now, want)).flat().length || now.tags.some((t) => !want.includes(t) && !base.tags.includes(t)))) {
    // A name that is a type now was no tag, or is none any more: a live frame lists types too, and a tag can become one.
    if (!same(base.tags.filter((t) => !now.types?.includes(t)), now.tags)) (clash.tags = p.tags), names.push("tags");
    else free.tags = p.tags;
  }
  return { free, clash, names };
}

/** Two patches as one, `b` over `a`. */
function join(a: Patch, b: Patch): Patch {
  const p: Patch = { ...a, ...b, fields: { ...a.fields, ...b.fields } };
  if (!Object.keys(p.fields!).length) delete p.fields;
  return p;
}

/** What of a clash the app's answer says nothing about. */
function unanswered(clash: Patch, answer: Patch): Patch {
  const p = join(clash, {});
  if (answer.body !== undefined) delete p.body;
  if (answer.tags) delete p.tags;
  for (const k in answer.fields) delete p.fields?.[k];
  return join(p, {});
}

const recordAt = (id: string) => `/api/records/${encodeURIComponent(id)}`;

/** The queued changes, in the order they were made. */
const outbox = async (db: CacheDB) => (await db.all<OutboxItem>("outbox")).sort(([a], [b]) => (a < b ? -1 : 1));

const isEmpty = (p: Patch) => p.body === undefined && !p.tags && !Object.keys(p.fields ?? {}).length;

export class Collection {
  private listeners = new Set<(list: ParachuteRecord[]) => void>();
  private ws: WebSocketLike | null = null;
  private live = false;
  private retry = 0;
  private authTimer: ReturnType<typeof setTimeout> | undefined;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private syncing: Promise<void> | null = null;

  constructor(
    private s: Session,
    readonly type: string,
    readonly pathPrefix?: string,
  ) {}

  /** Whether a record belongs here: the type (or a subtype of it), under the folder if there is one. */
  has(r: ParachuteRecord): boolean {
    const t = this.type;
    return this.holds(r) && [...(r.types ?? []), ...r.tags].some((x) => x === t || x.startsWith(`${t}/`));
  }

  /** Whether a record is under the folder, which is all the live line filters by. Like the vault's lists, it ignores the case of A-Z. */
  private holds(r: ParachuteRecord): boolean {
    return !this.pathPrefix || fold(r.path ?? "").startsWith(fold(this.pathPrefix));
  }

  covers(r: ParachuteRecord): boolean {
    return this.ws?.readyState === 1 && this.holds(r);
  }

  /** The records here, from the cache, oldest first. */
  async list(): Promise<ParachuteRecord[]> {
    const db = await this.s.cache();
    return (await db.all<Entry>("records"))
      .map(([, e]) => e.rec)
      .filter((r) => this.has(r))
      .sort((a, b) => ((a.createdAt ?? "") + a.id < (b.createdAt ?? "") + b.id ? -1 : 1));
  }

  /** One record: the cache, else the vault. Undefined when neither has it. */
  async get(id: string): Promise<ParachuteRecord | undefined> {
    const e = await (await this.s.cache()).get<Entry>("records", id);
    if (e) return e.rec;
    if (this.s.ended) return undefined;
    const r = await this.read(id);
    if (r.status !== 200) return undefined;
    const rec = normalize(r.body);
    await this.store(rec);
    return rec;
  }

  /** The list now from the cache, then after each change. Starts syncing and the live socket. */
  subscribe(cb: (list: ParachuteRecord[]) => void): () => void {
    this.listeners.add(cb);
    void this.list().then(cb);
    if (!this.live && !this.s.ended) {
      this.live = true;
      this.openSocket();
    }
    return () => {
      this.listeners.delete(cb);
      if (!this.listeners.size) this.stopLive();
    };
  }

  emit(): void {
    if (!this.listeners.size) return;
    void this.list().then((l) => {
      for (const cb of this.listeners) cb(l);
    });
  }

  /** Bring the cache up to date: send the outbox, load what changed, and drop what is gone. */
  sync(): Promise<void> {
    return (this.syncing ??= this.doSync().finally(() => (this.syncing = null)));
  }

  private async doSync(): Promise<void> {
    await this.s.tryFlush();
    const db = await this.s.cache();
    const metaKey = `${this.type}|${this.pathPrefix ?? ""}`;
    const meta = await db.get<{ lastSeen?: string }>("meta", metaKey);
    // What the cache held before listing: only those can be judged gone. A record stored while the lists ran (a live
    // frame, a confirmed create) is newer than the lists and stays.
    const snapshot = async () => new Map((await db.all<Entry>("records")).map(([id, e]) => [id, e.server?.updatedAt]));
    let before = await snapshot();
    // Catch up from the newest change seen (inclusive: a tie at the same instant is read again, harmlessly).
    const changed = await this.page({ include_body: "true", ...(meta?.lastSeen ? { "meta[updated_at][gte]": meta.lastSeen } : {}) });
    let lastSeen = meta?.lastSeen;
    const queuedNow = await this.s.queued();
    for (const raw of changed) {
      await this.s.turn(async () => {
        const rec = normalize(raw);
        const e = await db.get<Entry>("records", rec.id);
        // Not over a local change (queued, or made since), and not over a newer copy a live frame brought meanwhile.
        const later = (a?: string) => !!(a && rec.updatedAt && Date.parse(a) > Date.parse(rec.updatedAt));
        const newer = later(e?.server?.updatedAt);
        if (!queuedNow.has(rec.id) && !e?.rec.pending && !newer) await this.store(rec);
        // Skipped for a local change (pending, or queued): keep the vault's copy for a revert, as a live frame does
        // (catch-up won't list it again), unless a live frame already kept a newer one.
        else if (e && (e.rec.pending || queuedNow.has(rec.id)) && !newer && !later(e.next?.updatedAt)) await db.put("records", rec.id, { ...e, next: rec } satisfies Entry);
        if (rec.updatedAt && (!lastSeen || Date.parse(rec.updatedAt) > Date.parse(lastSeen))) lastSeen = rec.updatedAt;
      });
    }
    // Deletions (B7): no scoped "deleted since" feed exists yet, so list the ids still here and drop the rest. A record
    // moved out of the folder looks the same, and is dropped the same.
    // On a catch-up the id list is a second call: judge by what the cache held just before it, so what the changed
    // pass just stored is judged too, and what arrives during it is not.
    if (meta?.lastSeen) before = await snapshot();
    const ids = new Set(
      meta?.lastSeen ? (await this.page({ include_body: "false", include_fields: "false" })).map((r: { id: string }) => r.id) : changed.map((r: { id: string }) => r.id),
    );
    const queued = await this.s.queued();
    for (const [id, e] of await db.all<Entry>("records")) {
      if (this.has(e.rec) && !ids.has(id) && !queued.has(id) && before.has(id) && before.get(id) === e.server?.updatedAt) await db.del("records", id);
    }
    await db.put("meta", metaKey, { lastSeen });
    this.s.changed();
  }

  /** Every record here that matches `extra`, paged by cursor (oldest change first). */
  private async page(extra: Record<string, string>): Promise<any[]> {
    const out: any[] = [];
    let cursor = "";
    for (;;) {
      const q = new URLSearchParams({ type: this.type, limit: String(PAGE), cursor, ...extra });
      if (this.pathPrefix) q.set("path_prefix", this.pathPrefix);
      const r = await this.s.api("GET", `/api/records?${q}`);
      if (r.status !== 200) throw new ConnectError("sync_failed", `The vault answered ${r.status} to a list`, r.status, r.body);
      const recs: any[] = r.body.records ?? [];
      out.push(...recs);
      if (recs.length < PAGE || !r.body.next_cursor) return out;
      cursor = r.body.next_cursor;
    }
  }

  private async store(rec: ParachuteRecord, local?: ParachuteRecord): Promise<void> {
    await (await this.s.cache()).put("records", rec.id, { rec: local ?? rec, server: rec } satisfies Entry);
  }

  /** The vault's copy into the cache, shown with the changes still queued for it (all but `sent`), in order. Not at
   *  all when the last of them deletes it. */
  private under(rec: ParachuteRecord, sent?: string): Promise<void> {
    return this.s.turn(async () => {
      const db = await this.s.cache();
      let local: ParachuteRecord | null = rec;
      for (const [key, i] of await outbox(db)) {
        if (i.id !== rec.id || key === sent) continue;
        // A delete is queued: hidden, but the delete keeps this copy, the base of any change queued before it.
        if (i.op === "remove") (local = null), await db.put("outbox", key, { ...i, data: { ...i.data, server: rec, next: undefined } });
        else local = { ...applyPatch(local ?? rec, i.data as Patch), pending: true };
      }
      await (local ? this.store(rec, local) : db.del("records", rec.id));
      this.s.changed();
    });
  }

  /** Make a record. Its id is made here, so a retry after a lost reply can't make a second one. */
  async create(input: { id?: string; path?: string; body?: string; fields?: Record<string, unknown>; tags?: string[] } = {}): Promise<ParachuteRecord> {
    const id = input.id ?? ulid();
    const path = input.path ?? (this.pathPrefix ? `${this.pathPrefix}${id}` : undefined);
    const data: Record<string, unknown> = { id, types: [this.type] };
    if (path) data.path = path;
    if (input.body !== undefined) data.body = input.body;
    if (input.fields) data.fields = input.fields;
    if (input.tags) data.tags = input.tags;
    const local: ParachuteRecord = { id, path, body: input.body, fields: input.fields ?? {}, tags: input.tags ?? [], types: [this.type], pending: true };
    return this.s.enqueue({ op: "create", id, data }, () => local, async (db) => {
      // Over a copy of the vault's already here (an id that may be taken), keep it: a refusal goes back to it.
      await db.put("records", id, { server: null, ...(await db.get<Entry>("records", id)), rec: local } satisfies Entry);
      this.s.changed();
    });
  }

  /** Change some of a record. Always sends `if_updated_at`; never `force`. */
  async update(id: string, patch: Patch): Promise<UpdateResult> {
    const item: OutboxItem = { op: "update", id, data: patch };
    let local: ParachuteRecord | undefined;
    const go = () =>
      this.s.enqueue(item, () => ({ record: local!, rejected: null }), async (db) => {
        const e = await db.get<Entry>("records", id);
        if (!e) throw new ConnectError("not_found", `No record ${id}`, 404);
        item.saw = [...e.rec.tags, ...(e.server?.tags ?? [])];
        local = { ...applyPatch(e.rec, patch), pending: true };
        await db.put("records", id, { ...e, rec: local } satisfies Entry);
        this.s.changed();
      });
    // Not in the cache: read it from the vault, then again. Not first, or a change made right after would overtake this.
    return go().catch(async (e) => {
      if (local || !(await this.get(id))) throw e;
      return go();
    });
  }

  /** Delete a record. */
  async remove(id: string): Promise<void> {
    const item: OutboxItem = { op: "remove", id };
    await this.s.enqueue(item, () => undefined, async (db) => {
      item.data = (await db.get<Entry>("records", id)) as unknown as Patch;
      await db.del("records", id);
      this.s.changed();
    });
  }

  /** A change the vault refused, or can no longer be sent: back to the vault's last word. */
  async revert(item: OutboxItem): Promise<void> {
    const db = await this.s.cache();
    const now = await db.get<Entry>("records", item.id);
    // A refused delete whose record was read back since: that copy is the newer one.
    if (item.op === "remove" && now) return;
    const e = item.op === "remove" ? (item.data as unknown as Entry | undefined) : now;
    const last = e?.next ?? e?.server;
    if (last) return this.under(last);
    await db.del("records", item.id);
    this.s.changed();
  }

  /** Send one queued change to the vault. Throws ConnectError "offline" to leave it queued. */
  async send(item: OutboxItem, key: string): Promise<unknown> {
    const db = await this.s.cache();
    const at = recordAt(item.id);
    if (item.op === "remove") {
      const r = await this.s.api("DELETE", at);
      later(r);
      if (r.status !== 200 && r.status !== 404) {
        await this.refetch(item.id);
        throw new ConnectError(r.body?.error_type ?? "delete_refused", `The vault refused the delete (${r.status})`, r.status, r.body);
      }
      return undefined;
    }
    if (item.op === "create") {
      // Noted just before it goes (the token in hand): a taken id is only ever this change's own when an earlier try
      // of it may have landed.
      if (!item.tried) {
        await this.s.keeper.access();
        await db.put("outbox", key, { ...item, tried: true });
      }
      const r = await this.s.api("POST", "/api/records", item.data);
      later(r);
      if (r.status === 201 || r.status === 200) return this.confirm(normalize(r.body), key);
      if (r.status === 409 && r.body?.error === "id_conflict" && item.tried) {
        // A retry whose first try landed: the record is ours only if we can read it (a hidden record's id is taken too).
        const back = await this.s.api("GET", at);
        if (back.status === 200) return this.confirm(normalize(back.body), key);
        // The id is taken. Busy or failing (5xx, 408, 429): it may well be ours, so ask again later rather than lose
        // it. Any other answer (hidden: 403, gone: 404) means the id isn't ours.
        if (back.status >= 500 || back.status === 408 || back.status === 429) {
          throw new ConnectError("offline", `The vault answered ${back.status}; will retry`, back.status);
        }
      }
      // Refused: the flush reverts the cache (to the vault's copy, when it had one).
      throw new ConnectError(r.body?.error_type ?? r.body?.error ?? "create_refused", `The vault refused the record (${r.status})`, r.status, r.body);
    }
    // update
    for (let tries = 0; ; tries++) {
      const patch = item.data as Patch;
      let { saw, rejected = null } = item;
      // Deleted here since (a delete is queued behind it): the delete keeps the vault's last copy, so this still goes
      // against what it was made on, never against whatever the vault holds now.
      const base =
        item.base ??
        (await db.get<Entry>("records", item.id))?.server ??
        ((await outbox(db)).find(([, i]) => i.id === item.id && i.op === "remove")?.[1].data as Entry | undefined)?.server;
      if (!base) throw new ConnectError("not_found", `No record ${item.id}`, 404);
      // Read again first: a tag made a type, or renamed, doesn't move `updatedAt`, and removing a type's name from `tags`
      // takes the type off. If anything else changed since `base`, the PATCH meets a 409 as always. Between this read
      // and the PATCH the same can still happen to a tag being removed, and nothing here can tell: only the vault can
      // close that (move `updatedAt`, or a `tags.remove` that leaves types alone).
      const tags = patch.tags && tagOps(saw ?? base.tags, await this.mustGet(item.id), patch.tags);
      const r = await this.s.api("PATCH", at, { ...patch, tags, if_updated_at: base.updatedAt });
      later(r);
      if (r.status === 200) {
        const rec = normalize(r.body);
        await this.confirm(rec, key);
        return { record: rec, rejected } satisfies UpdateResult;
      }
      if (r.status !== 409 || tries >= 3) {
        await this.refetch(item.id);
        throw new ConnectError(r.body?.error_type ?? "update_refused", `The vault refused the change (${r.status})`, r.status, r.body);
      }
      // Someone else changed it first. Keep both where they touched different things; ask the app where they clash.
      const now = await this.mustGet(item.id);
      const { free, clash, names } = splitConflict(base, now, patch, saw);
      let answer: Patch | null | undefined;
      if (names.length) {
        this.s.asking = true;
        try {
          answer = await this.s.onConflict?.({ id: item.id, local: join(clash, {}), server: now, fields: names });
        } finally {
          this.s.asking = false;
        }
      }
      // As it goes over the wire: a part given as undefined isn't answered.
      const decided: Patch = JSON.parse(JSON.stringify(answer ?? {}));
      rejected = join(unanswered(rejected ?? {}, decided), unanswered(clash, decided));
      if (isEmpty(rejected)) rejected = null;
      if (decided.tags) saw = now.tags;
      const data = join(free, decided);
      item = { ...item, data, saw, rejected, base: now };
      await this.s.decide(key, item, now);
      if (isEmpty(data)) {
        await this.confirm(now, key);
        return { record: now, rejected } satisfies UpdateResult;
      }
      await this.under(now);
    }
  }

  private read(id: string): Promise<Reply> {
    return this.s.api("GET", recordAt(id));
  }

  /** The vault's copy now; throws when it can't be read. */
  private async mustGet(id: string): Promise<ParachuteRecord> {
    const r = await this.read(id);
    later(r);
    if (r.status === 404) await (await this.s.cache()).del("records", id);
    if (r.status !== 200) throw new ConnectError(r.status === 404 ? "not_found" : (r.body?.error_type ?? "read_refused"), `Couldn't read record ${id} (${r.status})`, r.status, r.body);
    return normalize(r.body);
  }

  private async refetch(id: string): Promise<void> {
    const r = await this.read(id).catch(() => null);
    const db = await this.s.cache();
    if (r?.status === 200) await this.store(normalize(r.body));
    else if (r?.status === 404) await db.del("records", id);
    this.s.changed();
  }

  /** The vault's word on a record we wrote (`sent`): it is the cached copy now, under any later change still queued. */
  private async confirm(rec: ParachuteRecord, sent: string): Promise<ParachuteRecord> {
    await this.under(rec, sent);
    return rec;
  }

  // ── live ────────────────────────────────────────────────────────────────────────────────────────────────

  stopLive(): void {
    this.live = false;
    clearTimeout(this.authTimer);
    clearTimeout(this.reconnectTimer);
    const ws = this.ws;
    this.ws = null;
    if (ws && ws.readyState <= 1) ws.close(1000, "done");
  }

  private openSocket(): void {
    if (!this.live || this.s.ended) return;
    // Filtered by folder only: a door on 0.9.1 or older announces the first record of a new type with `types: []` and
    // the name in `tags`, so a `?type=` socket there misses it. The type is checked here, by has().
    const q = new URLSearchParams({ snapshot: "none" });
    if (this.pathPrefix) q.set("path_prefix", this.pathPrefix);
    let ws: WebSocketLike;
    try {
      ws = this.s.socket(`${this.s.vault.url.replace(/^http/, "ws")}/api/subscribe?${q}`);
    } catch {
      // No WebSocket here: no live updates, but load the records once.
      this.live = false;
      void this.sync().catch(() => {});
      return;
    }
    this.ws = ws;
    let token = "";
    const auth = async () => {
      if (this.ws !== ws) return;
      try {
        token = await this.s.keeper.access();
        if (this.ws !== ws || ws.readyState !== 1) return;
        ws.send(JSON.stringify({ type: "auth", token }));
        // Re-authenticate before this token expires, so the socket outlives it.
        const exp = this.s.keeper.own?.expiresAt ?? 0;
        clearTimeout(this.authTimer);
        this.authTimer = setTimeout(() => void auth(), Math.max(5_000, exp - Date.now() - 50_000));
      } catch {}
    };
    ws.onopen = async () => {
      await auth();
      // Live frames start now; catch up on what changed before it.
      this.sync().then(
        () => (this.retry = 0),
        () => {},
      );
    };
    ws.onmessage = (ev: { data: unknown }) => this.s.inOrder(() => this.onFrame(String(ev.data)));
    ws.onerror = () => {};
    ws.onclose = async (ev: { code: number }) => {
      if (this.ws !== ws) return;
      this.ws = null;
      clearTimeout(this.authTimer);
      if (!this.live) return;
      // 4403: this sign-in may not watch this any more; 4400: a protocol error a retry won't fix.
      if (ev.code === 4403 || ev.code === 4400) return void (this.live = false);
      if (ev.code === 4401) {
        // Expired, revoked, or the grant ended. A fresh token tells which: a refused refresh ends access.
        try {
          await this.s.keeper.refresh(token);
          await this.s.api("GET", "/api/vault");
        } catch (e) {
          if (e instanceof EndedError) return;
        }
      }
      const wait = Math.min(30_000, 1000 * 2 ** this.retry++);
      this.reconnectTimer = setTimeout(() => this.openSocket(), wait);
    };
  }

  private async onFrame(text: string): Promise<void> {
    let f: any;
    try {
      f = JSON.parse(text);
    } catch {
      return; // "pong"
    }
    if (f.type === "upsert" && f.note) return this.take(normalize(f.note));
    if (f.type !== "remove" || !f.id) return;
    // The vault sends this for every changed record outside the line's folder, as well as for one that left it or was
    // deleted. If the cache has the record in this folder, it is gone from here. If not, another live line says what
    // became of it; with none, ask the vault.
    const e = await (await this.s.cache()).get<Entry>("records", f.id);
    if (!e) return;
    const rec = e.next ?? e.server ?? e.rec;
    if (this.holds(rec)) await this.drop(f.id);
    else if (!this.s.watches(rec)) void this.reread(f.id);
  }

  /** The vault's copy of a record, from a live frame or a read: into the cache, unless what is there is newer. */
  private async take(rec: ParachuteRecord): Promise<void> {
    const db = await this.s.cache();
    const queued = (await this.s.queued()).has(rec.id);
    // Read right before writing, so a confirm or edit that landed meanwhile isn't overwritten.
    const e = await db.get<Entry>("records", rec.id);
    if (newer(e?.next ?? e?.server, rec)) return;
    // A local change is queued: keep the base it was made against, so its PATCH meets the vault's 409 and the merge
    // (or onConflict) decides, rather than silently writing over this change. No entry: a delete is queued, and the
    // record must not come back.
    if (queued) return e && void (await db.put("records", rec.id, { ...e, next: rec } satisfies Entry));
    // Not ours, but cached: another collection's, or one that just lost our type. This copy says where it belongs.
    if (!e && !this.has(rec)) return;
    await this.store(rec);
    this.s.changed();
  }

  /** Gone from here: out of the cache, unless a local change is queued. That keeps its base, as in take(). */
  private async drop(id: string): Promise<void> {
    const db = await this.s.cache();
    // "pending" too: an edit is in the cache a moment before it is in the outbox.
    if ((await this.s.queued()).has(id) || (await db.get<Entry>("records", id))?.rec.pending) return void this.s.unsure.add(id);
    await db.del("records", id);
    this.s.changed();
  }

  /** Ask the vault what became of a cached record. The answer waits its turn among the frames. */
  async reread(id: string): Promise<void> {
    const r = await this.read(id).catch(() => null);
    if (r?.status === 200) this.s.inOrder(() => this.take(normalize(r.body)));
    else if (r?.status === 404) this.s.inOrder(() => this.drop(id));
    else this.s.unsure.add(id);
  }
}
