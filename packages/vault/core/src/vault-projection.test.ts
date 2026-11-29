import { describe, test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { SqliteStore } from "./store.js";
import { generateMcpTools } from "./mcp.js";
import { getVaultMap } from "./notes.js";
import { keptHereLine, projectionToMarkdown, connectionReach, ROLE_LINE, SHAPE_BLOCK, BRIEF_BUDGET_CHARS, type VaultProjection } from "./vault-projection.ts";
import type { VaultMap } from "./types.ts";

// Made-up vaults only.
const map = (tags: VaultMap["tags"], path_buckets: VaultMap["path_buckets"] = []): VaultMap => ({ total_notes: 9, tags, path_buckets, unfiled_notes: 0 });

describe("keptHereLine", () => {
  test("splits types, plain tags and folders (folders with more than one record), and examples a type", () => {
    const line = keptHereLine(
      map(
        [{ name: "book", count: 4, kind: "type" }, { name: "pinned", count: 2, kind: "tag" }],
        [{ name: "Books", count: 4 }, { name: "Misc", count: 1 }],
      ),
    )!;
    expect(line).toContain("types book (4); tags pinned (2); folders Books/ (4).");
    expect(line).not.toContain("Misc");
    expect(line).toContain('query-notes { type: "book", limit: 3 }');
  });
  test("the server's own names are hidden; a vault with nothing else gets null", () => {
    expect(keptHereLine(map([{ name: "guide", count: 5, kind: "tag" }, { name: "skill", count: 1, kind: "type" }, { name: "applet", count: 1, kind: "tag" }]))).toBeNull();
    expect(keptHereLine(map([]))).toBeNull();
    expect(keptHereLine(undefined)).toBeNull();
  });
  test("a vault with only plain tags examples `tag:`", () => {
    expect(keptHereLine(map([{ name: "pinned", count: 3, kind: "tag" }]))).toContain('query-notes { tag: "pinned", limit: 3 }');
  });
  test("names are the vault's data: no backticks or line breaks, cut to 40, and the lists are capped", () => {
    const line = keptHereLine(map([{ name: "a`b\nc" + "x".repeat(80), count: 1, kind: "type" }]))!;
    expect(line.split("\n")).toHaveLength(1);
    expect(line.replace(/`query-notes[^`]*`/, "")).not.toContain("`");
    expect(line).not.toContain("x".repeat(41));
    const many = Array.from({ length: 12 }, (_, i) => ({ name: `t${i}`, count: 20 - i, kind: "type" as const }));
    const capped = keptHereLine(map(many))!;
    expect(capped).toContain("t9 (11), and 2 more");
    expect(capped).not.toContain("t10");
  });
});

describe("the brief: role line and Shape section only for a connection that can write", () => {
  const projection = { tags: [], indexed_fields: [], query_hints: [], map: map([{ name: "book", count: 2, kind: "type" }]) } as unknown as VaultProjection;
  test("write and admin get both; read gets neither (nor the kept-here line's write-only siblings)", () => {
    for (const level of ["write", "admin"] as const) {
      const md = projectionToMarkdown({ vaultName: "home", description: null, projection, reach: connectionReach(level, null) });
      expect(md).toContain(ROLE_LINE);
      expect(md).toContain("## Shape");
      expect(md).toContain(SHAPE_BLOCK);
    }
    const ro = projectionToMarkdown({ vaultName: "home", description: null, projection, reach: connectionReach("read", null) });
    expect(ro).not.toContain(ROLE_LINE);
    expect(ro).not.toContain("## Shape");
    expect(ro).not.toContain(SHAPE_BLOCK);
  });
  test("the role line sits directly under the reach line, and Kept here is in the brief", () => {
    const reach = connectionReach("write", null);
    const md = projectionToMarkdown({ vaultName: "home", description: null, projection, reach });
    expect(md).toContain(`${reach}\n${ROLE_LINE}\n`);
    expect(md).toContain("- Kept here: types book (2).");
  });
});

describe("getVaultMap: each tag entry says whether it is a type or a plain tag", () => {
  test("a name used as a type is `type`, a plain label is `tag`", async () => {
    const db = new Database(":memory:");
    const store = new SqliteStore(db);
    const create = generateMcpTools(store).find((t) => t.name === "create-note")!;
    await create.execute({ content: "one", path: "Books/One", types: ["book"], tags: ["pinned"] });
    await create.execute({ content: "two", path: "Books/Two", types: ["book"] });
    const kinds = Object.fromEntries(getVaultMap(db).tags.map((t) => [t.name, t.kind]));
    expect(kinds).toEqual({ book: "type", pinned: "tag" });
  });
});

describe("the brief fits its budget on any vault (T-476 structsims)", () => {
  // A made-up busy vault: 60 declared types with long names, 12 indexed fields, 30 folders.
  const busy = (): VaultProjection => {
    const names = Array.from({ length: 60 }, (_, i) => `kind-of-thing-number-${String(i).padStart(2, "0")}-long`);
    return {
      tags: names.map((name) => ({ name, description: "x", parents: [], effective_parents: [], fields: null, effective_fields: {}, relationships: null })),
      indexed_fields: Array.from({ length: 12 }, (_, i) => ({ name: `field_${i}`, type: "string", tags: [names[i]!] })),
      query_hints: [],
      map: {
        total_notes: 900,
        tags: names.map((name, i) => ({ name, count: 100 - i, kind: "type" as const })),
        path_buckets: Array.from({ length: 30 }, (_, i) => ({ name: `Folder-with-a-long-name-${i}`, count: 30 - i })),
        unfiled_notes: 0,
      },
    };
  };
  const args = (projection: VaultProjection, description: string | null = null) => ({
    vaultName: "home",
    description,
    projection,
    reach: connectionReach("write", null),
    coordinates: { hubOrigin: "https://vault.example", hubOriginKnown: true },
    attachments: { ticketsEnabled: true, readEnabled: true, addEnabled: true, ticketTool: "attachment-url" },
    docs: { origin: "https://parachute.computer", version: "0.9.0" },
  });

  test("a busy vault's brief is within the budget and still says what the vault is for and how to shape a record", () => {
    const md = projectionToMarkdown(args(busy()));
    expect(md.length).toBeLessThanOrEqual(BRIEF_BUDGET_CHARS);
    expect(md).toContain(ROLE_LINE);
    expect(md).toContain(SHAPE_BLOCK);
    expect(md).toContain("- Kept here: types kind-of-thing-number-00-long (100)");
    // Each list that gave way says where the rest is.
    expect(md).toContain("60 tags with schemas (list-types lists them)");
    expect(md).toContain("and 9 more (vault-info lists them all)");
  });

  test("the vault's own description is not counted against the budget", () => {
    const description = "This is my vault. ".repeat(200);
    const md = projectionToMarkdown(args(busy(), description));
    expect(md).toContain(description.trim());
    expect(md.length - description.trim().length).toBeLessThanOrEqual(BRIEF_BUDGET_CHARS);
  });

  test("a small vault's brief is not shortened: every declared name and indexed field is listed", () => {
    const names = ["book", "person", "task", "trip"];
    const small: VaultProjection = {
      tags: names.map((name) => ({ name, description: "x", parents: [], effective_parents: [], fields: null, effective_fields: {}, relationships: null })),
      indexed_fields: names.map((n, i) => ({ name: `field_${i}`, type: "string", tags: [n] })),
      query_hints: [],
      map: { total_notes: 60, tags: names.map((name, i) => ({ name, count: 20 - i, kind: "type" as const })), path_buckets: [{ name: "Books", count: 30 }, { name: "People", count: 29 }], unfiled_notes: 0 },
    };
    const md = projectionToMarkdown(args(small));
    expect(md.length).toBeLessThanOrEqual(BRIEF_BUDGET_CHARS);
    expect(md).toContain("- 4 tags with schemas: book, person, task, trip");
    for (const [i, n] of ["book", "person", "task", "trip"].entries()) expect(md).toContain(`  - field_${i} (string; from #${n})`);
    expect(md).not.toContain("more (vault-info lists them all)");
    expect(md).toContain("folders Books/ (30), People/ (29)");
  });

  test("short of room, a declared type that Kept here already names is not named twice; an unused one still is", () => {
    const used = ["book", "person", "task", "trip", "film"], unused = ["recipe", "plant"];
    const p: VaultProjection = {
      tags: [...used, ...unused].map((name) => ({ name, description: "x", parents: [], effective_parents: [], fields: null, effective_fields: {}, relationships: null })),
      indexed_fields: Array.from({ length: 9 }, (_, i) => ({ name: `a_rather_long_field_name_${i}`, type: "string", tags: ["book"] })),
      query_hints: [],
      map: { total_notes: 60, tags: used.map((name, i) => ({ name, count: 20 - i, kind: "type" as const })), path_buckets: [{ name: "Books", count: 30 }, { name: "People", count: 29 }], unfiled_notes: 0 },
    };
    const md = projectionToMarkdown(args(p));
    expect(md.length).toBeLessThanOrEqual(BRIEF_BUDGET_CHARS);
    expect(md).toContain("- Kept here: types book (20), person (19), task (18), trip (17), film (16); folders Books/ (30), People/ (29).");
    expect(md).toContain("- 7 tags with schemas; not named above: recipe, plant");
    expect(md).toContain("  - and 6 more (vault-info lists them all)");
    expect(md.match(/\bperson \(19\)/g)).toHaveLength(1);
  });
});
