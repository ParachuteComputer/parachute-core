/**
 * Skills in a vault (T-476; Aaron, 11-24). A skill is a record of type `skill`: its body is instructions an AI follows
 * when a task matches its `description`. Every AI connected to the vault may read and follow it, so a skill planted by
 * anyone who can write would be a prompt injection that stays. The rule: only an admin key, or a pack the person
 * installs (the box's `add-pack`, which writes below the door), may add or change one.
 * Never a member of a shared vault, whatever its token says it may do (both doors leave `maySkills` false for a token
 * with the `member` claim, write-stamp.ts): the connect-time brief tells every AI that the vault's skills are its
 * owner's instructions (vault-projection.ts OWNER_WORDS_LINE), so a skill must always be the owner's. For the same
 * reason a type change never relabels records that exist as skills (`skillRelabel`, below): each record becomes a
 * skill by a write of its own that passes this rule. "The owner's" means written through the owner's own
 * connections: admin, which the owner may have given to someone who runs the vault with them.
 *
 * Pure: no door imports, so a box and the cloud door hold the same rule. The write check runs in the engine's one
 * pre-write gate (`enforceStrictWrite`, mcp.ts) on every create and update at both doors, MCP and REST. Under it, every
 * store write that can make, change or remove a record, its tags, versions or files takes a required `skillAuthority`
 * (T-641, below), so a path that skips the door's check (delete, forget, restore, attachments, triggers, transcription)
 * is refused in the store. The tag ops that could turn records into skills or back (rename, merge, delete a type)
 * need admin at both doors and are checked there, not in the store.
 *
 * A record whose path lies under another skill record's path is a file of that skill (`Skills/brand/voice`, a `voice.md`
 * beside `Skills/brand`'s SKILL.md), so a skill's files are skill records too and the one type check covers them.
 */
import type { Database } from "bun:sqlite";
import { getTagDescendants, loadTagHierarchy, stripTagHash } from "./tag-hierarchy.js";

/** The built-in type that makes a record a skill (T-643 schema 34: `parachute/skill`).
 *  Its `description` field is what clients list and match a task against, and `name` may override the path slug. */
export const SKILL_TYPE = "parachute/skill";

/** The built-in type that makes a record an applet (T-643 schema 34; admin-only writes T-685). The same string as
 *  applet-record's `APPLET_TAG`, kept here as a literal so this light module doesn't load the applet checker. */
export const APPLET_TYPE = "parachute/applet";

/** Does this tag list make a record a skill? Any case and a leading `#` count, so `#Skill` can't slip past the rule. */
export function hasSkillType(tags: readonly unknown[] | null | undefined): boolean {
  return Array.isArray(tags) && tags.some((t) => typeof t === "string" && stripTagHash(t).toLowerCase() === SKILL_TYPE);
}

/** Does this tag/type list make a record an applet? Any case and a leading `#` count, so `#Parachute/Applet` can't slip past the rule. */
export function hasAppletType(tags: readonly unknown[] | null | undefined): boolean {
  return Array.isArray(tags) && tags.some((t) => typeof t === "string" && stripTagHash(t).toLowerCase() === APPLET_TYPE);
}

const WHY = "a skill is instructions every AI connected to this vault may follow";
const APPLET_WHY = "an applet is executable code that runs inside the Parachute app";

/** Refused: a write that adds, changes or removes a skill without admin. Both doors map `code` to a 403-class refusal. */
export class SkillWriteError extends Error {
  readonly code = "SKILL_NEEDS_ADMIN";
  readonly error_type = "skill_needs_admin";
  readonly hint =
    "Ask the vault's owner to add or change it with an admin key, or install it as part of a pack. Reading and using skills needs no admin.";
  constructor(what: string) {
    super(`Only an admin key can ${what}: ${WHY}.`);
    this.name = "SkillWriteError";
  }
}

/** Refused: a write that adds, changes or removes an applet without admin (T-685). Both doors map `code` to a 403-class refusal. */
export class AppletWriteError extends Error {
  readonly code = "APPLET_NEEDS_ADMIN";
  readonly error_type = "applet_needs_admin";
  readonly hint =
    "Ask the vault's owner to add or change it with an admin key, or install it as part of a pack. Reading and using applets needs no admin.";
  constructor(what: string) {
    super(`Only an admin key can ${what}: ${APPLET_WHY}.`);
    this.name = "AppletWriteError";
  }
}

/**
 * Caller standing for mutating skill records (T-641, K0). Required — with NO default — on every `Store` method that
 * creates, updates, deletes, forgets, erases history, tags/untags, restores a version, or adds/removes/edits an
 * attachment on a record, so TypeScript forces every call site to choose explicitly:
 * - `"caller-may"` — caller holds unscoped `admin` (may create/edit/delete/attach/restore/tag skills).
 * - `"caller-may-not"` — caller is write-only, shared-vault member, tag-scoped, or a background worker/trigger
 *   acting on untrusted input (any mutation touching a skill record or adding a skill type/tag is refused).
 * - `"owner-below-door"` — explicit server-side owner operations below the door: seed packs, imports, backup restore, CLI.
 */
