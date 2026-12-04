// T-476 gptsim: a record named by the last part of its path. The vault's brief says records live at `Folder/Title`, so
// GPT and Claude both asked for `id: "Night Transfers"` meaning `Literature Review/Sources/Night Transfers`, and got
// not_found unless the body opened with `# Night Transfers`. The last fallback now finds exactly one such record.
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { BunSqliteStore } from "./store.ts";
import { generateMcpTools, resolveNote, resolveVisibleNote } from "./mcp.ts";
import { shapeRecordSurface } from "./mcp-surface.ts";

function vault() {
  const store = new BunSqliteStore(new Database(":memory:"));
  const tools = shapeRecordSurface(generateMcpTools(store), { db: store.db, vaultName: "v" });
  const call = async (name: string, params: Record<string, unknown>): Promise<any> => {
    try { return await tools.find((t) => t.name === name)!.execute(params); } catch (e) { return { error_type: (e as any).error_type ?? "thrown", message: (e as Error).message }; }
  };
  return { store, call };
}

describe("id names a record by the last part of its path", () => {
  test("query-records finds it when id, path and H1 title all miss, in any case", async () => {
    const v = vault();
    await v.call("create-record", { path: "Literature Review/Sources/Night Transfers", body: "Read the abstract." });
    expect((await v.call("query-records", { id: "Night Transfers" })).path).toBe("Literature Review/Sources/Night Transfers");
    expect((await v.call("query-records", { id: "night transfers" })).path).toBe("Literature Review/Sources/Night Transfers");
  });

  test("two records ending that way: still not found, never a guess", async () => {
    const v = vault();
    await v.call("create-record", { path: "Clients/Priya/Notes", body: "A" });
    await v.call("create-record", { path: "Clients/Marcus/Notes", body: "B" });
    expect((await v.call("query-records", { id: "Notes" })).error_type).toBe("not_found");
  });

  test("an H1 title and an exact path still come first", async () => {
    const v = vault();
    const titled = await v.call("create-record", { path: "Inbox/2026-12-03-x", body: "# Night Transfers\n\nThe titled one." });
    await v.call("create-record", { path: "Sources/Night Transfers", body: "Other." });
    expect((await v.call("query-records", { id: "Night Transfers" })).id).toBe(titled.id);
    const exact = await v.call("create-record", { path: "Orders", body: "top-level" });
    await v.call("create-record", { path: "Archive/Orders", body: "nested" });
    expect((await v.call("query-records", { id: "Orders" })).id).toBe(exact.id);
  });

  test("update-record and delete-record reach it the same way", async () => {
    const v = vault();
    await v.call("create-record", { path: "Orders/Tess R", body: "Old." });
    await v.call("update-record", { id: "Tess R", body: "New.", force: true });
    expect((await v.call("query-records", { id: "Orders/Tess R" })).body).toBe("New.");
    await v.call("delete-record", { id: "Tess R" });
    expect((await v.call("query-records", { id: "Orders/Tess R" })).error_type).toBe("not_found");
  });

  test("a ref with a slash is a path: a record that only ends that way is not it", async () => {
    const v = vault();
    await v.call("create-record", { path: "Archive/Inbox/2026-05-13-meeting", body: "old" });
    expect((await v.call("query-records", { id: "Inbox/2026-05-13-meeting" })).error_type).toBe("not_found");
  });

  test("an upsert (if_missing: create) makes the path it names, never overwrites a record ending that way", async () => {
    const v = vault();
    await v.call("create-record", { path: "Clients/Priya/Notes", body: "Priya's" });
    await v.call("update-note", { notes: [{ id: "Notes", content: "new", force: true, if_missing: "create" }] });
    expect((await v.call("query-records", { id: "Clients/Priya/Notes", include_body: true })).body).toBe("Priya's");
    expect((await v.call("query-records", { id: "Notes", include_body: true })).body).toBe("new"); // the exact path now
  });

  test("an ambiguous H1 title stays not found, scoped or not, even when one path ends with it", async () => {
    const v = vault();
    await v.call("create-record", { path: "A/x", body: "# Plan\n\none" });
    await v.call("create-record", { path: "B/y", body: "# Plan\n\ntwo" });
    await v.call("create-record", { path: "Z/Plan", body: "three" });
    expect(resolveNote(v.store.db, "Plan")).toBeNull();
    expect(resolveVisibleNote(v.store.db, "Plan", () => true, { lastPart: true })).toBeNull();
  });

  test("scoped: a hidden record neither blocks nor answers; REST's default (no lastPart) never uses the last part", async () => {
    const v = vault();
    await v.call("create-record", { path: "X/Notes", body: "hidden" });
    await v.call("create-record", { path: "Y/Notes", body: "seen" });
    const seen = (n: { path?: string | null }) => !String(n.path).startsWith("X/");
    expect(resolveVisibleNote(v.store.db, "Notes", seen, { lastPart: true })?.path).toBe("Y/Notes");
    expect(resolveVisibleNote(v.store.db, "Notes", () => false, { lastPart: true })).toBeNull();
    expect(resolveVisibleNote(v.store.db, "Notes", seen)).toBeNull();
  });
});
