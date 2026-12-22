import { describe, expect, test } from "bun:test";
import { ConnectError, type Reach } from "./index.ts";
import { apply, ensure, inspect, plan, type Declaration, type FieldSpec, type SchemaSession, type TypeDocument, type Use } from "./schema.ts";

// ── a vault, as far as types go ─────────────────────────────────────────────────────────────────────────────

type Rec = { type?: string; path: string; fields?: Record<string, unknown> };
interface VaultType {
  description?: string;
  fields?: Record<string, any> | null;
  /** What its parents give it. */
  inherited?: Record<string, any>;
}

/** /effective spells `many` and `target_tags` one way (schema-defaults.ts, parseFieldObject). */
const normal = (fields: Record<string, any>) =>
  Object.fromEntries(
    Object.entries(fields).map(([k, { many, target_tags, ...f }]) => [k, { ...f, ...(many && { many, cardinality: "many" }), ...(target_tags && { target_tags, target_types: target_tags }) }]),
  );

/** Speaks GET and PUT /api/types and GET /api/records as rest/tags.ts and rest/notes.ts do: PUT merges fields. */
function vault(o: { types?: Record<string, VaultType>; records?: Rec[]; reach?: Partial<Reach> } = {}) {
  const types = structuredClone(o.types ?? {});
  const calls: { method: string; path: string; body?: any }[] = [];
  const hooks: { before?: (method: string, path: string) => { status: number; body: unknown } | void; after?: (method: string, path: string) => void } = {};
  const reach: Reach = { level: "write", types: "all", owner: null, applets: true, ...o.reach };
  const answer = (method: string, path: string, body: any): { status: number; body: unknown } => {
    const url = new URL(path, "http://vault.test");
    const [, name, sub] = /^\/api\/types\/([^/]+)(\/effective)?$/.exec(url.pathname) ?? [];
    if (name) {
      const type = decodeURIComponent(name);
      const t = types[type];
      if (method === "PUT") {
        if (Array.isArray(reach.types) || reach.owner === false) return { status: 403, body: { error: "Forbidden", message: "needs admin" } };
        types[type] = { ...t, ...(body.description !== undefined && { description: body.description }), fields: { ...t?.fields, ...body.fields } };
        return { status: 200, body: {} };
      }
      if (!t || (Array.isArray(reach.types) && !reach.types.includes(type))) return { status: 404, body: { error_type: "tag_not_found" } };
      if (sub) return { status: 200, body: { effective_fields: normal({ ...t.inherited, ...t.fields }) } };
      return { status: 200, body: { name: type, description: t.description ?? null, fields: t.fields ?? null, count: o.records?.length } };
    }
    const q = url.searchParams;
    const found = (o.records ?? []).filter((r) => (!q.get("type") || r.type === q.get("type")) && r.path.startsWith(q.get("path_prefix") ?? ""));
    if (q.get("aggregate[op]") === "count") return { status: 200, body: [{ group: null, value: found.length }] };
    return { status: 200, body: found.slice(0, Number(q.get("limit") ?? 50)) };
  };
  const session: SchemaSession = {
    reach: () => reach,
    async api(method, path, body) {
      calls.push({ method, path, body: structuredClone(body) });
      const r = hooks.before?.(method, path) ?? answer(method, path, body);
      hooks.after?.(method, path);
      return r;
    },
  };
  return { session, types, calls, hooks, writes: () => calls.filter((c) => c.method !== "GET") };
}

const use = (fields: Record<string, FieldSpec>, more: Partial<Use> = {}): Use => ({ type: "person", folder: "People/", label: "People", why: "Your people, as they are.", fields, ...more });
const uses = (fields: Record<string, FieldSpec>, more?: Partial<Use>): Declaration => ({ uses: [use(fields, more)], types: [] });
const chart = (fields: Record<string, FieldSpec>, more: Partial<TypeDocument> = {}): TypeDocument => ({ parachute_type: 1, id: "dev.example.natal/chart", version: "1.0.0", label: "Birth chart", fields, ...more });
const text: FieldSpec = { type: "string" };
const texts: FieldSpec = { type: "string", cardinality: "many" };
const person = (fields: Record<string, any> | null, more: VaultType = {}) => ({ types: { person: { fields, ...more } } });
const people = (...fields: Record<string, unknown>[]): Rec[] => fields.map((f, i) => ({ type: "person", path: `People/${i}`, fields: f }));
const yes = async () => true;

