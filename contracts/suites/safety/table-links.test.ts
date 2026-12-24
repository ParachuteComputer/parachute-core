// A table cell can't hold a bare `|`, so a link with words is written `[[Target\|Words]]` there. The `\` belongs to
// the pipe, not the target: the link is a link to `Target`, and a rename changes the target and nothing else.
// Fixed in packages/vault (core/src/wikilinks.ts splitWikilinkAlias). Mutant "table-pipe-kept-on-target" puts the bug back.
import { describe, expect, test } from "bun:test";
import { operator, runId } from "../lib.ts";
import { linkEdges } from "../_links.ts";

const R = runId("tl");
const api = operator();
const row = (cell: string) => `| Tool | Use |\n| --- | --- |\n| ${cell} | digging |\n`;

async function make(path: string, content: string): Promise<string> {
  const r = await api.post("/notes", { path, content });
  if (r.status !== 201) throw new Error(`setup: ${path} gave ${r.status}`);
  return (r.body as { id: string }).id;
}

async function targets(id: string): Promise<string[]> {
  const r = await api.get(`/notes/${id}?include_links=true`);
  expect(r.status).toBe(200);
  return linkEdges(id, r.body.links).flatMap((e) => (e.sourceId === id && e.targetId ? [e.targetId] : []));
}

describe("a link in a table cell", () => {
  test("[[Target\\|Words]] links to its record, and isn't broken", async () => {
    const tools = await make(`${R}/Tools`, "tools");
    const plan = await make(`${R}/Plan`, row(`[[${R}/Tools\\|Spade]]`));
    expect(await targets(plan)).toEqual([tools]);
    const back = await api.get(`/notes/${tools}?include_links=true`);
    expect(linkEdges(tools, back.body.links).map((e) => e.sourceId)).toEqual([plan]);
    const broken = await api.get(`/notes/${plan}?include_broken_links=true`);
    expect(broken.body.broken_links ?? []).toEqual([]);
  });

  test("a rename follows into the cell and keeps the pipe escaped", async () => {
    const old = await make(`${R}/Old`, "tools");
    const plan = await make(`${R}/Plan 2`, row(`[[${R}/Old\\|Label]]`));
    const moved = await api.patch(`/notes/${old}`, { force: true, path: `${R}/New` });
    expect(moved.status).toBe(200);
    expect((await api.get(`/notes/${plan}`)).body.content).toBe(row(`[[${R}/New\\|Label]]`));
    expect(await targets(plan)).toEqual([old]);
  });
});
