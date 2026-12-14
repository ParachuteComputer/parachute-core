/**
 * T-734: `parachute/bundle` became `parachute/setup` with no SCHEMA_VERSION bump, and a setup declares `groups`.
 * A real vault on disk, through REST's note handler and the scoped MCP tools as a connection calls them. Pins:
 * a vault a schema-35 engine wrote, with a `parachute/bundle` type row and records typed with it, opens on this
 * engine with its records moved to `parachute/setup` (content and `updated_at` untouched, no stamp change); reads by
 * either name find them; writes by either name land as `parachute/setup`; `groups` is checked strictly at both doors.
 */
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdirSync, rmSync, existsSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { writeVaultConfig } from "./config.ts";
import { getVaultStore, clearVaultStoreCache } from "./vault-store.ts";
import { generateScopedMcpTools } from "./mcp-tools.ts";
import type { AuthResult } from "./auth.ts";
import { handleNotes } from "./routes.ts";

const V = "setups";
let tmpHome: string;
let prevHome: string | undefined;

beforeEach(() => {
  tmpHome = join(tmpdir(), `vault-t734-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(join(tmpHome, "vault", "data"), { recursive: true });
  prevHome = process.env.PARACHUTE_HOME;
  process.env.PARACHUTE_HOME = tmpHome;
  clearVaultStoreCache();
  writeVaultConfig({ name: V, api_keys: [], created_at: new Date().toISOString() } as any);
});

afterEach(() => {
  clearVaultStoreCache();
  if (prevHome === undefined) delete process.env.PARACHUTE_HOME;
  else process.env.PARACHUTE_HOME = prevHome;
  if (existsSync(tmpHome)) rmSync(tmpHome, { recursive: true, force: true });
});

const auth = (scoped: string[] | null = null): AuthResult =>
  ({
    permission: "full",
    scopes: (scoped ? ["read"] : ["read", "write", "admin"]).map((v) => `vault:${V}:${v}`),
    legacyDerived: false,
    scoped_tags: scoped,
    vault_name: null,
    caller_jti: null,
    actor: "owner-1",
    via: "mcp",
  }) as AuthResult;

async function mcp(scoped: string[] | null = null) {
  const list = await generateScopedMcpTools(V, auth(scoped));
  return (name: string, args: Record<string, unknown>): Promise<any> => {
    const t = list.find((x) => x.name === name);
    if (!t) throw new Error(`not listed: ${name}`);
    return Promise.resolve(t.execute(args));
  };
}

async function refusal(p: Promise<unknown>): Promise<any> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error("expected a refusal");
}

const rest = (method: string, sub: string, body?: unknown) =>
  handleNotes(
    new Request(`http://x/api/notes${sub}`, { method, headers: { "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) }),
    getVaultStore(V),
    sub.split("?")[0]!,
  );

const typesOf = (id: string) =>
  (getVaultStore(V).db.prepare("SELECT type_name FROM record_types WHERE note_id = ? ORDER BY type_name").all(id) as { type_name: string }[]).map((r) => r.type_name);
const builtinRows = () =>
  (getVaultStore(V).db.prepare("SELECT name FROM types WHERE name IN ('parachute/bundle', 'parachute/setup') ORDER BY name").all() as { name: string }[]).map((r) => r.name);
const stamps = () => getVaultStore(V).db.prepare("SELECT version FROM schema_version ORDER BY version").all();

describe("T-734: a schema-35 vault with parachute/bundle records, opened by this engine", () => {
  test("opens cleanly, its records become parachute/setup untouched, and either name reads and writes them", async () => {
    // What a schema-35 engine (before T-734) left on disk: a `parachute/bundle` built-in row, a record typed with it
    // (and a type of the person's own beside it), and a settings record naming the bundle in use.
    const store = getVaultStore(V);
    const made = await store.createNote("My everyday setup.", {
      path: "Parachute/Bundles/daily",
      types: ["parachute/setup"],
      metadata: { contract: 1, slug: "daily", name: "Daily", bar: [{ screen: "home" }] },
    });
    store.db.prepare("INSERT OR IGNORE INTO types (name, origin) VALUES ('pinned', 'user')").run();
    store.db.prepare("INSERT INTO record_types (note_id, type_name) VALUES (?, 'pinned')").run(made.id);
    store.db.prepare("UPDATE types SET name = 'parachute/bundle', description = 'A workspace bundle assembling applets, bar layout, and theme.' WHERE name = 'parachute/setup'").run();
    expect(builtinRows()).toEqual(["parachute/bundle"]);
    expect(typesOf(made.id)).toEqual(["parachute/bundle", "pinned"]);
    const before = store.db.prepare("SELECT content, path, metadata, updated_at, last_updated_by FROM notes WHERE id = ?").get(made.id);
    const stampsBefore = stamps();
    clearVaultStoreCache();

    // 1. Opens with no error and no new stamp; the type row and the record moved to parachute/setup.
    getVaultStore(V);
    expect(stamps()).toEqual(stampsBefore);
    expect(builtinRows()).toEqual(["parachute/setup"]);
    expect(typesOf(made.id)).toEqual(["parachute/setup", "pinned"]);
    expect(getVaultStore(V).db.prepare("SELECT content, path, metadata, updated_at, last_updated_by FROM notes WHERE id = ?").get(made.id)).toEqual(before);
    expect(getVaultStore(V).db.prepare("SELECT origin, hidden, description FROM types WHERE name = 'parachute/setup'").get()).toEqual({
      origin: "builtin",
      hidden: 1,
      description: "A personal setup: bar layout, groups, start screen, and optional theme.",
    });
    // A second open has nothing left to do.
    clearVaultStoreCache();
    getVaultStore(V);
    expect(builtinRows()).toEqual(["parachute/setup"]);

    // 2. Reads: by the new name, and by the old one (an older app build), find the same record, typed parachute/setup.
    const call = await mcp();
    const byNew = await call("query-records", { type: "parachute/setup" });
    const byOld = await call("query-records", { type: "parachute/bundle" });
    expect(JSON.stringify(byNew)).toContain(made.id);
    expect(JSON.stringify(byOld)).toContain(made.id);
    const restOld = await rest("GET", "?type=parachute/bundle");
    expect(restOld.status).toBe(200);
    expect(JSON.stringify(await restOld.json())).toContain(made.id);

    // 3. Writes: the new name, and the old one with a warning, both land as parachute/setup.
    const fresh = await call("create-record", { path: "Parachute/Setups/work", types: ["parachute/setup"], fields: { contract: 1, slug: "work" } });
    expect(typesOf(fresh.id)).toEqual(["parachute/setup"]);
    const old = await call("create-record", { path: "Parachute/Bundles/weekend", types: ["parachute/bundle"], fields: { contract: 1, slug: "weekend" } });
    expect(typesOf(old.id)).toEqual(["parachute/setup"]);
    expect(JSON.stringify(old)).toContain("legacy_platform_name");
    const oldRest = await rest("POST", "", { path: "Parachute/Bundles/travel", content: "", types: ["parachute/bundle"], metadata: { contract: 1, slug: "travel" } });
    expect(oldRest.status).toBe(201);
    expect(typesOf(((await oldRest.json()) as any).id)).toEqual(["parachute/setup"]);
    // slugs stay unique across the rename: an old record's slug is taken, by either name
    const taken = await refusal(call("create-record", { path: "Parachute/Setups/daily2", types: ["parachute/bundle"], fields: { contract: 1, slug: "daily" } }));
    expect(JSON.stringify(taken)).toMatch(/slug/);

    // a key scoped to the old name (minted before the rename) still reaches the setups, and nothing else
    const plain = await call("create-record", { path: "Notes/plain", content: "not a setup" });
    const narrow = await mcp(["parachute/bundle"]);
    const seen = JSON.stringify(await narrow("query-records", { path_prefix: "Parachute/" }));
    expect(seen).toContain(made.id);
    expect(JSON.stringify(await narrow("query-records", {}))).not.toContain(plain.id);

    // settings: `setup` and the older `bundle` are both accepted
    const settings = await call("create-record", { path: "Parachute/Settings", types: ["parachute/settings"], fields: { setup: "daily", bundle: "daily" } });
    expect(typesOf(settings.id)).toEqual(["parachute/settings"]);
  });
});

describe("T-734: a setup's groups at the doors", () => {
  const groups = [
    { name: "Garden", glyph: "🌱", places: [{ hub: "https://hub.example.test", vault: V, applet: "seeds" }, { screen: "connect" }, { shipped: "inbox" }] },
  ];

  test("MCP: valid groups are kept with no warning; an unknown key in a group or a place is refused", async () => {
    const call = await mcp();
    const ok = await call("create-record", { path: "Parachute/Setups/daily", types: ["parachute/setup"], fields: { contract: 1, slug: "daily", bar: [{ screen: "home" }], groups } });
    expect(JSON.stringify(ok.warnings ?? [])).not.toMatch(/near_name|groups/);
    expect(JSON.parse((getVaultStore(V).db.prepare("SELECT metadata FROM notes WHERE id = ?").get(ok.id) as { metadata: string }).metadata).groups).toEqual(groups);

    const inGroup = await refusal(call("create-record", { path: "Parachute/Setups/a", types: ["parachute/setup"], fields: { contract: 1, slug: "a", groups: [{ name: "G", colour: "green" }] } }));
    expect(JSON.stringify(inGroup)).toContain("groups[0].colour");
    const inPlace = await refusal(call("update-record", { force: true, id: ok.id, fields: { groups: [{ name: "G", places: [{ vault: V, applet: "x", label: "X" }] }] } }));
    expect(JSON.stringify(inPlace)).toContain("groups[0].places[0].label");
    // the applet recipe's own call (build-recipes.ts, "Putting it on their bar") goes through as written
    const recipe = await call("update-record", {
      id: ok.id,
      if_updated_at: ok.updatedAt ?? ok.updated_at,
      fields: {
        bar: [{ screen: "home" }, { vault: V, applet: "tasks" }],
        groups: [{ name: "Garden", glyph: "🌱", places: [{ vault: V, applet: "seeds" }, { vault: V, applet: "harvest" }] }],
      },
    });
    expect(JSON.stringify(recipe.warnings ?? [])).not.toMatch(/near_name|groups|bar/);
    const noName = await refusal(call("update-record", { force: true, id: ok.id, fields: { groups: [{ glyph: "x" }] } }));
    expect(JSON.stringify(noName)).toContain("groups[0].name");
  });

  test("REST: the same, through the note handler", async () => {
    const ok = await rest("POST", "", { path: "Parachute/Setups/daily", content: "", types: ["parachute/setup"], metadata: { contract: 1, slug: "daily", groups } });
    expect(ok.status).toBe(201);
    const body = (await ok.json()) as any;
    expect(JSON.stringify(body.warnings ?? [])).not.toMatch(/near_name|groups/);
    const bad = await rest("POST", "", { path: "Parachute/Setups/b", content: "", types: ["parachute/setup"], metadata: { contract: 1, slug: "b", groups: [{ name: "G", places: [{ screen: "settings" }] }] } });
    expect(bad.status).toBe(422);
    expect(JSON.stringify(await bad.json())).toContain("groups[0].places[0].screen");
  });
});