// ── what it finds ───────────────────────────────────────────────────────────────────────────────────────────

describe("a finding for each field", () => {
  const table: [what: string, app: FieldSpec, vaultField: any, kind: string, words?: string][] = [
    ["the same", texts, { type: "string", cardinality: "many", description: "x" }, "same", "list of text"],
    ["`many: true` is the vault's other name for many", texts, { type: "string", many: true }, "same"],
    ["no type declared takes anything", text, { description: "whatever" }, "same"],
    ["strict, and as the app writes it", text, { type: "string", strict: true }, "same", "text, strict"],
    ["strict and required, and the app knows it", text, { type: "string", strict: true, required: true }, "same"],
    ["not listed", text, undefined, "undeclared", "not described"],
    ["another type", text, { type: "integer" }, "differs", "whole number"],
    ["one value, not many", texts, { type: "string" }, "differs", "text"],
    ["many, not one", text, { type: "string", cardinality: "many" }, "differs"],
    ["a list of anything takes a list of text, and is another shape", texts, { type: "array", strict: true }, "differs", "list of anything, strict"],
    ["text takes a date", { type: "date" }, { type: "string", strict: true }, "differs"],
    ["a date doesn't take text", text, { type: "date", strict: true }, "refuses"],
    ["many without a type, strict, against one value", text, { cardinality: "many", strict: true }, "refuses", "list of anything, strict"],
    ["one or many said, and no type", texts, { type: "json", cardinality: "many" }, "differs"],
    ["a closed list of values", text, { type: "string", enum: ["a", "b"] }, "differs", "text, one of: a, b"],
    ["a number field takes whole numbers", { type: "integer" }, { type: "number", strict: true }, "differs"],
    ["a link to something else", { type: "reference", target_types: ["person"] }, { type: "reference", target_types: ["place"] }, "differs"],
    ["strict, a link to something else", { type: "reference", target_types: ["person"] }, { type: "reference", target_types: ["place"], strict: true }, "refuses", "link, strict"],
    ["strict, a link to anything where one type is wanted", { type: "reference" }, { type: "reference", target_types: ["place"], strict: true }, "refuses"],
    ["strict, a list where the values are closed: in doubt, no", texts, { type: "string", cardinality: "many", enum: ["a"], strict: true }, "refuses"],
    ["a group with a link to something else in it", { type: "object", fields: { a: { type: "reference", target_types: ["person"] } } }, { type: "object", fields: { a: { type: "reference", target_types: ["place"] } } }, "differs"],
    ["strict text that names link targets, which mean nothing there", text, { type: "string", target_types: ["place"], strict: true }, "same"],
    ["a link to one of several", { type: "reference", target_types: ["person"] }, { type: "reference", target_tags: ["person", "place"] }, "same"],
    ["strict, another type", text, { type: "integer", strict: true }, "refuses", "whole number, strict"],
    ["strict, one value and not many", texts, { type: "string", strict: true }, "refuses"],
    ["strict, a closed list of values", text, { type: "string", enum: ["a"], strict: true }, "refuses"],
    ["indexed refuses another type without being strict", text, { type: "integer", indexed: true }, "refuses"],
    ["indexed, but only the list of values is closed", text, { type: "string", enum: ["a"], indexed: true }, "differs"],
    ["a group with a part of another type", { type: "object", fields: { a: text } }, { type: "object", fields: { a: { type: "integer" } }, strict: true }, "refuses"],
    ["a group with a required part the app doesn't know", { type: "object", fields: { a: text } }, { type: "object", fields: { a: text, b: { type: "string", required: true } }, strict: true }, "refuses"],
    ["a closed group without the app's part", { type: "object", fields: { a: text } }, { type: "object", open: false, fields: {} , strict: true }, "refuses"],
    ["an open group without the app's part", { type: "object", fields: { a: text } }, { type: "object", fields: {}, strict: true }, "same"],
  ];
  for (const [what, app, v, kind, vaultWords] of table) {
    test(`${kind}: ${what}`, async () => {
      const f = vault(person(v ? { x: v } : {}));
      const [t] = (await inspect(f.session, uses({ x: app }))).types;
      expect(t!.fields).toHaveLength(1);
      expect(t!.fields[0]).toMatchObject({ field: "x", kind, ...(vaultWords && { vault: vaultWords }) });
      expect(t!.state).toBe(kind === "same" || kind === "undeclared" ? "fits" : "notes");
      expect(f.writes()).toEqual([]);
    });
  }

  // The vault refuses a new record first and fills in defaults after (schemaDefaultsFor, "does NOT satisfy `required`").
  test("needed: strict, required, and unknown to the app, whether or not it has a default", async () => {
    const f = vault(
      person({
        source: { type: "string", strict: true, required: true },
        filled: { type: "string", strict: true, required: true, default: "x" },
        loose: { type: "string", required: true },
        other: { type: "integer", strict: true },
      }),
    );
    const [t] = (await inspect(f.session, uses({}))).types;
    expect(t).toMatchObject({ state: "notes", fields: [{ field: "source", kind: "needed", vault: "text, strict" }, { field: "filled", kind: "needed" }] });
    expect(t!.fields).toHaveLength(2);
  });

  test("a field its parents give it counts as declared; its own wins", async () => {
    const f = vault(person({ b: { type: "string" } }, { inherited: { a: { type: "integer", strict: true }, b: { type: "integer" } } }));
    const [t] = (await inspect(f.session, uses({ a: text, b: text }))).types;
    expect(t!.fields.map((x) => x.kind)).toEqual(["refuses", "same"]);
  });

  test("an undeclared field most records hold in another shape isn't described the app's way", async () => {
    const d = uses({ phones: texts, email: text });
    const f = vault({ ...person({}), records: people({ phones: "1", email: "a" }, { phones: "2", email: ["b"] }, { phones: ["3"], email: null }, { email: "c" }) });
    const r = await inspect(f.session, d);
    expect(r.types[0]!.fields).toMatchObject([
      { field: "phones", kind: "differs", vault: "not described; 2 differ" },
      { field: "email", kind: "undeclared", vault: "not described; 1 differ" },
    ]);
    expect(plan(r, d, { describeFields: true }).steps).toEqual([{ kind: "add-fields", type: "person", fields: { email: text } }]);
  });
});

