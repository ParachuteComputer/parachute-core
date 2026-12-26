/**
 * Portable REST handler for `GET` / `PATCH /api/vault` (moved from
 * `packages/vault/src/routes.ts` in T-700 Pass 2 K-1b).
 *
 * Pure Web APIs + engine imports only — vault config storage, capability
 * probes, and last-export metadata are supplied through `DoorHost`.
 */

import { SCHEMA_VERSION } from "../schema.js";
import { effectiveHybridAuto } from "../hybrid.js";
import { getGrant } from "../grants.js";
import { getVaultMap } from "../notes.js";
import { MEMBER_HINT, VAULT_DESCRIPTION_MEMBER } from "../type-write.js";
import { isDiarizeHint } from "../transcription/segments.js";
import { json, jsonWithWarnings, parseJsonBody } from "./json.js";
import { parseBool, parseQuery } from "./parse.js";
import {
  collectUnknownQueryParamWarnings,
  PATCH_VAULT_BODY_KEYS,
  QUERY_ALIASES_VAULT,
  unknownBodyKeysRefusal,
  VAULT_GET_QUERY_PARAMS,
} from "./params.js";
import { scopedCountFilterWithSkillsPin } from "./scope.js";
import { skillsAreHidden } from "./helpers.js";
import type {
  AudioRetention,
  RestContext,
  VaultConfigPatch,
  VaultInfoState,
} from "./host.js";

// ---------------------------------------------------------------------------
// Vault info — GET/PATCH /api/vault
// ---------------------------------------------------------------------------

export const VALID_AUDIO_RETENTION = ["keep", "until_transcribed", "never"] as const;

const SCOPE_ADMIN = "vault:admin";

function formatVaultResponse(info: VaultInfoState, isAdmin = false): Record<string, unknown> {
  return {
    name: info.name,
    schema_version: SCHEMA_VERSION,
    description: info.description ?? null,
    config: {
      audio_retention: info.audio_retention ?? "keep",
      auto_transcribe: {
        enabled: info.auto_transcribe?.enabled ?? true,
      },
      ...(info.transcription?.diarize !== undefined
        ? { transcription: { diarize: info.transcription.diarize } }
        : {}),
      // 0.9.3: the effective auto-hybrid setting (the vault's own, else the default). Admin only, like setting it.
      ...(isAdmin ? { search: { auto_hybrid: effectiveHybridAuto(info.search?.auto_hybrid) } } : {}),
    },
  };
}

/**
 * The 403 for a vault-description edit without admin (T-419, audit L3-01).
 * Same envelope as routing.ts's other insufficient_scope refusals.
 */
export function descriptionNeedsAdmin(
  vaultName: string,
  grantedScopes: readonly string[],
  what = "the vault description",
  member = false,
): Response {
  // A member (T-476): the description is the owner's, and no level a member can hold changes that.
  if (member && what === "the vault description") {
    return json(
      { error: "Forbidden", error_type: "insufficient_scope", message: VAULT_DESCRIPTION_MEMBER, hint: MEMBER_HINT, granted_scopes: grantedScopes },
      403,
    );
  }
  return json(
    {
      error: "Forbidden",
      error_type: "insufficient_scope",
      message: `Changing ${what} requires the '${SCOPE_ADMIN}' scope (or '${SCOPE_ADMIN.replace("vault:", `vault:${vaultName}:`)}').`,
      required_scope: SCOPE_ADMIN,
      granted_scopes: grantedScopes,
      // T-797 M6: the next step, in a script's terms.
      hint: "this needs an admin key for this vault; ask the vault's owner for one, or for the change",
    },
    403,
  );
}

export interface HandleVaultOpts {
  /**
   * T-419 (audit L3-01): how to refuse a PATCH whose body carries `description`
   * or `config.search`.
   * - `null`: admin caller (allowed; `config.search` included in responses).
   * - function: non-admin caller (invoked to produce the 403 Response).
   * - `undefined`: derived from `ctx.auth` (`ctx.auth?.admin === true` → null,
   *   otherwise `descriptionNeedsAdmin(...)`, failing closed when `ctx.auth` is absent).
   */
  descriptionForbidden?: ((what?: string) => Response) | null;
  /**
   * The grant the caller's token is under (`permissions.grant`), already checked by the door; absent for a whole-vault
   * caller. GET then says what it covers, so an app never guesses (docs/SPEC-1.0-grants.md §7.1).
   */
  grantId?: string | null;
}

