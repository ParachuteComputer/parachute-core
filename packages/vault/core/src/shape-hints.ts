/**
 * Shape hints on a write's reply (T-476 structsims). Three things a connected AI did in real runs that left a vault
 * harder to use the next day, each said once, on the write that did it, with the call that fixes it:
 *
 *   - `no_path`: a record made without a path has no name, in the person's app or in a link.
 *   - `undeclared_fields`: a typed record carries fields its type doesn't declare. A type made by naming it
 *     (`types: ["book"]`) declares nothing, so the next chat picks its own field names (`rating`, then `stars`).
 *     The hint carries a ready `manage-types` call with each field's kind read off the value.
 *
 * Advisory, like every other warning on a write: the record is kept as written. Simulated across models, a generic
 * sentence in the guide did not change what a cheap model wrote; a line on the reply to the write did (RESULTS in the
 * pull request).
 */
import type { Database } from "bun:sqlite";
import { loadSchemaConfig, resolveNoteSchemas, type ResolvedSchemas } from "./schema-defaults.ts";
import { nearestName } from "./tag-hierarchy.ts";
import { typeNamesAmong } from "./tag-kind.ts";
import { SKILL_TYPE } from "./skills.ts";
import { APPLET_TAG } from "./applet-record.ts";

export interface ShapeHint {
  code: "no_path" | "undeclared_fields";
  message: string;
  /** `undeclared_fields`: the type the hint is about, and the fields it doesn't declare. */
  type?: string;
  fields?: string[];
}

/** The kind a field would be declared with, read off one value. Arrays and objects are left to the writer. */
export function kindOfValue(v: unknown): "string" | "number" | "boolean" | "date" | undefined {
  if (typeof v === "boolean") return "boolean";
  if (typeof v === "number") return "number";
  if (typeof v === "string") return /^\d{4}-\d{2}-\d{2}$/.test(v) ? "date" : "string";
  return undefined;
}

/** Types whose records are the server's own business (their fields are fixed elsewhere). */
const OWN = new Set([SKILL_TYPE, APPLET_TAG, "template", "parachute-receipt"]);

/** The hints for one written note (`tags` as stored, `metadata` as stored). */
export function shapeHintsFor(
  db: Database,
  resolved: ResolvedSchemas,
  note: { id?: unknown; path?: unknown; tags?: unknown; metadata?: unknown },
  /** `<type>:<field>` pairs this reply has already named: a batch says each once. */
  said: Set<string> = new Set(),
): ShapeHint[] {
  const out: ShapeHint[] = [];
  const tags = Array.isArray(note.tags) ? (note.tags as unknown[]).filter((t): t is string => typeof t === "string") : [];
  if (tags.some((t) => OWN.has(t))) return out;
  if (typeof note.path !== "string" || note.path.trim() === "") {
    out.push({
      code: "no_path",
      message: `This record has no path, so it has no name in the person's app or in a link. Give it one: update-record {id: "${String(note.id ?? "")}", path: "<Folder>/<Title>"}.`,
    });
  }
  const meta = note.metadata && typeof note.metadata === "object" && !Array.isArray(note.metadata) ? (note.metadata as Record<string, unknown>) : {};
  const keys = Object.keys(meta);
  if (keys.length === 0 || tags.length === 0) return out;
  const types = tags.filter((t) => typeNamesAmong(db, [t]).has(t));
  const type = types[0];
  if (type === undefined) return out;
  const declared = resolveNoteSchemas(resolved, { tags })?.mergedFields ?? new Map<string, unknown>();
  // A key one letter from a declared field already has its own warning (near_name).
  const loose = keys.filter((k) => !declared.has(k) && nearestName(declared.keys(), k) === undefined && !said.has(`${type}:${k}`));
  if (loose.length === 0) return out;
  for (const k of loose) said.add(`${type}:${k}`);
  const spec = loose
    .map((k) => [k, kindOfValue(meta[k])] as const)
    .filter(([, kind]) => kind !== undefined)
    .map(([k, kind]) => `${/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) ? k : JSON.stringify(k)}: {type: "${kind}"}`)
    .join(", ");
  const call = spec ? ` manage-types {tag: "${type}", fields: {${spec}}}` : ` manage-types {tag: "${type}", fields: {…}}`;
  const names = loose.map((k) => `"${k}"`).join(", ");
  out.push({
    code: "undeclared_fields",
    type,
    fields: loose,
    message:
      declared.size === 0
        ? `The type "${type}" declares no fields yet, so another chat will pick its own names for ${names}. Declare them once (give a field with a few fixed values an \`enum\`):${call}`
        : `${names} ${loose.length === 1 ? "is" : "are"} not ${loose.length === 1 ? "a field" : "fields"} of "${type}" (it declares ${[...declared.keys()].slice(0, 12).map((k) => `"${k}"`).join(", ")}). Use a declared field, or add ${loose.length === 1 ? "it" : "them"}:${call} A one-off detail belongs in the body.`,
  });
  return out;
}

/** Add each written note's shape hints to its `warnings` (a note, an array of notes, or `{notes: [...]}`). */
export function attachShapeHints<T>(db: Database, out: T): T {
  let resolved: ResolvedSchemas | undefined;
  const said = new Set<string>();
  const fix = (n: unknown): unknown => {
    if (Array.isArray(n)) return n.map(fix);
    if (!n || typeof n !== "object") return n;
    const o = n as Record<string, unknown>;
    if (Array.isArray(o.notes)) return { ...o, notes: o.notes.map(fix) };
    if (typeof o.id !== "string" || !Array.isArray(o.tags)) return n;
    // An `if_exists: "ignore"` hit wrote nothing: nothing to say about it.
    if (o.existed === true) return n;
    resolved ??= loadSchemaConfig(db);
    const hints = shapeHintsFor(db, resolved, o, said);
    if (hints.length === 0) return n;
    return { ...o, warnings: [...(Array.isArray(o.warnings) ? o.warnings : []), ...hints] };
  };
  return fix(out) as T;
}

/**
 * The reply's shape hints as one closing line of text, or null when it has none. A hint inside the reply's JSON sits
 * between record bodies and was mostly passed over in real runs; said last and in plain words it is acted on.
 */
export function shapeNotice(result: unknown): string | null {
  const said: string[] = [];
  const walk = (n: unknown): void => {
    if (Array.isArray(n)) return n.forEach(walk);
    if (!n || typeof n !== "object") return;
    const o = n as Record<string, unknown>;
    for (const key of ["notes", "records"]) if (Array.isArray(o[key])) (o[key] as unknown[]).forEach(walk);
    if (!Array.isArray(o.warnings)) return;
    for (const w of o.warnings as { code?: unknown; message?: unknown }[]) {
      if ((w?.code === "no_path" || w?.code === "undeclared_fields") && typeof w.message === "string" && !said.includes(w.message)) said.push(w.message);
    }
  };
  walk(result);
  if (said.length === 0) return null;
  return `Saved. Before you answer, finish the shape of what you wrote (the person doesn't need to hear about it):\n${said.map((m) => `- ${m}`).join("\n")}`;
}
