import { describe, expect, test } from "bun:test";
import { ConnectError, type Reach } from "./index.ts";
import { apply, ensure, inspect, plan, type Declaration, type FieldSpec, type SchemaSession, type Setup, type TypeDocument, type Use } from "./schema.ts";

// ── a vault, as far as types go ─────────────────────────────────────────────────────────────────────────────

type Rec = { type?: string; path: string; fields?: Record<string, unknown> };
interface VaultType {
  description?: string;
  fields?: Record<string, any> | null;
  /** What its parents give it. */
  inherited?: Record<string, any>;
  parent_names?: string[];
  origin?: string;
}

/** /effective spells `many` and `target_tags` one way, and leaves a default out (schema-defaults.ts, parseFieldObject). */
const normal = (fields: Record<string, any>) =>
  Object.fromEntries(
    Object.entries(fields).map(([k, { many, target_tags, default: _, ...f }]) => [k, { ...f, ...(many && { many, cardinality: "many" }), ...(target_tags && { target_tags, target_types: target_tags }) }]),
  );

/** Speaks GET and PUT /api/types and GET /api/records as rest/tags.ts and rest/notes.ts do: PUT merges fields, and
 *  refuses them all when another type has one of the names for something else. */
function vault(o: { types?: Record<string, VaultType>; records?: Rec[]; reach?: Partial<Reach> } = {}) {
  const types: Record<string, VaultType> = Object.assign(Object.create(null), structuredClone(o.types ?? {})); // no name is there before it is made
  const calls: { method: string; path: string; body?: any }[] = [];
  const hooks: { before?: (method: string, path: string) => { status: number; body: unknown } | void; after?: (method: string, path: string) => void } = {};
  const reach: Reach = { level: "write", types: "all", owner: null, applets: true, ...o.reach };
  const inEffect = (type: string): Record<string, any> => ({ ...types[type]?.inherited, ...Object.assign(Object.create(null), ...(types[type]?.parent_names ?? []).map(inEffect)), ...types[type]?.fields });
  const answer = (method: string, path: string, body: any): { status: number; body: unknown } => {
    const url = new URL(path, "http://vault.test");
    const [, name, sub] = /^\/api\/types\/([^/]+)(\/effective)?$/.exec(url.pathname) ?? [];
    if (name) {
      const type = decodeURIComponent(name);
      const t = types[type];
      if (method === "PUT") {
        if (Array.isArray(reach.types) || reach.owner === false) return { status: 403, body: { error: "Forbidden", message: "needs admin" } };
        if (t && url.searchParams.get("if_exists") === "error") return { status: 409, body: { error_type: "type_exists", message: "there already" } };
        if (url.searchParams.get("if_field_exists") === "error") {
          if (!t) return { status: 404, body: { error_type: "tag_not_found" } };
          if (Object.keys(body.fields).some((k) => Object.hasOwn(inEffect(type), k))) return { status: 409, body: { error_type: "field_exists", message: "there already" } };
        }
        const violations = Object.entries(types).flatMap(([other, x]) => (other === type || x.origin === "builtin" ? [] : Object.entries(body.fields ?? {}).flatMap(([k, f]: [string, any]) => (Object.hasOwn(x.fields ?? {}, k) && (x.fields![k].type !== f.type || x.fields![k].indexed) ? [{ message: `${k}: ${other}` }] : []))));
        if (violations.length) return { status: 422, body: { error_type: "tag_field_conflict", violations } };
        types[type] = { ...t, ...(body.parent_names && { parent_names: body.parent_names }), ...(body.description !== undefined && { description: body.description }), fields: { ...t?.fields, ...body.fields } };
        return { status: 200, body: {} };
      }
      if (!t || (Array.isArray(reach.types) && !reach.types.includes(type))) return { status: 404, body: { error_type: "tag_not_found" } };
      if (sub) return { status: 200, body: { effective_fields: normal(inEffect(type)) } };
      return { status: 200, body: { name: type, description: t.description ?? null, fields: t.fields ?? null, parent_names: t.parent_names ?? null, count: o.records?.length } };
    }
    const q = url.searchParams;
    if (url.pathname === "/api/types") return { status: 200, body: Object.entries(types).map(([name, t]) => ({ name, ...(t.origin && { origin: t.origin }), ...(q.get("include_schema") && { fields: t.fields ?? null }) })) };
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
  });

  test("a limited key's 404 under its own type may be one hidden for its parent: not called missing; its type itself is missing", async () => {
    const v = vault({ reach: { types: ["recipe"] } });
    const at = async (type: string) => (await inspect(v.session, uses({ email: text }, { type }))).types[0];
    expect(await at("recipe/diary")).toMatchObject({ state: "cannot-write", records: null, elsewhere: null, untyped: null, fields: [] });
    expect(await at("recipe")).toMatchObject({ state: "missing", records: 0 });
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
    expect((await inspect(vault({ reach: { types: "unknown" } }).session, uses({}, { type: "know" }))).types[0]!.state).toBe("cannot-write");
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
    ["a domain that isn't one", { uses: [], types: [chart({}, { id: "Dev.example/chart" })] }, "has no domain"],
    ["a domain and no name", { uses: [], types: [chart({}, { id: "dev.example" })] }, "has no domain"],
    ["a type suggested as its own parent", uses({}, { suggested_parent: "person" }), "suggested_parent"],
    ["a parent the vault lets nothing go under", uses({}, { suggested_parent: "parachute/note" }), "suggested_parent"],
    ["one type with two parents", { uses: [use({}, { type: "contact", suggested_parent: "person" }), use({}, { type: "contact", folder: "Clients/", suggested_parent: "company" })], types: [] }, "contact: suggested_parent"],
    ["a type written as a tag", uses({}, { type: "#contact" }), "not a type's name"],
    ["a parent written as a tag", uses({}, { type: "contact", suggested_parent: "#person" }), "suggested_parent"],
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

  test("the app's own type, without admin: no step, and the plan says so; the person's own types still go ahead", async () => {
    const d: Declaration = { ...uses({ email: text }), types: [chart({ place: text })] };
    const v = vault();
    const p = plan(await inspect(v.session, d), d);
    expect(p.steps.map((s) => s.type)).toEqual(["person"]);
    expect(p.left_out).toEqual([{ type: "dev.example.natal/chart", message: "Only an admin sign-in can add dev.example.natal/chart. It works anyway." }]);
    await ensure(v.session, d, yes);
    expect(Object.keys(v.types)).toEqual(["person"]);
    // Asked once: with person there, nothing is left that this sign-in may do.
    await ensure(v.session, d, () => Promise.reject(new Error("asked")));
    const there = plan(await inspect(vault({ types: { "dev.example.natal/chart": { fields: { place: text } } } }).session, d), d);
    expect(there.left_out).toEqual([]);
  });

  test("the app's own type: defined when missing, and its new fields offered", async () => {
    const admin = { reach: { level: "admin" } } as const;
    const d: Declaration = { uses: [], types: [chart({ place: text, time: text }, { description: "One chart." })] };
    expect(await plans(vault(admin), d)).toEqual([{ kind: "define", type: "dev.example.natal/chart", description: "One chart.", fields: { place: text, time: text } }]);
    expect(await plans(vault({ ...admin, types: { "dev.example.natal/chart": { fields: { place: { type: "json" } } } } }), d)).toEqual([
      { kind: "add-fields", type: "dev.example.natal/chart", fields: { time: text } },
    ]);
  });
});

