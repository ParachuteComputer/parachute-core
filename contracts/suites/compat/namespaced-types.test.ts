// compat/namespaced-types: a type named `<authority>/<name>` (an authority is a domain reversed: `dev.example.app`) is
// an app's or a shared one, and a personal type stays bare (`person`). Aaron ratified the naming rule on 2026-12-24
// (docs/design/2026-12-19-unified-scoping-namespaced-schemas-and-byop.md §4.1 and §4.2; decision 3).
//
//   - Such a type is a type like any other to read, write records of, scope a key to, open in an applet, export and
//     import. A key held to `dev.example.app` reaches everything under it.
//   - Only admin makes or changes one, or puts a type under one, merges into one or renames onto one. The same three
//     are admin's for a type a grant in force names: each would widen what that grant reaches with nobody asked.
//   - `doctor` lists every type whose first part has a dot, since one from before the rule is still the owner's.
import { beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cli, freePort, newHome } from "../candidate-lib.ts";
import { enc, mcp, must, operator, pass, rest, runId, services } from "../lib.ts";

const s = services();
const R = runId("ns").replace(/-/g, "");
const APP = `dev.example.${R}`;
const THING = `${APP}/thing`;
const CONTACT = `computer.parachute.${R}/contact`;
const F = (n: string) => `${n}_${R}`;
const op = operator();
const writer = async () => rest(s.vaultViaHub, await pass({ level: "write" }));
const ok = (r: { status: number; body: any }, what: string) => (must(r.status < 300, `${what} answered ${r.status}: ${JSON.stringify(r.body).slice(0, 300)}`), r.body);

beforeAll(async () => {
  ok(await op.put(`/types/${enc(THING)}`, { description: "A thing", fields: { [F("size")]: { type: "integer" } } }), "the owner makes an app's type");
  ok(await op.put(`/types/${enc(CONTACT)}`, { description: "Someone you know and might reach", fields: { [F("phones")]: { type: "string", cardinality: "many" } } }), "the owner makes a shared type");
});

