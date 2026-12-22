import { describe, expect, test } from "bun:test";
import { MemoryKV } from "./storage.ts";
import type { LockManagerLike } from "./lock.ts";
import { TokenKeeper, type Grant } from "./tokens.ts";

function door() {
  let n = 0;
  const spent = new Set<string>();
  const calls: string[] = [];
  const f = (async (_u: string, init: RequestInit) => {
    const r = new URLSearchParams(String(init.body)).get("refresh_token")!;
    calls.push(r);
    await Bun.sleep(5);
    // A rotating door outside its grace window: a spent refresh token ends the family.
    if (spent.has(r)) return new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 });
    spent.add(r);
    n++;
    return new Response(JSON.stringify({ access_token: `a${n}`, refresh_token: `r${n}`, expires_in: 900 }), { status: 200 });
  }) as unknown as typeof fetch;
  return { f, calls };
}

const grant = (over: Partial<Grant> = {}): Grant => ({
  access: "a0",
  refresh: "r0",
  expiresAt: Date.now() + 900_000,
  scope: "",
  vault: "v",
  vaultUrl: "https://d/vault/v",
  issuer: "https://d",
  door: "https://d",
  clientId: "c",
  tokenEndpoint: "https://d/oauth/token",
  sub: "u",
  id: "s1",
  ...over,
});

/** A tiny Web Locks stand-in shared by two "tabs": one holder per name at a time. */
function locks() {
  const q = new Map<string, Promise<unknown>>();
  return {
    request(name: string, a: any, b?: any): Promise<any> {
      const cb = b ?? a;
      const run = (q.get(name) ?? Promise.resolve()).then(cb, cb);
      q.set(name, run.catch(() => {}));
      return run;
    },
  };
}

describe("refresh, one at a time", () => {
  test("ten requests that all got a 401 spend the refresh token once and share the new access token", async () => {
    const d = door();
    const kv = new MemoryKV();
    const k = new TokenKeeper(kv, "g", d.f, null);
    k.save(grant());
    const got = await Promise.all(Array.from({ length: 10 }, () => k.refresh("a0")));
    expect(new Set(got)).toEqual(new Set(["a1"]));
    expect(d.calls).toEqual(["r0"]);
    expect(k.isEnded).toBe(false);
  });

  test("two tabs (two keepers on one storage, one Web Lock) refresh once between them", async () => {
    const d = door();
    const kv = new MemoryKV();
    const l = locks();
    const tab1 = new TokenKeeper(kv, "g", d.f, l);
    const tab2 = new TokenKeeper(kv, "g", d.f, l);
    tab1.save(grant({ expiresAt: Date.now() + 10_000 })); // inside the renew-early minute
    const [a, b] = await Promise.all([tab1.access(), tab2.access()]);
    expect([a, b]).toEqual(["a1", "a1"]);
    expect(d.calls).toEqual(["r0"]);
  });

  test("without the lock the same race replays the refresh token and ends the sign-in (what the lock prevents)", async () => {
    const d = door();
    const kv = new MemoryKV();
    const noLock = { request: (_: string, a: any, b?: any) => (b ?? a)({}) } as LockManagerLike;
    const tab1 = new TokenKeeper(kv, "g", d.f, noLock);
    const tab2 = new TokenKeeper(kv, "g", d.f, noLock);
    tab1.save(grant({ expiresAt: Date.now() + 10_000 }));
    const r = await Promise.allSettled([tab1.access(), tab2.access()]);
    expect(d.calls).toEqual(["r0", "r0"]);
    expect(r.some((x) => x.status === "rejected")).toBe(true);
  });

  test("a refused refresh ends the sign-in once: tokens cleared, every listener told", async () => {
    const kv = new MemoryKV();
    const refused = (async () => new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 })) as unknown as typeof fetch;
    const k = new TokenKeeper(kv, "g", refused, null);
    k.save(grant());
    const reasons: string[] = [];
    k.onEnded((r) => reasons.push(r));
    k.onEnded((r) => reasons.push(`second ${r}`));
    await expect(k.refresh("a0")).rejects.toMatchObject({ code: "ended" });
    await expect(k.access()).rejects.toMatchObject({ code: "ended" });
    expect(kv.getItem("g")).toBeNull();
    expect(k.isEnded).toBe(true);
    expect(reasons).toEqual(["invalid_grant", "second invalid_grant"]);
    // An ended keeper stays ended; a new sign-in gets a new keeper.
    k.save(grant({ refresh: "r9" }));
    expect(k.isEnded).toBe(true);
    const next = new TokenKeeper(kv, "g", refused, null);
    next.save(grant({ refresh: "r9" }));
    expect(next.isEnded).toBe(false);
  });

  test("a door that can't be reached doesn't end the sign-in", async () => {
    const kv = new MemoryKV();
    const k = new TokenKeeper(kv, "g", (async () => {
      throw new TypeError("offline");
    }) as unknown as typeof fetch, null);
    k.save(grant());
    await expect(k.refresh("a0")).rejects.toMatchObject({ code: "unreachable" });
    expect(k.isEnded).toBe(false);
    expect(kv.getItem("g")).not.toBeNull();
  });
});

test("after another tab renews the same sign-in, own carries the new expiry (the live socket re-auths by it)", async () => {
  const kv = new MemoryKV();
  const k = new TokenKeeper(kv, "g", door().f, null);
  k.save(grant({ expiresAt: Date.now() + 120_000 }));
  const later = Date.now() + 900_000;
  kv.setItem("g", JSON.stringify(grant({ access: "a-tab2", refresh: "r-tab2", expiresAt: later })));
  expect(await k.access()).toBe("a-tab2");
  expect(k.own!.expiresAt).toBe(later);
  expect(k.own!.refresh).toBe("r-tab2");
});

test("end() clears its own sign-in even after another tab renewed it, but never a fresh sign-in by the same person", () => {
  for (const [stored, cleared] of [[grant({ access: "a-renewed", refresh: "r-renewed" }), true], [grant({ access: "a-new", id: "s2" }), false]] as const) {
    const kv = new MemoryKV();
    const k = new TokenKeeper(kv, "g", door().f, null);
    k.save(grant());
    kv.setItem("g", JSON.stringify(stored));
    k.end("grant_ended");
    expect(kv.getItem("g") === null).toBe(cleared);
  }
});
