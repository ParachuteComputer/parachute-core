/**
 * The 0.9 tool surface, built from the engine's tools (T-318 §4, T-407): the
 * record tools, the eleven tools, the old note tools as working aliases, the
 * tools/list order, `vault-info {help}` and vault-info in record words, and
 * unknown-parameter teaching. One copy for every door (T-456 cloud parity,
 * audit L1-01): a box builds it in packages/vault/src/mcp-tools.ts and the
 * cloud door in parachute-cloud's vault worker, both through
 * {@link shapeRecordSurface}, so an agent sees the same tools/list, the same
 * words and the same refusals on each.
 *
 * What stays with the door is passed in, never imported: whether the caller
 * holds a verb on this vault, where a name's use is counted, where an unknown
 * parameter is counted, which tag names a tag-scoped caller can see, and any
 * tool the door adds itself (a box's `manage-token`).
 *
 * Build it after every scope guard and wrapper is on the engine's tools, so a
 * new name can never do more than the old one did.
 */
import { mergeRelationships } from "./link-writes.js";
import { isReservedRelationship } from "./links.js";
import type { Database } from "bun:sqlite";
import type { McpToolDef } from "./mcp.js";
import { MCP_TOOL_REFERENCE, acceptedParams } from "./mcp-manifest.js";
import { addRecordTools, NOTE_TOOL_NAMES, RECORD_TOOL_NAMES, recordParamNames, recordSchema, recordWords } from "./mcp-records.js";
import {
  FOLD_ONLY,
  NEW_TOOLS,
  REFUSES_UNKNOWN_PARAMS,
  SHORT_TOOLS,
  TOOL_ALIASES,
  TOOL_ORDER,
  aliasDescription,
  nestedParamProblem,
  unknownParams,
  type ParamProblem,
} from "./mcp-short.js";
import { attachNameWarnings, resolveTypesInTags } from "./tag-kind.js";
import { stripTagHash } from "./tag-hierarchy.js";
import {
  MEMBER_HINT,
  MEMBER_MAY,
  stampTypeCreator,
  typeIsUndefined,
  writeDeleteProblem,
  writeMergeProblem,
  writeMigrateProblem,
  writeRenameProblem,
  writeTypeProblem,
  WRITE_MAY,
  type TypeRefusal,
  type TypeWriter,
} from "./type-write.js";
import { capVaultInfoTags } from "./vault-projection.js";
import { nameWriters } from "./key-names.js";
import { MIGRATE_AS_WRITE } from "./migrate-tag-field.js";
import { tagScopeCovers } from "./mcp-scope.js";
import { buildDocsTool, DOCS_DESCRIPTION, DOCS_INPUT_SCHEMA, type DocsToolOpts } from "./docs-tool.js";

export type Verb = "read" | "write" | "admin";

/** A tool a door adds that the engine has no reference for (a box's `manage-token`): what `help` and the parameter
 *  check read for it. */
