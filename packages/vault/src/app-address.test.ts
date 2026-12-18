/**
 * Where a box's app address comes from, and what a box with none says (T-476, app-address.ts). The door contract holds
 * the links of a box that has one; these hold the three sources in order, the honest fallback, and that a key limited
 * to some tags learns nothing from a link.
 */
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdirSync, rmSync, existsSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { writeVaultConfig } from "./config.ts";
import { getVaultStore, clearVaultStoreCache } from "./vault-store.ts";
import { generateScopedMcpTools, getServerInstruction } from "./mcp-tools.ts";
import type { AuthResult } from "./auth.ts";
import { APP_ORIGIN_ENV, resolveAppOrigin, setAppAtRootProbe } from "./app-address.ts";

const known = { hubOrigin: "https://box.example", hubOriginKnown: true };

describe("a box's app address", () => {
  afterEach(() => setAppAtRootProbe(null));

  test("the setting wins; `none` turns links off; a value that isn't an origin gives none", () => {
    setAppAtRootProbe(() => true);
    expect(resolveAppOrigin(known, { [APP_ORIGIN_ENV]: "https://app.example" })).toBe("https://app.example");
    expect(resolveAppOrigin(known, { [APP_ORIGIN_ENV]: "none" })).toBeNull();
    expect(resolveAppOrigin(known, { [APP_ORIGIN_ENV]: "https://app.example/app" })).toBeNull();
    expect(resolveAppOrigin(known, { [APP_ORIGIN_ENV]: "http://app.example" })).toBeNull();
  });

  test("with no setting: the hub's own origin when it serves the Parachute app at its front page, else none", () => {
    expect(resolveAppOrigin(known, {})).toBeNull();
    setAppAtRootProbe(() => true);
    expect(resolveAppOrigin(known, {})).toBe("https://box.example");
    // a box that doesn't know its public origin gives no link: a loopback address opens only on the box itself
    expect(resolveAppOrigin({ hubOrigin: "http://127.0.0.1:1939", hubOriginKnown: false }, {})).toBeNull();
    setAppAtRootProbe(() => false);
    expect(resolveAppOrigin(known, {})).toBeNull();
    setAppAtRootProbe(() => { throw new Error("hub gone"); });
    expect(resolveAppOrigin(known, {})).toBeNull();
  });
});

let tmpHome: string;
const prev: Record<string, string | undefined> = {};
beforeEach(() => {
  tmpHome = join(tmpdir(), `vault-app-address-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(join(tmpHome, "vault", "data"), { recursive: true });
  for (const k of ["PARACHUTE_HOME", APP_ORIGIN_ENV]) prev[k] = process.env[k];
  process.env.PARACHUTE_HOME = tmpHome;
  delete process.env[APP_ORIGIN_ENV];
  clearVaultStoreCache();
});
afterEach(() => {
  clearVaultStoreCache();
  for (const [k, v] of Object.entries(prev)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  if (existsSync(tmpHome)) rmSync(tmpHome, { recursive: true, force: true });
});
function auth(vaultName: string, scopedTags: string[] | null = null, admin = false): AuthResult {
  const scopes = [`vault:${vaultName}:read`, `vault:${vaultName}:write`, ...(admin ? [`vault:${vaultName}:admin`] : [])];
  return { permission: "full", scopes, legacyDerived: false, scoped_tags: scopedTags, vault_name: null, caller_jti: null, actor: "test-user", via: "api" };
}
const tool = (vaultName: string, name: string, scopedTags: string[] | null = null, admin = false) =>
  generateScopedMcpTools(vaultName, auth(vaultName, scopedTags, admin)).find((t) => t.name === name)!;

describe("a box with no web app falls back honestly", () => {
  test("a write's reply has no link, vault-info says there is no app, and the brief is as it was", async () => {
    writeVaultConfig({ name: "v", api_keys: [], created_at: new Date().toISOString() });
    getVaultStore("v");
    const made: any = await tool("v", "create-note").execute({ path: "Tasks/Buy milk", content: "Two litres." });
    expect(made).not.toHaveProperty("link");
    expect(made).not.toHaveProperty("open_in");
    const info: any = await tool("v", "vault-info").execute({});
    expect(info.coordinates.app).toBeNull();
    expect(info.coordinates).not.toHaveProperty("record_link");
    // F-08: vault-info record.system uses 0.9 camelCase names (createdAt/updatedAt), not stale snake_case
    expect(info.record.system).toEqual(["id", "path", "extension", "createdAt", "updatedAt", "createdBy", "lastUpdatedBy"]);
    // the connect-time words don't grow with this: the address is in vault-info, the link in a write's reply
    expect(await getServerInstruction("v", auth("v"))).not.toMatch(/app\.example|No web app/);
  });

  test("the same box, once told where its app is, gives the link, and vault-info names the address", async () => {
    process.env[APP_ORIGIN_ENV] = "https://app.example";
    writeVaultConfig({ name: "v", api_keys: [], created_at: new Date().toISOString() });
    getVaultStore("v");
    const made: any = await tool("v", "create-note").execute({ path: "Tasks/Buy milk", content: "Two litres." });
    expect(made.link).toBe(`https://app.example/v/v/n/${made.id}`);
    const info: any = await tool("v", "vault-info").execute({});
    expect(info.coordinates.app).toBe("https://app.example");
    expect(info.coordinates.record_link).toBe("https://app.example/v/v/n/<id>");
  });
});

