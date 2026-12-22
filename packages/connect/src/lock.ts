// One refresh at a time. A rotating refresh token used twice ends its whole family once the door's 30-second grace
// has passed (door-contract tokens.ts), so two tabs or two requests refreshing at once must take turns. A Web Lock
// spans tabs; without one (an old browser, a worker without locks, Bun) an in-process queue serialises this page's
// own calls and the door's grace window covers the rest.

/** The Web Locks calls used here (navigator.locks has them): a plain request, and one that doesn't wait. */
export interface LockManagerLike {
  request<T>(name: string, cb: (lock: unknown) => Promise<T>): Promise<T>;
  request<T>(name: string, options: { ifAvailable?: boolean }, cb: (lock: unknown) => Promise<T>): Promise<T>;
}

const queues = new Map<string, Promise<unknown>>();
/** Holders and waiters per name, for the in-page queue. */
const busy = new Map<string, number>();

export function withLock<T>(name: string, fn: () => Promise<T>, locks: LockManagerLike | null = defaultLocks()): Promise<T> {
  if (locks) return locks.request(name, fn);
  busy.set(name, (busy.get(name) ?? 0) + 1);
  const prev = queues.get(name) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.then(
    () => {},
    () => {},
  );
  queues.set(name, tail);
  void tail.then(() => {
    busy.set(name, busy.get(name)! - 1);
    if (queues.get(name) === tail) queues.delete(name), busy.delete(name);
  });
  return run;
}

/** Run `fn` under the lock only if nobody holds or waits for it; resolves false, without waiting, if somebody does. */
export async function tryLock(name: string, fn: () => Promise<void>, locks: LockManagerLike | null = defaultLocks()): Promise<boolean> {
  if (locks) {
    return locks.request(name, { ifAvailable: true }, async (l) => (l ? (await fn(), true) : false));
  }
  if (busy.get(name)) return false;
  await withLock(name, fn, null);
  return true;
}

function defaultLocks(): LockManagerLike | null {
  const n = (globalThis as { navigator?: { locks?: LockManagerLike } }).navigator;
  return n?.locks && typeof n.locks.request === "function" ? n.locks : null;
}