export interface DoorToolReference {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface RecordSurfaceOpts {
  /** The vault's database: the record door's type-in-tags check reads it. */
  db: Database;
  vaultName: string;
  /** Does this caller hold `verb` on this vault? Omitted: the caller's scopes were settled outside (a box's local
   *  stdio), so nothing is narrowed. */
  hasVerb?: (verb: Verb) => boolean;
  /** Count one use of a name: a tool (`create-record`), or a tool and parameter (`attachment-url note`). `old`: a
   *  name 1.0 removes; `new`: its replacement. Names only, never a value. */
  onUse?: (name: string, kind: "old" | "new") => void;
  /** Count one unknown parameter, by tool and parameter name (caller-chosen text: the door bounds it). */
  onUnknownParam?: (tool: string, field: string, refused: boolean) => void;
  /** A tag-scoped caller's view: does it see this tag name? Omitted: every name, so a door with tag-scoped keys MUST
   *  pass it, or the type-in-tags refusal tells a scoped caller the kind of a tag it can't see. */
  tagVisible?: () => Promise<(name: string) => boolean>;
  /** The caller sees part of the vault (a tag-scoped or skills-pinned key): vault-wide link changes are refused. */
  narrow?: boolean;
  /** References for tools the door adds itself (`manage-token`, `manage-keys`). */
  doorTool?: (name: string) => DoorToolReference | undefined;
  /** The caller's write stamp (`by`, `via`), as its record writes carry it. A type it defines records it, and write
   *  access may add fields to a type whose stamp is its own (type-write.ts). Omitted: nothing is recorded. */
  writer?: TypeWriter;
  /** Where `docs` reads its pages and for which version (docs-tool.ts, T-476). Omitted or `null`: no `docs` tool (a
   *  door says where its docs are, so an operator's `off` can't be skipped by a door that forgot to pass it). */
  docs?: DocsToolOpts | null;
}

const VERB_RANK: Record<Verb, number> = { read: 0, write: 1, admin: 2 };

/**
 * Every name 1.0 removes, with what to use instead: the nine short aliases (mcp-short.ts TOOL_ALIASES) and the five
 * note-named tools (mcp-records.ts RECORD_TOOL_NAMES). One list for every door (T-700 K-8, design §8): none is listed
 * on tools/list, and each stays callable until 1.0, with its deprecation note and its use counted.
 */
export const OLD_TOOL_NAMES: Readonly<Record<string, string>> = Object.freeze({ ...TOOL_ALIASES, ...RECORD_TOOL_NAMES });

/**
 * The old names Prism's agent allowlists still name (Benjamin's prism apps/server/src/agent-profiles.ts; his compat
 * suite checks them on tools/list, contracts/harness/prism-compat.ts). Prism hands its agents the tools/list entries
 * its allowlists name, so unlisting these would take them away from its agents: they stay listed until Prism names the
 * record tools, then this set goes (T-700 K-8, design §8.4). Every other old name is unlisted.
 */
export const OLD_NAMES_PRISM_LISTS: ReadonlySet<string> = new Set([
  "query-notes", "create-note", "update-note", "delete-note", "list-tags", "find-path", "request-attachment-download",
]);

/** Who is calling, as the door settled it: what {@link listedTools} and {@link callableTool} decide by. */
export interface McpCaller {
  /** Does the caller hold `verb` on this vault? */
  hasVerb: (verb: Verb) => boolean;
  /** The key carries a tag scope (`scoped_tags`, or a grant narrowed to its types): deny by default (mcp-scope.ts). A
   *  skills pin alone is not a tag scope. */
  tagScoped: boolean;
  /** A member of a shared vault (T-476): never the vault's description. */
  member?: boolean;
}

/**
 * The tool this caller may call by `name`, or undefined (the door answers that as an unknown tool, so a tool the
 * caller can't reach and one that doesn't exist read the same). Old names count: they stay callable until 1.0. A
 * tag-scoped caller reaches only the tools mcp-scope.ts covers.
 */
export function callableTool<T extends { name: string; requiredVerb?: string }>(surface: readonly T[], caller: McpCaller, name: string): T | undefined {
  const tool = surface.find((t) => t.name === name);
  if (!tool) return undefined;
  if (!caller.hasVerb((tool.requiredVerb ?? "write") as Verb)) return undefined;
  // T-573: the vault's description is set by an unscoped admin that isn't a member.
  if (tool.name === "update-vault" && (caller.tagScoped || caller.member === true)) return undefined;
  if (caller.tagScoped && !tagScopeCovers(tool.name)) return undefined;
  return tool;
}

/**
 * What tools/list shows this caller: what it may call, less {@link OLD_TOOL_NAMES} (but for
 * {@link OLD_NAMES_PRISM_LISTS}), in the surface's order.
 */
export function listedTools<T extends { name: string; requiredVerb?: string }>(surface: readonly T[], caller: McpCaller): T[] {
  return surface.filter(
    (t) => (!Object.hasOwn(OLD_TOOL_NAMES, t.name) || OLD_NAMES_PRISM_LISTS.has(t.name)) && callableTool(surface, caller, t.name) === t,
  );
}

/**
 * The engine's tools (vault-info already given its door's projection) → the 0.9 surface, in tools/list order. Each
 * door then filters the list by the caller's verb, as before.
 */
export function shapeRecordSurface(tools: McpToolDef[], opts: RecordSurfaceOpts): McpToolDef[] {
  capVaultInfo(tools);
  nameQueryWriters(tools, opts.db);
  // The record door's `tags` hold plain labels (SPEC §2.4, T-685): reserved/built-in names are refused, while
  // user types are auto-filed into `types` with a soft `type_in_tags` warning. A name a tag-scoped session can't
  // see is left to the scope check, so its kind isn't told.
  const recordCheck = async (tool: string, call: Record<string, unknown>) => {
    if (tool !== "create-record" && tool !== "update-record") return;
    const visible = opts.tagVisible ? await opts.tagVisible() : undefined;
    const { params, warnings } = resolveTypesInTags(opts.db, call, tool === "create-record" ? "create" : "update", visible);
    return {
      params,
      after: warnings.length
        ? (out: unknown) =>
            out && typeof out === "object" && !Array.isArray(out) && "error_type" in out
              ? out
              : attachNameWarnings(out, warnings)
        : undefined,
    };
  };
  const surface = addRecordTools(applyElevenTools(tools, opts), opts.onUse, recordCheck);
  // T-476: Parachute's docs for this version, from the docs site, in place of the guides once seeded into each vault.
  if (opts.docs) surface.push(buildDocsTool(opts.docs));
  const shaped = byToolOrder(surface);
  applyVaultInfoHelp(shaped, opts);
  applyParamTeaching(shaped, opts);
  return shaped;
}

/**
 * T-709: query-notes (and query-records, which runs it) names the writers on its answer (key-names.ts nameWriters),
 * on the answer the door's own wrappers already narrowed, so a tag-scoped key learns only its own records' writers.
 */
function nameQueryWriters(tools: McpToolDef[], db: Database): void {
  const query = tools.find((t) => t.name === "query-notes");
  if (!query) return;
  const execute = query.execute;
  query.execute = async (params) => nameWriters(db, await execute(params));
}

/** vault-info's tag map capped (0.9.2), on the answer the door's own wrappers already narrowed to what the caller sees. */
function capVaultInfo(tools: McpToolDef[]): void {
  const info = tools.find((t) => t.name === "vault-info");
  if (!info) return;
  const execute = info.execute;
  info.execute = async (params) => {
    const r = await execute(params);
    return params?.help === undefined && r && typeof r === "object" && !Array.isArray(r) ? capVaultInfoTags(r as Record<string, unknown>) : r;
  };
}

/** Rewrite a folded manage-types action's schema so `tag` is presented under its 0.9 parameter name `name` (F-08). */
function manageTypesActionSchema(action: string, schema: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!schema || !NAME_ALIAS_ACTIONS.has(action) || action === "rename") return schema;
  const props = schema.properties && typeof schema.properties === "object" ? (schema.properties as Record<string, unknown>) : null;
  if (!props || !("tag" in props)) return schema;
  const nextProps: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(props)) {
    if (k === "tag") {
      const def = v && typeof v === "object" ? (v as Record<string, unknown>) : {};
      const desc = typeof def.description === "string" ? `${def.description} (alias: \`tag\`)` : "Type or tag name (alias: `tag`)";
      nextProps.name = { ...def, description: desc };
    } else {
      nextProps[k] = v;
    }
  }
  const req = Array.isArray(schema.required) ? schema.required.map((r) => (r === "tag" ? "name" : r)) : undefined;
  return { ...schema, properties: nextProps, ...(req ? { required: req } : {}) };
}

