// Shape hints (T-476 structsims): what a connecting AI is told about keeping a vault, and what a write's reply says
// when a record is made without a path. Four things, all over MCP on a vault of its own (so the counts in the brief
// are this file's alone, and the vault goes when the file ends):
//   1. a connection that can write is told, at connect, what the vault is for and how to shape records; one that can
//      only read is not;
//   2. the brief names what is kept here, split into types and plain tags, and `vault-info`'s map says each name's kind;
//   3. `create-record` with no path says so in the record's `warnings` (`no_path`), with a path it says nothing;
//   4. `manage-types` rename with `apply: true` (the habit of its dry-run actions) renames; `apply: false` is refused.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { accountToken, door, mcp, mcpUrl, runId, safeFetch, token } from "./_door.ts";

const d = door();
const is09 = d.release.startsWith("0.9");
const name = `shp${runId("v")}`.toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 30);
const owner = async () => ({ authorization: `Bearer ${await accountToken()}`, "content-type": "application/json" });
const open = async (level: "read" | "write" | "admin") => mcp(level, { url: mcpUrl(name), bearer: await token(level, name) });
const instructionsOf = (c: Awaited<ReturnType<typeof mcp>>): string => (c.client as any).getInstructions?.() ?? "";

describe.skipIf(!is09)("shape: the brief, the map's kinds, a path-less write, a rename that says apply", () => {
  beforeAll(async () => {
    const made = await safeFetch(`${d.issuer}/account/vaults`, { method: "POST", headers: await owner(), body: JSON.stringify({ name }) });
    expect(made.status).toBe(201);
  });
  afterAll(async () => {
    await safeFetch(`${d.issuer}/account/vaults/${name}`, { method: "DELETE", headers: await owner(), body: JSON.stringify({ confirm: name }) });
  });

  test("the brief: a writer is told what the vault is for and gets a Shape section; a reader gets neither", async () => {
    for (const level of ["write", "admin"] as const) {
      const c = await open(level);
      try {
        const text = instructionsOf(c);
        expect(text, level).toContain("This vault is the person's memory, shared by every chat and AI they connect.");
        expect(text, level).toMatch(/^## Shape$/m);
        expect(text, level).toContain("One record per thing, at `Folder/Title`");
        // T-678: 6 of 6 cold agents added a body's [[mention]] again as a `links` entry; the brief says it is the link.
        expect(text, level).toContain("`[[Folder/Name]]` in the body is a link; don't add it to `links` too.");
      } finally {
        await c.close();
      }
    }
    const r = await open("read");
    try {
      const text = instructionsOf(r);
      expect(text).toContain("It can't change anything.");
      expect(text).not.toContain("This vault is the person's memory");
      expect(text).not.toMatch(/^## Shape$/m);
    } finally {
      await r.close();
    }
  });

  test("Kept here names the type under types and the tag under tags; vault-info's map says each entry's kind", async () => {
    const admin = await open("admin");
    try {
      await admin.call("create-record", { path: "Books/Piranesi", types: ["book"], fields: { author: "Susanna Clarke" } });
      await admin.call("create-record", { path: "Books/Kraken", types: ["book"], fields: { author: "China Miéville" } });
      await admin.call("create-record", { path: "Notes/Reading list", tags: ["pinned"], body: "the books to read next" });
      const info = await admin.call("vault-info", {});
      const kinds = Object.fromEntries((info.map.tags as { name: string; kind: string }[]).map((t) => [t.name, t.kind]));
      expect(kinds.book).toBe("type");
      expect(kinds.pinned).toBe("tag");
    } finally {
      await admin.close();
    }
    // A new connection: the brief is built at connect.
    const w = await open("write");
    try {
      const kept = instructionsOf(w).split("\n").find((l) => l.startsWith("- Kept here:"));
      expect(kept, "a Kept here line").toBeDefined();
      expect(kept).toMatch(/types .*book \(2\)/);
      expect(kept).toMatch(/tags .*pinned \(1\)/);
      expect(kept!.indexOf("types")).toBeLessThan(kept!.indexOf("tags"));
      expect(kept).toContain(`{ type: "book", limit: 3 }`);
    } finally {
      await w.close();
    }
  });

  test("create-record without a path warns no_path; with a path it does not", async () => {
    const w = await open("write");
    try {
      const bare = await w.call("create-record", { body: "a thought with no home" });
      const warned = (bare.warnings ?? []).filter((x: { code: string }) => x.code === "no_path");
      expect(warned, JSON.stringify(bare)).toHaveLength(1);
      expect(warned[0].message).toContain(bare.id);
      const filed = await w.call("create-record", { path: "Notes/A thought", body: "a thought with a home" });
      expect((filed.warnings ?? []).map((x: { code: string }) => x.code)).not.toContain("no_path");
    } finally {
      await w.close();
    }
  });

  test("manage-types rename with apply: true renames; apply: false is refused as an unknown parameter", async () => {
    const admin = await open("admin");
    try {
      await admin.call("create-record", { path: "Films/Stalker", types: ["film"], fields: { director: "Tarkovsky" } });
      const done = await admin.call("manage-types", { action: "rename", old_name: "film", new_name: "movie", apply: true });
      expect(done.renamed).toBe(1);
      const as = async (type: string) => {
        const r = await admin.call("query-records", { type });
        return (Array.isArray(r) ? r : r.records ?? []).map((x: { path: string }) => x.path);
      };
      expect(await as("movie")).toEqual(["Films/Stalker"]);
      expect(await as("film")).toEqual([]);
      const refused = await admin.refused("manage-types", { action: "rename", old_name: "movie", new_name: "picture", apply: false });
      expect(refused?.error_type).toBe("unknown_parameter");
    } finally {
      await admin.close();
    }
  });
});
