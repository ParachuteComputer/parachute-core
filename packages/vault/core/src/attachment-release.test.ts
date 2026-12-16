// T-684 Phase 0: a record's attachment files are released to the door when no attachment row references them any
// more (0.2), and attachment rows are found by path through an index (0.5). The door's release seam is the one
// thing faked here: core never touches files, so the test records what it was asked to release.
import { describe, it, expect, beforeEach } from "bun:test";
import { Database } from "bun:sqlite";
import { SqliteStore } from "./store.js";
import { initSchema, unnumberedStepsDone } from "./schema.js";

const OWNER = { skillAuthority: "caller-may" as const };

describe("attachment files released after a delete (T-684 0.2)", () => {
  let store: SqliteStore;
  let released: string[];
  beforeEach(() => {
    released = [];
    store = new SqliteStore(new Database(":memory:"), { releaseAttachmentFile: (p) => released.push(p) });
  });

  it("a record's delete releases its files once the delete commits", async () => {
    const n = await store.createNote("made up", { path: "rel/one" });
    await store.addAttachment(n.id, "2026-12-01/a.png", "image/png", undefined, OWNER);
    await store.addAttachment(n.id, "2026-12-01/b.txt", "text/plain", undefined, OWNER);
    await store.deleteNote(n.id, OWNER);
    expect(released.sort()).toEqual(["2026-12-01/a.png", "2026-12-01/b.txt"]);
  });

  it("a file another record still attaches is kept, and released with the last one", async () => {
    const a = await store.createNote("made up", { path: "rel/a" });
    const b = await store.createNote("made up", { path: "rel/b" });
    await store.addAttachment(a.id, "2026-12-01/shared.png", "image/png", undefined, OWNER);
    await store.addAttachment(b.id, "2026-12-01/shared.png", "image/png", undefined, OWNER);
    await store.deleteNote(a.id, OWNER);
    expect(released).toEqual([]);
    await store.deleteNote(b.id, OWNER);
    expect(released).toEqual(["2026-12-01/shared.png"]);
  });

  it("erasing a record (forget) releases its files too", async () => {
    const n = await store.createNote("made up", { path: "rel/forget" });
    await store.addAttachment(n.id, "2026-12-01/f.png", "image/png", undefined, OWNER);
    await store.forgetNote(n.id, OWNER);
    expect(released).toEqual(["2026-12-01/f.png"]);
  });

  it("a delete that rolls back releases nothing", async () => {
    const n = await store.createNote("made up", { path: "rel/rollback" });
    await store.addAttachment(n.id, "2026-12-01/r.png", "image/png", undefined, OWNER);
    expect(() =>
      store.transaction(() => {
        void store.deleteNote(n.id, OWNER);
        throw new Error("made-up failure after the delete");
      }),
    ).toThrow("made-up failure");
    expect(released).toEqual([]);
    expect((await store.getAttachments(n.id)).length).toBe(1);
  });

  it("inside a transaction the release waits for the commit", async () => {
    const n = await store.createNote("made up", { path: "rel/txn" });
    await store.addAttachment(n.id, "2026-12-01/t.png", "image/png", undefined, OWNER);
    store.transaction(() => {
      void store.deleteNote(n.id, OWNER);
      expect(released).toEqual([]);
    });
    expect(released).toEqual(["2026-12-01/t.png"]);
  });

  it("a blow-away import's delete keeps the files (keepAttachmentFiles)", async () => {
    const n = await store.createNote("made up", { path: "rel/keep" });
    await store.addAttachment(n.id, "2026-12-01/k.png", "image/png", undefined, OWNER);
    await store.deleteNote(n.id, { ...OWNER, keepAttachmentFiles: true });
    expect(released).toEqual([]);
  });

  it("removing one attachment releases its file when it was the last row", async () => {
    const a = await store.createNote("made up", { path: "rel/att-a" });
    const b = await store.createNote("made up", { path: "rel/att-b" });
    const attA = await store.addAttachment(a.id, "2026-12-01/s.png", "image/png", undefined, OWNER);
    const attB = await store.addAttachment(b.id, "2026-12-01/s.png", "image/png", undefined, OWNER);
    await store.deleteAttachment(a.id, attA.id, OWNER);
    expect(released).toEqual([]);
    await store.deleteAttachment(b.id, attB.id, OWNER);
    expect(released).toEqual(["2026-12-01/s.png"]);
  });

  it("a row whose file audio retention let go (file_released) doesn't hold the file", async () => {
    const a = await store.createNote("made up", { path: "rel/retained" });
    const b = await store.createNote("made up", { path: "rel/sharer" });
    await store.addAttachment(a.id, "2026-12-01/v.webm", "audio/webm", { transcribe_status: "done", file_released: true }, OWNER);
    await store.addAttachment(b.id, "2026-12-01/v.webm", "audio/webm", undefined, OWNER);
    await store.deleteNote(b.id, OWNER);
    expect(released).toEqual(["2026-12-01/v.webm"]);
    expect((await store.getAttachments(a.id)).length).toBe(1);
  });

  it("a row with metadata that isn't JSON still counts as holding its file", async () => {
    const a = await store.createNote("made up", { path: "rel/badjson-a" });
    const b = await store.createNote("made up", { path: "rel/badjson-b" });
    await store.addAttachment(a.id, "2026-12-01/j.png", "image/png", undefined, OWNER);
    const attB = await store.addAttachment(b.id, "2026-12-01/j.png", "image/png", undefined, OWNER);
    store.db.prepare("UPDATE attachments SET metadata = 'not json' WHERE id = ?").run(attB.id);
    await store.deleteNote(a.id, OWNER);
    expect(released).toEqual([]);
  });

  it("a release that throws doesn't undo the delete", async () => {
    const throwing = new SqliteStore(new Database(":memory:"), {
      releaseAttachmentFile: () => {
        throw new Error("made-up disk error");
      },
    });
    const n = await throwing.createNote("made up", { path: "rel/throws" });
    await throwing.addAttachment(n.id, "2026-12-01/x.png", "image/png", undefined, OWNER);
    await throwing.deleteNote(n.id, OWNER);
    expect(await throwing.getNote(n.id)).toBeNull();
  });
});

describe("attachment rows by path use an index (T-684 0.5)", () => {
  it("a new vault has idx_attachments_path, and the lookup uses it", () => {
    const db = new Database(":memory:");
    initSchema(db);
    const idx = db.query("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_attachments_path'").get();
    expect(idx).toEqual({ name: "idx_attachments_path" });
    const plan = (db.query("EXPLAIN QUERY PLAN SELECT * FROM attachments WHERE path = ? ORDER BY created_at").all("x") as { detail: string }[])
      .map((r) => r.detail)
      .join(" | ");
    expect(plan).toContain("idx_attachments_path");
  });

  it("a vault an older engine of this version opened last gets the index on the next open", () => {
    const db = new Database(":memory:");
    initSchema(db);
    db.exec("DROP INDEX idx_attachments_path");
    expect(unnumberedStepsDone(db)).toBe(false);
    initSchema(db);
    expect(unnumberedStepsDone(db)).toBe(true);
    expect(db.query("SELECT 1 AS ok FROM sqlite_master WHERE name = 'idx_attachments_path'").get()).toEqual({ ok: 1 });
  });
});
