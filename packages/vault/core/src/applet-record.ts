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
 * what this file doesn't know. It checks only what has held since contract 2: the record's shape and the manifest's
 * required keys, its known keys, and the verbs. Pure; no store.
 */
import type { QueryWarning } from "./query-warnings.ts";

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

/** What keeps the app from running this record as an applet, in words; empty when nothing does, or it isn't one. */
export function appletProblems(r: AppletRecordLike): string[] {
  if (!(r.tags ?? []).includes(APPLET_TAG)) return [];
  const problems: string[] = [];
  const ext = r.extension ?? "md";
  if (!CODE_EXTENSIONS.includes(ext)) problems.push(`\`extension\` is "${ext.slice(0, 16)}": an applet's is "tsx" (or "jsx", "html"), else it is a note and never runs`);
  if (!(r.content ?? "").trim()) problems.push("the body is empty: it holds the code");
  const m = r.metadata?.applet;
  if (!m || typeof m !== "object" || Array.isArray(m)) {
    problems.push("`fields.applet` is missing: the manifest, an object with `contract`, `id`, `name` and `access`");
    return problems;
  }
  const manifest = m as Record<string, unknown>;
  const missing = ["contract", "id", "name", "access"].filter((k) => manifest[k] === undefined || manifest[k] === null);
  if (missing.length) problems.push(`the manifest has no ${missing.map(code).join(", ")}`);
  const unknown = Object.keys(manifest).filter((k) => !MANIFEST_KEYS.includes(k));
  if (unknown.length) problems.push(`the manifest has ${unknown.length === 1 ? "a key" : "keys"} the app doesn't know (${unknown.slice(0, 6).map(code).join(", ")}), and one refuses the whole applet`);
  if (manifest.contract !== undefined && manifest.contract !== null && typeof manifest.contract !== "number") problems.push("`contract` is the number 2");
  if (typeof manifest.id === "string" ? !ID.test(manifest.id) || manifest.id.length > 40 : manifest.id != null) problems.push("`id` is short kebab-case: a-z, 0-9 and single dashes");
  if (typeof manifest.name === "string" ? !manifest.name.trim() || manifest.name.length > 40 : manifest.name != null) problems.push("`name` is one line, 40 characters at most");
  if (manifest.access != null) {
    const rules = Array.isArray(manifest.access)
      ? manifest.access.flatMap((a) => (a && typeof a === "object" && Array.isArray((a as { allow?: unknown }).allow) ? ((a as { allow: unknown[] }).allow) : [null]))
      : [null];
    if (!rules.length || rules.some((x) => !x || typeof x !== "object")) problems.push('`access` is `[{ "vault": "here", "allow": [{ "path": "<Folder>/", "verbs": ["read"] }] }]`');
    else {
      const verbs = new Set<string>();
      let folders = true;
      for (const rule of rules as { path?: unknown; verbs?: unknown }[]) {
        if (typeof rule.path !== "string" || !rule.path.endsWith("/")) folders = false;
        for (const v of Array.isArray(rule.verbs) ? rule.verbs : [undefined]) if (!VERBS.includes(v as string)) verbs.add(String(v));
      }
      if (!folders) problems.push("each `access` rule's `path` is a folder, ending in `/`");
      if (verbs.size) problems.push(`\`verbs\` are any of \`read\`, \`create\`, \`update\`, not ${[...verbs].slice(0, 4).map(code).join(", ")}`);
    }
  }
  return problems;
}

/** The warning for a written record, or null: it isn't an applet, or nothing here keeps the app from running it. */
export function appletWarning(r: AppletRecordLike): QueryWarning | null {
  const problems = appletProblems(r);
  if (!problems.length) return null;
  return {
    code: "applet_manifest",
    message:
      `The Parachute app won't run this applet as written: ${problems.join("; ")}. Fix it with update-record, ` +
      "sending the whole `applet` object in `fields` (fields merge one level deep, so a key left out is gone).",
    problems,
  };
}
