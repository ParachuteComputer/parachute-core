/**
 * T-655 Phase 2: link writes through the server's MCP tools, as a connection with an admin key, a write key or a
 * tag-scoped key calls them (`generateScopedMcpTools`, a real vault on disk). One table holds every link; these pin
 * what the doors do with it: links out (`href`), D1 (a narrow key's links stay in its view, now and when they heal),
 * D4 (`links.point`), D6 (a field's link is written in the field), D8 (merging relationships), and `links.remove`
 * wherever the link lives.
 */
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdirSync, rmSync, existsSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { writeVaultConfig } from "./config.ts";
import { getVaultStore, clearVaultStoreCache } from "./vault-store.ts";
import { generateScopedMcpTools } from "./mcp-tools.ts";
import type { AuthResult } from "./auth.ts";
import { handleUnresolvedWikilinks, handleNotes, handleTags, type TagScopeCtx } from "./routes.ts";

let tmpHome: string;
let prevHome: string | undefined;

beforeEach(() => {
  tmpHome = join(tmpdir(), `vault-t655-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(join(tmpHome, "vault", "data"), { recursive: true });
  prevHome = process.env.PARACHUTE_HOME;
  process.env.PARACHUTE_HOME = tmpHome;
  clearVaultStoreCache();
});

afterEach(() => {
  clearVaultStoreCache();
  if (prevHome === undefined) delete process.env.PARACHUTE_HOME;
  else process.env.PARACHUTE_HOME = prevHome;
  if (existsSync(tmpHome)) rmSync(tmpHome, { recursive: true, force: true });
});

function seedVault(name: string) {
  writeVaultConfig({ name, api_keys: [], created_at: new Date().toISOString() } as any);
  return getVaultStore(name);
}

function authFor(vaultName: string, verb: "write" | "admin", scoped: string[] | null = null): AuthResult {
  const verbs = verb === "admin" ? ["read", "write", "admin"] : ["read", "write"];
  return {
    permission: "full",
    scopes: verbs.map((v) => `vault:${vaultName}:${v}`),
    legacyDerived: false,
    scoped_tags: scoped,
    vault_name: null,
    caller_jti: null,
    actor: scoped ? "narrow-1" : "owner-1",
    via: scoped ? "key:narrow" : "mcp",
  } as AuthResult;
}

async function tools(vault: string, verb: "write" | "admin", scoped: string[] | null = null) {
  const list = await generateScopedMcpTools(vault, authFor(vault, verb, scoped));
  const call = (name: string, args: Record<string, unknown>): Promise<any> => {
    const t = list.find((x) => x.name === name);
    if (!t) throw new Error(`not listed: ${name}`);
    return Promise.resolve(t.execute(args));
  };
  return { list, call };
}

async function refusal(p: Promise<unknown>): Promise<any> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error("expected a refusal");
}

type Row = { source_id: string; via: string; relationship: string; written: string; state: string; target_id: string | null; scope: string | null; metadata: string };
function rows(store: ReturnType<typeof seedVault>, sourceId: string): Row[] {
  return store.db.prepare("SELECT source_id, via, relationship, written, state, target_id, scope, metadata FROM links WHERE source_id = ? ORDER BY via, relationship, written").all(sourceId) as Row[];
}

describe("T-655: links out of the vault", () => {
  test("links.add {href, label} records a link out: no target, the URI as written, no scope; no warning", async () => {
    const store = seedVault("href");
    const a = await store.createNote("a", { path: "A", skillAuthority: "owner" });
    const w = await tools("href", "write");
    const r = await w.call("update-note", { force: true, id: a.id, links: { add: [{ href: "https://example.org/Paper", label: "The paper", relationship: "cites" }] } });
    expect(JSON.stringify(r)).not.toContain("unresolved_link");
    const [row] = rows(store, a.id);
    expect(row).toMatchObject({ via: "direct", relationship: "cites", written: "https://example.org/Paper", state: "external", target_id: null, scope: null });
    expect(JSON.parse(row!.metadata)).toEqual({ label: "The paper" });
    // Removed by its href.
    await w.call("update-note", { force: true, id: a.id, links: { remove: [{ href: "https://example.org/Paper", relationship: "cites" }] } });
    expect(rows(store, a.id)).toEqual([]);
  });

  test("an href that isn't a URI is refused before anything is written", async () => {
    const store = seedVault("href-bad");
    const a = await store.createNote("a", { path: "A", skillAuthority: "owner" });
    const w = await tools("href-bad", "write");
    const r = await refusal(w.call("update-note", { force: true, id: a.id, links: { add: [{ href: "not a uri", relationship: "cites" }] } }));
    expect(r.field).toBe("links.add.0.href");
  });

  test("a file: href is refused like a script URI, in any case (T-1527)", async () => {
    const store = seedVault("href-file");
    const a = await store.createNote("a", { path: "A", skillAuthority: "owner" });
    const w = await tools("href-file", "write");
    for (const href of ["file:///etc/passwd", "FILE:///foo"]) {
      const r = await refusal(w.call("update-note", { force: true, id: a.id, links: { add: [{ href, relationship: "cites" }] } }));
      expect(r.field).toBe("links.add.0.href");
    }
    expect(rows(store, a.id)).toEqual([]);
  });

  test("a file: link out recorded before it was refused can still be removed, on both doors (T-1527)", async () => {
    const store = seedVault("href-file-old");
    const a = await store.createNote("a", { path: "A", skillAuthority: "owner" });
    const seed = () => store.db.prepare(`INSERT INTO links (source_id, via, relationship, written, text_key, state, metadata, created_at)
      VALUES (?, 'direct', 'cites', 'file:///etc/passwd', 'file:///etc/passwd', 'external', '{}', '2026-12-01T00:00:00.000Z')`).run(a.id);
    const remove = { links: { remove: [{ href: "file:///etc/passwd", relationship: "cites" }] } };
    seed();
    const w = await tools("href-file-old", "write");
    const bad = await refusal(w.call("update-note", { force: true, id: a.id, links: { remove: [{ href: "example.org/no-scheme", relationship: "cites" }] } }));
    expect(bad.field).toBe("links.remove.0.href");
    await w.call("update-note", { force: true, id: a.id, ...remove });
    expect(rows(store, a.id)).toEqual([]);
    seed();
    const r = await handleNotes(new Request(`http://x/api/notes/${a.id}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ force: true, ...remove }) }), store, `/${a.id}`);
    expect(r.status).toBe(200);
    expect(rows(store, a.id)).toEqual([]);
  });
});

