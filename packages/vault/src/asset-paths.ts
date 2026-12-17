/**
 * Attachment files on disk: where a stored path may point, which paths a caller may attach, and how a file
 * nobody references any more goes (T-684 Phase 0).
 *
 * Every place that turns an attachment's stored `path` into a file under the vault's assets folder goes through
 * {@link confineAssetPath}. It requires the resolved file to sit strictly inside the folder: `root + sep` as the
 * prefix, as export-tar.ts does, so a sibling folder whose name starts with the root's (`assets-evil` next to
 * `assets`) is outside.
 */

import { existsSync, readdirSync, statSync, unlinkSync } from "fs";
import { basename, dirname, join, relative, resolve, sep } from "path";
import type { Database } from "bun:sqlite";
import type { Note, Store } from "../core/src/types.ts";

/** How long an uploaded file may wait for its first attachment row: one hour (T-684 0.1). */
export const FRESH_UPLOAD_WINDOW_MS = 60 * 60 * 1000;

/** Clock skew allowed for an upload stamped a little in the future. */
const FUTURE_SKEW_MS = 5 * 60 * 1000;

/**
 * The path every upload writer makes: `<YYYY-MM-DD>/<ms>-<uuid><ext>` (REST `/storage/upload`, ticket spends,
 * `add-attachment`, a webhook's synthesized audio). The extension can't hold a slash.
 */
const UPLOAD_PATH = /^\d{4}-\d{2}-\d{2}\/(\d{13})-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}[^/]*$/;

/** Control characters (C0 + DEL, including NUL) are never valid in an attachment path. */
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

/** The absolute file for a stored attachment path, or null when it would land outside the assets folder. */
export function confineAssetPath(assetsRoot: string, relPath: string): string | null {
  if (typeof relPath !== "string" || relPath.length === 0 || CONTROL_CHAR_RE.test(relPath)) return null;
  const root = resolve(assetsRoot);
  // join, not resolve, for the stored path: a leading slash stays under the root, as every reader has treated it.
  const file = resolve(join(root, relPath));
  if (!file.startsWith(root + sep)) return null;
  return file;
}

/**
 * The one spelling a stored path gets (T-684): relative to the assets folder, `/` between parts, no `.`, `..`, empty
 * or leading parts. `/a/./b.png`, `a//b.png` and `a/b.png` name one file, and the store compares paths as strings
 * (which rows still hold a file, who owns it), so every writer stores this form. Null when it leaves the folder.
 */
export function canonicalAssetPath(assetsRoot: string, relPath: string): string | null {
  const file = confineAssetPath(assetsRoot, relPath);
  if (!file) return null;
  return relative(resolve(assetsRoot), file).split(sep).join("/");
}

/** Whether `relPath` has the upload writers' shape and was written within {@link FRESH_UPLOAD_WINDOW_MS}. */
export function isFreshUploadPath(relPath: string, now = Date.now()): boolean {
  const m = UPLOAD_PATH.exec(relPath);
  if (!m) return false;
  const writtenAt = Number(m[1]);
  return writtenAt >= now - FRESH_UPLOAD_WINDOW_MS && writtenAt <= now + FUTURE_SKEW_MS;
}

/**
 * Whether a caller may attach the file at `relPath` (T-684 0.1). An attachment row makes a file readable to
 * whoever can see the record it hangs on (`GET /api/storage` serves a file when one owning record is visible), so:
 *
 * - a path some record already owns may be attached only by a caller who can see one of those records;
 * - a path nobody owns may be attached only while it is a fresh upload (the shape above, at most an hour old)
 *   that exists as a file inside the assets folder. An older unowned file (a deleted record's, or one an old
 *   client linked from a body without a row) stays unattachable.
 *
 * Refusals don't say which rule failed, so a caller learns nothing about files it can't see. Pass `relPath` in its
 * canonical form ({@link canonicalAssetPath}): owners are found by the exact string.
 */