describe("a type under an authority is a type like any other", () => {
  test("made by admin, read back whole, and a write key's records carry it", async () => {
    const w = await writer();
    for (const [type, fields] of [[THING, { [F("size")]: 3 }], [CONTACT, { [F("phones")]: ["+1 303 555 0142"] }]] as const) {
      const made = ok(await w.post("/records", { path: `${R}/Read/${type.split("/")[1]}`, types: [type], fields, body: "x" }), `a record of ${type}`);
      expect(made).toMatchObject({ types: [type], fields });
      const listed = ok(await w.get(`/records?type=${enc(type)}`), "the list");
      expect(listed.map((r: any) => r.id)).toEqual([made.id]);
      const t = ok(await w.get(`/types/${enc(type)}`), "the type");
      expect(t).toMatchObject({ name: type, count: 1 });
      expect(Object.keys(t.fields)).toEqual(Object.keys(fields));
    }
  });

  test("a key held to the authority reaches everything under it, and no other app's", async () => {
    const other = `dev.example.${R}x/thing`; // the same letters, another authority
    ok(await op.put(`/types/${enc(other)}`, { description: "Another app's" }), "another app's type");
    const mine = ok(await op.post("/records", { path: `${R}/Scope/mine`, types: [THING], body: "x" }), "mine");
    const theirs = ok(await op.post("/records", { path: `${R}/Scope/theirs`, types: [other], body: "x" }), "theirs");
    const key = rest(s.vaultViaHub, await pass({ level: "write", tags: [APP] }));
    expect((await key.get(`/records/${mine.id}`)).status).toBe(200);
    expect((await key.get(`/records/${theirs.id}`)).status).toBe(404);
    // Its types too, by name and with their fields: an app held to its own authority reads its schema.
    expect(ok(await key.get("/types"), "its types").map((t: any) => t.name)).toEqual([THING]);
    expect(Object.keys(ok(await key.get(`/types/${enc(THING)}/effective`), "its fields").effective_fields)).toEqual([F("size")]);
    expect((await key.get(`/types/${enc(other)}`)).status).toBe(404);
    expect((await key.post("/records", { path: `${R}/Scope/made`, types: [THING], body: "x" })).status).toBe(201);
  });

  test("a conformance check by such a key counts and shows only the records it can see, not those of a subtype outside its reach", async () => {
    const app = `dev.example.soup${R}`; // no key is held to it yet, so a type may go under it unasked
    const [soup, broth, serves] = [`${app}/soup`, `broth-${R}`, F("serves")];
    ok(await op.put(`/types/${enc(soup)}`, { description: "x" }), "soup");
    ok(await op.put(`/types/${enc(broth)}`, { parent_names: [soup] }), "a personal type under it");
    const mine = ok(await op.post("/records", { path: `${R}/Soup/mine`, types: [soup], body: "x" }), "mine");
    ok(await op.post("/records", { path: `${R}/Soup/hidden`, types: [broth], body: "x" }), "hidden");
    const check = async (tags?: string[]) =>
      ok(await rest(s.vaultViaHub, await pass({ level: "read", ...(tags && { tags }) })).post(`/types/${enc(soup)}/conformance`, { fields: { [serves]: { type: "integer", required: true } } }), "the check");
    const seen = await check([app]);
    expect(seen).toMatchObject({ total_notes: 1, violating_notes: 1 });
    expect(seen.sample.map((x: any) => x.id)).toEqual([mine.id]);
    expect(await check()).toMatchObject({ total_notes: 2, violating_notes: 2 });
  });

  test("an applet may open one: a record of it there carries the link", async () => {
    const c = await mcp(`${s.vaultViaHub}/mcp`, await pass({ level: "admin" }));
    try {
      const folder = `${R}/Things/`;
      const applet = await c.call("create-record", {
        path: `Applets/${R}`, extension: "tsx", types: ["parachute/applet"], body: 'export default function A() { return null; }\n',
        fields: { contract: 2, slug: R, name: "Things", access: [{ vault: "here", allow: [{ path: folder, verbs: ["read"] }] }], opens: [{ type: THING, path: folder }] },
      });
      expect(applet).toHaveProperty("link"); // a door with no app address gives no links, and this would prove nothing
      const r = await c.call("create-record", { path: `${folder}one`, types: [THING], body: "x" });
      expect(r.open_in).toMatchObject([{ applet: "Things" }]);
    } finally {
      await c.close();
    }
  });

  test("an export and an import keep it: its name, its fields, its records", async () => {
    // A vault of its own, on a box that isn't running: an import refuses one that is.
    const at = async (label: string) => {
      const home = newHome(label);
      mkdirSync(join(home, "vault"), { recursive: true });
      writeFileSync(join(home, "vault", "config.yaml"), `port: ${await freePort()}\n`);
      const run = async (...args: string[]) => {
        const r = await cli(home, args, { vault: true });
        must(r.code === 0, `parachute-vault ${args[0]} exited ${r.code}: ${r.stderr.slice(-400)}`);
      };
      await run("create", "back", "--no-mirror", "--json");
      return { home, run };
    };
    const dir = join(s.home, "..", `namespaced-${R}`);
    const src = await cli(s.home, ["export", dir, "--vault", s.vaultName], { vault: true });
    must(src.code === 0, `export exited ${src.code}: ${src.stderr.slice(-400)}`);
    const file = (type: string) => join(".parachute", "types", `${type.replaceAll("/", "__")}.yaml`);
    for (const type of [CONTACT, THING]) expect(readFileSync(join(dir, file(type)), "utf8")).toContain(type);
    const back = await at("ns-back");
    await back.run("import", dir, "--vault", "back", "--blow-away", "--yes");
    const again = join(back.home, "again");
    await back.run("export", again, "--vault", "back");
    const same = (rel: string) => expect(readFileSync(join(again, rel), "utf8")).toBe(readFileSync(join(dir, rel), "utf8"));
    for (const type of [CONTACT, THING]) {
      same(file(type));
      same(`${R}/Read/${type.split("/")[1]}.md`);
    }
  });
});

