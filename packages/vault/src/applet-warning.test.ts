/**
 * `applet_manifest` (T-476, core/src/applet-record.ts): what the warning must never say, and whom it must not tell.
 * The door contracts (contracts/suites/door/applets.test.ts) hold what a write's reply says; these hold the two rules a
 * black box can't reach cheaply: a manifest the Parachute app runs gets no warning (the shapes below are the app's own
 * shipped manifests' shapes: no `access`, an empty one, several folders, every optional key), and a key limited to some
 * tags isn't told a record carries a `parachute/applet` type it can't see (schema 34: the manifest's keys are flat in
 * `fields`, `id` renamed `slug`).
 */
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdirSync, rmSync, existsSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { writeVaultConfig } from "./config.ts";
import { getVaultStore, clearVaultStoreCache } from "./vault-store.ts";
import { generateScopedMcpTools } from "./mcp-tools.ts";
import type { AuthResult } from "./auth.ts";
import { appletAdvice, appletProblems, appletWarning } from "../core/src/applet-record.ts";
import { openingApplets } from "../core/src/app-links.ts";

// Schema 34 (spec §4.3): a `parachute/applet` carries its manifest's keys flat in `fields`, `id` renamed `slug`.
const record = (manifest: unknown, more: Record<string, unknown> = {}) => ({ tags: ["parachute/applet"], extension: "tsx", content: "export default () => null;", metadata: manifest as Record<string, unknown>, ...more });

