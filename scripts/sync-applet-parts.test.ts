import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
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
    expect(parseCliArgs(["/app", "--sha", "not-a-sha"])).toBeNull();
    expect(parseCliArgs(["/app", "--check", "--sha", sha])).toBeNull();
    expect(parseCliArgs(["/app", "--unknown"])).toBeNull();
  });
});