/**
 * `vault-info {help}` for a tool: its full reference (the long text and every parameter), which the short tools/list
 * descriptions point to. The new tools answer with each action's own reference. `toolNames` is what the refusal of
 * an unknown name lists.
 */
export function toolHelp(name: string, toolNames: readonly string[], doorTool?: (name: string) => DoorToolReference | undefined): Record<string, unknown> {
  const spec = NEW_TOOLS[name];
  if (spec) {
    return {
      tool: name,
      description: spec.description,
      parameters: spec.inputSchema,
      // Each action takes the parameters of the tool it replaces (in 0.9 parameter names for manage-types).
      actions: Object.fromEntries(
        Object.entries(spec.folds).map(([action, old]) => {
          const rawSchema = MCP_TOOL_REFERENCE.find((e) => e.name === old)?.inputSchema as Record<string, unknown> | undefined;
          return [action, { replaces: old, parameters: name === "manage-types" ? manageTypesActionSchema(action, rawSchema) : rawSchema }];
        }),
      ),
    };
  }
  if (name === "docs" && toolNames.includes("docs")) return { tool: name, description: DOCS_DESCRIPTION, parameters: DOCS_INPUT_SCHEMA };
  const ref = doorTool?.(name) ?? MCP_TOOL_REFERENCE.find((e) => e.name === name);
  if (!ref) {
    throw Object.assign(new Error(`No tool named "${name}". Tools: ${toolNames.join(", ")}.`), {
      error_type: "unknown_tool",
      field: "help",
      hint: "pass one of the tool names",
    });
  }
  return { tool: ref.name, description: ref.description, parameters: ref.inputSchema };
}

const MAX_TYPE_BATCH = 500;
const SINGLE_TYPE_KEYS = ["tag", "name", "description", "fields", "parent_names", "relationships", "kind", "hidden", "max_versions"] as const;
const BATCH_TYPE_ITEM_ACCEPTED = ["tag", "name", "description", "fields", "parent_names", "relationships", "kind", "hidden", "max_versions", "force"] as const;
const NAME_ALIAS_ACTIONS = new Set(["update", "promote", "delete", "migrate", "rename"]);

/** Normalize `name` as an alias for `tag` on manage-types; refuse cleanly when both are provided and differ. */
function normalizeTagAlias(obj: Record<string, unknown>, label: string): Record<string, unknown> {
  if (obj.name === undefined) return obj;
  if (typeof obj.name !== "string") {
    throw Object.assign(new Error(`${label}: \`name\` must be a string.`), {
      error_type: "invalid_query",
      field: "name",
      hint: "pass a string type or tag name",
    });
  }
  if (obj.tag !== undefined) {
    if (typeof obj.tag !== "string" || stripTagHash(obj.tag) !== stripTagHash(obj.name)) {
      throw Object.assign(
        new Error(`${label}: pass \`tag\` or \`name\`, not both with different values (\`tag\` is an alias for \`name\`).`),
        { error_type: "invalid_query", field: "name", hint: "pass tag or name, not both" },
      );
    }
    const { name: _dup, ...kept } = obj;
    return kept;
  }
  const { name: alias, ...rest } = obj;
  return { ...rest, tag: alias };
}

/**
 * T-678: the key level a refused call needs, in plain words first, then the scope (cold agents with a write key read
 * "needs the 'vault:x:admin' scope" as something to retry, or deleted and rebuilt records to get around it).
 */
function needsKey(vaultName: string, verb: Verb): string {
  const key = verb === "admin" ? "an admin key" : `a key with ${verb}`;
  return `needs ${key} (scope 'vault:${vaultName}:${verb}'), which this connection doesn't have${verb === "admin" ? ": the owner can reconnect it with admin, or make the change in their Parachute app" : ""}`;
}

