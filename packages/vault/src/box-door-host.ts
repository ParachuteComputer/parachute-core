/**
 * Self-hosted box implementation of the portable `DoorHost` seam
 * (`packages/vault/core/src/rest/host.ts`, T-700 Pass 2 K-1b).
 *
 * Bridges the box's filesystem, YAML vault/global config, hub key-holder
 * lookup, legacy token table, attachment confinement, and transcription /
 * embedding capability probes into the shared REST handlers under
 * `packages/vault/core/src/rest/`.
 */

import { statSync } from "fs";
import type { Attachment, Note, Store } from "../core/src/types.ts";
import type { SkillAuthority } from "../core/src/skills.ts";
import type { DiarizeHint } from "../core/src/transcription/provider.ts";
import type { ValidatedTranscriptWriteback } from "../core/src/transcription/segments.ts";
import type {
  AudioRetention,
  DoorHost,
  EmbeddingCapability,
  PrivateTagsState,
  RetryTranscriptionOptions,
  TranscriptionCapability,
  VaultConfigPatch,
  VaultInfoState,
} from "../core/src/rest/host.ts";
import {
  assetsDir,
  readGlobalConfig,
  readPrivateTagsConfig,
  readVaultConfig,
  servedDescription,
} from "./config.ts";
import { canonicalAssetPath, confineAssetPath, mayAttachPath } from "./asset-paths.ts";
import {
  decideAttachmentTranscription,
  markNotePendingMarkerUnavailable,
  warnNoTranscriptionProvider,
} from "./auto-transcribe.ts";
import { resolveEmbeddingCapability } from "./embedding/capability.ts";
import { linkScopeName } from "./link-scope.ts";
import { logStrictBypass } from "./scopes.ts";
import { boxTagHolders } from "./tag-change-guard.ts";
import { findTokensReferencingTag } from "./token-store.ts";
import { resolveTranscriptionCapability } from "./transcription/capability.ts";
import { getSharedEmbeddingProvider, getVaultNameForStore } from "./vault-store.ts";

export type VaultConfigLike = {
  name: string;
  description?: string | null;
  audio_retention?: AudioRetention;
  auto_transcribe?: { enabled?: boolean };
  transcription?: { diarize?: DiarizeHint; [k: string]: unknown };
  search?: { auto_hybrid?: boolean };
};

export interface BoxDoorHostOptions {
  /** Explicit vault name from the request URL (e.g. `handleNotes`'s `vault` parameter). */
  vault?: string;
  /** Live vault config object for `GET`/`PATCH /api/vault`. */
  vaultConfig?: VaultConfigLike;
  /** Persistence callback for `PATCH /api/vault` (e.g. `() => writeVaultConfig(vaultConfig)`). */
  persist?: () => void;
  /** Optional override for the transcription capability probe (`handleVault` test seam). */
  resolveCapability?: () => Promise<TranscriptionCapability>;
  /** Optional override for the embedding capability probe (`handleVault` test seam). */
  resolveEmbeddingCap?: () => Promise<EmbeddingCapability>;
  /** Admin-only last-export metadata for `GET /api/vault`. */
  lastExport?: { last_export_at: string | null; last_export_by: string | null } | null;
  /** Box-side `POST /notes/:idOrPath/retry-transcription` handler (stays in `routes.ts` until Phase 3). */
  retryTranscription?: (
    store: Store,
    note: Note,
    vault: string,
    skillAuthority: SkillAuthority,
    options?: RetryTranscriptionOptions,
  ) => Promise<Response>;
  /** Box-side `PUT /notes/:idOrPath/attachments/:attachmentId/transcript` write-back handler (T-701 C6). */
  writeTranscript?: (
    store: Store,
    note: Note,
    attachment: Attachment,
    vault: string,
    payload: ValidatedTranscriptWriteback,
    skillAuthority: SkillAuthority,
    inScope: (note: Note | null) => boolean,
  ) => Promise<Response>;
}

/**
 * Resolve the effective auto-transcribe toggle for a vault's GET response, the
 * SAME resolution `shouldAutoTranscribe` uses at the decision point:
 * **per-vault → global → true**.
 */
function resolveAutoTranscribeEnabled(vaultConfig: VaultConfigLike): boolean {
  return (
    vaultConfig.auto_transcribe?.enabled ??
    readGlobalConfig().auto_transcribe?.enabled ??
    true
  );
}

/**
 * Construct a `DoorHost` backed by this box's local filesystem, YAML config,
 * SQLite token table, hub keys, and capability probes.
 */