describe("a state for each type", () => {
  const records: Rec[] = [...people({}, {}), { type: "person", path: "Old/ana" }, { path: "People/a note" }, { path: "Elsewhere" }];

  test("fits, with the counts: here, outside the folder, and in it without the type", async () => {
    const r = await inspect(vault({ ...person({}), records }).session, uses({}));
    expect(r).toMatchObject({ canChangeTypes: null, types: [{ type: "person", state: "fits", records: 2, elsewhere: 1, untyped: 1 }] });
  });

  test("no folder: everything of the type is here", async () => {
    const r = await inspect(vault({ ...person({}), records }).session, uses({}, { folder: undefined }));
    expect(r.types[0]).toMatchObject({ records: 3, elsewhere: 0, untyped: 0 });
  });

  test("a limited key can't see what isn't of its types, so it says it can't tell", async () => {
    const r = await inspect(vault({ ...person({}), records, reach: { types: ["person"] } }).session, uses({}));
    expect(r).toMatchObject({ canChangeTypes: false, types: [{ state: "fits", records: 2, elsewhere: 1, untyped: null }] });
  });

  test("missing: no such type", async () => {
    const r = await inspect(vault({ records: [{ path: "People/a note" }] }).session, uses({ a: text }));
    expect(r.types[0]).toEqual({ type: "person", state: "missing", records: 0, elsewhere: 0, untyped: 1, fields: [] });
  });

  test("a limited key is told 404 of a type it isn't for: not called missing, and no step", async () => {
    const d = uses({ a: text });
    const r = await inspect(vault({ ...person({}), reach: { types: ["journal"] } }).session, d);
    expect(r.types[0]).toMatchObject({ state: "cannot-write", records: null, elsewhere: null, untyped: null });
    expect(plan(r, d, { describeFields: true }).steps).toEqual([]);
    // A key for person sees person/friend too, so there 404 does mean missing.
    expect((await inspect(vault({ reach: { types: ["person"] } }).session, uses({}, { type: "person/friend" }))).types[0]!.state).toBe("missing");
  });

  test("cannot-write: a read-only sign-in", async () => {
    const r = await inspect(vault({ ...person({}), records, reach: { level: "read" } }).session, uses({}));
    expect(r).toMatchObject({ canChangeTypes: false, types: [{ state: "cannot-write", records: 2 }] });
  });

  test("who may change types", async () => {
    const can = async (reach: Partial<Reach>) => (await inspect(vault({ reach }).session, uses({}))).canChangeTypes;
    expect(await can({ level: "admin" })).toBe(true);
    expect(await can({ owner: false })).toBe(false);
    expect(await can({ level: "unknown", types: "unknown" })).toBeNull();
  });

  test("a key that doesn't say its types: 404 may be a type it can't see, so it can't tell", async () => {
    const d = uses({ a: text });
    const r = await inspect(vault({ reach: { types: "unknown" } }).session, d);
    expect(r.types[0]).toMatchObject({ state: "cannot-write", records: null, untyped: null });
    expect(plan(r, d).steps).toEqual([]);
  });

  test("a vault that answers something else is an error, not a missing type", async () => {
    const f = vault(person({}));
    f.hooks.before = () => ({ status: 503, body: {} });
    await expect(inspect(f.session, uses({}))).rejects.toMatchObject({ code: "offline", status: 503 });
    for (const at of ["/api/records", "/api/"]) {
      f.hooks.before = (_, path) => (path.startsWith(at) ? { status: 404, body: {} } : undefined);
      await expect(inspect(f.session, uses({}, { folder: "Prototypes/" }))).rejects.toMatchObject({ code: "refused", status: 404 });
    }
  });
});