function throwTypeRefusal(
  toolName: string,
  action: string,
  vaultName: string,
  verb: Verb,
  problem: TypeRefusal,
  opts: { field?: string; label?: string; index?: number } = {},
): never {
  const indexOpt = opts.index !== undefined ? { index: opts.index } : {};
  if (!problem.needsAdmin) {
    throw Object.assign(new Error(`${opts.label ?? toolName}: ${problem.message}`), {
      error_type: "invalid_query",
      field: opts.field ?? "tag",
      ...indexOpt,
    });
  }
  if (problem.member) {
    throw Object.assign(new Error(`${toolName} {action: "${action}"}: ${problem.message}`), {
      error_type: "insufficient_scope",
      hint: MEMBER_HINT,
      ...indexOpt,
    });
  }
  throw Object.assign(
    new Error(`Forbidden: ${opts.label ?? `${toolName} {action: "${action}"}`} ${needsKey(vaultName, verb)}. ${problem.message}`),
    { error_type: "insufficient_scope", ...indexOpt },
  );
}

/**
 * manage-types and attachment-url, built from the tools they fold (each action re-checks its own verb); find-path
 * folded into query-notes as `path_between`; `manage-token` relisted as `manage-keys`; the nine old names kept with
 * a one-line deprecation description and a `deprecation` field on their object results. Gone in 1.0.
 */