export function createBoxDoorHost(store: Store, opts: BoxDoorHostOptions = {}): DoorHost {
  const boundVaultName = getVaultNameForStore(store);
  const vaultName = opts.vault ?? opts.vaultConfig?.name ?? boundVaultName ?? "";
  const attachAssets = opts.vault ? assetsDir(opts.vault) : null;

  const readVaultInfoState = (): VaultInfoState => {
    const cfg = opts.vaultConfig;
    if (!cfg) {
      return { name: vaultName, description: null };
    }
    return {
      name: cfg.name,
      description: servedDescription(cfg.name, cfg.description) ?? null,
      audio_retention: cfg.audio_retention ?? "keep",
      auto_transcribe: {
        enabled: resolveAutoTranscribeEnabled(cfg),
      },
      ...(cfg.transcription?.diarize !== undefined
        ? { transcription: { diarize: cfg.transcription.diarize } }
        : {}),
      ...(cfg.search ? { search: cfg.search } : {}),
    };
  };

  return {
    vaultName,

    privateTags(): PrivateTagsState {
      if (!boundVaultName) return { state: "invalid", reason: "store is not bound to a vault name" };
      const parsed = readPrivateTagsConfig(boundVaultName);
      if (parsed.kind === "absent") return { state: "none" };
      if (parsed.kind === "ok") return { state: "ok", tags: parsed.tags };
      return { state: "invalid", reason: parsed.reason };
    },

    publishedTag(): string {
      return (boundVaultName ? readVaultConfig(boundVaultName)?.published_tag : undefined) ?? "publish";
    },

    ...(boundVaultName ? { tagHolders: () => boxTagHolders(boundVaultName, store.db) } : {}),

    findTokensReferencingTag(tag: string) {
      return findTokensReferencingTag(store.db, tag);
    },

    linkScopeName(rawTags, skillsPin, folders) {
      return linkScopeName(rawTags, skillsPin, folders);
    },

    logStrictBypass(event) {
      logStrictBypass({
        actor: event.actor,
        via: event.via,
        path: event.path ?? null,
        tags: event.tags ? [...event.tags] : undefined,
        violations: [...event.violations],
      });
    },

    vaultInfo: readVaultInfoState,

    ...(opts.vaultConfig
      ? {
          patchVaultConfig(patch: VaultConfigPatch): VaultInfoState {
            const cfg = opts.vaultConfig!;
            if ("description" in patch) {
              cfg.description = patch.description;
            }
            if (patch.audio_retention !== undefined) {
              cfg.audio_retention = patch.audio_retention;
            }
            if (patch.auto_transcribe !== undefined) {
              cfg.auto_transcribe = { ...cfg.auto_transcribe, enabled: patch.auto_transcribe.enabled };
            }
            if (patch.transcription !== undefined) {
              const { diarize: _old, ...rest } = cfg.transcription ?? {};
              const next = patch.transcription.diarize === null ? rest : { ...rest, diarize: patch.transcription.diarize };
              if (Object.keys(next).length > 0) cfg.transcription = next;
              else delete cfg.transcription;
            }
            if ("search" in patch) {
              if (patch.search === null) delete cfg.search;
              else if (patch.search !== undefined) cfg.search = { auto_hybrid: patch.search.auto_hybrid };
            }
            opts.persist?.();
            return readVaultInfoState();
          },
        }
      : {}),

    transcriptionCapability: opts.resolveCapability ?? resolveTranscriptionCapability,

    embeddingCapability:
      opts.resolveEmbeddingCap ?? (() => resolveEmbeddingCapability(getSharedEmbeddingProvider())),

    ...(opts.lastExport ? { lastExport: () => opts.lastExport! } : {}),

    ...(attachAssets
      ? {
          attachments: {
            confinePath: (relPath: string) => canonicalAssetPath(attachAssets, relPath),
            mayAttachPath: (relPath: string, ownerVisible) =>
              mayAttachPath(store, attachAssets, relPath, ownerVisible),
            statFile: (relPath: string) => {
              const file = confineAssetPath(attachAssets, relPath);
              if (!file) return { exists: false };
              try {
                const st = statSync(file);
                return st.isFile() ? { exists: true, size: st.size } : { exists: false };
              } catch {
                return { exists: false };
              }
            },
          },
        }
      : {}),

    autoTranscribe: {
      decide: ({ mimeType, transcribe }) =>
        decideAttachmentTranscription({
          mimeType,
          transcribe,
          perVaultEnabled: opts.vault ? readVaultConfig(opts.vault)?.auto_transcribe?.enabled : undefined,
        }),
      onRefused: (reason: string) => warnNoTranscriptionProvider(undefined, reason),
      onLegacyRefused: (note: Note, segmentIndex: number | undefined) =>
        markNotePendingMarkerUnavailable(store, note, segmentIndex),
    },

    ...(opts.vault && opts.retryTranscription
      ? {
          retryTranscription: (
            note: Note,
            skillAuthority: SkillAuthority,
            options?: RetryTranscriptionOptions,
          ) => opts.retryTranscription!(store, note, opts.vault!, skillAuthority, options),
        }
      : {}),

    ...(opts.vault && opts.writeTranscript
      ? {
          writeTranscript: (
            note: Note,
            attachment: Attachment,
            payload: ValidatedTranscriptWriteback,
            skillAuthority: SkillAuthority,
            inScope: (note: Note | null) => boolean,
          ) => opts.writeTranscript!(store, note, attachment, opts.vault!, payload, skillAuthority, inScope),
        }
      : {}),
  };
}
