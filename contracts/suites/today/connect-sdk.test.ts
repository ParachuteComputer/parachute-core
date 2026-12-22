// Sign in with Parachute from another origin: `@openparachute/connect` (packages/connect), driven end to end against a
// real hub and vault, the way a static web app on https://natal.example.test uses it (BYOP slice 0, design doc
// docs/design/2026-12-19-unified-scoping-namespaced-schemas-and-byop.md §5, §6).
//
//   discovery (both well-known documents) → dynamic registration → the person signs in and approves → PKCE code →
//   token, with the vault's name and URL from the token reply → records: create (client ULID, retried), read, update
//   with if_updated_at (a merge, and a clash the app decides), delete → live upsert/remove over the real socket →
//   catch-up drops what was deleted while away → the grant is ended → onEnded, tokens cleared, cache still readable.
//
// Bun's fetch doesn't enforce CORS, so every call the SDK makes goes through `browser()` below, which does what a
// browser does for a page on another origin: sends Origin, preflights a non-simple request, and refuses a response
// whose Access-Control-Allow-Origin doesn't admit the page. So a missing CORS header fails here as it would for a
// real app. The socket sends Origin too (a browser always does on an upgrade).
//
// The SDK is the client under test, as the MCP SDK is in consumer-connector.test.ts: importing it is not importing
// the vault or the hub.
//
// Where it runs: on the candidate, this repo's own build (`bun run candidate`; CI's candidate job). The pinned run
// (`bun run today`: hub 53d327b and vault 42fbf93, the 0.7 programs) predates the 0.9 wire this SDK speaks
// (/api/records, the account's token list), so there it is skipped rather than red.
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { checkUrl } from "../../harness/guard.ts";
import { operator, putType, runId, safeFetch, services } from "../lib.ts";
import { adminSession } from "../oauth.ts";
import { connect, memoryCache, MemoryKV, type Connector, type Session, type WebSocketLike } from "../../../packages/connect/src/index.ts";

const s = services();
const APP_ORIGIN = "https://natal.example.test";
const APP = `${APP_ORIGIN}/.well-known/parachute-app.json`;
const REDIRECT = `${APP_ORIGIN}/connected`;
const RUN = runId("natal").replace(/-/g, "");
const TYPE = `test.example.${RUN}/chart`;
const FOLDER = `${RUN}/Charts/`;

// ── a browser's CORS, for a page on APP_ORIGIN ─────────────────────────────────────────────────────────────────

interface CorsSeen {
  call: string;
  preflight?: { status: number; allowOrigin: string | null; allowMethods: string | null; allowHeaders: string | null };
  allowOrigin: string | null;
  status: number;
  refused?: string;
}
const seen: CorsSeen[] = [];
const SIMPLE_HEADERS = new Set(["accept", "accept-language", "content-language"]);
const SIMPLE_TYPES = ["application/x-www-form-urlencoded", "multipart/form-data", "text/plain"];

function admits(allowOrigin: string | null): boolean {
  return allowOrigin === "*" || allowOrigin === APP_ORIGIN;
}

/** The app loses its network after this many more PATCHes. */
let patchesLeft = Infinity;
/** The next record POST reaches the vault, and its reply is lost on the way back. */
let loseNextCreateReply = false;
afterEach(() => void (loseNextCreateReply = false)); // a test that stopped before its POST doesn't pass it on

