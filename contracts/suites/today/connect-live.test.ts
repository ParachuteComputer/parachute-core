// What a live `remove` means to `@openparachute/connect` (packages/connect), over real sockets to a real hub and vault.
//
// The vault sends `remove` on a live line for every changed record that doesn't match the line's query, whether or not
// the line ever held it, and for every deletion. An app may watch two folders and keeps one cache for both, so a remove
// on one folder's line must not take away a record that is in the other.
//
// The SDK is the client under test (as in connect-sdk.test.ts; the session is restored from a pass, as in
// connect-schema.test.ts). Where it runs: on the candidate, as connect-sdk.test.ts and for the same reason.
import { afterEach, describe, expect, test } from "bun:test";
import { checkUrl } from "../../harness/guard.ts";
import { operator, pass, runId, safeFetch, services } from "../lib.ts";
import { connect, memoryCache, MemoryKV, type Collection, type Session, type WebSocketLike } from "../../../packages/connect/src/index.ts";

const s = services();
const RUN = runId("live").replace(/-/g, "");
const TYPE = `chart-${RUN}`;
const OTHER = `memo-${RUN}`;
const CHARTS = `${RUN}/Charts/`;
const ARCHIVE = `${RUN}/Archive/`;

/** Every frame of the test's sockets, with the folder its line watches. */
let frames: { line: string | null; f: any }[] = [];
class Socket extends WebSocket implements WebSocketLike {
  constructor(url: string) {
    checkUrl(url.replace(/^ws/, "http"));
    super(url);
    const line = new URL(url).searchParams.get("path_prefix");
    const seen = frames; // a late frame of an earlier test's socket stays with that test
    this.addEventListener("message", (e) => {
      try {
        seen.push({ line, f: JSON.parse(String(e.data)) });
      } catch {}
    });
  }
}

let n = 0;
const sessions: Session[] = [];
afterEach(() => {
  for (const x of sessions.splice(0)) x.close();
  frames = [];
});

async function app(): Promise<Session> {
  const token = await pass({ level: "write" });
  const claims = JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString());
  const APP = "https://live.example.test/.well-known/parachute-app.json";
  const local = new MemoryKV();
  const grant = { access: token, expiresAt: Date.now() + 600_000, scope: claims.scope, vault: s.vaultName, vaultUrl: s.vaultViaHub, issuer: s.hub, door: s.hub, clientId: "c", tokenEndpoint: `${s.hub}/oauth/token`, sub: claims.sub, id: runId("grant") };
  local.setItem(`parachute-connect:${APP}:grant`, JSON.stringify(grant));
  const name = `${RUN}-${++n}`;
  const c = connect({ app: APP, fetch: safeFetch as typeof fetch, WebSocket: Socket, storage: { session: new MemoryKV(), local }, idb: (k) => memoryCache(`${name}:${k}`), locks: null });
  const session = (await c.resume())!;
  sessions.push(session);
  return session;
}

async function until(ok: () => unknown, what: string): Promise<void> {
  for (const end = Date.now() + 10_000; !(await ok()); await Bun.sleep(20)) if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
}

/** The next frame about `id` on a folder's line, and time for the SDK to act on it. */
async function next(line: string, id: string, from: number): Promise<string> {
  const hit = () => frames.slice(from).find((x) => x.line === line && (x.f.id === id || x.f.note?.id === id));
  await until(hit, `a frame about ${id} on ${line}`);
  await Bun.sleep(100);
  return hit()!.f.type;
}

/** Subscribed, authenticated and caught up. */
async function watch(c: Collection): Promise<void> {
  const from = frames.length;
  c.subscribe(() => {});
  await until(() => frames.slice(from).some((x) => x.line === c.pathPrefix && x.f.type === "snapshot" && x.f.done), "the line to open");
  await c.sync();
}

const make = async (folder: string, name: string) => (await operator().post("/records", { types: [TYPE], path: folder + name, fields: { place: "Lisbon" } })).body.id as string;
const change = async (id: string, patch: object) => expect((await operator().patch(`/records/${id}`, { ...patch, force: true })).status).toBe(200);
const has = async (c: Collection, id: string) => (await c.list()).some((r) => r.id === id);

describe.skipIf(process.env.CONTRACT_TARGET !== "candidate")("@openparachute/connect: a live remove takes a record only from the folder it left", () => {
  test("a change in another folder: the vault sends remove on this folder's line, and the record stays in its own", async () => {
    const session = await app();
    const [charts, archive] = [session.records(TYPE, { pathPrefix: CHARTS }), session.records(TYPE, { pathPrefix: ARCHIVE })];
    const id = await make(ARCHIVE, "kept");
    await archive.sync();
    await watch(charts);
    expect(await has(archive, id)).toBe(true);
    let from = frames.length;
    await change(id, { fields: { place: "Porto" } });
    expect(await next(CHARTS, id, from)).toBe("remove");
    // Nobody watches the archive, so the SDK asks the vault what became of the record.
    await until(async () => (await archive.list())[0]?.fields.place === "Porto", "the change, though only the other folder is live");
    // Both lines open: the archive's own line brings each change, whichever line's frame comes first.
    await watch(archive);
    for (const place of ["Faro", "Braga", "Evora"]) {
      from = frames.length;
      await change(id, { fields: { place } });
      expect([await next(CHARTS, id, from), await next(ARCHIVE, id, from)]).toEqual(["remove", "upsert"]);
      expect((await archive.list()).map((r) => r.fields.place)).toEqual([place]);
    }
  });

  test("a record cached from a folder nobody watches: deleted in the vault, it goes from the cache too", async () => {
    const session = await app();
    const charts = session.records(TYPE, { pathPrefix: CHARTS });
    const id = await make(ARCHIVE, "read once");
    expect((await charts.get(id))?.fields.place).toBe("Lisbon");
    await watch(charts);
    const from = frames.length;
    expect((await operator().del(`/records/${id}`)).status).toBe(200);
    expect(await next(CHARTS, id, from)).toBe("remove");
    await until(async () => (await charts.get(id)) === undefined, "the cache to drop it");
  });

  test("a change that still matches keeps the record; one that moves it, retypes it or deletes it takes it out", async () => {
    const session = await app();
    const [charts, archive] = [session.records(TYPE, { pathPrefix: CHARTS }), session.records(TYPE, { pathPrefix: ARCHIVE })];
    const [moved, retyped, deleted] = [await make(CHARTS, "moved"), await make(CHARTS, "retyped"), await make(CHARTS, "deleted")];
    await watch(charts);
    await watch(archive);

    let from = frames.length;
    await change(moved, { fields: { place: "Porto" } });
    expect(await next(CHARTS, moved, from)).toBe("upsert");
    expect((await charts.list()).find((r) => r.id === moved)?.fields.place).toBe("Porto");

    from = frames.length;
    await change(moved, { path: `${ARCHIVE}moved` });
    expect([await next(CHARTS, moved, from), await next(ARCHIVE, moved, from)]).toEqual(["remove", "upsert"]);
    expect([await has(charts, moved), await has(archive, moved)]).toEqual([false, true]);

    // The line filters by folder, so a record that stops being a chart comes as an upsert.
    from = frames.length;
    await change(retyped, { types: { add: [OTHER], remove: [TYPE] } });
    expect(await next(CHARTS, retyped, from)).toBe("upsert");
    expect(await has(charts, retyped)).toBe(false);

    from = frames.length;
    expect((await operator().del(`/records/${deleted}`)).status).toBe(200);
    expect(await next(CHARTS, deleted, from)).toBe("remove");
    expect(await has(charts, deleted)).toBe(false);
  });
});