export async function mayAttachPath(
  store: Store,
  assetsRoot: string,
  relPath: string,
  ownerVisible: (note: Note) => boolean | Promise<boolean>,
  now = Date.now(),
): Promise<boolean> {
  if (typeof relPath !== "string" || relPath === "") return false;
  const owners = await store.getAttachmentsByPath(relPath);
  if (owners.length > 0) {
    for (const att of owners) {
      const note = await store.getNote(att.noteId);
      if (note && (await ownerVisible(note))) return true;
    }
    return false;
  }
  if (!isFreshUploadPath(relPath, now)) return false;
  const file = confineAssetPath(assetsRoot, relPath);
  if (!file || !existsSync(file)) return false;
  try {
    // The name on disk exactly, not one a case-insensitive filesystem (macOS) also answers to: `<uuid>.TXT` would find
    // no owner of `<uuid>.txt` and then open its file.
    return statSync(file).isFile() && readdirSync(dirname(file)).includes(basename(file));
  } catch {
    return false;
  }
}

/**
 * Remove the file at `relPath` unless an attachment row still holds it under any spelling (T-684 0.2). The store's
 * own check compares path strings; rows written before paths were stored in one spelling, or imported as an archive
 * spelled them, can name the same file differently (`/2026-01-01/a.png`, `2026-01-01//a.png`). So this compares the
 * files the rows resolve to. A row whose file audio retention let go (`metadata.file_released`) doesn't hold it, and
 * neither does `exceptId`. Returns whether a file was removed.
 */
export function releaseAssetIfUnheld(db: Database, assetsRoot: string, relPath: string, exceptId?: string): boolean {
  const target = confineAssetPath(assetsRoot, relPath);
  if (!target) return false;
  const held = fileId(target);
  // Already gone, or unreadable: without the file's identity no row can be checked against it, so nothing goes.
  if (!held) return false;
  // Every spelling names the file (`a.png`, `a.png/.`, and `A.PNG` too, as SQLite's LIKE ignores ASCII case); LIKE
  // narrows the rows to those, then each is resolved and compared by the file it reaches on disk. A spelling that
  // doesn't contain the file's name (a link named otherwise, a non-ASCII case variant) isn't seen.
  const like = `%${basename(target).replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  const rows = db.prepare("SELECT id, path, metadata FROM attachments WHERE path LIKE ? ESCAPE '\\'").all(like) as {
    id: string;
    path: string;
    metadata: string | null;
  }[];
  for (const row of rows) {
    if (row.id === exceptId) continue;
    const file = confineAssetPath(assetsRoot, row.path);
    if (!file) continue;
    if (file !== target) {
      // A case-insensitive disk (macOS) reaches the same file under another string.
      if (fileId(file) !== held) continue;
    }
    let released = false;
    try {
      released = JSON.parse(row.metadata ?? "{}")?.file_released === true;
    } catch {}
    if (!released) return false;
  }
  return removeAssetFile(assetsRoot, relPath);
}

/** The file a path reaches on disk, as `dev:ino`; null when the path reaches nothing or can't be read. */
function fileId(file: string): string | null {
  try {
    const st = statSync(file, { bigint: true, throwIfNoEntry: false });
    return st ? `${st.dev}:${st.ino}` : null;
  } catch {
    return null; // ENOTDIR, ELOOP, EACCES: not the same file
  }
}

/**
 * Walk `assetsRoot` recursively and return every regular file with its canonical `/`-separated relative path,
 * byte size, and mtimeMs. Symlinks and unreadable entries are skipped. Used by `doctor({ deep: true })` to
 * detect orphaned asset files left behind by interrupted uploads or crashes.
 */
export function listAssetFiles(assetsRoot: string): Array<{ relPath: string; size: number; mtimeMs: number }> {
  const root = resolve(assetsRoot);
  if (!existsSync(root)) return [];
  const out: Array<{ relPath: string; size: number; mtimeMs: number }> = [];
  const walk = (dir: string) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        try {
          const st = statSync(full);
          const relPath = relative(root, full).split(sep).join("/");
          out.push({ relPath, size: st.size, mtimeMs: st.mtimeMs });
        } catch {
          // Unreadable / vanished mid-scan — skip.
        }
      }
    }
  };
  walk(root);
  return out;
}

/**
 * Remove an attachment file the store says no row references any more (T-684 0.2). Stays inside the assets folder;
 * a file already gone is fine. Returns whether a file was removed.
 */
export function removeAssetFile(assetsRoot: string, relPath: string): boolean {
  const file = confineAssetPath(assetsRoot, relPath);
  if (!file) return false;
  try {
    unlinkSync(file);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return false;
    throw err;
  }
}
