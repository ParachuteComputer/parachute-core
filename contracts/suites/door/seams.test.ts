// T-678: the seams 48 cold-agent runs (Haiku, Sonnet, Opus; 8 scenarios) tripped on, over MCP at the door:
//   1. a link's own facts are in create-record's schema (as `fields`, the word the replies use) and round-trip;
//   2. manage-types merge takes `kind` and ignores it (7 of 12 runs sent it, to a refusal);
//   3. update-record's precondition refusal says what its description says: a lone append/prepend goes without;
//   4. a field another type declares differently is refused naming that type and the vault-wide rule;
//   5. a write key refused for admin work hears the key level in plain words.
// Written red first: on 84c5661 each test failed (no `fields` on a link item, `kind` refused on merge, the old
// precondition and conflict words, "needs the 'vault:…:admin' scope").
import { describe, expect, test } from "bun:test";
import { door, mcp, runId } from "./_door.ts";
import { linkEdges } from "../_links.ts";

const is09 = door().release.startsWith("0.9");
const lower = (s: string) => s.toLowerCase().replace(/[^a-z0-9-]/g, "-");

describe.skipIf(!is09)("seams (T-678)", () => {
  test("create-record lists a link's own facts and how to name its relationship; the facts come back on the link", async () => {
    const w = await mcp("write");
    try {
      const create = (await w.tools()).find((t) => t.name === "create-record")!;
      const item = (create.inputSchema as any).properties.links.items;
      expect(item.properties.fields?.type).toBe("object");
      expect(item.properties.relationship.description).toMatch(/kebab-case verb/i);
      const r = runId("seam");
      await w.call("create-record", { path: `${r}/Jonas`, body: "J" });
      await w.call("create-record", { path: `${r}/Maya`, body: "M", links: [{ target: `${r}/Jonas`, relationship: "mentors", fields: { since: "2024" } }] });
      const read = await w.call("query-records", { id: `${r}/Maya`, include_links: true });
      const link = linkEdges(read.id, read.links).find((l) => l.relationship === "mentors");
      expect(link?.facts).toEqual({ since: "2024" });
    } finally {
      await w.close();
    }
  });

  test("manage-types merge takes `kind` and ignores it", async () => {
    const w = await mcp("write");
    try {
      const r = runId("seam");
      const [from, to] = [lower(`${r}-movie`), lower(`${r}-film`)];
      const made = await w.call("create-record", { path: `${r}/A`, tags: [from] });
      await w.call("create-record", { path: `${r}/B`, tags: [to] });
      await w.call("manage-types", { action: "merge", sources: [from], target: to, kind: "tag" });
      const got = await w.call("query-records", { id: made.id });
      expect(got.tags).toContain(to);
    } finally {
      await w.close();
    }
  });

  test("update-record: a lone append needs no if_updated_at; an append with links is refused, saying so", async () => {
    const w = await mcp("write");
    try {
      const update = (await w.tools()).find((t) => t.name === "update-record")!;
      expect(update.description).toContain("Except a lone append/prepend, pass `if_updated_at`");
      const r = runId("seam");
      await w.call("create-record", { path: `${r}/Log`, body: "one" });
      await w.call("create-record", { path: `${r}/Other`, body: "x" });
      await w.call("update-record", { id: `${r}/Log`, append: "\ntwo" });
      const refused = await w.refused("update-record", { id: `${r}/Log`, append: "\nthree", links: { add: [{ target: `${r}/Other`, relationship: "follows" }] } });
      expect(refused?.error_type).toBe("precondition_required");
      expect(refused?.message).toContain("Only a lone append/prepend goes without");
    } finally {
      await w.close();
    }
  });

  test("a field another type declares differently is refused naming that type and the rule", async () => {
    const a = await mcp("admin");
    try {
      const r = lower(runId("seam"));
      const field = `${r.replace(/-/g, "_")}_rating`;
      await a.call("manage-types", { name: `${r}-book`, fields: { [field]: { type: "integer" } } });
      const refused = await a.refused("manage-types", { name: `${r}-film`, fields: { [field]: { type: "string" } } });
      expect(refused?.error_type).toBe("tag_field_conflict");
      expect(refused?.message).toContain(`type "${r}-book" declares it "integer"`);
      expect(refused?.message).toContain("A field name means the same in every type that declares it");
    } finally {
      await a.close();
    }
  });

  test("a write key refused for admin work hears that it needs an admin key", async () => {
    const w = await mcp("write");
    try {
      const refused = await w.refused("manage-types", { action: "prune", apply: true });
      expect(refused?.error_type).toBe("insufficient_scope");
      expect(refused?.message).toContain("needs an admin key");
    } finally {
      await w.close();
    }
  });
});
