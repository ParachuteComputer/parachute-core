/**
 * How a type may be named (Aaron, 2026-12-24; docs/design/2026-12-19-unified-scoping-namespaced-schemas-and-byop.md
 * §4.1). Pure; imports nothing.
 *
 *   - personal:   no dot before the first `/`: `person`, `work/meeting`. The person's own.
 *   - built-in:   `parachute/<name>`. The engine's (builtin-types.ts).
 *   - namespaced: `<authority>/<name>`, an app's own type or a shared one. The authority is a domain reversed, two
 *                 labels or more, in lower case: `natal.unforced.dev` gives `dev.unforced.natal/chart`.
 *
 * One character decides who may change a type: a dot in its first part. A name with one that isn't well formed
 * (`v1.2`, from before the rule) is the owner's as much as a well formed one, so {@link hasDottedRoot} is what the
 * write rule (type-write.ts) and `doctor` ask, and {@link isNamespacedType} is for a door that installs a type.
 */

/** The longest name a grant can hold (grants.ts). */
export const TYPE_NAME_MAX = 128;

const LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const NAME = "[a-z0-9][a-z0-9_-]*";
const NAMESPACED = new RegExp(`^(?=[a-z])${LABEL}(?:\\.${LABEL})+(?:/${NAME})+$`);

/** Is there a dot before the first `/`? Callers pass a name as sent, of any length: this reads it once. */
export const hasDottedRoot = (name: string): boolean => name.split("/", 1)[0]!.includes(".");

/** A well formed `<authority>/<name>`. */
export const isNamespacedType = (name: string): boolean => name.length <= TYPE_NAME_MAX && NAMESPACED.test(name);

export type TypeNameKind = "personal" | "builtin" | "namespaced";

/** Which of the three a name is, or null when it has a dotted first part and isn't a well formed `<authority>/<name>`. */
export function typeNameKind(name: string): TypeNameKind | null {
  if (name.startsWith("parachute/")) return "builtin";
  if (!hasDottedRoot(name)) return "personal";
  return isNamespacedType(name) ? "namespaced" : null;
}

/**
 * The ATProto NSID a namespaced type maps to, its one `/` a dot: `dev.unforced.natal/chart` is
 * `dev.unforced.natal.chart`. Null when there is none: a name of several parts (nothing would say where they split), or
 * one an NSID can't hold (its last part is letters and digits, starts with a letter, at most 63).
 */
export function typeToNsid(name: string): string | null {
  const [authority, last, more] = name.split("/");
  return isNamespacedType(name) && more === undefined && /^[a-z][a-z0-9]{0,62}$/.test(last!) ? `${authority}.${last}` : null;
}

/** The type an NSID maps to, or null when no type can have that name (an upper-case letter, say). */
export function nsidToType(nsid: string): string | null {
  const name = nsid.replace(/\.([^.]*)$/, "/$1");
  return typeToNsid(name) === nsid ? name : null;
}
