/**
 * Any-word fallback (T-476 gptsim). A plain search of several words that no record holds all of used to answer `[]`,
 * and an AI read that as "nothing there" ("calendar events Tuesday afternoon" against a week note saying "Tuesday
 * 2pm dentist"). Now both doors answer with the records holding some of the words, most first, and a
 * `search_any_word` warning. REST (`src/routes.ts`) and MCP (`core/src/mcp.ts`) each run it; both are checked here.
 * The black-box version, with a tag-scoped MCP pass, is contracts/suites/mcp/search-any-word.test.ts.
 */
import { describe, expect, it, beforeEach, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import { BunStore } from "./vault-store.ts";
import { handleNotes } from "./routes.ts";
import { generateMcpTools } from "../core/src/mcp.ts";

let db: Database;
let store: BunStore;

function rest(qs: string, scope?: string[]) {
  const req = new Request(`http://localhost/api/notes?${qs}`, { method: "GET" });
  return scope ? handleNotes(req, store, "", undefined, { allowed: new Set(scope), raw: scope }) : handleNotes(req, store, "");
}
function warningsOf(res: Response): any[] {
  const raw = res.headers.get("X-Parachute-Warnings");
  return raw ? JSON.parse(decodeURIComponent(raw)) : [];
}
async function mcpQuery(params: Record<string, unknown>): Promise<{ notes: any[]; warnings: any[] }> {
  const query = generateMcpTools(store).find((t) => t.name === "query-notes")!;
  const r = (await query.execute(params)) as any;
  return Array.isArray(r) ? { notes: r, warnings: [] } : { notes: r.notes ?? [], warnings: r.warnings ?? [] };
}
const codes = (ws: any[]) => ws.map((w) => w.code);

beforeEach(async () => {
  db = new Database(":memory:");
  store = new BunStore(db);
  await store.createNote("Week plan\n\nTuesday 2pm dentist.", { path: "Family/Week", tags: ["home"] });
  await store.createNote("Errands: dentist forms.", { path: "Family/Errands", tags: ["home"] });
  await store.createNote("Work week: Tuesday dentist afternoon calendar review.", { path: "Work/Plan", tags: ["work"] });
  await store.createNote("Groceries: eggs and bread.", { path: "Family/Groceries", tags: ["home"] });
});
afterEach(() => db.close());

describe("any-word fallback", () => {
  it("MCP: one word no record holds gives the records holding the others, best match first, with a warning", async () => {
    const { notes, warnings } = await mcpQuery({ search: "Tuesday 2pm dentist appointment" });
    expect(notes.map((n) => n.path)).toEqual(["Family/Week", "Work/Plan", "Family/Errands"]);
    const w = warnings.find((x) => x.code === "search_any_word");
    expect(w?.message).toContain("best matches first");
    expect(codes(warnings)).not.toContain("search_did_you_mean");
  });

  it("REST: the same answer and warning", async () => {
    const res = await rest(`search=${encodeURIComponent("Tuesday 2pm dentist appointment")}`);
    expect((await res.json()).map((n: any) => n.path)).toEqual(["Family/Week", "Work/Plan", "Family/Errands"]);
    expect(codes(warningsOf(res))).toContain("search_any_word");
  });

  it("a search some record holds every word of is unchanged: those records only, no warning", async () => {
    const { notes, warnings } = await mcpQuery({ search: "Tuesday dentist" });
    expect(notes.map((n) => n.path).sort()).toEqual(["Family/Week", "Work/Plan"]);
    expect(codes(warnings)).not.toContain("search_any_word");
  });

  it("one word, or search_mode advanced, never falls back", async () => {
    expect((await mcpQuery({ search: "appointment" })).notes).toEqual([]);
    const adv = await mcpQuery({ search: "Tuesday appointment", search_mode: "advanced" });
    expect(adv.notes).toEqual([]);
    expect(codes(adv.warnings)).not.toContain("search_any_word");
  });

  it("the fallback keeps the call's filters: tag and path_prefix", async () => {
    const byTag = await mcpQuery({ search: "calendar afternoon appointment", tag: "home" });
    expect(byTag.notes).toEqual([]); // only Work/Plan holds those words
    const byPath = await mcpQuery({ search: "Tuesday afternoon appointment", path_prefix: "Family/" });
    expect(byPath.notes.map((n) => n.path)).toEqual(["Family/Week"]);
    expect(codes(byPath.warnings)).toContain("search_any_word");
  });

  it("REST: a tag-scoped pass never sees an out-of-scope record through the fallback", async () => {
    const res = await rest(`search=${encodeURIComponent("calendar afternoon Tuesday appointment")}`, ["home"]);
    expect((await res.json()).map((n: any) => n.path)).toEqual(["Family/Week"]);
    expect(codes(warningsOf(res))).toContain("search_any_word");
  });

  it("REST: when only out-of-scope records hold the words, a scoped pass gets [] and no warning (it would say they exist)", async () => {
    const res = await rest(`search=${encodeURIComponent("calendar afternoon appointment")}`, ["home"]);
    expect(await res.json()).toEqual([]);
    expect(codes(warningsOf(res))).not.toContain("search_any_word");
  });

  it("a token with punctuation stays one phrase: 18.6 doesn't match a lone 18", async () => {
    await store.createNote("Rainfall was 18.6 mm.", { path: "Weather/Rain" });
    await store.createNote("Bus 18 was late.", { path: "Weather/Bus" });
    const { notes, warnings } = await mcpQuery({ search: "18.6 millimetres" });
    expect(notes.map((n) => n.path)).toEqual(["Weather/Rain"]);
    expect(codes(warnings)).toContain("search_any_word");
  });

  it("with sort, the warning says the order is the one asked for", async () => {
    const { warnings } = await mcpQuery({ search: "dentist appointment", sort: "desc" });
    expect(warnings.find((x) => x.code === "search_any_word")?.message).toContain("in the order you asked");
  });

  it("not one word held: still empty, and did_you_mean still comes", async () => {
    const { notes, warnings } = await mcpQuery({ search: "dentsit qqzzxx" });
    expect(notes).toEqual([]);
    expect(codes(warnings)).not.toContain("search_any_word");
    expect(warnings.find((x) => x.code === "search_did_you_mean")?.did_you_mean).toContain("dentist");
  });
});