// ── what a declaration may say (TYPE-SYSTEM-CONTRACT §2.4) ──────────────────────────────────────────────────

describe("refused before any call", () => {
  const f = (k: string, v: unknown) => ({ x: { type: "string", [k]: v } }) as unknown as Record<string, FieldSpec>;
  const table: [what: string, d: Declaration, says: string][] = [
    ...["strict", "required", "unique", "indexed", "default", "enum"].map((k): [string, Declaration, string] => [`uses: ${k}`, uses(f(k, true)), `may not set ${k}`]),
    ["a value of false is still a key it may not say", uses(f("strict", false)), "may not set strict"],
    ["in a part of a group", uses({ g: { type: "object", fields: f("strict", true) } }), "person.g.x: may not set strict"],
    ["in a type the app brings", { uses: [], types: [chart(f("strict", true))] }, "may not set strict"],
    ["a name with a domain in uses", uses({}, { type: "dev.example.natal/chart" }), "has a domain"],
    ["a name without one in types", { uses: [], types: [chart({}, { id: "chart" })] }, "has no domain"],
    ["a dot after the slash is no domain", { uses: [], types: [chart({}, { id: "chart/v1.2" })] }, "has no domain"],
    ["a use without its access row", { ...uses({}), access: [{ type: "parachute/applet" }] }, "access and uses differ"],
    ["an access row on a personal type without its use", { ...uses({}), access: [{ type: "person" }, { type: "journal" }] }, "journal: access and uses differ"],
  ];
  for (const [what, d, says] of table) {
    test(what, async () => {
      const v = vault({ ...person({}) });
      const refusal = { code: "bad_declaration", message: expect.stringContaining(says) };
      await expect(inspect(v.session, d)).rejects.toMatchObject(refusal);
      await expect(ensure(v.session, d, yes)).rejects.toMatchObject(refusal);
      expect(v.calls).toEqual([]);
    });
  }

  test("a plan made by hand is held to the same fields", async () => {
    const v = vault();
    const p = { steps: [{ kind: "define" as const, type: "person", description: "", fields: f("strict", true) }], seen: "{}" };
    await expect(apply(v.session, p)).rejects.toMatchObject({ code: "bad_declaration" });
    expect(v.calls).toEqual([]);
  });

  test("what is allowed: an optional use without a row, a built-in type and a brought one without a use, a folder row", async () => {
    const d: Declaration = { uses: [use({}, { optional: true })], types: [chart({})], access: [{ type: "parachute/applet" }, { type: "dev.example.natal/chart" }, {}] };
    expect((await inspect(vault().session, d)).types).toHaveLength(2);
  });
});

// ── what it would add ───────────────────────────────────────────────────────────────────────────────────────

