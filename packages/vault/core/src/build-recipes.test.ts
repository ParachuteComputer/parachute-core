// The applet recipe's companions (T-476; Aaron, 12-01): an AI asked for an applet is handed one place to look for
// every part, the rule for each thing people ask for, and whole applets to copy from, on both channels (the skill and
// the `docs` tool), and the three texts agree with each other.
import { describe, expect, test } from "bun:test";
import { APPLET_PART_NAMES, APPLET_PARTS, APPLET_PARTS_FROM } from "./applet-parts.generated.ts";
import { APPLET_EXAMPLES_LIST, APPLET_RECIPE, appletExamples, appletLook, BUILD_TOPICS, DOCS_APPLET_LINKS } from "./build-recipes.ts";
import { BUILTINS, validateBuiltinRecord } from "./builtin-types.ts";
import { OFFLINE_PAGES } from "./docs-tool.ts";
import { pagesAndAppletsFiles } from "./skill-files.ts";

const partsIn = (code: string) => (/import\s*\{([^}]*)\}\s*from\s*"parachute"/.exec(code)?.[1] ?? "").split(",").map((s) => s.trim()).filter(Boolean);

describe("the applet recipe's parts and examples", () => {
  test("the skill carries the catalogue and the examples, and the recipe links to both", () => {
    const files = pagesAndAppletsFiles();
    expect(Object.keys(files).sort()).toEqual(["SKILL.md", "applet-examples.md", "applet-parts.md", "applet.md", "live-page.md"]);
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
    // the new parts are named where an AI reaches for a status, a figure and progress
    const look = appletLook(DOCS_APPLET_LINKS);
    for (const part of ["<Tag", "<Figure", "<Meter", "<Row"]) expect(look, part).toContain(part);
    // where it sends an AI to a level-12 part, it says what the record then needs; and no part of the kit is drawn by hand
    expect(look).toContain('level 12: an applet that uses one gives its record `"needs": 12`');
    expect(look).not.toMatch(/figure set large/);
    // a Meter is drawn with its real props (value, of), never a max of its own
    for (const m of look.matchAll(/<Meter\b[^>]*>/g)) { expect(m[0]).toMatch(/\bof=/); expect(m[0]).not.toMatch(/\bmax=/); }
  });

  test("the recipe says what to build each common ask with, and to leave the look to the person", () => {
    const look = appletLook(DOCS_APPLET_LINKS);
    expect(APPLET_RECIPE).toContain(look);
    for (const ask of ["a status tag", "big numbers", "a progress bar", "a board", "a form", "a week"]) expect(look, ask).toContain(`| ${ask}`);
    expect(look).toMatch(/no CSS at all/);
    expect(look).toMatch(/The look is the person's/);
    expect(look).toMatch(/when\.stamp\(Date\.now\(\)\)\.slice\(0, 10\)/);
    // one applet's own colour: only ever as a theme variable's value (the app's colour rule reads `color: … #000`
    // in a condition as a colour of the applet's own, so the condition names system colours)
    const css = /```css\n([\s\S]*?)```/.exec(look)![1]!;
    expect(css).toContain("body { --primary: #2f5470; --accent: #2f5470; }");
    for (const line of css.split("\n").filter((l) => /#[0-9a-f]{3,8}\b/i.test(l))) expect(line, line).toMatch(/^\s*body \{ --primary: [^;]+; --accent: [^;]+; \}$/);
    // its first code fences stay the whole example's (the door's contract test reads them)
    for (const fence of ["```tsx", "```json\ncreate-record"]) expect(APPLET_RECIPE.indexOf(fence), fence).toBeGreaterThan(APPLET_RECIPE.indexOf("## A whole one"));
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
    expect(APPLET_RECIPE).toMatch(/\*\*theme\*\*[\s\S]*\*\*parts\*\*[\s\S]*\*\*components\*\*[\s\S]*\*\*applets\*\*[\s\S]*\*\*bundles\*\*/);
    expect(APPLET_RECIPE).toMatch(/`fields` merge at any depth/);
    for (const e of APPLET_EXAMPLES_LIST) {
      expect(e.record.path, e.title).toStartWith("Parachute/Applets/");
    }
  });

  test("the catalogue is the app's, copied: every part with when to use it, and how a part is added", () => {
    expect(APPLET_PARTS_FROM).toMatch(/^[0-9a-f]{40}$/);
    expect(APPLET_PART_NAMES.length).toBeGreaterThanOrEqual(43);
    expect(APPLET_PARTS).toContain("## Find a part");
    // what is for the app's own maintainers stays in the app
    expect(APPLET_PARTS).not.toContain("## Adding a part");
    // removed parts stay out, current media/settings/offline parts are in
    expect(APPLET_PARTS).not.toContain("### MailBody\n");
    for (const part of ["Page", "List", "Card", "Table", "Fields", "Days", "Field", "Write", "Search", "Button", "toast", "Empty", "Loading", "Problem", "Drawer", "Tabs", "Note", "Attachments", "Attachment", "Gallery", "Player", "Attach", "useAttachments", "when", "useSaved", "useSettings", "useQueued", "settings"]) {
      const at = APPLET_PARTS.indexOf(`### ${part}\n`);
      expect(at, part).toBeGreaterThan(0);
      expect(APPLET_PARTS.slice(at, at + 1500), part).toContain("**When.**");
    }
    // nothing for the page's editors, and no picture an AI can't see
    expect(APPLET_PARTS).not.toMatch(/<!--|^!\[/m);
    // an address inside the vault (a picture's /api/storage/…) is left as it is, not made a link into the app's docs
    expect(APPLET_PARTS).not.toContain("docs//");
    // links to the app's other files open (an address inside the vault, /api/…, is not a file of the app's)
    for (const m of APPLET_PARTS.matchAll(/\]\((?!\/)([^)#]+)[^)]*\)/g)) expect(m[1]!, m[0]).toMatch(/^https:\/\/github\.com\/ParachuteComputer\/parachute\/blob\//);
  });

  test("each example is a whole applet record, and uses only parts the catalogue has", () => {
    expect(APPLET_EXAMPLES_LIST.length).toBe(3);
    const page = appletExamples(DOCS_APPLET_LINKS);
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
      // a part of level 12 (Figure, Tag, Meter, Row) needs a record that asks for it, or an older app breaks instead of asking to update
      if (partsIn(e.code).some((n) => ["Figure", "Tag", "Meter", "Row"].includes(n))) expect((e.record.fields as { needs?: number }).needs ?? 0, e.title).toBeGreaterThanOrEqual(12);
    }
    // what the recipe forbids, its examples don't do
    for (const e of APPLET_EXAMPLES_LIST) expect(e.code, e.title).not.toMatch(/<(?:button|input|select|textarea|ul|ol|a|h1|main)[\s>]|#[0-9a-f]{3,8}\b|getFullYear|toISOString|toLocaleDateString|Intl\./);
  });
});
