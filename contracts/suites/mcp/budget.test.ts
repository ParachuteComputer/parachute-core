// The MCP description budget (T-318 design §4): what an agent reads before its first call. A writer session's whole
// tool list stays under 4,000 tokens, query-notes under 1,500, every other tool under 400, and the server instructions
// under 800 beyond the vault's own description. Tokens are counted as characters / 4, as the design measured them.
// Short descriptions shipped only after evals/mcp-tasks showed no loss; nothing is lost from the reference
// (vault-info {help}), and a misused parameter gets its one-line fix.
// Runs on the candidate (0.9 behaviour); today's pinned vault sends about 15.6k tokens to a writer.
import { describe, expect, test } from "bun:test";
import { mcp, pass, services } from "../lib.ts";

const tokens = (x: unknown) => Math.ceil((typeof x === "string" ? x : JSON.stringify(x)).length / 4);
// What the model reads of a tool. Its MCP annotations (readOnlyHint …, T-456) and display title (T-573) are for the
// client's UI and approval decisions: a model's tool definition (Anthropic: name, description, input_schema; OpenAI:
// name, description, parameters) has no place for them, so they are not counted.
const read = <T extends { annotations?: unknown; title?: unknown }>(t: T): Omit<T, "annotations" | "title"> => {
  const { annotations: _client, title: _ui, ...forModel } = t;
  return forModel;
};

async function session(level: "read" | "write" | "admin") {
  const s = services();
  const c = await mcp(`${s.vaultViaHub}/mcp`, level === "admin" ? s.operatorToken : await pass({ level }));
  const tools = (await c.client.listTools()).tools.map(read);
  return { c, tools, instructions: c.client.getInstructions() ?? "" };
}

describe("mcp/budget", () => {
  test("a writer session's tool list is under 4,000 tokens", async () => {
    const { c, tools } = await session("write");
    expect(tools.map((t) => t.name)).toContain("update-record");
    expect(tokens(tools)).toBeLessThanOrEqual(4000);
    await c.close();
  });

  test("query-records is under 1,500 tokens and every other tool under 400 (admin sees them all)", async () => {
    const { c, tools } = await session("admin");
    const over = tools.map((t) => [t.name, tokens(t)] as const).filter(([name, n]) => n > (name === "query-records" ? 1500 : 400));
    expect(over).toEqual([]);
    await c.close();
  });

  test("the server instructions are under 800 tokens beyond the vault's description", async () => {
    const { c, instructions } = await session("write");
    expect(instructions.length).toBeGreaterThan(0);
    expect(tokens(instructions)).toBeLessThanOrEqual(800);
    await c.close();
  });

  test("nothing is lost: vault-info {help} returns a tool's full reference", async () => {
    const { c } = await session("write");
    const help = await c.call("vault-info", { help: "query-notes" });
    expect(help.tool).toBe("query-notes");
    expect(Object.keys(help.parameters.properties)).toEqual(expect.arrayContaining(["has_broken_links", "expand_links", "order_by", "created_by", "search_mode"]));
    // T-407: the record tool's reference is the same one, in record words.
    const rec = await c.call("vault-info", { help: "query-records" });
    expect(rec.tool).toBe("query-records");
    const props = Object.keys(rec.parameters.properties);
    expect(props).toEqual(expect.arrayContaining(["has_broken_links", "expand_links", "fields", "include_body"]));
    expect(props).not.toContain("metadata");
    expect(rec.parameters.properties.near.properties).toHaveProperty("id");
    await c.close();
  });

  test("errors teach: a misused or unknown parameter names the fix", async () => {
    const { c } = await session("write");
    await expect(c.call("query-notes", { near: { id: "Anything" } })).rejects.toThrow(/near takes \{note_id\}, not \{id\}/);
    // An unknown name is ignored, as 0.8 ignored it (nothing removed before 1.0), and the answer says so.
    const ignored = await c.call("query-notes", { tags: "anything", limit: 1 });
    expect(ignored.warnings).toContainEqual(expect.objectContaining({ code: "unknown_parameter", field: "tags", hint: "use tag" }));
    expect(ignored.warnings.find((w: { code: string }) => w.code === "unknown_parameter").message).toMatch(/no parameter `tags`.*Did you mean `tag`/);
    // A call that fails anyway still names the fix.
    await expect(c.call("update-note", { note_id: "x", append: "y" })).rejects.toThrow(/Did you mean `id`/);
    // A rare parameter left out of the short schema is still accepted.
    const r = await c.call("query-notes", { has_links: false, limit: 1 });
    expect(Array.isArray(r) || Array.isArray(r.notes)).toBe(true);
    await c.close();
  });
});