describe("plan", () => {
  const plans = async (v: ReturnType<typeof vault>, d: Declaration, o?: { describeFields?: boolean }) => plan(await inspect(v.session, d), d, o).steps;

  test("a personal type that is there: nothing, unless fields are asked for, and then only the ones it lacks", async () => {
    const d = uses({ email: text, phones: texts, age: { type: "integer" } });
    const v = vault(person({ email: text, age: { type: "string" } }));
    expect(await plans(v, d)).toEqual([]);
    expect(await plans(v, d, { describeFields: true })).toEqual([{ kind: "add-fields", type: "person", fields: { phones: texts } }]);
  });

  test("a personal type that is missing: define it; when the app can do without, nothing", async () => {
    expect(await plans(vault(), uses({ email: text }))).toEqual([{ kind: "define", type: "person", description: "People", fields: { email: text } }]);
    expect(await plans(vault(), uses({ email: text }, { optional: true }), { describeFields: true })).toEqual([]);
  });

  test("the app's own type: defined when missing, and its new fields offered", async () => {
    const d: Declaration = { uses: [], types: [chart({ place: text, time: text }, { description: "One chart." })] };
    expect(await plans(vault(), d)).toEqual([{ kind: "define", type: "dev.example.natal/chart", description: "One chart.", fields: { place: text, time: text } }]);
    expect(await plans(vault({ types: { "dev.example.natal/chart": { fields: { place: { type: "json" } } } } }), d)).toEqual([
      { kind: "add-fields", type: "dev.example.natal/chart", fields: { time: text } },
    ]);
  });
});

// ── adding it ───────────────────────────────────────────────────────────────────────────────────────────────

