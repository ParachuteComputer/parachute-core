/**
 * `check-applet` (MCP) and `POST /api/applets/check` (REST), one answer for both (T-721 Phase 1): an applet checked as
 * the Parachute app would run it, before or after it is written. Read-only: a dry run (`{body, extension?, fields?,
 * path?, types?, tags?}`) touches nothing; a check by `{id}` reads the record and the records beside it in its folder
 * (its own files, `import … from "./shelf"`), each only when the caller may see it.
 *
 * The answer: `{ok, errors, warnings, imports, bytes}`; `ok` is `errors.length === 0`. Errors are what keep the app
 * from running it (the manifest's problems, a syntax error, no default export, an import or a `"parachute"` part no
 * applet has); warnings are what runs, but not right (applet-record.ts appletAdvice, a name shadowing an import, CSS an
 * older WebView drops, oversized code).
 */
import type { Database } from "bun:sqlite";
import type { Note } from "./types.js";
import { getNotes } from "./notes.js";
import { stripTagHash } from "./tag-hierarchy.js";
import { APPLET_TAG, checkAppletRecord, inferAppletCreateCode, type AppletCheckResult } from "./applet-record.js";
import { MAX_COMPILE_CHARS, MAX_TOTAL_COMPILE_CHARS, ownFileFits, ownFiles, type AppletCodeFile } from "./applet-code-check.js";

/** The most files a check by id loads (the app runs at most 24 of an applet's own). */
const MAX_LOADED = 25;

export type { AppletCheckResult } from "./applet-record.js";

/** The parameters `check-applet` and `POST /api/applets/check` take. */
export const APPLET_CHECK_PARAMS = ["id", "body", "extension", "fields", "path", "types", "tags"] as const;

/** A call the check can't read: said with the field and a hint, a 400 on REST. */
export class AppletCheckInputError extends Error {
  readonly error_type = "invalid_request";
  constructor(message: string, readonly field: string, readonly hint: string) {
    super(message);
  }
}

export type AppletCheckRequest =
  | { kind: "id"; ref: string }
  | { kind: "body"; body: string; extension?: string; fields?: Record<string, unknown>; path?: string; tags: string[] };

const plain = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);
const names = (x: unknown, field: string): string[] => {
  if (x === undefined || x === null) return [];
  const list = typeof x === "string" ? [x] : x;
  if (!Array.isArray(list) || !list.every((t) => typeof t === "string")) {
    throw new AppletCheckInputError(`\`${field}\` is a name or a list of names`, field, `${field}: ["${APPLET_TAG}"]`);
  }
  return list.map((t) => stripTagHash(t));
};

/** Read a call: `{id}`, or `{body, …}` for a dry run. Unknown keys are refused, as the 0.9 tools refuse them. */
export function parseAppletCheckRequest(raw: unknown): AppletCheckRequest {
  const p = plain(raw) ? raw : {};
  for (const key of Object.keys(p)) {
    if (key === "vault" || key.startsWith("_") || (APPLET_CHECK_PARAMS as readonly string[]).includes(key)) continue;
    throw new AppletCheckInputError(`check-applet has no parameter \`${key}\`. Accepted: ${APPLET_CHECK_PARAMS.join(", ")}.`, key, `accepted: ${APPLET_CHECK_PARAMS.join(", ")}`);
  }
  const hasId = p.id !== undefined && p.id !== null;
  const hasBody = p.body !== undefined && p.body !== null;
  if (hasId && hasBody) throw new AppletCheckInputError("Pass `id` (a record in the vault) or `body` (code not yet written), not both.", "id", "check-applet {id} or {body, extension, fields}");
  if (hasId) {
    if (typeof p.id !== "string" || !p.id.trim()) throw new AppletCheckInputError("`id` is a record's id or path", "id", 'id: "Parachute/Applets/Board"');
    for (const k of ["extension", "fields", "path", "types", "tags"]) {
      if (p[k] !== undefined) throw new AppletCheckInputError(`\`${k}\` goes with \`body\`: a check by \`id\` reads the record as it is`, k, "check-applet {id}");
    }
    return { kind: "id", ref: p.id.trim() };
  }
  if (!hasBody) throw new AppletCheckInputError("Pass `id` (a record in the vault) or `body` (the applet's code, to check before writing it).", "body", "check-applet {body, extension, fields}");
  if (typeof p.body !== "string") throw new AppletCheckInputError("`body` is the applet's code, a string", "body", "send the code as it is written");
  if (p.extension !== undefined && typeof p.extension !== "string") throw new AppletCheckInputError('`extension` is "tsx", "jsx" or "html"', "extension", 'extension: "tsx"');
  if (p.fields !== undefined && !plain(p.fields)) throw new AppletCheckInputError("`fields` is the manifest, an object", "fields", '{contract: 2, slug: "board", name: "Board"}');
  if (p.path !== undefined && typeof p.path !== "string") throw new AppletCheckInputError("`path` is a string", "path", 'path: "Parachute/Applets/Board"');
  return {
    kind: "body",
    body: p.body,
    ...(p.extension !== undefined ? { extension: (p.extension as string).replace(/^\./, "").toLowerCase() } : {}),
    ...(p.fields !== undefined ? { fields: p.fields as Record<string, unknown> } : {}),
    ...(p.path !== undefined ? { path: p.path as string } : {}),
    tags: [...new Set([...names(p.types, "types"), ...names(p.tags, "tags")])],
  };
}

