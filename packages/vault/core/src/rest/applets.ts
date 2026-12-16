/**
 * Portable REST handler for `POST /api/applets/check` (T-721 Phase 1): an applet checked as the Parachute app would
 * run it, the same answer as the MCP tool `check-applet` (core applet-check.ts). A POST for its body, read-only: the
 * door gates it on `read`, as it does the conformance preview.
 *
 * Size guards: `parseJsonBody` caps the HTTP payload at `MAX_JSON_BODY_BYTES` before buffering, and `checkAppletCode`
 * enforces `MAX_COMPILE_CHARS` / `MAX_TOTAL_COMPILE_CHARS` before invoking `sucrase` or regex scans.
 *
 * Pure Web APIs + engine imports only — zero Node/Bun built-ins or globals.
 */

import type { RestContext } from "./host.js";
import { json, parseJsonBody } from "./json.js";
import { buildNoteVisibility, noteVisibleWithSkillsPin, tagVisibleInScope } from "./scope.js";
import { ambiguousPathResponse, resolveNote } from "./helpers.js";
import { AppletCheckInputError, appletSiblingFiles, checkAppletBody, checkAppletNote, parseAppletCheckRequest } from "../applet-check.js";

export async function handleAppletCheck(req: Request, ctx: Pick<RestContext, "store" | "tagScope">): Promise<Response> {
  if (req.method !== "POST") return json({ error: "Method not allowed", error_type: "method_not_allowed", hint: "POST {id} or {body, extension, fields}" }, 405);
  const parsed = await parseJsonBody(req, { requireObject: true });
  if (!parsed.ok) return parsed.response;
  let check;
  try {
    check = parseAppletCheckRequest(parsed.body);
  } catch (e) {
    if (e instanceof AppletCheckInputError) return json({ error: e.message, error_type: e.error_type, field: e.field, hint: e.hint }, 400);
    throw e;
  }
  if (check.kind === "body") return json(checkAppletBody(check));

  const { store, tagScope } = ctx;
  const db = store.db;
  const scoped = tagScope.raw !== null || Boolean(tagScope.skillsPin);
  const visible = scoped ? buildNoteVisibility(db, tagScope.allowed, tagScope.raw, tagScope.skillsPin) : undefined;
  try {
    const note = await resolveNote(store, check.ref, visible);
    if (!note || (scoped && !noteVisibleWithSkillsPin(db, note, tagScope.allowed, tagScope.raw, tagScope.skillsPin))) {
      return json({ error: `Record not found: "${check.ref}"`, error_type: "not_found", note_id: check.ref }, 404);
    }
    // The type is judged from the tags this key may see, so a check never tells one out of scope.
    const tagSeen = tagScope.raw === null ? undefined : (t: string) => tagVisibleInScope(t, tagScope.allowed, tagScope.raw);
    return json(checkAppletNote(note, appletSiblingFiles(db, note, visible), tagSeen));
  } catch (e) {
    const ambig = ambiguousPathResponse(e);
    if (ambig) return ambig;
    throw e;
  }
}
