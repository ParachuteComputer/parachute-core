/**
 * An applet record the Parachute app can't run, said at the write (T-476; Aaron, 11-28: "big yes to Claude editing
 * Applets"). An applet is one record of type `parachute/applet` (schema 34, T-643): its manifest in top-level fields
 * (`contract`, `slug`, `name`, `access`…; before schema 34 a nested `fields.applet` with `id`), its code in the body,
 * `tsx` its extension. The registry's schema (builtin-types.ts) refuses a missing or mistyped field at the write; this
 * file adds the app's own finer rules as a warning. The app decides whether it runs; the vault only keeps the record. So a write
 * that left one the app can't read used to fail silently: it landed, the applet never showed, and nothing said why.
 * The commonest way there was the old rule that fields merged one level deep, so a change to one key of the nested
 * manifest replaced all of it; since schema 34 fields merge at any depth (RFC 7386) and the manifest is flat.
 *
 * {@link appletWarning} is the warning a write's reply carries then (`applet_manifest`). A warning, never a refusal:
 * the app owns the manifest's rules (ParachuteComputer/parachute src/applet/manifest.ts), and a newer app may take
 * what this file doesn't know. It checks only what has held since contract 2: the record's shape, the manifest's three
 * required keys (`access` may be left out, or empty: an applet that reads no folder), its known keys, and the shape of
 * `access`. The same warning carries {@link appletAdvice}: what the app runs but does wrong (T-591). One thing is refused instead: an `access` that isn't a list of `{vault, allow}` at all
 * ({@link appletAccessShapeProblem}), which no app reads. A manifest the app would run must never get a problem
 * ({@link appletProblems}): src/applet-warning.test.ts holds the app's own
 * shipped manifests' shapes to that. Pure; no store.
 */
import type { QueryWarning } from "./query-warnings.ts";
import { normalizePath } from "./paths.js";
import { opensOf } from "./applet-opens.js";
import { checkAppletCode, isTooLargeToCheck, MAX_COMPILE_CHARS, type AppletCodeFile } from "./applet-code-check.js";

export const APPLET_TAG = "parachute/applet";
const isAppletTagName = (t: string): boolean => t === APPLET_TAG;
/** What an applet's code may be (the record's extension). */
const CODE_EXTENSIONS = ["tsx", "jsx", "html"];
/** The manifest's keys at contract 2. The app refuses the whole applet for one it doesn't know. */
export const APPLET_MANIFEST_KEYS: ReadonlySet<string> = new Set([
  "contract",
  "slug",
  "name",
  "glyph",
  "note",
  "access",
  "reach",
  "search",
  "screens",
  "opens",
  "app",
  "services",
  "embeds",
  "signals",
  "techne",
  "settings",
  "pick",
  "needs",
  "copied_from",
  "offline",
  "id", // the legacy blob's name for `slug` (APPLET_BLOB_KEYS)
]);
const ACCESS_ENTRY_KEYS: ReadonlySet<string> = new Set(["vault", "allow"]);
const ACCESS_RULE_KEYS: ReadonlySet<string> = new Set(["path", "verbs", "type", "own"]);
const VERBS = ["read", "create", "update"];
const ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const code = (s: unknown) => `\`${String(s).replace(/[`\r\n\t]+/g, " ").slice(0, 40)}\``;

/**
 * The keys `vault.queryRecords({...})` reads in an applet (T-591). The app's kit (ParachuteComputer/parachute
 * src/applet/kits/frameKit.ts) renames `type`, `fields`, `body`, `includeBody` and `includeFields` and hands the rest
 * to `@openparachute/surface-client`'s `buildNotesQuery`, which reads its own camelCase keys and passes any other key
 * with a string value through as a query parameter of `GET /api/notes`. So a key is read when it is one of those, or a
 * parameter that route reads (`search`, or `path_prefix: "Tasks/"` as a string). `type` is read since the app's
 * ParachuteComputer/parachute#337 (frameKit.ts `withType`). Any other key is dropped (`folder`,
 * `prefix`) or, with a value that isn't a string, makes the call throw (`include_body: true`).
 */
export const QUERY_RECORDS_KIT_KEYS: ReadonlySet<string> = new Set([
  // the kit's record words
  "type", "fields", "body", "includeBody", "includeFields",
  // buildNotesQuery
  "tag", "tagMatch", "expand", "excludeTag", "hasTags", "hasLinks", "path", "pathPrefix", "extension", "metadata",
  "date", "orderBy", "sort", "limit", "offset", "includeContent", "includeMetadata", "includeLinks",
  "includeAttachments", "includeLinkCount", "linkCountDirection",
]);

/** GET /api/notes parameters the kit passes through, read only when their value is a string. */
const QUERY_RECORDS_ROUTE_KEYS: ReadonlySet<string> = new Set([
  "search", "search_mode", "cursor", "near_text", "semantic", "path_prefix", "exclude_path_prefix", "tag_match",
  "exclude_tag", "has_tags", "has_links", "has_broken_links", "has_ambiguous_links", "order_by", "subtypes",
  "created_by", "created_via", "last_updated_by", "last_updated_via", "expand_links", "expand_depth", "expand_mode",
  "include_content", "include_metadata", "include_links", "include_attachments", "include_link_count",
  "link_count_direction",
]);

/** The key meant, for a dropped one an AI commonly writes. */
const QUERY_RECORDS_HINTS: Readonly<Record<string, string>> = {
  folder: "pathPrefix",
  prefix: "pathPrefix",
  types: "type",
  tags: "tag",
  order: "sort",
};

