// The applet recipe's companions (T-476; Aaron, 12-01): an AI asked for an applet is handed one place to look for
// every part, the rule for each thing people ask for, and whole applets to copy from, on both channels (the skill and
// the `docs` tool), and the three texts agree with each other.
import { describe, expect, test } from "bun:test";
import { APPLET_PART_NAMES, APPLET_PARTS, APPLET_PARTS_FROM } from "./applet-parts.generated.ts";
import { APPLET_EXAMPLES_LIST, APPLET_RECIPE, appletExamples, appletLook, BUILD_TOPICS, CHANGE_THE_LOOK_RECIPE, DOCS_APPLET_LINKS, FRAME_RECIPE, pageOrApplet, THEME_AND_LOOKS_RECIPE, WEBSITE_RECIPE } from "./build-recipes.ts";
import { Database } from "bun:sqlite";
import { BUILTINS, validateBuiltinRecord } from "./builtin-types.ts";
import { generateMcpTools } from "./mcp.ts";
import { shapeRecordSurface } from "./mcp-surface.ts";
import { BunSqliteStore } from "./store.ts";
import { OFFLINE_PAGES } from "./docs-tool.ts";
import { pagesAndAppletsFiles } from "./skill-files.ts";
import { transform } from "sucrase";

const partsIn = (code: string) => (/import\s*\{([^}]*)\}\s*from\s*"parachute"/.exec(code)?.[1] ?? "").split(",").map((s) => s.trim()).filter(Boolean);

