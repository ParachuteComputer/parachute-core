/**
 * The folders a key or an app may be held to, beside its types (docs/SPEC-1.0-grants.md S15): what the hub checks before
 * it asks a person or files a grant. A copy of the vault's rule (`packages/vault/core/src/folders.ts`), not an import,
 * for the reason `mcp-error-log.ts` is one: each package is installed on its own. The vault checks again and its word
 * is the one that counts; `__tests__/folders-parity.test.ts` holds the two to the same answers.
 */
export const MAX_FOLDERS = 16;
/** Parachute's own places, never granted to anyone. */
const OWN = new Set(["parachute", "applets", "components"]);
const lower = (s: string): string => s.replace(/[A-Z]/g, (c) => c.toLowerCase());

/** Why these can't be a grant's folders, in words; null when they can. */
export function foldersProblem(raw: unknown): string | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_FOLDERS) return `1 to ${MAX_FOLDERS} folders; leave it out for anywhere in the vault`;
  const seen: string[] = [];
  for (const f of raw) {
    const parts = typeof f === "string" && f.length <= 300 && f.endsWith("/") && /^[ -~]+$/.test(f) && !/[\\%]/.test(f) ? f.slice(0, -1).split("/") : [""];
    if (parts.some((p) => p === "" || p === "." || p === ".." || p.startsWith(" ") || p.endsWith(" "))) {
      return `${JSON.stringify(f)?.slice(0, 80)} isn't a folder that can be granted: a path like "Todo/" that ends in "/", in plain letters, with no empty, "." or ".." part, no "\\" or "%", and no space at the start or end of a part`;
    }
    if (parts.some((p) => p.startsWith(".")) || OWN.has(lower(parts[0]!))) return `"${f}" can't be granted: hidden folders, and Parachute/, Applets/ and Components/, are the owner's`;
    if (seen.includes(lower(f as string))) return `"${f}" is there twice`;
    seen.push(lower(f as string));
  }
  // a folder holds the folders inside it, so a person who unticks the inner one would take nothing away
  const inner = seen.findIndex((f) => seen.some((o) => o !== f && f.startsWith(o)));
  if (inner !== -1) return `"${raw[inner]}" is inside another of these folders, which holds it already; name one of the two`;
  return null;
}

/** Is everything in `folder` also in one of `folders`? */
export const folderWithin = (folder: string, folders: readonly string[]): boolean => folders.some((f) => lower(folder).startsWith(lower(f)));