export interface AppletRecordLike {
  tags?: readonly string[];
  extension?: string;
  metadata?: Record<string, unknown> | null;
  content?: string;
}

/** What the app counts as hidden in a manifest's text (its src/applet/contract.ts INVISIBLE), which refuses the whole
 *  applet: control and format characters, unassigned and private code points, every default-ignorable one (an emoji's
 *  variation selector U+FE0F and joiner U+200D among them), and the braille blank. */
// (Unicode versions can differ: a code point newer than the app's browser engine is \p{Cn} there and refused, while
// Bun may know it. That misses a warning; it never gives a false one while Bun is at least as new as the browser.)
const HIDDEN = /(?![\n\t])[\p{Cc}\p{Cf}\p{Co}\p{Cn}\p{Cs}\p{Default_Ignorable_Code_Point}\u2800\u2028\u2029]/u;
/** One visible line of at most `max` characters, as the app counts them (trimmed, by code point, nothing hidden). */
const line = (x: unknown, max: number): boolean => typeof x === "string" && !/[\n\t]/.test(x) && !HIDDEN.test(x) && x.trim().length > 0 && [...x.trim()].length <= max;
const plain = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);

/** A module's code whose line breaks are the two characters `\n` and never a real one: it was made a JSON string twice.
 *  Only when its first statement, an import, ends `;` and then those two characters: a minified bundle is one line too,
 *  and may hold them in a string or a regular expression further in. So code escaped twice that starts with a comment
 *  or a directive isn't named: a warning that tells an AI to rewrite working code costs more than one it misses. */
export const doubleEscaped = (code: string) => !code.trim().includes("\n") && /^\s*import\b[^;]{0,400};\\n/.test(code);

/** What keeps the app from running this record as an applet, in words; empty when nothing does, or it isn't one. */
export function appletProblems(r: AppletRecordLike): string[] {
  if (!(r.tags ?? []).some(isAppletTagName)) return [];
  const problems: string[] = [];
  const ext = r.extension ?? "md";
  if (!CODE_EXTENSIONS.includes(ext)) problems.push(`\`extension\` is "${ext.slice(0, 16)}": an applet's is "tsx" (or "jsx", "html"), else it is a note and never runs`);
  if (!(r.content ?? "").trim()) problems.push("the body is empty: it holds the code");
  // The code escaped twice (T-476 appletkit: Haiku did it in 1 of 20 applets, in two runs running): its line breaks
  // arrive as the two characters \n, so the whole module is one line the app can't compile. Only for a module (a real
  // TSX file of any length has a line break; a string in code may well hold \n, so both must be true).
  else if (ext !== "html" && doubleEscaped(r.content ?? "")) problems.push("the body's line breaks arrived as the two characters `\\n` (the code was escaped twice), so it is one line the app can't compile: send the code as it is written, with real line breaks");
  const manifest = plain(r.metadata) ? r.metadata : {};
  // `access` may be left out (an applet that reads no folder); the other three may not.
  const missing = ["contract", "slug", "name"].filter((k) => manifest[k] === undefined || manifest[k] === null);
  if (missing.length) problems.push(`the fields have no ${missing.map(code).join(", ")}`);
  if (manifest.contract != null && manifest.contract !== 2) problems.push("`contract` is the number 2");
  if (manifest.slug != null && !(typeof manifest.slug === "string" && manifest.slug.length <= 40 && ID.test(manifest.slug))) {
    problems.push("`slug` is short kebab-case: a-z, 0-9 and single dashes");
  }
  if (manifest.name != null && !line(manifest.name, 40)) problems.push("`name` is one line, 40 characters at most, with nothing hidden in it (an emoji's U+FE0F counts)");
  // T-476 gptsim: GPT wrote "glyph": "🍽️" (the emoji and its variation selector U+FE0F); the app refused the applet
  // ("glyph must be one visible character") and the person saw "This applet can't open".
  if (manifest.glyph !== undefined && !(line(manifest.glyph, 1) && !/\s/.test(String(manifest.glyph).trim()))) {
    problems.push("`glyph` is one character (one code point) with nothing hidden in it: an emoji's variation selector (U+FE0F), a joiner (U+200D) or a skin tone makes it more than one, so send `🍽` rather than `🍽️`, or leave `glyph` out");
  }
  if (manifest.note !== undefined && !line(manifest.note, 120)) problems.push("`note` is one line, 120 characters at most, with nothing hidden in it");
  if (manifest.access !== undefined) problems.push(...accessProblems(manifest.access, [manifest.name, manifest.slug]));
  return problems;
}

/**
 * What the app runs but does wrong, in words (T-591): an applet that runs with part of it ignored. Kept apart from
 * {@link appletProblems}, which decides whether the applet runs at all (app-links.ts offers only those): these never
 * keep an applet from being offered. Empty when nothing is wrong, or it isn't an applet.
 */
export function appletAdvice(r: AppletRecordLike): string[] {
  if (!(r.tags ?? []).some(isAppletTagName)) return [];
  const advice: string[] = [];
  if (plain(r.metadata)) {
    const opens = opensReadProblem(r.metadata, r.metadata.opens);
    if (opens) advice.push(opens);
  }
  const ext = r.extension ?? "md";
  if ((ext === "tsx" || ext === "jsx") && typeof r.content === "string" && r.content.length <= MAX_COMPILE_CHARS) {
    const query = queryRecordsKeyProblem(r.content);
    if (query) advice.push(query);
    const opensLoop = opensLinkOpenProblem(r.metadata, r.content);
    if (opensLoop) advice.push(opensLoop);
  }
  return advice;
}