function applyElevenTools(tools: McpToolDef[], opts: RecordSurfaceOpts): McpToolDef[] {
  const byName = new Map(tools.map((t) => [t.name, t]));
  const out: McpToolDef[] = [];

  for (const [name, spec] of Object.entries(NEW_TOOLS)) {
    const folded = Object.values(spec.folds).map((n) => byName.get(n));
    if (folded.some((t) => !t)) continue; // e.g. no attachment tickets wired: no attachment-url
    const actions = Object.keys(spec.folds);
    out.push({
      name,
      description: spec.description,
      inputSchema: spec.inputSchema,
      // The least any action needs; each action re-checks its own verb below. manage-types: owner write may perform
      // lossless schema evolution (T-476, T-581, type-write.ts), so a write session lists it; prune and destructive
      // changes stay admin.
      requiredVerb: name === "manage-types"
        ? "write"
        : folded.map((t) => (t!.requiredVerb ?? "write") as Verb).sort((a, b) => VERB_RANK[a] - VERB_RANK[b])[0]!,
      execute: async (params) => {
        const action = (params.action ?? (name === "manage-types" ? "update" : undefined)) as string | undefined;
        const target = action ? byName.get(spec.folds[action] ?? "") : undefined;
        if (!target) {
          throw Object.assign(new Error(`${name} needs \`action\`: ${actions.join(", ")}.`), {
            error_type: "unknown_parameter",
            field: "action",
            hint: `one of ${actions.join(", ")}`,
          });
        }
        const verb = (target.requiredVerb ?? "write") as Verb;
        const { action: _drop, ...rawRest } = params;
        const rest = name === "manage-types" && NAME_ALIAS_ACTIONS.has(action!)
          ? normalizeTagAlias(rawRest, name)
          : rawRest;

        // T-655 D8: manage-types {action: "merge", kind: "relationship"} merges link relationships, vault-wide: admin
        // and unscoped only (a narrow key would move links it can't see).
        if (name === "manage-types" && action === "merge" && rest.kind === "relationship") {
          if ((opts.hasVerb && !opts.hasVerb("admin")) || opts.tagVisible !== undefined || opts.narrow) {
            throw Object.assign(
              new Error(`Forbidden: ${name} {action: "merge", kind: "relationship"} changes links across the vault: ${needsKey(opts.vaultName, "admin")}, not tag-scoped or skills-pinned.`),
              { error_type: "insufficient_scope" },
            );
          }
          const sources = Array.isArray(rest.sources) ? (rest.sources as unknown[]).filter((x): x is string => typeof x === "string" && x.trim() !== "") : [];
          const into = typeof rest.target === "string" ? rest.target.trim() : "";
          if (sources.length === 0 || !into) {
            throw Object.assign(new Error(`${name}: merging relationships needs \`sources\` (the names that go) and \`target\` (the one that stays).`), {
              error_type: "invalid_query",
              field: sources.length === 0 ? "sources" : "target",
            });
          }
          const reserved = [...sources, into].find((r) => isReservedRelationship(r));
          if (reserved !== undefined) {
            throw Object.assign(new Error(`${name}: \`wikilink\` is reserved for [[...]] links written in a record's body; it can't be merged from or into.`), {
              error_type: "invalid_query",
              field: isReservedRelationship(into) ? "target" : "sources",
            });
          }
          const merged = sources.map((from) => mergeRelationships(opts.db, from, into, rest.reverse === true));
          return { kind: "relationship", target: into, merged };
        }

        // T-581: batch form `types: [...]` on manage-types {action: "update"} (or omitted action).
        if (name === "manage-types" && action === "update" && rest.types !== undefined) {
          for (const k of SINGLE_TYPE_KEYS) {
            if (rest[k] !== undefined) {
              throw Object.assign(
                new Error(`${name}: pass \`types\` for a batch update, or top-level \`${k}\` for one type, not both.`),
                { error_type: "invalid_query", field: "types", hint: "put every type inside types: [...]" },
              );
            }
          }
          if (!Array.isArray(rest.types) || rest.types.length === 0) {
            throw Object.assign(new Error(`${name}: \`types\` must be a non-empty array of type objects.`), {
              error_type: "invalid_query",
              field: "types",
            });
          }
          if (rest.types.length > MAX_TYPE_BATCH) {
            throw Object.assign(new Error(`${name}: \`types\` batch size ${rest.types.length} exceeds limit ${MAX_TYPE_BATCH}.`), {
              code: "BATCH_TOO_LARGE",
              error_type: "batch_too_large",
              limit: MAX_TYPE_BATCH,
              got: rest.types.length,
            });
          }
          const needsWriteCheck = !!(opts.hasVerb && !opts.hasVerb(verb));
          if (needsWriteCheck && opts.writer?.member === true) {
            throw Object.assign(new Error(`${name} {action: "update"}: ${MEMBER_MAY}`), {
              error_type: "insufficient_scope",
              hint: MEMBER_HINT,
            });
          }
          if (needsWriteCheck && !opts.hasVerb!("write")) {
            throw Object.assign(
              new Error(`Forbidden: ${name} {action: "update"} ${needsKey(opts.vaultName, verb)}.`),
              { error_type: "insufficient_scope" },
            );
          }
          const isScoped = opts.tagVisible !== undefined;
          const topForce = rest.force;
          const prepared: { tagName: string; itemRest: Record<string, unknown> }[] = [];
          for (let i = 0; i < rest.types.length; i++) {
            const rawItem = rest.types[i];
            if (!rawItem || typeof rawItem !== "object" || Array.isArray(rawItem)) {
              throw Object.assign(new Error(`${name}: types[${i}] must be an object.`), {
                error_type: "invalid_query",
                field: "types",
                index: i,
              });
            }
            const itemObj = rawItem as Record<string, unknown>;
            const unknownItem = unknownParams(name, itemObj, BATCH_TYPE_ITEM_ACCEPTED, true, "update");
            if (unknownItem.length > 0) {
              const [first] = unknownItem;
              throw Object.assign(new Error(`In types[${i}]: ${first!.message}`), {
                error_type: "unknown_parameter",
                field: `types[${i}].${first!.field}`,
                hint: first!.hint,
                index: i,
              });
            }
            const itemNorm = normalizeTagAlias(itemObj, `${name} (types[${i}])`);
            if (topForce !== undefined && itemNorm.force === undefined) itemNorm.force = topForce;
            const itemTag = typeof itemNorm.tag === "string" ? stripTagHash(itemNorm.tag) : "";
            if (!itemTag) {
              throw Object.assign(new Error(`${name}: types[${i}] needs a name: \`tag\` (or \`name\`).`), {
                error_type: "invalid_query",
                field: "tag",
                index: i,
              });
            }
            if (needsWriteCheck) {
              const problem = writeTypeProblem(opts.db, itemTag, itemNorm, opts.writer ?? null, isScoped);
              if (problem) {
                throwTypeRefusal(name, "update", opts.vaultName, verb, problem, {
                  label: `${name} {action: "update"} (types[${i}] "${itemTag}")`,
                  index: i,
                });
              }
            }
            prepared.push({ tagName: itemTag, itemRest: itemNorm });
          }
          const results: unknown[] = [];
          for (const [i, { tagName, itemRest }] of prepared.entries()) {
            // Checked again as it lands: an earlier item may have changed what this one does (a parent it just defined).
            if (needsWriteCheck) {
              const problem = writeTypeProblem(opts.db, tagName, itemRest, opts.writer ?? null, isScoped);
              if (problem) {
                throwTypeRefusal(name, "update", opts.vaultName, verb, problem, {
                  label: `${name} {action: "update"} (types[${i}] "${tagName}"; ${i} before it landed)`,
                  index: i,
                });
              }
            }
            const wasUndefined = typeIsUndefined(opts.db, tagName);
            const execRest = itemRest.kind === undefined ? { ...itemRest, kind: "type" } : itemRest;
            const r = await target.execute(execRest);
            stampTypeCreator(opts.db, tagName, opts.writer ?? null, wasUndefined);
            results.push(r);
          }
          return { updated: results.length, types: results };
        }

        const typeName = name === "manage-types" && action === "update" && typeof rest.tag === "string" ? stripTagHash(rest.tag) : null;
        if (opts.hasVerb && !opts.hasVerb(verb)) {
          // A member (T-476): the vault's shape is its owner's, and no level a member can be given changes that.
          if (opts.writer?.member === true && name === "manage-types") {
            throw Object.assign(new Error(`${name} {action: "${action}"}: ${MEMBER_MAY}`), { error_type: "insufficient_scope", hint: MEMBER_HINT });
          }
          const isScoped = opts.tagVisible !== undefined;
          const canWrite = name === "manage-types" && verb === "admin" && opts.hasVerb("write");
          if (canWrite && action === "update") {
            // Owner write may perform lossless schema evolution (docs/contracts/write-defines-types.md).
            const writeMay = typeName !== null && verb === "admin" && opts.hasVerb("write");
            if (!writeMay) {
              throw Object.assign(new Error(`${name}: A type needs a name: \`tag\` (or \`name\`).`), { error_type: "invalid_query", field: "tag" });
            }
            const problem = writeMay ? writeTypeProblem(opts.db, typeName, rest, opts.writer ?? null, opts.tagVisible !== undefined) : null;
            if (problem) throwTypeRefusal(name, action, opts.vaultName, verb, problem);
          } else if (canWrite && action === "rename") {
            const oldName = rest.old_name ?? rest.from ?? rest.tag;
            const newName = rest.new_name ?? rest.to;
            const problem = writeRenameProblem(opts.db, oldName, newName, opts.writer ?? null, isScoped);
            if (problem) throwTypeRefusal(name, action, opts.vaultName, verb, problem, { field: "old_name" });
          } else if (canWrite && action === "merge") {
            const problem = writeMergeProblem(opts.db, rest.sources, rest.target, opts.writer ?? null, isScoped);
            if (problem) throwTypeRefusal(name, action, opts.vaultName, verb, problem, { field: "sources" });
          } else if (canWrite && action === "delete") {
            const problem = writeDeleteProblem(opts.db, rest.tag, opts.writer ?? null, isScoped);
            if (problem) throwTypeRefusal(name, action, opts.vaultName, verb, problem, { field: "tag" });
          } else if (canWrite && action === "promote") {
            // Schema 34 (T-643 §2.2): owner write may promote a plain tag to a type (not a member, not scoped).
            if (isScoped) {
              throw Object.assign(
                new Error(`Forbidden: ${name} {action: "promote"} is vault-wide and cannot be called by a tag-scoped key.`),
                { error_type: "insufficient_scope" },
              );
            }
          } else if (canWrite && action === "migrate") {
            const problem = writeMigrateProblem(opts.db, rest.tag, rest, opts.writer ?? null, isScoped);
            if (problem) throwTypeRefusal(name, action, opts.vaultName, verb, problem, { field: "tag" });
            (rest as Record<PropertyKey, unknown>)[MIGRATE_AS_WRITE] = true;
          } else {
            const why = name === "manage-types" && opts.hasVerb("write") ? ` ${WRITE_MAY}` : "";
            // A refusal the person can fix (T-476: the needs-admin page and their step ride on it), never a crash.
            throw Object.assign(new Error(`Forbidden: ${name} {action: "${action}"} ${needsKey(opts.vaultName, verb)}.${why}`), {
              error_type: "insufficient_scope",
            });
          }
        }
        if (typeName !== null) {
          const wasUndefined = typeIsUndefined(opts.db, typeName);
          const execRest = rest.kind === undefined ? { ...rest, kind: "type" } : rest;
          const result = await target.execute(execRest);
          stampTypeCreator(opts.db, typeName, opts.writer ?? null, wasUndefined);
          return result;
        }
        // T-407: attachment-url names the record it uploads to `record`; `note` stays as its old name through 0.9.
        if (name === "attachment-url" && rest.record !== undefined) {
          if (rest.note !== undefined) {
            throw Object.assign(new Error("attachment-url: pass `record` or `note`, not both (`note` is its old name)."), {
              error_type: "invalid_query",
              field: "record",
              hint: "use record",
            });
          }
          const { record, ...others } = rest;
          return target.execute({ ...others, note: record });
        }
        if (name === "attachment-url" && rest.note !== undefined) opts.onUse?.("attachment-url note", "old");
        return target.execute(rest);
      },
    });
  }

  const token = byName.get("manage-token");
  if (token) {
    out.push({ ...token, name: "manage-keys" });
  }

  const query = byName.get("query-notes");
  const findPath = byName.get("find-path");
  if (query && findPath) {
    const execute = query.execute;
    query.execute = async (params) => {
      if (params.path_between === undefined) return execute(params);
      const pb = params.path_between as Record<string, unknown> | null;
      if (!pb || typeof pb !== "object" || Array.isArray(pb)) {
        throw Object.assign(new Error("path_between takes {source, target, max_depth?}."), { error_type: "invalid_query", field: "path_between" });
      }
      return findPath.execute(pb);
    };
  }

  for (const t of tools) {
    if (FOLD_ONLY.has(t.name)) continue;
    if (!(t.name in TOOL_ALIASES)) {
      out.push(t);
      continue;
    }
    const execute = t.execute;
    const use = TOOL_ALIASES[t.name]!;
    out.push({
      ...t,
      description: aliasDescription(t.name),
      execute: async (params) => {
        opts.onUse?.(t.name, "old");
        const result = await execute(params);
        if (result && typeof result === "object" && !Array.isArray(result)) {
          return { ...(result as Record<string, unknown>), deprecation: { tool: t.name, use, removed_in: "1.0" } };
        }
        return result;
      },
    });
  }

  return byToolOrder(out);
}

