/**
 * The folders a grant may hold a key to (docs/SPEC-1.0-grants.md §7.3, S15), in one place: what a folder is, whether a
 * path is in one, and the same question in SQL.
 *
 * A folder is a path prefix ending in `/`, compared from the first character, letters A to Z in either case. The slash is
 * what keeps `Todo/` off `Todo-private/x`; the record whose path is `Todo` isn't in it, and a record with no path is in
 * no folder. The two forms of the question must agree on every path, or a list and a get would differ: SQLite's
 * `lower()` changes ASCII letters only, so the check in code does too, never a locale's lower-casing.
 */
import { isFolder } from "./applet-opens.js";
import { accessPathIssue } from "./applet-record.js";
import { normalizePath } from "./paths.js";

/** At most this many folders on one grant. */
export const MAX_FOLDERS = 16;

const asciiLower = (s: string): string => s.replace(/[A-Z]/g, (c) => c.toLowerCase());

/** Why this can't be a grant's folders, in words; null when it can. The applet manifest's own rules, and plain ASCII. */
export function foldersProblem(raw: unknown): string | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_FOLDERS) return `1 to ${MAX_FOLDERS} folders; leave it out for anywhere in the vault`;
  const seen: string[] = [];
  for (const f of raw) {
    if (!isFolder(f) || !/^[ -~]+$/.test(f) || /(^|\/) | \//.test(f)) {
      return `${JSON.stringify(f)?.slice(0, 80)} isn't a folder that can be granted: a path like "Todo/" that ends in "/", in plain letters, with no empty, "." or ".." part, no "\\" or "%", and no space at the start or end of a part`;
    }
    if (accessPathIssue(f)) return `"${f}" can't be granted: hidden folders, and Parachute/, Applets/ and Components/, are the owner's`;
    if (seen.includes(asciiLower(f))) return `"${f}" is there twice`;
    seen.push(asciiLower(f));
  }
  // a folder holds the folders inside it, so leaving the inner one out of the list would take nothing away
  const inner = seen.findIndex((f) => seen.some((o) => o !== f && f.startsWith(o)));
  if (inner !== -1) return `"${raw[inner]}" is inside another of these folders, which holds it already; name one of the two`;
  return null;
}

/** Is a record at `path` in one of the folders? No path is in none. */
export function inFolders(path: string | null | undefined, folders: readonly string[]): boolean {
  if (typeof path !== "string") return false;
  const p = asciiLower(path);
  return folders.some((f) => p.startsWith(asciiLower(f)));
}

/**
 * `inFolders` as SQL over a path column, with one parameter: `foldersParam`. The column is named with its table
 * (`n.path`): json_each has a `path` of its own, and a bare `path` in here would be that one, which matches nothing.
 */
export const inFoldersSql = (pathColumn: `${string}.path`): string => `EXISTS (SELECT 1 FROM json_each(?) AS f WHERE instr(lower(${pathColumn}), lower(f.value)) = 1)`;
export const foldersParam = (folders: readonly string[]): string => JSON.stringify(folders);

/**
 * A write to a path outside the key's folders: refused before the vault looks whether anything is at that path, in the
 * same words either way, so asking never says what is there (scope gap 9).
 */
export class NotGrantedError extends Error {
  code = "NOT_GRANTED" as const;
  error_type = "not_granted" as const;
  status = 403;
  field = "path";
  hint: string;
  constructor(readonly path: string | null, readonly folders: readonly string[]) {
    super(`This key may keep records only in ${folders.join(", ")}; ${path === null ? "a record with no path" : `"${path}"`} is outside.`);
    this.name = "NotGrantedError";
    this.hint = `use a path that starts with "${folders[0]}"`;
  }
}

/**
 * Throws unless a new record may go to this path. With no path the vault places it (`folderPlace`), so that passes.
 * `folders` null: a key that may write anywhere.
 */
export function assertNewPathInFolders(folders: readonly string[] | null | undefined, path: unknown): void {
  if (folders && typeof path === "string" && normalizePath(path) !== null) assertMoveInFolders(folders, path);
}

/** Throws unless a record may be moved to this path: having none is outside too. */
export function assertMoveInFolders(folders: readonly string[] | null | undefined, path: string | null): void {
  if (folders && !inFolders(normalizePath(path), folders)) throw new NotGrantedError(path, folders);
}

/** Where a record made with no path goes: the grant's first folder, named by its id. */
export const folderPlace = (folders: readonly string[], id: string): string => `${folders[0]}${id}`;