/**
 * The app ignores `fields.opens` unless every folder named in it is under a `"read"` grant in `fields.access`
 * (the rule app-links.ts `opensOf` reads; T-591: ChatGPT gave `Sessions/` only `"create"`).
 */
function opensReadProblem(manifest: Record<string, unknown>, opens: unknown): string | null {
  if (!Array.isArray(opens) || opens.length === 0) return null;
  const allow = Array.isArray(manifest.access) && plain(manifest.access[0]) && Array.isArray(manifest.access[0].allow)
    ? manifest.access[0].allow
    : [];
  const reads = allow
    .filter((rule): rule is { path: string; verbs: unknown[] } =>
      plain(rule) && typeof rule.path === "string" && Array.isArray(rule.verbs) && rule.verbs.includes("read"))
    .map((rule) => rule.path);
  const missing: string[] = [];
  for (const entry of opens) {
    if (!plain(entry) || typeof entry.path !== "string" || !entry.path) continue;
    if (!reads.some((r) => (entry.path as string).startsWith(r)) && !missing.includes(entry.path)) missing.push(entry.path);
  }
  if (!missing.length) return null;
  return `\`fields.opens\` names ${missing.slice(0, 4).map(code).join(", ")}, which ${missing.length === 1 ? "has" : "have"} no \`"read"\` in \`fields.access\`: the Parachute app ignores \`opens\` unless every folder in it is granted \`"read"\``;
}

