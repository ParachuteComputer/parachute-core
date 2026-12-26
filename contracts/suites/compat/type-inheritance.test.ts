// compat/type-inheritance: a type passes its fields down with their rules, and a subtype loses none of them silently
// (packages/vault/docs/contracts/tag-data-model.md "Schema inheritance", write-defines-types.md).
//   - A subtype with no fields of its own keeps its parent's rules after its first record.
//   - A subtype that declares a parent's field again without its rules overrides it, and each record says so
//     (`schema_conflict`).
//   - `unique` holds across a type and its subtypes; `default` fills a subtype's record.
//   - Duplicates across subtypes that were there before the rule stay editable: only a write that makes one is refused.
//   - So `unique` binds records as `strict` does: write access can't put it on a type that holds others' records.
//   - Taking a parent off a type, or merging the parent away, takes its rules off too: it needs admin.
//   - An applet that opens a type opens its subtypes' records.
//   - On a record carrying a type and its subtype the subtype's field decides, on create and on edit, whatever the
//     types' names or order.
// Red before the change: every test here except "a subtype that keeps the rules, or adds one, draws no warning".
import { beforeAll, describe, expect, test } from "bun:test";
import { enc, mcp, pass, rest, runId, services } from "../lib.ts";

const s = services();
const field = (label: string) => runId(label).replace(/-/g, "_");
let api: ReturnType<typeof rest>;
beforeAll(async () => {
  api = rest(s.vaultViaHub, await pass({ level: "admin" }));
});

async function type(name: string, body: Record<string, unknown>) {
  const r = await api.put(`/types/${enc(name)}`, body);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
}
const make = (types: string[], fields: Record<string, unknown> = {}) => api.post("/records", { path: runId("rec"), body: "x", types, fields });
const conflicts = (r: { body: any }) => (r.body.validation_status?.warnings ?? []).filter((w: any) => w.reason === "schema_conflict");

describe("compat/type-inheritance: a subtype with no fields of its own", () => {
  test("keeps its parent's strict enum after its first record, and still declares what the parent doesn't", async () => {
    const [person, contact] = [runId("person"), runId("contact")];
    const [relation, nick] = [field("relation"), field("nick")];
    await type(person, { fields: { [relation]: { type: "string", enum: ["friend", "family"], strict: true } } });
    await type(contact, { parent_names: [person] });
    expect((await make([contact], { [relation]: "friend", [nick]: "Bo" })).status).toBe(201);
    const bad = await make([contact], { [relation]: "nonsense" });
    expect(bad.status, JSON.stringify(bad.body)).toBe(422);
    expect(bad.body.error_type).toBe("schema_validation");
    // the field only its records carry is the subtype's own
    expect(Object.keys((await api.get(`/types/${enc(contact)}`)).body.fields ?? {})).toEqual([nick]);
  });

  test("keeps a strict required field", async () => {
    const [person, contact] = [runId("person"), runId("contact")];
    const email = field("email");
    await type(person, { fields: { [email]: { type: "string", required: true, strict: true } } });
    await type(contact, { parent_names: [person] });
    expect((await make([contact], { [email]: "a@example.com" })).status).toBe(201);
    expect((await make([contact])).status).toBe(422);
  });
});

describe("compat/type-inheritance: a subtype that drops a parent's rule says so", () => {
  for (const [rule, spec, value] of [
    ["strict", { strict: true }, "a"],
    ["required", { required: true }, "a"],
    ["cardinality", { cardinality: "one" }, "a"],
    ["unique", { unique: true }, "a"],
  ] as const) {
    test(`${rule}: the record is kept, with a schema_conflict naming both types and the rule`, async () => {
      const [person, contact] = [runId("person"), runId("contact")];
      const f = field("f");
      await type(person, { fields: { [f]: { type: "string", ...spec } } });
      await type(contact, { parent_names: [person], fields: { [f]: { type: "string" } } });
      const r = await make([contact], { [f]: value });
      expect(r.status).toBe(201);
      expect(conflicts(r)).toMatchObject([{ field: f, schema: contact, loser_schema: person }]);
      expect(conflicts(r)[0].message).toContain(rule);
    });
  }

  test("a subtype that keeps the rules, or adds one, draws no warning", async () => {
    const [person, contact] = [runId("person"), runId("contact")];
    const f = field("f");
    await type(person, { fields: { [f]: { type: "string", required: true } } });
    await type(contact, { parent_names: [person], fields: { [f]: { type: "string", required: true, strict: true } } });
    const r = await make([contact], { [f]: "a" });
    expect(r.status).toBe(201);
    expect(conflicts(r)).toEqual([]);
  });
});

