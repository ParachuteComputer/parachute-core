/**
 * Portable REST handler for `GET /api/find-path` (moved from `packages/vault/src/routes.ts`
 * in T-700 Pass 2 K-1b).
 *
 * Pure Web APIs + engine imports only — zero Node/Bun built-ins or globals.
 */

import type { Note } from "../types.js";
import { getNoteTags } from "../notes.js";
import * as linkOps from "../links.js";
import { json, jsonWithWarnings } from "./json.js";
import { parseInt10, parseQuery } from "./parse.js";
import {
  collectUnknownQueryParamWarnings,
  FIND_PATH_QUERY_PARAMS,
  QUERY_ALIASES_FIND_PATH,
} from "./params.js";
import { buildNoteVisibility, noteVisibleWithSkillsPin } from "./scope.js";
import { ambiguousPathResponse, NotFoundError, resolveNote } from "./helpers.js";
import type { RestContext } from "./host.js";

// ---------------------------------------------------------------------------
// Find-path — GET /api/find-path?source=...&target=...
// ---------------------------------------------------------------------------

export async function handleFindPath(
  req: Request,
  ctx: Pick<RestContext, "store" | "tagScope">,
): Promise<Response> {
  if (req.method !== "GET") return json({ error: "Method not allowed", error_type: "method_not_allowed" }, 405);

  const { store, tagScope } = ctx;
  const url = new URL(req.url);
  const source = parseQuery(url, "source");
  const target = parseQuery(url, "target");
  if (!source || !target) {
    return json(
      { error: "source and target parameters are required", error_type: "invalid_request", hint: "pass both ?source= and ?target=" },
      400,
    );
  }

  const db = store.db;
  try {
    const pathVisible = buildNoteVisibility(db, tagScope.allowed, tagScope.raw, tagScope.skillsPin);
    const sourceNote = await resolveNote(store, source, pathVisible);
    if (!sourceNote) return json({ error: `Note not found: "${source}"`, error_type: "not_found", note_id: source }, 404);
    if (!noteVisibleWithSkillsPin(db, sourceNote, tagScope.allowed, tagScope.raw, tagScope.skillsPin)) {
      return json({ error: `Note not found: "${source}"`, error_type: "not_found", note_id: source }, 404);
    }
    const targetNote = await resolveNote(store, target, pathVisible);
    if (!targetNote) return json({ error: `Note not found: "${target}"`, error_type: "not_found", note_id: target }, 404);
    if (!noteVisibleWithSkillsPin(db, targetNote, tagScope.allowed, tagScope.raw, tagScope.skillsPin)) {
      return json({ error: `Note not found: "${target}"`, error_type: "not_found", note_id: target }, 404);
    }
    const maxDepth = Math.min(parseInt10(parseQuery(url, "max_depth")) ?? 5, 10);

    // Tag-scope / skills_pin on the *path* itself: the search never steps onto a note the caller can't see (T-655
    // B9), so it finds the shortest visible path. The hop check after it stays as a second guard.
    const scoped = tagScope.raw !== null || Boolean(tagScope.skillsPin);
    const isTraversable = scoped
      ? (id: string) => noteVisibleWithSkillsPin(db, { id, tags: getNoteTags(db, id) } as Note, tagScope.allowed, tagScope.raw, tagScope.skillsPin)
      : undefined;
    const queryWarnings = collectUnknownQueryParamWarnings(url, FIND_PATH_QUERY_PARAMS, {
      aliases: QUERY_ALIASES_FIND_PATH,
    });
    const result = linkOps.findPath(db, sourceNote.id, targetNote.id, { max_depth: maxDepth, ...(isTraversable ? { isTraversable } : {}) });
    if (result && scoped) {
      for (const id of result.path) {
        const hop = await store.getNote(id);
        if (!hop || !noteVisibleWithSkillsPin(db, hop, tagScope.allowed, tagScope.raw, tagScope.skillsPin)) {
          return jsonWithWarnings(null, queryWarnings);
        }
      }
    }
    return jsonWithWarnings(result, queryWarnings);
  } catch (e: any) {
    if (e instanceof NotFoundError) return json({ error: e.message, error_type: "not_found" }, 404);
    // vault#331 N1 — surface AmbiguousPathError from resolveNote as 409
    // mirroring the handleNotes path. Without this, an ambiguous source/
    // target path on /api/find-path bubbled to a server-level 500.
    const ambig = ambiguousPathResponse(e);
    if (ambig) return ambig;
    throw e;
  }
}