describe("apply", () => {
  const d = uses({ email: text, phones: texts });
  async function planned(v: ReturnType<typeof vault>) {
    const p = plan(await inspect(v.session, d), d, { describeFields: true });
    v.calls.length = 0;
    return p;
  }

  test("sends only the missing fields, and leaves the rest and the description out", async () => {
    const v = vault(person({ email: { type: "string", description: "theirs" }, odd: { type: "json" } }, { description: "Mine" }));
    expect(await apply(v.session, await planned(v))).toMatchObject({ done: [{ kind: "add-fields" }], refused: [] });
    expect(v.writes()).toEqual([{ method: "PUT", path: "/api/types/person", body: { fields: { phones: texts } } }]);
    expect(v.types.person).toEqual({ description: "Mine", fields: { email: { type: "string", description: "theirs" }, odd: { type: "json" }, phones: texts } });
  });

  test("a type that moved since it was looked at isn't written", async () => {
    const v = vault(person({}));
    const p = await planned(v);
    v.types.person!.fields = { phones: { type: "integer" } };
    expect(await apply(v.session, p)).toMatchObject({ done: [], refused: [{ why: "changed" }] });
    expect(v.writes()).toEqual([]);
  });

  test("a new record isn't a change; a plan that says nothing of what was seen is refused", async () => {
    const records = people({});
    const v = vault({ ...person({}), records });
    const p = await planned(v);
    records.push(...people({}, {}));
    expect((await apply(v.session, { ...p, seen: "{}" })).refused).toMatchObject([{ why: "changed" }]);
    expect((await apply(v.session, p)).done).toHaveLength(1);
  });

  const refusals: [what: string, reach: Partial<Reach>, reply: { status: number; body: unknown }, why: string, says: string][] = [
    ["a limited key", { types: ["person"] }, { status: 403, body: { message: "m" } }, "needs-admin", "Your key can't add this. Ask from Parachute, or sign in with the whole vault."],
    ["a member", { owner: false }, { status: 403, body: { message: "m" } }, "needs-admin", "Only the owner can add this."],
    ["anyone else refused", {}, { status: 403, body: { message: "Defining a skill needs admin." } }, "needs-admin", "Defining a skill needs admin."],
    ["another type has the name", {}, { status: 422, body: { message: "1 violation", violations: [{ message: "email is a number in task" }] } }, "refused", "email is a number in task"],
    ["a server error", {}, { status: 500, body: { error: "boom" } }, "refused", "boom"],
    ["busy", {}, { status: 503, body: {} }, "offline", "Couldn't reach the vault."],
  ];
  for (const [what, reach, reply, why, says] of refusals) {
    test(`refused, in words: ${what}`, async () => {
      const v = vault({ ...person({}), reach });
      const p = await planned(v);
      v.hooks.before = (m) => (m === "PUT" ? reply : undefined);
      const { done, refused } = await apply(v.session, p);
      expect(done).toEqual([]);
      expect(refused).toMatchObject([{ why, message: expect.stringContaining(says) }]);
      expect(v.writes()).toHaveLength(1);
    });
  }

  test("an answer that was lost is settled by looking, not by sending again", async () => {
    const v = vault(person({}));
    const p = await planned(v);
    // As the platform says it when a reply is cut off halfway: no code of ours.
    v.hooks.after = (m) => {
      if (m === "PUT") throw new TypeError("network error");
    };
    expect(await apply(v.session, p)).toMatchObject({ done: [{ type: "person" }], refused: [] });
    expect(v.writes()).toHaveLength(1);
  });

  test("a change that never arrived is offline; so is a vault that can't be looked at", async () => {
    const v = vault(person({}));
    const p = await planned(v);
    const down = (only: string) => (m: string) => {
      if (m === only) throw new ConnectError("offline", "gone");
    };
    v.hooks.before = down("PUT");
    expect((await apply(v.session, p)).refused).toMatchObject([{ why: "offline" }]);
    v.calls.length = 0;
    v.hooks.before = down("GET");
    expect((await apply(v.session, p)).refused).toMatchObject([{ why: "offline" }]);
    expect(v.writes()).toEqual([]);
  });

  test("the end of access is thrown, not called offline; so is a vault that refuses to be read", async () => {
    const v = vault(person({}));
    const p = await planned(v);
    v.hooks.before = () => {
      throw new ConnectError("ended", "over");
    };
    await expect(apply(v.session, p)).rejects.toMatchObject({ code: "ended" });
    v.hooks.before = () => ({ status: 500, body: {} });
    await expect(apply(v.session, p)).rejects.toMatchObject({ code: "refused", status: 500 });
  });

  test("once something is written, a stop is reported with what was done, not thrown", async () => {
    const stops = [
      [() => ({ status: 500, body: { error: "boom" } }), "refused", "boom"],
      [() => { throw new ConnectError("ended", "Access has ended."); }, "refused", "Access has ended."],
      [() => ({ status: 503, body: {} }), "offline", "Couldn't reach the vault."],
    ] as const;
    for (const [stop, why, message] of stops) {
      const d: Declaration = { uses: [use({ email: text }), use({ due: text }, { type: "task" })], types: [] };
      const v = vault({ types: { person: { fields: {} }, task: { fields: {} } } });
      const p = plan(await inspect(v.session, d), d, { describeFields: true });
      v.hooks.before = (_, path) => (path.includes("task") ? stop() : undefined);
      expect(await apply(v.session, p)).toEqual({ done: [p.steps[0]!], refused: [{ step: p.steps[1]!, why, message }] });
      // The look after the first write.
      const w = vault({ types: { person: { fields: {} }, task: { fields: {} } } });
      w.hooks.before = (m) => (m === "GET" && w.writes().length ? stop() : undefined);
      expect((await apply(w.session, p)).refused).toMatchObject([{ step: p.steps[0]!, why, message }, { step: p.steps[1]!, why, message }]);
    }
  });

  test("two steps for one type: the second isn't refused for what the first added", async () => {
    const d: Declaration = { uses: [use({ email: text }), use({ phones: texts }, { folder: "Old/" })], types: [] };
    for (const types of [{ person: { fields: {} } }, {}] as Record<string, VaultType>[]) {
      const v = vault({ types });
      const p = plan(await inspect(v.session, d), d, { describeFields: true });
      expect(await apply(v.session, p)).toEqual({ done: p.steps, refused: [] });
      expect(v.types.person!.fields).toEqual({ email: text, phones: texts });
    }
  });

  test("a field one step added is never changed by the next", async () => {
    const d: Declaration = { uses: [use({ phones: texts }), use({ phones: text, email: text }, { folder: "Old/" })], types: [] };
    const v = vault(person({}));
    const p = plan(await inspect(v.session, d), d, { describeFields: true });
    expect(await apply(v.session, p)).toMatchObject({ done: [p.steps[0]!], refused: [{ step: p.steps[1]!, why: "changed" }] });
    const w = vault(person({}));
    await ensure(w.session, d, yes, { describeFields: true });
    for (const x of [v, w]) expect(x.types.person!.fields!.phones).toEqual(texts);
    expect(w.types.person!.fields!.email).toEqual(text);
  });

  test("access that ends as ensure writes is thrown as ended, not as the vault's refusal", async () => {
    const v = vault(person({}));
    let over = false;
    v.hooks.before = (m) => {
      if ((over ||= m === "PUT")) throw new ConnectError("ended", "over");
    };
    await expect(ensure(v.session, uses({ email: text }), yes, { describeFields: true })).rejects.toMatchObject({ code: "ended" });
  });

  test("a write someone else overwrote at the same moment is reported as changed", async () => {
    const v = vault(person({}));
    const p = await planned(v);
    v.hooks.after = (m) => void (m === "PUT" && (v.types.person!.fields = {}));
    expect((await apply(v.session, p)).refused).toMatchObject([{ why: "changed" }]);
  });
});

