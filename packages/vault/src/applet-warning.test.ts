/**
 * `applet_manifest` (T-476, core/src/applet-record.ts): what the warning must never say, and whom it must not tell.
 * The door contracts (contracts/suites/door/applets.test.ts) hold what a write's reply says; these hold the two rules a
 * black box can't reach cheaply: a manifest the Parachute app runs gets no warning (the shapes below are the app's own
 * shipped manifests' shapes: no `access`, an empty one, several folders, every optional key), and a key limited to some
 * tags isn't told a record carries an `applet` tag it can't see.
 */
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdirSync, rmSync, existsSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { writeVaultConfig } from "./config.ts";
import { getVaultStore, clearVaultStoreCache } from "./vault-store.ts";
import { generateScopedMcpTools } from "./mcp-tools.ts";
import type { AuthResult } from "./auth.ts";
import { appletProblems, appletWarning } from "../core/src/applet-record.ts";

const record = (applet: unknown, more: Record<string, unknown> = {}) => ({ tags: ["applet"], extension: "tsx", content: "export default () => null;", metadata: { applet } as Record<string, unknown>, ...more });

describe("applet_manifest: a manifest the app runs is never warned about", () => {
  test.each([
    ["no access (an applet that reads no folder)", { contract: 2, id: "notes", name: "Notes", glyph: "¶", note: "every vault's newest notes" }],
    ["an empty access", { contract: 2, id: "calendar", name: "Calendar", access: [] }],
    ["one folder", { contract: 2, id: "today", name: "Today", access: [{ vault: "here", allow: [{ path: "Journal/", verbs: ["read", "create"] }] }] }],
    ["several folders and every optional key", {
      contract: 2, id: "people", name: "People", glyph: "☺", note: "your contacts", reach: ["voice"],
      access: [{ vault: "here", allow: [{ path: "People/", verbs: ["read", "create", "update"] }, { path: "Meetings/", verbs: ["read"] }] }],
      search: [{ what: "people", vault: "here", path: "People/" }], screens: [{ id: "home", name: "People" }],
    }],
    ["a name of 40 characters that are two code units each", { contract: 2, id: "seeds", name: "🌱".repeat(40) }],
    ["a name with spaces around it", { contract: 2, id: "seeds", name: `${"A".repeat(38)}    ` }],
    ["verbs in any order", { contract: 2, id: "seeds", name: "Seeds", access: [{ vault: "here", allow: [{ path: "Seeds/", verbs: ["update", "read"] }] }] }],
  ])("%s", (_what, manifest) => {
    expect(appletProblems(record(manifest))).toEqual([]);
    expect(appletWarning(record(manifest))).toBeNull();
  });

  // T-476 appletkit: in two eval runs, Haiku sent 1 applet in 20 with its code escaped twice (the body as stored
  // began `import … from \"react\";\nimport …`, one line). The door took it silently and the app couldn't compile it.
  test("code that arrived escaped twice is named; real code that holds \\n in a string is not", () => {
    const m = { contract: 2, id: "week", name: "Week" };
    const twice = 'import { useState } from \\"react\\";\\nimport { Page } from \\"parachute\\";\\n\\nexport default function Week() { return <Page title=\\"Week\\" />; }';
    expect(twice).not.toContain("\n");
    expect(appletProblems(record(m, { content: twice })).join(" | ")).toMatch(/escaped twice[\s\S]*real line breaks/);
    expect(appletWarning(record(m, { content: twice }))?.code).toBe("applet_manifest");
    // real code: line breaks, and a string that holds the two characters
    const real = 'import { Page } from "parachute";\nconst text = "one\\nexport two";\nexport default function A() { return <Page title={text} />; }\n';
    expect(appletProblems(record(m, { content: real }))).toEqual([]);
    // one real line with no escaped break is small code, not a mistake; an HTML applet is never read this way
    expect(appletProblems(record(m, { content: 'export default function A() { return null; }' }))).toEqual([]);
    expect(appletProblems(record(m, { extension: "html", content: "<p>a\\nimport b</p>" }))).toEqual([]);
    // a minified bundle is one line and may hold the two characters in a regular expression or a string: left alone
    expect(appletProblems(record(m, { content: 'import{a}from"react";const r=/\\nexport\\b/,s="x\\nimport y";export default function A(){return null}' }))).toEqual([]);
    // the advice about sending the whole manifest is given only when the manifest is what's wrong
    expect(appletWarning(record(m, { content: twice }))?.message).not.toMatch(/whole `applet` object/);
    expect(appletWarning(record({ contract: 2, id: "week" }))?.message).toMatch(/whole `applet` object/);
    expect(appletWarning(record(m, { extension: "md" }))?.message).not.toMatch(/whole `applet` object/);
  });

  test("html and jsx are code too; a record without the tag is never looked at", () => {
    const m = { contract: 2, id: "seeds", name: "Seeds" };
    expect(appletProblems(record(m, { extension: "html" }))).toEqual([]);
    expect(appletProblems(record(m, { extension: "jsx" }))).toEqual([]);
    expect(appletProblems({ tags: ["note"], extension: "md", content: "", metadata: { applet: "anything" } })).toEqual([]);
    expect(appletProblems({})).toEqual([]);
  });

  test("what the app refuses is named, and no stored shape makes it throw", () => {
    const said = (manifest: unknown) => appletProblems(record(manifest)).join(" | ");
    expect(said({ id: "seeds", name: "Seeds" })).toMatch(/no `contract`/);
    expect(said({ contract: 1, id: "seeds", name: "Seeds" })).toMatch(/`contract` is the number 2/);
    expect(said({ contract: 2, id: "seeds", name: "A".repeat(41) })).toMatch(/`name`/);
    expect(said({ contract: 2, id: "seeds", name: "Seeds", access: [{ vault: "there", allow: [{ path: "S/", verbs: ["read"] }] }] })).toMatch(/always `"here"`/);
    expect(said({ contract: 2, id: "seeds", name: "Seeds", access: [{ vault: "here", allow: [{ path: "S/", verbs: [] }] }] })).toMatch(/one or more/);
    expect(said({ contract: 2, id: "seeds", name: "Seeds", access: [{ vault: "here", allow: [{ path: "S/", verbs: ["read", "read"] }] }] })).toMatch(/each once/);
    expect(said({ contract: 2, id: "seeds", name: "Seeds", access: [{ vault: "here", allow: [{ path: "S", verbs: ["read"] }] }] })).toMatch(/ending in `\/`/);
    for (const odd of [null, "x", 3, [], [null], { access: "x" }, { access: [null] }, { access: [{ allow: [null] }] }, { access: [{ vault: "here", allow: [{ verbs: "read" }] }] }, { id: 4, name: {}, contract: "2" }]) {
      expect(() => appletProblems(record(odd))).not.toThrow();
      expect(appletProblems(record(odd)).length).toBeGreaterThan(0);
    }
    expect(() => appletProblems({ tags: ["applet"], metadata: null })).not.toThrow();
  });

  // T-476 gptsim: GPT wrote "glyph": "🍽️" (U+1F37D and the variation selector U+FE0F). The app counts U+FE0F as hidden
  // and refused the applet ("glyph must be one visible character"); the write said nothing.
  test("a glyph, name or note with an emoji's hidden selector is named; the plain emoji is not", () => {
    const said = (manifest: unknown) => appletProblems(record(manifest)).join(" | ");
    expect(said({ contract: 2, id: "recipes", name: "Recipe Binder", glyph: "🍽️" })).toMatch(/`glyph` is one character.*U\+FE0F/);
    expect(said({ contract: 2, id: "recipes", name: "Recipes ❤️" })).toMatch(/`name`.*nothing hidden/);
    expect(said({ contract: 2, id: "recipes", name: "Recipes", note: "for the 🍽️ table" })).toMatch(/`note`/);
    expect(said({ contract: 2, id: "recipes", name: "Recipes", glyph: "ab" })).toMatch(/`glyph`/);
    for (const glyph of ["🍽", "☺", "❀", "⌂", "🧁", " ❀ ", "❀ ", "\u00a0❀"]) expect(said({ contract: 2, id: "recipes", name: "Recipes", glyph })).toBe("");
    expect(said({ contract: 2, id: "recipes", name: "Recipes", glyph: "👍🏽" })).toMatch(/`glyph` is one character \(one code point\)/);
  });
});

