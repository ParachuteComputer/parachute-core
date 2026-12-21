// T-655 Phase 0: live link bugs at the doors (MCP and REST). Core's own pins (B2 merge, B9 wall, D7 restore) are in
// core/src/links-t655.test.ts.
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdirSync, rmSync, existsSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { Database } from "bun:sqlite";
import { writeVaultConfig } from "./config.ts";
import { BunStore, getVaultStore, clearVaultStoreCache } from "./vault-store.ts";
import { generateScopedMcpTools } from "./mcp-tools.ts";
import { handleNotes, handleFindPath, type TagScopeCtx } from "./routes.ts";
import { upsertTranscriptNote } from "./transcript-note.ts";
import type { AuthResult } from "./auth.ts";
import * as linkOps from "../core/src/links.ts";

let tmpHome: string;
let prevHome: string | undefined;
beforeEach(() => {
  tmpHome = join(tmpdir(), `vault-links-t655-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(join(tmpHome, "vault", "data"), { recursive: true });
  prevHome = process.env.PARACHUTE_HOME;
  process.env.PARACHUTE_HOME = tmpHome;
  clearVaultStoreCache();
  writeVaultConfig({ name: "v", api_keys: [], created_at: new Date().toISOString() });
});
afterEach(() => {
  clearVaultStoreCache();
  if (prevHome === undefined) delete process.env.PARACHUTE_HOME;
  else process.env.PARACHUTE_HOME = prevHome;
  if (existsSync(tmpHome)) rmSync(tmpHome, { recursive: true, force: true });
});

function auth(scopedTags: string[] | null = null): AuthResult {
  return { permission: "full", scopes: ["vault:v:read", "vault:v:write"], legacyDerived: false, scoped_tags: scopedTags, vault_name: null, caller_jti: null, actor: "test-user", via: "api" };
}
const tool = (name: string, scopedTags: string[] | null = null) => generateScopedMcpTools("v", auth(scopedTags)).find((t) => t.name === name)!;
const BASE = "http://localhost/api";
const rest = (method: string, subpath: string, body?: unknown) =>
  handleNotes(new Request(`${BASE}/notes${subpath}`, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }), getVaultStore("v"), subpath, "v");
const linkMeta = (s: string, t: string, rel: string) =>
  linkOps.getLinks(getVaultStore("v").db, s, { direction: "outbound" }).find((l) => l.targetId === t && l.relationship === rel);
const refusal = async (p: Promise<unknown>) => {
  try { await p; } catch (e: any) { return e; }
  throw new Error("expected a refusal");
};

describe("B1: a link's metadata is kept when the record is created", () => {
  test("MCP create-note", async () => {
    const store = getVaultStore("v");
    const ada = await store.createNote("Ada", { path: "People/Ada" });
    const made: any = await tool("create-note").execute({ path: "Notes/Talk", content: "x", links: [{ target: "People/Ada", relationship: "mentions", metadata: { minute: 12 } }] });
    expect(linkMeta(made.id, ada.id, "mentions")?.metadata).toEqual({ minute: 12 });
  });

  test("REST POST /notes, single and batch", async () => {
    const store = getVaultStore("v");
    const ada = await store.createNote("Ada", { path: "People/Ada" });
    const one = await rest("POST", "", { path: "Notes/One", content: "x", links: [{ target: "People/Ada", relationship: "mentions", metadata: { minute: 3 } }] });
    expect(one.status).toBe(201);
    const oneBody: any = await one.json();
    expect(linkMeta(oneBody.id, ada.id, "mentions")?.metadata).toEqual({ minute: 3 });

    const batch = await rest("POST", "", { notes: [{ path: "Notes/Two", content: "y", links: [{ target: "People/Ada", relationship: "cites", metadata: { page: 9 } }] }] });
    expect(batch.status).toBe(201);
    const two = await store.getNoteByPath("Notes/Two");
    expect(linkMeta(two!.id, ada.id, "cites")?.metadata).toEqual({ page: 9 });
  });

  test("a metadata that isn't an object is refused on both doors, before anything is written", async () => {
    const store = getVaultStore("v");
    await store.createNote("Ada", { path: "People/Ada" });
    const e = await refusal(Promise.resolve().then(() => tool("create-note").execute({ path: "Notes/Bad", content: "x", links: [{ target: "People/Ada", relationship: "mentions", metadata: [1] }] })));
    expect(e.field).toBe("links.0.metadata");
    expect(await store.getNoteByPath("Notes/Bad")).toBeNull();
    const res = await rest("POST", "", { path: "Notes/Bad2", content: "x", links: [{ target: "People/Ada", relationship: "mentions", metadata: "page 9" }] });
    expect(res.status).toBe(422);
    expect(await store.getNoteByPath("Notes/Bad2")).toBeNull();
  });
});

describe("B2: re-adding a link through the doors updates its metadata", () => {
  test("MCP update-note links.add merges into the existing link", async () => {
    const store = getVaultStore("v");
    const ada = await store.createNote("Ada", { path: "People/Ada" });
    const talk = await store.createNote("x", { path: "Notes/Talk" });
    await tool("update-note").execute({ id: talk.id, force: true, links: { add: [{ target: "People/Ada", relationship: "mentions", metadata: { minute: 12, draft: true } }] } });
    await tool("update-note").execute({ id: talk.id, force: true, links: { add: [{ target: "People/Ada", relationship: "mentions", metadata: { minute: 14, draft: null } }] } });
    expect(linkMeta(talk.id, ada.id, "mentions")?.metadata).toEqual({ minute: 14 });
  });
});

describe("B5: `wikilink` is reserved for body links", () => {
  test("MCP refuses it on create and on links.add, in any case; links.remove and body links still work", async () => {
    const store = getVaultStore("v");
    const ada = await store.createNote("Ada", { path: "People/Ada" });
    const e1 = await refusal(Promise.resolve().then(() => tool("create-note").execute({ path: "Notes/A", content: "x", links: [{ target: "People/Ada", relationship: "wikilink" }] })));
    expect(e1.field).toBe("links.0.relationship");
    expect(String(e1.message)).toMatch(/reserved/);
    expect(await store.getNoteByPath("Notes/A")).toBeNull();

    const body = await store.createNote("see [[People/Ada]]", { path: "Notes/B" });
    expect(linkMeta(body.id, ada.id, "wikilink")).toBeDefined();
    const e2 = await refusal(Promise.resolve().then(() => tool("update-note").execute({ id: body.id, force: true, links: { add: [{ target: "People/Ada", relationship: " WikiLink " }] } })));
    expect(e2.field).toBe("links.add.0.relationship");

    await tool("update-note").execute({ id: body.id, force: true, links: { remove: [{ target: "People/Ada", relationship: "wikilink" }] } });
    expect(linkMeta(body.id, ada.id, "wikilink")).toBeUndefined();
  });

  test("REST refuses it with a 422 on POST and PATCH", async () => {
    const store = getVaultStore("v");
    await store.createNote("Ada", { path: "People/Ada" });
    const post = await rest("POST", "", { path: "Notes/A", content: "x", links: [{ target: "People/Ada", relationship: "Wikilink" }] });
    expect(post.status).toBe(422);
    const postBody: any = await post.json();
    expect(postBody.field).toBe("links.0.relationship");
    expect(await store.getNoteByPath("Notes/A")).toBeNull();

    const note = await store.createNote("x", { path: "Notes/C" });
    const patch = await rest("PATCH", `/${note.id}`, { links: { add: [{ target: "People/Ada", relationship: "wikilink" }] } });
    expect(patch.status).toBe(422);
    expect(((await patch.json()) as any).field).toBe("links.add.0.relationship");
    expect(linkOps.getLinks(store.db, note.id, { direction: "outbound" })).toHaveLength(0);
  });
});

describe("B9: a scoped find-path walks around hidden notes instead of failing on them", () => {
  // A -> Hidden -> B (2 hops), A -> Visible -> C -> B (3 hops). The key sees #work only.
  async function graph(withLongPath: boolean) {
    const store = getVaultStore("v");
    const a = await store.createNote("a", { path: "A", tags: ["work"] });
    const hidden = await store.createNote("h", { path: "Hidden", tags: ["personal"] });
    const b = await store.createNote("b", { path: "B", tags: ["work"] });
    await store.createLink(a.id, hidden.id, "next");
    await store.createLink(hidden.id, b.id, "next");
    const ids = [a.id];
    if (withLongPath) {
      const v = await store.createNote("v", { path: "Visible", tags: ["work"] });
      const c = await store.createNote("c", { path: "C", tags: ["work"] });
      await store.createLink(a.id, v.id, "next");
      await store.createLink(v.id, c.id, "next");
      await store.createLink(c.id, b.id, "next");
      ids.push(v.id, c.id);
    }
    ids.push(b.id);
    return { a, b, ids };
  }
  const scope: TagScopeCtx = { allowed: new Set(["work"]), raw: ["work"] };
  const restPath = (a: string, b: string) => handleFindPath(new Request(`${BASE}/find-path?source=${a}&target=${b}`), getVaultStore("v"), scope);

  test("MCP find-path and query-notes path_between", async () => {
    const { a, b, ids } = await graph(true);
    const r: any = await tool("find-path", ["work"]).execute({ source: a.id, target: b.id });
    expect(r?.path).toEqual(ids);
    const q: any = await tool("query-notes", ["work"]).execute({ path_between: { source: a.id, target: b.id } });
    expect(q?.path).toEqual(ids);
  });

  test("REST /find-path", async () => {
    const { a, b, ids } = await graph(true);
    const r: any = await (await restPath(a.id, b.id)).json();
    expect(r?.path).toEqual(ids);
  });

  test("only the hidden bridge: no path, on both doors", async () => {
    const { a, b } = await graph(false);
    expect(await tool("find-path", ["work"]).execute({ source: a.id, target: b.id })).toBeNull();
    expect(await (await restPath(a.id, b.id)).json()).toBeNull();
    // Unscoped, the bridge is there.
    expect(((await tool("find-path").execute({ source: a.id, target: b.id })) as any).path).toHaveLength(3);
  });
});

describe("B12: a missing relationship's hint points at the vault's own names", () => {
  test("no more 'any word'", async () => {
    await getVaultStore("v").createNote("Ada", { path: "People/Ada" });
    const e = await refusal(Promise.resolve().then(() => tool("create-note").execute({ path: "Notes/A", content: "x", links: [{ target: "People/Ada" }] })));
    expect(e.field).toBe("links.0.relationship");
    expect(String(e.hint)).not.toMatch(/any word/);
    expect(String(e.hint)).toMatch(/already/);
  });
});

describe("B13: a transcript links to its audio's record as transcript-of", () => {
  test("kebab-case relationship, one link", async () => {
    const db = new Database(":memory:");
    const store = new BunStore(db);
    const owner = await store.createNote("memo", { path: "inbox/memo" });
    const t = await upsertTranscriptNote(store, { attachmentPath: "inbox/voice.webm", attachmentId: "att1", attachmentNoteId: owner.id, status: "complete", text: "hello" });
    const out = linkOps.getLinks(db, t.id, { direction: "outbound" });
    expect(out.map((l) => [l.targetId, l.relationship])).toEqual([[owner.id, "transcript-of"]]);
    db.close();
  });
});

describe("D7: a scoped key's restore is refused (T-685 P0) and never links to a hidden record", () => {
  test("REST restore is refused 403 tag_scope_violation for a tag-scoped key and never links to a hidden record", async () => {
    const store = getVaultStore("v");
    await store.upsertTagSchema("work", { fields: { project: { type: "reference" } } });
    const hidden = await store.createNote("secret", { path: "Projects/Secret", tags: ["private"] });
    await store.createNote("open", { path: "Projects/Open", tags: ["work"] });
    const task = await store.createNote("do it", { path: "Tasks/One", tags: ["work"], metadata: { project: "Projects/Secret" } });
    const edited = await store.updateNote(task.id, { metadata: { project: "Projects/Open" } });
    const v = (await store.listNoteVersions(task.id)).at(-1)!; // project: Projects/Secret
    const scope: TagScopeCtx = { allowed: new Set(["work"]), raw: ["work"] };
    const res = await handleNotes(
      new Request(`${BASE}/notes/${task.id}/restore`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ version_ix: v.version_ix, if_updated_at: edited.updatedAt }) }),
      store, `/${task.id}/restore`, "v", scope,
    );
    expect(res.status).toBe(403);
    expect((await res.json() as any).error_type).toBe("tag_scope_violation");
    expect((await store.getNote(task.id))?.metadata?.project).toBe("Projects/Open");
    expect(linkOps.getLinks(store.db, task.id, { direction: "outbound" }).some((l) => l.targetId === hidden.id)).toBe(false);
  });
});