/** tools/list's order: TOOL_ORDER, then anything it doesn't name. */
export function byToolOrder<T extends { name: string }>(tools: T[]): T[] {
  const rank = (n: string) => {
    const i = TOOL_ORDER.indexOf(n);
    return i === -1 ? TOOL_ORDER.length : i;
  };
  return tools.sort((a, b) => rank(a.name) - rank(b.name));
}

/**
 * vault-info's `help` (any listed tool's full reference), and vault-info on the record surface (T-407): `help` for a
 * record tool answers with its note tool's full reference in record words, and the query hints name the record
 * tools. Everything else vault-info returns keeps its shape.
 */
/**
 * `vault-info` only reads (T-573): a call that still passes `description` (0.9.0 set it that way) is refused, pointing
 * at `update-vault`, rather than having the param ignored as unknown.
 */
export function vaultInfoDescriptionRefusal(): Error {
  return Object.assign(
    new Error("vault-info only reads and takes no `description`. An admin connection sets it with `update-vault`; the person can set it in the Parachute app."),
    { error_type: "invalid_query", field: "description", hint: "update-vault (admin), or the Parachute app" },
  );
}

function applyVaultInfoHelp(tools: McpToolDef[], opts: RecordSurfaceOpts): void {
  const info = tools.find((t) => t.name === "vault-info");
  if (!info) return;
  const execute = info.execute;
  const names = tools.map((t) => t.name);
  const reference = (name: string) => toolHelp(name, names, opts.doorTool);
  info.execute = async (params) => {
    if (params?.description !== undefined) throw vaultInfoDescriptionRefusal();
    const help = params?.help;
    if (help !== undefined) {
      const name = String(help);
      const noteTool = NOTE_TOOL_NAMES[name];
      if (noteTool) {
        const r = reference(noteTool) as { description?: string; parameters?: Record<string, unknown> };
        return { tool: name, description: recordWords(r.description ?? ""), parameters: recordSchema(noteTool, r.parameters ?? {}) };
      }
      const r = reference(name);
      if (RECORD_TOOL_NAMES[name]) return { ...r, deprecation: { tool: name, use: RECORD_TOOL_NAMES[name], removed_in: "1.0" } };
      return r;
    }
    const r = await execute(params);
    if (r && typeof r === "object" && Array.isArray((r as { query_hints?: unknown }).query_hints)) {
      const o = r as { query_hints: unknown[] };
      return { ...o, query_hints: o.query_hints.map((h) => (typeof h === "string" ? recordWords(h) : h)) };
    }
    return r;
  };
}

