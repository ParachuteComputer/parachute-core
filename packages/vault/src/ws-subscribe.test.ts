/**
 * Live-query WebSocket binding — RAW Bun WS-client integration test
 * (WS-hibernation migration Phase 3, self-host door). Spins up a real
 * `Bun.serve` wired with the production `createSubscribeWsBinding` handlers +
 * upgrade decision, then drives a REAL `new WebSocket(...)` client through the
 * wire contract: first-message auth handshake, chunked snapshot, single-writer
 * live upsert/remove, ping/pong, the close codes (4400/4401/4403/4408/4503),
 * re-auth narrow-or-equal, and the per-vault cap.
 *
 * This is the self-host proof that the SERVER speaks the contract. The
 * raw-client-THROUGH-the-hub-bridge check (the risky proxy seam) is a separate
 * live verification recorded in the PR body; the full browser E2E is Phase 4.
 */
import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { rmSync } from "fs";
import { generateMcpTools } from "../core/src/mcp.ts";
import { SqliteStore } from "../core/src/store.ts";
import { getVaultStore, clearVaultStoreCache } from "./vault-store.ts";
import { vaultDir, writeVaultConfig, type VaultConfig } from "./config.ts";
import type { AuthResult } from "./auth.ts";
import { handleNotes } from "./routes.ts";
import { SubscriptionManager } from "./subscriptions.ts";
import { createSubscribeWsBinding, isWebSocketUpgrade, type SubscribeWsData } from "./ws-server.ts";

const VAULT = `ws-subscribe-${crypto.randomUUID()}`;

let store: SqliteStore;
let manager: SubscriptionManager;
let servers: Array<ReturnType<typeof Bun.serve>> = [];

const vaultConfig = { name: VAULT, created_at: new Date().toISOString(), api_keys: [] } as unknown as VaultConfig;

/** A stub auth seam keyed on the Bearer token, exercising every close-code path
 *  without a live hub JWKS. Mirrors the AuthResult the real seam returns. */
/** Tokens the fake hub has revoked (a key revoked, a member removed, a password reset): refused from now on. */
const revoked = new Set<string>();

async function fakeAuth(req: Request, _cfg: VaultConfig): Promise<{ error: Response } | AuthResult> {
  const header = req.headers.get("authorization") ?? "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (revoked.has(token)) return { error: Response.json({ error: "Unauthorized", message: "token has been revoked" }, { status: 401 }) };
  // `exp:<ms since epoch>:<anything>`: a read token that expires then, refused after it as the real seam does.
  if (token.startsWith("exp:")) {
    const exp = Number(token.split(":")[1]);
    if (Date.now() >= exp) return { error: Response.json({ error: "Unauthorized", message: "token expired" }, { status: 401 }) };
    return { permission: "read", scopes: ["vault:read"], legacyDerived: false, scoped_tags: null, vault_name: null, caller_jti: token, expires_at: exp, actor: "test", via: "api" };
  }
  const mk = (scopes: string[], scoped_tags: string[] | null = null): AuthResult => ({
    permission: "full",
    scopes,
    legacyDerived: false,
    scoped_tags,
    vault_name: null,
    caller_jti: null,
    actor: "test",
    via: "api",
  });
  switch (token) {
    case "admin":
      return mk(["vault:admin", "vault:write", "vault:read"]);
    case "good":
    case "readonly":
      return mk(["vault:read"]);
    case "noscope":
      return mk([]); // authenticates but grants no read → 4403
    case "scoped-eng":
    case "scoped-eng-2": // same tag-scope as scoped-eng (a normal refresh)
      return mk(["vault:read"], ["work/eng"]);
    case "scoped-sales":
      return mk(["vault:read"], ["work/sales"]); // a DIFFERENT tag-scope
    case "pinned-none": // same verb, no tag scope, but follows none of the vault's skills (T-641 K2)
      return { ...mk(["vault:read"]), skills_pin: "none" };
    case "forbidden":
      return { error: Response.json({ error: "Forbidden" }, { status: 403 }) };
    case "unavailable": // the hub's keys or revocation list couldn't be read (T-1003)
      return { error: Response.json({ error: "Service Unavailable", retryable: true }, { status: 503 }) };
    default:
      return { error: Response.json({ error: "Unauthorized" }, { status: 401 }) };
  }
}

function makeServer(overrides: Parameters<typeof createSubscribeWsBinding>[0] = {}) {
  const binding = createSubscribeWsBinding({
    getStore: () => store,
    getVaultConfig: () => vaultConfig,
    manager,
    authenticate: fakeAuth,
    ...overrides,
  });
  const server = Bun.serve({
    port: 0,
    websocket: binding.handlers,
    fetch(req, server) {
      const url = new URL(req.url);
      if (isWebSocketUpgrade(req)) {
        const verdict = binding.tryUpgrade(req, server, url.pathname);
        if (verdict.kind === "upgraded") return undefined;
        if (verdict.kind === "response") return verdict.response;
      }
      return new Response("not found", { status: 404 });
    },
  });
  servers.push(server);
  return { server, binding };
}