describe("T-655 D1: a narrow key's links stay in its view", () => {
  test("a waiting link heals only onto a record the writer's view can see, also after the vault is reopened", async () => {
    const store = seedVault("heal");
    const mine = await store.createNote("mine", { path: "Work/Mine", tags: ["work"], skillAuthority: "owner" });
    const narrow = await tools("heal", "write", ["work"]);
    const r = await narrow.call("update-note", { force: true, id: mine.id, links: { add: [{ target: "Plan", relationship: "follows" }] } });
    expect(JSON.stringify(r)).toContain("unresolved_link");
    expect(rows(store, mine.id)[0]).toMatchObject({ state: "missing" });
    expect(rows(store, mine.id)[0]!.scope).toBeTruthy();

    clearVaultStoreCache(); // the view is rebuilt from the row's own scope, not remembered by the process
    const owner = await tools("heal", "admin");
    await owner.call("create-note", { path: "Personal/Plan", content: "hidden", tags: ["personal"] });
    const again = getVaultStore("heal");
    expect(rows(again, mine.id)[0]).toMatchObject({ state: "missing", target_id: null });

    const work = await owner.call("create-note", { path: "Work/Plan", content: "seen", tags: ["work"] });
    expect(rows(again, mine.id)[0]).toMatchObject({ state: "bound", target_id: work.id });
  });

  test("the duplicate check says nothing about a hidden record: a narrow add of a link that exists to it changes nothing", async () => {
    const store = seedVault("dup");
    const mine = await store.createNote("mine", { path: "Work/Mine", tags: ["work"], skillAuthority: "owner" });
    const secret = await store.createNote("s", { path: "Personal/Secret", tags: ["personal"], skillAuthority: "owner" });
    const owner = await tools("dup", "admin");
    await owner.call("update-note", { force: true, id: mine.id, links: { add: [{ target: "Personal/Secret", relationship: "mentions", metadata: { since: 2020 } }] } });
    const narrow = await tools("dup", "write", ["work"]);
    const r = await narrow.call("update-note", { force: true, id: mine.id, links: { add: [{ target: "Personal/Secret", relationship: "mentions", metadata: { since: 1999 } }] } });
    // The same answer a record that doesn't exist gets.
    expect(JSON.stringify(r)).toContain("unresolved_link");
    const [row] = rows(store, mine.id);
    expect(row).toMatchObject({ state: "bound", target_id: secret.id });
    expect(JSON.parse(row!.metadata)).toEqual({ since: 2020 });
  });

  test("links.remove by a narrow key can't remove someone's link to a record it can't see; its own words it can", async () => {
    const store = seedVault("rm");
    const mine = await store.createNote("mine", { path: "Work/Mine", tags: ["work"], skillAuthority: "owner" });
    await store.createNote("s", { path: "Personal/Secret", tags: ["personal"], skillAuthority: "owner" });
    const owner = await tools("rm", "admin");
    await owner.call("update-note", { force: true, id: mine.id, links: { add: [{ target: "Personal/Secret", relationship: "mentions" }] } });
    const narrow = await tools("rm", "write", ["work"]);
    await narrow.call("update-note", { force: true, id: mine.id, links: { remove: [{ target: "Personal/Secret", relationship: "mentions" }] } });
    expect(rows(store, mine.id).map((r) => r.state)).toEqual(["bound"]);
    // Its own waiting words go.
    await narrow.call("update-note", { force: true, id: mine.id, links: { add: [{ target: "Nowhere", relationship: "follows" }] } });
    await narrow.call("update-note", { force: true, id: mine.id, links: { remove: [{ target: "Nowhere", relationship: "follows" }] } });
    expect(rows(store, mine.id).map((r) => r.relationship)).toEqual(["mentions"]);
  });
});