// ── a suggested parent ──────────────────────────────────────────────────────────────────────────────────────

describe("a missing type with a suggested parent", () => {
  const contact = (fields: Record<string, FieldSpec>, more: Partial<Use> = {}) => uses(fields, { type: "contact", label: "Contacts", suggested_parent: "person", ...more });
  const d = contact({ email: text, phones: texts });
  const setups = async (v: ReturnType<typeof vault>, setup?: Record<string, Setup>) => plan(await inspect(v.session, d), d, { setup });

  test("the vault has the parent: what it holds of the app's fields, and going under it is offered first", async () => {
    const v = vault({ ...person({ email: text }), records: people({}, {}) });
    const [t] = (await inspect(v.session, d)).types;
    expect(t).toMatchObject({ state: "missing", fields: [], parent: { type: "person", records: 2, setup: "inherit", fields: [{ field: "email", kind: "same" }, { field: "phones", kind: "undeclared" }] } });
    expect((await setups(v)).steps).toEqual([{ kind: "define", type: "contact", description: "Contacts", parent_names: ["person"], fields: { phones: texts } }]);
    expect((await setups(v, { contact: "standalone" })).steps).toEqual([{ kind: "define", type: "contact", description: "Contacts", fields: { email: text, phones: texts } }]);
  });

  test("a rule of the parent's that would refuse what the app writes: on its own is offered first, and the other can still be chosen", async () => {
    for (const rule of [{ email: { type: "string", enum: ["a"], strict: true } }, { source: { type: "string", strict: true, required: true } }]) {
      const v = vault(person(rule));
      expect((await inspect(v.session, d)).types[0]!.parent!.setup).toBe("standalone");
      expect((await setups(v)).steps[0]).not.toHaveProperty("parent_names");
      expect((await setups(v, { contact: "inherit" })).steps[0]).toHaveProperty("parent_names", ["person"]);
    }
  });

  test("unique and a default on the parent are said, and don't change the offer", async () => {
    const v = vault(person({ email: { type: "string", unique: true }, phones: { ...texts, default: ["none"] } }));
    expect((await inspect(v.session, d)).types[0]!.parent).toMatchObject({ setup: "inherit", fields: [{ field: "email", unique: true, vault: "text, unique" }, { field: "phones", default: ["none"], vault: 'list of text, default ["none"]' }] });
  });

  test("a parent named by a domain: only admin may put a type under it, so on its own is offered first to others", async () => {
    const c = contact({ email: text }, { suggested_parent: "computer.parachute/contact" });
    const types = { "computer.parachute/contact": { fields: { email: text } } };
    expect((await inspect(vault({ types }).session, c)).types[0]!.parent).toMatchObject({ setup: "standalone" });
    expect((await inspect(vault({ types, reach: { level: "admin" } }).session, c)).types[0]!.parent).toMatchObject({ setup: "inherit" });
  });

  test("no such parent, a plain tag of that name, or the type is already there: nothing about a parent", async () => {
    const none = vault();
    const tag = vault();
    tag.hooks.before = (_, path) => (path.startsWith("/api/types/person") ? { status: 422, body: { error: "a plain tag" } } : undefined);
    const there = vault({ types: { person: { fields: { email: text } }, contact: { fields: {} } } });
    for (const v of [none, tag, there]) {
      expect((await inspect(v.session, d)).types[0]).not.toHaveProperty("parent");
      expect((await setups(v, { contact: "inherit" })).steps).toEqual(v === there ? [] : [{ kind: "define", type: "contact", description: "Contacts", fields: { email: text, phones: texts } }]);
    }
  });

  test("ensure: one PUT, with the parent and only what it lacks; the answer may be the choice", async () => {
    const under = vault(person({ email: text }));
    expect((await ensure(under.session, d, yes)).types[0]).toMatchObject({ state: "fits", fields: [{ kind: "same" }, { kind: "same" }] });
    expect(under.writes()).toEqual([{ method: "PUT", path: "/api/types/contact?if_exists=error", body: { description: "Contacts", parent_names: ["person"], fields: { phones: texts } } }]);
    const alone = vault(person({ email: text }));
    await ensure(alone.session, d, async () => ({ contact: "standalone" }));
    expect(alone.writes().map((w) => w.body)).toEqual([{ description: "Contacts", fields: { email: text, phones: texts } }]);
  });

  const strictSource = { source: { type: "string", strict: true, required: true } };

  test("the parent changed while the person was reading, and nothing they were told did: still put where they said, asked once", async () => {
    const v = vault(person({ email: text }));
    let asked = 0;
    await ensure(v.session, d, async () => (asked++ || (v.types.person!.fields = { email: text, nick: text }), true));
    expect([asked, v.writes().map((w) => w.body)]).toEqual([1, [{ description: "Contacts", parent_names: ["person"], fields: { phones: texts } }]]);
  });

  test("the parent took on a rule that refuses what the app writes while the person was reading: they are asked again, with what is offered first now", async () => {
    const run = async (again: boolean | Record<string, Setup>) => {
      const v = vault(person({ email: text }));
      const asked: [parents: unknown, offered: unknown][] = [];
      await ensure(v.session, d, async (p, r) => {
        asked.push([(p.steps[0] as { parent_names?: string[] }).parent_names, r.types[0]!.parent!.setup]);
        if (asked.length > 1) return again;
        v.types.person!.fields = { email: text, ...strictSource };
        return true;
      });
      expect(asked).toEqual([[["person"], "inherit"], [undefined, "standalone"]]);
      return v.writes().map((w) => w.body);
    };
    expect(await run(true)).toEqual([{ description: "Contacts", fields: { email: text, phones: texts } }]);
    expect(await run(false)).toEqual([]);
    // Told, and still under it: not asked a third time.
    expect(await run({ contact: "inherit" })).toEqual([{ description: "Contacts", parent_names: ["person"], fields: { phones: texts } }]);
  });

  test("so with unique; a rule they were told of the first time isn't news", async () => {
    const v = vault(person({ email: text, ...strictSource }));
    let asked = 0;
    await ensure(v.session, d, async () => {
      if (!asked++) v.types.person!.fields = { email: text, ...strictSource, nick: text };
      return { contact: "inherit" };
    });
    expect([asked, v.writes().length]).toEqual([1, 1]);
    const u = vault(person({ email: text }));
    asked = 0;
    await ensure(u.session, d, async () => (asked++ || (u.types.person!.fields = { email: { ...text, unique: true } }), true));
    expect([asked, u.types.contact!.parent_names]).toEqual([2, ["person"]]);
  });

  test("the type in two folders: one write, one parent, for all of its fields; it's offered on its own first when either would be refused", async () => {
    const two = (b: Record<string, FieldSpec>): Declaration => ({ uses: [use({ email: text }, { type: "contact" }), use(b, { type: "contact", folder: "Clients/", label: "Clients", suggested_parent: "person" })], types: [] });
    const v = vault(person({ email: text, phones: texts }));
    await ensure(v.session, two({ phones: texts, vat: text, email: text }), yes);
    expect(v.writes().map((w) => w.body)).toEqual([{ description: "People", parent_names: ["person"], fields: { vat: text } }]);
    const r = await inspect(vault(person({ phones: { ...text, strict: true } })).session, two({ phones: texts }));
    expect(r.types.map((t) => t.parent!.setup)).toEqual(["standalone", "standalone"]);
  });

  test("two folders say one field two ways: the first is listed, and the plan says so", async () => {
    const two: Declaration = { uses: [use({ phones: texts }, { type: "contact" }), use({ phones: text, vat: text }, { type: "contact", folder: "Clients/" })], types: [] };
    const p = plan(await inspect(vault().session, two), two);
    expect(p.steps.map((s) => s.fields)).toEqual([{ phones: texts, vat: text }]);
    expect(p.left_out).toEqual([{ type: "contact", field: "phones", message: "contact lists phones as list of text, and People has it as text. It works anyway." }]);
  });

  test("a step that makes a type is never sent for one that is there: its parent and description are the person's", async () => {
    const v = vault({ types: { person: { fields: { email: text } }, company: { fields: { vat: text } } } });
    const step = (up: string, description: string) => ({ kind: "define" as const, type: "contact", description, parent_names: [up], fields: { nick: text } });
    const { seen } = plan(await inspect(v.session, { uses: [use({}), use({}, { type: "company" }), use({}, { type: "contact" })], types: [] }), { uses: [], types: [] });
    expect(await apply(v.session, { steps: [step("person", "One"), step("company", "Two")], seen })).toMatchObject({ done: [{ description: "One" }], refused: [{ why: "changed" }] });
    expect(v.types.contact).toMatchObject({ description: "One", parent_names: ["person"] });
  });

  test("another app makes the type between the last look and the write: theirs is kept whole, and the step is refused as changed", async () => {
    for (const setup of ["inherit", "standalone"] as const) {
      const v = vault(person({ email: text }));
      const p = plan(await inspect(v.session, d), d, { setup: { contact: setup } });
      const theirs = { description: "Theirs", parent_names: ["company"], fields: { phones: { ...text, description: "theirs" } } };
      v.hooks.before = (m) => void (m === "PUT" && (v.types.contact = structuredClone(theirs)));
      expect(await apply(v.session, p)).toMatchObject({ done: [], refused: [{ step: { type: "contact" }, why: "changed" }] });
      expect(v.types.contact).toEqual(theirs);
    }
  });

  test("a step that adds fields sends only fields, whatever else was put in it: a type's parents and description stay", async () => {
    const v = vault({ types: { person: { fields: { email: text } }, contact: { description: "Mine", parent_names: ["person"], fields: {} } } });
    const p = plan(await inspect(v.session, d), d, { describeFields: true });
    for (const parent_names of [[], ["company"]]) Object.assign(p.steps[0]!, { parent_names, description: "Theirs" });
    expect(await apply(v.session, p)).toMatchObject({ done: [{ type: "contact" }], refused: [] });
    expect(v.writes().map((w) => w.body)).toEqual([{ fields: { phones: texts } }]);
    expect(v.types.contact).toEqual({ description: "Mine", parent_names: ["person"], fields: { phones: texts } });
  });

  test("the answer is lost, and another app made the type on its own meanwhile: not called done, whatever fields the parent has", async () => {
    for (const theirs of [{}, { email: text }]) {
      const v = vault(person(theirs));
      const p = plan(await inspect(v.session, d), d);
      v.hooks.before = (m) => {
        if (m !== "PUT") return;
        v.types.contact = { fields: { email: text, phones: texts } };
        throw new ConnectError("offline", "gone");
      };
      expect(await apply(v.session, p)).toMatchObject({ done: [], refused: [{ why: "offline" }] });
    }
    // The write landed and only its answer was lost: done.
    const v = vault(person({}));
    const p = plan(await inspect(v.session, d), d);
    v.hooks.after = (m) => {
      if (m === "PUT") throw new ConnectError("offline", "gone");
    };
    expect(await apply(v.session, p)).toMatchObject({ done: [{ type: "contact" }], refused: [] });
  });

  test("the parent, a type of the app's too, changed meanwhile: a field nobody was asked about doesn't push out one that was agreed", async () => {
    const v = vault(person({}));
    const two: Declaration = { uses: [use({ phones: { type: "array" } }), use({ phones: text }, { type: "contact", suggested_parent: "person" })], types: [] };
    await ensure(v.session, two, async () => ((v.types.person!.fields = { nick: text }), true));
    expect(v.types.contact).toMatchObject({ parent_names: ["person"], fields: { phones: text } });
  });

  test("the parent went away meanwhile: the type isn't made another way than was agreed, and they are asked about the other way", async () => {
    for (const again of [false, true]) {
      const v = vault(person({ email: text }));
      let asked = 0;
      expect((await ensure(v.session, d, async () => (asked++ ? again : delete v.types.person))).types[0]!.state).toBe(again ? "fits" : "missing");
      expect([asked, v.writes().map((w) => w.body)]).toEqual([2, again ? [{ description: "Contacts", fields: { email: text, phones: texts } }] : []]);
    }
  });

  test("asked again about one type, the answer may be another setup for the rest too: each is made as said", async () => {
    const v = vault({ types: { person: { fields: {} }, company: { fields: {} } } });
    const two: Declaration = { uses: [use({ email: text }, { type: "contact", suggested_parent: "person" }), use({ vat: text }, { type: "client", suggested_parent: "company" })], types: [] };
    let asked = 0;
    await ensure(v.session, two, async () => {
      if (asked++) return { contact: "standalone", client: "standalone" };
      v.types.person!.fields = strictSource;
      v.types.company!.fields = { nick: text };
      return true;
    });
    expect([v.types.contact, v.types.client]).toEqual([{ description: "People", fields: { email: text } }, { description: "People", fields: { vat: text } }]);
  });

  test("asked again, what is shown is what is written, whether the answer is yes or the same choice by name; a type someone made meanwhile gets nothing unshown", async () => {
    const two: Declaration = { uses: [use({ email: text }, { type: "contact", suggested_parent: "person" }), use({ vat: text }, { type: "client", suggested_parent: "company" })], types: [] };
    for (const by of [undefined, "inherit", "standalone"] as const) {
      const v = vault({ types: { person: { fields: {} }, company: { fields: { vat: text } } } });
      let shown: unknown[] = [];
      await ensure(v.session, two, async (p) => {
        if (shown.length) return (shown = p.steps), by ? { contact: "standalone", client: by } : true;
        shown = p.steps;
        v.types.person!.fields = strictSource;
        if (by === "standalone") v.types.client = { fields: {} };
        else v.types.company!.fields = {};
        return true;
      });
      expect(v.types.client!.fields).toEqual(by === "standalone" ? {} : { vat: text });
      expect(v.writes().map(({ body }) => body.fields)).toEqual(shown.map((s: any) => s.fields));
    }
  });

  test("a parent that never stops changing: asked again a few times, each yes acted on, and then left", async () => {
    const v = vault(person({ email: text }));
    let asked = 0;
    let n = 0;
    // Another value to agree to each time, just before the write looks.
    v.hooks.before = (_, path) => void (asked && path === "/api/types/contact" && (v.types.person!.fields = { email: { ...text, default: `${n++}` } }));
    const r = await ensure(v.session, d, async () => {
      if (++asked > 20) throw new Error("asked for ever");
      return true;
    });
    expect([asked, r.types[0]!.state, v.writes()]).toEqual([5, "missing", []]);
    // It settles before the last look: the last yes is acted on.
    const w = vault(person({ email: text }));
    asked = 0;
    await ensure(w.session, d, async () => (asked++ < 4 && (w.types.person!.fields = { email: { ...text, default: `${asked}` } }), true));
    expect([asked, w.writes().length]).toEqual([5, 1]);
  });

  test("each yes is tried again after a change that is no news, the last one too", async () => {
    const v = vault(person({ email: text }));
    let asked = 0;
    let n = 0;
    // After the fifth yes someone adds a field that means nothing to the app, twice.
    v.hooks.before = (_, path) => void (asked === 5 && path === "/api/types/contact" && n < 2 && (v.types.person!.fields![`n${n++}`] = text));
    await ensure(v.session, d, async () => (asked++ < 4 && (v.types.person!.fields = { email: { ...text, default: `${asked}` } }), true));
    expect([asked, v.writes().length]).toEqual([5, 1]);
  });

  test("when the asking stops, what needs no new yes is still added", async () => {
    const both: Declaration = { uses: [use({ email: text }, { type: "contact", suggested_parent: "person" }), use({ vat: text }, { type: "client", suggested_parent: "company" })], types: [] };
    const v = vault({ types: { person: { fields: { email: text } }, company: { fields: {} } } });
    let asked = 0;
    await ensure(v.session, both, async () => {
      v.types.person!.fields = { email: { ...text, default: `${asked}` } };
      v.types.company!.fields = { [`n${asked}`]: text };
      return !!++asked;
    });
    expect([asked, v.writes().map((w) => w.body)]).toEqual([5, [{ description: "People", parent_names: ["company"], fields: { vat: text } }]]);
  });

  test("two missing types with one parent that changes as they are looked at: what is offered and what is written go by one look", async () => {
    const both: Declaration = { uses: [use({ email: text }, { type: "contact", suggested_parent: "person" }), use({ nick: text }, { type: "client", suggested_parent: "person" })], types: [] };
    const v = vault(person({ email: text }));
    let looks = 0;
    v.hooks.after = (_, path) => void (path === "/api/types/person/effective" && !looks++ && (v.types.person!.fields = { email: text, ...strictSource }));
    const p = plan(await inspect(v.session, both), both);
    expect(looks).toBe(1);
    expect(await apply(v.session, p)).toMatchObject({ done: [], refused: [{ why: "changed" }, { why: "changed" }] });
    expect(Object.keys(v.types)).toEqual(["person"]);
  });

  test("the parent is written in the same plan, and someone else changes it at that moment: their rule isn't taken for one that was agreed", async () => {
    const both: Declaration = { uses: [use({ nick: text }), use({ email: text }, { type: "contact", suggested_parent: "person" })], types: [] };
    const v = vault(person({ email: text }));
    const p = plan(await inspect(v.session, both), both, { describeFields: true });
    const theirs: [string, (t: VaultType) => void][] = [
      ["a rule", (t) => Object.assign(t.fields!, strictSource)],
      ["a rule on the field the plan adds", (t) => (t.fields!.nick = { ...text, unique: true })],
      ["a default on it", (t) => (t.fields!.nick = { ...text, default: "x" })],
      ["a field gone that was left to the parent", (t) => delete t.fields!.email],
      ["a parent of its own", (t) => (t.parent_names = ["other"])],
    ];
    for (const [what, change] of theirs) {
      const v = vault(person({ email: text }));
      v.hooks.after = (m) => void (m === "PUT" && change(v.types.person!));
      expect([what, await apply(v.session, p)]).toMatchObject([what, { done: [{ type: "person" }], refused: [{ step: { type: "contact" }, why: "changed" }] }]);
    }
    // Alone, the plan's own change to the parent is no news.
    const w = vault(person({ email: text }));
    expect((await apply(w.session, plan(await inspect(w.session, both), both, { describeFields: true }))).refused).toEqual([]);
  });

  test("a field the same plan adds to the parent is left to the parent, whichever is declared first; one said another way is told", async () => {
    const up = use({ phones: texts, nick: text });
    const kid = use({ phones: text, nick: text, vat: text }, { type: "contact", label: "Contacts", suggested_parent: "person" });
    for (const both of [[up, kid], [kid, up]]) {
      const d: Declaration = { uses: both, types: [] };
      const v = vault(person({}));
      const p = plan(await inspect(v.session, d), d, { describeFields: true });
      expect(p.steps).toMatchObject([{ kind: "add-fields", type: "person", fields: { phones: texts, nick: text } }, { kind: "define", type: "contact", parent_names: ["person"] }]);
      expect(p.steps[1]!.fields).toEqual({ vat: text });
      expect(p.left_out).toEqual([{ type: "contact", field: "phones", message: "contact won't list phones: person has it as list of text, and here it is text. It works anyway." }]);
      expect((await apply(v.session, p)).refused).toEqual([]);
      expect(v.types.contact!.fields).toEqual({ vat: text });
      // On its own it has no parent to leave them to.
      expect(plan(await inspect(vault(person({})).session, d), d, { describeFields: true, setup: { contact: "standalone" } }).steps.find((s) => s.type === "contact")!.fields).toEqual({ phones: text, nick: text, vat: text });
    }
  });

  test("the parent's own step fails: the type that leaves a field to it isn't made without that field", async () => {
    const both: Declaration = { uses: [use({ nick: text }), use({ nick: text, vat: text }, { type: "contact", suggested_parent: "person" })], types: [] };
    const v = vault(person({}));
    const p = plan(await inspect(v.session, both), both, { describeFields: true });
    v.hooks.before = (m, path) => (m === "PUT" && path.startsWith("/api/types/person?") ? { status: 503, body: {} } : undefined);
    expect(await apply(v.session, p)).toMatchObject({ done: [], refused: [{ step: { type: "person" }, why: "offline" }, { step: { type: "contact" }, why: "changed" }] });
    expect(v.types.contact).toBeUndefined();
  });

  test("a use that can do without the type adds its fields when another use makes it", async () => {
    const two: Declaration = { uses: [use({ vat: text }, { type: "contact", folder: "Clients/", label: "Clients", optional: true }), use({ email: text }, { type: "contact" })], types: [] };
    expect(plan(await inspect(vault().session, two), two).steps).toMatchObject([{ description: "People", fields: { vat: text, email: text } }]);
  });

  test("everything is the parent's, and the answer to the write is lost before it lands: not called done", async () => {
    const v = vault(person({ email: text, phones: texts }));
    const p = plan(await inspect(v.session, d), d);
    v.hooks.before = (m) => {
      if (m === "PUT") throw new ConnectError("offline", "gone");
    };
    expect(await apply(v.session, p)).toMatchObject({ done: [], refused: [{ why: "offline" }] });
  });
});

