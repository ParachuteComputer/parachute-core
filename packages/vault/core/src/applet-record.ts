/**
 * An applet record the Parachute app can't run, said at the write (T-476; Aaron, 11-28: "big yes to Claude editing
 * Applets"). An applet is one record tagged `applet`: its manifest in `fields.applet` (metadata, in note words), its
 * code in the body, `tsx` its extension. The app decides whether it runs; the vault only keeps the record. So a write
 * that left one the app can't read used to fail silently: it landed, the applet never showed, and nothing said why.
 * The commonest way there is the vault's own rule, that fields merge one level deep, so a change to one key of the
 * manifest replaces all of it.
 *
 * {@link appletWarning} is the warning a write's reply carries then (`applet_manifest`). A warning, never a refusal:
 * the app owns the manifest's rules (ParachuteComputer/parachute src/applet/manifest.ts), and a newer app may take
 * what this file doesn't know. It checks only what has held since contract 2: the record's shape, the manifest's three
 * required keys (`access` may be left out, or empty: an applet that reads no folder), its known keys, and the shape of
 * `access`. One thing is refused instead: an `access` that isn't a list of `{vault, allow}` at all
 * ({@link appletAccessShapeProblem}), which no app reads. A manifest the app would run must never get the warning: src/applet-warning.test.ts holds the app's own
 * shipped manifests' shapes to that. Pure; no store.
 */
import type { QueryWarning } from "./query-warnings.ts";
import { normalizePath } from "./paths.js";

export const APPLET_TAG = "applet";
/** What an applet's code may be (the record's extension). */
const CODE_EXTENSIONS = ["tsx", "jsx", "html"];
/** The manifest's keys at contract 2. The app refuses the whole applet for one it doesn't know. */
const MANIFEST_KEYS = ["contract", "id", "name", "glyph", "note", "access", "reach", "search", "screens"];
const VERBS = ["read", "create", "update"];
const ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const code = (s: unknown) => `\`${String(s).replace(/[`\r\n\t]+/g, " ").slice(0, 40)}\``;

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
  if (!(r.tags ?? []).includes(APPLET_TAG)) return [];
  const problems: string[] = [];
  const ext = r.extension ?? "md";
  if (!CODE_EXTENSIONS.includes(ext)) problems.push(`\`extension\` is "${ext.slice(0, 16)}": an applet's is "tsx" (or "jsx", "html"), else it is a note and never runs`);
  if (!(r.content ?? "").trim()) problems.push("the body is empty: it holds the code");
  // The code escaped twice (T-476 appletkit: Haiku did it in 1 of 20 applets, in two runs running): its line breaks
  // arrive as the two characters \n, so the whole module is one line the app can't compile. Only for a module (a real
  // TSX file of any length has a line break; a string in code may well hold \n, so both must be true).
  else if (ext !== "html" && doubleEscaped(r.content ?? "")) problems.push("the body's line breaks arrived as the two characters `\\n` (the code was escaped twice), so it is one line the app can't compile: send the code as it is written, with real line breaks");
  const manifest = r.metadata?.applet;
  if (!plain(manifest)) {
    problems.push("`fields.applet` is missing: the manifest, an object with `contract`, `id` and `name`, and `access` for the folders it uses");
    return problems;
  }
  // `access` may be left out (an applet that reads no folder); the other three may not.
  const missing = ["contract", "id", "name"].filter((k) => manifest[k] === undefined || manifest[k] === null);
  if (missing.length) problems.push(`the manifest has no ${missing.map(code).join(", ")}`);
  const unknown = Object.keys(manifest).filter((k) => !MANIFEST_KEYS.includes(k));
  if (unknown.length) problems.push(`the manifest has ${unknown.length === 1 ? "a key" : "keys"} the app doesn't know (${unknown.slice(0, 6).map(code).join(", ")}), and one refuses the whole applet`);
  if (manifest.contract != null && manifest.contract !== 2) problems.push("`contract` is the number 2");
  if (manifest.id != null && !(typeof manifest.id === "string" && manifest.id.length <= 40 && ID.test(manifest.id))) {
    problems.push("`id` is short kebab-case: a-z, 0-9 and single dashes");
  }
  if (manifest.name != null && !line(manifest.name, 40)) problems.push("`name` is one line, 40 characters at most, with nothing hidden in it (an emoji's U+FE0F counts)");
  // T-476 gptsim: GPT wrote "glyph": "🍽️" (the emoji and its variation selector U+FE0F); the app refused the applet
  // ("glyph must be one visible character") and the person saw "This applet can't open".
  if (manifest.glyph !== undefined && !(line(manifest.glyph, 1) && !/\s/.test(String(manifest.glyph).trim()))) {
    problems.push("`glyph` is one character (one code point) with nothing hidden in it: an emoji's variation selector (U+FE0F), a joiner (U+200D) or a skin tone makes it more than one, so send `🍽` rather than `🍽️`, or leave `glyph` out");
  }
  if (manifest.note !== undefined && !line(manifest.note, 120)) problems.push("`note` is one line, 120 characters at most, with nothing hidden in it");
  if (manifest.access !== undefined) problems.push(...accessProblems(manifest.access));
  return problems;
}