describe("ensure", () => {
  test("nothing to add: nobody is asked", async () => {
    const v = vault(person({ odd: { type: "json" } }));
    let asked = 0;
    const r = await ensure(v.session, uses({ email: text }), async () => !!++asked);
    expect({ asked, state: r.types[0]!.state, writes: v.writes() }).toEqual({ asked: 0, state: "fits", writes: [] });
  });

  test("not agreed: nothing is sent", async () => {
    const v = vault();
    expect((await ensure(v.session, uses({ email: text }), async () => false)).types[0]!.state).toBe("missing");
    expect(v.writes()).toEqual([]);
  });

  test("agreed: added, and the report is of the vault afterwards", async () => {
    const v = vault();
    const r = await ensure(v.session, uses({ email: text }), async (p, before) => p.steps.length === 1 && before.types[0]!.state === "missing");
    expect(r.types[0]).toMatchObject({ state: "fits", fields: [{ field: "email", kind: "same" }] });
  });

  test("known not to be allowed: nobody is asked for what can't be done", async () => {
    const v = vault({ reach: { owner: false } });
    const r = await ensure(v.session, uses({ email: text }), () => Promise.reject(new Error("asked")));
    expect(r).toMatchObject({ canChangeTypes: false, types: [{ state: "missing" }] });
  });

  test("refused after the yes: thrown, with the reason", async () => {
    const v = vault();
    for (const [status, code] of [[403, "needs-admin"], [422, "refused"]] as const) {
      v.hooks.before = (m) => (m === "PUT" ? { status, body: { message: "a reserved name" } } : undefined);
      await expect(ensure(v.session, uses({ email: text }), yes)).rejects.toMatchObject({ code, message: "a reserved name" });
    }
  });

  test("one type in two folders: each use has its own findings, and both sets of fields are added", async () => {
    const v = vault({ ...person({}), records: [...people({}), { type: "person", path: "Clients/1" }, { type: "person", path: "Clients/2" }] });
    const d: Declaration = { uses: [use({ email: text }), use({ phones: texts }, { folder: "Clients/" })], types: [] };
    const r = await ensure(v.session, d, yes, { describeFields: true });
    expect(r.types).toMatchObject([{ records: 1, fields: [{ field: "email", kind: "same" }] }, { records: 2, fields: [{ field: "phones", kind: "same" }] }]);
    expect(v.types.person!.fields).toEqual({ email: text, phones: texts });
  });

  test("another app defined the type while the person was reading: the agreed fields it lacks are added, its own kept", async () => {
    const v = vault();
    let asked = 0;
    const r = await ensure(v.session, uses({ email: text, phones: texts }), async () => {
      asked++;
      v.types.person = { description: "Theirs", fields: { email: { type: "string", description: "theirs" }, handles: texts } };
      return true;
    });
    expect(asked).toBe(1);
    expect(v.types.person).toEqual({ description: "Theirs", fields: { email: { type: "string", description: "theirs" }, handles: texts, phones: texts } });
    expect(r.types[0]!.state).toBe("fits");
  });

  test("what the person agreed to isn't widened: a type deleted meanwhile isn't made again; a field that went missing isn't added", async () => {
    const d = uses({ email: text, phones: texts });
    const deleted = vault(person({ email: text }));
    await ensure(deleted.session, d, async () => delete deleted.types.person, { describeFields: true });
    expect(deleted.writes()).toEqual([]);
    const stripped = vault(person({ email: text }));
    const r = await ensure(stripped.session, d, async () => !!(stripped.types.person!.fields = {}), { describeFields: true });
    expect(stripped.writes().map((w) => w.body)).toEqual([{ fields: { phones: texts } }]);
    expect(r.types[0]!.fields.map((f) => f.kind)).toEqual(["undeclared", "same"]);
  });

  test("a vault that keeps changing isn't chased for ever", async () => {
    const v = vault(person({}));
    v.hooks.after = (m) => void (m === "PUT" && (v.types.person!.fields = {}));
    await ensure(v.session, uses({ email: text }), yes, { describeFields: true });
    expect(v.writes()).toHaveLength(5);
  });
});