describe("compat/type-inheritance: unique holds across a type and its subtypes", () => {
  async function family() {
    const [person, friend, colleague] = [runId("person"), runId("friend"), runId("colleague")];
    const email = field("email");
    await type(person, { fields: { [email]: { type: "string", unique: true } } });
    await type(friend, { parent_names: [person] });
    await type(colleague, { parent_names: [person] });
    return { person, friend, colleague, email };
  }

  test("two subtypes can't share a value, on create or on edit", async () => {
    const { friend, colleague, email } = await family();
    expect((await make([friend], { [email]: "a@example.com" })).status).toBe(201);
    const clash = await make([colleague], { [email]: "a@example.com" });
    expect(clash.status).toBe(409);
    expect(clash.body.error_type).toBe("unique_conflict");
    const other = await make([colleague], { [email]: "b@example.com" });
    expect(other.status).toBe(201);
    const edit = await api.patch(`/records/${other.body.id}`, { fields: { [email]: "a@example.com" }, force: true });
    expect(edit.status, JSON.stringify(edit.body)).toBe(409);
  });

  test("a subtype and its parent can't, whichever comes first", async () => {
    const { person, friend, email } = await family();
    expect((await make([person], { [email]: "a@example.com" })).status).toBe(201);
    expect((await make([friend], { [email]: "a@example.com" })).status).toBe(409);
    expect((await make([friend], { [email]: "b@example.com" })).status).toBe(201);
    expect((await make([person], { [email]: "b@example.com" })).status).toBe(409);
  });

  test("duplicates from before the rule stay editable; a new one is refused", async () => {
    const [person, friend, colleague] = [runId("person"), runId("friend"), runId("colleague")];
    const email = field("email");
    await type(person, { fields: { [email]: { type: "string" } } });
    await type(friend, { parent_names: [person] });
    await type(colleague, { parent_names: [person] });
    const a = await make([friend], { [email]: "a@example.com" });
    const b = await make([colleague], { [email]: "a@example.com" });
    expect([a.status, b.status]).toEqual([201, 201]);
    await type(person, { fields: { [email]: { type: "string", unique: true } } });
    for (const r of [a, b]) {
      const e = await api.patch(`/records/${r.body.id}`, { append: "\nmore", force: true });
      expect(e.status, JSON.stringify(e.body)).toBe(200);
    }
    expect((await make([friend], { [email]: "a@example.com" })).status).toBe(409);
    // and one deleted and restored, the other untouched meanwhile, comes back as it was
    expect((await api.del(`/records/${b.body.id}`)).status).toBeLessThan(300);
    expect((await api.post(`/records/${b.body.id}/restore`, { version_ix: 0 })).status).toBe(200);
    expect((await api.get(`/records/${b.body.id}`)).body.types).toEqual([colleague]);
  });

  test("a restore makes no new duplicate: a value taken since the delete keeps the record out of the family", async () => {
    const { friend, colleague, email } = await family();
    const a = await make([friend], { [email]: "a@example.com" });
    expect((await api.del(`/records/${a.body.id}`)).status).toBeLessThan(300);
    expect((await make([colleague], { [email]: "a@example.com" })).status).toBe(201);
    const restored = await api.post(`/records/${a.body.id}/restore`, { version_ix: 0 });
    expect(restored.status).toBe(200);
    expect(restored.body.warnings).toMatchObject([{ code: "types_left_off", types: [friend] }]); // said, not silent
    const back = await api.get(`/records/${a.body.id}`);
    expect(back.body.fields[email]).toBe("a@example.com");
    expect(back.body.types).toEqual([]);
  });
});