let tmpHome: string;
let prevHome: string | undefined;
beforeEach(() => {
  tmpHome = join(tmpdir(), `vault-applet-warning-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(join(tmpHome, "vault", "data"), { recursive: true });
  prevHome = process.env.PARACHUTE_HOME;
  process.env.PARACHUTE_HOME = tmpHome;
  clearVaultStoreCache();
});
afterEach(() => {
  clearVaultStoreCache();
  if (prevHome === undefined) delete process.env.PARACHUTE_HOME;
  else process.env.PARACHUTE_HOME = prevHome;
  if (existsSync(tmpHome)) rmSync(tmpHome, { recursive: true, force: true });
});
function tool(vaultName: string, name: string, scopedTags: string[] | null = null) {
  const auth: AuthResult = { permission: "full", scopes: [`vault:${vaultName}:read`, `vault:${vaultName}:write`], legacyDerived: false, scoped_tags: scopedTags, vault_name: null, caller_jti: null, actor: "test-user", via: "api" };
  return generateScopedMcpTools(vaultName, auth).find((t) => t.name === name)!;
}

describe("applet_manifest: a key limited to some tags", () => {
  test("isn't told about an `applet` tag it can't see; a key that sees it, and an unscoped one, are", async () => {
    writeVaultConfig({ name: "v", api_keys: [], created_at: new Date().toISOString() });
    const store = getVaultStore("v");
    const made = await store.createNote("Sow in March.", { path: "Seeds/Marigold", tags: ["task", "applet"] });
    const scoped: any = await tool("v", "update-note", ["task"]).execute({ id: made.id, content: "Sow in April.", force: true });
    expect(scoped.tags).toEqual(["task"]);
    expect(JSON.stringify(scoped)).not.toContain("applet");
    const sees: any = await tool("v", "update-note", ["task", "applet"]).execute({ id: made.id, content: "Sow in May.", force: true });
    expect(sees.warnings).toEqual([expect.objectContaining({ code: "applet_manifest" })]);
    const open: any = await tool("v", "update-note").execute({ id: made.id, content: "Sow in June.", force: true });
    expect(open.warnings).toEqual([expect.objectContaining({ code: "applet_manifest" })]);
  });
});