/** What the caller was given, and only that: whose grant it is, who else has one and when it was filed stay out. */
export function callerGrant(db: Parameters<typeof getGrant>[0], id: string | null | undefined): Record<string, unknown> | null {
  const g = id ? getGrant(db, id) : null;
  return g ? { id: g.id, types: g.types, ...(g.paths ? { paths: g.paths } : {}), deny: g.deny, expires_at: g.expires_at } : null;
}

export async function handleVault(
  req: Request,
  ctx: RestContext,
  opts?: HandleVaultOpts,
): Promise<Response> {
  const { store, host, tagScope, auth } = ctx;
  const url = new URL(req.url);

  const descriptionForbidden: ((what?: string) => Response) | null =
    opts && "descriptionForbidden" in opts && opts.descriptionForbidden !== undefined
      ? opts.descriptionForbidden
      : auth?.admin === true
        ? null
        : (what?: string) =>
            descriptionNeedsAdmin(host.vaultName, auth?.scopes ?? [], what, auth?.member === true);
  const isAdmin = descriptionForbidden === null;

  const readVaultInfo = async (): Promise<VaultInfoState> =>
    host.vaultInfo ? await host.vaultInfo() : { name: host.vaultName, description: null };

  if (req.method === "GET") {
    const info = await readVaultInfo();
    const result: Record<string, unknown> = formatVaultResponse(info, isAdmin);
    // Transcription capability flag — `enabled` iff a provider is configured
    // and available. `minutes_remaining` is omitted (cloud/plan concern;
    // self-host is unmetered). This is the field Notes gates the mic on.
    const lastExport = host.lastExport ? await host.lastExport() : null;
    if (lastExport) Object.assign(result, lastExport);
    const grant = callerGrant(store.db, opts?.grantId);
    if (grant) result.grant = grant;
    if (host.transcriptionCapability) {
      result.transcription = await host.transcriptionCapability();
    }
    // Embeddings capability flag (semantic search MVP, EXPERIMENTAL) — same
    // "configured AND available" contract as transcription above. This is
    // the honest advertisement `query-notes { semantic: true }` backs: a
    // vault reporting `enabled: false` gets `semantic_unavailable`, never a
    // silent keyword fallback.
    if (host.embeddingCapability) {
      result.embeddings = await host.embeddingCapability();
    }
    // Front-door structural map — ALWAYS included (unlike `stats`, which is
    // include_stats-gated): three cheap grouped-COUNT queries, so a fresh
    // reader orients in one call. Scope-aware: a tag-scoped token's map
    // covers only notes reachable through an in-scope tag (`tagFilter`
    // restricts the underlying query rather than post-hoc filtering an
    // unscoped rollup — see `getVaultMap`'s doc comment for why).
    // One filter for map and stats: a scoped caller's stats count only the
    // notes it can see, the same set as map (vault#766, T-419).
    const countScope = scopedCountFilterWithSkillsPin(store, tagScope.allowed, tagScope.skillsPin);
    result.map = getVaultMap(store.db, countScope);
    if (parseBool(parseQuery(url, "include_stats"), false)) {
      result.stats = await store.getVaultStats(countScope);
    }
    if (skillsAreHidden(store.db, tagScope)) {
      result.skills_withheld = true;
    }
    const queryWarnings = collectUnknownQueryParamWarnings(url, VAULT_GET_QUERY_PARAMS, {
      aliases: QUERY_ALIASES_VAULT,
    });
    return jsonWithWarnings(result, queryWarnings);
  }

  if (req.method === "PATCH") {
    const parsedBody = await parseJsonBody(req);
    if (!parsedBody.ok) return parsedBody.response;
    const unknownKey = unknownBodyKeysRefusal(parsedBody.body as Record<string, unknown>, PATCH_VAULT_BODY_KEYS, {
      route: "PATCH /api/vault",
    });
    if (unknownKey) return unknownKey;
    const body = parsedBody.body as {
      description?: unknown;
      config?: {
        audio_retention?: string;
        auto_transcribe?: { enabled?: unknown };
        transcription?: { diarize?: unknown };
        search?: { auto_hybrid?: unknown } | null;
      };
    };
    const patch: VaultConfigPatch = {};
    let dirty = false;

    // T-573: changing or setting the vault description always requires unscoped non-member admin.
    if (body.description !== undefined && descriptionForbidden) {
      return descriptionForbidden();
    }

    if (body.description !== undefined) {
      // vault#669: runtime type guard mirroring the audio_retention /
      // auto_transcribe validators below — the `description?: string`
      // annotation was a compile-time claim guarding nothing (cast retyped
      // to `unknown` so the check is mandatory), so a write/admin caller
      // could persist a non-string and poison the next MCP `initialize`
      // (cloud#87). Reject non-string/non-null with the same 400 body
      // shape the sibling validators in this handler emit. `null` stays
      // legal: it clears the description. Cross-door parity with cloud#263.
      if (body.description !== null && typeof body.description !== "string") {
        return json(
          {
            error: "invalid_description",
            error_type: "invalid_description",
            field: "description",
            got: body.description,
            message: "description must be a string or null",
            hint: "pass a string, or null to clear the description",
          },
          400,
        );
      }
      patch.description = body.description;
      dirty = true;
    }

    if (body.config?.audio_retention !== undefined) {
      const v = body.config.audio_retention;
      if (!VALID_AUDIO_RETENTION.includes(v as AudioRetention)) {
        return json(
          {
            error: "invalid_audio_retention",
            error_type: "invalid_audio_retention",
            field: "config.audio_retention",
            got: v,
            message: `audio_retention must be one of: ${VALID_AUDIO_RETENTION.join(", ")}`,
            hint: `pass one of: ${VALID_AUDIO_RETENTION.join(", ")}`,
          },
          400,
        );
      }
      patch.audio_retention = v as AudioRetention;
      dirty = true;
    }

    // auto_transcribe.enabled — PER-VAULT toggle persisted to THIS vault's
    // vault.yaml (via `patchVaultConfig`, the same writeVaultConfig path as
    // description/audio_retention). Flipping it for vault X affects only X;
    // scribe's "link to vault X" PATCHes this and never touches other vaults.
    // The worker reads the same per-vault field (per-vault → global → true).
    // Validate the shape: when `auto_transcribe` is present it must carry a
    // boolean `enabled`.
    if (body.config?.auto_transcribe !== undefined) {
      const enabled = body.config.auto_transcribe?.enabled;
      if (typeof enabled !== "boolean") {
        return json(
          {
            error: "invalid_auto_transcribe",
            error_type: "invalid_auto_transcribe",
            field: "config.auto_transcribe.enabled",
            got: enabled,
            message: "auto_transcribe.enabled must be a boolean",
            hint: "pass true or false",
          },
          400,
        );
      }
      patch.auto_transcribe = { enabled };
      dirty = true;
    }

    // transcription.diarize (T-701 C6): per-vault diarization default (`true | false | "auto"`);
    // `null` (or `transcription: null`) clears it so the vault follows the default again.
    if (body.config?.transcription !== undefined) {
      const tx = body.config.transcription;
      if (tx === null || (typeof tx === "object" && !Array.isArray(tx) && tx.diarize === null)) {
        patch.transcription = { diarize: null };
        dirty = true;
      } else if (typeof tx !== "object" || Array.isArray(tx) || !isDiarizeHint(tx.diarize)) {
        return json(
          {
            error: "invalid_transcription_diarize",
            error_type: "invalid_transcription_diarize",
            field: "config.transcription.diarize",
            got: tx && typeof tx === "object" ? (tx as { diarize?: unknown }).diarize : tx,
            message: 'transcription.diarize must be true, false, "auto", or null',
            hint: 'pass true, false, or "auto"; null clears the setting',
          },
          400,
        );
      } else {
        patch.transcription = { diarize: tx.diarize };
        dirty = true;
      }
    }

    // search.auto_hybrid (0.9.3): true/false overrides the default for this vault; null clears it (follow the
    // default). Vault-wide, so admin only (a write token is refused; routing.ts already refuses a tag-scoped one).
    if (body.config?.search !== undefined) {
      if (descriptionForbidden) return descriptionForbidden("the vault's search settings");
      const v = body.config.search?.auto_hybrid;
      if (v !== null && typeof v !== "boolean") {
        return json(
          {
            error: "invalid_search_auto_hybrid",
            error_type: "invalid_search_auto_hybrid",
            field: "config.search.auto_hybrid",
            got: v,
            message: "search.auto_hybrid must be a boolean, or null to follow the default",
            hint: "pass true, false or null",
          },
          400,
        );
      }
      patch.search = v === null ? null : { auto_hybrid: v };
      dirty = true;
    }

    let info: VaultInfoState;
    if (dirty && host.patchVaultConfig) {
      try {
        info = await host.patchVaultConfig(patch);
      } catch (err) {
        if (err instanceof Error && err.name === "UnreadablePrivateTagsError") {
          return json({ error: err.message }, 409);
        }
        throw err;
      }
    } else {
      info = await readVaultInfo();
    }
    return json(formatVaultResponse(info, isAdmin));
  }

  return json({ error: "Method not allowed", error_type: "method_not_allowed" }, 405);
}
