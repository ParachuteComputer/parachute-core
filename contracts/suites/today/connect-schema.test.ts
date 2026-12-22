// What an app may ask of a vault's types: `@openparachute/connect/schema` (packages/connect), over real sessions against
// a real hub and vault. Looking changes nothing; adding, once agreed, adds only the fields a type lacks, and leaves
// every other field and every record as it was; a key limited to types can look and can't add; two apps adding to one
// type at the same moment both get their fields.
//
// The SDK is the client under test (as in connect-sdk.test.ts, which signs in from another origin; here the sessions are
// restored from passes the hub minted). Every call goes through `counted()`, so a write can't pass unseen.
//
// Where it runs: on the candidate, as connect-sdk.test.ts and for the same reason.
import { beforeAll, describe, expect, test } from "bun:test";
import { enc, operator, pass, runId, safeFetch, services } from "../lib.ts";
import { connect, memoryCache, MemoryKV, type Session } from "../../../packages/connect/src/index.ts";
import { apply, ensure, inspect, plan, type Declaration, type FieldSpec } from "../../../packages/connect/src/schema.ts";

const s = services();
const RUN = runId("sch").replace(/-/g, "");
const PERSON = `person-${RUN}`;
const FOLDER = `${RUN}/People/`;
/** One field name means one thing in a whole vault, and the suites share one: so each run has its own names. */
const F = (name: string) => `${name}_${RUN}`;

/** A signed-in session holding this pass, and the calls it made. */
async function app(token: string) {
  const calls: { method: string; path: string; body?: any }[] = [];
  const counted = async (url: string | URL | Request, init: RequestInit = {}) => {
    calls.push({ method: init.method ?? "GET", path: new URL(String(url)).pathname, body: init.body ? JSON.parse(String(init.body)) : undefined });
    return safeFetch(String(url), init);
  };
  const claims = JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString());
  const APP = "https://contacts.example.test/.well-known/parachute-app.json";
  const local = new MemoryKV();
  const grant = { access: token, expiresAt: Date.now() + 600_000, scope: claims.scope, vault: s.vaultName, vaultUrl: s.vaultViaHub, issuer: s.hub, door: s.hub, clientId: "c", tokenEndpoint: `${s.hub}/oauth/token`, sub: claims.sub, id: runId("grant") };
  local.setItem(`parachute-connect:${APP}:grant`, JSON.stringify(grant));
  const c = connect({ app: APP, fetch: counted as typeof fetch, storage: { session: new MemoryKV(), local }, idb: memoryCache, locks: null });
  const session: Session = (await c.resume())!;
  return { session, calls, writes: () => calls.filter((x) => x.method !== "GET") };
}

const declares = (fields: Record<string, FieldSpec>, type = PERSON, folder: string | undefined = FOLDER): Declaration => ({
  uses: [{ type, folder, label: "People", why: "Your people, as they are.", fields }],
  types: [],
});

const typeNow = async (type = PERSON) => {
  const { status, body } = await operator().get(`/types/${enc(type)}`);
  expect(status).toBe(200);
  return body;
};

/** Every record under the run's folder, whole. */
async function recordsNow(): Promise<any[]> {
  const out: any[] = [];
  for (let cursor = ""; ; ) {
    const { status, body } = await operator().get(`/records?path_prefix=${enc(`${RUN}/`)}&include_body=true&limit=500&cursor=${enc(cursor)}`);
    expect(status).toBe(200);
    out.push(...body.records);
    if (body.records.length < 500) return out.sort((a, b) => (a.id < b.id ? -1 : 1));
    cursor = body.next_cursor;
  }
}

const PEOPLE = 2000;
/** The person's own type, as years of use left it. */
const ODD: Record<string, unknown> = {
  [F("status")]: { type: "string", enum: ["friend", "family", "work"], description: "how I know them" },
  [F("keep_in_touch")]: { type: "integer", description: "every how many days" },
  [F("email")]: { type: "string", description: "the one they answer" },
  [F("met")]: { type: "json" },
  [F("code")]: { type: "integer", strict: true },
};
const phones: FieldSpec = { type: "string", cardinality: "many", description: '"mobile: +1 303 555 0142", or the number alone' };
const birthday: FieldSpec = { type: "string", description: "YYYY-MM-DD, or --MM-DD" };
const contacts = declares({
  [F("phones")]: phones,
  [F("birthday")]: birthday,
  [F("email")]: { type: "string", description: "our words for it" },
  [F("status")]: { type: "string" },
  [F("code")]: { type: "string" },
  [F("links")]: { type: "string", cardinality: "many" },
});