/** The fetch a page on APP_ORIGIN has (no cookies: the SDK uses the default credentials mode). */
async function browserFetch(input: string | URL | Request, init: RequestInit = {}): Promise<Response> {
  const url = new URL(input.toString());
  const method = (init.method ?? "GET").toUpperCase();
  const headers = new Headers(init.headers);
  if (init.body instanceof URLSearchParams && !headers.has("content-type")) headers.set("content-type", "application/x-www-form-urlencoded;charset=UTF-8");
  const call = `${method} ${url.pathname.replace(s.vaultName, "<vault>").replace(/\/records\/[0-9A-Z]{26}$/, "/records/<id>")}`;
  if (method === "PATCH" && patchesLeft-- <= 0) throw new TypeError("the network is down");
  const entry: CorsSeen = { call, allowOrigin: null, status: 0 };
  seen.push(entry);
  // Fetch's CORS-unsafe request headers decide whether a preflight goes first.
  const unsafe = [...headers.keys()].filter((h) => {
    if (h === "content-type") return !SIMPLE_TYPES.includes((headers.get(h) ?? "").split(";")[0]!.trim().toLowerCase());
    return !SIMPLE_HEADERS.has(h);
  });
  if (!["GET", "HEAD", "POST"].includes(method) || unsafe.length) {
    const pre = await safeFetch(url, {
      method: "OPTIONS",
      headers: { origin: APP_ORIGIN, "access-control-request-method": method, ...(unsafe.length ? { "access-control-request-headers": unsafe.sort().join(",") } : {}) },
    });
    entry.preflight = {
      status: pre.status,
      allowOrigin: pre.headers.get("access-control-allow-origin"),
      allowMethods: pre.headers.get("access-control-allow-methods"),
      allowHeaders: pre.headers.get("access-control-allow-headers"),
    };
    const methods = (entry.preflight.allowMethods ?? "").split(",").map((m) => m.trim().toUpperCase());
    const allowed = (entry.preflight.allowHeaders ?? "").split(",").map((h) => h.trim().toLowerCase());
    const why = !(pre.status >= 200 && pre.status < 300)
      ? `preflight answered ${pre.status}`
      : !admits(entry.preflight.allowOrigin)
        ? `preflight Access-Control-Allow-Origin is ${entry.preflight.allowOrigin}`
        : !["GET", "HEAD", "POST"].includes(method) && !methods.includes(method) && !methods.includes("*")
          ? `preflight doesn't allow ${method}`
          : unsafe.find((h) => !allowed.includes(h) && !(allowed.includes("*") && h !== "authorization"));
    if (why) {
      entry.refused = typeof why === "string" && why.includes(" ") ? why : `preflight doesn't allow header ${why}`;
      throw new TypeError(`CORS: ${call}: ${entry.refused}`);
    }
  }
  headers.set("origin", APP_ORIGIN);
  const r = await safeFetch(url, { ...init, headers, credentials: "omit" });
  entry.status = r.status;
  entry.allowOrigin = r.headers.get("access-control-allow-origin");
  if (call === "POST /oauth/register") registered = await r.clone().json();
  if (call === "POST /vault/<vault>/api/records" && loseNextCreateReply) {
    loseNextCreateReply = false;
    throw new TypeError("the reply was lost");
  }
  if (!admits(entry.allowOrigin)) {
    entry.refused = `response Access-Control-Allow-Origin is ${entry.allowOrigin}`;
    throw new TypeError(`CORS: ${call}: ${entry.refused}`);
  }
  return r;
}

/** The live socket, as a browser opens it from APP_ORIGIN; keeps every frame so the test can tell live from sync. */
const frames: any[] = [];
const sockets: WebSocket[] = [];
const closes: { code: number; reason: string; at: number }[] = [];
class BrowserSocket extends WebSocket implements WebSocketLike {
  constructor(url: string) {
    checkUrl(url.replace(/^ws/, "http"));
    super(url, { headers: { origin: APP_ORIGIN } } as any);
    sockets.push(this);
    this.addEventListener("close", (e) => closes.push({ code: e.code, reason: e.reason, at: Date.now() }));
    this.addEventListener("message", (e) => {
      try {
        frames.push(JSON.parse(String(e.data)));
      } catch {}
    });
  }
}

async function until<T>(get: () => T | Promise<T>, what: string, ms = 10_000): Promise<NonNullable<T>> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await get();
    if (v) return v as NonNullable<T>;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(50);
  }
}

// ── the person at their door ─────────────────────────────────────────────────────────────────────────────────

function cookie(r: Response, name: string): string | undefined {
  for (const c of r.headers.getSetCookie()) if (c.startsWith(`${name}=`)) return c.split(";")[0]!.slice(name.length + 1);
}
const csrfIn = (html: string) => html.match(/name="__csrf"\s+value="([^"]+)"/)?.[1];

