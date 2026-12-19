#!/usr/bin/env bun
// Copies the applet kit's catalogue from the Parachute app into core, so the skill, the `docs` tool and
// `applet-code-check.ts` share one generated source of truth. Every page it reads is made in the app from the kit itself
// (ParachuteComputer/parachute: src/kit/catalogue.ts -> docs/PARTS.md, docs/SCREENS.md and the parts table of
// docs/WRITE-AN-APPLET.md, held to src/applet/kits/partLevel.ts and applets/parachute.d.ts by its tests); core never
// writes it by hand. Core's copy is one text: the parts (PARTS.md), the kit's calls (the guide's table rows for them,
// since Kit v2.5 PARTS.md names them without an entry each), and how they make a screen (SCREENS.md: the layout classes
// and eight whole screens). Run after the kit gains or changes a part:
//
//   bun scripts/sync-applet-parts.ts <a checkout of ParachuteComputer/parachute> [--sha <hex>]
//   bun scripts/sync-applet-parts.ts <checkout> --check   exits 1 when core's copy or checker exports differ
//   bun scripts/sync-applet-parts.ts --self-check         verifies core's generated file and references without an app checkout
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dirname, "..");
const OUT = join(ROOT, "packages", "vault", "core", "src", "applet-parts.generated.ts");
const CODE_CHECK = join(ROOT, "packages", "vault", "core", "src", "applet-code-check.ts");
const BUILD_RECIPES = join(ROOT, "packages", "vault", "core", "src", "build-recipes.ts");

// links name the branch the catalogue lives on (they open its page as it is now, which may be newer than this copy)
const blob = (p: string) => `https://github.com/ParachuteComputer/parachute/blob/next/docs/${p}`;

// `## ` sections that hold no part: "Layout" is PARTS.md's own before Kit v2.5; since, the layout classes and the screens
// are SCREENS.md's, which core's copy holds inside "Compose a screen" (and "Screens" is that page's own section)
const NON_PART_SECTIONS = new Set(["Find a part", "Layout", "Plain HTML", "Adding a part", "Compose a screen", "Screens"]);
const JS_IDENT = /^[A-Za-z_$][\w$]*$/;

/** Links between the app's pages that core's copy holds in one text: PARTS.md and SCREENS.md become anchors in it. */
const IN_CATALOGUE: Readonly<Record<string, string>> = { "PARTS.md": "#find-a-part", "SCREENS.md": "#compose-a-screen" };
const SECTION_NAME: Readonly<Record<string, string>> = { "PARTS.md": "Find a part", "SCREENS.md": "Compose a screen" };

/** The app's page as an AI reads it here: no title (the channel gives one), no pictures or notes for the page's
 *  editors, links to a page core's copy holds as anchors in it (a link named for the page is named for its section), and
 *  links to the app's other files as addresses that open. `anchors` maps a `SCREENS.md#x` link to the anchor core's
 *  copy gives it, where that differs (a screen's: {@link screensForCore}). */
export function forCore(md: string, anchors: Readonly<Record<string, string>> = {}): string {
  const lines = md
    .replace(/^# .*\n+/, "")
    .replace(/^<!--[\s\S]*?-->\n+/m, "")
    .replace(/^!\[[^\]]*\]\([^)]*\)\n+/gm, "")
    // how a part is added to the kit is for whoever changes the app, not for an AI building an applet
    .replace(/^## Adding a part\n[\s\S]*?(?=^## |(?![\s\S]))/m, "")
    .split("\n");
  // code (an example's own text) is left as it is: the links are rewritten outside fences only
  const code = inCode(lines);
  return lines.map((l, i) => (code[i] ? l : links(l, anchors))).join("\n").trim() + "\n";
}

/** For each line, whether it is code: a fence (``` or ~~~, indented or not; "```js``` is …" is inline code, not one)
 *  and what it holds, up to a closing fence of the same mark at least as long (so a ```` block can show a ``` one). A
 *  fence never closed is an error: everything after it would silently be code. */
function inCode(lines: string[]): boolean[] {
  let open: string | null = null;
  const out = lines.map((l) => {
    if (open === null) {
      open = /^\s*(`{3,}(?=[^`]*$)|~{3,})/.exec(l)?.[1] ?? null;
      return open !== null;
    }
    if (new RegExp(`^\\s*\\${open[0]}{${open.length},}\\s*$`).test(l)) open = null;
    return true;
  });
  if (open !== null) throw new Error(`a code fence opened with ${open} is never closed`);
  return out;
}