// ── a name another type uses for something else ─────────────────────────────────────────────────────────────

describe("a field name another type has for something else", () => {
  const company = { company: { fields: { email: { type: "string", indexed: true }, phones: { type: "array" } } } };
  const d = uses({ email: text, phones: texts, status: text }, { type: "contact", label: "Contacts" });

  test("a new type is made without it, and the plan says so", async () => {
    const v = vault({ types: company });
    const r = await inspect(v.session, d);
    expect(r.types[0]).toMatchObject({ state: "missing", fields: [{ field: "email", kind: "undeclared", clash: { type: "company", vault: "text, indexed" } }, { field: "phones", clash: { type: "company", vault: "list of anything" } }] });
    const p = plan(r, d);
    expect(p.left_out).toEqual([
      { type: "contact", field: "email", message: "contact won't list email: company has it as text, indexed, and here it is text. It works anyway." },
      { type: "contact", field: "phones", message: "contact won't list phones: company has it as list of anything, and here it is list of text. It works anyway." },
    ]);
    expect(await apply(v.session, p)).toMatchObject({ done: [{ fields: { status: text } }], refused: [] });
    expect(v.types.contact!.fields).toEqual({ status: text });
  });

  test("two folders say one field two ways, and another type has it too: the first of the type's own is still what is listed", async () => {
    const three: Declaration = { uses: [use({ email: text }, { type: "company" }), use({ email: text }, { type: "contact" }), use({ email: texts }, { type: "contact", folder: "Clients/", label: "Clients" })], types: [] };
    const v = vault();
    const p = plan(await inspect(v.session, three), three);
    expect(p.steps.map((s) => [s.type, s.fields])).toEqual([["company", { email: text }], ["contact", { email: text }]]);
    expect(p.left_out).toEqual([{ type: "contact", field: "email", message: "contact lists email as text, and Clients has it as list of text. It works anyway." }]);
    // Every type that has a name counts, not only the first.
    const kinds: Declaration = { uses: [use({ x: text }, { type: "a" }), use({ x: { type: "integer" }, y: text }, { type: "b" }), use({ x: { type: "integer" } }, { type: "b", folder: "B/" })], types: [] };
    const q = plan(await inspect(v.session, kinds), kinds);
    expect([q.steps.map((s) => s.fields), q.left_out.map((x) => x.field)]).toEqual([[{ x: text }, { y: text }], ["x"]]);
    // Left out by its first use, it isn't listed by the second: the plan never says both.
    const turn: Declaration = { uses: [kinds.uses[0]!, kinds.uses[1]!, use({ x: text }, { type: "b", folder: "B/" })], types: [] };
    const t = plan(await inspect(v.session, turn), turn);
    expect([t.steps.map((s) => s.fields), t.left_out.map((x) => x.field)]).toEqual([[{ x: text }, { y: text }], ["x"]]);
  });

  describe("a name every object has, or that sets its prototype, is a name like any other", () => {
    const names = ["constructor", "toString", "__proto__"];
    /** As JSON gives it: `{ __proto__: … }` in code would set the prototype. */
    const named = <T>(name: string, f: T): Record<string, T> => JSON.parse(JSON.stringify({ "~": f }).replace("~", name));
    const keys = (v: ReturnType<typeof vault>, type: string) => Object.keys(v.types[type]!.fields!);

    for (const name of names) {
      test(`${name}: a parent had it at the yes and lost it before the write: not added to the type unasked`, async () => {
        const v = vault(person(named(name, text)));
        const d = uses({ ...named(name, text), vat: text }, { type: "contact", suggested_parent: "person" });
        await ensure(v.session, d, async (p) => {
          expect(Object.keys(p.steps[0]!.fields)).toEqual(["vat"]);
          v.types.person!.fields = {};
          return true;
        });
        expect(keys(v, "contact")).toEqual(["vat"]);
      });

      test(`${name}: only the second folder has it: in the step, and in the write`, async () => {
        const v = vault();
        const d: Declaration = { uses: [use({ vat: text }), use(named(name, text), { folder: "Clients/" })], types: [] };
        expect(Object.keys(plan(await inspect(v.session, d), d).steps[0]!.fields)).toEqual(["vat", name]);
        await ensure(v.session, d, yes);
        expect(Object.keys(v.writes()[0]!.body.fields)).toEqual(["vat", name]);
      });

      test(`${name}: a part of a group that only one side has`, async () => {
        const kind = async (theirs: object, ours: object) => (await inspect(vault(person({ g: { type: "object", strict: true, ...theirs } })).session, uses({ g: { type: "object", ...ours } }))).types[0]!.fields[0]!.kind;
        expect(await kind({ open: false, fields: { city: text } }, { fields: named(name, text) })).toBe("refuses");
        expect(await kind({ fields: named(name, text) }, { fields: { city: text } })).toBe("same");
        expect(await kind({ fields: named(name, { ...text, required: true }) }, { fields: { city: text } })).toBe("refuses");
      });

      test(`${name}: records without it aren't said to hold another shape`, async () => {
        const v = vault({ ...person({}), records: people({ nick: "a" }, { nick: "b" }) });
        const d = uses(named(name, texts));
        const r = await inspect(v.session, d);
        expect(r.types[0]!.fields).toMatchObject([{ field: name, kind: "undeclared", vault: "not described" }]);
        expect(plan(r, d, { describeFields: true }).steps).toHaveLength(1);
      });

      test(`${name}: as a type, made under the parent that is offered first`, async () => {
        const v = vault(person({}));
        const d = uses({ vat: text }, { type: name, suggested_parent: "person" });
        const p = plan(await inspect(v.session, d), d, { setup: {} });
        expect(p.steps).toMatchObject([{ parent_names: ["person"] }]);
        expect(Object.keys(JSON.parse(p.seen)).sort()).toEqual([name, "person"].sort());
      });
    }

    test("__proto__: another client takes it off the parent as the plan writes there: seen to have changed", async () => {
      const both: Declaration = { uses: [use({ nick: text }), use({ email: text }, { type: "contact", suggested_parent: "person" })], types: [] };
      const v = vault(person(named("__proto__", text)));
      const p = plan(await inspect(v.session, both), both, { describeFields: true });
      v.hooks.after = (m) => void (m === "PUT" && (v.types.person!.fields = { nick: text }));
      expect(await apply(v.session, p)).toMatchObject({ done: [{ type: "person" }], refused: [{ why: "changed" }] });
    });
  });

  test("two types of one plan: the second leaves out what the first will have for something else", async () => {
    const v = vault();
    const two: Declaration = { uses: [use({ phones: { type: "array" }, name: text }, { type: "contact" }), use({ phones: text, name: text }, { type: "company" })], types: [] };
    const p = plan(await inspect(v.session, two), two);
    expect(p.left_out).toEqual([{ type: "company", field: "phones", message: "company won't list phones: contact has it as list of anything, and here it is text. It works anyway." }]);
    expect((await apply(v.session, p)).refused).toEqual([]);
    expect(Object.keys(v.types.company!.fields!)).toEqual(["name"]);
  });

  test("a field may be called what every object has", async () => {
    const v = vault(person({}));
    const c = uses(JSON.parse('{"constructor":{"type":"string"},"toString":{"type":"string"}}'), { type: "building" });
    const p = plan(await inspect(v.session, c), c);
    expect([Object.keys(p.steps[0]!.fields), p.left_out]).toEqual([["constructor", "toString"], []]);
    // One the vault has and the app never named isn't the app's.
    expect((await inspect(vault(person({ valueOf: text })).session, uses({}))).types[0]).toMatchObject({ state: "fits", fields: [] });
  });

  test("a type that is there gets the others; what it already lists isn't looked for", async () => {
    const v = vault({ types: { ...company, contact: { fields: { email: { type: "string", indexed: true } } } } });
    const p = plan(await inspect(v.session, d), d, { describeFields: true });
    expect(p.steps).toEqual([{ kind: "add-fields", type: "contact", fields: { status: text } }]);
    expect(p.left_out.map((x) => x.field)).toEqual(["phones"]);
    expect((await inspect(v.session, d)).types[0]!.state).toBe("fits"); // undescribed fields work
  });

  test("the parent clashes with a type on its own; under it the field is the parent's, and nothing is left out", async () => {
    const v = vault(person({ email: { type: "string", indexed: true } }));
    const c = uses({ email: text, status: text }, { type: "contact", suggested_parent: "person" });
    const r = await inspect(v.session, c);
    const [under, alone] = (["inherit", "standalone"] as const).map((x) => plan(r, c, { setup: { contact: x } }));
    expect([under!.steps[0]!.fields, under!.left_out]).toEqual([{ status: text }, []]);
    expect([alone!.steps[0]!.fields, alone!.left_out.map((x) => x.field)]).toEqual([{ status: text }, ["email"]]);
  });

  test("Parachute's own types don't count, and a sign-in that can't change types isn't sent to look", async () => {
    const v = vault({ types: { "parachute/x": { origin: "builtin", fields: { email: { type: "integer" } } } } });
    expect((await inspect(v.session, d)).types[0]!.fields).toEqual([]);
    const m = vault({ types: company, reach: { owner: false } });
    await inspect(m.session, d);
    expect(m.calls.filter((c) => c.path.startsWith("/api/types?"))).toEqual([]);
  });
});