/** What the person sees after the SDK sends them to the door, and where the door sends them back. */
async function personApproves(authorizeUrl: string): Promise<{ screens: string[]; back: URL }> {
  const { session, csrf } = await adminSession();
  // A top-level navigation on the hub's own origin: no Origin header, the person's cookie.
  const auth = await safeFetch(authorizeUrl, { redirect: "manual", headers: { cookie: `parachute_hub_session=${session}` } });
  const params = Object.fromEntries(new URL(authorizeUrl).searchParams);
  if (auth.status === 302) return { screens: [], back: new URL(auth.headers.get("location")!) };
  const html = await auth.text();
  expect({ status: auth.status, consent: html.includes('value="consent"') }).toEqual({ status: 200, consent: true });
  const csrf2 = cookie(auth, "parachute_hub_csrf") ?? csrf;
  const consent = await safeFetch(new URL(authorizeUrl).origin + new URL(authorizeUrl).pathname, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded", cookie: `parachute_hub_session=${session}; parachute_hub_csrf=${csrf2}` },
    body: new URLSearchParams({ ...params, __action: "consent", __csrf: csrfIn(html) ?? csrf2 ?? "", approve: "yes", vault_pick: s.vaultName }),
  });
  expect(consent.status).toBe(302);
  return { screens: ["consent"], back: new URL(consent.headers.get("location")!) };
}

// ── the contract ─────────────────────────────────────────────────────────────────────────────────────────────

const storage = { session: new MemoryKV(), local: new MemoryKV() };
const conflicts: any[] = [];
/** What the app does while onConflict is deciding. */
let meanwhile: () => Promise<unknown> = async () => {};
let registered: { client_id: string; status?: string } | null = null;
let opened = "";
let parachute: Connector;
let session: Session;

afterAll(() => {
  for (const w of sockets) w.close();
  if (!seen.length) return;
  // The measurements this slice exists to take (B4 and CORS), in the run's output.
  console.log(`[connect-sdk] cross-origin calls from ${APP_ORIGIN}:`);
  for (const c of seen) {
    const pre = c.preflight ? ` preflight ${c.preflight.status} ACAO=${c.preflight.allowOrigin} methods=${c.preflight.allowMethods} headers=${c.preflight.allowHeaders};` : "";
    console.log(`[connect-sdk]   ${c.call}:${pre} ${c.status} ACAO=${c.allowOrigin}${c.refused ? ` REFUSED (${c.refused})` : ""}`);
  }
});