/** Raw WS client handle. */
function connect(port: number, path: string) {
  const ws = new WebSocket(`ws://localhost:${port}${path}`);
  const queue: any[] = [];
  const waiters: Array<(m: any) => void> = [];
  let closeInfo: { code: number; reason: string } | null = null;
  const closeWaiters: Array<(c: { code: number; reason: string }) => void> = [];
  let opened = false;
  const openWaiters: Array<() => void> = [];

  ws.addEventListener("open", () => {
    opened = true;
    openWaiters.splice(0).forEach((r) => r());
  });
  ws.addEventListener("message", (e: MessageEvent) => {
    let m: any;
    try {
      m = JSON.parse(e.data as string);
    } catch {
      m = e.data;
    }
    const w = waiters.shift();
    if (w) w(m);
    else queue.push(m);
  });
  ws.addEventListener("close", (e: CloseEvent) => {
    closeInfo = { code: e.code, reason: e.reason };
    closeWaiters.splice(0).forEach((w) => w(closeInfo!));
  });
  ws.addEventListener("error", () => {
    /* a failed handshake surfaces as error → close; swallow */
  });

  const nextMessage = (ms = 3000): Promise<any> => {
    const q = queue.shift();
    if (q !== undefined) return Promise.resolve(q);
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("ws message timeout")), ms);
      waiters.push((m) => {
        clearTimeout(t);
        resolve(m);
      });
    });
  };

  return {
    ws,
    ready: (): Promise<void> => (opened ? Promise.resolve() : new Promise((r) => openWaiters.push(r))),
    send: (obj: unknown) => ws.send(typeof obj === "string" ? obj : JSON.stringify(obj)),
    nextMessage,
    /** Read snapshot frame(s) until done:true. Returns concatenated notes + frame count. */
    readSnapshot: async (ms = 3000): Promise<{ notes: any[]; frames: number }> => {
      const notes: any[] = [];
      let frames = 0;
      for (;;) {
        const m = await nextMessage(ms);
        expect(m.type).toBe("snapshot");
        notes.push(...m.notes);
        frames++;
        if (m.done) return { notes, frames };
      }
    },
    waitClose: (ms = 3000): Promise<{ code: number; reason: string }> => {
      if (closeInfo) return Promise.resolve(closeInfo);
      return new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error("ws close timeout")), ms);
        closeWaiters.push((c) => {
          clearTimeout(t);
          resolve(c);
        });
      });
    },
    close: () => ws.close(),
  };
}

/** Let deferred hook dispatch + handlers run. */
function settle(): Promise<void> {
  return new Promise((r) => setTimeout(r, 15));
}

beforeEach(() => {
  // Production scope resolution requires a store bound to a vault name.
  writeVaultConfig(vaultConfig);
  store = getVaultStore(VAULT);
  manager = new SubscriptionManager(store.hooks, { resolveVault: () => VAULT });
  servers = [];
  revoked.clear();
});

afterEach(async () => {
  for (const s of servers) s.stop(true);
  await settle();
  manager.shutdown();
  clearVaultStoreCache();
  rmSync(vaultDir(VAULT), { recursive: true, force: true });
});

describe("WS live-query — handshake + snapshot", () => {
  it("authenticates via first message and receives the scoped snapshot", async () => {
    await store.createNote("hello", { tags: ["chat"] });
    await store.createNote("nope", { tags: ["other"] });
    const { server } = makeServer();

    const h = connect(server.port, `/vault/${VAULT}/api/subscribe?tag=chat`);
    await h.ready();
    h.send({ type: "auth", token: "good" });

    const snap = await h.readSnapshot();
    expect(snap.frames).toBe(1);
    expect(snap.notes.length).toBe(1);
    expect(snap.notes[0].content).toBe("hello");
    h.close();
  });

  it("delivers a chunked snapshot the client reassembles (> chunk-max notes)", async () => {
    for (let i = 0; i < 205; i++) await store.createNote(`n${i}`, { tags: ["chat"] });
    const { server } = makeServer();

    const h = connect(server.port, `/vault/${VAULT}/api/subscribe?tag=chat`);
    await h.ready();
    h.send({ type: "auth", token: "good" });

    const snap = await h.readSnapshot();
    expect(snap.frames).toBeGreaterThan(1); // chunked across the 200-note bound
    expect(snap.notes.length).toBe(205);
    h.close();
  });
});

describe("WS live-query — live events", () => {
  it("emits upsert on a matching insert after ready", async () => {
    const { server } = makeServer();
    const h = connect(server.port, `/vault/${VAULT}/api/subscribe?tag=chat`);
    await h.ready();
    h.send({ type: "auth", token: "good" });
    await h.readSnapshot();

    await store.createNote("live one", { tags: ["chat"] });
    const m = await h.nextMessage();
    expect(m.type).toBe("upsert");
    expect(m.note.content).toBe("live one");
    h.close();
  });

  it("emits remove on delete", async () => {
    const note = await store.createNote("doomed", { tags: ["chat"] });
    const { server } = makeServer();
    const h = connect(server.port, `/vault/${VAULT}/api/subscribe?tag=chat`);
    await h.ready();
    h.send({ type: "auth", token: "good" });
    await h.readSnapshot();

    await store.deleteNote(note.id);
    const m = await h.nextMessage();
    expect(m.type).toBe("remove");
    expect(m.id).toBe(note.id);
    h.close();
  });

  it("does NOT push an insert that doesn't match the query", async () => {
    const { server } = makeServer();
    const h = connect(server.port, `/vault/${VAULT}/api/subscribe?tag=chat`);
    await h.ready();
    h.send({ type: "auth", token: "good" });
    await h.readSnapshot();

    await store.createNote("irrelevant", { tags: ["other"] });
    await settle();
    // No frame should have arrived — a nextMessage would time out. Prove it via
    // a matching insert landing as the NEXT (and only) message.
    await store.createNote("matches", { tags: ["chat"] });
    const m = await h.nextMessage();
    expect(m.type).toBe("upsert");
    expect(m.note.content).toBe("matches");
    h.close();
  });
});

describe("WS live-query — ping/pong liveness", () => {
  it("answers the literal ping with pong, subscription intact", async () => {
    const { server } = makeServer();
    const h = connect(server.port, `/vault/${VAULT}/api/subscribe?tag=chat`);
    await h.ready();
    h.send({ type: "auth", token: "good" });
    await h.readSnapshot();

    h.send("ping");
    const pong = await h.nextMessage();
    expect(pong).toBe("pong");

    // Subscription still live after the ping.
    await store.createNote("after ping", { tags: ["chat"] });
    const m = await h.nextMessage();
    expect(m.type).toBe("upsert");
    h.close();
  });
});