describe("compat/type-inheritance: a write key can't bind others' records with unique", () => {
  test("neither as a new field, nor through a parent that has one; on a type of its own it may", async () => {
    const w = rest(s.vaultViaHub, await pass({ level: "write" }));
    const [client, base] = [runId("client"), runId("base")];
    const mail = field("mail");
    await type(client, { description: "The owner's" });
    expect((await make([client], { [mail]: "a@example.com" })).status).toBe(201);
    const spec = { fields: { [field("code")]: { type: "string", unique: true } } };
    expect((await w.put(`/types/${enc(client)}`, spec)).status).toBe(403);
    expect((await w.put(`/types/${enc(base)}`, spec)).status).toBe(200);
    expect((await w.put(`/types/${enc(client)}`, { parent_names: [base] })).status).toBe(403);
  });

  test("nor loosen what they inherit, by declaring the field again on their type without the rules", async () => {
    const w = rest(s.vaultViaHub, await pass({ level: "write" }));
    const [person, contact, mine] = [runId("person"), runId("contact"), runId("mine")];
    const [email, note] = [field("email"), field("note")];
    await type(person, { fields: { [email]: { type: "string", unique: true, strict: true }, [note]: { type: "string" } } });
    await type(contact, { parent_names: [person] });
    expect((await make([contact], { [email]: "a@example.com" })).status).toBe(201);
    const refused = await w.put(`/types/${enc(contact)}`, { fields: { [email]: { type: "string" } } });
    expect([refused.status, String(refused.body?.message)]).toEqual([403, expect.stringContaining("needs admin")]);
    expect((await make([contact], { [email]: "a@example.com" })).status).toBe(409);
    expect((await make([contact], { [email]: 5 })).status).toBe(422);
    // nor through a parent placed before the one with the rules, or a field on one that already is
    const [loose, mid, both] = [runId("loose"), runId("mid"), runId("both")];
    expect((await w.put(`/types/${enc(loose)}`, { fields: { [email]: { type: "string" } } })).status).toBe(200);
    expect((await w.put(`/types/${enc(contact)}`, { parent_names: [loose, person] })).status).toBe(403);
    expect((await w.put(`/types/${enc(contact)}`, { parent_names: [], fields: { [email]: { type: "string" } } })).status).toBe(403);
    await type(mid, { description: "The owner's" });
    await type(both, { parent_names: [mid, person] });
    expect((await w.put(`/types/${enc(mid)}`, { fields: { [email]: { type: "string" } } })).status).toBe(403);
    // the parent with the rules first: it still decides
    expect((await w.put(`/types/${enc(contact)}`, { parent_names: [person, loose] })).status).toBe(200);
    // a field with no rules to lose, and a new one, are still write's to declare
    expect((await w.put(`/types/${enc(contact)}`, { fields: { [note]: { type: "string", description: "x" }, [field("new")]: { type: "string" } } })).status).toBe(200);
    // and so is a stricter type's field on a type nobody has records of
    expect((await w.put(`/types/${enc(mine)}`, { fields: { [email]: { type: "string" } } })).status).toBe(200);
  });
});

describe("compat/type-inheritance: merging a parent away needs admin", () => {
  test("a write key can't, over REST or MCP; nothing moves, and it may merge the types under it", async () => {
    const write = await pass({ level: "write" });
    const w = rest(s.vaultViaHub, write);
    const [person, contact, other] = [runId("person"), runId("contact"), runId("other")];
    const f = field("f");
    await type(person, { fields: { [f]: { type: "string", enum: ["a"], strict: true } } });
    await type(contact, { parent_names: [person] });
    await type(other, { description: "Another" });
    // `#contact` names no type here, so the merge would leave contact where it is
    for (const sources of [[person], [person, `#${contact}`]]) {
      const r = await w.post("/types/merge", { sources, target: other });
      expect([sources, r.status, r.body?.error_type]).toEqual([sources, 403, "insufficient_scope"]);
    }
    const c = await mcp(`${s.vaultViaHub}/mcp`, write);
    try {
      await expect(c.call("manage-types", { action: "merge", sources: [person], target: other })).rejects.toThrow("needs admin");
    } finally {
      await c.close();
    }
    expect((await make([contact], { [f]: "zzz" })).status).toBe(422);
    expect((await w.post("/types/merge", { sources: [contact], target: other })).status).toBe(200);
    // no type names it now
    expect((await w.post("/types/merge", { sources: [person], target: other })).status).toBe(200);
  });
});