/** manage-types actions that act on a type or a tag alike: `kind` beside them is taken and ignored. */
const KIND_IGNORED: ReadonlySet<string> = new Set(["merge", "rename", "delete"]);

/** Every parameter a core tool takes: its full reference schema and the short schema it advertises. */
function takes(name: string): string[] {
  return [...new Set([...(acceptedParams(name) ?? []), ...Object.keys((SHORT_TOOLS[name]?.inputSchema as { properties?: object })?.properties ?? {})])];
}

/**
 * Parameters a tool doesn't know. On the tools 0.9 adds (REFUSES_UNKNOWN_PARAMS: the record tools, manage-types,
 * attachment-url, manage-keys) the call is refused before it runs, with each name's fix (audit L7-12, SPEC v2 §4.3).
 * On every name a 0.8 client can call (T-318 §4, and the 10-30 decision "nothing removed before 1.0") the call runs
 * with them ignored, as on 0.8, so no client that worked on 0.8 breaks. Unlike 0.8 the answer says so:
 *   - an object answer gets a `warnings` entry per name, `{code: "unknown_parameter", message, field, hint}`;
 *   - an array answer keeps its shape, so the door's count is its only trace;
 *   - a call that fails anyway names the fix in its error;
 *   - every name is counted through `onUnknownParam` (tool and parameter name, never the value).
 * `manage-types` and `attachment-url` check against the action called: a parameter only another action takes is
 * refused by this one, with its name. With no valid action (attachment-url has no default) the call is refused with
 * the list of actions. A misused nested key (`near: {id}`) is refused, as 0.8 refused it. A tool accepts every
 * parameter in its full reference schema and in the short schema it advertises.
 */