describe("WS live-query — close codes", () => {
  it("bad token → 4401", async () => {
    const { server } = makeServer();
    const h = connect(server.port, `/vault/${VAULT}/api/subscribe?tag=chat`);
    await h.ready();
    h.send({ type: "auth", token: "wrong" });
    expect((await h.waitClose()).code).toBe(4401);
  });

  it("auth error 503 (hub keys or revocations unreachable) → 4503, not 4401", async () => {
    const { server } = makeServer();
    const h = connect(server.port, `/vault/${VAULT}/api/subscribe?tag=chat`);
    await h.ready();
    h.send({ type: "auth", token: "unavailable" });
    expect(await h.waitClose()).toEqual({ code: 4503, reason: "auth failed" });
  });

  it("auth error 403 → 4403", async () => {
    const { server } = makeServer();
    const h = connect(server.port, `/vault/${VAULT}/api/subscribe?tag=chat`);
    await h.ready();
    h.send({ type: "auth", token: "forbidden" });
    expect((await h.waitClose()).code).toBe(4403);
  });

  it("authenticates but lacks read scope → 4403", async () => {
    const { server } = makeServer();
    const h = connect(server.port, `/vault/${VAULT}/api/subscribe?tag=chat`);
    await h.ready();
    h.send({ type: "auth", token: "noscope" });
    expect((await h.waitClose()).code).toBe(4403);
  });

  it("non-auth first message → 4400", async () => {
    const { server } = makeServer();
    const h = connect(server.port, `/vault/${VAULT}/api/subscribe?tag=chat`);
    await h.ready();
    h.send({ type: "upsert", note: {} });
    expect((await h.waitClose()).code).toBe(4400);
  });

  it("malformed first message → 4400", async () => {
    const { server } = makeServer();
    const h = connect(server.port, `/vault/${VAULT}/api/subscribe?tag=chat`);
    await h.ready();
    h.send("not-json-garbage");
    expect((await h.waitClose()).code).toBe(4400);
  });

  it("pending socket that never auths → 4408", async () => {
    const { server } = makeServer({ authDeadlineMs: 150 });
    const h = connect(server.port, `/vault/${VAULT}/api/subscribe?tag=chat`);
    await h.ready();
    // Send nothing — the deadline timer must close us.
    expect((await h.waitClose(2000)).code).toBe(4408);
  });
});

describe("WS live-query — tag-scope isolation (per-agent boundary)", () => {
  it("a tag-scoped token receives ONLY in-scope notes (snapshot + live)", async () => {
    await store.createNote("eng note", { tags: ["shared", "work/eng"] });
    await store.createNote("sales note", { tags: ["shared", "work/sales"] });
    const { server } = makeServer();
    // Unfiltered subscription: `shared` is OUT of this token's scope, and
    // since vault#675 a scoped token can no longer subscribe BY an
    // out-of-scope tag (it matches nothing, exactly like a nonexistent
    // tag). This test is about the RESULT filter, so it drops the tag
    // filter rather than probing across the scope boundary.
    const h = connect(server.port, `/vault/${VAULT}/api/subscribe`);
    await h.ready();
    h.send({ type: "auth", token: "scoped-eng" }); // scoped to work/eng

    const snap = await h.readSnapshot();
    expect(snap.notes.map((n: any) => n.content)).toEqual(["eng note"]); // sales filtered out

    // Live: an out-of-scope insert is SILENT; the next in-scope insert arrives.
    await store.createNote("sales live", { tags: ["shared", "work/sales"] });
    await settle();
    await store.createNote("eng live", { tags: ["shared", "work/eng"] });
    const m = await h.nextMessage();
    expect(m.type).toBe("upsert");
    expect(m.note.content).toBe("eng live");
    h.close();
  });

  it("re-auth with a CHANGED tag-scope → 4403 (forces a clean reconnect)", async () => {
    const { server } = makeServer();
    const h = connect(server.port, `/vault/${VAULT}/api/subscribe?tag=shared`);
    await h.ready();
    h.send({ type: "auth", token: "scoped-eng" });
    await h.readSnapshot();
    h.send({ type: "auth", token: "scoped-sales" }); // ["work/sales"] ≠ ["work/eng"]
    expect((await h.waitClose()).code).toBe(4403);
  });

  it("re-auth that DROPS tag-scoping (scoped → unscoped, same verb) → 4403", async () => {
    // The load-bearing case: verb-rank is unchanged (read→read), so ONLY the
    // tag-scope delta check catches this widen-the-scope-without-changing-verb.
    const { server } = makeServer();
    const h = connect(server.port, `/vault/${VAULT}/api/subscribe?tag=shared`);
    await h.ready();
    h.send({ type: "auth", token: "scoped-eng" });
    await h.readSnapshot();
    h.send({ type: "auth", token: "readonly" }); // scoped_tags null, still vault:read
    expect((await h.waitClose()).code).toBe(4403);
  });

  it("re-auth that CHANGES the skills pin (unpinned → \"none\", same verb) → 4403", async () => {
    // The subscription's skill visibility is frozen at register; only this check stops an
    // unpinned socket from streaming skill text to a token that may no longer see it.
    const { server } = makeServer();
    const h = connect(server.port, `/vault/${VAULT}/api/subscribe`);
    await h.ready();
    h.send({ type: "auth", token: "readonly" });
    await h.readSnapshot();
    h.send({ type: "auth", token: "pinned-none" });
    expect((await h.waitClose()).code).toBe(4403);
  });

  it("re-auth with the SAME tag-scope stays ready (normal refresh)", async () => {
    const { server } = makeServer();
    // Unfiltered, for the same reason as the isolation test above: since
    // vault#675 a scoped token subscribing BY the out-of-scope `shared`
    // matches nothing, which would mask the live delivery this asserts.
    const h = connect(server.port, `/vault/${VAULT}/api/subscribe`);
    await h.ready();
    h.send({ type: "auth", token: "scoped-eng" });
    await h.readSnapshot();
    h.send({ type: "auth", token: "scoped-eng-2" }); // identical ["work/eng"]
    await settle();
    // Still live + still correctly scoped: an in-scope write arrives, out-of-scope stays silent.
    await store.createNote("sales after refresh", { tags: ["shared", "work/sales"] });
    await settle();
    await store.createNote("eng after refresh", { tags: ["shared", "work/eng"] });
    const m = await h.nextMessage();
    expect(m.type).toBe("upsert");
    expect(m.note.content).toBe("eng after refresh");
    h.close();
  });
});

