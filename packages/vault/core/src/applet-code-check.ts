/**
 * An applet's code, checked the way the Parachute app will run it (T-721 Phase 1). Before this an AI wrote an applet
 * blind: the write landed, and only the person opening it saw "This applet stopped". Now the write's reply (and
 * `check-applet`) says what the app would say: the code doesn't compile (and where), it has no default export, it
 * imports a package the frame doesn't give (`lucide-react`, `lodash`), it takes a part `"parachute"` hasn't got
 * (`Modal`, `Spinner`), a top-level name shadows an import, or its CSS uses what an older phone's WebView can't read.
 *
 * The rules are the app's (ParachuteComputer/parachute src/applet/check.ts, code.ts, imports.ts, kits/partLevel.ts,
 * applets/parachute.d.ts), copied at {@link APPLET_KIT_FROM}: the same compiler (sucrase 3.35.1, the same transforms),
 * the same reading of `require(...)`, the same import list, with kit parts imported directly from
 * {@link APPLET_PART_NAMES} (generated from docs/PARTS.md and src/applet/kits/partLevel.ts). Findings are advice for a
 * write, never a refusal: the app owns the rules, and a newer app may take what this file doesn't know
 * (applet-record.ts says the same of the manifest).
 *
 * Pure: no store, no file system, no network, and no `bun:` or `node:` import, so a Worker (Cloud's vault Durable
 * Object) bundles it as it is. sucrase is plain JavaScript.
 */
import { transform } from "sucrase";
import { APPLET_PART_NAMES } from "./applet-parts.generated.js";

/** The app commit the rules and names below were copied from (ParachuteComputer/parachute, branch next). */
export const APPLET_KIT_FROM = "74e4e7498fe27f37f2f21371f61e47b1419bc5e8";

/** What a TSX/JSX applet may import (app src/applet/code.ts PROVIDED_IMPORTS). */
export const PROVIDED_IMPORTS = ["react", "react-dom", "react-dom/client", "react/jsx-runtime", "parachute", "yaml"] as const;

/** The longest code an applet opened from someone else's vault may be, in characters (app src/vault/limited.ts). */
export const MAX_CODE_CHARS = 200_000;

/** The longest single file or body the checker will compile or scan, in characters (2× MAX_CODE_CHARS). Past this,
 *  sucrase and regex scans are skipped and an error is returned immediately to prevent CPU exhaustion. */
export const MAX_COMPILE_CHARS = 400_000;

/** The most characters the checker will compile or scan across an applet and its sibling files combined. */
export const MAX_TOTAL_COMPILE_CHARS = 1_000_000;

const tooLargeError = (where: string, chars: number) =>
  `${where} is too large to check (${chars.toLocaleString("en-US")} characters; limit is ${MAX_COMPILE_CHARS.toLocaleString("en-US")}), so nothing else about it was checked: split it into files of its own`;

