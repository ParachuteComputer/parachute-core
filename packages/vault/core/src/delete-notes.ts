/**
 * Deleting records by reference, several at once: the MCP delete tool and `POST /api/records/delete` both run this, so a
 * list means the same on every door. Every reference is resolved, among the records the caller can see, before anything
 * is deleted: a list naming a record that isn't there deletes nothing.
 */
import type { Database } from "bun:sqlite";
import { BuiltinRecordError } from "./builtin-types.js";
import { countNoteVersions } from "./history.js";
import { BatchTooLargeError, resolveNote, resolveNoteExact } from "./mcp.js";
import { AmbiguousPathError, getNoteTags, MAX_BATCH_SIZE } from "./notes.js";
import { QueryError } from "./query-operators.js";
import { allowsSkillWrite, AppletWriteError, hasAppletType, isSkillTags, SkillWriteError, skillTypeNames, type SkillAuthority } from "./skills.js";
import { computeSkillsRev, isValidIfSkillsRev, SkillsConflictError, withSkillsPrecondition } from "./skills-rev.js";
import type { Note, Store } from "./types.js";
import { isNoteIdShape } from "./ulid.js";

type DeleteOptions = NonNullable<Parameters<Store["deleteNote"]>[1]>;

/** Who deletes, and what they can see and may do. */
export interface DeleteCaller {
  /** Only the records this admits exist for the caller; absent, all do. */
  visible?: (note: Note) => boolean;
  /** Erasing is an admin's: `all` may also name what a deleted record left, `visible` (a limited admin) may not, absent may not erase. */
  eraseHistory?: "visible" | "all";
  /** The last part of a path also names a record (MCP's lookup; REST has none). */
  lastPart?: boolean;
  /** The caller can't see the skills, so it is told no skills rev and may state none. */
  hideSkills: boolean;
  actor?: DeleteOptions["actor"];
  via?: DeleteOptions["via"];
  skillAuthority: SkillAuthority;
  standing: DeleteOptions["standing"];
}

const refusal = (message: string, fields: { error_type: string; field?: string } & Record<string, unknown>): Error =>
  Object.assign(new Error(message), fields);

/** `ids` as sent: a non-empty list of names, at most {@link MAX_BATCH_SIZE}. */
export function parseDeleteIds(ids: unknown): string[] {
  if (!Array.isArray(ids) || ids.length === 0) {
    throw refusal("`ids` must be a non-empty list of note ids or paths", { error_type: "invalid_request", field: "ids" });
  }
  if (ids.length > MAX_BATCH_SIZE) throw new BatchTooLargeError(ids.length);
  return ids.map((v: unknown, i: number) => {
    if (typeof v !== "string" || v.trim() === "") {
      throw refusal(`\`ids[${i}]\` must be a note id or path`, { error_type: "invalid_request", field: "ids" });
    }
    return v;
  });
}

/** `erase_history` as sent: a boolean, or nothing. */
export function parseEraseHistory(value: unknown): boolean {
  if (value !== undefined && value !== null && typeof value !== "boolean") {
    throw refusal("`erase_history` must be a boolean", { error_type: "invalid_request", field: "erase_history" });
  }
  return value === true;
}