describe.skipIf(process.env.CONTRACT_TARGET !== "candidate")("@openparachute/connect: a static app on another origin keeps its records in a person's vault", () => {
  test("discovery: both well-known documents answer the app's origin", async () => {
    parachute = connect({
      app: APP,
      name: `Open Birth Chart ${RUN}`,
      redirectUri: REDIRECT,
      fetch: browserFetch as typeof fetch,
      WebSocket: BrowserSocket,
      storage,
      idb: memoryCache,
      locks: null,
      navigate: (u) => void (opened = u),
      onConflict: async (c) => {
        conflicts.push(c);
        await meanwhile();
        if (c.local.tags) return null;
        return { fields: { place: `${c.server.fields.place} (kept), ${c.local.fields!.place} (mine)` } };
      },
    });
    const door = await parachute.discover(s.hub);
    expect(door.metadata.issuer).toBe(s.hub);
    expect(door.metadata.code_challenge_methods_supported).toContain("S256");
    expect(door.account).not.toBeNull();
    expect(seen.filter((c) => c.call.startsWith("GET /.well-known/")).every((c) => !c.refused && c.status === 200)).toBe(true);
  });

  test("sign-in: registration from the app's origin, PKCE S256, the person approves, the code comes back to the app", async () => {
    const url = new URL(await parachute.signIn({ door: s.hub }));
    expect(opened).toBe(url.href);
    expect(`${url.origin}${url.pathname}`).toBe(`${s.hub}/oauth/authorize`);
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("redirect_uri")).toBe(REDIRECT);
    const reg = seen.find((c) => c.call === "POST /oauth/register")!;
    expect({ status: reg.status, refused: reg.refused }).toEqual({ status: 201, refused: undefined });

    // B4, measured: a public registration from another origin lands pending, and a signed-in person's first visit to
    // authorize approves it (hub oauth-handlers "single-consent", 2026-05-29): the consent screen is the only screen.
    expect(registered?.status).toBe("pending");
    const { screens, back } = await personApproves(url.href);
    expect(screens).toEqual(["consent"]);
    // B10: no `iss` on the redirect yet, so the SDK checks state alone on this door (it checks iss when present).
    console.log(`[connect-sdk] B4: registration 201, status "${registered?.status}"; screens the signed-in person saw: ${screens.join(", ")}; iss on the redirect (B10): ${back.searchParams.has("iss")}`);
    expect(`${back.origin}${back.pathname}`).toBe(REDIRECT);
    expect(back.searchParams.get("state")).toBe(url.searchParams.get("state"));

    session = (await parachute.resume(back.href))!;
    expect(session.vault.name).toBe(s.vaultName);
    expect(session.vault.url).toBe(s.vaultViaHub);
    const tok = seen.find((c) => c.call === "POST /oauth/token")!;
    expect({ status: tok.status, refused: tok.refused }).toEqual({ status: 200, refused: undefined });
  });

  test("a reply whose state isn't the one the app stored is refused before any code is spent", async () => {
    const other = connect({ app: APP, redirectUri: REDIRECT, fetch: browserFetch as typeof fetch, storage: { session: new MemoryKV(), local: storage.local }, idb: memoryCache, locks: null, navigate: () => {} });
    await other.signIn({ door: s.hub });
    const tokenCalls = seen.filter((c) => c.call === "POST /oauth/token").length;
    await expect(other.resume(`${REDIRECT}?code=stolen&state=forged`)).rejects.toMatchObject({ code: "state_mismatch" });
    expect(seen.filter((c) => c.call === "POST /oauth/token")).toHaveLength(tokenCalls);
  });

  let charts: ReturnType<Session["records"]>;
  let unsubscribe: () => void;
  const lists: string[][] = [];
  let mine: string;

  test("live: the socket opens from the app's origin, authenticates with its first frame, and hears another writer", async () => {
    charts = session.records(TYPE, { pathPrefix: FOLDER });
    unsubscribe = charts.subscribe((l) => lists.push(l.map((r) => r.id)));
    await until(() => frames.some((f) => f.type === "snapshot" && f.done), "the socket's authenticated start");
    await until(() => seen.some((c) => c.call.startsWith("GET /vault/<vault>/api/records")), "the first sync");
    const other = await operator().post("/records", { types: [TYPE], path: `${FOLDER}by-operator`, fields: { place: "Recife" } });
    expect(other.status).toBe(201);
    await until(() => frames.find((f) => f.type === "upsert" && f.note?.id === other.body.id), "the upsert frame");
    await until(async () => (await charts.list()).some((r) => r.id === other.body.id), "the record in the cache");
    expect((await charts.get(other.body.id))!.fields).toEqual({ place: "Recife" });
    // Not this collection's type, in its folder: the socket carries it, the collection leaves it out.
    const stray = await operator().post("/records", { types: [`${TYPE}x`], path: `${FOLDER}stray`, fields: {} });
    await until(() => frames.find((f) => f.type === "upsert" && f.note?.id === stray.body.id), "the stray frame");
    await Bun.sleep(100);
    expect((await charts.list()).map((r) => r.id)).toEqual([other.body.id]);
  });

  test("create: a client-made ULID; a retry after a lost reply (409 id_conflict) is recognised as the same record, and a taken id is not", async () => {
    // The POST lands, and its reply is lost: the create waits in the outbox, and the retry meets 409 id_conflict.
    loseNextCreateReply = true;
    const lost = await charts.create({ body: "Born at dawn.", fields: { place: "Lisbon", time: "06:10" } });
    expect(lost.pending).toBe(true);
    const before = seen.length;
    await session.flush();
    expect(seen.slice(before).map((c) => `${c.call} ${c.status}`)).toEqual(["POST /vault/<vault>/api/records 409", "GET /vault/<vault>/api/records/<id> 200"]);
    const made = (await charts.get(lost.id))!;
    mine = made.id;
    expect(made.id).toMatch(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
    expect(made.pending).toBeUndefined();
    const inVault = await operator().get(`/records/${made.id}`);
    expect(inVault.status).toBe(200);
    expect(inVault.body.path).toBe(`${FOLDER}${made.id}`);
    expect(inVault.body.body).toBe("Born at dawn.");
    expect(inVault.body.fields).toEqual({ place: "Lisbon", time: "06:10" });
    expect(inVault.body.types).toEqual([TYPE]);

    // A create of an id the vault already holds, which this app never sent, is refused, not taken as its own.
    await expect(charts.create({ id: made.id, fields: { place: "Porto" } })).rejects.toMatchObject({ code: "id_conflict", status: 409 });
    expect((await operator().get(`/records/${made.id}`)).body.fields).toEqual({ place: "Lisbon", time: "06:10" });
    const all = await operator().get(`/records?type=${encodeURIComponent(TYPE)}&path_prefix=${encodeURIComponent(FOLDER)}&limit=100`);
    expect((Array.isArray(all.body) ? all.body : all.body.records).filter((r: any) => r.id === made.id)).toHaveLength(1);
  });

  test("tags: the list an update gives is the list the vault holds, also after a live frame, and the record keeps its types", async () => {
    const inVault = async (id: string) => {
      const { tags, types, fields } = (await operator().get(`/records/${id}`)).body;
      return { tags, types, fields };
    };
    const made = await charts.create({ fields: { place: "Evora" }, tags: ["draft", "family"] });
    expect(await inVault(made.id)).toEqual({ tags: ["draft", "family"], types: [TYPE], fields: { place: "Evora" } });

    // Another writer's change comes over the socket, whose `tags` name the record's types too.
    const heard = frames.length;
    expect((await operator().patch(`/records/${made.id}`, { fields: { place: "Faro" }, tags: { add: ["theirs"] }, force: true })).status).toBe(200);
    const live = await until(() => frames.slice(heard).find((f) => f.type === "upsert" && f.note?.id === made.id && f.note.tags.includes("theirs")), "the upsert frame");
    expect(live.note.tags).toContain(TYPE);
    await until(async () => (await charts.get(made.id))?.fields.place === "Faro", "the frame in the cache");
    expect((await charts.get(made.id))!.tags).toEqual(["draft", "family", "theirs"]);

    const out = await charts.update(made.id, { tags: ["#family", "done"], fields: { place: "Porto" } });
    expect(out.rejected).toBeNull();
    expect(out.record.tags).toEqual(["done", "family"]);
    expect(await inVault(made.id)).toEqual({ tags: ["done", "family"], types: [TYPE], fields: { place: "Porto" } });
    // The person makes one of the tags a type. That doesn't move `updatedAt`, so no 409 tells the app.
    const promoted = `${RUN}-trip`;
    const before = (await charts.update(made.id, { tags: ["family", promoted] })).record.updatedAt;
    expect((await putType(operator(), promoted, {})).status).toBeLessThan(300);
    expect((await operator().get(`/records/${made.id}`)).body).toMatchObject({ tags: ["family"], types: [promoted, TYPE].sort(), updatedAt: before });
    await charts.update(made.id, { tags: [] });
    expect(await inVault(made.id)).toEqual({ tags: [], types: [promoted, TYPE].sort(), fields: { place: "Porto" } });
    await charts.remove(made.id);
  });

  test("remove: the SDK deletes; another writer's delete arrives as a live remove", async () => {
    const extra = await charts.create({ fields: { place: "Evora" } });
    await charts.remove(extra.id);
    expect((await operator().get(`/records/${extra.id}`)).status).toBe(404);
    const other = (await charts.list()).find((r) => r.fields.place === "Recife")!;
    expect((await operator().del(`/records/${other.id}`)).status).toBe(200);
    await until(() => frames.find((f) => f.type === "remove" && f.id === other.id), "the remove frame");
    await until(async () => !(await charts.list()).some((r) => r.id === other.id), "the cache to drop it");
    await until(() => lists.at(-1)?.join() === mine, "the subscriber to see only the app's own record");
  });

  // From here the app is away (no socket), so its cache is stale and the vault's 409 is what it meets.
  test("update while away: another writer changed a different field, so both are kept; if_updated_at is sent, never force", async () => {
    unsubscribe();
    const cur = await operator().get(`/records/${mine}`);
    expect((await operator().patch(`/records/${mine}`, { fields: { time: "06:45" }, if_updated_at: cur.body.updatedAt })).status).toBe(200);
    const from = seen.length;
    const out = await charts.update(mine, { fields: { place: "Porto" } });
    expect(out.rejected).toBeNull();
    // The first PATCH met 409 conflict (the vault had moved on); the second carried the new updatedAt.
    expect(seen.slice(from).map((c) => `${c.call} ${c.status}`)).toEqual([
      "PATCH /vault/<vault>/api/records/<id> 409",
      "GET /vault/<vault>/api/records/<id> 200",
      "PATCH /vault/<vault>/api/records/<id> 200",
    ]);
    expect((await operator().get(`/records/${mine}`)).body.fields).toEqual({ place: "Porto", time: "06:45" });
    expect(out.record.fields).toEqual({ place: "Porto", time: "06:45" });
  });

  test("update while away: the same field changed on both sides goes to the app's onConflict, and its answer is written", async () => {
    const cur = await operator().get(`/records/${mine}`);
    await operator().patch(`/records/${mine}`, { fields: { place: "Faro" }, if_updated_at: cur.body.updatedAt });
    await charts.update(mine, { fields: { place: "Braga" } });
    expect(conflicts.map((c) => ({ id: c.id, fields: c.fields, local: c.local, server: c.server.fields.place }))).toEqual([
      { id: mine, fields: ["place"], local: { fields: { place: "Braga" } }, server: "Faro" },
    ]);
    expect((await operator().get(`/records/${mine}`)).body.fields).toEqual({ place: "Faro (kept), Braga (mine)", time: "06:45" });
    expect((await charts.get(mine))!.fields.place).toBe("Faro (kept), Braga (mine)");
  });

  test("tags while away: a change elsewhere is kept beside them; tags changed on both sides go to onConflict, and nothing is dropped unsaid", async () => {
    const tags = async () => (await operator().get(`/records/${mine}`)).body.tags;
    const patch = async (body: object) => expect((await operator().patch(`/records/${mine}`, { ...body, force: true })).status).toBe(200);
    await patch({ fields: { time: "07:00" } });
    expect((await charts.update(mine, { tags: ["mine"] })).rejected).toBeNull();
    expect((await operator().get(`/records/${mine}`)).body).toMatchObject({ tags: ["mine"], types: [TYPE], fields: { time: "07:00" } });
    await patch({ tags: { add: ["theirs"] } });
    // This app's onConflict keeps the vault's tags, so its own come back as rejected.
    expect((await charts.update(mine, { tags: ["mine", "more"] })).rejected).toEqual({ tags: ["mine", "more"] });
    expect(conflicts.at(-1)).toMatchObject({ id: mine, fields: ["tags"], local: { tags: ["mine", "more"] }, server: { tags: ["mine", "theirs"] } });
    expect(await tags()).toEqual(["mine", "theirs"]);
  });

  test("a clash settled just as the network goes: the list shows the decision and the edits made since, and that is what the vault gets later", async () => {
    const { id } = await charts.create({ fields: { place: "Lisbon", time: "06:10" } });
    const fields = async () => (await operator().get(`/records/${id}`)).body.fields;
    const theirs = { place: "Sines", time: "08:00" };
    expect((await operator().patch(`/records/${id}`, { fields: theirs, force: true })).status).toBe(200);
    meanwhile = () => charts.update(id, { fields: { note: "made meanwhile" } });
    patchesLeft = 1; // the one that meets the 409
    const out = await charts.update(id, { fields: { place: "Tomar", time: "09:00", sign: "Aries" } });
    // onConflict answers for the place only: the time stays the vault's, and the app is told.
    expect(conflicts.at(-1)).toMatchObject({ fields: ["place", "time"], server: { fields: theirs } });
    expect(out).toMatchObject({ record: { pending: true }, rejected: { fields: { time: "09:00" } } });
    expect(await fields()).toEqual(theirs);
    const decided = { place: "Sines (kept), Tomar (mine)", time: "08:00", sign: "Aries", note: "made meanwhile" };
    expect(await charts.get(id)).toMatchObject({ pending: true, fields: decided });

    const asked = conflicts.length;
    meanwhile = async () => {};
    patchesLeft = Infinity;
    await session.flush();
    expect(await fields()).toEqual(decided);
    expect((await charts.get(id))!.pending).toBeUndefined();
    expect(conflicts).toHaveLength(asked);
    await charts.remove(id);
  });

  test("catch-up: what changed while away is loaded, and a record deleted while away is dropped by the id pass (B7)", async () => {
    const away = await operator().post("/records", { types: [TYPE], path: `${FOLDER}while-away`, fields: { place: "Natal" } });
    await charts.sync();
    expect((await charts.list()).map((r) => r.id).sort()).toEqual([mine, away.body.id].sort());
    const catchUp = seen.filter((c) => c.call === "GET /vault/<vault>/api/records").length;
    expect((await operator().del(`/records/${away.body.id}`)).status).toBe(200);
    await charts.sync();
    // Two lists: the changes since the last one seen, then the ids still there.
    expect(seen.filter((c) => c.call === "GET /vault/<vault>/api/records").length - catchUp).toBe(2);
    expect((await charts.list()).map((r) => r.id)).toEqual([mine]);
  });

  test("the person ends the app's access from their account: the socket closes 4401, onEnded fires once, tokens are cleared, the cache stays readable", async () => {
    const ended: string[] = [];
    session.onEnded((why) => ended.push(why));
    const opens = frames.filter((f) => f.type === "snapshot").length;
    charts.subscribe(() => {});
    await until(() => frames.filter((f) => f.type === "snapshot").length > opens, "the socket again");
    const before = sockets.length;

    // The person's own account lists the app's token and revokes it (hub#833: cookie-gated, CSRF, own tokens only).
    const { session: cookieJar, csrf } = await adminSession();
    const asPerson = { cookie: `parachute_hub_session=${cookieJar}; parachute_hub_csrf=${csrf}`, origin: s.hub, "x-csrf-token": csrf, "content-type": "application/json" };
    const oldAccess: string = JSON.parse(storage.local.getItem(`parachute-connect:${APP}:grant`)!).access;
    const jti = JSON.parse(Buffer.from(oldAccess.split(".")[1]!, "base64url").toString()).jti;
    const list = await safeFetch(`${s.hub}/api/account/tokens`, { headers: asPerson });
    expect(list.status).toBe(200);
    expect(JSON.stringify(await list.json())).toContain(jti);
    const t0 = Date.now();
    const revoke = await safeFetch(`${s.hub}/api/account/tokens/${jti}/revoke`, { method: "POST", headers: asPerson, body: JSON.stringify({ __csrf: csrf }) });
    expect(revoke.status).toBe(200);

    // No call from the app: the vault closes the socket, the SDK's refresh is refused, and that ends it.
    await until(() => ended.length > 0, "onEnded", 90_000);
    const closed = closes.find((c) => c.at >= t0);
    console.log(`[connect-sdk] revoked from the account → socket closed ${closed?.code} "${closed?.reason}" after ${closed ? closed.at - t0 : "?"} ms; onEnded("${ended[0]}") after ${Date.now() - t0} ms`);
    expect(closed?.code).toBe(4401);
    expect(ended).toEqual(["invalid_grant"]);
    expect(session.ended).toBe(true);
    expect(storage.local.getItem(`parachute-connect:${APP}:grant`)).toBeNull();

    // Read-only from here: the cache answers, writes are refused, no socket reopens, a reload finds no session.
    expect((await charts.list()).map((r) => r.id)).toEqual([mine]);
    expect((await charts.get(mine))!.fields.place).toBe("Faro (kept), Braga (mine)");
    await expect(charts.update(mine, { fields: { note: "after the end" } })).rejects.toMatchObject({ code: "ended" });
    await expect(charts.create({})).rejects.toMatchObject({ code: "ended" });
    expect(await parachute.resume(REDIRECT)).toBeNull();
    await Bun.sleep(1500);
    expect(sockets.length).toBe(before);
    expect(ended).toHaveLength(1);
    // The vault refuses the old token as well.
    const r = await safeFetch(`${s.vaultViaHub}/api/records/${mine}`, { headers: { authorization: `Bearer ${oldAccess}` } });
    expect(r.status).toBe(401);
  }, 120_000);
});
