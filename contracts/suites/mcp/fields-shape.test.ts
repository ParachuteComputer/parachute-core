// A record's fields are an object, also when a client sends its JSON text (T-476; packages/vault/docs/contracts/
// fields-are-an-object.md). At Agent Building Night (12-01) Claude kept a task's status, due and priority as fields
// and "they came through as plain text and Parachute couldn't read them": the JSON text was stored as the fields, a
// new type declared none, a declared type crashed, and an update spread the text into one field per character.
import { describe, expect, test } from "bun:test";
import { mcp, pass, runId, services } from "../lib.ts";

async function writer() {
  return mcp(`${services().vaultViaHub}/mcp`, await pass({ level: "write" }));
}
const asText = (o: unknown) => JSON.stringify(o);

describe("mcp/fields-shape: fields sent as JSON text are read as fields", () => {
  test("a new type from JSON-text fields declares them, and its records filter and sort by them", async () => {
    const c = await writer();
    const task = runId("task");
    const dir = runId("Tasks");
    const a = await c.call("create-record", { path: `${dir}/Book the venue`, types: [task], fields: asText({ status: "open", due: "2026-12-05", priority: "high" }) });
    expect(a.fields).toEqual({ status: "open", due: "2026-12-05", priority: "high" });
    const t = await c.call("list-types", { name: task });
    expect(Object.keys(t.fields ?? {}).sort()).toEqual(["due", "priority", "status"]);
    // the type now has fields: a second record's JSON text is validated as fields, not crashed on
    await c.call("create-record", { path: `${dir}/Send the draft`, types: [task], fields: asText({ status: "open", due: "2026-12-03", priority: "medium" }) });
    await c.call("create-record", { records: [{ path: `${dir}/Renew the domain`, types: [task], fields: asText({ status: "done", due: "2026-12-15", priority: "low" }) }] });
    const open = await c.call("query-records", { type: task, fields: { status: "open" }, order_by: "due", sort: "asc" });
    const rows = Array.isArray(open) ? open : open.records;
    expect(rows.map((r: { path: string }) => r.path)).toEqual([`${dir}/Send the draft`, `${dir}/Book the venue`]);
    // the batch item's fields were stored as fields too
    const done = await c.call("query-records", { path: `${dir}/Renew the domain` });
    expect((Array.isArray(done) ? done[0] : done).fields).toEqual({ status: "done", due: "2026-12-15", priority: "low" });
    // a filter sent as JSON text filters like an object (it used to match nothing)
    const viaText = await c.call("query-records", { type: task, fields: asText({ status: "open" }) });
    expect((Array.isArray(viaText) ? viaText : viaText.records).length).toBe(2);
    await c.close();
  });

  test("update-record merges JSON-text fields like an object, one record or a batch", async () => {
    const c = await writer();
    const p = runId("Tasks/t");
    const r = await c.call("create-record", { path: p, fields: { status: "open", priority: "high" } });
    const u = await c.call("update-record", { id: r.id, force: true, fields: asText({ status: "done" }) });
    expect(u.fields).toEqual({ status: "done", priority: "high" });
    // null is nothing to set (it used to crash the update)
    expect((await c.call("update-record", { id: r.id, force: true, fields: null, append: "x" })).fields).toEqual({ status: "done", priority: "high" });
    await c.call("update-record", { records: [{ id: r.id, force: true, fields: asText({ priority: "low" }) }] });
    const row = await c.call("query-records", { id: r.id });
    expect(row.fields).toEqual({ status: "done", priority: "low" });
    await c.close();
  });

  test("any other shape is refused before a write, naming fields", async () => {
    const c = await writer();
    for (const fields of ["status: open", "[1]", "5", 5, [1], true]) {
      const p = runId("Tasks/no");
      const refusal = await c.call("create-record", { path: p, fields }).then(() => null, (e: { refusal?: Record<string, unknown> }) => e.refusal);
      expect(refusal).toMatchObject({ error_type: "invalid_query", field: "fields" });
      expect(await c.call("query-records", { path: p })).toEqual([]);
    }
    const r = await c.call("create-record", { path: runId("Tasks/keep"), fields: { status: "open" } });
    const refusal = await c.call("update-record", { id: r.id, force: true, fields: "done" }).then(() => null, (e: { refusal?: Record<string, unknown> }) => e.refusal);
    expect(refusal).toMatchObject({ error_type: "invalid_query", field: "fields" });
    // in a batch, the refusal names the item and nothing in the batch is written
    const q = runId("Tasks/batch");
    const inBatch = await c.call("create-record", { records: [{ path: q, fields: { status: "open" } }, { path: runId("Tasks/b2"), fields: "open" }] }).then(() => null, (e: { refusal?: Record<string, unknown> }) => e.refusal);
    expect(inBatch).toMatchObject({ error_type: "invalid_query", field: "fields", index: 1 });
    expect(await c.call("query-records", { path: q })).toEqual([]);
    const row = await c.call("query-records", { id: r.id });
    expect(row.fields).toEqual({ status: "open" });
    await c.close();
  });
});