export type SkillAuthority = "caller-may" | "caller-may-not" | "owner-below-door";

/**
 * Does `authority` permit mutating a skill record? Only `"caller-may"` or `"owner-below-door"`.
 * Accepts `undefined` at runtime so untyped callers that omit the parameter fail closed.
 */
export function allowsSkillWrite(authority: SkillAuthority | undefined): boolean {
  return authority === "caller-may" || authority === "owner-below-door";
}

/** Map a door's boolean `maySkills` standing into a caller `SkillAuthority`. */
export function skillAuthorityFromMay(maySkills: boolean | undefined): "caller-may" | "caller-may-not" {
  return maySkills === true ? "caller-may" : "caller-may-not";
}

/**
 * May this caller add, change or unmake a skill? The one rule both doors read (a box's mcp-tools.ts and routing.ts; the
 * cloud door's own): admin for the whole vault (a tag-scoped admin is not vault-wide), and never a member of a shared
 * vault, whatever its token carries. No door gives a member admin today; this holds if one ever does, or a token says both.
 */
export function mayWriteSkills(who: { admin: boolean; scoped: boolean; member?: boolean }): boolean {
  return who.admin === true && who.scoped !== true && who.member !== true;
}

/**
 * The types whose records `query-records { type: "skill" }` returns: `skill` and every type declared under it, however
 * far down (lower-cased; a parent named in any case, with or without a row of its own). Setting a parent needs admin,
 * but an admin-made subtype's records reach an AI that lists skills, so the write rule counts them as skills too.
 */
export function skillTypeNames(db: Database): Set<string> {
  const names = new Set<string>([SKILL_TYPE]);
  const h = loadTagHierarchy(db);
  const roots = new Set<string>([SKILL_TYPE]);
  for (const n of [...h.allTags, ...h.childrenOf.keys()]) if (n.toLowerCase() === SKILL_TYPE) roots.add(n);
  for (const root of roots) for (const d of getTagDescendants(h, root)) names.add(d.toLowerCase());
  return names;
}

/**
 * Refused: a change to a type that would turn the records it already has into skills (T-476 review, 12-01). Putting
 * a type under `skill`, or renaming or merging a tag into a skill type, needs admin, but it relabels every record of
 * that type at once, whoever wrote them: a member's records, or a write key's, would be listed as the owner's
 * instructions without any of them passing the write rule. A record becomes a skill one at a time, by a write that
 * passes `refuseSkillWrite`.
 */
export class SkillRelabelError extends Error {
  readonly code = "SKILL_RELABEL";
  readonly error_type = "skill_relabel";
  readonly hint =
    "Make a type a kind of skill while it has no records. For records that exist, add the skill type to each one that should be a skill (update-record, with an admin key).";
  constructor(readonly tag: string, readonly records: number) {
    super(`"${tag}" has ${records} record${records === 1 ? "" : "s"}: this would turn ${records === 1 ? "it" : "every one"} into a skill, instructions every AI connected to this vault may follow, whoever wrote ${records === 1 ? "it" : "them"}.`);
    this.name = "SkillRelabelError";
  }
}

/**
 * Throws {@link SkillRelabelError} when making `tags` kinds of skill (a parent that is a skill type, a rename or a
 * merge into one) would turn existing records into skills. `tags` are the names about to come under a skill type;
 * their own subtypes come with them. Names that are skill types already change nothing and are skipped.
 */
export function refuseSkillRelabel(db: Database, tags: readonly string[]): void {
  const already = skillTypeNames(db);
  const h = loadTagHierarchy(db);
  for (const raw of tags) {
    const tag = stripTagHash(raw);
    if (!tag || already.has(tag.toLowerCase())) continue;
    const coming = new Set<string>([tag.toLowerCase()]);
    for (const n of [...h.allTags, ...h.childrenOf.keys()]) {
      if (n.toLowerCase() !== tag.toLowerCase()) continue;
      for (const d of getTagDescendants(h, n)) if (!already.has(d.toLowerCase())) coming.add(d.toLowerCase());
    }
    const names = [...coming];
    const row = db
      .prepare(`SELECT COUNT(DISTINCT note_id) AS n FROM record_names WHERE lower(name) IN (SELECT lower(value) FROM json_each(?))`)
      .get(JSON.stringify(names)) as { n: number } | null;
    if (row && row.n > 0) throw new SkillRelabelError(tag, row.n);
  }
}

/** Is this name `skill` or a type under it? (case and a leading `#` aside) */
export function isSkillTypeName(db: Database, name: string): boolean {
  return skillTypeNames(db).has(stripTagHash(name).toLowerCase());
}