describe("T-655 links.remove works wherever the link lives", () => {
  test("a body link loses its brackets, a field link its value, a direct link its row", async () => {
    const store = seedVault("where");
    const admin = await tools("where", "admin");
    await admin.call("manage-types", { name: "person", fields: { mentor: { type: "reference" } } });
    const ada = await admin.call("create-note", { path: "People/Ada", content: "ada" });
    const p = await admin.call("create-note", { path: "People/Bo", content: "Met [[People/Ada|Ada]] today.", tags: ["person"], metadata: { mentor: "People/Ada" } });
    await admin.call("update-note", { force: true, id: p.id, links: { add: [{ target: "People/Ada", relationship: "knows" }] } });
    expect(rows(store, p.id).map((r) => `${r.via}:${r.relationship}:${r.state}`)).toEqual(["body:wikilink:bound", "direct:knows:bound", "field:mentor:bound"]);

    await admin.call("update-note", { force: true, id: p.id, links: { remove: [{ target: "People/Ada", relationship: "mentor" }] } });
    expect((await store.getNote(p.id))!.metadata?.mentor).toBeUndefined();
    await admin.call("update-note", { force: true, id: p.id, links: { remove: [{ target: "People/Ada", relationship: "wikilink" }] } });
    expect((await store.getNote(p.id))!.content).toBe("Met Ada today.");
    await admin.call("update-note", { force: true, id: p.id, links: { remove: [{ target: ada.id, relationship: "knows" }] } });
    expect(rows(store, p.id)).toEqual([]);
  });
});