/** A finding that the code wasn't checked for its size, not that the app won't run it. */
export const isTooLargeToCheck = (finding: string): boolean => / too large to check \(/.test(finding);

/** The prefix of a component import, `import Events from "component:events"` (app src/applet/imports.ts). */
const IMPORT_PREFIX = "component:";
const PLAIN_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
/** A file of its own: `./name` or `./name.css`, in its own folder (app src/applet/imports.ts FILE). */
const PLAIN_FILE = /^\.\/[a-z0-9][a-z0-9-]{0,39}(?:\.css)?$/;
const MAX_FILES = 24;

/**
 * Every name `import { … } from "parachute"` may take: the parts (synced into {@link APPLET_PART_NAMES} from
 * ParachuteComputer/parachute docs/PARTS.md and src/applet/kits/partLevel.ts), the kit's calls
 * (src/applet/kits/frameKit.ts, the `uni` object and what joins it), and the names the app's own
 * `applets/parachute.d.ts` declares, types included (`import { Queued } from "parachute"` without `type` is valid
 * TypeScript: the compiler drops it).
 */
export const PARACHUTE_EXPORTS: ReadonlySet<string> = new Set([
  // parts (generated from docs/PARTS.md + src/applet/kits/partLevel.ts)
  ...APPLET_PART_NAMES,
  // the kit's calls
  "app", "audio", "call", "contract", "frameFetch", "jobs", "launch", "onBack", "onFresh", "onLaunch", "onOpen",
  "onProps", "onQueued", "onReach", "onShown", "props", "reach", "ready", "saved", "services", "shown", "signal",
  "storage", "techne", "theme", "vault", "VaultClient", "vaults", "voice",
  // types (applets/parachute.d.ts)
  "AggregateBucket", "AggregateQuery", "AggregateScalar", "AppletLink", "AppletLinkEnd", "AppletRecord", "AppletTheme", "AppletVault",
  "AttachmentKind", "AttachOptions", "AttachSource", "BarItem", "BoardColumn", "BoardItem", "ChipOption", "FieldFilter",
  "FieldItem", "IconName", "JobFields",
  "KeptFolderInfo", "KeptRecording", "LiveRecording", "MarkdownLinkRenderer", "MarkdownToken", "MarkdownTokenMatch",
  "MarkdownTokenRenderer", "PickedFile", "Queued", "ReadyContext", "RecordQuery", "SettingsOptions", "SettingsStore",
  "SignedEvent", "SkippedKeptFile", "StatItem", "TabItem", "TableColumn", "TableGroup", "TableRow", "TextWindow",
  "TimelineItem", "Tone", "TranscribeProgress", "TranscribeStatus", "TrendSeries", "UploadManifest", "VaultInfo", "VaultsRecord",
  "VaultTranscriptionInfo", "WhenYmd",
  // a default import is the whole kit
  "default",
]);

/** The parts, for a message that names what to use instead. */
const PARTS_HINT = "Page, Section, Lead, List, Card, Button, Field, Write, Drawer, Tabs, Table, Empty, Loading, Problem";

/** What an AI commonly imports that no applet has, with what to use instead. */
const IMPORT_HINTS: Readonly<Record<string, string>> = {
  "lucide-react": "draw with the kit's parts (e.g. `Icon`), or a character in text",
  "react-icons": "draw with the kit's parts (e.g. `Icon`), or a character in text",
  "@heroicons/react": "draw with the kit's parts (e.g. `Icon`), or a character in text",
  lodash: "write the few lines in the applet",
  axios: "the kit's `vault` calls, or `services.fetch`",
  "date-fns": "the kit's `when`",
  dayjs: "the kit's `when`",
  moment: "the kit's `when`",
  clsx: "a template string",
  classnames: "a template string",
};

/** A part an AI commonly invents, with the one to use. */
const PART_HINTS: Readonly<Record<string, string>> = {
  Modal: "Drawer",
  Dialog: "Drawer",
  Sheet: "Drawer",
  Spinner: "Loading",
  Input: "Field",
  TextInput: "Field",
  TextArea: "Write",
  Textarea: "Write",
  Badge: "Tag",
  Chip: "Tag",
  Select: "Choice",
  Toggle: "Choice",
  Header: "Page",
  Heading: "Section",
  Hero: "Lead",
  Stat: "Figure",
  Stats: "StatGrid",
  Progress: "Meter",
  ProgressBar: "Meter",
  ProgressRing: "Ring",
  CircularProgress: "Ring",
  Alert: "Callout",
  Banner: "Callout",
  ErrorMessage: "Problem",
  Chart: "Bars",
  BarChart: "Bars",
  LineChart: "Trend",
  Sparkline: "Spark",
  Kanban: "Board",
  Calendar: "Month",
  DescriptionList: "Facts",
  Grid: "Table",
  ListItem: "List",
};

/** CSS an older phone's WebView (Android System WebView before 2023, as on the Daylight DC-1) can't read: the whole
 *  rule is dropped there, so the applet looks broken on that phone and right everywhere else. */
const OLD_WEBVIEW_CSS: readonly { find: RegExp; what: string; instead: string }[] = [
  { find: /:has\(/, what: "`:has(`", instead: "a class set from the code" },
  { find: /\bcolor-mix\(/, what: "`color-mix(`", instead: "a theme token (`var(--muted)`, `var(--surface)`)" },
  { find: /\blight-dark\(/, what: "`light-dark(`", instead: "the theme's tokens, which already follow light and dark" },
];

export type AppletCodeKind = "tsx" | "jsx" | "html";

export interface AppletCodeFile {
  /** Its name in the applet's folder (`shelf` for `Applets/Reading/shelf`). */
  name: string;
  extension: string;
  body: string;
}

export interface AppletCodeInput {
  body: string;
  /** The record's extension; `tsx` when left out. */
  extension?: string | null;
  /** The records beside it in its folder, when known (a check by id reads them). Left out: its own imports of
   *  `./name` aren't looked for. */
  files?: readonly AppletCodeFile[];
}

export interface AppletCodeCheck {
  /** What keeps it from running: the app would refuse it, or it would stop. */
  errors: string[];
  /** What runs, but wrong somewhere, or not on every phone. */
  warnings: string[];
  /** Every module the compiled code requires (TSX/JSX). */
  imports: string[];
  /** The body's size in UTF-8 bytes. */
  bytes: number;
}

const quote = (s: string) => JSON.stringify(s.length > 60 ? `${s.slice(0, 59)}…` : s);

/** A comment or a string literal in some text: where it starts and ends. */
type Lexeme = { comment: boolean; start: number; end: number };
const isLineEnd = (c: string | undefined) => c === "\n" || c === "\r" || c === "\u2028" || c === "\u2029";

/**
 * The comments and string literals in some text, left to right, as a global regex finds them: `js` is
 * `/(\/\*[\s\S]*?\*\/|\/\/[^\n]*)|("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`)/g`, `literals` its strings alone,
 * and `css` `/("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|\/\*[\s\S]*?\*\//g` (CSS strings may span lines). The same answer, in
 * linear time: the regex tries an unclosed quote again from every later quote of its kind, which makes a long line of
 * `"\` take seconds. An unclosed literal from `p` fails where it stops, and so does every same quote before that (each
 * is the escaped half of a pair, so its walk joins the first), so a failure is remembered per quote.
 */
function lexemes(code: string, grammar: "js" | "literals" | "css"): Lexeme[] {
  const out: Lexeme[] = [];
  const n = code.length;
  const comments = grammar !== "literals";
  const lineComments = grammar === "js";
  const templates = grammar !== "css";
  const failsBefore: Record<string, number> = { '"': -1, "'": -1, "`": -1 };
  let blockCloses = true;
  let p = 0;
  while (p < n) {
    const c = code[p]!;
    if (comments && c === "/" && code[p + 1] === "*" && blockCloses) {
      const close = code.indexOf("*/", p + 2);
      if (close >= 0) { out.push({ comment: true, start: p, end: close + 2 }); p = close + 2; continue; }
      blockCloses = false;
    } else if (lineComments && c === "/" && code[p + 1] === "/") {
      const nl = code.indexOf("\n", p);
      const end = nl < 0 ? n : nl;
      out.push({ comment: true, start: p, end });
      p = end;
      continue;
    } else if ((c === '"' || c === "'" || (templates && c === "`")) && p >= failsBefore[c]!) {
      const stopsAtNewline = c !== "`" && grammar !== "css";
      let i = p + 1;
      let closed = false;
      while (i < n) {
        const d = code[i]!;
        if (d === c) { closed = true; break; }
        if (stopsAtNewline && d === "\n") break;
        if (d === "\\") {
          if (i + 1 < n && !isLineEnd(code[i + 1])) { i += 2; continue; }
          break;
        }
        i++;
      }
      if (closed) { out.push({ comment: false, start: p, end: i + 1 }); p = i + 1; continue; }
      failsBefore[c] = i;
    }
    p++;
  }
  return out;
}

/** The text with each comment one space: what `text.replace(<the grammar's regex>, (m, str) => str ?? " ")` gives. */
function blankComments(text: string, grammar: "js" | "css"): string {
  const parts: string[] = [];
  let at = 0;
  for (const l of lexemes(text, grammar)) {
    if (!l.comment) continue;
    parts.push(text.slice(at, l.start), " ");
    at = l.end;
  }
  parts.push(text.slice(at));
  return parts.join("");
}

/** Comments out, strings kept (app src/kit/conformance.ts withoutComments, code.ts). */
export const withoutComments = (code: string): string => blankComments(code, "js");

/** Each quoted string (not a template) that follows `prefix` (a regex source), in one pass over comments and strings
 *  (app src/applet/imports.ts stringsAfter). `prefix` is matched in the code between the last comment or string and
 *  this one, as the app's single regex `(comment)|(prefix)?(string)` would. */
function stringsAfter(code: string, prefix: string): string[] {
  const out: string[] = [];
  const before = new RegExp(String.raw`(?:${prefix})$`);
  let last = 0;
  for (const l of lexemes(code, "js")) {
    const from = last;
    last = l.end;
    // Each run of spaces read as one: the prefix's `\s*` then matches the same, and a long run before a string can't
    // make the regex backtrack through it from every start.
    if (l.comment || code[l.start] === "`" || !before.test(code.slice(from, l.start).replace(/\s+/g, " "))) continue;
    out.push(code.slice(l.start + 1, l.end - 1));
  }
  return out;
}

/** Every module compiled code requires (app src/applet/check.ts requiresOf). */
export const requiresOf = (js: string): string[] => [...new Set(stringsAfter(js, String.raw`\brequire\s*\(\s*`))];
/** The files of its own a module imports, `./name` (app src/applet/imports.ts filesOf). */
const filesOf = (code: string): string[] => [...new Set(stringsAfter(code, String.raw`\bfrom\s*|\bimport\s*\(?\s*`).filter((s) => s.startsWith(".")))];
/** The component ids a module imports (app src/applet/imports.ts importsOf). */
const componentsOf = (code: string): string[] => [...new Set(stringsAfter(code, String.raw`\bfrom\s*|\bimport\s*\(?\s*`).filter((s) => s.startsWith(IMPORT_PREFIX)).map((s) => s.slice(IMPORT_PREFIX.length)))];
const fileName = (spec: string) => spec.slice(2).replace(/\.css$/, "");
/** The files of its own some code imports, as the checker follows them: `./shelf` is a record "shelf" of tsx or jsx,
 *  `./style.css` a record "style" of css. */
export const ownFiles = (code: string): { name: string; css: boolean }[] =>
  filesOf(code).filter((s) => PLAIN_FILE.test(s)).map((s) => ({ name: fileName(s), css: s.endsWith(".css") }));
/** Whether a record's extension is the kind an import of its own asks for. */
export const ownFileFits = (extension: string | null | undefined, css: boolean): boolean => {
  const ext = String(extension ?? "").toLowerCase();
  return css ? ext === "css" : ext === "tsx" || ext === "jsx";
};

/** Does the compiled module set a default export (app src/applet/check.ts hasDefault)? Its first argument is read up
 *  to 500 characters: unbounded, a string of `_createNamedExportFrom(` made the test quadratic. */
const hasDefault = (js: string) => /\bexports\s*\.\s*default\s*=/.test(js) || /_createNamedExportFrom\([^,]{1,500},\s*'default'/.test(js);

type Compiled = { ok: true; js: string } | { ok: false; error: string };

/** One TSX or JSX module into the CommonJS the frame runs, with the app's options (app src/applet/code.ts transpile).
 *  A syntax error says where, by line and column, and shows the line. */
export function transpile(source: string, kind: "tsx" | "jsx"): Compiled {
  if (source.length > MAX_COMPILE_CHARS) {
    return { ok: false, error: tooLargeError("code", source.length) };
  }
  try {
    const out = transform(source, {
      transforms: kind === "tsx" ? ["typescript", "jsx", "imports"] : ["jsx", "imports"],
      jsxRuntime: "automatic",
      production: true,
      disableESTransforms: true,
    });
    return { ok: true, js: out.code };
  } catch (e) {
    const err = e as { message?: unknown; loc?: { line?: unknown; column?: unknown } };
    const first = typeof err?.message === "string" ? err.message.split("\n")[0]! : "it couldn't be read";
    const line = typeof err?.loc?.line === "number" ? err.loc.line : null;
    const column = typeof err?.loc?.column === "number" ? err.loc.column : null;
    if (line === null) return { ok: false, error: first };
    const text = (source.split("\n")[line - 1] ?? "").trim();
    const shown = text ? `: ${quote(text.length > 80 ? `${text.slice(0, 79)}…` : text)}` : "";
    return { ok: false, error: `${first.replace(/\s*\(\d+:\d+\)$/, "")} at line ${line}, column ${column ?? "?"}${shown}` };
  }
}

/** The longest import statement read, in characters. */
const MAX_IMPORT_CHARS = 2_000;

/** Imported local names, but `import type` (app src/applet/check.ts importedNames). */
function importedNames(clean: string): string[] {
  const out: string[] = [];
  // Each line that starts with `import`, read up to MAX_IMPORT_CHARS on: one regex over the whole code
  // (`/^\s*import\s*([^;]+?)\s*from…/gm`) reads to the end from every such line when none says `from`.
  let after = 0;
  for (const line of clean.matchAll(/^[^\S\n\r\u2028\u2029]*import/gm)) {
    if (line.index! < after) continue;
    const m = /^\s*import([^;]*?)from\s*["'][^"']+["'];?/.exec(clean.slice(line.index!, line.index! + MAX_IMPORT_CHARS));
    if (!m) continue;
    after = line.index! + m[0].length;
    const spec = m[1]!.trim();
    if (!spec) continue;
    if (/^type\s+/.test(spec)) continue;
    const braces = /\{([^}]*)\}/.exec(spec);
    if (braces) {
      for (const part of braces[1]!.split(",")) {
        const p = part.trim();
        if (!p || /^type\s+/.test(p)) continue;
        out.push((p.split(/\s+as\s+/)[1] ?? p).trim());
      }
    }
    const head = spec.replace(/\{[^}]*\}/, "").split(",").map((x) => x.trim()).filter(Boolean);
    for (const h of head) out.push(h.replace(/^\*\s+as\s+/, ""));
  }
  return out;
}

/** Top-level value declarations (app src/applet/check.ts topLevelDeclared). */
const topLevelDeclared = (clean: string): string[] =>
  [...clean.matchAll(/^(?:export\s+(?:default\s+)?)?(?:const|let|var|function\*?|class|async\s+function)\s+([A-Za-z_$][\w$]*)/gm)].map((m) => m[1]!);

/** Code with comments out and the text of every string and template literal emptied (`"…"` to `""`), the code in a
 *  template's `${…}` kept and regex literals skipped, so a word in text is never read as code. `keep`: a string kept
 *  as it is (an import's module name), judged by the code just before it. */
function blankLiterals(code: string, keep: (before: string) => boolean = () => false): string {
  let i = 0;
  const n = code.length;
  // A `/` opens a regex literal after an operator, an opening bracket, `=>` or a keyword, and divides after a value.
  // Only the end of the output so far is read (the whole would make the scan quadratic); `x++ / 2` divides.
  const regexAllowed = (out: Output): boolean => {
    const t = out.end(32).trimEnd() || out.endTrimmed(32);
    if (/(?:\+\+|--)$/.test(t)) return false;
    return t === "" || /[(,=:[!&|?{};+\-*%~^]$/.test(t) || /=>$/.test(t) || /\b(?:return|typeof|case|do|else|in|of|void|yield|await|throw|new|delete)$/.test(t);
  };
  const scan = (stopAtBrace: boolean, nesting: number): string => {
    // A template nested deeper than any code does (`${`${`${…`) ends the scan rather than the stack.
    if (nesting > MAX_TEMPLATE_NESTING) { i = n; return ""; }
    const out = new Output();
    let depth = 0;
    // Which open parens head an `if`, `while`, `for` or `with`, and where the last such header closed: a `/` right
    // after one opens a regex (`if (s) /x/.test(s)`), where after any other `)` it divides.
    const parens: boolean[] = [];
    let headerEnd = -1;
    while (i < n) {
      const c = code[i]!;
      if (c === "/" && code[i + 1] === "/") { while (i < n && code[i] !== "\n") i++; out.add(" "); continue; }
      if (c === "/" && code[i + 1] === "*") { const end = code.indexOf("*/", i + 2); i = end < 0 ? n : end + 2; out.add(" "); continue; }
      if (c === '"' || c === "'") {
        const start = i++;
        while (i < n && code[i] !== c && code[i] !== "\n") i += code[i] === "\\" ? 2 : 1;
        i++;
        out.add(keep(code.slice(Math.max(0, start - 12), start)) ? code.slice(start, i) : c + c);
        continue;
      }
      if (c === "`") {
        i++;
        out.add("`");
        while (i < n && code[i] !== "`") {
          if (code[i] === "\\") { i += 2; continue; }
          if (code[i] === "$" && code[i + 1] === "{") { i += 2; out.add("${" + scan(true, nesting + 1) + "}"); continue; }
          i++;
        }
        i++;
        out.add("`");
        continue;
      }
      if (c === "(") parens.push(/(?<![.\w$])(?:if|while|for|with)\s*$/.test(out.end(16)));
      if (c === ")" && parens.pop()) headerEnd = out.length + 1;
      if (c === "/" && ((headerEnd >= 0 && out.length - headerEnd < 32 && out.end(out.length - headerEnd).trim() === "") || regexAllowed(out))) {
        i++;
        let inClass = false;
        while (i < n && code[i] !== "\n" && (inClass || code[i] !== "/")) {
          if (code[i] === "\\") { i += 2; continue; }
          if (code[i] === "[") inClass = true;
          else if (code[i] === "]") inClass = false;
          i++;
        }
        i++;
        while (i < n && /[a-z]/.test(code[i]!)) i++;
        out.add("/(?:)/");
        continue;
      }
      if (stopAtBrace) {
        if (c === "{") depth++;
        else if (c === "}" && depth-- === 0) { i++; return out.toString(); }
      }
      out.add(c);
      i++;
    }
    return out.toString();
  };
  return scan(false, 0);
}

/** How deep blankLiterals follows templates inside templates' `${…}`. */
const MAX_TEMPLATE_NESTING = 64;

/** Text built in parts, with its last characters at hand. Appending to a long string and then slicing its end copies
 *  the whole string each time (the engine flattens it), which made blankLiterals quadratic. */
class Output {
  private parts: string[] = [];
  length = 0;
  /** The last 64 characters up to the last non-space, and the spaces after it (the last 64). */
  private head = "";
  private spaces = "";
  add(s: string): void {
    if (!s) return;
    this.parts.push(s);
    this.length += s.length;
    let k = s.length - 1;
    while (k >= 0 && /\s/.test(s[k]!)) k--;
    if (k < 0) { this.spaces = (this.spaces + s).slice(-64); return; }
    this.head = (this.head + this.spaces + s.slice(0, k + 1)).slice(-64);
    this.spaces = s.slice(k + 1).slice(-64);
  }
  /** The last `k` characters (k at most 64): `text.slice(-k)`, and "" for 0. */
  end(k: number): string { return k <= 0 ? "" : (this.head + this.spaces).slice(-k); }
  /** The last `k` characters once trailing spaces are off: `text.trimEnd().slice(-k)`. */
  endTrimmed(k: number): string { return this.head.slice(-k); }
  toString(): string { return this.parts.join(""); }
}

const PARACHUTE_REQUIRE = /\bvar\s+([A-Za-z_$][\w$]*)\s*=\s*require\(\s*['"]parachute['"]\s*\)/g;
const NAME = String.raw`[A-Za-z_$][\w$]*`;

/**
 * The names a module reads from "parachute". From the compiled module when there is one: the compiler turns each use
 * of a named import into `<binding>.Name` and a namespace import into a wrapper of that binding, and drops an import
 * nothing uses, so what is read here is what the frame will be asked for, and no word in a string or in JSX text
 * counts. When the code doesn't compile, from the source with its strings emptied (JSX text may then still count).
 */
/** The most bindings of "parachute" parachuteNames follows, each one more pass over the code. */
const MAX_BINDINGS = 8;

function parachuteNames(source: string, js: string | null): string[] {
  const out = new Set<string>();
  const esc = (name: string) => name.replace(/\$/g, "\\$");
  /** `bindings`: regex sources, each a name the module's reads go through. */
  const reads = (code: string, bindings: string[]) => {
    for (const b of bindings) {
      const re = new RegExp(String.raw`(?:^|[^\w$.])${b}\s*\??\.\s*(${NAME})`, "g");
      for (const m of code.matchAll(re)) out.add(m[1]!);
    }
  };
  if (js !== null) {
    // Each binding is a pass over the code: a module binds "parachute" once or twice, so a body of thousands of
    // hand-written `require("parachute")`s is read for its first few.
    const modules = [...new Set([...js.matchAll(PARACHUTE_REQUIRE)].map((m) => m[1]!))].slice(0, MAX_BINDINGS);
    if (!modules.length) return [];
    const blank = blankLiterals(js);
    // `import * as P`: `var P = _interopRequireWildcard(_parachute)`, read as `P.X`. `import P`:
    // `var _parachute2 = _interopRequireDefault(_parachute)`, read as `_parachute2.default.X` (the default is the kit).
    const wrappers = (helper: string) => modules.flatMap((m) => [...blank.matchAll(new RegExp(String.raw`\bvar\s+(${NAME})\s*=\s*${helper}\(\s*${esc(m)}\s*\)`, "g"))].map((x) => esc(x[1]!)));
    reads(blank, [...modules.map(esc), ...wrappers("_interopRequireWildcard"), ...wrappers("_interopRequireDefault").map((d) => String.raw`${d}\s*\.\s*default`)]);
    return [...out];
  }
  const clean = blankLiterals(source, (before) => /\b(?:from|import)\s*$/.test(before));
  for (const m of clean.matchAll(/\bimport\s+(?!type\b)(?:[A-Za-z_$][\w$]*\s*,\s*)?\{([^}]{0,2000})\}\s*from\s*["']parachute["']/g)) {
    for (const raw of m[1]!.split(",")) {
      const p = raw.trim();
      if (!p || /^type\s/.test(p)) continue;
      const name = p.split(/\s+as\s+/)[0]!.trim();
      if (/^[A-Za-z_$][\w$]*$/.test(name)) out.add(name);
    }
  }
  const namespaces = [...new Set([...clean.matchAll(/\bimport\s+(?:[A-Za-z_$][\w$]*\s*,\s*)?\*\s*as\s+([A-Za-z_$][\w$]*)\s*from\s*["']parachute["']/g)].map((m) => m[1]!))].slice(0, MAX_BINDINGS);
  reads(clean, namespaces.map(esc));
  return [...out];
}

/** The text of each string and template literal in code (comments out): where an applet's CSS is. */
const literalsOf = (clean: string): string[] => lexemes(clean, "literals").map((l) => clean.slice(l.start, l.end));

/** HTML with each `<!-- … -->` one space; an unclosed one stays, as `/<!--[\s\S]*?-->/g` leaves it (in linear time). */
function withoutHtmlComments(html: string): string {
  const parts: string[] = [];
  let at = 0;
  for (let open = html.indexOf("<!--"); open >= 0; open = html.indexOf("<!--", at)) {
    const close = html.indexOf("-->", open + 4);
    if (close < 0) break;
    parts.push(html.slice(at, open), " ");
    at = close + 3;
  }
  parts.push(html.slice(at));
  return parts.join("");
}

/** The old-WebView CSS in some text, as warnings. */
function cssHazards(text: string, where: string): string[] {
  const found = OLD_WEBVIEW_CSS.filter((h) => h.find.test(text));
  return found.map((h) => `${where} uses ${h.what}, which an older phone's WebView (Android before 2023, as on the Daylight DC-1) can't read, so the whole CSS rule is dropped there: use ${h.instead}`);
}

/** The CSS hazards of TSX/JSX code: in its strings and template literals (a `<style>` text, a style value). */
const codeCssHazards = (code: string, where: string): string[] => cssHazards(literalsOf(withoutComments(code)).join("\n"), where);

/** The kind of code an extension holds, or null. */
export function appletCodeKind(extension: string | null | undefined): AppletCodeKind | null {
  const e = String(extension ?? "tsx").replace(/^\./, "").toLowerCase();
  return e === "tsx" || e === "jsx" || e === "html" ? e : null;
}

/** The imports of compiled code that the frame doesn't give, as errors. `main`: the applet's main record, which alone
 *  may import a component. */
function importProblems(js: string, source: string, where: string, main: boolean): { imports: string[]; errors: string[] } {
  const imports = requiresOf(js);
  const errors: string[] = [];
  const own = filesOf(source);
  const components = componentsOf(source);
  for (const spec of imports) {
    if ((PROVIDED_IMPORTS as readonly string[]).includes(spec)) continue;
    if (spec.startsWith(".")) {
      if (!PLAIN_FILE.test(spec)) errors.push(`${where} imports ${quote(spec)}: a file of its own is "./name" or "./name.css", in its own folder`);
      else if (!own.includes(spec)) errors.push(`${where} requires ${quote(spec)} without importing it: the frame loads a file of its own only for \`import … from "${spec}"\``);
      continue;
    }
    if (spec.startsWith(IMPORT_PREFIX)) {
      if (!main) errors.push(`${where} imports a component (${quote(spec)}): only the applet's main record may`);
      continue;
    }
    const hint = IMPORT_HINTS[spec] ?? IMPORT_HINTS[spec.split("/")[0]!];
    errors.push(
      `${where} imports ${quote(spec)}, which no applet has: an applet may import only ${PROVIDED_IMPORTS.join(", ")}, its own files ("./name") and components ("component:<id>")` +
        (hint ? `; instead, ${hint}` : ""),
    );
  }
  if (main) {
    for (const id of components) if (!(id.length <= 40 && PLAIN_ID.test(id))) errors.push(`${where} imports the component ${quote(IMPORT_PREFIX + id)}: an id is short kebab-case`);
  }
  return { imports, errors };
}

/** The `"parachute"` names code takes that the kit hasn't got, as errors. `js`: the compiled module, or null. */
function unknownParts(source: string, js: string | null, where: string): string[] {
  const unknown = parachuteNames(source, js).filter((n) => !PARACHUTE_EXPORTS.has(n));
  return unknown.slice(0, 6).map((n) => {
    const meant = PART_HINTS[n];
    return `${where} takes ${quote(n)} from "parachute", which has no such part or call, so it would stop when it uses it: ${meant ? `use \`${meant}\`` : `its parts are ${PARTS_HINT} and the rest in the parts catalogue (docs topic \`build/components\`)`}`;
  });
}

/** Top-level names that shadow an import, as warnings. */
function shadowed(clean: string, where: string): string[] {
  const imported = new Set(importedNames(clean));
  const out: string[] = [];
  for (const name of new Set(topLevelDeclared(clean))) {
    if (imported.has(name)) out.push(`${where} declares ${quote(name)} at the top, the name of an import: the compiled module then reads the wrong one; rename one of them`);
  }
  return out;
}

/** Check one TSX/JSX module: compile, default export (`main` only), imports, parts, shadowing, CSS. */
function checkModule(source: string, kind: "tsx" | "jsx", where: string, main: boolean, out: AppletCodeCheck): void {
  const clean = withoutComments(source);
  const compiled = transpile(source, kind);
  if (!compiled.ok) {
    out.errors.push(`${where} doesn't compile: ${compiled.error}`);
  } else {
    if (main && !hasDefault(compiled.js)) out.errors.push(`${where} has no default export: the app shows the module's default export (\`export default function App() { … }\`)`);
    const { imports, errors } = importProblems(compiled.js, source, where, main);
    if (main) out.imports = imports;
    out.errors.push(...errors);
  }
  out.errors.push(...unknownParts(source, compiled.ok ? compiled.js : null, where));
  out.warnings.push(...shadowed(clean, where));
  out.warnings.push(...codeCssHazards(source, where));
}

/**
 * Check an applet's code as the app will run it. Pure and synchronous. `errors` are what keep it from running
 * (a syntax error, no default export, an import the frame doesn't give, a part `"parachute"` hasn't got, a file it
 * imports that isn't there); `warnings` what runs, but not right (a top-level name shadowing an import, CSS an older
 * WebView drops, code past the size an applet from someone else's vault may have).
 */
export function checkAppletCode(input: AppletCodeInput): AppletCodeCheck {
  const body = typeof input.body === "string" ? input.body : "";
  const out: AppletCodeCheck = { errors: [], warnings: [], imports: [], bytes: new TextEncoder().encode(body).byteLength };
  const kind = appletCodeKind(input.extension);
  if (!kind) {
    out.errors.push(`the extension is ${quote(String(input.extension))}: an applet's code is "tsx", "jsx" or "html"`);
    return out;
  }
  if (!body.trim()) {
    out.errors.push("the body is empty: it holds the code");
    return out;
  }
  if (body.length > MAX_CODE_CHARS && (kind === "html" || body.length <= MAX_COMPILE_CHARS)) {
    out.warnings.push(`the code is ${body.length.toLocaleString("en-US")} characters, past the ${MAX_CODE_CHARS.toLocaleString("en-US")} an applet opened from someone else's vault may have: split it into files of its own`);
  }
  // HTML isn't compiled, and its scan is linear: no ceiling.
  if (kind === "html") {
    out.warnings.push(...cssHazards(withoutHtmlComments(body), "the page"));
    return out;
  }
  if (body.length > MAX_COMPILE_CHARS) {
    out.errors.push(tooLargeError("the code", body.length));
    return out;
  }
  checkModule(body, kind, "the code", true, out);

  // Its own files, when the records beside it are known: each one it (or a file of its) imports is there, of its kind,
  // compiles and imports only what the frame gives (app src/applet/check.ts, step 9).
  let totalChars = body.length;
  const first = filesOf(body).filter((s) => PLAIN_FILE.test(s));
  if (input.files && first.length) {
    // A name may have two records, one per extension (`shelf` of tsx and `shelf` of css): the one of the kind asked for.
    const files = new Map<string, AppletCodeFile[]>();
    for (const f of input.files) files.set(f.name, [...(files.get(f.name) ?? []), f]);
    const seen = new Set<string>();
    const queue = [...first];
    while (queue.length) {
      const spec = queue.shift()!;
      if (seen.has(spec)) continue;
      seen.add(spec);
      if (!PLAIN_FILE.test(spec)) continue; // named as the importing module's own problem
      if (seen.size > MAX_FILES) { out.errors.push(`it has more than ${MAX_FILES} files`); break; }
      const name = fileName(spec);
      const css = spec.endsWith(".css");
      const named = files.get(name) ?? [];
      const f = named.find((x) => ownFileFits(x.extension, css)) ?? named[0];
      const where = `file ${quote(name)}`;
      if (!f) { out.errors.push(`it imports ${quote(spec)}, and there is no record ${quote(name)} in its folder`); continue; }
      const ext = String(f.extension ?? "").toLowerCase();
      if (!ownFileFits(ext, css)) { out.errors.push(`${where} is ${quote(ext || "md")}: ${quote(spec)} needs ${css ? "css" : "tsx or jsx"}`); continue; }
      if (f.body.length > MAX_COMPILE_CHARS) {
        out.errors.push(tooLargeError(where, f.body.length));
        continue;
      }
      if (totalChars + f.body.length > MAX_TOTAL_COMPILE_CHARS) {
        out.errors.push(`the applet and its files are too large to check (${(totalChars + f.body.length).toLocaleString("en-US")} characters; limit is ${MAX_TOTAL_COMPILE_CHARS.toLocaleString("en-US")}), so the rest of its files weren't checked`);
        break;
      }
      totalChars += f.body.length;
      if (f.body.length > MAX_CODE_CHARS) out.warnings.push(`${where} is ${f.body.length.toLocaleString("en-US")} characters, past the ${MAX_CODE_CHARS.toLocaleString("en-US")} a file from someone else's vault may have`);
      // CSS has only `/* */` comments: `//` is no comment there (`url(http://…)`).
      if (css) { out.warnings.push(...cssHazards(blankComments(f.body, "css"), where)); continue; }
      checkModule(f.body, ext as "tsx" | "jsx", where, false, out);
      queue.push(...filesOf(f.body).filter((s) => PLAIN_FILE.test(s)));
    }
  }
  return out;
}