describe("WS live-query — vault#675: subscribing BY an out-of-scope tag is not an oracle", () => {
  /**
   * The one-shot query oracle (REST/MCP, covered in
   * `tag-scope-query-tag.test.ts`) has a live twin: subscribe to
   * `?tag=<guessed name>` and watch whether frames arrive. A note tagged
   * `["shared","work/eng"]` is admitted to a `work/eng` token via `work/eng`,
   * so pre-fix it landed in the snapshot of a `?tag=shared` subscription and
   * confirmed that `shared` exists. Post-fix an out-of-scope subscription tag
   * matches nothing — the same treatment a nonexistent tag gets.
   */
  it("out-of-scope subscription tag → empty snapshot AND no live frames, while an in-scope control socket sees the write", async () => {
    await store.createNote("eng note", { tags: ["shared", "work/eng"] });
    const { server } = makeServer();

    // The probe: names a tag outside its allowlist.
    const probe = connect(server.port, `/vault/${VAULT}/api/subscribe?tag=shared`);
    await probe.ready();
    probe.send({ type: "auth", token: "scoped-eng" });
    const snap = await probe.readSnapshot();
    expect(snap.notes).toEqual([]); // pre-fix: ["eng note"] — the oracle

    // The control: same token, same corpus, no cross-scope tag named.
    const control = connect(server.port, `/vault/${VAULT}/api/subscribe`);
    await control.ready();
    control.send({ type: "auth", token: "scoped-eng" });
    expect((await control.readSnapshot()).notes.map((n: any) => n.content)).toEqual(["eng note"]);

    // One write, both sockets live. The control receiving it is what makes
    // the probe's silence evidence rather than a race.
    await store.createNote("eng live", { tags: ["shared", "work/eng"] });
    const m = await control.nextMessage();
    expect(m.type).toBe("upsert");
    expect(m.note.content).toBe("eng live");
    await expect(probe.nextMessage(200)).rejects.toThrow(/timeout/);

    probe.close();
    control.close();
  });

  it("UNSCOPED control — an unscoped subscription to the same tag is unaffected", async () => {
    await store.createNote("eng note", { tags: ["shared", "work/eng"] });
    const { server } = makeServer();
    const h = connect(server.port, `/vault/${VAULT}/api/subscribe?tag=shared`);
    await h.ready();
    h.send({ type: "auth", token: "good" }); // no scoped_tags

    expect((await h.readSnapshot()).notes.map((n: any) => n.content)).toEqual(["eng note"]);
    h.close();
  });

  it("an IN-SCOPE subscription tag still matches — snapshot and live", async () => {
    await store.createNote("eng note", { tags: ["shared", "work/eng"] });
    const { server } = makeServer();
    const h = connect(server.port, `/vault/${VAULT}/api/subscribe?tag=work/eng`);
    await h.ready();
    h.send({ type: "auth", token: "scoped-eng" });

    expect((await h.readSnapshot()).notes.map((n: any) => n.content)).toEqual(["eng note"]);
    await store.createNote("eng live", { tags: ["work/eng"] });
    const m = await h.nextMessage();
    expect(m.type).toBe("upsert");
    expect(m.note.content).toBe("eng live");
    h.close();
  });
});

describe("WS live-query — re-auth (narrow-or-equal)", () => {
  it("a narrowing re-auth keeps the socket open", async () => {
    const { server } = makeServer();
    const h = connect(server.port, `/vault/${VAULT}/api/subscribe?tag=chat`);
    await h.ready();
    h.send({ type: "auth", token: "admin" }); // rank 2
    await h.readSnapshot();

    h.send({ type: "auth", token: "readonly" }); // rank 0 — narrow, allowed
    await settle();
    // Still live: a matching write arrives as an upsert (not a close).
    await store.createNote("still live", { tags: ["chat"] });
    const m = await h.nextMessage();
    expect(m.type).toBe("upsert");
    h.close();
  });

  it("a widening re-auth → 4403", async () => {
    const { server } = makeServer();
    const h = connect(server.port, `/vault/${VAULT}/api/subscribe?tag=chat`);
    await h.ready();
    h.send({ type: "auth", token: "readonly" }); // rank 0
    await h.readSnapshot();

    h.send({ type: "auth", token: "admin" }); // rank 2 — widen, refused
    expect((await h.waitClose()).code).toBe(4403);
  });
});

