// mcp/last-part: a record can be named by the last part of its path. The vault's brief says records live at
// `Folder/Title`, so an AI calls `Sources/Night Transfers` "Night Transfers" and asks for it by that name. T-476
// gptsim: GPT (Codex CLI) and Claude both sent `query-records {id: "<that name>"}` and got not_found, because a bare
// name matched only an H1 heading in the body. Exactly one record ending that way is found, on reads and writes;
// two or more stay not found (never a guess); an exact path and an H1 title still come first.
// MCP only: REST keeps id, path and H1 title. Red before packages/vault/core/src/mcp.ts byBasename (T-476 gptsim).
import { describe, expect, test } from "bun:test";
import { mcp, pass, runId, services } from "../lib.ts";

async function writer() {
  const s = services();
  return mcp(`${s.vaultViaHub}/mcp`, await pass({ level: "write" }));
}
const one = (r: any) => (Array.isArray(r) ? r[0] : r);
const refusal = async (p: Promise<unknown>) => { try { return { ok: await p }; } catch (e: any) { return { error_type: e?.error_type ?? e?.data?.error_type ?? String(e?.message ?? e) }; } };

describe("mcp/last-part", () => {
  test("query-records and update-record find a record by the last part of its path", async () => {
    const c = await writer();
    const name = `Night Transfers ${runId("n")}`;
    const path = `Literature Review/Sources/${name}`;
    await c.call("create-record", { path, body: "Read the abstract." });
    expect(one(await c.call("query-records", { id: name })).path).toBe(path);
    expect(one(await c.call("query-records", { id: name.toLowerCase() })).path).toBe(path);
    await c.call("update-record", { id: name, body: "Read it all.", force: true });
    expect(one(await c.call("query-records", { id: path, include_body: true })).body).toBe("Read it all.");
  });

  test("two records ending the same way: not found, never a guess", async () => {
    const c = await writer();
    const name = `Notes ${runId("d")}`;
    await c.call("create-record", { path: `Clients/Priya/${name}`, body: "A" });
    await c.call("create-record", { path: `Clients/Marcus/${name}`, body: "B" });
    const r: any = await refusal(c.call("query-records", { id: name }));
    expect(JSON.stringify(r)).toContain("not_found");
  });

  test("an H1 title still comes before another record's last path part", async () => {
    const c = await writer();
    const name = `Kiosk ${runId("h")}`;
    const titled = await c.call("create-record", { path: `Inbox/${runId("x")}`, body: `# ${name}\n\nThe titled one.` });
    await c.call("create-record", { path: `Sources/${name}`, body: "Other." });
    expect(one(await c.call("query-records", { id: name })).id).toBe(titled.id);
  });

  test("a ref with a slash, or an upsert, never lands on a record that only ends that way", async () => {
    const c = await writer();
    const day = runId("meeting");
    const kept = `Archive/Inbox/${day}`;
    await c.call("create-record", { path: kept, body: "old" });
    expect(JSON.stringify(await refusal(c.call("query-records", { id: `Inbox/${day}` })))).toContain("not_found");
    const name = `Notes ${runId("u")}`;
    await c.call("create-record", { path: `Clients/Priya/${name}`, body: "Priya's" });
    await c.call("update-note", { notes: [{ id: name, content: "new", force: true, if_missing: "create" }] });
    expect(one(await c.call("query-records", { id: `Clients/Priya/${name}`, include_body: true })).body).toBe("Priya's");
    expect(one(await c.call("query-records", { id: name, include_body: true })).body).toBe("new");
  });
});

