// mcp/search-stem: a zero-result search's "did you mean" never offers a word's stem in place of a word the vault
// carries. The index holds porter stems ("tuesdai" for "Tuesday"); the typo check looked words up raw, so T-476
// gptsim's GPT, searching "calendar events Tuesday afternoon" in a vault whose week note says Tuesday, was told
// 'did you mean "calendar events tuesdai afternoon"?'. A real typo still gets the word back ("Tuesdya" → tuesday).
// Red before packages/vault/core/src/query-warnings.ts indexedStmt (T-476 gptsim); green after.
import { describe, expect, test } from "bun:test";
import { mcp, pass, runId, services } from "../lib.ts";

describe("mcp/search-stem", () => {
  test("a word the vault carries isn't 'corrected' to its stem; a typo of it gets the word", async () => {
    const s = services();
    const c = await mcp(`${s.vaultViaHub}/mcp`, await pass({ level: "write" }));
    const tag = runId("wk").replace(/-/g, "");
    await c.call("create-record", { path: `Family/Week ${tag}`, body: `Week ${tag}\n\nTuesday: Lio dentist at 8:20.` });
    const miss = await c.call("query-records", { search: "calendarzz events Tuesday afternoon" });
    const said = JSON.stringify(miss?.warnings ?? []);
    expect(said).not.toContain("tuesdai");
    const typo = await c.call("query-records", { search: "Tuesdya" });
    expect(JSON.stringify(typo?.warnings ?? [])).toContain('"did_you_mean":"tuesday"');
    await c.close();
  });
});
