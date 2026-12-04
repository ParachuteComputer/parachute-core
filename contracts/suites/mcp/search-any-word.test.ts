// mcp/search-any-word: a plain search of several words that no record holds all of answers with the records holding
// some of them, best first, and says so (`search_any_word`). T-476 gptsim: GPT searched "calendar events Tuesday
// afternoon" in a vault whose week note says "Tuesday 2pm dentist", got 0 results and told the person nothing was
// planned. A search some record holds every word of is unchanged (no warning), "advanced" is unchanged, the partial
// answer never reaches past a pass's tags or the call's own filters, and when not even one word matches, the
// "did you mean" still comes.
// Red before packages/vault/core/src/mcp.ts's any-word fallback (T-476 gptsim); green after.
import { describe, expect, test } from "bun:test";
import { mcp, pass, runId, services } from "../lib.ts";

const list = (r: any): any[] => (Array.isArray(r) ? r : (r?.records ?? r?.notes ?? []));
const codes = (r: any): string[] => (Array.isArray(r) ? [] : (r?.warnings ?? []).map((w: any) => w.code));

describe("mcp/search-any-word", () => {
  test("no record holds every word: the records holding some, with a warning; all words held: unchanged", async () => {
    const s = services();
    const c = await mcp(`${s.vaultViaHub}/mcp`, await pass({ level: "write" }));
    const w = runId("aw").replace(/-/g, "");
    const week = `Family/Week ${w}`;
    const other = `Family/Errands ${w}`;
    await c.call("create-record", { path: week, body: `Week ${w}\n\nTuesday 2pm dentist ${w}.` });
    await c.call("create-record", { path: other, body: `Errands ${w}: groceries.` });

    // One absent word ("afternoon"): before the fix, 0 results.
    const partial = await c.call("query-records", { search: `calendar events Tuesday afternoon dentist ${w}` });
    const paths = list(partial).map((x: any) => x.path);
    expect(paths).toContain(week);
    expect(paths.indexOf(week)).toBeLessThan(paths.indexOf(other) === -1 ? Infinity : paths.indexOf(other)); // more words first
    expect(codes(partial)).toContain("search_any_word");
    expect(codes(partial)).not.toContain("search_did_you_mean");

    // Every word held by one record: exact matches only, no warning.
    const exact = await c.call("query-records", { search: `Tuesday dentist ${w}` });
    expect(list(exact).map((x: any) => x.path)).toEqual([week]);
    expect(codes(exact)).not.toContain("search_any_word");

    // "advanced" is raw FTS5 (implicit AND): no fallback.
    const adv = await c.call("query-records", { search: `afternoon ${w}`, search_mode: "advanced" });
    expect(list(adv)).toEqual([]);
    expect(codes(adv)).not.toContain("search_any_word");

    // Not one word held anywhere: still empty, and the typo hint still comes.
    const none = await c.call("query-records", { search: `Tuesdya qqzx${w}` });
    expect(list(none)).toEqual([]);
    expect(codes(none)).not.toContain("search_any_word");
    expect(JSON.stringify(none?.warnings ?? [])).toContain("search_did_you_mean");
    await c.close();
  });

  test("the partial answer stays inside a pass's tags and the call's path filter", async () => {
    const s = services();
    const admin = await mcp(`${s.vaultViaHub}/mcp`, await pass({ level: "write" }));
    const w = runId("aws").replace(/-/g, "");
    const inTag = `home${w}`;
    const outTag = `work${w}`;
    const seen = `Home/Plan ${w}`;
    const hidden = `Work/Plan ${w}`;
    // The out-of-scope record holds MORE of the words, so it would rank first if it leaked.
    await admin.call("create-record", { path: seen, body: `Tuesday ${w}`, tags: [inTag] });
    await admin.call("create-record", { path: hidden, body: `Tuesday dentist ${w}`, tags: [outTag] });
    const words = `Tuesday dentist afternoon ${w}`;

    const scoped = await mcp(`${s.vaultViaHub}/mcp`, await pass({ level: "read", tags: [inTag] }));
    const r = await scoped.call("query-records", { search: words });
    expect(list(r).map((x: any) => x.path)).toEqual([seen]);
    expect(codes(r)).toContain("search_any_word");
    // Words only the out-of-scope record holds: nothing, and no warning (it would say such a record exists).
    const only = await scoped.call("query-records", { search: `dentist afternoon zzq${w}` });
    expect(list(only)).toEqual([]);
    expect(codes(only)).not.toContain("search_any_word");
    await scoped.close();

    const byPath = await admin.call("query-records", { search: words, path_prefix: "Home/" });
    expect(list(byPath).map((x: any) => x.path)).toEqual([seen]);
    const byTag = await admin.call("query-records", { search: words, tag: inTag });
    expect(list(byTag).map((x: any) => x.path)).toEqual([seen]);
    await admin.close();
  });
});
