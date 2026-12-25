/**
 * Portable REST handler for `/api/tags` and `/api/types` (moved from
 * `packages/vault/src/routes.ts` in T-700 Pass 2 K-1b).
 *
 * Pure Web APIs + engine imports only — host-specific tag holders, legacy token
 * reference checks, and strict-bypass audit logging flow through `DoorHost`.
 */

import type { Store } from "../types.js";
import { BUILTIN_TYPES, BuiltinTypeLockedError, isBuiltinTypeName } from "../builtin-types.js";
import { findRetypeConflicts, retypeHint, type RetypeConflict } from "../conformance.js";
import { IndexedFieldError, IndexedFieldLimitError } from "../indexed-fields.js";
import * as linkOps from "../links.js";
import { MigrateRequestError, runMigrateRequest } from "../migrate-tag-field.js";
import { assertFieldsNew, loadSchemaConfig } from "../schema-defaults.js";
import { skillRelabel } from "../skills.js";
import { forceFlag, parentsChange, tagChangeGuard as guardTagChange, type TagChange } from "../tag-change-guard.js";
import { stripTagHash, suggestSimilarTag } from "../tag-hierarchy.js";
import { nearSchemaWarnings } from "../tag-kind.js";
import * as tagSchemaOps from "../tag-schemas.js";
import { InvalidFieldDefaultError, InvalidFieldTypeError, ParentCycleError, TypeConditionError } from "../tag-schemas.js";
import {
  MEMBER_HINT,
  stampTypeCreator,
  typeIsUndefined,
  writeDeleteProblem,
  writeMergeProblem,
  writeMigrateProblem,
  writePromoteProblem,
  writeRenameProblem,
  writeTypeProblem,
  type TypeChange,
  type TypeRefusal,
} from "../type-write.js";
import { filterProjectionByScope } from "../mcp-scope.js";
import { buildVaultProjection, resolveTagInheritance } from "../vault-projection.js";
import { appendWarningsHeader, json, parseJsonBody } from "./json.js";
import { parseBool, parseQuery } from "./parse.js";
import {
  BODY_ALIASES_MERGE_TAGS,
  BODY_ALIASES_PUT_TYPE,
  BODY_ALIASES_RENAME_TAG,
  CHECKED_QUERY_REQUESTS,
  collectUnknownQueryParamWarnings,
  CONFORMANCE_TAG_BODY_KEYS,
  MERGE_TAGS_BODY_KEYS,
  MIGRATE_TAG_BODY_KEYS,
  PUT_TYPE_BODY_KEYS,
  QUERY_ALIASES_TAGS,
  QUERY_ALIASES_TYPES,
  RENAME_TAG_BODY_KEYS,
  TAG_SINGLE_QUERY_PARAMS,
  TAGS_LIST_QUERY_PARAMS,
  TYPES_LIST_QUERY_PARAMS,
  unknownBodyKeysRefusal,
} from "./params.js";
import {
  buildNoteVisibility,
  scrubIndexedFieldConflictError,
  scrubParentCycleError,
  scrubReferencingTagsByScope,
  scrubTagCountsForHiddenSkills,
  scrubTagCountsForPrivateTags,
  scrubTagFieldViolationsByScope,
  tagScopeForbidden,
  tagVisibleInScope,
} from "./scope.js";
import { conflictResponse, slashedNameNotFound } from "./helpers.js";
import type { DoorHost, RestContext, TagScopeCtx, TagTokenReference } from "./host.js";

// ---------------------------------------------------------------------------
// Tags — GET/PUT/DELETE /api/tags[/:name], POST /api/tags/merge,
//        POST /api/tags/:name/rename
// ---------------------------------------------------------------------------

/**
 * Requests the record door built for `/api/types…` (records.ts). handleTags answers those in the types space:
 * types only, no `kind`. A set of request objects rather than a query flag, so no client can choose the space.
 */
export const TYPES_SPACE_REQUESTS = new WeakSet<Request>();

function typeWriteRefusal(problem: TypeRefusal): Response {
  if (problem.member) {
    return json({ error: "Forbidden", error_type: "insufficient_scope", message: problem.message, hint: MEMBER_HINT }, 403);
  }
  return problem.needsAdmin
    ? json({ error: "Forbidden", error_type: "insufficient_scope", message: problem.message, required_scope: "vault:admin", hint: "an admin key can make this change; a write key may define a new type (not one named by a domain), add fields, or make lossless changes" }, 403)
    : json({ error: problem.message, error_type: "invalid_type_change", message: problem.message }, 400);
}

/**
 * Scope gap 6: the one tag-change guard (core/src/tag-change-guard.ts), with this door's keys/grants and settings as
 * its holders. Null: go ahead. An admin's `?force=true` passes; a write-only caller (`typeWriteOnly`, the record
 * door's owner write, T-581) never passes a fence, `force` or not, and hears 403 where admin hears 409.
 */
async function tagChangeGuard(
  store: Store,
  host: DoorHost,
  url: URL,
  change: TagChange,
  tagScope: TagScopeCtx,
  typeWriteOnly = false,
): Promise<Response | null> {
  if (!host.tagHolders) return null; // a store outside the daemon (tests) has no keys or vault.yaml
  const caller = {
    admin: !typeWriteOnly,
    scoped: tagScope.raw !== null,
    force: forceFlag(url.searchParams.get("force")),
    vaultName: host.vaultName || undefined,
  };
  // Evaluate built-in locks, admin+force, and scoped checks before reading holders (supports both sync and async hosts).
  const needHolders = Symbol("need-holders");
  let refusal;
  try {
    refusal = guardTagChange(store, change, () => { throw needHolders; }, caller);
  } catch (err) {
    if (err !== needHolders) throw err;
    const holders = await host.tagHolders();
    refusal = guardTagChange(store, change, holders, caller);
  }
  return refusal ? json(refusal.body, refusal.status) : null;
}

/** The 409 a retype that would strand records gets: the type is unchanged. */
function retypeConflictResponse(tag: string, conflicts: RetypeConflict[], scoped: boolean): Response {
  const first = conflicts[0]!;
  return json(
    {
      error: "retype_conflict",
      error_type: "retype_conflict",
      message: `Not changed: retyping "${first.field}" on "${tag}" from ${first.from} to ${first.to} would strand ${first.count} record${first.count === 1 ? "" : "s"}.`,
      tag,
      field: first.field,
      count: first.count,
      // A tag-scoped admin gets the counts (the refusal must count every
      // record), never the ids or paths of records it may not see.
      conflicts: conflicts.map((c) => (scoped ? { field: c.field, from: c.from, to: c.to, count: c.count } : c)),
      hint: retypeHint(tag, first),
    },
    409,
  );
}

/** A `PUT /types/:name` whose `if_exists` or `if_field_exists` didn't hold: nothing was written. */
const typeConditionResponse = (err: TypeConditionError): Response => {
  // The type's own answer leaves out a field its parent gives it; /effective has both.
  const path = `/api/types/${encodeURIComponent(err.type)}`;
  const hint = err.error_type === "tag_not_found"
    ? `make the type first: PUT ${path}?if_exists=error, or POST ${path}/promote if the name is a plain tag (a name that starts with a domain needs an admin key)`
    : `read every field the type has, its parents' too (GET ${path}/effective), then send what it lacks`;
  return json({ error: err.error_type, error_type: err.error_type, type: err.type, ...(err.fields && { fields: err.fields }), message: err.message, hint }, err.error_type === "tag_not_found" ? 404 : 409);
};