function links(md: string, anchors: Readonly<Record<string, string>>): string {
  return md
    // a link to the whole page, named for it, is named for its section; then every link to either page is an anchor
    .replace(/\[(PARTS|SCREENS)\.md\]\(\1\.md\)/g, (_m, page: string) => `[${SECTION_NAME[`${page}.md`]}](${page}.md)`)
    .replace(/\]\(((?:PARTS|SCREENS)\.md)(#[^)]*)?\)/g, (_m, page: string, h?: string) => `](${h ? (anchors[`${page}${h}`] ?? h) : IN_CATALOGUE[page]!})`)
    .replace(/\]\((?!https?:|#|\/)([^)#]+)(#[^)]*)?\)/g, (_m, p: string, h = "") => `](${blob(p)}${h})`);
}

/** A heading's anchor, as the `docs` tool finds it (`section()` in core/src/docs-tool.ts). */
export const slug = (s: string) => s.toLowerCase().replace(/[`*[\]()'’]/g, "").replace(/[^a-z0-9_]+/g, "-").replace(/^-|-$/g, "");

/** Every heading of `md` outside code fences: its level, its text and the line it is on. */
function headings(md: string): { level: number; text: string; line: number }[] {
  const out: { level: number; text: string; line: number }[] = [];
  const lines = md.split("\n");
  const code = inCode(lines);
  lines.forEach((l, line) => {
    const h = !code[line] && /^(#{1,6}) (.*)$/.exec(l);
    if (h) out.push({ level: h[1]!.length, text: h[2]!.trim(), line });
  });
  return out;
}

/** The kit's calls from the guide's parts table (docs/WRITE-AN-APPLET.md, between its `parts table` marks, made from
 *  the catalogue), as a `## Calls` section with a `### <name>` entry each, in the table's order. `names` are the calls
 *  PART_LEVEL has and PARTS.md gives no entry; one the table lacks is an error (the app's pages have drifted). A call
 *  whose anchor a part already has (`link` and `Link`) is headed `### link (call)`, so each keeps an anchor of its own. */
export function callsFromGuide(guide: string, names: readonly string[], taken: ReadonlySet<string> = new Set()): string {
  const table = /<!-- parts table[^>]*-->\n([\s\S]*?)<!-- \/parts table -->/.exec(guide);
  if (!table) throw new Error("could not find the parts table (<!-- parts table … --> … <!-- /parts table -->) in docs/WRITE-AN-APPLET.md");
  const want = new Set(names);
  const entries: string[] = [];
  const found = new Set<string>();
  for (const line of table[1]!.split("\n")) {
    const row = /^\| `([A-Za-z_$][\w$]*)([^`]*)` \| (.*) \|$/.exec(line);
    if (!row || !want.has(row[1]!)) continue;
    const [, name, rest, what] = row;
    found.add(name!);
    // a cell's own `|` is escaped in the table; its `#…` links are the guide's sections
    const words = what!.replace(/\\\|/g, "|").replace(/\]\(#([^)]+)\)/g, "](WRITE-AN-APPLET.md#$1)");
    const heading = taken.has(slug(name!)) ? `${name} (call)` : name;
    entries.push(`### ${heading}\n\n\`${name}${rest!.replace(/\\\|/g, "|")}\`: ${words}\n`);
  }
  const missing = names.filter((n) => !found.has(n));
  if (missing.length) throw new Error(`docs/WRITE-AN-APPLET.md's parts table has no row for: ${missing.join(", ")}`);
  return `## Calls\n\nWhat an applet calls from \`"parachute"\` beside the parts: each with what it does, and its level where it is newer than the floor ([Older apps](WRITE-AN-APPLET.md)).\n\n${entries.join("\n")}`;
}

/** SCREENS.md under the heading core's copy gives it: its title is `## Compose a screen` and its own sections sit one
 *  level down inside it, so a link to the whole page reads all of it. Each screen is headed `<Name> screen`, since
 *  some share a part's name (`Board`, `Record`) and the first heading of a name takes its anchor; its links follow. */
export function screensForCore(md: string): string {
  const screens = screensSource(md);
  return forCore(screens.md, screens.anchors);
}

/** SCREENS.md with its headings moved down and its screens renamed, and the anchors that moved (`SCREENS.md#board` ->
 *  `#board-screen`), for links to them from the app's other pages. */
function screensSource(md: string): { md: string; anchors: Record<string, string> } {
  const lines = md.replace(/^# .*\n+/, "# Compose a screen\n\n").split("\n");
  const anchors: Record<string, string> = {};
  let section = "";
  const heads = headings(lines.join("\n"));
  for (const h of heads) {
    if (h.level === 6) throw new Error(`docs/SCREENS.md's "###### ${h.text}" has no level below it to move to in core's copy`);
    if (h.level === 2) section = h.text;
    const text = section === "Screens" && h.level === 3 ? `${h.text} screen` : h.text;
    if (text !== h.text) anchors[`#${slug(h.text)}`] = `#${slug(text)}`;
    lines[h.line] = `${"#".repeat(h.level + 1)} ${text}`;
  }
  // the page's links to a screen follow it; code (an example's own text) is left as it is
  const code = inCode(lines);
  const out = lines.map((l, i) => (code[i] ? l : l.replace(/\]\((#[^)]+)\)/g, (m, h: string) => (anchors[h] ? `](${anchors[h]})` : m)))).join("\n");
  return { md: out, anchors: Object.fromEntries(Object.entries(anchors).map(([k, v]) => [`SCREENS.md${k}`, v])) };
}

/** Core's copy of the catalogue: the parts, the calls and the screens, as one text. Throws when the app's pages
 *  disagree with PART_LEVEL (a part or call with no entry, or an entry for a name it doesn't have), or when two
 *  headings would share an anchor (the second could never be read on its own). */
export function assembleCatalogue(pages: { parts: string; screens: string; guide: string; partLevel: string }): { md: string; partNames: string[] } {
  const screens = screensSource(pages.screens);
  const parts = forCore(pages.parts, screens.anchors);
  const level = partNamesFromPartLevel(pages.partLevel);
  const drawn = new Set(partNamesFromMarkdown(parts));
  const taken = new Set(headings(`${parts}\n${screens.md}`).map((h) => slug(h.text)));
  const calls = callsFromGuide(pages.guide, level.filter((n) => !drawn.has(n)), taken);
  const md = `${parts}\n${forCore(calls, screens.anchors)}\n${forCore(screens.md, screens.anchors)}`;
  const partNames = partNamesFromMarkdown(md);
  const drift = diffSets(level, partNames);
  if (drift.missing.length || drift.extra.length) {
    throw new Error(
      `app checkout drift between its pages and src/applet/kits/partLevel.ts: ` +
        `no entry for: [${drift.missing.join(", ")}], an entry PART_LEVEL lacks: [${drift.extra.join(", ")}]`,
    );
  }
  const seen = new Set<string>();
  const twice = headings(md).map((h) => slug(h.text)).filter((a) => (seen.has(a) ? true : (seen.add(a), false)));
  if (twice.length) throw new Error(`two headings in core's copy share an anchor: ${[...new Set(twice)].join(", ")}`);
  return { md, partNames };
}

/** Every kit part heading (`### <Name>`) in docs/PARTS.md or APPLET_PARTS (excluding CSS layout classes), sorted. */
export function partNamesFromMarkdown(md: string): string[] {
  const names = new Set<string>();
  const sections = md.split(/^## /m).slice(1);
  for (const sec of sections) {
    const title = sec.split("\n", 1)[0]!.trim();
    if (NON_PART_SECTIONS.has(title)) continue;
    for (const m of sec.matchAll(/^### ([^\s#]+)/gm)) {
      const name = m[1]!;
      if (!JS_IDENT.test(name)) {
        throw new Error(`unexpected non-identifier part heading "### ${name}" under "## ${title}"`);
      }
      names.add(name);
    }
  }
  return [...names].sort();
}

/** Every part key declared in `PART_LEVEL` (app `src/applet/kits/partLevel.ts`), sorted. */
export function partNamesFromPartLevel(ts: string): string[] {
  const m = /export\s+const\s+PART_LEVEL\s*=\s*\{([\s\S]*?)\}(?:\s*as\s+const)?\s*;/.exec(ts);
  if (!m) throw new Error("could not find `export const PART_LEVEL = { ... }` in src/applet/kits/partLevel.ts");
  const clean = m[1]!.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/[^\n]*/g, "");
  const names = new Set<string>();
  for (const entry of clean.matchAll(/\b([A-Za-z_$][\w$]*)\s*:/g)) names.add(entry[1]!);
  return [...names].sort();
}

/** Every exported identifier in `declare module "parachute"` (app `applets/parachute.d.ts`), sorted. */
export function dtsExportsFromDts(dts: string): string[] {
  const m = /declare\s+module\s+["']parachute["']\s*\{([\s\S]*?)\n\}/.exec(dts);
  if (!m) throw new Error('could not find `declare module "parachute"` in applets/parachute.d.ts');
  const clean = m[1]!.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/[^\n]*/g, "");
  const names = new Set<string>();
  for (const entry of clean.matchAll(/^\s*export\s+(?:interface|type|function|const)\s+([A-Za-z_$][\w$]*)/gm)) {
    names.add(entry[1]!);
  }
  return [...names].sort();
}

/** Every export name recognised by `PARACHUTE_EXPORTS` in `packages/vault/core/src/applet-code-check.ts`. */
export function exportsFromCodeCheck(ts: string, partNames: readonly string[]): Set<string> {
  const m = /export\s+const\s+PARACHUTE_EXPORTS[^=]*=\s*new\s+Set\(\[([\s\S]*?)\]\);/.exec(ts);
  if (!m) throw new Error("could not find `export const PARACHUTE_EXPORTS = new Set([...])` in applet-code-check.ts");
  const clean = m[1]!.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/[^\n]*/g, "");
  const out = new Set<string>();
  if (/\.\.\.\s*APPLET_PART_NAMES\b/.test(clean)) {
    for (const p of partNames) out.add(p);
  }
  for (const s of clean.matchAll(/["']([^"']+)["']/g)) out.add(s[1]!);
  return out;
}

/** Compare two sorted sets of names and return missing / extra entries. */
export function diffSets(expected: readonly string[], actual: readonly string[]): { missing: string[]; extra: string[] } {
  const exp = new Set(expected);
  const act = new Set(actual);
  return {
    missing: [...exp].filter((x) => !act.has(x)).sort(),
    extra: [...act].filter((x) => !exp.has(x)).sort(),
  };
}

/** Render `packages/vault/core/src/applet-parts.generated.ts`. */
export function renderGenerated(sha: string, partNames: readonly string[], md: string): string {
  const names = [...partNames].sort();
  return `// GENERATED by scripts/sync-applet-parts.ts from ParachuteComputer/parachute docs/PARTS.md, docs/SCREENS.md and the
// parts table of docs/WRITE-AN-APPLET.md (checked against src/applet/kits/partLevel.ts). Don't edit: the catalogue is
// made in the app from its kit (src/kit/catalogue.ts); change it there and run the script again.
// Pure text and names: this file imports nothing (build-recipes.ts and applet-code-check.ts say why).

/** The app commit the catalogue was copied at. */
export const APPLET_PARTS_FROM = ${JSON.stringify(sha)};

/** Every kit part and call an applet may import from \`"parachute"\`: the names of src/applet/kits/partLevel.ts, each with its entry below. */
export const APPLET_PART_NAMES = ${JSON.stringify(names)} as const;

/** The applet kit's catalogue: every part (when to use it, what instead, its props and an example), every call, the
 *  layout classes and eight whole screens to start from. */
export const APPLET_PARTS = ${JSON.stringify(md)};
`;
}

/** Parse generated constants back out of `applet-parts.generated.ts` without importing external dependencies. */
export function parseGenerated(source: string): { from: string; partNames: string[]; parts: string } {
  const fromMatch = /export\s+const\s+APPLET_PARTS_FROM\s*=\s*("[^"]*")\s*;/.exec(source);
  const namesMatch = /export\s+const\s+APPLET_PART_NAMES\s*=\s*(\[[\s\S]*?\])\s*as\s+const\s*;/.exec(source);
  const partsMatch = /export\s+const\s+APPLET_PARTS\s*=\s*("(?:\\.|[^"\\])*")\s*;/.exec(source);
  if (!fromMatch || !namesMatch || !partsMatch) {
    throw new Error("applet-parts.generated.ts is missing APPLET_PARTS_FROM, APPLET_PART_NAMES or APPLET_PARTS");
  }
  return {
    from: JSON.parse(fromMatch[1]!) as string,
    partNames: JSON.parse(namesMatch[1]!) as string[],
    parts: JSON.parse(partsMatch[1]!) as string,
  };
}

/** A commit, whole (from the checkout's git metadata) or as `--sha` gives it where that can't be read: a sandboxed
 *  worktree may know its commit only by the short name its brief gives. */
const SHA = /^[0-9a-f]{7,40}$/;

function checkNoStaleComponentsLinks(fileLabel: string, text: string): string[] {
  const issues: string[] = [];
  if (/\bCOMPONENTS\.md\b/.test(text)) {
    issues.push(`${fileLabel} still references stale docs/COMPONENTS.md (canonical reference is docs/PARTS.md)`);
  }
  return issues;
}

/** Self-check core's own generated file, checker exports and recipe links (no sibling app checkout required). */
export function runSelfCheck(paths = { out: OUT, codeCheck: CODE_CHECK, buildRecipes: BUILD_RECIPES }): string[] {
  const errors: string[] = [];
  if (!existsSync(paths.out)) return [`missing ${paths.out}`];
  const raw = readFileSync(paths.out, "utf8");
  let parsed: ReturnType<typeof parseGenerated>;
  try {
    parsed = parseGenerated(raw);
  } catch (e) {
    return [(e as Error).message];
  }
  if (!SHA.test(parsed.from)) {
    errors.push(`APPLET_PARTS_FROM is not a git SHA (7 to 40 hex): ${JSON.stringify(parsed.from)}`);
  }
  const mdParts = partNamesFromMarkdown(parsed.parts);
  const { missing, extra } = diffSets(mdParts, parsed.partNames);
  if (missing.length || extra.length) {
    errors.push(`APPLET_PART_NAMES differs from headings in APPLET_PARTS (missing: [${missing.join(", ")}], extra: [${extra.join(", ")}])`);
  }
  if (existsSync(paths.codeCheck)) {
    const codeCheck = readFileSync(paths.codeCheck, "utf8");
    if (!/\bAPPLET_PART_NAMES\b/.test(codeCheck)) {
      errors.push("applet-code-check.ts does not import/use APPLET_PART_NAMES from applet-parts.generated.ts");
    }
    const known = exportsFromCodeCheck(codeCheck, parsed.partNames);
    const missingInChecker = mdParts.filter((p) => !known.has(p));
    if (missingInChecker.length) {
      errors.push(`applet-code-check.ts PARACHUTE_EXPORTS is missing parts from APPLET_PARTS: ${missingInChecker.join(", ")}`);
    }
  }
  errors.push(...checkNoStaleComponentsLinks("applet-parts.generated.ts", parsed.parts));
  if (existsSync(paths.buildRecipes)) {
    errors.push(...checkNoStaleComponentsLinks("build-recipes.ts", readFileSync(paths.buildRecipes, "utf8")));
  }
  return errors;
}


/** Parse CLI arguments for `scripts/sync-applet-parts.ts`. Returns null when invalid. */
export function parseCliArgs(args: readonly string[]):
  | { mode: "self-check" }
  | { mode: "sync" | "check"; app: string; sha?: string }
  | null {
  if (args.length === 1 && args[0] === "--self-check") return { mode: "self-check" };
  let app: string | undefined;
  let check = false;
  let sha: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--check") {
      if (check) return null;
      check = true;
    } else if (a === "--sha") {
      const next = args[++i];
      if (!next || !SHA.test(next) || sha !== undefined) return null;
      sha = next;
    } else if (a.startsWith("-")) {
      return null;
    } else if (app === undefined) {
      app = a;
    } else {
      return null;
    }
  }
  if (!app) return null;
  if (check && sha !== undefined) return null;
  return { mode: check ? "check" : "sync", app, ...(sha ? { sha } : {}) };
}

if (import.meta.main) {
  const parsedArgs = parseCliArgs(process.argv.slice(2));
  if (parsedArgs?.mode === "self-check") {
    const errors = runSelfCheck();
    if (errors.length) {
      for (const err of errors) console.error(`sync-applet-parts --self-check: ${err}`);
      process.exit(1);
    }
    const { partNames, from } = parseGenerated(readFileSync(OUT, "utf8"));
    console.log(`applet-parts.generated.ts: self-check ok (${partNames.length} parts, from ${from.slice(0, 7)})`);
    process.exit(0);
  }

  const app = parsedArgs?.app ?? "";
  const pagePaths = app
    ? {
        parts: join(app, "docs", "PARTS.md"),
        screens: join(app, "docs", "SCREENS.md"),
        guide: join(app, "docs", "WRITE-AN-APPLET.md"),
        partLevel: join(app, "src", "applet", "kits", "partLevel.ts"),
      }
    : null;
  if (!parsedArgs || !pagePaths || !Object.values(pagePaths).every((p) => existsSync(p))) {
    console.error(
      "usage: bun scripts/sync-applet-parts.ts <a checkout of ParachuteComputer/parachute> [--sha <hex>]\n" +
        "       bun scripts/sync-applet-parts.ts <a checkout of ParachuteComputer/parachute> --check\n" +
        "       bun scripts/sync-applet-parts.ts --self-check\n" +
        "(expects docs/PARTS.md, docs/SCREENS.md, docs/WRITE-AN-APPLET.md and src/applet/kits/partLevel.ts in the app checkout)",
    );
    process.exit(2);
  }

  // the checkout's own commit; a folder without git metadata inside another repo has none (rev-parse would find the outer one)
  let head: string | undefined;
  try {
    const git = (...a: string[]) => execFileSync("git", ["-C", app, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    if (git("rev-parse", "--show-cdup") === "") head = git("rev-parse", "HEAD");
  } catch {
    head = undefined;
  }
  if (parsedArgs.sha && head && !head.startsWith(parsedArgs.sha)) {
    // --sha is for a checkout whose git metadata can't be read, never to stamp another commit than the one copied
    console.error(`sync-applet-parts: --sha ${parsedArgs.sha} is not the checkout's HEAD ${head}`);
    process.exit(2);
  }
  // --check ignores APPLET_PARTS_FROM, so a sandboxed worktree or snapshot without reachable git metadata still checks cleanly
  const sha = parsedArgs.sha ?? head ?? (parsedArgs.mode === "check" ? "0".repeat(40) : undefined);
  if (!sha) {
    console.error("sync-applet-parts: can't read the checkout's commit; pass --sha <hex>");
    process.exit(2);
  }
  let md: string;
  let mdParts: string[];
  try {
    ({ md, partNames: mdParts } = assembleCatalogue({
      parts: readFileSync(pagePaths.parts, "utf8"),
      screens: readFileSync(pagePaths.screens, "utf8"),
      guide: readFileSync(pagePaths.guide, "utf8"),
      partLevel: readFileSync(pagePaths.partLevel, "utf8"),
    }));
  } catch (e) {
    console.error(`sync-applet-parts: ${(e as Error).message}`);
    process.exit(1);
  }

  const text = renderGenerated(sha, mdParts, md);
  if (parsedArgs.mode === "check") {
    // the commit moves with every app change; what an AI reads is the text and part names
    const now = existsSync(OUT) ? readFileSync(OUT, "utf8") : "";
    const same = now.replace(/APPLET_PARTS_FROM = "[^"]*"/, "") === text.replace(/APPLET_PARTS_FROM = "[^"]*"/, "");
    if (!same) {
      console.error("applet-parts.generated.ts differs from the app's docs/PARTS.md, docs/SCREENS.md, the guide's parts table or partLevel.ts: run scripts/sync-applet-parts.ts");
      process.exit(1);
    }
    const selfErrors = runSelfCheck();
    if (selfErrors.length) {
      for (const err of selfErrors) console.error(`sync-applet-parts --check: ${err}`);
      process.exit(1);
    }
    const dtsPath = join(app, "applets", "parachute.d.ts");
    if (!existsSync(dtsPath)) {
      console.error("app checkout has no applets/parachute.d.ts: can't check applet-code-check.ts's exports against it");
      process.exit(1);
    }
    {
      const dtsExports = dtsExportsFromDts(readFileSync(dtsPath, "utf8"));
      const known = exportsFromCodeCheck(readFileSync(CODE_CHECK, "utf8"), mdParts);
      const missingInChecker = dtsExports.filter((x) => !known.has(x));
      if (missingInChecker.length) {
        console.error(
          `applet-code-check.ts PARACHUTE_EXPORTS is missing exports from app applets/parachute.d.ts: ${missingInChecker.join(", ")}`,
        );
        process.exit(1);
      }
    }
    console.log(`applet-parts.generated.ts: matches the app's PARTS.md, SCREENS.md, guide calls and partLevel.ts (${mdParts.length} parts and calls)`);
  } else {
    writeFileSync(OUT, text);
    console.log(`applet-parts.generated.ts: ${mdParts.length} parts, ${md.length} characters, from ${sha.slice(0, 7)}`);
  }
}