function applyParamTeaching(tools: McpToolDef[], opts: RecordSurfaceOpts): void {
  for (const tool of tools) {
    const folds = NEW_TOOLS[tool.name]?.folds;
    const noteTool = NOTE_TOOL_NAMES[tool.name];
    const door = opts.doorTool?.(tool.name);
    const reference = noteTool
      ? recordParamNames(tool.name, takes(noteTool))
      : door
        ? Object.keys((door.inputSchema.properties as object | undefined) ?? {})
        : folds
          ? [
              "action",
              ...Object.values(folds).flatMap(takes),
              ...(tool.name === "attachment-url" ? ["record"] : []),
              ...(tool.name === "manage-types" ? ["name", "types"] : []),
            ]
          : RECORD_TOOL_NAMES[tool.name]
            ? takes(tool.name) // a relisted note tool: its old short schema too
            : acceptedParams(tool.name);
    if (!reference) continue;
    const accepted = [...new Set([...reference, ...Object.keys((tool.inputSchema as { properties?: object }).properties ?? {})])];
    const perAction = folds
      ? Object.fromEntries(
          Object.entries(folds).map(([a, n]) => [
            a,
            [
              ...new Set([
                "action",
                ...takes(n),
                ...(n === "request-attachment-upload" ? ["record"] : []),
                ...(tool.name === "manage-types" && NAME_ALIAS_ACTIONS.has(a) ? ["name"] : []),
                ...(tool.name === "manage-types" && a === "update" ? ["types"] : []),
              ]),
            ],
          ]),
        )
      : undefined;
    const actionOf = (params: Record<string, unknown>): string | undefined => {
      if (!perAction) return undefined;
      const action = params.action ?? (tool.name === "manage-types" ? "update" : undefined);
      return typeof action === "string" && perAction[action] ? action : undefined;
    };
    const acceptedFor = (params: Record<string, unknown>) => {
      const action = actionOf(params);
      return (action && perAction?.[action]) || accepted;
    };
    const execute = tool.execute;
    tool.execute = async (params) => {
      // T-476 structsims: `apply: true` on an action that has no dry run (rename, merge, delete, update) says only
      // "do it", which the action does anyway. It was the most refused call in the simulations (the description says
      // "a dry run unless apply: true" of prune and migrate, and models send it with every action). `apply: false`
      // still refuses below: those actions have no dry run to give.
      if (tool.name === "manage-types" && params?.apply === true && !acceptedFor(params).includes("apply")) {
        const { apply: _said, ...rest } = params;
        params = rest;
      }
      // T-678: merge, rename and delete work on types and tags alike, so `kind` there says nothing they need; the
      // schema lists it (for update) and 7 of 12 cold-agent runs sent it with merge, to a refusal. Taken and ignored.
      if (tool.name === "manage-types" && (params?.kind === "type" || params?.kind === "tag") && KIND_IGNORED.has(String(params.action)) && !acceptedFor(params).includes("kind")) {
        const { kind: _said, ...rest } = params;
        params = rest;
      }
      // T-655 D8: merge's `kind` is tag, type (both ignored above) or relationship; any other value is refused.
      if (tool.name === "manage-types" && actionOf(params ?? {}) === "merge" && params?.kind !== undefined && !["tag", "type", "relationship"].includes(String(params.kind))) {
        throw Object.assign(
          new Error(`${tool.name} {action: "merge"}: \`kind\` is "tag", "type" or "relationship", not ${JSON.stringify(params.kind)}. Accepted parameters for action "merge": ${acceptedFor(params).join(", ")}.`),
          { error_type: "unknown_parameter", field: "kind", hint: 'kind: "relationship" merges link relationships; leave it out for types and tags' },
        );
      }
      const nested = nestedParamProblem(tool.name, params ?? {});
      if (nested) throw Object.assign(new Error(nested.message), nested);
      const refuses = REFUSES_UNKNOWN_PARAMS.has(tool.name);
      const action = actionOf(params ?? {});
      const validList = acceptedFor(params ?? {});
      const unknown = unknownParams(tool.name, params ?? {}, validList, refuses, action);
      if (unknown.length === 0) return execute(params);
      for (const u of unknown) opts.onUnknownParam?.(tool.name, u.field, refuses);
      if (refuses) {
        // Before anything runs, so nothing is written: every unknown name in one message, the first one's fix.
        const [first] = unknown;
        const tail = `Accepted parameters${action ? ` for action "${action}"` : ""}: ${validList.join(", ")}. Every parameter: vault-info {help: "${tool.name}"}.`;
        const message =
          unknown.length === 1
            ? first!.message
            : `${unknown.map((u) => u.message.replace(/ Accepted parameters[\s\S]*$/, "")).join(" ")} ${tail}`;
        throw Object.assign(new Error(message), { error_type: "unknown_parameter", field: first!.field, hint: first!.hint });
      }
      let result: unknown;
      try {
        result = await execute(params);
      } catch (err) {
        try {
          if (err instanceof Error) err.message += ` (Also: ${unknown.map((u) => u.message.replace(/ Every parameter:.*$/, "")).join(" ")})`;
        } catch {} // a frozen error keeps its own message
        throw err;
      }
      return withParamWarnings(tool.name, result, unknown);
    };
  }
}

function withParamWarnings(tool: string, result: unknown, unknown: ParamProblem[]): unknown {
  const warnings = unknown.map((u) => ({ code: u.error_type, message: u.message, field: u.field, hint: u.hint }));
  // query-notes answers `{notes, warnings}` whenever it has a warning (core mcp.ts), a shape its callers already read.
  if (tool === "query-notes" && Array.isArray(result)) return { notes: result, warnings };
  if (tool === "query-records" && Array.isArray(result)) return { records: result, warnings };
  if (!result || typeof result !== "object" || Array.isArray(result)) return result;
  const r = result as Record<string, unknown>;
  return { ...r, warnings: [...(Array.isArray(r.warnings) ? r.warnings : []), ...warnings] };
}

/**
 * Before one way to refuse (T-476, core/src/mcp-refusal.ts) a refusal went out as a JSON-RPC error; this is its message,
 * kept for a door that hasn't moved yet (Cloud's, until its engine pin passes T-476).
 * A refusal's JSON-RPC message names its kind, `[error_type] message` (vault#555), so a person reading only the text
 * knows which kind of refusal it is; the kind is also `data.error_type`, which an app reads.
 */
export function typedMessage(message: string, data: Record<string, unknown> | undefined): string {
  const errorType = typeof data?.error_type === "string" ? data.error_type : undefined;
  return errorType ? `[${errorType}] ${message}` : message;
}

/** A record tool's refusal data in record words (T-407): the hint and how_to, and `record_id` for `note_id`. */
export function recordErrorData(data: Record<string, unknown>): Record<string, unknown> {
  const out = { ...data };
  for (const k of ["hint", "how_to"]) if (typeof out[k] === "string") out[k] = recordWords(out[k] as string);
  if ("note_id" in out) {
    out.record_id = out.note_id;
    delete out.note_id;
  }
  return out;
}