/** A dry run: the code (and the manifest, when `fields` is given) as the app would read them. Writes nothing. With
 *  no `extension`, the one a create would infer (a path ending `.tsx`, an HTML body), else `tsx`. */
export function checkAppletBody(req: Extract<AppletCheckRequest, { kind: "body" }>): AppletCheckResult {
  const tags = req.tags.includes(APPLET_TAG) ? req.tags : [...req.tags, APPLET_TAG];
  const extension = req.extension ?? inferAppletCreateCode(req.path, tags, undefined, req.fields, req.body)?.extension ?? "tsx";
  return checkAppletRecord({ tags, extension, content: req.body, metadata: req.fields ?? {} }, { manifest: req.fields !== undefined });
}

/** An applet's own files: the records in its folder (`Applets/Reading/shelf` for `Applets/Reading`) that its code
 *  imports, and that those import, each only when `visible` lets the caller see it. */
export function appletSiblingFiles(db: Database, note: Note, visible?: (n: Note) => boolean): AppletCodeFile[] {
  if (!note.path || !note.content || note.content.length > MAX_COMPILE_CHARS) return [];
  const folder = `${note.path}/`;
  // Only the files the code imports, and the ones they import, as the checker follows them: an applet's folder may
  // hold its data too. `path` is compared exactly (the column is case-sensitive; the app reads its own files by path,
  // case and all), and of the records at a path (one per extension) the one of the kind asked for is taken.
  const atPath = db.prepare("SELECT id FROM notes WHERE path = ? ORDER BY rowid");
  const out: AppletCodeFile[] = [];
  let totalChars = note.content.length;
  const queue = ownFiles(note.content);
  const seen = new Set<string>();
  while (queue.length && seen.size <= MAX_LOADED) {
    const { name, css } = queue.shift()!;
    const key = css ? `${name}.css` : name;
    if (seen.has(key)) continue;
    seen.add(key);
    const ids = (atPath.all(folder + name) as { id: string }[]).map((r) => r.id);
    const notes = getNotes(db, ids).filter((n) => !visible || visible(n));
    const n = notes.find((x) => ownFileFits(x.extension, css)) ?? notes[0];
    if (!n) continue;
    const body = n.content ?? "";
    out.push({ name, extension: n.extension ?? "md", body });
    if (!ownFileFits(n.extension, css)) continue;
    if (body.length > MAX_COMPILE_CHARS) continue;
    totalChars += body.length;
    if (totalChars > MAX_TOTAL_COMPILE_CHARS) break;
    if (!css) queue.push(...ownFiles(body));
  }
  return out;
}

/**
 * A record in the vault checked as it is, with its own files. One not typed `parachute/applet` says so first.
 * `tagVisible`: for a tag-scoped caller, the tags it may see. The type is judged from those alone, so the answer for a
 * record whose `parachute/applet` the caller can't see is the answer for one that hasn't got it: a check by id never
 * tells a type out of scope.
 */
export function checkAppletNote(note: Note, files: readonly AppletCodeFile[], tagVisible?: (tag: string) => boolean): AppletCheckResult {
  const tags = (note.tags ?? []).filter((t) => !tagVisible || tagVisible(stripTagHash(t)));
  const tagged = tags.some((t) => stripTagHash(t) === APPLET_TAG);
  const r = checkAppletRecord({ tags, extension: note.extension, metadata: note.metadata, content: note.content }, { files });
  if (tagged) return r;
  const errors = [`"${note.path ?? note.id}" isn't typed \`${APPLET_TAG}\`, so the app never runs it as an applet: add the type`, ...r.errors];
  return { ...r, ok: false, errors };
}
