// T-655 Phase 0: live link bugs in core, each pinned here (B2, B9, D7). The MCP/REST door bugs (B1, B5, B9 wiring,
// B12, B13) are pinned in packages/vault/src/links-t655.test.ts.
import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import { BunSqliteStore } from "./store.js";
import * as linkOps from "./links.js";

let db: Database;
let store: BunSqliteStore;
beforeEach(() => {
  db = new Database(":memory:");
  store = new BunSqliteStore(db);
});
afterEach(() => db.close());

/** Forward references queued from a note (the queue table is made on first use). */
const queuedFor = (id: string): string[] => {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'unresolved_wikilinks'").get()) return [];
  return (db.prepare("SELECT target_path FROM unresolved_wikilinks WHERE source_id = ?").all(id) as { target_path: string }[]).map((r) => r.target_path);
};
const meta = (s: string, t: string, rel: string) =>
  linkOps.getLinks(db, s, { direction: "outbound" }).find((l) => l.targetId === t && l.relationship === rel)?.metadata;

describe("B2: adding a link that already exists updates its metadata", () => {
  it("merges new keys, null deletes a key, and an omitted or empty metadata leaves it alone", async () => {
    const a = await store.createNote("a", { path: "A" });
    const b = await store.createNote("b", { path: "B" });
    await store.createLink(a.id, b.id, "cites");
    expect(meta(a.id, b.id, "cites")).toBeUndefined();

    // Previously empty: the new metadata is saved.
    await store.createLink(a.id, b.id, "cites", { page: 12, note: "intro" });
    expect(meta(a.id, b.id, "cites")).toEqual({ page: 12, note: "intro" });

    // Shallow merge; null removes a key.
    await store.createLink(a.id, b.id, "cites", { page: 14, note: null, by: "ada" });
    expect(meta(a.id, b.id, "cites")).toEqual({ page: 14, by: "ada" });

    // Omitted or empty metadata: untouched.
    await store.createLink(a.id, b.id, "cites");
    await store.createLink(a.id, b.id, "cites", {});
    expect(meta(a.id, b.id, "cites")).toEqual({ page: 14, by: "ada" });

    // Still one edge.
    expect(linkOps.getLinks(db, a.id, { direction: "outbound" })).toHaveLength(1);
  });

  it("a new link never stores a null key", async () => {
    const a = await store.createNote("a", { path: "A" });
    const b = await store.createNote("b", { path: "B" });
    await store.createLink(a.id, b.id, "cites", { page: 1, gone: null });
    expect(meta(a.id, b.id, "cites")).toEqual({ page: 1 });
  });
});

describe("B9: findPath honours a wall inside the search", () => {
  // A -> Hidden -> B (2 hops) and A -> Visible -> C -> B (3 hops).
  async function graph(withLongPath: boolean) {
    const a = await store.createNote("a", { path: "A" });
    const hidden = await store.createNote("h", { path: "Hidden" });
    const b = await store.createNote("b", { path: "B" });
    await store.createLink(a.id, hidden.id, "next");
    await store.createLink(hidden.id, b.id, "next");
    let visible: { id: string } | null = null;
    let c: { id: string } | null = null;
    if (withLongPath) {
      visible = await store.createNote("v", { path: "Visible" });
      c = await store.createNote("c", { path: "C" });
      await store.createLink(a.id, visible.id, "next");
      await store.createLink(visible.id, c.id, "next");
      await store.createLink(c.id, b.id, "next");
    }
    return { a, hidden, b, visible, c };
  }

  it("goes around a hidden bridge to the longer visible path", async () => {
    const { a, hidden, b, visible, c } = await graph(true);
    // Unwalled: the short way through the hidden note.
    expect(linkOps.findPath(db, a.id, b.id)!.path).toEqual([a.id, hidden.id, b.id]);
    const walled = linkOps.findPath(db, a.id, b.id, { isTraversable: (id) => id !== hidden.id });
    expect(walled?.path).toEqual([a.id, visible!.id, c!.id, b.id]);
  });

  it("returns null when the only way is through the hidden note", async () => {
    const { a, hidden, b } = await graph(false);
    expect(linkOps.findPath(db, a.id, b.id, { isTraversable: (id) => id !== hidden.id })).toBeNull();
  });
});