describe("WS live-query — bad query + cap", () => {
  it("rejects an unsupported query at upgrade with a 400 (never opens a socket)", async () => {
    const { server } = makeServer();
    // A raw fetch upgrade with a rejected query gets the byte-identical 400.
    const res = await fetch(`http://localhost:${server.port}/vault/${VAULT}/api/subscribe?search=hi`, {
      headers: { Upgrade: "websocket", Connection: "Upgrade", "Sec-WebSocket-Key": "x", "Sec-WebSocket-Version": "13" },
    });
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("UNSUPPORTED_SUBSCRIPTION_QUERY");
  });

  // vault#551 — literal-by-default search + `search_mode` are a
  // snapshot/REST-only concept (escaping happens in `core/src/notes.ts`
  // `searchNotes`, which the live matcher never calls). `search` itself
  // stays categorically unsupported for live subscriptions regardless of
  // mode — confirms `search_mode` doesn't accidentally open a bypass.
  it("rejects an unsupported query with search_mode present too — search_mode doesn't bypass the search rejection", async () => {
    const { server } = makeServer();
    const res = await fetch(`http://localhost:${server.port}/vault/${VAULT}/api/subscribe?search=hi&search_mode=advanced`, {
      headers: { Upgrade: "websocket", Connection: "Upgrade", "Sec-WebSocket-Key": "x", "Sec-WebSocket-Version": "13" },
    });
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("UNSUPPORTED_SUBSCRIPTION_QUERY");
  });

  it("refuses over the per-vault cap (503) and self-heals when a socket closes", async () => {
    const { binding } = makeServer({ maxSubscriptions: 2 });
    const fakeWs = (): { data: SubscribeWsData; close(): void; send(): void } => ({
      data: {
        vaultName: VAULT,
        rawQuery: "",
        state: "pending",
        grantedScopes: [],
        grantedTagScope: null,
        handle: null,
        authTimer: null,
      },
      close() {},
      send() {},
    });
    const ws1 = fakeWs();
    const ws2 = fakeWs();
    binding.handlers.open(ws1 as any);
    binding.handlers.open(ws2 as any);

    const req = new Request(`http://x/vault/${VAULT}/api/subscribe?tag=chat`, { headers: { upgrade: "websocket" } });
    const fakeServer = { upgrade: () => true } as any;
    const full = binding.tryUpgrade(req, fakeServer, `/vault/${VAULT}/api/subscribe`);
    expect(full.kind).toBe("response");
    expect((full as { response: Response }).response.status).toBe(503);

    // Free a slot → the next upgrade is admitted.
    binding.handlers.close!(ws1 as any, 1000, "", true);
    const ok = binding.tryUpgrade(req, fakeServer, `/vault/${VAULT}/api/subscribe`);
    expect(ok.kind).toBe("upgraded");
  });
});

describe("WS live-query — lean list subscriptions (include_content=false)", () => {
  it("ships the lean NoteIndex snapshot shape — no bodies, has preview/displayTitle/byteSize", async () => {
    await store.createNote("# Title line\n\nbody paragraph here", { tags: ["chat"] });
    const { server } = makeServer();

    const h = connect(server.port, `/vault/${VAULT}/api/subscribe?tag=chat&include_content=false`);
    await h.ready();
    h.send({ type: "auth", token: "good" });

    const snap = await h.readSnapshot();
    expect(snap.notes.length).toBe(1);
    const n = snap.notes[0];
    // Lean shape = what REST lists return: no `content`, but the index fields.
    expect(n.content).toBeUndefined();
    expect(typeof n.byteSize).toBe("number");
    expect(typeof n.preview).toBe("string");
    expect(n.displayTitle).toBe("Title line");
    expect(n.tags).toEqual(["chat"]);
    h.close();
  });

  it("a default subscription still ships FULL notes (regression: note-view path unchanged)", async () => {
    await store.createNote("full body content", { tags: ["chat"] });
    const { server } = makeServer();

    // No include_content param → full content (the byte-unchanged default).
    const h = connect(server.port, `/vault/${VAULT}/api/subscribe?tag=chat`);
    await h.ready();
    h.send({ type: "auth", token: "good" });

    const snap = await h.readSnapshot();
    expect(snap.notes[0].content).toBe("full body content");
    // Full Note carries no lean-only fields.
    expect(snap.notes[0].byteSize).toBeUndefined();
    expect(snap.notes[0].preview).toBeUndefined();
    h.close();
  });

  it("emits a LEAN upsert on a matching insert", async () => {
    const { server } = makeServer();
    const h = connect(server.port, `/vault/${VAULT}/api/subscribe?tag=chat&include_content=false`);
    await h.ready();
    h.send({ type: "auth", token: "good" });
    await h.readSnapshot();

    await store.createNote("live lean note", { tags: ["chat"] });
    const m = await h.nextMessage();
    expect(m.type).toBe("upsert");
    expect(m.note.content).toBeUndefined();
    expect(m.note.displayTitle).toBe("live lean note");
    expect(typeof m.note.byteSize).toBe("number");
    h.close();
  });

  it("emits a LEAN upsert when a note in the set CHANGES (live-update correctness)", async () => {
    const note = await store.createNote("before", { tags: ["chat"] });
    const { server } = makeServer();
    const h = connect(server.port, `/vault/${VAULT}/api/subscribe?tag=chat&include_content=false`);
    await h.ready();
    h.send({ type: "auth", token: "good" });
    await h.readSnapshot();

    await store.updateNote(note.id, { content: "after edit" });
    const m = await h.nextMessage();
    expect(m.type).toBe("upsert");
    expect(m.note.id).toBe(note.id);
    expect(m.note.content).toBeUndefined();
    expect(m.note.displayTitle).toBe("after edit");
    h.close();
  });

  it("still emits a thin remove{id} under a lean subscription", async () => {
    const note = await store.createNote("doomed lean", { tags: ["chat"] });
    const { server } = makeServer();
    const h = connect(server.port, `/vault/${VAULT}/api/subscribe?tag=chat&include_content=false`);
    await h.ready();
    h.send({ type: "auth", token: "good" });
    await h.readSnapshot();

    await store.deleteNote(note.id);
    const m = await h.nextMessage();
    expect(m.type).toBe("remove");
    expect(m.id).toBe(note.id);
    h.close();
  });
});