describe("T-655 links.remove of a field link written as [[words]]", () => {
  test("the value leaves the field with its row", async () => {
    const store = seedVault("fieldbr");
    const owner = await tools("fieldbr", "admin");
    await owner.call("manage-types", { name: "project", fields: { lead: { type: "reference" } } });
    await owner.call("create-note", { path: "People/Ada", content: "a" });
    const p = await owner.call("create-note", { path: "P", content: "p", tags: ["project"], metadata: { lead: "[[People/Ada]]" } });
    expect(rows(store, p.id)).toEqual([expect.objectContaining({ via: "field", relationship: "lead", written: "[[People/Ada]]" })]);
    await owner.call("update-note", { id: p.id, force: true, links: { remove: [{ target: "[[People/Ada]]", relationship: "lead" }] } });
    expect(rows(store, p.id)).toEqual([]);
    const after = await owner.call("query-notes", { id: p.id });
    expect(after.metadata?.lead ?? null).toBeNull();
  });
});

describe("T-655 D4: links.point", () => {
  test("[[words]] that name two records are pointed at one, as [[path|words]]: the text reads the same", async () => {
    const store = seedVault("point");
    const admin = await tools("point", "admin");
    const ada = await admin.call("create-note", { path: "People/Ada", content: "person" });
    await admin.call("create-note", { path: "Pets/Ada", content: "cat" });
    const n = await admin.call("create-note", { path: "Diary", content: "Met [[Ada]] today." });
    expect(rows(store, n.id)[0]).toMatchObject({ state: "ambiguous" });
    const r = await admin.call("update-note", { force: true, id: n.id, links: { point: [{ words: "Ada", target: "People/Ada" }, { words: "Nobody", target: "People/Ada" }] } });
    expect((await store.getNote(n.id))!.content).toBe("Met [[People/Ada|Ada]] today.");
    expect(rows(store, n.id)).toEqual([expect.objectContaining({ via: "body", state: "bound", target_id: ada.id })]);
    expect(JSON.stringify(r)).toContain("link_not_pointed");
  });
});