describe("compat/type-inheritance: a parent with nothing in it yet can't be filled so that it loosens the types under it", () => {
  // A child that lists such a parent before the one with the rules.
  async function family() {
    const [strictp, child, gap] = [runId("strictp"), runId("child"), runId("gap")];
    const [f, note] = [field("f"), field("note")];
    await type(strictp, { fields: { [f]: { type: "string", enum: ["a"], strict: true } } });
    await type(gap, { description: "Nothing in it yet" });
    await type(child, { parent_names: [gap, strictp] });
    const holds = async (when: string) => expect((await make([child], { [f]: "zzz" })).status, when).toBe(422);
    await holds("before");
    return { gap, f, note, holds };
  }

  test("by renaming a type onto its name, once it is gone", async () => {
    const w = rest(s.vaultViaHub, await pass({ level: "write" }));
    const { gap, f, note, holds } = await family();
    const [into, loose, fine] = [runId("into"), runId("loose"), runId("fine")];
    await type(into, { description: "x" });
    // The owner merges the parent away; the child still lists its name.
    expect((await api.post("/types/merge", { sources: [gap], target: into })).status).toBe(200);
    expect((await w.put(`/types/${enc(loose)}`, { fields: { [f]: { type: "string" } } })).status).toBe(200);
    const r = await w.post(`/types/${enc(loose)}/rename`, { new_name: gap });
    expect([r.status, r.body?.error_type]).toEqual([403, "insufficient_scope"]);
    await holds("after the rename");
    // One that takes no rule off is still write's to rename.
    expect((await w.put(`/types/${enc(fine)}`, { fields: { [note]: { type: "string" } } })).status).toBe(200);
    expect((await w.post(`/types/${enc(fine)}/rename`, { new_name: gap })).status).toBe(200);
    await holds("after the other rename");
  });

  test("nor by its first record, whose fields it would declare", async () => {
    const { gap, f, note, holds } = await family();
    expect((await make([gap], { [f]: "anything", [note]: "x" })).status).toBe(201);
    await holds("after the parent's first record");
    expect(Object.keys((await api.get(`/types/${enc(gap)}`)).body.fields)).toEqual([note]);
  });
});

describe("compat/type-inheritance: taking a parent off a type needs admin", () => {
  test("a write key can't, over REST or MCP, alone or in a type sent whole, on its own type too; it may add one", async () => {
    const write = await pass({ level: "write" });
    const w = rest(s.vaultViaHub, write);
    const [person, other, contact] = [runId("person"), runId("other"), runId("contact")];
    const [email, note] = [field("email"), field("note")];
    await type(person, { fields: { [email]: { type: "string", strict: true, enum: ["a"] } } });
    await type(other, { description: "Another" });
    const whole = { description: "The owner's", fields: { [note]: { type: "string" } } };
    await type(contact, { ...whole, parent_names: [person] });
    for (const body of [{ parent_names: [] }, { parent_names: null }, { parent_names: [other] }, { ...whole, parent_names: [] }]) {
      const r = await w.put(`/types/${enc(contact)}`, body);
      expect([body, r.status, r.body?.error_type]).toEqual([body, 403, "insufficient_scope"]);
    }
    const c = await mcp(`${s.vaultViaHub}/mcp`, write);
    try {
      await expect(c.call("manage-types", { action: "update", name: contact, parent_names: [] })).rejects.toThrow("needs admin");
    } finally {
      await c.close();
    }
    expect((await make([contact], { [email]: "b" })).status).toBe(422); // the rule still holds
    expect((await w.put(`/types/${enc(contact)}`, { ...whole, parent_names: [person, other] })).status).toBe(200);
    const mine = runId("mine");
    expect((await w.put(`/types/${enc(mine)}`, { parent_names: [other] })).status).toBe(200);
    expect((await w.put(`/types/${enc(mine)}`, { parent_names: [] })).status).toBe(403);
    expect((await api.put(`/types/${enc(contact)}`, { parent_names: [] })).status).toBe(200);
  });
});

describe("compat/type-inheritance: a default passes down", () => {
  test("REST and MCP: a subtype's record gets the parent's default; its own declaration of the field wins", async () => {
    const [person, contact, quiet] = [runId("person"), runId("contact"), runId("quiet")];
    const st = field("status");
    await type(person, { fields: { [st]: { type: "string", enum: ["active", "past"], default: "active" } } });
    await type(contact, { parent_names: [person] });
    await type(quiet, { parent_names: [person], fields: { [st]: { type: "string", enum: ["x", "y"], strict: true } } });
    const r = await make([contact]);
    expect(r.status).toBe(201);
    expect(r.body.fields?.[st]).toBe("active");
    expect((await make([contact], { [st]: "past" })).body.fields?.[st]).toBe("past");
    // the parent's "active" isn't a value the subtype's own list takes
    expect((await make([quiet])).body.fields?.[st]).toBeUndefined();
    const c = await mcp(`${s.vaultViaHub}/mcp`, await pass({ level: "write" }));
    try {
      expect((await c.call("create-record", { path: runId("rec"), body: "x", types: [contact] })).fields?.[st]).toBe("active");
    } finally {
      await c.close();
    }
  });
});