const isIdentStart = (ch: string) => (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || ch === "_" || ch === "$";
const isIdentPart = (ch: string) => isIdentStart(ch) || (ch >= "0" && ch <= "9");

/** Advance past whitespace and JS/TS comments starting at `i`. */
function skipWsAndComments(src: string, i: number): number {
  const n = src.length;
  while (i < n) {
    const ch = src[i]!;
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") { i++; continue; }
    if (ch === "/" && src[i + 1] === "/") {
      i += 2;
      while (i < n && src[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && src[i + 1] === "*") {
      i += 2;
      while (i < n && !(src[i] === "*" && src[i + 1] === "/")) i++;
      i = Math.min(n, i + 2);
      continue;
    }
    break;
  }
  return i;
}

/** Skip a single- or double-quoted string literal starting at its opening quote. */
function skipString(src: string, i: number): number {
  const quote = src[i]!;
  const n = src.length;
  i++;
  while (i < n) {
    const ch = src[i]!;
    if (ch === "\\") { i += 2; continue; }
    if (ch === quote) return i + 1;
    if (ch === "\n") return i; // a quote left open (JSX text) ends at the line
    i++;
  }
  return n;
}

/** Skip a template literal starting at its opening backtick, handling nested `${...}` expressions. One nested deeper
 *  than any code does (`${`${`${…`) skips to the end rather than overflow the stack. */
function skipTemplate(src: string, i: number, nesting = 0): number {
  const n = src.length;
  if (nesting > 64) return n;
  i++;
  while (i < n) {
    const ch = src[i]!;
    if (ch === "\\") { i += 2; continue; }
    if (ch === "`") return i + 1;
    if (ch === "$" && src[i + 1] === "{") {
      i += 2;
      let depth = 1;
      while (i < n && depth > 0) {
        i = skipWsAndComments(src, i);
        if (i >= n) break;
        const c = src[i]!;
        if (c === "'" || c === '"') { i = skipString(src, i); continue; }
        if (c === "`") { i = skipTemplate(src, i, nesting + 1); continue; }
        if (c === "{") depth++;
        else if (c === "}") depth--;
        i++;
      }
      continue;
    }
    i++;
  }
  return n;
}

/**
 * Lightweight scan of TSX/JSX body for `queryRecords({ ... })` calls passing top-level keys outside
 * {@link QUERY_RECORDS_KIT_KEYS}. Skips comments, strings, template literals, nested objects (like `fields: { ... }`),
 * spreads, and computed keys so valid kit code never triggers a false positive.
 */
export function findUnknownQueryRecordsKeys(src: string): string[] {
  const unknown: string[] = [];
  walkCodeWords(src, (word, end, prevWord) => {
    if (word !== "queryRecords" || prevWord === "function") return;
    let j = skipWsAndComments(src, end);
    // a type argument, queryRecords<Session>(...)
    if (src[j] === "<") {
      const close = src.indexOf(">", j);
      if (close > 0 && !/[;(){}]/.test(src.slice(j + 1, close))) j = skipWsAndComments(src, close + 1);
    }
    if (src[j] !== "(") return;
    j = skipWsAndComments(src, j + 1);
    if (src[j] === "{") return scanObjectLiteralKeys(src, j, unknown);
  });
  return unknown;
}

/**
 * Walk the code of a TSX/JSX body, calling `visit` for each identifier with where it ends, the identifier before it
 * (kept across a `.`, so `function queryRecords` and `x.y` are seen) and the last character before it that wasn't
 * space or a comment. Comments, strings, template literals and regular expressions are skipped, so a word in text is
 * never visited. When `visit` returns a position, the walk goes on from there.
 */
function walkCodeWords(
  src: string,
  visit: (word: string, end: number, prevWord: string, prevChar: string) => number | void,
): void {
  const n = src.length;
  let i = 0;
  let prevWord = "";
  let last = ""; // the last character that wasn't space or a comment
  while (i < n) {
    const next = skipWsAndComments(src, i);
    if (next !== i) { i = next; continue; }
    const ch = src[i]!;
    // an apostrophe right after a letter or a closing tag is JSX text ("don't", "</b>'s"), not a string
    if (ch === "'" && i > 0 && (isIdentPart(src[i - 1]!) || (src[i - 1] === ">" && src[i - 2] !== "="))) { i++; prevWord = ""; last = ch; continue; }
    if (ch === "'" || ch === '"') { i = skipString(src, i); prevWord = ""; last = ch; continue; }
    if (ch === "`") { i = skipTemplate(src, i); prevWord = ""; last = ch; continue; }
    // a regular expression, where an expression starts (`.replace(/'/g, "")`): its quotes open no string
    if (ch === "/" && (last === "" || "(,=:[!&|?{};+-*%~^".includes(last) || REGEX_AFTER.has(prevWord))) {
      i = skipRegex(src, i); prevWord = ""; last = "/"; continue;
    }
    if (isIdentStart(ch)) {
      const start = i;
      i++;
      while (i < n && isIdentPart(src[i]!)) i++;
      const word = src.slice(start, i);
      const resume = visit(word, i, prevWord, last);
      if (typeof resume === "number") { i = resume; prevWord = ""; last = src[i - 1] ?? ""; } else { prevWord = word; last = src[i - 1]!; }
      continue;
    }
    last = ch;
    // `x.y` and `x?.y` keep `x` as the word before `y`
    if (ch !== "." && !(ch === "?" && src[i + 1] === ".")) prevWord = "";
    i++;
  }
}

/** Words after which a `/` starts a regular expression, not a division. */
const REGEX_AFTER: ReadonlySet<string> = new Set(["return", "typeof", "case", "do", "else", "in", "of", "yield", "await", "void", "delete", "new", "throw"]);

/** Skip a regular expression literal at its opening `/`: to the closing `/` outside a class, or the line's end. */
function skipRegex(src: string, i: number): number {
  const n = src.length;
  let inClass = false;
  i++;
  while (i < n && src[i] !== "\n") {
    const ch = src[i]!;
    if (ch === "\\") { i += 2; continue; }
    if (ch === "[") inClass = true;
    else if (ch === "]") inClass = false;
    else if (ch === "/" && !inClass) return i + 1;
    i++;
  }
  return i;
}

/** Scan top-level property names of the `{ ... }` literal at `openBrace`, pushing any key outside `QUERY_RECORDS_KIT_KEYS`. */
function scanObjectLiteralKeys(src: string, openBrace: number, unknown: string[]): number {
  const n = src.length;
  let i = openBrace + 1;
  while (i < n) {
    i = skipWsAndComments(src, i);
    if (i >= n) return n;
    if (src[i] === "}") return i + 1;
    if (src[i] === ",") { i++; continue; }

    // Read one top-level entry: either `...spread`, `[computed]: val`, or `key: val` / shorthand `key`.
    let key: string | null = null;
    if (src[i] === "." && src[i + 1] === "." && src[i + 2] === ".") {
      i += 3;
    } else if (src[i] === "[") {
      // Computed property key: cannot statically validate.
    } else if (src[i] === "'" || src[i] === '"') {
      const end = skipString(src, i);
      key = src.slice(i + 1, Math.max(i + 1, end - 1));
      i = end;
    } else if (isIdentStart(src[i]!)) {
      const start = i;
      i++;
      while (i < n && isIdentPart(src[i]!)) i++;
      key = src.slice(start, i);
    }

    if (key !== null) {
      const afterKey = skipWsAndComments(src, i);
      const sep = src[afterKey];
      // a route parameter is read when its value is a string; a literal of another kind (`include_content: true`)
      // makes the kit throw. A name or an expression may hold a string, so only a literal is named.
      const literal = sep === ":" && /^(?:true|false|null|-?\d|\[|\{)/.test(src.slice(skipWsAndComments(src, afterKey + 1), afterKey + 64));
      // raw `meta[field]` / `near[...]` filters are route parameters too (the client's way past what it models)
      const route = QUERY_RECORDS_ROUTE_KEYS.has(key) || /^(?:meta|near)\[/.test(key);
      const read = QUERY_RECORDS_KIT_KEYS.has(key) || (route && !literal);
      if ((sep === ":" || sep === "," || sep === "}") && !read && !unknown.includes(key)) unknown.push(key);
      i = afterKey;
    }

    // Advance to the next top-level `,` or the closing `}` of this object literal.
    let depth = 0;
    while (i < n) {
      i = skipWsAndComments(src, i);
      if (i >= n) return n;
      const c = src[i]!;
      if (c === "'" || c === '"') { i = skipString(src, i); continue; }
      if (c === "`") { i = skipTemplate(src, i); continue; }
      if (c === "{" || c === "(" || c === "[") { depth++; i++; continue; }
      if (c === "}" || c === ")" || c === "]") {
        if (depth === 0) return c === "}" ? i + 1 : i;
        depth--;
        i++;
        continue;
      }
      if (c === "," && depth === 0) { i++; break; }
      i++;
    }
  }
  return n;
}

function queryRecordsKeyProblem(src: string): string | null {
  const unknown = findUnknownQueryRecordsKeys(src);
  if (!unknown.length) return null;
  const named = unknown
    .slice(0, 6)
    .map((k) => {
      // include_body: includeBody, the kit's own word for it
      const camel = k.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
      const meant = Object.hasOwn(QUERY_RECORDS_HINTS, k) ? QUERY_RECORDS_HINTS[k] : camel !== k && QUERY_RECORDS_KIT_KEYS.has(camel) ? camel : null;
      return `${code(k)}${meant ? ` (use \`${meant}\`)` : ""}`;
    });
  return (
    `the code calls \`queryRecords\` with ${unknown.length === 1 ? "a key" : "keys"} the kit doesn't read: ${named.join(", ")}; ` +
    "it reads `pathPrefix`, `type`, `tag`, `fields`, `includeFields`, `includeBody`, `orderBy`, `sort`, `limit`, `offset`, `search`"
  );
}

/**
 * Whether a TSX/JSX body calls the kit's `link.open(...)` and never calls `onOpen(...)` (`onOpen(cb)`, or
 * `uni.onOpen(cb)` in older code). A word named `onOpen` that isn't called (an unused import, a component's own
 * `onOpen` prop, `function onOpen`, `props.onOpen()`) registers no handler, so it doesn't count; nor does
 * `row.link.open(...)`, someone else's `link`. A heuristic: a namespace import (`p.link.open`), a renamed import, an
 * object method named `onOpen` and words in JSX text aren't told apart.
 */
function callsLinkOpenWithoutOnOpen(src: string): boolean {
  // the position after a `.` or `?.` at `j`, or -1
  const member = (j: number) => {
    j = skipWsAndComments(src, j);
    if (src[j] === "?" && src[j + 1] === ".") return skipWsAndComments(src, j + 2);
    return src[j] === "." ? skipWsAndComments(src, j + 1) : -1;
  };
  // a call starts at `j`: `(` or `?.(`
  const call = (j: number) => {
    j = skipWsAndComments(src, j);
    return src[j] === "(" || (src[j] === "?" && src[j + 1] === "." && src[j + 2] === "(");
  };
  let linkOpen = false;
  let handler = false;
  walkCodeWords(src, (word, end, prevWord, prevChar) => {
    // the kit's own `onOpen(cb)`, or `uni.onOpen(cb)` / `app.onOpen(cb)`; not `props.onOpen()`, someone else's
    const kits = prevChar !== "." || prevWord === "uni" || prevWord === "app";
    if (word === "onOpen" && prevWord !== "function" && kits && call(end)) handler = true;
    if (word === "link" && prevChar !== ".") {
      const j = member(end);
      if (j >= 0 && src.startsWith("open", j) && !isIdentPart(src[j + 4] ?? "") && call(j + 4)) linkOpen = true;
    }
  });
  return linkOpen && !handler;
}

/**
 * An applet whose `fields.opens` the app honours and whose code calls `link.open(...)` with no `onOpen` handler: the
 * app routes a tap on one of those records back into the applet, which shows nothing (T-591 round 2: Gemini's client
 * board). Only when the app honours `opens` (applet-opens.ts `opensOf`, the app's own rule); otherwise the tap opens
 * in Vault, and {@link opensReadProblem} says why when a `"read"` grant is what's missing.
 */
function opensLinkOpenProblem(metadata: Record<string, unknown> | null | undefined, src: string): string | null {
  if (!opensOf({ metadata }).length) return null;
  if (!callsLinkOpenWithoutOnOpen(src)) return null;
  return (
    "the code calls `link.open` while `fields.opens` is set, with no `onOpen` handler: tapping one of those records " +
    "routes back into this applet — add an `onOpen` handler to display the opened record, or drop `fields.opens` if " +
    "taps should open in Vault instead"
  );
}

/** The actionable shape hint for `fields.access` refusals (T-476, 12-04). */
export const APPLET_ACCESS_HINT = '[{ "vault": "here", "allow": [{ "path": "<Folder>/", "verbs": ["read"] }] }] (or omit `access`)';

/**
 * Check a single `access[].allow[].path` against Tier-0/1/2 reserved path rules and traversal/shape guards (F-03).
 * Returns an error string when forbidden/invalid, or `"needs_slash"` when a normal folder path lacks a trailing `/`,
 * or `null` when allowed.
 */
export function accessPathIssue(p: unknown, own: readonly unknown[] = []): { kind: "forbidden"; message: string } | { kind: "needs_slash" } | null {
  if (typeof p !== "string" || p.length === 0) return { kind: "needs_slash" };
  if (p.startsWith("/") || p.includes("\\") || /[\x00-\x1f\x7f]/.test(p) || p.includes("//")) {
    return {
      kind: "forbidden",
      message: `\`access\` path ${code(p)} is invalid: use a relative folder path without leading \`/\`, \`//\`, or \`\\\``,
    };
  }
  const rawSegs = p.replace(/\/$/, "").split("/");
  if (rawSegs.some((s) => s === "." || s === "..")) {
    return {
      kind: "forbidden",
      message: `\`access\` path ${code(p)} is forbidden: path traversal segments (\`.\` or \`..\`) are not allowed`,
    };
  }
  const segs = rawSegs.map((s) => s.toLowerCase());
  // Tier-0: hidden / dot-prefixed paths (e.g. `.parachute/`, `.git/`).
  if (segs.some((s) => s.startsWith("."))) {
    return {
      kind: "forbidden",
      message: `\`access\` path ${code(p)} is forbidden: hidden and \`.parachute/\` paths cannot be granted to an applet`,
    };
  }
  // Tier-1: trust & approval records.
  if (segs[0] === "parachute" && (segs[1] === "approvals" || segs[1] === "allowed" || segs[1] === "keys")) {
    return {
      kind: "forbidden",
      message: `\`access\` path ${code(p)} is forbidden: trust paths (\`Parachute/Approvals/\`, \`Parachute/Allowed/\`, \`Parachute/Keys\`) cannot be granted to an applet`,
    };
  }
  // Allowed single-record settings exception: the applet's own `Parachute/Settings/<Name>` (level 15, no trailing slash).
  if (!p.endsWith("/") && segs.length === 3 && segs[0] === "parachute" && segs[1] === "settings") {
    if (own.some((n) => typeof n === "string" && n.trim().toLowerCase() === segs[2])) return null;
    return {
      kind: "forbidden",
      message: `\`access\` path ${code(p)} is forbidden: an applet may reach only its own settings record, \`Parachute/Settings/<its name>\``,
    };
  }
  // Tier-2: platform system and code paths (`Parachute/`, `Applets/`, `Components/`).
  if (segs[0] === "parachute" || segs[0] === "applets" || segs[0] === "components") {
    return {
      kind: "forbidden",
      message: `\`access\` path ${code(p)} is forbidden: Parachute system and code paths (\`Parachute/\`, \`Applets/\`, \`Components/\`) cannot be granted to an applet (only an applet's own \`Parachute/Settings/<Name>\` record is allowed)`,
    };
  }
  if (!p.endsWith("/")) return { kind: "needs_slash" };
  return null;
}

/** `access` as the app reads it: a list (empty is fine) of at most one `{ vault: "here", allow: [{ path, verbs }] }`. */
function accessProblems(access: unknown, own: readonly unknown[] = []): string[] {
  const shape = '`access` is `[{ "vault": "here", "allow": [{ "path": "<Folder>/", "verbs": ["read"] }] }]` (each entry is `{vault, allow}`), or left out';
  if (!Array.isArray(access)) return [shape];
  if (access.length > 1) return ['`access` has one entry, for `"vault": "here"`: put every folder in its `allow`'];
  const out: string[] = [];
  for (const a of access) {
    if (!plain(a) || !Array.isArray(a.allow) || a.allow.length === 0 || a.allow.some((x) => !plain(x))) return [shape];
    if (a.vault !== "here") out.push('`vault` is always `"here"`: an applet reaches only the vault it lives in');
    if (a.allow.length > 8) out.push("`allow` has at most 8 folders");
    const bad = new Set<string>();
    let folders = true;
    let verbsOk = true;
    for (const rule of a.allow as { path?: unknown; verbs?: unknown }[]) {
      // A folder, or the applet's own settings record. Reserved folders are named by appletAccessPathProblems (check-applet
      // refuses them, a write warns); they don't change what app-links offers.
      if (typeof rule.path !== "string" || (!rule.path.endsWith("/") && accessPathIssue(rule.path, own) !== null)) folders = false;
      const verbs = Array.isArray(rule.verbs) ? rule.verbs : null;
      if (!verbs || verbs.length === 0 || new Set(verbs).size !== verbs.length) verbsOk = false;
      for (const v of verbs ?? []) if (!VERBS.includes(v as string)) bad.add(String(v));
    }
    if (!folders) out.push("each `access` rule's `path` is a folder, ending in `/`");
    if (bad.size) out.push(`\`verbs\` are any of \`read\`, \`create\`, \`update\`, not ${[...bad].slice(0, 4).map(code).join(", ")}`);
    else if (!verbsOk) out.push("each rule's `verbs` is a list of one or more of `read`, `create`, `update`, each once");
  }
  return out;
}

/**
 * Access paths the app refuses (F-03): hidden and `.parachute/` paths, trust paths, system and code folders, another
 * applet's settings record, traversal. `check-applet` refuses them and a write warns (`applet_manifest`); app-links
 * still offers a stored applet that names one, as before.
 */
export function appletAccessPathProblems(metadata: unknown): string[] {
  if (!plain(metadata) || !Array.isArray(metadata.access)) return [];
  const out = new Set<string>();
  for (const a of metadata.access) {
    if (!plain(a) || !Array.isArray(a.allow)) continue;
    for (const rule of a.allow) {
      if (!plain(rule)) continue;
      const issue = accessPathIssue(rule.path, [metadata.name, metadata.slug]);
      if (issue?.kind === "forbidden") out.add(issue.message);
    }
  }
  return [...out];
}

/**
 * Unknown manifest keys that Parachute App refuses when loading an applet (F-03). Checked by `check-applet` (not on
 * vault writes, where `parachute/applet` keeps `openTopLevel: true` so custom record fields stay stored).
 */
export function appletManifestKeyProblems(metadata: unknown): string[] {
  if (!plain(metadata)) return [];
  const problems: string[] = [];
  const unknownTop = Object.keys(metadata).filter((k) => metadata[k] !== undefined && !APPLET_MANIFEST_KEYS.has(k));
  if (unknownTop.length === 1) {
    problems.push(`unknown manifest key ${code(unknownTop[0])}: the Parachute app refuses manifests with unrecognized keys`);
  } else if (unknownTop.length > 1) {
    problems.push(`unknown manifest keys ${unknownTop.slice(0, 6).map(code).join(", ")}: the Parachute app refuses manifests with unrecognized keys`);
  }
  if (Array.isArray(metadata.access)) {
    for (let i = 0; i < metadata.access.length; i++) {
      const entry = metadata.access[i];
      if (!plain(entry)) continue;
      const unknownEntry = Object.keys(entry).filter((k) => entry[k] !== undefined && !ACCESS_ENTRY_KEYS.has(k));
      if (unknownEntry.length) {
        problems.push(`\`access[${i}]\` has unknown ${unknownEntry.length === 1 ? "key" : "keys"} ${unknownEntry.slice(0, 4).map(code).join(", ")} (only \`vault\` and \`allow\` are allowed)`);
      }
      if (Array.isArray(entry.allow)) {
        for (let j = 0; j < entry.allow.length; j++) {
          const rule = entry.allow[j];
          if (!plain(rule)) continue;
          const unknownRule = Object.keys(rule).filter((k) => rule[k] !== undefined && !ACCESS_RULE_KEYS.has(k));
          if (unknownRule.length) {
            problems.push(`\`access[${i}].allow[${j}]\` has unknown ${unknownRule.length === 1 ? "key" : "keys"} ${unknownRule.slice(0, 4).map(code).join(", ")} (allowed: \`path\`, \`verbs\`, \`type\`, \`own\`)`);
          }
        }
      }
    }
  }
  return problems;
}

/**
 * Why `fields.access` can't be read at all, or null (T-476, 12-04). Gemini wrote an `access` whose entries
 * weren't `{vault, allow}`; every write landed, and only the app said "a vault access is {vault, allow}" when the person
 * opened it. So the shape is refused at the write, as the app reads it (src/applet/manifest.ts): a list (or left out)
 * of entries with only `vault` (a name) and `allow` (a list of `{path, verbs}`). A value that shape holds but the
 * vault's rules don't (a verb, the vault name, a count, an empty `allow`) stays the `applet_manifest` warning: a newer
 * app may take it. For a `parachute/applet` only.
 */
export function appletAccessShapeProblem(tags: unknown, metadata: unknown): string | null {
  if (!taggedApplet(tags) || !plain(metadata)) return null;
  const access = metadata.access;
  if (access === undefined) return null;
  const rule = (x: unknown) => plain(x) && typeof x.path === "string" && Array.isArray(x.verbs) && x.verbs.every((v) => typeof v === "string");
  const entry = (a: unknown) => plain(a) && Object.keys(a).every((k) => k === "vault" || k === "allow")
    && typeof a.vault === "string" && Array.isArray(a.allow) && a.allow.every(rule);
  return Array.isArray(access) && access.every(entry) ? null : "`access` is a list of `{vault, allow}`, each of `allow` a `{path, verbs}`";
}

/**
 * What the app's compiler and frame would say of an applet's code (T-721, applet-code-check.ts): `errors` keep it
 * from running (a syntax error, no default export, an import or a `"parachute"` part no applet has), `warnings` are
 * what runs but not right (a name shadowing an import, CSS an older WebView drops, oversized code). Empty when it isn't
 * an applet, or {@link appletProblems} already names its extension or body (not code, empty, escaped twice).
 * `files`: the records beside it in its folder, when known.
 */
export function appletCodeFindings(r: AppletRecordLike, files?: readonly AppletCodeFile[]): { errors: string[]; warnings: string[]; imports: string[] } {
  const none = { errors: [], warnings: [], imports: [] };
  if (!(r.tags ?? []).some(isAppletTagName)) return none;
  const ext = r.extension ?? "md";
  const body = r.content ?? "";
  if (!CODE_EXTENSIONS.includes(ext) || !body.trim() || (ext !== "html" && doubleEscaped(body))) return none;
  const { errors, warnings, imports } = checkAppletCode({ body, extension: ext, ...(files ? { files } : {}) });
  return { errors, warnings, imports };
}

/** An applet record checked whole, as `check-applet` and `POST /api/applets/check` answer (T-721). */
export interface AppletCheckResult {
  /** No errors: the app would run it. */
  ok: boolean;
  /** What keeps the app from running it: the manifest's problems ({@link appletProblems}) and the code's errors. */
  errors: string[];
  /** What runs, but not right: {@link appletAdvice} and the code's warnings. */
  warnings: string[];
  /** Every module the compiled code requires (TSX/JSX). */
  imports: string[];
  /** The body's size in UTF-8 bytes. */
  bytes: number;
}

/**
 * Check an applet record as the app would run it: its manifest (when `manifest` is true; a dry run of code alone
 * leaves it out) and its code. A record that isn't tagged `parachute/applet` is checked as one: the caller asked.
 */
export function checkAppletRecord(r: AppletRecordLike, opts: { manifest?: boolean; files?: readonly AppletCodeFile[] } = {}): AppletCheckResult {
  const tags = (r.tags ?? []).some(isAppletTagName) ? [...(r.tags ?? [])] : [...(r.tags ?? []), APPLET_TAG];
  const rec: AppletRecordLike = { ...r, tags };
  const all = appletProblems(rec);
  // without the manifest: only what is said of the record's code (its extension, its body)
  const problems = opts.manifest === false
    ? all.filter((p) => p.startsWith("`extension`") || p.startsWith("the body"))
    : [...all, ...appletAccessPathProblems(rec.metadata), ...appletManifestKeyProblems(rec.metadata)];
  const code = appletCodeFindings(rec, opts.files);
  const errors = [...problems, ...code.errors];
  return {
    ok: errors.length === 0,
    errors,
    warnings: [...appletAdvice(rec), ...code.warnings],
    imports: code.imports,
    bytes: new TextEncoder().encode(r.content ?? "").byteLength,
  };
}

/** The warning for a written record, or null: it isn't an applet, or nothing here keeps the app from running it or
 *  running it whole ({@link appletAdvice}). Its code is checked too ({@link appletCodeFindings}): what keeps it from
 *  running joins the problems, what runs wrong the advice. A warning, never a refusal. */
export function appletWarning(r: AppletRecordLike): QueryWarning | null {
  const code = appletCodeFindings(r);
  // Code too large to check is a limit of the checker, not of the app: said as advice, not as "won't run".
  const problems = [...appletProblems(r), ...((r.tags ?? []).some(isAppletTagName) ? appletAccessPathProblems(r.metadata) : []), ...code.errors.filter((e) => !isTooLargeToCheck(e))];
  const advice = [...appletAdvice(r), ...code.errors.filter(isTooLargeToCheck), ...code.warnings];
  if (!problems.length && !advice.length) return null;
  const all = [...problems, ...advice];
  const lead = problems.length
    ? `The Parachute app won't run this applet as written: ${problems.join("; ")}` + (advice.length ? `. Also, ${advice.join("; ")}` : "")
    : `The Parachute app runs this applet, but ${advice.join("; ")}`;
  return {
    code: "applet_manifest",
    message:
      `${lead}. Fix it with update-record` +
      // the advice about the manifest only when something of the manifest is wrong (not the code, not the extension)
      (all.some((p) => !p.startsWith("the body") && !p.startsWith("the code") && !p.startsWith("`extension`")) ? ", sending only the fields that change (fields merge at any depth; `null` removes one)." : "."),
    problems: all,
  };
}

/**
 * An applet whose path ends in its code's extension and that names no `extension` (T-476, 12-04): ChatGPT wrote
 * `Applets/bakery-order-board.tsx`, tagged `applet`, with no `extension`, in 4 of 5 web runs. The record landed as a
 * markdown note named `bakery-order-board.tsx`, which never runs, and a retry left a second, broken copy. Read as what
 * was meant: path `Applets/bakery-order-board`, extension `tsx` (the same reading a lookup gives a path's last `.ext`,
 * mcp.ts resolveNote). Only for a `parachute/applet` and only for an
 * applet's three code extensions: a note named `report.html` stays a note of that name, as before. An explicit
 * `extension` always wins. Null when nothing changes.
 */
export function appletCodePath(path: unknown, tags: unknown, extension: unknown): { path: string; extension: string } | null {
  if (extension !== undefined || typeof path !== "string" || !taggedApplet(tags)) return null;
  // the path as the store keeps it (trimmed, no trailing slash), so `Applets/x.tsx/` reads as `Applets/x.tsx` does
  const m = /^(.*[^/.])\.(tsx|jsx|html)$/i.exec(normalizePath(path) ?? "");
  if (!m) return null;
  return { path: m[1]!, extension: m[2]!.toLowerCase() };
}

/**
 * An applet's code extension on an MCP create with none given (T-476, 12-04). In Relay B ChatGPT wrote an applet with
 * `fields.applet` and a TSX body, no `extension` and no `.tsx` on the path: it landed as markdown, which never runs.
 * A path ending in a code extension reads as {@link appletCodePath} does. Otherwise a `parachute/applet` with a body
 * is `html` when the body opens with a doctype or an HTML tag (after any `<!-- -->`
 * comments) and `tsx` otherwise. An empty body stays `md`. Only a tagged record: the tag is what makes an applet, for
 * the app and for the rest of this file. An explicit `extension` always wins. Null when nothing changes.
 */
export function inferAppletCreateCode(
  path: unknown,
  tags: unknown,
  extension: unknown,
  metadata: unknown,
  content: unknown,
): { path?: string; extension: string } | null {
  if (extension !== undefined) return null;
  const fromPath = appletCodePath(path, tags, extension);
  if (fromPath) return fromPath;
  if (!taggedApplet(tags)) return null;
  if (typeof content !== "string" || !content.trim()) return null;
  return { extension: looksLikeHtml(content) ? "html" : "tsx" };
}

/** HTML: a doctype or a lowercase tag first, after any comments. A TSX module opens with `import`; `<Page>` is JSX. */
const looksLikeHtml = (content: string): boolean => {
  let i = 0;
  const n = content.length;
  while (i < n) {
    if (/\s/.test(content[i]!)) { i++; continue; }
    if (content.startsWith("<!--", i)) {
      const end = content.indexOf("-->", i + 4);
      if (end < 0) return false;
      i = end + 3;
      continue;
    }
    break;
  }
  const head = content.slice(i, i + 16);
  return /^<!doctype\b/i.test(head) || /^<(?:html|head|body)\b/i.test(head) || /^<[a-z]/.test(head);
};

/** Typed `parachute/applet` as the store will save it: a leading `#` and spaces dropped (tag-hierarchy.ts stripTagHash). */
const taggedApplet = (tags: unknown): boolean =>
  Array.isArray(tags) && tags.some((t) => typeof t === "string" && isAppletTagName(t.replace(/^[#\s]+/, "").trim()));

/** The slug a record would carry as an applet (schema 34: `fields.slug`, which was the manifest's `id`), or null. */
export function appletIdOf(tags: unknown, metadata: unknown): string | null {
  if (!taggedApplet(tags) || !plain(metadata)) return null;
  return typeof metadata.slug === "string" && metadata.slug.trim() ? metadata.slug : null;
}