describe("T-655 D6: a field's link is written in the field", () => {
  test("links.add naming a reference field is refused with the exact call; a narrow key that can't see the type isn't told", async () => {
    const store = seedVault("field");
    const admin = await tools("field", "admin");
    await admin.call("manage-types", { name: "person", fields: { mentor: { type: "reference" }, friends: { type: "reference", many: true } } });
    const p = await admin.call("create-note", { path: "Work/Bo", content: "bo", tags: ["person", "work"] });
    const one = await refusal(admin.call("update-note", { force: true, id: p.id, links: { add: [{ target: "People/Ada", relationship: "mentor" }] } }));
    expect(one.error_type).toBe("link_is_field");
    const at = (await store.getNote(p.id))!.updatedAt;
    expect(one.hint).toBe(`update-note {id: "${p.id}", metadata: {"mentor": "People/Ada"}, if_updated_at: "${at}"}`);
    const many = await refusal(admin.call("update-note", { force: true, id: p.id, links: { add: [{ target: "People/Ada", relationship: "friends" }] } }));
    expect(many.hint).toBe(`update-note {id: "${p.id}", metadata: {"friends": {add: ["People/Ada"]}}, if_updated_at: "${at}"}`);
    const create = await refusal(admin.call("create-note", { path: "C", content: "c", tags: ["person"], links: [{ target: "People/Ada", relationship: "mentor" }] }));
    expect(create.error_type).toBe("link_is_field");
    expect(rows(store, p.id)).toEqual([]);

    const narrow = await tools("field", "write", ["work"]);
    await narrow.call("update-note", { force: true, id: p.id, links: { add: [{ target: "Work/Bo", relationship: "mentor" }] } });
    expect(rows(store, p.id).map((r) => r.via)).toEqual(["direct"]);
  });

  test("an if_missing create is checked like a create, on both doors; PATCH echoes the slice form of include_links", async () => {
    const store = seedVault("field-upsert");
    const admin = await tools("field-upsert", "admin");
    await admin.call("manage-types", { name: "person", fields: { mentor: { type: "reference" } } });
    const mcp = await refusal(admin.call("update-note", { id: "People/New", if_missing: "create", content: "n", tags: { add: ["person"] }, links: { add: [{ target: "People/Ada", relationship: "mentor" }] } }));
    expect(mcp.error_type).toBe("link_is_field");
    expect(store.db.prepare("SELECT COUNT(*) AS n FROM notes").get()).toEqual({ n: 0 });
    const patch = (sub: string, body: unknown, q = "") =>
      handleNotes(new Request(`http://x/api/notes${sub}${q}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), store, sub);
    const rest = await patch("/People%2FNew", { if_missing: "create", content: "n", tags: ["person"], links: { add: [{ target: "People/Ada", relationship: "mentor" }] } });
    expect(rest.status).toBe(422);
    expect(((await rest.json()) as any).error_type).toBe("link_is_field");
    expect(store.db.prepare("SELECT COUNT(*) AS n FROM notes").get()).toEqual({ n: 0 });
    // An update counts only the tags it applies (`tags.add`), not a plain list: MCP ignores one, REST refuses it.
    const plain = await admin.call("create-note", { path: "People/Plain", content: "p" });
    const upd = await admin.call("update-note", { force: true, id: plain.id, tags: ["person"], links: { add: [{ target: "People/Ada", relationship: "mentor" }] } }).catch((e: any) => e);
    expect(JSON.stringify(upd)).not.toContain("link_is_field");
    const viaRest = await patch(`/${plain.id}`, { force: true, tags: ["person"], links: { add: [{ target: "People/Ada", relationship: "mentor" }] } });
    expect((await viaRest.json()) as any).toMatchObject({ error_type: "invalid_request", field: "tags" });

    const a = await admin.call("create-note", { path: "A", content: "[[B]] [[C]] [[D]]" });
    for (const n of ["B", "C", "D"]) await admin.call("create-note", { path: n, content: n });
    const q = `?include_links=${encodeURIComponent(JSON.stringify({ direction: "out", limit: 1 }))}`;
    const echoed = (await (await patch(`/${a.id}`, { force: true, content: "[[B]] [[C]] [[D]] more" }, q)).json()) as any;
    expect(echoed.links.items).toHaveLength(1);
    expect(echoed.links.next_offset).toBe(1);
    const bad = await patch(`/${a.id}`, { force: true, content: "x" }, `?include_links=${encodeURIComponent("{\"limit\": -1}")}`);
    expect(bad.status).toBe(400);
    // The if_missing create branch answers with the links asked for too.
    const made = (await (await patch("/New%2FOne", { if_missing: "create", content: "[[B]] [[C]]" }, q)).json()) as any;
    expect(made.created).toBe(true);
    expect(made.links.items).toHaveLength(1);
    // Links written on the create branch come back grouped, as an update's do.
    const withLinks = (await (await patch("/New%2FTwo", { if_missing: "create", content: "two", links: { add: [{ target: "B", relationship: "cites" }] } })).json()) as any;
    expect(withLinks.links.out).toEqual([expect.objectContaining({ via: "direct", relationship: "cites", count: 1 })]);
    // `0` means none, as it did when the echo read a boolean.
    const zero = await patch(`/${a.id}`, { force: true, content: "y" }, "?include_links=0");
    expect(zero.status).toBe(200);
    expect(((await zero.json()) as any).links).toBeUndefined();
  });
});

describe("T-655 D8: merging relationships", () => {
  test("reverse merges mirrored pairs whose metadata agrees, flips the rest, and lists pairs that disagree", async () => {
    const store = seedVault("merge-rel");
    const admin = await tools("merge-rel", "admin");
    const ids: Record<string, string> = {};
    for (const n of ["A", "B", "C", "D", "E", "F"]) ids[n] = (await admin.call("create-note", { path: n, content: n })).id;
    const link = (s: string, t: string, rel: string, metadata?: Record<string, unknown>) =>
      admin.call("update-note", { force: true, id: ids[s], links: { add: [{ target: t, relationship: rel, ...(metadata ? { metadata } : {}) }] } });
    await link("A", "B", "mentored-by", { since: 2020 });
    await link("B", "A", "mentors", { since: 2020 });
    await link("C", "D", "mentored-by");
    await link("E", "F", "mentored-by", { since: 2020 });
    await link("F", "E", "mentors", { since: 2021 });

    const r = await admin.call("manage-types", { action: "merge", kind: "relationship", sources: ["mentored-by"], target: "mentors", reverse: true });
    const m = r.merged[0];
    expect({ moved: m.moved, merged: m.merged }).toEqual({ moved: 1, merged: 1 });
    expect(m.skipped).toEqual([expect.objectContaining({ source_id: ids.E, target_id: ids.F, conflicts: ["since"] })]);
    const all = store.db.prepare("SELECT source_id, relationship, target_id FROM links ORDER BY source_id, relationship").all() as { source_id: string; relationship: string; target_id: string }[];
    const has = (s: string, rel: string, t: string) => all.some((x) => x.source_id === ids[s] && x.relationship === rel && x.target_id === ids[t]);
    expect(has("B", "mentors", "A") && has("D", "mentors", "C") && has("F", "mentors", "E") && has("E", "mentored-by", "F")).toBe(true);
    expect(has("A", "mentored-by", "B") || has("C", "mentored-by", "D")).toBe(false);
  });

  test("`wikilink` can't be merged from or into, on either door; a notification's links stay where they are", async () => {
    const store = seedVault("merge-reserved");
    const admin = await tools("merge-reserved", "admin");
    for (const [sources, target] of [[["wikilink"], "mentions"], [["mentions"], " WikiLink "]] as const) {
      const r = await refusal(admin.call("manage-types", { action: "merge", kind: "relationship", sources, target }));
      expect(r.error_type).toBe("invalid_query");
      const rest = await handleTags(new Request("http://x/api/tags/merge", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ kind: "relationship", sources, target }) }), store, "/merge");
      expect(rest.status).toBe(400);
    }
    const b = await admin.call("create-note", { path: "B", content: "b" });
    const plain = await admin.call("create-note", { path: "P", content: "p" });
    await admin.call("update-note", { force: true, id: plain.id, links: { add: [{ target: "B", relationship: "about" }] } });
    const notice = await store.createNote("Water the ferns", { types: ["parachute/notification"], metadata: { title: "Plants" }, via: "key:reminders", skillAuthority: "caller-may-not", standing: { person: "alice", via: "key:reminders" } } as any);
    store.db.prepare("INSERT INTO links (source_id, via, relationship, written, text_key, state, target_id, metadata, created_at, bound_at) VALUES (?, 'direct', 'about', ?, ?, 'bound', ?, '{}', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')").run(notice.id, "B", "b", b.id);
    const r = await admin.call("manage-types", { action: "merge", kind: "relationship", sources: ["about"], target: "concerns" });
    expect(r.merged[0].moved).toBe(1);
    expect(r.merged[0].skipped).toEqual([expect.objectContaining({ source_id: notice.id, reason: "notification_sealed" })]);
    const rels = (id: string) => (store.db.prepare("SELECT relationship FROM links WHERE source_id = ?").all(id) as { relationship: string }[]).map((x) => x.relationship);
    expect(rels(notice.id)).toEqual(["about"]);
    expect(rels(plain.id)).toEqual(["concerns"]);
  });

  test("a write key, a tag-scoped admin or a skills-pinned admin may not merge relationships", async () => {
    seedVault("merge-deny");
    const w = await tools("merge-deny", "write");
    const r = await refusal(w.call("manage-types", { action: "merge", kind: "relationship", sources: ["a"], target: "b" }));
    expect(r.error_type).toBe("insufficient_scope");
    const scoped = await tools("merge-deny", "admin", ["work"]);
    const s = await refusal(scoped.call("manage-types", { action: "merge", kind: "relationship", sources: ["a"], target: "b" }));
    expect(s.error_type).toBe("insufficient_scope");
    // A skills-pinned admin sees part of the vault too.
    const pinned = await generateScopedMcpTools("merge-deny", { ...authFor("merge-deny", "admin"), skills_pin: "pin-1" } as AuthResult);
    const p = await refusal(Promise.resolve(pinned.find((t) => t.name === "manage-types")!.execute({ action: "merge", kind: "relationship", sources: ["a"], target: "b" })));
    expect(p.error_type).toBe("insufficient_scope");
  });
});

describe("T-655 D5/D11: a narrow key reads links in its own view", () => {
  test("a link to a record it can't see isn't there; a visible far end shows only types it may see; no bookkeeping", async () => {
    const store = seedVault("read");
    const owner = await tools("read", "admin");
    await owner.call("manage-types", { name: "work", fields: {} });
    await owner.call("manage-types", { name: "personal", fields: {} });
    const seen = await owner.call("create-note", { path: "Work/Seen", content: "s", tags: ["work", "personal"] });
    await owner.call("create-note", { path: "Personal/Hidden", content: "h", tags: ["personal"] });
    const src = await owner.call("create-note", { path: "Work/Src", content: "[[Work/Seen]] [[Personal/Hidden]] [x](https://example.org/x)", tags: ["work"] });
    const narrow = await tools("read", "write", ["work"]);
    const got = await narrow.call("query-records", { id: src.id, include_links: true });
    const text = JSON.stringify(got.links);
    expect(text).not.toContain("Hidden");
    expect(text).not.toContain("personal");
    for (const k of ["scope", "state", "was_id", "bound_at"]) expect(text).not.toContain(`"${k}"`);
    const body = got.links.out.find((g: any) => g.via === "body");
    expect(body.items).toEqual(expect.arrayContaining([{ id: seen.id, path: "Work/Seen", types: ["work"] }, { href: "https://example.org/x", label: "x" }]));
    expect(body.count).toBe(2);
    // The owner sees all three.
    expect((await owner.call("query-records", { id: src.id, include_links: true })).links.out[0].count).toBe(3);
  });

  test("href finds only records the narrow key can see", async () => {
    seedVault("href-scope");
    const owner = await tools("href-scope", "admin");
    await owner.call("create-note", { path: "Work/A", content: "[a](https://example.org/s)", tags: ["work"] });
    await owner.call("create-note", { path: "Personal/B", content: "[b](https://example.org/s)", tags: ["personal"] });
    const narrow = await tools("href-scope", "write", ["work"]);
    const got = await narrow.call("query-records", { href: "https://example.org/s" });
    expect((Array.isArray(got) ? got : got.records).map((r: any) => r.path)).toEqual(["Work/A"]);
  });

  test("a narrow key's [[words]] naming one record it sees and one it doesn't bind to the one it sees, never ambiguous", async () => {
    const store = seedVault("amb");
    const owner = await tools("amb", "admin");
    const mine = await owner.call("create-note", { path: "Work/Dup", content: "w", tags: ["work"] });
    await owner.call("create-note", { path: "Personal/Dup", content: "p", tags: ["personal"] });
    const narrow = await tools("amb", "write", ["work"]);
    const r = await narrow.call("create-note", { path: "Work/Note", content: "see [[Dup]]", tags: ["work"] });
    expect(JSON.stringify(r)).not.toContain("ambiguous");
    expect(rows(store, r.id)).toEqual([expect.objectContaining({ via: "body", state: "bound", target_id: mine.id })]);
    // Two it can see: ambiguous, and it is told about two (not three).
    await owner.call("create-note", { path: "Work/Other/Dup", content: "w2", tags: ["work"] });
    const r2 = await narrow.call("create-note", { path: "Work/Note2", content: "see [[Dup]]", tags: ["work"] });
    const amb = await narrow.call("query-notes", { id: r2.id, include_ambiguous_links: true });
    expect(amb.ambiguous_links).toEqual([expect.objectContaining({ target: "Dup", candidate_count: 2 })]);
  });
});

describe("T-655 D1: a deleted hidden record's name doesn't reach a narrow key", () => {
  test("someone's direct link to a hidden record that is deleted isn't a broken link to a narrow key, on any read", async () => {
    const store = seedVault("orph");
    const owner = await tools("orph", "admin");
    const n = await owner.call("create-note", { path: "Work/N", content: "n", tags: ["work"] });
    const h = await owner.call("create-note", { path: "Personal/Diary Secret", content: "x", tags: ["personal"] });
    await owner.call("update-note", { id: n.id, force: true, links: { add: [{ target: "Personal/Diary Secret", relationship: "see-also" }] } });
    const narrow = await tools("orph", "write", ["work"]);
    const before = await narrow.call("query-notes", { id: n.id, include_broken_links: true });
    expect(before.broken_links).toEqual([]);
    await owner.call("delete-note", { id: h.id });
    expect(rows(store, n.id)).toEqual([expect.objectContaining({ via: "direct", state: "orphaned" })]);
    // The owner is told; the narrow key's answers are the ones it had before the delete.
    expect((await owner.call("query-notes", { id: n.id, include_broken_links: true })).broken_links).toEqual([{ target: "Personal/Diary Secret", relationship: "see-also" }]);
    const after = await narrow.call("query-notes", { id: n.id, include_broken_links: true });
    expect(after.broken_links).toEqual([]);
    const page = await narrow.call("query-notes", { has_broken_links: true });
    expect(JSON.stringify(page)).not.toContain(n.id);
    const scope: TagScopeCtx = { allowed: new Set(["work"]), raw: ["work"] };
    const listed = await handleUnresolvedWikilinks(new Request("http://x/unresolved-wikilinks"), store, scope).json();
    expect(JSON.stringify(listed)).not.toContain("Diary Secret");
    expect(listed.count).toBe(0);
  });
});

describe("T-655 doctor", () => {
  test("frozen_links: a narrow key's waiting links whose types are gone can't heal, and doctor says so; a link out is never flagged", async () => {
    const store = seedVault("frozen");
    const owner = await tools("frozen", "admin");
    const src = await owner.call("create-note", { path: "Src", content: "Read [x](https://example.org/x).", tags: ["proj"], metadata: { site: "https://example.org/y" } });
    expect((await owner.call("doctor", {})).findings.filter((f: any) => f.type === "frozen_links" || f.type === "declared_reference_gap")).toEqual([]);
    const narrow = await tools("frozen", "write", ["proj"]);
    await narrow.call("update-note", { force: true, id: src.id, links: { add: [{ target: "Later", relationship: "follows" }] } });
    expect((await owner.call("doctor", {})).findings.some((f: any) => f.type === "frozen_links")).toBe(false);
    await store.untagNote(src.id, ["proj"], { skillAuthority: "owner" } as any);
    await store.deleteTag("proj");
    const f = (await owner.call("doctor", {})).findings.find((x: any) => x.type === "frozen_links");
    expect(f).toMatchObject({ severity: "info", subject: "1 link that can't heal" });
    // It doesn't heal when a matching record appears.
    await owner.call("create-note", { path: "Later", content: "l" });
    expect(rows(store, src.id).find((r) => r.relationship === "follows")).toMatchObject({ state: "missing" });
  });

  test("near_names lists relationship names one letter apart, with the merge that fixes it", async () => {
    seedVault("near");
    const owner = await tools("near", "admin");
    const a = await owner.call("create-note", { path: "A", content: "a" });
    const b = await owner.call("create-note", { path: "B", content: "b" });
    await owner.call("update-note", { force: true, id: a.id, links: { add: [{ target: "B", relationship: "mentors" }] } });
    await owner.call("update-note", { force: true, id: b.id, links: { add: [{ target: "A", relationship: "mentor" }] } });
    const f = (await owner.call("doctor", {})).findings.find((x: any) => x.type === "near_names" && x.subject.includes("mentor"));
    expect(f.remedy).toContain('manage-types {action: "merge", kind: "relationship"');
  });
});