/** The actionable shape hint for `fields.applet.access` refusals (T-476, 12-04). */
export const APPLET_ACCESS_HINT = '[{ "vault": "here", "allow": [{ "path": "<Folder>/", "verbs": ["read"] }] }] (or omit `access`)';

/** `access` as the app reads it: a list (empty is fine) of at most one `{ vault: "here", allow: [{ path, verbs }] }`. */
function accessProblems(access: unknown): string[] {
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
      if (typeof rule.path !== "string" || !rule.path.endsWith("/")) folders = false;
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
 * Why `fields.applet.access` can't be read at all, or null (T-476, 12-04). Gemini wrote an `access` whose entries
 * weren't `{vault, allow}`; every write landed, and only the app said "a vault access is {vault, allow}" when the person
 * opened it. So the shape is refused at the write, as the app reads it (src/applet/manifest.ts): a list (or left out)
 * of entries with only `vault` (a name) and `allow` (a list of `{path, verbs}`). A value that shape holds but the
 * vault's rules don't (a verb, the vault name, a count, an empty `allow`) stays the `applet_manifest` warning: a newer
 * app may take it. For a record tagged `applet` only.
 */
export function appletAccessShapeProblem(tags: unknown, metadata: unknown): string | null {
  if (!taggedApplet(tags) || !plain(metadata) || !plain(metadata.applet)) return null;
  const access = metadata.applet.access;
  if (access === undefined) return null;
  const rule = (x: unknown) => plain(x) && typeof x.path === "string" && Array.isArray(x.verbs) && x.verbs.every((v) => typeof v === "string");
  const entry = (a: unknown) => plain(a) && Object.keys(a).every((k) => k === "vault" || k === "allow")
    && typeof a.vault === "string" && Array.isArray(a.allow) && a.allow.every(rule);
  return Array.isArray(access) && access.every(entry) ? null : "`access` is a list of `{vault, allow}`, each of `allow` a `{path, verbs}`";
}

/** The warning for a written record, or null: it isn't an applet, or nothing here keeps the app from running it. */
export function appletWarning(r: AppletRecordLike): QueryWarning | null {
  const problems = appletProblems(r);
  if (!problems.length) return null;
  return {
    code: "applet_manifest",
    message:
      `The Parachute app won't run this applet as written: ${problems.join("; ")}. Fix it with update-record` +
      // the advice about the manifest only when something of the manifest is wrong (not the body, not the extension)
      (problems.some((p) => !p.startsWith("the body") && !p.startsWith("`extension`")) ? ", sending the whole `applet` object in `fields` (fields merge one level deep, so a key left out is gone)." : "."),
    problems,
  };
}

/**
 * An applet whose path ends in its code's extension and that names no `extension` (T-476, 12-04): ChatGPT wrote
 * `Applets/bakery-order-board.tsx`, tagged `applet`, with no `extension`, in 4 of 5 web runs. The record landed as a
 * markdown note named `bakery-order-board.tsx`, which never runs, and a retry left a second, broken copy. Read as what
 * was meant: path `Applets/bakery-order-board`, extension `tsx` (the same reading a lookup gives a path's last `.ext`,
 * mcp.ts resolveNote). Only for a record tagged `applet` and only for an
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
 * A path ending in a code extension reads as {@link appletCodePath} does. Otherwise a record tagged `applet` with a
 * `fields.applet` and a body is `html` when the body opens with a doctype or an HTML tag (after any `<!-- -->`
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
  if (!taggedApplet(tags) || !plain(metadata) || !plain(metadata.applet)) return null;
  if (typeof content !== "string" || !content.trim()) return null;
  return { extension: looksLikeHtml(content) ? "html" : "tsx" };
}

/** HTML: a doctype or a lowercase tag first, after any comments. A TSX module opens with `import`; `<Page>` is JSX. */
const looksLikeHtml = (content: string): boolean => {
  const rest = content.replace(/^(?:\s|<!--[\s\S]*?-->)*/, "");
  return /^<!doctype\b/i.test(rest) || /^<(?:html|head|body)\b/i.test(rest) || /^<[a-z]/.test(rest);
};

/** Tagged `applet` as the store will save it: a leading `#` and spaces dropped (tag-hierarchy.ts stripTagHash). */
const taggedApplet = (tags: unknown): boolean =>
  Array.isArray(tags) && tags.some((t) => typeof t === "string" && t.replace(/^[#\s]+/, "").trim() === APPLET_TAG);

/** The manifest id a record would carry as an applet, or null: it isn't tagged `applet`, or has no string `id`. */
export function appletIdOf(tags: unknown, metadata: unknown): string | null {
  if (!taggedApplet(tags) || !plain(metadata) || !plain(metadata.applet)) return null;
  const id = metadata.applet.id;
  return typeof id === "string" && id.trim() ? id : null;
}
