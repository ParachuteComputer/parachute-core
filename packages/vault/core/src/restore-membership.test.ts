/**
 * T-797 M3: a deleted record's delete version keeps its types and plain tags (one `via: "membership"` entry in the
 * version's `links` list, no schema change), and a restore gives them back. Made-up data.
 */
import { afterEach, beforeEach, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { BunSqliteStore } from "./store.js";
import { deletedMembership } from "./wikilinks.js";
import { SKILL_TYPE } from "./skills.js";

let db: Database;
let store: BunSqliteStore;
const own = { skillAuthority: "caller-may" as const };
beforeEach(() => {
  db = new Database(":memory:");
  store = new BunSqliteStore(db);
});
afterEach(() => db.close());

const tombs = (id: string) =>
  (db.prepare("SELECT version_ix FROM note_versions WHERE note_id = ? AND op = 'delete' ORDER BY version_ix").all(id) as { version_ix: number }[]).map((r) => r.version_ix);

it("a delete keeps the record's types and plain tags, and a restore gives them back", async () => {
  await store.upsertTagRecord("client", { kind: "type", fields: { focus: { type: "string" } } });
  const n = await store.createNote("made up", { path: "Clients/Alex", types: ["client"], tags: ["cohort"], metadata: { focus: "x" }, ...own });
  await store.deleteNote(n.id);
  expect(deletedMembership(db, n.id)).toEqual({ types: ["client"], tags: ["cohort"] });
  const back = await store.restoreNoteVersion(n.id, tombs(n.id)[0]!, own);
  expect(back.types).toEqual(["client"]);
  expect(back.tags).toContain("cohort");
});

it("a delete that captures no version leaves an older delete's saved links and membership as they were", async () => {
  await store.upsertTagRecord("client", { kind: "type" });
  const n = await store.createNote("made up", { path: "Clients/Sam", types: ["client"], ...own });
  await store.deleteNote(n.id);
  const first = tombs(n.id)[0]!;
  await store.restoreNoteVersion(n.id, first, own);
  await store.untagNote(n.id, ["client"]);
  // The same vault opened with history off: this delete captures nothing.
  const noHistory = new BunSqliteStore(db, { history: { enabled: false } });
  await noHistory.deleteNote(n.id);
  expect(tombs(n.id)).toEqual([first]);
  expect(deletedMembership(db, n.id, first)).toEqual({ types: ["client"], tags: [] });
});

it("a key that may not write skills gets a deleted skill back as a plain record, not a refusal", async () => {
  const n = await store.createNote("do the thing", { path: "Skills/thing", types: [SKILL_TYPE], metadata: { description: "made up" }, ...own });
  await store.deleteNote(n.id, own);
  const back = await store.restoreNoteVersion(n.id, tombs(n.id)[0]!, { skillAuthority: "caller-may-not" });
  expect(back.types ?? []).not.toContain(SKILL_TYPE);
  expect(back.content).toBe("do the thing");
});

it("a built-in type whose rules the old record breaks stays off; the record's other types come back", async () => {
  await store.upsertTagRecord("client", { kind: "type" });
  const n = await store.createNote("made up", { path: "Clients/Robin", types: ["client"], ...own });
  await store.deleteNote(n.id, own);
  // As if the delete had kept a built-in type too: parachute/approval needs fields this record lacks, and carries no
  // other type, so it can't come back; `client` can.
  const back = await store.restoreNoteVersion(n.id, tombs(n.id)[0]!, { ...own, membership: { types: ["parachute/approval", "client"], tags: [] } });
  expect(back.types).toEqual(["client"]);
});