describe("D7: restoring a version re-syncs its reference-field links", () => {
  it("a restored reference value brings its link back", async () => {
    await store.upsertTagSchema("task", { fields: { project: { type: "reference" } } });
    const proj = await store.createNote("the project", { path: "Projects/Alpha" });
    const task = await store.createNote("do it", { path: "Tasks/One", tags: ["task"], metadata: { project: "Projects/Alpha" } });
    expect(meta(task.id, proj.id, "project")).toBeUndefined();
    expect(linkOps.getLinks(db, task.id, { direction: "outbound" }).map((l) => l.relationship)).toContain("project");

    // Edit the field away: the link goes.
    const edited = await store.updateNote(task.id, { metadata: { project: null } });
    expect(linkOps.getLinks(db, task.id, { direction: "outbound" }).map((l) => l.relationship)).not.toContain("project");

    // Restore the version that held the reference.
    const versions = await store.listNoteVersions(task.id);
    const ix = versions.findIndex((v: any) => v.metadata?.project === "Projects/Alpha");
    expect(ix).toBeGreaterThanOrEqual(0);
    await store.restoreNoteVersion(task.id, versions[ix]!.version_ix ?? ix, { if_updated_at: edited.updatedAt!, skillAuthority: "caller-may-not" });
    const after = await store.getNote(task.id);
    expect(after?.metadata?.project).toBe("Projects/Alpha");
    expect(linkOps.getLinks(db, task.id, { direction: "outbound" }).some((l) => l.relationship === "project" && l.targetId === proj.id)).toBe(true);
  });

  it("a restore to a version without the field removes the field's link", async () => {
    await store.upsertTagSchema("task", { fields: { project: { type: "reference" }, people: { type: "reference", cardinality: "many" } } as any });
    const proj = await store.createNote("the project", { path: "Projects/Alpha" });
    const ada = await store.createNote("Ada", { path: "People/Ada" });
    const task = await store.createNote("do it", { path: "Tasks/One", tags: ["task"] });
    const set = await store.updateNote(task.id, { metadata: { project: "Projects/Alpha", people: ["People/Ada"] } });
    const out = () => linkOps.getLinks(db, task.id, { direction: "outbound" }).map((l) => `${l.relationship}->${l.targetId}`).sort();
    expect(out()).toEqual([`people->${ada.id}`, `project->${proj.id}`].sort());
    const versions = await store.listNoteVersions(task.id);
    const v = versions.find((x: any) => x.metadata?.project === undefined)!;
    await store.restoreNoteVersion(task.id, v.version_ix, { if_updated_at: set.updatedAt!, skillAuthority: "caller-may-not" });
    expect((await store.getNote(task.id))?.metadata?.project).toBeUndefined();
    expect(out()).toEqual([]);
  });

  it("a restore rebuilds a reference link that went missing while the value stayed the same", async () => {
    await store.upsertTagSchema("task", { fields: { project: { type: "reference" } } });
    const proj = await store.createNote("the project", { path: "Projects/Alpha" });
    const task = await store.createNote("do it", { path: "Tasks/One", tags: ["task"], metadata: { project: "Projects/Alpha" } });
    const edited = await store.updateNote(task.id, { content: "do it now" });
    // The link goes out of step with the field (removed by hand; a rename repair or an old import can do the same).
    await store.deleteLink(task.id, proj.id, "project");
    const versions = await store.listNoteVersions(task.id);
    const v = versions.find((x: any) => x.metadata?.project === "Projects/Alpha")!;
    await store.restoreNoteVersion(task.id, v.version_ix, { if_updated_at: edited.updatedAt!, skillAuthority: "caller-may-not" });
    expect((await store.getNote(task.id))?.content).toBe("do it");
    expect(linkOps.getLinks(db, task.id, { direction: "outbound" }).some((l) => l.relationship === "project" && l.targetId === proj.id)).toBe(true);
  });

  it("a restore keeps the metadata on reference links already in step, and drops strays under the field's name", async () => {
    await store.upsertTagSchema("task", { fields: { project: { type: "reference" }, people: { type: "reference", cardinality: "many" } } as any });
    const proj = await store.createNote("the project", { path: "Projects/Alpha" });
    const ada = await store.createNote("Ada", { path: "People/Ada" });
    const bo = await store.createNote("Bo", { path: "People/Bo" });
    const task = await store.createNote("do it", { path: "Tasks/One", tags: ["task"], metadata: { project: "Projects/Alpha", people: ["People/Ada"] } });
    await store.createLink(task.id, proj.id, "project", { since: 2024 });
    await store.createLink(task.id, ada.id, "people", { role: "lead" });
    await store.createLink(task.id, bo.id, "people", { by: "hand" });
    const edited = await store.updateNote(task.id, { content: "do it now" });
    const v = (await store.listNoteVersions(task.id)).at(-1)!; // the oldest: the record before "do it now"
    await store.restoreNoteVersion(task.id, v.version_ix, { if_updated_at: edited.updatedAt!, skillAuthority: "caller-may-not" });
    expect((await store.getNote(task.id))?.content).toBe("do it");
    expect(meta(task.id, proj.id, "project")).toEqual({ since: 2024 });
    expect(meta(task.id, ada.id, "people")).toEqual({ role: "lead" });
    // The field owns its name: a link under it to a record the value doesn't name goes, as on a membership change.
    expect(meta(task.id, bo.id, "people")).toBeUndefined();
    expect(linkOps.getLinks(db, task.id, { direction: "outbound" }).some((l) => l.targetId === bo.id)).toBe(false);
  });

  it("a restore makes a missing reference link only to a record the restoring caller may see", async () => {
    await store.upsertTagSchema("task", { fields: { project: { type: "reference" } } });
    const hidden = await store.createNote("secret", { path: "Projects/Alpha", tags: ["private"] });
    const task = await store.createNote("do it", { path: "Tasks/One", tags: ["task"], metadata: { project: "Projects/Alpha" } });
    await store.deleteLink(task.id, hidden.id, "project");
    const edited = await store.updateNote(task.id, { content: "do it now" });
    const v = (await store.listNoteVersions(task.id)).at(-1)!; // the oldest: the record before "do it now"
    await store.restoreNoteVersion(task.id, v.version_ix, { if_updated_at: edited.updatedAt!, skillAuthority: "caller-may-not", linkVisible: (id: string) => id !== hidden.id });
    expect((await store.getNote(task.id))?.content).toBe("do it");
    expect(linkOps.getLinks(db, task.id, { direction: "outbound" }).some((l) => l.targetId === hidden.id)).toBe(false);
  });

  it("a restore puts right a single-value reference link that points at the wrong record", async () => {
    await store.upsertTagSchema("task", { fields: { project: { type: "reference" } } });
    const alpha = await store.createNote("a", { path: "Projects/Alpha" });
    const beta = await store.createNote("b", { path: "Projects/Beta" });
    const task = await store.createNote("do it", { path: "Tasks/One", tags: ["task"], metadata: { project: "Projects/Alpha" } });
    await store.deleteLink(task.id, alpha.id, "project");
    await store.createLink(task.id, beta.id, "project");
    const edited = await store.updateNote(task.id, { content: "do it now" });
    const v = (await store.listNoteVersions(task.id)).at(-1)!; // the oldest: the record before "do it now"
    await store.restoreNoteVersion(task.id, v.version_ix, { if_updated_at: edited.updatedAt!, skillAuthority: "caller-may-not" });
    expect((await store.getNote(task.id))?.content).toBe("do it");
    // A single value links to the one record it names.
    const targets = linkOps.getLinks(db, task.id, { direction: "outbound" }).filter((l) => l.relationship === "project").map((l) => l.targetId);
    expect(targets).toEqual([alpha.id]);
  });

  it("a scoped restore whose value names a hidden record neither links nor queues it", async () => {
    await store.upsertTagSchema("task", { fields: { project: { type: "reference" }, people: { type: "reference", cardinality: "many" } } as any });
    const hidden = await store.createNote("secret", { path: "Projects/Alpha", tags: ["private"] });
    const visible = await store.createNote("open", { path: "Projects/Open" });
    const task = await store.createNote("do it", { path: "Tasks/One", tags: ["task"], metadata: { project: "Projects/Alpha", people: ["Projects/Alpha"] } });
    await store.deleteLink(task.id, hidden.id, "project");
    await store.deleteLink(task.id, hidden.id, "people");
    await store.createLink(task.id, visible.id, "project", { by: "hand" });
    const edited = await store.updateNote(task.id, { content: "do it now" });
    const v = (await store.listNoteVersions(task.id)).at(-1)!;
    await store.restoreNoteVersion(task.id, v.version_ix, { if_updated_at: edited.updatedAt!, skillAuthority: "caller-may-not", linkVisible: (id: string) => id !== hidden.id });
    expect((await store.getNote(task.id))?.content).toBe("do it");
    expect(linkOps.getLinks(db, task.id, { direction: "outbound" }).some((l) => l.targetId === visible.id)).toBe(false); // a visible stray goes
    expect(linkOps.getLinks(db, task.id, { direction: "outbound" }).some((l) => l.targetId === hidden.id)).toBe(false);
    expect(queuedFor(task.id)).toEqual([]);
  });

  it("a restore queues again a forward reference whose queue row was lost", async () => {
    await store.upsertTagSchema("task", { fields: { project: { type: "reference" } } });
    const task = await store.createNote("do it", { path: "Tasks/One", tags: ["task"], metadata: { project: "Projects/Future" } });
    expect(queuedFor(task.id)).toEqual(["Projects/Future"]);
    db.prepare("DELETE FROM unresolved_wikilinks WHERE source_id = ?").run(task.id);
    const edited = await store.updateNote(task.id, { content: "do it now" });
    const v = (await store.listNoteVersions(task.id)).at(-1)!;
    await store.restoreNoteVersion(task.id, v.version_ix, { if_updated_at: edited.updatedAt!, skillAuthority: "caller-may-not" });
    expect(queuedFor(task.id)).toEqual(["Projects/Future"]);
    const future = await store.createNote("later", { path: "Projects/Future" });
    expect(meta(task.id, future.id, "project")).toBeUndefined();
    expect(linkOps.getLinks(db, task.id, { direction: "outbound" }).some((l) => l.relationship === "project" && l.targetId === future.id)).toBe(true);
  });

  it("a scoped restore leaves a link to a record the caller can't see", async () => {
    await store.upsertTagSchema("task", { fields: { project: { type: "reference" }, people: { type: "reference", cardinality: "many" } } as any });
    const open = await store.createNote("open", { path: "Projects/Open" });
    const hidden = await store.createNote("secret", { path: "Projects/Secret", tags: ["private"] });
    const task = await store.createNote("do it", { path: "Tasks/One", tags: ["task"], metadata: { project: "Projects/Open", people: ["Projects/Open"] } });
    await store.createLink(task.id, hidden.id, "project", { by: "owner" });
    await store.createLink(task.id, hidden.id, "people", { by: "owner" });
    const edited = await store.updateNote(task.id, { content: "do it now" });
    const v = (await store.listNoteVersions(task.id)).at(-1)!;
    await store.restoreNoteVersion(task.id, v.version_ix, { if_updated_at: edited.updatedAt!, skillAuthority: "caller-may-not", linkVisible: (id: string) => id !== hidden.id });
    expect((await store.getNote(task.id))?.content).toBe("do it");
    expect(meta(task.id, hidden.id, "project")).toEqual({ by: "owner" });
    expect(meta(task.id, hidden.id, "people")).toEqual({ by: "owner" });
    expect(linkOps.getLinks(db, task.id, { direction: "outbound" }).some((l) => l.relationship === "project" && l.targetId === open.id)).toBe(true);
  });

  it("a restore clears a stale link under a value that names no record, and stale queue rows under one that does", async () => {
    await store.upsertTagSchema("task", { fields: { owner: { type: "reference" }, lead: { type: "reference" } } });
    const b = await store.createNote("b", { path: "People/B" });
    const ada = await store.createNote("Ada", { path: "People/Ada" });
    const task = await store.createNote("do it", { path: "Tasks/One", tags: ["task"], metadata: { owner: "People/Gone", lead: "People/Ada" } });
    await store.createLink(task.id, b.id, "owner"); // out of step: the value names no record
    db.prepare("INSERT OR IGNORE INTO unresolved_wikilinks (source_id, target_path, relationship) VALUES (?, ?, ?)").run(task.id, "People/Old", "lead");
    const edited = await store.updateNote(task.id, { content: "do it now" });
    const v = (await store.listNoteVersions(task.id)).at(-1)!;
    await store.restoreNoteVersion(task.id, v.version_ix, { if_updated_at: edited.updatedAt!, skillAuthority: "caller-may-not" });
    expect((await store.getNote(task.id))?.content).toBe("do it");
    const out = linkOps.getLinks(db, task.id, { direction: "outbound" }).map((l) => `${l.relationship}->${l.targetId}`);
    expect(out).toEqual([`lead->${ada.id}`]);
    expect(queuedFor(task.id)).toEqual(["People/Gone"]);
  });

  it("a scoped restore keeps an in-step link whose value is ambiguous only beyond the caller's scope", async () => {
    await store.upsertTagSchema("task", { fields: { project: { type: "reference" } } });
    const seen = await store.createNote("# Alpha\nopen", { path: "Projects/A1" });
    await store.createNote("# Alpha\nsecret", { path: "Projects/A2", tags: ["private"] });
    const a2 = (await store.getNoteByPath("Projects/A2"))!;
    const task = await store.createNote("do it", { path: "Tasks/One", tags: ["task"], metadata: { project: "Alpha" } });
    await store.createLink(task.id, seen.id, "project", { since: 2024 });
    const edited = await store.updateNote(task.id, { content: "do it now" });
    const v = (await store.listNoteVersions(task.id)).at(-1)!;
    await store.restoreNoteVersion(task.id, v.version_ix, { if_updated_at: edited.updatedAt!, skillAuthority: "caller-may-not", linkVisible: (id: string) => id !== a2.id });
    expect((await store.getNote(task.id))?.content).toBe("do it");
    expect(meta(task.id, seen.id, "project")).toEqual({ since: 2024 });
  });

  it("a restore clears a stray link under a field that is empty on both sides", async () => {
    await store.upsertTagSchema("task", { fields: { project: { type: "reference" } } });
    const x = await store.createNote("x", { path: "Projects/X" });
    const task = await store.createNote("do it", { path: "Tasks/One", tags: ["task"] });
    await store.createLink(task.id, x.id, "project");
    const edited = await store.updateNote(task.id, { content: "do it now" });
    const v = (await store.listNoteVersions(task.id)).at(-1)!;
    await store.restoreNoteVersion(task.id, v.version_ix, { if_updated_at: edited.updatedAt!, skillAuthority: "caller-may-not" });
    expect((await store.getNote(task.id))?.content).toBe("do it");
    expect(linkOps.getLinks(db, task.id, { direction: "outbound" })).toEqual([]);
  });

  it("a scoped restore whose value names a hidden record still drops a visible stray", async () => {
    await store.upsertTagSchema("task", { fields: { project: { type: "reference" } } });
    const hidden = await store.createNote("secret", { path: "Projects/Alpha", tags: ["private"] });
    const v1 = await store.createNote("open", { path: "Projects/Open" });
    const task = await store.createNote("do it", { path: "Tasks/One", tags: ["task"], metadata: { project: "Projects/Alpha" } });
    await store.createLink(task.id, v1.id, "project");
    const edited = await store.updateNote(task.id, { content: "do it now" });
    const v = (await store.listNoteVersions(task.id)).at(-1)!;
    await store.restoreNoteVersion(task.id, v.version_ix, { if_updated_at: edited.updatedAt!, skillAuthority: "caller-may-not", linkVisible: (id: string) => id !== hidden.id });
    expect((await store.getNote(task.id))?.content).toBe("do it");
    const out = linkOps.getLinks(db, task.id, { direction: "outbound" });
    expect(out.some((l) => l.targetId === v1.id)).toBe(false);
    expect(out.some((l) => l.targetId === hidden.id)).toBe(true); // made by the unscoped create; the scoped restore leaves it
  });
});
