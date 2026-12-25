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

const ok = (r: { status: number; body: unknown }) => expect([r.status < 300, r.body]).toEqual([true, r.body]);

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

  test("what the vault refuses is called refuses or needed beforehand", async () => {
    const op = operator();
    const [strict, friend, place] = [`strict-${RUN}`, `friend-${RUN}`, `place-${RUN}`];
    const [who, source] = [F("who"), F("source")];
    for (const type of [friend, place]) {
      expect((await op.put(`/types/${enc(type)}`, { description: "x" })).status).toBe(200);
      expect((await op.post("/records", { types: [type], path: `${RUN}/Links/${type}` })).status).toBe(201);
    }
    const fields = { [who]: { type: "reference", target_types: [friend], strict: true }, [source]: { type: "string", strict: true, required: true, default: "me" } };
    expect((await op.put(`/types/${enc(strict)}`, { fields })).status).toBe(200);
    const a = await app(await pass({ level: "write" }));
    const kinds = async (to: string) => (await inspect(a.session, declares({ [who]: { type: "reference", target_types: [to] } }, strict))).types[0]!.fields.map((f) => f.kind);
    const write = async (n: string, fields: Record<string, unknown>) => (await op.post("/records", { types: [strict], path: `${RUN}/Strict/${n}`, fields })).status;
    expect(await kinds(friend)).toEqual(["same", "needed"]);
    expect(await write("a", { [who]: `${RUN}/Links/${friend}`, [source]: "x" })).toBe(201);
    expect(await write("b", { [who]: `${RUN}/Links/${friend}` })).toBe(422);
    expect(await kinds(place)).toEqual(["refuses", "needed"]);
    expect(await write("c", { [who]: `${RUN}/Links/${place}`, [source]: "x" })).toBe(422);
  });

  test("another type has a field's name for something else: the vault refuses the whole write, so the plan leaves that field out, says so, and the rest is added", async () => {
    const op = operator();
    const [other, type] = [`other-${RUN}`, `contact-${RUN}`];
    const [kind, held, extra] = [F("rating"), F("held"), F("extra")];
    ok(await op.put(`/types/${enc(other)}`, { fields: { [kind]: { type: "integer" }, [held]: { type: "string", indexed: true } } }));
    const text: FieldSpec = { type: "string" };
    const d = declares({ [kind]: text, [held]: text, [extra]: text }, type);
    const a = await app(await pass({ level: "write" }));
    const p = plan(await inspect(a.session, d), d);
    expect(p.left_out.map((x) => x.field).sort()).toEqual([held, kind].sort());
    for (const x of p.left_out) expect(x.message).toContain(other);
    // Why they are left out: with either one, the vault makes no type at all.
    for (const field of [kind, held]) {
      const whole = { steps: [{ kind: "define" as const, type, description: "x", fields: { [field]: text, [extra]: text } }], seen: p.seen };
      expect((await apply(a.session, whole)).refused).toMatchObject([{ why: "refused", message: expect.stringContaining(field) }]);
      expect((await op.get(`/types/${enc(type)}`)).status).toBe(404);
    }
    expect(await apply(a.session, p)).toMatchObject({ done: [{ type }], refused: [] });
    expect((await typeNow(type)).fields).toEqual({ [extra]: text });
    // And it works undescribed, as the plan says.
    expect((await op.post("/records", { types: [type], path: `${RUN}/Contact/1`, fields: { [kind]: "five", [held]: "x" } })).status).toBe(201);
  });

  test("a suggested parent the vault has: one write, with the parent and only what it lacks; or on its own, as the person says", async () => {
    const op = operator();
    const [base, under, alone] = [`base2-${RUN}`, `under-${RUN}`, `alone-${RUN}`];
    const [mail, on] = [F("mail"), F("on_phone")];
    ok(await op.put(`/types/${enc(base)}`, { fields: { [mail]: { type: "string" } } }));
    ok(await op.post("/records", { types: [base], path: `${RUN}/Base/1` }));
    const wants = (type: string): Declaration => ({ uses: [{ type, suggested_parent: base, label: "Contacts", why: "x", fields: { [mail]: { type: "string" }, [on]: { type: "boolean" } } }], types: [] });
    const a = await app(await pass({ level: "write" }));
    const seen = await inspect(a.session, wants(under));
    expect(seen.types[0]).toMatchObject({ state: "missing", parent: { type: base, records: 1, setup: "inherit" } });
    expect((await ensure(a.session, wants(under), async () => true)).types[0]!.state).toBe("fits");
    expect(a.writes().map((w) => w.body)).toEqual([{ description: "Contacts", parent_names: [base], fields: { [on]: { type: "boolean" } } }]);
    expect(await typeNow(under)).toMatchObject({ parent_names: [base], fields: { [on]: { type: "boolean" } } });
    await ensure(a.session, wants(alone), async () => ({ [alone]: "standalone" as const }));
    expect(await typeNow(alone)).toMatchObject({ parent_names: null, fields: { [mail]: { type: "string" }, [on]: { type: "boolean" } } });
    // Both read as the same type to the app from here on; only what `type=<parent>` finds differs.
    for (const type of [under, alone]) {
      expect((await inspect(a.session, wants(type))).types[0]).toMatchObject({ state: "fits", fields: [{ kind: "same" }, { kind: "same" }] });
      ok(await op.post("/records", { types: [type], path: `${RUN}/${type}` }));
    }
    const all = (await op.get(`/records?type=${enc(base)}`)).body as { path: string }[];
    expect(all.map((r) => r.path).sort()).toEqual([`${RUN}/Base/1`, `${RUN}/${under}`]);
  });

  test("a parent with a rule the app would break is offered second; unique and a default are said, there and on the type itself", async () => {
    const op = operator();
    const [strict, rules] = [`strict2-${RUN}`, `rules-${RUN}`];
    const [state, mail2, how] = [F("state"), F("mail2"), F("how")];
    ok(await op.put(`/types/${enc(strict)}`, { fields: { [state]: { type: "string", enum: ["friend"], strict: true } } }));
    ok(await op.put(`/types/${enc(rules)}`, { fields: { [mail2]: { type: "string", unique: true }, [how]: { type: "string", default: "met" } } }));
    const a = await app(await pass({ level: "write" }));
    const parent = async (up: string, field: string) => (await inspect(a.session, { uses: [{ type: `new-${RUN}`, suggested_parent: up, label: "x", why: "x", fields: { [field]: { type: "string" } } }], types: [] })).types[0]!.parent;
    expect(await parent(strict, state)).toMatchObject({ setup: "standalone", fields: [{ kind: "refuses" }] });
    expect(await parent(rules, mail2)).toMatchObject({ setup: "inherit", fields: [{ kind: "same", unique: true }] });
    expect((await inspect(a.session, declares({ [mail2]: { type: "string" }, [how]: { type: "string" } }, rules))).types[0]).toMatchObject({ state: "notes", fields: [{ field: mail2, unique: true }, { field: how, default: "met" }] });
    // What `unique` means to the app.
    const add = async (n: number) => (await op.post("/records", { types: [rules], path: `${RUN}/Rules/${n}`, fields: { [mail2]: "a@example.test" } })).status;
    expect([await add(1), await add(2)]).toEqual([201, 409]);
  });

  test("the parent takes on a rule that refuses the app's records while the person is reading: they are asked again, and what they get takes them", async () => {
    const op = operator();
    const [up, type, mail3, must] = [`base3-${RUN}`, `kid-${RUN}`, F("mail3"), F("must")];
    ok(await op.put(`/types/${enc(up)}`, { fields: { [mail3]: { type: "string" } } }));
    const a = await app(await pass({ level: "write" }));
    const d: Declaration = { uses: [{ type, suggested_parent: up, label: "Kid", why: "x", fields: { [mail3]: { type: "string" } } }], types: [] };
    const offered: unknown[] = [];
    await ensure(a.session, d, async (_, r) => {
      if (offered.push(r.types[0]!.parent!.setup) === 1) ok(await op.put(`/types/${enc(up)}`, { fields: { [must]: { type: "string", strict: true, required: true } } }));
      return true;
    });
    expect(offered).toEqual(["inherit", "standalone"]);
    expect(await typeNow(type)).toMatchObject({ parent_names: null, fields: { [mail3]: { type: "string" } } });
    expect((await op.post("/records", { types: [type], path: `${RUN}/Kid/1`, fields: { [mail3]: "a@example.test" } })).status).toBe(201);
  });

  test("the parent takes on a rule between two looks of one inspection: neither type goes under it on what was seen before", async () => {
    const op = operator();
    const [up, mail4, must2] = [`base5-${RUN}`, F("mail4"), F("must2")];
    ok(await op.put(`/types/${enc(up)}`, { fields: { [mail4]: { type: "string" } } }));
    const a = await app(await pass({ level: "write" }));
    let first: Promise<unknown> | undefined;
    const between = {
      reach: () => a.session.reach(),
      api: async (method: string, path: string, body?: unknown) => {
        const get = () => a.session.api(method, path, body);
        if (!path.includes(enc(up)) || !path.endsWith("/effective")) return get();
        if (first) return first.then(get);
        const r = get();
        first = r.then(() => op.put(`/types/${enc(up)}`, { fields: { [must2]: { type: "string", strict: true, required: true } } })).then(ok);
        await first;
        return r;
      },
    };
    const d: Declaration = { uses: ["one", "two"].map((n) => ({ type: `${n}-${RUN}`, suggested_parent: up, label: n, why: "x", fields: { [mail4]: { type: "string" as const } } })), types: [] };
    const p = plan(await inspect(between, d), d);
    expect(p.steps).toMatchObject([{ parent_names: [up] }, { parent_names: [up] }]);
    expect(await apply(between, p)).toMatchObject({ done: [], refused: [{ why: "changed" }, { why: "changed" }] });
    expect(a.writes()).toEqual([]);
  });

  test("a parent that never stops changing: the person is asked five times at most, and nothing is made under it", async () => {
    const op = operator();
    const [up, type, mail5] = [`base6-${RUN}`, `never-${RUN}`, F("mail5")];
    const change = async (n: number) => ok(await op.put(`/types/${enc(up)}`, { fields: { [mail5]: { type: "string", default: `v${n}` } } }));
    await change(0);
    const a = await app(await pass({ level: "write" }));
    let asked = 0;
    const r = await ensure(a.session, { uses: [{ type, suggested_parent: up, label: "x", why: "x", fields: { [mail5]: { type: "string" } } }], types: [] }, async () => {
      if (++asked > 9) throw new Error("asked for ever");
      await change(asked);
      return true;
    });
    expect([asked, r.types[0]!.state, a.writes()]).toEqual([5, "missing", []]);
  });

  test("two folders say one field two ways, and another type has the name too: the type's own first use is what is listed, and the plan says so", async () => {
    const [firm, type, field] = [`firm-${RUN}`, `both-${RUN}`, F("reach_at")];
    const at = (t: string, folder: string, f: FieldSpec) => ({ type: t, folder: `${RUN}/${folder}/`, label: folder, why: "x", fields: { [field]: f } });
    const a = await app(await pass({ level: "write" }));
    const d: Declaration = { uses: [at(firm, "Firms", { type: "string" }), at(type, "One", { type: "string" }), at(type, "Two", { type: "string", cardinality: "many" })], types: [] };
    expect(plan(await inspect(a.session, d), d).left_out).toMatchObject([{ type, field, message: expect.stringContaining("Two") }]);
    await ensure(a.session, d, async () => true);
    expect((await typeNow(type)).fields).toEqual({ [field]: { type: "string" } });
  });

  test("a field called __proto__ that only the second folder has is sent with the rest: the vault's refusal is heard, not a yes with the field gone", async () => {
    const [type, one] = [`proto-${RUN}`, F("one2")];
    const at = (folder: string, fields: string) => ({ type, folder: `${RUN}/${folder}/`, label: folder, why: "x", fields: JSON.parse(fields) as Record<string, FieldSpec> });
    const a = await app(await pass({ level: "write" }));
    const d: Declaration = { uses: [at("One", `{"${one}":{"type":"string"}}`), at("Two", '{"__proto__":{"type":"string"}}')], types: [] };
    await expect(ensure(a.session, d, async () => true)).rejects.toMatchObject({ code: "needs-admin", message: expect.stringContaining("__proto__") });
    expect(a.writes().map((w) => Object.keys(w.body.fields))).toEqual([[one, "__proto__"]]);
    expect((await operator().get(`/types/${enc(type)}`)).status).toBe(404);
  });

  test("one type in two folders: one write makes it, with its parent and both uses' fields", async () => {
    const [up, type] = [`base4-${RUN}`, `twice-${RUN}`];
    ok(await operator().put(`/types/${enc(up)}`, { description: "x" }));
    const a = await app(await pass({ level: "write" }));
    const at = (folder: string, field: string) => ({ type, folder: `${RUN}/${folder}/`, suggested_parent: up, label: folder, why: "x", fields: { [F(field)]: { type: "string" as const } } });
    await ensure(a.session, { uses: [at("One", "one"), at("Two", "two")], types: [] }, async () => true);
    expect(a.writes().length).toBe(1);
    expect(await typeNow(type)).toMatchObject({ description: "One", parent_names: [up], fields: { [F("one")]: { type: "string" }, [F("two")]: { type: "string" } } });
  });

  test("a key limited to a type isn't told that one under it, hidden for a parent out of its reach, is missing", async () => {
    const op = operator();
    const [root, secret] = [`root-${RUN}`, `secret-${RUN}`];
    for (const [t, body] of [[secret, { description: "x" }], [root, { description: "x" }], [`${root}/diary`, { parent_names: [secret] }]] as const) ok(await op.put(`/types/${enc(t)}`, body));
    const a = await app(await pass({ level: "write", tags: [root] }));
    expect((await inspect(a.session, declares({}, `${root}/diary`))).types[0]).toMatchObject({ state: "cannot-write", records: null });
    expect((await inspect(a.session, declares({}, root))).types[0]).toMatchObject({ state: "fits" });
  });

  test("the name is a plain tag here, not a type: refused in the vault's words, with nobody asked", async () => {
    const tag = `label-${RUN}`;
    expect((await operator().post("/records", { path: `${tag}/1`, tags: [tag] })).status).toBe(201);
    const a = await app(await pass({ level: "write" }));
    const refusal = { code: "refused", message: expect.stringContaining("plain tag") };
    await expect(ensure(a.session, declares({}, tag), () => Promise.reject(new Error("asked")))).rejects.toMatchObject(refusal);
    expect(a.writes()).toEqual([]);
  });

  test("a type the app brings: only admin makes one or adds to it, so a write sign-in isn't offered it, and an admin's gets it", async () => {
    const id = `dev.example.${RUN}/chart`;
    const brings = (fields: Record<string, FieldSpec>): Declaration => ({ uses: [], types: [{ parachute_type: 1, id, version: "1.0.0", label: "Chart", description: "One chart.", fields }] });
    const first: Record<string, FieldSpec> = { [F("subject")]: { type: "reference", target_types: [PERSON] }, [F("place")]: { type: "object", fields: { city: { type: "string" } } } };
    const w = await app(await pass({ level: "write" }));
    const found = await ensure(w.session, brings(first), () => Promise.reject(new Error("asked")));
    expect(found.types[0]).toMatchObject({ state: "missing" });
    expect(plan(found, brings(first)).left_out).toMatchObject([{ type: id, message: expect.stringContaining("admin") }]);
    expect((await operator().get(`/types/${enc(id)}`)).status).toBe(404);
    const a = await app(await pass({ level: "admin" }));
    expect((await ensure(a.session, brings(first), async () => true)).types[0]).toMatchObject({ state: "fits", records: 0, fields: [{ kind: "same" }, { kind: "same" }] });
    expect(await typeNow(id)).toMatchObject({ description: "One chart.", fields: first });
    await ensure(a.session, brings({ ...first, [F("house")]: { type: "integer" } }), async () => true);
    expect(a.writes().map((w) => w.body)).toEqual([{ description: "One chart.", fields: first }, { fields: { [F("house")]: { type: "integer" } } }]);
  });

  test("another app makes the type just before this one's write arrives: theirs is as they made it, and what was agreed and is lacking is added", async () => {
    const op = operator();
    const [up, type, one, two] = [`base7-${RUN}`, `race-${RUN}`, F("race_one"), F("race_two")];
    ok(await op.put(`/types/${enc(up)}`, { description: "x" }));
    const a = await app(await pass({ level: "write" }));
    const theirs = { description: "Theirs", fields: { [one]: { type: "string", description: "theirs" } } };
    let first = true;
    const raced = {
      reach: () => a.session.reach(),
      api: async (method: string, path: string, body?: unknown) => {
        if (method === "PUT" && first) (first = false), ok(await op.put(`/types/${enc(type)}`, theirs));
        return a.session.api(method, path, body);
      },
    };
    const d: Declaration = { uses: [{ type, suggested_parent: up, label: "Mine", why: "x", fields: { [one]: { type: "string" }, [two]: { type: "string" } } }], types: [] };
    const report = await ensure(raced, d, async () => true);
    expect(await typeNow(type)).toMatchObject({ description: "Theirs", parent_names: null, fields: { ...theirs.fields, [two]: { type: "string" } } });
    expect(report.types[0]!.state).toBe("fits");
  });

  test("another client describes the field just before this one's write arrives, or drops the type: theirs stands, though this key is an admin's", async () => {
    const op = operator();
    const [type, one, two] = [`race2-${RUN}`, F("race_three"), F("race_four")];
    ok(await op.put(`/types/${enc(type)}`, { description: "x" }));
    const a = await app(await pass({ level: "admin" }));
    let meanwhile: (() => Promise<unknown>) | undefined;
    const raced = {
      reach: () => a.session.reach(),
      api: async (method: string, path: string, body?: unknown) => {
        const now = meanwhile;
        if (method === "PUT" && now) (meanwhile = undefined), await now();
        return a.session.api(method, path, body);
      },
    };
    const d = declares({ [one]: { type: "string" }, [two]: { type: "string" } }, type);
    const theirs = { type: "string", unique: true, description: "theirs" };
    meanwhile = async () => ok(await op.put(`/types/${enc(type)}`, { fields: { [one]: theirs } }));
    await ensure(raced, d, async () => true, { describeFields: true });
    expect((await typeNow(type)).fields).toEqual({ [one]: theirs, [two]: { type: "string" } });
    const more = declares({ [F("race_five")]: { type: "string" } }, type);
    const p = plan(await inspect(raced, more), more, { describeFields: true });
    meanwhile = async () => ok(await op.del(`/types/${enc(type)}`));
    expect(await apply(raced, p)).toMatchObject({ done: [], refused: [{ why: "changed" }] });
    expect((await op.get(`/types/${enc(type)}`)).status).toBe(404);
  });

  test("a step that adds fields can't take a type's parent away, whatever is put in it", async () => {
    const op = operator();
    const [up, type, more] = [`base8-${RUN}`, `kept-${RUN}`, F("more8")];
    ok(await op.put(`/types/${enc(up)}`, { description: "x" }));
    ok(await op.put(`/types/${enc(type)}`, { description: "Mine", parent_names: [up] }));
    const a = await app(await pass({ level: "admin" }));
    const d = declares({ [more]: { type: "string" } }, type);
    const p = plan(await inspect(a.session, d), d, { describeFields: true });
    Object.assign(p.steps[0]!, { parent_names: [], description: "Theirs" });
    expect(await apply(a.session, p)).toMatchObject({ done: [{ type }], refused: [] });
    expect(await typeNow(type)).toMatchObject({ description: "Mine", parent_names: [up], fields: { [more]: { type: "string" } } });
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