describe("WS live-query — the token keeps counting after the socket opens (T-700 B2)", () => {
  /** A ready subscription to `?tag=chat` under `token`. */
  async function live(token: string, overrides: Parameters<typeof createSubscribeWsBinding>[0] = {}) {
    const { server } = makeServer(overrides);
    const h = connect(server.port, `/vault/${VAULT}/api/subscribe?tag=chat`);
    await h.ready();
    h.send({ type: "auth", token });
    await h.readSnapshot();
    return h;
  }

  /** No frame arrives within `ms` (a frame, or the socket's close, fails it). */
  async function silent(h: ReturnType<typeof connect>, ms = 150): Promise<void> {
    const got = await h.nextMessage(ms).then((m) => m, () => null);
    expect(got).toBeNull();
  }

  it("A: past exp, a write sends no frame and the socket closes 4401", async () => {
    const exp = Date.now() + 300;
    const h = await live(`exp:${exp}:a`, { revalidateMs: 60_000 }); // the periodic check can't be what closes it
    await store.createNote("before exp", { tags: ["chat"] });
    expect((await h.nextMessage()).note.content).toBe("before exp");

    await Bun.sleep(exp - Date.now() + 20);
    await store.createNote("after exp", { tags: ["chat"] });
    const closed = await h.waitClose();
    expect(closed).toEqual({ code: 4401, reason: "token expired" });
    await silent(h);
  });

  it("A: past exp with nothing written, the periodic check closes it 4401", async () => {
    const h = await live(`exp:${Date.now() + 200}:a2`, { revalidateMs: 50 });
    expect((await h.waitClose(2000)).code).toBe(4401);
  });

  it("A: past exp, a ping gets no pong, the socket closes 4401", async () => {
    const exp = Date.now() + 200;
    const h = await live(`exp:${exp}:a3`, { revalidateMs: 60_000 });
    await Bun.sleep(exp - Date.now() + 20);
    h.send("ping");
    expect(await h.waitClose()).toEqual({ code: 4401, reason: "token expired" });
  });

  it("B: a token the hub revokes closes 4401 on the next check, and no later write reaches it", async () => {
    const h = await live("good", { revalidateMs: 50 });
    await store.createNote("before revoke", { tags: ["chat"] });
    expect((await h.nextMessage()).note.content).toBe("before revoke");

    revoked.add("good");
    expect(await h.waitClose(2000)).toEqual({ code: 4401, reason: "token no longer valid" });
    await store.createNote("after revoke", { tags: ["chat"] });
    await silent(h);
  });

  it("C: a client that re-auths with a fresh token before exp stays live past the old exp", async () => {
    const exp1 = Date.now() + 300;
    const h = await live(`exp:${exp1}:c1`, { revalidateMs: 50 });
    h.send({ type: "auth", token: `exp:${Date.now() + 60_000}:c2` });
    await Bun.sleep(exp1 - Date.now() + 150); // past the first token's exp, several checks later

    await store.createNote("after the old exp", { tags: ["chat"] });
    const m = await h.nextMessage();
    expect(m.type).toBe("upsert");
    expect(m.note.content).toBe("after the old exp");
    h.close();
  });

  it("C: the refreshed token is the one checked: revoking the old one leaves the socket live", async () => {
    const h = await live("good", { revalidateMs: 50 });
    h.send({ type: "auth", token: "readonly" });
    await settle();
    revoked.add("good");
    await Bun.sleep(200);
    await store.createNote("still live", { tags: ["chat"] });
    expect((await h.nextMessage()).type).toBe("upsert");
    revoked.add("readonly");
    expect((await h.waitClose(2000)).code).toBe(4401);
  });

  it("D: a re-auth with a revoked token closes 4401", async () => {
    const h = await live("good", { revalidateMs: 60_000 });
    revoked.add("readonly");
    h.send({ type: "auth", token: "readonly" });
    expect(await h.waitClose()).toEqual({ code: 4401, reason: "re-auth failed" });
  });

  it("D: a re-auth with an expired token closes 4401", async () => {
    const h = await live("good", { revalidateMs: 60_000 });
    h.send({ type: "auth", token: `exp:${Date.now() - 1000}:d` });
    expect((await h.waitClose()).code).toBe(4401);
  });

  it("a re-auth with a token that no longer reads the vault closes 4403", async () => {
    const h = await live("good", { revalidateMs: 60_000 });
    h.send({ type: "auth", token: "noscope" });
    expect(await h.waitClose()).toEqual({ code: 4403, reason: "insufficient scope" });
  });

  it("a token with no exp, still valid, stays live across checks", async () => {
    const h = await live("good", { revalidateMs: 30 });
    await Bun.sleep(200);
    await store.createNote("long-lived", { tags: ["chat"] });
    expect((await h.nextMessage()).note.content).toBe("long-lived");
    h.close();
  });
});

describe("WS live-query — snapshot=none skips the snapshot (T-700 F11)", () => {
  // RED without the fix: drop the `snapshotNone ? [SNAPSHOT_NONE_FRAME] :` in ws-server.ts and the first frame carries
  // the notes; hold no ids for a scoped snapshot=none sub and the remove test gets no `remove`.
  const NONE_FRAME = { type: "snapshot", mode: "none", notes: [], done: true };
  it("sends one empty snapshot frame with mode none, then the live changes", async () => {
    await store.createNote("already here", { tags: ["chat"] });
    const { server } = makeServer();
    const h = connect(server.port, `/vault/${VAULT}/api/subscribe?tag=chat&snapshot=none`);
    await h.ready();
    h.send({ type: "auth", token: "good" });
    expect(await h.nextMessage()).toEqual(NONE_FRAME);

    await store.createNote("live one", { tags: ["chat"] });
    const m = await h.nextMessage();
    expect(m.type).toBe("upsert");
    expect(m.note.content).toBe("live one");
    h.close();
  });

  it("without the param (or with snapshot=full) the snapshot still comes first", async () => {
    await store.createNote("already here", { tags: ["chat"] });
    const { server } = makeServer();
    for (const qs of ["tag=chat", "tag=chat&snapshot=full"]) {
      const h = connect(server.port, `/vault/${VAULT}/api/subscribe?${qs}`);
      await h.ready();
      h.send({ type: "auth", token: "good" });
      const snap = await h.readSnapshot();
      expect(snap.notes.map((n: any) => n.content)).toEqual(["already here"]);
      h.close();
    }
  });

  it("a tag-scoped snapshot=none sub still gets the remove when a note it could see leaves its scope", async () => {
    const eng = await store.createNote("eng note", { tags: ["shared", "work/eng"] });
    const { server } = makeServer();
    const h = connect(server.port, `/vault/${VAULT}/api/subscribe?snapshot=none`);
    await h.ready();
    h.send({ type: "auth", token: "scoped-eng" });
    expect(await h.nextMessage()).toEqual(NONE_FRAME);

    // Tag writes alone dispatch no live event here; the body edit after it does, and the sub sends the remove only
    // because it holds the id (the note is out of its scope by then).
    await store.untagNote(eng.id, ["work/eng"], { skillAuthority: "owner" } as any);
    await store.updateNote(eng.id, { content: "eng note, moved" });
    const m = await h.nextMessage();
    expect(m).toMatchObject({ type: "remove", id: eng.id });
    h.close();
  });

  it("refuses any other snapshot value at upgrade with 400 invalid_query naming snapshot", async () => {
    const { server } = makeServer();
    for (const v of ["true", "None", "", "full&x"]) {
      const res = await fetch(`http://localhost:${server.port}/vault/${VAULT}/api/subscribe?snapshot=${encodeURIComponent(v)}`, {
        headers: { Upgrade: "websocket", Connection: "Upgrade", "Sec-WebSocket-Key": "x", "Sec-WebSocket-Version": "13" },
      });
      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error_type).toBe("invalid_query");
      expect(body.field).toBe("snapshot");
      expect(body.code).toBe("INVALID_QUERY");
      expect(body.got).toBe(v);
    }
  });
});

