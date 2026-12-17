// The 0.9 surface's help and its refusals (core mcp-surface.ts), on the engine's own tools: what every door answers.
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { BunSqliteStore } from "./store.ts";
import { generateMcpTools } from "./mcp.ts";
import { shapeRecordSurface, toolHelp, type RecordSurfaceOpts } from "./mcp-surface.ts";

function surface(extra: Partial<RecordSurfaceOpts> = {}) {
  const store = new BunSqliteStore(new Database(":memory:"));
  const tools = generateMcpTools(store);
  const info = tools.find((t) => t.name === "vault-info")!;
  info.execute = async () => ({ vault: "v" }); // a door's own projection stands here
  const shaped = shapeRecordSurface(tools, { db: store.db, vaultName: "v", ...extra });
  return Object.assign(shaped, { store });
}
const call = (tools: ReturnType<typeof surface>, name: string, params: Record<string, unknown>) => tools.find((t) => t.name === name)!.execute(params);

describe("vault-info {help}", () => {
  test("answers for every listed tool", async () => {
    const tools = surface();
    for (const t of tools) {
      const r = (await call(tools, "vault-info", { help: t.name })) as { tool?: string; description?: string };
      expect(r.tool, t.name).toBe(t.name);
      expect(typeof r.description, t.name).toBe("string");
    }
  });
  test("vault-info refuses description cleanly (read-only, points at update-vault / Parachute app)", async () => {
    const tools = surface();
    await expect(call(tools, "vault-info", { description: "x" })).rejects.toMatchObject({
      error_type: "invalid_query",
      field: "description",
      hint: expect.stringMatching(/update-vault/i),
    });
    await expect(call(tools, "vault-info", { description: null })).rejects.toMatchObject({
      error_type: "invalid_query",
      field: "description",
    });
    await expect(call(tools, "vault-info", { help: "query-records", description: "x" })).rejects.toMatchObject({
      error_type: "invalid_query",
      field: "description",
    });
  });
  test("an unknown name is refused with the tools as tools/list names them", () => {
    let err: { error_type?: string; message?: string } = {};
    try {
      toolHelp("no-such-tool", ["query-records", "create-record"]);
    } catch (e) {
      err = e as typeof err;
    }
    expect(err.error_type).toBe("unknown_tool");
    expect(err.message).toBe('No tool named "no-such-tool". Tools: query-records, create-record.');
  });
  test("F-08: vault-info {help: 'manage-types'} action schemas use `name` (not stale `tag`) matching top-level schema", async () => {
    const tools = surface();
    const help = (await call(tools, "vault-info", { help: "manage-types" })) as any;
    expect(help.parameters.properties.name).toBeDefined();
    for (const act of ["update", "promote", "delete", "migrate"]) {
      const schema = help.actions[act].parameters;
      expect(schema.properties.name, `action ${act} should document name`).toBeDefined();
      expect(schema.properties.tag, `action ${act} should not list stale tag as primary`).toBeUndefined();
      if (Array.isArray(schema.required)) {
        expect(schema.required).not.toContain("tag");
        expect(schema.required).toContain("name");
      }
    }
  });
});

