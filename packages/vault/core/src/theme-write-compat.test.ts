/**
 * T-798 Phase 0: legacy `fields.theme` (on `parachute/theme`) and `fields.bundle` (on `parachute/setup`)
 * write compatibility on schema-34+ vaults.
 *
 * Pre-34 docs taught `{ fields: { theme: { look: "ink", accent: "#123456" } } }` and `fields.bundle.theme`.
 * Schema-34+ vaults store theme/setup keys at the top level of `fields`. Incoming writes using the old
 * wrapper must flatten BEFORE merge and strict validation (explicit top-level incoming keys win), without
 * ever running `reshape()` on the merged record where disagreements would retype it as `parachute/held`.
 */
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { SqliteStore } from "./store.js";
import { generateMcpTools } from "./mcp.js";
import { addRecordTools } from "./mcp-records.js";
import { recordsRoute } from "./rest-records.js";
import { handleNotes, handleRecordsRest, NO_TAG_SCOPE, NO_WRITE_CTX, type DoorHost, type RestContext } from "./rest/index.js";

function setup() {
  const store = new SqliteStore(new Database(":memory:"));
  const tools = addRecordTools(generateMcpTools(store, store.db, { writeStanding: { isAdmin: true, isMember: false, isScoped: false } }));
  const byName = new Map(tools.map((t) => [t.name, t]));
  const call = async (name: string, args: Record<string, unknown>) => {
    const tool = byName.get(name);
    if (!tool) throw new Error(`missing tool ${name}`);
    return (await tool.execute(args)) as any;
  };
  const host: DoorHost = {
    vaultName: "theme-test",
    privateTags: () => ({ state: "none" }),
    publishedTag: () => "publish",
  };
  const ctx: RestContext = {
    store,
    host,
    tagScope: NO_TAG_SCOPE,
    writeCtx: { ...NO_WRITE_CTX, standing: { isAdmin: true, isMember: false, isScoped: false } },
  };
  const rest = async (method: string, path: string, body?: unknown) => {
    const req = new Request(`http://vault.test/api${path}`, {
      method,
      headers: body !== undefined ? { "content-type": "application/json" } : {},
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const route = recordsRoute(path);
    if (!route) throw new Error(`not a records route: ${path}`);
    return handleRecordsRest(req, route, "/api", ctx, async (twin) => {
      const twinPath = new URL(twin.url).pathname.replace(/^\/api\/notes/, "");
      const res = await handleNotes(twin, twinPath, ctx);
      if (!res) throw new Error(`unhandled twin path ${twinPath}`);
      return res;
    });
  };
  return { store, call, rest };
}

describe("T-798 legacy theme & setup write compatibility", () => {
  test("MCP create-record flattens legacy fields.theme onto top-level fields for parachute/theme", async () => {
    const { call } = setup();
    const made = await call("create-record", {
      path: "Parachute/Theme",
      types: ["parachute/theme"],
      fields: { theme: { look: "ink", accent: "#123456" } },
      body: "My dark look.",
    });
    expect(made.types).toEqual(["parachute/theme"]);
    expect(made.fields).toEqual({ look: "ink", accent: "#123456" });
    expect("theme" in made.fields).toBe(false);
  });

  test("MCP create-record with legacy parachute-theme type name and fields.theme lands flat as parachute/theme", async () => {
    const { call } = setup();
    const made = await call("create-record", {
      path: "Parachute/Theme",
      types: ["parachute-theme"],
      fields: { theme: { look: "ink", accent: "#123456", corners: "round" } },
    });
    expect(made.types).toEqual(["parachute/theme"]);
    expect(made.fields).toEqual({ look: "ink", accent: "#123456", corners: "round" });
  });

  test("MCP update-record merges legacy fields.theme onto existing parachute/theme without turning it held", async () => {
    const { call } = setup();
    const made = await call("create-record", {
      path: "Parachute/Theme",
      types: ["parachute/theme"],
      fields: { look: "paper", accent: "terracotta", corners: "soft", fonts: { serif: "Georgia", sans: "Inter" } },
    });
    const updated = await call("update-record", {
      id: made.id,
      if_updated_at: made.updatedAt,
      fields: { theme: { look: "ink", accent: "#123456", fonts: { sans: "Space Grotesk" } } },
    });
    expect(updated.types).toEqual(["parachute/theme"]);
    expect(updated.fields).toEqual({
      look: "ink",
      accent: "#123456",
      corners: "soft",
      fonts: { serif: "Georgia", sans: "Space Grotesk" },
    });
    expect("theme" in updated.fields).toBe(false);
  });

  test("explicit top-level incoming keys win over nested fields.theme keys", async () => {
    const { call } = setup();
    const made = await call("create-record", {
      path: "Parachute/Theme",
      types: ["parachute/theme"],
      fields: { theme: { look: "ink", accent: "plum", corners: "round" }, accent: "#123456" },
    });
    expect(made.types).toEqual(["parachute/theme"]);
    expect(made.fields).toEqual({ look: "ink", accent: "#123456", corners: "round" });
  });

  test("updating a parachute/theme that already has a stale fields.theme cleans up the stale wrapper", async () => {
    const { store, call } = setup();
    // Simulate a record left by an earlier unflattened write before this fix
    const seeded = await store.createNote("", {
      path: "Parachute/Theme",
      types: ["parachute/theme"],
      metadata: { look: "paper", theme: { look: "old" } },
      skillAuthority: "owner-below-door",
    });
    const updated = await call("update-record", {
      id: seeded.id,
      if_updated_at: seeded.updatedAt,
      fields: { theme: { look: "ink", accent: "#123456" } },
    });
    expect(updated.types).toEqual(["parachute/theme"]);
    expect(updated.fields).toEqual({ look: "ink", accent: "#123456" });
    expect("theme" in updated.fields).toBe(false);
  });

  test("modern top-level parachute/theme writes continue to work identically and strict validation still catches bad flattened values", async () => {
    const { call } = setup();
    const made = await call("create-record", {
      path: "Parachute/Theme",
      types: ["parachute/theme"],
      fields: { look: "ink", scheme: "dark", accent: "#2f5470", corners: "round", density: "roomy" },
    });
    expect(made.types).toEqual(["parachute/theme"]);
    expect(made.fields).toEqual({ look: "ink", scheme: "dark", accent: "#2f5470", corners: "round", density: "roomy" });

    // Strict validation runs on the flattened values too (corners enum is sharp|soft|round)
    await expect(
      call("update-record", {
        id: made.id,
        if_updated_at: made.updatedAt,
        fields: { theme: { corners: "wavy" } },
      }),
    ).rejects.toThrow(/corners/);
  });

  test("MCP create-record with if_exists update/replace flattens legacy fields.theme", async () => {
    const { call } = setup();
    await call("create-record", {
      path: "Parachute/Theme",
      types: ["parachute/theme"],
      fields: { look: "paper", corners: "soft" },
    });
    const merged = await call("create-record", {
      path: "Parachute/Theme",
      types: ["parachute/theme"],
      if_exists: "update",
      fields: { theme: { look: "ink", accent: "#123456" } },
    });
    expect(merged.types).toEqual(["parachute/theme"]);
    expect(merged.fields).toEqual({ look: "ink", accent: "#123456", corners: "soft" });

    const replaced = await call("create-record", {
      path: "Parachute/Theme",
      types: ["parachute/theme"],
      if_exists: "replace",
      fields: { theme: { look: "paper", accent: "plum" } },
    });
    expect(replaced.types).toEqual(["parachute/theme"]);
    expect(replaced.fields).toEqual({ look: "paper", accent: "plum" });
  });

  test("MCP legacy bundle.theme on parachute/setup flattens safely on create and update", async () => {
    const { call } = setup();
    const created = await call("create-record", {
      path: "Parachute/Setups/daily",
      types: ["parachute/setup"],
      fields: { bundle: { contract: 1, id: "daily", bar: [{ screen: "home" }], theme: { look: "paper", corners: "soft" } } },
    });
    expect(created.types).toEqual(["parachute/setup"]);
    expect(created.fields).toEqual({
      contract: 1,
      slug: "daily",
      bar: [{ screen: "home" }],
      theme: { look: "paper", corners: "soft" },
    });
    expect("bundle" in created.fields).toBe(false);

    const updated = await call("update-record", {
      id: created.id,
      if_updated_at: created.updatedAt,
      fields: { bundle: { theme: { look: "ink", accent: "#123456" } } },
    });
    expect(updated.types).toEqual(["parachute/setup"]);
    expect(updated.fields).toEqual({
      contract: 1,
      slug: "daily",
      bar: [{ screen: "home" }],
      theme: { look: "ink", accent: "#123456", corners: "soft" },
    });
    expect("bundle" in updated.fields).toBe(false);

    // Modern top-level setup theme update works identically
    const modern = await call("update-record", {
      id: created.id,
      if_updated_at: updated.updatedAt,
      fields: { theme: { scheme: "dark" } },
    });
    expect(modern.fields.theme).toEqual({ look: "ink", accent: "#123456", corners: "soft", scheme: "dark" });
  });

  test("REST /api/records POST and PATCH flatten legacy fields.theme and fields.bundle.theme", async () => {
    const { rest } = setup();
    const r1 = await rest("POST", "/records", {
      path: "Parachute/Theme",
      types: ["parachute/theme"],
      fields: { theme: { look: "ink", accent: "#123456" } },
    });
    expect(r1.status).toBe(201);
    const created = (await r1.json()) as any;
    expect(created.types).toEqual(["parachute/theme"]);
    expect(created.fields).toEqual({ look: "ink", accent: "#123456" });

    const r2 = await rest("PATCH", `/records/${created.id}`, {
      if_updated_at: created.updatedAt,
      fields: { theme: { look: "paper", corners: "round" } },
    });
    expect(r2.status).toBe(200);
    const updated = (await r2.json()) as any;
    expect(updated.types).toEqual(["parachute/theme"]);
    expect(updated.fields).toEqual({ look: "paper", accent: "#123456", corners: "round" });

    const s1 = await rest("POST", "/records", {
      path: "Parachute/Setups/work",
      types: ["parachute/setup"],
      fields: { contract: 1, slug: "work", theme: { look: "paper" } },
    });
    expect(s1.status).toBe(201);
    const setupRec = (await s1.json()) as any;

    const s2 = await rest("PATCH", `/records/${setupRec.id}`, {
      if_updated_at: setupRec.updatedAt,
      fields: { bundle: { theme: { look: "ink", accent: "#abcdef" } } },
    });
    expect(s2.status).toBe(200);
    const setupUpdated = (await s2.json()) as any;
    expect(setupUpdated.types).toEqual(["parachute/setup"]);
    expect(setupUpdated.fields).toEqual({
      contract: 1,
      slug: "work",
      theme: { look: "ink", accent: "#abcdef" },
    });
  });

  test("non-theme and non-setup records keep their own fields.theme and fields.bundle untouched", async () => {
    const { call } = setup();
    const note = await call("create-record", {
      path: "Notes/Design",
      types: ["design"],
      fields: { theme: { look: "ink" }, bundle: { name: "kit" } },
    });
    expect(note.fields).toEqual({ theme: { look: "ink" }, bundle: { name: "kit" } });
  });

  test("a setup's own open-top-level `app` or `setup` object is kept as written, not flattened", async () => {
    const { call } = setup();
    const made = await call("create-record", {
      path: "Parachute/Setups/mine",
      types: ["parachute/setup"],
      fields: { contract: 1, slug: "mine", app: { url: "https://x.example" } },
    });
    const updated = await call("update-record", {
      id: made.id,
      if_updated_at: made.updatedAt,
      fields: { setup: { note: "kept" } },
    });
    expect(updated.fields).toEqual({ contract: 1, slug: "mine", app: { url: "https://x.example" }, setup: { note: "kept" } });
  });
});