describe("WS live-query — immediate same-box revocation push (P1-7)", () => {
  it("revokeTokens closes matching live sockets immediately (4401), leaks zero subsequent writes, drops revocation cache, and leaves other sockets open", async () => {
    let cacheResets = 0;
    const jtiAuth: SubscribeWsDeps["authenticate"] = async (req) => {
      const token = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
      if (token === "tok-a" || token === "tok-b") {
        return {
          permission: "full",
          scopes: ["vault:read"],
          legacyDerived: false,
          scoped_tags: null,
          vault_name: null,
          caller_jti: token === "tok-a" ? "jti-a" : "jti-b",
          actor: "test",
          via: "api",
        };
      }
      return { error: Response.json({ error: "Unauthorized" }, { status: 401 }) };
    };
    // Huge revalidateMs so the periodic B2 sweep cannot fire during this test.
    const { server, binding } = makeServer({
      authenticate: jtiAuth,
      revalidateMs: 600_000,
      resetRevocationCache: () => {
        cacheResets++;
      },
    });
    const a = connect(server.port, `/vault/${VAULT}/api/subscribe?tag=chat`);
    const b = connect(server.port, `/vault/${VAULT}/api/subscribe?tag=chat`);
    await Promise.all([a.ready(), b.ready()]);
    a.send({ type: "auth", token: "tok-a" });
    b.send({ type: "auth", token: "tok-b" });
    await Promise.all([a.readSnapshot(), b.readSnapshot()]);

    await store.createNote("before revoke", { tags: ["chat"] });
    expect((await a.nextMessage()).note.content).toBe("before revoke");
    expect((await b.nextMessage()).note.content).toBe("before revoke");

    // Push revocation for jti-a and IMMEDIATELY write a note (0 ms gap).
    const closedCount = binding.revokeTokens(["jti-a"]);
    await store.createNote("after revoke", { tags: ["chat"] });

    expect(closedCount).toBe(1);
    expect(cacheResets).toBe(1);
    const closed = await a.waitClose(1_000);
    expect(closed).toEqual({ code: 4401, reason: "token revoked" });
    // Socket B stays open and receives the post-revocation write; Socket A never saw it.
    expect((await b.nextMessage()).note.content).toBe("after revoke");
    await expect(a.nextMessage(150)).rejects.toThrow("ws message timeout");
    b.close();
  });
});

describe("WS live-query — full-snapshot ceiling & include_body=false (T-700 Pass 2 K-4)", () => {
  it("caps snapshot=full at maxFullSnapshotRecords and marks the final frame done:true, truncated:true", async () => {
    for (let i = 0; i < 7; i++) await store.createNote(`capped ${i}`, { tags: ["chat"] });
    const { server } = makeServer({ maxFullSnapshotRecords: 5 });

    const h = connect(server.port, `/vault/${VAULT}/api/subscribe?tag=chat`);
    await h.ready();
    h.send({ type: "auth", token: "good" });

    const frame = await h.nextMessage();
    expect(frame.type).toBe("snapshot");
    expect(frame.done).toBe(true);
    expect(frame.truncated).toBe(true);
    expect(frame.notes).toHaveLength(5);
    h.close();
  });

  it("omits truncated when matching count is at or under maxFullSnapshotRecords", async () => {
    for (let i = 0; i < 5; i++) await store.createNote(`fits ${i}`, { tags: ["chat"] });
    const { server } = makeServer({ maxFullSnapshotRecords: 5 });

    const h = connect(server.port, `/vault/${VAULT}/api/subscribe?tag=chat`);
    await h.ready();
    h.send({ type: "auth", token: "good" });

    const frame = await h.nextMessage();
    expect(frame.type).toBe("snapshot");
    expect(frame.done).toBe(true);
    expect(frame.truncated).toBeUndefined();
    expect(frame.notes).toHaveLength(5);
    h.close();
  });

  it("include_body=false strips bodies on both snapshot and subsequent live updates", async () => {
    await store.createNote("# First\n\nfull body", { tags: ["chat"] });
    const { server } = makeServer();

    const h = connect(server.port, `/vault/${VAULT}/api/subscribe?tag=chat&include_body=false`);
    await h.ready();
    h.send({ type: "auth", token: "good" });

    const snap = await h.readSnapshot();
    expect(snap.notes).toHaveLength(1);
    expect(snap.notes[0].content).toBeUndefined();
    expect(snap.notes[0].displayTitle).toBe("First");

    await store.createNote("# Second\n\nlive body", { tags: ["chat"] });
    const m = await h.nextMessage();
    expect(m.type).toBe("upsert");
    expect(m.note.content).toBeUndefined();
    expect(m.note.displayTitle).toBe("Second");
    h.close();
  });
});