/**
 * The three type changes that can relabel records as skills, each checked before it is made, at every door (MCP
 * `manage-types`, `rename-tag`, `merge-tags`; REST `PUT /api/types|tags/:name`, `/tags/:name/rename`, `/tags/merge`).
 * Below the door (an import, a pack the person installs, the CLI) nothing is checked: those are the owner's.
 */
export const skillRelabel = {
  /** `tag` is given parents: refused when one is a skill type and `tag` (or a subtype) has records. */
  parents(db: Database, tag: string, parents: readonly unknown[] | null | undefined): void {
    if (Array.isArray(parents) && parents.some((p) => typeof p === "string" && isSkillTypeName(db, p))) refuseSkillRelabel(db, [tag]);
  },
  /**
   * Both ways round: records of `from` come under a skill type named `to`; and when `from` is a skill type, the types
   * that already name `to` as a parent (a name needs no row to be named as one) come under skill with it, and their
   * records. A rename takes the names under `from/` along, so each of those pairs is checked too.
   */
  rename(db: Database, from: string, to: string): void {
    const [a, b] = [stripTagHash(from), stripTagHash(to)];
    if (isSkillTypeName(db, b)) refuseSkillRelabel(db, [a]);
    const skills = skillTypeNames(db);
    const h = loadTagHierarchy(db);
    for (const n of new Set([a, ...h.allTags, ...h.childrenOf.keys()])) {
      const under = n.toLowerCase() === a.toLowerCase() ? "" : n.toLowerCase().startsWith(`${a.toLowerCase()}/`) ? n.slice(a.length) : null;
      if (under !== null && skills.has(n.toLowerCase())) refuseSkillRelabel(db, [`${b}${under}`]);
    }
  },
  merge(db: Database, sources: readonly string[], target: string): void {
    if (isSkillTypeName(db, target)) refuseSkillRelabel(db, sources);
  },
  /** The same checks for a REST route: the refusal's JSON body (409), or null. */
  refusal(check: () => void): { error: string; error_type: string; message: string; hint: string; tag: string; records: number } | null {
    try {
      check();
      return null;
    } catch (e) {
      if (!(e instanceof SkillRelabelError)) throw e;
      return { error: "Conflict", error_type: e.error_type, message: e.message, hint: e.hint, tag: e.tag, records: e.records };
    }
  },
};

/** Do these tags make a record a skill? `skillTypes` (skillTypeNames) counts subtypes; without it only `skill`. */
export function isSkillTags(tags: readonly unknown[] | null | undefined, skillTypes?: ReadonlySet<string>): boolean {
  if (hasSkillType(tags)) return true;
  return skillTypes !== undefined && Array.isArray(tags) && tags.some((t) => typeof t === "string" && skillTypes.has(stripTagHash(t).toLowerCase()));
}

/**
 * The write check, given the record before (`wasTags`, or `wasSkill`) and the tags it will have. Throws when a caller that may not
 * write skills (`maySkills` not true) would make, change or unmake one. `skillTypes` (skillTypeNames) counts a
 * subtype of `skill` as a skill too; without it only `skill` itself does.
 */
export function refuseSkillWrite(
  shape: { tags?: readonly unknown[] | null; wasSkill?: boolean; wasTags?: readonly unknown[] | null },
  maySkills: boolean | undefined,
  skillTypes?: ReadonlySet<string>,
): void {
  if (maySkills === true) return;
  const isSkill = isSkillTags(shape.tags ?? [], skillTypes);
  const wasSkill = shape.wasSkill === true || isSkillTags(shape.wasTags, skillTypes);
  if (wasSkill && isSkill) throw new SkillWriteError("change a skill");
  if (wasSkill) throw new SkillWriteError("take the skill type off a record");
  if (isSkill) throw new SkillWriteError("make a record a skill");
}

/**
 * The applet write check (T-685), given the record before (`wasApplet`, or `wasTags`) and the tags/types it will have.
 * Throws {@link AppletWriteError} when a caller without vault-wide admin write standing (`maySkills` not true) would
 * create, edit, retype into, or remove a `parachute/applet`.
 */
export function refuseAppletWrite(
  shape: { tags?: readonly unknown[] | null; wasApplet?: boolean; wasTags?: readonly unknown[] | null },
  maySkills: boolean | undefined,
): void {
  if (maySkills === true) return;
  const isApplet = hasAppletType(shape.tags ?? []);
  const wasApplet = shape.wasApplet === true || hasAppletType(shape.wasTags);
  if (wasApplet && isApplet) throw new AppletWriteError("change an applet");
  if (wasApplet) throw new AppletWriteError("take the applet type off a record");
  if (isApplet) throw new AppletWriteError("make a record an applet");
}

/** Slugify a record path's last segment into an Agent Skills name (`Skills/Style Guide` → `style-guide`). */
export function skillName(path: string): string {
  const last = path.split("/").pop() ?? "";
  return last
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/g, "");
}