describe("compat/type-inheritance: a default never fills what the record's types don't let it", () => {
  test("none on a field one of them holds unique: the second record isn't refused after it was saved", async () => {
    // `a-…` sorts, and so decides, before `b-…`
    const [alpha, person, friend] = [runId("a-alpha"), runId("b-person"), runId("b-friend")];
    const code = field("code");
    await type(alpha, { fields: { [code]: { type: "string", default: "none" } } });
    await type(person, { fields: { [code]: { type: "string", unique: true } } });
    await type(friend, { parent_names: [person] });
    for (let i = 0; i < 2; i++) {
      const r = await make([alpha, friend]);
      expect([r.status, r.body.fields?.[code]]).toEqual([201, undefined]);
    }
  });

  test("a parent's default a subtype dropped stays dropped when the record names both", async () => {
    const [person, contact] = [runId("person"), runId("contact")];
    const st = field("status");
    await type(person, { fields: { [st]: { type: "string", default: "active" } } });
    await type(contact, { parent_names: [person], fields: { [st]: { type: "string" } } });
    for (const types of [[contact], [contact, person], [person, contact]]) {
      expect((await make(types)).body.fields?.[st]).toBeUndefined();
    }
  });
});

describe("compat/type-inheritance: an applet that opens a type opens its subtypes", () => {
  test("open_in names the applet for a subtype's record, and not for an unrelated type's", async () => {
    const [person, contact, place] = [runId("person"), runId("contact"), runId("place")].map((t) => t.toLowerCase());
    const folder = `${runId("People")}/`;
    await type(person!, { description: "A person" });
    await type(contact!, { parent_names: [person] });
    const c = await mcp(`${s.vaultViaHub}/mcp`, await pass({ level: "admin" }));
    try {
      const slug = runId("people").toLowerCase();
      const applet = await c.call("create-record", {
        path: `Applets/${slug}`,
        extension: "tsx",
        types: ["parachute/applet"],
        fields: { contract: 2, slug, name: "People", access: [{ vault: "here", allow: [{ path: folder, verbs: ["read"] }] }], opens: [{ type: person, path: folder }] },
        body: 'import { Page } from "parachute";\nexport default function People() { return <Page title="People">Nobody yet.</Page>; }\n',
      });
      const opened = async (t: string, name: string) => (await c.call("create-record", { path: `${folder}${name}`, types: [t], body: "x" })).open_in?.map((o: any) => o.applet);
      expect(await opened(person!, "Ana")).toEqual(["People"]);
      expect(await opened(contact!, "Bo")).toEqual(["People"]);
      expect(await opened(place!, "Cafe")).toBeUndefined();
      await c.call("delete-record", { id: applet.id });
    } finally {
      await c.close();
    }
  });
});

describe("compat/type-inheritance: a record carrying a type and its subtype", () => {
  // Types are read back in alphabetical order, so the parent's name must be tried on both sides of the subtype's.
  for (const [parent, child] of [["a-person", "b-contact"], ["b-person", "a-contact"]]) {
    test(`${parent} + ${child}: the subtype's field decides on create, in either order, and on edit`, async () => {
      const [person, contact] = [runId(parent!), runId(child!)];
      const st = field("status");
      await type(person, { fields: { [st]: { type: "string", enum: ["active"] } } });
      await type(contact, { parent_names: [person], fields: { [st]: { type: "string", enum: ["near", "far"], strict: true } } });
      for (const types of [[person, contact], [contact, person]]) {
        expect((await make(types, { [st]: "active" })).status).toBe(422);
        const ok = await make(types, { [st]: "near" });
        expect(ok.status).toBe(201);
        expect((await api.patch(`/records/${ok.body.id}`, { fields: { [st]: "active" }, force: true })).status).toBe(422);
        expect((await api.patch(`/records/${ok.body.id}`, { fields: { [st]: "far" }, force: true })).status).toBe(200);
      }
    });
  }

  test("a subtype's strict rule holds beside another subtype of the same parent, whatever the order", async () => {
    const [p, a, b] = [runId("c-parent"), runId("a-sub"), runId("b-sub")];
    const st = field("status");
    await type(p, { fields: { [st]: { type: "string" } } });
    await type(a, { parent_names: [p] });
    await type(b, { parent_names: [p], fields: { [st]: { type: "string", enum: ["near"], strict: true } } });
    for (const types of [[a, b, p], [a, b], [p, b, a]]) {
      expect((await make(types, { [st]: "nonsense" })).status).toBe(422);
      expect((await make(types, { [st]: "near" })).status).toBe(201);
    }
  });
});