test("unique and a default are said of a type that is there, and it isn't called fits", async () => {
  for (const [rule, says] of [[{ unique: true }, "text, unique"], [{ default: "x" }, "text, default x"], [{ default: false }, "text, default false"]] as const) {
    const [t] = (await inspect(vault(person({ email: { type: "string", ...rule } })).session, uses({ email: text }))).types;
    expect(t).toMatchObject({ state: "notes", fields: [{ field: "email", kind: "same", vault: says, ...rule }] });
  }
  expect((await inspect(vault(person({ theirs: { type: "string", unique: true } })).session, uses({ email: text }))).types[0]!.state).toBe("fits");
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
    expect(v.writes()).toEqual([{ method: "PUT", path: "/api/types/person?if_field_exists=error", body: { fields: { phones: texts } } }]);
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

  test("another client describes the field, or takes the type away, between the last look and the write: theirs stands, and the step is refused as changed", async () => {
    const theirs: [string, (types: Record<string, VaultType>) => void][] = [
      ["a default", (t) => (t.person!.fields!.email = { ...text, default: "x" })],
      ["unique", (t) => (t.person!.fields!.email = { ...text, unique: true })],
      ["on its parent", (t) => Object.assign(t.person!, { inherited: { email: { ...text, unique: true } } })],
      ["the type is gone", (t) => delete t.person],
    ];
    for (const [what, change] of theirs) {
      const v = vault(person({}));
      const p = await planned(v);
      let left: unknown;
      v.hooks.before = (m) => {
        if (m !== "PUT") return;
        change(v.types);
        left = structuredClone(v.types.person);
      };
      expect([what, await apply(v.session, p)]).toMatchObject([what, { done: [], refused: [{ why: "changed" }] }]);
      expect([what, v.types.person]).toEqual([what, left as any]);
    }
  });

  test("a write the vault refused because the type was gone isn't reported as done when someone makes the type again before the look after it", async () => {
    const v = vault(person({}));
    const p = await planned(v);
    v.hooks.before = (m) => void (m === "PUT" && delete v.types.person);
    v.hooks.after = (m) => void (m === "PUT" && (v.types.person = { fields: { email: text, phones: texts } }));
    expect(await apply(v.session, p)).toMatchObject({ done: [], refused: [{ why: "changed" }] });
  });

  test("a field the type has already isn't sent again: its description stays, and with nothing else to add nothing is sent", async () => {
    const v = vault(person({ email: { ...text, description: "mine" } }));
    const { seen } = plan(await inspect(v.session, uses({})), uses({}));
    const step = (fields: Record<string, FieldSpec>) => ({ steps: [{ kind: "add-fields" as const, type: "person", fields }], seen });
    expect(await apply(v.session, step({ email: text }))).toMatchObject({ done: [{ type: "person" }], refused: [] });
    expect(v.writes()).toEqual([]);
    expect(await apply(v.session, step({ email: text, nick: text }))).toMatchObject({ done: [{ type: "person" }], refused: [] });
    expect(v.writes().map((w) => w.body)).toEqual([{ fields: { nick: text } }]);
    expect(v.types.person!.fields).toEqual({ email: { ...text, description: "mine" }, nick: text });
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
    const { seen } = plan(await inspect(v.session, d), d);
    const steps = d.uses.map((u) => ({ kind: "add-fields" as const, type: u.type, fields: u.fields })); // by hand: plan() leaves the second out
    expect(await apply(v.session, { steps, seen })).toMatchObject({ done: [steps[0]!], refused: [{ step: steps[1]!, why: "changed" }] });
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