export async function deleteNotesByRef(
  store: Store,
  db: Database,
  req: { refs: string[]; erase: boolean; ifSkillsRev?: unknown; /** The parameter the names came in. */ field: "id" | "ids" },
  caller: DeleteCaller,
): Promise<{ results: Record<string, unknown>[]; skills_rev_after?: string }> {
  const { refs, erase, field } = req;
  if (erase && !caller.eraseHistory) {
    throw refusal("erase_history needs the vault's admin scope: erasing history is irreversible", {
      error_type: "insufficient_scope",
      field: "erase_history",
      required_scope: "vault:admin",
    });
  }
  // An id whose note is gone but whose history is left: only an unscoped admin erasing history may name it.
  const leftover = (ref: string) =>
    erase && caller.eraseHistory === "all" && isNoteIdShape(ref) && countNoteVersions(db, ref) > 0;
  const targets = new Set<string>();
  const missing: string[] = [];
  for (const ref of refs) {
    // Erasing can't be undone, so it takes only an exact id or path (resolveNoteExact): never a case-folded
    // path or an H1 title that might name another note.
    let note: Note | null;
    try {
      note = erase ? resolveNoteExact(db, ref, caller.visible) : resolveNote(db, ref, caller.visible, { lastPart: caller.lastPart ?? false });
    } catch (err) {
      // The delete tool has no `extension` parameter, so AmbiguousPathError's own hint would point nowhere.
      if (erase && err instanceof AmbiguousPathError) {
        throw refusal(`"${ref}" names more than one note; name the one to erase by its id`, {
          error_type: "ambiguous_path",
          field,
          candidates: err.candidates,
        });
      }
      throw err;
    }
    const id = note ? note.id : leftover(ref) ? ref : null;
    if (id === null) missing.push(ref);
    else targets.add(id);
  }
  if (missing.length > 0) {
    throw refusal(`Note not found: ${missing.map((m) => `"${m}"`).join(", ")}`, { error_type: "not_found", field, missing });
  }
  const skillTypes = skillTypeNames(db);
  if (!allowsSkillWrite(caller.skillAuthority)) {
    for (const id of targets) {
      const tags = getNoteTags(db, id);
      if (isSkillTags(tags, skillTypes)) throw new SkillWriteError("remove a skill");
      if (hasAppletType(tags)) {
        if (caller.standing?.scoped) {
          throw new BuiltinRecordError(
            "A tag-scoped key cannot delete or untype this record: it is a Parachute app record, and those need an unscoped key.",
            { error_type: "builtin_class_forbidden", status: 403 },
          );
        }
        throw new AppletWriteError("remove an applet");
      }
    }
  }
  const { ifSkillsRev } = req;
  if (ifSkillsRev !== undefined && !isValidIfSkillsRev(ifSkillsRev)) {
    throw new QueryError("if_skills_rev must be a non-empty string", "INVALID_REQUEST", {
      error_type: "invalid_request",
      field: "if_skills_rev",
      got: ifSkillsRev,
      hint: "pass the rev returned by GET /api/skills",
    });
  }
  if (ifSkillsRev !== undefined && caller.hideSkills) throw new SkillsConflictError(ifSkillsRev);
  // One transaction when a skill is involved: then a failure part way undoes every delete, so it is reported as
  // the failure it is. Otherwise each note is its own transaction, and a failure says which were already done.
  const touchesSkill = [...targets].some((id) => isSkillTags(getNoteTags(db, id), skillTypes));
  const inOneTxn = ifSkillsRev !== undefined || touchesSkill;
  const as = { actor: caller.actor, via: caller.via, skillAuthority: caller.skillAuthority, standing: caller.standing };
  const { result: results, skills_rev_after } = await withSkillsPrecondition(db, ifSkillsRev, touchesSkill, async () => {
    const done: Record<string, unknown>[] = [];
    for (const id of targets) {
      try {
        if (erase) {
          const r = await store.forgetNote(id, as);
          done.push({ deleted: r.deleted, id, history_erased: { versions_deleted: r.versionsDeleted, blobs_deleted: r.blobsDeleted } });
        } else {
          await store.deleteNote(id, as);
          done.push({ deleted: true, id });
        }
      } catch (err) {
        // Say which were already done, so a retry can name the rest.
        if (done.length === 0 || inOneTxn) throw err;
        throw Object.assign(
          refusal(`delete-note stopped at "${id}": ${err instanceof Error ? err.message : String(err)}`, {
            error_type: "partial_failure",
            field: "ids",
            done: done.map((r) => r.id),
            failed: id,
          }),
          { cause: err },
        );
      }
    }
    return done;
  });
  return { results, ...(skills_rev_after !== undefined && !caller.hideSkills ? { skills_rev_after } : {}) };
}