describe("the applet recipe's parts and examples", () => {
  test("the skill carries the catalogue and the examples, and the recipe links to both", () => {
    const files = pagesAndAppletsFiles();
    expect(Object.keys(files).sort()).toEqual(["SKILL.md", "applet-examples.md", "applet-parts.md", "applet.md", "change-the-look.md", "change-your-frame.md", "live-page.md", "theme-and-looks.md", "website.md"]);
    // T-798, T-800: the choosing page links its website and look recipes as files, not docs topics
    expect(files["SKILL.md"]).toContain("(website.md)");
    expect(files["SKILL.md"]).toContain("(change-the-look.md)");
    expect(files["applet.md"]).toContain("(applet-parts.md)");
    expect(files["applet.md"]).toContain("(applet-examples.md)");
    expect(files["applet-examples.md"]).toContain("(applet-parts.md)");
    // a link in a skill file is to a file the skill has
    for (const [name, text] of Object.entries(files)) for (const m of text.matchAll(/\]\(([\w-]+\.md)\)/g)) expect(Object.keys(files), `${name} links ${m[1]}`).toContain(m[1]!);
  });

  test("the docs tool serves the same three, for a client that reads no skills", () => {
    expect(OFFLINE_PAGES[BUILD_TOPICS.applet]?.body).toBe(APPLET_RECIPE);
    expect(OFFLINE_PAGES[BUILD_TOPICS.parts]?.body).toBe(APPLET_PARTS);
    expect(OFFLINE_PAGES[BUILD_TOPICS.examples]?.body).toBe(appletExamples(DOCS_APPLET_LINKS));
    expect(APPLET_RECIPE).toContain(`docs {topic: "${BUILD_TOPICS.parts}"}`);
    expect(APPLET_RECIPE).toContain(`docs {topic: "${BUILD_TOPICS.examples}"}`);
    // no skill-file link in the docs copy: a docs page has no files beside it
    expect(APPLET_RECIPE).not.toMatch(/\]\(applet-[\w-]+\.md\)/);
  });

  test("the recipe says how a person's own part is shared (a component) and how a big applet is several files", () => {
    expect(APPLET_RECIPE).toContain("## Your own parts, and big applets");
    expect(APPLET_RECIPE).toMatch(/import SeedOrder from\s+"component:seed-order"/);
    expect(APPLET_RECIPE).toMatch(/import \{ Shelf \} from\s+"\.\/shelf"/);
    const own = APPLET_RECIPE.slice(APPLET_RECIPE.indexOf("## Your own parts, and big applets"), APPLET_RECIPE.indexOf("## A whole one"));
    // a folder needs the level that reads one, and its limits are the app's (src/applet/imports.ts MAX_FILES)
    expect(own).toMatch(/"needs": 13/);
    expect(own).toMatch(/24 files at most/);
    // the parts are named where an AI reaches for a status, a figure, progress and an icon
    const look = appletLook(DOCS_APPLET_LINKS);
    for (const part of ["<Tag", "<Meter", "<Icon", "`Lead`", "`StatGrid`", "`Ring`", "`Board`", "`Split`", "`Timeline`", "`Month`", "`Facts`", "`Callout`"]) expect(look, part).toContain(part);
    // where it sends an AI to a newer part, it says what the record then needs; and no part of the kit is drawn by hand
    expect(look).toMatch(/- \*\*24:\*\* `Section`, `Lead`, `Callout`, `Facts`, `Spark`, `Bars`, `Ring`, `num`/);
    expect(look).toMatch(/- \*\*25:\*\* `Trend`, `Board`, `Timeline` and `Month`; `Lead`'s `plain`[\s\S]*`when.monthShort`,\s+`.weekday`[\s\S]*the 85 icons/);
    expect(look).not.toMatch(/figure set large|<svg|strokeWidth|KPI strip/i);
    // a Meter is drawn with its real props (value, of), never a max of its own
    for (const m of look.matchAll(/<Meter\b[^>]*>/g)) { expect(m[0]).toMatch(/\bof=/); expect(m[0]).not.toMatch(/\bmax=/); }
  });

  test("the recipe says what to build each common ask with, and to leave the look to the person", () => {
    const look = appletLook(DOCS_APPLET_LINKS);
    expect(APPLET_RECIPE).toContain(look);
    for (const ask of ["a dashboard", "a chart", "a status tag", "a progress bar", "a board", "a list and a detail", "a history", "a calendar", "a form", "an icon"]) expect(look, ask).toContain(`| ${ask}`);
    // T-1256 (Kit v2.5): composition first, from the app's guide. The T-685 hand-drawn KPI strips, SVG rings and
    // split-pane CSS gave way to parts; a layout of one's own uses the kit's classes and type roles.
    expect(APPLET_RECIPE).not.toMatch(/no CSS at all/i);
    expect(APPLET_RECIPE).not.toMatch(/Never a flex box/i);
    expect(look).not.toContain("The 7 craft rules");
    expect(look).not.toContain("Quick layout cookbook");
    for (const cls of ["pa-stack", "pa-cluster", "pa-aside", "pa-cols", "pa-t-display", "pa-t-num"]) expect(look, cls).toContain(cls);
    expect(look).toContain("never a `font:` of your own");
    expect(look).toContain("### What to leave out");
    for (const out of ["a card inside a card", "a second `primary` button", "made-up sample rows", "says only \"Nothing yet\""]) expect(look, out).toContain(out);
    expect(look).toMatch(/The look is the person's/);
    // one applet's own colour: wrapped for Daylight (`data-daylight`) and only ever as a theme variable's value; a
    // layout of its own is on the tokens alone
    const css = [...look.matchAll(/```css\n([\s\S]*?)```/g)].map((m) => m[1]!).join("");
    expect(css).toContain(':root:not([data-daylight="true"]) body { --primary: #2f5470; --accent: #2f5470; }');
    for (const line of css.split("\n").filter((l) => /#[0-9a-f]{3,8}\b/i.test(l))) {
      expect(line, line).toMatch(/^\s*:root:not\(\[data-daylight="true"\]\) body \{ --primary: [^;]+; --accent: [^;]+; \}$/);
    }
    // T-798: no deflection to Settings › Look; allows requested custom styling under Daylight, still, and no-network rules
    expect(look).not.toContain("Settings › Look");
    expect(look).toContain("Parachute/Theme");
    expect(look).toContain("### Your own style");
    expect(look).toContain('data-daylight="true"');
    expect(look).toContain("still()");
    expect(look).toMatch(/Nothing fetched/i);
    // its first code fences stay the whole example's (the door's contract test reads them)
    for (const fence of ["```tsx", "```json\ncreate-record"]) expect(APPLET_RECIPE.indexOf(fence), fence).toBeGreaterThan(APPLET_RECIPE.indexOf("## A whole one"));
  });

  test("T-798 & T-800: page-or-applet, build/change-the-look, and build/a-website are served offline and accurate", () => {
    const choose = pageOrApplet({
      livePage: `\`docs {topic: "${BUILD_TOPICS.livePage}"}\``,
      applet: `\`docs {topic: "${BUILD_TOPICS.applet}"}\``,
      website: `\`docs {topic: "${BUILD_TOPICS.website}"}\``,
      look: `\`docs {topic: "${BUILD_TOPICS.look}"}\``,
    });
    expect(choose).toContain("Wanting a different look is not a reason to leave Parachute");
    expect(choose).toContain("A standalone website");
    expect(choose).toContain(`docs {topic: "${BUILD_TOPICS.website}"}`);
    expect(choose).toContain(`docs {topic: "${BUILD_TOPICS.look}"}`);
    expect(choose).toContain("MCP App");

    // build/change-the-look: schema-34+ accurate, no dropped tokens map or four looks
    expect(OFFLINE_PAGES[BUILD_TOPICS.look]?.body).toBe(CHANGE_THE_LOOK_RECIPE);
    expect(CHANGE_THE_LOOK_RECIPE).toContain("Parachute/Theme");
    expect(CHANGE_THE_LOOK_RECIPE).toContain("parachute/theme");
    expect(CHANGE_THE_LOOK_RECIPE).toContain('"paper"');
    expect(CHANGE_THE_LOOK_RECIPE).toContain('"ink"');
    expect(CHANGE_THE_LOOK_RECIPE).toContain("parachute/setup");
    expect(CHANGE_THE_LOOK_RECIPE).not.toMatch(/\bfour\b/i);
    // the accent presets and densities the app knows (app src/theme/derive.ts)
    for (const v of ["terracotta", "slate", "sage", "plum", "ochre", "graphite", '"regular"']) expect(CHANGE_THE_LOOK_RECIPE).toContain(v);
    // Validate the example create-record in CHANGE_THE_LOOK_RECIPE against the real parachute/theme schema
    const themeDef = BUILTINS.find((b) => b.type === "parachute/theme")!;
    const themeArgs = JSON.parse(/```json\ncreate-record (\{[\s\S]*?\n\})\n```/.exec(CHANGE_THE_LOOK_RECIPE)![1]!);
    expect(themeArgs.types).toEqual(["parachute/theme"]);
    expect(validateBuiltinRecord(themeDef, themeArgs.fields).violations).toEqual([]);

    // build/a-website: only the published package, the real OAuth PKCE + DCR + REST endpoints
    expect(OFFLINE_PAGES[BUILD_TOPICS.website]?.body).toBe(WEBSITE_RECIPE);
    expect(WEBSITE_RECIPE).toContain("@openparachute/surface-client");
    // a new client lands "pending" and the signed-in visitor's consent approves it (oauth-handlers.ts, single consent)
    expect(WEBSITE_RECIPE).toContain("starts as **pending**");
    expect(WEBSITE_RECIPE).not.toMatch(/no separate admin approval/i);
    expect(WEBSITE_RECIPE).not.toContain("applet-kit");
    expect(WEBSITE_RECIPE).toContain("/.well-known/oauth-authorization-server");
    expect(WEBSITE_RECIPE).toContain("/oauth/register");
    expect(WEBSITE_RECIPE).toContain("/oauth/authorize");
    expect(WEBSITE_RECIPE).toContain("/oauth/token");
    expect(WEBSITE_RECIPE).toContain("code_challenge_method=S256");
    expect(WEBSITE_RECIPE).toContain("/oauth/callback");
    expect(WEBSITE_RECIPE).toContain("/api/records");
  });

  // T-1256: the app's five Looks, a theme's materials, offering a Look in Parachute/Looks/ and the safety surfaces, from
  // its docs/THEME.md and docs/LOOK.md. The Look is written the way core takes it: no tag (core reserves `parachute…`).
  test("build/theme-and-looks is served on both channels, and its Look is a write the vault takes", async () => {
    expect(OFFLINE_PAGES[BUILD_TOPICS.looks]?.body).toBe(THEME_AND_LOOKS_RECIPE);
    // in the skill the two look pages are files beside each other, linked as files (as SKILL.md links them)
    const skill = pagesAndAppletsFiles();
    expect(skill["theme-and-looks.md"]).toContain("[change-the-look.md](change-the-look.md)");
    expect(skill["change-the-look.md"]).toContain("[theme-and-looks.md](theme-and-looks.md)");
    expect(skill["change-the-look.md"]).toContain("[applet.md](applet.md)");
    for (const f of ["theme-and-looks.md", "change-the-look.md", "applet.md"]) expect(skill[f], f).not.toMatch(/docs \{topic: "(build\/(page-or-applet|theme-and-looks|change-the-look|make-an-applet|components|applet-examples|a-website)|use\/claude-artifacts)(#[^"]*)?"\}/);
    expect(skill["theme-and-looks.md"]).toContain(THEME_AND_LOOKS_RECIPE.slice(THEME_AND_LOOKS_RECIPE.indexOf("## Five Looks")));
    expect(CHANGE_THE_LOOK_RECIPE).toContain(`docs {topic: "${BUILD_TOPICS.looks}"}`);
    expect(CHANGE_THE_LOOK_RECIPE).toContain("`palette`");
    expect(CHANGE_THE_LOOK_RECIPE).toContain("`materials`");
    for (const look of ["Paper", "Ink", "Studio", "Gallery", "Broadsheet"]) expect(THEME_AND_LOOKS_RECIPE, look).toContain(`| ${look} |`);
    for (const key of ["radius", "border", "shadow", "type", "motion", "ground", "texture"]) expect(THEME_AND_LOOKS_RECIPE, key).toContain(`| \`${key}\``);
    for (const surface of ["approval cards", "every sheet", "Settings itself", "the lock screen"]) expect(THEME_AND_LOOKS_RECIPE, surface).toContain(surface);
    expect(THEME_AND_LOOKS_RECIPE).toContain("Built-in look here");
    expect(THEME_AND_LOOKS_RECIPE).toContain("`Parachute/Looks/Previous`");
    // the materials example is the forms its table gives, and the theme record takes it with the other keys
    const materials = JSON.parse(`{${/```json\n("materials": \{[\s\S]*?\n\})\n```/.exec(THEME_AND_LOOKS_RECIPE)![1]!}}`);
    const theme = BUILTINS.find((b) => b.type === "parachute/theme")!;
    expect(validateBuiltinRecord(theme, { look: "paper", palette: "gallery", ...materials })).toEqual({ violations: [], warnings: [] });

    // its Look, written as it says through the vault's own record tools, lands with no warning
    const look = JSON.parse(/```json\ncreate-record (\{[\s\S]*?\n\})\n```/.exec(THEME_AND_LOOKS_RECIPE)![1]!);
    expect(look.path).toStartWith("Parachute/Looks/");
    expect("tags" in look || "types" in look).toBe(false);
    expect(validateBuiltinRecord(theme, Object.fromEntries(Object.entries(look.fields).filter(([k]) => k !== "by"))).violations).toEqual([]);
    const store = new BunSqliteStore(new Database(":memory:"));
    const surface = shapeRecordSurface(generateMcpTools(store), { db: store.db, vaultName: "v" });
    const call = (name: string, params: Record<string, unknown>) => surface.find((t) => t.name === name)!.execute(params) as Promise<any>;
    const made = await call("create-record", look);
    expect(made.warnings).toBeUndefined();
    expect(made.path).toBe(look.path);
    expect(made.fields).toEqual(look.fields);
    // a Look is an ordinary record found by its folder (the app's pathPrefix "Parachute/Looks/"): no tag to add, no
    // refusal to explain; its stylesheet rides in its body as a fenced css block
    expect(made.body).toMatch(/^```css\n[^`]+\n```$/m);
    const found = await call("query-records", { path_prefix: "Parachute/Looks/", include_fields: true });
    expect((found.records ?? found).map((r: any) => r.path)).toEqual([look.path]);
    expect(THEME_AND_LOOKS_RECIPE).toContain('query-records { path_prefix: "Parachute/Looks/"');
    expect(THEME_AND_LOOKS_RECIPE).not.toContain("parachute-look");
    expect(THEME_AND_LOOKS_RECIPE).not.toContain("reserved_namespace");
    store.db.close();
  });

  // T-1256 Slice 4: a look's stylesheet, from the app's docs/THEME.md "The stylesheet": proposed as a Look, kept per
  // device, never on the app's own surfaces, and what is cut
  test("build/theme-and-looks says how a stylesheet is written, kept, bounded and cut", () => {
    const sheet = THEME_AND_LOOKS_RECIPE.slice(THEME_AND_LOOKS_RECIPE.indexOf("## A stylesheet"), THEME_AND_LOOKS_RECIPE.indexOf("## What no look restyles"));
    expect(sheet.length).toBeGreaterThan(500);
    expect(sheet).toContain("fenced `css` blocks");
    expect(sheet).toMatch(/```css\n[\s\S]+?\n```/);
    for (const w of ["**Keep**", "Preview", "Off on this device", "Built-in look here", "Daylight", "Settings", "every card that asks"]) expect(sheet, w).toContain(w);
    for (const cut of ["`url()`", "`data:`", "`image-set()`", "`@import`", "`@font-face`", "64 KB", "2,000 rules"]) expect(sheet, cut).toContain(cut);
    expect(sheet).toContain("`!important`");
    // the Look section points at it, and the docs anchor and the skill file's both find it
    expect(THEME_AND_LOOKS_RECIPE).toContain("[A stylesheet](#a-stylesheet)");
    expect(CHANGE_THE_LOOK_RECIPE).toContain(`docs {topic: "${BUILD_TOPICS.looks}#a-stylesheet"}`);
    expect(pagesAndAppletsFiles()["change-the-look.md"]).toContain("[theme-and-looks.md#a-stylesheet](theme-and-looks.md#a-stylesheet)");
  });

  // T-1256 Slice 5: the frame, from the app's docs/CHANGE-YOUR-FRAME.md and docs/NAVIGATION.md
  test("build/change-your-frame is served on both channels, and its frame is a record the vault takes", async () => {
    expect(BUILD_TOPICS.frame).toBe("build/change-your-frame");
    expect(OFFLINE_PAGES[BUILD_TOPICS.frame]?.body).toBe(FRAME_RECIPE);
    const skill = pagesAndAppletsFiles();
    expect(skill["change-your-frame.md"]).toContain(FRAME_RECIPE.slice(FRAME_RECIPE.indexOf("## The record"), FRAME_RECIPE.indexOf("## What `@parachute/frame` gives")));
    expect(skill["change-your-frame.md"]).toContain("[change-the-look.md](change-the-look.md)");
    expect(skill["change-your-frame.md"]).toContain("[applet.md](applet.md)");
    expect(skill["change-the-look.md"]).toContain("[change-your-frame.md](change-your-frame.md)");
    expect(skill["change-your-frame.md"]).not.toMatch(/docs \{topic: "build\//);
    expect(CHANGE_THE_LOOK_RECIPE).toContain(`docs {topic: "${BUILD_TOPICS.frame}"}`);
    // what an AI must keep: the routes, the Sheet, the imports a frame may take, the Bar's bounds, the /f/ pages
    for (const route of ["`/applets`", "`/v/:vault`", "`/v/:vault/n/:id`", "`*`", "`<Sheet />`"]) expect(FRAME_RECIPE, route).toContain(route);
    expect(FRAME_RECIPE).toContain("`/f/<slug>`");
    expect(FRAME_RECIPE).toContain('"component:clock"');
    expect(FRAME_RECIPE).toMatch(/Applets, the Inbox and Settings stay the app's own/);
    expect(FRAME_RECIPE).toContain("useBar()");
    // the frame is found and written by its type: core refuses `parachute-frame` as a tag (it is the type's old name)

    // its module compiles as the app compiles a frame, imports only what a frame may, exports the frame and a Bar,
    // keeps the app's routes and adds a page of its own
    const code = /```tsx\n([\s\S]*?)\n```/.exec(FRAME_RECIPE)![1]!;
    expect(() => transform(code, { transforms: ["typescript", "jsx"], jsxRuntime: "automatic", production: true })).not.toThrow();
    const imports = [...code.matchAll(/^import [^;]* from "([^"]+)";$/gm)].map((m) => m[1]);
    for (const from of imports) expect(["react", "react-dom", "react-dom/client", "react/jsx-runtime", "react-router", "@parachute/frame"], from!).toContain(from!);
    expect(code).toMatch(/^export default function Frame\(/m);
    expect(code).toMatch(/^export function Bar\(/m);
    for (const route of ['"/applets"', '"/v/:vault"', '"/v/:vault/n/:id"', '"*"', '"/f/week"']) expect(code, route).toContain(`<Route path=${route}`);
    expect(code.match(/<Sheet \/>/g)).toHaveLength(1);

    // the record, written as it says through the vault's own tools, lands as a frame with no warning
    const args = JSON.parse(/```json\ncreate-record (\{[\s\S]*?\n\})\n```/.exec(FRAME_RECIPE)![1]!);
    expect(args.path).toBe("Parachute/Frame");
    expect(args.types).toEqual(["parachute/frame"]);
    expect("tags" in args).toBe(false);
    const frame = BUILTINS.find((b) => b.type === "parachute/frame")!;
    expect(validateBuiltinRecord(frame, args.fields)).toEqual({ violations: [], warnings: [] });
    const store = new BunSqliteStore(new Database(":memory:"));
    const surface = shapeRecordSurface(generateMcpTools(store), { db: store.db, vaultName: "v" });
    const call = (name: string, params: Record<string, unknown>) => surface.find((t) => t.name === name)!.execute(params) as Promise<any>;
    const made = await call("create-record", { ...args, body: code });
    expect(made.warnings).toBeUndefined();
    expect(made.types).toEqual(["parachute/frame"]);
    expect(made.fields).toEqual(args.fields);
    const read = await call("query-records", { type: "parachute/frame", include_fields: true });
    expect((read.records ?? read).map((r: any) => r.path)).toEqual(["Parachute/Frame"]);
    await expect(call("create-record", { ...args, path: "Frames/Tagged", types: undefined, tags: ["parachute-frame"], body: code })).rejects.toMatchObject({ error_type: "tag_kind", field: "tags", message: expect.stringContaining('"parachute-frame" is now built-in type "parachute/frame"') });
    expect(FRAME_RECIPE).toContain("write the type, never the tag");
    store.db.close();
  });

  test("the recipe matches docs/WRITE-AN-APPLET.md: Parachute/Applets paths, vocabulary, PARTS.md links and check-applet", () => {
    expect(APPLET_RECIPE).not.toContain("COMPONENTS.md");
    expect(APPLET_RECIPE).not.toContain("`Applets/<Name>`");
    expect(APPLET_RECIPE).not.toContain("MailBody");
    expect(APPLET_RECIPE).toContain("`Parachute/Applets/<Name>`");
    expect(APPLET_RECIPE).toContain("`Parachute/Components/<Name>`");
    expect(APPLET_RECIPE).toContain("docs/PARTS.md#adding-a-part");
    expect(APPLET_RECIPE).toContain("docs/WRITE-AN-APPLET.md");
    expect(APPLET_RECIPE).toContain("check-applet");
    expect(APPLET_RECIPE).toMatch(/\*\*theme\*\*[\s\S]*\*\*parts\*\*[\s\S]*\*\*components\*\*[\s\S]*\*\*applets\*\*[\s\S]*\*\*setups\*\*/);
    expect(APPLET_RECIPE).toMatch(/`fields` merge at any depth/);
    // T-1256 (Kit v2.5): the guide opens with composing the screen, so the recipe does, before the record
    const compose = APPLET_RECIPE.indexOf("## Compose the screen");
    expect(compose).toBeGreaterThan(0);
    expect(compose).toBeLessThan(APPLET_RECIPE.indexOf("## The record"));
    for (const rule of ["One focal point", "Three levels of type", "Group by nearness", "A number as a figure", "Use the width", "Spend the accent", "Design the empty screen"]) expect(APPLET_RECIPE, rule).toContain(`**${rule}`);
    for (const a of ["Dashboard", "Tracker", "Board", "Collection", "Record", "Feed", "Planner", "Form"]) expect(APPLET_RECIPE, a).toContain(`| ${a} |`);
    // the docs copy sends an AI to the screens section of the catalogue it can read
    expect(APPLET_RECIPE).toContain(`docs {topic: "${BUILD_TOPICS.parts}#screens"}`);
    // the app's fields rule (lists of up to 400 values, or of up to 200 small objects; nothing deeper), not T-685's
    // "flat arrays of 100"; a day as a key is when.ymd()
    expect(APPLET_RECIPE).toMatch(/a list of up\s+to 200 small objects/);
    expect(APPLET_RECIPE).toMatch(/a list of up to 400 texts/);
    expect(APPLET_RECIPE).not.toMatch(/Keep `fields` flat|100 items at most/);
    expect(APPLET_RECIPE).toContain("`when.ymd()`");
    expect(APPLET_RECIPE).not.toMatch(/when\.stamp\(Date\.now\(\)\)\.slice\(0, 10\)/);
    // newer parts come with the needs that keeps them off an older app
    expect(APPLET_RECIPE).toContain("### Older apps");
    for (const e of APPLET_EXAMPLES_LIST) {
      expect(e.record.path, e.title).toStartWith("Parachute/Applets/");
    }
  });

  test("the catalogue is the app's, copied: every part with when to use it, every call, and the screens", () => {
    // a commit of the app's, whole or (from a checkout whose git metadata can't be read) as its brief named it
    expect(APPLET_PARTS_FROM).toMatch(/^[0-9a-f]{7,40}$/);
    expect(APPLET_PART_NAMES.length).toBeGreaterThanOrEqual(62);
    expect(APPLET_PARTS).toContain("## Find a part");
    // what is for the app's own maintainers stays in the app
    expect(APPLET_PARTS).not.toContain("## Adding a part");
    // T-888: removed Kit v1 austerity lines stay out of the synced parts catalogue
    expect(APPLET_PARTS).not.toMatch(/Never a flex box of your own/i);
    expect(APPLET_PARTS).not.toMatch(/with no CSS of its own/i);
    // removed parts stay out; every part (Kit v2.5's too) has its entry with when to use it
    expect(APPLET_PARTS).not.toContain("### MailBody\n");
    const entry = (name: string) => {
      const at = APPLET_PARTS.indexOf(`### ${name}\n`);
      expect(at, name).toBeGreaterThan(0);
      return APPLET_PARTS.slice(at, at + 1500);
    };
    for (const part of ["Page", "List", "Card", "Table", "Fields", "Days", "Field", "Write", "Search", "Button", "Empty", "Loading", "Problem", "Drawer", "Tabs", "Note", "Markdown", "Attachments", "Attachment", "Gallery", "Player", "Attach", "Icon", "StatGrid", "Switch", "ChipGroup", "Split", "Mark", "Section", "Lead", "Callout", "Facts", "Spark", "Bars", "Ring", "Trend", "Board", "Timeline", "Month"]) {
      expect(entry(part), part).toContain("**When.**");
    }
    // the kit's calls, which PARTS.md names without an entry since Kit v2.5, each have one from the guide's parts table
    const calls = APPLET_PARTS.slice(APPLET_PARTS.indexOf("## Calls\n"), APPLET_PARTS.indexOf("## Compose a screen\n"));
    for (const call of ["toast", "link", "useAttachments", "when", "num", "useSaved", "useSettings", "useQueued", "settings", "useTheme", "still", "voiceNote", "useTranscripts"]) {
      expect(calls, call).toMatch(new RegExp(`### ${call}( \\(call\\))?\\n\\n\`${call}[ (]`));
    }
    expect(entry("when")).toContain("`when.ymd()`");
    expect(entry("num")).toContain("num.money(x, currency)");
    // how parts make a whole screen: the layout classes and the eight screens (they were PARTS.md's before Kit v2.5)
    expect(APPLET_PARTS).toContain("## Compose a screen\n");
    for (const cls of ["pa-actions", "pa-grid", "pa-stack", "pa-cluster", "pa-aside", "pa-cols", "pa-t", "pa-tight"]) expect(APPLET_PARTS, cls).toContain(`#### ${cls}\n`);
    const screens = APPLET_PARTS.slice(APPLET_PARTS.indexOf("### Screens\n"));
    for (const name of ["Dashboard", "Tracker", "Board", "Collection", "Record", "Feed", "Planner", "Form"]) {
      const at = screens.indexOf(`#### ${name} screen\n`);
      expect(at, name).toBeGreaterThan(0);
      expect(/```tsx\n[\s\S]*?\n<Page[\s\S]*?<\/Page>\n```/.test(screens.slice(at)), name).toBe(true);
    }
    // nothing for the page's editors, and no picture an AI can't see
    expect(APPLET_PARTS).not.toMatch(/<!--|^!\[/m);
    // an address inside the vault (a picture's /api/storage/…) is left as it is, not made a link into the app's docs
    expect(APPLET_PARTS).not.toContain("docs//");
    // a link to a page this copy holds is an anchor in it, and one that heading has; the app's other pages open
    const slug = (h: string) => h.toLowerCase().replace(/[`*[\]()'’]/g, "").replace(/[^a-z0-9_]+/g, "-").replace(/^-|-$/g, "");
    const heads = [...APPLET_PARTS.replace(/```[\s\S]*?```/g, "").matchAll(/^#{2,4} (.+)$/gm)].map((m) => slug(m[1]!));
    const anchors = new Set(heads);
    // and each heading's anchor is its own: `#board` is the part, `#board-screen` the screen, `#link-call` the call
    expect(heads.filter((a, i) => heads.indexOf(a) !== i)).toEqual([]);
    for (const a of ["board", "board-screen", "record", "record-screen", "link", "link-call"]) expect(anchors, a).toContain(a);
    for (const m of APPLET_PARTS.matchAll(/\]\(#([^)]+)\)/g)) expect(anchors, m[0]).toContain(m[1]!);
    for (const m of APPLET_PARTS.matchAll(/\]\((?!\/|#)([^)#]+)[^)]*\)/g)) expect(m[1]!, m[0]).toMatch(/^https:\/\/github\.com\/ParachuteComputer\/parachute\/blob\//);
    expect(APPLET_PARTS).not.toMatch(/\]\((?:PARTS|SCREENS)\.md/);
  });

  test("each example is a whole applet record, and uses only parts the catalogue has", () => {
    expect(APPLET_EXAMPLES_LIST.length).toBe(3);
    const page = appletExamples(DOCS_APPLET_LINKS);
    // T-685: build/applet-examples leads with Practice Desk and Rhythm Grid craft exemplars and drops "No CSS." framing
    expect(page).not.toContain("No CSS.");
    expect(APPLET_EXAMPLES_LIST.map((e) => e.record.fields.slug)).toEqual(["practice-desk", "rhythm-grid", "tasks"]);
    expect(page).toContain("Parachute/Applets/Practice Desk");
    expect(page).toContain("Parachute/Applets/Rhythm Grid");
    expect(page).toContain("Parachute/Applets/Tasks");
    expect(OFFLINE_PAGES[BUILD_TOPICS.examples]?.body).toContain("Practice Desk");
    expect(OFFLINE_PAGES[BUILD_TOPICS.examples]?.body).toContain("Rhythm Grid");
    for (const e of APPLET_EXAMPLES_LIST) {
      expect(e.record.types).toEqual(["parachute/applet"]);
      expect("tags" in e.record).toBe(false);
      expect("applet" in e.record.fields).toBe(false);
      // the vault's own registry accepts the manifest as written (a refused example would teach a write that fails)
      const applet = BUILTINS.find((b) => b.type === "parachute/applet")!;
      expect(validateBuiltinRecord(applet, JSON.parse(JSON.stringify(e.record.fields))).violations, e.title).toEqual([]);
      expect(e.record.extension).toBe("tsx");
      expect(e.record.fields.contract).toBe(2);
      expect(e.record.fields.slug).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
      expect(e.record.body).toBe(e.code);
      expect(e.code).toMatch(/export default function \w+\(\)/);
      for (const m of e.code.matchAll(/from\s+"([^"]+)"/g)) expect(["react", "parachute"], e.title).toContain(m[1]!);
      // a part, or one of the kit's calls (ready, vault)
      for (const p of partsIn(e.code).filter((n) => !["ready", "vault"].includes(n))) expect(APPLET_PARTS, `${e.title}: ${p}`).toContain(`### ${p}\n`);
      // the folder its code reads is one its card asks for
      const folders = e.record.fields.access.flatMap((a) => a.allow.map((r) => r.path));
      for (const m of e.code.matchAll(/pathPrefix:\s*"([^"]+)"/g)) expect(folders, e.title).toContain(m[1]!);
      expect(page).toContain(e.code);
      // a part above the floor needs a record that asks for its level (the catalogue's "*(level N)*" beside the part),
      // or an older app breaks instead of asking to update
      const levelOf = (p: string) => {
        const at = APPLET_PARTS.indexOf(`### ${p}\n`);
        return Number(/\*\(level (\d+)/.exec(APPLET_PARTS.slice(at, APPLET_PARTS.indexOf("\n### ", at + 4)))?.[1] ?? 1);
      };
      const highest = Math.max(1, ...partsIn(e.code).filter((n) => APPLET_PARTS.includes(`### ${n}\n`)).map(levelOf));
      expect({ example: e.title, needs: (e.record.fields as { needs?: number }).needs ?? 1 }).toEqual({ example: e.title, needs: Math.max(highest, (e.record.fields as { needs?: number }).needs ?? 1) });
    }
    // what the recipe forbids, its examples don't do
    for (const e of APPLET_EXAMPLES_LIST) expect(e.code, e.title).not.toMatch(/<(?:button|input|select|textarea|ul|ol|a|h1|main)[\s>]|#[0-9a-f]{3,8}\b|getFullYear|toISOString|toLocaleDateString|Intl\./);
  });
});