describe.skipIf(process.env.CONTRACT_TARGET !== "candidate")("@openparachute/connect/schema: an app looks at a person's types, and adds only what they agree to", () => {
  let before: { type: any; records: any[] };

  beforeAll(async () => {
    const op = operator();
    expect((await op.put(`/types/${enc(PERSON)}`, { description: "People I know", fields: ODD })).status).toBe(200);
    const all = Array.from({ length: PEOPLE }, (_, i) => ({
      types: [PERSON],
      path: `${FOLDER}Person ${i}`,
      body: `Made up person ${i}.`,
      // Undeclared fields too: phones as the app writes them; links mostly as one text, not a list.
      fields: { [F("email")]: `p${i}@example.test`, [F("keep_in_touch")]: i % 90, [F("phones")]: [`mobile: +1 303 555 ${String(i).padStart(4, "0")}`], [F("links")]: "https://example.test", [F("nickname")]: `P${i}` },
    }));
    for (let i = 0; i < PEOPLE; i += 100) expect((await op.post("/records", { records: all.slice(i, i + 100) })).status).toBe(201);
    expect((await op.post("/records", { types: [PERSON], path: `${RUN}/Old/Ana` })).status).toBe(201);
    expect((await op.post("/records", { path: `${FOLDER}a loose note`, body: "not a person" })).status).toBe(201);
    before = { type: await typeNow(), records: await recordsNow() };
    expect(before.records).toHaveLength(PEOPLE + 2);
  }, 120_000);

  /** The type but for what may move, and every record whole. */
  const untouched = async () => {
    expect(await typeNow()).toEqual(before.type);
    expect(await recordsNow()).toEqual(before.records);
  };

  test("inspect: what fits, what doesn't, how many; and it makes no write", async () => {
    const a = await app(await pass({ level: "write" }));
    expect(a.session.reach()).toEqual({ level: "write", types: "all", owner: null, applets: true });
    const r = await inspect(a.session, contacts);
    expect(r.canChangeTypes).toBeNull();
    expect(r.types[0]).toMatchObject({ type: PERSON, state: "notes", records: PEOPLE, elsewhere: 1, untyped: 1 });
    expect(Object.fromEntries(r.types[0]!.fields.map((f) => [f.field, f.kind]))).toEqual({
      [F("phones")]: "undeclared",
      [F("birthday")]: "undeclared",
      [F("email")]: "same",
      [F("status")]: "differs",
      [F("code")]: "refuses",
      [F("links")]: "differs",
    });
    expect(a.writes()).toEqual([]);
    expect(a.calls.length).toBeLessThan(10);
    await untouched();
  });

  test("ensure: people are there, so nobody is asked; and with a plan that isn't agreed to, nothing changes", async () => {
    const a = await app(await pass({ level: "write" }));
    await ensure(a.session, contacts, () => Promise.reject(new Error("asked")));
    let asked: unknown;
    await ensure(a.session, contacts, async (p) => ((asked = p.steps), false), { describeFields: true });
    expect(asked).toEqual([{ kind: "add-fields", type: PERSON, fields: { [F("phones")]: phones, [F("birthday")]: birthday } }]);
    expect(a.writes()).toEqual([]);
    await untouched();
  });

  test("a key limited to people: it reads as before, and is told in words that it can't add", async () => {
    const a = await app(await pass({ level: "write", tags: [PERSON] }));
    expect(a.session.reach()).toEqual({ level: "write", types: [PERSON], owner: null, applets: false });
    const r = await inspect(a.session, contacts);
    expect(r).toMatchObject({ canChangeTypes: false, types: [{ state: "notes", records: PEOPLE, elsewhere: 1, untyped: null }] });
    const p = plan(r, contacts, { describeFields: true });
    const { done, refused } = await apply(a.session, p);
    expect(done).toEqual([]);
    expect(refused).toEqual([{ step: p.steps[0]!, why: "needs-admin", message: "Your key can't add this. Ask from Parachute, or sign in with the whole vault." }]);
    await ensure(a.session, contacts, () => Promise.reject(new Error("asked")), { describeFields: true });
    const read = await a.session.api("GET", `/api/records?type=${enc(PERSON)}&limit=3`);
    expect({ status: read.status, n: (read.body as unknown[]).length }).toEqual({ status: 200, n: 3 });
    // A type the key isn't for is a 404 to it, so it isn't called missing.
    const journal = `journal-${RUN}`;
    expect((await operator().put(`/types/${enc(journal)}`, { description: "x" })).status).toBe(200);
    expect((await inspect(a.session, declares({}, journal))).types[0]).toMatchObject({ state: "cannot-write", records: null });
    await untouched();
  });

  test("describing the fields adds the missing ones; every other field, and every record, is as it was", async () => {
    const a = await app(await pass({ level: "write" }));
    const r = await ensure(a.session, contacts, async () => true, { describeFields: true });
    expect(a.writes()).toEqual([{ method: "PUT", path: expect.stringContaining("/api/types/"), body: { fields: { [F("phones")]: phones, [F("birthday")]: birthday } } }]);
    const now = await typeNow();
    expect(now.fields).toEqual({ ...ODD, [F("phones")]: phones, [F("birthday")]: birthday });
    expect({ ...now, fields: 0, updated_at: 0 }).toEqual({ ...before.type, fields: 0, updated_at: 0 });
    expect(await recordsNow()).toEqual(before.records);
    expect(r.types[0]!.fields.filter((f) => f.kind === "same").map((f) => f.field)).toEqual([F("phones"), F("birthday"), F("email")]);
    // Again: there is nothing left to ask.
    await ensure(a.session, contacts, () => Promise.reject(new Error("asked")), { describeFields: true });
  });

  test("a field its parent gives a type is declared there, strict and all", async () => {
    const [base, child] = [`base-${RUN}`, `child-${RUN}`];
    await operator().put(`/types/${enc(base)}`, { fields: { [F("rank")]: { type: "integer", strict: true, required: true } } });
    expect((await operator().put(`/types/${enc(child)}`, { parent_names: [base] })).status).toBe(200);
    const a = await app(await pass({ level: "write" }));
    expect((await inspect(a.session, declares({ [F("rank")]: { type: "string" } }, child))).types[0]!.fields).toMatchObject([{ kind: "refuses" }]);
    expect((await inspect(a.session, declares({}, child))).types[0]!.fields).toMatchObject([{ field: F("rank"), kind: "needed" }]);
  });

  // What it says of a strict field is what the vault does with one.
  test("refuses and needed are what the vault refuses, and nothing else is", async () => {
    const op = operator();
    const [strict, kin, friend, place] = [`strict-${RUN}`, `kin-${RUN}`, `friend-${RUN}`, `place-${RUN}`];
    const [who, labels, source] = [F("who"), F("labels"), F("source")];
    for (const [type, parent_names] of [[kin, []], [friend, [kin]], [place, []]] as const) expect((await op.put(`/types/${enc(type)}`, { description: "x", parent_names })).status).toBe(200);
    const fields = {
      [who]: { type: "reference", target_types: [kin], strict: true },
      [labels]: { type: "string", cardinality: "many", enum: ["a", "b"], strict: true },
      [source]: { type: "string", strict: true, required: true, default: "me" },
    };
    expect((await op.put(`/types/${enc(strict)}`, { fields })).status).toBe(200);
    for (const type of [friend, place]) expect((await op.post("/records", { types: [type], path: `${RUN}/Links/${type}` })).status).toBe(201);
    const a = await app(await pass({ level: "write" }));
    const kinds = async (to: string) => {
      const d = declares({ [who]: { type: "reference", target_types: [to] }, [labels]: { type: "string", cardinality: "many" } }, strict);
      return Object.fromEntries((await inspect(a.session, d)).types[0]!.fields.map((f) => [f.field, f.kind]));
    };
    let n = 0;
    const write = async (fields: Record<string, unknown>) => (await op.post("/records", { types: [strict], path: `${RUN}/Strict/${n++}`, fields })).status;
    expect(await kinds(friend)).toEqual({ [who]: "differs", [labels]: "differs", [source]: "needed" });
    expect(await write({ [who]: `${RUN}/Links/${friend}`, [labels]: ["c"], [source]: "x" })).toBe(201);
    expect(await kinds(place)).toMatchObject({ [who]: "refuses" });
    expect(await write({ [who]: `${RUN}/Links/${place}`, [source]: "x" })).toBe(422);
    expect(await write({})).toBe(422);
  });

  test("another type has the field's name for something else: refused in the vault's words, and nothing is added", async () => {
    const other = `other-${RUN}`;
    await operator().put(`/types/${enc(other)}`, { fields: { [F("rating")]: { type: "integer" } } });
    const a = await app(await pass({ level: "write" }));
    const d = declares({ [F("rating")]: { type: "string" }, [F("extra")]: { type: "string" } });
    const { refused } = await apply(a.session, plan(await inspect(a.session, d), d, { describeFields: true }));
    expect(refused).toMatchObject([{ why: "refused", message: expect.stringContaining(F("rating")) }]);
    expect((await typeNow()).fields).not.toHaveProperty(F("extra"));
  });

  test("the name is a plain tag here, not a type: refused in the vault's words, with nobody asked", async () => {
    const tag = `label-${RUN}`;
    expect((await operator().post("/records", { path: `${tag}/1`, tags: [tag] })).status).toBe(201);
    const a = await app(await pass({ level: "write" }));
    const refusal = { code: "refused", message: expect.stringContaining("plain tag") };
    await expect(ensure(a.session, declares({}, tag), () => Promise.reject(new Error("asked")))).rejects.toMatchObject(refusal);
    expect(a.writes()).toEqual([]);
  });

  test("a type the app brings: defined under its domain, then given the fields a newer version adds", async () => {
    const id = `dev.example.${RUN}/chart`;
    const brings = (fields: Record<string, FieldSpec>): Declaration => ({ uses: [], types: [{ parachute_type: 1, id, version: "1.0.0", label: "Chart", description: "One chart.", fields }] });
    const first: Record<string, FieldSpec> = { [F("subject")]: { type: "reference", target_types: [PERSON] }, [F("place")]: { type: "object", fields: { city: { type: "string" } } } };
    const a = await app(await pass({ level: "write" }));
    expect((await ensure(a.session, brings(first), async () => true)).types[0]).toMatchObject({ state: "fits", records: 0, fields: [{ kind: "same" }, { kind: "same" }] });
    expect(await typeNow(id)).toMatchObject({ description: "One chart.", fields: first });
    await ensure(a.session, brings({ ...first, [F("house")]: { type: "integer" } }), async () => true);
    expect(a.writes().map((w) => w.body)).toEqual([{ description: "One chart.", fields: first }, { fields: { [F("house")]: { type: "integer" } } }]);
  });

  // Both have looked, both were told yes, and then both write: nobody has seen the other's fields.
  test("two apps ensure different fields at the same moment: both sets are there after", async () => {
    const [one, two] = [await app(await pass({ level: "write" })), await app(await pass({ level: "write" }))];
    const rounds = 25;
    const puts: number[] = [];
    for (let i = 0; i < rounds; i++) {
      const type = `crew-${i}-${RUN}`;
      const exists = i % 2 === 1;
      if (exists) await operator().put(`/types/${enc(type)}`, { description: "Mine", fields: { [F("odd")]: { type: "json" } } });
      let ready = 0;
      let go = () => {};
      const both = new Promise<void>((r) => (go = r));
      const agree = async () => (++ready === 2 && go(), await both, true);
      const start = one.writes().length + two.writes().length;
      const wants = (n: number): Record<string, FieldSpec> => ({ [F(`a${n}`)]: { type: "string" }, [F(`b${n}`)]: { type: "string", cardinality: "many" }, [F("shared")]: { type: "string" } });
      const reports = await Promise.all([one, two].map((x, n) => ensure(x.session, declares(wants(n), type), agree, { describeFields: true })));
      puts.push(one.writes().length + two.writes().length - start);
      const now = await typeNow(type);
      expect(now.fields).toEqual({ ...(exists && { [F("odd")]: { type: "json" } }), ...wants(0), ...wants(1) });
      expect(now.description).toBe(exists ? "Mine" : "People");
      for (const r of reports) expect(r.types[0]).toMatchObject({ state: "fits" });
      for (const r of reports) expect(r.types[0]!.fields.every((f) => f.kind === "same")).toBe(true);
    }
    console.log(`[connect-schema] two apps, ${rounds} rounds at the same moment: PUTs per round ${puts.join(" ")}`);
  }, 60_000);
});
