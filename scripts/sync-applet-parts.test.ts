import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assembleCatalogue,
  callsFromGuide,
  diffSets,
  dtsExportsFromDts,
  exportsFromCodeCheck,
  forCore,
  parseCliArgs,
  parseGenerated,
  partNamesFromMarkdown,
  partNamesFromPartLevel,
  renderGenerated,
  runSelfCheck,
  screensForCore,
} from "./sync-applet-parts.ts";

describe("scripts/sync-applet-parts.ts", () => {
  test("forCore strips title, editor comments, images and Adding a part, and rewrites doc links to next", () => {
    const raw = [
      "# The parts",
      "",
      "<!-- MADE FROM src/kit/catalogue.ts -->",
      "",
      "Intro referencing [WRITE-AN-APPLET.md](WRITE-AN-APPLET.md#older-apps) and `/api/storage/x`.",
      "",
      "![preview](img/page.png)",
      "",
      "## The screen",
      "",
      "### Page",
      "",
      "A screen.",
      "",
      "## Adding a part",
      "",
      "Maintainer steps.",
      "",
    ].join("\n");
    const out = forCore(raw);
    expect(out).not.toContain("# The parts");
    expect(out).not.toContain("<!--");
    expect(out).not.toContain("![preview]");
    expect(out).not.toContain("## Adding a part");
    expect(out).toContain("https://github.com/ParachuteComputer/parachute/blob/next/docs/WRITE-AN-APPLET.md#older-apps");
    expect(out).toContain("### Page");
  });

  test("forCore makes links to PARTS.md and SCREENS.md anchors in core's one text", () => {
    const out = forCore("See [SCREENS.md](SCREENS.md), [Layout](SCREENS.md#layout), [the parts](PARTS.md) and [Page](PARTS.md#page); [LOOK.md](LOOK.md).\n");
    expect(out).toBe(
      "See [Compose a screen](#compose-a-screen), [Layout](#layout), [the parts](#find-a-part) and [Page](#page); " +
        "[LOOK.md](https://github.com/ParachuteComputer/parachute/blob/next/docs/LOOK.md).\n",
    );
    // a screen's anchor in core's copy is not the part of the same name's
    expect(forCore("A [Board](SCREENS.md#board) of [Boards](PARTS.md#board).\n", { "SCREENS.md#board": "#board-screen" })).toBe("A [Board](#board-screen) of [Boards](#board).\n");
    // a link named for the page keeps its name when it goes to a section of it; any link text, brackets and all
    expect(forCore("[SCREENS.md](SCREENS.md#layout) and [`rows[]`](PARTS.md#list).\n")).toBe("[SCREENS.md](#layout) and [`rows[]`](#list).\n");
    // code is left as it is: a link in an example's string is the example's
    const code = "```tsx\nconst md = \"[x](PARTS.md#list) [y](notes.md)\";\n```\n";
    expect(forCore(`Text [Page](PARTS.md#page).\n\n${code}`)).toBe(`Text [Page](#page).\n\n${code}`);
    // ... in a list item's indented fence, and in a ```` block that shows a ``` one
    const nested = "- item\n\n  ```tsx\n  const md = \"[x](PARTS.md#list)\";\n  ```\n\n````md\n```\n[y](notes.md)\n```\n````\n\n[Page](PARTS.md#page)\n";
    expect(forCore(nested)).toBe(nested.replace("[Page](PARTS.md#page)", "[Page](#page)"));
    // a line that starts with inline code is not a fence; a fence closes only on its own mark; one never closed stops it
    expect(forCore("```js``` inline [a](PARTS.md#page)\n\n[b](PARTS.md#list)\n")).toBe("```js``` inline [a](#page)\n\n[b](#list)\n");
    expect(forCore("```\n```~\n[a](notes.md)\n```\n")).toBe("```\n```~\n[a](notes.md)\n```\n");
    expect(() => forCore("Text.\n\n```tsx\n<Page />\n")).toThrow(/never closed/);
  });

  // Kit v2.5: PARTS.md names the kit's calls in one line; their words are the guide's parts table, made from the same
  // catalogue. Core's copy gives each its entry, so an AI still finds `when` and `toast` where it finds `Page`.
  const GUIDE = [
    "# Write an applet",
    "",
    "<!-- parts table: made from src/kit/catalogue.ts by `npm run catalogue`; don't edit between the marks -->",
    "| Part | What it draws |",
    "|---|---|",
    "| `<Page title?>…</Page>` | The screen. ([example](PARTS.md#page)) |",
    "| `toast(text, { error? }?)` | A short word after an action. |",
    "| `useSaved(key, initial)` | Kept on this device. See [Saved state](#saved-state). |",
    "| `num (.count, .money)` | Numbers (level 24): `\"all\" \\| \"none\"`. |",
    "| `useQueued(kind: \"a\" \\| \"b\")` | Queued. |",
    "| `pa-actions`, `pa-grid` (class names) | Layout helpers. |",
    "<!-- /parts table -->",
    "",
    "### Saved state",
  ].join("\n");

  test("callsFromGuide gives each call PART_LEVEL has its entry from the guide's table, and says which it lacks", () => {
    const calls = callsFromGuide(GUIDE, ["toast", "useSaved", "num"]);
    expect(calls).toStartWith("## Calls\n");
    expect(calls).toContain("### toast\n\n`toast(text, { error? }?)`: A short word after an action.\n");
    // a guide anchor names the guide; a table's escaped bar is a bar again
    expect(calls).toContain("See [Saved state](WRITE-AN-APPLET.md#saved-state).");
    expect(calls).toContain('`"all" | "none"`');
    // the parts (<Page>) and the class names are not calls
    expect(calls).not.toContain("### Page");
    expect(calls).not.toContain("### pa-actions");
    expect(partNamesFromMarkdown(calls)).toEqual(["num", "toast", "useSaved"]);
    // the signature's escaped bar is a bar again too: it is code an AI copies
    expect(callsFromGuide(GUIDE, ["useQueued"])).toContain('`useQueued(kind: "a" | "b")`: Queued.');
    // a call whose anchor a part has (`link` and `Link`) gets one of its own
    expect(callsFromGuide(GUIDE, ["toast", "num"], new Set(["toast"]))).toContain("### toast (call)\n\n`toast(");
    expect(partNamesFromMarkdown(callsFromGuide(GUIDE, ["toast"], new Set(["toast"])))).toEqual(["toast"]);
    expect(() => callsFromGuide(GUIDE, ["toast", "when"])).toThrow(/no row for: when/);
    expect(() => callsFromGuide("# no table", ["toast"])).toThrow(/could not find the parts table/);
  });

  test("screensForCore keeps SCREENS.md's sections inside one heading, and its screens are not parts", () => {
    const screens = screensForCore("# Compose a screen\n\n<!-- MADE FROM … -->\n\nHow the [parts](PARTS.md) make a screen.\n\n## Layout\n\n### pa-stack\n\n## Screens\n\n| [Board](#board) |\n\n### Board\n\n```tsx\n# not a heading\n<Page />\n```\n");
    expect(screens).toStartWith("## Compose a screen\n\nHow the [parts](#find-a-part) make a screen.");
    expect(screens).not.toContain("<!--");
    // its sections sit inside it (a link to the whole page reads all of it); a screen has an anchor no part has
    expect(screens).toContain("\n### Layout\n\n#### pa-stack\n\n### Screens\n\n| [Board](#board-screen) |\n\n#### Board screen\n");
    expect(screens).toContain("```tsx\n# not a heading\n");
    // code is an example's own text: a link in it is left as it is
    expect(screensForCore("# C\n\n## Screens\n\n### Board\n\n```tsx\nconst md = \"[Board](#board)\";\n```\n")).toContain('"[Board](#board)"');
    // a heading in an example (indented, or in a ```` block) is the example's, not a screen
    expect(screensForCore("# C\n\n## Screens\n\n### Board\n\n````md\n```\n### Board\n[Board](#board)\n```\n````\n")).toContain("````md\n```\n### Board\n[Board](#board)\n```\n````");
    // its own links to a screen by the page's name follow the screen too
    expect(screensForCore("# C\n\nSee [the board](SCREENS.md#board).\n\n## Screens\n\n### Board\n")).toContain("[the board](#board-screen)");
    // a heading with no level below it would stop being one
    expect(() => screensForCore("# C\n\n###### Deep\n")).toThrow(/no level below it/);
    expect(partNamesFromMarkdown(screens)).toEqual([]);
  });

  test("assembleCatalogue joins parts, calls and screens, and refuses a name with no entry or an entry with no name", () => {
    const parts = "# The parts\n\n## Find a part\n\n- **Calls:** `toast`\n\n## The screen\n\n### Page\n\n**When.** A screen.\n";
    const screens = "# Compose a screen\n\nIntro.\n\n## Screens\n\n### Tracker\n";
    const level = (keys: string) => `export const PART_LEVEL = { ${keys} } as const;`;
    const { md, partNames } = assembleCatalogue({ parts, screens, guide: GUIDE, partLevel: level("Page: 1, toast: 1") });
    expect(partNames).toEqual(["Page", "toast"]);
    expect(md.indexOf("### Page")).toBeLessThan(md.indexOf("## Calls"));
    expect(md.indexOf("## Calls")).toBeLessThan(md.indexOf("## Compose a screen"));
    expect(md).toContain("#### Tracker screen");
    // a call with no row in the guide, and a part PART_LEVEL doesn't have, are the app's pages drifting
    expect(() => assembleCatalogue({ parts, screens, guide: GUIDE, partLevel: level("Page: 1, toast: 1, when: 1") })).toThrow(/no row for: when/);
    expect(() => assembleCatalogue({ parts: `${parts}\n### Gallery\n`, screens, guide: GUIDE, partLevel: level("Page: 1, toast: 1") })).toThrow(/an entry PART_LEVEL lacks: \[Gallery\]/);
    // two headings with one anchor: the docs tool could never read the second
    expect(() => assembleCatalogue({ parts: `${parts}\n### Page\n`, screens, guide: GUIDE, partLevel: level("Page: 1, toast: 1") })).toThrow(/share an anchor: page/);
    // a call named like a part keeps an anchor of its own
    const named = assembleCatalogue({ parts: `${parts}\n### Toast\n\n**When.** Bread.\n`, screens, guide: GUIDE, partLevel: level("Page: 1, Toast: 1, toast: 1") });
    expect(named.md).toContain("### toast (call)\n");
    // ... named like one of the screens' headings too
    const asScreen = assembleCatalogue({ parts, screens: "# Compose a screen\n\n## Toast\n", guide: GUIDE, partLevel: level("Page: 1, toast: 1") });
    expect(asScreen.md).toContain("### toast (call)\n");
  });

  test("partNamesFromMarkdown extracts kit parts and skips Layout CSS classes", () => {
    const md = [
      "## Find a part",
      "- [`Page`](#page)",
      "## The screen",
      "### Page",
      "### Drawer",
      "## Files and media",
      "### Attachments",
      "### useAttachments",
      "## Layout",
      "### pa-actions",
      "### pa-grid",
      "## Plain HTML",
      "Text.",
    ].join("\n");
    expect(partNamesFromMarkdown(md)).toEqual(["Attachments", "Drawer", "Page", "useAttachments"]);
  });

  test("partNamesFromPartLevel parses PART_LEVEL keys ignoring comments", () => {
    const ts = `
export const PART_LEVEL = {
  // base
  Page: 1, List: 1,
  /* media: Attachments */
  Attachments: 19,
  useAttachments: 19,
} as const;
`;
    expect(partNamesFromPartLevel(ts)).toEqual(["Attachments", "List", "Page", "useAttachments"]);
  });

  test("dtsExportsFromDts and exportsFromCodeCheck detect missing exports", () => {
    const dts = `
declare module "parachute" {
  export interface ReadyContext { shown?: boolean; }
  export type Queued = { id: string };
  export function ready(): Promise<ReadyContext>;
  export const vault: unknown;
  export function Page(): unknown;
}
`;
    const expected = dtsExportsFromDts(dts);
    expect(expected).toEqual(["Page", "Queued", "ReadyContext", "ready", "vault"]);

    const checker = `
export const PARACHUTE_EXPORTS: ReadonlySet<string> = new Set([
  ...APPLET_PART_NAMES,
  "ready", "vault",
  "Queued", "ReadyContext",
]);
`;
    const known = exportsFromCodeCheck(checker, ["Page"]);
    expect(diffSets(expected, [...known])).toEqual({ missing: [], extra: [] });

    const missingOne = exportsFromCodeCheck(checker.replace('"vault",', ""), ["Page"]);
    expect(diffSets(expected, [...missingOne]).missing).toEqual(["vault"]);
  });

  test("renderGenerated and parseGenerated round-trip cleanly", () => {
    const sha = "a".repeat(40);
    const md = "## The screen\n\n### Page\n\nScreen.\n";
    const generated = renderGenerated(sha, ["Page"], md);
    expect(parseGenerated(generated)).toEqual({ from: sha, partNames: ["Page"], parts: md });
  });

  test("runSelfCheck passes on the repo and catches drift or stale COMPONENTS.md links", () => {
    expect(runSelfCheck()).toEqual([]);

    const dir = mkdtempSync(join(tmpdir(), "sync-applet-parts-test-"));
    try {
      const out = join(dir, "applet-parts.generated.ts");
      const codeCheck = join(dir, "applet-code-check.ts");
      const buildRecipes = join(dir, "build-recipes.ts");
      const sha = "0".repeat(40);
      writeFileSync(out, renderGenerated(sha, ["Page"], "## The screen\n\n### Page\n\n### Gallery\n"));
      writeFileSync(codeCheck, `export const PARACHUTE_EXPORTS = new Set(["Page"]);`);
      writeFileSync(buildRecipes, `// see docs/COMPONENTS.md`);
      const errs = runSelfCheck({ out, codeCheck, buildRecipes });
      expect(errs.some((e) => e.includes("APPLET_PART_NAMES differs"))).toBe(true);
      expect(errs.some((e) => e.includes("does not import/use APPLET_PART_NAMES"))).toBe(true);
      expect(errs.some((e) => e.includes("PARACHUTE_EXPORTS is missing parts"))).toBe(true);
      expect(errs.some((e) => e.includes("COMPONENTS.md"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("parseCliArgs accepts sync, --sha, --check, and --self-check and rejects invalid flags", () => {
    const sha = "a".repeat(40);
    expect(parseCliArgs(["--self-check"])).toEqual({ mode: "self-check" });
    expect(parseCliArgs(["/app"])).toEqual({ mode: "sync", app: "/app" });
    expect(parseCliArgs(["/app", "--sha", sha])).toEqual({ mode: "sync", app: "/app", sha });
    expect(parseCliArgs(["/app", "--check"])).toEqual({ mode: "check", app: "/app" });
    expect(parseCliArgs([])).toBeNull();
    expect(parseCliArgs(["/app", "--sha", "04cad19d"])).toEqual({ mode: "sync", app: "/app", sha: "04cad19d" });
    expect(parseCliArgs(["/app", "--sha", "04cad1"])).toBeNull();
    expect(parseCliArgs(["/app", "--sha", "not-a-sha"])).toBeNull();
    expect(parseCliArgs(["/app", "--check", "--sha", sha])).toBeNull();
    expect(parseCliArgs(["/app", "--unknown"])).toBeNull();
  });
});
