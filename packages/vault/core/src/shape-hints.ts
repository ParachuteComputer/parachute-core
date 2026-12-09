/**
 * A shape hint on a write's reply (T-476 structsims): a record made without a path has no name, in the person's app
 * (which shows its first words, cut off) or in a link. Said once, on the write that made it, with the call that
 * names it. Advisory, like every other warning on a write: the record is kept as written.
 *
 * What was tried and left out: a hint that a type declares none of the fields a record carries, with a ready
 * `manage-types` call. Across 75 replies that carried it a cheap model acted on 3 (structsims RESULTS.md).
 */
import { isBuiltinTypeName } from "./builtin-types.js";
import { SKILL_TYPE } from "./skills.js";
import { APPLET_TAG } from "./applet-record.js";

export interface ShapeHint {
  code: "no_path";
  message: string;
}

/** Legacy/hidden types whose records don't need a user path hint. All built-in `parachute/*` types are excluded automatically. */
const OWN = new Set([SKILL_TYPE, APPLET_TAG, "template", "guide", "parachute-receipt"]);

/** The hints for one written note (`tags` / `types` as stored). */
export function shapeHintsFor(note: { id?: unknown; path?: unknown; tags?: unknown; types?: unknown }): ShapeHint[] {
  const tags = Array.isArray(note.tags) ? (note.tags as unknown[]).filter((t): t is string => typeof t === "string") : [];
  const types = Array.isArray(note.types) ? (note.types as unknown[]).filter((t): t is string => typeof t === "string") : [];
  const all = [...types, ...tags];
  if (all.some((t) => OWN.has(t) || isBuiltinTypeName(t))) return [];
  if (typeof note.path === "string" && note.path.trim() !== "") return [];
  return [
    {
      code: "no_path",
      message: `This record has no path, so it has no name in the person's app or in a link. Give it one: update-record {id: "${String(note.id ?? "")}", path: "<Folder>/<Title>"}.`,
    },
  ];
}

/** Add each written note's shape hints to its `warnings` (a note, an array of notes, or `{notes: [...]}`). */
export function attachShapeHints<T>(out: T): T {
  const fix = (n: unknown): unknown => {
    if (Array.isArray(n)) return n.map(fix);
    if (!n || typeof n !== "object") return n;
    const o = n as Record<string, unknown>;
    if (Array.isArray(o.notes)) return { ...o, notes: o.notes.map(fix) };
    if (typeof o.id !== "string" || !Array.isArray(o.tags)) return n;
    // An `if_exists: "ignore"` hit wrote nothing: nothing to say about it.
    if (o.existed === true) return n;
    const hints = shapeHintsFor(o);
    if (hints.length === 0) return n;
    return { ...o, warnings: [...(Array.isArray(o.warnings) ? o.warnings : []), ...hints] };
  };
  return fix(out) as T;
}