describe("WS live-query — ?type= and the write that makes the type", () => {
  const write = (body: unknown) =>
    handleNotes(new Request("http://vault.test/api/notes", { method: "POST", body: JSON.stringify(body) }), store, "", VAULT);
  const open = async (query: string, token: string) => {
    const { server } = makeServer();
    const h = connect(server.port, `/vault/${VAULT}/api/subscribe?snapshot=none&${query}`);
    await h.ready();
    h.send({ type: "auth", token });
    await h.readSnapshot();
    return h;
  };

  it("delivers the first record of a type, typed, and not another type's", async () => {
    const h = await open("type=com.example/chart", "good");
    expect((await write({ content: "other", types: ["com.example/map"] })).status).toBe(201);
    expect((await write({ content: "first", types: ["com.example/chart"], tags: ["pinned"] })).status).toBe(201);
    const m = await h.nextMessage();
    expect([m.type, m.note.content, m.note.types]).toEqual(["upsert", "first", ["com.example/chart"]]);
    h.close();
  });

  it("a plain tag that shares no type never matches, and a tag-scoped socket gets no record outside its tags", async () => {
    const all = await open("type=com.example/chart", "good");
    const scoped = await open("type=com.example/chart", "scoped-eng");
    expect((await write({ content: "tag only", tags: ["com.example/charts"] })).status).toBe(201);
    expect((await write({ content: "outside", types: ["com.example/chart"], tags: ["work/sales"] })).status).toBe(201);
    expect((await write({ content: "inside", types: ["com.example/chart"], tags: ["work/eng"] })).status).toBe(201);
    expect([(await all.nextMessage()).note.content, (await all.nextMessage()).note.content]).toEqual(["outside", "inside"]);
    const only = await scoped.nextMessage();
    expect([only.note.content, only.note.tags]).toEqual(["inside", ["work/eng"]]); // the type's name is outside its tags too
    all.close();
    scoped.close();
  });

  it("a parent type hears the first record of a new type under it, and exclude_type keeps one out", async () => {
    const h = await open("type=com.example", "good");
    const without = await open("exclude_type=com.example", "good");
    expect((await write({ content: "near name", types: ["com.examples"] })).status).toBe(201);
    expect((await write({ content: "chart", types: ["com.example/chart"] })).status).toBe(201);
    expect((await write({ content: "plain" })).status).toBe(201);
    expect((await h.nextMessage()).note.content).toBe("chart");
    expect([(await without.nextMessage()).note.content, (await without.nextMessage()).note.content]).toEqual(["near name", "plain"]);
    h.close();
    without.close();
  });

  it("a tag written beside a refused write that named it as a type stays a tag", async () => {
    await write({ content: "taken", path: "Same" });
    const [refused, tagged] = await Promise.all([
      write({ content: "a", path: "Same", types: ["com.example/chart"] }),
      write({ content: "b", tags: ["com.example/chart"] }),
    ]);
    expect([refused.status, tagged.status]).toEqual([409, 201]);
    expect(store.db.prepare("SELECT 1 FROM types WHERE name = 'com.example/chart'").get()).toBeNull();
  });

  it("every REST and MCP write that names a new type stores its record typed", async () => {
    const rest = async (method: string, sub: string, body: unknown) => {
      const r = await handleNotes(new Request(`http://vault.test/api/notes${sub}`, { method, body: JSON.stringify(body) }), store, sub, VAULT);
      expect(r.status).toBeLessThan(300);
    };
    const tool = (name: string) => generateMcpTools(store, { skillAuthority: "caller-may" }).find((t) => t.name === name)!;
    for (const path of ["R2", "M2"]) await store.createNote("there", { path, skillAuthority: "owner-below-door" });
    await rest("POST", "", { path: "R1", content: "x", types: ["r1"] });
    await rest("POST", "", { path: "R2", content: "x", types: ["r2"], if_exists: "update" });
    await rest("PATCH", "/R3", { content: "x", types: ["r3"], if_missing: "create" });
    await rest("PATCH", "/R3", { types: { add: ["r4"] }, force: true });
    await tool("create-note").execute({ path: "M1", content: "x", types: ["m1"] });
    await tool("create-note").execute({ path: "M2", content: "x", types: ["m2"], if_exists: "update" });
    await tool("update-note").execute({ id: "M3", content: "x", types: ["m3"], if_missing: "create" });
    await tool("update-note").execute({ id: "M3", types: { add: ["m4"] }, force: true });
    const typed = await Promise.all(["R1", "R2", "R3", "M1", "M2", "M3"].map(async (p) => ((await store.getNoteByPath(p)) ?? (await store.getNote(p)))?.types));
    expect(typed).toEqual([["r1"], ["r2"], ["r3", "r4"], ["m1"], ["m2"], ["m3", "m4"]]);
    expect(store.db.prepare("SELECT name FROM tags").all()).toEqual([]);
  });

  it("an update that adds and takes off a new name makes no type", async () => {
    const { id } = (await (await write({ content: "x" })).json()) as { id: string };
    const r = await handleNotes(
      new Request(`http://vault.test/api/notes/${id}`, { method: "PATCH", body: JSON.stringify({ types: { add: ["fleeting"], remove: ["fleeting"] }, force: true }) }),
      store,
      `/${id}`,
      VAULT,
    );
    expect(r.status).toBe(200);
    expect(store.db.prepare("SELECT 1 FROM types WHERE name = 'fleeting'").get()).toBeNull();
  });

  it("a refused batch makes no type and announces nothing", async () => {
    const h = await open("type=com.example/chart", "good");
    const refused = await write({ notes: [{ content: "a", path: "Same", types: ["com.example/chart"] }, { content: "b", path: "Same" }] });
    expect(refused.status).toBe(409);
    expect(store.db.prepare("SELECT 1 FROM types WHERE name = 'com.example/chart'").get()).toBeNull();
    expect((await write({ content: "after", types: ["com.example/chart"] })).status).toBe(201);
    expect((await h.nextMessage()).note.content).toBe("after");
    h.close();
  });
});