/** The refusals, over both doors. `name` is what may not be touched. */
async function refusedBothWays(path: ["PUT" | "POST" | "DELETE", string, unknown?], tool: Record<string, unknown>, forGrant = false, why = /admin/) {
  const token = await pass({ level: "write" });
  const [method, at, body] = path;
  const r = await rest(s.vaultViaHub, token).call(method, at, body);
  // A read key hears the same scope, not that a write key would do.
  const reads = await rest(s.vaultViaHub, await pass({ level: "read" })).call(method, at, body);
  if (!forGrant) expect([at, reads.status, reads.body?.required_scope]).toEqual([at, 403, "vault:admin"]);
  expect([at, r.status, r.body?.error_type]).toEqual([at, 403, "insufficient_scope"]);
  const c = await mcp(`${s.vaultViaHub}/mcp`, token);
  try {
    const no = await c.refused("manage-types", tool);
    expect([JSON.stringify(tool), no?.error_type]).toEqual([JSON.stringify(tool), "insufficient_scope"]);
    expect(String(no?.message)).toMatch(/admin/);
    // Another rule can refuse the same call: this one says whose type it is.
    for (const message of [no?.message, r.body?.message]) expect(String(message)).toMatch(why);
  } finally {
    await c.close();
  }
}

describe("a write key may not make or change one", () => {
  const journal = `journal-${R}`;
  beforeAll(async () => {
    ok(await op.put(`/types/${enc(journal)}`, { description: "Private" }), "journal");
    ok(await op.post("/records", { path: `${R}/Journal/1`, types: [journal], body: "x" }), "a journal entry");
  });

  test("make one, add a field, describe it, delete it", async () => {
    const fresh = `${APP}/fresh`;
    await refusedBothWays(["PUT", `/types/${enc(fresh)}`, { description: "x" }], { action: "update", name: fresh, description: "x" });
    await refusedBothWays(["PUT", `/types/${enc(THING)}`, { fields: { [F("more")]: { type: "string" } } }], { action: "update", types: [{ name: THING, fields: { [F("more")]: { type: "string" } } }] });
    const empty = `${APP}/empty`;
    ok(await op.put(`/types/${enc(empty)}`, { description: "x" }), "a type with no records");
    await refusedBothWays(["DELETE", `/types/${enc(empty)}`], { action: "delete", name: empty });
    expect((await op.get(`/types/${enc(fresh)}`)).status).toBe(404);
    expect(Object.keys(ok(await op.get(`/types/${enc(THING)}`), "thing").fields)).toEqual([F("size")]);
  });

  test("put a type under one, merge into one, rename onto one or away from one: nothing moves", async () => {
    // No key is held to this one and nothing on it binds a record: its name alone keeps write out.
    const [domain, loose] = [`dev.example.loose${R}`, `dev.example.loose${R}/thing`];
    ok(await op.put(`/types/${enc(loose)}`, { description: "x" }), "a loose one");
    await refusedBothWays(["PUT", `/types/${enc(journal)}`, { parent_names: [loose] }], { action: "update", name: journal, parent_names: [loose] });
    await refusedBothWays(["POST", "/types/merge", { sources: [journal], target: loose }], { action: "merge", sources: [journal], target: loose });
    await refusedBothWays(["POST", `/types/${enc(journal)}/rename`, { new_name: `${domain}/journal` }], { action: "rename", old_name: journal, new_name: `${domain}/journal` });
    await refusedBothWays(["POST", `/types/${enc(loose)}/rename`, { new_name: `loose-${R}` }], { action: "rename", old_name: loose, new_name: `loose-${R}` });
    expect(ok(await op.get(`/types/${enc(journal)}`), "journal")).toMatchObject({ count: 1, parent_names: null });
    expect((await op.get(`/types/${enc(loose)}`)).status).toBe(200);
  });

  test("rename or merge away its parent: the app's type is left as it was", async () => {
    const [up, down, other] = [`client-${R}`, `${APP}/customer`, `misc-${R}`];
    for (const t of [up, other]) ok(await op.put(`/types/${enc(t)}`, { description: t }), t);
    ok(await op.put(`/types/${enc(down)}`, { parent_names: [up] }), "an app's type under a personal one");
    await refusedBothWays(["POST", `/types/${enc(up)}/rename`, { new_name: `renamed-${R}` }], { action: "rename", old_name: up, new_name: `renamed-${R}` });
    await refusedBothWays(["POST", "/types/merge", { sources: [up], target: other }], { action: "merge", sources: [up], target: other }, false, /parent of .*an app's or a shared type/);
    await refusedBothWays(["DELETE", `/types/${enc(up)}`], { action: "delete", name: up });
    expect(ok(await op.get(`/types/${enc(down)}`), "the app's type").parent_names).toEqual([up]);
    expect((await op.get(`/types/${enc(up)}`)).status).toBe(200);
  });

  test("make a plain tag with such a name into a type", async () => {
    const tag = `${APP}/label`;
    ok(await op.post("/records", { path: `${R}/tagged`, tags: [tag], body: "x" }), "a tagged record");
    await refusedBothWays(["POST", `/types/${enc(tag)}/promote`, {}], { action: "promote", name: tag });
    await refusedBothWays(["PUT", `/types/${enc(tag)}`, { kind: "type" }], { action: "update", name: tag, kind: "type" });
  });

  test("a record may name one nobody made yet, but its fields aren't declared on it: that is the owner's", async () => {
    const early = `${APP}/early`;
    const w = await writer();
    expect((await w.post("/records", { path: `${R}/early`, types: [early], fields: { [F("early")]: "x" }, body: "x" })).status).toBe(201);
    expect(ok(await op.get(`/types/${enc(early)}`), "early").fields).toBeNull();
  });

  test("a dot after the first slash, or none, is a personal name: still write's", async () => {
    const w = await writer();
    for (const type of [`${R}/v1.2`, `plain-${R}`]) expect([type, (await w.put(`/types/${enc(type)}`, { description: "x" })).status]).toEqual([type, 200]);
  });
});

describe("a type a grant in force names", () => {
  test("a write key may not put a type under it, merge into it or rename onto its names; the owner may, told what it changes; once the grant ends, write may", async () => {
    const [recipe, diary] = [`recipe-${R}`, `diary-${R}`];
    for (const t of [recipe, diary]) ok(await op.put(`/types/${enc(t)}`, { description: t }), t);
    ok(await op.post("/records", { path: `${R}/Diary/1`, types: [diary], body: "x" }), "a diary entry");
    const grant = `grant-${R}`;
    ok(await op.put(`/grants/${grant}`, { grantee: `key:${grant}`, types: { [recipe]: ["read"] }, expires_at: new Date(Date.now() + 86_400_000).toISOString() }), "the grant");
    const under = { parent_names: [recipe] };
    await refusedBothWays(["PUT", `/types/${enc(diary)}`, under], { action: "update", name: diary, ...under }, true);
    await refusedBothWays(["POST", "/types/merge", { sources: [diary], target: recipe }], { action: "merge", sources: [diary], target: recipe }, true);
    await refusedBothWays(["POST", `/types/${enc(diary)}/rename`, { new_name: `${recipe}/diary` }], { action: "rename", old_name: diary, new_name: `${recipe}/diary` }, true);
    expect((await op.put(`/types/${enc(diary)}`, under)).status).toBe(409); // the owner is asked to say so twice
    expect(ok(await op.get(`/types/${enc(diary)}`), "diary").parent_names).toBeNull();
    ok(await op.del(`/grants/${grant}`), "the grant ends");
    expect((await (await writer()).put(`/types/${enc(diary)}`, under)).status).toBe(200);
  });
});

test("doctor lists each type whose first part has a dot, well formed or not, and changes nothing", async () => {
  const old = `v1.0-${R}`;
  ok(await op.put(`/types/${enc(old)}`, { description: "From before the rule" }), old);
  const found = ok(await op.get("/doctor"), "doctor").findings.filter((f: any) => f.type === "dotted_type_name" && f.subject.includes(R));
  const by = Object.fromEntries(found.map((f: any) => [f.subject, f]));
  expect(Object.keys(by)).toContain(old);
  expect(Object.keys(by)).toContain(THING);
  expect(Object.keys(by)).not.toContain(`${R}/v1.2`);
  expect(by[old]).toMatchObject({ severity: "warning" });
  expect((await op.get(`/types/${enc(old)}`)).status).toBe(200);
});