describe("manage-types ergonomics (T-581)", () => {
  test("accepts `name` as an alias for `tag` across update, rename, delete, migrate; refuses when both differ", async () => {
    const tools = surface();
    await call(tools, "manage-types", { name: "book", description: "Books", fields: { rating: { type: "string" } } });
    const got = (await call(tools, "list-types", { name: "book" })) as any;
    expect(got.origin).toBe("user");
    expect(got.description).toBe("Books");
    // Same value in both `tag` and `name` is fine
    await call(tools, "manage-types", { tag: "book", name: "book", description: "All books" });
    // Different values in `tag` and `name` -> refused cleanly
    await expect(call(tools, "manage-types", { tag: "book", name: "film" })).rejects.toMatchObject({
      error_type: "invalid_query",
      field: "name",
    });
    // `name` on migrate, rename, delete
    const plan = (await call(tools, "manage-types", { action: "migrate", name: "book", field: "rating", transform: { kind: "to_int" } })) as any;
    expect(plan.tag).toBe("book");
    await call(tools, "manage-types", { action: "rename", name: "book", to: "volume" });
    await call(tools, "manage-types", { action: "delete", name: "volume" });
    const gone = await call(tools, "list-types", { name: "volume" }).catch((e: any) => e);
    expect(gone.error_type).toBe("tag_not_found");
  });

  test("unknown-parameter refusals list accepted parameters for that action", async () => {
    const tools = surface();
    const err = await call(tools, "manage-types", { action: "rename", bogus: "x", old_name: "a", new_name: "b" }).catch((e: any) => e);
    expect(err.error_type).toBe("unknown_parameter");
    expect(err.message).toContain('Accepted parameters for action "rename":');
    expect(err.message).toContain("old_name");
    expect(err.message).toContain("new_name");
    const recErr = await call(tools, "create-record", { path: "A/1", bogus: 1 }).catch((e: any) => e);
    expect(recErr.error_type).toBe("unknown_parameter");
    expect(recErr.message).toContain("Accepted parameters:");
    expect(recErr.message).toContain("types");
  });

  test("batch `types: [...]` creates/updates multiple types in one call and validates every item against owner-write / member / scoped rules", async () => {
    const writeOpts: Partial<RecordSurfaceOpts> = {
      hasVerb: (v) => v === "read" || v === "write",
      writer: { by: "owner", via: "mcp" },
    };
    const tools = surface(writeOpts);
    const res = (await call(tools, "manage-types", {
      types: [
        { name: "client", description: "A client", fields: { email: { type: "string" } } },
        { tag: "invoice", description: "An invoice", fields: { client: { type: "reference", target_tags: ["client"] } } },
      ],
    })) as any;
    expect(res.updated).toBe(2);
    expect(res.types).toHaveLength(2);
    expect(((await call(tools, "list-types", { name: "client" })) as any).origin).toBe("user");
    expect(((await call(tools, "list-types", { name: "invoice" })) as any).fields.client.type).toBe("reference");

    // Mixing `types` and top-level `tag` is refused
    await expect(call(tools, "manage-types", { tag: "x", types: [{ name: "y" }] })).rejects.toMatchObject({ error_type: "invalid_query", field: "types" });

    // If any item violates owner-write rules (e.g. `_default`), NOTHING in the batch lands
    await expect(
      call(tools, "manage-types", {
        types: [
          { name: "ok_type", fields: { a: { type: "string" } } },
          { name: "_default", fields: { b: { type: "string" } } },
        ],
      }),
    ).rejects.toMatchObject({ error_type: "insufficient_scope", index: 1 });
    const notMade = await call(tools, "list-types", { name: "ok_type" }).catch((e: any) => e);
    expect(notMade.error_type).toBe("tag_not_found");

    // Member is refused on batch `types: [...]`
    const memberTools = surface({ hasVerb: (v) => v !== "admin", writer: { by: "guest", via: "mcp", member: true } });
    await expect(call(memberTools, "manage-types", { types: [{ name: "planted" }] })).rejects.toMatchObject({ error_type: "insufficient_scope" });
  });

  test("owner write runs cross-AI rename, merge, migrate, lossless retype, unused enum drop, and empty delete; blocks prune, non-empty delete, member, and scoped", async () => {
    const tools = surface({ hasVerb: (v) => v === "read" || v === "write", writer: { by: "owner", via: "key:claude" } });
    // Seed a type created by another AI (different stamp)
    await tools.store.upsertTagRecord("client", { kind: "type" });
    await tools.store.createNote("# Elena Ruiz", { path: "Clients/Elena Ruiz", tags: ["client"] });
    await tools.store.upsertTagRecord("project", {
      kind: "type",
      description: "Old desc",
      fields: {
        client: { type: "string" },
        status: { type: "string", enum: ["draft", "active", "obsolete"] },
        priority: { type: "string" },
      },
    });
    tools.store.db.prepare("UPDATE types SET created_by = 'owner', created_via = 'key:chatgpt' WHERE name = 'project'").run();
    await tools.store.createNote("P1", { path: "Projects/P1", tags: ["project"], metadata: { client: "Elena Ruiz", status: "active", priority: "1" } });

    // Cross-AI description edit, unused enum drop, lossless string->reference
    await call(tools, "manage-types", {
      name: "project",
      description: "Client projects",
      fields: {
        client: { type: "reference", target_tags: ["client"] },
        status: { type: "string", enum: ["draft", "active"] },
      },
    });
    const proj = (await call(tools, "list-types", { name: "project" })) as any;
    expect(proj.description).toBe("Client projects");
    expect(proj.fields.client.type).toBe("reference");
    expect(proj.fields.status.enum).toEqual(["draft", "active"]);

    // Migrate string "1" -> int 1, then lossless string -> integer
    const dry = (await call(tools, "manage-types", { action: "migrate", name: "project", field: "priority", transform: { kind: "to_int" } })) as any;
    expect(dry).toMatchObject({ applied: false, would_change: 1 });
    const applied = (await call(tools, "manage-types", { action: "migrate", name: "project", field: "priority", transform: { kind: "to_int" }, apply: true })) as any;
    expect(applied).toMatchObject({ applied: true, changed: 1 });
    await call(tools, "manage-types", { name: "project", fields: { priority: { type: "integer" } } });
    expect(((await call(tools, "list-types", { name: "project" })) as any).fields.priority.type).toBe("integer");

    // Rename & merge
    await call(tools, "manage-types", { name: "spare" });
    await call(tools, "manage-types", { action: "rename", old_name: "spare", new_name: "spare2" });
    await call(tools, "manage-types", { name: "spare3" });
    await call(tools, "manage-types", { action: "merge", sources: ["spare2"], target: "spare3" });
    // Empty delete succeeds; non-empty delete & prune stay admin
    await call(tools, "manage-types", { action: "delete", name: "spare3" });
    await expect(call(tools, "manage-types", { action: "delete", name: "project" })).rejects.toMatchObject({ error_type: "insufficient_scope" });
    await expect(call(tools, "manage-types", { action: "prune" })).rejects.toMatchObject({ error_type: "insufficient_scope" });
  });

  test("slim create-record/update-record schemas expose extension, and manage-types leads with name (T-591/T-592)", () => {
    const tools = surface();
    const create = tools.find((t) => t.name === "create-record")!;
    const update = tools.find((t) => t.name === "update-record")!;
    const manage = tools.find((t) => t.name === "manage-types")!;
    expect((create.inputSchema.properties as Record<string, unknown>)).toHaveProperty("extension");
    expect((update.inputSchema.properties as Record<string, unknown>)).toHaveProperty("extension");
    const manageProps = Object.keys(manage.inputSchema.properties as Record<string, unknown>);
    expect(manageProps.indexOf("name")).toBeGreaterThan(-1);
    // T-678: `tag` (name's old word) is still taken but no longer listed, for the 400-token budget.
    expect(manageProps).not.toContain("tag");
    expect(manage.description).not.toMatch(/`tag`\/`name`/);
    expect(manage.description).toContain("`name`");
  });
});