describe("a key limited to some tags learns nothing from a link", () => {
  test("an applet record is refused to it without naming the applet; a type it can't see claims nothing; a key that sees both gets both", async () => {
    process.env[APP_ORIGIN_ENV] = "https://app.example";
    writeVaultConfig({ name: "v", api_keys: [], created_at: new Date().toISOString() });
    const store = getVaultStore("v");
    const applet = await store.createNote("export default () => null;", {
      path: "Applets/Seeds",
      // schema 34: an applet is a `parachute/applet` record whose manifest keys sit flat in its fields (`id` is `slug`)
      tags: ["parachute/applet", "task"],
      extension: "tsx",
      metadata: { contract: 2, slug: "seeds", name: "Seeds", access: [{ vault: "here", allow: [{ path: "Seeds/", verbs: ["read"] }] }], opens: [{ type: "seed", path: "Seeds/" }] },
      skillAuthority: "caller-may",
    });
    const seed = await store.createNote("Sow in March.", { path: "Seeds/Marigold", tags: ["task", "seed"] });

    // limited to `task`: since schema 34 such a key can't write a Parachute app record at all, and the refusal names
    // no type and gives no link (before, the write went through and the reply read it as a plain record); the seed's
    // hidden type opens nothing
    let refused: any;
    try { await tool("v", "update-note", ["task"]).execute({ id: applet.id, append: "\n// x" }); } catch (e) { refused = e; }
    expect(refused?.error_type).toBe("builtin_class_forbidden");
    expect(`${refused?.message} ${JSON.stringify(refused)}`).not.toMatch(/parachute\/applet|\/a\/|app\.example/);
    const s: any = await tool("v", "update-note", ["task"]).execute({ id: seed.id, append: "\nx" });
    expect(s.link).toBe(`https://app.example/v/v/n/${seed.id}`);
    expect(s).not.toHaveProperty("open_in");
    // sees the type but not applets: still no applet named
    const t: any = await tool("v", "update-note", ["task", "seed"]).execute({ id: seed.id, append: "\ny" });
    expect(t).not.toHaveProperty("open_in");

    // the owner's admin key: the applet's own link, and the applet that opens the seed
    const open: any = await tool("v", "update-note", null, true).execute({ id: applet.id, append: "\n// y" });
    expect(open.link).toBe(`https://app.example/v/v/a/${applet.id}`);
    const full: any = await tool("v", "update-note").execute({ id: seed.id, append: "\nz" });
    expect(full.open_in).toEqual([{ applet: "Seeds", link: `https://app.example/v/v/a/${applet.id}?note=${seed.id}` }]);
  });
});