describe("applet_manifest: a manifest the app runs is never warned about", () => {
  test.each([
    ["no access (an applet that reads no folder)", { contract: 2, slug: "notes", name: "Notes", glyph: "¶", note: "every vault's newest notes" }],
    ["an empty access", { contract: 2, slug: "calendar", name: "Calendar", access: [] }],
    ["one folder", { contract: 2, slug: "today", name: "Today", access: [{ vault: "here", allow: [{ path: "Journal/", verbs: ["read", "create"] }] }] }],
    ["several folders and every optional key", {
      contract: 2, slug: "people", name: "People", glyph: "☺", note: "your contacts", reach: ["voice"],
      access: [{ vault: "here", allow: [{ path: "People/", verbs: ["read", "create", "update"] }, { path: "Meetings/", verbs: ["read"] }] }],
      search: [{ what: "people", vault: "here", path: "People/" }], screens: [{ id: "home", name: "People" }],
    }],
    ["a name of 40 characters that are two code units each", { contract: 2, slug: "seeds", name: "🌱".repeat(40) }],
    ["a name with spaces around it", { contract: 2, slug: "seeds", name: `${"A".repeat(38)}    ` }],
    ["verbs in any order", { contract: 2, slug: "seeds", name: "Seeds", access: [{ vault: "here", allow: [{ path: "Seeds/", verbs: ["update", "read"] }] }] }],
  ])("%s", (_what, manifest) => {
    expect(appletProblems(record(manifest))).toEqual([]);
    expect(appletWarning(record(manifest))).toBeNull();
  });

  // T-476 appletkit: in two eval runs, Haiku sent 1 applet in 20 with its code escaped twice (the body as stored
  // began `import … from \"react\";\nimport …`, one line). The door took it silently and the app couldn't compile it.
  test("code that arrived escaped twice is named; real code that holds \\n in a string is not", () => {
    const m = { contract: 2, slug: "week", name: "Week" };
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
    // the advice about how to fix the manifest (schema 34: fields merge at any depth, spec §2.6) only when the manifest is what's wrong
    expect(appletWarning(record(m, { content: twice }))?.message).not.toMatch(/sending only the fields that change/);
    expect(appletWarning(record({ contract: 2, slug: "week" }))?.message).toMatch(/sending only the fields that change/);
    expect(appletWarning(record(m, { extension: "md" }))?.message).not.toMatch(/sending only the fields that change/);
  });

  test("html and jsx are code too; a record without the tag is never looked at", () => {
    const m = { contract: 2, slug: "seeds", name: "Seeds" };
    expect(appletProblems(record(m, { extension: "html" }))).toEqual([]);
    expect(appletProblems(record(m, { extension: "jsx" }))).toEqual([]);
    expect(appletProblems({ tags: ["note"], extension: "md", content: "", metadata: { applet: "anything", contract: 1, slug: "Bad ID" } })).toEqual([]);
    // the plain word `applet` is no longer the platform's (spec §5.1): a record carrying it is not an applet
    expect(appletProblems({ tags: ["applet"], extension: "md", content: "", metadata: { contract: 2 } })).toEqual([]);
    expect(appletProblems({})).toEqual([]);
  });

  test("what the app refuses is named, and no stored shape makes it throw", () => {
    const said = (manifest: unknown) => appletProblems(record(manifest)).join(" | ");
    expect(said({ slug: "seeds", name: "Seeds" })).toMatch(/no `contract`/);
    expect(said({ contract: 1, slug: "seeds", name: "Seeds" })).toMatch(/`contract` is the number 2/);
    expect(said({ contract: 2, slug: "seeds", name: "A".repeat(41) })).toMatch(/`name`/);
    expect(said({ contract: 2, slug: "seeds", name: "Seeds", access: [{ vault: "there", allow: [{ path: "S/", verbs: ["read"] }] }] })).toMatch(/always `"here"`/);
    expect(said({ contract: 2, slug: "seeds", name: "Seeds", access: [{ vault: "here", allow: [{ path: "S/", verbs: [] }] }] })).toMatch(/one or more/);
    expect(said({ contract: 2, slug: "seeds", name: "Seeds", access: [{ vault: "here", allow: [{ path: "S/", verbs: ["read", "read"] }] }] })).toMatch(/each once/);
    expect(said({ contract: 2, slug: "seeds", name: "Seeds", access: [{ vault: "here", allow: [{ path: "S", verbs: ["read"] }] }] })).toMatch(/ending in `\/`/);
    for (const odd of [null, "x", 3, [], [null], { access: "x" }, { access: [null] }, { access: [{ allow: [null] }] }, { access: [{ vault: "here", allow: [{ verbs: "read" }] }] }, { slug: 4, name: {}, contract: "2" }]) {
      expect(() => appletProblems(record(odd))).not.toThrow();
      expect(appletProblems(record(odd)).length).toBeGreaterThan(0);
    }
    expect(() => appletProblems({ tags: ["parachute/applet"], metadata: null })).not.toThrow();
  });

  // T-476 gptsim: GPT wrote "glyph": "🍽️" (U+1F37D and the variation selector U+FE0F). The app counts U+FE0F as hidden
  // and refused the applet ("glyph must be one visible character"); the write said nothing.
  test("a glyph, name or note with an emoji's hidden selector is named; the plain emoji is not", () => {
    const said = (manifest: unknown) => appletProblems(record(manifest)).join(" | ");
    expect(said({ contract: 2, slug: "recipes", name: "Recipe Binder", glyph: "🍽️" })).toMatch(/`glyph` is one character.*U\+FE0F/);
    expect(said({ contract: 2, slug: "recipes", name: "Recipes ❤️" })).toMatch(/`name`.*nothing hidden/);
    expect(said({ contract: 2, slug: "recipes", name: "Recipes", note: "for the 🍽️ table" })).toMatch(/`note`/);
    expect(said({ contract: 2, slug: "recipes", name: "Recipes", glyph: "ab" })).toMatch(/`glyph`/);
    for (const glyph of ["🍽", "☺", "❀", "⌂", "🧁", " ❀ ", "❀ ", "\u00a0❀"]) expect(said({ contract: 2, slug: "recipes", name: "Recipes", glyph })).toBe("");
    expect(said({ contract: 2, slug: "recipes", name: "Recipes", glyph: "👍🏽" })).toMatch(/`glyph` is one character \(one code point\)/);
  });

  // T-591: an applet the app runs but runs wrong is told so at the write, and is still offered (app-links.ts reads
  // appletProblems only): `fields.opens` naming a folder without `"read"`, or `queryRecords({...})` with a key the
  // kit drops or throws on.
  const opener = (allow: unknown[], opensPath = "Sessions/") => ({
    tags: ["parachute/applet"], extension: "tsx", content: "export default () => null;",
    metadata: { contract: 2, slug: "sessions", name: "Sessions", ...(allow.length ? { access: [{ vault: "here", allow }] } : {}), opens: [{ type: "session", path: opensPath }] },
  });
  test("an opens folder with no read grant is advice, not a problem; a read on it or its parent clears it", () => {
    const broken = opener([{ path: "Sessions/", verbs: ["create"] }]);
    expect(appletProblems(broken)).toEqual([]);
    expect(appletAdvice(broken).join(" | ")).toMatch(/`fields\.opens` names `Sessions\/`, which has no `"read"`/);
    const warn = appletWarning(broken);
    expect(warn?.code).toBe("applet_manifest");
    expect(warn?.message).toMatch(/^The Parachute app runs this applet, but `fields\.opens`/);
    expect(warn?.message).toMatch(/sending only the fields that change/);
    expect(appletAdvice(opener([]))).toHaveLength(1);
    expect(appletAdvice(opener([{ path: "Other/", verbs: ["read"] }]))).toHaveLength(1);
    expect(appletAdvice(opener([{ path: "Sessions/", verbs: ["read", "create"] }]))).toEqual([]);
    expect(appletAdvice(opener([{ path: "Work/", verbs: ["read"] }], "Work/Sessions/"))).toEqual([]);
    expect(appletWarning(opener([{ path: "Sessions/", verbs: ["read", "create"] }]))).toBeNull();
  });

  test("queryRecords with a key the kit doesn't read is advice; the kit's keys (including type) and the route's string parameters are not", async () => {
    const m = { contract: 2, slug: "sessions", name: "Sessions", access: [{ vault: "here", allow: [{ path: "Sessions/", verbs: ["read"] }] }] };
    const said = (content: string) => appletAdvice(record(m, { content })).join(" | ");
    // `type` is natively supported by the kit (ParachuteComputer/parachute #337)
    expect(said(`import { vault } from "parachute";\nexport default function A() { vault.queryRecords({ type: "book" }); return null; }\n`)).toBe("");
    expect(said(`vault.queryRecords<Session>({ type: "session" })`)).toBe("");
    // include_body: true throws in the kit (a non-string unknown key); folder and prefix are dropped
    const bad = `import { vault } from "parachute";\nexport default function A() { vault.queryRecords({ folder: "Sessions/", prefix: "S/", include_body: true }); return null; }\n`;
    expect(said(bad)).toContain("`folder` (use `pathPrefix`)");
    expect(said(bad)).toContain("`prefix` (use `pathPrefix`)");
    expect(said(bad)).toContain("`include_body` (use `includeBody`)");
    expect(appletProblems(record(m, { content: bad }))).toEqual([]);
    const warn = appletWarning(record(m, { content: bad }));
    expect(warn?.message).toMatch(/^The Parachute app runs this applet, but the code calls `queryRecords`/);
    expect(warn?.message).not.toMatch(/sending only the fields that change/);
    // and it is still offered to open what it opens
    const opening = { id: "a1", ...record(m, { content: bad }), metadata: { ...m, opens: [{ type: "session", path: "Sessions/" }] } };
    expect(openingApplets([opening]).map((a) => a.id)).toEqual(["a1"]);
    // a string passes through to GET /api/notes, which reads path_prefix
    expect(said(`vault.queryRecords({ path_prefix: "Sessions/" })`)).toBe("");
    // nested objects, template literals, comments and strings that mention queryRecords, spreads
    const valid = `import { vault } from "parachute";
// vault.queryRecords({ bogus_in_comment: true })
const hint = "vault.queryRecords({ bogus_in_string: 1 })";
export default function A() {
  const sub = "2026", more = {};
  vault.queryRecords({
    type: "session",
    pathPrefix: \`Sessions/\${sub}/\`,
    fields: { status: "open", custom_nested_key: { eq: 1 } },
    date: { field: "due", from: "2026-01-01" },
    includeFields: true, includeBody: true, includeLinks: true,
    orderBy: "due", sort: "desc", limit: Math.min(50, 100), offset: 0, search: "hello",
    ...more,
  });
  return null;
}
`;
    expect(said(valid)).toBe("");
    // an apostrophe in JSX text doesn't hide a later call; a type argument doesn't either; a prototype name is a key
    expect(said(`const A = () => <p>You don't have any yet</p>;\nvault.queryRecords({ folder: "Sessions/" });`)).toContain("`folder`");
    expect(said(`vault.queryRecords<Session>({ folder: "Sessions/" })`)).toContain("`folder` (use `pathPrefix`)");
    expect(said(`vault.queryRecords({ constructor: 1 })`)).toMatch(/`constructor`; it reads/);
    // nor a quote in a regular expression, or after a closing tag
    expect(said(`const clean = (s) => s.replace(/'/g, "");\nvault.queryRecords({ folder: "A/" });`)).toContain("`folder`");
    expect(said(`const A = () => <p><b>Tom</b>'s list</p>;\nvault.queryRecords({ folder: "A/" });`)).toContain("`folder`");
    expect(said(`const half = total / 2; const r = x / y;\nvault.queryRecords({ pathPrefix: "A/", limit: half });`)).toBe("");
    // a route parameter is read as a string; another literal makes the kit throw
    expect(said(`vault.queryRecords({ include_content: true, search: q })`)).toContain("`include_content` (use `includeContent`)");
    expect(said(`vault.queryRecords({ include_content: "true", order_by: field })`)).toBe("");
    expect(said(`vault.queryRecords({ pathPrefix: "Tasks/", "meta[status]": "open", "meta[due][lt]": today })`)).toBe("");
    // an html applet's code isn't scanned
    expect(appletAdvice(record(m, { extension: "html", content: "<script>vault.queryRecords({ folder: 1 })</script>" }))).toEqual([]);
    // the worked examples the docs tool serves get no warning
    const { APPLET_EXAMPLES_LIST } = await import("../core/src/build-recipes.ts");
    for (const ex of APPLET_EXAMPLES_LIST) {
      const r = { tags: [...ex.record.types], extension: ex.record.extension, content: ex.code, metadata: ex.record.fields as unknown as Record<string, unknown> };
      expect(appletWarning(r), ex.title).toBeNull();
    }
  });

  // T-591 Round 2: an applet claiming `fields.opens` that calls `link.open(...)` without `onOpen` routes taps right
  // back into itself and shows nothing. Non-blocking advice only: never refuses or hides the applet from `openingApplets`.
  test("opens + link.open without onOpen emits non-blocking advice; valid combinations do not", () => {
    const m = { contract: 2, slug: "clients", name: "Clients", access: [{ vault: "here", allow: [{ path: "Clients/", verbs: ["read"] }] }] };
    const opens = [{ type: "client", path: "Clients/" }];
    const withOpens = (content: string, extra: Record<string, unknown> = {}) =>
      ({ tags: ["parachute/applet"], extension: "tsx", content, metadata: { ...m, opens }, ...extra });

    const loopCode = `import { List, Page, link } from "parachute";
export default function Clients({ items }: { items: { id: string; title: string }[] }) {
  return <Page title="Clients"><List label="Clients" rows={items.map((c) => ({ key: c.id, title: c.title, onPress: () => link.open(c) }))} /></Page>;
}`;
    // 1. opens + link.open(...) + no onOpen -> warns, does NOT block or hide from appletProblems/openingApplets
    const looping = withOpens(loopCode);
    expect(appletProblems(looping)).toEqual([]);
    expect(appletAdvice(looping)).toHaveLength(1);
    expect(appletAdvice(looping)[0]).toMatch(/`link\.open`[\s\S]*`fields\.opens`[\s\S]*`onOpen`[\s\S]*Vault/);
    const warn = appletWarning(looping);
    expect(warn?.code).toBe("applet_manifest");
    expect(warn?.message).toMatch(/^The Parachute app runs this applet, but the code calls `link\.open`/);
    expect(warn?.message).not.toMatch(/sending only the fields that change/);
    expect(openingApplets([{ id: "c1", ...looping }]).map((a) => a.id)).toEqual(["c1"]);

    // 2. opens + link.open(...) + onOpen present -> NO warning
    const handled = withOpens(`import { link, onOpen } from "parachute";
onOpen((rec) => console.log(rec));
export default function Clients({ c }: any) { return <button onClick={() => link.open(c)} />; }`);
    expect(appletAdvice(handled)).toEqual([]);
    expect(appletWarning(handled)).toBeNull();

    const appHandled = withOpens(`import { app, link } from "parachute";
app.onOpen((rec) => console.log(rec));
export default function Clients({ c }: any) { return <button onClick={() => link.open(c)} />; }`);
    expect(appletAdvice(appHandled)).toEqual([]);
    expect(appletWarning(appHandled)).toBeNull();

    // 3. opens without link.open(...) -> NO warning
    const noLinkOpen = withOpens(`import { Page } from "parachute";
export default function Clients() { return <Page title="Clients" />; }`);
    expect(appletAdvice(noLinkOpen)).toEqual([]);
    expect(appletWarning(noLinkOpen)).toBeNull();

    // 4. link.open(...) without opens (or empty opens) -> NO warning
    expect(appletAdvice(record(m, { content: loopCode }))).toEqual([]);
    expect(appletWarning(record(m, { content: loopCode }))).toBeNull();
    expect(appletAdvice({ tags: ["parachute/applet"], extension: "tsx", content: loopCode, metadata: { ...m, opens: [] } })).toEqual([]);

    // Comments, strings, optional chaining, identifier boundaries, JSX apostrophes, and HTML applets
    expect(appletAdvice(withOpens(`// link.open(c)\nconst s = "link.open(c)";\nexport default () => null;`))).toEqual([]);
    expect(appletAdvice(withOpens(`unlink.open(c);\nlink.openModal(c);\nexport default () => null;`))).toEqual([]);
    expect(appletAdvice(withOpens(`// TODO: add onOpen\nconst A = () => <p>Client's card</p>;\nlink.open(c);`))).toHaveLength(1);
    expect(appletAdvice(withOpens(`link?.open(c);`))).toHaveLength(1);
    expect(appletAdvice(withOpens(`link.open?.(c);`))).toHaveLength(1);
    expect(appletAdvice(withOpens(`<script>link.open(c)</script>`, { extension: "html" }))).toEqual([]);

    // only a call registers a handler: an unused import or a component's own `onOpen` prop doesn't
    expect(appletAdvice(withOpens(`import { link, onOpen } from "parachute";\n${loopCode}`))).toHaveLength(1);
    expect(appletAdvice(withOpens(`const A = () => <Sheet onOpen={() => setOpen(true)} />;\nlink.open(c);`))).toHaveLength(1);
    expect(appletAdvice(withOpens(`useEffect(() => uni.onOpen(show), []);\nlink.open(c);`))).toEqual([]);
    // someone else's `link` isn't the kit's
    expect(appletAdvice(withOpens(`row.link.open(c);`))).toEqual([]);
    // `opens` the app ignores (no "read" on its folder, or no folder entry): the tap opens in Vault, so only the read advice
    const unread = { tags: ["parachute/applet"], extension: "tsx", content: loopCode, metadata: { ...m, access: [{ vault: "here", allow: [{ path: "Other/", verbs: ["read"] }] }], opens } };
    expect(appletAdvice(unread)).toHaveLength(1);
    expect(appletAdvice(unread)[0]).toMatch(/no `"read"`/);
    expect(appletAdvice(withOpens(loopCode, { metadata: { ...m, opens: ["Clients/"] } }))).toEqual([]);
    // the app refuses an `opens` entry with no type, so it opens nothing and the tap goes to Vault
    expect(appletAdvice(withOpens(loopCode, { metadata: { ...m, opens: [{ path: "Clients/" }] } }))).toEqual([]);
    // a declared function registers nothing
    expect(appletAdvice(withOpens(`function onOpen(r) { show(r); }\nlink.open(c);`))).toHaveLength(1);
    expect(appletAdvice(withOpens(`props.onOpen(c);\nlink.open(c);`))).toHaveLength(1);
    expect(appletAdvice(withOpens(`uni?.onOpen(show);\napp?.onOpen?.(show);\nlink.open(c);`))).toEqual([]);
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
function tool(vaultName: string, name: string, scopedTags: string[] | null = null, admin = false) {
  const scopes = [`vault:${vaultName}:read`, `vault:${vaultName}:write`, ...(admin ? [`vault:${vaultName}:admin`] : [])];
  const auth: AuthResult = { permission: "full", scopes, legacyDerived: false, scoped_tags: scopedTags, vault_name: null, caller_jti: null, actor: "test-user", via: "api" };
  return generateScopedMcpTools(vaultName, auth).find((t) => t.name === name)!;
}

describe("applet_manifest: a key limited to some tags", () => {
  // Schema 34 (spec §2.4, §4.3): the applet is the built-in type `parachute/applet`; a scope names it exactly. The record
  // is a markdown note (no code extension), so the app can't run it and the warning has something to say.
  test("isn't told about a `parachute/applet` type it can't see; a key that sees it, and an unscoped one, are", async () => {
    writeVaultConfig({ name: "v", api_keys: [], created_at: new Date().toISOString() });
    const store = getVaultStore("v");
    const made = await store.createNote("Sow in March.", { path: "Seeds/Marigold", tags: ["task"], types: ["parachute/applet"], metadata: { contract: 2, slug: "marigold", name: "Marigold" }, skillAuthority: "caller-may" });
    // a tag-scoped key may not write an admin-class applet record, so the write is refused; its read and its
    // refusal still never name the type it can't see
    const read: any = await tool("v", "query-notes", ["task"]).execute({ id: made.id });
    expect(read.tags).toEqual(["task"]);
    expect(JSON.stringify(read)).not.toContain("applet");
    const scoped = await (tool("v", "update-note", ["task"]).execute({ id: made.id, content: "Sow in April.", force: true }) as Promise<unknown>).then(() => null, (e) => e as { error_type?: string; message?: string });
    expect(scoped?.error_type).toBe("builtin_class_forbidden");
    expect(JSON.stringify({ ...scoped, message: scoped?.message })).not.toContain("applet");
    // a key that sees the type is tag-scoped too: refused the same way (it was told the warning before schema 34)
    const sees = await (tool("v", "update-note", ["task", "parachute/applet"]).execute({ id: made.id, content: "Sow in May.", force: true }) as Promise<unknown>).then(() => null, (e) => e as { error_type?: string });
    expect(sees?.error_type).toBe("builtin_class_forbidden");
    // an unscoped write key without admin is refused with applet_needs_admin (T-685)
    const nonAdmin = await (tool("v", "update-note").execute({ id: made.id, content: "Sow in May.", force: true }) as Promise<unknown>).then(() => null, (e) => e as { error_type?: string });
    expect(nonAdmin?.error_type).toBe("applet_needs_admin");
    const open: any = await tool("v", "update-note", null, true).execute({ id: made.id, content: "Sow in June.", force: true });
    expect(open.warnings).toEqual([expect.objectContaining({ code: "applet_manifest" })]);
  });
});