export async function handleTags(
  req: Request,
  subpath: string,
  ctx: RestContext,
): Promise<Response> {
  const { store, host, tagScope, writeCtx } = ctx;
  const url = new URL(req.url);
  const isTypesSpace = TYPES_SPACE_REQUESTS.has(req);

  // POST /types/:name/promote — Schema 34 (§2.2): promote a plain tag to a type in one transaction.
  const promoteMatch = subpath.match(/^\/([^/]+)\/promote$/);
  if (promoteMatch) {
    if (req.method !== "POST") return json({ error: "Method not allowed", error_type: "method_not_allowed" }, 405);
    const pName = decodeURIComponent(promoteMatch[1]!);
    if (writeCtx.member === true) {
      return json({ error: "Forbidden", error_type: "insufficient_scope", message: "A member of a shared vault cannot promote tags to types." }, 403);
    }
    if (tagScope.allowed) return tagScopeForbidden(tagScope.raw ?? []);
    if (writeCtx.typeWriteOnly) {
      const problem = writePromoteProblem(pName, false);
      if (problem) return typeWriteRefusal(problem);
    }
    try {
      const res = await store.promoteTagToType(pName, { actor: writeCtx.actor, via: writeCtx.via });
      return json(res);
    } catch (err) {
      const r = conflictResponse(err);
      if (r) return r;
      if ((err as { error_type?: string })?.error_type === "tag_kind") {
        return json({ error: (err as Error).message, error_type: "tag_kind", field: (err as { field?: string }).field }, 422);
      }
      throw err;
    }
  }

  // GET /tags (or /types) — list all, or get single detail
  if (req.method === "GET" && subpath === "") {
    const queryWarnings = CHECKED_QUERY_REQUESTS.has(req)
      ? []
      : collectUnknownQueryParamWarnings(url, isTypesSpace ? TYPES_LIST_QUERY_PARAMS : TAGS_LIST_QUERY_PARAMS, {
          aliases: isTypesSpace ? QUERY_ALIASES_TYPES : QUERY_ALIASES_TAGS,
        });
    const singleTag = parseQuery(url, "tag");

    if (singleTag) {
      if (tagScope.allowed && !tagScope.allowed.has(singleTag)) {
        return json({ error: "Tag not found", error_type: "tag_not_found", tag: singleTag }, 404);
      }
      if (!isTypesSpace && tagSchemaOps.getTypeRecord(store.db, singleTag)) {
        return json(
          {
            error: `"${singleTag}" is a type, not a plain tag. Read it at GET /api/types/${encodeURIComponent(singleTag)}.`,
            error_type: "use_types_endpoint",
            field: "tag",
            hint: `use GET /api/types/${encodeURIComponent(singleTag)}`,
          },
          422,
        );
      }
      const allTags = isTypesSpace ? await store.listTypes({ includeHidden: true }) : await store.listPlainTags();
      const listed = allTags.find((t) => t.name === singleTag);
      const afterPrivate = listed && tagScope.allowed
        ? await scrubTagCountsForPrivateTags(store, [listed], tagScope.allowed)
        : listed
          ? [listed]
          : [];
      const [found] = afterPrivate.length
        ? await scrubTagCountsForHiddenSkills(store, afterPrivate, tagScope.skillsPin, tagScope.allowed)
        : [undefined];
      const record = isTypesSpace ? await store.getTagRecord(singleTag) : tagSchemaOps.getPlainTag(store.db, singleTag);
      if (!found && !record) {
        const candidates = tagScope.allowed
          ? allTags.filter((t) => tagScope.allowed!.has(t.name)).map((t) => t.name)
          : allTags.map((t) => t.name);
        const suggestion = suggestSimilarTag(candidates, singleTag);
        return json(
          {
            error: isTypesSpace ? "Type not found" : "Tag not found",
            error_type: "tag_not_found",
            tag: singleTag,
            ...(suggestion ? { did_you_mean: suggestion } : {}),
          },
          404,
        );
      }
      if (!isTypesSpace) {
        return appendWarningsHeader(json({
          name: singleTag,
          count: found?.count ?? 0,
          description: record?.description ?? null,
          created_at: record?.created_at ?? null,
          updated_at: record?.updated_at ?? null,
        }), queryWarnings);
      }
      const typeRec = record as tagSchemaOps.TagRecord | null;
      return appendWarningsHeader(json({
        name: singleTag,
        origin: typeRec?.origin ?? (isBuiltinTypeName(singleTag) ? "builtin" : "user"),
        hidden: typeRec?.hidden ?? isBuiltinTypeName(singleTag),
        count: found?.count ?? 0,
        expanded_count: (found as { expanded_count?: number } | undefined)?.expanded_count ?? 0,
        description: typeRec?.description ?? null,
        fields: typeRec?.fields ?? null,
        relationships: typeRec?.relationships ?? null,
        parent_names: typeRec?.parent_names ?? null,
        ...(typeRec?.max_versions !== undefined ? { max_versions: typeRec.max_versions } : {}),
        created_at: typeRec?.created_at ?? null,
        updated_at: typeRec?.updated_at ?? null,
      }), queryWarnings);
    }

    if (isTypesSpace) {
      const includeHidden = parseBool(parseQuery(url, "include_hidden"), false);
      const onlyBuiltin = parseBool(parseQuery(url, "builtin"), false);
      const onlyHidden = parseBool(parseQuery(url, "hidden"), false);
      let types = await store.listTypes({ includeHidden: includeHidden || onlyBuiltin || onlyHidden });
      if (onlyBuiltin) {
        types = types.filter((t) => t.origin === "builtin" && BUILTIN_TYPES[t.name]?.audience === "builder");
      } else if (onlyHidden) {
        types = types.filter((t) => t.origin === "user" && t.hidden);
      }
      const afterPrivate = tagScope.allowed
        ? await scrubTagCountsForPrivateTags(store, types.filter((t) => tagScope.allowed!.has(t.name)), tagScope.allowed)
        : types;
      const scrubbed = await scrubTagCountsForHiddenSkills(store, afterPrivate, tagScope.skillsPin, tagScope.allowed);
      // The rows MCP list-types answers (core/src/mcp.ts): name and counts, `origin`/`hidden` only when they say
      // something; the declaration only with include_schema, as there.
      const filtered = scrubbed.map((t) => ({
        name: t.name,
        count: t.count,
        expanded_count: t.expanded_count,
        ...(t.origin === "builtin" ? { origin: "builtin" as const } : {}),
        ...(t.hidden ? { hidden: true } : {}),
      }));
      if (parseBool(parseQuery(url, "include_schema"), false)) {
        const records = new Map(
          (await store.listTagRecords()).map((r) => [r.tag, r] as const),
        );
        return appendWarningsHeader(json(filtered.map((t) => {
          const r = records.get(t.name);
          return {
            ...t,
            description: r?.description ?? null,
            fields: r?.fields ?? null,
            relationships: r?.relationships ?? null,
            parent_names: r?.parent_names ?? null,
            ...(r?.max_versions !== undefined ? { max_versions: r.max_versions } : {}),
            created_at: r?.created_at ?? null,
            updated_at: r?.updated_at ?? null,
          };
        })), queryWarnings);
      }
      return appendWarningsHeader(json(filtered), queryWarnings);
    }

    // `/api/tags` returns plain tags only (Schema 34 §8.4).
    const plainTags = await store.listPlainTags();
    const afterPrivate = tagScope.allowed
      ? await scrubTagCountsForPrivateTags(store, plainTags.filter((t) => tagScope.allowed!.has(t.name)), tagScope.allowed)
      : plainTags;
    const filtered = await scrubTagCountsForHiddenSkills(store, afterPrivate, tagScope.skillsPin, tagScope.allowed);
    return appendWarningsHeader(json(filtered), queryWarnings);
  }

  // POST /tags/merge — atomic multi-source merge into a target tag.
  // Must come before the /:name matcher so "merge" isn't read as a tag name.
  if (subpath === "/merge") {
    if (req.method !== "POST") return json({ error: "Method not allowed", error_type: "method_not_allowed" }, 405);
    const body = (await req.json().catch(() => null)) as
      | { sources?: unknown; target?: unknown; kind?: unknown; reverse?: unknown }
      | null;
    if (!body || typeof body !== "object" || Array.isArray(body)) return json({ error: "Invalid JSON body", error_type: "invalid_json" }, 400);
    const unknownKey = unknownBodyKeysRefusal(body as Record<string, unknown>, MERGE_TAGS_BODY_KEYS, {
      route: isTypesSpace ? "POST /api/types/merge" : "POST /api/tags/merge",
      aliases: BODY_ALIASES_MERGE_TAGS,
    });
    if (unknownKey) return unknownKey;
    const sources = body.sources;
    const target = body.target;
    // T-655 D8: `kind: "relationship"` merges link relationships (direct links), vault-wide: an admin key that isn't
    // narrow only, as MCP's manage-types {action: "merge", kind: "relationship"}.
    if (body.kind === "relationship") {
      if (!Array.isArray(sources) || sources.length === 0 || !sources.every((s) => typeof s === "string" && s.length > 0)) {
        return json({ error: "sources must be a non-empty array of relationship names", error_type: "invalid_request", field: "sources" }, 400);
      }
      if (typeof target !== "string" || target.length === 0) {
        return json({ error: "target must be a non-empty string", error_type: "invalid_request", field: "target" }, 400);
      }
      if (writeCtx.typeWriteOnly || tagScope.raw !== null || tagScope.skillsPin) {
        return json({ error: "Merging relationships changes links across the vault: it needs an admin key that isn't tag-scoped.", error_type: "insufficient_scope" }, 403);
      }
      if ([...(sources as string[]), target].some((r) => linkOps.isReservedRelationship(r))) {
        return json({ error: "`wikilink` is reserved for [[...]] links written in a record's body; it can't be merged from or into.", error_type: "invalid_request", field: linkOps.isReservedRelationship(target) ? "target" : "sources" }, 400);
      }
      const merged = [];
      for (const from of sources as string[]) merged.push(await store.mergeRelationships(from, target, body.reverse === true));
      return json({ kind: "relationship", target, merged });
    }
    if (!Array.isArray(sources) || !sources.every((s) => typeof s === "string" && s.length > 0)) {
      return json({ error: "sources must be a non-empty array of strings", error_type: "invalid_request", field: "sources" }, 400);
    }
    if (typeof target !== "string" || target.length === 0) {
      return json({ error: "target must be a non-empty string", error_type: "invalid_request", field: "target" }, 400);
    }
    const typeWriter = { by: writeCtx.actor, via: writeCtx.via, member: writeCtx.member === true };
    if (writeCtx.typeWriteOnly) {
      const problem = writeMergeProblem(store.db, sources, target, typeWriter, tagScope.allowed !== null);
      if (problem) return typeWriteRefusal(problem);
    }
    // Tag-scope: every source AND the target must be inside the allowlist.
    // A merge that pulls notes out of a token's scope (or pushes notes into
    // it) is a privilege escalation; refuse the whole op.
    if (tagScope.allowed) {
      for (const t of [...sources, target]) {
        if (!tagScope.allowed.has(t)) {
          return tagScopeForbidden(tagScope.raw ?? []);
        }
      }
    }
    // Same dependency check as DELETE /tags/:name — merging consumes every
    // source tag, so a source referenced by a tag-scoped token would orphan
    // that token's allowlist. Aggregate matches across sources for a single
    // 409 envelope.
    if (host.findTokensReferencingTag) {
      const referenced: { source: string; tokens: TagTokenReference[] }[] = [];
      for (const src of sources) {
        const tokens = await host.findTokensReferencingTag(src as string);
        if (tokens.length > 0) referenced.push({ source: src as string, tokens });
      }
      if (referenced.length > 0) {
        return json(
          {
            error: "TagInUseByTokens",
            error_type: "tag_in_use_by_tokens",
            message: `Cannot merge: ${referenced.length} source tag(s) referenced by tag-scoped token(s); revoke or re-mint them first.`,
            referenced_by: referenced,
          },
          409,
        );
      }
    }
    // Scope gap 6: merging moves notes out of the sources' reach and into the target's.
    const mergeRefusal = await tagChangeGuard(store, host, url, { kind: "merge", sources: sources as string[], target }, tagScope, writeCtx.typeWriteOnly === true);
    if (mergeRefusal) return mergeRefusal;
    // T-476: never a type's records into skills (core skills.ts).
    const mergeRelabel = skillRelabel.refusal(() => skillRelabel.merge(store.db, sources, target));
    if (mergeRelabel) return json(mergeRelabel, 409);
    const result = await store.mergeTags(sources, target);
    return json(result);
  }

  // POST /tags/:name/rename — atomic rename across tags + note_tags + schema
  const renameMatch = subpath.match(/^\/([^/]+)\/rename$/);
  if (renameMatch) {
    if (req.method !== "POST") return json({ error: "Method not allowed", error_type: "method_not_allowed" }, 405);
    const oldName = decodeURIComponent(renameMatch[1]!);
    const body = (await req.json().catch(() => null)) as { new_name?: unknown } | null;
    if (!body || typeof body !== "object" || Array.isArray(body)) return json({ error: "Invalid JSON body", error_type: "invalid_json" }, 400);
    const unknownKey = unknownBodyKeysRefusal(body as Record<string, unknown>, RENAME_TAG_BODY_KEYS, {
      route: isTypesSpace ? "POST /api/types/:name/rename" : "POST /api/tags/:name/rename",
      aliases: BODY_ALIASES_RENAME_TAG,
    });
    if (unknownKey) return unknownKey;
    const newName = body.new_name;
    if (typeof newName !== "string" || newName.length === 0) {
      return json({ error: "new_name must be a non-empty string", error_type: "invalid_request", field: "new_name" }, 400);
    }
    const typeWriter = { by: writeCtx.actor, via: writeCtx.via, member: writeCtx.member === true };
    if (writeCtx.typeWriteOnly) {
      const problem = writeRenameProblem(store.db, oldName, newName, typeWriter, tagScope.allowed !== null);
      if (problem) return typeWriteRefusal(problem);
    }
    if (tagScope.allowed && (!tagScope.allowed.has(oldName) || !tagScope.allowed.has(newName))) {
      return tagScopeForbidden(tagScope.raw ?? []);
    }
    // Scope gap 6: renaming a name a live key's scope, private_tags or the
    // published tag uses changes who sees what; it needs `?force=true`.
    // (The vault#240 cascade rewrites only the vault's own legacy tokens table.)
    const renameRefusal = await tagChangeGuard(store, host, url, { kind: "rename", from: oldName, to: newName }, tagScope, writeCtx.typeWriteOnly === true);
    if (renameRefusal) return renameRefusal;
    // Vault#240: rename now cascades to tokens.scoped_tags (and every
    // other surface). The old fail-closed token-reference check has been
    // removed; the cascade rewrites the JSON allowlist atomically. See
    // notes.ts:renameTag for the surfaces touched.
    const renameRelabel = skillRelabel.refusal(() => skillRelabel.rename(store.db, oldName, newName)); // T-476 (core skills.ts)
    if (renameRelabel) return json(renameRelabel, 409);
    const result = await store.renameTag(oldName, newName, { actor: writeCtx.actor ?? undefined, via: writeCtx.via ?? undefined });
    if ("error" in result) {
      if (result.error === "not_found") {
        return json({ error: "not_found", error_type: "tag_not_found", tag: oldName }, 404);
      }
      if (result.error === "target_exists") {
        return json(
          {
            error: "target_exists",
            error_type: "target_exists",
            target: newName,
            conflicting: result.conflicting,
            message: "Target tag (or one of its sub-tags) already exists; use POST /api/tags/merge to combine them.",
            hint: "use POST /api/tags/merge to combine the tags instead",
          },
          409,
        );
      }
    }
    return json(result);
  }

  // POST /tags/:name/migrate — 0.9.2: change a field's values on every record
  // carrying the type (or a subtype): rename, remap, set_default, to_string,
  // to_int, to_number, to_boolean. A dry run unless `apply: true`; admin
  // (routing.ts), dry run included. The engine is the CLI's
  // `schema migrate-field` (migrate-tag-field.ts): preflight, atomic unless
  // `continue_on_error`, strict bypasses logged.
  const migrateMatch = subpath.match(/^\/([^/]+)\/migrate$/);
  if (migrateMatch) {
    if (req.method !== "POST") {
      const res = json(
        {
          error: "Method not allowed",
          error_type: "method_not_allowed",
          hint: 'use POST with {"field": "...", "transform": {"kind": "..."}} to migrate a field',
        },
        405,
      );
      res.headers.set("Allow", "POST");
      return res;
    }
    const mTag = decodeURIComponent(migrateMatch[1]!);
    // A migration rewrites every record carrying the type, including ones a
    // tag-scoped pass can't see, and its plan lists them: vault-wide, so a
    // scoped pass is refused (as for the other vault-wide admin routes).
    if (tagScope.allowed) return tagScopeForbidden(tagScope.raw ?? []);
    const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== "object" || Array.isArray(body)) return json({ error: "Invalid JSON body", error_type: "invalid_json" }, 400);
    const unknownMigrateKey = unknownBodyKeysRefusal(body, MIGRATE_TAG_BODY_KEYS, {
      route: isTypesSpace ? "POST /api/types/:name/migrate" : "POST /api/tags/:name/migrate",
    });
    if (unknownMigrateKey) return unknownMigrateKey;
    if (writeCtx.typeWriteOnly) {
      const typeWriter = { by: writeCtx.actor, via: writeCtx.via, member: writeCtx.member === true };
      const problem = writeMigrateProblem(store.db, mTag, body, typeWriter, tagScope.allowed !== null);
      if (problem) return typeWriteRefusal(problem);
    }
    try {
      const plan = await runMigrateRequest(store, mTag, body, {
        actor: writeCtx.actor ?? null,
        via: writeCtx.via ?? null,
        onStrictBypass: (info) => host.logStrictBypass?.(info),
        ...(writeCtx.typeWriteOnly ? { asWrite: true } : {}),
      });
      return json(plan);
    } catch (e) {
      if (e instanceof MigrateRequestError) {
        return json(
          {
            error: e.message,
            error_type: "invalid_request",
            field: e.field,
            ...(e.hint ? { hint: e.hint } : {}),
          },
          400,
        );
      }
      // A write caller's migrate that would break a strict rule, or reach a skill (T-581): 422 / 403, as a record write.
      const refused = conflictResponse(e);
      if (refused) return refused;
      throw e;
    }
  }

  // POST /tags/:name/conformance — count existing notes that would VIOLATE a
  // proposed field spec for the tag (vault#283 tightening warning). Read-only
  // (POST because it carries a proposed `fields` body). Must precede the
  // /:name matcher so "conformance" isn't read as a tag name.
  const conformanceMatch = subpath.match(/^\/([^/]+)\/conformance$/);
  if (conformanceMatch) {
    if (req.method !== "POST") {
      const res = json(
        {
          error: "Method not allowed",
          error_type: "method_not_allowed",
          hint: 'use POST with {"fields": {...}} to check conformance',
        },
        405,
      );
      res.headers.set("Allow", "POST");
      return res;
    }
    const cTag = decodeURIComponent(conformanceMatch[1]!);
    if (tagScope.allowed && !tagScope.allowed.has(cTag)) {
      return json({ error: "Tag not found", error_type: "tag_not_found", tag: cTag }, 404);
    }
    const body = (await req.json().catch(() => null)) as
      | { fields?: Record<string, unknown> | null }
      | null;
    if (!body || typeof body !== "object" || Array.isArray(body)) return json({ error: "Invalid JSON body", error_type: "invalid_json" }, 400);
    const unknownConfKey = unknownBodyKeysRefusal(body as Record<string, unknown>, CONFORMANCE_TAG_BODY_KEYS, {
      route: isTypesSpace ? "POST /api/types/:name/conformance" : "POST /api/tags/:name/conformance",
    });
    if (unknownConfKey) return unknownConfKey;
    // The proposed fields the operator intends to save. Sanitized through the
    // same parse the resolver uses (drop non-object specs). Empty/absent →
    // nothing to enforce → zero violations.
    const proposed: Record<string, tagSchemaOps.TagFieldSchema> = {};
    if (body.fields && typeof body.fields === "object" && !Array.isArray(body.fields)) {
      for (const [k, v] of Object.entries(body.fields)) {
        if (v && typeof v === "object" && !Array.isArray(v)) {
          proposed[k] = v as tagSchemaOps.TagFieldSchema;
        }
      }
    }
    const report = await store.countTagConformance(cTag, proposed, { visible: buildNoteVisibility(store.db, tagScope.allowed, tagScope.raw, tagScope.skillsPin) });
    return json(report);
  }

  // GET /tags/:name/effective — the tag's effective (own ∪ inherited) fields +
  // direct/effective parents + schema-conflict info, drawn from the same
  // projection vault-info exposes. Read-only inheritance preview for the
  // Schema editor (vault#283). Must precede the /:name matcher.
  const effectiveMatch = subpath.match(/^\/([^/]+)\/effective$/);
  if (effectiveMatch) {
    if (req.method !== "GET") return json({ error: "Method not allowed", error_type: "method_not_allowed" }, 405);
    const eTag = decodeURIComponent(effectiveMatch[1]!);
    if (tagScope.allowed && !tagScope.allowed.has(eTag)) {
      return json({ error: "Tag not found", error_type: "tag_not_found", tag: eTag }, 404);
    }
    const projection = buildVaultProjection(store.db);
    // R6 (T-292): a scoped caller sees only indexed fields an in-scope tag declares, as MCP vault-info does.
    const indexedFields = tagScope.allowed ? filterProjectionByScope(projection, tagScope.allowed).indexed_fields : projection.indexed_fields;
    const record = await store.getTagRecord(eTag);
    // Resolve inheritance directly (not via projection.tags, which omits
    // hierarchy-only tags carrying no own schema) so the editor's preview
    // works even for a tag the operator is just starting to give fields.
    const resolved = loadSchemaConfig(store.db);
    const { effective_parents, effective_fields } = resolveTagInheritance(resolved, eTag);
    return json({
      name: eTag,
      parents: record?.parent_names ?? [],
      effective_parents,
      fields: record?.fields ?? null,
      effective_fields,
      indexed_fields: indexedFields,
    });
  }

  // Routes with tag name
  const nameMatch = subpath.match(/^\/([^/]+)$/);
  // T-797 H3: `/types/parachute/theme` is no route; a name with a `/` goes in one segment, as %2F.
  if (!nameMatch) {
    // An empty name (`/types/`) is a plain 404; a name with a `/` gets the %2F form (a sub-route after it kept).
    const slashed = slashedNameNotFound(isTypesSpace ? "type" : "tag", subpath.replace(/^\/+/, ""), isTypesSpace ? "name" : "tag", req.method);
    return json(slashed ?? { error: "Not found", error_type: "not_found" }, 404);
  }
  const tagName = decodeURIComponent(nameMatch[1]!);

  // GET /tags/:name — single tag detail (full record)
  if (req.method === "GET") {
    const singleQueryWarnings = CHECKED_QUERY_REQUESTS.has(req)
      ? []
      : collectUnknownQueryParamWarnings(url, TAG_SINGLE_QUERY_PARAMS, {
          aliases: isTypesSpace ? QUERY_ALIASES_TYPES : QUERY_ALIASES_TAGS,
        });
    if (tagScope.allowed && !tagScope.allowed.has(tagName)) {
      return json({ error: "Tag not found", error_type: "tag_not_found", tag: tagName }, 404);
    }
    if (!isTypesSpace && tagSchemaOps.getTypeRecord(store.db, tagName)) {
      return json(
        {
          error: `"${tagName}" is a type, not a plain tag. Read it at GET /api/types/${encodeURIComponent(tagName)}.`,
          error_type: "use_types_endpoint",
          field: "tag",
          hint: `use GET /api/types/${encodeURIComponent(tagName)}`,
        },
        422,
      );
    }
    const allTags = isTypesSpace ? await store.listTypes({ includeHidden: true }) : await store.listPlainTags();
    // Scrub both private_tags and withheld skills from single-tag/type counts.
    const listed = allTags.find((t) => t.name === tagName);
    const afterPrivate = listed && tagScope.allowed
      ? await scrubTagCountsForPrivateTags(store, [listed], tagScope.allowed)
      : listed
        ? [listed]
        : [];
    const [found] = afterPrivate.length
      ? await scrubTagCountsForHiddenSkills(store, afterPrivate, tagScope.skillsPin, tagScope.allowed)
      : [undefined];
    const record = isTypesSpace ? await store.getTagRecord(tagName) : tagSchemaOps.getPlainTag(store.db, tagName);
    if (!found && !record) {
      const candidates = tagScope.allowed
        ? allTags.filter((t) => tagScope.allowed!.has(t.name)).map((t) => t.name)
        : allTags.map((t) => t.name);
      const suggestion = suggestSimilarTag(candidates, tagName);
      return json(
        {
          error: isTypesSpace ? "Type not found" : "Tag not found",
          error_type: "tag_not_found",
          tag: tagName,
          ...(suggestion ? { did_you_mean: suggestion } : {}),
        },
        404,
      );
    }
    if (!isTypesSpace) {
      return appendWarningsHeader(json({
        name: tagName,
        count: found?.count ?? 0,
        description: record?.description ?? null,
        created_at: record?.created_at ?? null,
        updated_at: record?.updated_at ?? null,
      }), singleQueryWarnings);
    }
    const typeRec = record as tagSchemaOps.TagRecord | null;
    return appendWarningsHeader(json({
      name: tagName,
      origin: typeRec?.origin ?? (isBuiltinTypeName(tagName) ? "builtin" : "user"),
      hidden: typeRec?.hidden ?? isBuiltinTypeName(tagName),
      count: found?.count ?? 0,
      expanded_count: (found as { expanded_count?: number } | undefined)?.expanded_count ?? 0,
      description: typeRec?.description ?? null,
      fields: typeRec?.fields ?? null,
      relationships: typeRec?.relationships ?? null,
      parent_names: typeRec?.parent_names ?? null,
      ...(typeRec?.max_versions !== undefined ? { max_versions: typeRec.max_versions } : {}),
      created_at: typeRec?.created_at ?? null,
      updated_at: typeRec?.updated_at ?? null,
    }), singleQueryWarnings);
  }

  // PUT /tags/:name — upsert tag identity row. Body accepts any combination
  // of { description, fields, relationships, parent_names }; omitted keys
  // are preserved, explicit null clears. See docs/contracts/tag-data-model.md.
  if (req.method === "PUT") {
    // Canonical-bare-tag guard (vault#XXX): normalize the upserted tag NAME so
    // the existing-field merge read (store.getTagSchema below) and the upsert
    // both target the bare row. store.upsertTagRecord re-normalizes (idempotent)
    // for the write; this keeps the partial-merge read correct for a
    // `#`-decorated PUT path. (GET/DELETE/rename keep their literal lookups —
    // rename's source-name must still match a `#`-prefixed legacy row so the
    // data migration can rename it away.)
    const putTagName = stripTagHash(tagName);
    if (tagScope.allowed && !tagScope.allowed.has(putTagName)) {
      return tagScopeForbidden(tagScope.raw ?? []);
    }
    const parsedBody = await parseJsonBody(req);
    if (!parsedBody.ok) return parsedBody.response;
    const unknownPutKey = unknownBodyKeysRefusal(parsedBody.body as Record<string, unknown>, PUT_TYPE_BODY_KEYS, {
      route: isTypesSpace ? "PUT /api/types/:name" : "PUT /api/tags/:name",
      aliases: BODY_ALIASES_PUT_TYPE,
    });
    if (unknownPutKey) return unknownPutKey;
    const body = parsedBody.body as {
      description?: string | null;
      fields?: Record<string, unknown> | null;
      relationships?: Record<string, unknown> | null;
      parent_names?: unknown;
      hidden?: unknown;
      max_versions?: number | null;
      replace_fields?: unknown;
    };
    if (!isTypesSpace) {
      if (isBuiltinTypeName(putTagName)) {
        const err = new BuiltinTypeLockedError(putTagName);
        return json({ error: "Forbidden", error_type: err.error_type, message: err.message }, 403);
      }
      if (body.fields !== undefined || body.parent_names !== undefined || body.relationships !== undefined || body.max_versions !== undefined) {
        return json(
          {
            error: `Plain tags take only a description; define fields, parents, relationships or max_versions on a type via PUT /api/types/${encodeURIComponent(putTagName)}.`,
            error_type: "use_types_endpoint",
            field: body.fields !== undefined ? "fields" : body.parent_names !== undefined ? "parent_names" : body.relationships !== undefined ? "relationships" : "max_versions",
            hint: `use PUT /api/types/${encodeURIComponent(putTagName)}`,
          },
          422,
        );
      }
      if (tagSchemaOps.getTypeRecord(store.db, putTagName)) {
        return json(
          {
            error: `"${putTagName}" is a type, not a plain tag. Update it via PUT /api/types/${encodeURIComponent(putTagName)}.`,
            error_type: "use_types_endpoint",
            field: "tag",
            hint: `use PUT /api/types/${encodeURIComponent(putTagName)}`,
          },
          422,
        );
      }
      try {
        const plain = tagSchemaOps.upsertPlainTag(store.db, putTagName, {
          ...(body.description !== undefined ? { description: body.description } : {}),
        });
        return json(plain);
      } catch (err) {
        const r = conflictResponse(err);
        if (r) return r;
        throw err;
      }
    }
    // R4-P2-05/06: `fields` is a map from field name to its declaration, or null to clear. Anything else (a string, a
    // list, a number) was spread into the type as {"0":"n","1":"o",...} with a 200.
    const isMap = (v: unknown) => !!v && typeof v === "object" && !Array.isArray(v);
    const badField = isMap(body.fields) ? Object.keys(body.fields!).find((k) => !isMap(body.fields![k])) : undefined;
    if ((body.fields !== undefined && body.fields !== null && !isMap(body.fields)) || badField !== undefined) {
      return json(
        {
          error: badField !== undefined
            ? `fields.${badField} must be an object declaring the field (e.g. {"type": "string"})`
            : "fields must be an object mapping each field name to its declaration, or null to clear",
          error_type: "invalid_request",
          field: "fields",
          hint: 'pass e.g. {"fields": {"status": {"type": "string"}}}',
        },
        400,
      );
    }
    // T-797 H1: a key no field takes (`values`, `target`, `multiple`) was stored and ignored, so `strict` enforced
    // nothing; refused here, before the write-tier judgement, so it never reads as needing admin.
    if (isMap(body.fields)) {
      const unknownKey = tagSchemaOps.findUnknownFieldSpecKey(
        body.fields as Record<string, unknown>,
        ((await store.getTagSchema(putTagName))?.fields ?? null) as Record<string, unknown> | null,
      );
      if (unknownKey) {
        const words = tagSchemaOps.unknownFieldSpecKeyMessage(unknownKey);
        return json(
          {
            error: "unknown_parameter",
            error_type: "unknown_parameter",
            field: `fields.${unknownKey.field}.${unknownKey.key}`,
            message: words.message,
            hint: words.hint,
            ...(unknownKey.did_you_mean ? { did_you_mean: unknownKey.did_you_mean } : {}),
          },
          400,
        );
      }
    }
    // `?if_exists=error`: make the type, or change nothing (409). Looked at here, before a type someone else just made is
    // judged as a change to it, and again in the write's own transaction (store.upsertTagRecord).
    const ifExists = url.searchParams.get("if_exists");
    if (ifExists !== null && ifExists !== "error" && ifExists !== "update") {
      return json(
        {
          error: `if_exists takes error or update on a type; got ${JSON.stringify(ifExists)}. Nothing was written.`,
          error_type: "invalid_request",
          field: "if_exists",
          hint: "if_exists: update (the default: change the type that is there) or error (409 when the name is taken)",
        },
        400,
      );
    }
    const onlyNew = ifExists === "error";
    // `?if_field_exists=error`: add these fields to a type that is there, or change nothing. Looked at twice, as above.
    const ifFieldExists = url.searchParams.get("if_field_exists");
    if (ifFieldExists !== null && ifFieldExists !== "error" && ifFieldExists !== "update") {
      return json(
        {
          error: `if_field_exists takes error or update; got ${JSON.stringify(ifFieldExists)}. Nothing was written.`,
          error_type: "invalid_request",
          field: "if_field_exists",
          hint: "if_field_exists: update (the default: change a field that is there) or error (409 when the type has one of these fields, 404 when there is no such type)",
        },
        400,
      );
    }
    const beside = Object.keys(body).find((k) => k !== "fields");
    if (ifFieldExists === "error" && (!body.fields || beside)) {
      return json(
        {
          error: `if_field_exists=error only adds fields: send \`fields\`${beside ? `, without \`${beside}\`` : ""}. Nothing was written.`,
          error_type: "invalid_request",
          field: beside ?? "fields",
          hint: 'pass only {"fields": {"<field>": {"type": "string"}}}',
        },
        400,
      );
    }
    const newFields = ifFieldExists === "error" ? Object.keys(body.fields ?? {}) : undefined;
    try {
      if (onlyNew) tagSchemaOps.assertNameFree(store.db, putTagName);
      if (newFields) assertFieldsNew(store.db, putTagName, newFields);
    } catch (err) {
      if (err instanceof TypeConditionError) return typeConditionResponse(err);
      throw err;
    }
    const replaceFields = body.replace_fields === true;
    // T-476 (docs/contracts/write-defines-types.md): a type defined here records who defined it, as on MCP. A write
    // credential without admin reaches this only on `/api/types/:name` (routing.ts), and may make only what write may:
    // a new type, or new fields on a type it made. `/api/tags/:name` stays admin (Prism's compat suite pins it).
    const typeWriter = { by: writeCtx.actor, via: writeCtx.via, member: writeCtx.member === true };
    if (writeCtx.typeWriteOnly) {
      const change: TypeChange = {};
      for (const k of ["description", "fields", "relationships", "parent_names", "max_versions", "kind", "replace_fields"] as const) {
        if ((body as Record<string, unknown>)[k] !== undefined) change[k] = (body as Record<string, unknown>)[k];
      }
      const problem = writeTypeProblem(store.db, putTagName, change, typeWriter, tagScope.allowed !== null);
      if (problem) return typeWriteRefusal(problem);
    }
    const badCap = tagSchemaOps.maxVersionsProblem(putTagName, body.max_versions);
    if (badCap) return json({ error: badCap.message, ...badCap }, 400);
    const typeWasUndefined = typeIsUndefined(store.db, putTagName);

    // Validate the relationships payload up front so a bad payload returns
    // 400, not a thrown 500. `relationships` is an opaque vocabulary map
    // (relationship-name → arbitrary JSON the app interprets); we only check
    // that it's a JSON object (a map), then persist verbatim.
    let relationshipsPatch:
      | tagSchemaOps.TagRelationshipMap
      | null
      | undefined;
    if (body.relationships === null) {
      relationshipsPatch = null;
    } else if (body.relationships !== undefined) {
      try {
        relationshipsPatch = tagSchemaOps.validateRelationships(body.relationships);
      } catch (err) {
        return json(
          { error: (err as Error).message, error_type: "invalid_relationships" },
          400,
        );
      }
    }

    let parentNamesPatch: string[] | null | undefined;
    if (body.parent_names === null) {
      parentNamesPatch = null;
    } else if (body.parent_names !== undefined) {
      if (!Array.isArray(body.parent_names)) {
        return json(
          {
            error: "parent_names must be an array of tag names",
            error_type: "invalid_parent_names",
            field: "parent_names",
            hint: "pass an array of tag name strings, or null to clear",
          },
          400,
        );
      }
      const cleaned = (body.parent_names as unknown[]).filter(
        (p): p is string => typeof p === "string" && p.length > 0,
      );
      parentNamesPatch = cleaned.length > 0 ? cleaned : null;
    }
    if (parentNamesPatch !== undefined) {
      // Scope gap 6: a tag-scoped admin may put its tag only under tags it can
      // see (else it could pour its notes into another key's reach), and a
      // re-parent that changes what a key, private_tags or the published tag
      // reaches needs `?force=true`.
      const parents = (parentNamesPatch ?? []).map(stripTagHash);
      if (tagScope.raw !== null && parents.some((p) => !tagVisibleInScope(p, tagScope.allowed, tagScope.raw))) {
        return tagScopeForbidden(tagScope.raw);
      }
      if (parentsChange(store, putTagName, parents)) {
        const reparentRefusal = await tagChangeGuard(store, host, url, { kind: "reparent", tag: putTagName, parents }, tagScope, writeCtx.typeWriteOnly === true);
        if (reparentRefusal) return reparentRefusal;
      }
    }

    // Field merge mirrors MCP update-tag — preserves prior keys when the
    // payload only declares new ones. UNLESS `replace_fields: true`, in which
    // case `fields` is the full intended map and absent keys are dropped (the
    // Schema editor's full-replacement save — vault#283; without this a
    // removed field row is silently resurrected by the merge).
    let fieldsPatch:
      | Record<string, tagSchemaOps.TagFieldSchema>
      | null
      | undefined;
    if (body.fields === null) {
      fieldsPatch = null;
    } else if (body.fields !== undefined) {
      if (replaceFields) {
        const full = body.fields as Record<string, tagSchemaOps.TagFieldSchema>;
        fieldsPatch = Object.keys(full).length > 0 ? full : null;
      } else {
        const existing = await store.getTagSchema(putTagName);
        const merged: Record<string, tagSchemaOps.TagFieldSchema> = {
          ...(existing?.fields ?? {}),
          ...(body.fields as Record<string, tagSchemaOps.TagFieldSchema>),
        };
        fieldsPatch = Object.keys(merged).length > 0 ? merged : null;
      }
    }

    // Cross-tag field validation (vault#553/#554) — validate the fields THIS
    // call is declaring (`body.fields`, not the merged `fieldsPatch`) against
    // every other tag's schema BEFORE any write. Mirrors the MCP update-tag
    // tool's cross-tag checks so REST and MCP report identically for this
    // class: EVERY conflicting field in one response (not just the first),
    // and the message states explicitly that no changes were applied —
    // nothing is persisted before this check runs. Two case families are
    // deliberately EXCLUDED and keep their pre-existing `IndexedFieldError`
    // → 400 `invalid_indexed_field` path below (unchanged status/error_type):
    // the own-field checks (unsupported type, invalid name — vault#478) AND
    // both-indexed cross-tag type conflicts (already 400 on main via
    // `declareField`'s cross-declarer sqlite-type check; the wire-contract
    // floor forbids flipping that to 422). What this pre-check newly rejects
    // — silent 200s on main — is non-indexed type conflicts and indexed-flag
    // conflicts. See `collectCrossTagFieldViolations`'s doc comment.
    if (body.fields && typeof body.fields === "object" && !Array.isArray(body.fields)) {
      const incomingFields = body.fields as Record<string, tagSchemaOps.TagFieldSchema>;
      // vault#555 fix 5 — fold the own-field `default`/`type` checks into
      // the SAME bundled report as the cross-tag ones. Before this, a bad
      // `default` (and, since fix 4 added the check, an unrecognized
      // `type`) went through `store.upsertTagRecord`'s fail-fast pre-
      // validate below INSTEAD — a single-violation 400 that silently never
      // mentioned any OTHER bad field in the same call. `unsupported_
      // indexed_type`/`invalid_field_name` deliberately stay OUT of this
      // bundle — REST's established single-violation `400
      // invalid_indexed_field` contract for those two is unchanged
      // (vault#478; see `collectCrossTagFieldViolations`'s doc comment).
      const fieldViolations = (isBuiltinTypeName(putTagName)
        ? []
        : tagSchemaOps.collectCrossTagFieldViolations(store.db, putTagName, incomingFields)
      ).concat(tagSchemaOps.collectOwnFieldDefaultAndTypeViolations(incomingFields));
      if (fieldViolations.length > 0) {
        // Tag-scope scrub (vault#554 auth-and-scope fold): the write is
        // still rejected, but a violation whose conflicting declarer is
        // outside a scoped caller's allowlist must not name that tag or
        // reveal its schema. No-op for unscoped callers (allowed === null).
        const violations = scrubTagFieldViolationsByScope(fieldViolations, tagScope.allowed);
        return json(
          {
            error: "tag_field_conflict",
            error_type: "tag_field_conflict",
            tag: putTagName,
            violations,
            message: `${violations.length} field violation(s) for type "${putTagName}" — no changes were applied.`,
          },
          422,
        );
      }
    }

    // 0.9.2 safe schema change: a retype that would strand records (their
    // value fails the new spec strictly, so their next edit would be refused)
    // is refused before anything is written, with the count and how to
    // migrate the values first. Same validator as writes (conformance.ts).
    if (fieldsPatch !== undefined) {
      const conflicts = findRetypeConflicts(store.db, putTagName, fieldsPatch);
      if (conflicts.length > 0) return retypeConflictResponse(putTagName, conflicts, tagScope.allowed !== null);
    }

    // A bad indexed-field name (or an unindexable type, or a cross-tag type
    // mismatch) is a CLIENT error — return 400, not the catch-all 500. The
    // store pre-validates and is transactional, so the schema is left
    // unchanged on failure (no orphan/lying index). vault#478.
    // 0.9.2: a new type or field one letter from an existing one is made as written, with a warning.
    const near = nearSchemaWarnings(
      store.db,
      putTagName,
      body.fields && typeof body.fields === "object" && !Array.isArray(body.fields) ? (body.fields as Record<string, unknown>) : null,
      tagScope.allowed ? (t) => tagScope.allowed!.has(t) : undefined,
    );
    // T-476: a parent that is a skill type would turn this type's records into skills (core skills.ts).
    const parentRelabel = skillRelabel.refusal(() => skillRelabel.parents(store.db, putTagName, parentNamesPatch));
    if (parentRelabel) return json(parentRelabel, 409);
    let result;
    try {
      result = await store.upsertTagRecord(putTagName, {
        ...(body.description !== undefined ? { description: body.description } : {}),
        ...(fieldsPatch !== undefined ? { fields: fieldsPatch } : {}),
        ...(relationshipsPatch !== undefined ? { relationships: relationshipsPatch } : {}),
        ...(parentNamesPatch !== undefined ? { parent_names: parentNamesPatch } : {}),
        ...((body as { kind?: "type" | "tag" }).kind !== undefined
          ? { kind: (body as { kind?: "type" | "tag" }).kind }
          : isTypesSpace ? { kind: "type" as const } : {}),
        ...(typeof body.hidden === "boolean" ? { hidden: body.hidden } : {}),
        ...(body.max_versions !== undefined ? { max_versions: body.max_versions } : {}),
      }, { onlyNew, newFields });
      // The counts take in records a tag-scoped key can't see.
      if (tagScope.allowed) delete result.over_limit;
      stampTypeCreator(store.db, putTagName, typeWriter, typeWasUndefined);
    } catch (err) {
      if (err instanceof TypeConditionError) return typeConditionResponse(err);
      const locked = conflictResponse(err);
      if (locked) return locked;
      // A name the type space refuses (core tag-kind.ts kindError): `reserved_namespace` (a `parachute/…` name that is
      // no built-in) and `old_platform_name` were a 500 here (App #376); they are the caller's to fix, so 422.
      const kindType = (err as { error_type?: string })?.error_type;
      if (kindType === "tag_kind" || kindType === "reserved_namespace" || kindType === "old_platform_name") {
        return json(
          { error: (err as Error).message, error_type: kindType, field: (err as { field?: string }).field, ...((err as { hint?: string }).hint ? { hint: (err as { hint?: string }).hint } : {}) },
          422,
        );
      }
      if (err instanceof IndexedFieldError) {
        // Tag-scope scrub (vault#554 fold): declareField's cross-declarer
        // type-conflict message names the other declarer tag(s) + their
        // sqlite type — generalize when any declarer is outside a scoped
        // caller's allowlist. No-op for unscoped callers and for the solo
        // own-field errors (no declarer_tags). Status/error_type unchanged.
        const scrubbed = scrubIndexedFieldConflictError(err, tagScope.allowed);
        if (scrubbed instanceof IndexedFieldLimitError) {
          // 0.9.2 ceiling: the vault's state refuses it, not the request's
          // shape, so 409; `unused` is what to prune first.
          return json(
            { error: scrubbed.message, error_type: scrubbed.error_type, field: scrubbed.field, fields: scrubbed.fields, limit: scrubbed.limit, got: scrubbed.got, unused: scrubbed.unused },
            409,
          );
        }
        return json(
          { error: scrubbed.message, error_type: "invalid_indexed_field" },
          400,
        );
      }
      if (err instanceof InvalidFieldDefaultError) {
        // vault#553 Decision B — a declared `default` doesn't conform to its
        // own field's type/enum. Own-field error (no cross-tag data), so no
        // scrub needed. DEFENSE-IN-DEPTH ONLY as of vault#555 fix 5 — the
        // pre-check above (`collectOwnFieldDefaultAndTypeViolations`) now
        // catches every `invalid_default` BEFORE reaching `store.upsertTagRecord`
        // and reports it bundled via `tag_field_conflict` 422 instead; this
        // branch only fires for a caller that somehow bypasses that pre-check.
        return json(
          { error: err.message, error_type: "invalid_field_default", field: err.field },
          400,
        );
      }
      if (err instanceof InvalidFieldTypeError) {
        // vault#555 fix 4 — a declared `type` isn't one of the six
        // recognized values. Same defense-in-depth posture as
        // InvalidFieldDefaultError above — the pre-check catches this in
        // the normal path and reports it bundled instead.
        return json(
          { error: err.message, error_type: "invalid_field_type", field: err.field, type: err.type, valid_types: err.valid_types },
          400,
        );
      }
      if (err instanceof ParentCycleError) {
        // vault#552: parent_names would close a cycle. Nothing was
        // persisted. Scope-scrub the cycle path for a tag-scoped caller —
        // the write stays rejected either way. `error` is a SHORT code and
        // `message` the human sentence — the same split every sibling 409 in
        // this file uses (target_exists, tag_in_use_by_tokens,
        // tag_referenced_as_parent). parachute-surface's shared VaultClient
        // 409 handler reads `body.message` (falling back to a hardcoded
        // "Note was edited elsewhere"), so the message key is load-bearing:
        // without it the Tags parent_names editor would show the wrong
        // conflict text.
        const scrubbed = scrubParentCycleError(err, tagScope.allowed);
        return json(
          {
            error: "ParentCycle",
            error_type: "parent_cycle",
            tag: scrubbed.tag,
            cycle: scrubbed.cycle,
            message: scrubbed.message,
          },
          409,
        );
      }
      throw err;
    }
    return json(near.length > 0 && result && typeof result === "object" ? { ...result, warnings: near } : result);
  }

  // DELETE /tags/:name — delete tag + identity row + remove from all notes
  if (req.method === "DELETE") {
    if (writeCtx.typeWriteOnly) {
      const typeWriter = { by: writeCtx.actor, via: writeCtx.via, member: writeCtx.member === true };
      const problem = writeDeleteProblem(store.db, tagName, typeWriter, tagScope.allowed !== null);
      if (problem) return typeWriteRefusal(problem);
    }
    if (tagScope.allowed && !tagScope.allowed.has(tagName)) {
      return tagScopeForbidden(tagScope.raw ?? []);
    }
    // Tag-scoped tokens reference root tags by name; deleting a referenced
    // tag would silently orphan the token's allowlist. Fail closed (409)
    // and name the offending tokens so the operator can revoke or re-mint
    // before retrying. docs/contracts/tag-scoped-tokens.md §Dependencies.
    if (host.findTokensReferencingTag) {
      const referenced_by = await host.findTokensReferencingTag(tagName);
      if (referenced_by.length > 0) {
        return json(
          {
            error: "TagInUseByTokens",
            error_type: "tag_in_use_by_tokens",
            message: `Tag "${tagName}" is referenced by ${referenced_by.length} tag-scoped token(s); revoke or re-mint them before deleting.`,
            tag: tagName,
            referenced_by,
          },
          409,
        );
      }
    }
    // `?cascade=true` / `?detach=true` (synonyms — see DeleteTagOpts):
    // required to delete a tag another tag's parent_names still references
    // (vault#552). Query params, not a DELETE body, so the flag is visible
    // in access logs and works with any HTTP client without body support.
    // Scope gap 6: deleting a name a key, private_tags or the published tag uses.
    if (!isTypesSpace && tagSchemaOps.getTypeRecord(store.db, tagName)) {
      if (isBuiltinTypeName(tagName)) {
        const err = new BuiltinTypeLockedError(tagName);
        return json({ error: "Forbidden", error_type: err.error_type, message: err.message }, 403);
      }
      return json(
        {
          error: `"${tagName}" is a type, not a plain tag. Delete it via DELETE /api/types/${encodeURIComponent(tagName)}.`,
          error_type: "use_types_endpoint",
          field: "tag",
          hint: `use DELETE /api/types/${encodeURIComponent(tagName)}`,
        },
        422,
      );
    }
    const deleteRefusal = await tagChangeGuard(store, host, url, { kind: "delete", tag: tagName }, tagScope, writeCtx.typeWriteOnly === true);
    if (deleteRefusal) return deleteRefusal;
    const cascade = parseBool(parseQuery(url, "cascade"), false);
    const detach = parseBool(parseQuery(url, "detach"), false);
    let result;
    try {
      result = isTypesSpace
        ? await store.deleteTag(tagName, { cascade, detach })
        : await store.deletePlainTag(tagName);
    } catch (err) {
      const locked = conflictResponse(err);
      if (locked) return locked;
      throw err;
    }
    if ("error" in result) {
      // Referential-integrity refusal (vault#552). Scope-scrub the
      // referencing tag names for a tag-scoped caller — the delete is
      // still refused (integrity is scope-independent), but an
      // out-of-scope referrer's name must not leak. Same posture as
      // `tag_field_conflict`'s scrub.
      const referencing_tags = scrubReferencingTagsByScope(result.referencing_tags, tagScope.allowed);
      return json(
        {
          error: "TagReferencedAsParent",
          error_type: "tag_referenced_as_parent",
          tag: tagName,
          referencing_tags,
          message: `Tag "${tagName}" is referenced by ${referencing_tags.length} other tag(s)' parent_names; pass ?cascade=true or ?detach=true to also remove the reference, or update the referencing tag(s) first.`,
          hint: "pass ?cascade=true or ?detach=true, or fix the referencing tag(s)' parent_names first",
        },
        409,
      );
    }
    return json(result);
  }

  return json({ error: "Method not allowed", error_type: "method_not_allowed" }, 405);
}
